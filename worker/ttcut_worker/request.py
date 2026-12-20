from __future__ import annotations

import math
import uuid
from pathlib import Path

from .errors import InvalidRequestError


BLURBALL_CONFIDENCE_THRESHOLD_DEFAULT = 0.7
BLURBALL_CONFIDENCE_THRESHOLD_MIN = 0.1
BLURBALL_CONFIDENCE_THRESHOLD_MAX = 0.95
RALLY_RECOGNITION_METHOD_DEFAULT = "bounce_events"
RALLY_RECOGNITION_METHODS = {"bounce_events", "continuous_visibility"}


FAST_REQUEST_FIELDS = {
    "schema_version", "task_id", "video_path", "device", "video_metadata",
    "analysis_mode", "rally_recognition", "sampling_fps",
}


def _positive_number(value: object) -> bool:
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and value > 0)


def _positive_integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def validate_fast_request(value: dict) -> dict:
    """Schema v7: calibration-free MobileNetV4 + Balanced Viterbi + C3 analysis."""
    if set(value) != FAST_REQUEST_FIELDS:
        raise InvalidRequestError("Unsupported analysis request schema fields.")
    try:
        uuid.UUID(str(value["task_id"]))
        if value["device"] not in {"auto", "directml", "cuda", "cpu"}:
            raise ValueError("device")
        if (not isinstance(value["video_path"], str)
                or Path(value["video_path"]).suffix.lower() not in {".mp4", ".mov"}):
            raise ValueError("video_path")
        if value["analysis_mode"] != "fast" or value["rally_recognition"] != {"method": "mobilenet_v4"}:
            raise ValueError("analysis_mode")
        if type(value["sampling_fps"]) is not int or value["sampling_fps"] != 6:
            raise ValueError("sampling_fps")
        metadata = value["video_metadata"]
        required_metadata = {
            "duration_seconds", "fps", "frame_count", "variable_frame_rate", "width", "height", "hdr",
        }
        if not isinstance(metadata, dict) or set(metadata) not in (
            required_metadata,
            required_metadata | {"video_duration_seconds"},
        ):
            raise ValueError("video_metadata")
        if not _positive_number(metadata["duration_seconds"]) or not _positive_number(metadata["fps"]):
            raise ValueError("duration_seconds")
        video_duration = metadata.get("video_duration_seconds")
        if video_duration is not None and not _positive_number(video_duration):
            raise ValueError("video_duration_seconds")
        if metadata["frame_count"] is not None and not _positive_integer(metadata["frame_count"]):
            raise ValueError("frame_count")
        if not _positive_integer(metadata["width"]) or not _positive_integer(metadata["height"]):
            raise ValueError("dimensions")
        if not isinstance(metadata["variable_frame_rate"], bool) or not isinstance(metadata["hdr"], bool):
            raise ValueError("flags")
    except (KeyError, TypeError, ValueError) as exc:
        raise InvalidRequestError("Analysis request fields are invalid.") from exc
    return value


def validate_request(value: object) -> dict:
    if isinstance(value, dict) and value.get("schema_version") == 7:
        return validate_fast_request(value)
    base_fields = {
        "schema_version",
        "task_id",
        "video_path",
        "device",
        "video_metadata",
        "calibration_choice",
    }
    if not isinstance(value, dict) or value.get("schema_version") not in {1, 2, 3, 4, 5}:
        raise InvalidRequestError("Unsupported analysis request schema.")
    version = value["schema_version"]
    threshold_field = "blurball_confidence_threshold"
    if version == 1:
        if set(value) not in (base_fields, base_fields | {threshold_field}):
            raise InvalidRequestError("Unsupported analysis request schema fields.")
    elif version == 2:
        if set(value) != base_fields | {"analysis"}:
            raise InvalidRequestError("Unsupported analysis request schema fields.")
    elif version == 3:
        if set(value) != base_fields | {"analysis", "rally_recognition"}:
            raise InvalidRequestError("Unsupported analysis request schema fields.")
    else:
        if set(value) != base_fields | {"analysis", "rally_recognition", "ball_model_profile"}:
            raise InvalidRequestError("Unsupported analysis request schema fields.")
    try:
        uuid.UUID(str(value["task_id"]))
        if value["device"] not in {"auto", "directml", "cuda", "cpu"}:
            raise ValueError("device")
        if (
            not isinstance(value["video_path"], str)
            or Path(value["video_path"]).suffix.lower() not in {".mp4", ".mov"}
        ):
            raise ValueError("video_path")
        metadata = value["video_metadata"]
        standard_metadata = {"duration_seconds", "fps", "frame_count", "variable_frame_rate"}
        # ``hdr`` is optional: it selects the Hable tone map for TableNet D2 calibration samples.
        if not isinstance(metadata, dict) or set(metadata) not in (standard_metadata, standard_metadata | {"hdr"}):
            raise ValueError("video_metadata")
        if "hdr" in metadata and not isinstance(metadata["hdr"], bool):
            raise ValueError("hdr")
        if (
            not isinstance(metadata["duration_seconds"], (int, float))
            or isinstance(metadata["duration_seconds"], bool)
            or not math.isfinite(metadata["duration_seconds"])
            or metadata["duration_seconds"] <= 0
        ):
            raise ValueError("duration_seconds")
        if (
            not isinstance(metadata["fps"], (int, float))
            or isinstance(metadata["fps"], bool)
            or not math.isfinite(metadata["fps"])
            or metadata["fps"] <= 0
        ):
            raise ValueError("fps")
        frame_count = metadata["frame_count"]
        if frame_count is not None and (
            not isinstance(frame_count, int)
            or isinstance(frame_count, bool)
            or frame_count <= 0
        ):
            raise ValueError("frame_count")
        if not isinstance(metadata["variable_frame_rate"], bool):
            raise ValueError("variable_frame_rate")
        if version == 1:
            confidence_threshold = value.get(threshold_field, BLURBALL_CONFIDENCE_THRESHOLD_DEFAULT)
            _validate_threshold(confidence_threshold, threshold_field)
        else:
            analysis = value["analysis"]
            if not isinstance(analysis, dict) or analysis.get("mode") not in {"full", "two_stage"}:
                raise ValueError("analysis")
            if analysis["mode"] == "full":
                if set(analysis) != {"mode", "confidence_threshold"}:
                    raise ValueError("analysis")
                _validate_threshold(analysis["confidence_threshold"], "confidence_threshold")
            else:
                if set(analysis) != {"mode", "stage1_confidence_threshold", "stage2_confidence_threshold"}:
                    raise ValueError("analysis")
                _validate_threshold(analysis["stage1_confidence_threshold"], "stage1_confidence_threshold")
                _validate_threshold(analysis["stage2_confidence_threshold"], "stage2_confidence_threshold")
            if version in {3, 4, 5}:
                recognition = value["rally_recognition"]
                if (
                    not isinstance(recognition, dict)
                    or set(recognition) != {"method"}
                    or recognition["method"] not in ({"hybrid_motion_bounce"} if version == 5 else RALLY_RECOGNITION_METHODS)
                ):
                    raise ValueError("rally_recognition")
            if version == 4 and value["ball_model_profile"] not in {"blurball_v1", "tracknet_v1"}:
                raise ValueError("ball_model_profile")
            if version == 5 and (value["ball_model_profile"] != "blurball_v1" or analysis != {"mode": "full", "confidence_threshold": 0.30}):
                raise ValueError("hybrid analysis configuration")
        choice = value["calibration_choice"]
        if not isinstance(choice, dict) or choice.get("method") not in {"manual", "automatic", "precalibrated"}:
            raise ValueError("calibration_choice")
        if choice["method"] == "automatic":
            if set(choice) != {"method"}:
                raise ValueError("automatic calibration_choice")
        else:
            expected_choice_fields = {"method", "calibration"}
            if choice["method"] == "precalibrated":
                if set(choice) not in (expected_choice_fields, expected_choice_fields | {"table_analysis"}):
                    raise ValueError("precalibrated calibration_choice")
            elif set(choice) != expected_choice_fields:
                raise ValueError(f"{choice['method']} calibration_choice")
            calibration = choice["calibration"]
            if not isinstance(calibration, dict) or set(calibration) != {"video_width", "video_height", "points"}:
                raise ValueError("calibration")
            if not isinstance(calibration["video_width"], int) or isinstance(calibration["video_width"], bool) or calibration["video_width"] <= 0:
                raise ValueError("video_width")
            if not isinstance(calibration["video_height"], int) or isinstance(calibration["video_height"], bool) or calibration["video_height"] <= 0:
                raise ValueError("video_height")
            points = calibration["points"]
            if not isinstance(points, dict) or set(points) != {"top_left", "top_right", "bottom_right", "bottom_left"}:
                raise ValueError("points")
            for point_name, point in points.items():
                if not isinstance(point, (list, tuple)) or len(point) != 2:
                    raise ValueError(point_name)
                if any(
                    not isinstance(coordinate, (int, float))
                    or isinstance(coordinate, bool)
                    or not math.isfinite(coordinate)
                    for coordinate in point
                ):
                    raise ValueError(point_name)
            if choice["method"] == "precalibrated" and "table_analysis" in choice and not isinstance(choice["table_analysis"], dict):
                raise ValueError("table_analysis")
    except (KeyError, TypeError, ValueError) as exc:
        raise InvalidRequestError("Analysis request fields are invalid.") from exc
    return value


def _validate_threshold(value: object, name: str) -> None:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
        or not BLURBALL_CONFIDENCE_THRESHOLD_MIN <= value <= BLURBALL_CONFIDENCE_THRESHOLD_MAX
    ):
        raise ValueError(name)


def analysis_config(request: dict) -> dict:
    """Return the normalized BlurBall mode config while preserving v1 requests."""
    if request.get("schema_version") == 1:
        return {
            "mode": "full",
            "confidence_threshold": request.get(
                "blurball_confidence_threshold",
                BLURBALL_CONFIDENCE_THRESHOLD_DEFAULT,
            ),
        }
    return request["analysis"]


def rally_recognition_config(request: dict) -> dict:
    """Return the recognition method while preserving v1/v2 request behavior."""
    if request.get("schema_version") not in {3, 4, 5}:
        return {"method": RALLY_RECOGNITION_METHOD_DEFAULT}
    return request["rally_recognition"]
