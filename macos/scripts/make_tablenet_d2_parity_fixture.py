#!/usr/bin/env python3
"""Freeze TableNet D2 raw outputs and their Python decoding for the Swift parity test.

Runs the bundled ``tablenet_d2.onnx`` on a few sampled frames of a local video, stores the
raw heatmaps (rounded to float16 to keep the fixture small, stored raw-deflate, base64) plus
logits, and the Python post-processing result
(``worker/ttcut_worker/tablenet_d2.py``). ``TableNetD2Tests`` decodes the same raw outputs in
Swift and requires the points and corners to agree within 1e-3 px.

  .venv/bin/python macos/scripts/make_tablenet_d2_parity_fixture.py --video /path/to/match.mov
"""
from __future__ import annotations

import argparse
import base64
import json
import sys
import zlib
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))
from ttcut_worker import tablenet_d2 as d2  # noqa: E402

OUTPUT = ROOT / "macos/Tests/Core/Fixtures/tablenet-d2-parity.json"


def pack(values: np.ndarray) -> str:
    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)  # raw deflate: Foundation's `.zlib`
    data = compressor.compress(np.ascontiguousarray(values, dtype="<f2").tobytes()) + compressor.flush()
    return base64.b64encode(data).decode("ascii")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--video", type=Path, required=True)
    parser.add_argument("--model", type=Path, default=ROOT / "resources/models/tablenet_d2.onnx")
    parser.add_argument("--samples", type=int, nargs="+", default=[1, 6])
    args = parser.parse_args()
    import cv2

    capture = cv2.VideoCapture(str(args.video))
    duration = capture.get(cv2.CAP_PROP_FRAME_COUNT) / capture.get(cv2.CAP_PROP_FPS)
    capture.release()
    decoded = d2.decode_samples(args.video, duration, False, lambda *_: None)
    model = d2.load_model(args.model)
    frames = []
    for index in args.samples:
        frame = decoded[index]["frame"]
        height, width = frame.shape[:2]
        tensor, box = d2.preprocess(frame)
        outputs = model.run(tensor)
        # Both sides decode the same float16-rounded heatmaps.
        outputs["heatmaps"] = outputs["heatmaps"].astype(np.float16).astype(np.float32)
        prediction = d2.predict_frame(outputs, box, width, height)
        frames.append({
            "sample": index,
            "width": width,
            "height": height,
            "letterbox": box.as_dict(),
            "heatmaps": pack(outputs["heatmaps"]),
            "visibility": outputs["visibility"].reshape(-1).tolist(),
            "presence": float(outputs["presence"].reshape(-1)[0]),
            "truncation": float(outputs["truncation"].reshape(-1)[0]),
            "expected": {key: prediction[key] for key in (
                "presence", "truncation", "visibility", "corner_scores", "point_scores", "points", "corners",
                "quad_valid", "failure_reason",
            )},
        })
    OUTPUT.write_text(json.dumps({
        "source": args.video.name, "model_sha256": model.model_sha256, "frames": frames,
    }, indent=1) + "\n", encoding="utf-8")
    print(f"Wrote {OUTPUT} ({OUTPUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
