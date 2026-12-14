"""Build-time MobileNetV3-Small definition for the frozen fast-mode student.

The layer names and arithmetic match ``torchvision.models.mobilenet_v3_small``
(width 1.0, eval mode) with a three-class final layer, so the frozen
``student_last.pt`` loads with ``strict=True`` without a torchvision build
dependency. This module is used only by offline model conversion; neither the
Windows nor the macOS runtime imports Torch.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

import torch
from torch import nn

CHECKPOINT_SHA256 = "3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a"
CLASSES = ("serve", "play", "other")
INPUT_HEIGHT = 256
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)

# input, kernel, expanded, output, squeeze-excitation, activation, stride
_BLOCKS = (
    (16, 3, 16, 16, True, "RE", 2),
    (16, 3, 72, 24, False, "RE", 2),
    (24, 3, 88, 24, False, "RE", 1),
    (24, 5, 96, 40, True, "HS", 2),
    (40, 5, 240, 40, True, "HS", 1),
    (40, 5, 240, 40, True, "HS", 1),
    (40, 5, 120, 48, True, "HS", 1),
    (48, 5, 144, 48, True, "HS", 1),
    (48, 5, 288, 96, True, "HS", 2),
    (96, 5, 576, 96, True, "HS", 1),
    (96, 5, 576, 96, True, "HS", 1),
)


def _make_divisible(value: float, divisor: int = 8) -> int:
    rounded = max(divisor, int(value + divisor / 2) // divisor * divisor)
    return rounded + divisor if rounded < 0.9 * value else rounded


def _conv(inputs: int, outputs: int, kernel: int, stride: int, groups: int, activation: type[nn.Module] | None) -> nn.Sequential:
    layers: list[nn.Module] = [
        nn.Conv2d(inputs, outputs, kernel, stride, (kernel - 1) // 2, groups=groups, bias=False),
        nn.BatchNorm2d(outputs, eps=0.001, momentum=0.01),
    ]
    if activation is not None:
        layers.append(activation(inplace=True))
    return nn.Sequential(*layers)


class _SqueezeExcitation(nn.Module):
    def __init__(self, channels: int, squeeze: int):
        super().__init__()
        self.avgpool = nn.AdaptiveAvgPool2d(1)
        self.fc1 = nn.Conv2d(channels, squeeze, 1)
        self.fc2 = nn.Conv2d(squeeze, channels, 1)
        self.activation = nn.ReLU()
        self.scale_activation = nn.Hardsigmoid()

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        scale = self.scale_activation(self.fc2(self.activation(self.fc1(self.avgpool(value)))))
        return scale * value


class _InvertedResidual(nn.Module):
    def __init__(self, inputs: int, kernel: int, expanded: int, outputs: int, se: bool, activation: str, stride: int):
        super().__init__()
        act = nn.Hardswish if activation == "HS" else nn.ReLU
        layers: list[nn.Module] = []
        if expanded != inputs:
            layers.append(_conv(inputs, expanded, 1, 1, 1, act))
        layers.append(_conv(expanded, expanded, kernel, stride, expanded, act))
        if se:
            layers.append(_SqueezeExcitation(expanded, _make_divisible(expanded // 4, 8)))
        layers.append(_conv(expanded, outputs, 1, 1, 1, None))
        self.block = nn.Sequential(*layers)
        self.use_res_connect = stride == 1 and inputs == outputs

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        result = self.block(value)
        return result + value if self.use_res_connect else result


class MobileNetSmall(nn.Module):
    def __init__(self, classes: int = len(CLASSES)):
        super().__init__()
        layers: list[nn.Module] = [_conv(3, 16, 3, 2, 1, nn.Hardswish)]
        layers.extend(_InvertedResidual(*block) for block in _BLOCKS)
        layers.append(_conv(96, 576, 1, 1, 1, nn.Hardswish))
        self.features = nn.Sequential(*layers)
        self.avgpool = nn.AdaptiveAvgPool2d(1)
        self.classifier = nn.Sequential(
            nn.Linear(576, 1024), nn.Hardswish(inplace=True), nn.Dropout(p=0.2, inplace=True), nn.Linear(1024, classes),
        )

    def forward(self, value: torch.Tensor) -> torch.Tensor:
        return self.classifier(torch.flatten(self.avgpool(self.features(value)), 1))


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_student(path: Path) -> MobileNetSmall:
    if sha256(path) != CHECKPOINT_SHA256:
        raise RuntimeError(f"Frozen fast-mode checkpoint SHA-256 mismatch: {path}")
    with torch.serialization.safe_globals([torch.torch_version.TorchVersion]):
        saved = torch.load(path, map_location="cpu", weights_only=True)
    if (tuple(saved["classes"]) != CLASSES
            or saved["config"]["model"] != "torchvision.mobilenet_v3_small"
            or saved["config"]["student_height"] != INPUT_HEIGHT):
        raise RuntimeError("Expected the height-256 MobileNetV3-Small serve/play/other checkpoint.")
    model = MobileNetSmall()
    model.load_state_dict(saved["model"], strict=True)
    return model.cpu().eval()
