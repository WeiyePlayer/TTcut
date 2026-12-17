"""6 Hz center-4:3 340x255 RGB24 sampling for fast-mode MobileNetV4.

Matches the reference ``ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1``
pipeline (``scan_video.py``): FFmpeg autorotates to display coordinates, resets PTS,
resamples to 6 fps with ``start_time=0:round=near``, optionally applies the Hable
HDR-to-SDR tone map (matching macOS native sampling), center-crops to exact 4:3,
bicubic-scales to 340x255, and outputs raw RGB24 directly to ImageNet float32 CHW.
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
INPUT_WIDTH = 340
INPUT_HEIGHT = 255
PREPROCESSING = "ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1"
HDR_PREPROCESSING = "ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1"
IMAGENET_MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32).reshape(1, 1, 3)
IMAGENET_STD = np.array((0.229, 0.224, 0.225), dtype=np.float32).reshape(1, 1, 3)
# Same tone map as the macOS native reader, so both platforms score HDR alike.
HDR_TONEMAP = (
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
    "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=full"
)
WAIT_SECONDS = 10


def preprocessing_id(hdr: bool) -> str:
    return HDR_PREPROCESSING if hdr else PREPROCESSING


def center_4x3_crop_box(width: int, height: int) -> tuple[int, int, int, int]:
    """Return ``(crop_w, crop_h, left, top)`` for the largest exact 4:3 center box."""
    if width <= 0 or height <= 0:
        raise VideoError("Video dimensions are invalid.")
    unit = min(width // 4, height // 3)
    if unit <= 0:
        raise VideoError("Video dimensions are too small for 4:3 center crop.")
    crop_w = 4 * unit
    crop_h = 3 * unit
    left = (width - crop_w) // 2
    top = (height - crop_h) // 2
    return crop_w, crop_h, left, top


def ffmpeg_executable() -> str:
    value = os.environ.get("TTCUT_FFMPEG", "").strip()
    if not value or not Path(value).is_file():
        # Never fall back to a system FFmpeg found on PATH.
        raise ModelResourceError("The bundled FFmpeg path is not configured.")
    return value


def ffmpeg_command(ffmpeg: str, video: str | Path, width: int, height: int, hdr: bool) -> list[str]:
    crop_w, crop_h, left, top = center_4x3_crop_box(width, height)
    filters = [f"setpts=PTS-STARTPTS,fps=fps={SAMPLING_FPS}:start_time=0:round=near"]
    if hdr:
        filters.append(HDR_TONEMAP)
    # FFmpeg autorotates to display coordinates; place format=rgb24 after scale so
    # crop/scale pixel format matches scan_video.py and macOS libavfilter byte for byte.
    filters.append(
        f"crop={crop_w}:{crop_h}:{left}:{top},scale={INPUT_WIDTH}:{INPUT_HEIGHT}:flags=bicubic,format=rgb24"
    )
    # Sliced zscale/swscale output depends on the thread count (HDR frames differ
    # between 2 and 4 threads), so pin one filter thread; macOS native reader matches.
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_threads", "1",
        "-i", str(video), "-map", "0:v:0", "-vf", ",".join(filters),
        "-fps_mode", "passthrough", "-an", "-sn", "-dn",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]


def preprocess(frame_rgb: np.ndarray) -> np.ndarray:
    """Normalize a 340x255 uint8 RGB24 frame directly into ImageNet CHW float32."""
    if frame_rgb.shape != (INPUT_HEIGHT, INPUT_WIDTH, 3) or frame_rgb.dtype != np.uint8:
        raise VideoError("Fast-mode decoded frame geometry is invalid.")
    return ((frame_rgb.astype(np.float32) / np.float32(255.0) - IMAGENET_MEAN) / IMAGENET_STD).transpose(2, 0, 1)


def sampled_frames(video: str | Path, width: int, height: int, hdr: bool) -> Iterator[np.ndarray]:
    """Yield normalized CHW float32 frames; always reaps FFmpeg, even when closed early."""
    center_4x3_crop_box(width, height)
    command = ffmpeg_command(ffmpeg_executable(), video, width, height, hdr)
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    with tempfile.TemporaryFile() as errors:
        try:
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=errors,
                creationflags=creationflags,
            )
        except OSError as exc:
            raise VideoError(f"Bundled FFmpeg could not start: {exc}") from exc
        size = INPUT_WIDTH * INPUT_HEIGHT * 3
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
                frame = np.frombuffer(b"".join(parts), dtype=np.uint8).reshape(INPUT_HEIGHT, INPUT_WIDTH, 3)
                yield preprocess(frame)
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
