from __future__ import annotations

import math
import gc
import queue
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

import numpy as np

from .onnx_models import DIRECTML_BATCH_SIZES, LoadedBlurBall, create_session
from .analysis_intervals import interval_index_for_time
from .errors import DirectMLFallbackRequired, InferenceError, VideoError
from .roi import AnalysisRoi, DEFAULT_ROI_MODEL_SCALE, model_dimensions
from .types import TrajectoryPoint
from .video import FramePacket, StreamingVideoReader, VideoInfo


BLURBALL_INPUT_WIDTH = 512
BLURBALL_INPUT_HEIGHT = 288
BLURBALL_CONFIDENCE_THRESHOLD = 0.7
BLURBALL_STEP = 3
BLURBALL_MAX_DISPLACEMENT_PIXELS = 100.0
BLURBALL_BATCH_SIZE = DIRECTML_BATCH_SIZES[0]
BLURBALL_CPU_BATCH_SIZE = 4
# Probe short inputs down to one window before starting full-video analysis.
BLURBALL_DIRECTML_BATCH_SIZES = DIRECTML_BATCH_SIZES
_MEAN = np.asarray([0.485, 0.456, 0.406], dtype=np.float32)[:, None, None]
_STD = np.asarray([0.229, 0.224, 0.225], dtype=np.float32)[:, None, None]
_NORMALIZE_LUT = np.ascontiguousarray(
    (np.arange(256, dtype=np.float32)[None, :] / np.float32(255.0) - _MEAN.reshape(3, 1))
    / _STD.reshape(3, 1)
)
_NORMALIZE_LUT_0, _NORMALIZE_LUT_1, _NORMALIZE_LUT_2 = (
    _NORMALIZE_LUT[0],
    _NORMALIZE_LUT[1],
    _NORMALIZE_LUT[2],
)


def blurball_model_dimensions(roi: AnalysisRoi | None, width: int, height: int) -> tuple[int, int]:
    dimensions = model_dimensions(roi, width, height)
    # Shallow, distant tables can otherwise reach the model at about 300x112,
    # erasing the ball before inference. Preserve more source detail for these
    # small crops without changing confidence thresholds or normal-sized ROIs.
    if roi is not None and dimensions[0] < BLURBALL_INPUT_WIDTH and dimensions[1] < BLURBALL_INPUT_HEIGHT / 2:
        return model_dimensions(roi, width, height, scale=DEFAULT_ROI_MODEL_SCALE * 2)
    return dimensions


@dataclass(frozen=True)
class BlurBallPredictionStats:
    detected_frames: int
    missing_frames: int
    inference_seconds: float
    average_inference_fps: float
    predictor_seconds: float
    average_predictor_fps: float
    model_width: int = BLURBALL_INPUT_WIDTH
    model_height: int = BLURBALL_INPUT_HEIGHT
    confidence_threshold: float = BLURBALL_CONFIDENCE_THRESHOLD
    step: int = BLURBALL_STEP
    maximum_displacement_pixels: float = BLURBALL_MAX_DISPLACEMENT_PIXELS
    peak_cuda_memory_bytes: int = 0


@dataclass(frozen=True)
class _PreparedWindow:
    input: np.ndarray
    packets: tuple[FramePacket, ...]


class _OnlineTracker:
    def __init__(self, maximum_displacement_pixels: float):
        self.maximum_displacement_pixels = maximum_displacement_pixels
        self.previous: tuple[float, float] | None = None

    def update(self, detections: Sequence[tuple[float, float, float]]) -> tuple[float, float, float] | None:
        candidates = detections
        if self.previous is not None:
            previous_x, previous_y = self.previous
            candidates = tuple(
                detection for detection in detections
                if math.hypot(detection[0] - previous_x, detection[1] - previous_y)
                < self.maximum_displacement_pixels
            )
        if not candidates:
            self.previous = None
            return None
        selected = max(candidates, key=lambda detection: detection[2])
        self.previous = selected[0], selected[1]
        return selected


def _affine_transforms(
    width: int,
    height: int,
    input_width: int = BLURBALL_INPUT_WIDTH,
    input_height: int = BLURBALL_INPUT_HEIGHT,
) -> tuple[np.ndarray, np.ndarray]:
    import cv2

    center = np.asarray([width / 2.0, height / 2.0], dtype=np.float32)
    scale = float(max(width, height))
    source_direction = np.asarray([0.0, scale * -0.5], dtype=np.float32)
    destination_center = np.asarray(
        [input_width * 0.5, input_height * 0.5],
        dtype=np.float32,
    )
    destination_direction = np.asarray([0.0, input_width * -0.5], dtype=np.float32)

    def third(first: np.ndarray, second: np.ndarray) -> np.ndarray:
        direction = first - second
        return second + np.asarray([-direction[1], direction[0]], dtype=np.float32)

    source = np.stack([center, center + source_direction, third(center, center + source_direction)])
    destination = np.stack([
        destination_center,
        destination_center + destination_direction,
        third(destination_center, destination_center + destination_direction),
    ])
    return (
        cv2.getAffineTransform(source.astype(np.float32), destination.astype(np.float32)),
        cv2.getAffineTransform(destination.astype(np.float32), source.astype(np.float32)),
    )


def _prepare_frame_into(
    frame: np.ndarray,
    transform: np.ndarray,
    input_width: int,
    input_height: int,
    out: np.ndarray,
    warp_buffer: np.ndarray | None = None,
) -> None:
    import cv2

    if warp_buffer is not None:
        cv2.warpAffine(
            frame,
            transform,
            (input_width, input_height),
            dst=warp_buffer,
            flags=cv2.INTER_LINEAR,
        )
        warped = warp_buffer
    else:
        warped = cv2.warpAffine(
            frame,
            transform,
            (input_width, input_height),
            flags=cv2.INTER_LINEAR,
        )
    ch0, ch1, ch2 = cv2.split(warped)
    cv2.LUT(ch0, _NORMALIZE_LUT_0, dst=out[0])
    cv2.LUT(ch1, _NORMALIZE_LUT_1, dst=out[1])
    cv2.LUT(ch2, _NORMALIZE_LUT_2, dst=out[2])


def _prepare_frame(
    frame: np.ndarray,
    transform: np.ndarray,
    input_width: int,
    input_height: int,
) -> np.ndarray:
    out = np.empty((3, input_height, input_width), dtype=np.float32)
    _prepare_frame_into(frame, transform, input_width, input_height, out)
    return out


def _decode_heatmap(
    heatmap: np.ndarray,
    model_to_roi: np.ndarray,
    origin_x: int,
    origin_y: int,
    confidence_threshold: float = BLURBALL_CONFIDENCE_THRESHOLD,
) -> tuple[tuple[float, float, float], ...]:
    import cv2

    if heatmap.ndim != 2 or not heatmap.size or not np.isfinite(heatmap).all():
        raise InferenceError("BlurBall produced an invalid detection heatmap.")
    if float(np.max(heatmap)) <= confidence_threshold:
        return ()
    mask = np.greater(heatmap, confidence_threshold).astype(np.uint8)
    label_count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    detections: list[tuple[float, float, float]] = []
    m00, m01, m02 = float(model_to_roi[0, 0]), float(model_to_roi[0, 1]), float(model_to_roi[0, 2])
    m10, m11, m12 = float(model_to_roi[1, 0]), float(model_to_roi[1, 1]), float(model_to_roi[1, 2])
    for label in range(1, label_count):
        left = int(stats[label, cv2.CC_STAT_LEFT])
        top = int(stats[label, cv2.CC_STAT_TOP])
        width = int(stats[label, cv2.CC_STAT_WIDTH])
        height = int(stats[label, cv2.CC_STAT_HEIGHT])
        sub_labels = labels[top:top + height, left:left + width]
        ys, xs = np.where(sub_labels == label)
        if not len(xs):
            continue
        weights = heatmap[top:top + height, left:left + width][ys, xs]
        weight_sum = float(np.sum(weights))
        if not math.isfinite(weight_sum) or weight_sum <= 0:
            continue
        model_x = float(np.sum((xs + left) * weights) / weight_sum)
        model_y = float(np.sum((ys + top) * weights) / weight_sum)
        local_x = m00 * model_x + m01 * model_y + m02
        local_y = m10 * model_x + m11 * model_y + m12
        if math.isfinite(local_x) and math.isfinite(local_y):
            detections.append((float(local_x + origin_x), float(local_y + origin_y), weight_sum))
    return tuple(detections)


class BlurBallPredictor:
    def __init__(
        self,
        loaded: LoadedBlurBall,
        batch_size: int | None = None,
        confidence_threshold: float = BLURBALL_CONFIDENCE_THRESHOLD,
    ):
        if loaded.provider not in {"cpu", "directml"}:
            raise ValueError("BlurBall inference requires CPU or DirectML.")
        if batch_size is None:
            batch_size = loaded.batch_size or (BLURBALL_CPU_BATCH_SIZE if loaded.provider == "cpu" else BLURBALL_BATCH_SIZE)
        if batch_size <= 0:
            raise ValueError("BlurBall inference requires a positive batch size.")
        if not math.isfinite(confidence_threshold) or not 0 <= confidence_threshold <= 1:
            raise ValueError("BlurBall confidence threshold must be between 0 and 1.")
        self.loaded = loaded
        self.batch_size = batch_size
        self.confidence_threshold = confidence_threshold
        print(
            f"BlurBall inference runtime: provider={loaded.provider}, batch_size={batch_size}, "
            "precision=float32, "
            f"confidence_threshold={confidence_threshold}.",
            file=sys.stderr, flush=True,
        )

    def _infer_heatmaps(self, inputs: np.ndarray) -> np.ndarray:
        if self.loaded.provider != "directml":
            logits = self.loaded.run(np.ascontiguousarray(inputs, dtype=np.float32))
            return 1.0 / (1.0 + np.exp(-logits))
        outputs = []
        offset = 0
        reduced = False
        while offset < len(inputs):
            chunk = inputs[offset:offset + self.batch_size]
            count = len(chunk)
            if count < self.batch_size:
                chunk = np.concatenate([
                    chunk,
                    np.zeros((self.batch_size - count, *inputs.shape[1:]), dtype=np.float32),
                ])
            try:
                if self.loaded.session is None:
                    self.loaded.session = create_session(
                        self.loaded.model_path, "directml",
                        input_shape=(self.batch_size, *inputs.shape[1:]),
                    )
                outputs.append(self.loaded.run(np.ascontiguousarray(chunk, dtype=np.float32))[:count])
                offset += count
                continue
            except DirectMLFallbackRequired as error:
                smaller = [batch for batch in DIRECTML_BATCH_SIZES if batch < self.batch_size]
                if not error.retry_smaller_batch or not smaller:
                    raise
                print(
                    f"DirectML batch {self.batch_size} failed; retrying pending windows on GPU "
                    f"with batch={smaller[0]}. {error}", file=sys.stderr, flush=True,
                )
                self.batch_size = self.loaded.batch_size = smaller[0]
                reduced = True
            # Leave the except block before releasing the failed session so
            # its traceback no longer holds native GPU allocations alive.
            self.loaded.session = None
            gc.collect()
        if reduced:
            from .directml_probe import remember_configuration
            remember_configuration(self.loaded.model_path, inputs.shape[3], inputs.shape[2], self.batch_size)
            print(f"DirectML recovered on GPU: batch={self.batch_size}.", file=sys.stderr, flush=True)
        logits = np.concatenate(outputs, axis=0)
        return 1.0 / (1.0 + np.exp(-logits))

    @staticmethod
    def _fill_window(
        packets: list[FramePacket],
        transform: np.ndarray,
        roi: AnalysisRoi | None,
        input_width: int,
        input_height: int,
        out: np.ndarray,
        warp_buffer: np.ndarray | None = None,
    ) -> tuple[FramePacket, ...]:
        if not packets or len(packets) > BLURBALL_STEP:
            raise ValueError("BlurBall windows contain one to three frames.")
        for slot, packet in enumerate(packets):
            frame = packet.frame_bgr
            if roi is not None:
                frame = frame[roi.y0:roi.y1, roi.x0:roi.x1]
            _prepare_frame_into(
                frame,
                transform,
                input_width,
                input_height,
                out[slot * 3:(slot + 1) * 3],
                warp_buffer=warp_buffer,
            )
        last_slot = len(packets) - 1
        for slot in range(len(packets), BLURBALL_STEP):
            out[slot * 3:(slot + 1) * 3] = out[last_slot * 3:(last_slot + 1) * 3]
        return tuple(packets)

    @staticmethod
    def _window(
        packets: list[FramePacket],
        transform: np.ndarray,
        roi: AnalysisRoi | None,
        input_width: int,
        input_height: int,
    ) -> _PreparedWindow:
        buf = np.empty((BLURBALL_STEP * 3, input_height, input_width), dtype=np.float32)
        filled = BlurBallPredictor._fill_window(packets, transform, roi, input_width, input_height, buf)
        return _PreparedWindow(buf, filled)

    def predict(
        self,
        video_path: str | Path,
        progress_callback=None,
        analysis_roi: AnalysisRoi | None = None,
    ) -> tuple[list[TrajectoryPoint], VideoInfo, BlurBallPredictionStats]:
        started = time.perf_counter()
        reader = StreamingVideoReader(video_path)
        if analysis_roi is not None and (
            analysis_roi.source_width != reader.info.width
            or analysis_roi.source_height != reader.info.height
        ):
            raise VideoError("The BlurBall analysis ROI dimensions do not match the video.")
        roi_width = analysis_roi.width if analysis_roi is not None else reader.info.width
        roi_height = analysis_roi.height if analysis_roi is not None else reader.info.height
        if roi_width <= 0 or roi_height <= 0:
            raise VideoError("The BlurBall analysis ROI is empty.")
        input_width, input_height = blurball_model_dimensions(
            analysis_roi,
            reader.info.width,
            reader.info.height,
        )
        source_to_model, model_to_roi = _affine_transforms(
            roi_width,
            roi_height,
            input_width,
            input_height,
        )
        origin_x = analysis_roi.x0 if analysis_roi is not None else 0
        origin_y = analysis_roi.y0 if analysis_roi is not None else 0
        total = reader.info.metadata_frame_count or 0
        if progress_callback:
            progress_callback(0, total)
        tracker = _OnlineTracker(BLURBALL_MAX_DISPLACEMENT_PIXELS)
        points: list[TrajectoryPoint] = []
        inference_seconds = 0.0
        batch_queue: queue.Queue[tuple[str, object]] = queue.Queue(maxsize=2)
        stop_event = threading.Event()

        def _put(item: tuple[str, object]) -> bool:
            while not stop_event.is_set():
                try:
                    batch_queue.put(item, timeout=0.05)
                    return True
                except queue.Full:
                    continue
            return False

        def _produce() -> None:
            try:
                target_batch = self.batch_size
                warp_buffer = np.empty((input_height, input_width, 3), dtype=np.uint8)
                batch_inputs = np.empty((target_batch, BLURBALL_STEP * 3, input_height, input_width), dtype=np.float32)
                batch_packets: list[tuple[FramePacket, ...]] = []
                packets: list[FramePacket] = []
                for packet in reader:
                    if stop_event.is_set():
                        return
                    packets.append(packet)
                    if len(packets) == BLURBALL_STEP:
                        batch_packets.append(self._fill_window(
                            packets,
                            source_to_model,
                            analysis_roi,
                            input_width,
                            input_height,
                            batch_inputs[len(batch_packets)],
                            warp_buffer=warp_buffer,
                        ))
                        packets = []
                        if len(batch_packets) == target_batch:
                            if not _put(("batch", (batch_inputs, batch_packets))):
                                return
                            target_batch = self.batch_size
                            batch_inputs = np.empty(
                                (target_batch, BLURBALL_STEP * 3, input_height, input_width), dtype=np.float32,
                            )
                            batch_packets = []
                if packets and not stop_event.is_set():
                    batch_packets.append(self._fill_window(
                        packets,
                        source_to_model,
                        analysis_roi,
                        input_width,
                        input_height,
                        batch_inputs[len(batch_packets)],
                        warp_buffer=warp_buffer,
                    ))
                if batch_packets and not stop_event.is_set():
                    if not _put(("batch", (batch_inputs[:len(batch_packets)], batch_packets))):
                        return
                _put(("done", reader.final_info()))
            except BaseException as exc:
                _put(("error", exc))

        producer = threading.Thread(target=_produce, name="ttcut-blurball-reader", daemon=True)
        producer.start()
        info: VideoInfo | None = None
        try:
            while True:
                kind, payload = batch_queue.get()
                if kind == "done":
                    info = payload  # type: ignore[assignment]
                    break
                if kind == "error":
                    raise payload  # type: ignore[misc]
                inputs, batch_packets = payload  # type: ignore[misc]
                inference_started = time.perf_counter()
                heatmaps = self._infer_heatmaps(inputs)
                inference_seconds += time.perf_counter() - inference_started
                for window_index, window_packets in enumerate(batch_packets):
                    for output_index, packet in enumerate(window_packets):
                        detections = _decode_heatmap(
                            heatmaps[window_index, output_index],
                            model_to_roi,
                            origin_x,
                            origin_y,
                            self.confidence_threshold,
                        )
                        selected = tracker.update(detections)
                        if selected is None:
                            points.append(TrajectoryPoint(
                                packet.index, packet.time, 0, 0, 0, "missing", 0.0, packet.time_source,
                            ))
                        else:
                            x, y, score = selected
                            points.append(TrajectoryPoint(
                                packet.index, packet.time, 1, int(round(x)), int(round(y)),
                                "blurball", float(score), packet.time_source,
                            ).normalized(reader.info.width, reader.info.height))
                if progress_callback:
                    progress_callback(len(points), total)
        finally:
            stop_event.set()
            while True:
                try:
                    batch_queue.get_nowait()
                except queue.Empty:
                    break
            producer.join()
        if info is None:
            info = reader.final_info()
        if len(points) != info.decoded_frame_count:
            raise VideoError("BlurBall result count does not match decoded frame count.")
        if progress_callback:
            progress_callback(len(points), len(points))
        elapsed = time.perf_counter() - started
        detected = sum(point.visibility for point in points)
        print(
            f"BlurBall analysis timing: provider={self.loaded.provider}, frames={len(points)}, "
            f"inference_seconds={inference_seconds:.3f}, predictor_seconds={elapsed:.3f}, "
            f"average_predictor_fps={len(points) / elapsed if elapsed else 0.0:.3f}.",
            file=sys.stderr, flush=True,
        )
        return points, info, BlurBallPredictionStats(
            detected_frames=detected,
            missing_frames=len(points) - detected,
            inference_seconds=inference_seconds,
            average_inference_fps=len(points) / inference_seconds if inference_seconds else 0.0,
            predictor_seconds=elapsed,
            average_predictor_fps=len(points) / elapsed if elapsed else 0.0,
            model_width=input_width,
            model_height=input_height,
            confidence_threshold=self.confidence_threshold,
            peak_cuda_memory_bytes=0,
        )

    def predict_intervals(
        self,
        video_path: str | Path,
        intervals: Sequence[tuple[float, float]],
        progress_callback=None,
        analysis_roi: AnalysisRoi | None = None,
        confidence_threshold: float | None = None,
    ) -> tuple[list[TrajectoryPoint], VideoInfo, BlurBallPredictionStats]:
        """Predict one center-frame result per source frame inside disjoint intervals."""
        threshold = self.confidence_threshold if confidence_threshold is None else confidence_threshold
        if not math.isfinite(threshold) or not 0 <= threshold <= 1:
            raise ValueError("BlurBall confidence threshold must be between 0 and 1.")
        normalized_intervals = tuple((float(start), float(end)) for start, end in intervals)
        if any(
            not math.isfinite(start)
            or not math.isfinite(end)
            or start < 0
            or end < start
            or (index and start <= normalized_intervals[index - 1][1])
            for index, (start, end) in enumerate(normalized_intervals)
        ):
            raise ValueError("BlurBall refinement intervals must be sorted and disjoint.")
        if not normalized_intervals:
            raise ValueError("BlurBall refinement requires at least one interval.")

        started = time.perf_counter()
        reader = StreamingVideoReader(video_path)
        if analysis_roi is not None and (
            analysis_roi.source_width != reader.info.width
            or analysis_roi.source_height != reader.info.height
        ):
            raise VideoError("The BlurBall analysis ROI dimensions do not match the video.")
        roi_width = analysis_roi.width if analysis_roi is not None else reader.info.width
        roi_height = analysis_roi.height if analysis_roi is not None else reader.info.height
        if roi_width <= 0 or roi_height <= 0:
            raise VideoError("The BlurBall analysis ROI is empty.")
        input_width, input_height = blurball_model_dimensions(
            analysis_roi,
            reader.info.width,
            reader.info.height,
        )
        source_to_model, model_to_roi = _affine_transforms(
            roi_width,
            roi_height,
            input_width,
            input_height,
        )
        origin_x = analysis_roi.x0 if analysis_roi is not None else 0
        origin_y = analysis_roi.y0 if analysis_roi is not None else 0
        total = reader.info.metadata_frame_count or 0
        if progress_callback:
            progress_callback(0, total)
        tracker = _OnlineTracker(BLURBALL_MAX_DISPLACEMENT_PIXELS)
        current_interval: int | None = None
        points: list[TrajectoryPoint] = []
        windows: list[_PreparedWindow] = []
        centers: list[FramePacket] = []
        inference_seconds = 0.0

        def run_batch() -> None:
            nonlocal inference_seconds
            if not windows:
                return
            inputs = np.stack([window.input for window in windows])
            inference_started = time.perf_counter()
            heatmaps = self._infer_heatmaps(inputs)
            inference_seconds += time.perf_counter() - inference_started
            for window_index, center in enumerate(centers):
                detections = _decode_heatmap(
                    heatmaps[window_index, 1],
                    model_to_roi,
                    origin_x,
                    origin_y,
                    threshold,
                )
                selected = tracker.update(detections)
                if selected is None:
                    points.append(TrajectoryPoint(
                        center.index, center.time, 0, 0, 0, "missing", 0.0, center.time_source,
                    ))
                else:
                    x, y, score = selected
                    points.append(TrajectoryPoint(
                        center.index, center.time, 1, int(round(x)), int(round(y)),
                        "blurball", float(score), center.time_source,
                    ).normalized(reader.info.width, reader.info.height))
            windows.clear()
            centers.clear()

        def enqueue(window_packets: list[FramePacket], center: FramePacket) -> None:
            nonlocal current_interval, tracker
            interval_index = interval_index_for_time(normalized_intervals, center.time)
            if interval_index is None:
                run_batch()
                current_interval = None
            else:
                if interval_index != current_interval:
                    run_batch()
                    tracker = _OnlineTracker(BLURBALL_MAX_DISPLACEMENT_PIXELS)
                    current_interval = interval_index
                windows.append(self._window(
                    window_packets,
                    source_to_model,
                    analysis_roi,
                    input_width,
                    input_height,
                ))
                centers.append(center)
                if len(windows) == self.batch_size:
                    run_batch()
            if progress_callback:
                progress_callback(center.index + 1, total)

        first: FramePacket | None = None
        older: FramePacket | None = None
        previous: FramePacket | None = None
        for packet in reader:
            if first is None:
                first = packet
                continue
            if previous is None:
                enqueue([first, first, packet], first)
                older = first
                previous = packet
                continue
            if older is None:
                raise VideoError("BlurBall refinement lost rolling frame context.")
            enqueue([older, previous, packet], previous)
            older = previous
            previous = packet
        if first is not None:
            if previous is None:
                enqueue([first, first, first], first)
            else:
                if older is None:
                    raise VideoError("BlurBall refinement lost trailing frame context.")
                enqueue([older, previous, previous], previous)
        run_batch()
        info = reader.final_info()
        if progress_callback:
            progress_callback(total or info.decoded_frame_count or 0, total or info.decoded_frame_count or 0)
        elapsed = time.perf_counter() - started
        detected = sum(point.visibility for point in points)
        return points, info, BlurBallPredictionStats(
            detected_frames=detected,
            missing_frames=len(points) - detected,
            inference_seconds=inference_seconds,
            average_inference_fps=len(points) / inference_seconds if inference_seconds else 0.0,
            predictor_seconds=elapsed,
            average_predictor_fps=len(points) / elapsed if elapsed else 0.0,
            model_width=input_width,
            model_height=input_height,
            confidence_threshold=threshold,
            step=1,
            peak_cuda_memory_bytes=0,
        )
