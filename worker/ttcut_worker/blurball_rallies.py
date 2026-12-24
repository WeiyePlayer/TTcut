from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from dataclasses import replace
from typing import Sequence

from .calibration import TABLE_LENGTH_CM, TABLE_WIDTH_CM, TableCalibration
from .types import TrajectoryPoint
from .visibility_rallies import (
    VisibilityMotionConfig,
    VisibilityRallySummary,
    _is_ball_exchange,
    _median_smooth,
    _significant_reversals,
    continuous_visibility_rallies,
)


BLURBALL_INTER_RALLY_FILTER_MINIMUM_CANDIDATE_SECONDS = 1.0
BLURBALL_INTER_RALLY_FILTER_MAXIMUM_CANDIDATE_SECONDS = 6.0
BLURBALL_INTER_RALLY_FILTER_MAXIMUM_EXPANDED_TABLE_RATIO = 0.45
BLURBALL_INTER_RALLY_FILTER_MINIMUM_VISIBLE_RUN_COUNT = 3
BLURBALL_INTER_RALLY_FILTER_MINIMUM_ONE_WAY_RANGE_RATIO = 0.55
BLURBALL_INTER_RALLY_FILTER_MAXIMUM_SPARSE_VISIBILITY_RATIO = 0.30
BLURBALL_INTER_RALLY_FILTER_MINIMUM_CONTIGUOUS_FLIGHT_SECONDS = 0.15
BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_REVERSAL_RATIO = 0.20
BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_FLIGHT_DISPLACEMENT_RATIO = 0.15
BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM = 35.0
BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM = 25.0
BLURBALL_MOTION_MINIMUM_SPEED_RATIO_PER_SECOND = 0.35
BLURBALL_MOTION_REVERSAL_RANGE_RATIO = 0.06
BLURBALL_MOTION_GAP_MINIMUM_RANGE_RATIO = 0.04
BLURBALL_MOTION_GAP_MINIMUM_SUPPORT_RATIO = 0.35
BLURBALL_MOTION_RUN_MINIMUM_SECONDS = 0.15
BLURBALL_MOTION_RUN_MINIMUM_HORIZONTAL_RANGE_RATIO = 0.05
BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS = 1.25
BLURBALL_MOTION_CLUSTER_LONG_GAP_SECONDS = 2.25
BLURBALL_MOTION_MONOTONIC_PAUSE_SECONDS = 2.0
BLURBALL_MOTION_CLUSTER_MINIMUM_STATIONARY_RUN_SECONDS = 0.50
BLURBALL_MOTION_CLUSTER_BOUNDARY_CONTEXT_SECONDS = 0.25
BLURBALL_SLOW_TRANSFER_MINIMUM_SECONDS = 0.85
BLURBALL_SLOW_TRANSFER_MINIMUM_DISPLACEMENT_RATIO = 0.30
BLURBALL_SLOW_TRANSFER_MAXIMUM_SPEED_RATIO = 0.85
BLURBALL_SLOW_TRANSFER_FAST_FLIGHT_SPEED_RATIO = 1.0
BLURBALL_MOTION_TIMESTAMP_TOLERANCE_SECONDS = 0.001
OBSERVED_RETURN_MAXIMUM_GAP_SECONDS = 0.5
OBSERVED_RETURN_MINIMUM_DISPLACEMENT_RATIO = 0.15
OBSERVED_RETURN_WEAK_DISPLACEMENT_RATIO = 0.08
OBSERVED_FLIGHT_MINIMUM_POINTS = 4
OBSERVED_FLIGHT_MINIMUM_SECONDS = 0.1
OBSERVED_FLIGHT_MAXIMUM_SECONDS = 0.75
OBSERVED_FLIGHT_MAXIMUM_OBSERVATION_GAP_SECONDS = 0.1
OBSERVED_FLIGHT_MINIMUM_MOVING_STEPS = 3
OBSERVED_FLIGHT_MINIMUM_STEP_RATIO = 0.005
OBSERVED_FLIGHT_MAXIMUM_BACKTRACK_RATIO = 0.15


def observed_return_filter_provenance() -> dict[str, float | int]:
    return {
        "maximum_gap_seconds": OBSERVED_RETURN_MAXIMUM_GAP_SECONDS,
        "minimum_displacement_ratio": OBSERVED_RETURN_MINIMUM_DISPLACEMENT_RATIO,
        "minimum_weak_displacement_ratio": OBSERVED_RETURN_WEAK_DISPLACEMENT_RATIO,
        "minimum_points": OBSERVED_FLIGHT_MINIMUM_POINTS,
        "minimum_seconds": OBSERVED_FLIGHT_MINIMUM_SECONDS,
        "maximum_seconds": OBSERVED_FLIGHT_MAXIMUM_SECONDS,
        "maximum_observation_gap_seconds": OBSERVED_FLIGHT_MAXIMUM_OBSERVATION_GAP_SECONDS,
        "minimum_moving_steps": OBSERVED_FLIGHT_MINIMUM_MOVING_STEPS,
        "minimum_step_ratio": OBSERVED_FLIGHT_MINIMUM_STEP_RATIO,
        "maximum_backtrack_ratio": OBSERVED_FLIGHT_MAXIMUM_BACKTRACK_RATIO,
        "minimum_speed_ratio_per_second": BLURBALL_MOTION_MINIMUM_SPEED_RATIO_PER_SECOND,
    }


def blurball_inter_rally_filter_provenance() -> dict[str, object]:
    return {
        "side_on_views_only": True,
        "minimum_candidate_seconds": BLURBALL_INTER_RALLY_FILTER_MINIMUM_CANDIDATE_SECONDS,
        "maximum_candidate_seconds": BLURBALL_INTER_RALLY_FILTER_MAXIMUM_CANDIDATE_SECONDS,
        "maximum_expanded_table_ratio": (
            BLURBALL_INTER_RALLY_FILTER_MAXIMUM_EXPANDED_TABLE_RATIO
        ),
        "minimum_visible_run_count": BLURBALL_INTER_RALLY_FILTER_MINIMUM_VISIBLE_RUN_COUNT,
        "minimum_one_way_range_ratio": BLURBALL_INTER_RALLY_FILTER_MINIMUM_ONE_WAY_RANGE_RATIO,
        "maximum_sparse_visibility_ratio": (
            BLURBALL_INTER_RALLY_FILTER_MAXIMUM_SPARSE_VISIBILITY_RATIO
        ),
        "minimum_contiguous_flight_seconds": (
            BLURBALL_INTER_RALLY_FILTER_MINIMUM_CONTIGUOUS_FLIGHT_SECONDS
        ),
        "minimum_coherent_reversal_ratio": (
            BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_REVERSAL_RATIO
        ),
        "minimum_coherent_flight_displacement_ratio": (
            BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_FLIGHT_DISPLACEMENT_RATIO
        ),
        "expanded_table_length_margin_cm": (
            BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM
        ),
        "expanded_table_width_margin_cm": (
            BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM
        ),
        "motion_refinement": {
            "version": 5,
            "minimum_motion_run_seconds": BLURBALL_MOTION_RUN_MINIMUM_SECONDS,
            "minimum_horizontal_range_ratio": BLURBALL_MOTION_RUN_MINIMUM_HORIZONTAL_RANGE_RATIO,
            "minimum_speed_ratio_per_second": BLURBALL_MOTION_MINIMUM_SPEED_RATIO_PER_SECOND,
            "reversal_range_ratio": BLURBALL_MOTION_REVERSAL_RANGE_RATIO,
            "gap_minimum_motion_range_ratio": BLURBALL_MOTION_GAP_MINIMUM_RANGE_RATIO,
            "gap_minimum_motion_support_ratio": BLURBALL_MOTION_GAP_MINIMUM_SUPPORT_RATIO,
            "short_gap_seconds": BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS,
            "long_gap_seconds": BLURBALL_MOTION_CLUSTER_LONG_GAP_SECONDS,
            "stationary_run_seconds": BLURBALL_MOTION_CLUSTER_MINIMUM_STATIONARY_RUN_SECONDS,
            "boundary_context_seconds": BLURBALL_MOTION_CLUSTER_BOUNDARY_CONTEXT_SECONDS,
        },
    }


def blurball_visibility_rallies(
    points: Sequence[TrajectoryPoint],
    fps: float,
    calibration: TableCalibration,
    *,
    motion_config: VisibilityMotionConfig,
    preserve_partial_exchanges: bool = False,
) -> tuple[VisibilityRallySummary, ...]:
    """Refine visible candidates using sustained motion, pauses and transfers.

    Missing detections are never movement evidence. All boundaries remain real
    visible source frames. A separate lead-in hint keeps observed transfers out
    of automatic padding without changing the detector or the serve boundary.
    """
    base = continuous_visibility_rallies(points, fps, motion_config=motion_config)
    if not base or motion_config.vertical_exchange_enabled:
        return base
    ordered = sorted(points, key=lambda point: point.frame)
    frames = [point.frame for point in ordered]
    # Preserve positive transfer boundaries even when the motion gate rejects
    # the candidate before the later refinement/slow-pass stages can see it.
    pass_ends: list[float] = []
    for candidate in continuous_visibility_rallies(ordered, fps):
        observed = ordered[
            bisect_left(frames, candidate.start_frame - math.ceil(fps * 0.2)):
            bisect_right(frames, candidate.end_frame)
        ]
        if _slow_transfer_runs(observed, calibration, motion_config):
            pass_ends.append(candidate.end_time)
    accepted: list[VisibilityRallySummary] = []
    for rally in base:
        segment = ordered[bisect_left(frames, rally.start_frame):bisect_right(frames, rally.end_frame)]
        if _is_inter_rally_fragment(rally, segment, calibration, motion_config):
            continue
        accepted.extend(_refine_motion_candidate(
            rally, segment, fps, calibration, motion_config,
            preserve_partial_exchanges=preserve_partial_exchanges,
        ))
    refined: list[VisibilityRallySummary] = []
    last_rejected: VisibilityRallySummary | None = None
    for rally in accepted:
        if rally.end_time - rally.start_time < 0.6:
            continue
        # Confirmation may start after a brief detector dropout. Include only
        # the small observed prefix when checking whether this is a slow pass.
        segment = ordered[bisect_left(frames, rally.start_frame - math.ceil(fps * 0.2)):bisect_right(frames, rally.end_frame)]
        if not preserve_partial_exchanges and _slow_transfer_runs(segment, calibration, motion_config):
            last_rejected = rally
            continue
        # Only trim automatic padding, never move the observed rally/serve start.
        # A recent observed slow pass is positive evidence; missing frames alone
        # cannot shorten the configured lead-in.
        preceding = [point for point in ordered[
            bisect_left(frames, rally.start_frame - math.ceil(fps * 3)):bisect_left(frames, rally.start_frame)
        ] if point.time >= rally.start_time - 3 and (
            not refined or point.time > refined[-1].end_time
        )]
        transfers = _slow_transfer_runs(preceding, calibration, motion_config)
        if transfers and rally.start_time - transfers[-1][-1].time <= BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS:
            boundary = transfers[-1][-1].time + 1 / fps
            rally = replace(rally, lead_in_start_time=max(
                rally.lead_in_start_time or 0, min(rally.start_time, boundary),
            ))
        if last_rejected is not None and 0 <= rally.start_time - last_rejected.end_time <= 3:
            # Removing a candidate also removes its overlap with the next clip.
            # Do not let the next clip's automatic padding restore that pass.
            boundary = min(rally.start_time, last_rejected.end_time + 1 / fps)
            rally = replace(rally, lead_in_start_time=max(rally.lead_in_start_time or 0, boundary))
        previous_pass = bisect_right(pass_ends, rally.start_time) - 1
        if previous_pass >= 0 and rally.start_time - pass_ends[previous_pass] <= 3:
            boundary = min(rally.start_time, pass_ends[previous_pass] + 1 / fps)
            rally = replace(rally, lead_in_start_time=max(rally.lead_in_start_time or 0, boundary))
        rally_segment = ordered[bisect_left(frames, rally.start_frame):bisect_right(frames, rally.end_frame)]
        rally = _trim_returned_ball_prefix(rally, rally_segment, motion_config, fps)
        trimmed_segment = ordered[bisect_left(frames, rally.start_frame):bisect_right(frames, rally.end_frame)]
        if not _has_insufficient_flight_motion(
            rally, trimmed_segment, calibration, motion_config,
            preserve_partial_exchanges=preserve_partial_exchanges,
        ):
            refined.append(rally)
        else:
            last_rejected = rally
    return tuple(refined)


def _has_insufficient_flight_motion(
    rally: VisibilityRallySummary, points: Sequence[TrajectoryPoint],
    calibration: TableCalibration, config: VisibilityMotionConfig,
    *, preserve_partial_exchanges: bool = False,
) -> bool:
    """Reject static jumps and isolated off-table arcs, preserving sparse returns."""
    runs = _contiguous_visible_runs([
        point for point in points
        if point.visibility and rally.start_time <= point.time <= rally.end_time
    ])
    width, height = config.analysis_width_pixels, config.analysis_height_pixels
    flights = [run for run in runs if (
        run[-1].time - run[0].time + 1e-9 >= 0.1
        and max(p.x for p in run) - min(p.x for p in run) >= width * 0.15
    )]
    weak_flights = [run for run in runs if (
        run[-1].time - run[0].time + BLURBALL_MOTION_TIMESTAMP_TOLERANCE_SECONDS >= 0.1
        and max(p.x for p in run) - min(p.x for p in run) >= width * 0.04
    )]
    maximum_range = max((
        max(p.x for p in run) - min(p.x for p in run)
        for run in runs if run[-1].time - run[0].time + 1e-9 >= 0.1
    ), default=0)
    duration = rally.end_time - rally.start_time
    if not flights and len(weak_flights) < 2 and duration < 6 and maximum_range < width * 0.08:
        return True
    if len(flights) == 1 and duration < 1.2:
        flight = flights[0]
        # A brief detection moving entirely above the table can be a face or
        # racket. It has no observed table flight to support a short rally.
        if (flight[-1].time - flight[0].time <= 0.35
                and max(p.y for p in flight) < min(y for _, y in calibration.points) - height * 0.05):
            return True
    if len(flights) >= 2 and duration < 3:
        direction = flights[0][-1].x - flights[0][0].x
        if all(
            _motion_reversals(run, width) == 0
            and max(p.y for p in run) - min(p.y for p in run) > height * 0.3
            and (run[-1].x - run[0].x) * direction > 0
            for run in flights
        ):
            # Short returns in a foreshortened view may not span the 15%
            # strong-flight gate. An observed opposite return invalidates the
            # claim that all motion is one-way, even when that return is short.
            if preserve_partial_exchanges and any(
                _is_observed_horizontal_flight(
                    run, width, minimum_displacement_ratio=OBSERVED_RETURN_WEAK_DISPLACEMENT_RATIO,
                )
                and (run[-1].x - run[0].x) * direction < 0
                and any(0 <= run[0].time - flight[-1].time <= OBSERVED_RETURN_MAXIMUM_GAP_SECONDS
                        for flight in flights)
                for run in weak_flights
            ):
                return False
            return True
    return False


def _is_observed_horizontal_flight(
    run: Sequence[TrajectoryPoint], width: float, *, minimum_displacement_ratio: float,
) -> bool:
    """A distributed short flight, not a gap or one jump to a fixed detection."""
    if len(run) < OBSERVED_FLIGHT_MINIMUM_POINTS or any(not p.visibility for p in run):
        return False
    duration = run[-1].time - run[0].time
    if not OBSERVED_FLIGHT_MINIMUM_SECONDS - 1e-9 <= duration <= OBSERVED_FLIGHT_MAXIMUM_SECONDS + 1e-9:
        return False
    if any(not 0 < b.time - a.time <= OBSERVED_FLIGHT_MAXIMUM_OBSERVATION_GAP_SECONDS + 1e-9
           for a, b in zip(run, run[1:])):
        return False
    displacement = run[-1].x - run[0].x
    if (abs(displacement) < width * minimum_displacement_ratio
            or abs(displacement) / duration / width < BLURBALL_MOTION_MINIMUM_SPEED_RATIO_PER_SECOND):
        return False
    steps = [b.x - a.x for a, b in zip(run, run[1:])]
    forward = sum(abs(step) for step in steps if step * displacement > 0)
    backward = sum(abs(step) for step in steps if step * displacement < 0)
    return (sum(step * displacement > 0 and abs(step) >= width * OBSERVED_FLIGHT_MINIMUM_STEP_RATIO
                for step in steps) >= OBSERVED_FLIGHT_MINIMUM_MOVING_STEPS
            and backward <= forward * OBSERVED_FLIGHT_MAXIMUM_BACKTRACK_RATIO)


def _trim_returned_ball_prefix(
    rally: VisibilityRallySummary, points: Sequence[TrajectoryPoint],
    config: VisibilityMotionConfig, fps: float,
) -> VisibilityRallySummary:
    """Separate a steep one-way return from a later observed serve toss."""
    visible = [point for point in points if (
        point.visibility and rally.start_time <= point.time <= rally.end_time
    )]
    runs = _contiguous_visible_runs(visible)
    width, height = config.analysis_width_pixels, config.analysis_height_pixels
    for toss in runs:
        if toss[0].time - rally.start_time < 1.5:
            continue
        if not (
            toss[-1].time - toss[0].time >= 0.2
            and toss[0].y - min(p.y for p in toss) >= height * 0.35
            and max(p.x for p in toss) - min(p.x for p in toss) <= width * 0.08
        ):
            continue
        prior_flights = [run for run in runs if (
            run[-1].time < toss[0].time and run[-1].time - run[0].time >= 0.1
            and max(p.x for p in run) - min(p.x for p in run) >= width * 0.15
        )]
        if len(prior_flights) != 1:
            continue
        arc = prior_flights[0]
        if not (
            0.4 <= arc[-1].time - arc[0].time <= 1.2
            and _motion_reversals(arc, width) == 0
            and max(p.y for p in arc) - min(p.y for p in arc) >= height * 0.4
            and toss[0].time - arc[-1].time >= 1
        ):
            continue
        if not any(
            run[0].time > toss[0].time and run[0].time - toss[-1].time < 1
            and max(p.x for p in run) - min(p.x for p in run) > width * 0.3
            for run in runs
        ):
            continue
        prefix = [run for run in runs if (
            arc[-1].time <= run[-1].time < toss[0].time
            and run[-1].time - run[0].time >= 0.1
        )]
        floor = max(run[-1].time for run in prefix) + 1 / fps
        return replace(
            rally, start_frame=toss[0].frame, start_time=toss[0].time,
            lead_in_start_time=max(rally.lead_in_start_time or 0, min(toss[0].time, floor)),
        )
    return rally


def _transfer_observation_runs(
    visible: Sequence[TrajectoryPoint], width: float,
) -> tuple[tuple[TrajectoryPoint, ...], ...]:
    groups: list[list[TrajectoryPoint]] = []
    for run in _contiguous_visible_runs(visible):
        if (groups and run[0].time - groups[-1][-1].time <= 0.1 + 1e-9
                and abs(run[0].x - groups[-1][-1].x) <= width * 0.2
                and (run[-1].x - run[0].x) * (groups[-1][-1].x - groups[-1][0].x) >= 0):
            groups[-1].extend(run)
        else:
            groups.append(list(run))
    return tuple(tuple(group) for group in groups)


def _slow_transfer_runs(
    points: Sequence[TrajectoryPoint], calibration: TableCalibration,
    config: VisibilityMotionConfig,
) -> tuple[tuple[TrajectoryPoint, ...], ...]:
    """Positive slow-flight evidence, with sparse serves/returns protected.

    Repeated passes can reverse direction between visible runs. A reversal alone
    is therefore insufficient; genuine fast flights and observed table flights
    veto this conservative filter. Speeds use elapsed source time and ROI width.
    """
    width = config.analysis_width_pixels
    runs = [run for run in _transfer_observation_runs([
        point for point in points if point.visibility == 1
    ], width) if run[-1].time - run[0].time + 1e-9 >= 0.1]
    slow: list[tuple[TrajectoryPoint, ...]] = []
    for run in runs:
        duration = run[-1].time - run[0].time
        displacement = abs(run[-1].x - run[0].x) / width
        span = (max(point.x for point in run) - min(point.x for point in run)) / width
        if _motion_reversals(run, width):
            return ()
        if span >= 0.15 and span / duration >= BLURBALL_SLOW_TRANSFER_FAST_FLIGHT_SPEED_RATIO:
            return ()
        if displacement >= 0.30 and _table_activity_ratios(run, calibration)[1] >= 0.60:
            return ()
        sample_seconds = min((b.time - a.time for a, b in zip(run, run[1:]) if b.time > a.time), default=0)
        if (duration + sample_seconds >= BLURBALL_SLOW_TRANSFER_MINIMUM_SECONDS
                and displacement >= BLURBALL_SLOW_TRANSFER_MINIMUM_DISPLACEMENT_RATIO
                and span / duration < BLURBALL_SLOW_TRANSFER_MAXIMUM_SPEED_RATIO):
            slow.append(run)
    if slow and any(
        run[0].time - slow[-1][-1].time > BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS
        and run[-1].time - run[0].time >= BLURBALL_MOTION_RUN_MINIMUM_SECONDS
        and max(point.x for point in run) - min(point.x for point in run) >= width * 0.15
        for run in runs
    ):
        # A pass followed by a separate serve/exchange is a mixed candidate,
        # not a reason to delete the entire interval.
        return ()
    if len(slow) == 1:
        flight = slow[0]
        # A slow serve followed immediately by a shorter opposite flight is
        # still an exchange even if neither flight meets the fast-flight gate.
        if any(
            0 <= run[0].time - flight[-1].time <= 0.5
            and run[-1].time - run[0].time <= 0.75
            and abs(run[-1].x - run[0].x) >= width * 0.30
            and (run[-1].x - run[0].x) * (flight[-1].x - flight[0].x) < 0
            for run in runs
        ):
            return ()
    return tuple(slow)


def _trim_slow_run_tail(
    run: Sequence[TrajectoryPoint], fps: float, config: VisibilityMotionConfig,
    *, discard_inactive: bool = False,
) -> tuple[tuple[TrajectoryPoint, ...], bool]:
    if run[-1].time - run[0].time < 0.5:
        return tuple(run), False
    xs = _median_smooth([point.x for point in run])
    ys = _median_smooth([point.y for point in run])
    step = max(1, round(fps * 0.1))
    active: list[int] = []
    for index in range(len(run) - step):
        elapsed = run[index + step].time - run[index].time
        speed = math.hypot(
            (xs[index + step] - xs[index]) / config.analysis_width_pixels,
            (ys[index + step] - ys[index]) / config.analysis_height_pixels,
        ) / elapsed
        if speed >= BLURBALL_MOTION_MINIMUM_SPEED_RATIO_PER_SECOND:
            active.extend((index, index + step))
    if not active:
        slow_drift = (
            discard_inactive and run[-1].time - run[0].time >= 1.0
            and max(ys) - min(ys) <= config.analysis_height_pixels * .02
            and max(xs) - min(xs) >= config.analysis_width_pixels * .05
        )
        return ((), True) if slow_drift else (tuple(run), False)
    context = round(fps * 0.1)
    start = max(0, min(active) - context)
    end = min(len(run) - 1, max(active) + context)
    trimmed_tail = run[-1].time - run[end].time >= 0.4
    return tuple(run[start:end + 1]), trimmed_tail


def _motion_reversals(run: Sequence[TrajectoryPoint], width: float) -> int:
    return _significant_reversals(
        _median_smooth([point.x for point in run]),
        width * BLURBALL_MOTION_REVERSAL_RANGE_RATIO,
    )


def _motion_runs_have_rally_break(
    previous: Sequence[TrajectoryPoint], current: Sequence[TrajectoryPoint],
    points: Sequence[TrajectoryPoint], frames: Sequence[int], width: float,
    height: float | None = None,
    *, preserve_partial_exchanges: bool = False,
) -> bool:
    height = height or width
    elapsed = current[0].time - previous[-1].time
    if elapsed < BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS:
        return False
    gap = points[bisect_right(frames, previous[-1].frame):bisect_left(frames, current[0].frame)]
    runs = _contiguous_visible_runs([point for point in gap if point.visibility == 1])
    moving = [run for run in runs if (
        run[-1].time - run[0].time >= BLURBALL_MOTION_RUN_MINIMUM_SECONDS
        and max(point.x for point in run) - min(point.x for point in run)
        >= width * BLURBALL_MOTION_GAP_MINIMUM_RANGE_RATIO
    )]
    support = sum(run[-1].time - run[0].time for run in moving) / elapsed
    if len(moving) >= 3 and support >= BLURBALL_MOTION_GAP_MINIMUM_SUPPORT_RATIO:
        return False
    # A visible ball is not necessarily stationary. Check movement before using
    # a held-ball interval as a break; sparse occlusions alone remain bridgeable.
    stationary = any(
        run[-1].time - run[0].time >= BLURBALL_MOTION_CLUSTER_MINIMUM_STATIONARY_RUN_SECONDS
        and max(point.x for point in run) - min(point.x for point in run)
        < width * BLURBALL_MOTION_GAP_MINIMUM_RANGE_RATIO
        and max(point.y for point in run) - min(point.y for point in run)
        < height * BLURBALL_MOTION_GAP_MINIMUM_RANGE_RATIO
        for run in runs
    )
    # A side-on rally can temporarily move mostly vertically in screen space.
    # Repeated observed flights support continuity across that short interval.
    vertical = [run for run in runs if (
        run[-1].time - run[0].time + 1e-9 >= 0.1
        and max(point.y for point in run) - min(point.y for point in run) >= height * 0.15
    )]
    vertical_support = sum(run[-1].time - run[0].time for run in vertical) / elapsed
    if (not stationary and elapsed <= 3.0 and len(vertical) >= 2
            and (vertical_support >= 0.15 or (
                preserve_partial_exchanges and len(vertical) >= 3 and vertical_support >= 0.12
            ))):
        return False
    monotonic_pause = (
        elapsed >= BLURBALL_MOTION_MONOTONIC_PAUSE_SECONDS
        and previous[-1].time - previous[0].time >= 0.6
        and _motion_reversals(previous, width) == 0
        and max(p.y for p in previous) - min(p.y for p in previous) >= height * 0.15
        and (max(p.x for p in previous) - min(p.x for p in previous))
        / width / (previous[-1].time - previous[0].time) < 1.0
    )
    return elapsed >= BLURBALL_MOTION_CLUSTER_LONG_GAP_SECONDS or stationary or monotonic_pause


def _has_rhythmic_exchange(runs: Sequence[Sequence[TrajectoryPoint]], width: float) -> bool:
    for run in runs:
        reversals = _motion_reversals(run, width)
        if reversals and (run[-1].time - run[0].time) / (reversals + 1) <= 1.0:
            return True
    directions = [
        run[-1].x - run[0].x for run in runs
        if abs(run[-1].x - run[0].x) >= width * 0.08
        and run[-1].time - run[0].time <= 1.0
    ]
    return any(first * second < 0 for first, second in zip(directions, directions[1:]))


def _observed_exchange_times(points: Sequence[TrajectoryPoint], width: float) -> tuple[float, ...]:
    """Find opposed fast flights even when a run includes a slow/held tail.

    Each flight needs several actual observations with short supported gaps;
    displacement across a long occlusion is never treated as a flight.
    """
    visible = [point for point in points if point.visibility]
    flights: list[tuple[float, float, float, float]] = []
    for start in range(len(visible) - 3):
        first = visible[start]
        for end in range(start + 1, len(visible)):
            last = visible[end]
            duration = last.time - first.time
            if duration > 0.5 + 1e-9 or last.time - visible[end - 1].time > 0.1 + 1e-9:
                break
            if end - start < 3 or duration < 0.1 - 1e-9:
                continue
            displacement = last.x - first.x
            speed = abs(displacement) / duration / width
            if abs(displacement) >= width * 0.15 and speed >= 0.6:
                steps = [b.x - a.x for a, b in zip(visible[start:end], visible[start + 1:end + 1])]
                forward = sum(abs(step) for step in steps if step * displacement > 0)
                backward = sum(abs(step) for step in steps if step * displacement < 0)
                # A jump to a static false detection followed by repeated
                # coordinates is not a fast flight. Require distributed motion.
                if (sum(step * displacement > 0 and abs(step) >= width * .015 for step in steps) < 3
                        or backward > forward * .15):
                    continue
                flights.append((first.time, last.time, displacement, speed))
                break
    turns = []
    for index, current in enumerate(flights):
        for previous_index in range(index - 1, -1, -1):
            previous = flights[previous_index]
            if current[0] - previous[0] > 1.0 + 1e-9:
                break
            if (0 <= current[0] - previous[1] <= 0.5
                    and previous[2] * current[2] < 0
                    and max(previous[3], current[3]) >= 1.0):
                turn = (previous[1] + current[0]) / 2
                if not turns or turn - turns[-1] > 0.2:
                    turns.append(turn)
                break
    return tuple(turns)


def _refine_motion_candidate(
    rally: VisibilityRallySummary, points: Sequence[TrajectoryPoint], fps: float,
    calibration: TableCalibration, config: VisibilityMotionConfig,
    *, preserve_partial_exchanges: bool = False,
) -> tuple[VisibilityRallySummary, ...]:
    width = config.analysis_width_pixels
    visible = [point for point in points if point.visibility == 1]
    evidence: list[tuple[TrajectoryPoint, ...]] = []
    transfers: list[tuple[TrajectoryPoint, ...]] = []
    for original in _contiguous_visible_runs(visible):
        run, trimmed_tail = _trim_slow_run_tail(
            original, fps, config, discard_inactive=preserve_partial_exchanges,
        )
        if not run:
            # An observed inactive interval cannot extend motion evidence. It
            # is a boundary hint, not a declared slow-transfer exclusion.
            transfers.append(original)
            continue
        if trimmed_tail:
            transfers.append(tuple(point for point in original if point.frame >= run[-1].frame))
        duration = run[-1].time - run[0].time
        span = max(point.x for point in run) - min(point.x for point in run)
        if duration < BLURBALL_MOTION_RUN_MINIMUM_SECONDS or span < width * BLURBALL_MOTION_RUN_MINIMUM_HORIZONTAL_RANGE_RATIO:
            continue
        strict, _ = _table_activity_ratios(run, calibration)
        if duration >= 1.0 and strict >= 0.90 and _motion_reversals(run, width) == 0:
            transfers.append(run)
        else:
            evidence.append(run)
    if not evidence:
        # Long, partially observed rallies need more than lack of large motion
        # to reject them. Short candidates consisting of static detections and
        # disconnected jumps have no sustained flight evidence.
        short_flights = [run for run in _contiguous_visible_runs(visible) if (
            run[-1].time - run[0].time + 1e-9 >= 0.1
            and max(point.x for point in run) - min(point.x for point in run) >= width * 0.08
        )]
        vertical_flight = any(
            run[-1].time - run[0].time >= BLURBALL_MOTION_RUN_MINIMUM_SECONDS
            and max(point.y for point in run) - min(point.y for point in run)
            >= config.analysis_height_pixels * 0.15
            for run in _contiguous_visible_runs(visible)
        )
        table_flight = any(_table_activity_ratios(run, calibration)[1] >= 0.6 for run in short_flights)
        return (rally,) if (
            rally.end_time - rally.start_time > 3.0 or len(short_flights) >= 2
            or vertical_flight or table_flight
        ) else ()

    strong = [run for run in evidence if (
        max(point.x for point in run) - min(point.x for point in run) >= width * 0.15
    )]
    isolated: list[tuple[TrajectoryPoint, ...]] = []
    for index, run in enumerate(strong):
        before = run[0].time - strong[index - 1][-1].time if index else math.inf
        after = strong[index + 1][0].time - run[-1].time if index + 1 < len(strong) else math.inf
        if (len(strong) > 1 and _motion_reversals(run, width) == 0
                and before >= 1.5 - BLURBALL_MOTION_TIMESTAMP_TOLERANCE_SECONDS
                and after >= 1.5 - BLURBALL_MOTION_TIMESTAMP_TOLERANCE_SECONDS):
            observed_prefix = [point for point in points
                               if run[0].time - 0.2 <= point.time <= run[-1].time]
            if (before < 1.5 or after < 1.5) and not _slow_transfer_runs(observed_prefix, calibration, config):
                continue
            # Trimming slow edge samples must not make an observed pass appear
            # too short to separate from the following serve.
            if run[-1].time - run[0].time >= 0.9 or _slow_transfer_runs(observed_prefix, calibration, config):
                isolated.append(run)
    if isolated:
        evidence = [run for run in evidence if not any(
            transfer[0].time - 0.25 <= run[0].time and run[-1].time <= transfer[-1].time + 0.25
            for transfer in isolated
        )]
        transfers.extend(isolated)
    if not evidence:
        return ()

    frames = [point.frame for point in points]
    groups: list[list[tuple[TrajectoryPoint, ...]]] = []
    for run in evidence:
        if not groups or _motion_runs_have_rally_break(
            groups[-1][-1], run, points, frames, width, config.analysis_height_pixels,
            preserve_partial_exchanges=preserve_partial_exchanges,
        ):
            groups.append([run])
        else:
            groups[-1].append(run)
    if len(groups) == 1 and not transfers and rally.end_time - rally.start_time < 5.0:
        # Missing tail detections do not establish an idle/transfer boundary.
        # Preserve the validated visibility interval when there is no positive
        # reason to split it or remove a slow/isolated flight.
        return (rally,)
    accepted: list[VisibilityRallySummary] = []
    context = round(fps * BLURBALL_MOTION_CLUSTER_BOUNDARY_CONTEXT_SECONDS)
    for index, group in enumerate(groups):
        first, last = group[0][0], group[-1][-1]
        # Short exchanges may contain only one detected fast flight. Include
        # neighboring short runs, which were too brief to form a motion group.
        nearby_runs = _contiguous_visible_runs([
            point for point in visible if first.time - 0.5 <= point.time <= last.time + 0.25
        ])
        fast_short_flight = last.time - first.time < 1.5 and any(
            (max(point.x for point in run) - min(point.x for point in run))
            / width / (run[-1].time - run[0].time) >= 0.9
            for run in nearby_runs
            if run[-1].time - run[0].time + 1e-9 >= 0.1
        )
        partial_exchange = preserve_partial_exchanges and _observed_exchange_times(
            [point for point in visible if first.time <= point.time <= last.time], width,
        )
        if len(groups) > 1 and not fast_short_flight and not _has_rhythmic_exchange(group, width) and not partial_exchange:
            continue
        start = max(rally.start_frame, first.frame - context)
        end = min(rally.end_frame, last.frame + context)
        if index == 0 and first.time - rally.start_time < BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS:
            start = rally.start_frame
        if (index == len(groups) - 1
                and rally.end_time - last.time < BLURBALL_MOTION_CLUSTER_SHORT_GAP_SECONDS
                and not any(run[0].time >= last.time for run in transfers)):
            end = rally.end_frame
        segment = points[bisect_left(frames, start):bisect_right(frames, end)]
        observed = [point for point in segment if point.visibility == 1]
        if not observed or observed[-1].time - observed[0].time < 0.6:
            continue
        candidate = VisibilityRallySummary(
            observed[0].frame, observed[-1].frame, observed[0].time, observed[-1].time,
            max((
                min(observed[0].time, transfer[-1].time + 1 / fps)
                for transfer in transfers if 0 < observed[0].time - transfer[-1].time <= 3
            ), default=None),
        )
        if _is_ball_exchange(segment, fps, config) and not _is_inter_rally_fragment(candidate, segment, calibration, config):
            accepted.append(candidate)
    sparse_groups = len(groups) > 1 and all(
        group[-1][-1].time - group[0][0].time < 0.6 for group in groups
    )
    if not accepted and not transfers and (
        rally.end_time - rally.start_time < 4.0 or sparse_groups
    ):
        # Do not erase an already validated rally because its sparse motion
        # samples cannot independently establish new start/end boundaries.
        return (rally,)
    return tuple(accepted)


def _table_activity_ratios(
    visible: Sequence[TrajectoryPoint],
    calibration: TableCalibration,
) -> tuple[float, float]:
    coordinates = [
        calibration.image_to_table(point.x, point.y) for point in visible
    ]
    strict = sum(
        0 <= table_x <= TABLE_LENGTH_CM and 0 <= table_y <= TABLE_WIDTH_CM
        for table_x, table_y in coordinates
    ) / len(visible)
    expanded = sum(
        -BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM
        <= table_x
        <= TABLE_LENGTH_CM + BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM
        and -BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM
        <= table_y
        <= TABLE_WIDTH_CM + BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM
        for table_x, table_y in coordinates
    ) / len(visible)
    return strict, expanded


def _is_inter_rally_fragment(
    rally: VisibilityRallySummary,
    points: Sequence[TrajectoryPoint],
    calibration: TableCalibration,
    motion_config: VisibilityMotionConfig,
) -> bool:
    duration = rally.end_time - rally.start_time
    if (
        duration + 1e-9 < BLURBALL_INTER_RALLY_FILTER_MINIMUM_CANDIDATE_SECONDS
        or duration - 1e-9 > BLURBALL_INTER_RALLY_FILTER_MAXIMUM_CANDIDATE_SECONDS
    ):
        return False

    visible = [point for point in points if point.visibility == 1]
    if not visible:
        return False
    runs = _contiguous_visible_runs(visible)
    if len(runs) < BLURBALL_INTER_RALLY_FILTER_MINIMUM_VISIBLE_RUN_COUNT:
        return False

    expanded_table_points = sum(
        -BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM
        <= table_x
        <= TABLE_LENGTH_CM + BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_LENGTH_MARGIN_CM
        and -BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM
        <= table_y
        <= TABLE_WIDTH_CM + BLURBALL_INTER_RALLY_FILTER_EXPANDED_TABLE_WIDTH_MARGIN_CM
        for table_x, table_y in (
            calibration.image_to_table(point.x, point.y) for point in visible
        )
    )
    expanded_table_ratio = expanded_table_points / len(visible)
    if expanded_table_ratio >= BLURBALL_INTER_RALLY_FILTER_MAXIMUM_EXPANDED_TABLE_RATIO:
        return False

    if _has_coherent_horizontal_exchange(runs, motion_config.analysis_width_pixels) or any(
        0.1 <= run[-1].time - run[0].time <= 0.75
        and _significant_reversals(
            _median_smooth([p.x for p in run]), motion_config.analysis_width_pixels * 0.12,
        ) >= 1
        for run in runs
    ):
        return False

    maximum_contiguous_range_ratio = max(
        (
            (max(point.x for point in run) - min(point.x for point in run))
            / motion_config.analysis_width_pixels
            for run in runs
            if run[-1].time - run[0].time + 1e-9
            >= BLURBALL_INTER_RALLY_FILTER_MINIMUM_CONTIGUOUS_FLIGHT_SECONDS
        ),
        default=0.0,
    )
    visibility_ratio = len(visible) / (visible[-1].frame - visible[0].frame + 1)
    return (
        maximum_contiguous_range_ratio + 1e-9
        >= BLURBALL_INTER_RALLY_FILTER_MINIMUM_ONE_WAY_RANGE_RATIO
        or visibility_ratio < BLURBALL_INTER_RALLY_FILTER_MAXIMUM_SPARSE_VISIBILITY_RATIO
    )


def _contiguous_visible_runs(
    visible: Sequence[TrajectoryPoint],
) -> tuple[tuple[TrajectoryPoint, ...], ...]:
    if not visible:
        return ()
    runs: list[tuple[TrajectoryPoint, ...]] = []
    start = 0
    for index in range(1, len(visible) + 1):
        if index == len(visible) or visible[index].frame != visible[index - 1].frame + 1:
            runs.append(tuple(visible[start:index]))
            start = index
    return tuple(runs)


def _has_coherent_horizontal_exchange(
    runs: Sequence[Sequence[TrajectoryPoint]],
    analysis_width_pixels: float,
) -> bool:
    reversal_excursion = (
        analysis_width_pixels
        * BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_REVERSAL_RATIO
    )
    if any(
        _significant_reversals(
            _median_smooth([float(point.x) for point in run]),
            reversal_excursion,
        )
        >= 1
        for run in runs
    ):
        return True

    directions: list[int] = []
    for run in runs:
        duration = run[-1].time - run[0].time
        displacement = float(run[-1].x - run[0].x)
        if (
            (duration + 1e-9 >= BLURBALL_INTER_RALLY_FILTER_MINIMUM_CONTIGUOUS_FLIGHT_SECONDS
             and abs(displacement) + 1e-9 >= analysis_width_pixels
             * BLURBALL_INTER_RALLY_FILTER_MINIMUM_COHERENT_FLIGHT_DISPLACEMENT_RATIO)
            or (duration + 1e-9 >= 0.10 and abs(displacement) >= analysis_width_pixels * 0.20)
        ):
            directions.append(1 if displacement > 0 else -1)
    return any(first != second for first, second in zip(directions, directions[1:]))
