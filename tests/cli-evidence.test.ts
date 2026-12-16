// @vitest-environment node
import { mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { calibrationFromCorners, cornersInFrame } from '../src/domain/calibration-input';
import { calibrationFrameTimes, inspectClipRange, inspectFrameTimes } from '../src/domain/evidence-windows';
import { createEvidenceCommandHandlers } from '../src/main/cli/evidence-commands';
import { EvidenceStore } from '../src/main/cli/evidence';
import { CliJobManager } from '../src/main/cli/jobs';
import { createCornersOverlayPng, jpegDimensions } from '../src/main/overlay-image';
import type { HistoryRecordV1, VideoMetadata } from '../src/shared/contracts';

/** The smallest JPEG header jpegDimensions needs: SOI, an APP0 segment, then SOF0. */
function fakeJpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

const video = (filePath: string, overrides: Partial<VideoMetadata> = {}): VideoMetadata => ({
  path: filePath, duration_seconds: 60, width: 1920, height: 1080, fps: 30, variable_frame_rate: false,
  video_codec: 'h264', audio_codec: 'aac', container: 'mp4', ...overrides,
} as VideoMetadata);

describe('table corners from an agent', () => {
  it('scales corners from a downscaled frame and orders them like the desktop', () => {
    const { calibration, problem } = calibrationFromCorners({
      schema_version: 1, frame_width: 1280, frame_height: 720,
      points: [[700, 413], [266, 200], [153, 413], [586, 200]],
    }, { width: 1920, height: 1080 });
    expect(problem).toBeNull();
    expect(calibration).toEqual({
      video_width: 1920, video_height: 1080,
      points: { top_left: [399, 300], top_right: [879, 300], bottom_right: [1050, 619.5], bottom_left: [229.5, 619.5] },
    });
    expect(cornersInFrame(calibration!, { width: 1280, height: 720 })[0]).toEqual([266, 200]);
  });

  it('refuses another shape of frame, corners off the frame and outlines that are no table', () => {
    const base = { schema_version: 1 as const, frame_width: 720, frame_height: 1280 };
    expect(calibrationFromCorners({ ...base, points: [[1, 1], [2, 2], [3, 3], [4, 4]] }, { width: 1920, height: 1080 }).problem).toBe('frame_mismatch');
    const landscape = { schema_version: 1 as const, frame_width: 1280, frame_height: 720 };
    expect(calibrationFromCorners({ ...landscape, points: [[-5, 200], [586, 200], [700, 413], [153, 413]] }, { width: 1280, height: 720 }).problem).toBe('out_of_bounds');
    expect(calibrationFromCorners({ ...landscape, points: [[300, 300], [301, 300], [700, 413], [153, 413]] }, { width: 1280, height: 720 }).problem).toBe('overlap');
    expect(calibrationFromCorners({ ...landscape, points: [[100, 100], [110, 100], [110, 108], [100, 108]] }, { width: 1280, height: 720 }).problem).toBe('area_too_small');
  });
});

describe('evidence windows', () => {
  const rally = { start_time_seconds: 10, end_time_seconds: 14 };
  it('looks at the end of a rally by default, with a little after it', () => {
    expect(inspectFrameTimes(rally, 'end', 5, 60)).toEqual([12.5, 13, 13.5, 14, 14.5]);
    expect(inspectFrameTimes(rally, 'start', 2, 60)).toEqual([9.7, 11.2]);
    expect(inspectFrameTimes({ start_time_seconds: 58, end_time_seconds: 59.9 }, 'end', 2, 60)).toEqual([58.4, 60]);
  });
  it('keeps clips to four seconds and calibration frames away from the ends', () => {
    expect(inspectClipRange(rally, 'end', 60)).toEqual({ start: 11, end: 15 });
    expect(inspectClipRange({ start_time_seconds: 10, end_time_seconds: 30 }, 'full', 60)).toEqual({ start: 10, end: 14 });
    expect(calibrationFrameTimes(100, 3)).toEqual([10, 50, 90]);
  });
});

describe('overlay and frame helpers', () => {
  it('reads a JPEG size and draws numbered corners on a transparent image', () => {
    expect(jpegDimensions(fakeJpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(() => jpegDimensions(Buffer.from('not a jpeg'))).toThrow('INVALID_JPEG');
    const png = createCornersOverlayPng(320, 180, [[40, 40], [280, 40], [300, 160], [20, 160]]);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([320, 180]);
  });
});

describe('evidence commands', () => {
  let root = '';
  let runs: string[][];
  let store: EvidenceStore;
  let now: Date;
  let record: HistoryRecordV1;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-evidence-')));
    await writeFile(path.join(root, 'match.mp4'), 'video');
    runs = [];
    now = new Date('2026-12-16T10:00:00Z');
    store = new EvidenceStore({
      root: path.join(root, 'evidence'),
      media: async () => ({ ffmpeg: 'ffmpeg', encoder: 'libx264' }),
      // Writes what FFmpeg would: a JPEG frame at the output path.
      run: async (_executable, args) => {
        runs.push([...args]);
        const output = args.at(-1)!;
        await writeFile(output, output.endsWith('.jpg') ? fakeJpeg(1280, 720) : 'clip');
      },
      now: () => now,
    });
    record = {
      id: '11111111-1111-4111-8111-111111111111', analyzed_at: 'a',
      analysis: { video: { path: path.join(root, 'match.mp4'), duration_seconds: 60 }, rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 10, end_time_seconds: 14 }] },
    } as unknown as HistoryRecordV1;
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const handlers = () => createEvidenceCommandHandlers({
    store,
    manager: new CliJobManager({ directory: path.join(root, 'jobs') } as never),
    probe: async (filePath) => video(filePath),
    openAnalysis: async (id) => {
      if (id !== record.id) throw new Error('HISTORY_NOT_FOUND');
      return record;
    },
  });

  it('gives out calibration frames, then checks corners on one of them without changing anything', async () => {
    const frames = await handlers()['frames.calibration']!({ path: path.join(root, 'match.mp4'), count: 2 }) as Record<string, any>;
    expect(frames.frames).toEqual([
      expect.objectContaining({ time_seconds: 6, width: 1280, height: 720 }),
      expect.objectContaining({ time_seconds: 54, width: 1280, height: 720 }),
    ]);
    expect(store.contains(frames.frames[0].path)).toBe(true);
    const corners = { schema_version: 1, frame_width: 1280, frame_height: 720, points: [[266, 200], [586, 200], [700, 413], [153, 413]] };
    const check = await handlers()['calibration.check']!({ path: path.join(root, 'match.mp4'), corners, frame_path: frames.frames[0].path }) as Record<string, any>;
    expect(check).toMatchObject({ valid: true, problem: null, calibration: { video_width: 1920, points: { top_left: [399, 300] } } });
    expect(check.overlay_path).toMatch(/check\.jpg$/);
    // A frame path from elsewhere is refused.
    await expect((async () => handlers()['calibration.check']!({ path: path.join(root, 'match.mp4'), corners, frame_path: path.join(root, 'match.mp4') }))())
      .rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect((async () => handlers()['frames.calibration']!({ path: 'relative.mp4' }))()).rejects.toMatchObject({ code: 'invalid_arguments' });
  });

  it('shows the end of a rally as frames and a sheet, and limits clips per video', async () => {
    const shown = await handlers()['rallies.inspect']!({ analysis_id: record.id, rally_id: 'rally_001', frames: 4, sheet: true, clip: true }) as Record<string, any>;
    expect(shown.frames.map((frame: { time_seconds: number }) => frame.time_seconds)).toEqual([12.5, 13.167, 13.833, 14.5]);
    expect(shown.sheet).toMatchObject({ columns: 2, rows: 2 });
    expect(shown.clip).toEqual(expect.objectContaining({ start_seconds: 11, end_seconds: 15 }));
    // 60 s of video allows 30 s of clips a day: seven more four-second clips fit, the eighth does not.
    for (let index = 0; index < 6; index += 1) await handlers()['rallies.inspect']!({ analysis_id: record.id, rally_id: 'rally_001', frames: 1, clip: true });
    await expect((async () => handlers()['rallies.inspect']!({ analysis_id: record.id, rally_id: 'rally_001', frames: 1, clip: true }))())
      .rejects.toMatchObject({ code: 'conflict', details: { reason: 'evidence_budget', remaining_seconds: 2 } });
    await expect((async () => handlers()['rallies.inspect']!({ analysis_id: record.id, rally_id: 'rally_404' }))()).rejects.toMatchObject({ code: 'invalid_arguments' });
    // A day later the allowance is back and old sets are gone.
    const sets = await readdir(path.join(root, 'evidence'));
    for (const name of sets.filter((entry) => entry !== 'ledger.json')) await utimes(path.join(root, 'evidence', name), now, new Date(now.getTime() - 25 * 3600_000));
    now = new Date(now.getTime() + 25 * 3600_000);
    await handlers()['rallies.inspect']!({ analysis_id: record.id, rally_id: 'rally_001', frames: 1, clip: true });
    expect((await readdir(path.join(root, 'evidence'))).filter((name) => name !== 'ledger.json')).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(root, 'evidence', 'ledger.json'), 'utf8'))).toHaveLength(1);
    await expect(handlers()['evidence.clear']!({})).resolves.toEqual({ removed_sets: 1 });
  });
});
