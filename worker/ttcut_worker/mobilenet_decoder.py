"""Frozen v5 rally decoder for the MobileNetV3-Small full-frame scores.

This is a NumPy-only port of the source repository's
``rally_detection.pipeline.recognize`` path for the
``huji_evidence_refinement_v1`` algorithm (calibration.py, decoder.py,
refinement.py and hierarchical.assemble). Arithmetic order, dtypes and Python
rounding (round half to even) intentionally match the reference so that the
labels and intervals are identical. It must not import Torch or Pillow.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np

from .errors import ModelResourceError

CLASSES = ("serve", "play", "other")
POLICY_FILENAME = "rally_decoder_v5_merged75v_ema_6fps.json"
POLICY_SHA256 = "1296809b240496f31e4df6e7c1a12ae3dfc44a6330f48c5ab9471f828a92cf5f"
CHECKPOINT_SHA256 = "3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a"
MODEL_ID = "54429b3382cb9e85-6fps-merged75v-ema-refit-v5"
ALGORITHM = "huji_evidence_refinement_v1"
ANALYSIS_FPS = 6.0
WINDOWS_SEC = (0.2, 0.5, 1.0, 2.0, 4.0)
MIN_PLAY_SECONDS = 2.0
REFINEMENT_FIELDS = (
    "raw_activity_weight", "evidence_threshold", "evidence_window_sec",
    "evidence_fraction", "max_growth_sec", "max_bridge_sec",
)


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
        if (policy["schema_version"] != 1 or list(policy["class_order"]) != list(CLASSES)
                or float(policy["analysis_fps"]) != ANALYSIS_FPS
                or policy["checkpoint_sha256"] != CHECKPOINT_SHA256
                or policy["algorithm"] != ALGORITHM or policy["model_id"] != MODEL_ID):
            raise ValueError("identity")
        calibration = policy["calibration"]
        if (calibration["type"] != "multiscale_logistic_v1"
                or list(calibration["windows_sec"]) != list(WINDOWS_SEC)
                or np.asarray(calibration["mean"]).shape != (51,)
                or np.asarray(calibration["scale"]).shape != (51,)
                or np.asarray(calibration["coefficients"]).shape != (51, 3)
                or np.asarray(calibration["bias"]).shape != (3,)):
            raise ValueError("calibration")
        if set(policy["refinement"]) != set(REFINEMENT_FIELDS):
            raise ValueError("refinement")
        decoder = policy["decoder"]
        if set(decoder) != {"min_duration_sec", "switch_cost", "transition_cost"}:
            raise ValueError("decoder")
    except (KeyError, TypeError, ValueError) as exc:
        raise ModelResourceError("Bundled rally policy has an unsupported format.") from exc


def _probabilities(values: np.ndarray) -> np.ndarray:
    p = np.asarray(values, dtype=np.float64)
    if (p.ndim != 2 or p.shape[1] != 3 or not len(p)
            or not np.isfinite(p).all() or np.any(p < 0) or np.any(p > 1)
            or not np.allclose(p.sum(axis=1), 1, atol=1e-4)):
        raise ValueError("Expected a nonempty N x 3 sequence of finite softmax scores")
    return p


def mean_window(values: np.ndarray, left: int, right: int) -> np.ndarray:
    n = len(values)
    prefix = np.vstack([np.zeros((1, values.shape[1])), np.cumsum(values, axis=0)])
    starts = np.maximum(0, np.arange(n) - left)
    ends = np.minimum(n, np.arange(n) + right + 1)
    return (prefix[ends] - prefix[starts]) / (ends - starts)[:, None]


def features(values: np.ndarray, fps: float) -> np.ndarray:
    blocks = [values, np.log(np.maximum(values, 1e-5))]
    for seconds in WINDOWS_SEC:
        half = max(1, round(seconds * fps / 2))
        radius = max(1, round(seconds * fps))
        blocks.extend([mean_window(values, half, half), mean_window(values, radius, 0),
                       mean_window(values, 0, radius)])
    return np.column_stack(blocks).astype(np.float32)


def calibrate(values: np.ndarray, fps: float, model: dict) -> np.ndarray:
    x = (features(values, fps) - model["mean"]) / model["scale"]
    logits = x @ np.asarray(model["coefficients"]) + model["bias"]
    logits -= logits.max(axis=1, keepdims=True)
    probabilities = np.exp(logits)
    return probabilities / probabilities.sum(axis=1, keepdims=True)


def combine_activity(raw: np.ndarray, calibrated: np.ndarray, fps: float,
                     raw_activity_weight: float = 0.) -> np.ndarray:
    if not 0 <= raw_activity_weight <= 1:
        raise ValueError("raw_activity_weight must be in [0, 1]")
    radius = max(1, round(.15 * fps))
    raw_active = mean_window(raw[:, :2].sum(axis=1, keepdims=True), radius, radius)[:, 0]
    calibrated_active = calibrated[:, :2].sum(axis=1)
    active = raw_activity_weight * raw_active + (1 - raw_activity_weight) * calibrated_active
    phase = calibrated[:, :2] / np.maximum(calibrated_active[:, None], 1e-7)
    return np.column_stack([active[:, None] * phase, 1 - active])


def decode(values: np.ndarray, fps: float, config: dict) -> np.ndarray:
    p = _probabilities(values)
    minimum = np.asarray(config["min_duration_sec"], dtype=float)
    transition = np.asarray(config["transition_cost"], dtype=float)
    switch_cost = float(config["switch_cost"])
    if (minimum.shape != (3,) or not np.isfinite(minimum).all() or np.any(minimum < 0)
            or not np.isfinite(switch_cost) or switch_cost < 0
            or transition.shape != (3, 3) or not np.isfinite(transition).all()
            or np.any(transition < 0)):
        raise ValueError("Invalid duration or transition costs")
    dwell = np.maximum(1, np.ceil(minimum * fps - 1e-9).astype(int))
    n = len(p)
    prefix = np.vstack([np.zeros(3), np.cumsum(np.log(np.maximum(p, 1e-7)) / fps, axis=0)])
    best = np.full((n + 1, 3), -np.inf)
    previous_class = np.full((n + 1, 3), -1, dtype=np.int8)
    previous_time = np.zeros((n + 1, 3), dtype=np.int32)
    entry_value = np.zeros(3)
    entry_time = np.zeros(3, dtype=np.int32)
    entry_class = np.full(3, -1, dtype=np.int8)
    cost = transition + switch_cost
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
        for start in range(max(1, n - dwell[state] + 1), n):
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


def decode_timeline(probabilities: np.ndarray, fps: float, config: dict,
                    analysis_fps: float) -> np.ndarray:
    if analysis_fps <= 0 or not np.isfinite(analysis_fps):
        raise ValueError("analysis_fps must be finite and positive")
    stride = max(1, round(fps / analysis_fps))
    starts = np.arange(0, len(probabilities), stride)
    counts = np.minimum(stride, len(probabilities) - starts)
    pooled = np.add.reduceat(probabilities, starts, axis=0) / counts[:, None]
    decoded = decode(pooled, fps / stride, config)
    return np.repeat(decoded, stride)[:len(probabilities)]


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
        item = {"label": CLASSES[state], "start_frame": int(start) + 1, "end_frame": int(end),
                "start_sec": float(start / fps), "end_sec": float(end / fps),
                "duration_sec": float((end - start) / fps)}
        if scores is not None:
            item["mean_score"] = float(np.mean(scores[start:end, state]))
        result.append(item)
    return result


def core_intervals(labels: np.ndarray) -> list[tuple[int, int]]:
    if not len(labels):
        return []
    boundaries = np.r_[0, np.flatnonzero(labels[1:] != labels[:-1]) + 1, len(labels)]
    result: list[tuple[int, int]] = []
    for start, end in zip(boundaries[:-1], boundaries[1:]):
        if labels[start] == 2:
            continue
        if result and result[-1][1] == start and labels[start] == 1:
            result[-1] = (result[-1][0], int(end))
        else:
            result.append((int(start), int(end)))
    return result


def refine(labels: np.ndarray, raw: np.ndarray, calibrated: np.ndarray, fps: float,
           config: dict) -> tuple[np.ndarray, list[tuple[int, int]]]:
    for name in ("raw_activity_weight", "evidence_threshold", "evidence_fraction"):
        if not np.isfinite(config[name]) or not 0 <= config[name] <= 1:
            raise ValueError(f"{name} must be finite and in [0, 1]")
    for name in ("evidence_window_sec", "max_growth_sec", "max_bridge_sec"):
        if not np.isfinite(config[name]) or config[name] < 0:
            raise ValueError(f"{name} must be finite and nonnegative")
    raw = _probabilities(raw)
    calibrated = _probabilities(calibrated)
    labels = np.asarray(labels)
    if labels.shape != (len(raw),) or calibrated.shape != raw.shape or not np.isin(labels, [0, 1, 2]).all():
        raise ValueError("Labels and scores must share a three-class timeline")
    output = labels.copy()
    cores = core_intervals(labels)
    if not cores:
        return output, []
    weight = config["raw_activity_weight"]
    threshold = config["evidence_threshold"]
    active = (weight * raw[:, :2].sum(axis=1) + (1 - weight) * calibrated[:, :2].sum(axis=1))
    radius = max(0, round(config["evidence_window_sec"] * fps / 2))
    density = mean_window((active >= threshold)[:, None].astype(float), radius, radius)[:, 0]
    supported = density >= config["evidence_fraction"]
    local_radius = max(0, round(.1 * fps))
    local_active = mean_window(active[:, None], local_radius, local_radius)[:, 0]
    supported &= local_active >= threshold
    merged = [cores[0]]
    for start, end in cores[1:]:
        previous_start, previous_end = merged[-1]
        gap = start - previous_end
        compatible = labels[previous_end - 1] == 0 and labels[start] == 1
        if (0 < gap <= config["max_bridge_sec"] * fps + 1e-9 and compatible
                and supported[previous_end:start].all()):
            midpoint = (previous_end + start) // 2
            output[previous_end:midpoint] = labels[previous_end - 1]
            output[midpoint:start] = labels[start]
            merged[-1] = (previous_start, end)
        else:
            merged.append((start, end))
    growth = round(config["max_growth_sec"] * fps)
    result = []
    for index, (start, end) in enumerate(merged):
        left_limit = max(0, start - growth)
        right_limit = min(len(labels), end + growth)
        if index:
            left_limit = max(left_limit, (merged[index - 1][1] + start + 1) // 2)
        if index + 1 < len(merged):
            right_limit = min(right_limit, (end + merged[index + 1][0] + 1) // 2)
        begin, finish = start, end
        while begin > left_limit and supported[begin - 1]:
            begin -= 1
        while finish < right_limit and supported[finish]:
            finish += 1
        output[begin:start] = labels[start]
        output[end:finish] = labels[end - 1]
        result.append((begin, finish))
    return output, result


def assemble(intervals: list[tuple[int, int]], phases: list[dict], fps: float, length: int) -> list[dict]:
    result = []
    for start, end in intervals:
        local = []
        for p in phases:
            left, right = max(start, p["start_frame"] - 1), min(end, p["end_frame"])
            if left >= right or p["label"] == "other":
                continue
            item = dict(p)
            if left != p["start_frame"] - 1 or right != p["end_frame"]:
                item.pop("mean_score", None)
            item.update(start_frame=left + 1, end_frame=right, start_sec=left / fps,
                        end_sec=right / fps, duration_sec=(right - left) / fps)
            local.append(item)
        has_serve = any(p["label"] == "serve" for p in local)
        has_play = any(p["label"] == "play" for p in local)
        result.append({"rally_id": len(result) + 1, "start_sec": start / fps, "end_sec": end / fps,
                       "duration_sec": (end - start) / fps, "phases": local,
                       "has_serve": has_serve, "has_play": has_play,
                       "kind": "serve_and_play" if has_serve and has_play else "serve_only" if has_serve else "play_only",
                       "touches_video_start": start == 0, "touches_video_end": end == length})
    return result


def recognize(raw_scores: np.ndarray, fps: float, policy: dict) -> dict:
    """Return the reference pipeline's ``segments`` and ``rallies``."""
    raw = _probabilities(raw_scores)
    calibrated = calibrate(raw, fps, policy["calibration"])
    probabilities = combine_activity(raw, calibrated, fps, policy.get("raw_activity_weight", 0.))
    labels = decode_timeline(probabilities, fps, policy["decoder"], policy["analysis_fps"])
    labels, intervals = refine(labels, raw, calibrated, fps, policy["refinement"])
    phases = segments(labels, fps, probabilities)
    return {"fps": fps, "frame_count": len(labels), "decoder_id": policy["model_id"],
            "segments": phases, "rallies": assemble(intervals, phases, fps, len(labels))}


def ttcut_rallies(recognized: dict, duration: float) -> tuple[list[dict], list[dict]]:
    """Clip to the media duration and keep rallies with at least 2 s of play."""

    def clipped(values: list[dict]) -> list[dict]:
        output = []
        for phase in values:
            end = min(phase["end_sec"], duration)
            if end > phase["start_sec"]:
                output.append(dict(phase) if end == phase["end_sec"] else
                              {**phase, "end_sec": end, "duration_sec": end - phase["start_sec"]})
        return output

    rallies = []
    for source in recognized["rallies"]:
        end = min(source["end_sec"], duration)
        if end <= source["start_sec"]:
            continue
        retained_phases = clipped(source["phases"])
        play_duration = sum(max(0., min(phase["end_sec"], end) - max(phase["start_sec"], source["start_sec"]))
                            for phase in retained_phases if phase["label"] == "play")
        if play_duration + 1e-9 < MIN_PLAY_SECONDS:
            continue
        index = len(rallies) + 1
        rallies.append({
            "id": f"rally_{index:03d}", "index": index,
            "start_time_seconds": source["start_sec"], "end_time_seconds": end,
            **{key: source[key] for key in ("kind", "has_serve", "has_play", "touches_video_start", "touches_video_end")},
            "phases": retained_phases,
        })
    return clipped(recognized["segments"]), rallies
