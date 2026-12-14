"""6 Hz full-frame sampling for the fast-mode MobileNetV3-Small student.

Matches the student's ``full_frame_cv2_area_height256_jpeg95_pil_rgb_imagenet_v1``
preprocessing without Pillow: FFmpeg emits an upright 6 Hz grid, OpenCV
resizes with INTER_AREA to height 256, then round-trips JPEG quality 95.
OpenCV's JPEG decode is bit-identical to the PIL decode on the validation set
(docs/fast-mode-validation.md); removing the round trip was rejected there.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Iterator

import numpy as np

from .errors import ModelResourceError, VideoError

SAMPLING_FPS = 6
INPUT_HEIGHT = 256
PREPROCESSING = "full_frame_cv2_area_height256_jpeg95_cv2_rgb_imagenet_v1"
IMAGENET_MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32).reshape(1, 1, 3)
IMAGENET_STD = np.array((0.229, 0.224, 0.225), dtype=np.float32).reshape(1, 1, 3)
# Same tone map as the macOS native reader, so both platforms score HDR alike.
HDR_TONEMAP = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
               "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=full")
WAIT_SECONDS = 10


def target_width(width: int, height: int) -> int:
    return max(1, round(width * INPUT_HEIGHT / height))


def ffmpeg_executable() -> str:
    value = os.environ.get("TTCUT_FFMPEG", "").strip()
    if not value or not Path(value).is_file():
        # Never fall back to a system FFmpeg found on PATH.
        raise ModelResourceError("The bundled FFmpeg path is not configured.")
    return value


def ffmpeg_command(ffmpeg: str, video: str | Path, width: int, height: int, hdr: bool) -> list[str]:
    filters = [f"setpts=PTS-STARTPTS,fps={SAMPLING_FPS}"]
    if hdr:
        filters.append(HDR_TONEMAP)
    # FFmpeg autorotates to the displayed orientation. The scale is a no-op
    # for ordinary input and pins the raw frame geometry the reader expects.
    filters.append(f"scale={width}:{height}:flags=area,format=bgr24")
    # Sliced zscale/swscale output depends on the thread count (HDR frames
    # differ between 2 and 4 threads), so pin one filter thread for
    # machine-independent scores; the macOS native reader does the same.
    return [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_threads", "1", "-i", str(video),
            "-map", "0:v:0", "-vf", ",".join(filters), "-fps_mode", "passthrough",
            "-an", "-sn", "-dn", "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"]


def preprocess(frame_bgr: np.ndarray, width: int) -> np.ndarray:
    import cv2
    resized = cv2.resize(frame_bgr, (width, INPUT_HEIGHT), interpolation=cv2.INTER_AREA)
    ok, encoded = cv2.imencode(".jpg", resized, [cv2.IMWRITE_JPEG_QUALITY, 95])
    if not ok:
        raise VideoError("Fast-mode JPEG encoding failed.")
    decoded = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if decoded is None or decoded.shape != (INPUT_HEIGHT, width, 3):
        raise VideoError("Fast-mode JPEG decoding failed.")
    rgb = cv2.cvtColor(decoded, cv2.COLOR_BGR2RGB)
    return ((rgb.astype(np.float32) / 255 - IMAGENET_MEAN) / IMAGENET_STD).transpose(2, 0, 1)


def sampled_frames(video: str | Path, width: int, height: int, hdr: bool) -> Iterator[np.ndarray]:
    """Yield normalized CHW float32 frames; always reaps FFmpeg, even when closed early."""
    if width <= 0 or height <= 0:
        raise VideoError("Video dimensions are invalid.")
    output_width = target_width(width, height)
    command = ffmpeg_command(ffmpeg_executable(), video, width, height, hdr)
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    with tempfile.TemporaryFile() as errors:
        try:
            process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=errors, creationflags=creationflags)
        except OSError as exc:
            raise VideoError(f"Bundled FFmpeg could not start: {exc}") from exc
        size = width * height * 3
        try:
            while True:
                parts, remaining = [], size
                while remaining:
                    part = process.stdout.read(remaining)
                    if not part:
                        break
                    parts.append(part)
                    remaining -= len(part)
                if not parts:
                    break
                if remaining:
                    raise VideoError("Truncated decoded video frame.")
                frame = np.frombuffer(b"".join(parts), dtype=np.uint8).reshape(height, width, 3)
                yield preprocess(frame, output_width)
            if process.wait() != 0:
                errors.seek(0)
                detail = errors.read().decode(errors="replace").strip()[-2000:]
                raise VideoError(f"FFmpeg could not decode the video: {detail}")
        finally:
            process.stdout.close()
            if process.poll() is None:
                process.kill()
            try:
                process.wait(timeout=WAIT_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
