import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { protocol } from 'electron';

type RegisteredMedia = { filePath: string; contentType: 'video/mp4' | 'video/quicktime' | 'image/jpeg' };

const registered = new Map<string, RegisteredMedia>();

export function registerMediaPath(filePath: string, contentType: RegisteredMedia['contentType'] = 'video/mp4'): string {
  const token = randomUUID();
  registered.set(token, { filePath: path.resolve(filePath), contentType });
  return `ttcut-media://media/${token}`;
}

export function clearMediaPaths(): void {
  registered.clear();
}

export function unregisterMediaPath(mediaUrl: string): void {
  const url = new URL(mediaUrl);
  if (url.protocol !== 'ttcut-media:' || url.hostname !== 'media') throw new Error('INVALID_INPUT');
  registered.delete(url.pathname.replace(/^\//, ''));
}

export function registeredVideoPath(mediaUrl: string): string {
  const url = new URL(mediaUrl);
  if (url.protocol !== 'ttcut-media:' || url.hostname !== 'media') throw new Error('INVALID_INPUT');
  const media = registered.get(url.pathname.replace(/^\//, ''));
  if (!media || media.contentType === 'image/jpeg') throw new Error('INVALID_INPUT');
  return media.filePath;
}

function parseRange(value: string | null, size: number): { start: number; end: number } | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match) return null;
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    return null;
  }
  return { start, end: Math.min(end, size - 1) };
}

export function installMediaProtocol(): void {
  protocol.handle('ttcut-media', async (request) => {
    const url = new URL(request.url);
    const token = url.pathname.replace(/^\//, '');
    const media = registered.get(token);
    if (!media) return new Response('Not found', { status: 404 });
    try {
      const info = await stat(media.filePath);
      if (!info.isFile()) return new Response('Not found', { status: 404 });
      const range = parseRange(request.headers.get('range'), info.size);
      if (request.headers.has('range') && !range) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
      }
      const start = range?.start ?? 0;
      const end = range?.end ?? info.size - 1;
      const stream = createReadStream(media.filePath, {
        start,
        end,
        ...(media.contentType === 'image/jpeg' ? {} : { highWaterMark: 256 * 1024 }),
      });
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: range ? 206 : 200,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Type': media.contentType,
          'Content-Length': String(end - start + 1),
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {}),
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

export function resolveMediaPath(mediaUrl: string): string {
  const url = new URL(mediaUrl);
  if (url.protocol !== 'ttcut-media:') throw new Error('INVALID_MEDIA_URL');
  const media = registered.get(url.pathname.replace(/^\//, ''));
  if (!media) throw new Error('MEDIA_NOT_REGISTERED');
  return media.filePath;
}
