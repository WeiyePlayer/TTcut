import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { AppEvent } from '../shared/api';
import { planConflicts, planExportRequestSchema, type PlanConflict, type PlanExportRequest, type PlanSourceState } from '../shared/export-plan';
import { renderMergedVideo, type MergedSegment } from './batch-export';
import { clearExportProgress } from './export';
import { notifyExportEvent } from './export-observers';
import { exportSourceVideo } from './export-source';
import { getHistoryStore } from './history';
import { logLine } from './logger';
import { registerMediaPath } from './media-protocol';
import { beginTrackedTask, endTrackedTask, markTaskTerminal } from './processes';
import { loadSettings } from './settings';
import { sendTaskEvent, type TaskEventSink } from './task-events';

/** A plan that no longer matches its sources. Nothing is rendered; the conflicts say what changed. */
export class ExportPlanConflict extends Error {
  readonly exportCode = 'EXPORT_PLAN_STALE';
  constructor(readonly conflicts: PlanConflict[]) {
    super(`EXPORT_PLAN_STALE: ${JSON.stringify(conflicts)}`);
  }
}

function send(window: TaskEventSink, event: AppEvent): void {
  notifyExportEvent(event);
  sendTaskEvent(window, event);
}

async function executePlanExport(window: TaskEventSink, taskId: string, request: PlanExportRequest, signal: AbortSignal) {
  let terminal: AppEvent = { type: 'error', taskId, code: 'EXPORT_FAILED', message: 'Plan export did not complete' };
  try {
    const { plan, output_id: outputId } = request;
    const output = plan.outputs.find((item) => item.output_id === outputId)!;
    const segments = output.segment_ids.map((id) => plan.segments.find((segment) => segment.segment_id === id)!);
    const used = plan.sources.filter((source) => segments.some((segment) => segment.source_key === source.source_key));
    // Opened as the merged batch export opens them, since rendering is shared with it.
    const records = new Map(await Promise.all(used.map(async (source) => [source.source_key, await getHistoryStore().open(source.analysis_id)] as const)));
    signal.throwIfAborted();
    const current = new Map<string, PlanSourceState>([...records].map(([key, record]) => [key, {
      analyzed_at: record.analyzed_at,
      draft_revision: record.draft_revision ?? null,
      duration_seconds: record.analysis.video.duration_seconds,
    }]));
    const conflicts = planConflicts(plan, outputId, current);
    if (conflicts.length) throw new ExportPlanConflict(conflicts);
    for (const record of [...records.values()].filter((item) => item.visible_in_history === false)) {
      await getHistoryStore().markVisible(record.id, 'analysis');
    }
    const videos = new Map<string, MergedSegment['video']>();
    for (const [key, record] of records) {
      videos.set(key, await exportSourceVideo(record.analysis, signal));
      signal.throwIfAborted();
    }
    // Exactly the plan's times and order: no re-selection, sorting or merging of neighbours.
    const merged: MergedSegment[] = segments.map((segment) => ({
      video: videos.get(segment.source_key)!,
      group: {
        rallyIds: segment.rally_id ? [segment.rally_id] : [],
        rawStart: segment.start_seconds,
        rawEnd: segment.end_seconds,
        start: segment.start_seconds,
        end: segment.end_seconds,
      },
    }));
    const first = records.get(segments[0]!.source_key)!;
    const hardwareEncode = process.platform === 'darwin' && (await loadSettings()).mac_hardware_encode === true;
    const { output: outputPath, profile } = await renderMergedVideo(window, taskId, merged, {
      source: first.analysis.source_video?.path ?? first.source.path, label: output.label, hardwareEncode,
    }, signal);
    terminal = { type: 'batch-export-result', taskId, data: {
      outputPath, mediaUrl: registerMediaPath(outputPath), width: profile.width, height: profile.height, skippedAnalysisIds: [],
    } };
    await logLine(taskId, 'INFO', `Plan export completed: ${outputPath}; output=${outputId}; segments=${merged.length}`).catch(() => undefined);
  } catch (error) {
    const message = String(error);
    const code = signal.aborted ? 'EXPORT_CANCELLED'
      : (error as { exportCode?: string }).exportCode ?? (error instanceof Error ? error.message : 'EXPORT_FAILED');
    terminal = { type: 'error', taskId, code, message };
    await logLine(taskId, 'ERROR', `Plan export failed: ${message}`).catch(() => undefined);
  } finally {
    if (signal.aborted && terminal.type === 'batch-export-result') {
      await rm(terminal.data.outputPath, { force: true }).catch(() => undefined);
      terminal = { type: 'error', taskId, code: 'EXPORT_CANCELLED', message: 'Plan export cancelled' };
    }
    clearExportProgress(taskId);
    markTaskTerminal(taskId);
    endTrackedTask(taskId);
  }
  send(window, terminal);
}

/** Renders one output of an export plan as a task. Invalid plans are refused before a task starts. */
export async function startPlanExport(window: TaskEventSink, rawRequest: unknown): Promise<string> {
  const request = planExportRequestSchema.parse(rawRequest);
  const taskId = randomUUID();
  const controller = beginTrackedTask(taskId);
  setImmediate(() => { void executePlanExport(window, taskId, request, controller.signal); });
  return taskId;
}
