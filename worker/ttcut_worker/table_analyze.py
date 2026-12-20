"""Standard-mode automatic table calibration with TableNet D2 (``frozen_D2_v1``).

Twelve centre samples are decoded in display orientation, each frame is decoded by D2, and
the median of the mutually consistent reliable frames becomes the four calibration corners
(``tablenet_d2_median_v1``). Every rejection raises ``AutoCalibrationError`` so the task is
handed to manual calibration; a missing or unloadable model raises
``TableModelResourceError``. The old 13-point peak clustering is gone.
"""
from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from . import tablenet_d2
from .calibration import TableCalibration
from .errors import AutoCalibrationError, CalibrationError, TableModelResourceError, VideoError

ProgressCallback = Callable[[str, int, int], None]

MAX_SEEK_FORWARD_SECONDS = 10.0
SEEK_PREROLL_SECONDS = (0.0, 0.5, 2.0, 5.0)


def _capture_position(
    capture,
    fps: float,
) -> tuple[int, float]:
    next_frame = float(capture.get(cv2.CAP_PROP_POS_FRAMES))
    frame_index = max(0, int(round(next_frame)) - 1) if math.isfinite(next_frame) else 0
    timestamp = float(capture.get(cv2.CAP_PROP_POS_MSEC)) / 1000.0
    if not math.isfinite(timestamp) or timestamp < 0 or (timestamp == 0 and frame_index > 0):
        timestamp = frame_index / fps
    return frame_index, timestamp


def _seek_and_decode(
    capture,
    *,
    target_frame_index: int | None,
    target_time_seconds: float,
    fps: float,
) -> tuple[int, float, np.ndarray, int, str, float]:
    seek_method = "frame" if target_frame_index is not None else "time"
    seek_property = cv2.CAP_PROP_POS_FRAMES if seek_method == "frame" else cv2.CAP_PROP_POS_MSEC
    max_forward_frames = max(1, int(math.ceil(fps * MAX_SEEK_FORWARD_SECONDS)))
    position_tolerance = max(2.0 / fps, 0.05)
    decoded_total = 0
    attempted_values: set[float] = set()
    last_position: tuple[int, float] | None = None

    # OpenCV/FFmpeg seeks may land after the requested PTS on HEVC/VFR media.
    # Retry from progressively earlier positions and decode forward instead of
    # failing the entire analysis on the first overshoot.
    for preroll_seconds in SEEK_PREROLL_SECONDS:
        seek_value = (
            float(max(0, target_frame_index - int(math.ceil(preroll_seconds * fps))))
            if target_frame_index is not None
            else max(0.0, target_time_seconds - preroll_seconds) * 1000.0
        )
        if seek_value in attempted_values:
            continue
        attempted_values.add(seek_value)
        if not capture.set(seek_property, seek_value):
            continue

        decoded = 0
        while decoded < max_forward_frames:
            ok, frame = capture.read()
            if not ok or frame is None:
                break
            decoded += 1
            decoded_total += 1
            frame_index, timestamp = _capture_position(capture, fps)
            last_position = (frame_index, timestamp)
            if target_frame_index is not None:
                if frame_index < target_frame_index:
                    continue
                position_error = abs(frame_index - target_frame_index) / fps
                if position_error <= position_tolerance:
                    return frame_index, timestamp, frame, decoded_total, seek_method, position_error
                break

            half_frame = 0.5 / fps
            if timestamp + half_frame < target_time_seconds:
                continue
            position_error = abs(timestamp - target_time_seconds)
            if position_error <= position_tolerance:
                return frame_index, timestamp, frame, decoded_total, seek_method, position_error
            break

    target = f"frame {target_frame_index}" if target_frame_index is not None else f"time {target_time_seconds:.6f}s"
    actual = (
        f"frame {last_position[0]} at {last_position[1]:.6f}s"
        if last_position is not None
        else "no decoded frame"
    )
    raise AutoCalibrationError(
        f"Automatic calibration could not reach {target} after bounded pre-roll retries; last position: {actual}."
    )


def _frame_size(samples: list[dict]) -> tuple[int, int]:
    sizes = {sample["frame"].shape[1::-1] for sample in samples if sample.get("frame") is not None}
    if not sizes:
        raise AutoCalibrationError("Automatic calibration could not decode any table sample.")
    if len(sizes) != 1:
        raise AutoCalibrationError("Automatic calibration samples have inconsistent frame sizes.")
    width, height = next(iter(sizes))
    return int(width), int(height)


def analyze_table(
    video_path: str | Path,
    weight_path: str | Path,
    requested_device: str,
    video_metadata: dict,
    progress_callback: ProgressCallback,
) -> tuple[TableCalibration, dict]:
    """Return the automatic calibration and its ``table_analysis`` v4 record.

    D2 always runs on the CPU provider; ``requested_device`` only selects the analysis that
    follows.
    """
    del requested_device
    duration = float(video_metadata["duration_seconds"])
    if not math.isfinite(duration) or duration <= 0:
        raise AutoCalibrationError("Video metadata is incomplete for automatic calibration.")
    hdr = bool(video_metadata.get("hdr", False))

    progress_callback("table_model", 0, 1)
    model = tablenet_d2.load_model(weight_path)
    progress_callback("table_model", 1, 1)

    started = time.perf_counter()
    try:
        samples = tablenet_d2.decode_samples(Path(video_path), duration, hdr, progress_callback)
    except VideoError as exc:
        raise AutoCalibrationError(f"Automatic calibration could not decode the video: {exc}") from exc
    sampling_seconds = time.perf_counter() - started
    width, height = _frame_size(samples)

    started = time.perf_counter()
    try:
        predictions = tablenet_d2.run_samples(model, samples, progress_callback)
    except Exception as exc:
        raise AutoCalibrationError("Automatic table calibration failed during TableNet D2 inference.") from exc
    inference_seconds = time.perf_counter() - started

    record = {
        "schema_version": 4,
        "model": {
            "id": tablenet_d2.MODEL_ID,
            "version": tablenet_d2.FROZEN_VERSION,
            "filename": tablenet_d2.ONNX_FILENAME,
            "checkpoint_sha256": tablenet_d2.CHECKPOINT_SHA256,
        },
        "device": "cpu",
        "provider": "cpu",
        "model_sha256": model.model_sha256,
        "runtime_version": model.runtime_version,
        "model_load_seconds": model.load_seconds,
        "video_info": {
            "width": width,
            "height": height,
            "duration_seconds": duration,
            "hdr": hdr,
            "sample_count": tablenet_d2.SAMPLE_COUNT,
            "sampling_seconds": sampling_seconds,
            "inference_seconds": inference_seconds,
        },
        "aggregation_rule": tablenet_d2.AGGREGATION_RULE,
    }
    try:
        corners, details = tablenet_d2.aggregate_calibration(predictions, width, height)
        calibration = TableCalibration.from_points(width, height, corners.tolist())
    except AutoCalibrationError:
        raise
    except CalibrationError as exc:
        raise AutoCalibrationError(f"Automatic calibration produced invalid table corners: {exc}") from exc
    consistent = set(details["consistent_frames"])
    record["sampling"] = [
        tablenet_d2.sample_record(sample, prediction, index in consistent)
        for index, (sample, prediction) in enumerate(zip(samples, predictions))
    ]
    record["aggregation"] = {
        "reliable_count": details["reliable_count"],
        "consistent_count": details["consistent_count"],
        "tolerance_pixels": details["tolerance_pixels"],
        "corners": corners.tolist(),
    }
    return calibration, record
