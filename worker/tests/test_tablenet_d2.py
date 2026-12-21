from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker import tablenet_d2 as d2
from ttcut_worker.errors import AutoCalibrationError

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "macos/Tests/Core/Fixtures/tablenet-d2"

# Reference view decisions match the D2 developer pack (metrics/center_videos.csv); all seven
# replay fixtures pass calibration once screen_order selects the actual upper edge as top_left->top_right.
REPLAY = {
    "47EcLS0FMkI_0015-0100": ("center_4x3", "table_inside_crop", 12, None, 10),
    "MLDauPVCITM_0015-0100": ("center_4x3", "table_inside_crop", 12, None, 10),
    "YDQV4vt5Buk_0015-0100": ("center_4x3", "table_inside_crop", 12, None, 12),
    "b5__kr_challenge_opposite_corner_186.77-188.34__14764f98": ("full_frame", "table_too_wide", 0, None, 12),
    "rttvr-germany__3rwjxnVvIkQ": ("full_frame", "table_too_wide", 0, None, 10),
    "self__VID_20241019_161348_HDR10PLUS": ("center_4x3", "table_inside_crop", 12, None, 6),
    "self__VID_20241020_154802": ("center_4x3", "table_inside_crop", 12, None, 7),
}


def frame(left: float, right: float, width: int = 1280, height: int = 720, *, top: float = 0.45,
          bottom: float = 0.65, **overrides) -> dict:
    x0, x1 = left * width, right * width
    y0, y1 = top * height, bottom * height
    inset = 0.15 * (x1 - x0)
    value = {
        "presence": 1.0,
        "truncation": 0.0,
        "corner_scores": [1.0, 1.0, 1.0, 1.0],
        # Network order: far end line first, so screen order needs no rotation.
        "corners": [[x0 + inset, y0], [x1 - inset, y0], [x1, y1], [x0, y1]],
        "quad_valid": True,
    }
    value.update(overrides)
    return value


def unreliable() -> dict:
    return frame(0.3, 0.6, presence=0.1)


@pytest.mark.parametrize("name", sorted(REPLAY))
def test_replay_fixtures_match_frozen_reference(name):
    data = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))
    view, reason, votes, calibration_reason, consistent = REPLAY[name]
    selected = d2.select_view(data["frames"], data["w"], data["h"])
    assert (selected["view"], selected["reason"], selected["crop_votes"]) == (view, reason, votes)
    assert selected["reliable_count"] == 12
    if calibration_reason is None:
        corners, details = d2.aggregate_calibration(data["frames"], data["w"], data["h"])
        assert corners.shape == (4, 2)
    else:
        with pytest.raises(AutoCalibrationError) as error:
            d2.aggregate_calibration(data["frames"], data["w"], data["h"])
        details = error.value.details
        assert details["rejection_reason"] == calibration_reason
    assert details["consistent_count"] == consistent


def test_threshold_boundary_replays():
    widths = {}
    for name in ("self__VID_20241020_154802", "self__VID_20241019_161348_HDR10PLUS", "rttvr-germany__3rwjxnVvIkQ"):
        data = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))
        selected = d2.select_view(data["frames"], data["w"], data["h"])
        widths[name] = selected["segments"][0]["width"]
    assert widths["self__VID_20241020_154802"] == pytest.approx(0.520777, abs=1e-6)
    assert widths["self__VID_20241019_161348_HDR10PLUS"] == pytest.approx(0.512770, abs=1e-6)
    assert widths["rttvr-germany__3rwjxnVvIkQ"] == pytest.approx(0.529191, abs=1e-6)


def test_reliable_frame_count_boundary():
    six = [frame(0.30, 0.70)] * 6 + [unreliable()] * 6
    five = [frame(0.30, 0.70)] * 5 + [unreliable()] * 7
    assert d2.select_view(five, 1280, 720)["reason"] == "too_few_reliable_frames"
    selected = d2.select_view(six, 1280, 720)
    assert selected["reliable_count"] == 6
    assert (selected["view"], selected["reason"]) == ("full_frame", "insufficient_crop_votes")


def test_crop_vote_boundary():
    seven = [frame(0.30, 0.70)] * 7 + [frame(0.05, 0.95)] * 5
    six = [frame(0.30, 0.70)] * 6 + [frame(0.05, 0.95)] * 6
    assert d2.select_view(seven, 1280, 720)["view"] == "center_4x3"
    decision = d2.select_view(six, 1280, 720)
    assert decision["view"] == "full_frame" and decision["crop_votes"] == 6
    assert decision["reason"] == "table_too_wide"


def test_width_threshold_is_inclusive_and_unrounded():
    # 1280 px wide: 0.236 * 1280 = 302.08 and 0.764 * 1280 = 977.92 -> width 0.528 exactly in float.
    at = [frame(0.236, 0.236 + 0.528)] * 12
    over = [frame(0.236, 0.236 + 0.528 + 1e-6)] * 12
    assert d2.select_view(at, 1280, 720)["view"] == "center_4x3"
    assert d2.select_view(over, 1280, 720)["reason"] == "table_too_wide"


def test_safe_margin_boundary():
    assert d2.select_view([frame(0.155, 0.355)] * 12, 1280, 720)["view"] == "center_4x3"
    assert d2.select_view([frame(0.645, 0.845)] * 12, 1280, 720)["view"] == "center_4x3"
    assert d2.select_view([frame(0.1549, 0.3549)] * 12, 1280, 720)["reason"] == "table_near_crop_edge"
    assert d2.select_view([frame(0.6451, 0.8451)] * 12, 1280, 720)["reason"] == "table_near_crop_edge"


def test_off_center_requires_both_strict_ratios_and_seven_eligible_votes():
    left = frame(0.1847, 0.6555)
    right = frame(0.3445, 0.8153)
    middle = frame(0.3, 0.7)
    for side in (left, right):
        decision = d2.select_view([side] * 7 + [middle] * 5, 1280, 720)
        assert (decision["view"], decision["reason"], decision["crop_votes"]) == (
            "full_frame", "table_off_center", 12,
        )
        assert d2.select_view([side] * 6 + [middle] * 6, 1280, 720)["view"] == "center_4x3"
    assert d2.select_view([left] * 3 + [right] * 4 + [middle] * 5, 1280, 720)["reason"] == "table_off_center"
    # A short edge outside the hard margin cannot supply the seventh eligible vote.
    split = [left] * 5 + [frame(0.08, 0.45)] * 2 + [middle] * 5
    assert d2.select_view(split, 1280, 720)["view"] == "center_4x3"
    for x, width in [(0.125 + 0.14 * 0.4, 0.4), (0.125 + 0.25 * 0.25, 0.5)]:
        assert d2.select_view([frame(x, x + width)] * 12, 1280, 720)["view"] == "center_4x3"
        assert d2.select_view([frame(x - 1e-5, x + width - 1e-5)] * 12, 1280, 720)["reason"] == "table_off_center"
    # A landscape crop can also lose one row due to 4:3 integer rounding.
    rounded = frame(0.34, 0.822, 520, 292)
    assert d2.select_view([rounded] * 12, 520, 292)["reason"] == "table_off_center"
    portrait = frame(0.04, 0.50, 1080, 1920, top=0.40, bottom=0.60)
    assert d2.select_view([portrait] * 12, 1080, 1920)["view"] == "center_4x3"


def test_truncation_half_is_unreliable():
    decision = d2.select_view([frame(0.3, 0.7, truncation=0.5)] * 12, 1280, 720)
    assert decision["reason"] == "too_few_reliable_frames"
    assert decision["samples"][0]["failure_reason"] == "table_truncated"


def test_segments_drop_isolated_frames_and_open_on_two_deviations():
    a, b = frame(0.30, 0.60), frame(0.50, 0.80)
    single = [a] * 5 + [b] + [a] * 6
    decision = d2.select_view(single, 1280, 720)
    assert [s["frame_count"] for s in decision["segments"]] == [11]
    assert decision["camera_changes"] == 0
    two = [a] * 6 + [b] * 6
    decision = d2.select_view(two, 1280, 720)
    assert [s["frame_count"] for s in decision["segments"]] == [6, 6]
    assert decision["camera_changes"] == 1 and decision["view"] == "center_4x3"


def test_alternating_cameras_are_inconsistent():
    a, b, c = frame(0.20, 0.50), frame(0.40, 0.70), frame(0.55, 0.84)
    decision = d2.select_view([a, b, c] * 4, 1280, 720)
    assert decision["reason"] == "table_position_inconsistent"


def test_non_16x9_windows():
    # 1068x600: 800x600 window at x=134; the width limit scales with the window.
    x0, x1, y0, y1 = d2.crop_window(1068, 600)
    assert (x0, x1, y0, y1) == (134 / 1068, 934 / 1068, 0.0, 1.0)
    assert d2.width_threshold(x1 - x0) == pytest.approx(0.528 * (800 / 1068) / 0.75)
    assert d2.crop_equals_frame(1440, 1080) and d2.crop_equals_frame(1450, 1080)
    assert not d2.crop_equals_frame(1280, 720)
    # Portrait: the 4:3 window crops top and bottom; the table must stay inside vertically.
    inside = [frame(0.2, 0.8, 1080, 1920, top=0.40, bottom=0.60)] * 12
    outside = [frame(0.2, 0.8, 1080, 1920, top=0.25, bottom=0.60)] * 12
    assert d2.select_view(inside, 1080, 1920)["view"] == "center_4x3"
    assert d2.select_view(outside, 1080, 1920)["reason"] == "table_near_crop_edge"
    # Ultra-wide 2560x1080: window width 0.5625, limit 0.396.
    assert d2.width_threshold(d2.crop_window(2560, 1080)[1] - d2.crop_window(2560, 1080)[0]) == pytest.approx(0.396)
    assert d2.select_view([frame(0.30, 0.70, 2560, 1080)] * 12, 2560, 1080)["reason"] == "table_too_wide"
    assert d2.select_view([frame(0.32, 0.68, 2560, 1080)] * 12, 2560, 1080)["view"] == "center_4x3"


def test_calibration_consistent_frame_boundary_and_conflicts():
    a = frame(0.30, 0.60)
    far = frame(0.10, 0.90, top=0.2, bottom=0.8)
    corners, details = d2.aggregate_calibration([a] * 6 + [far] * 5 + [unreliable()], 1280, 720)
    assert details["consistent_count"] == 6
    assert np.allclose(corners, d2.screen_order(np.array(a["corners"])))
    with pytest.raises(AutoCalibrationError) as error:
        d2.aggregate_calibration([a] * 5 + [far] * 3 + [unreliable()] * 4, 1280, 720)
    assert error.value.details["rejection_reason"] == "too_few_consistent_frames"
    with pytest.raises(AutoCalibrationError) as error:
        d2.aggregate_calibration([a] * 6 + [frame(0.4, 0.8)] * 6, 1280, 720)
    assert error.value.details["rejection_reason"] in {"too_few_consistent_frames", "conflicting_camera_positions"}


def test_calibration_geometry_failures_are_auto_calibration_errors():
    # Far end line wider than 1.35x the near one.
    wide_far = frame(0.3, 0.6, corners=[[300, 300], [900, 300], [700, 400], [500, 400]])
    with pytest.raises(AutoCalibrationError) as error:
        d2.aggregate_calibration([wide_far] * 12, 1280, 720)
    assert error.value.code == "AUTO_CALIBRATION_FAILED"
    assert error.value.details["rejection_reason"] == "edge_ratio"
    outside = frame(0.3, 0.6, corners=[[-5, 300], [900, 300], [1000, 400], [100, 400]])
    with pytest.raises(AutoCalibrationError) as error:
        d2.aggregate_calibration([outside] * 12, 1280, 720)
    assert error.value.details["rejection_reason"] == "geometry_check_failed"


def test_screen_order_starts_top_left_clockwise():
    shuffled = np.array([[900, 400], [300, 200], [250, 400], [800, 200]], dtype=float)
    assert d2.screen_order(shuffled).tolist() == [[300, 200], [800, 200], [900, 400], [250, 400]]
    # Perspective trapezoids where bottom-left has smaller x + y must still start at top-left.
    steep = np.array([[300, 300], [800, 300], [900, 400], [100, 400]], dtype=float)
    assert d2.screen_order(steep).tolist() == [[300, 300], [800, 300], [900, 400], [100, 400]]
    # Oblique side-angled table (1-193.mp4 geometry) must not rotate 90 degrees or trip edge_ratio.
    oblique = frame(0.3, 0.7, corners=[[834.7, 418.3], [465.5, 379.4], [690.8, 304.9], [935.5, 316.2]])
    corners, _ = d2.aggregate_calibration([oblique] * 12, 1280, 720)
    assert np.allclose(corners, [[690.8, 304.9], [935.5, 316.2], [834.7, 418.3], [465.5, 379.4]])


def test_heatmap_decoding_subpixel_and_homography_refinement():
    maps = np.zeros((9, 72, 128), dtype=np.float32)
    projected = d2.project_points(
        d2.compute_homography(d2.TABLE_POINTS_M[:4], np.array([[180, 100], [330, 100], [400, 200], [110, 200]], float)),
        d2.TABLE_POINTS_M,
    )
    for channel, (x, y) in enumerate(projected / 4):
        ix, iy = int(round(x)), int(round(y))
        maps[channel, iy, ix] = 1.0
        maps[channel, iy, ix + 1] = 0.5
        maps[channel, iy, ix - 1] = 0.25
    points, scores = d2.decode_heatmaps(maps)
    assert scores.min() == pytest.approx(1.0)
    expected_dx = 0.5 * (0.25 - 0.5) / (0.25 - 2 + 0.5)
    assert points[0, 0] == pytest.approx((round(projected[0, 0] / 4) + expected_dx) * 4)
    # An outlier channel is trimmed by the residual loop.
    points[8] += 40
    corners = d2.solve_corners(points, scores)
    assert np.abs(corners - points[:4]).max() < 4.0
    # Fewer than five confident keypoints fall back to the raw corners.
    low = scores.copy()
    low[4:] = 0.1
    low[3] = 0.1
    assert np.array_equal(d2.solve_corners(points, low), points[:4])


def test_sampling_positions_and_thumbnail():
    times = d2.sample_times(120.0)
    assert len(times) == 12 and times[0] == pytest.approx(5.0) and times[-1] == pytest.approx(115.0)
    short = d2.sample_times(1.0)
    assert short[-1] == pytest.approx(0.75) and min(short) >= 0
    assert d2.thumbnail_size(1920, 1080) == (768, 432)
    assert d2.thumbnail_size(1080, 1920) == (432, 768)
    assert d2.thumbnail_size(640, 360) == (640, 360)
    assert d2.thumbnail_size(1068, 600) == (768, 431)


def test_preprocess_letterbox_round_trip():
    image = np.zeros((1080, 1080, 3), dtype=np.uint8)
    image[500:520, 300:320] = 255
    tensor, box = d2.preprocess(image)
    assert tensor.shape == (3, 288, 512) and tensor.dtype == np.float32
    pad = (114 / 255 - 0.485) / 0.229
    assert tensor[0, 144, 5] == pytest.approx(pad, abs=1e-5)
    weight = np.clip(tensor[0] - pad - 0.5, 0, None)
    ys, xs = np.indices(weight.shape)
    centroid = [(xs * weight).sum() / weight.sum() + 0.5, (ys * weight).sum() / weight.sum() + 0.5]
    back = box.to_original(np.array([centroid]))[0]
    assert math.dist(back, (310, 510)) < 1.5


def test_choose_view_short_circuits_four_by_three():
    decision = d2.select_view([unreliable()] * 12, 1440, 1080)
    assert decision["reason"] == "too_few_reliable_frames"
    assert d2.crop_equals_frame(1440, 1080)
