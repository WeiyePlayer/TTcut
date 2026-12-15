/**
 * Phone video covers. Only the device's own thumbnail is read, never the video, and Main checks
 * every image before the renderer sees it: JPEG or PNG, at most MAX_THUMBNAIL_BYTES and
 * MAX_THUMBNAIL_EDGE pixels a side. Results, failures included, are cached per connection.
 */

export const MAX_THUMBNAIL_BYTES = 1024 * 1024;
export const MAX_THUMBNAIL_EDGE = 1024;
/** Memory held by cached covers across all connected phones. */
export const THUMBNAIL_CACHE_BYTES = 64 * 1024 * 1024;
/** How long a missing or failed cover is remembered before it is asked for again. */
export const THUMBNAIL_FAILURE_TTL_MS = 60_000;

export type ThumbnailImage = { mime: 'image/jpeg' | 'image/png'; width: number; height: number };

/** Format and size of a JPEG or PNG, or null for anything else or a malformed header. */
export function imageInfo(data: Buffer): ThumbnailImage | null {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a && data.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= data.length) {
    if (data[offset] !== 0xff) return null;
    const marker = data[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const length = data.readUInt16BE(offset + 2);
    if (length < 2) return null;
    // Start-of-frame markers carry the dimensions; C4, C8 and CC are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > data.length) return null;
      return { mime: 'image/jpeg', height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** A cover the renderer may show, or null when the image is not an acceptable thumbnail. */
export function acceptThumbnail(data: Buffer | null): { mime: ThumbnailImage['mime']; data: string } | null {
  if (!data || data.length === 0 || data.length > MAX_THUMBNAIL_BYTES) return null;
  const info = imageInfo(data);
  if (!info || info.width < 1 || info.height < 1 || info.width > MAX_THUMBNAIL_EDGE || info.height > MAX_THUMBNAIL_EDGE) return null;
  return { mime: info.mime, data: data.toString('base64') };
}

type Entry = { value: { mime: ThumbnailImage['mime']; data: string } | null; bytes: number; expiresAt: number | null };

/** Least-recently-used cover cache bounded by bytes; failures expire after a short while. */
export class ThumbnailCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(private readonly limitBytes = THUMBNAIL_CACHE_BYTES, private readonly now: () => number = Date.now) {}

  /** undefined when not cached (or a remembered failure expired); null for a remembered failure. */
  get(key: string): Entry['value'] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: Entry['value']): void {
    this.delete(key);
    const bytes = value ? value.data.length : 0;
    if (bytes > this.limitBytes) return;
    this.entries.set(key, { value, bytes, expiresAt: value ? null : this.now() + THUMBNAIL_FAILURE_TTL_MS });
    this.bytes += bytes;
    for (const [oldest] of this.entries) {
      if (this.bytes <= this.limitBytes) break;
      this.delete(oldest);
    }
  }

  /** Drops every entry whose key starts with `prefix`, e.g. one phone's connection. */
  clear(prefix = ''): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.delete(key);
  }

  get size(): number {
    return this.bytes;
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(key);
  }
}
