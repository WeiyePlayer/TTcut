from __future__ import annotations

import io
import json
import sys
import textwrap
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker import mobilenet_analysis, mobilenet_sampling, tablenet_d2, worker
from ttcut_worker.errors import (
    DirectMLFallbackRequired,
    InferenceError,
    InvalidRequestError,
    ModelResourceError,
    TableModelResourceError,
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
MODEL = ROOT / "resources/models/mobilenetv4_dual1250_4x3_fp32.onnx"
FULL_MODEL = ROOT / "resources/models/mobilenetv4_dual1250_full_fp32.onnx"
D2_MODEL = ROOT / "resources/models/tablenet_d2.onnx"
POLICY = ROOT / "resources/models" / POLICY_FILENAME
FULL_WIDTH, FULL_HEIGHT = mobilenet_sampling.INPUT_SIZES["full_frame"]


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


def test_full_frame_command_fits_and_pads_without_cropping():
    command = mobilenet_sampling.ffmpeg_command("ffmpeg.exe", "in.mov", 1920, 1080, True, "full_frame")
    vf = command[command.index("-vf") + 1]
    assert vf == (
        "setpts=PTS-STARTPTS,fps=fps=6:start_time=0:round=near,"
        + mobilenet_sampling.HDR_TONEMAP + ","
        "scale=448:252:force_original_aspect_ratio=decrease:flags=bicubic,"
        "pad=448:252:(ow-iw)/2:(oh-ih)/2:black,format=rgb24"
    )
    assert "crop=" not in vf
    assert mobilenet_sampling.preprocessing_id(False, "full_frame") == (
        "ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1"
    )
    assert mobilenet_sampling.preprocessing_id(True, "full_frame") == (
        "ffmpeg_setpts_fps6_near_hable_fullfit_bicubic_448x252_pad0_imagenet_v1"
    )
    assert mobilenet_sampling.preprocessing_id(False) == mobilenet_sampling.PREPROCESSING
    with pytest.raises(VideoError):
        mobilenet_sampling.input_size("letterbox")


@pytest.mark.skipif(not __import__("shutil").which("ffmpeg"), reason="needs a local FFmpeg")
@pytest.mark.parametrize(("size", "content"), [((640, 360), (0, 448, 0, 252)), ((640, 480), (56, 392, 0, 252))])
def test_full_frame_sampling_letterboxes_with_black(monkeypatch, tmp_path, size, content):
    import shutil
    import subprocess

    video = tmp_path / "white.mp4"
    subprocess.run([
        shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", f"color=white:s={size[0]}x{size[1]}:d=1:r=30",
        "-pix_fmt", "yuv444p", "-c:v", "libx264", "-qp", "0", str(video),
    ], check=True)
    monkeypatch.setattr(mobilenet_sampling, "ffmpeg_executable", lambda: shutil.which("ffmpeg"))
    frames = list(mobilenet_sampling.sampled_frames(video, size[0], size[1], False, "full_frame"))
    assert len(frames) == 6 and frames[0].shape == (3, FULL_HEIGHT, FULL_WIDTH)
    std = mobilenet_sampling.IMAGENET_STD.reshape(3, 1, 1)
    rgb = frames[0] * std + mobilenet_sampling.IMAGENET_MEAN.reshape(3, 1, 1)
    x0, x1, y0, y1 = content
    assert rgb[:, y0:y1, x0 + 1:x1 - 1].min() > 0.95
    if x0:
        assert rgb[:, :, : x0 - 1].max() < 0.02 and rgb[:, :, x1 + 1:].max() < 0.02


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
            error = DirectMLFallbackRequired("injected")
            error.model_path = str(FULL_MODEL)
            raise error
        return {"schema_version": 6, "rallies": []}

    remembered = []
    import ttcut_worker.directml_probe as probe
    monkeypatch.setattr(probe, "remember_failure", lambda model, reason: remembered.append(model))
    monkeypatch.setattr(mobilenet_analysis, "analyze_mobilenet_v4", analyze)
    monkeypatch.setenv("TTCUT_DIRECTML_CACHE_DIR", str(tmp_path))
    events = run_worker(monkeypatch, {**fast_request(tmp_path / "in.mp4"), "device": "auto"})
    assert calls == [None, "1"]
    assert remembered == [str(FULL_MODEL)]
    assert [event["stage"] for event in events if event["type"] == "progress"] == ["load_model", "provider_fallback", "load_model"]
    assert events[-1]["type"] == "result"


def d2_prediction(left: float, right: float, width: int = 640, height: int = 360, reliable: bool = True) -> dict:
    corners = [[left * width, 0.4 * height], [right * width, 0.4 * height],
               [right * width, 0.8 * height], [left * width, 0.8 * height]]
    return {
        "presence": 0.99 if reliable else 0.1, "truncation": 0.01, "quad_valid": True,
        "corner_scores": [0.9] * 4, "corners": corners, "failure_reason": None if reliable else "table_absent",
    }


def fake_d2(monkeypatch, predictions, *, fail: Exception | None = None):
    calls = []

    class Model:
        model_path = D2_MODEL
        model_sha256 = "d" * 64
        load_seconds = 0.01

    def decode(video, duration, hdr, progress):
        calls.append(("decode", duration, hdr))
        progress("table_sampling", 12, 12)
        return [{"index": i, "requested_time_seconds": float(i), "actual_time_seconds": float(i),
                 "frame": None, "failure_reason": None} for i in range(12)]

    def run(model, samples, progress):
        if fail:
            raise fail
        progress("table_inference", 12, 12)
        return predictions

    monkeypatch.setattr(tablenet_d2, "load_model", lambda path: calls.append(("load", str(path))) or Model())
    monkeypatch.setattr(tablenet_d2, "decode_samples", decode)
    monkeypatch.setattr(tablenet_d2, "run_samples", run)
    return calls


def fast_environment(monkeypatch):
    monkeypatch.setenv("TTCUT_RALLY_4X3_WEIGHTS", str(MODEL))
    monkeypatch.setenv("TTCUT_RALLY_FULL_WEIGHTS", str(FULL_MODEL))
    monkeypatch.setenv("TTCUT_TABLENET_D2_WEIGHTS", str(D2_MODEL))
    monkeypatch.setenv("TTCUT_RALLY_POLICY", str(POLICY))


@pytest.mark.parametrize(("predictions", "view", "reason"), [
    ([None] * 12, "full_frame", "too_few_reliable_frames"),
    ([d2_prediction(0.30, 0.70)] * 12, "center_4x3", "table_inside_crop"),
    ([d2_prediction(0.3445, 0.8153)] * 12, "full_frame", "table_off_center"),
    ([d2_prediction(0.15, 0.85)] * 12, "full_frame", "table_too_wide"),
    ([d2_prediction(0.30, 0.70)] * 6 + [d2_prediction(0.14, 0.60)] * 6, "full_frame", "table_near_crop_edge"),
])
def test_view_selection_feeds_one_scan_in_the_chosen_view(monkeypatch, tmp_path, predictions, view, reason):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"not decoded by the fake sampler")
    fast_environment(monkeypatch)
    fake_d2(monkeypatch, predictions)
    width, height = mobilenet_sampling.INPUT_SIZES[view]
    scans = []

    def frames(_video, _w, _h, _hdr, chosen):
        scans.append(chosen)
        return (np.zeros((3, height, width), np.float32) for _ in range(5))

    class Model:
        provider, batch_size, fallback_reason, runtime_version = "cpu", 16, "", "1.24.3"
        model_sha256 = "e" * 64

        def probabilities(self, batch):
            return np.tile([[0.05, 0.05, 0.9]], (len(batch), 1)).astype(np.float32)

    loaded = []
    monkeypatch.setattr(mobilenet_analysis, "sampled_frames", frames)
    monkeypatch.setattr(mobilenet_analysis, "load_mobilenet_v4",
                        lambda path, device, h, w: loaded.append((Path(path).name, h, w)) or Model())
    stages = []
    result = mobilenet_analysis.analyze_mobilenet_v4(
        validate_request(fast_request(video)), lambda stage, current, total: stages.append(stage),
    )
    selection = result["rally_recognition"]["view_selection"]
    assert (selection["view"], selection["reason"]) == (view, reason)
    assert scans == [view]
    assert loaded == [((MODEL if view == "center_4x3" else FULL_MODEL).name, height, width)]
    assert result["fast_model"]["view"] == view
    assert result["fast_model"]["model_filename"] == loaded[0][0]
    assert (result["fast_model"]["input_width"], result["fast_model"]["input_height"]) == (width, height)
    assert result["fast_model"]["preprocessing"] == mobilenet_sampling.preprocessing_id(False, view)
    assert len(selection["samples"]) == 12 and selection["method"] == "tablenet_d2_video_v2"
    assert selection["model"]["model_sha256"] == "d" * 64
    assert selection["constants"]["min_crop_votes"] == 7
    assert stages[0] == "view_selection" and stages.index("load_model") > stages.index("view_selection")


def test_crop_equals_frame_skips_d2_and_inference_error_keeps_full_frame(monkeypatch, tmp_path):
    progress = lambda *_args: None  # noqa: E731
    calls = fake_d2(monkeypatch, [None] * 12)
    chosen = mobilenet_analysis.select_rally_view(tmp_path / "a.mp4", 640, 480, 10.0, False, progress)
    assert (chosen["view"], chosen["reason"], chosen["samples"]) == ("center_4x3", "crop_equals_frame", [])
    assert calls == []
    monkeypatch.setenv("TTCUT_TABLENET_D2_WEIGHTS", str(D2_MODEL))
    fake_d2(monkeypatch, None, fail=RuntimeError("bad frame"))
    chosen = mobilenet_analysis.select_rally_view(tmp_path / "a.mp4", 1920, 1080, 10.0, True, progress)
    assert (chosen["view"], chosen["reason"]) == ("full_frame", "inference_error")
    assert "bad frame" in chosen["error"]
    assert len(chosen["samples"]) == 12 and chosen["reliable_count"] == 0
    assert {sample["failure_reason"] for sample in chosen["samples"]} == {"inference_error"}
    assert chosen["samples"][1]["actual_time_seconds"] == 1.0
    # A decode failure still records the twelve requested positions.
    def broken(*_args):
        raise RuntimeError("seek failed")
    monkeypatch.setattr(tablenet_d2, "decode_samples", broken)
    chosen = mobilenet_analysis.select_rally_view(tmp_path / "a.mp4", 1920, 1080, 12.0, False, progress)
    assert chosen["reason"] == "inference_error" and len(chosen["samples"]) == 12
    assert chosen["samples"][0]["requested_time_seconds"] == pytest.approx(0.5)
    assert chosen["samples"][0]["actual_time_seconds"] is None


def test_missing_d2_model_is_a_component_error(monkeypatch, tmp_path):
    monkeypatch.setenv("TTCUT_TABLENET_D2_WEIGHTS", str(tmp_path / "missing.onnx"))
    with pytest.raises(TableModelResourceError):
        mobilenet_analysis.select_rally_view(tmp_path / "a.mp4", 1920, 1080, 10.0, False, lambda *_a: None)


@pytest.mark.skipif(not (MODEL.is_file() and FULL_MODEL.is_file()), reason="dual ONNX files are build products")
def test_analysis_produces_schema_v6_result_and_cross_batch_matches(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"not decoded by the fake sampler")
    fast_environment(monkeypatch)
    fake_d2(monkeypatch, [d2_prediction(0.30, 0.70)] * 12)
    rng = np.random.default_rng(17)
    synthetic = [rng.standard_normal((3, INPUT_HEIGHT, INPUT_WIDTH)).astype(np.float32) for _ in range(19)]
    monkeypatch.setattr(mobilenet_analysis, "sampled_frames", lambda *_args: (f for f in synthetic))
    stages = []
    result = mobilenet_analysis.analyze_mobilenet_v4(
        validate_request(fast_request(video, video_duration_seconds=3.15, duration_seconds=3.2)),
        lambda stage, current, total: stages.append(stage),
    )
    assert result["schema_version"] == 6
    assert result["video"]["video_duration_seconds"] == pytest.approx(3.15)
    recognition = dict(result["rally_recognition"])
    assert recognition.pop("view_selection")["view"] == "center_4x3"
    assert recognition == {
        "method": "mobilenet_v4",
        "version": 2,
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
            "max_serve_lead_seconds": 1.5,
            "fallback_lead_seconds": 0.6,
            "post_roll_seconds": 0.2,
            "merge_tolerance_seconds": 1e-6,
        },
    }
    assert CLIP_POLICY_ID == "c5_v1"
    assert result["fast_model"]["model_id"] == MODEL_ID == "mobilenetv4_conv_medium_dual_s1250_ema"
    assert result["fast_model"]["checkpoint_sha256"] == CHECKPOINT_SHA256
    assert result["fast_model"]["config_sha256"] == POLICY_SHA256
    assert result["fast_model"]["provider"] == "cpu"
    assert result["fast_model"]["sampling_frame_count"] == 19
    assert result["fast_model"]["input_width"] == INPUT_WIDTH
    assert result["fast_model"]["input_height"] == INPUT_HEIGHT
    assert result["fast_model"]["preprocessing"] == mobilenet_sampling.PREPROCESSING
    assert "calibration" not in result
    assert stages[0] == "view_selection" and stages[-1] == "postprocess"

    # Cross-batch invariance for both views: batch=4 vs batch=16 on the same frames.
    from ttcut_worker.mobilenet_onnx import load_mobilenet_v4
    for path, (width, height) in ((MODEL, (INPUT_WIDTH, INPUT_HEIGHT)), (FULL_MODEL, (FULL_WIDTH, FULL_HEIGHT))):
        frames = [rng.standard_normal((3, height, width)).astype(np.float32) for _ in range(19)]
        loaded = load_mobilenet_v4(path, "cpu", height, width)
        p16 = np.concatenate([loaded.probabilities(frames[i:i + 16]) for i in range(0, 19, 16)])
        p4 = np.concatenate([loaded.probabilities(frames[i:i + 4]) for i in range(0, 19, 4)])
        np.testing.assert_allclose(p16, p4, atol=1e-5)


def test_tampered_or_missing_resources_stop_analysis(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"x")
    changed = tmp_path / POLICY.name
    changed.write_bytes(POLICY.read_bytes() + b" ")
    fast_environment(monkeypatch)
    monkeypatch.setenv("TTCUT_RALLY_POLICY", str(changed))
    events = run_worker(monkeypatch, fast_request(video))
    assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"

    for variable in ("TTCUT_RALLY_4X3_WEIGHTS", "TTCUT_RALLY_FULL_WEIGHTS"):
        fast_environment(monkeypatch)
        monkeypatch.delenv(variable, raising=False)
        events = run_worker(monkeypatch, fast_request(video))
        assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"

    # The old ep08 policy is no longer accepted, even under the new variable.
    fast_environment(monkeypatch)
    old = tmp_path / "rally_decoder_v4_balanced_viterbi_ep08_6fps.json"
    old.write_text("{}", encoding="utf-8")
    monkeypatch.setenv("TTCUT_RALLY_POLICY", str(old))
    events = run_worker(monkeypatch, fast_request(video))
    assert events[-1]["type"] == "error" and events[-1]["code"] == "MODEL_RESOURCE_ERROR"


def test_mobilenet_preprocess_lut_is_bit_exact():
    rng = np.random.default_rng(13)
    for view, (width, height) in mobilenet_sampling.INPUT_SIZES.items():
        rgb = rng.integers(0, 256, (height, width, 3), dtype=np.uint8)
        expected = np.ascontiguousarray(
            np.transpose(
                (rgb.astype(np.float32) / np.float32(255.0) - mobilenet_sampling.IMAGENET_MEAN)
                / mobilenet_sampling.IMAGENET_STD,
                (2, 0, 1),
            )
        )
        np.testing.assert_array_equal(mobilenet_sampling.preprocess(rgb, view), expected)


def test_mobilenet_scan_closes_frame_stream_when_inference_fails(monkeypatch, tmp_path):
    video = tmp_path / "match.mp4"
    video.write_bytes(b"x")
    fast_environment(monkeypatch)
    fake_d2(monkeypatch, [d2_prediction(0.3, 0.7)] * 12)
    closed = []

    def failing_stream(*_args, **_kwargs):
        try:
            for _ in range(100):
                yield np.zeros((3, INPUT_HEIGHT, INPUT_WIDTH), dtype=np.float32)
        finally:
            closed.append(True)

    class FailingModel:
        batch_size = 4
        provider = "cpu"
        model_sha256 = "0" * 64
        load_seconds = 0.01

        def probabilities(self, _frames):
            raise InferenceError("injected mid-stream failure")

    monkeypatch.setattr(mobilenet_analysis, "sampled_frames", failing_stream)
    monkeypatch.setattr(mobilenet_analysis, "load_mobilenet_v4", lambda *_a, **_k: FailingModel())
    with pytest.raises(InferenceError, match="injected mid-stream failure"):
        mobilenet_analysis.analyze_mobilenet_v4(fast_request(video), lambda *_a: None)
    assert closed == [True]
