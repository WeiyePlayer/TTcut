import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const media = vi.hoisted(() => ({ removed: [] as string[] }));
vi.mock('../src/main/processing-media', () => ({
  processingCachePath: (value: { processing?: { mode: string }; video: { path: string } }) =>
    value.processing?.mode === 'normalized_cfr' ? path.dirname(value.video.path) : null,
  removeProcessingCache: async (value: { video: { path: string } }) => { media.removed.push(path.dirname(value.video.path)); },
  clearProcessingMediaCache: async () => undefined,
}));
import { HistoryStore, historySourceKey } from '../src/main/history';
import type { AnalysisResultV1, Calibration, CustomEditorDraft } from '../src/shared/contracts';
import { createCustomClipDraft } from '../src/domain/custom-clips';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  media.removed.length = 0;
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const calibration: Calibration = {
  video_width: 1280,
  video_height: 720,
  points: { top_left: [400, 200], top_right: [880, 200], bottom_right: [1050, 620], bottom_left: [230, 620] },
};

function analysis(videoPath: string, rallyCount = 1): AnalysisResultV1 {
  return {
    schema_version: 1,
    video: {
      path: videoPath, duration_seconds: 60, width: 1280, height: 720, fps: 60,
      variable_frame_rate: false, video_codec: 'h264', audio_codec: 'aac', container: 'mp4',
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

function refinedDraft(result: AnalysisResultV1): CustomEditorDraft {
  const clips = createCustomClipDraft(result.rallies, 1.5, 0.5, result.video.duration_seconds, 60);
  clips[0]!.end -= 0.5;
  clips[0]!.score = { left: 11, right: 9, left_games: 2, right_games: 1 };
  clips[0]!.winner = 'right';
  return {
    schema_version: 1, clips, playbackMode: 'rallies',
    scoreboard: { enabled: true, x: 0.6, y: 0.08, scale: 1.4, left_name: '甲', right_name: '乙' },
    outputs: { combined_video: false, rally_videos: true, premiere_xml: false },
  };
}

async function storeFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'ttcut-history-versions-'));
  temporaryDirectories.push(root);
  const source = path.join(root, '周六比赛.mp4');
  await writeFile(source, 'source-video', 'utf8');
  const historyRoot = path.join(root, 'history');
  const store = new HistoryStore(historyRoot, async (_input, output) => { await writeFile(output, 'jpeg-cover', 'utf8'); });
  return { root, source, store, historyRoot };
}

async function recordIds(historyRoot: string): Promise<string[]> {
  return (await readdir(path.join(historyRoot, 'records'))).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort();
}

async function failIndexWrites(): Promise<void> {
  const prototype = HistoryStore.prototype as unknown as { writeJsonAtomic: (target: string, value: unknown) => Promise<void> };
  const original = prototype.writeJsonAtomic;
  vi.spyOn(prototype, 'writeJsonAtomic').mockImplementation(async function (this: unknown, target: string, value: unknown) {
    if (path.basename(target) === 'index.json') throw new Error('DISK_FULL');
    return original.call(this, target, value);
  });
}

describe('history versions', () => {
  it('saves a CLI draft only over the revision it was read at, and counts revisions', async () => {
    const { store, source } = await storeFixture();
    const record = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(record.analysis);
    await expect(store.saveCustomEditorDraft(record.id, draft, { expectedRevision: 1 })).rejects.toMatchObject({ message: 'DRAFT_REVISION_CONFLICT', currentRevision: null });
    await expect(store.saveCustomEditorDraft(record.id, draft, { expectedRevision: null })).resolves.toBe(1);
    // The desktop page saves without a revision, as before.
    await expect(store.saveCustomEditorDraft(record.id, draft)).resolves.toBe(2);
    await expect(store.saveCustomEditorDraft(record.id, draft, { expectedRevision: 1 })).rejects.toMatchObject({ currentRevision: 2 });
    await expect(store.saveCustomEditorDraft(record.id, draft, { expectedRevision: 2 })).resolves.toBe(3);
    expect((await store.open(record.id)).draft_revision).toBe(3);
  });

  it('keeps a refined draft when the same source is analyzed again visibly', async () => {
    const { store, source, root } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(refined.analysis);
    await store.saveCustomEditorDraft(refined.id, draft);

    const rerun = await store.upsert(analysis(source, 2), calibration);

    expect(rerun.id).not.toBe(refined.id);
    expect(rerun.custom_editor_draft).toBeUndefined();
    expect((await store.list()).map(({ record }) => record.id)).toEqual([rerun.id, refined.id]);
    const reopened = await new HistoryStore(path.join(root, 'history')).open(refined.id);
    expect(reopened.custom_editor_draft).toEqual(draft);
    expect(reopened.analysis.rallies).toHaveLength(3);
  });

  it('keeps a refined draft when a batch analysis of the same source is promoted', async () => {
    const { store, source } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(refined.analysis);
    await store.saveCustomEditorDraft(refined.id, draft);

    const analysisOnly = await store.upsert(analysis(source, 2), calibration, false);
    await store.markVisible(analysisOnly.id, 'analysis');
    const exported = await store.upsert(analysis(source, 4), calibration, false);
    await store.markVisible(exported.id, 'export', `${source}.batch.mp4`);

    // The draftless analysis-only version is superseded by the newer export.
    expect((await store.list()).map(({ record }) => record.id)).toEqual([exported.id, refined.id]);
    expect((await store.open(refined.id)).custom_editor_draft).toEqual(draft);
  });

  it('keeps every draft version but only the newest draftless result', async () => {
    const { store, source, historyRoot } = await storeFixture();
    const first = await store.upsert(analysis(source, 2), calibration);
    await store.saveCustomEditorDraft(first.id, refinedDraft(first.analysis));
    const plain = await store.upsert(analysis(source, 2), calibration);
    const second = await store.upsert(analysis(source, 3), calibration);
    await store.saveCustomEditorDraft(second.id, refinedDraft(second.analysis));
    const latest = await store.upsert(analysis(source, 4), calibration);

    expect((await store.list()).map(({ record }) => record.id)).toEqual([latest.id, second.id, first.id]);
    expect(await recordIds(historyRoot)).not.toContain(plain.id);
  });

  it('keeps the newest non-empty draftless result after a zero-rally rerun', async () => {
    const { store, source } = await storeFixture();
    const older = await store.upsert(analysis(source, 1), calibration);
    const usable = await store.upsert(analysis(source, 5), calibration);
    const empty = await store.upsert(analysis(source, 0), calibration);

    expect((await store.list()).map(({ record }) => record.id)).toEqual([empty.id, usable.id]);
    await expect(store.open(older.id)).rejects.toThrow('HISTORY_RECORD_INVALID');

    const emptyAgain = await store.upsert(analysis(source, 0), calibration);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([emptyAgain.id, usable.id]);

    const recovered = await store.upsert(analysis(source, 6), calibration);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([recovered.id]);
  });

  it('does not prune other versions when an older version is exported again', async () => {
    const { store, source } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(refined.analysis);
    await store.saveCustomEditorDraft(refined.id, draft);
    const latest = await store.upsert(analysis(source, 2), calibration);

    await store.markVisible(refined.id, 'export', `${source}.again.mp4`);
    await store.markVisible(latest.id, 'export', `${source}.latest.mp4`);

    const ids = (await store.list()).map(({ record }) => record.id).sort();
    expect(ids).toEqual([latest.id, refined.id].sort());
    expect((await store.open(refined.id)).custom_editor_draft).toEqual(draft);
    expect((await store.open(refined.id)).output_path).toBe(`${source}.again.mp4`);
  });

  it('leaves pending runs and other sources untouched while pruning', async () => {
    const { store, source, root } = await storeFixture();
    const other = path.join(root, 'other.mp4');
    await writeFile(other, 'other-video');
    const otherRecord = await store.upsert(analysis(other), calibration);
    const pending = await store.upsert(analysis(source, 2), calibration, false);
    await store.upsert(analysis(source), calibration);
    const latest = await store.upsert(analysis(source, 3), calibration);

    expect((await store.list()).map(({ record }) => record.id)).toEqual([latest.id, otherRecord.id]);
    expect((await store.open(pending.id)).visible_in_history).toBe(false);
  });

  it('keeps the previous versions and rolls back the new record when the index commit fails', async () => {
    const { store, source, historyRoot } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(refined.analysis);
    await store.saveCustomEditorDraft(refined.id, draft);
    const plain = await store.upsert(analysis(source, 2), calibration);
    const before = await recordIds(historyRoot);

    await failIndexWrites();
    await expect(store.upsert(analysis(source, 4), calibration)).rejects.toThrow('DISK_FULL');
    vi.restoreAllMocks();

    expect(await recordIds(historyRoot)).toEqual(before);
    const reopened = new HistoryStore(historyRoot);
    expect((await reopened.list()).map(({ record }) => record.id)).toEqual([plain.id, refined.id]);
    expect((await reopened.open(refined.id)).custom_editor_draft).toEqual(draft);
  });

  it('keeps the record hidden and other versions intact when promotion cannot commit the index', async () => {
    const { store, source, historyRoot } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    await store.saveCustomEditorDraft(refined.id, refinedDraft(refined.analysis));
    const plain = await store.upsert(analysis(source, 2), calibration);
    const pending = await store.upsert(analysis(source, 4), calibration, false);

    await failIndexWrites();
    await expect(store.markVisible(pending.id, 'export', `${source}.out.mp4`)).rejects.toThrow('DISK_FULL');
    vi.restoreAllMocks();

    const persisted = JSON.parse(await readFile(path.join(historyRoot, 'records', `${pending.id}.json`), 'utf8'));
    expect(persisted.visible_in_history).toBe(false);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([plain.id, refined.id]);
  });

  it('recovers every surviving version from records when the index is corrupt or missing entries', async () => {
    const { store, source, historyRoot } = await storeFixture();
    const refined = await store.upsert(analysis(source, 3), calibration);
    const draft = refinedDraft(refined.analysis);
    await store.saveCustomEditorDraft(refined.id, draft);
    const latest = await store.upsert(analysis(source, 2), calibration);

    await writeFile(path.join(historyRoot, 'index.json'), '{ not json');
    const rebuilt = new HistoryStore(historyRoot);
    expect((await rebuilt.list()).map(({ record }) => record.id).sort()).toEqual([latest.id, refined.id].sort());
    expect((await rebuilt.open(refined.id)).custom_editor_draft).toEqual(draft);

    // A later commit still respects the draft after the index was rebuilt.
    const next = await rebuilt.upsert(analysis(source, 5), calibration);
    expect((await rebuilt.list()).map(({ record }) => record.id)).toEqual([next.id, refined.id]);
  });

  it('removes a pruned version cache only when no surviving version references it', async () => {
    const { store, source, root } = await storeFixture();
    const cached = (cache: string, rallyCount: number): AnalysisResultV1 => {
      const result = analysis(source, rallyCount);
      return { ...result, source_video: result.video,
        video: { ...result.video, path: path.join(root, cache, 'media.mp4') },
        processing: { mode: 'normalized_cfr', target_fps_ratio: '60/1', encoder: 'libx264', warning_code: null } };
    };
    for (const cache of ['shared', 'own', 'newest']) {
      await mkdir(path.join(root, cache));
      await writeFile(path.join(root, cache, 'media.mp4'), 'cfr-media');
    }
    const refined = await store.upsert(cached('shared', 3), calibration);
    await store.saveCustomEditorDraft(refined.id, refinedDraft(refined.analysis));
    await store.upsert(cached('shared', 2), calibration);
    await store.upsert(cached('own', 2), calibration);
    expect(media.removed).toEqual([]);
    await store.upsert(cached('newest', 2), calibration);
    expect(media.removed).toEqual([path.join(root, 'own')]);
  });

  it('records export and draft times without changing the analysis time or order', async () => {
    const { store, source } = await storeFixture();
    const older = await store.upsert(analysis(source, 3), calibration);
    await store.saveCustomEditorDraft(older.id, refinedDraft(older.analysis));
    const newer = await store.upsert(analysis(source, 2), calibration);
    const before = await store.open(older.id);
    expect(before.draft_revision).toBe(1);
    expect(before.draft_saved_at).toBeDefined();

    await store.markVisible(older.id, 'export', `${source}.again.mp4`);
    await store.saveCustomEditorDraft(older.id, { ...refinedDraft(older.analysis), playbackMode: 'loop' });

    const after = await store.open(older.id);
    expect(after.analyzed_at).toBe(older.analyzed_at);
    expect(after.exported_at).toBeDefined();
    expect(after.completion_kind).toBe('export');
    expect(after.draft_revision).toBe(2);
    expect(after.draft_saved_at! >= before.draft_saved_at!).toBe(true);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([newer.id, older.id]);
  });

  it('commits a pending run when its first draft is saved', async () => {
    const { store, source } = await storeFixture();
    const plain = await store.upsert(analysis(source), calibration);
    const pending = await store.upsert(analysis(source, 2), calibration, false);
    const draft = refinedDraft(pending.analysis);

    await store.saveCustomEditorDraft(pending.id, draft);

    const promoted = await store.open(pending.id);
    expect(promoted.visible_in_history).toBe(true);
    expect(promoted.custom_editor_draft).toEqual(draft);
    expect((await store.list()).map(({ record }) => record.id)).toEqual([pending.id]);
    await expect(store.open(plain.id)).rejects.toThrow('HISTORY_RECORD_INVALID');
  });

  it('lets task cleanup delete only its own draftless pending record', async () => {
    const { store, source } = await storeFixture();
    const visible = await store.upsert(analysis(source, 3), calibration);
    const pending = await store.upsert(analysis(source, 2), calibration, false);

    expect(await store.deletePendingAnalysis(visible.id)).toBe(false);
    expect(await store.deletePendingAnalysis(pending.id)).toBe(true);
    expect(await store.deletePendingAnalysis(pending.id)).toBe(false);

    expect((await store.list()).map(({ record }) => record.id)).toEqual([visible.id]);
    await expect(store.open(pending.id)).rejects.toThrow('HISTORY_RECORD_INVALID');
  });

  it('keeps a pending record that the user refined when task cleanup runs', async () => {
    const { store, source } = await storeFixture();
    const pending = await store.upsert(analysis(source, 2), calibration, false);
    await store.saveCustomEditorDraft(pending.id, refinedDraft(pending.analysis));

    expect(await store.deletePendingAnalysis(pending.id)).toBe(false);
    expect((await store.open(pending.id)).custom_editor_draft).toBeDefined();
  });

  it('derives one grouping key per source fingerprint', async () => {
    const { source } = await storeFixture();
    const base = { path: source, name: 'a.mp4', size: 10, modified_time_ms: 1 };
    expect(historySourceKey(base)).toBe(historySourceKey({ ...base, name: 'renamed.mp4' }));
    expect(historySourceKey(base)).not.toBe(historySourceKey({ ...base, size: 11 }));
    expect(historySourceKey(base)).not.toBe(historySourceKey({ ...base, modified_time_ms: 2 }));
    expect(historySourceKey(base)).not.toBe(historySourceKey({ ...base, path: `${source}.copy` }));
  });
});
