from __future__ import annotations

import io
import json
import sys
import textwrap
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker import mobilenet_analysis, mobilenet_sampling, worker
from ttcut_worker.errors import DirectMLFallbackRequired, InvalidRequestError, ModelResourceError, VideoError
from ttcut_worker.mobilenet_onnx import LoadedMobileNetSmall, softmax
from ttcut_worker.request import validate_request

ROOT = Path(__file__).resolve().parents[2]
MODEL = ROOT / "resources/models/mobilenet_small.onnx"
POLICY = ROOT / "resources/models/rally_decoder_v5_merged75v_ema_6fps.json"


def fast_request(video: Path, **metadata) -> dict:
    return {
        "schema_version": 6,
        "task_id": "11111111-1111-4111-8111-111111111111",
        "video_path": str(video),
        "device": "cpu",
        "video_metadata": {
            "duration_seconds": 3.0, "fps": 30.0, "frame_count": 90, "variable_frame_rate": False,
            "width": 64, "height": 36, "hdr": False, **metadata,
        },
        "analysis_mode": "fast",
        "rally_recognition": {"method": "mobilenet_small"},
        "sampling_fps": 6,
    }


def test_fast_request_is_strict(tmp_path):
    request = fast_request(tmp_path / "match.mp4")
    assert validate_request(request) is request
    for change in (
        {"calibration_choice": {"method": "none"}},
        {"sampling_fps": 6.0},
        {"sampling_fps": 30},
        {"analysis_mode": "standard"},
        {"rally_recognition": {"method": "hybrid_motion_bounce"}},
        {"video_path": str(tmp_path / "match.avi")},
    ):
        with pytest.raises(InvalidRequestError):
            validate_request({**request, **change})
    for metadata in ({"width": 0}, {"hdr": None}, {"duration_seconds": True}):
        with pytest.raises(InvalidRequestError):
            validate_request({**request, "video_metadata": {**request["video_metadata"], **metadata}})
    missing = {**request, "video_metadata": {k: v for k, v in request["video_metadata"].items() if k != "hdr"}}
    with pytest.raises(InvalidRequestError):
        validate_request(missing)


def test_ffmpeg_command_keeps_display_orientation_and_matches_macos_tone_map():
    command = mobilenet_sampling.ffmpeg_command("ffmpeg.exe", "in.mov", 1080, 1920, False)
    assert "-noautorotate" not in command
    assert command[command.index("-filter_threads") + 1] == "1"
    assert command[command.index("-vf") + 1] == "setpts=PTS-STARTPTS,fps=6,scale=1080:1920:flags=area,format=bgr24"
    hdr = mobilenet_sampling.ffmpeg_command("ffmpeg.exe", "in.mov", 1920, 1080, True)
    assert "tonemap=tonemap=hable:desat=0" in hdr[hdr.index("-vf") + 1]
    assert mobilenet_sampling.target_width(1920, 1080) == 455
    assert mobilenet_sampling.target_width(1080, 1920) == 144
    assert mobilenet_sampling.target_width(1440, 1080) == 341


def test_ffmpeg_must_be_bundled_path(monkeypatch):
    monkeypatch.delenv("TTCUT_FFMPEG", raising=False)
    with pytest.raises(ModelResourceError):
        mobilenet_sampling.ffmpeg_executable()
    monkeypatch.setenv("TTCUT_FFMPEG", "ffmpeg")
    with pytest.raises(ModelResourceError):
        mobilenet_sampling.ffmpeg_executable()


def test_preprocess_matches_jpeg95_round_trip():
    cv2 = pytest.importorskip("cv2")
    rng = np.random.default_rng(3)
    frame = rng.integers(0, 256, (360, 640, 3), dtype=np.uint8)
    actual = mobilenet_sampling.preprocess(frame, 455)
    resized = cv2.resize(frame, (455, 256), interpolation=cv2.INTER_AREA)
    decoded = cv2.imdecode(cv2.imencode(".jpg", resized)[1], cv2.IMREAD_COLOR)
    rgb = cv2.cvtColor(decoded, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    expected = ((rgb - mobilenet_sampling.IMAGENET_MEAN) / mobilenet_sampling.IMAGENET_STD).transpose(2, 0, 1)
    assert actual.shape == (3, 256, 455) and actual.dtype == np.float32
    np.testing.assert_array_equal(actual, expected)


def fake_ffmpeg(monkeypatch, tmp_path, body: str) -> Path:
    script = tmp_path / "fake_ffmpeg.py"
    script.write_text(textwrap.dedent(body), encoding="utf-8")
    monkeypatch.setattr(mobilenet_sampling, "ffmpeg_executable", lambda: sys.executable)
    monkeypatch.setattr(mobilenet_sampling, "ffmpeg_command", lambda *_args: [sys.executable, str(script)])
    return script


def test_sampled_frames_reaps_ffmpeg_when_closed_early(monkeypatch, tmp_path):
    marker = tmp_path / "pid"
    fake_ffmpeg(monkeypatch, tmp_path, f"""
        import os, sys, time
        open({str(marker)!r}, "w").write(str(os.getpid()))
        frame = bytes(64 * 36 * 3)
        while True:
            sys.stdout.buffer.write(frame); sys.stdout.buffer.flush()
            time.sleep(0.01)
    """)
    frames = mobilenet_sampling.sampled_frames(tmp_path / "in.mp4", 64, 36, False)
    assert next(frames).shape == (3, 256, 455)
    frames.close()
    pid = int(marker.read_text())
    import os
    if sys.platform != "win32":
        with pytest.raises(OSError):
            os.waitpid(pid, os.WNOHANG)


@pytest.mark.parametrize("body", [
    "import sys; sys.stdout.buffer.write(bytes(64 * 36 * 3 + 10))",
    "import sys; sys.stdout.buffer.write(bytes(64 * 36 * 3)); sys.stderr.write('bad'); sys.exit(1)",
])
def test_sampled_frames_report_truncation_and_decode_failures(monkeypatch, tmp_path, body):
    fake_ffmpeg(monkeypatch, tmp_path, body)
    with pytest.raises(VideoError):
        list(mobilenet_sampling.sampled_frames(tmp_path / "in.mp4", 64, 36, False))


class RecordingSession:
    def __init__(self):
        self.shapes = []

    def run(self, _names, inputs):
        batch = inputs["input"]
        self.shapes.append(batch.shape)
        logits = np.zeros((batch.shape[0], 3), dtype=np.float32)
        logits[:, 1] = 2
        return [logits]


def test_directml_tail_batch_is_zero_padded_and_sliced():
    session = RecordingSession()
    model = LoadedMobileNetSmall(session, "directml", MODEL, batch_size=8)
    probabilities = model.probabilities([np.zeros((3, 256, 144), np.float32)] * 3)
    assert session.shapes == [(8, 3, 256, 144)]
    assert probabilities.shape == (3, 3)
    np.testing.assert_allclose(probabilities.sum(axis=1), 1, atol=1e-6)


def test_non_finite_directml_output_requires_cpu_restart():
    class NaNSession:
        def run(self, _names, _inputs):
            return [np.full((1, 3), np.nan, dtype=np.float32)]
    with pytest.raises(DirectMLFallbackRequired):
        LoadedMobileNetSmall(NaNSession(), "directml", MODEL, batch_size=1).run(np.zeros((1, 3, 256, 144), np.float32))


def test_softmax_is_stable():
    values = softmax(np.array([[1000, 0, -1000]], dtype=np.float32))
    assert np.isfinite(values).all() and values[0, 0] == pytest.approx(1)


def run_worker(monkeypatch, request: dict) -> list[dict]:
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(request) + "\n"))
    stdout = io.StringIO()
    monkeypatch.setattr(sys, "stdout", stdout)
    worker.main()
    return [json.loads(line) for line in stdout.getvalue().splitlines()]


def test_directml_failure_restarts_once_on_cpu_without_corrupting_jsonl(monkeypatch, tmp_path):
    calls = []

    def analyze(request, progress):
        import os
        calls.append(os.environ.get("TTCUT_FORCE_ONNX_CPU"))
        progress("load_model", 0, 1)
        if len(calls) == 1:
            raise DirectMLFallbackRequired("injected")
        return {"schema_version": 4, "rallies": []}

    monkeypatch.setattr(mobilenet_analysis, "analyze_mobilenet_small", analyze)
    monkeypatch.setenv("TTCUT_DIRECTML_CACHE_DIR", str(tmp_path))
    events = run_worker(monkeypatch, {**fast_request(tmp_path / "in.mp4"), "device": "auto"})
    assert calls == [None, "1"]
    assert [event["stage"] for event in events if event["type"] == "progress"] == ["load_model", "provider_fallback", "load_model"]
    assert events[-1]["type"] == "result"


@pytest.mark.skipif(not MODEL.is_file(), reason="mobilenet_small.onnx is a build product")
def test_analysis_produces_a_schema_v4_result(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"not decoded by the fake sampler")
    monkeypatch.setenv("TTCUT_MOBILENET_SMALL_WEIGHTS", str(MODEL))
    monkeypatch.setenv("TTCUT_MOBILENET_SMALL_POLICY", str(POLICY))
    monkeypatch.setattr(mobilenet_analysis, "sampled_frames",
                        lambda *_args: (np.zeros((3, 256, 455), np.float32) for _ in range(18)))
    stages = []
    result = mobilenet_analysis.analyze_mobilenet_small(
        validate_request(fast_request(video)), lambda stage, current, total: stages.append(stage))
    assert result["schema_version"] == 4
    assert result["rally_recognition"] == {
        "method": "mobilenet_small", "version": 5, "model_id": "54429b3382cb9e85-6fps-merged75v-ema-refit-v5",
        "algorithm": "huji_evidence_refinement_v1", "analysis_fps": 6, "min_play_seconds": 2,
    }
    assert result["small_model"]["provider"] == "cpu"
    assert result["small_model"]["sampling_frame_count"] == 18
    assert result["small_model"]["input_width"] == 455
    assert "calibration" not in result
    assert stages[0] == "load_model" and stages[-1] == "postprocess"


def test_tampered_policy_stops_analysis(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"x")
    changed = tmp_path / POLICY.name
    changed.write_bytes(POLICY.read_bytes() + b" ")
    monkeypatch.setenv("TTCUT_MOBILENET_SMALL_WEIGHTS", str(MODEL))
    monkeypatch.setenv("TTCUT_MOBILENET_SMALL_POLICY", str(changed))
    events = run_worker(monkeypatch, fast_request(video))
    assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"
