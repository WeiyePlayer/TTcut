from __future__ import annotations

import os
import hashlib
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .errors import DirectMLFallbackRequired, InferenceError, ModelResourceError

DIRECTML_BATCH_SIZES = (4, 2, 1)


def native_error_detail(error: Exception) -> str:
    if isinstance(error, UnicodeDecodeError):
        encoding = "mbcs" if os.name == "nt" else "utf-8"
        return f"Native error: {error.object.decode(encoding, errors='replace')[:4096]}"
    return f"{type(error).__name__}: {error}"


_MODEL_SHA256_CACHE: dict[tuple[str, int, int, int], str] = {}


def model_sha256(path: Path) -> str:
    resolved = path.resolve()
    info = resolved.stat()
    key = (str(resolved), info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    cached = _MODEL_SHA256_CACHE.get(key)
    if cached is not None:
        return cached
    digest = hashlib.sha256()
    with resolved.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    value = digest.hexdigest()
    _MODEL_SHA256_CACHE[key] = value
    return value


def _ort():
    try:
        import onnxruntime as ort
    except ImportError as exc:
        raise ModelResourceError("The bundled ONNX Runtime is missing.") from exc
    return ort


def session_options(provider: str, input_shape: tuple[int, int, int, int] | None = None):
    ort = _ort()
    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = False
    if provider == "directml":
        # ORT 1.24.3's DML fusion can produce an invalid two-input
        # DmlFusedGemm for the model's bias-free squeeze/excitation layers.
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
        if input_shape is not None:
            for name, value in zip(("batch", "height", "width"), (input_shape[0], *input_shape[2:])):
                # MobileNetV4 has fixed spatial dimensions (255x340) and only a "batch"
                # dynamic axis; overrides for absent dimension names are ignored by ORT.
                options.add_free_dimension_override_by_name(name, value)
    return options


def create_session(path: str | Path, provider: str, *, input_shape: tuple[int, int, int, int] | None = None):
    model = Path(path)
    if not model.is_file():
        raise ModelResourceError(f"Bundled ONNX model is missing: {model}")
    ort = _ort()
    if provider == "directml" and "DmlExecutionProvider" not in ort.get_available_providers():
        raise DirectMLFallbackRequired(
            "DirectML execution provider is unavailable.",
            retry_smaller_batch=False,
        )
    providers = ["DmlExecutionProvider"] if provider == "directml" else ["CPUExecutionProvider"]
    try:
        return ort.InferenceSession(
            str(model),
            sess_options=session_options(provider, input_shape),
            providers=providers,
            # ORT's automatic fallback prints plain text to stdout, corrupting
            # the Worker's JSONL, and can silently switch a DirectML session to
            # CPU. Disable it before initialization (not just before run) so
            # TTcut owns the batch retries and full CPU restart.
            enable_fallback=False,
        )
    except Exception as exc:
        if provider == "directml":
            raise DirectMLFallbackRequired(
                f"DirectML session initialization failed. {native_error_detail(exc)}",
                # A fixed-shape graph allocates/compiles during initialization;
                # a smaller batch may fit even when that initialization fails.
                retry_smaller_batch=input_shape is not None,
            ) from exc
        raise ModelResourceError(f"Bundled ONNX model is invalid: {model}") from exc


@dataclass
class LoadedBlurBall:
    session: object
    provider: str
    model_path: Path
    model_sha256: str = "0" * 64
    runtime_version: str = "test"
    component_version: str = "onnx-1.0.0"
    batch_size: int | None = None

    def run(self, inputs: np.ndarray) -> np.ndarray:
        try:
            logits = self.session.run(["logits"], {"input": inputs})[0]
        except Exception as exc:
            if self.provider == "directml":
                raise DirectMLFallbackRequired(
                    f"DirectML inference failed, input_shape={tuple(inputs.shape)}. {native_error_detail(exc)}",
                ) from exc
            raise InferenceError("BlurBall ONNX inference failed.") from exc
        if not np.isfinite(logits).all():
            if self.provider == "directml":
                raise DirectMLFallbackRequired("DirectML inference produced non-finite values.")
            raise InferenceError("BlurBall ONNX inference produced non-finite values.")
        return np.asarray(logits, dtype=np.float32)


def requested_onnx_provider(requested_device: str) -> str:
    if os.environ.get("TTCUT_FORCE_ONNX_CPU") == "1" or requested_device == "cpu":
        return "cpu"
    if requested_device in {"auto", "directml"}:
        return "directml"
    # CUDA is retained only for the explicit local TrackNet development path.
    return "cpu"


def load_blurball(weight_value: str | Path, requested_device: str, dimensions: tuple[int, int] = (512, 288)) -> LoadedBlurBall:
    path = Path(weight_value)
    provider = requested_onnx_provider(requested_device)
    batch_size = None
    session = None
    if provider == "directml":
        from .directml_probe import select_configuration
        configuration = select_configuration(path, *dimensions, retain_session=True)
        provider, batch_size = configuration["provider"], configuration["batch_size"]
        session = configuration.get("session")
        if configuration["reason"]:
            os.environ["TTCUT_DIRECTML_FALLBACK_REASON"] = configuration["reason"]
    if session is None:
        session = create_session(path, provider)
    return LoadedBlurBall(session, provider, path, model_sha256(path), _ort().__version__, batch_size=batch_size)
