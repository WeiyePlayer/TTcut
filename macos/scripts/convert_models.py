#!/usr/bin/env python3
"""Convert BlurBall and the dual-view fast-mode models to FP16 CPU/NE, TableNet D2 to FP32 CPU.

Every conversion is screened against the PyTorch reference on fixed inputs; the report lands in
macos/output/verification/<name>-conversion.json.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import sys
from pathlib import Path
import time
import numpy as np
import torch
import coremltools as ct

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))
from ttcut_worker.blurball_model import create_blurball
sys.path.insert(0, str(ROOT / "scripts"))
from mobilenet_v4_model import DUAL_CHECKPOINT_SHA256, load_dual_student
from tablenet_d2_model import CHECKPOINT_SHA256 as TABLENET_D2_SHA256, OUTPUT_NAMES as D2_OUTPUTS, load_tablenet_d2

torch.set_num_threads(4)
torch.manual_seed(42)
np.random.seed(42)

class BallOutput(torch.nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model
    def forward(self, tensor):
        return self.model(tensor)[0].sigmoid()

def convert(name: str, verify_only: bool):
    is_ball = name == "BlurBall"
    if not is_ball:
        raise ValueError(name)
    weights = ROOT / "resources/models/blurball_best.pt"
    model = create_blurball()
    checkpoint = torch.load(weights, map_location="cpu", weights_only=True)
    model.load_state_dict(checkpoint["model_state_dict"], strict=True)
    model = BallOutput(model).eval()
    shape = (1, 9, 160, 280)
    example = torch.rand(shape, dtype=torch.float32)
    destination = ROOT / "macos/Resources/Models"
    destination.mkdir(parents=True, exist_ok=True)
    package = destination / f"{name}.mlpackage"
    units = ct.ComputeUnit.CPU_AND_NE
    precision = "float16"
    if not verify_only:
        print(f"Tracing {name} {shape}", flush=True)
        with torch.inference_mode():
            traced = torch.jit.trace(model, example, check_trace=False)
        input_shape = (1, 9, ct.RangeDim(8, 360, 160), ct.RangeDim(8, 640, 280)) if is_ball else shape
        print(f"Converting {name}", flush=True)
        converted = ct.convert(
            traced,
            inputs=[ct.TensorType(name="frames", shape=input_shape, dtype=np.float32)],
            outputs=[ct.TensorType(name="heatmaps", dtype=np.float32)],
            convert_to="mlprogram", minimum_deployment_target=ct.target.macOS15,
            compute_precision=ct.precision.FLOAT16 if is_ball else ct.precision.FLOAT32, compute_units=units,
        )
        converted.short_description = f"TTcut {name}, immutable Windows-reference weights, {precision}"
        converted.user_defined_metadata["checkpoint_sha256"] = hashlib.sha256(weights.read_bytes()).hexdigest()
        converted.user_defined_metadata["compute_precision"] = precision
        converted.save(str(package))
    else:
        converted = ct.models.MLModel(str(package), compute_units=units)
        if is_ball and converted.user_defined_metadata.get("compute_precision") != precision:
            raise RuntimeError("Reconvert BlurBall without --verify-only to replace the old precision profile")
    shapes = [(1, 9, 160, 280), (1, 9, 192, 336), (1, 9, 288, 512)] if is_ball else [shape]
    report = {"model": name, "checkpoint_sha256": hashlib.sha256(weights.read_bytes()).hexdigest(),
              "torch": torch.__version__, "coremltools": ct.__version__, "precision": precision, "compute_units": str(units), "comparisons": []}
    # FP16 intentionally differs from FP32. This tensor screening does not prove
    # trajectory/rally equivalence; real-video acceptance is recorded separately.
    atol, rtol = (5e-3, 1e-2) if is_ball else (1e-4, 1e-3)
    report["tolerance"] = {"atol": atol, "rtol": rtol}
    for case_shape in shapes:
        inputs = np.random.default_rng(42).uniform(-1, 1, case_shape).astype(np.float32)
        started = time.monotonic()
        with torch.inference_mode():
            expected = model(torch.from_numpy(inputs)).numpy()
        result = converted.predict({"frames": inputs})["heatmaps"]
        if result.shape != expected.shape:
            raise RuntimeError(f"{name} output shape mismatch: {result.shape} != {expected.shape}")
        difference = np.abs(expected - result)
        allowed = atol + rtol * np.abs(expected)
        case = {"shape": case_shape, "max_abs_error": float(difference.max()),
                "mean_abs_error": float(difference.mean()), "violations": int(np.sum(difference > allowed)),
                "seconds": time.monotonic() - started}
        report["comparisons"].append(case)
        print(json.dumps(case), flush=True)
        if not np.isfinite(result).all() or case["violations"]:
            report["passed"] = False
            break
    else:
        report["passed"] = True
    report_path = ROOT / "macos/output/verification"
    report_path.mkdir(parents=True, exist_ok=True)
    (report_path / f"{name}-conversion.json").write_text(json.dumps(report, indent=2) + "\n")
    if not report["passed"]:
        raise RuntimeError(f"{name} numerical comparison failed; inspect report")
    print(f"Verified {name}", flush=True)

def save_report(report: dict, name: str) -> None:
    report_path = ROOT / "macos/output/verification"
    report_path.mkdir(parents=True, exist_ok=True)
    (report_path / f"{name}-conversion.json").write_text(json.dumps(report, indent=2) + "\n")
    if not report["passed"]:
        raise RuntimeError(f"{name} numerical comparison failed; inspect report")
    print(f"Verified {name}", flush=True)


# view -> (Core ML name, input height, input width); both views come from one Step 1250 checkpoint.
DUAL_VIEWS = {"center_4x3": ("MobileNetV4Dual4x3", 255, 340), "full_frame": ("MobileNetV4DualFull", 252, 448)}


def convert_dual(view: str, verify_only: bool, precision: str):
    """Fast mode: Step 1250 EMA (serve, play, other) logits at one fixed view size.

    FP16 on CPU/Neural Engine is the shipping profile, as for the previous single-view model.
    """
    name, height, width = DUAL_VIEWS[view]
    weights = ROOT / "resources/models/mobilenetv4_dual1250_selected.pt"
    model = load_dual_student(weights)
    destination = ROOT / "macos/Resources/Models"
    destination.mkdir(parents=True, exist_ok=True)
    package = destination / (f"{name}.mlpackage" if precision == "float16" else f"{name}-{precision}.mlpackage")
    units = ct.ComputeUnit.CPU_AND_NE if precision == "float16" else ct.ComputeUnit.CPU_ONLY
    if not verify_only:
        example = torch.rand((1, 3, height, width), dtype=torch.float32)
        with torch.inference_mode():
            traced = torch.jit.trace(model, example, check_trace=False)
        converted = ct.convert(
            traced,
            inputs=[ct.TensorType(name="frames", dtype=np.float32,
                                  shape=(ct.RangeDim(1, 32, 16), 3, height, width))],
            outputs=[ct.TensorType(name="logits", dtype=np.float32)],
            convert_to="mlprogram", minimum_deployment_target=ct.target.macOS15,
            compute_precision=ct.precision.FLOAT16 if precision == "float16" else ct.precision.FLOAT32,
            compute_units=units,
        )
        converted.short_description = (
            f"TTcut fast-mode MobileNetV4-Conv-Medium dual-view Step 1250 EMA, {view} {width}x{height} "
            f"(serve, play, other logits), {precision}")
        converted.user_defined_metadata["checkpoint_sha256"] = DUAL_CHECKPOINT_SHA256
        converted.user_defined_metadata["view"] = view
        converted.user_defined_metadata["compute_precision"] = precision
        converted.save(str(package))
    else:
        converted = ct.models.MLModel(str(package), compute_units=units)
    metadata = converted.user_defined_metadata
    if metadata.get("checkpoint_sha256") != DUAL_CHECKPOINT_SHA256 or metadata.get("view") != view:
        raise RuntimeError(f"{name} package is bound to a different checkpoint or view")
    report = {"model": package.stem, "view": view, "checkpoint_sha256": DUAL_CHECKPOINT_SHA256,
              "torch": torch.__version__, "coremltools": ct.__version__, "precision": precision,
              "compute_units": str(units), "comparisons": []}
    limit = 1e-4 if precision == "float32" else 2e-2
    report["probability_max_abs_limit"] = limit
    softmax = lambda v: np.exp(v - v.max(1, keepdims=True)) / np.exp(v - v.max(1, keepdims=True)).sum(1, keepdims=True)  # noqa: E731
    for batch in (1, 4, 7, 16, 32):
        inputs = np.random.default_rng(42).uniform(-2, 2, (batch, 3, height, width)).astype(np.float32)
        with torch.inference_mode():
            expected = model(torch.from_numpy(inputs)).numpy()
        result = converted.predict({"frames": inputs})["logits"]
        difference = np.abs(softmax(expected) - softmax(result))
        case = {"shape": [batch, 3, height, width], "logit_max_abs_error": float(np.abs(expected - result).max()),
                "probability_max_abs_error": float(difference.max()),
                "top1_equal": bool((expected.argmax(1) == result.argmax(1)).all())}
        report["comparisons"].append(case)
        print(json.dumps(case), flush=True)
        if result.shape != expected.shape or not np.isfinite(result).all() or case["probability_max_abs_error"] > limit:
            report["passed"] = False
            break
    else:
        report["passed"] = True
    save_report(report, package.stem)


class D2Outputs(torch.nn.Module):
    """Raw D2 head outputs in ``OUTPUT_NAMES`` order; post-processing stays in Swift."""

    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, tensor):
        return self.model(tensor)


def convert_tablenet_d2(verify_only: bool):
    """TableNet D2 (frozen_D2_v1): FP32 on CPU only, like the Windows ONNX CPU reference."""
    weights = ROOT / "resources/models/tablenet_d2_best_crop.pt"
    model = D2Outputs(load_tablenet_d2(weights)).eval()
    package = ROOT / "macos/Resources/Models/TableNetD2.mlpackage"
    package.parent.mkdir(parents=True, exist_ok=True)
    units = ct.ComputeUnit.CPU_ONLY
    shape = (1, 3, 288, 512)
    if not verify_only:
        example = torch.rand(shape, dtype=torch.float32)
        with torch.inference_mode():
            traced = torch.jit.trace(model, example, check_trace=False)
        converted = ct.convert(
            traced,
            inputs=[ct.TensorType(name="frames", shape=shape, dtype=np.float32)],
            outputs=[ct.TensorType(name=name, dtype=np.float32) for name in D2_OUTPUTS],
            convert_to="mlprogram", minimum_deployment_target=ct.target.macOS15,
            compute_precision=ct.precision.FLOAT32, compute_units=units,
        )
        converted.short_description = "TTcut TableNet D2 frozen_D2_v1 (heatmaps, visibility, presence, truncation), float32"
        converted.user_defined_metadata["checkpoint_sha256"] = TABLENET_D2_SHA256
        converted.user_defined_metadata["compute_precision"] = "float32"
        converted.save(str(package))
    else:
        converted = ct.models.MLModel(str(package), compute_units=units)
    if converted.user_defined_metadata.get("checkpoint_sha256") != TABLENET_D2_SHA256:
        raise RuntimeError("TableNetD2 package is bound to a different checkpoint")
    report = {"model": "TableNetD2", "checkpoint_sha256": TABLENET_D2_SHA256, "torch": torch.__version__,
              "coremltools": ct.__version__, "precision": "float32", "compute_units": str(units),
              "tolerance": {"atol": 1e-3, "rtol": 1e-3}, "comparisons": []}
    rng = np.random.default_rng(42)
    for case_index in range(3):
        inputs = rng.uniform(-2, 2, shape).astype(np.float32)
        with torch.inference_mode():
            expected = [value.numpy() for value in model(torch.from_numpy(inputs))]
        result = converted.predict({"frames": inputs})
        case = {"case": case_index}
        passed = True
        for name, value in zip(D2_OUTPUTS, expected):
            actual = result[name].reshape(value.shape)
            error = np.abs(actual - value)
            case[f"{name}_max_abs_error"] = float(error.max())
            passed &= bool(np.isfinite(actual).all() and (error <= 1e-3 + 1e-3 * np.abs(value)).all())
        case["passed"] = passed
        report["comparisons"].append(case)
        print(json.dumps(case), flush=True)
        if not passed:
            report["passed"] = False
            break
    else:
        report["passed"] = True
    save_report(report, "TableNetD2")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("model", choices=["BlurBall", "TableNetD2", "MobileNetV4Dual4x3", "MobileNetV4DualFull", "all"])
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--mobilenet-precision", choices=["float16", "float32"], default="float16",
                        help="float32 for parity comparison; the runtime ships float16 CPU/NE")
    args = parser.parse_args()
    names = ["BlurBall", "TableNetD2", "MobileNetV4Dual4x3", "MobileNetV4DualFull"] if args.model == "all" else [args.model]
    for name in names:
        if name == "TableNetD2":
            convert_tablenet_d2(args.verify_only)
        elif name.startswith("MobileNetV4Dual"):
            view = next(key for key, value in DUAL_VIEWS.items() if value[0] == name)
            convert_dual(view, args.verify_only, args.mobilenet_precision)
        else:
            convert(name, args.verify_only)
