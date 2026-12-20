#!/usr/bin/env python3
"""Generate Balanced Viterbi + C3/C5 parity fixtures from the frozen handoff reference.

Expected values come from the frozen reference implementation
(``v4_student.temporal_decoder`` + ``rally_detection.decoder`` + ``c3_policy``),
never from TTcut's ports. Writes a compact committed fixture containing real
slices from all five validation venues (covering serve_and_play, serve_only, and
play_only) plus deterministic edge cases. C3 (2.5 s serve lead) is kept as the historical
comparison; C5 (1.5 s, the shipping ``c5_v1`` policy) is computed independently here.

  python macos/scripts/make_mobilenet_parity_fixtures.py \
      --reference /path/to/TTcut-ep08-C3/reference \
      --fixtures /path/to/TTcut-ep08-C3/fixtures
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
POLICY = ROOT / "resources/models/rally_decoder_v5_balanced_viterbi_dual1250_6fps.json"
OUTPUT = ROOT / "macos/Tests/Core/Fixtures/mobilenet-v4-parity.json"
FPS = 6.0


def merge_split_rallies(raw_rallies: list[dict], max_gap_sec: float = 1.5) -> list[dict]:
    merged: list[dict] = []
    for r in raw_rallies:
        copy = {**r, "phases": [dict(p) for p in r["phases"]]}
        if (
            max_gap_sec > 0.0
            and merged
            and copy["kind"] == "play_only"
            and -1e-9 <= float(copy["start_sec"]) - float(merged[-1]["end_sec"]) <= max_gap_sec + 1e-9
        ):
            prev = merged[-1]
            prev["end_sec"] = float(copy["end_sec"])
            prev["duration_sec"] = float(prev["end_sec"]) - float(prev["start_sec"])
            prev["phases"].extend(copy["phases"])
            prev["has_play"] = True
            prev["kind"] = "serve_and_play" if prev["has_serve"] else "play_only"
            prev["touches_video_end"] = bool(copy["touches_video_end"])
            continue
        merged.append(copy)
    return merged


def reference_clips(
    raw_rallies: list[dict], duration_sec: float, max_serve_lead: float,
) -> tuple[list[dict], list[list[float]]]:
    duration = float(duration_sec)
    in_bounds = [r for r in raw_rallies if float(r["start_sec"]) < duration]
    clips: list[dict] = []
    for r in merge_split_rallies(in_bounds, max_gap_sec=1.5):
        start = max(0.0, float(r["start_sec"]))
        end = min(duration, float(r["end_sec"]))
        if end <= start:
            continue
        kind = r["kind"]
        if kind == "serve_only":
            continue
        play_phases = [
            p for p in r["phases"]
            if p["label"] == "play" and min(end, float(p["end_sec"])) > max(start, float(p["start_sec"]))
        ]
        play_dur = sum(
            min(end, float(p["end_sec"])) - max(start, float(p["start_sec"]))
            for p in play_phases
        )
        if kind == "serve_and_play":
            if not play_phases or play_dur + 1e-9 < 1.5:
                continue
            clip_start = max(start, max(start, float(play_phases[0]["start_sec"])) - max_serve_lead)
        elif kind == "play_only":
            if play_dur + 1e-9 < 2.0:
                continue
            clip_start = max(0.0, start - 0.6)
        else:
            raise ValueError(kind)
        clip_end = min(duration, end + 0.2)
        clips.append({
            "rally_id": int(r["rally_id"]),
            "kind": kind,
            "start_sec": clip_start,
            "end_sec": clip_end,
            "play_duration_sec": play_dur,
        })
    intervals = sorted((c["start_sec"], c["end_sec"]) for c in clips)
    merged: list[list[float]] = []
    for s, e in intervals:
        if merged and s <= merged[-1][1] + 1e-6:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return clips, merged


def synthetic_cases() -> list[tuple[str, np.ndarray, float]]:
    rng = np.random.default_rng(20261217)

    def blocks(pattern: list[tuple[int, int]], noise: float) -> np.ndarray:
        rows = []
        for label, length in pattern:
            for _ in range(length):
                logits = rng.normal(0, noise, 3)
                logits[label] += 4.0
                value = np.exp(logits - logits.max())
                rows.append(value / value.sum())
        return np.asarray(rows, dtype=np.float32)

    return [
        # All OTHER
        ("synthetic-all-other", blocks([(2, 48)], 0.3), 48 / FPS),
        # Short serve_only (0.5 s) + long serve_only (3.5 s)
        ("synthetic-serve-only-short-and-long", blocks([(2, 12), (0, 6), (2, 18), (0, 24), (2, 12)], 0.2), 72 / FPS),
        # serve_and_play around 1.5 s threshold: <1.5 (drop, NOT serve_only), =1.5 (keep), >1.5 (keep)
        ("synthetic-serve-and-play-thresholds",
         blocks([(2, 12), (0, 12), (1, 8), (2, 18), (0, 12), (1, 9), (2, 18), (0, 24), (1, 15), (2, 12)], 0.15),
         140 / FPS),
        # play_only around 2.0 s threshold: <2.0 (drop), =2.0 (keep), >2.0 (keep)
        ("synthetic-play-only-thresholds",
         blocks([(2, 12), (1, 11), (2, 18), (1, 12), (2, 18), (1, 18), (2, 12)], 0.15),
         101 / FPS),
        # Video start & end truncation + consecutive rallies with overlapping roll merge
        ("synthetic-boundaries-and-overlap",
         blocks([(1, 18), (2, 3), (0, 6), (1, 15), (0, 12), (1, 12)], 0.15),
         66 / FPS - 0.1),
        # Split rally bridging (<= 1.5 s into play_only merges; > 1.5 s and serve_and_play do NOT)
        ("synthetic-split-rally-merge",
         blocks([
             (2, 12), (0, 6), (1, 6), (2, 7), (1, 8),  # 1.17s gap -> merges (1.0+1.33=2.33s >= 1.5s)
             (2, 18), (0, 12), (1, 12), (2, 11), (1, 15),  # 1.83s gap > 1.5s -> stays separate
             (2, 12), (0, 12), (1, 12), (2, 4), (0, 12), (1, 12),  # 0.67s gap into serve_and_play -> stays separate
             (2, 12),
         ], 0.15),
         173 / FPS),
        # Single frame & uniform probabilities
        ("synthetic-single-frame", blocks([(1, 1)], 0.1), 1 / FPS),
        ("synthetic-uniform", np.full((24, 3), 1 / 3, dtype=np.float32), 24 / FPS),
    ]


def select_venue_slices(fixtures_dir: Path) -> list[tuple[str, np.ndarray, float]]:
    """Extract compact real venue windows covering serve_and_play, serve_only, and play_only."""
    selected: list[tuple[str, np.ndarray, float]] = []
    for venue in ("joplin", "kaiqiu-purple", "liverpool-league", "njttc", "whu-elite"):
        data = json.loads((fixtures_dir / f"{venue}.json").read_text(encoding="utf-8"))
        probs = np.asarray(data["probs"], dtype=np.float32)
        clips = data["clips"]
        # Pick one window containing serve_only or play_only if present, else the first 300 frames.
        special = [c for c in clips if c["kind"] in ("serve_only", "play_only")]
        if special:
            center = int(round(special[0]["start_sec"] * FPS))
            lo = max(0, center - 150)
            hi = min(len(probs), lo + 360)
        else:
            lo, hi = 0, min(len(probs), 360)
        chunk = probs[lo:hi]
        selected.append((f"{venue}-slice-{lo}-{hi}", chunk, len(chunk) / FPS))
    return selected


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(args.reference.resolve()))
    from rally_detection.decoder import assemble_rallies, segments  # type: ignore[import-not-found]
    from v4_student.temporal_decoder import ViterbiConfig, decode_viterbi, validate_probs  # type: ignore[import-not-found]

    policy = json.loads(POLICY.read_text(encoding="utf-8"))
    dec = policy["decoder"]
    cfg = ViterbiConfig(
        serve_bias=float(dec["serve_bias"]),
        serve_multiplier=float(dec["serve_multiplier"]),
        temperature=float(dec["temperature"]),
        switch_cost=float(dec["switch_cost"]),
        transition_cost=tuple(tuple(float(v) for v in row) for row in dec["transition_cost"]),
        min_duration_sec=tuple(float(v) for v in dec["min_duration_sec"]),
        serve_context_bias=float(dec["serve_context_bias"]),
        context_lookback_sec=float(dec["context_lookback_sec"]),
        context_play_prob=float(dec["context_play_prob"]),
        context_play_dur_sec=float(dec["context_play_dur_sec"]),
        context_min_serve_prob=float(dec["context_min_serve_prob"]),
        smooth_method=str(dec["smooth_method"]),
        smooth_window_sec=float(dec["smooth_window_sec"]),
        causal_smooth=bool(dec["causal_smooth"]),
        post_lookback=None,
    )

    cases = []
    for name, scores, duration in select_venue_slices(args.fixtures) + synthetic_cases():
        probs64 = validate_probs(scores.astype(np.float64))
        labels, _ = decode_viterbi(probs64, FPS, cfg)
        segs = segments(labels, FPS, probs64)
        raw = assemble_rallies(segs, len(labels) / FPS)
        clips, exports = reference_clips(raw, duration, 2.5)
        c5_clips, c5_exports = reference_clips(raw, duration, 1.5)
        cases.append({
            "name": name,
            "fps": FPS,
            "duration": duration,
            "scores": [[float(v) for v in row] for row in scores],
            "labels": [int(v) for v in labels.tolist()],
            "segments": segs,
            "raw_rallies": raw,
            "c3_clips": clips,
            "export_intervals": exports,
            "c5_clips": c5_clips,
            "c5_export_intervals": c5_exports,
        })
    OUTPUT.write_text(json.dumps({"policy": POLICY.name, "cases": cases}, separators=(",", ":")) + "\n", encoding="utf-8")
    kinds = {}
    for c in cases:
        for clip in c["c3_clips"]:
            kinds[clip["kind"]] = kinds.get(clip["kind"], 0) + 1
    print(f"{len(cases)} cases, {sum(len(c['raw_rallies']) for c in cases)} raw, "
          f"{sum(len(c['c3_clips']) for c in cases)} C3 clips {kinds} -> {OUTPUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
