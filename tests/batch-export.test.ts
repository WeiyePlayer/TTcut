import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '../src/shared/api';
import { batchExportRequestSchema, type AnalysisResultV1, type HistoryRecordV1 } from '../src/shared/contracts';

const state = vi.hoisted(() => ({
  records: new Map<string, HistoryRecordV1>(),
  events: [] as AppEvent[],
  run: vi.fn(),
  validate: vi.fn(),
  open: vi.fn(),
  markVisible: vi.fn().mockResolvedValue(undefined),
  probe: vi.fn(),
  videos: '',
}));
vi.mock('electron', () => ({ dialog: {}, app: { getPath: (name: string) => (name === 'videos' || name === 'userData' ? state.videos : '') } }));
vi.mock('../src/main/logger', () => ({ logLine: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/main/history', () => ({ getHistoryStore: () => ({ open: state.open, markVisible: state.markVisible }) }));
vi.mock('../src/main/media-protocol', () => ({ registerMediaPath: (value: string) => `media:${value}` }));
vi.mock('../src/main/probe', () => ({ probeVideo: state.probe }));
vi.mock('../src/main/components', () => ({ resolveUsableMediaComponents: vi.fn().mockResolvedValue({
  ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', mediaEncoder: 'libx264',
}) }));
vi.mock('../src/main/export', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/export')>(),
  assertExportPreconditions: vi.fn().mockResolvedValue(undefined),
  runFfmpeg: state.run,
  validateExportOutput: state.validate,
}));

import { startBatchExport } from '../src/main/batch-export';
import { logLine } from '../src/main/logger';
import { assertExportPreconditions } from '../src/main/export';
import { cancelAllTasksAndWait, cancelTask, hasActiveTasks } from '../src/main/processes';

const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const selection = { mode: 'all', pre_roll_seconds: 1.5, post_roll_seconds: 0.5 } as const;
const request = { items: ids.map((analysis_id) => ({ analysis_id, selection })) };
// chmod cannot make a directory read-only on Windows, and root ignores mode bits.
const readOnlyDirectoriesEnforced = process.platform !== 'win32' && process.getuid?.() !== 0;
const windowStub = { isDestroyed: () => false, webContents: { send: (_channel: string, event: AppEvent) => {
  if (event.type === 'batch-export-result' || event.type === 'error') expect(hasActiveTasks()).toBe(false);
  state.events.push(event);
} } } as unknown as BrowserWindow;

describe('batch export task', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-batch-test-'));
    state.videos = await mkdtemp(path.join(tmpdir(), 'ttcut-batch-videos-'));
    vi.mocked(assertExportPreconditions).mockClear();
    state.events.length = 0;
    state.records.clear();
    state.markVisible.mockClear();
    state.probe.mockReset().mockImplementation(async (file: string) => {
      const record = [...state.records.values()].find((item) => item.analysis.video.path === file);
      if (!record) throw new Error('INPUT_MOVED');
      return { ...record.analysis.video, media_fidelity: { hdr: 'sdr', bit_depth: 8, chroma: '420', mastering_display: null, max_cll: null } };
    });
    state.open.mockReset().mockImplementation(async (id: string) => state.records.get(id));
    state.run.mockReset().mockImplementation(async (_window, _id, _exe, args: string[]) => {
      if (args.at(-1) !== '-') await writeFile(args.at(-1)!, 'validated-video');
    });
    state.validate.mockReset().mockImplementation(async (_file, _timing, profile) => ({ metadata: profile }));
    for (const [index, id] of ids.entries()) {
      const source = path.join(root, `video-${index}.mp4`);
      const analysis: AnalysisResultV1 = {
        schema_version: 1,
        video: { path: source, duration_seconds: 8, width: 320, height: 180, fps: 30,
          variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' },
        rallies: [{ id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 2, end_time_seconds: 3 }],
      };
      state.records.set(id, { id, analysis, source: { path: source, name: path.basename(source), size: 1, modified_time_ms: 1 } } as HistoryRecordV1);
    }
  });
  afterEach(async () => {
    await cancelAllTasksAndWait();
    await chmod(root, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await rm(state.videos, { recursive: true, force: true });
  });

  it('rejects empty, duplicate, custom and path-bearing requests before reserving a task', async () => {
    for (const value of [
      { items: [] }, { items: [request.items[0], request.items[0]] },
      { items: [{ analysis_id: ids[0], selection: { mode: 'custom', segments: [] } }] },
      { ...request, outputPath: 'C:\\arbitrary.mp4' },
    ]) {
      expect(batchExportRequestSchema.safeParse(value).success).toBe(false);
      await expect(startBatchExport(windowStub, value)).rejects.toThrow();
      expect(hasActiveTasks()).toBe(false);
    }
  });

  it('reserves the task before reading history and accepts cancellation during that read', async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    state.open.mockImplementation(async (id: string) => { await wait; return state.records.get(id); });
    const taskId = await startBatchExport(windowStub, request);
    expect(hasActiveTasks()).toBe(true);
    await expect(startBatchExport(windowStub, request)).rejects.toThrow('TASK_BUSY');
    await cancelTask(taskId);
    release();
    await vi.waitFor(() => expect(state.events).toContainEqual(expect.objectContaining({ type: 'error', code: 'EXPORT_CANCELLED' })));
    expect(state.run).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('skips empty sources and names the output after the first source that contributes rallies', async () => {
    state.records.get(ids[0]!)!.analysis.rallies = [];
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(true));
    const result = state.events.find((event) => event.type === 'batch-export-result')!;
    if (result.type !== 'batch-export-result') throw new Error('Missing result');
    expect(result.data.outputPath).toBe(path.join(root, 'video-1_TTcut_合并集锦.mp4'));
    expect(result.data.skippedAnalysisIds).toEqual([ids[0]]);
    if (process.platform === 'win32') {
      expect(state.probe).toHaveBeenCalledExactlyOnceWith(state.records.get(ids[1]!)!.analysis.video.path, expect.any(AbortSignal));
    } else {
      expect(state.probe).not.toHaveBeenCalled();
    }
    expect(state.records.get(ids[1]!)!.analysis.video.media_fidelity).toBeUndefined();
    expect(await readdir(root)).toEqual(['video-1_TTcut_合并集锦.mp4']);
    const segmentCalls = state.run.mock.calls.filter((call) => call[6]?.segmentIndex);
    expect(segmentCalls).toHaveLength(1);
    expect(segmentCalls[0]![3]).toContain(state.records.get(ids[1]!)!.analysis.video.path);
  });

  describe.skipIf(process.platform !== 'darwin')('macOS hardware encoding', () => {
    beforeEach(async () => {
      await writeFile(path.join(state.videos, 'settings.json'), JSON.stringify({ mac_hardware_encode: true }));
      for (const record of state.records.values()) {
        Object.assign(record.analysis.video, { pixel_format: 'yuv420p', rotation: 0, color_range: 'tv', color_space: 'bt709' });
      }
    });

    it('retries both sources in software even when the hardware failure cannot be logged', async () => {
      vi.mocked(logLine).mockRejectedValueOnce(new Error('EACCES'));
      state.run.mockImplementationOnce(async (_window, _id, _exe, args: string[]) => writeFile(args.at(-1)!, 'first'))
        .mockRejectedValueOnce(Object.assign(new Error('EXPORT_FAILED'), { stderrTail: '[h264_videotoolbox] cannot encode' }));
      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex).map(call => call[3] as string[]);
      expect(logLine).toHaveBeenCalledWith(expect.any(String), 'WARN', expect.stringContaining('VideoToolbox'));
      expect(segments.map(args => args[args.indexOf('-c:v') + 1])).toEqual([
        'h264_videotoolbox', 'h264_videotoolbox', 'libx264', 'libx264',
      ]);
      expect(await readdir(root)).toEqual(['video-0_TTcut_合并集锦.mp4']);
    });

    it.each([1, 2, 4, 5])('sets one HEVC reordering policy when the last segment has %i frames', async frames => {
      for (const record of state.records.values()) record.analysis.video.video_codec = 'hevc';
      const last = state.records.get(ids[1]!)!.analysis;
      last.video.duration_seconds = frames / 30;
      Object.assign(last.rallies[0]!, { start_time_seconds: 0, end_time_seconds: frames / 30 });
      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex).map(call => call[3] as string[]);
      expect(segments).toHaveLength(2);
      for (const args of segments) {
        expect(args[args.indexOf('-q:v') + 1]).toBe('60');
        expect(args[args.indexOf('-bf') + 1]).toBe(frames < 5 ? '0' : '2');
      }
    });

    it('restarts HEVC without B-frames when a segment actually contains only two frames', async () => {
      for (const record of state.records.values()) record.analysis.video.video_codec = 'hevc';
      state.validate.mockResolvedValueOnce({ metadata: { frame_count: 90 } })
        .mockResolvedValueOnce({ metadata: { frame_count: 2 } });
      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex).map(call => call[3] as string[]);
      expect(segments.map(args => args[args.indexOf('-bf') + 1])).toEqual(['2', '2', '0', '0']);
      expect(segments.every(args => args.includes('hevc_videotoolbox'))).toBe(true);
      expect(await readdir(root)).toEqual(['video-0_TTcut_合并集锦.mp4']);
    });

    it('re-encodes both HDR10 sources with libx265 if the second segment loses MaxCLL', async () => {
      const { validateExportOutput } = await vi.importActual<typeof import('../src/main/export')>('../src/main/export');
      const fidelity = { hdr: 'hdr10', bit_depth: 10, chroma: '420', mastering_display: null, max_cll: '1000,400' };
      for (const record of state.records.values()) {
        Object.assign(record.analysis.video, {
          video_codec: 'hevc', pixel_format: 'yuv420p10le', color_space: 'bt2020nc',
          color_primaries: 'bt2020', color_transfer: 'smpte2084', media_fidelity: fidelity,
        });
      }
      state.validate.mockResolvedValueOnce({ metadata: { frame_count: 90 } }).mockImplementationOnce(async (file, timing, profile) => {
        await writeFile(file, Buffer.alloc(1024));
        state.probe.mockResolvedValueOnce({ ...profile, media_fidelity: { ...fidelity, max_cll: null } });
        return validateExportOutput(file, timing, profile, 'normalized');
      });

      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      expect(logLine).toHaveBeenCalledWith(expect.any(String), 'WARN', expect.stringContaining('EXPORT_HDR_METADATA_LOST'));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex).map(call => call[3] as string[]);
      expect(segments.map(args => args[args.indexOf('-c:v') + 1])).toEqual([
        'hevc_videotoolbox', 'hevc_videotoolbox', 'libx265', 'libx265',
      ]);
      expect(await readdir(root)).toEqual(['video-0_TTcut_合并集锦.mp4']);
    });

    it('keeps hardware encoding after normalizing rotation and missing color tags', async () => {
      Object.assign(state.records.get(ids[1]!)!.analysis.video, { rotation: 90, color_space: null, color_range: null });
      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex);
      expect(segments).toHaveLength(2);
      for (const call of segments) expect(call[3]).toContain('h264_videotoolbox');
    });

    it('keeps H.264 10-bit batches on the software encoder', async () => {
      for (const record of state.records.values()) record.analysis.video.pixel_format = 'yuv420p10le';
      await startBatchExport(windowStub, request);
      await vi.waitFor(() => expect(state.events.some(e => e.type === 'batch-export-result')).toBe(true));
      const segments = state.run.mock.calls.filter(call => call[6]?.segmentIndex);
      expect(segments).toHaveLength(2);
      for (const call of segments) expect(call[3]).toContain('libx264');
    });
  });

  it('returns an empty-selection error without publishing a file', async () => {
    state.records.forEach((record) => { record.analysis.rallies = []; });
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events).toContainEqual(expect.objectContaining({ type: 'error', code: 'BATCH_EXPORT_EMPTY' })));
    expect(state.probe).not.toHaveBeenCalled();
    expect(state.run).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('retains a cached deferred analysis without assigning the merged output to its history', async () => {
    state.records.get(ids[0]!)!.visible_in_history = false;
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(true));
    expect(state.markVisible).toHaveBeenCalledExactlyOnceWith(ids[0], 'analysis');
  });

  it('skips an empty highlight selection but does not suppress an incompatible criterion', async () => {
    const highlight = { mode: 'highlight', criterion: { kind: 'bounce_count', threshold: 7 }, pre_roll_seconds: 1.5, post_roll_seconds: 0.5 };
    await startBatchExport(windowStub, { items: [{ analysis_id: ids[0], selection: highlight }, request.items[1]] });
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(true));
    const result = state.events.find((event) => event.type === 'batch-export-result');
    expect(result).toMatchObject({ data: { skippedAnalysisIds: [ids[0]] } });
    state.events.length = 0;
    await startBatchExport(windowStub, { items: [{ analysis_id: ids[0], selection: {
      ...highlight, criterion: { kind: 'duration_tier', tier: 'rally' },
    } }] });
    await vi.waitFor(() => expect(state.events).toContainEqual(expect.objectContaining({ type: 'error', code: 'INVALID_HIGHLIGHT_CRITERION' })));
  });

  it('does not publish a partial batch after a segment fails', async () => {
    state.run.mockImplementationOnce(async (_window, _id, _exe, args: string[]) => { await writeFile(args.at(-1)!, 'segment'); })
      .mockRejectedValueOnce(new Error('segment failed'));
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'error')).toBe(true));
    expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it('fully decodes before success and increments output collisions without replacing files', async () => {
    const original = path.join(root, 'video-0_TTcut_合并集锦.mp4');
    await writeFile(original, 'keep-me');
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(true));
    expect(state.run.mock.calls.at(-1)![3]).toEqual(expect.arrayContaining(['-xerror', '-f', 'null']));
    expect(await readFile(original, 'utf8')).toBe('keep-me');
    expect(await readdir(root)).toEqual(['video-0_TTcut_合并集锦.mp4', 'video-0_TTcut_合并集锦_2.mp4']);
  });

  it('writes into the source directory and leaves Movies/TTcut untouched when the source is writable', async () => {
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result')).toBe(true));
    expect(vi.mocked(assertExportPreconditions).mock.calls[0]![1]).toBe(root);
    expect(await readdir(root)).toEqual(['video-0_TTcut_合并集锦.mp4']);
    expect(await readdir(state.videos)).toEqual([]);
  });

  it.skipIf(!readOnlyDirectoriesEnforced)('publishes into Movies/TTcut with its temporary files there when the source directory is read-only', async () => {
    const fallback = path.join(state.videos, 'TTcut');
    await chmod(root, 0o555);
    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result' || event.type === 'error')).toBe(true));
    const result = state.events.find((event) => event.type === 'batch-export-result');
    expect(result).toMatchObject({ data: { outputPath: path.join(fallback, 'video-0_TTcut_合并集锦.mp4') } });
    expect(vi.mocked(assertExportPreconditions).mock.calls[0]![1]).toBe(fallback);
    const segmentOutputs = state.run.mock.calls.filter((call) => call[6]?.segmentIndex).map((call) => (call[3] as string[]).at(-1)!);
    expect(segmentOutputs.length).toBeGreaterThan(0);
    for (const segment of segmentOutputs) expect(path.dirname(path.dirname(segment))).toBe(fallback);
    expect(await readdir(fallback)).toEqual(['video-0_TTcut_合并集锦.mp4']);
    expect(await readdir(root)).toEqual([]);
  });

  it('names and places the merged video after the first record that contributes rallies', async () => {
    const [skippedId, contributingId] = ids;
    state.records.get(skippedId!)!.analysis.rallies = [];
    const other = path.join(root, 'other');
    await mkdir(other);
    const contributing = state.records.get(contributingId!)!;
    const source = path.join(other, 'video-1.mp4');
    contributing.analysis.video.path = source;
    contributing.source = { ...contributing.source, path: source, name: 'video-1.mp4' };

    await startBatchExport(windowStub, request);
    await vi.waitFor(() => expect(state.events.some((event) => event.type === 'batch-export-result' || event.type === 'error')).toBe(true));

    expect(state.events.find((event) => event.type === 'batch-export-result')).toMatchObject({
      data: { outputPath: path.join(other, 'video-1_TTcut_合并集锦.mp4'), skippedAnalysisIds: [skippedId] },
    });
    expect(vi.mocked(assertExportPreconditions).mock.calls[0]![1]).toBe(other);
    expect(await readdir(root)).toEqual(['other']);
  });
});
