"""Calibration-free fast analysis: 6 Hz MobileNetV4 + Balanced Viterbi + C3."""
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
    CLIP_POLICY_ID,
    DECODER_ID,
    FALLBACK_LEAD_SECONDS,
    KEEP_SERVE_ONLY,
    MAX_SERVE_LEAD_SECONDS,
    MERGE_TOLERANCE_SECONDS,
    MIN_PLAY_WITH_SERVE_SECONDS,
    MIN_PLAY_WITHOUT_SERVE_SECONDS,
    MODEL_ID,
    POLICY_SHA256,
    POST_ROLL_SECONDS,
    SPLIT_MERGE_MAX_GAP_SECONDS,
    load_policy,
    recognize,
    ttcut_rallies,
)
from .mobilenet_onnx import INPUT_HEIGHT, INPUT_WIDTH, load_mobilenet_v4
from .mobilenet_sampling import SAMPLING_FPS, center_4x3_crop_box, preprocessing_id, sampled_frames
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


def analyze_mobilenet_v4(request: dict, progress: Progress) -> dict:
    metadata = request["video_metadata"]
    video = validate_video_path(request["video_path"])
    identity = _file_identity(video)
    weights = _environment_path("TTCUT_MOBILENET_V4_WEIGHTS")
    policy = load_policy(_environment_path("TTCUT_MOBILENET_V4_POLICY"))
    width, height = metadata["width"], metadata["height"]
    hdr = bool(metadata.get("hdr", False))
    center_4x3_crop_box(width, height)

    progress("load_model", 0, 1)
    model = load_mobilenet_v4(weights, request["device"])
    progress("load_model", 1, 1)

    duration = float(metadata["duration_seconds"])
    raw_video_duration = metadata.get("video_duration_seconds")
    video_duration = float(raw_video_duration) if raw_video_duration is not None else None
    stream_duration = min(video_duration, duration) if video_duration is not None and video_duration > 0 else duration

    total = max(1, round(stream_duration * SAMPLING_FPS))
    chunks: list[np.ndarray] = []
    pending: list[np.ndarray] = []
    count = 0
    last_report = 0.0
    frames = sampled_frames(video, width, height, hdr)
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
        "preprocessing": preprocessing_id(hdr),
        "engine": "onnx",
        "provider": model.provider,
        "model_filename": weights.name,
        "model_sha256": model.model_sha256,
        "runtime_version": model.runtime_version,
        "batch_size": model.batch_size,
        "precision": "float32",
        "sampling_fps": SAMPLING_FPS,
        "sampling_frame_count": count,
        "input_width": INPUT_WIDTH,
        "input_height": INPUT_HEIGHT,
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
        "schema_version": 5,
        "video": video_payload,
        "rallies": rallies,
        "segments": segments,
        "rally_recognition": {
            "method": "mobilenet_v4",
            "version": 1,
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
        },
        "fast_model": fast_model,
    }
