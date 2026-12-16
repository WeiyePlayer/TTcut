import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isSupportedVideoFileName } from '../domain/video-input';
import type { AppEvent } from '../shared/api';
import {
  rallyRecognitionMethod, usesDurationHighlights,
  type AnalysisResult, type AppSettings, type CutSelectionV1, type TaskProgress,
} from '../shared/contracts';
import { startAnalysis } from './analysis';
import { parseCliArgs, usage } from './cli-args';
import { startExport } from './export';
import { getHistoryStore } from './history';
import { probeVideo } from './probe';
import { cancelTask } from './processes';
import { loadSettings } from './settings';
import type { TaskListener } from './task-events';

type Options = Exclude<ReturnType<typeof parseCliArgs>, { command: 'help' }>;
type Progress = (data: TaskProgress) => void;
type Terminal = Exclude<AppEvent, { type: 'progress' }>;

class TaskError extends Error {
  constructor(readonly event: Extract<AppEvent, { type: 'error' }>) {
    super(event.message);
  }
}

async function runTask(start: (listener: TaskListener) => Promise<string>, progress: Progress, signal: AbortSignal) {
  signal.throwIfAborted();
  // A worker can finish before its start promise returns the task ID.
  let finish!: (event: Terminal) => void;
  const done = new Promise<Terminal>((resolve) => { finish = resolve; });
  const id = await start((event) => {
    if (event.type === 'progress') progress(event.data);
    else finish(event);
  });
  const cancel = () => { void cancelTask(id); };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const event = await done;
    if (event.taskId !== id) throw new Error('TASK_ID_MISMATCH');
    if (event.type === 'error') throw new TaskError(event);
    return event;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function exportSelection(options: Options, settings: AppSettings, id: string, analysis?: AnalysisResult): Promise<CutSelectionV1> {
  if (options.segments) return { mode: 'custom', segments: options.segments };
  const rolls = { pre_roll_seconds: settings.pre_roll_seconds, post_roll_seconds: settings.post_roll_seconds };
  if (options.mode === 'all') return { mode: 'all', ...rolls };
  analysis ??= (await getHistoryStore().open(id, { purpose: 'export' })).analysis;
  return {
    mode: 'highlight', ...rolls,
    criterion: usesDurationHighlights(rallyRecognitionMethod(analysis))
      ? { kind: 'duration_tier', tier: 'rally' }
      : { kind: 'bounce_count', threshold: 5 },
  };
}

async function analyze(videoPath: string, options: Options, settings: AppSettings, progress: Progress, signal: AbortSignal) {
  const analysisMode = options.analysis ?? settings.analysis_mode;
  const event = await runTask((listener) => startAnalysis(listener, {
    videoPath, analysisMode, device: 'auto', historyVisibility: options.command === 'cut' ? 'deferred' : 'visible',
    calibrationChoice: analysisMode === 'fast' ? { method: 'none' } : { method: 'automatic' },
    normalizeVariableFrameRate: settings.normalize_variable_frame_rate,
  }), progress, signal);
  if (event.type !== 'analysis-result') throw new Error('UNEXPECTED_TASK_RESULT');
  return event;
}

export async function runCli(args: string[], progress: Progress, signal: AbortSignal) {
  let options: ReturnType<typeof parseCliArgs>;
  try {
    options = parseCliArgs(args);
  } catch (error) {
    const message = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'INVALID_ARGUMENTS', message }, usage };
  }
  if (options.command === 'help') return { ok: true, usage };

  let analysisId: string | undefined;
  try {
    const { command, input } = options;
    let analysis: AnalysisResult | undefined;
    const settings = await loadSettings();
    if (command === 'export') {
      analysisId = input;
    } else {
      const videoPath = path.resolve(input);
      if (!isSupportedVideoFileName(videoPath) || !(await stat(videoPath)).isFile()) throw new Error('INVALID_INPUT');
      if (command === 'probe') return { ok: true, video: await probeVideo(videoPath, signal) };
      const result = await analyze(videoPath, options, settings, progress, signal);
      analysisId = result.analysisId;
      analysis = result.data;
      if (command === 'analyze') {
        return { ok: true, analysisId, method: rallyRecognitionMethod(analysis), rallies: analysis.rallies };
      }
    }
    const request = {
      analysis_id: analysisId, destination: 'source' as const,
      selection: await exportSelection(options, settings, analysisId, analysis),
    };
    const event = await runTask((listener) => startExport(listener, request), progress, signal);
    if (event.type !== 'export-result' || event.data.kind === 'custom-artifacts') throw new Error('UNEXPECTED_TASK_RESULT');
    const { outputPath, timing, warning } = event.data;
    return { ok: true, analysisId, outputPath, timing, warning };
  } catch (error) {
    if (error instanceof TaskError) return { ok: false, analysisId, error: error.event };
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof Error && 'code' in error ? String(error.code)
      : /^[A-Z][A-Z_0-9]+$/.test(message) ? message : 'CLI_FAILED';
    return { ok: false, analysisId, error: { code, message } };
  }
}
