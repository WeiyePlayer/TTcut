from __future__ import annotations

import json
import math
import os
import sys
import traceback

from .blurball_bounce import detect_blurball_bounce_frames
from .blurball_predictor import (
    BLURBALL_BATCH_SIZE,
    BLURBALL_CPU_BATCH_SIZE,
    BlurBallPredictor,
    blurball_model_dimensions,
)
from .blurball_rallies import (
    blurball_inter_rally_filter_provenance,
    blurball_visibility_rallies,
)
from .analysis_intervals import REFINEMENT_EXPANSION_SECONDS, expanded_union_intervals
from .calibration import TableCalibration
from .errors import (
    DirectMLFallbackRequired,
    InvalidRequestError,
    ModelResourceError,
    TableModelResourceError,
    WorkerError,
)
from .onnx_models import load_blurball
from .roi import AnalysisRoiConfig, build_analysis_roi, stabilize_visibility_roi
from .rallies import group_rallies
from .hybrid_rallies import (
    SPLIT_FRAGMENT_MINIMUM_SECONDS,
    hybrid_provenance,
    source_time_hybrid_rallies,
)
from .request import (
    analysis_config,
    rally_recognition_config,
    validate_request,
)
from .table_analyze import analyze_table
from .visibility_rallies import (
    CONTINUOUS_VISIBILITY_CONFIDENCE_THRESHOLD,
    CONTINUOUS_VISIBILITY_END_SECONDS,
    CONTINUOUS_VISIBILITY_END_ON_MIN_EDGE_BALANCE,
    CONTINUOUS_VISIBILITY_END_ON_MIN_SCREEN_ASPECT_RATIO,
    CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_DISPLACEMENT_RATIO,
    CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_SECONDS,
    CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_SPEED_RATIO_PER_SECOND,
    CONTINUOUS_VISIBILITY_MAX_MONOTONIC_VERTICAL_REVERSALS,
    CONTINUOUS_VISIBILITY_MAX_REVERSAL_GAP_SECONDS,
    CONTINUOUS_VISIBILITY_MAX_SHORT_VERTICAL_RANGE_RATIO,
    CONTINUOUS_VISIBILITY_MIN_HORIZONTAL_EXCURSION_RATIO,
    CONTINUOUS_VISIBILITY_MIN_HORIZONTAL_TO_VERTICAL_RANGE_RATIO,
    CONTINUOUS_VISIBILITY_MIN_MONOTONIC_DURATION_SECONDS,
    CONTINUOUS_VISIBILITY_MIN_MONOTONIC_HORIZONTAL_RANGE_RATIO,
    CONTINUOUS_VISIBILITY_MIN_VERTICAL_TO_HORIZONTAL_RANGE_RATIO,
    CONTINUOUS_VISIBILITY_SHORT_VERTICAL_FILTER_SECONDS,
    CONTINUOUS_VISIBILITY_START_SECONDS,
    VisibilityMotionConfig,
    is_end_on_table_view,
)

# Test seams and lazy development-only TrackNet imports. These stay unset in
# the packaged BlurBall Worker, whose staged source omits TrackNet modules.
load_tracknet = None
TrackNetPredictor = None
detect_tracknet_bounce_frames = None
tracknet_visibility_rallies = None


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _normalize_hybrid_rallies(rallies: list[dict], bounce_times: list[float]) -> list[dict]:
    """Serialize hybrid rallies as strictly ordered, disjoint intervals.

    Motion-candidate refinement adds a small amount of boundary context. Two
    adjacent candidates can therefore overlap even though their underlying
    exchanges are separate. Split that shared context at its midpoint and
    recalculate counts from the retained bounce events before the strict result
    contract is evaluated.
    """
    ordered = sorted(
        ({**rally} for rally in rallies),
        key=lambda rally: (rally["start_time_seconds"], rally["end_time_seconds"]),
    )
    clipped: set[int] = set()
    for index in range(1, len(ordered)):
        previous = ordered[index - 1]
        current = ordered[index]
        if current["start_time_seconds"] > previous["end_time_seconds"]:
            continue
        boundary = (previous["end_time_seconds"] + current["start_time_seconds"]) / 2
        previous["end_time_seconds"] = boundary
        # Equal endpoints only need unique bounce ownership, not a duration filter.
        if boundary - current["start_time_seconds"] > 1e-9:
            clipped.update((index - 1, index))
        current["start_time_seconds"] = math.nextafter(boundary, math.inf)

    normalized = []
    for index, rally in enumerate(ordered):
        start = rally["start_time_seconds"]
        end = rally["end_time_seconds"]
        if end <= start:
            continue
        count = sum(start <= time <= end for time in bounce_times)
        if index in clipped and count < 2 and end - start + 1e-9 < SPLIT_FRAGMENT_MINIMUM_SECONDS:
            continue
        if count == 0:
            continue
        rally.update({
            "id": f"rally_{len(normalized) + 1:03d}",
            "index": len(normalized) + 1,
            "bounce_count": count,
        })
        normalized.append(rally)
    return normalized


def analyze(request: dict, *, directml_batch_size: int | None = None) -> dict:
    global load_tracknet, TrackNetPredictor, detect_tracknet_bounce_frames, tracknet_visibility_rallies
    task_id = request["task_id"]
    choice = request["calibration_choice"]
    table_analysis = None
    if choice["method"] == "automatic":
        table_weight_path = os.environ.get("TTCUT_TABLENET_D2_WEIGHTS", "").strip()
        if not table_weight_path:
            raise TableModelResourceError("Bundled TableNet D2 model path is not configured.")

        def table_progress(stage: str, current: int, total: int) -> None:
            percent = min(100.0, current / total * 100) if total else 0.0
            emit({
                "type": "progress", "task_id": task_id, "stage": stage,
                "current": current, "total": total, "percent": round(percent, 4),
            })

        calibration, table_analysis = analyze_table(
            request["video_path"],
            table_weight_path,
            request["device"],
            request["video_metadata"],
            table_progress,
        )
    else:
        calibration_value = choice["calibration"]
        calibration = TableCalibration.from_points(
            calibration_value["video_width"], calibration_value["video_height"], calibration_value["points"],
        )
    analysis_roi = build_analysis_roi(calibration, AnalysisRoiConfig())
    profile = request.get("ball_model_profile", "blurball_v1")
    config = analysis_config(request)
    recognition = rally_recognition_config(request)
    recognition_method = recognition["method"]
    if profile == "blurball_v1" and recognition_method in {"continuous_visibility", "hybrid_motion_bounce"}:
        analysis_roi = stabilize_visibility_roi(analysis_roi)
    tracknet_bounce = tracknet_predictor = tracknet_rallies = None
    emit({"type": "progress", "task_id": task_id, "stage": "load_model", "current": 0, "total": 1, "percent": 0.0})
    if profile == "tracknet_v1":
        # The historical TrackNet/PyTorch path is development-only. Keep all of
        # its imports behind the explicit profile so the packaged ONNX Worker
        # never imports or requires Torch/CUDA modules.
        from . import tracknet_bounce, tracknet_predictor, tracknet_rallies
        from .tracknet_model import load_tracknet as load_tracknet_impl
        if load_tracknet is None:
            load_tracknet = load_tracknet_impl
        if TrackNetPredictor is None:
            TrackNetPredictor = tracknet_predictor.TrackNetPredictor
        if detect_tracknet_bounce_frames is None:
            detect_tracknet_bounce_frames = tracknet_bounce.detect_tracknet_bounce_frames
        if tracknet_visibility_rallies is None:
            tracknet_visibility_rallies = tracknet_rallies.tracknet_visibility_rallies

        tracknet_path = os.environ.get("TTCUT_TRACKNET_WEIGHTS", "").strip()
        if not tracknet_path:
            raise ModelResourceError("Local TrackNet testing is not configured.")
        loaded = load_tracknet(tracknet_path, request["device"])
    else:
        blurball_path = os.environ.get("TTCUT_BLURBALL_WEIGHTS", "").strip()
        if not blurball_path:
            raise ModelResourceError("Bundled BlurBall model path is not configured.")
        dimensions = blurball_model_dimensions(analysis_roi, calibration.video_width, calibration.video_height)
        loaded = load_blurball(blurball_path, request["device"], dimensions)
    emit({"type": "progress", "task_id": task_id, "stage": "load_model", "current": 1, "total": 1, "percent": 100.0})

    effective_config = (
        {"mode": "full", "confidence_threshold": tracknet_predictor.TRACKNET_CONFIDENCE_THRESHOLD}
        if profile == "tracknet_v1"
        else config if recognition_method == "bounce_events" else {
            "mode": "full",
            "confidence_threshold": CONTINUOUS_VISIBILITY_CONFIDENCE_THRESHOLD,
        }
    )

    def progress(stage: str):
        def callback(current: int, total: int) -> None:
            percent = min(99.9, current / total * 100) if total else 0.0
            emit({
                "type": "progress", "task_id": task_id, "stage": stage,
                "current": current, "total": total, "percent": round(percent, 4),
            })
        return callback

    def blurball_predictor(confidence_threshold: float) -> BlurBallPredictor:
        if getattr(loaded, "provider", "cpu") == "directml" and directml_batch_size is not None:
            return BlurBallPredictor(
                loaded,
                batch_size=getattr(loaded, "batch_size", None) or directml_batch_size,
                confidence_threshold=confidence_threshold,
            )
        return BlurBallPredictor(loaded, confidence_threshold=confidence_threshold)

    if effective_config["mode"] == "full":
        predictor = (
            TrackNetPredictor(
                loaded,
                confidence_threshold=effective_config["confidence_threshold"],
                roi_model_scale=tracknet_predictor.TRACKNET_ROI_MODEL_SCALE,
            )
            if profile == "tracknet_v1"
            else blurball_predictor(effective_config["confidence_threshold"])
        )
        points, info, stats = predictor.predict(
            request["video_path"],
            progress_callback=progress("analysis"),
            analysis_roi=analysis_roi,
        )
        if profile == "blurball_v1":
            final_threshold = stats.confidence_threshold
            stages = [{
                "name": "full",
                "confidence_threshold": stats.confidence_threshold,
                "window_size": 3,
                "window_stride": 3,
                "retained_output": "all_window_frames",
            }]
            expansion_seconds = None
    else:
        predictor = blurball_predictor(effective_config["stage1_confidence_threshold"])
        stage1_points, stage1_info, stage1_stats = predictor.predict(
            request["video_path"],
            progress_callback=progress("candidate_analysis"),
            analysis_roi=analysis_roi,
        )
        stage1_bounce_frames = detect_blurball_bounce_frames(stage1_points, calibration)
        stage1_rallies = group_rallies(stage1_bounce_frames, stage1_points)
        duration = float(stage1_info.duration or 0.0)
        intervals = expanded_union_intervals(
            stage1_rallies,
            duration,
            REFINEMENT_EXPANSION_SECONDS,
        ) if stage1_rallies else ()
        emit({"type": "progress", "task_id": task_id, "stage": "interval_union", "current": 0, "total": 1, "percent": 0.0})
        emit({"type": "progress", "task_id": task_id, "stage": "interval_union", "current": 1, "total": 1, "percent": 100.0})
        stages = [
            {
                "name": "candidate",
                "confidence_threshold": stage1_stats.confidence_threshold,
                "window_size": 3,
                "window_stride": 3,
                "retained_output": "all_window_frames",
            },
            {
                "name": "refinement",
                "confidence_threshold": effective_config["stage2_confidence_threshold"],
                "window_size": 3,
                "window_stride": 1,
                "retained_output": "center_frame",
            },
        ]
        expansion_seconds = REFINEMENT_EXPANSION_SECONDS
        final_threshold = effective_config["stage2_confidence_threshold"]
        if intervals:
            points, info, stats = predictor.predict_intervals(
                request["video_path"],
                intervals,
                progress_callback=progress("refinement_analysis"),
                analysis_roi=analysis_roi,
                confidence_threshold=effective_config["stage2_confidence_threshold"],
            )
        else:
            points, info, stats = [], stage1_info, stage1_stats

    emit({"type": "progress", "task_id": task_id, "stage": "postprocess", "current": 0, "total": 1, "percent": 0.0})
    bounce_frames: list[int] | None = None
    if recognition_method == "bounce_events":
        bounce_frames = (
            detect_tracknet_bounce_frames(points, calibration)
            if profile == "tracknet_v1"
            else detect_blurball_bounce_frames(points, calibration)
        )
        rallies = group_rallies(bounce_frames, points)
    else:
        vertical_exchange_enabled = is_end_on_table_view(calibration.points)
        motion_config = VisibilityMotionConfig(
            analysis_width_pixels=analysis_roi.width,
            analysis_height_pixels=analysis_roi.height,
            vertical_exchange_enabled=vertical_exchange_enabled,
        )
        hybrid = None
        if recognition_method == "hybrid_motion_bounce":
            hybrid = source_time_hybrid_rallies(points, calibration, motion_config=motion_config)
            bounce_frames = list(hybrid.bounce_frames)
        rallies = hybrid.rallies if hybrid is not None else (
            tracknet_visibility_rallies(
                points,
                float(info.fps or 0.0),
                calibration,
                motion_config=motion_config,
            )
            if profile == "tracknet_v1"
            else blurball_visibility_rallies(
                points,
                float(info.fps or 0.0),
                calibration,
                motion_config=motion_config,
            )
        )
    duration = float(info.duration or 0.0)
    # Preserve exact source timestamps at half-open exclusion boundaries.
    serialize_time = float if recognition_method == "hybrid_motion_bounce" else lambda value: round(value, 6)
    points_by_frame = {point.frame: point for point in points}
    bounce_times = sorted({
        serialize_time(max(0.0, min(duration, float(point.time))) if duration else max(0.0, float(point.time)))
        for frame in bounce_frames
        if (point := points_by_frame.get(frame)) is not None and math.isfinite(point.time)
    }) if bounce_frames is not None else None
    normalized = []
    for index, rally in enumerate(rallies, start=1):
        start = max(0.0, float(rally.start_time))
        end = min(duration, float(rally.end_time)) if duration else float(rally.end_time)
        if not all(math.isfinite(value) for value in (start, end)) or end <= start:
            continue
        item = {
            "id": f"rally_{len(normalized) + 1:03d}",
            "index": len(normalized) + 1,
            "start_time_seconds": serialize_time(start),
            "end_time_seconds": serialize_time(end),
        }
        if recognition_method in {"bounce_events", "hybrid_motion_bounce"}:
            item["bounce_count"] = rally.bounce_count
        elif rally.lead_in_start_time is not None:
            item["lead_in_start_time_seconds"] = round(max(0.0, min(start, rally.lead_in_start_time)), 6)
        normalized.append(item)
    if recognition_method == "hybrid_motion_bounce":
        normalized = _normalize_hybrid_rallies(normalized, bounce_times or [])
    emit({"type": "progress", "task_id": task_id, "stage": "postprocess", "current": 1, "total": 1, "percent": 100.0})
    detected_frames = sum(bool(point.visibility) for point in points)
    result = {
        "schema_version": 2,
        "video": {
            "path": str(info.path),
            "duration_seconds": duration,
            "width": info.width,
            "height": info.height,
            "fps": float(info.fps or 0.0),
            "variable_frame_rate": False,
            "video_codec": "unknown",
            "audio_codec": None,
            "container": info.path.suffix.lower().lstrip("."),
            "frame_count": info.decoded_frame_count,
        },
        "rallies": normalized,
        "rally_recognition": (
            {
                "method": "bounce_events",
                "maximum_gap_seconds": 3.0,
                "minimum_bounce_count": 2,
            }
            if recognition_method == "bounce_events"
            else {
                "method": "continuous_visibility",
                "detection_confidence_threshold": (
                    stats.confidence_threshold
                    if profile == "tracknet_v1"
                    else CONTINUOUS_VISIBILITY_CONFIDENCE_THRESHOLD
                ),
                "start_visible_seconds": CONTINUOUS_VISIBILITY_START_SECONDS,
                "end_invisible_seconds": CONTINUOUS_VISIBILITY_END_SECONDS,
                "motion_filter": {
                    "minimum_horizontal_excursion_ratio": CONTINUOUS_VISIBILITY_MIN_HORIZONTAL_EXCURSION_RATIO,
                    "maximum_reversal_gap_seconds": CONTINUOUS_VISIBILITY_MAX_REVERSAL_GAP_SECONDS,
                    "minimum_horizontal_to_vertical_range_ratio": (
                        CONTINUOUS_VISIBILITY_MIN_HORIZONTAL_TO_VERTICAL_RANGE_RATIO
                    ),
                    "maximum_monotonic_vertical_reversals": (
                        CONTINUOUS_VISIBILITY_MAX_MONOTONIC_VERTICAL_REVERSALS
                    ),
                    "minimum_monotonic_horizontal_range_ratio": (
                        CONTINUOUS_VISIBILITY_MIN_MONOTONIC_HORIZONTAL_RANGE_RATIO
                    ),
                    "minimum_monotonic_duration_seconds": (
                        CONTINUOUS_VISIBILITY_MIN_MONOTONIC_DURATION_SECONDS
                    ),
                    "short_vertical_filter_seconds": (
                        CONTINUOUS_VISIBILITY_SHORT_VERTICAL_FILTER_SECONDS
                    ),
                    "maximum_short_vertical_range_ratio": (
                        CONTINUOUS_VISIBILITY_MAX_SHORT_VERTICAL_RANGE_RATIO
                    ),
                    "vertical_exchange_enabled": vertical_exchange_enabled,
                    "minimum_vertical_to_horizontal_range_ratio": (
                        CONTINUOUS_VISIBILITY_MIN_VERTICAL_TO_HORIZONTAL_RANGE_RATIO
                    ),
                    "end_on_min_opposing_edge_balance": (
                        CONTINUOUS_VISIBILITY_END_ON_MIN_EDGE_BALANCE
                    ),
                    "end_on_min_screen_aspect_ratio": (
                        CONTINUOUS_VISIBILITY_END_ON_MIN_SCREEN_ASPECT_RATIO
                    ),
                },
                "fragment_bridge": {
                    "maximum_gap_seconds": CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_SECONDS,
                    "maximum_boundary_displacement_ratio": (
                        CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_DISPLACEMENT_RATIO
                    ),
                    "maximum_boundary_speed_ratio_per_second": (
                        CONTINUOUS_VISIBILITY_FRAGMENT_MERGE_SPEED_RATIO_PER_SECOND
                    ),
                },
                **({"tracknet_filter": {
                    "minimum_rally_seconds": tracknet_rallies.TRACKNET_MINIMUM_RALLY_SECONDS,
                    "strong_evidence_minimum_rally_seconds": (
                        tracknet_rallies.TRACKNET_STRONG_EVIDENCE_MINIMUM_RALLY_SECONDS
                    ),
                    "strong_evidence_minimum_expanded_table_ratio": (
                        tracknet_rallies.TRACKNET_STRONG_EVIDENCE_MINIMUM_EXPANDED_TABLE_RATIO
                    ),
                    "minimum_horizontal_run_reversals": tracknet_rallies.TRACKNET_MINIMUM_HORIZONTAL_RUN_REVERSALS,
                    "short_rally_seconds": tracknet_rallies.TRACKNET_SHORT_RALLY_SECONDS,
                    "minimum_short_rally_expanded_table_ratio": (
                        tracknet_rallies.TRACKNET_MINIMUM_SHORT_RALLY_EXPANDED_TABLE_RATIO
                    ),
                    "expanded_table_length_margin_cm": tracknet_rallies.TRACKNET_EXPANDED_TABLE_LENGTH_MARGIN_CM,
                    "expanded_table_width_margin_cm": tracknet_rallies.TRACKNET_EXPANDED_TABLE_WIDTH_MARGIN_CM,
                    "reliable_fragment_bridge_seconds": tracknet_rallies.TRACKNET_RELIABLE_FRAGMENT_BRIDGE_SECONDS,
                }} if profile == "tracknet_v1" else {}),
                **({"inter_rally_fragment_filter": (
                    blurball_inter_rally_filter_provenance()
                )} if profile == "blurball_v1" else {}),
            }
        ),
        "calibration": {
            "video_width": calibration.video_width,
            "video_height": calibration.video_height,
            "points": {name: list(point) for name, point in zip(
                ("top_left", "top_right", "bottom_right", "bottom_left"), calibration.points,
            )},
        },
        "model_provenance": {
            "profile": profile,
            **({"runtime": {
                "format": "onnx",
                "provider": getattr(loaded, "provider", "cpu"),
                "model_filename": "blurball_best.onnx",
                "model_sha256": getattr(loaded, "model_sha256", "0" * 64),
                "runtime_version": getattr(loaded, "runtime_version", "test"),
                "batch_size": getattr(predictor, "batch_size", BLURBALL_CPU_BATCH_SIZE),
                **({"fallback_reason": os.environ["TTCUT_DIRECTML_FALLBACK_REASON"]}
                   if os.environ.get("TTCUT_DIRECTML_FALLBACK_REASON") else {}),
            }} if profile == "blurball_v1" else {}),
            "trajectory": {
                "frame_count": len(points),
                "detected_frames": detected_frames,
                "missing_frames": len(points) - detected_frames,
            },
            "component_version": loaded.component_version if profile == "blurball_v1" else None,
            "roi": {
                "x": analysis_roi.x0,
                "y": analysis_roi.y0,
                "width": analysis_roi.width,
                "height": analysis_roi.height,
            },
            "main_input": {
                "width": stats.model_width,
                "height": stats.model_height,
            },
            "aux_input": None,
            **({
                "detection": {
                    "confidence_threshold": final_threshold,
                    "step": 1 if effective_config["mode"] == "two_stage" else stats.step,
                    "maximum_displacement_pixels": stats.maximum_displacement_pixels,
                    "landing_region": "expanded_table",
                },
            } if profile == "blurball_v1" and recognition_method == "bounce_events" else {}),
            **({"analysis": {
                "schema_version": 2,
                "mode": effective_config["mode"],
                **({"interval_expansion_seconds": expansion_seconds} if expansion_seconds is not None else {}),
                "stages": stages,
            }} if profile == "blurball_v1" else {}),
            **({"tracknet": {
                "confidence_threshold": stats.confidence_threshold,
                "roi_model_scale": stats.roi_model_scale,
                "inference_seconds": stats.inference_seconds,
                "predictor_seconds": stats.predictor_seconds,
                "detected_frames": stats.detected_frames,
                "missing_frames": stats.missing_frames,
            }} if profile == "tracknet_v1" else {}),
        },
    }
    if bounce_times is not None:
        result["bounce_times_seconds"] = bounce_times
    if recognition_method == "hybrid_motion_bounce":
        result["schema_version"] = 3
        result["rally_recognition"] = hybrid_provenance(vertical_exchange_enabled=vertical_exchange_enabled, source_time=True)
        result["excluded_fragments"] = [
            {**fragment, "end_time_seconds": min(duration, fragment["end_time_seconds"])}
            for fragment in hybrid.excluded_fragments
            if fragment["start_time_seconds"] < duration
        ]
    if table_analysis is None and choice["method"] == "precalibrated":
        table_analysis = choice.get("table_analysis")
    if table_analysis is not None:
        result["table_analysis"] = table_analysis
    return result


def _emit_provider_fallback(task_id: str) -> None:
    emit({
        "type": "progress", "task_id": task_id, "stage": "provider_fallback",
        "current": 0, "total": 1, "percent": 0.0,
    })


def _progress_emitter(task_id: str):
    def progress(stage: str, current: int, total: int) -> None:
        percent = min(100.0, current / total * 100) if total else 0.0
        emit({"type": "progress", "task_id": task_id, "stage": stage,
              "current": current, "total": total, "percent": round(percent, 4)})
    return progress


def analyze_fast_with_provider_fallback(request: dict) -> dict:
    """Fast analysis restarts on CPU once if DirectML fails at any point."""
    from .mobilenet_analysis import analyze_mobilenet_v4

    task_id = request["task_id"]
    progress = _progress_emitter(task_id)
    if request["device"] not in {"auto", "directml"} or os.environ.get("TTCUT_FORCE_ONNX_CPU") == "1":
        return analyze_mobilenet_v4(request, progress)
    environment_keys = ("TTCUT_FORCE_ONNX_CPU", "TTCUT_DIRECTML_FALLBACK_REASON")
    previous_environment = {key: os.environ.get(key) for key in environment_keys}
    try:
        try:
            return analyze_mobilenet_v4(request, progress)
        except DirectMLFallbackRequired as fallback:
            from .directml_probe import remember_failure
            traceback.print_exception(fallback, file=sys.stderr)
            reason = f"DirectML runtime failure: {fallback}; cause={fallback.__cause__}"
            remember_failure(getattr(fallback, "model_path", ""), reason)
            os.environ["TTCUT_DIRECTML_FALLBACK_REASON"] = reason
            print(f"{reason}. Restarting once on CPU.", file=sys.stderr, flush=True)
            _emit_provider_fallback(task_id)
        os.environ["TTCUT_FORCE_ONNX_CPU"] = "1"
        return analyze_mobilenet_v4(request, progress)
    finally:
        for key, previous in previous_environment.items():
            if previous is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = previous


def analyze_with_provider_fallback(request: dict) -> dict:
    if request.get("schema_version") == 7:
        return analyze_fast_with_provider_fallback(request)
    profile = request.get("ball_model_profile", "blurball_v1")
    if (
        profile == "tracknet_v1"
        or request["device"] not in {"auto", "directml"}
        or os.environ.get("TTCUT_FORCE_ONNX_CPU") == "1"
    ):
        return analyze(request)

    task_id = request["task_id"]
    environment_keys = ("TTCUT_FORCE_ONNX_CPU", "TTCUT_DIRECTML_FALLBACK_REASON")
    previous_environment = {key: os.environ.get(key) for key in environment_keys}
    try:
        try:
            return analyze(request, directml_batch_size=BLURBALL_BATCH_SIZE)
        except DirectMLFallbackRequired as fallback:
            from .directml_probe import remember_failure
            traceback.print_exception(fallback, file=sys.stderr)
            reason = f"DirectML runtime failure: {fallback}; cause={fallback.__cause__}"
            remember_failure(os.environ.get("TTCUT_BLURBALL_WEIGHTS", ""), reason)
            os.environ["TTCUT_DIRECTML_FALLBACK_REASON"] = reason
            print(f"{reason}. Restarting once on CPU.", file=sys.stderr, flush=True)
            _emit_provider_fallback(task_id)
        os.environ["TTCUT_FORCE_ONNX_CPU"] = "1"
        return analyze(request)
    finally:
        for key, previous in previous_environment.items():
            if previous is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = previous


def main() -> int:
    task_id = "00000000-0000-0000-0000-000000000000"
    traceback_text = ""
    try:
        line = sys.stdin.readline()
        if not line:
            raise InvalidRequestError("No analysis request was provided.")
        request = validate_request(json.loads(line))
        task_id = request["task_id"]
        result = analyze_with_provider_fallback(request)
        emit({"type": "result", "task_id": task_id, "data": result})
        return 0
    except json.JSONDecodeError as exc:
        error: Exception = InvalidRequestError("Analysis request is not valid JSON.")
        error.__cause__ = exc
        traceback_text = "".join(traceback.format_exception(error))
    except Exception as exc:  # Worker boundary converts every failure to one event.
        error = exc
        traceback_text = traceback.format_exc()
    code = error.code if isinstance(error, WorkerError) else "ANALYSIS_FAILED"
    recoverable = error.recoverable if isinstance(error, WorkerError) else True
    print(traceback_text or f"{type(error).__name__}: {error}", file=sys.stderr, flush=True)
    emit({
        "type": "error", "task_id": task_id, "code": code,
        "message": str(error) or code, "recoverable": recoverable,
    })
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
