"""6 Hz RGB24 sampling for fast-mode MobileNetV4, in either of the two rally-model views.

``center_4x3`` matches ``ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1``
(``scan_video.py``): FFmpeg autorotates to display coordinates, resets PTS, resamples to
6 fps with ``start_time=0:round=near``, optionally applies the Hable HDR-to-SDR tone map
(matching macOS native sampling), center-crops to exact 4:3 and bicubic-scales to 340x255.
``full_frame`` keeps the whole picture: an aspect-preserving bicubic fit inside 448x252,
centred on black padding (a native 16:9 frame fills it exactly, like the experiment's direct
resize). Both output raw RGB24 that is normalized straight to ImageNet float32 CHW.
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
CENTER_4X3 = "center_4x3"
FULL_FRAME = "full_frame"
INPUT_SIZES = {CENTER_4X3: (340, 255), FULL_FRAME: (448, 252)}
INPUT_WIDTH, INPUT_HEIGHT = INPUT_SIZES[CENTER_4X3]
PREPROCESSING = "ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1"
HDR_PREPROCESSING = "ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1"
FULL_PREPROCESSING = "ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1"
FULL_HDR_PREPROCESSING = "ffmpeg_setpts_fps6_near_hable_fullfit_bicubic_448x252_pad0_imagenet_v1"
IMAGENET_MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32).reshape(1, 1, 3)
IMAGENET_STD = np.array((0.229, 0.224, 0.225), dtype=np.float32).reshape(1, 1, 3)
_IMAGENET_LUT = np.ascontiguousarray(
    (np.arange(256, dtype=np.float32)[None, :] / np.float32(255.0) - IMAGENET_MEAN.reshape(3, 1))
    / IMAGENET_STD.reshape(3, 1)
)
_IMAGENET_LUT_0, _IMAGENET_LUT_1, _IMAGENET_LUT_2 = (
    _IMAGENET_LUT[0],
    _IMAGENET_LUT[1],
    _IMAGENET_LUT[2],
)
try:
    import cv2 as _cv2
except ImportError:  # pragma: no cover - fallback when OpenCV is absent
    _cv2 = None
# Same tone map as the macOS native reader, so both platforms score HDR alike.
HDR_TONEMAP = (
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
    "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=full"
)
WAIT_SECONDS = 10


def preprocessing_id(hdr: bool, view: str = CENTER_4X3) -> str:
    if view == FULL_FRAME:
        return FULL_HDR_PREPROCESSING if hdr else FULL_PREPROCESSING
    return HDR_PREPROCESSING if hdr else PREPROCESSING


def input_size(view: str) -> tuple[int, int]:
    try:
        return INPUT_SIZES[view]
    except KeyError as exc:
        raise VideoError(f"Unknown fast-mode view: {view}") from exc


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


def view_filter(width: int, height: int, view: str = CENTER_4X3) -> str:
    """Crop/scale/pad chain shared verbatim with the macOS native reader."""
    out_w, out_h = input_size(view)
    if view == FULL_FRAME:
        return (
            f"scale={out_w}:{out_h}:force_original_aspect_ratio=decrease:flags=bicubic,"
            f"pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2:black,format=rgb24"
        )
    crop_w, crop_h, left, top = center_4x3_crop_box(width, height)
    return f"crop={crop_w}:{crop_h}:{left}:{top},scale={out_w}:{out_h}:flags=bicubic,format=rgb24"


def ffmpeg_command(
    ffmpeg: str, video: str | Path, width: int, height: int, hdr: bool, view: str = CENTER_4X3,
) -> list[str]:
    filters = [f"setpts=PTS-STARTPTS,fps=fps={SAMPLING_FPS}:start_time=0:round=near"]
    if hdr:
        filters.append(HDR_TONEMAP)
    # FFmpeg autorotates to display coordinates; place format=rgb24 after scale so
    # crop/scale pixel format matches scan_video.py and macOS libavfilter byte for byte.
    filters.append(view_filter(width, height, view))
    # Sliced zscale/swscale output depends on the thread count (HDR frames differ
    # between 2 and 4 threads), so pin one filter thread; macOS native reader matches.
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_threads", "1",
        "-i", str(video), "-map", "0:v:0", "-vf", ",".join(filters),
        "-fps_mode", "passthrough", "-an", "-sn", "-dn",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]


def preprocess(frame_rgb: np.ndarray, view: str = CENTER_4X3) -> np.ndarray:
    """Normalize a view-sized uint8 RGB24 frame directly into ImageNet CHW float32."""
    width, height = input_size(view)
    if frame_rgb.shape != (height, width, 3) or frame_rgb.dtype != np.uint8:
        raise VideoError("Fast-mode decoded frame geometry is invalid.")
    out = np.empty((3, height, width), dtype=np.float32)
    if _cv2 is not None:
        ch0, ch1, ch2 = _cv2.split(frame_rgb)
        _cv2.LUT(ch0, _IMAGENET_LUT_0, dst=out[0])
        _cv2.LUT(ch1, _IMAGENET_LUT_1, dst=out[1])
        _cv2.LUT(ch2, _IMAGENET_LUT_2, dst=out[2])
    else:
        out[0] = _IMAGENET_LUT_0[frame_rgb[:, :, 0]]
        out[1] = _IMAGENET_LUT_1[frame_rgb[:, :, 1]]
        out[2] = _IMAGENET_LUT_2[frame_rgb[:, :, 2]]
    return out


def sampled_frames(
    video: str | Path, width: int, height: int, hdr: bool, view: str = CENTER_4X3,
) -> Iterator[np.ndarray]:
    """Yield normalized CHW float32 frames; always reaps FFmpeg, even when closed early."""
    if view == CENTER_4X3:
        center_4x3_crop_box(width, height)
    out_w, out_h = input_size(view)
    command = ffmpeg_command(ffmpeg_executable(), video, width, height, hdr, view)
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    size = out_w * out_h * 3
    with tempfile.TemporaryFile() as errors:
        try:
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=errors,
                bufsize=size * 4,
                creationflags=creationflags,
            )
        except OSError as exc:
            raise VideoError(f"Bundled FFmpeg could not start: {exc}") from exc
        raw = bytearray(size)
        view_buf = memoryview(raw)
        frame_view = np.frombuffer(raw, dtype=np.uint8).reshape(out_h, out_w, 3)
        try:
            while True:
                offset = 0
                while offset < size:
                    read_count = process.stdout.readinto(view_buf[offset:])
                    if not read_count:
                        break
                    offset += read_count
                if offset == 0:
                    break
                if offset < size:
                    raise VideoError("Truncated decoded video frame.")
                yield preprocess(frame_view, view)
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
