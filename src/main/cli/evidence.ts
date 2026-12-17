import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { VideoMetadata } from '../../shared/contracts';
import type { MediaEncoder } from '../components';
import { createCornersOverlayPng, jpegDimensions } from '../overlay-image';
import { previewToneFilter } from '../preview-media';

/**
 * Frames, contact sheets and short clips handed to an agent. They live in
 * TTcut's own folder for a day, are limited per request and, for clips, per
 * source, so an agent can look at what a task needs without pulling a whole
 * video out piece by piece.
 */
export const EVIDENCE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_FRAMES_PER_REQUEST = 12;
export const MAX_CLIP_SECONDS = 4;
/** Clip seconds a source may give out within the retention window: a fifth of it, at least 30 s. */
export function clipBudgetSeconds(durationSeconds: number): number {
  return Math.max(30, durationSeconds * 0.2);
}

export type EvidenceDependencies = {
  root: string;
  media(): Promise<{ ffmpeg: string; encoder: MediaEncoder } | null>;
  run(executable: string, args: readonly string[], options: { timeoutMs: number }): Promise<unknown>;
  now?(): Date;
};

export type EvidenceFrame = { path: string; time_seconds: number; width: number; height: number };
type LedgerEntry = { source: string; seconds: number; at: string };

export class EvidenceBudgetExceeded extends Error {
  constructor(readonly remainingSeconds: number) {
    super('EVIDENCE_BUDGET_EXCEEDED');
  }
}

export class EvidenceStore {
  private ledgerWrite: Promise<void> = Promise.resolve();

  constructor(private readonly deps: EvidenceDependencies) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  get root(): string {
    return this.deps.root;
  }

  /** True for a file TTcut wrote here, so a path an agent sends back cannot point elsewhere. */
  contains(filePath: string): boolean {
    const relative = path.relative(this.deps.root, path.resolve(filePath));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /** Removes sets older than the retention window. */
  async prune(): Promise<void> {
    const entries = await readdir(this.deps.root, { withFileTypes: true }).catch(() => []);
    const cutoff = this.now().getTime() - EVIDENCE_RETENTION_MS;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(this.deps.root, entry.name);
      const info = await stat(directory).catch(() => null);
      if (info && info.mtimeMs < cutoff) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Deletes every frame, sheet and clip; the clip allowance starts again. */
  async clear(): Promise<number> {
    const entries = await readdir(this.deps.root, { withFileTypes: true }).catch(() => []);
    const sets = entries.filter((entry) => entry.isDirectory());
    await Promise.all(sets.map((entry) => rm(path.join(this.deps.root, entry.name), { recursive: true, force: true })));
    await rm(path.join(this.deps.root, 'ledger.json'), { force: true });
    return sets.length;
  }

  /** A new folder for one request's files. */
  async createSet(kind: string): Promise<string> {
    await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
    await this.prune();
    const stamp = this.now().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
    const directory = path.join(this.deps.root, `${stamp}-${kind}-${randomUUID().slice(0, 8)}`);
    await mkdir(directory, { mode: 0o700 });
    return directory;
  }

  private async media(): Promise<{ ffmpeg: string; encoder: MediaEncoder }> {
    const media = await this.deps.media();
    if (!media) throw new Error('MEDIA_COMPONENT_MISSING');
    return media;
  }

  /** One JPEG per time, at most 1280×720, in display orientation. */
  async frames(video: VideoMetadata, times: readonly number[], directory: string): Promise<EvidenceFrame[]> {
    if (times.length === 0 || times.length > MAX_FRAMES_PER_REQUEST) throw new Error('EVIDENCE_TOO_MANY_FRAMES');
    const { ffmpeg } = await this.media();
    const last = Math.max(0, videoDuration(video) - 1 / video.fps);
    const frames: EvidenceFrame[] = [];
    for (const [index, requested] of times.entries()) {
      const time = Math.round(Math.min(last, Math.max(0, requested)) * 1000) / 1000;
      const output = path.join(directory, `frame-${String(index + 1).padStart(2, '0')}.jpg`);
      await this.deps.run(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(time), '-i', video.path,
        '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn',
        '-vf', `${previewToneFilter(video)}scale=1280:720:force_original_aspect_ratio=decrease:out_range=tv`,
        '-q:v', '3', '-update', '1', output,
      ], { timeoutMs: 30_000 });
      const size = jpegDimensions(await readFile(output));
      frames.push({ path: output, time_seconds: time, ...size });
    }
    return frames;
  }

  /** The frames in one image, left to right then top to bottom, for agents that take a single picture. */
  async sheet(frames: readonly EvidenceFrame[], directory: string): Promise<{ path: string; columns: number; rows: number }> {
    const { ffmpeg } = await this.media();
    const columns = frames.length <= 4 ? 2 : 3;
    const rows = Math.ceil(frames.length / columns);
    const output = path.join(directory, 'sheet.jpg');
    await this.deps.run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-framerate', '1', '-start_number', '1', '-i', path.join(directory, 'frame-%02d.jpg'),
      '-vf', `scale=640:-2,tile=${columns}x${rows}:padding=4:color=black`, '-frames:v', '1', '-q:v', '3', output,
    ], { timeoutMs: 30_000 });
    return { path: output, columns, rows };
  }

  /** A short, small MP4 with sound, counted against the source's allowance. */
  async clip(video: VideoMetadata, start: number, end: number, directory: string): Promise<{ path: string; start_seconds: number; end_seconds: number }> {
    const from = Math.max(0, start);
    const to = Math.min(videoDuration(video), end, from + MAX_CLIP_SECONDS);
    if (!(to > from)) throw new Error('EVIDENCE_EMPTY_RANGE');
    const seconds = to - from;
    await this.reserve(video, seconds);
    const { ffmpeg, encoder } = await this.media();
    const output = path.join(directory, 'clip.mp4');
    await this.deps.run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(from), '-t', String(seconds), '-i', video.path,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1',
      '-vf', `${previewToneFilter(video)}scale=854:480:force_original_aspect_ratio=decrease:force_divisible_by=2:out_range=tv,setsar=1`,
      ...(encoder === 'libx264' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26'] : ['-c:v', 'libopenh264', '-b:v', '1500000']),
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', output,
    ], { timeoutMs: 60_000 });
    return { path: output, start_seconds: round(from), end_seconds: round(to) };
  }

  /** The frame with the table outline drawn over it. */
  async overlay(framePath: string, corners: ReadonlyArray<readonly [number, number]>, directory: string): Promise<string> {
    const frame = jpegDimensions(await readFile(framePath));
    const { ffmpeg } = await this.media();
    const outline = path.join(directory, 'outline.png');
    await writeFile(outline, createCornersOverlayPng(frame.width, frame.height, corners));
    const output = path.join(directory, 'check.jpg');
    await this.deps.run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', framePath, '-i', outline,
      '-filter_complex', 'overlay=0:0', '-frames:v', '1', '-q:v', '3', output,
    ], { timeoutMs: 30_000 });
    await rm(outline, { force: true });
    return output;
  }

  private async reserve(video: VideoMetadata, seconds: number): Promise<void> {
    const work = this.ledgerWrite.then(async () => {
      const file = path.join(this.deps.root, 'ledger.json');
      const cutoff = this.now().getTime() - EVIDENCE_RETENTION_MS;
      const entries = (JSON.parse(await readFile(file, 'utf8').catch(() => '[]')) as LedgerEntry[])
        .filter((entry) => Date.parse(entry.at) >= cutoff);
      const used = entries.filter((entry) => entry.source === video.path).reduce((sum, entry) => sum + entry.seconds, 0);
      const budget = clipBudgetSeconds(videoDuration(video));
      if (used + seconds > budget + 1e-6) throw new EvidenceBudgetExceeded(round(Math.max(0, budget - used)));
      entries.push({ source: video.path, seconds: round(seconds), at: this.now().toISOString() });
      await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(entries), { mode: 0o600 });
    });
    this.ledgerWrite = work.catch(() => undefined);
    return work;
  }
}

function videoDuration(video: VideoMetadata): number {
  return video.video_duration_seconds && video.video_duration_seconds > 0
    ? Math.min(video.duration_seconds, video.video_duration_seconds) : video.duration_seconds;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
