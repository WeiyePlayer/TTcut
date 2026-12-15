"""Calibration-free fast analysis: 6 Hz MobileNetSmall scores and the v5 decoder."""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Callable

import numpy as np

from .errors import ModelResourceError, VideoError
from .mobilenet_decoder import (
    ALGORITHM,
    CHECKPOINT_SHA256,
    MIN_PLAY_SECONDS,
    MODEL_ID,
    POLICY_SHA256,
    load_policy,
    recognize,
    ttcut_rallies,
)
from .mobilenet_onnx import INPUT_HEIGHT, load_mobilenet_small
from .mobilenet_sampling import PREPROCESSING, SAMPLING_FPS, sampled_frames, target_width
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


def analyze_mobilenet_small(request: dict, progress: Progress) -> dict:
    metadata = request["video_metadata"]
    video = validate_video_path(request["video_path"])
    identity = _file_identity(video)
    weights = _environment_path("TTCUT_MOBILENET_SMALL_WEIGHTS")
    policy = load_policy(_environment_path("TTCUT_MOBILENET_SMALL_POLICY"))
    width, height = metadata["width"], metadata["height"]
    input_width = target_width(width, height)

    progress("load_model", 0, 1)
    model = load_mobilenet_small(weights, request["device"], input_width)
    progress("load_model", 1, 1)

    duration = float(metadata["duration_seconds"])
    total = max(1, round(duration * SAMPLING_FPS))
    chunks: list[np.ndarray] = []
    pending: list[np.ndarray] = []
    count = 0
    last_report = 0.0
    frames = sampled_frames(video, width, height, bool(metadata.get("hdr", False)))
    try:
        for frame in frames:
            pending.append(frame)
            if len(pending) == model.batch_size:
                chunks.append(model.probabilities(pending))
                count += len(pending)
                pending.clear()
                now = time.monotonic()
                if now - last_report >= PROGRESS_INTERVAL_SECONDS:
                    progress("analysis", count, max(count, total))
                    last_report = now
        if pending:
            chunks.append(model.probabilities(pending))
            count += len(pending)
    finally:
        frames.close()
    if not count:
        raise VideoError("The video contains no decodable frames.")
    progress("analysis", count, count)
    if _file_identity(video) != identity:
        raise VideoError("The source video changed during analysis.")

    progress("postprocess", 0, 1)
    # Reference scores are float32 Torch softmax values promoted to float64.
    raw = np.concatenate(chunks).astype(np.float64)
    recognized = recognize(raw, float(SAMPLING_FPS), policy)
    segments, rallies = ttcut_rallies(recognized, duration)
    progress("postprocess", 1, 1)
    small_model = {
        "checkpoint_sha256": CHECKPOINT_SHA256,
        "config_sha256": POLICY_SHA256,
        "decoder_id": MODEL_ID,
        "preprocessing": PREPROCESSING,
        "engine": "onnx",
        "provider": model.provider,
        "model_filename": weights.name,
        "model_sha256": model.model_sha256,
        "runtime_version": model.runtime_version,
        "batch_size": model.batch_size,
        "precision": "float32",
        "sampling_fps": float(SAMPLING_FPS),
        "sampling_frame_count": count,
        "input_width": input_width,
        "input_height": INPUT_HEIGHT,
    }
    if model.fallback_reason:
        small_model["fallback_reason"] = model.fallback_reason[:2000]
    return {
        "schema_version": 4,
        "video": {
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
        },
        "rallies": rallies,
        "segments": segments,
        "rally_recognition": {
            "method": "mobilenet_small", "version": 5, "model_id": MODEL_ID,
            "algorithm": ALGORITHM, "analysis_fps": SAMPLING_FPS, "min_play_seconds": int(MIN_PLAY_SECONDS),
        },
        "small_model": small_model,
    }
