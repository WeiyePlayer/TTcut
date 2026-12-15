#!/usr/bin/env python3
"""Generate v5 rally-decoder parity fixtures from the source repository itself.

Expected values come from the unchanged reference
``rally_detection.pipeline.recognize`` and ``ttcut_small.mobilenet_small.
convert_result`` of the MobileNet-V3-Small repository, never from TTcut's
ports. Inputs are float32 score sequences (real 6 Hz video scores saved by
scripts/compare-mobilenet-preprocessing.py, plus deterministic edge cases).

  python macos/scripts/make_mobilenet_parity_fixtures.py \
      --reference /path/to/MobileNet-V3-Small --scores /path/to/scores
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
POLICY = ROOT / "resources/models/rally_decoder_v5_merged75v_ema_6fps.json"
OUTPUT = ROOT / "macos/Tests/Core/Fixtures/mobilenet-v5-parity.json"
FPS = 6.0


def synthetic_cases() -> list[tuple[str, np.ndarray, float]]:
    rng = np.random.default_rng(20261214)

    def blocks(pattern: list[tuple[int, int]], noise: float) -> np.ndarray:
        rows = []
        for label, length in pattern:
            for _ in range(length):
                logits = rng.normal(0, noise, 3)
                logits[label] += 2.5
                value = np.exp(logits - logits.max())
                rows.append(value / value.sum())
        return np.asarray(rows, dtype=np.float32)

    exchange = [(2, 20), (0, 18), (1, 30), (2, 25), (0, 8), (1, 6), (0, 5), (1, 40), (2, 12), (1, 15), (2, 30)]
    cases = [
        ("synthetic-exchanges", blocks(exchange, 1.2), sum(n for _, n in exchange) / FPS - 0.05),
        ("synthetic-noisy", blocks(exchange * 2, 2.4), sum(n for _, n in exchange) * 2 / FPS),
        ("synthetic-starts-in-play", blocks([(1, 40), (2, 10), (0, 12), (1, 18)], 0.8), 80 / FPS),
        ("synthetic-all-other", blocks([(2, 50)], 0.5), 50 / FPS),
        ("synthetic-single-frame", blocks([(1, 1)], 0.1), 1 / FPS),
        ("synthetic-uniform", np.full((24, 3), 1 / 3, dtype=np.float32), 24 / FPS),
    ]
    return cases


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--scores", type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(args.reference.resolve()))
    from rally_detection.pipeline import recognize  # type: ignore[import-not-found]
    from rally_detection.scores import Scores  # type: ignore[import-not-found]
    from ttcut_small.mobilenet_small import convert_result  # type: ignore[import-not-found]

    model = json.loads(POLICY.read_text(encoding="utf-8"))
    inputs = [(path.stem, *(lambda saved: (saved["scores"].astype(np.float32), float(saved["duration"])))(np.load(path)))
              for path in sorted(args.scores.glob("*.npz"))]
    cases = []
    for name, scores, duration in inputs + synthetic_cases():
        recognized = recognize(Scores(scores, FPS, {"preprocessing": model["preprocessing"]}), model)
        converted = convert_result(recognized, {"duration_seconds": duration}, "cpu")
        cases.append({
            "name": name, "fps": FPS, "duration": duration,
            "scores": [[float(v) for v in row] for row in scores],
            "segments": recognized["segments"], "rallies": recognized["rallies"],
            "ttcut_segments": converted["segments"], "ttcut_rallies": converted["rallies"],
        })
    OUTPUT.write_text(json.dumps({"policy": POLICY.name, "cases": cases}, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{len(cases)} cases, {sum(len(c['rallies']) for c in cases)} reference rallies, "
          f"{sum(len(c['ttcut_rallies']) for c in cases)} retained -> {OUTPUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
