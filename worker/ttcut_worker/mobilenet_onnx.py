"""ONNX Runtime inference for the fast-mode MobileNetV3-Small student."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .errors import DirectMLFallbackRequired, InferenceError
from .onnx_models import _ort, create_session, model_sha256, native_error_detail, requested_onnx_provider

INPUT_HEIGHT = 256


def softmax(logits: np.ndarray) -> np.ndarray:
    """Numerically stable float32 softmax, as the reference Torch inference."""
    values = np.asarray(logits, dtype=np.float32)
    shifted = values - values.max(axis=1, keepdims=True)
    exponent = np.exp(shifted)
    return exponent / exponent.sum(axis=1, keepdims=True)


@dataclass
class LoadedMobileNetSmall:
    session: object
    provider: str
    model_path: Path
    model_sha256: str = "0" * 64
    runtime_version: str = "test"
    batch_size: int = 16
    fallback_reason: str = ""

    def run(self, inputs: np.ndarray) -> np.ndarray:
        try:
            logits = self.session.run(["logits"], {"input": inputs})[0]
        except Exception as exc:
            if self.provider == "directml":
                raise DirectMLFallbackRequired(
                    f"DirectML inference failed, input_shape={tuple(inputs.shape)}. {native_error_detail(exc)}",
                ) from exc
            raise InferenceError("MobileNetSmall ONNX inference failed.") from exc
        if not np.isfinite(logits).all():
            if self.provider == "directml":
                raise DirectMLFallbackRequired("DirectML inference produced non-finite values.")
            raise InferenceError("MobileNetSmall ONNX inference produced non-finite values.")
        return np.asarray(logits, dtype=np.float32)

    def probabilities(self, frames: list[np.ndarray]) -> np.ndarray:
        """Score a batch; a short DirectML tail is zero-padded to the fixed batch."""
        count = len(frames)
        batch = np.stack(frames).astype(np.float32, copy=False)
        if self.provider == "directml" and count < self.batch_size:
            padding = np.zeros((self.batch_size - count, *batch.shape[1:]), dtype=np.float32)
            batch = np.concatenate([batch, padding])
        return softmax(self.run(batch)[:count])


def load_mobilenet_small(weight_value: str | Path, requested_device: str, width: int) -> LoadedMobileNetSmall:
    from .directml_probe import MOBILENET_SMALL_CPU_BATCH, select_mobilenet_small_configuration

    path = Path(weight_value)
    provider = requested_onnx_provider(requested_device)
    batch_size = MOBILENET_SMALL_CPU_BATCH
    session = None
    reason = os.environ.get("TTCUT_DIRECTML_FALLBACK_REASON", "")
    if provider == "directml":
        configuration = select_mobilenet_small_configuration(path, width, retain_session=True)
        provider, batch_size = configuration["provider"], configuration["batch_size"]
        session = configuration.get("session")
        reason = configuration["reason"] or reason
    if session is None:
        session = create_session(path, provider)
    return LoadedMobileNetSmall(session, provider, path, model_sha256(path), _ort().__version__,
                                batch_size=batch_size, fallback_reason=reason)
