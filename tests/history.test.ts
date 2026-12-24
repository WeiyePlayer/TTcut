import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHistoryCoverArgs, HistoryStore } from '../src/main/history';
import type { AnalysisResultV1, Calibration } from '../src/shared/contracts';
import { createCustomClipDraft, splitCustomClip } from '../src/domain/custom-clips';
import nativeVideo from './fixtures/native-silent-hdr.json';
import { nativeVideoSchema } from '../src/shared/native-contracts';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const value = await mkdtemp(path.join(tmpdir(), 'ttcut-history-'));
  temporaryDirectories.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const calibration: Calibration = {
  video_width: 1280,
  video_height: 720,
  points: {
    top_left: [400, 200],
    top_right: [880, 200],
    bottom_right: [1050, 620],
    bottom_left: [230, 620],
  },
};

function analysis(videoPath: string, rallyCount = 1): AnalysisResultV1 {
  return {
    schema_version: 1,
    video: {
      path: videoPath,
      duration_seconds: 30,
      width: 1280,
      height: 720,
      fps: 60,
      variable_frame_rate: false,
      video_codec: 'h264',
      audio_codec: 'aac',
      container: 'mp4',
    },
    rallies: Array.from({ length: rallyCount }, (_, index) => ({
      id: `rally_${String(index + 1).padStart(3, '0')}`,
      index: index + 1,
      bounce_count: 4,
      start_time_seconds: 2 + index * 5,
      end_time_seconds: 4 + index * 5,
    })),
  };
}

async function storeFixture() {
  const root = await temporaryDirectory();
  const source = path.join(root, '比赛视频.mp4');
  await writeFile(source, 'source-video', 'utf8');
  const store = new HistoryStore(path.join(root, 'history'), async (_input, output) => {
    await writeFile(output, 'jpeg-cover', 'utf8');
  });
  return { root, source, store };
}

describe('analysis history', () => {
  it('preserves every index entry when deferred records are promoted concurrently', async () => {
    const { store, root } = await storeFixture();
    const records = [];
    for (let index = 0; index < 8; index++) {
      const source = path.join(root, `${index}.mp4`);
      await writeFile(source, 'source');
      records.push(await store.upsert(analysis(source), calibration, false));
    }
    await Promise.all(records.map((record) => store.markVisible(record.id, 'analysis')));
    expect((await store.list()).map(({ record }) => record.id).sort()).toEqual(records.map((record) => record.id).sort());
  });

  it('keeps the successful history independent until a pending run completes', async () => {
    const { store, source } = await storeFixture();
    const previous = await store.upsert(analysis(source), calibration);
    const pending = await store.upsert(analysis(source, 2), calibration, false);
    expect(pending.id).not.toBe(previous.id);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([previous.id]);
    expect((await store.open(previous.id)).analysis.rallies).toHaveLength(1);
    await store.delete(pending.id);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([previous.id]);
    const retry = await store.upsert(analysis(source, 2), calibration, false);
    await store.markVisible(retry.id, 'export', `${source}.output.mp4`);
    const entries = await store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.record.id).toBe(retry.id);
    expect(entries[0]?.record.analysis.rallies).toHaveLength(2);
  });

  it('persists editor changes across store instances and concurrent export completion', async () => {
    const { store, root, source } = await storeFixture();
    const record = await store.upsert(analysis(source), calibration);
    const clips = createCustomClipDraft(record.analysis.rallies, 1.5, 0.5, 30, 60);
    clips[0]!.end -= 0.5;
    clips[0]!.score = { left: 11, right: 9, left_games: 2, right_games: 1 };
    clips[0]!.winner = 'right';
    const draft = { schema_version: 1 as const, clips, playbackMode: 'rallies' as const,
      scoreboard: { enabled: true, x: 0.6, y: 0.08, scale: 1.4, left_name: '林昀儒', right_name: '张本智和' },
      outputs: { combined_video: false, rally_videos: true, premiere_xml: false } };
    await Promise.all([store.saveCustomEditorDraft(record.id, draft), store.markVisible(record.id, 'export', 'output.mp4')]);
    const reopened = await new HistoryStore(path.join(root, 'history')).open(record.id);
    expect(reopened.custom_editor_draft).toEqual(draft);
    await store.saveCustomEditorDraft(record.id, { ...draft, playbackMode: 'loop' });
    expect((await store.open(record.id)).custom_editor_draft?.playbackMode).toBe('loop');
    expect(reopened.output_path).toBe('output.mp4');
    await expect(store.saveCustomEditorDraft(record.id, { ...draft, clips: [{ ...clips[0], end: 100 }] })).rejects.toThrow();
    expect((await store.open(record.id)).custom_editor_draft).toEqual({ ...draft, playbackMode: 'loop' });
    await store.saveCustomEditorDraft(record.id, { ...draft, clips: [] });
    expect((await store.open(record.id)).custom_editor_draft?.clips).toEqual([]);
    await store.flush();
    expect(store.hasPendingWrites()).toBe(false);
  });

  it('reopens split detected clips with shared source IDs and preserves score annotation state', async () => {
    const { store, root, source } = await storeFixture();
    const record = await store.upsert(analysis(source), calibration);
    const original = createCustomClipDraft(record.analysis.rallies, 1.5, 0.5, 30, 60);
    const target = original[0]!;
    const clips = splitCustomClip(original, target.clipId, (target.start + target.end) / 2, 'split_right', 60)!;
    clips[1]!.winner = 'left';
    const draft = { schema_version: 1 as const, clips, playbackMode: 'source' as const,
      outputs: { combined_video: true, rally_videos: false, premiere_xml: false } };
    await store.saveCustomEditorDraft(record.id, draft);
    const reopened = await new HistoryStore(path.join(root, 'history')).open(record.id);
    expect(reopened.custom_editor_draft).toEqual(draft);
    expect(reopened.analysis).toEqual(record.analysis);
    await expect(store.saveCustomEditorDraft(record.id, { ...draft, clips: [clips[0], { ...clips[1], clipId: clips[0]!.clipId }] })).rejects.toThrow('INVALID_CUSTOM_DRAFT');
  });

  it('extracts the first decoded frame without seeking or representative-frame filtering', () => {
    const args = buildHistoryCoverArgs('D:/比赛/输入.mp4', 'D:/缓存/封面.jpg');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('1');
    expect(args).not.toContain('-ss');
    expect(args.join(' ')).not.toContain('thumbnail');
    expect(args.slice(-2)).toEqual(['-y', 'D:/缓存/封面.jpg']);
  });

  it('replaces a draftless result of the same source fingerprint with a new version', async () => {
    const { store, source } = await storeFixture();
    const first = await store.upsert(analysis(source), calibration);
    const second = await store.upsert(analysis(source, 2), calibration);

    expect(second.id).not.toBe(first.id);
    const entries = await store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.record.id).toBe(second.id);
    expect(entries[0]?.record.analysis.rallies).toHaveLength(2);
    expect(entries[0]?.sourceStatus).toBe('available');
    await expect(readFile(entries[0]!.coverPath!, 'utf8')).resolves.toBe('jpeg-cover');
    await expect(store.open(first.id)).rejects.toThrow('HISTORY_RECORD_INVALID');
  });

  it('treats a changed file fingerprint as a new source and disables the stale entry', async () => {
    const { store, source } = await storeFixture();
    const first = await store.upsert(analysis(source), calibration);
    await writeFile(source, 'source-video-replaced', 'utf8');
    const second = await store.upsert(analysis(source), calibration);

    expect(second?.id).not.toBe(first?.id);
    const entries = await store.list();
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.record.id === second?.id)?.sourceStatus).toBe('available');
    expect(entries.find((entry) => entry.record.id === first?.id)?.sourceStatus).toBe('changed');
    await expect(store.open(first!.id)).rejects.toThrow('HISTORY_SOURCE_CHANGED');
  });

  it('persists deferred analysis without showing it until export completes', async () => {
    const { store, source } = await storeFixture();
    const hidden = await store.upsert(analysis(source), calibration, false);
    expect(await store.list()).toEqual([]);
    expect((await store.findBySource(source))?.id).toBe(hidden.id);

    await store.markVisible(hidden.id, 'export', `${source}.output.mp4`);
    const entries = await store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.record).toMatchObject({
      id: hidden.id,
      visible_in_history: true,
      completion_kind: 'export',
      output_path: `${source}.output.mp4`,
    });
  });

  it('stores a zero-rally analysis and never deletes the source file', async () => {
    const { store, source } = await storeFixture();
    const emptyRecord = await store.upsert(analysis(source, 0), calibration);
    expect(emptyRecord?.analysis.rallies).toEqual([]);
    expect(await store.list()).toHaveLength(1);
    await store.delete(emptyRecord!.id);
    expect(await store.list()).toEqual([]);
    await expect(stat(source)).resolves.toMatchObject({ size: 12 });

    const record = await store.upsert(analysis(source), calibration);
    await store.delete(record!.id);
    expect(await store.list()).toEqual([]);
    await expect(stat(source)).resolves.toMatchObject({ size: 12 });

    await store.upsert(analysis(source), calibration);
    await store.clear();
    expect(await store.list()).toEqual([]);
    await expect(stat(source)).resolves.toMatchObject({ size: 12 });
  });

  it('keeps a missing source visible but refuses to activate it', async () => {
    const { store, source } = await storeFixture();
    const record = await store.upsert(analysis(source), calibration);
    await rm(source);
    expect((await store.list())[0]?.sourceStatus).toBe('missing');
    await expect(store.open(record!.id)).rejects.toThrow('HISTORY_SOURCE_MISSING');
  });

  it.skipIf(process.platform !== 'win32')('opens legacy CFR history and records export completion when only the cache is missing', async () => {
    const { store, source, root } = await storeFixture();
    const result = analysis(source);
    result.source_video = { ...result.video, variable_frame_rate: true };
    result.video = { ...result.video, path: path.join(root, 'deleted-cfr.mp4') };
    result.processing = { mode: 'normalized_cfr', target_fps_ratio: '60/1', encoder: 'libx264', warning_code: null };
    const record = await store.upsert(result, calibration);
    expect((await store.open(record.id)).analysis).toEqual(result);
    await store.markVisible(record.id, 'export', path.join(root, 'output.mp4'));
    const reopened = await store.open(record.id);
    expect(reopened.completion_kind).toBe('export');
    expect(reopened.analysis).toEqual(result);
    await rm(source);
    await expect(store.open(record.id)).rejects.toThrow('HISTORY_SOURCE_MISSING');
  });

  it.skipIf(process.platform !== 'win32')('keeps missing-cache validation for histories outside the legacy recovery policy', async () => {
    const { store, source, root } = await storeFixture();
    const result = analysis(source);
    result.source_video = { ...result.video, variable_frame_rate: true };
    result.video = { ...result.video, path: path.join(root, 'deleted-cfr.mp4'),
      media_fidelity: { hdr: 'sdr', bit_depth: 8, chroma: '420', mastering_display: null, max_cll: null } };
    result.processing = { mode: 'normalized_cfr', target_fps_ratio: '60/1', encoder: 'libx264', warning_code: null };
    const record = await store.upsert(result, calibration);
    await expect(store.open(record.id)).rejects.toThrow('HISTORY_PROCESSING_MEDIA_MISSING');
  });

  it.each(['win32', 'darwin'])('exports from the verified original when a %s CFR cache is missing without changing stored history', async (platform) => {
    const actualPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const { store, source, root } = await storeFixture();
      const result = analysis(source);
      result.source_video = { ...result.video, variable_frame_rate: true, fps: 30000 / 1001,
        nominal_fps: 30000 / 1001, nominal_fps_ratio: '30000/1001' };
      result.video = { ...result.video, path: path.join(root, 'deleted-cfr.mp4'),
        media_fidelity: { hdr: 'sdr', bit_depth: 8, chroma: '420', mastering_display: null, max_cll: null },
        ...(platform === 'darwin' ? { native_video: nativeVideoSchema.parse(nativeVideo) } : {}) };
      result.processing = { mode: 'normalized_cfr', target_fps_ratio: '60/1', encoder: 'libx264', warning_code: null };
      const record = await store.upsert(result, calibration);
      const file = path.join(root, 'history/records', `${record.id}.json`);
      const before = await readFile(file, 'utf8');
      await expect(store.open(record.id)).rejects.toThrow('HISTORY_PROCESSING_MEDIA_MISSING');
      const exported = await store.open(record.id, { purpose: 'export' });
      expect(exported.analysis.video).toEqual(result.source_video);
      expect(exported.analysis.processing).toBeUndefined();
      expect(exported.analysis.rallies).toEqual(result.rallies);
      expect(await readFile(file, 'utf8')).toBe(before);
      const output = path.join(root, 'output.mp4');
      await store.markVisible(record.id, 'export', output);
      const persisted = JSON.parse(await readFile(file, 'utf8'));
      expect(persisted.analysis).toEqual(result);
      expect(persisted.output_path).toBe(output);
      await writeFile(source, 'changed-source');
      await expect(store.open(record.id, { purpose: 'export' })).rejects.toThrow('HISTORY_SOURCE_CHANGED');
    } finally {
      Object.defineProperty(process, 'platform', { value: actualPlatform });
    }
  });

  it('isolates cached record mutations and invalidates cache on update', async () => {
    const { store, source } = await storeFixture();
    const record = await store.upsert(analysis(source), calibration);
    const first = await store.open(record!.id);
    const originalStart = first.analysis.rallies[0]!.start_time_seconds;
    first.analysis.rallies[0]!.start_time_seconds = 999;

    const second = await store.open(record!.id);
    expect(second.analysis.rallies[0]!.start_time_seconds).toBe(originalStart);

    await store.markVisible(record!.id, 'export', '/tmp/updated.mp4');
    const afterUpdate = await store.open(record!.id);
    expect(afterUpdate.output_path).toBe('/tmp/updated.mp4');
  });
});
