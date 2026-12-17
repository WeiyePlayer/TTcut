import { encodeRgbaPng, GLYPHS } from './scoreboard-image';

type Color = readonly [number, number, number, number];
const OUTLINE: Color = [34, 197, 94, 255];
const MARKER: Color = [239, 68, 68, 255];
const LABEL: Color = [255, 255, 255, 255];

/**
 * A transparent PNG with the table outline and numbered corners (1 top left,
 * 2 top right, 3 bottom right, 4 bottom left), laid over a frame so the agent
 * or the user can see whether the corners sit on the table.
 */
export function createCornersOverlayPng(width: number, height: number, corners: ReadonlyArray<readonly [number, number]>): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 16_777_216 || corners.length !== 4) {
    throw new Error('INVALID_OVERLAY');
  }
  const pixels = Buffer.alloc(width * height * 4);
  const set = (x: number, y: number, color: Color) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    pixels[offset] = color[0]; pixels[offset + 1] = color[1]; pixels[offset + 2] = color[2]; pixels[offset + 3] = color[3];
  };
  const thickness = Math.max(2, Math.round(Math.min(width, height) / 300));
  const segment = (a: readonly [number, number], b: readonly [number, number], color: Color) => {
    const minX = Math.floor(Math.min(a[0], b[0]) - thickness); const maxX = Math.ceil(Math.max(a[0], b[0]) + thickness);
    const minY = Math.floor(Math.min(a[1], b[1]) - thickness); const maxY = Math.ceil(Math.max(a[1], b[1]) + thickness);
    const dx = b[0] - a[0]; const dy = b[1] - a[1]; const length = dx * dx + dy * dy;
    for (let y = Math.max(0, minY); y <= Math.min(height - 1, maxY); y += 1) {
      for (let x = Math.max(0, minX); x <= Math.min(width - 1, maxX); x += 1) {
        const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length));
        if (Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy)) <= thickness / 2) set(x, y, color);
      }
    }
  };
  corners.forEach((corner, index) => segment(corner, corners[(index + 1) % 4]!, OUTLINE));
  const radius = thickness * 3;
  const unit = Math.max(2, Math.round(Math.min(width, height) / 180));
  corners.forEach(([cx, cy], index) => {
    for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y += 1) {
      for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x += 1) if (Math.hypot(x - cx, y - cy) <= radius) set(x, y, MARKER);
    }
    // The number sits beside the marker, on a dark plate so it reads on any floor.
    const glyph = GLYPHS[String(index + 1)]!;
    const left = Math.round(Math.min(width - 6 * unit, Math.max(0, cx + radius + unit)));
    const top = Math.round(Math.min(height - 8 * unit, Math.max(0, cy - radius - 8 * unit)));
    for (let y = top - unit; y < top + 8 * unit; y += 1) for (let x = left - unit; x < left + 6 * unit; x += 1) set(x, y, [0, 0, 0, 200]);
    glyph.forEach((line, row) => {
      for (let column = 0; column < line.length; column += 1) {
        if (line[column] !== '1') continue;
        for (let y = 0; y < unit; y += 1) for (let x = 0; x < unit; x += 1) set(left + column * unit + x, top + row * unit + y, LABEL);
      }
    });
  });
  return encodeRgbaPng(width, height, pixels);
}

/** Width and height of a baseline or progressive JPEG, read from its frame header. */
export function jpegDimensions(data: Buffer): { width: number; height: number } {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw new Error('INVALID_JPEG');
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) { offset += 1; continue; }
    const marker = data[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const length = data.readUInt16BE(offset + 2);
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  throw new Error('INVALID_JPEG');
}
