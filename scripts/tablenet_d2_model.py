"""Build-time TableNet D2 definition (``frozen_D2_v1``) without ``timm``.

``TableNetV2`` in the D2 developer pack wraps ``timm.create_model(
"mobilenetv4_conv_medium.e500_r256_in1k", features_only=True, out_indices=(1, 2, 3, 4))``.
The backbone layer names and eval arithmetic match ``mobilenet_v4_model.MobileNetV4ConvMedium``,
so ``reference/best_crop.pt`` loads with ``strict=True``. Only offline conversion imports this
module; the export keeps the keypoint heatmaps and the pooled visibility, presence and truncation
logits (the edge head is training-only and is not used by TTcut).
"""
from __future__ import annotations

import hashlib
from pathlib import Path

import torch
import torch.nn.functional as F
from torch import nn

from mobilenet_v4_model import MobileNetV4ConvMedium

CHECKPOINT_SHA256 = "0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df"
INPUT_WIDTH = 512
INPUT_HEIGHT = 288
OUTPUT_NAMES = ("heatmaps", "visibility", "presence", "truncation")


class _Backbone(nn.Module):
    """``features_only`` view: stride 4, 8, 16 and 32 maps (48, 80, 160 and 960 channels)."""

    def __init__(self):
        super().__init__()
        source = MobileNetV4ConvMedium()
        self.conv_stem = source.conv_stem
        self.bn1 = source.bn1
        self.blocks = source.blocks

    def forward(self, value: torch.Tensor) -> list[torch.Tensor]:
        x = self.bn1(self.conv_stem(value))
        features = []
        for index, block in enumerate(self.blocks):
            x = block(x)
            if index in (0, 1, 2, 4):
                features.append(x)
        return features


def _conv_bn_relu(cin: int, cout: int) -> nn.Sequential:
    return nn.Sequential(nn.Conv2d(cin, cout, 3, padding=1, bias=False), nn.BatchNorm2d(cout), nn.ReLU(inplace=True))


class TableNetD2(nn.Module):
    def __init__(self, fpn_channels: int = 128):
        super().__init__()
        c = fpn_channels
        self.backbone = _Backbone()
        self.lateral = nn.ModuleList(nn.Conv2d(ch, c, 1) for ch in (48, 80, 160, 960))
        self.smooth = _conv_bn_relu(c, c)
        self.keypoint_head = nn.Sequential(_conv_bn_relu(c, c), nn.Conv2d(c, 9, 1))
        self.edge_head = nn.Sequential(_conv_bn_relu(c, c // 2), nn.Conv2d(c // 2, 4, 1))
        self.visibility_head = nn.Linear(2 * c, 4)
        self.presence_head = nn.Linear(2 * c, 1)
        self.truncation_head = nn.Linear(2 * c, 1)

    def forward(self, value: torch.Tensor):
        feats = [lateral(f) for lateral, f in zip(self.lateral, self.backbone(value))]
        top = feats[-1]
        for f in reversed(feats[:-1]):
            top = f + F.interpolate(top, size=f.shape[-2:], mode="nearest")
        p4 = self.smooth(top)
        coarse = feats[-1]
        pooled = torch.cat([coarse.mean(dim=(2, 3)), coarse.amax(dim=(2, 3))], dim=1)
        return (
            self.keypoint_head(p4),
            self.visibility_head(pooled),
            self.presence_head(pooled),
            self.truncation_head(pooled),
        )


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_tablenet_d2(path: Path) -> TableNetD2:
    if sha256(path) != CHECKPOINT_SHA256:
        raise RuntimeError(f"Frozen TableNet D2 checkpoint SHA-256 mismatch: {path}")
    saved = torch.load(path, map_location="cpu", weights_only=False)
    config = saved.get("config", {}) if isinstance(saved, dict) else {}
    if (
        not isinstance(saved, dict) or not isinstance(saved.get("model"), dict)
        or config.get("backbone") != "medium" or config.get("fpn_channels") != 128
        or list(config.get("input_size", [])) != [INPUT_WIDTH, INPUT_HEIGHT]
    ):
        raise RuntimeError("Expected the frozen TableNet D2 best_crop.pt checkpoint.")
    model = TableNetD2(config["fpn_channels"])
    model.load_state_dict(saved["model"], strict=True)
    return model.cpu().eval()
