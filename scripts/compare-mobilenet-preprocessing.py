"""Compare MobileNetV4 preprocessing candidates (including HDR tone mapping) on ONNX CPU.

Compares TTcut's production ``mobilenet_sampling`` pipeline against the training
reference ``scan_video.py`` filter chain (without tone map) on SDR and HDR videos.

Usage:
  python scripts/compare-mobilenet-preprocessing.py --ffmpeg <ffmpeg> \
      --model resources/models/mobilenetv4_dual1250_4x3_fp32.onnx --output report.json VIDEO...
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))
from ttcut_worker.mobilenet_decoder import (  # noqa: E402
    POLICY_FILENAME,
    load_policy,
    recognize,
    ttcut_rallies,
)
from ttcut_worker.mobilenet_onnx import softmax  # noqa: E402
from ttcut_worker.mobilenet_sampling import (  # noqa: E402
    INPUT_HEIGHT,
    INPUT_WIDTH,
    ffmpeg_command,
    preprocess,
)

HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}


def probe(ffprobe: str, video: Path) -> dict:
    output = subprocess.run(
        [
            ffprobe, "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,duration,color_transfer:stream_side_data=rotation:format=duration",
            "-of", "json", str(video),
        ],
        check=True, capture_output=True, text=True,
    ).stdout
    value = json.loads(output)
    stream = value["streams"][0]
    rotation = next((int(item.get("rotation", 0)) for item in stream.get("side_data_list", []) if "rotation" in item), 0)
    width, height = int(stream["width"]), int(stream["height"])
    if abs(rotation) % 180 == 90:
        width, height = height, width
    duration = float(stream.get("duration") or value["format"]["duration"])
    return {
        "width": width,
        "height": height,
        "hdr": stream.get("color_transfer") in HDR_TRANSFERS,
        "duration": duration,
    }


def decode_frames(ffmpeg: str, video: Path, width: int, height: int, hdr: bool):
    command = ffmpeg_command(ffmpeg, video, width, height, hdr)
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    size = INPUT_WIDTH * INPUT_HEIGHT * 3
    try:
        while True:
            data = process.stdout.read(size)
            if not data:
                break
            if len(data) != size:
                raise RuntimeError("Truncated frame")
            yield preprocess(np.frombuffer(data, dtype=np.uint8).reshape(INPUT_HEIGHT, INPUT_WIDTH, 3))
        if process.wait() != 0:
            raise RuntimeError(process.stderr.read().decode(errors="replace"))
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def score(session, arrays, batch: int = 16) -> np.ndarray:
    chunks, pending = [], []
    for array in arrays:
        pending.append(array)
        if len(pending) == batch:
            chunks.append(softmax(session.run(["logits"], {"input": np.stack(pending)})[0]))
            pending.clear()
    if pending:
        chunks.append(softmax(session.run(["logits"], {"input": np.stack(pending)})[0]))
    return np.concatenate(chunks).astype(np.float64)


def clip_spans(probabilities: np.ndarray, duration: float, policy: dict) -> list[tuple[str, float, float]]:
    _, rallies = ttcut_rallies(recognize(probabilities, 6.0, policy), duration)
    return [
        (r["kind"], round(r["default_clip_start_time_seconds"], 6), round(r["default_clip_end_time_seconds"], 6))
        for r in rallies
    ]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("videos", nargs="+", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("--model", type=Path, default=ROOT / "resources/models/mobilenetv4_dual1250_4x3_fp32.onnx")
    parser.add_argument("--policy", type=Path, default=ROOT / "resources/models" / POLICY_FILENAME)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = False
    session = ort.InferenceSession(str(args.model), sess_options=options, providers=["CPUExecutionProvider"])
    policy = load_policy(args.policy)
    report = []
    for video in args.videos:
        info = probe(args.ffprobe, video)
        started = time.perf_counter()
        ref = score(session, decode_frames(args.ffmpeg, video, info["width"], info["height"], False))
        ref_sec = time.perf_counter() - started
        ref_clips = clip_spans(ref, info["duration"], policy)
        entry = {
            "video": video.name, **info, "frames": len(ref), "reference_seconds": round(ref_sec, 2),
            "reference_clips": ref_clips,
        }
        if info["hdr"]:
            started = time.perf_counter()
            tm = score(session, decode_frames(args.ffmpeg, video, info["width"], info["height"], True))
            tm_sec = time.perf_counter() - started
            diff = np.abs(tm - ref)
            tm_clips = clip_spans(tm, info["duration"], policy)
            entry["hdr_tonemap"] = {
                "seconds": round(tm_sec, 2),
                "probability_mae": float(diff.mean()),
                "probability_max": float(diff.max()),
                "top1_agreement": float(np.mean(tm.argmax(1) == ref.argmax(1))),
                "clips": tm_clips,
                "clips_identical": tm_clips == ref_clips,
            }
        report.append(entry)
        print(json.dumps(entry, ensure_ascii=False), flush=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
