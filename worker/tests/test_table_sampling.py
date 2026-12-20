from __future__ import annotations

import math

import cv2
import numpy as np

import shutil
import subprocess

import pytest

from ttcut_worker import tablenet_d2
from ttcut_worker.errors import VideoError


class FakeCapture:
    def __init__(
        self,
        frame_count: int,
        fps: float,
        *,
        expose_frame_count: bool = True,
        time_seek_preroll_frames: int = 0,
        time_seek_overshoot_frames: int = 0,
    ):
        self.frames = [
            np.full((3, 4, 3), frame_index, dtype=np.uint8)
            for frame_index in range(frame_count)
        ]
        self.fps = fps
        self.expose_frame_count = expose_frame_count
        self.time_seek_preroll_frames = time_seek_preroll_frames
        self.time_seek_overshoot_frames = time_seek_overshoot_frames
        self.position = 0
        self.last_read_index = -1
        self.read_indices: list[int] = []
        self.seek_operations: list[tuple[int, float]] = []
        self.released = False

    def isOpened(self):
        return True

    def release(self):
        self.released = True

    def get(self, prop):
        if prop == cv2.CAP_PROP_FPS:
            return self.fps
        if prop == cv2.CAP_PROP_FRAME_COUNT:
            return len(self.frames) if self.expose_frame_count else 0
        if prop == cv2.CAP_PROP_FRAME_WIDTH:
            return self.frames[0].shape[1]
        if prop == cv2.CAP_PROP_FRAME_HEIGHT:
            return self.frames[0].shape[0]
        if prop == cv2.CAP_PROP_POS_FRAMES:
            return self.position
        if prop == cv2.CAP_PROP_POS_MSEC:
            return max(0, self.last_read_index) / self.fps * 1000.0
        return 0

    def set(self, prop, value):
        self.seek_operations.append((prop, value))
        if prop == cv2.CAP_PROP_POS_FRAMES:
            self.position = max(0, min(len(self.frames) - 1, int(round(value))))
            return True
        if prop == cv2.CAP_PROP_POS_MSEC:
            target = math.ceil(value / 1000.0 * self.fps - 1e-9)
            self.position = max(
                0,
                min(
                    len(self.frames) - 1,
                    target - self.time_seek_preroll_frames + self.time_seek_overshoot_frames,
                ),
            )
            return True
        return False

    def read(self):
        if self.position >= len(self.frames):
            return False, None
        index = self.position
        self.position += 1
        self.last_read_index = index
        self.read_indices.append(index)
        return True, self.frames[index]


def test_d2_sample_times_are_twelve_centres_clamped_before_the_end():
    times = tablenet_d2.sample_times(12.0)
    assert times == pytest.approx([0.5 + i for i in range(12)])
    short = tablenet_d2.sample_times(0.2)
    assert len(short) == 12 and max(short) <= 0.2


def test_opencv_fallback_seeks_by_time_from_keyframe_preroll(monkeypatch):
    capture = FakeCapture(100, 10.0, expose_frame_count=False, time_seek_preroll_frames=2)
    monkeypatch.setattr(cv2, "VideoCapture", lambda _path: capture)
    monkeypatch.delenv("TTCUT_FFMPEG", raising=False)
    progress = []
    samples = tablenet_d2.decode_samples("match.mp4", 10.0, False, lambda *args: progress.append(args))
    # Each sample lands within half a frame of its 10 fps target time.
    for sample in samples:
        assert abs(int(sample["frame"][0, 0, 0]) - sample["requested_time_seconds"] * 10) <= 0.5 + 1e-9
    assert [sample["failure_reason"] for sample in samples] == [None] * 12
    assert capture.released
    assert progress[0] == ("table_sampling", 0, 12) and progress[-1] == ("table_sampling", 12, 12)


def test_opencv_fallback_retries_from_earlier_position_after_overshoot(monkeypatch):
    capture = FakeCapture(100, 10.0, expose_frame_count=False, time_seek_overshoot_frames=4)
    monkeypatch.setattr(cv2, "VideoCapture", lambda _path: capture)
    monkeypatch.delenv("TTCUT_FFMPEG", raising=False)
    samples = tablenet_d2.decode_samples("match.mp4", 10.0, False, lambda *_args: None)
    assert all(sample["frame"] is not None for sample in samples)
    assert len(capture.seek_operations) > len(samples)


def test_duplicate_and_missing_frames_never_vote(monkeypatch, tmp_path):
    ffmpeg = tmp_path / "ffmpeg"
    ffmpeg.write_text("")
    monkeypatch.setenv("TTCUT_FFMPEG", str(ffmpeg))
    frame = np.zeros((4, 6, 3), np.uint8)
    results = iter([(frame, 1.0), (frame, 1.0), None] + [(frame, float(i)) for i in range(3, 12)])
    monkeypatch.setattr(tablenet_d2, "_ffmpeg_frame", lambda *_args: next(results))
    samples = tablenet_d2.decode_samples(tmp_path / "in.mp4", 12.0, False, lambda *_args: None)
    assert [sample["failure_reason"] for sample in samples[:4]] == [None, "duplicate_pts", "missing_frame", None]
    assert samples[1]["frame"] is None and samples[2]["frame"] is None
    assert samples[1]["actual_time_seconds"] == 1.0 and samples[2]["actual_time_seconds"] is None


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs a local FFmpeg")
def test_ffmpeg_samples_report_actual_pts_in_display_orientation(tmp_path):
    video = tmp_path / "counter.mp4"
    subprocess.run([
        shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:d=4:r=25",
        "-c:v", "libx264", "-g", "50", "-pix_fmt", "yuv420p", "-metadata:s:v", "rotate=90", str(video),
    ], check=True)
    decoded = tablenet_d2._ffmpeg_frame(shutil.which("ffmpeg"), video, 1.5, False)
    assert decoded is not None
    frame, actual = decoded
    assert frame.dtype == np.uint8 and frame.shape[2] == 3
    assert frame.shape[:2] in ((320, 180), (180, 320))
    assert actual == pytest.approx(1.5, abs=0.041)
    assert tablenet_d2._ffmpeg_frame(shutil.which("ffmpeg"), video, 30.0, False) is None
    with pytest.raises(VideoError):
        tablenet_d2._ffmpeg_frame(shutil.which("ffmpeg"), tmp_path / "missing.mp4", 1.0, False)
