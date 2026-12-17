from __future__ import annotations

import io
import json
import sys
import textwrap
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker import mobilenet_analysis, mobilenet_sampling, worker
from ttcut_worker.errors import (
    DirectMLFallbackRequired,
    InferenceError,
    InvalidRequestError,
    ModelResourceError,
    VideoError,
)
from ttcut_worker.mobilenet_decoder import (
    ALGORITHM,
    CHECKPOINT_SHA256,
    CLIP_POLICY_ID,
    DECODER_ID,
    MODEL_ID,
    POLICY_FILENAME,
    POLICY_SHA256,
)
from ttcut_worker.mobilenet_onnx import INPUT_HEIGHT, INPUT_WIDTH, LoadedMobileNetV4, softmax
from ttcut_worker.request import validate_request

ROOT = Path(__file__).resolve().parents[2]
MODEL = ROOT / "resources/models/mobilenetv4_v2_ep08_fp32.onnx"
POLICY = ROOT / "resources/models" / POLICY_FILENAME


def fast_request(video: Path, **metadata) -> dict:
    return {
        "schema_version": 7,
        "task_id": "11111111-1111-4111-8111-111111111111",
        "video_path": str(video),
        "device": "cpu",
        "video_metadata": {
            "duration_seconds": 3.0,
            "fps": 30.0,
            "frame_count": 90,
            "variable_frame_rate": False,
            "width": 640,
            "height": 360,
            "hdr": False,
            **metadata,
        },
        "analysis_mode": "fast",
        "rally_recognition": {"method": "mobilenet_v4"},
        "sampling_fps": 6,
    }


def test_fast_request_is_strict(tmp_path):
    request = fast_request(tmp_path / "match.mp4")
    assert validate_request(request) is request
    with_stream_dur = fast_request(tmp_path / "match.mp4", video_duration_seconds=2.95)
    assert validate_request(with_stream_dur) is with_stream_dur
    with_null_stream_dur = fast_request(tmp_path / "match.mp4", video_duration_seconds=None)
    assert validate_request(with_null_stream_dur) is with_null_stream_dur

    # Legacy schema v6 / mobilenet_small requests must be rejected.
    with pytest.raises(InvalidRequestError):
        validate_request({**request, "schema_version": 6, "rally_recognition": {"method": "mobilenet_small"}})

    for change in (
        {"calibration_choice": {"method": "none"}},
        {"sampling_fps": 6.0},
        {"sampling_fps": 30},
        {"analysis_mode": "standard"},
        {"rally_recognition": {"method": "mobilenet_small"}},
        {"rally_recognition": {"method": "hybrid_motion_bounce"}},
        {"video_path": str(tmp_path / "match.avi")},
    ):
        with pytest.raises(InvalidRequestError):
            validate_request({**request, **change})
    for metadata in (
        {"width": 0},
        {"hdr": None},
        {"duration_seconds": True},
        {"video_duration_seconds": 0},
        {"video_duration_seconds": -1.0},
        {"extra": 1},
    ):
        with pytest.raises(InvalidRequestError):
            validate_request({**request, "video_metadata": {**request["video_metadata"], **metadata}})
    missing = {**request, "video_metadata": {k: v for k, v in request["video_metadata"].items() if k != "hdr"}}
    with pytest.raises(InvalidRequestError):
        validate_request(missing)


def test_center_4x3_crop_box_handles_landscape_portrait_odd_offset_and_tiny():
    assert mobilenet_sampling.center_4x3_crop_box(1920, 1080) == (1440, 1080, 240, 0)
    assert mobilenet_sampling.center_4x3_crop_box(854, 480) == (640, 480, 107, 0)
    assert mobilenet_sampling.center_4x3_crop_box(1080, 1920) == (1080, 810, 0, 555)
    assert mobilenet_sampling.center_4x3_crop_box(640, 360) == (480, 360, 80, 0)
    assert mobilenet_sampling.center_4x3_crop_box(1000, 1000) == (1000, 750, 0, 125)
    for invalid in ((0, 100), (100, 0), (3, 10), (10, 2)):
        with pytest.raises(VideoError):
            mobilenet_sampling.center_4x3_crop_box(*invalid)


def test_ffmpeg_command_matches_reference_filter_and_hdr_tonemap():
    command = mobilenet_sampling.ffmpeg_command("ffmpeg.exe", "in.mov", 854, 480, False)
    assert "-noautorotate" not in command
    assert command[command.index("-filter_threads") + 1] == "1"
    assert command[command.index("-pix_fmt") + 1] == "rgb24"
    assert command[command.index("-vf") + 1] == (
        "setpts=PTS-STARTPTS,fps=fps=6:start_time=0:round=near,"
        "crop=640:480:107:0,scale=340:255:flags=bicubic,format=rgb24"
    )
    hdr = mobilenet_sampling.ffmpeg_command("ffmpeg.exe", "in.mov", 1920, 1080, True)
    vf = hdr[hdr.index("-vf") + 1]
    assert "tonemap=tonemap=hable:desat=0" in vf
    assert vf.index("tonemap=tonemap=hable:desat=0") < vf.index("crop=1440:1080:240:0")


def test_ffmpeg_must_be_bundled_path(monkeypatch):
    monkeypatch.delenv("TTCUT_FFMPEG", raising=False)
    with pytest.raises(ModelResourceError):
        mobilenet_sampling.ffmpeg_executable()
    monkeypatch.setenv("TTCUT_FFMPEG", "ffmpeg")
    with pytest.raises(ModelResourceError):
        mobilenet_sampling.ffmpeg_executable()


def test_preprocess_normalizes_rgb24_directly_without_jpeg():
    rng = np.random.default_rng(3)
    frame = rng.integers(0, 256, (INPUT_HEIGHT, INPUT_WIDTH, 3), dtype=np.uint8)
    actual = mobilenet_sampling.preprocess(frame)
    expected = (
        (frame.astype(np.float32) / np.float32(255.0) - mobilenet_sampling.IMAGENET_MEAN)
        / mobilenet_sampling.IMAGENET_STD
    ).transpose(2, 0, 1)
    assert actual.shape == (3, INPUT_HEIGHT, INPUT_WIDTH) and actual.dtype == np.float32
    np.testing.assert_array_equal(actual, expected)
    with pytest.raises(VideoError):
        mobilenet_sampling.preprocess(np.zeros((256, 340, 3), dtype=np.uint8))


def fake_ffmpeg(monkeypatch, tmp_path, body: str) -> Path:
    script = tmp_path / "fake_ffmpeg.py"
    script.write_text(textwrap.dedent(body), encoding="utf-8")
    monkeypatch.setattr(mobilenet_sampling, "ffmpeg_executable", lambda: sys.executable)
    monkeypatch.setattr(mobilenet_sampling, "ffmpeg_command", lambda *_args: [sys.executable, str(script)])
    return script


def test_sampled_frames_reaps_ffmpeg_when_closed_early(monkeypatch, tmp_path):
    marker = tmp_path / "pid"
    frame_bytes = INPUT_WIDTH * INPUT_HEIGHT * 3
    fake_ffmpeg(monkeypatch, tmp_path, f"""
        import os, sys, time
        open({str(marker)!r}, "w").write(str(os.getpid()))
        frame = bytes({frame_bytes})
        while True:
            sys.stdout.buffer.write(frame); sys.stdout.buffer.flush()
            time.sleep(0.01)
    """)
    frames = mobilenet_sampling.sampled_frames(tmp_path / "in.mp4", 640, 360, False)
    assert next(frames).shape == (3, INPUT_HEIGHT, INPUT_WIDTH)
    frames.close()
    pid = int(marker.read_text())
    import os
    if sys.platform != "win32":
        with pytest.raises(OSError):
            os.waitpid(pid, os.WNOHANG)


@pytest.mark.parametrize("body", [
    f"import sys; sys.stdout.buffer.write(bytes({INPUT_WIDTH * INPUT_HEIGHT * 3 + 10}))",
    f"import sys; sys.stdout.buffer.write(bytes({INPUT_WIDTH * INPUT_HEIGHT * 3})); sys.stderr.write('bad'); sys.exit(1)",
])
def test_sampled_frames_report_truncation_and_decode_failures(monkeypatch, tmp_path, body):
    fake_ffmpeg(monkeypatch, tmp_path, body)
    with pytest.raises(VideoError):
        list(mobilenet_sampling.sampled_frames(tmp_path / "in.mp4", 640, 360, False))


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
    model = LoadedMobileNetV4(session, "directml", MODEL, batch_size=8)
    probabilities = model.probabilities([np.zeros((3, INPUT_HEIGHT, INPUT_WIDTH), np.float32)] * 3)
    assert session.shapes == [(8, 3, INPUT_HEIGHT, INPUT_WIDTH)]
    assert probabilities.shape == (3, 3)
    np.testing.assert_allclose(probabilities.sum(axis=1), 1, atol=1e-6)


def test_non_finite_and_bad_shape_outputs_fail_strictly():
    class NaNSession:
        def run(self, _names, _inputs):
            return [np.full((1, 3), np.nan, dtype=np.float32)]

    class BadShapeSession:
        def run(self, _names, _inputs):
            return [np.zeros((1, 2), dtype=np.float32)]

    x = np.zeros((1, 3, INPUT_HEIGHT, INPUT_WIDTH), np.float32)
    with pytest.raises(DirectMLFallbackRequired):
        LoadedMobileNetV4(NaNSession(), "directml", MODEL, batch_size=1).run(x)
    with pytest.raises(InferenceError):
        LoadedMobileNetV4(NaNSession(), "cpu", MODEL, batch_size=1).run(x)
    with pytest.raises(DirectMLFallbackRequired):
        LoadedMobileNetV4(BadShapeSession(), "directml", MODEL, batch_size=1).run(x)
    with pytest.raises(InferenceError):
        LoadedMobileNetV4(BadShapeSession(), "cpu", MODEL, batch_size=1).run(x)


def test_softmax_is_stable_and_validates_shape():
    values = softmax(np.array([[1000, 0, -1000]], dtype=np.float32))
    assert np.isfinite(values).all() and values[0, 0] == pytest.approx(1)
    with pytest.raises(InferenceError):
        softmax(np.array([[np.nan, 0.0, 0.0]], dtype=np.float32))
    with pytest.raises(InferenceError):
        softmax(np.zeros((2, 4), dtype=np.float32))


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
        return {"schema_version": 5, "rallies": []}

    monkeypatch.setattr(mobilenet_analysis, "analyze_mobilenet_v4", analyze)
    monkeypatch.setenv("TTCUT_DIRECTML_CACHE_DIR", str(tmp_path))
    events = run_worker(monkeypatch, {**fast_request(tmp_path / "in.mp4"), "device": "auto"})
    assert calls == [None, "1"]
    assert [event["stage"] for event in events if event["type"] == "progress"] == ["load_model", "provider_fallback", "load_model"]
    assert events[-1]["type"] == "result"


@pytest.mark.skipif(not MODEL.is_file(), reason="mobilenetv4_v2_ep08_fp32.onnx is a build product")
def test_analysis_produces_schema_v5_result_and_cross_batch_matches(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"not decoded by the fake sampler")
    monkeypatch.setenv("TTCUT_MOBILENET_V4_WEIGHTS", str(MODEL))
    monkeypatch.setenv("TTCUT_MOBILENET_V4_POLICY", str(POLICY))
    rng = np.random.default_rng(17)
    synthetic = [rng.standard_normal((3, INPUT_HEIGHT, INPUT_WIDTH)).astype(np.float32) for _ in range(19)]
    monkeypatch.setattr(mobilenet_analysis, "sampled_frames", lambda *_args: (f for f in synthetic))
    stages = []
    result = mobilenet_analysis.analyze_mobilenet_v4(
        validate_request(fast_request(video, video_duration_seconds=3.15, duration_seconds=3.2)),
        lambda stage, current, total: stages.append(stage),
    )
    assert result["schema_version"] == 5
    assert result["video"]["video_duration_seconds"] == pytest.approx(3.15)
    assert result["rally_recognition"] == {
        "method": "mobilenet_v4",
        "version": 1,
        "model_id": MODEL_ID,
        "decoder_id": DECODER_ID,
        "algorithm": ALGORITHM,
        "analysis_fps": 6,
        "clip_policy": {
            "id": CLIP_POLICY_ID,
            "keep_serve_only": False,
            "split_merge_max_gap_seconds": 1.5,
            "min_play_with_serve_seconds": 1.5,
            "min_play_without_serve_seconds": 2.0,
            "max_serve_lead_seconds": 2.5,
            "fallback_lead_seconds": 0.6,
            "post_roll_seconds": 0.2,
            "merge_tolerance_seconds": 1e-6,
        },
    }
    assert result["fast_model"]["model_id"] == MODEL_ID
    assert result["fast_model"]["checkpoint_sha256"] == CHECKPOINT_SHA256
    assert result["fast_model"]["config_sha256"] == POLICY_SHA256
    assert result["fast_model"]["provider"] == "cpu"
    assert result["fast_model"]["sampling_frame_count"] == 19
    assert result["fast_model"]["input_width"] == INPUT_WIDTH
    assert result["fast_model"]["input_height"] == INPUT_HEIGHT
    assert result["fast_model"]["preprocessing"] == mobilenet_sampling.PREPROCESSING
    assert "calibration" not in result
    assert stages[0] == "load_model" and stages[-1] == "postprocess"

    # Cross-batch invariance: batch=4 vs batch=16 on the same 19 frames.
    from ttcut_worker.mobilenet_onnx import load_mobilenet_v4
    loaded = load_mobilenet_v4(MODEL, "cpu")
    p16 = np.concatenate([loaded.probabilities(synthetic[i:i + 16]) for i in range(0, 19, 16)])
    p4 = np.concatenate([loaded.probabilities(synthetic[i:i + 4]) for i in range(0, 19, 4)])
    np.testing.assert_allclose(p16, p4, atol=1e-5)


def test_tampered_or_missing_resources_stop_analysis(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"x")
    changed = tmp_path / POLICY.name
    changed.write_bytes(POLICY.read_bytes() + b" ")
    monkeypatch.setenv("TTCUT_MOBILENET_V4_WEIGHTS", str(MODEL))
    monkeypatch.setenv("TTCUT_MOBILENET_V4_POLICY", str(changed))
    events = run_worker(monkeypatch, fast_request(video))
    assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"

    monkeypatch.delenv("TTCUT_MOBILENET_V4_WEIGHTS", raising=False)
    monkeypatch.setenv("TTCUT_MOBILENET_V4_POLICY", str(POLICY))
    events = run_worker(monkeypatch, fast_request(video))
    assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"
