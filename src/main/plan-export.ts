import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import type { AppEvent } from '../shared/api';
import {
  planConflicts, planExportRequestSchema, planScoreConflicts,
  type ExportPlan, type PlanConflict, type PlanExportRequest, type PlanMatchState, type PlanReviewBlock, type PlanSourceState,
} from '../shared/export-plan';
import { matchPlanState } from '../domain/match-scoring';
import { scoreboardDimensions } from '../domain/scoreboard';
import { renderMergedVideo, type MergedSegment } from './batch-export';
import { batchOutputProfile } from './batch-media-plan';
import { getMatchStore } from './match-registry';
import type { ScoreboardAsset } from './media-plan';
import { renderScoreboardsHeadless } from './scoreboard-renderer';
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

/** Some scores wait for a winner to be decided. Nothing is rendered until the match is reviewed. */
export class ExportPlanBlocked extends Error {
  readonly exportCode = 'EXPORT_PLAN_BLOCKED';
  constructor(readonly blocked: PlanReviewBlock[]) {
    super(`EXPORT_PLAN_BLOCKED: ${JSON.stringify(blocked)}`);
  }
}

/** The matches an output's scores come from, scored now. */
export async function planMatchStates(plan: ExportPlan, outputId: string): Promise<Map<string, PlanMatchState>> {
  const output = plan.outputs.find((item) => item.output_id === outputId);
  const ids = new Set(output?.scoreboard ? output.segment_ids.map((id) => plan.segments.find((segment) => segment.segment_id === id)?.score?.match_id).filter((id): id is string => !!id) : []);
  const states = new Map<string, PlanMatchState>();
  for (const id of ids) {
    const match = await getMatchStore().open(id).catch(() => null);
    if (match) states.set(id, matchPlanState(match));
  }
  return states;
}

/** One PNG per distinct score, drawn by the desktop's canvas in a hidden window. */
async function writeScoreboards(
  plan: ExportPlan,
  outputId: string,
  frame: { width: number; height: number },
  directory: string,
): Promise<Map<string, ScoreboardAsset>> {
  const output = plan.outputs.find((item) => item.output_id === outputId)!;
  const board = output.scoreboard!;
  const keyed = new Map<string, NonNullable<ExportPlan['segments'][number]['score']>>();
  for (const id of output.segment_ids) {
    const score = plan.segments.find((segment) => segment.segment_id === id)!.score!;
    keyed.set(JSON.stringify([score.left, score.right, score.left_games, score.right_games, score.left_name, score.right_name]), score);
  }
  const entries = [...keyed];
  const images = await renderScoreboardsHeadless({
    items: entries.map(([, score]) => ({
      video_width: frame.width, video_height: frame.height,
      position: { x: board.x, y: board.y, scale: board.scale, style: board.style, left_name: score.left_name, right_name: score.right_name },
      score: { left: score.left, right: score.right, left_games: score.left_games, right_games: score.right_games },
    })),
  });
  const expected = scoreboardDimensions(frame.width, frame.height, board.scale, board.style);
  const assets = new Map<string, ScoreboardAsset>();
  for (const [index, [key, score]] of entries.entries()) {
    const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(images[index]!);
    const image = match ? Buffer.from(match[1]!, 'base64') : null;
    if (!image || image.length < 24 || image.readUInt32BE(16) !== expected.width || image.readUInt32BE(20) !== expected.height) {
      throw new Error('SCOREBOARD_RENDER_FAILED');
    }
    const imagePath = path.join(directory, `scoreboard-${index + 1}.png`);
    await writeFile(imagePath, image);
    assets.set(key, { x: board.x, y: board.y, scale: board.scale, style: board.style, left_name: score.left_name, right_name: score.right_name, imagePath });
  }
  for (const id of output.segment_ids) {
    const score = plan.segments.find((segment) => segment.segment_id === id)!.score!;
    assets.set(id, assets.get(JSON.stringify([score.left, score.right, score.left_games, score.right_games, score.left_name, score.right_name]))!);
  }
  return assets;
}

function send(window: TaskEventSink, event: AppEvent): void {
  notifyExportEvent(event);
  sendTaskEvent(window, event);
}

async function executePlanExport(window: TaskEventSink, taskId: string, request: PlanExportRequest, signal: AbortSignal) {
  let terminal: AppEvent = { type: 'error', taskId, code: 'EXPORT_FAILED', message: 'Plan export did not complete' };
  let scoreboardDirectory: string | null = null;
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
    const scores = planScoreConflicts(plan, outputId, await planMatchStates(plan, outputId));
    if (conflicts.length || scores.conflicts.length) throw new ExportPlanConflict([...conflicts, ...scores.conflicts]);
    if (scores.blocked.length) throw new ExportPlanBlocked(scores.blocked);
    for (const record of [...records.values()].filter((item) => item.visible_in_history === false)) {
      await getHistoryStore().markVisible(record.id, 'analysis');
    }
    const videos = new Map<string, MergedSegment['video']>();
    for (const [key, record] of records) {
      videos.set(key, await exportSourceVideo(record.analysis, signal));
      signal.throwIfAborted();
    }
    let boards: Map<string, ScoreboardAsset> | null = null;
    if (output.scoreboard) {
      // Drawn at the size of the merged video, which takes the first segment's frame.
      const profile = batchOutputProfile(videos.get(segments[0]!.source_key)!, false);
      scoreboardDirectory = await mkdtemp(path.join(app.getPath('temp'), 'ttcut-plan-scoreboards-'));
      boards = await writeScoreboards(plan, outputId, profile, scoreboardDirectory);
      signal.throwIfAborted();
    }
    // Exactly the plan's times and order: no re-selection, sorting or merging of neighbours.
    // Each segment keeps its own score, so a switch in the score falls exactly between segments.
    const merged: MergedSegment[] = segments.map((segment) => ({
      scoreboard: boards?.get(segment.segment_id),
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
    if (scoreboardDirectory) await rm(scoreboardDirectory, { recursive: true, force: true }).catch(() => undefined);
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
