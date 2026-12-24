"""ONNX Runtime inference for fast-mode MobileNetV4-Conv-Medium."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .errors import DirectMLFallbackRequired, InferenceError
from .onnx_models import _ort, create_session, model_sha256, native_error_detail, requested_onnx_provider

INPUT_WIDTH = 340
INPUT_HEIGHT = 255


def softmax(logits: np.ndarray) -> np.ndarray:
    """Numerically stable float32 softmax in fixed class order [serve, play, other]."""
    values = np.asarray(logits, dtype=np.float32)
    if values.ndim != 2 or values.shape[1] != 3:
        raise InferenceError(f"Unexpected MobileNetV4 logits shape: {values.shape}")
    if not np.isfinite(values).all():
        raise InferenceError("MobileNetV4 logits contain non-finite values.")
    shifted = values - values.max(axis=1, keepdims=True)
    exponent = np.exp(shifted)
    probs = exponent / exponent.sum(axis=1, keepdims=True)
    if not np.isfinite(probs).all() or not np.allclose(probs.sum(axis=1), 1.0, atol=1e-4):
        raise InferenceError("MobileNetV4 softmax probabilities are invalid.")
    return probs


@dataclass
class LoadedMobileNetV4:
    session: object
    provider: str
    model_path: Path
    model_sha256: str = "0" * 64
    runtime_version: str = "test"
    batch_size: int = 16
    fallback_reason: str = ""
    input_height: int = INPUT_HEIGHT
    input_width: int = INPUT_WIDTH

    def run(self, inputs: np.ndarray) -> np.ndarray:
        try:
            logits = self.session.run(["logits"], {"input": inputs})[0]
        except Exception as exc:
            if self.provider == "directml":
                raise DirectMLFallbackRequired(
                    f"DirectML inference failed, input_shape={tuple(inputs.shape)}. {native_error_detail(exc)}",
                ) from exc
            raise InferenceError("MobileNetV4 ONNX inference failed.") from exc
        logits_arr = np.asarray(logits, dtype=np.float32)
        if logits_arr.shape != (inputs.shape[0], 3):
            if self.provider == "directml":
                raise DirectMLFallbackRequired(
                    f"Unexpected MobileNetV4 output shape: {logits_arr.shape}",
                    retry_smaller_batch=False,
                )
            raise InferenceError(f"Unexpected MobileNetV4 output shape: {logits_arr.shape}")
        if not np.isfinite(logits_arr).all():
            if self.provider == "directml":
                raise DirectMLFallbackRequired("DirectML inference produced non-finite values.")
            raise InferenceError("MobileNetV4 ONNX inference produced non-finite values.")
        return logits_arr

    def probabilities(self, frames: list[np.ndarray]) -> np.ndarray:
        """Score a batch; a short DirectML tail is zero-padded to the fixed batch."""
        count = len(frames)
        if not count:
            return np.empty((0, 3), dtype=np.float32)
        expected = (3, self.input_height, self.input_width)
        target = self.batch_size if self.provider == "directml" and count < self.batch_size else count
        batch = np.zeros((target, 3, self.input_height, self.input_width), dtype=np.float32)
        for index, frame in enumerate(frames):
            arr = np.asarray(frame, dtype=np.float32)
            if arr.shape != expected:
                raise InferenceError(f"Unexpected MobileNetV4 input batch shape: {(count, *arr.shape)}")
            batch[index] = arr
        return softmax(self.run(batch)[:count])


def load_mobilenet_v4(
    weight_value: str | Path,
    requested_device: str,
    input_height: int = INPUT_HEIGHT,
    input_width: int = INPUT_WIDTH,
) -> LoadedMobileNetV4:
    from .directml_probe import MOBILENET_V4_CPU_BATCH, select_mobilenet_v4_configuration

    path = Path(weight_value)
    provider = requested_onnx_provider(requested_device)
    batch_size = MOBILENET_V4_CPU_BATCH
    session = None
    reason = os.environ.get("TTCUT_DIRECTML_FALLBACK_REASON", "")
    if provider == "directml":
        configuration = select_mobilenet_v4_configuration(
            path, retain_session=True, input_height=input_height, input_width=input_width,
        )
        provider, batch_size = configuration["provider"], configuration["batch_size"]
        session = configuration.get("session")
        reason = configuration["reason"] or reason
    if session is None:
        session = create_session(path, provider)
    return LoadedMobileNetV4(
        session,
        provider,
        path,
        model_sha256(path),
        _ort().__version__,
        batch_size=batch_size,
        fallback_reason=reason,
        input_height=input_height,
        input_width=input_width,
    )
