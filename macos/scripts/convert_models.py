#!/usr/bin/env python3
"""Convert BlurBall & MobileNetV4 to FP16 CPU/NE, Table to FP32 CPU; screen fixed inputs."""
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
from ttcut_worker.table_model import FixedTableModel
import ttcut_worker.table_model as table_module
from coreml_table_adapter import matching
sys.path.insert(0, str(ROOT / "scripts"))
from mobilenet_v4_model import CHECKPOINT_SHA256 as MOBILENET_V4_SHA256, load_student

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
    filename = "blurball_best.pt" if is_ball else "table_analyze.pt"
    weights = ROOT / "resources/models" / filename
    model = create_blurball() if is_ball else FixedTableModel()
    checkpoint = torch.load(weights, map_location="cpu", weights_only=True)
    model.load_state_dict(checkpoint["model_state_dict"], strict=True)
    model = (BallOutput(model) if is_ball else model).eval()
    shape = (1, 9, 160, 280) if is_ball else (1, 3, 896, 1600)
    example = torch.rand(shape, dtype=torch.float32)
    destination = ROOT / "macos/Resources/Models"
    destination.mkdir(parents=True, exist_ok=True)
    package = destination / f"{name}.mlpackage"
    # Table token-matching order is sensitive to tiny GPU accumulation changes.
    # Core ML CPU preserves the fixed FP32 reference tolerance on this model.
    units = ct.ComputeUnit.CPU_AND_NE if is_ball else ct.ComputeUnit.CPU_ONLY
    precision = "float16" if is_ball else "float32"
    if not verify_only:
        print(f"Tracing {name} {shape}", flush=True)
        original_matching = table_module.bipartite_soft_matching_random2d
        if not is_ball:
            with torch.inference_mode():
                original_output = model(example)
                table_module.bipartite_soft_matching_random2d = matching
                adapted_output = model(example)  # also warms the static layout cache
                torch.testing.assert_close(adapted_output, original_output, rtol=1e-3, atol=1e-4)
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
        table_module.bipartite_soft_matching_random2d = original_matching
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

MOBILENET_V4_SHAPES = [(1, 3, 255, 340), (4, 3, 255, 340), (7, 3, 255, 340), (16, 3, 255, 340), (32, 3, 255, 340)]


def convert_mobilenet_v4(verify_only: bool, precision: str):
    """Fast mode: center-4:3 340x255 MobileNetV4-Conv-Medium V2 ep08 EMA logits.

    FP16 on CPU/Neural Engine is the shipping profile: verified 0 label mismatches
    and 0.0 s boundary diff across all 5 validation venues (docs/fast-mode-validation.md).
    """
    weights = ROOT / "resources/models/mobilenetv4_v2_ep08_best_f1.pt"
    model = load_student(weights)
    destination = ROOT / "macos/Resources/Models"
    destination.mkdir(parents=True, exist_ok=True)
    package = destination / ("MobileNetV4.mlpackage" if precision == "float16" else f"MobileNetV4-{precision}.mlpackage")
    units = ct.ComputeUnit.CPU_AND_NE if precision == "float16" else ct.ComputeUnit.CPU_ONLY
    if not verify_only:
        example = torch.rand((1, 3, 255, 340), dtype=torch.float32)
        with torch.inference_mode():
            traced = torch.jit.trace(model, example, check_trace=False)
        converted = ct.convert(
            traced,
            inputs=[ct.TensorType(name="frames", dtype=np.float32,
                                  shape=(ct.RangeDim(1, 32, 16), 3, 255, 340))],
            outputs=[ct.TensorType(name="logits", dtype=np.float32)],
            convert_to="mlprogram", minimum_deployment_target=ct.target.macOS15,
            compute_precision=ct.precision.FLOAT16 if precision == "float16" else ct.precision.FLOAT32,
            compute_units=units,
        )
        converted.short_description = f"TTcut fast-mode MobileNetV4-Conv-Medium ep08 EMA (serve, play, other logits), {precision}"
        converted.user_defined_metadata["checkpoint_sha256"] = MOBILENET_V4_SHA256
        converted.user_defined_metadata["compute_precision"] = precision
        converted.save(str(package))
    else:
        converted = ct.models.MLModel(str(package), compute_units=units)
    if converted.user_defined_metadata.get("checkpoint_sha256") != MOBILENET_V4_SHA256:
        raise RuntimeError("MobileNetV4 package is bound to a different checkpoint")
    report = {"model": package.stem, "checkpoint_sha256": MOBILENET_V4_SHA256, "torch": torch.__version__,
              "coremltools": ct.__version__, "precision": precision, "compute_units": str(units), "comparisons": []}
    limit = 1e-4 if precision == "float32" else 2e-2
    report["probability_max_abs_limit"] = limit
    for case_shape in MOBILENET_V4_SHAPES:
        inputs = np.random.default_rng(42).uniform(-2, 2, case_shape).astype(np.float32)
        with torch.inference_mode():
            expected = model(torch.from_numpy(inputs)).numpy()
        result = converted.predict({"frames": inputs})["logits"]
        softmax = lambda v: np.exp(v - v.max(1, keepdims=True)) / np.exp(v - v.max(1, keepdims=True)).sum(1, keepdims=True)
        difference = np.abs(softmax(expected) - softmax(result))
        case = {"shape": case_shape, "logit_max_abs_error": float(np.abs(expected - result).max()),
                "probability_max_abs_error": float(difference.max()),
                "top1_equal": bool((expected.argmax(1) == result.argmax(1)).all())}
        report["comparisons"].append(case)
        print(json.dumps(case), flush=True)
        if result.shape != expected.shape or not np.isfinite(result).all() or case["probability_max_abs_error"] > limit:
            report["passed"] = False
            break
    else:
        report["passed"] = True
    report_path = ROOT / "macos/output/verification"
    report_path.mkdir(parents=True, exist_ok=True)
    (report_path / f"{package.stem}-conversion.json").write_text(json.dumps(report, indent=2) + "\n")
    if not report["passed"]:
        raise RuntimeError("MobileNetV4 numerical comparison failed; inspect report")
    print(f"Verified {package.stem}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("model", choices=["BlurBall", "Table", "MobileNetV4", "all"])
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--mobilenet-precision", choices=["float16", "float32"], default="float16",
                        help="float32 for parity comparison; the runtime ships float16 CPU/NE")
    args = parser.parse_args()
    for name in (["BlurBall", "Table", "MobileNetV4"] if args.model == "all" else [args.model]):
        if name == "MobileNetV4":
            convert_mobilenet_v4(args.verify_only, args.mobilenet_precision)
        else:
            convert(name, args.verify_only)
