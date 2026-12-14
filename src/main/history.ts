import { renderMacMedia, probeMacVideo } from './macos/client';
import { randomUUID } from 'node:crypto';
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
  }

  private async loadRecord(id: string): Promise<HistoryRecordV1 | null> {
    try {
      const migration = removeLegacyTableDetection(JSON.parse(await readFile(this.recordPath(id), 'utf8')));
      const record = historyRecordSchema.parse(migration.value);
      if (migration.changed) await this.writeJsonAtomic(this.recordPath(id), record);
      return record;
    } catch (error) {
      await logLine('history', 'WARN', `Ignoring invalid history record ${id}: ${String(error)}`).catch(() => undefined);
      return null;
    }
  }

  private async rebuildIndex(): Promise<HistoryIndex> {
    const entries: HistoryIndex['entries'] = [];
    const files = await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const id = file.name.slice(0, -5);
      if (!z.string().uuid().safeParse(id).success) continue;
      const record = await this.loadRecord(id);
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
    let pending: HistoryRecordV1 | null = null;
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const candidate = await this.loadRecord(file.name.slice(0, -5));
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
    const index = await this.loadIndex();
    // A pending run must never replace the last successful result. Promote it
    // only after export succeeds (or an explicit analysis-only completion).
    const existing = visibleInHistory ? await this.findMatchingRecord(source, true) : null;
    const record = historyRecordSchema.parse({
      schema_version: 1,
      id: existing?.id ?? randomUUID(),
      analyzed_at: new Date().toISOString(),
      source,
      ...(calibration ? { calibration } : {}),
      analysis,
      visible_in_history: visibleInHistory,
      completion_kind: visibleInHistory ? 'analysis' : existing?.completion_kind ?? 'analysis',
      output_path: visibleInHistory ? null : existing?.output_path ?? null,
    });
    await this.writeJsonAtomic(this.recordPath(record.id), record);
    await this.saveIndex(visibleInHistory ? [
      { id: record.id, analyzed_at: record.analyzed_at },
      ...index.entries.filter((entry) => entry.id !== record.id),
    ] : index.entries.filter((entry) => entry.id !== record.id));
    await rm(this.coverPath(record.id), { force: true }).catch(() => undefined);
    await this.ensureCover(record);
    const previousCache = existing ? processingCachePath(existing.analysis) : null;
    const currentCache = processingCachePath(record.analysis);
    if (previousCache && previousCache !== currentCache) {
      const remaining = await Promise.all((await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => this.loadRecord(entry.name.slice(0, -5))));
      if (!remaining.some((candidate) => candidate && processingCachePath(candidate.analysis) === previousCache)) {
        await removeProcessingCache(existing!.analysis);
      }
    }
    return record;
  }

  async markVisible(id: string, completionKind: 'analysis' | 'export', outputPath: string | null = null): Promise<void> {
    return this.mutate(() => this.markRecordVisible(id, completionKind, outputPath));
  }

  private async markRecordVisible(id: string, completionKind: 'analysis' | 'export', outputPath: string | null): Promise<void> {
    // Export completion updates the persisted analysis, not its task-local
    // fallback, and does not depend on an analysis cache that may have vanished.
    const record = completionKind === 'export' ? await this.verifiedRecord(id) : await this.open(id);
    const updated = historyRecordSchema.parse({
      ...record,
      analyzed_at: new Date().toISOString(),
      visible_in_history: true,
      completion_kind: completionKind,
      output_path: outputPath,
    });
    await this.writeJsonAtomic(this.recordPath(updated.id), updated);
    const index = await this.loadIndex();
    await this.saveIndex([
      { id: updated.id, analyzed_at: updated.analyzed_at },
      ...index.entries.filter((entry) => entry.id !== updated.id),
    ]);
    // The new successful result supersedes the previous visible result, while
    // other pending runs and their processing media remain independently owned.
    for (const entry of index.entries) {
      if (entry.id === updated.id) continue;
      const previous = await this.loadRecord(entry.id);
      if (previous?.visible_in_history && sameSource(previous.source, updated.source)) {
        await this.deleteRecord(previous.id);
      }
    }
  }

  async saveCustomEditorDraft(id: string, value: unknown): Promise<void> {
    const parsedId = z.string().uuid().parse(id);
    const draft = customEditorDraftSchema.parse(value);
    return this.mutate(async () => {
      const record = await this.open(parsedId);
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
      await this.writeJsonAtomic(this.recordPath(parsedId), { ...record, custom_editor_draft: draft });
    });
  }

  async list(retryMissingCovers = false): Promise<StoredHistorySummary[]> {
    const index = await this.loadIndex();
    const summaries: StoredHistorySummary[] = [];
    for (const entry of index.entries) {
      const record = await this.loadRecord(entry.id);
      if (!record || !record.visible_in_history) continue;
      const sourceStatus = await this.sourceStatus(record.source);
      let coverPath = await stat(this.coverPath(record.id)).then((value) => value.isFile() && value.size > 0 ? this.coverPath(record.id) : null).catch(() => null);
      if (!coverPath && retryMissingCovers && sourceStatus === 'available') coverPath = await this.ensureCover(record);
      summaries.push({ record, coverPath, sourceStatus });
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

  private async deleteRecord(id: string): Promise<void> {
    const parsedId = z.string().uuid().parse(id);
    const record = await this.loadRecord(parsedId);
    const index = await this.loadIndex();
    await Promise.all([
      rm(this.recordPath(parsedId), { force: true }),
      rm(this.coverPath(parsedId), { force: true }),
    ]);
    await this.saveIndex(index.entries.filter((entry) => entry.id !== parsedId));
    if (record && processingCachePath(record.analysis)) {
      const remaining = await Promise.all((await readdir(this.recordsRoot(), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && entry.name !== `${parsedId}.json`)
        .map((entry) => this.loadRecord(entry.name.slice(0, -5))));
      const deletedCache = processingCachePath(record.analysis);
      const stillReferenced = remaining.some((candidate) => candidate && processingCachePath(candidate.analysis) === deletedCache);
      if (!stillReferenced) await removeProcessingCache(record.analysis);
    }
  }

  async clear(): Promise<void> {
    return this.mutate(() => this.clearRecords());
  }

  private async clearRecords(): Promise<void> {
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
