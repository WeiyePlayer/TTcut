#!/usr/bin/env python3
"""Real-video gate: Core ML MobileNetSmall must reproduce the ONNX CPU rallies.

Both engines score the same Python-worker inputs (which the native reader
reproduces byte for byte), and the shared v5 decoder turns the scores into
rallies. Needs numpy, OpenCV, onnxruntime and coremltools; run on macOS:

  TTCUT_FFMPEG=.runtime/macos/bin/ffmpeg python macos/scripts/verify_mobilenet_coreml.py \
      --package macos/Resources/Models/MobileNetSmall.mlpackage --report out.json VIDEO...
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from make_mobilenet_sampling_fixtures import probe  # noqa: E402
from ttcut_worker.mobilenet_decoder import load_policy, recognize, ttcut_rallies  # noqa: E402
from ttcut_worker.mobilenet_onnx import softmax  # noqa: E402
from ttcut_worker.mobilenet_sampling import sampled_frames, target_width  # noqa: E402

BATCH = 16


def main() -> int:
    import coremltools as ct
    import onnxruntime as ort

    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, action="append", required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("videos", nargs="+", type=Path)
    args = parser.parse_args()
    policy = load_policy(ROOT / "resources/models/rally_decoder_v5_merged75v_ema_6fps.json")
    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    onnx = ort.InferenceSession(str(ROOT / "resources/models/mobilenet_small.onnx"), options,
                                providers=["CPUExecutionProvider"])
    packages = {}
    for package in args.package:
        precision = "float16" if "float16" in package.name else "float32"
        units = ct.ComputeUnit.CPU_ONLY if precision == "float32" else ct.ComputeUnit.CPU_AND_NE
        packages[package.stem] = ct.models.MLModel(str(package), compute_units=units)
    report = {"packages": [str(p) for p in args.package], "videos": []}
    for video in args.videos:
        info = probe(video)
        width = target_width(info["width"], info["height"])
        scores: dict[str, list[np.ndarray]] = {"onnx": [], **{name: [] for name in packages}}
        seconds = {name: 0.0 for name in scores}

        def flush(batch: list[np.ndarray]) -> None:
            tensor = np.stack(batch).astype(np.float32)
            started = time.perf_counter()
            scores["onnx"].append(softmax(onnx.run(["logits"], {"input": tensor})[0]))
            seconds["onnx"] += time.perf_counter() - started
            for name, model in packages.items():
                started = time.perf_counter()
                scores[name].append(softmax(model.predict({"frames": tensor})["logits"]))
                seconds[name] += time.perf_counter() - started

        batch: list[np.ndarray] = []
        for frame in sampled_frames(video, info["width"], info["height"], info["hdr"]):
            batch.append(frame)
            if len(batch) == BATCH:
                flush(batch)
                batch = []
        if batch:
            flush(batch)
        duration = len(np.concatenate(scores["onnx"])) / 6
        results = {}
        for name, chunks in scores.items():
            probabilities = np.concatenate(chunks).astype(np.float64)
            _, rallies = ttcut_rallies(recognize(probabilities, 6.0, policy), duration)
            results[name] = {"probabilities": probabilities,
                             "rallies": [[r["start_time_seconds"], r["end_time_seconds"]] for r in rallies]}
        entry = {"video": video.name, "frames": len(results["onnx"]["probabilities"]), "input_width": width,
                 "hdr": info["hdr"], "rotation": info["rotation"], "onnx_rallies": results["onnx"]["rallies"],
                 "onnx_seconds": round(seconds["onnx"], 2), "engines": {}}
        for name in packages:
            difference = np.abs(results[name]["probabilities"] - results["onnx"]["probabilities"])
            entry["engines"][name] = {
                "probability_max_abs_error": float(difference.max()),
                "probability_mean_abs_error": float(difference.mean()),
                "top1_agreement": float((results[name]["probabilities"].argmax(1)
                                         == results["onnx"]["probabilities"].argmax(1)).mean()),
                "rallies": results[name]["rallies"],
                "rallies_identical": results[name]["rallies"] == results["onnx"]["rallies"],
                "seconds": round(seconds[name], 2),
            }
        report["videos"].append(entry)
        print(json.dumps({k: v for k, v in entry.items() if k != "onnx_rallies"}), flush=True)
    report["passed"] = {name: all(v["engines"][name]["rallies_identical"] for v in report["videos"]) for name in packages}
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["passed"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
