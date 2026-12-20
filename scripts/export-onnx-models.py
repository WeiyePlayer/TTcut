from __future__ import annotations

import argparse
import hashlib
import json
import platform
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from torch import nn


ROOT = Path(__file__).resolve().parents[1]
WORKER_ROOT = ROOT / "worker"
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from ttcut_worker.blurball_model import create_blurball  # noqa: E402

SCRIPTS_ROOT = Path(__file__).resolve().parent
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

from mobilenet_v4_model import DUAL_CHECKPOINT_SHA256, load_dual_student  # noqa: E402
from tablenet_d2_model import CHECKPOINT_SHA256 as TABLENET_D2_CHECKPOINT_SHA256  # noqa: E402
from tablenet_d2_model import OUTPUT_NAMES as TABLENET_D2_OUTPUTS, load_tablenet_d2  # noqa: E402


OPSET = 20
RTOL = 1e-4
ATOL = 1e-5
BLURBALL_SHAPES = ((1, 9, 160, 280), (4, 9, 176, 312), (16, 9, 160, 280))
TABLENET_D2_SHAPES = ((1, 3, 288, 512), (4, 3, 288, 512), (12, 3, 288, 512))
TABLENET_D2_HEATMAP_MAX_ABS = 1e-4
TABLENET_D2_SOURCE = "tablenet_d2_best_crop.pt"
TABLENET_D2_ONNX = "tablenet_d2.onnx"
RALLY_SOURCE = "mobilenetv4_dual1250_selected.pt"
RALLY_VIEWS = {
    # view: (ONNX filename, input height, input width)
    "center_4x3": ("mobilenetv4_dual1250_4x3_fp32.onnx", 255, 340),
    "full_frame": ("mobilenetv4_dual1250_full_fp32.onnx", 252, 448),
}
RALLY_BATCHES = (1, 4, 8, 16, 32)
MOBILENET_V4_PROBABILITY_MAX_ABS = 1e-5
POLICY_FILENAME = "rally_decoder_v5_balanced_viterbi_dual1250_6fps.json"
POLICY_SHA256 = "03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e"


class TableNetD2Outputs(nn.Module):
    def __init__(self, model: nn.Module):
        super().__init__()
        self.model = model

    def forward(self, tensor: torch.Tensor):
        return self.model(tensor)


class BlurBallScaleZero(nn.Module):
    def __init__(self, model: nn.Module):
        super().__init__()
        self.model = model

    def forward(self, tensor: torch.Tensor) -> torch.Tensor:
        return self.model(tensor)[0]


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def checkpoint_state(path: Path) -> tuple[dict[str, torch.Tensor], str]:
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    state = checkpoint.get("model_state_dict") if isinstance(checkpoint, dict) else None
    if not isinstance(state, dict):
        raise RuntimeError(f"Checkpoint has no model_state_dict: {path}")
    return state, str(checkpoint.get("identifier") or path.stem)


def export_model(
    model: nn.Module,
    sample: torch.Tensor,
    destination: Path,
    dynamic_axes: dict[str, dict[int, str]] | None,
    output_names: tuple[str, ...] = ("logits",),
) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(".partial.onnx")
    for stale in (temporary, Path(f"{temporary}.data")):
        stale.unlink(missing_ok=True)
    torch.onnx.export(
        model,
        sample,
        temporary,
        export_params=True,
        opset_version=OPSET,
        do_constant_folding=True,
        input_names=["input"],
        output_names=list(output_names),
        dynamic_axes=dynamic_axes,
        external_data=False,
    )
    value = onnx.load(temporary)
    # Torch emits allowzero=1 for view/reshape nodes even when their shape
    # tensors contain no zero. DirectML rejects this otherwise equivalent
    # spelling for dynamic shapes, so normalize it to the ONNX default.
    for node in value.graph.node:
        if node.op_type != "Reshape":
            continue
        for attribute in node.attribute:
            if attribute.name == "allowzero":
                attribute.i = 0
    onnx.checker.check_model(value, full_check=True)
    onnx.save(value, destination, save_as_external_data=False)
    temporary.unlink(missing_ok=True)


def inference_session(onnx_path: Path) -> ort.InferenceSession:
    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = False
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    return ort.InferenceSession(
        str(onnx_path),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )


def compare_blurball(model: nn.Module, onnx_path: Path) -> None:
    session = inference_session(onnx_path)
    generator = torch.Generator(device="cpu").manual_seed(20260920)
    for shape in BLURBALL_SHAPES:
        sample = torch.rand(shape, generator=generator, dtype=torch.float32)
        with torch.inference_mode():
            expected = model(sample).detach().cpu().numpy()
        actual = session.run(["logits"], {"input": sample.numpy()})[0]
        np.testing.assert_allclose(actual, expected, rtol=RTOL, atol=ATOL)
        expected_visible = 1.0 / (1.0 + np.exp(-expected)) >= 0.7
        actual_visible = 1.0 / (1.0 + np.exp(-actual)) >= 0.7
        if not np.array_equal(actual_visible, expected_visible):
            raise AssertionError(f"Visibility threshold mismatch for {onnx_path.name} with shape {shape}")


def compare_tablenet_d2(model: nn.Module, onnx_path: Path) -> dict:
    session = inference_session(onnx_path)
    generator = torch.Generator(device="cpu").manual_seed(20261220)
    report = {}
    for shape in TABLENET_D2_SHAPES:
        sample = torch.randn(shape, generator=generator, dtype=torch.float32)
        with torch.inference_mode():
            expected = [value.detach().cpu().numpy() for value in model(sample)]
        actual = session.run(list(TABLENET_D2_OUTPUTS), {"input": sample.numpy()})
        heat_error = float(np.max(np.abs(actual[0] - expected[0])))
        if heat_error > TABLENET_D2_HEATMAP_MAX_ABS:
            raise AssertionError(f"TableNet D2 heatmaps exceed max-abs gate for {shape}: {heat_error}")
        flat_actual = actual[0].reshape(shape[0], 9, -1)
        flat_expected = expected[0].reshape(shape[0], 9, -1)
        if not np.array_equal(flat_actual.argmax(axis=2), flat_expected.argmax(axis=2)):
            raise AssertionError(f"TableNet D2 heatmap peak mismatch for shape {shape}")
        sigmoid = lambda value: 1 / (1 + np.exp(-value))
        head_error = max(float(np.max(np.abs(sigmoid(a) - sigmoid(e)))) for a, e in zip(actual[1:], expected[1:]))
        if head_error > 1e-5:
            raise AssertionError(f"TableNet D2 head probabilities exceed gate for {shape}: {head_error}")
        report[str(list(shape))] = {"heatmap_max_abs": heat_error, "head_probability_max_abs": head_error}
    return report


def softmax(values: np.ndarray) -> np.ndarray:
    shifted = values - values.max(axis=1, keepdims=True)
    exponent = np.exp(shifted)
    return exponent / exponent.sum(axis=1, keepdims=True)


def compare_mobilenet_v4(model: nn.Module, onnx_path: Path, height: int, width: int) -> None:
    session = inference_session(onnx_path)
    generator = torch.Generator(device="cpu").manual_seed(20261217)
    for shape in ((batch, 3, height, width) for batch in RALLY_BATCHES):
        sample = torch.randn(shape, generator=generator, dtype=torch.float32)
        with torch.inference_mode():
            expected = model(sample).detach().cpu().numpy()
        actual = session.run(["logits"], {"input": sample.numpy()})[0]
        np.testing.assert_allclose(actual, expected, rtol=RTOL, atol=ATOL)
        probability_error = float(np.max(np.abs(softmax(actual) - softmax(expected))))
        if probability_error > MOBILENET_V4_PROBABILITY_MAX_ABS:
            raise AssertionError(f"MobileNetV4 probabilities exceed max-abs gate for {shape}: {probability_error}")
        if not np.array_equal(actual.argmax(axis=1), expected.argmax(axis=1)):
            raise AssertionError(f"MobileNetV4 top-1 mismatch for shape {shape}")


def verified_policy(path: Path) -> dict:
    content = path.read_bytes()
    if hashlib.sha256(content).hexdigest() != POLICY_SHA256:
        raise RuntimeError(f"Fast-mode rally policy SHA-256 mismatch: {path}")
    policy = json.loads(content.decode("utf-8"))
    if policy.get("checkpoint_sha256") != DUAL_CHECKPOINT_SHA256:
        raise RuntimeError("Fast-mode rally policy is bound to a different checkpoint.")
    return policy


def main() -> int:
    # torch.onnx prints Unicode status icons even to redirected Windows GBK logs.
    if sys.platform == "win32" and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(description="Export TTcut production models to verified ONNX files.")
    parser.add_argument("--models", type=Path, default=ROOT / "resources" / "models")
    parser.add_argument("--manifest", type=Path, default=ROOT / "resources" / "model-manifest.json")
    parser.add_argument(
        "--reexport-blurball", action="store_true",
        help="Re-export BlurBall even when the existing ONNX matches the committed manifest entry.",
    )
    args = parser.parse_args()
    models = args.models.resolve()
    previous = json.loads(args.manifest.read_text(encoding="utf-8")) if args.manifest.is_file() else {}
    previous_blurball = next(
        (model for model in previous.get("models", []) if model.get("filename") == "blurball_best.onnx"), None,
    )

    blurball_source = models / "blurball_best.pt"
    blurball_state, blurball_identifier = checkpoint_state(blurball_source)
    blurball = create_blurball().cpu().eval()
    blurball.load_state_dict(blurball_state, strict=True)
    blurball_wrapper = BlurBallScaleZero(blurball).cpu().eval()
    blurball_output = models / "blurball_best.onnx"
    # The shipping BlurBall graph is unchanged by this release. Different Torch/onnxscript
    # versions emit different bytes (and DirectML is sensitive to graph spelling), so the
    # verified graph is kept unless a re-export is requested explicitly.
    keep_blurball = (
        not args.reexport_blurball
        and previous_blurball is not None
        and blurball_output.is_file()
        and previous_blurball.get("source_sha256") == sha256(blurball_source)
        and previous_blurball.get("sha256") == sha256(blurball_output)
    )
    if not keep_blurball:
        export_model(
            blurball_wrapper,
            torch.zeros(BLURBALL_SHAPES[0], dtype=torch.float32),
            blurball_output,
            {"input": {0: "batch", 2: "height", 3: "width"}, "logits": {0: "batch", 2: "height", 3: "width"}},
        )
    compare_blurball(blurball_wrapper, blurball_output)

    table_source = models / TABLENET_D2_SOURCE
    table = TableNetD2Outputs(load_tablenet_d2(table_source)).cpu().eval()
    table_output = models / TABLENET_D2_ONNX
    export_model(
        table,
        torch.zeros(TABLENET_D2_SHAPES[0], dtype=torch.float32),
        table_output,
        {name: {0: "batch"} for name in ("input", *TABLENET_D2_OUTPUTS)},
        TABLENET_D2_OUTPUTS,
    )
    table_report = compare_tablenet_d2(table, table_output)

    rally_source = models / RALLY_SOURCE
    policy_path = models / POLICY_FILENAME
    policy = verified_policy(policy_path)
    rally = load_dual_student(rally_source)
    rally_outputs = {}
    for view, (filename, height, width) in RALLY_VIEWS.items():
        output = models / filename
        export_model(
            rally,
            torch.zeros((16, 3, height, width), dtype=torch.float32),
            output,
            {"input": {0: "batch"}, "logits": {0: "batch"}},
        )
        compare_mobilenet_v4(rally, output, height, width)
        rally_outputs[view] = output

    exporter = {
        "python": platform.python_version(),
        "platform": f"{platform.system()} {platform.machine()}",
        "torch": torch.__version__,
        "onnx": onnx.__version__,
        "onnxruntime": ort.__version__,
        "precision": "float32",
    }
    manifest = {
        "schema_version": 4,
        "opset": OPSET,
        "exporter": exporter,
        "models": [
            {
                "model_id": "tablenet_d2",
                "identifier": "frozen_D2_v1",
                "filename": table_output.name,
                "size_bytes": table_output.stat().st_size,
                "sha256": sha256(table_output),
                "source_filename": table_source.name,
                "source_sha256": sha256(table_source),
                "input": {"name": "input", "shape": ["batch", 3, 288, 512], "dtype": "float32"},
                "outputs": [
                    {"name": "heatmaps", "shape": ["batch", 9, 72, 128], "dtype": "float32"},
                    {"name": "visibility", "shape": ["batch", 4], "dtype": "float32"},
                    {"name": "presence", "shape": ["batch", 1], "dtype": "float32"},
                    {"name": "truncation", "shape": ["batch", 1], "dtype": "float32"},
                ],
                "parity": table_report,
            },
            {
                "model_id": "blurball_analysis",
                "identifier": blurball_identifier,
                "filename": blurball_output.name,
                "size_bytes": blurball_output.stat().st_size,
                "sha256": sha256(blurball_output),
                "source_filename": blurball_source.name,
                "source_sha256": sha256(blurball_source),
                "input": {"name": "input", "shape": ["batch", 9, "height", "width"], "dtype": "float32"},
                "output": {"name": "logits", "shape": ["batch", 3, "height", "width"], "dtype": "float32"},
            },
            *(
                {
                    "model_id": f"mobilenet_v4_dual_rally_{view}",
                    "identifier": policy["model_id"],
                    "view": view,
                    "filename": output.name,
                    "size_bytes": output.stat().st_size,
                    "sha256": sha256(output),
                    "source_filename": rally_source.name,
                    "source_sha256": sha256(rally_source),
                    "input": {"name": "input", "shape": ["batch", 3, RALLY_VIEWS[view][1], RALLY_VIEWS[view][2]], "dtype": "float32"},
                    "output": {"name": "logits", "shape": ["batch", 3], "dtype": "float32"},
                }
                for view, output in rally_outputs.items()
            ),
        ],
        "policies": [
            {
                "policy_id": "rally_decoder_v5_balanced_viterbi_dual1250",
                "model_id": policy["model_id"],
                "decoder_id": policy["decoder_id"],
                "clip_policy_id": policy["clip_policy_id"],
                "filename": policy_path.name,
                "size_bytes": policy_path.stat().st_size,
                "sha256": sha256(policy_path),
                "bound_checkpoint_sha256": policy["checkpoint_sha256"],
            },
        ],
    }
    if sha256(table_source) != TABLENET_D2_CHECKPOINT_SHA256:
        raise RuntimeError("TableNet D2 source checkpoint changed during export.")
    args.manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
