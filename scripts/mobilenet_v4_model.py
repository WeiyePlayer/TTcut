"""Build-time MobileNetV4-Conv-Medium definition for the frozen fast-mode students.

The layer names and arithmetic match ``timm.create_model("mobilenetv4_conv_medium.e500_r256_in1k")``
in eval mode with a three-class classifier head, so the shipping dual-view Step 1250 EMA
(``selected.pt``) and the historical V2 ep08 EMA (``best_f1.pt``) load with ``strict=True``
without requiring ``timm`` at build time. The same weights are exported at two fixed spatial
sizes: centre 4:3 340x255 and full frame 448x252.
This module is used only by offline model conversion; neither the Windows nor the
macOS runtime imports Torch.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

import torch
from torch import nn

CHECKPOINT_SHA256 = "ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9"
DUAL_CHECKPOINT_SHA256 = "19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f"
DUAL_INIT_SHA256 = CHECKPOINT_SHA256
DUAL_STEP = 1250
VIEW_SIZES = {"center_4x3": (340, 255), "full_frame": (448, 252)}
HANDOFF_ONNX_SHA256 = "3af6b91888a7715e3a73b41c5749cdbcb0865daccf3467fc88c1d6f603b74005"
MODEL_NAME = "mobilenetv4_conv_medium.e500_r256_in1k"
CLASSES = ("serve", "play", "other")
INPUT_WIDTH = 340
INPUT_HEIGHT = 255
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


class _BatchNormAct2d(nn.BatchNorm2d):
    """Matches timm.layers.BatchNormAct2d parameter names and eval arithmetic."""

    def __init__(self, num_features: int, *, act: bool):
        super().__init__(num_features, eps=1e-5, momentum=0.1)
        self.act: nn.Module = nn.ReLU(inplace=True) if act else nn.Identity()

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        return self.act(super().forward(value))


class _ConvNormAct(nn.Module):
    def __init__(
        self,
        in_channels: int,
        out_channels: int,
        kernel: int,
        stride: int,
        groups: int,
        *,
        act: bool,
    ):
        super().__init__()
        self.conv = nn.Conv2d(
            in_channels,
            out_channels,
            kernel,
            stride=stride,
            padding=(kernel - 1) // 2,
            groups=groups,
            bias=False,
        )
        self.bn = _BatchNormAct2d(out_channels, act=act)

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        return self.bn(self.conv(value))


class _EdgeResidual(nn.Module):
    def __init__(self, in_channels: int, exp_channels: int, out_channels: int, kernel: int, stride: int, residual: bool):
        super().__init__()
        self.conv_exp = nn.Conv2d(
            in_channels, exp_channels, kernel, stride=stride, padding=(kernel - 1) // 2, bias=False,
        )
        self.bn1 = _BatchNormAct2d(exp_channels, act=True)
        self.conv_pwl = nn.Conv2d(exp_channels, out_channels, 1, stride=1, padding=0, bias=False)
        self.bn2 = _BatchNormAct2d(out_channels, act=False)
        self.has_skip = residual

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        shortcut = value
        x = self.bn1(self.conv_exp(value))
        x = self.bn2(self.conv_pwl(x))
        return x + shortcut if self.has_skip else x


class _UniversalInvertedResidual(nn.Module):
    def __init__(
        self,
        in_channels: int,
        exp_channels: int,
        out_channels: int,
        *,
        dw_start_kernel: int | None,
        dw_mid_kernel: int | None,
        dw_mid_stride: int,
        residual: bool,
    ):
        super().__init__()
        self.dw_start: nn.Module = (
            _ConvNormAct(in_channels, in_channels, dw_start_kernel, 1, in_channels, act=False)
            if dw_start_kernel is not None
            else nn.Identity()
        )
        self.pw_exp = _ConvNormAct(in_channels, exp_channels, 1, 1, 1, act=True)
        self.dw_mid: nn.Module = (
            _ConvNormAct(exp_channels, exp_channels, dw_mid_kernel, dw_mid_stride, exp_channels, act=True)
            if dw_mid_kernel is not None
            else nn.Identity()
        )
        self.pw_proj = _ConvNormAct(exp_channels, out_channels, 1, 1, 1, act=False)
        self.has_skip = residual

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        shortcut = value
        x = self.dw_start(value)
        x = self.pw_exp(x)
        x = self.dw_mid(x)
        x = self.pw_proj(x)
        return x + shortcut if self.has_skip else x


class _ConvBnAct(nn.Module):
    def __init__(self, in_channels: int, out_channels: int, kernel: int = 1, stride: int = 1):
        super().__init__()
        self.conv = nn.Conv2d(in_channels, out_channels, kernel, stride=stride, padding=(kernel - 1) // 2, bias=False)
        self.bn1 = _BatchNormAct2d(out_channels, act=True)

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        return self.bn1(self.conv(value))


# (in_ch, exp_ch, out_ch, dw_start_k, dw_mid_k, dw_mid_stride, residual)
_STAGE1_UIBS = (
    (48, 192, 80, 3, 5, 2, False),
    (80, 160, 80, 3, 3, 1, True),
)
_STAGE2_UIBS = (
    (80, 480, 160, 3, 5, 2, False),
    (160, 640, 160, 3, 3, 1, True),
    (160, 640, 160, 3, 3, 1, True),
    (160, 640, 160, 3, 5, 1, True),
    (160, 640, 160, 3, 3, 1, True),
    (160, 640, 160, 3, None, 1, True),
    (160, 320, 160, None, None, 1, True),
    (160, 640, 160, 3, None, 1, True),
)
_STAGE3_UIBS = (
    (160, 960, 256, 5, 5, 2, False),
    (256, 1024, 256, 5, 5, 1, True),
    (256, 1024, 256, 3, 5, 1, True),
    (256, 1024, 256, 3, 5, 1, True),
    (256, 1024, 256, None, None, 1, True),
    (256, 1024, 256, 3, None, 1, True),
    (256, 512, 256, 3, 5, 1, True),
    (256, 1024, 256, 5, 5, 1, True),
    (256, 1024, 256, None, None, 1, True),
    (256, 1024, 256, None, None, 1, True),
    (256, 512, 256, 5, None, 1, True),
)


class MobileNetV4ConvMedium(nn.Module):
    def __init__(self, classes: int = len(CLASSES)):
        super().__init__()
        self.conv_stem = nn.Conv2d(3, 32, 3, stride=2, padding=1, bias=False)
        self.bn1 = _BatchNormAct2d(32, act=True)
        self.blocks = nn.Sequential(
            nn.Sequential(_EdgeResidual(32, 128, 48, 3, 2, False)),
            nn.Sequential(*(
                _UniversalInvertedResidual(i, e, o, dw_start_kernel=ds, dw_mid_kernel=dm, dw_mid_stride=s, residual=r)
                for i, e, o, ds, dm, s, r in _STAGE1_UIBS
            )),
            nn.Sequential(*(
                _UniversalInvertedResidual(i, e, o, dw_start_kernel=ds, dw_mid_kernel=dm, dw_mid_stride=s, residual=r)
                for i, e, o, ds, dm, s, r in _STAGE2_UIBS
            )),
            nn.Sequential(*(
                _UniversalInvertedResidual(i, e, o, dw_start_kernel=ds, dw_mid_kernel=dm, dw_mid_stride=s, residual=r)
                for i, e, o, ds, dm, s, r in _STAGE3_UIBS
            )),
            nn.Sequential(_ConvBnAct(256, 960, 1, 1)),
        )
        self.global_pool = nn.AdaptiveAvgPool2d(1)
        self.conv_head = nn.Conv2d(960, 1280, 1, stride=1, padding=0, bias=False)
        self.norm_head = _BatchNormAct2d(1280, act=True)
        self.flatten = nn.Flatten(1)
        self.classifier = nn.Linear(1280, classes)

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        x = self.bn1(self.conv_stem(value))
        x = self.blocks(x)
        x = self.global_pool(x)
        x = self.norm_head(self.conv_head(x))
        x = self.flatten(x)
        return self.classifier(x)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_student(path: Path) -> MobileNetV4ConvMedium:
    if sha256(path) != CHECKPOINT_SHA256:
        raise RuntimeError(f"Frozen fast-mode V4 checkpoint SHA-256 mismatch: {path}")
    saved = torch.load(path, map_location="cpu", weights_only=False)
    if (
        not isinstance(saved, dict)
        or tuple(saved.get("classes", ())) != CLASSES
        or saved.get("config", {}).get("model") != MODEL_NAME
        or saved.get("selection_role") != "best_f1"
        or saved.get("completed_epochs") != 8
        or saved.get("selected_candidate", {}).get("candidate_id") != "ep08_ema"
        or not isinstance(saved.get("model"), dict)
    ):
        raise RuntimeError("Expected the frozen MobileNetV4-Conv-Medium V2 ep08 EMA (best_f1.pt) checkpoint.")
    model = MobileNetV4ConvMedium()
    model.load_state_dict(saved["model"], strict=True)
    return model.cpu().eval()


def load_dual_student(path: Path) -> MobileNetV4ConvMedium:
    """Shipping fast-mode weights: dual-view mixed fine-tune, Step 1250 EMA (``selected.pt``)."""
    if sha256(path) != DUAL_CHECKPOINT_SHA256:
        raise RuntimeError(f"Frozen dual-view fast-mode checkpoint SHA-256 mismatch: {path}")
    saved = torch.load(path, map_location="cpu", weights_only=False)
    config = saved.get("config", {}) if isinstance(saved, dict) else {}
    if (
        not isinstance(saved, dict)
        or saved.get("step") != DUAL_STEP
        or config.get("init_sha256") != DUAL_INIT_SHA256
        or not isinstance(saved.get("model"), dict)
    ):
        raise RuntimeError("Expected the frozen dual-view MobileNetV4-Conv-Medium Step 1250 EMA (selected.pt).")
    model = MobileNetV4ConvMedium()
    model.load_state_dict(saved["model"], strict=True)
    return model.cpu().eval()
