import { spawn } from 'node:child_process';
import type { CoverFrame } from './video-cover';

/** Longest edge of a decoded cover; acceptThumbnail allows up to MAX_THUMBNAIL_EDGE. */
const COVER_EDGE = 512;
const DECODE_TIMEOUT_MS = 4_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const ROTATE: Record<CoverFrame['rotation'], string | null> = {
  0: null,
  90: 'transpose=clock',
  180: 'hflip,vflip',
  270: 'transpose=cclock',
};

/**
 * Decodes one keyframe from readCoverFrame into a JPEG with FFmpeg. The input is an elementary
 * stream already held in memory; nothing is read from the phone here. Null on any failure.
 */
export function decodeCoverFrame(ffmpeg: string, frame: CoverFrame): Promise<Buffer | null> {
  const filters = [ROTATE[frame.rotation], `scale=${COVER_EDGE}:${COVER_EDGE}:force_original_aspect_ratio=decrease`]
    .filter(Boolean).join(',');
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-v', 'error', '-nostdin', '-filter_threads', '1', '-threads', '1', '-f', frame.codec, '-i', 'pipe:0',
      '-frames:v', '1', '-vf', filters, '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '5',
      '-f', 'image2pipe', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (value: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), DECODE_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) finish(null);
      else chunks.push(chunk);
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code === 0 && bytes > 0 ? Buffer.concat(chunks) : null));
    child.stdin.on('error', () => undefined);
    child.stdin.end(frame.stream);
  });
}
