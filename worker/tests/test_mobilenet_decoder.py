import hashlib
import json
import os
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker.errors import ModelResourceError
from ttcut_worker.mobilenet_decoder import (
    C3_MAX_SERVE_LEAD_SECONDS,
    POLICY_FILENAME,
    POLICY_SHA256,
    c3_clips,
    load_policy,
    merge_intervals,
    recognize,
    ttcut_rallies,
)

ROOT = Path(__file__).resolve().parents[2]
POLICY = ROOT / "resources/models" / POLICY_FILENAME
FIXTURE = ROOT / "macos/Tests/Core/Fixtures/mobilenet-v4-parity.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


def test_policy_bytes_are_frozen():
    content = POLICY.read_bytes()
    assert hashlib.sha256(content).hexdigest() == POLICY_SHA256
    # A CRLF checkout would change the bytes; .gitattributes keeps them exact.
    assert b"\r\n" not in content


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_decoder_matches_reference_exactly(case):
    policy = load_policy(POLICY)
    recognized = recognize(np.asarray(case["scores"], dtype=np.float32), case["fps"], policy)
    assert recognized["labels"].tolist() == case["labels"]
    assert recognized["segments"] == case["segments"]
    assert recognized["rallies"] == case["raw_rallies"]
    legacy = c3_clips(recognized["rallies"], case["duration"], C3_MAX_SERVE_LEAD_SECONDS)
    assert len(legacy) == len(case["c3_clips"])
    for actual, expected in zip(legacy, case["c3_clips"]):
        assert actual["start_sec"] == pytest.approx(expected["start_sec"], abs=1e-6)
    clips = c3_clips(recognized["rallies"], case["duration"])
    assert len(clips) == len(case["c5_clips"])
    for actual, expected in zip(clips, case["c5_clips"]):
        assert actual["rally_id"] == expected["rally_id"]
        assert actual["kind"] == expected["kind"]
        assert actual["start_sec"] == pytest.approx(expected["start_sec"], abs=1e-6)
        assert actual["end_sec"] == pytest.approx(expected["end_sec"], abs=1e-6)
    _, rallies = ttcut_rallies(recognized, case["duration"])
    assert len(rallies) == len(case["c5_clips"])
    for rally, expected, old in zip(rallies, case["c5_clips"], case["c3_clips"]):
        # C5 only delays serve_and_play starts by 0..1 s; ids, kinds and ends never change.
        delay = rally["default_clip_start_time_seconds"] - old["start_sec"]
        assert -1e-9 <= delay <= 1.0 + 1e-9
        assert rally["default_clip_end_time_seconds"] == pytest.approx(old["end_sec"], abs=1e-9)
        if rally["kind"] == "serve_and_play":
            lead = float(next(p for p in rally["phases"] if p["label"] == "play")["start_sec"]) - rally["start_time_seconds"]
            assert delay == pytest.approx(min(1.0, max(0.0, lead - 1.5)), abs=1e-9)
        else:
            assert delay == pytest.approx(0.0, abs=1e-12)
        assert rally["source_rally_id"] == expected["rally_id"]
        assert rally["kind"] == expected["kind"]
        assert rally["default_clip_start_time_seconds"] == pytest.approx(expected["start_sec"], abs=1e-6)
        assert rally["default_clip_end_time_seconds"] == pytest.approx(expected["end_sec"], abs=1e-6)
    exports = merge_intervals(
        [(r["default_clip_start_time_seconds"], r["default_clip_end_time_seconds"]) for r in rallies]
    )
    assert len(exports) == len(case["c5_export_intervals"])
    for (start, end), (exp_start, exp_end) in zip(exports, case["c5_export_intervals"]):
        assert start == pytest.approx(exp_start, abs=1e-6)
        assert end == pytest.approx(exp_end, abs=1e-6)
    union = lambda intervals: sum(end - start for start, end in intervals)
    assert union(exports) <= union(case["export_intervals"]) + 1e-9


def test_real_venue_slices_and_c3_v2_kinds_are_present():
    real_cases = [c for c in CASES if not c["name"].startswith("synthetic-")]
    assert len(real_cases) == 5
    kinds = {clip["kind"] for case in CASES for clip in case["c3_clips"]}
    assert kinds == {"serve_and_play", "play_only"}


def test_empty_and_all_other_inputs():
    policy = load_policy(POLICY)
    empty = recognize(np.zeros((0, 3), dtype=np.float64), 6.0, policy)
    assert empty["frame_count"] == 0 and empty["segments"] == [] and empty["rallies"] == []
    assert ttcut_rallies(empty, 10.0) == ([], [])

    all_other = recognize(np.tile([0.01, 0.01, 0.98], (30, 1)), 6.0, policy)
    assert all_other["rallies"] == []
    segs, rallies = ttcut_rallies(all_other, 5.0)
    assert len(segs) == 1 and segs[0]["label"] == "other" and rallies == []


def test_c3_filtering_thresholds_and_boundaries():
    def raw_rally(rid: int, kind: str, phases: list[tuple[str, float, float]]) -> dict:
        return {
            "rally_id": rid,
            "start_sec": phases[0][1],
            "end_sec": phases[-1][2],
            "duration_sec": phases[-1][2] - phases[0][1],
            "has_serve": any(lbl == "serve" for lbl, _, _ in phases),
            "has_play": any(lbl == "play" for lbl, _, _ in phases),
            "kind": kind,
            "touches_video_start": phases[0][1] <= 1e-7,
            "touches_video_end": False,
            "phases": [
                {
                    "label": lbl,
                    "start_frame": round(s * 6) + 1,
                    "end_frame": max(round(s * 6) + 1, round(e * 6)),
                    "start_sec": s,
                    "end_sec": e,
                    "duration_sec": e - s,
                }
                for lbl, s, e in phases
            ],
        }

    raw = [
        # Short serve_only (0.5 s) -> DROPPED under c3_v2
        raw_rally(1, "serve_only", [("serve", 1.0, 1.5)]),
        # Long serve_only (4.0 s) -> DROPPED under c3_v2
        raw_rally(2, "serve_only", [("serve", 3.0, 7.0)]),
        # serve_and_play play < 1.5 s (1.4 s) -> DROPPED
        raw_rally(3, "serve_and_play", [("serve", 10.0, 12.0), ("play", 12.0, 13.4)]),
        # serve_and_play play == 1.5 s -> KEPT, serve > 2.5 s capped at play_start - 2.5
        raw_rally(4, "serve_and_play", [("serve", 15.0, 19.0), ("play", 19.0, 20.5)]),
        # play_only play < 2.0 s (1.9 s) -> DROPPED
        raw_rally(5, "play_only", [("play", 25.0, 26.9)]),
        # play_only play == 2.0 s -> KEPT with 0.6 s fallback lead
        raw_rally(6, "play_only", [("play", 30.0, 32.0)]),
        # play_only near video start -> fallback lead clamped at 0.0
        raw_rally(7, "play_only", [("play", 0.2, 2.5)]),
        # rally near video end -> post-roll clamped at duration 40.0
        raw_rally(8, "serve_and_play", [("serve", 37.0, 38.0), ("play", 38.0, 39.9)]),
        # rally whose play is truncated below 1.5 s by video duration -> DROPPED
        raw_rally(9, "serve_and_play", [("serve", 38.0, 39.0), ("play", 39.0, 41.0)]),
    ]
    legacy = {c["rally_id"]: c for c in c3_clips(raw, 40.0, C3_MAX_SERVE_LEAD_SECONDS)}
    assert legacy[4]["start_sec"] == pytest.approx(16.5)
    clips = c3_clips(raw, 40.0)
    by_id = {c["rally_id"]: c for c in clips}
    assert set(by_id) == {4, 6, 7, 8}
    assert by_id[4]["kind"] == "serve_and_play" and by_id[4]["start_sec"] == pytest.approx(17.5) and by_id[4]["end_sec"] == pytest.approx(20.7)
    assert by_id[6]["kind"] == "play_only" and by_id[6]["start_sec"] == pytest.approx(29.4) and by_id[6]["end_sec"] == pytest.approx(32.2)
    assert by_id[7]["kind"] == "play_only" and by_id[7]["start_sec"] == pytest.approx(0.0) and by_id[7]["end_sec"] == pytest.approx(2.7)
    assert by_id[8]["kind"] == "serve_and_play" and by_id[8]["start_sec"] == pytest.approx(37.0) and by_id[8]["end_sec"] == pytest.approx(40.0)


def test_split_rally_merging_rules():
    def raw_rally(rid: int, kind: str, phases: list[tuple[str, float, float]]) -> dict:
        return {
            "rally_id": rid,
            "start_sec": phases[0][1],
            "end_sec": phases[-1][2],
            "duration_sec": phases[-1][2] - phases[0][1],
            "has_serve": any(lbl == "serve" for lbl, _, _ in phases),
            "has_play": any(lbl == "play" for lbl, _, _ in phases),
            "kind": kind,
            "touches_video_start": False,
            "touches_video_end": False,
            "phases": [
                {
                    "label": lbl,
                    "start_frame": round(s * 6) + 1,
                    "end_frame": max(round(s * 6) + 1, round(e * 6)),
                    "start_sec": s,
                    "end_sec": e,
                    "duration_sec": e - s,
                }
                for lbl, s, e in phases
            ],
        }

    raw = [
        # 1 + 2: serve_and_play (p=1.0) + 1.17s gap + play_only (p=1.0) -> MERGED & rescued (p=2.0 >= 1.5)!
        raw_rally(1, "serve_and_play", [("serve", 1.0, 2.0), ("play", 2.0, 3.0)]),
        raw_rally(2, "play_only", [("play", 4.17, 5.17)]),
        # 3 + 4: serve_and_play + 1.50s gap (exact boundary) + play_only -> MERGED!
        raw_rally(3, "serve_and_play", [("serve", 10.0, 11.0), ("play", 11.0, 13.0)]),
        raw_rally(4, "play_only", [("play", 14.5, 15.5)]),
        # 5 + 6: serve_and_play + 1.83s gap (> 1.5s) + play_only (p=1.0) -> NOT merged (6 dropped)
        raw_rally(5, "serve_and_play", [("serve", 20.0, 21.0), ("play", 21.0, 23.0)]),
        raw_rally(6, "play_only", [("play", 24.83, 25.83)]),
        # 7 + 8: serve_and_play + 0.50s gap + serve_and_play -> NOT merged (distinct consecutive points)
        raw_rally(7, "serve_and_play", [("serve", 30.0, 31.5), ("play", 31.5, 33.5)]),
        raw_rally(8, "serve_and_play", [("serve", 34.0, 35.5), ("play", 35.5, 37.5)]),
        # 9 + 10: interrupted serve_only + 0.67s gap + serve_and_play -> serve_only dropped, 10 kept clean
        raw_rally(9, "serve_only", [("serve", 40.0, 43.8)]),
        raw_rally(10, "serve_and_play", [("serve", 44.47, 45.3), ("play", 45.3, 47.5)]),
        # 11 + 12: serve_only + 0.8s gap + play_only -> merged into serve_and_play, lead capped at 2.5s before play
        raw_rally(11, "serve_only", [("serve", 50.0, 53.0)]),
        raw_rally(12, "play_only", [("play", 53.8, 55.6)]),
    ]
    clips = c3_clips(raw, 60.0)
    by_id = {c["rally_id"]: c for c in clips}
    assert [c["rally_id"] for c in clips] == [1, 3, 5, 7, 8, 10, 11]
    assert by_id[1]["start_sec"] == pytest.approx(1.0) and by_id[1]["end_sec"] == pytest.approx(5.37)
    assert by_id[1]["play_duration_sec"] == pytest.approx(2.0)
    assert by_id[3]["start_sec"] == pytest.approx(10.0) and by_id[3]["end_sec"] == pytest.approx(15.7)
    assert by_id[5]["start_sec"] == pytest.approx(20.0) and by_id[5]["end_sec"] == pytest.approx(23.2)
    assert by_id[7]["end_sec"] == pytest.approx(33.7) and by_id[8]["start_sec"] == pytest.approx(34.0)
    assert by_id[10]["start_sec"] == pytest.approx(44.47) and by_id[10]["end_sec"] == pytest.approx(47.7)
    assert by_id[11]["kind"] == "serve_and_play" and by_id[11]["start_sec"] == pytest.approx(52.3) and by_id[11]["end_sec"] == pytest.approx(55.8)


def _rally(rid: int, phases: list[tuple[str, float, float]]) -> dict:
    labels = {lbl for lbl, _, _ in phases}
    kind = "serve_and_play" if labels == {"serve", "play"} else "serve_only" if labels == {"serve"} else "play_only"
    return {
        "rally_id": rid, "start_sec": phases[0][1], "end_sec": phases[-1][2],
        "duration_sec": phases[-1][2] - phases[0][1], "has_serve": "serve" in labels,
        "has_play": "play" in labels, "kind": kind, "touches_video_start": False, "touches_video_end": False,
        "phases": [
            {"label": lbl, "start_frame": round(s * 6) + 1, "end_frame": max(round(s * 6) + 1, round(e * 6)),
             "start_sec": s, "end_sec": e, "duration_sec": e - s}
            for lbl, s, e in phases
        ],
    }


@pytest.mark.parametrize(
    ("phases", "duration", "c3", "c5"),
    [
        ([("serve", 10, 10.8), ("play", 10.8, 14)], 60, (10, 14.2), (10, 14.2)),
        ([("serve", 10, 11.5), ("play", 11.5, 13)], 60, (10, 13.2), (10, 13.2)),
        ([("serve", 10, 12), ("play", 12, 15)], 60, (10, 15.2), (10.5, 15.2)),
        ([("serve", 15, 19), ("play", 19, 20.5)], 60, (16.5, 20.7), (17.5, 20.7)),
        ([("serve", 10, 12), ("play", 12, 13.4)], 60, None, None),
        ([("play", 0.2, 2.2)], 60, (0, 2.4), (0, 2.4)),
        ([("play", 25, 26.9)], 60, None, None),
        ([("serve", 37, 38), ("play", 38, 39.9)], 40, (37, 40), (37, 40)),
        ([("serve", 38, 39), ("play", 39, 41)], 40, None, None),
        # Second play long enough on its own: T is still the first play start.
        ([("serve", 10, 13), ("play", 13, 13.6), ("play", 14, 17)], 60, (10.5, 17.2), (11.5, 17.2)),
    ],
)
def test_c5_hand_computed_boundaries(phases, duration, c3, c5):
    for lead, expected in ((C3_MAX_SERVE_LEAD_SECONDS, c3), (1.5, c5)):
        clips = c3_clips([_rally(1, phases)], duration, lead)
        _, rallies = ttcut_rallies({"rallies": [_rally(1, phases)], "segments": []}, duration, lead)
        if expected is None:
            assert clips == [] and rallies == []
            continue
        assert (clips[0]["start_sec"], clips[0]["end_sec"]) == pytest.approx(expected)
        assert (rallies[0]["default_clip_start_time_seconds"], rallies[0]["default_clip_end_time_seconds"]) == pytest.approx(expected)


def test_merge_intervals_respects_tolerance_without_bridging_positive_gaps():
    assert merge_intervals([]) == []
    # Touching within 1e-6 merges; gap > 1e-6 stays separate
    merged = merge_intervals([(10.0, 12.0), (12.0 + 5e-7, 15.0), (15.001, 18.0), (17.8, 20.0)])
    assert merged == [(10.0, 15.0), (15.001, 20.0)]


def test_tampered_policy_is_rejected(tmp_path):
    changed = tmp_path / POLICY.name
    changed.write_bytes(POLICY.read_bytes().replace(b'"switch_cost": 0.15', b'"switch_cost": 0.25'))
    with pytest.raises(ModelResourceError, match="SHA-256"):
        load_policy(changed)
    crlf = tmp_path / "crlf.json"
    crlf.write_bytes(POLICY.read_bytes().replace(b"\n", b"\r\n"))
    with pytest.raises(ModelResourceError):
        load_policy(crlf)


def test_invalid_scores_are_rejected():
    policy = load_policy(POLICY)
    with pytest.raises(ValueError):
        recognize(np.full((4, 3), 0.5), 6.0, policy)
    with pytest.raises(ValueError):
        recognize(np.array([[np.nan, 0.5, 0.5]]), 6.0, policy)
    with pytest.raises(ValueError):
        recognize(np.zeros((4, 2)), 6.0, policy)


@pytest.mark.skipif(not os.environ.get("TTCUT_V4_FIXTURES_DIR"), reason="Set TTCUT_V4_FIXTURES_DIR for full 5-venue check")
def test_full_five_venues_match_handoff_fixtures():
    fixtures_dir = Path(os.environ["TTCUT_V4_FIXTURES_DIR"])
    policy = load_policy(POLICY)
    expected_counts = {
        "joplin": 58,
        "kaiqiu-purple": 53,
        "liverpool-league": 47,
        "njttc": 78,
        "whu-elite": 87,
    }
    expected_delayed = {"joplin": 51, "kaiqiu-purple": 42, "liverpool-league": 27, "njttc": 69, "whu-elite": 48}
    total_frames = total_raw = total_clips = total_exports = total_delayed = 0
    for venue in ("joplin", "kaiqiu-purple", "liverpool-league", "njttc", "whu-elite"):
        data = json.loads((fixtures_dir / f"{venue}.json").read_text(encoding="utf-8"))
        probs = np.asarray(data["probs"], dtype=np.float64)
        rec = recognize(probs, 6.0, policy)
        assert rec["labels"].tolist() == data["labels"], venue
        assert len(rec["rallies"]) == len(data["raw"]), venue
        _, rallies = ttcut_rallies(rec, float(data["duration"]))
        assert len(rallies) == expected_counts[venue], venue
        assert all(r["kind"] != "serve_only" for r in rallies), venue
        clips = c3_clips(rec["rallies"], float(data["duration"]))
        legacy = c3_clips(rec["rallies"], float(data["duration"]), C3_MAX_SERVE_LEAD_SECONDS)
        assert len(rallies) == len(clips) == len(legacy), venue
        delayed = sum(new["start_sec"] - old["start_sec"] > 1e-9 for new, old in zip(clips, legacy))
        assert delayed == expected_delayed[venue], venue
        total_delayed += delayed
        if venue == "joplin":
            assert (legacy[0]["start_sec"], legacy[0]["end_sec"]) == pytest.approx((19.833333, 24.533333), abs=1e-6)
            assert (clips[0]["start_sec"], clips[0]["end_sec"]) == pytest.approx((20.833333, 24.533333), abs=1e-6)
        for actual, expected in zip(rallies, clips):
            assert actual["source_rally_id"] == expected["rally_id"]
            assert actual["kind"] == expected["kind"]
            assert actual["default_clip_start_time_seconds"] == pytest.approx(expected["start_sec"], abs=1e-6)
            assert actual["default_clip_end_time_seconds"] == pytest.approx(expected["end_sec"], abs=1e-6)
        exports = merge_intervals(
            [(r["default_clip_start_time_seconds"], r["default_clip_end_time_seconds"]) for r in rallies]
        )
        assert len(exports) == expected_counts[venue], venue
        total_frames += len(probs)
        total_raw += len(rec["rallies"])
        total_clips += len(rallies)
        total_exports += len(exports)
    assert (total_frames, total_raw, total_clips, total_exports, total_delayed) == (31802, 383, 323, 323, 237)
