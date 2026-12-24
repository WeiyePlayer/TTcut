import { renderMacMedia, probeMacVideo } from './macos/client';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import {
  historyRecordSchema,
  customEditorDraftSchema,
  type AnalysisResultV1,
  type Calibration,
  type HistoryRecordV1,
  type HistorySource,
} from '../shared/contracts';
import { customExportSegments, validateCustomExportSegments } from '../domain/custom-clips';
import { resolveUsableMediaComponents } from './components';
import { logLine } from './logger';
import { runProcess, activeTaskIds } from './processes';
import { clearProcessingMediaCache, processingCachePath, removeProcessingCache } from './processing-media';

const historyIndexSchema = z.object({
  schema_version: z.literal(1),
  entries: z.array(z.object({
    id: z.string().uuid(),
    analyzed_at: z.string().min(1),
  }).strict()),
}).strict();

type HistoryIndex = z.infer<typeof historyIndexSchema>;
type CoverCreator = (sourcePath: string, destination: string) => Promise<void>;

export type StoredHistorySummary = {
  record: HistoryRecordV1;
  coverPath: string | null;
  sourceStatus: 'available' | 'missing' | 'changed';
};

function normalizedIdentityPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved;
}

function sameSource(left: HistorySource, right: HistorySource): boolean {
  return normalizedIdentityPath(left.path) === normalizedIdentityPath(right.path)
    && left.size === right.size
    && left.modified_time_ms === right.modified_time_ms;
}

/** Stable, opaque key for grouping versions that share one source fingerprint. */
export function historySourceKey(source: HistorySource): string {
  return createHash('sha256')
    .update(`${normalizedIdentityPath(source.path)}\0${source.size}\0${source.modified_time_ms}`)
    .digest('hex')
    .slice(0, 32);
}

function removeLegacyTableDetection(value: unknown): { value: unknown; changed: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value, changed: false };
  const record = value as Record<string, unknown>;
  const analysis = record.analysis;
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)
    || !Object.prototype.hasOwnProperty.call(analysis, 'table_detection')) {
    return { value, changed: false };
  }
  const migratedAnalysis = { ...(analysis as Record<string, unknown>) };
  delete migratedAnalysis.table_detection;
  return { value: { ...record, analysis: migratedAnalysis }, changed: true };
}

export function buildHistoryCoverArgs(sourcePath: string, destination: string): string[] {
  return [
    '-v', 'error', '-i', sourcePath,
    '-map', '0:v:0', '-frames:v', '1',
    '-vf', 'scale=640:-2:force_original_aspect_ratio=decrease',
    '-q:v', '3', '-update', '1', '-y', destination,
  ];
}

async function defaultCreateCover(sourcePath: string, destination: string): Promise<void> {
  if (process.platform === 'darwin') { await renderMacMedia(activeTaskIds()[0] ?? randomUUID(), 'cover', sourcePath, destination); return; }
  const components = await resolveUsableMediaComponents();
  if (!components.ffmpeg) throw new Error('MEDIA_COMPONENT_MISSING');
  await runProcess(components.ffmpeg, buildHistoryCoverArgs(sourcePath, destination), { timeoutMs: 30_000 });
}

export class HistoryStore {
  private pendingMutation: Promise<void> = Promise.resolve();
  private pendingMutationCount = 0;
  private readonly recordCache = new Map<string, { size: number; mtimeMs: number; record: HistoryRecordV1 }>();

  private async mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    if (!items.length) return [];
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workers = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]!);
      }
    }));
    return results;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingMutationCount += 1;
    const result = this.pendingMutation.then(operation).finally(() => { this.pendingMutationCount -= 1; });
    this.pendingMutation = result.then(() => undefined, () => undefined);
    return result;
  }

  hasPendingWrites(): boolean { return this.pendingMutationCount > 0; }

  async flush(): Promise<void> {
    while (this.hasPendingWrites()) await this.pendingMutation;
  }

  constructor(
    private readonly root: string,
    private readonly createCover: CoverCreator = defaultCreateCover,
  ) {}

  private indexPath(): string { return path.join(this.root, 'index.json'); }
  private recordsRoot(): string { return path.join(this.root, 'records'); }
  private coversRoot(): string { return path.join(this.root, 'covers'); }
  private recordPath(id: string): string { return path.join(this.recordsRoot(), `${id}.json`); }
  private coverPath(id: string): string { return path.join(this.coversRoot(), `${id}.jpg`); }

  private async writeJsonAtomic(target: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temporary, target);
    if (path.dirname(target) === this.recordsRoot() && target.endsWith('.json')) {
      this.recordCache.delete(path.basename(target, '.json'));
    }
  }

  private async loadRecord(id: string): Promise<HistoryRecordV1 | null> {
    const filePath = this.recordPath(id);
    try {
      const info = await stat(filePath);
      const cached = this.recordCache.get(id);
      if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
        return structuredClone(cached.record);
      }
      const migration = removeLegacyTableDetection(JSON.parse(await readFile(filePath, 'utf8')));
      const record = historyRecordSchema.parse(migration.value);
      if (migration.changed) {
        await this.writeJsonAtomic(filePath, record);
        const updated = await stat(filePath).catch(() => null);
        if (updated) this.recordCache.set(id, { size: updated.size, mtimeMs: updated.mtimeMs, record: structuredClone(record) });
        else this.recordCache.delete(id);
      } else {
        this.recordCache.set(id, { size: info.size, mtimeMs: info.mtimeMs, record: structuredClone(record) });
      }
      return record;
    } catch (error) {
      this.recordCache.delete(id);
      await logLine('history', 'WARN', `Ignoring invalid history record ${id}: ${String(error)}`).catch(() => undefined);
      return null;
    }
  }

  private async rebuildIndex(): Promise<HistoryIndex> {
    const files = await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []);
    const ids = files
      .filter((file) => file.isFile() && file.name.endsWith('.json'))
      .map((file) => file.name.slice(0, -5))
      .filter((id) => z.string().uuid().safeParse(id).success);
    const loaded = await this.mapConcurrent(ids, 16, (id) => this.loadRecord(id));
    const entries: HistoryIndex['entries'] = [];
    for (const record of loaded) {
      if (record?.visible_in_history) entries.push({ id: record.id, analyzed_at: record.analyzed_at });
    }
    entries.sort((a, b) => b.analyzed_at.localeCompare(a.analyzed_at));
    const rebuilt: HistoryIndex = { schema_version: 1, entries };
    await this.writeJsonAtomic(this.indexPath(), rebuilt);
    return rebuilt;
  }

  private async loadIndex(): Promise<HistoryIndex> {
    try {
      return historyIndexSchema.parse(JSON.parse(await readFile(this.indexPath(), 'utf8')));
    } catch (error) {
      const target = this.indexPath();
      const exists = await stat(target).then((value) => value.isFile()).catch(() => false);
      if (exists) {
        const backup = `${target}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await rename(target, backup).catch(() => undefined);
        await logLine('history', 'WARN', `Backed up an invalid history index to ${backup}: ${String(error)}`).catch(() => undefined);
      }
      return this.rebuildIndex();
    }
  }

  private async saveIndex(entries: HistoryIndex['entries']): Promise<void> {
    entries.sort((a, b) => b.analyzed_at.localeCompare(a.analyzed_at));
    await this.writeJsonAtomic(this.indexPath(), { schema_version: 1, entries });
  }

  private async sourceStatus(source: HistorySource): Promise<StoredHistorySummary['sourceStatus']> {
    const info = await stat(source.path).catch(() => null);
    if (!info?.isFile()) return 'missing';
    return info.size === source.size && info.mtimeMs === source.modified_time_ms ? 'available' : 'changed';
  }

  private async ensureCover(record: HistoryRecordV1): Promise<string | null> {
    const target = this.coverPath(record.id);
    const existing = await stat(target).catch(() => null);
    if (existing?.isFile() && existing.size > 0) return target;
    const temporary = path.join(this.coversRoot(), `${record.id}.${randomUUID()}.partial.jpg`);
    try {
      await mkdir(this.coversRoot(), { recursive: true });
      await this.createCover(record.source.path, temporary);
      const generated = await stat(temporary);
      if (!generated.isFile() || generated.size <= 0) throw new Error('HISTORY_COVER_EMPTY');
      await rm(target, { force: true });
      await rename(temporary, target);
      return target;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      await logLine('history', 'WARN', `Could not generate history cover for ${record.id}: ${String(error)}`).catch(() => undefined);
      return null;
    }
  }

  private async sourceFor(videoPath: string): Promise<HistorySource> {
    const sourceInfo = await stat(videoPath);
    if (!sourceInfo.isFile() || sourceInfo.size <= 0) throw new Error('INPUT_MOVED');
    return {
      path: path.resolve(videoPath),
      name: path.basename(videoPath),
      size: sourceInfo.size,
      modified_time_ms: sourceInfo.mtimeMs,
    };
  }

  private async findMatchingRecord(source: HistorySource, visibleOnly = false): Promise<HistoryRecordV1 | null> {
    const files = await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []);
    const ids = files
      .filter((file) => file.isFile() && file.name.endsWith('.json'))
      .map((file) => file.name.slice(0, -5));
    const loaded = await this.mapConcurrent(ids, 16, (id) => this.loadRecord(id));
    let pending: HistoryRecordV1 | null = null;
    for (const candidate of loaded) {
      if (candidate && sameSource(candidate.source, source)) {
        if (candidate.visible_in_history) return candidate;
        pending ??= candidate;
      }
    }
    return visibleOnly ? null : pending;
  }

  async findBySource(videoPath: string): Promise<HistoryRecordV1 | null> {
    const source = await this.sourceFor(videoPath);
    return this.findMatchingRecord(source);
  }

  async upsert(
    analysis: AnalysisResultV1,
    calibration: Calibration | undefined,
    visibleInHistory = true,
  ): Promise<HistoryRecordV1> {
    return this.mutate(() => this.upsertRecord(analysis, calibration, visibleInHistory));
  }

  private async upsertRecord(analysis: AnalysisResultV1, calibration: Calibration | undefined, visibleInHistory: boolean): Promise<HistoryRecordV1> {
    const source = await this.sourceFor(analysis.source_video?.path ?? analysis.video.path);
    // Every analysis run is a new version with its own ID. A pending run is
    // committed only after export succeeds (or an explicit analysis-only
    // completion), so it never replaces the last successful result.
    const record = historyRecordSchema.parse({
      schema_version: 1,
      id: randomUUID(),
      analyzed_at: new Date().toISOString(),
      source,
      ...(calibration ? { calibration } : {}),
      analysis,
      visible_in_history: visibleInHistory,
      completion_kind: 'analysis',
      output_path: null,
    });
    if (!visibleInHistory) {
      await this.writeJsonAtomic(this.recordPath(record.id), record);
      await this.ensureCover(record);
      return record;
    }
    const index = await this.loadIndex();
    const superseded = await this.supersededVersions(record, index);
    await this.writeJsonAtomic(this.recordPath(record.id), record);
    try {
      await this.commitIndex(record, index, superseded);
    } catch (error) {
      await rm(this.recordPath(record.id), { force: true }).catch(() => undefined);
      throw error;
    }
    await this.ensureCover(record);
    await this.removeSupersededVersions(superseded);
    return record;
  }

  /**
   * Visible versions of the same source that a newly committed analysis makes
   * redundant. Versions carrying an editor draft are never superseded; among
   * draftless versions only the newest successful result survives, plus the
   * newest non-empty one when the committed result has no rallies.
   */
  private async supersededVersions(committed: HistoryRecordV1, index: HistoryIndex): Promise<HistoryRecordV1[]> {
    const candidates = await this.mapConcurrent(
      index.entries.filter((entry) => entry.id !== committed.id),
      16,
      (entry) => this.loadRecord(entry.id),
    );
    const versions: HistoryRecordV1[] = [];
    // Index order is newest first, so the first non-empty version is the newest.
    for (const candidate of candidates) {
      if (candidate?.visible_in_history && sameSource(candidate.source, committed.source)) versions.push(candidate);
    }
    const newestNonEmpty = committed.analysis.rallies.length === 0
      ? versions.find((version) => version.analysis.rallies.length > 0)
      : undefined;
    return versions.filter((version) => !version.custom_editor_draft && version !== newestNonEmpty);
  }

  private async commitIndex(committed: HistoryRecordV1, index: HistoryIndex, superseded: HistoryRecordV1[]): Promise<void> {
    const removed = new Set([committed.id, ...superseded.map((record) => record.id)]);
    await this.saveIndex([
      { id: committed.id, analyzed_at: committed.analyzed_at },
      ...index.entries.filter((entry) => !removed.has(entry.id)),
    ]);
  }

  /** Runs only after the committing index write succeeded; failures leave orphans, never lost versions. */
  private async removeSupersededVersions(superseded: HistoryRecordV1[]): Promise<void> {
    if (!superseded.length) return;
    for (const record of superseded) this.recordCache.delete(record.id);
    try {
      await Promise.all(superseded.flatMap((record) => [
        rm(this.recordPath(record.id), { force: true }),
        rm(this.coverPath(record.id), { force: true }),
      ]));
      await this.releaseProcessingCaches(superseded);
    } catch (error) {
      await logLine('history', 'WARN', `Could not remove superseded history versions: ${String(error)}`).catch(() => undefined);
    }
  }

  /** Removes the processing caches of deleted records that no remaining record still references. */
  private async releaseProcessingCaches(deleted: HistoryRecordV1[]): Promise<void> {
    const candidates = deleted.filter((record) => processingCachePath(record.analysis));
    if (!candidates.length) return;
    const remaining = await Promise.all((await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => this.loadRecord(entry.name.slice(0, -5))));
    const referenced = new Set(remaining.flatMap((record) => {
      const cache = record ? processingCachePath(record.analysis) : null;
      return cache ? [cache] : [];
    }));
    for (const record of candidates) {
      const cache = processingCachePath(record.analysis)!;
      if (referenced.has(cache)) continue;
      referenced.add(cache);
      await removeProcessingCache(record.analysis);
    }
  }

  async markVisible(id: string, completionKind: 'analysis' | 'export', outputPath: string | null = null): Promise<void> {
    return this.mutate(() => this.markRecordVisible(id, completionKind, outputPath));
  }

  private async markRecordVisible(id: string, completionKind: 'analysis' | 'export', outputPath: string | null): Promise<void> {
    // Export completion updates the persisted analysis, not its task-local
    // fallback, and does not depend on an analysis cache that may have vanished.
    const record = completionKind === 'export' ? await this.verifiedRecord(id) : await this.open(id);
    const now = new Date().toISOString();
    await this.commitVersion(record, historyRecordSchema.parse({
      ...record,
      // A pending run is committed now. Exporting an already visible version
      // keeps its analysis time so recency of analysis stays meaningful.
      analyzed_at: record.visible_in_history ? record.analyzed_at : now,
      visible_in_history: true,
      completion_kind: completionKind,
      output_path: outputPath,
      ...(completionKind === 'export' ? { exported_at: now } : {}),
    }));
  }

  /**
   * Persists an updated version of an existing record and its index entry.
   * Promoting a pending run commits a new analysis and may supersede draftless
   * versions; updating a version that is already visible never prunes others.
   */
  private async commitVersion(previous: HistoryRecordV1, updated: HistoryRecordV1): Promise<void> {
    const index = await this.loadIndex();
    const superseded = previous.visible_in_history ? [] : await this.supersededVersions(updated, index);
    await this.writeJsonAtomic(this.recordPath(updated.id), updated);
    try {
      await this.commitIndex(updated, index, superseded);
    } catch (error) {
      await this.writeJsonAtomic(this.recordPath(previous.id), previous).catch(() => undefined);
      throw error;
    }
    await this.removeSupersededVersions(superseded);
  }

  /**
   * `expectedRevision` (CLI writes) refuses the save unless the stored draft is
   * still that revision, null meaning no draft yet; the desktop page saves without it.
   */
  async saveCustomEditorDraft(id: string, value: unknown, options?: { expectedRevision: number | null }): Promise<number> {
    const parsedId = z.string().uuid().parse(id);
    const draft = customEditorDraftSchema.parse(value);
    return this.mutate(async () => {
      const record = await this.open(parsedId);
      if (options && (record.draft_revision ?? null) !== options.expectedRevision) {
        throw Object.assign(new Error('DRAFT_REVISION_CONFLICT'), { currentRevision: record.draft_revision ?? null });
      }
      const rallyIds = new Set(record.analysis.rallies.map((rally) => rally.id));
      const clipIds = new Set<string>();
      for (const clip of draft.clips) {
        if (clipIds.has(clip.clipId) || clip.start >= clip.end || clip.defaultStart >= clip.defaultEnd
          || clip.end > record.analysis.video.duration_seconds + 1e-6
          || clip.defaultEnd > record.analysis.video.duration_seconds + 1e-6
          || (clip.source === 'detected' ? !rallyIds.has(clip.sourceRallyId ?? '') : clip.sourceRallyId !== null)) {
          throw new Error('INVALID_CUSTOM_DRAFT');
        }
        clipIds.add(clip.clipId);
      }
      const selected = customExportSegments(draft.clips);
      if (selected.length) validateCustomExportSegments(record.analysis, selected);
      if (draft.outputs.combined_video === (draft.outputs.rally_videos || draft.outputs.premiere_xml)) {
        throw new Error('INVALID_CUSTOM_DRAFT');
      }
      const updated = historyRecordSchema.parse({
        ...record,
        custom_editor_draft: draft,
        draft_saved_at: new Date().toISOString(),
        draft_revision: (record.draft_revision ?? 0) + 1,
      });
      if (record.visible_in_history) {
        // Editing never changes the version's position in the index.
        await this.writeJsonAtomic(this.recordPath(parsedId), updated);
        return updated.draft_revision!;
      }
      // A draft is user work: a pending run that receives one becomes a
      // visible version so it can be found again and is never treated as a
      // task-owned temporary record.
      await this.commitVersion(record, { ...updated, visible_in_history: true, analyzed_at: new Date().toISOString() });
      return updated.draft_revision!;
    });
  }

  async list(retryMissingCovers = false): Promise<StoredHistorySummary[]> {
    const index = await this.loadIndex();
    const loaded = await this.mapConcurrent(index.entries, 16, async (entry) => {
      const record = await this.loadRecord(entry.id);
      if (!record || !record.visible_in_history) return null;
      const [sourceStatus, coverPath] = await Promise.all([
        this.sourceStatus(record.source),
        stat(this.coverPath(record.id)).then((value) => value.isFile() && value.size > 0 ? this.coverPath(record.id) : null).catch(() => null),
      ]);
      return { record, coverPath, sourceStatus };
    });
    const summaries: StoredHistorySummary[] = [];
    for (const item of loaded) {
      if (!item) continue;
      let coverPath = item.coverPath;
      if (!coverPath && retryMissingCovers && item.sourceStatus === 'available') coverPath = await this.ensureCover(item.record);
      summaries.push({ record: item.record, coverPath, sourceStatus: item.sourceStatus });
    }
    return summaries;
  }

  private async verifiedRecord(id: string): Promise<HistoryRecordV1> {
    const parsedId = z.string().uuid().parse(id);
    const record = await this.loadRecord(parsedId);
    if (!record) throw new Error('HISTORY_RECORD_INVALID');
    const status = await this.sourceStatus(record.source);
    if (status === 'missing') throw new Error('HISTORY_SOURCE_MISSING');
    if (status === 'changed') throw new Error('HISTORY_SOURCE_CHANGED');
    return record;
  }

  /** Recheck the persisted source identity immediately before export uses or publishes it. */
  async assertExportSource(expected: HistoryRecordV1): Promise<void> {
    const current = await this.loadRecord(expected.id);
    if (!current) throw new Error('HISTORY_RECORD_INVALID');
    if (!sameSource(current.source, expected.source)) throw new Error('HISTORY_SOURCE_CHANGED');
    const status = await this.sourceStatus(expected.source);
    if (status === 'missing') throw new Error('HISTORY_SOURCE_MISSING');
    if (status === 'changed') throw new Error('HISTORY_SOURCE_CHANGED');
  }

  async open(id: string, options?: { purpose: 'export' }): Promise<HistoryRecordV1> {
    let record = await this.verifiedRecord(id);
    // Only the source whose identity was checked above may be used as an
    // export fallback. Historic or damaged records can contain another path.
    if (options?.purpose === 'export' && record.analysis.source_video
      && normalizedIdentityPath(record.analysis.source_video.path) !== normalizedIdentityPath(record.source.path)) {
      const { source_video: _unverified, ...analysis } = record.analysis;
      record = { ...record, analysis };
    }
    if (record.analysis.processing?.mode === 'normalized_cfr') {
      const original = record.analysis.source_video;
      const verifiedOriginal = original
        && normalizedIdentityPath(original.path) === normalizedIdentityPath(record.source.path);
      // Export can reference the verified original without recreating the analysis cache.
      // The clone is task-local: reopening/editing history retains its existing cache policy.
      const originalForExport = () => options?.purpose === 'export' && verifiedOriginal
        ? { ...record, analysis: { ...record.analysis, video: original, processing: undefined } }
        : null;
      const processingInfo = await stat(record.analysis.video.path).catch(() => null);
      if (!processingInfo?.isFile() || processingInfo.size <= 0) {
        const recovered = originalForExport();
        if (recovered) return recovered;
        const canRecoverOriginal = process.platform === 'win32' && !record.analysis.video.media_fidelity
          && verifiedOriginal;
        // sourceStatus above already verified the original's stored fingerprint.
        if (!canRecoverOriginal) throw new Error('HISTORY_PROCESSING_MEDIA_MISSING');
      }
      // Export validates the cache inside its cancellable task; normal history
      // activation still performs its existing strict native probe here.
      if (options?.purpose !== 'export' && process.platform === 'darwin' && record.analysis.video.native_video) {
        const expected = record.analysis.video;
        const actual = await probeMacVideo(expected.path).catch(() => null);
        if (!actual || actual.variable_frame_rate || actual.width !== expected.width || actual.height !== expected.height
          || Math.abs(actual.duration_seconds - expected.duration_seconds) > 0.1
          || actual.native_video?.bitDepth !== expected.native_video?.bitDepth || actual.native_video?.hdr !== expected.native_video?.hdr) {
          const recovered = originalForExport();
          if (recovered) return recovered;
          throw new Error('HISTORY_PROCESSING_MEDIA_CORRUPT');
        }
      }
    }
    return record;
  }

  async hasProcessingMediaReference(mediaPath: string): Promise<boolean> {
    const target = normalizedIdentityPath(mediaPath);
    const records = await Promise.all((await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => this.loadRecord(entry.name.slice(0, -5))));
    return records.some((record) => record && record.analysis.processing?.mode === 'normalized_cfr'
      && normalizedIdentityPath(record.analysis.video.path) === target);
  }

  async delete(id: string): Promise<void> {
    return this.mutate(() => this.deleteRecord(id));
  }

  /**
   * Cleanup for a task's own pending record. Visible versions and records
   * carrying a draft belong to the user's history and are left untouched.
   * Returns whether the record was deleted.
   */
  async deletePendingAnalysis(id: string): Promise<boolean> {
    const parsedId = z.string().uuid().parse(id);
    return this.mutate(async () => {
      const record = await this.loadRecord(parsedId);
      if (!record) return false;
      if (record.visible_in_history || record.custom_editor_draft) {
        await logLine('history', 'INFO', `Kept history record ${parsedId} during task cleanup`).catch(() => undefined);
        return false;
      }
      await this.deleteRecord(parsedId);
      return true;
    });
  }

  private async deleteRecord(id: string): Promise<void> {
    const parsedId = z.string().uuid().parse(id);
    const record = await this.loadRecord(parsedId);
    const index = await this.loadIndex();
    this.recordCache.delete(parsedId);
    await Promise.all([
      rm(this.recordPath(parsedId), { force: true }),
      rm(this.coverPath(parsedId), { force: true }),
    ]);
    await this.saveIndex(index.entries.filter((entry) => entry.id !== parsedId));
    if (record) await this.releaseProcessingCaches([record]);
  }

  async clear(): Promise<void> {
    return this.mutate(() => this.clearRecords());
  }

  private async clearRecords(): Promise<void> {
    this.recordCache.clear();
    await Promise.all([
      rm(this.recordsRoot(), { recursive: true, force: true }),
      rm(this.coversRoot(), { recursive: true, force: true }),
    ]);
    await this.saveIndex([]);
    await clearProcessingMediaCache();
  }
}

let singleton: HistoryStore | null = null;

export function getHistoryStore(): HistoryStore {
  singleton ??= new HistoryStore(path.join(app.getPath('userData'), 'history'));
  return singleton;
}
