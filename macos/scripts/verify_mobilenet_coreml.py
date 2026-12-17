#!/usr/bin/env python3
"""Real-video gate: Core ML MobileNetV4 vs ONNX CPU FP32 through Balanced Viterbi + C3.

Both engines score identical Python-worker inputs (which TTNative reproduces byte
for byte), and the shared Balanced Viterbi + C3 decoder turns scores into rallies
and export intervals. Run on macOS with numpy, onnxruntime, and coremltools:

  TTCUT_FFMPEG=.runtime/macos/bin/ffmpeg python macos/scripts/verify_mobilenet_coreml.py \
      --package macos/Resources/Models/MobileNetV4_ep08_fp16.mlpackage --report out.json VIDEO...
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
from ttcut_worker.mobilenet_decoder import (  # noqa: E402
    POLICY_FILENAME,
    load_policy,
    merge_intervals,
    recognize,
    ttcut_rallies,
)
from ttcut_worker.mobilenet_onnx import INPUT_HEIGHT, INPUT_WIDTH, softmax  # noqa: E402
from ttcut_worker.mobilenet_sampling import sampled_frames  # noqa: E402

BATCH = 16


def main() -> int:
    import coremltools as ct
    import onnxruntime as ort

    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, action="append", required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("videos", nargs="+", type=Path)
    args = parser.parse_args()

    policy = load_policy(ROOT / "resources/models" / POLICY_FILENAME)
    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = False
    onnx_session = ort.InferenceSession(
        str(ROOT / "resources/models/mobilenetv4_v2_ep08_fp32.onnx"),
        options,
        providers=["CPUExecutionProvider"],
    )
    packages = {}
    for package in args.package:
        precision = "float32" if "fp32" in package.name.lower() or "float32" in package.name.lower() else "float16"
        units = ct.ComputeUnit.CPU_ONLY if precision == "float32" else ct.ComputeUnit.CPU_AND_NE
        packages[package.stem] = ct.models.MLModel(str(package), compute_units=units)

    report = {"packages": [str(p) for p in args.package], "videos": []}
    for video in args.videos:
        info = probe(video)
        scores: dict[str, list[np.ndarray]] = {"onnx": [], **{name: [] for name in packages}}
        seconds = {name: 0.0 for name in scores}

        def flush(batch: list[np.ndarray]) -> None:
            tensor = np.stack(batch).astype(np.float32)
            started = time.perf_counter()
            scores["onnx"].append(softmax(onnx_session.run(["logits"], {"input": tensor})[0]))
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
        duration = info["duration"] or len(np.concatenate(scores["onnx"])) / 6.0
        results = {}
        for name, chunks in scores.items():
            probabilities = np.concatenate(chunks).astype(np.float64)
            recognized = recognize(probabilities, 6.0, policy)
            _, rallies = ttcut_rallies(recognized, duration)
            exports = merge_intervals(
                [(r["default_clip_start_time_seconds"], r["default_clip_end_time_seconds"]) for r in rallies]
            )
            results[name] = {
                "probabilities": probabilities,
                "labels": recognized["labels"],
                "clips": [
                    [r["kind"], round(r["default_clip_start_time_seconds"], 6), round(r["default_clip_end_time_seconds"], 6)]
                    for r in rallies
                ],
                "exports": [[round(s, 6), round(e, 6)] for s, e in exports],
            }
        entry = {
            "video": video.name,
            "frames": len(results["onnx"]["probabilities"]),
            "input_width": INPUT_WIDTH,
            "input_height": INPUT_HEIGHT,
            "hdr": info["hdr"],
            "rotation": info["rotation"],
            "onnx_clip_count": len(results["onnx"]["clips"]),
            "onnx_seconds": round(seconds["onnx"], 2),
            "engines": {},
        }
        for name in packages:
            difference = np.abs(results[name]["probabilities"] - results["onnx"]["probabilities"])
            entry["engines"][name] = {
                "probability_max_abs_error": float(difference.max()),
                "probability_mean_abs_error": float(difference.mean()),
                "top1_agreement": float((results[name]["probabilities"].argmax(1)
                                         == results["onnx"]["probabilities"].argmax(1)).mean()),
                "label_mismatches": int(np.sum(results[name]["labels"] != results["onnx"]["labels"])),
                "clip_count": len(results[name]["clips"]),
                "clips_identical": results[name]["clips"] == results["onnx"]["clips"],
                "exports_identical": results[name]["exports"] == results["onnx"]["exports"],
                "seconds": round(seconds[name], 2),
            }
        report["videos"].append(entry)
        print(json.dumps(entry), flush=True)
    report["passed"] = {name: all(v["engines"][name]["clips_identical"] for v in report["videos"]) for name in packages}
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["passed"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
