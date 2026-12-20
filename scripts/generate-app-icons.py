#!/usr/bin/env python3
"""Generate every TTcut app icon from the single source build/icon/ttcut-icon-source.png.

Writes the 8-bit 1024 px PNGs (window/favicon, in-app, website), the Windows ICO (PNG entries,
16-256 px, like scripts/generate-installer-assets.ps1) and the macOS ICNS. For macOS the white
plate, which fills the source canvas, is scaled to Apple's 824 px grid and centred with
transparent margins so it matches other Dock icons. NSIS header/sidebar bitmaps are still
generated at build time from public/ttcut-icon.png by scripts/make-nsis.mjs.

Development tool: needs Pillow and, for the ICNS, macOS `iconutil`.

  python scripts/generate-app-icons.py
"""
from __future__ import annotations

import io
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "build/icon/ttcut-icon-source.png"
PNG_TARGETS = [ROOT / "public/ttcut-icon.png", ROOT / "src/renderer/assets/ttcut-icon.png", ROOT / "website/public/ttcut-icon.png"]
ICO_TARGET = ROOT / "public/ttcut.ico"
ICNS_TARGET = ROOT / "macos/Resources/TTcut.icns"
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
MAC_CANVAS = 1024
MAC_PLATE = 824


def load_source() -> Image.Image:
    image = Image.open(SOURCE)
    if image.size != (1024, 1024):
        raise SystemExit(f"Expected a 1024x1024 source icon: {SOURCE}")
    return image.convert("RGBA")


def resized(image: Image.Image, size: int) -> Image.Image:
    return image.resize((size, size), Image.Resampling.LANCZOS)


def png_bytes(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def write_ico(image: Image.Image) -> None:
    entries = [png_bytes(resized(image, size)) for size in ICO_SIZES]
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory = b""
    for size, data in zip(ICO_SIZES, entries):
        dimension = 0 if size >= 256 else size
        directory += struct.pack("<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    ICO_TARGET.write_bytes(header + directory + b"".join(entries))


def mac_artwork(image: Image.Image) -> Image.Image:
    canvas = Image.new("RGBA", (MAC_CANVAS, MAC_CANVAS), (0, 0, 0, 0))
    margin = (MAC_CANVAS - MAC_PLATE) // 2
    canvas.alpha_composite(resized(image, MAC_PLATE), (margin, margin))
    return canvas


def write_icns(image: Image.Image) -> None:
    if not shutil.which("iconutil"):
        raise SystemExit("iconutil is required for the macOS icon; run on macOS")
    artwork = mac_artwork(image)
    with tempfile.TemporaryDirectory() as folder:
        iconset = Path(folder) / "TTcut.iconset"
        iconset.mkdir()
        for size in (16, 32, 128, 256, 512):
            resized(artwork, size).save(iconset / f"icon_{size}x{size}.png")
            resized(artwork, size * 2).save(iconset / f"icon_{size}x{size}@2x.png")
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(ICNS_TARGET)], check=True)


def main() -> int:
    image = load_source()
    for target in PNG_TARGETS:
        image.save(target, format="PNG", optimize=True)
    write_ico(image)
    write_icns(image)
    for target in [*PNG_TARGETS, ICO_TARGET, ICNS_TARGET]:
        print(f"Wrote {target.relative_to(ROOT)} ({target.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
