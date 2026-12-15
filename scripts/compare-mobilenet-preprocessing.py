"""Compare fast-mode preprocessing candidates against the training reference.

Development-only (needs Pillow): the reference is the student's documented
``full_frame_cv2_area_height256_jpeg95_pil_rgb_imagenet_v1`` pipeline. Every
candidate decodes an upright 6 Hz grid with FFmpeg and runs the same exported
ONNX graph on CPU. Reported per video: probability MAE/max, frame top-1
agreement and whether the TTcut v5 rallies are identical.

Usage:
  python scripts/compare-mobilenet-preprocessing.py --ffmpeg <ffmpeg> \
      --model resources/models/mobilenet_small.onnx --output report.json VIDEO...
"""
from __future__ import annotations

import argparse
import io
import json
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))
from ttcut_worker.mobilenet_decoder import load_policy, recognize, ttcut_rallies  # noqa: E402

MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32).reshape(1, 1, 3)
STD = np.array((0.229, 0.224, 0.225), dtype=np.float32).reshape(1, 1, 3)
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
TONEMAP = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=full"


def probe(ffprobe: str, video: Path) -> dict:
    output = subprocess.run([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
                             "stream=width,height,color_transfer:stream_side_data=rotation:format=duration",
                             "-of", "json", str(video)], check=True, capture_output=True, text=True).stdout
    value = json.loads(output)
    stream = value["streams"][0]
    rotation = next((int(item.get("rotation", 0)) for item in stream.get("side_data_list", []) if "rotation" in item), 0)
    width, height = int(stream["width"]), int(stream["height"])
    if abs(rotation) % 180 == 90:
        width, height = height, width
    return {"width": width, "height": height, "hdr": stream.get("color_transfer") in HDR_TRANSFERS,
            "duration": float(value["format"]["duration"])}


def frames(ffmpeg: str, video: Path, width: int, height: int, filters: str, pixel_format: str):
    command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-i", str(video), "-map", "0:v:0",
               "-vf", filters, "-fps_mode", "passthrough", "-an", "-sn", "-dn", "-f", "rawvideo",
               "-pix_fmt", pixel_format, "pipe:1"]
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    size = width * height * 3
    try:
        while True:
            data = process.stdout.read(size)
            if not data:
                break
            if len(data) != size:
                raise RuntimeError("Truncated frame")
            yield np.frombuffer(data, dtype=np.uint8).reshape(height, width, 3)
        if process.wait() != 0:
            raise RuntimeError(process.stderr.read().decode(errors="replace"))
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def normalized(rgb: np.ndarray) -> np.ndarray:
    return ((rgb.astype(np.float32) / 255 - MEAN) / STD).transpose(2, 0, 1)


def score(session, arrays, batch: int = 32) -> np.ndarray:
    chunks, pending = [], []
    for array in arrays:
        pending.append(array)
        if len(pending) == batch:
            chunks.append(session.run(["logits"], {"input": np.stack(pending)})[0])
            pending.clear()
    if pending:
        chunks.append(session.run(["logits"], {"input": np.stack(pending)})[0])
    logits = np.concatenate(chunks).astype(np.float32)
    shifted = logits - logits.max(axis=1, keepdims=True)
    exponent = np.exp(shifted)
    return (exponent / exponent.sum(axis=1, keepdims=True)).astype(np.float64)


def candidates(ffmpeg: str, info: dict, video: Path, tonemap: bool):
    width, height = info["width"], info["height"]
    target = max(1, round(width * 256 / height))
    prefix = "setpts=PTS-STARTPTS,fps=6" + (f",{TONEMAP}" if tonemap else "")

    def full(name):
        return frames(ffmpeg, video, width, height, f"{prefix},format=bgr24", "bgr24")

    def reference_pil():
        for frame in full("reference"):
            resized = cv2.resize(frame, (target, 256), interpolation=cv2.INTER_AREA)
            ok, encoded = cv2.imencode(".jpg", resized)
            assert ok
            with Image.open(io.BytesIO(encoded.tobytes())) as image:
                yield normalized(np.array(image.convert("RGB"), dtype=np.uint8))

    def reference_cv2():
        for frame in full("reference_cv2"):
            resized = cv2.resize(frame, (target, 256), interpolation=cv2.INTER_AREA)
            ok, encoded = cv2.imencode(".jpg", resized, [cv2.IMWRITE_JPEG_QUALITY, 95])
            assert ok
            yield normalized(cv2.cvtColor(cv2.imdecode(encoded, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB))

    def candidate_a():
        for frame in full("a"):
            yield normalized(cv2.cvtColor(cv2.resize(frame, (target, 256), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB))

    def candidate_b():
        for frame in frames(ffmpeg, video, target, 256, f"{prefix},scale={target}:256:flags=area,format=rgb24", "rgb24"):
            yield normalized(frame)

    return target, {"reference_pil_jpeg95": reference_pil, "reference_cv2_jpeg95": reference_cv2,
                    "candidate_a_no_jpeg": candidate_a, "candidate_b_ffmpeg_area": candidate_b}


def rally_spans(probabilities: np.ndarray, duration: float, policy: dict) -> list[tuple[float, float]]:
    _, rallies = ttcut_rallies(recognize(probabilities, 6.0, policy), duration)
    return [(round(r["start_time_seconds"], 6), round(r["end_time_seconds"], 6)) for r in rallies]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("videos", nargs="+", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("--model", type=Path, default=ROOT / "resources/models/mobilenet_small.onnx")
    parser.add_argument("--policy", type=Path, default=ROOT / "resources/models/rally_decoder_v5_merged75v_ema_6fps.json")
    parser.add_argument("--scores", type=Path, help="Directory for reference score .npz files")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    session = ort.InferenceSession(str(args.model), sess_options=options, providers=["CPUExecutionProvider"])
    policy = load_policy(args.policy)
    report = []
    for video in args.videos:
        info = probe(args.ffprobe, video)
        for tonemap in ([False, True] if info["hdr"] else [False]):
            target, pipelines = candidates(args.ffmpeg, info, video, tonemap)
            results = {}
            for name, pipeline in pipelines.items():
                started = time.perf_counter()
                results[name] = (score(session, pipeline()), time.perf_counter() - started)
            reference, _ = results["reference_pil_jpeg95"]
            reference_rallies = rally_spans(reference, info["duration"], policy)
            if args.scores and not tonemap:
                args.scores.mkdir(parents=True, exist_ok=True)
                np.savez_compressed(args.scores / f"{video.stem}.npz", scores=reference.astype(np.float32),
                                    duration=info["duration"])
            entry = {"video": video.name, **info, "tonemap": tonemap, "target_width": target,
                     "frames": len(reference), "reference_rallies": reference_rallies, "candidates": {}}
            for name, (values, seconds) in results.items():
                count = min(len(values), len(reference))
                difference = np.abs(values[:count] - reference[:count])
                rallies = rally_spans(values, info["duration"], policy)
                entry["candidates"][name] = {
                    "frames": len(values), "seconds": round(seconds, 2),
                    "probability_mae": float(difference.mean()), "probability_max": float(difference.max()),
                    "top1_agreement": float(np.mean(values[:count].argmax(1) == reference[:count].argmax(1))),
                    "rally_count": len(rallies), "rallies_identical": rallies == reference_rallies,
                }
            report.append(entry)
            print(json.dumps(entry, ensure_ascii=False), flush=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
