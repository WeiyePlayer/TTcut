"""Calibration-free fast analysis: TableNet D2 view choice, then 6 Hz MobileNetV4 + Balanced Viterbi + C5.

The whole video uses one rally-model view. Before the scan, TableNet D2 looks at twelve
frames and keeps the centre 4:3 window only when the table sits safely inside it; any doubt,
including a failed D2 inference, keeps the full frame. Only the chosen view is decoded and
scored, so the scan costs the same as a single-view analysis.
"""
from __future__ import annotations

import os
import queue
import threading
import time
from pathlib import Path
from typing import Callable

import numpy as np

from . import tablenet_d2
from .errors import DirectMLFallbackRequired, ModelResourceError, VideoError
from .mobilenet_decoder import (
    ALGORITHM,
    CHECKPOINT_SHA256,
    CLIP_POLICY_ID,
    DECODER_ID,
    FALLBACK_LEAD_SECONDS,
    KEEP_SERVE_ONLY,
    MAX_SERVE_LEAD_SECONDS,
    MERGE_TOLERANCE_SECONDS,
    MIN_PLAY_WITH_SERVE_SECONDS,
    MIN_PLAY_WITHOUT_SERVE_SECONDS,
    MODEL_ID,
    POLICY_FILENAME,
    POLICY_SHA256,
    POST_ROLL_SECONDS,
    SPLIT_MERGE_MAX_GAP_SECONDS,
    load_policy,
    recognize,
    ttcut_rallies,
)
from .mobilenet_onnx import load_mobilenet_v4
from .mobilenet_sampling import (
    CENTER_4X3,
    FULL_FRAME,
    SAMPLING_FPS,
    center_4x3_crop_box,
    input_size,
    preprocessing_id,
    sampled_frames,
)
from .video import validate_video_path

Progress = Callable[[str, int, int], None]
PROGRESS_INTERVAL_SECONDS = 0.5


def _environment_path(name: str) -> Path:
    value = os.environ.get(name, "").strip()
    if not value:
        raise ModelResourceError(f"{name} is not configured.")
    return Path(value)


def _file_identity(path: Path) -> tuple[int, int]:
    value = path.stat()
    return value.st_size, value.st_mtime_ns


WEIGHT_VARIABLES = {CENTER_4X3: "TTCUT_RALLY_4X3_WEIGHTS", FULL_FRAME: "TTCUT_RALLY_FULL_WEIGHTS"}


def _view_record(decision: dict, model: dict, timing: dict, samples: list[dict] | None = None,
                 error: str | None = None) -> dict:
    record = {
        "method": tablenet_d2.VIEW_METHOD,
        "model": model,
        "constants": dict(tablenet_d2.VIEW_CONSTANTS),
        "crop_window": decision["crop_window"],
        "width_threshold": decision["width_threshold"],
        "samples": [],
        "segments": decision["segments"],
        "reliable_count": decision["reliable_count"],
        "camera_changes": decision["camera_changes"],
        "crop_votes": decision["crop_votes"],
        "view": decision["view"],
        "reason": decision["reason"],
        "timing": timing,
    }
    for index, value in enumerate(decision["samples"]):
        sample = samples[index] if samples else {}
        entry = {
            "index": index,
            "requested_time_seconds": sample.get("requested_time_seconds"),
            "actual_time_seconds": sample.get("actual_time_seconds"),
            **value,
        }
        if sample.get("failure_reason"):  # decode-level reasons (duplicate_pts, missing_frame) win
            entry["failure_reason"] = sample["failure_reason"]
        record["samples"].append(entry)
    if error:
        record["error"] = error[:2000]
    return record


def select_rally_view(video: Path, width: int, height: int, duration: float, hdr: bool, progress: Progress) -> dict:
    """Choose the rally-model view once for the whole video (section 5 of docs/fast-mode-v3-c5.md)."""
    x0, x1, y0, y1 = tablenet_d2.crop_window(width, height)
    empty = {
        "crop_window": {"x0": x0, "x1": x1, "y0": y0, "y1": y1},
        "width_threshold": tablenet_d2.width_threshold(x1 - x0),
        "samples": [], "segments": [], "reliable_count": 0, "camera_changes": 0, "crop_votes": 0,
    }
    model_info = {"id": tablenet_d2.MODEL_ID, "checkpoint_sha256": tablenet_d2.CHECKPOINT_SHA256,
                  "model_filename": None, "model_sha256": None}
    total = 2 * tablenet_d2.SAMPLE_COUNT
    progress("view_selection", 0, total)
    if tablenet_d2.crop_equals_frame(width, height):
        progress("view_selection", total, total)
        return _view_record({**empty, "view": CENTER_4X3, "reason": "crop_equals_frame"}, model_info,
                            {"model_load_seconds": 0.0, "sampling_seconds": 0.0, "inference_seconds": 0.0})
    # A missing or unloadable model is a component error, never a silent fallback.
    model = tablenet_d2.load_model(tablenet_d2.configured_model_path())
    model_info.update(model_filename=model.model_path.name, model_sha256=model.model_sha256)

    def staged(stage: str, current: int, _total: int) -> None:
        offset = 0 if stage == "table_sampling" else tablenet_d2.SAMPLE_COUNT
        progress("view_selection", offset + current, total)

    timing = {"model_load_seconds": model.load_seconds, "sampling_seconds": 0.0, "inference_seconds": 0.0}
    samples: list[dict] | None = None
    try:
        started = time.perf_counter()
        samples = tablenet_d2.decode_samples(video, duration, hdr, staged)
        timing["sampling_seconds"] = time.perf_counter() - started
        started = time.perf_counter()
        predictions = tablenet_d2.run_samples(model, samples, staged)
        timing["inference_seconds"] = time.perf_counter() - started
        decision = tablenet_d2.select_view(predictions, width, height)
    except Exception as exc:  # One bad video keeps the safe full frame and records why.
        progress("view_selection", total, total)
        if samples is None:
            samples = [{"requested_time_seconds": seconds, "actual_time_seconds": None, "failure_reason": None}
                       for seconds in tablenet_d2.sample_times(duration)]
        # Every sample is recorded so the v6 contract can check the twelve positions.
        failed = [{"reliable": False, "failure_reason": "inference_error",
                   "left": None, "right": None, "top": None, "bottom": None} for _ in samples]
        return _view_record({**empty, "samples": failed, "view": FULL_FRAME, "reason": "inference_error"},
                            model_info, timing, samples, f"{type(exc).__name__}: {exc}")
    progress("view_selection", total, total)
    return _view_record(decision, model_info, timing, samples)


def analyze_mobilenet_v4(request: dict, progress: Progress) -> dict:
    metadata = request["video_metadata"]
    video = validate_video_path(request["video_path"])
    identity = _file_identity(video)
    policy_path = _environment_path("TTCUT_RALLY_POLICY")
    if policy_path.name != POLICY_FILENAME:
        raise ModelResourceError("Bundled rally policy has an unexpected filename.")
    policy = load_policy(policy_path)
    width, height = metadata["width"], metadata["height"]
    hdr = bool(metadata.get("hdr", False))
    center_4x3_crop_box(width, height)

    duration = float(metadata["duration_seconds"])
    raw_video_duration = metadata.get("video_duration_seconds")
    video_duration = float(raw_video_duration) if raw_video_duration is not None else None
    stream_duration = min(video_duration, duration) if video_duration is not None and video_duration > 0 else duration

    for variable in WEIGHT_VARIABLES.values():
        if not _environment_path(variable).is_file():
            raise ModelResourceError(f"Bundled fast-mode rally model is missing: {variable}")
    view_selection = select_rally_view(video, width, height, stream_duration, hdr, progress)
    weights = _environment_path(WEIGHT_VARIABLES[view_selection["view"]])

    try:
        return _scan(request, progress, video, identity, policy, view_selection, weights, hdr, duration,
                     video_duration, stream_duration)
    except DirectMLFallbackRequired as fallback:
        fallback.model_path = str(weights)  # remembered per model file by the provider fallback
        raise


def _scan(request: dict, progress: Progress, video: Path, identity, policy: dict, view_selection: dict,
          weights: Path, hdr: bool, duration: float, video_duration: float | None,
          stream_duration: float) -> dict:
    metadata = request["video_metadata"]
    width, height = metadata["width"], metadata["height"]
    view = view_selection["view"]
    input_width, input_height = input_size(view)
    progress("load_model", 0, 1)
    model = load_mobilenet_v4(weights, request["device"], input_height, input_width)
    progress("load_model", 1, 1)

    total = max(1, round(stream_duration * SAMPLING_FPS))
    chunks: list[np.ndarray] = []
    count = 0
    last_report = 0.0
    batch_queue: queue.Queue[tuple[str, object]] = queue.Queue(maxsize=2)
    stop_event = threading.Event()
    batch_size = model.batch_size

    def _put(item: tuple[str, object]) -> bool:
        while not stop_event.is_set():
            try:
                batch_queue.put(item, timeout=0.05)
                return True
            except queue.Full:
                continue
        return False

    def _produce() -> None:
        frames = sampled_frames(video, width, height, hdr, view)
        pending: list[np.ndarray] = []
        try:
            for frame in frames:
                if stop_event.is_set():
                    return
                pending.append(frame)
                if len(pending) == batch_size:
                    if not _put(("batch", pending)):
                        return
                    pending = []
            if pending and not stop_event.is_set():
                if not _put(("batch", pending)):
                    return
            _put(("done", None))
        except BaseException as exc:
            _put(("error", exc))
        finally:
            close = getattr(frames, "close", None)
            if callable(close):
                close()

    producer = threading.Thread(target=_produce, name="ttcut-mobilenet-reader", daemon=True)
    producer.start()
    try:
        while True:
            kind, payload = batch_queue.get()
            if kind == "done":
                break
            if kind == "error":
                raise payload  # type: ignore[misc]
            batch = payload  # type: ignore[assignment]
            chunks.append(model.probabilities(batch))
            count += len(batch)
            now = time.monotonic()
            if now - last_report >= PROGRESS_INTERVAL_SECONDS:
                progress("analysis", count, max(count, total))
                last_report = now
    finally:
        stop_event.set()
        while True:
            try:
                batch_queue.get_nowait()
            except queue.Empty:
                break
        producer.join()
    if not count:
        raise VideoError("The video contains no decodable frames.")
    progress("analysis", count, count)
    if _file_identity(video) != identity:
        raise VideoError("The source video changed during analysis.")

    progress("postprocess", 0, 1)
    # Reference scores are float32 softmax values promoted to float64 for decoding.
    raw = np.concatenate(chunks).astype(np.float64)
    recognized = recognize(raw, float(SAMPLING_FPS), policy)
    segments, rallies = ttcut_rallies(recognized, stream_duration)
    progress("postprocess", 1, 1)

    fast_model = {
        "model_id": MODEL_ID,
        "checkpoint_sha256": CHECKPOINT_SHA256,
        "config_sha256": POLICY_SHA256,
        "decoder_id": DECODER_ID,
        "view": view,
        "preprocessing": preprocessing_id(hdr, view),
        "engine": "onnx",
        "provider": model.provider,
        "model_filename": weights.name,
        "model_sha256": model.model_sha256,
        "runtime_version": model.runtime_version,
        "batch_size": model.batch_size,
        "precision": "float32",
        "sampling_fps": SAMPLING_FPS,
        "sampling_frame_count": count,
        "input_width": input_width,
        "input_height": input_height,
    }
    if model.fallback_reason:
        fast_model["fallback_reason"] = model.fallback_reason[:2000]

    video_payload = {
        "path": str(video),
        "duration_seconds": duration,
        "width": width,
        "height": height,
        "fps": float(metadata["fps"]),
        "variable_frame_rate": bool(metadata["variable_frame_rate"]),
        "video_codec": "unknown",
        "audio_codec": None,
        "container": video.suffix.lower().lstrip("."),
        "frame_count": metadata["frame_count"],
    }
    if video_duration is not None:
        video_payload["video_duration_seconds"] = video_duration

    return {
        "schema_version": 6,
        "video": video_payload,
        "rallies": rallies,
        "segments": segments,
        "rally_recognition": {
            "method": "mobilenet_v4",
            "version": 2,
            "model_id": MODEL_ID,
            "decoder_id": DECODER_ID,
            "algorithm": ALGORITHM,
            "analysis_fps": SAMPLING_FPS,
            "clip_policy": {
                "id": CLIP_POLICY_ID,
                "keep_serve_only": KEEP_SERVE_ONLY,
                "split_merge_max_gap_seconds": SPLIT_MERGE_MAX_GAP_SECONDS,
                "min_play_with_serve_seconds": MIN_PLAY_WITH_SERVE_SECONDS,
                "min_play_without_serve_seconds": MIN_PLAY_WITHOUT_SERVE_SECONDS,
                "max_serve_lead_seconds": MAX_SERVE_LEAD_SECONDS,
                "fallback_lead_seconds": FALLBACK_LEAD_SECONDS,
                "post_roll_seconds": POST_ROLL_SECONDS,
                "merge_tolerance_seconds": MERGE_TOLERANCE_SECONDS,
            },
            "view_selection": view_selection,
        },
        "fast_model": fast_model,
    }
