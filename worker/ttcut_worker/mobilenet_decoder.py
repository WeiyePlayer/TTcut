"""Balanced Viterbi temporal decoder and C5 default clip policy for MobileNetV4.

NumPy-only port of ``reference/v4_student/temporal_decoder.py``,
``reference/rally_detection/decoder.py`` and ``reference/v4_student/c3_policy.py``
for strategy ``E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70``. The shipping clip
policy is ``c5_v1``: C3 v2 with the serve lead capped at 1.5 s before the first play
(``max(rally_start, first_play_start - 1.5)``). Must not import Torch or Pillow.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path

import numpy as np

from .errors import ModelResourceError

CLASSES = ("serve", "play", "other")
SERVE, PLAY, OTHER = 0, 1, 2

POLICY_FILENAME = "rally_decoder_v5_balanced_viterbi_dual1250_6fps.json"
POLICY_SHA256 = "03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e"
CHECKPOINT_SHA256 = "19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f"
MODEL_ID = "mobilenetv4_conv_medium_dual_s1250_ema"
DECODER_ID = "E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70"
ALGORITHM = "balanced_viterbi_v1"
CLIP_POLICY_ID = "c5_v1"
ANALYSIS_FPS = 6.0
VIEWS = ("center_4x3", "full_frame")
PREPROCESSING = {
    "center_4x3": {
        "sdr": "ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1",
        "hdr": "ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1",
        "input_width": 340,
        "input_height": 255,
    },
    "full_frame": {
        "sdr": "ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1",
        "hdr": "ffmpeg_setpts_fps6_near_hable_fullfit_bicubic_448x252_pad0_imagenet_v1",
        "input_width": 448,
        "input_height": 252,
    },
}

KEEP_SERVE_ONLY = False
SPLIT_MERGE_MAX_GAP_SECONDS = 1.5
MIN_PLAY_WITH_SERVE_SECONDS = 1.5
MIN_PLAY_WITHOUT_SERVE_SECONDS = 2.0
# Three independent 1.5 s parameters: only the serve lead changed from C3 (2.5 s).
MAX_SERVE_LEAD_SECONDS = 1.5
C3_MAX_SERVE_LEAD_SECONDS = 2.5
FALLBACK_LEAD_SECONDS = 0.6
POST_ROLL_SECONDS = 0.2
MERGE_TOLERANCE_SECONDS = 1e-6

REQUIRED_DECODER_FIELDS = {
    "serve_bias",
    "serve_multiplier",
    "temperature",
    "switch_cost",
    "transition_cost",
    "min_duration_sec",
    "serve_context_bias",
    "context_lookback_sec",
    "context_play_prob",
    "context_play_dur_sec",
    "context_play_gap_sec",
    "context_min_serve_prob",
    "smooth_method",
    "smooth_window_sec",
    "causal_smooth",
    "post_lookback",
}

REQUIRED_CLIP_POLICY_FIELDS = {
    "id",
    "keep_serve_only",
    "split_merge_max_gap_seconds",
    "min_play_with_serve_seconds",
    "min_play_without_serve_seconds",
    "max_serve_lead_seconds",
    "fallback_lead_seconds",
    "post_roll_seconds",
    "merge_tolerance_seconds",
}


def load_policy(path: str | Path) -> dict:
    policy_path = Path(path)
    try:
        content = policy_path.read_bytes()
    except OSError as exc:
        raise ModelResourceError(f"Bundled rally policy is missing: {policy_path}") from exc
    if hashlib.sha256(content).hexdigest() != POLICY_SHA256:
        raise ModelResourceError("Bundled rally policy SHA-256 mismatch.")
    try:
        policy = json.loads(content.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ModelResourceError("Bundled rally policy is not valid JSON.") from exc
    validate_policy(policy)
    return policy


def validate_policy(policy: object) -> None:
    try:
        if not isinstance(policy, dict):
            raise ValueError("policy")
        if (
            policy["schema_version"] != 3
            or policy["preprocessing"] != PREPROCESSING
            or list(policy["class_order"]) != list(CLASSES)
            or float(policy["analysis_fps"]) != ANALYSIS_FPS
            or policy["checkpoint_sha256"] != CHECKPOINT_SHA256
            or policy["model_id"] != MODEL_ID
            or policy["decoder_id"] != DECODER_ID
            or policy["algorithm"] != ALGORITHM
            or policy["clip_policy_id"] != CLIP_POLICY_ID
        ):
            raise ValueError("identity")
        decoder = policy["decoder"]
        if not isinstance(decoder, dict) or set(decoder) != REQUIRED_DECODER_FIELDS:
            raise ValueError("decoder")
        if decoder["smooth_method"] != "moving_average" or decoder["causal_smooth"] is not False:
            raise ValueError("smoothing")
        if decoder["post_lookback"] is not None:
            raise ValueError("post_lookback")
        tc = np.asarray(decoder["transition_cost"], dtype=np.float64)
        md = np.asarray(decoder["min_duration_sec"], dtype=np.float64)
        if tc.shape != (3, 3) or not np.isfinite(tc).all() or np.any(tc < 0.0):
            raise ValueError("transition_cost")
        if md.shape != (3,) or not np.isfinite(md).all() or np.any(md < 0.0):
            raise ValueError("min_duration_sec")
        clip_policy = policy["clip_policy"]
        if not isinstance(clip_policy, dict) or set(clip_policy) != REQUIRED_CLIP_POLICY_FIELDS:
            raise ValueError("clip_policy")
        if (
            clip_policy["id"] != CLIP_POLICY_ID
            or clip_policy["keep_serve_only"] is not KEEP_SERVE_ONLY
            or float(clip_policy["split_merge_max_gap_seconds"]) != SPLIT_MERGE_MAX_GAP_SECONDS
            or float(clip_policy["min_play_with_serve_seconds"]) != MIN_PLAY_WITH_SERVE_SECONDS
            or float(clip_policy["min_play_without_serve_seconds"]) != MIN_PLAY_WITHOUT_SERVE_SECONDS
            or float(clip_policy["max_serve_lead_seconds"]) != MAX_SERVE_LEAD_SECONDS
            or float(clip_policy["fallback_lead_seconds"]) != FALLBACK_LEAD_SECONDS
            or float(clip_policy["post_roll_seconds"]) != POST_ROLL_SECONDS
            or float(clip_policy["merge_tolerance_seconds"]) != MERGE_TOLERANCE_SECONDS
        ):
            raise ValueError("clip_policy_values")
    except (KeyError, TypeError, ValueError) as exc:
        raise ModelResourceError("Bundled rally policy has an unsupported format.") from exc


def validate_probs(values: np.ndarray) -> np.ndarray:
    """Validate and return a float64 [N, 3] probability matrix summing to 1."""
    p = np.asarray(values, dtype=np.float64)
    if p.ndim != 2 or p.shape[1] != 3:
        raise ValueError(f"Expected [N, 3] probabilities, got shape {p.shape}")
    if len(p) == 0:
        return p.copy()
    if not np.isfinite(p).all():
        raise ValueError("Probabilities contain NaN or Inf")
    if np.any(p < -1e-6) or np.any(p > 1.0 + 1e-6):
        raise ValueError("Probabilities must lie in [0, 1]")
    p = np.clip(p, 0.0, None)
    row_sums = p.sum(axis=1, keepdims=True)
    if np.any(row_sums <= 0.0) or not np.allclose(row_sums, 1.0, atol=1e-4):
        raise ValueError("Probability rows must sum to 1")
    return p / row_sums


def mean_window(values: np.ndarray, left: int, right: int) -> np.ndarray:
    n = len(values)
    prefix = np.vstack([np.zeros((1, values.shape[1]), dtype=np.float64), np.cumsum(values, axis=0)])
    starts = np.maximum(0, np.arange(n) - left)
    ends = np.minimum(n, np.arange(n) + right + 1)
    return (prefix[ends] - prefix[starts]) / (ends - starts)[:, None]


def smooth_probabilities(
    probs: np.ndarray,
    fps: float,
    *,
    method: str = "moving_average",
    window_sec: float = 0.50,
    causal: bool = False,
) -> np.ndarray:
    p = validate_probs(probs)
    if not math.isfinite(fps) or fps <= 0.0:
        raise ValueError(f"fps must be positive and finite, got {fps}")
    n = len(p)
    if n <= 1 or method == "none" or window_sec <= 0.0:
        return p.copy()
    win_frames = max(1, int(round(window_sec * fps)))
    if win_frames <= 1:
        return p.copy()
    if method != "moving_average":
        raise ValueError(f"Unsupported smoothing method: {method}")
    if causal:
        out = mean_window(p, left=win_frames - 1, right=0)
    else:
        half_left = win_frames // 2
        half_right = win_frames - 1 - half_left
        out = mean_window(p, left=half_left, right=half_right)
    return out / np.maximum(out.sum(axis=1, keepdims=True), 1e-12)


def apply_serve_bias_probs(probs: np.ndarray, serve_multiplier: float) -> np.ndarray:
    p = validate_probs(probs)
    if not math.isfinite(serve_multiplier) or serve_multiplier <= 0.0:
        raise ValueError(f"serve_multiplier must be positive and finite, got {serve_multiplier}")
    if len(p) == 0 or serve_multiplier == 1.0:
        return p.copy()
    out = p.copy()
    out[:, SERVE] *= float(serve_multiplier)
    return out / out.sum(axis=1, keepdims=True)


def find_confirmed_play_runs(
    probs: np.ndarray,
    fps: float,
    *,
    play_confirm_prob: float,
    play_confirm_duration_sec: float,
    allow_gap_sec: float,
) -> list[tuple[int, int]]:
    """Find confirmed PLAY segments [start, end) tolerating short dropouts <= allow_gap_sec."""
    n = len(probs)
    if n == 0:
        return []
    play_mask = (probs[:, PLAY] >= play_confirm_prob) & (probs[:, PLAY] >= probs[:, OTHER])
    edges = np.flatnonzero(np.diff(np.r_[False, play_mask, False]))
    if len(edges) == 0:
        return []
    raw_runs = [(int(a), int(b)) for a, b in edges.reshape(-1, 2)]

    max_gap_frames = int(round(allow_gap_sec * fps))
    merged: list[tuple[int, int]] = [raw_runs[0]]
    for start, end in raw_runs[1:]:
        prev_s, prev_e = merged[-1]
        gap = start - prev_e
        if gap <= max_gap_frames:
            gap_slice = probs[prev_e:start]
            strong_serve_in_gap = bool(
                len(gap_slice) > 0
                and np.max(gap_slice[:, SERVE]) >= 0.55
                and np.mean(gap_slice[:, SERVE]) > np.mean(gap_slice[:, PLAY])
            )
            if not strong_serve_in_gap:
                merged[-1] = (prev_s, end)
                continue
        merged.append((start, end))

    min_frames = max(1, int(math.ceil(play_confirm_duration_sec * fps - 1e-9)))
    return [(s, e) for s, e in merged if (e - s) >= min_frames]


def compute_serve_context_mask(
    probs: np.ndarray,
    fps: float,
    *,
    lookback_sec: float,
    play_prob: float,
    play_dur_sec: float,
    allow_gap_sec: float,
    min_serve_prob: float,
) -> np.ndarray:
    """Boolean mask of frames in pre-play lookback windows with serve evidence."""
    n = len(probs)
    mask = np.zeros(n, dtype=bool)
    if n == 0 or lookback_sec <= 0.0:
        return mask
    runs = find_confirmed_play_runs(
        probs,
        fps,
        play_confirm_prob=play_prob,
        play_confirm_duration_sec=play_dur_sec,
        allow_gap_sec=allow_gap_sec,
    )
    lb = int(round(lookback_sec * fps))
    for ridx, (ps, _pe) in enumerate(runs):
        prev_end = runs[ridx - 1][1] if ridx > 0 else 0
        lo = max(prev_end, ps - lb)
        if lo < ps:
            seg = probs[lo:ps]
            mask[lo:ps] = (seg[:, SERVE] >= min_serve_prob) & (seg[:, SERVE] >= seg[:, PLAY])
    return mask


def _viterbi_duration_constrained(
    emission_per_step: np.ndarray,
    dwell: np.ndarray,
    change_cost: np.ndarray,
) -> np.ndarray:
    """O(N) Semi-Markov duration-constrained Viterbi, left- and right-censored."""
    n = len(emission_per_step)
    prefix = np.vstack([np.zeros(3, dtype=np.float64), np.cumsum(emission_per_step, axis=0)])
    best = np.full((n + 1, 3), -np.inf, dtype=np.float64)
    previous_class = np.full((n + 1, 3), -1, dtype=np.int8)
    previous_time = np.zeros((n + 1, 3), dtype=np.int32)

    entry_value = np.zeros(3, dtype=np.float64)
    entry_time = np.zeros(3, dtype=np.int32)
    entry_class = np.full(3, -1, dtype=np.int8)

    cost = change_cost.copy()
    np.fill_diagonal(cost, np.inf)
    classes = np.arange(3)

    for end in range(1, n + 1):
        starts = end - dwell
        safe_starts = np.maximum(starts, 0)
        candidates = best[safe_starts] - cost.T
        parents = np.argmax(candidates, axis=1)
        candidate_values = candidates[classes, parents] - prefix[safe_starts, classes]
        improve = (starts >= 1) & (candidate_values > entry_value)
        entry_value[improve] = candidate_values[improve]
        entry_time[improve] = starts[improve]
        entry_class[improve] = parents[improve]
        best[end] = prefix[end] + entry_value
        previous_time[end] = entry_time
        previous_class[end] = entry_class

    for state in range(3):
        for start in range(max(1, n - int(dwell[state]) + 1), n):
            parent = int(np.argmax(best[start] - cost[:, state]))
            value = best[start, parent] - cost[parent, state] + prefix[n, state] - prefix[start, state]
            if value > best[n, state]:
                best[n, state] = value
                previous_time[n, state] = start
                previous_class[n, state] = parent

    labels = np.empty(n, dtype=np.int8)
    end, state = n, int(np.argmax(best[n]))
    while end > 0:
        start = int(previous_time[end, state])
        labels[start:end] = state
        state, end = int(previous_class[end, state]), start
    return labels


def decode_viterbi(probs: np.ndarray, fps: float, config: dict) -> np.ndarray:
    """Balanced Viterbi decoding matching ``E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70``."""
    if not math.isfinite(fps) or fps <= 0.0:
        raise ValueError(f"fps must be positive and finite, got {fps}")
    p = smooth_probabilities(
        probs,
        fps,
        method=str(config["smooth_method"]),
        window_sec=float(config["smooth_window_sec"]),
        causal=bool(config["causal_smooth"]),
    )
    n = len(p)
    if n == 0:
        return np.empty(0, dtype=np.int8)

    p_eff = apply_serve_bias_probs(p, float(config["serve_multiplier"]))
    temperature = float(config["temperature"])
    emission = np.log(np.clip(p_eff, 1e-7, 1.0)) / (temperature * float(fps))

    serve_bias = float(config["serve_bias"])
    if serve_bias != 0.0:
        emission[:, SERVE] += serve_bias / float(fps)

    serve_context_bias = float(config["serve_context_bias"])
    if serve_context_bias > 0.0:
        ctx_mask = compute_serve_context_mask(
            p,
            fps,
            lookback_sec=float(config["context_lookback_sec"]),
            play_prob=float(config["context_play_prob"]),
            play_dur_sec=float(config["context_play_dur_sec"]),
            allow_gap_sec=float(config.get("context_play_gap_sec", 0.33)),
            min_serve_prob=float(config["context_min_serve_prob"]),
        )
        emission[ctx_mask, SERVE] += serve_context_bias / float(fps)

    trans = np.asarray(config["transition_cost"], dtype=np.float64)
    step_cost = trans + float(config["switch_cost"])
    np.fill_diagonal(step_cost, 0.0)

    min_dur = np.asarray(config["min_duration_sec"], dtype=np.float64)
    dwell = np.maximum(1, np.ceil(min_dur * float(fps) - 1e-9).astype(int))
    return _viterbi_duration_constrained(emission, dwell, step_cost)


def segments(labels: np.ndarray, fps: float, scores: np.ndarray | None = None) -> list[dict]:
    labels = np.asarray(labels)
    if labels.ndim != 1 or not np.isin(labels, [0, 1, 2]).all() or fps <= 0:
        raise ValueError("Expected a one-dimensional three-class timeline and positive fps")
    if not len(labels):
        return []
    changes = np.r_[0, np.flatnonzero(labels[1:] != labels[:-1]) + 1, len(labels)]
    result = []
    for start, end in zip(changes[:-1], changes[1:]):
        state = int(labels[start])
        item = {
            "label": CLASSES[state],
            "start_frame": int(start) + 1,
            "end_frame": int(end),
            "start_sec": float(start / fps),
            "end_sec": float(end / fps),
            "duration_sec": float((end - start) / fps),
        }
        if scores is not None:
            item["mean_score"] = float(np.mean(scores[start:end, state]))
        result.append(item)
    return result


def assemble_rallies(phases: list[dict], duration_sec: float) -> list[dict]:
    """Join serve -> play; split on OTHER, time gap, or play -> a new serve."""
    result: list[dict] = []
    current: dict | None = None

    def finish() -> None:
        nonlocal current
        if current is None:
            return
        current["rally_id"] = len(result) + 1
        current["duration_sec"] = current["end_sec"] - current["start_sec"]
        current["has_serve"] = any(p["label"] == "serve" for p in current["phases"])
        current["has_play"] = any(p["label"] == "play" for p in current["phases"])
        current["kind"] = (
            "serve_and_play"
            if current["has_serve"] and current["has_play"]
            else "serve_only"
            if current["has_serve"]
            else "play_only"
        )
        current["touches_video_start"] = current["start_sec"] <= 1e-7
        current["touches_video_end"] = current["end_sec"] >= duration_sec - 1e-7
        result.append(current)
        current = None

    for phase in phases:
        if phase["label"] == "other":
            finish()
            continue
        if current is not None and (
            phase["label"] == "serve" or phase["start_sec"] > current["end_sec"] + 1e-7
        ):
            finish()
        if current is None:
            current = {"start_sec": phase["start_sec"], "end_sec": phase["end_sec"], "phases": []}
        current["end_sec"] = phase["end_sec"]
        current["phases"].append(dict(phase))
    finish()
    return result


def recognize(raw_scores: np.ndarray, fps: float, policy: dict) -> dict:
    """Decode [N, 3] softmax probabilities into raw labels, segments, and rallies."""
    raw = validate_probs(raw_scores)
    labels = decode_viterbi(raw, fps, policy["decoder"])
    phases = segments(labels, fps, raw if len(raw) else None)
    raw_rallies = assemble_rallies(phases, len(labels) / float(fps) if len(labels) else 0.0)
    return {
        "fps": float(fps),
        "frame_count": int(len(labels)),
        "decoder_id": policy["decoder_id"],
        "labels": labels,
        "segments": phases,
        "rallies": raw_rallies,
    }


def merge_intervals(
    intervals: list[tuple[float, float]],
    tolerance: float = MERGE_TOLERANCE_SECONDS,
) -> list[tuple[float, float]]:
    """Merge overlapping or touching intervals within ``tolerance`` seconds."""
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda x: (x[0], x[1]))
    merged = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end + tolerance:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))
    return merged


def merge_split_rallies(
    raw_rallies: list[dict],
    max_gap_sec: float = SPLIT_MERGE_MAX_GAP_SECONDS,
) -> list[dict]:
    """Bridge short mid-rally ``other`` gaps when play resumes without a new serve."""
    if not raw_rallies:
        return []
    merged: list[dict] = []
    for rally in raw_rallies:
        copy = {
            **rally,
            "phases": [dict(phase) for phase in rally["phases"]],
        }
        if (
            max_gap_sec > 0.0
            and merged
            and copy["kind"] == "play_only"
            and -1e-9 <= float(copy["start_sec"]) - float(merged[-1]["end_sec"]) <= max_gap_sec + 1e-9
        ):
            previous = merged[-1]
            previous["end_sec"] = float(copy["end_sec"])
            previous["duration_sec"] = float(previous["end_sec"]) - float(previous["start_sec"])
            previous["phases"].extend(copy["phases"])
            previous["has_play"] = True
            previous["kind"] = "serve_and_play" if previous["has_serve"] else "play_only"
            previous["touches_video_end"] = bool(copy["touches_video_end"])
            continue
        merged.append(copy)
    return merged


def c3_clips(
    raw_rallies: list[dict],
    duration_sec: float,
    max_serve_lead_seconds: float = MAX_SERVE_LEAD_SECONDS,
) -> list[dict]:
    """Split-rally merge, filtering and default clip boundaries (C5 by default, C3 with 2.5 s)."""
    duration = float(duration_sec)
    in_bounds = [rally for rally in raw_rallies if float(rally["start_sec"]) < duration]
    clips: list[dict] = []
    for rally in merge_split_rallies(in_bounds, max_gap_sec=SPLIT_MERGE_MAX_GAP_SECONDS):
        start = max(0.0, float(rally["start_sec"]))
        end = min(duration, float(rally["end_sec"]))
        if end <= start:
            continue
        kind = rally["kind"]
        play = [
            phase for phase in rally["phases"]
            if phase["label"] == "play"
            and min(end, float(phase["end_sec"])) > max(start, float(phase["start_sec"]))
        ]
        play_seconds = sum(
            min(end, float(phase["end_sec"])) - max(start, float(phase["start_sec"]))
            for phase in play
        )
        if kind == "serve_only":
            if not KEEP_SERVE_ONLY:
                continue
            clip_start = max(start, end - max_serve_lead_seconds)
        elif kind == "serve_and_play":
            if not play or play_seconds + 1e-9 < MIN_PLAY_WITH_SERVE_SECONDS:
                continue
            clip_start = max(start, max(start, float(play[0]["start_sec"])) - max_serve_lead_seconds)
        elif kind == "play_only":
            if play_seconds + 1e-9 < MIN_PLAY_WITHOUT_SERVE_SECONDS:
                continue
            clip_start = max(0.0, start - FALLBACK_LEAD_SECONDS)
        else:
            raise ValueError(f"Unsupported rally kind: {kind}")
        clip_end = min(duration, end + POST_ROLL_SECONDS)
        clips.append({
            "rally_id": int(rally["rally_id"]),
            "kind": kind,
            "start_sec": clip_start,
            "end_sec": clip_end,
            "play_duration_sec": play_seconds,
        })
    return clips


def ttcut_rallies(
    recognized: dict,
    duration: float,
    max_serve_lead_seconds: float = MAX_SERVE_LEAD_SECONDS,
) -> tuple[list[dict], list[dict]]:
    """Clip raw segments to ``duration`` and apply the merge, filtering and C5 default bounds."""
    duration = float(duration)

    def clipped(values: list[dict], lower: float = 0.0, upper: float = duration) -> list[dict]:
        output = []
        for phase in values:
            p_start = max(lower, float(phase["start_sec"]))
            p_end = min(upper, float(phase["end_sec"]))
            if p_end > p_start:
                if p_start == phase["start_sec"] and p_end == phase["end_sec"]:
                    output.append(dict(phase))
                else:
                    output.append({
                        **phase,
                        "start_sec": p_start,
                        "end_sec": p_end,
                        "duration_sec": p_end - p_start,
                    })
        return output

    in_bounds = [rally for rally in recognized["rallies"] if float(rally["start_sec"]) < duration]
    rallies = []
    for source in merge_split_rallies(in_bounds, max_gap_sec=SPLIT_MERGE_MAX_GAP_SECONDS):
        start = max(0.0, float(source["start_sec"]))
        end = min(duration, float(source["end_sec"]))
        if end <= start:
            continue
        kind = source["kind"]
        retained_phases = clipped(source["phases"], lower=start, upper=end)
        play_phases = [phase for phase in retained_phases if phase["label"] == "play"]
        play_duration = sum(float(phase["duration_sec"]) for phase in play_phases)
        if kind == "serve_only":
            if not KEEP_SERVE_ONLY:
                continue
            clip_start = max(start, end - max_serve_lead_seconds)
        elif kind == "serve_and_play":
            if not play_phases or play_duration + 1e-9 < MIN_PLAY_WITH_SERVE_SECONDS:
                continue
            # T is the first retained play phase; a later, longer play never moves the start.
            clip_start = max(start, float(play_phases[0]["start_sec"]) - max_serve_lead_seconds)
        elif kind == "play_only":
            if play_duration + 1e-9 < MIN_PLAY_WITHOUT_SERVE_SECONDS:
                continue
            clip_start = max(0.0, start - FALLBACK_LEAD_SECONDS)
        else:
            raise ValueError(f"Unsupported rally kind: {kind}")
        clip_end = min(duration, end + POST_ROLL_SECONDS)
        index = len(rallies) + 1
        rallies.append({
            "id": f"rally_{index:03d}",
            "index": index,
            "source_rally_id": int(source["rally_id"]),
            "start_time_seconds": start,
            "end_time_seconds": end,
            "kind": kind,
            "has_serve": bool(source["has_serve"]),
            "has_play": bool(source["has_play"]),
            "touches_video_start": bool(source["touches_video_start"]),
            "touches_video_end": bool(source["touches_video_end"]),
            "phases": retained_phases,
            "default_clip_start_time_seconds": clip_start,
            "default_clip_end_time_seconds": clip_end,
        })
    return clipped(recognized["segments"]), rallies
