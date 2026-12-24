"""TableNet D2 (``frozen_D2_v1``): shared sampling, inference and post-processing.

One module serves both callers:

* fast mode chooses, once per video, whether the rally model sees the centre 4:3 window or the
  whole frame (``select_view``); no corners leave this module on that path;
* standard mode aggregates the same twelve predictions into the four screen-ordered corners that
  ``TableCalibration`` validates (``aggregate_calibration``).

The heatmap decoding, homography refinement and reliability rule are a NumPy port of the D2
developer pack (``reference/geometry.py``, ``reference/crop.py`` and ``tablenet/phase2/train.py``
``decode_heatmaps`` / ``solve_corners``). ``macos/Sources/Core/TableNetD2.swift`` implements the
same constants and rules; both read the replay fixtures under
``macos/Tests/Core/Fixtures/tablenet-d2``. Must not import Torch or Pillow.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

import numpy as np

from .errors import AutoCalibrationError, CalibrationError, TableModelResourceError, VideoError

MODEL_ID = "tablenet_d2"
FROZEN_VERSION = "frozen_D2_v1"
CHECKPOINT_SHA256 = "0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df"
ONNX_FILENAME = "tablenet_d2.onnx"
OUTPUT_NAMES = ("heatmaps", "visibility", "presence", "truncation")

SAMPLE_COUNT = 12
SAMPLE_END_MARGIN_SECONDS = 0.25
INPUT_WIDTH = 512
INPUT_HEIGHT = 288
HEATMAP_STRIDE = 4
CACHE_MAX_SIDE = 768
PAD_VALUE = 114
IMAGENET_MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32)
IMAGENET_STD = np.array((0.229, 0.224, 0.225), dtype=np.float32)
_IMAGENET_LUT = np.ascontiguousarray(
    (np.arange(256, dtype=np.float32)[None, :] / np.float32(255.0) - IMAGENET_MEAN.reshape(3, 1))
    / IMAGENET_STD.reshape(3, 1)
)
_IMAGENET_LUT_0, _IMAGENET_LUT_1, _IMAGENET_LUT_2 = (
    _IMAGENET_LUT[0],
    _IMAGENET_LUT[1],
    _IMAGENET_LUT[2],
)

HEATMAP_SCORE_THRESHOLD = 0.15
MIN_FIT_POINTS = 5
MAX_FIT_RESIDUAL = 4.0  # 512x288 input space
MIN_PRESENCE = 0.5
MAX_TRUNCATION = 0.5
MIN_CORNER_SCORE = 0.20
QUAD_MARGIN_RATIO = 0.6

# Fast-mode view selection (section 5 of docs/fast-mode-v3-c5.md).
VIEW_METHOD = "tablenet_d2_video_v2"
CENTER_4X3 = "center_4x3"
FULL_FRAME = "full_frame"
MAX_TABLE_WIDTH_16X9 = 0.528
REFERENCE_CROP_WIDTH = 0.75
SIDE_MARGIN = 0.03
EDGE_TABLE_RATIO = 0.14
EDGE_FREE_SPACE_RATIO = 0.25
SEGMENT_TOLERANCE = 0.06
MIN_RELIABLE_FRAMES = 6
MIN_CROP_VOTES = 7
CROP_EQUALS_FRAME_TOLERANCE = 0.01

# Standard-mode calibration aggregation (section 7).
AGGREGATION_RULE = "tablenet_d2_median_v1"
CONSISTENCY_TOLERANCE_RATIO = 0.020
MIN_CONSISTENT_FRAMES = 6
MAX_EDGE_RATIO = 1.35

TABLE_WIDTH_M = 1.525
TABLE_LENGTH_M = 2.740
TABLE_POINTS_M = np.array(
    [
        [0.0000, 0.0000], [1.5250, 0.0000], [1.5250, 2.7400], [0.0000, 2.7400],
        [0.7625, 0.0000], [1.5250, 1.3700], [0.7625, 2.7400], [0.0000, 1.3700],
        [0.7625, 1.3700],
    ],
    dtype=np.float64,
)

VIEW_CONSTANTS = {
    "sample_count": SAMPLE_COUNT,
    "max_table_width_16x9": MAX_TABLE_WIDTH_16X9,
    "reference_crop_width": REFERENCE_CROP_WIDTH,
    "side_margin": SIDE_MARGIN,
    "edge_table_ratio": EDGE_TABLE_RATIO,
    "edge_free_space_ratio": EDGE_FREE_SPACE_RATIO,
    "segment_tolerance": SEGMENT_TOLERANCE,
    "min_reliable_frames": MIN_RELIABLE_FRAMES,
    "min_crop_votes": MIN_CROP_VOTES,
    "crop_equals_frame_tolerance": CROP_EQUALS_FRAME_TOLERANCE,
    "min_presence": MIN_PRESENCE,
    "max_truncation": MAX_TRUNCATION,
    "min_corner_score": MIN_CORNER_SCORE,
    "quad_margin_ratio": QUAD_MARGIN_RATIO,
}

Progress = Callable[[str, int, int], None]


# ---------------------------------------------------------------- geometry

def _hartley_normalize(points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mean = points.mean(axis=0)
    shifted = points - mean
    rms = math.sqrt(float(np.mean(np.sum(shifted ** 2, axis=1))))
    scale = math.sqrt(2.0) / rms if rms > 1e-12 else 1.0
    transform = np.array(
        [[scale, 0.0, -scale * mean[0]], [0.0, scale, -scale * mean[1]], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    return shifted * scale, transform


def compute_homography(source: np.ndarray, target: np.ndarray) -> np.ndarray:
    """Normalized DLT homography ``H`` with ``target ~ H @ source``."""
    src = np.asarray(source, dtype=np.float64)
    dst = np.asarray(target, dtype=np.float64)
    if src.shape != dst.shape or src.ndim != 2 or src.shape[1] != 2 or src.shape[0] < 4:
        raise ValueError("Expected at least four matching 2D points.")
    src_n, t_src = _hartley_normalize(src)
    dst_n, t_dst = _hartley_normalize(dst)
    rows = []
    for (x, y), (u, v) in zip(src_n, dst_n):
        rows.append([-x, -y, -1.0, 0.0, 0.0, 0.0, u * x, u * y, u])
        rows.append([0.0, 0.0, 0.0, -x, -y, -1.0, v * x, v * y, v])
    _, _, vt = np.linalg.svd(np.asarray(rows, dtype=np.float64))
    h = np.linalg.inv(t_dst) @ vt[-1].reshape(3, 3) @ t_src
    if abs(h[2, 2]) > 1e-12:
        h = h / h[2, 2]
    return h


def project_points(h: np.ndarray, points: np.ndarray) -> np.ndarray:
    pts = np.asarray(points, dtype=np.float64)
    projected = (h @ np.concatenate([pts, np.ones((len(pts), 1))], axis=1).T).T
    w = projected[:, 2:3]
    if np.any(np.abs(w) < 1e-12):
        raise ValueError("Degenerate homography projection.")
    return projected[:, :2] / w


def _signed_area(points: np.ndarray) -> float:
    x, y = points[:, 0], points[:, 1]
    return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))


def validate_quad(corners: np.ndarray, width: float, height: float, *, allow_margin_ratio: float) -> bool:
    """``geometry.validate_quad`` with its default area limits and no visibility hints."""
    pts = np.asarray(corners, dtype=np.float64)
    if pts.shape != (4, 2) or not np.all(np.isfinite(pts)):
        return False
    crosses, edges = [], []
    for i in range(4):
        v1 = pts[(i + 1) % 4] - pts[i]
        v2 = pts[(i + 2) % 4] - pts[(i + 1) % 4]
        edges.append(float(np.linalg.norm(v1)))
        crosses.append(float(v1[0] * v2[1] - v1[1] * v2[0]))
    if min(edges) < 8.0:
        return False
    signs = [c > 0 for c in crosses if abs(c) > 1e-6]
    if len(signs) < 4 or not (all(signs) or not any(signs)):
        return False
    area_ratio = abs(_signed_area(pts)) / max(1.0, float(width * height))
    if area_ratio < 0.005 or area_ratio > 0.95:
        return False
    mx, my = width * allow_margin_ratio, height * allow_margin_ratio
    if (np.any(pts[:, 0] < -mx) or np.any(pts[:, 0] > width + mx)
            or np.any(pts[:, 1] < -my) or np.any(pts[:, 1] > height + my)):
        return False
    try:
        condition = float(np.linalg.cond(compute_homography(TABLE_POINTS_M[:4], pts)))
    except (ValueError, np.linalg.LinAlgError):
        return False
    return math.isfinite(condition) and condition <= 1e8


def screen_order(corners: np.ndarray) -> np.ndarray:
    """Clockwise by centroid polar angle, starting at top-left so edge 0-1 is the upper edge."""
    pts = np.asarray(corners, dtype=np.float64).reshape(4, 2)
    center = pts.mean(axis=0)
    ordered = pts[np.argsort(np.arctan2(pts[:, 1] - center[1], pts[:, 0] - center[0]), kind="stable")]
    if _signed_area(ordered) < 0:
        ordered = ordered[::-1]
    best_key: tuple[int, float, float, int] | None = None
    best_rot = ordered
    for shift in range(4):
        rot = np.roll(ordered, -shift, axis=0)
        top_y = float(rot[0, 1] + rot[1, 1]) * 0.5
        bottom_y = float(rot[2, 1] + rot[3, 1]) * 0.5
        left_x = float(rot[0, 0] + rot[3, 0]) * 0.5
        right_x = float(rot[1, 0] + rot[2, 0]) * 0.5
        key = (0 if (top_y < bottom_y and left_x < right_x) else 1, top_y, float(rot[0, 0] + rot[0, 1]), shift)
        if best_key is None or key < best_key:
            best_key = key
            best_rot = rot
    return best_rot


# ---------------------------------------------------------------- preprocessing

def sample_times(duration: float) -> list[float]:
    """Twelve centre samples ``(i + 0.5) / 12 * D``, capped at ``D - 0.25`` and floored at 0."""
    upper = duration - SAMPLE_END_MARGIN_SECONDS
    return [max(0.0, min((index + 0.5) / SAMPLE_COUNT * duration, upper)) for index in range(SAMPLE_COUNT)]


def thumbnail_size(width: int, height: int, limit: int = CACHE_MAX_SIDE) -> tuple[int, int]:
    """Pillow ``Image.thumbnail((768, 768))`` target size (aspect-preserving rounding)."""
    if width <= limit and height <= limit:
        return width, height
    aspect = width / height
    if limit / limit >= aspect:
        candidates = (math.floor(limit * aspect), math.ceil(limit * aspect))
        x = max(min(candidates, key=lambda n: abs(aspect - n / limit)), 1)
        return int(x), limit
    candidates = (math.floor(limit / aspect), math.ceil(limit / aspect))
    y = max(min(candidates, key=lambda n: 0 if n == 0 else abs(aspect - limit / n)), 1)
    return limit, int(y)


@dataclass(frozen=True)
class Letterbox:
    """Original display pixels -> 512x288 input: ``input = scale * thumb_scale * original + offset``."""
    thumb_width: int
    thumb_height: int
    thumb_scale: float
    scale: float
    offset_x: float
    offset_y: float

    @classmethod
    def for_frame(cls, width: int, height: int) -> "Letterbox":
        tw, th = thumbnail_size(width, height)
        scale = min(INPUT_WIDTH / tw, INPUT_HEIGHT / th)
        return cls(tw, th, tw / width, scale, (INPUT_WIDTH - scale * tw) / 2, (INPUT_HEIGHT - scale * th) / 2)

    def to_original(self, points: np.ndarray) -> np.ndarray:
        pts = np.asarray(points, dtype=np.float64)
        thumb = np.stack([(pts[:, 0] - self.offset_x) / self.scale, (pts[:, 1] - self.offset_y) / self.scale], axis=1)
        return thumb / self.thumb_scale

    def as_dict(self) -> dict:
        return {
            "thumb_width": self.thumb_width, "thumb_height": self.thumb_height,
            "thumb_scale": self.thumb_scale, "scale": self.scale,
            "offset_x": self.offset_x, "offset_y": self.offset_y,
        }


def preprocess(frame_rgb: np.ndarray) -> tuple[np.ndarray, Letterbox]:
    """RGB uint8 display frame -> ImageNet CHW float32 512x288 letterbox (pad RGB 114)."""
    import cv2

    if frame_rgb.ndim != 3 or frame_rgb.shape[2] != 3 or frame_rgb.dtype != np.uint8:
        raise VideoError("TableNet D2 frame must be RGB uint8.")
    height, width = frame_rgb.shape[:2]
    box = Letterbox.for_frame(width, height)
    thumb = frame_rgb
    if (box.thumb_width, box.thumb_height) != (width, height):
        # Area averaging is the antialiased OpenCV counterpart of Pillow's BILINEAR thumbnail.
        thumb = cv2.resize(frame_rgb, (box.thumb_width, box.thumb_height), interpolation=cv2.INTER_AREA)
    # Pillow's transform samples output pixel centres; express that in OpenCV's centre convention.
    shift = 0.5 * box.scale - 0.5
    matrix = np.array(
        [[box.scale, 0.0, box.offset_x + shift], [0.0, box.scale, box.offset_y + shift]], dtype=np.float64,
    )
    letterboxed = cv2.warpAffine(
        thumb, matrix, (INPUT_WIDTH, INPUT_HEIGHT), flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT, borderValue=(PAD_VALUE, PAD_VALUE, PAD_VALUE),
    )
    out = np.empty((3, INPUT_HEIGHT, INPUT_WIDTH), dtype=np.float32)
    ch0, ch1, ch2 = cv2.split(letterboxed)
    cv2.LUT(ch0, _IMAGENET_LUT_0, dst=out[0])
    cv2.LUT(ch1, _IMAGENET_LUT_1, dst=out[1])
    cv2.LUT(ch2, _IMAGENET_LUT_2, dst=out[2])
    return out, box


# ---------------------------------------------------------------- decoding

def decode_heatmaps(heatmaps: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Peak + quadratic sub-pixel offset (clamped to +-0.5); returns input-space points and raw scores."""
    maps = np.asarray(heatmaps, dtype=np.float64)
    points = np.zeros((maps.shape[0], 2))
    scores = np.zeros(maps.shape[0])
    for index, channel in enumerate(maps):
        y, x = divmod(int(channel.argmax()), channel.shape[1])
        scores[index] = channel[y, x]
        fx, fy = float(x), float(y)
        if 0 < x < channel.shape[1] - 1:
            den = channel[y, x - 1] - 2 * channel[y, x] + channel[y, x + 1]
            if den < -1e-9:
                fx += float(np.clip(0.5 * (channel[y, x - 1] - channel[y, x + 1]) / den, -0.5, 0.5))
        if 0 < y < channel.shape[0] - 1:
            den = channel[y - 1, x] - 2 * channel[y, x] + channel[y + 1, x]
            if den < -1e-9:
                fy += float(np.clip(0.5 * (channel[y - 1, x] - channel[y + 1, x]) / den, -0.5, 0.5))
        points[index] = (fx * HEATMAP_STRIDE, fy * HEATMAP_STRIDE)
    return points, scores


def solve_corners(points: np.ndarray, scores: np.ndarray) -> np.ndarray:
    """One homography over keypoints scoring above 0.15, trimming the worst until residual <= 4."""
    keep = scores > HEATMAP_SCORE_THRESHOLD
    if int(keep.sum()) < MIN_FIT_POINTS:
        return points[:4].copy()
    indices = np.flatnonzero(keep)
    while True:
        try:
            h = compute_homography(TABLE_POINTS_M[indices], points[indices])
            errors = np.linalg.norm(project_points(h, TABLE_POINTS_M[indices]) - points[indices], axis=1)
        except (ValueError, np.linalg.LinAlgError):
            return points[:4].copy()
        if len(indices) <= MIN_FIT_POINTS or errors.max() <= MAX_FIT_RESIDUAL:
            break
        indices = np.delete(indices, int(errors.argmax()))
    try:
        corners = project_points(h, TABLE_POINTS_M[:4])
    except ValueError:
        return points[:4].copy()
    if validate_quad(corners, INPUT_WIDTH, INPUT_HEIGHT, allow_margin_ratio=QUAD_MARGIN_RATIO):
        return corners
    return points[:4].copy()


def _sigmoid(value: np.ndarray | float) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.asarray(value, dtype=np.float64)))


def frame_failure(prediction: dict) -> str | None:
    """First failed reliability condition, or ``None`` when the frame is reliable."""
    if prediction.get("failure_reason") in {"missing_frame", "duplicate_pts", "inference_error"}:
        return prediction["failure_reason"]
    if prediction["presence"] < MIN_PRESENCE:
        return "table_absent"
    if prediction["truncation"] >= MAX_TRUNCATION:
        return "table_truncated"
    if not prediction["quad_valid"]:
        return "invalid_quad"
    if min(prediction["corner_scores"][:4]) < MIN_CORNER_SCORE:
        return "low_corner_score"
    return None


def is_reliable(prediction: dict | None) -> bool:
    return prediction is not None and prediction.get("corners") is not None and frame_failure(prediction) is None


def predict_frame(outputs: dict[str, np.ndarray], box: Letterbox, width: int, height: int) -> dict:
    """Decode one frame's raw outputs into display-space predictions plus its reliability."""
    points, scores = decode_heatmaps(outputs["heatmaps"])
    fitted = box.to_original(solve_corners(points, scores))
    raw = box.to_original(points)
    prediction = {
        "presence": float(_sigmoid(outputs["presence"]).reshape(-1)[0]),
        "truncation": float(_sigmoid(outputs["truncation"]).reshape(-1)[0]),
        "visibility": [float(v) for v in _sigmoid(outputs["visibility"]).reshape(-1)[:4]],
        "corner_scores": [float(v) for v in scores[:4]],
        "point_scores": [float(v) for v in scores],
        "points": raw.tolist(),
        "corners": fitted.tolist(),
        "quad_valid": validate_quad(fitted, width, height, allow_margin_ratio=QUAD_MARGIN_RATIO),
    }
    prediction["failure_reason"] = frame_failure(prediction)
    prediction["reliable"] = prediction["failure_reason"] is None
    return prediction


# ---------------------------------------------------------------- fast-mode view selection

def crop_window(width: int, height: int) -> tuple[float, float, float, float]:
    """The centre 4:3 window of ``center_4x3_crop_box`` as fractions ``(x0, x1, y0, y1)``."""
    from .mobilenet_sampling import center_4x3_crop_box

    crop_w, crop_h, left, top = center_4x3_crop_box(width, height)
    return left / width, (left + crop_w) / width, top / height, (top + crop_h) / height


def crop_equals_frame(width: int, height: int) -> bool:
    return abs((width / height) / (4.0 / 3.0) - 1.0) <= CROP_EQUALS_FRAME_TOLERANCE


def width_threshold(crop_width: float) -> float:
    """``0.528 / 0.75 * c``; exactly 0.528 for native 16:9 where ``c == 0.75``."""
    return MAX_TABLE_WIDTH_16X9 * (crop_width / REFERENCE_CROP_WIDTH)


def _extent(corners: Sequence[Sequence[float]], width: int, height: int) -> tuple[float, float, float, float]:
    pts = np.asarray(corners, dtype=np.float64)
    return (float(pts[:, 0].min() / width), float(pts[:, 0].max() / width),
            float(pts[:, 1].min() / height), float(pts[:, 1].max() / height))


def camera_segments(extents: list[tuple[float, float, float, float]]) -> list[list[int]]:
    """Group reliable frames (time order) by left/right table extent; drop isolated frames."""
    segments: list[list[int]] = []
    current: list[int] = []
    pending: int | None = None

    def lr(index: int) -> np.ndarray:
        return np.array(extents[index][:2])

    for index in range(len(extents)):
        value = lr(index)
        if not current or float(np.abs(value - np.median([lr(i) for i in current], axis=0)).max()) <= SEGMENT_TOLERANCE:
            current.append(index)
            pending = None
        elif pending is not None and float(np.abs(value - lr(pending)).max()) <= SEGMENT_TOLERANCE:
            if len(current) >= 2:
                segments.append(current)
            current = [pending, index]
            pending = None
        else:
            pending = index
    if len(current) >= 2:
        segments.append(current)
    return segments


def select_view(predictions: Sequence[dict | None], width: int, height: int) -> dict:
    """Decide the whole video's rally-model input from twelve D2 predictions."""
    x0, x1, y0, y1 = crop_window(width, height)
    crop_w = x1 - x0
    threshold = width_threshold(crop_w)
    vertical_crop = y0 > 0.0 or y1 < 1.0
    samples = []
    reliable_extents: list[tuple[float, float, float, float]] = []
    for prediction in predictions:
        reliable = is_reliable(prediction)
        extent = _extent(prediction["corners"], width, height) if reliable else None
        if extent is not None:
            reliable_extents.append(extent)
        samples.append({
            "reliable": reliable,
            "failure_reason": None if reliable else (frame_failure(prediction) if prediction else "missing_frame"),
            "left": extent[0] if extent else None,
            "right": extent[1] if extent else None,
            "top": extent[2] if extent else None,
            "bottom": extent[3] if extent else None,
        })
    result = {
        "crop_window": {"x0": x0, "x1": x1, "y0": y0, "y1": y1},
        "width_threshold": threshold,
        "samples": samples,
        "segments": [],
        "reliable_count": len(reliable_extents),
        "camera_changes": 0,
        "crop_votes": 0,
    }
    if len(reliable_extents) < MIN_RELIABLE_FRAMES:
        return {**result, "view": FULL_FRAME, "reason": "too_few_reliable_frames"}
    groups = camera_segments(reliable_extents)
    covered = sum(len(group) for group in groups)
    votes = 0
    edge_votes = 0
    full_segments: list[tuple[int, str]] = []
    for group in groups:
        values = np.array([reliable_extents[i] for i in group])
        left, right, top, bottom = (float(v) for v in np.median(values, axis=0))
        table_width = right - left
        safe = left >= x0 + SIDE_MARGIN and right <= x1 - SIDE_MARGIN
        if vertical_crop:
            safe = safe and top >= y0 + SIDE_MARGIN and bottom <= y1 - SIDE_MARGIN
        narrow = table_width <= threshold
        crop_vote = safe and narrow
        if crop_vote:
            votes += len(group)
            # Count only otherwise eligible crop votes. A minority of offset
            # shots must not cancel a majority for the original 4:3 rule.
            if width * 3 > height * 4:
                clearance = min(left - x0, x1 - right)
                limit = min(table_width * EDGE_TABLE_RATIO, (crop_w - table_width) * EDGE_FREE_SPACE_RATIO)
                if clearance + 1e-12 < limit:
                    edge_votes += len(group)
        else:
            full_segments.append((len(group), "table_too_wide" if not narrow else "table_near_crop_edge"))
        result["segments"].append({
            "frame_count": len(group), "left": left, "right": right, "top": top, "bottom": bottom,
            "width": table_width, "safe": safe, "crop_vote": crop_vote,
        })
    result["camera_changes"] = max(0, len(groups) - 1)
    result["crop_votes"] = votes
    if 2 * covered < len(reliable_extents):
        return {**result, "view": FULL_FRAME, "reason": "table_position_inconsistent"}
    if edge_votes >= MIN_CROP_VOTES:
        return {**result, "view": FULL_FRAME, "reason": "table_off_center"}
    if votes >= MIN_CROP_VOTES:
        return {**result, "view": CENTER_4X3, "reason": "table_inside_crop"}
    if full_segments:
        # Largest full-frame segment explains the decision; the earliest wins a tie.
        reason = max(enumerate(full_segments), key=lambda item: (item[1][0], -item[0]))[1][1]
    else:
        reason = "insufficient_crop_votes"
    return {**result, "view": FULL_FRAME, "reason": reason}


# ---------------------------------------------------------------- standard-mode calibration

def aggregate_calibration(predictions: Sequence[dict | None], width: int, height: int) -> tuple[np.ndarray, dict]:
    """Median of mutually consistent reliable frames, in screen order; raises ``AutoCalibrationError``."""
    from .calibration import TableCalibration

    diagonal = math.hypot(width, height)
    reliable = [(index, screen_order(np.asarray(p["corners"]))) for index, p in enumerate(predictions) if is_reliable(p)]
    details = {
        "reliable_count": len(reliable),
        "consistent_count": 0,
        "consistent_frames": [],
        "tolerance_pixels": CONSISTENCY_TOLERANCE_RATIO * diagonal,
        "rejection_reason": None,
    }

    def reject(reason: str, message: str):
        details["rejection_reason"] = reason
        # The reason and counts are part of the message so `jobs status` can show them to agents.
        error = AutoCalibrationError(
            f"{message} ({reason}; reliable frames {details['reliable_count']}/{len(predictions)}, "
            f"consistent frames {details['consistent_count']}, minimum {MIN_CONSISTENT_FRAMES})."
        )
        error.details = details  # type: ignore[attr-defined]
        raise error

    if len(reliable) < MIN_CONSISTENT_FRAMES:
        reject("too_few_reliable_frames", "Automatic calibration found too few reliable table frames")
    stacked = np.stack([corners for _, corners in reliable])
    distances = np.linalg.norm(stacked - np.median(stacked, axis=0), axis=2).max(axis=1)
    consistent = distances <= details["tolerance_pixels"]
    details["consistent_count"] = int(consistent.sum())
    details["consistent_frames"] = [reliable[i][0] for i in np.flatnonzero(consistent)]
    if consistent.sum() < MIN_CONSISTENT_FRAMES:
        reject("too_few_consistent_frames", "Automatic calibration found no stable table position")
    rest = stacked[~consistent]
    if len(rest) >= MIN_CONSISTENT_FRAMES:
        rest_distances = np.linalg.norm(rest - np.median(rest, axis=0), axis=2).max(axis=1)
        if int((rest_distances <= details["tolerance_pixels"]).sum()) >= MIN_CONSISTENT_FRAMES:
            reject("conflicting_camera_positions", "The video shows two stable camera positions")
    corners = np.median(stacked[consistent], axis=0)
    try:
        calibration = TableCalibration.from_points(width, height, corners.tolist())
    except CalibrationError as exc:
        reject("geometry_check_failed", f"Automatic calibration corners failed the geometry check: {exc}")
    if np.linalg.norm(corners[1] - corners[0]) > MAX_EDGE_RATIO * np.linalg.norm(corners[2] - corners[3]):
        reject("edge_ratio", "Automatic calibration corners failed the edge ratio check")
    if not np.isfinite(calibration.homography).all() or not np.isfinite(calibration.inverse_homography).all():
        reject("invalid_matrix", "Automatic calibration corners do not form a valid homography")
    return corners, details


# ---------------------------------------------------------------- model

@dataclass
class LoadedTableNetD2:
    session: object
    model_path: Path
    model_sha256: str
    runtime_version: str
    load_seconds: float = 0.0

    def run(self, tensor: np.ndarray) -> dict[str, np.ndarray]:
        outputs = self.session.run(list(OUTPUT_NAMES), {"input": tensor[None].astype(np.float32, copy=False)})
        values = {name: np.asarray(value, dtype=np.float32)[0] for name, value in zip(OUTPUT_NAMES, outputs)}
        if values["heatmaps"].shape != (9, INPUT_HEIGHT // HEATMAP_STRIDE, INPUT_WIDTH // HEATMAP_STRIDE):
            raise ValueError(f"Unexpected TableNet D2 heatmap shape: {values['heatmaps'].shape}")
        if not all(np.isfinite(value).all() for value in values.values()):
            raise ValueError("TableNet D2 produced non-finite values.")
        return values


def load_model(path_value: str | Path) -> LoadedTableNetD2:
    from .onnx_models import _ort, create_session, model_sha256

    path = Path(path_value).expanduser()
    if not path.is_file():
        raise TableModelResourceError(f"Bundled TableNet D2 model is missing: {path}")
    started = time.perf_counter()
    try:
        session = create_session(path, "cpu")
        digest = model_sha256(path)
    except Exception as exc:
        raise TableModelResourceError(f"Bundled TableNet D2 model is invalid: {path}") from exc
    return LoadedTableNetD2(session, path, digest, _ort().__version__, time.perf_counter() - started)


def configured_model_path() -> Path:
    value = os.environ.get("TTCUT_TABLENET_D2_WEIGHTS", "").strip()
    if not value:
        raise TableModelResourceError("Bundled TableNet D2 model path is not configured.")
    return Path(value)


# ---------------------------------------------------------------- sampling

FFMPEG_WAIT_SECONDS = 60
_PTS_PATTERN = re.compile(rb"pts_time:\s*(-?[0-9.]+(?:e-?[0-9]+)?)")


def _read_ppm(data: bytes) -> np.ndarray:
    tokens: list[bytes] = []
    position = 0
    while len(tokens) < 4:
        while position < len(data) and data[position:position + 1].isspace():
            position += 1
        if data[position:position + 1] == b"#":
            position = data.index(b"\n", position) + 1
            continue
        end = position
        while end < len(data) and not data[end:end + 1].isspace():
            end += 1
        tokens.append(data[position:end])
        position = end
    if tokens[0] != b"P6" or tokens[3] != b"255":
        raise VideoError("FFmpeg returned an unexpected frame format.")
    width, height = int(tokens[1]), int(tokens[2])
    pixels = data[position + 1:position + 1 + width * height * 3]
    if len(pixels) != width * height * 3:
        raise VideoError("FFmpeg returned a truncated frame.")
    return np.frombuffer(pixels, dtype=np.uint8).reshape(height, width, 3).copy()


def _ffmpeg_frame(ffmpeg: str, video: Path, seconds: float, hdr: bool) -> tuple[np.ndarray, float] | None:
    from .mobilenet_sampling import HDR_TONEMAP

    filters = ([HDR_TONEMAP] if hdr else []) + ["showinfo", "format=rgb24"]
    command = [
        ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "info", "-filter_threads", "1",
        "-ss", f"{seconds:.6f}", "-i", str(video), "-map", "0:v:0", "-frames:v", "1",
        "-vf", ",".join(filters), "-an", "-sn", "-dn", "-f", "image2pipe", "-c:v", "ppm", "pipe:1",
    ]
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    with tempfile.TemporaryFile() as errors:
        try:
            completed = subprocess.run(
                command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors,
                timeout=FFMPEG_WAIT_SECONDS, creationflags=creationflags, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise VideoError(f"Bundled FFmpeg could not read a table sample: {exc}") from exc
        errors.seek(0)
        log = errors.read()
    if completed.returncode != 0:
        raise VideoError(f"FFmpeg could not decode a table sample: {log.decode(errors='replace')[-2000:]}")
    if not completed.stdout:
        return None
    match = _PTS_PATTERN.search(log)
    # Input seeking rebases timestamps so the requested position is zero.
    actual = seconds + float(match.group(1)) if match else seconds
    return _read_ppm(completed.stdout), max(0.0, actual)


_DEFAULT_FFMPEG_FRAME = _ffmpeg_frame


def _opencv_frames(video: Path, times: list[float]) -> list[tuple[np.ndarray, float] | None]:
    """Development fallback without a bundled FFmpeg: SDR only, reuses the bounded seek loop."""
    import cv2

    from .table_analyze import _seek_and_decode

    capture = cv2.VideoCapture(str(video))
    if not capture.isOpened():
        capture.release()
        raise VideoError(f"Could not open video for table sampling: {video}")
    fps = float(capture.get(cv2.CAP_PROP_FPS))
    if not math.isfinite(fps) or fps <= 0:
        fps = 30.0
    frames: list[tuple[np.ndarray, float] | None] = []
    try:
        for seconds in times:
            try:
                _, timestamp, frame, *_ = _seek_and_decode(
                    capture, target_frame_index=None, target_time_seconds=seconds, fps=fps,
                )
            except AutoCalibrationError:
                frames.append(None)
                continue
            frames.append((cv2.cvtColor(frame, cv2.COLOR_BGR2RGB), timestamp))
    finally:
        capture.release()
    return frames


def decode_samples(video: Path, duration: float, hdr: bool, progress: Progress) -> list[dict]:
    """Decode the twelve display-oriented RGB samples and their actual presentation times."""
    times = sample_times(duration)
    ffmpeg = os.environ.get("TTCUT_FFMPEG", "").strip()
    progress("table_sampling", 0, SAMPLE_COUNT)
    if ffmpeg and Path(ffmpeg).is_file():
        if _ffmpeg_frame is _DEFAULT_FFMPEG_FRAME and len(times) > 1:
            workers = min(4, os.cpu_count() or 1, len(times))
            decoded: list[tuple[np.ndarray, float] | None] = [None] * len(times)
            completed = 0
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {
                    pool.submit(_ffmpeg_frame, ffmpeg, video, seconds, hdr): index
                    for index, seconds in enumerate(times)
                }
                try:
                    for future in as_completed(futures):
                        decoded[futures[future]] = future.result()
                        completed += 1
                        progress("table_sampling", completed, SAMPLE_COUNT)
                except Exception:
                    for future in futures:
                        future.cancel()
                    raise
        else:
            decoded = []
            for index, seconds in enumerate(times, start=1):
                decoded.append(_ffmpeg_frame(ffmpeg, video, seconds, hdr))
                progress("table_sampling", index, SAMPLE_COUNT)
    else:
        decoded = _opencv_frames(video, times)
        progress("table_sampling", SAMPLE_COUNT, SAMPLE_COUNT)
    samples = []
    seen: set[int] = set()
    for index, (seconds, item) in enumerate(zip(times, decoded)):
        sample = {"index": index, "requested_time_seconds": seconds, "actual_time_seconds": None, "frame": None}
        if item is None:
            sample["failure_reason"] = "missing_frame"
        else:
            frame, actual = item
            sample["actual_time_seconds"] = actual
            key = round(actual * 1_000_000)
            if key in seen:
                sample["failure_reason"] = "duplicate_pts"  # the same picture never votes twice
            else:
                seen.add(key)
                sample["frame"] = frame
                sample["failure_reason"] = None
        samples.append(sample)
    return samples


def run_samples(model: LoadedTableNetD2, samples: list[dict], progress: Progress) -> list[dict | None]:
    """Run D2 on decoded samples. Returns predictions (``None`` where no frame could vote)."""
    predictions: list[dict | None] = []
    progress("table_inference", 0, len(samples))
    for position, sample in enumerate(samples, start=1):
        frame = sample.get("frame")
        if frame is None:
            predictions.append(None)
            progress("table_inference", position, len(samples))
            continue
        height, width = frame.shape[:2]
        tensor, box = preprocess(frame)
        started = time.perf_counter()
        outputs = model.run(tensor)
        prediction = predict_frame(outputs, box, width, height)
        prediction["forward_seconds"] = time.perf_counter() - started
        predictions.append(prediction)
        progress("table_inference", position, len(samples))
    return predictions


def sample_record(sample: dict, prediction: dict | None, consistent: bool | None = None) -> dict:
    """JSON-safe per-sample record shared by ``table_analysis`` v4 and ``view_selection``."""
    record = {
        "index": sample["index"],
        "requested_time_seconds": sample["requested_time_seconds"],
        "actual_time_seconds": sample["actual_time_seconds"],
        "reliable": is_reliable(prediction),
        "failure_reason": (frame_failure(prediction) if prediction else sample.get("failure_reason") or "missing_frame"),
    }
    if prediction is not None:
        record.update({
            "presence": prediction["presence"],
            "truncation": prediction["truncation"],
            "visibility": prediction["visibility"],
            "corner_scores": prediction["corner_scores"],
            "point_scores": prediction["point_scores"],
            "points": prediction["points"],
            "corners": prediction["corners"],
            "forward_seconds": prediction.get("forward_seconds", 0.0),
        })
    if consistent is not None:
        record["consistent"] = consistent
    return record
