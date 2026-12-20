#!/usr/bin/env python3
"""Record the Python worker's MobileNetV4 fast-mode model inputs for macOS parity checks.

Writes per-frame SHA-256 digests of the float32 CHW tensors produced by
worker/ttcut_worker/mobilenet_sampling.py for both fast-mode views (centre 4:3 340x255 and
aspect-fit full frame 448x252). ``--synthetic`` writes the small
committed fixture; video digests stay local because the videos are not in Git:

  TTCUT_FFMPEG=.runtime/macos/bin/ffmpeg python macos/scripts/make_mobilenet_sampling_fixtures.py \
      --output /tmp/sampling.json VIDEO...
  TTCUT_NATIVE_TESTS=1 TTCUT_FAST_SAMPLING_FIXTURE=/tmp/sampling.json swift test --package-path macos \
      --filter MobileNetSamplingTests
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))
from ttcut_worker import mobilenet_sampling  # noqa: E402

SYNTHETIC = ROOT / "macos/Tests/Media/Fixtures/mobilenet-preprocessing.json"


def synthetic_frame() -> np.ndarray:
    y, x = np.mgrid[0:mobilenet_sampling.INPUT_HEIGHT, 0:mobilenet_sampling.INPUT_WIDTH]
    channels = [(x * 7 + y * 3) % 256, (x * 2 + y * 11 + 40) % 256, ((x ^ y) * 5) % 256]
    return np.stack(channels, axis=2).astype(np.uint8)


def digest(tensor: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(tensor, dtype=np.float32).tobytes()).hexdigest()


def probe(video: Path) -> dict:
    ffprobe = str(Path(os.environ["TTCUT_FFMPEG"]).with_name("ffprobe"))
    data = json.loads(subprocess.check_output([
        ffprobe, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,avg_frame_rate,duration,color_transfer:stream_side_data=rotation:format=duration",
        "-of", "json", str(video),
    ]))
    stream = data["streams"][0]
    rotation = 0
    for item in stream.get("side_data_list", []):
        if "rotation" in item:
            rotation = (-int(item["rotation"])) % 360
    width, height = int(stream["width"]), int(stream["height"])
    display = (height, width) if rotation in (90, 270) else (width, height)
    num, den = map(int, stream["avg_frame_rate"].split("/"))
    stream_dur = stream.get("duration")
    fmt_dur = data.get("format", {}).get("duration")
    duration = float(stream_dur or fmt_dur or 0.0)
    return {
        "rotation": rotation,
        "hdr": stream.get("color_transfer") in ("smpte2084", "arib-std-b67"),
        "fps": num / den if den else 30.0,
        "width": display[0],
        "height": display[1],
        "duration": duration,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--synthetic", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--views", nargs="+", default=list(mobilenet_sampling.INPUT_SIZES))
    parser.add_argument("videos", nargs="*", type=Path)
    args = parser.parse_args()
    if args.synthetic:
        frame = synthetic_frame()
        tensor = mobilenet_sampling.preprocess(frame)
        SYNTHETIC.write_text(json.dumps({
            "width": mobilenet_sampling.INPUT_WIDTH,
            "height": mobilenet_sampling.INPUT_HEIGHT,
            "sha256": digest(tensor),
            "samples": [[int(i), float(tensor.reshape(-1)[i])] for i in (0, 1, 777, 99_999, tensor.size - 1)],
        }, indent=2) + "\n", encoding="utf-8")
        print(SYNTHETIC)
    if args.videos:
        cases = []
        for video in args.videos:
            info = probe(video)
            for view in args.views:
                frames = [digest(frame) for frame in mobilenet_sampling.sampled_frames(
                    video, info["width"], info["height"], info["hdr"], view)]
                cases.append({"path": str(video.resolve()), "view": view, **info, "frames": frames})
                print(f"{video.name} {view}: {len(frames)} frames, rotation {info['rotation']}, hdr {info['hdr']}")
        args.output.write_text(json.dumps({"cases": cases}) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
