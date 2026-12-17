import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  finalJobStatus,
  isTerminalJobStatus,
  mergedExportPlan,
  selectionForAnalysis,
  type CliItemStatus,
  type CliJobRequest,
  type CliJobSelect,
  type CliJobStatus,
} from '../../domain/cli-jobs';
import type { ResolvedJobSettings } from '../../domain/job-settings';
import type { AppEvent } from '../../shared/api';
import type { AnalysisMode, AnalysisResultV1, Calibration, CalibrationChoice, CutSelectionV1, ExportRequest } from '../../shared/contracts';
import type { ExportPlan, PlanExportRequest } from '../../shared/export-plan';
import type { MatchQuery, MatchSelection } from '../../domain/match-update';
import { taskEventListener, type TaskEventSink } from '../task-events';
import type { JobInputFile, RejectedInput } from './job-inputs';
import type { AndroidSendJob } from '../../shared/android-transfer';

/** A phone the job's videos go to, fixed when it was chosen so a reconnect still finds it. */
export type PhoneTarget = { digest: string; label: string; storage_label: string; persistent: boolean };

/** One batch of files handed to the phone send queue, as the queue last reported it. */
export type PhoneSendRecord = {
  send_job_id: string;
  files: string[];
  status: AndroidSendJob['status'];
  confirmation: AndroidSendJob['confirmation'];
  folder: string;
  items: Array<{ name: string; status: string; remote_path: string | null; error: string | null }>;
};

export type CliJobPhone = {
  /** The phone import the videos came from, if any. */
  import_id: string | null;
  target: PhoneTarget;
  sends: PhoneSendRecord[];
  error: string | null;
};

export type CliJobItem = JobInputFile & {
  index: number;
  status: CliItemStatus;
  stage: string | null;
  percent: number | null;
  analysis_id: string | null;
  rally_count: number | null;
  matched_rallies: number | null;
  unknown_bounce_rallies: number | null;
  /** Kept between retries so a failed export reuses its analysis. */
  selection: { value: CutSelectionV1; mode_label: string } | null;
  /** Table corners the agent or user gave; analysis then uses them instead of finding the table. */
  calibration?: Calibration | null;
  /** For an export-plan job: the output this item renders. */
  output_id?: string;
  /** For a match export: what the query selected when it last ran. */
  match_report?: Omit<MatchSelection, 'plan'> | null;
  output_path: string | null;
  /** The output was recovered after a problem: sending it to a phone needs the user's confirmation. */
  output_warning?: boolean;
  skip_reason: 'no_rallies' | 'no_matches' | null;
  warning: string | null;
  error: { phase: 'analysis' | 'export'; code: string; message: string } | null;
};

export type CliJob = {
  schema_version: 1;
  id: string;
  request_id: string | null;
  fingerprint: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  status: CliJobStatus;
  /** Null for an export-plan job, whose times are already in the plan. */
  request: CliJobRequest | null;
  select: CliJobSelect | null;
  settings: ResolvedJobSettings | null;
  /** Set for `exports render`: one item per plan output, rendered exactly as planned. */
  export_plan?: ExportPlan | null;
  /** Set for `matches export`: the plan is built from the match each time the item runs, so a review is picked up. */
  match_export?: { match_id: string; query: MatchQuery } | null;
  rejected_inputs: RejectedInput[];
  items: CliJobItem[];
  merged: null | {
    status: 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';
    output_path: string | null;
    error: { code: string; message: string } | null;
    /** The export plan last rendered, kept with the job as the record of what went into the video. */
    plan?: ExportPlan | null;
  };
  waiting_for: 'desktop_task' | null;
  cancel_requested: boolean;
  /** Set when the outputs also go to a phone; null keeps them on the computer only. */
  phone?: CliJobPhone | null;
};

export type AnalysisStartOptions = {
  videoPath: string;
  calibrationChoice: CalibrationChoice;
  device: 'auto';
  historyVisibility: 'visible';
  normalizeVariableFrameRate: boolean;
  analysisMode: AnalysisMode;
};

export type CliJobManagerDependencies = {
  directory: string;
  startAnalysis(sink: TaskEventSink, options: AnalysisStartOptions): Promise<string>;
  startExport(sink: TaskEventSink, request: ExportRequest): Promise<string>;
  startPlanExport(sink: TaskEventSink, request: PlanExportRequest): Promise<string>;
  cancelTask(taskId: string): unknown;
  hasActiveTasks(): boolean;
  /** A finished analysis and when it was made, which identifies it in an export plan. */
  loadAnalysis(analysisId: string): Promise<{ analysis: AnalysisResultV1; analyzed_at: string }>;
  /** Selects a match's points for a query, from the match as it is now. */
  buildMatchPlan?(matchId: string, query: MatchQuery): Promise<MatchSelection>;
  /** Queues finished outputs for a phone. */
  sendToPhone?(target: PhoneTarget, files: Array<{ localPath: string; warning: boolean }>): Promise<AndroidSendJob>;
  now?(): Date;
  sleep?(milliseconds: number): Promise<void>;
  busyPollMs?: number;
  log?(level: 'INFO' | 'WARN' | 'ERROR', message: string): void;
  /** Older finished jobs beyond this count are forgotten. */
  retainFinished?: number;
};

type Terminal = Exclude<AppEvent, { type: 'progress' }>;

class JobCancelled extends Error {}
/** TTcut is quitting, or something other than this job cancelled its task: stop and leave the rest interrupted. */
class JobStopped extends Error {}

function errorCode(error: unknown): string {
  return error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'TASK_START_FAILED';
}

export class CliJobManager {
  private readonly jobs = new Map<string, CliJob>();
  private readonly queue: string[] = [];
  private readonly saving = new Map<string, Promise<void>>();
  private running = false;
  private stopping = false;
  private currentTask: { jobId: string; taskId: string | null } | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly deps: CliJobManagerDependencies) {}

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private sleep(milliseconds: number): Promise<void> {
    return this.deps.sleep?.(milliseconds) ?? new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  private file(id: string): string {
    return path.join(this.deps.directory, `${id}.json`);
  }

  /** Loads saved jobs. Work that was running when TTcut stopped is marked interrupted, never restarted on its own. */
  async load(): Promise<void> {
    await mkdir(this.deps.directory, { recursive: true, mode: 0o700 });
    const names = (await readdir(this.deps.directory)).filter((name) => /^job_[a-z0-9-]+\.json$/.test(name));
    for (const name of names) {
      try {
        const job = JSON.parse(await readFile(path.join(this.deps.directory, name), 'utf8')) as CliJob;
        if (job.schema_version !== 1 || typeof job.id !== 'string') continue;
        if (!isTerminalJobStatus(job.status)) {
          for (const item of job.items) {
            if (item.status === 'analyzing' || item.status === 'exporting' || item.status === 'pending') item.status = 'interrupted';
            item.stage = null;
            item.percent = null;
          }
          if (job.merged && (job.merged.status === 'running' || job.merged.status === 'pending')) job.merged.status = 'pending';
          job.status = 'interrupted';
          job.waiting_for = null;
          job.updated_at = this.now();
          this.jobs.set(job.id, job);
          await this.save(job);
        } else this.jobs.set(job.id, job);
      } catch {
        this.deps.log?.('WARN', `Ignoring unreadable job file ${name}.`);
      }
    }
  }

  private save(job: CliJob): Promise<void> {
    const write = async () => {
      const target = this.file(job.id);
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(job, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
    };
    const next = (this.saving.get(job.id) ?? Promise.resolve()).then(write, write);
    this.saving.set(job.id, next.catch(() => undefined));
    return next.catch((error: unknown) => {
      this.deps.log?.('ERROR', `Could not save ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private touch(job: CliJob): Promise<void> {
    job.updated_at = this.now();
    return this.save(job);
  }

  list(): CliJob[] {
    return [...this.jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  get(id: string): CliJob | null {
    return this.jobs.get(id) ?? null;
  }

  findByRequestId(requestId: string): CliJob | null {
    return [...this.jobs.values()].find((job) => job.request_id === requestId) ?? null;
  }

  /**
   * Called before TTcut cancels every task on exit: no further task starts,
   * and unfinished items are left interrupted for `jobs retry`.
   */
  stop(): void {
    this.stopping = true;
    this.queue.length = 0;
  }

  isRunningTask(): boolean {
    return this.currentTask !== null;
  }

  hasUnfinishedWork(): boolean {
    return [...this.jobs.values()].some((job) => job.status === 'queued' || job.status === 'running');
  }

  async submit(job: CliJob): Promise<CliJob> {
    this.jobs.set(job.id, job);
    await this.save(job);
    await this.prune();
    this.enqueue(job.id);
    return job;
  }

  private enqueue(id: string): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    if (!this.running) void this.drain();
  }

  /** Resolves when no job is queued or running. For tests and orderly shutdown. */
  whenIdle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async cancel(id: string): Promise<CliJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    // A job waiting for corners or a review counts as settled elsewhere, but it can still be cancelled.
    if (isTerminalJobStatus(job.status) && job.status !== 'interrupted' && job.status !== 'waiting_user') return job;
    job.cancel_requested = true;
    if (job.status === 'queued' || job.status === 'interrupted' || job.status === 'waiting_user') {
      const queued = this.queue.indexOf(id);
      if (queued >= 0) this.queue.splice(queued, 1);
      this.finishCancelled(job);
      await this.touch(job);
      return job;
    }
    if (this.currentTask?.jobId === id && this.currentTask.taskId) this.deps.cancelTask(this.currentTask.taskId);
    await this.touch(job);
    return job;
  }

  private finishCancelled(job: CliJob): void {
    for (const item of job.items) {
      if (item.status === 'pending' || item.status === 'needs_calibration' || item.status === 'blocked_by_review' || item.status === 'interrupted' || item.status === 'analyzing' || item.status === 'exporting') {
        item.status = 'cancelled';
        item.stage = null;
        item.percent = null;
      }
    }
    if (job.merged && job.merged.status !== 'done') job.merged.status = 'cancelled';
    job.status = 'cancelled';
    job.waiting_for = null;
    job.finished_at = this.now();
  }

  /**
   * Requeues unfinished items: failed, cancelled and interrupted ones, or just
   * the one named. Finished items and verified outputs are kept.
   */
  async retry(id: string, itemIndex?: number): Promise<CliJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (!isTerminalJobStatus(job.status)) return job;
    const retryable = (status: CliItemStatus) => status === 'failed' || status === 'cancelled' || status === 'interrupted';
    const targets = job.items.filter((item) => retryable(item.status) && (itemIndex === undefined || item.index === itemIndex));
    const mergedRetry = job.merged !== null && job.merged.status !== 'done' && itemIndex === undefined;
    if (targets.length === 0 && !mergedRetry) return job;
    for (const item of targets) {
      item.status = 'pending';
      item.output_path = null;
      // A failed export keeps its analysis; anything else analyzes again.
      if (item.error?.phase !== 'export') {
        item.analysis_id = null;
        item.selection = null;
      }
      item.error = null;
    }
    if (job.merged) job.merged = { status: 'pending', output_path: null, error: null };
    job.status = 'queued';
    job.cancel_requested = false;
    job.finished_at = null;
    await this.touch(job);
    this.enqueue(job.id);
    return job;
  }

  /**
   * Gives an item the table corners it waits for, and analyzes it again with
   * them. Other items keep their results. Works while the job runs, too.
   */
  async calibrate(id: string, itemIndex: number, calibration: Calibration): Promise<CliJob | null> {
    const job = this.jobs.get(id);
    const item = job?.items.find((candidate) => candidate.index === itemIndex);
    if (!job || !item) return null;
    item.calibration = calibration;
    item.status = 'pending';
    item.analysis_id = null;
    item.selection = null;
    item.rally_count = null;
    item.matched_rallies = null;
    item.unknown_bounce_rallies = null;
    item.output_path = null;
    item.error = null;
    if (job.status !== 'running') {
      if (job.merged && job.merged.status !== 'done') job.merged = { status: 'pending', output_path: null, error: null };
      job.status = 'queued';
      job.cancel_requested = false;
      job.finished_at = null;
      await this.touch(job);
      this.enqueue(job.id);
    } else await this.touch(job);
    return job;
  }

  /**
   * A match changed: outputs that waited for its review run again, from the
   * match as it is now. Outputs already made are not made again.
   */
  async matchChanged(matchId: string): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.match_export?.match_id !== matchId || job.status !== 'waiting_user') continue;
      const blocked = job.items.filter((item) => item.status === 'blocked_by_review');
      if (blocked.length === 0) continue;
      for (const item of blocked) {
        item.status = 'pending';
        item.error = null;
      }
      job.status = 'queued';
      job.finished_at = null;
      await this.touch(job);
      this.enqueue(job.id);
    }
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.queue.length && !this.stopping) {
        const id = this.queue.shift()!;
        const job = this.jobs.get(id);
        if (job && job.status === 'queued') await this.runJob(job);
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  /** Starts one task through its own listener and waits for its terminal event. */
  private async runTask(job: CliJob, start: (sink: TaskEventSink) => Promise<string>, onProgress: (stage: string, percent: number) => void): Promise<Terminal> {
    while (true) {
      if (job.cancel_requested) throw new JobCancelled();
      if (this.stopping) throw new JobStopped();
      // One task at a time across TTcut: wait for the desktop's own work to finish.
      if (this.deps.hasActiveTasks()) {
        if (job.waiting_for !== 'desktop_task') {
          job.waiting_for = 'desktop_task';
          await this.touch(job);
        }
        await this.sleep(this.deps.busyPollMs ?? 2000);
        continue;
      }
      let resolveTerminal!: (event: Terminal) => void;
      const terminal = new Promise<Terminal>((resolve) => { resolveTerminal = resolve; });
      const sink = taskEventListener((event) => {
        if (event.type === 'progress') onProgress(event.data.stage, event.data.percent);
        else resolveTerminal(event);
      });
      this.currentTask = { jobId: job.id, taskId: null };
      try {
        const taskId = await start(sink);
        this.currentTask = { jobId: job.id, taskId };
        if (job.waiting_for) {
          job.waiting_for = null;
          await this.touch(job);
        }
        if (job.cancel_requested) this.deps.cancelTask(taskId);
        return await terminal;
      } catch (error) {
        if (error instanceof Error && error.message === 'TASK_BUSY') continue;
        throw error;
      } finally {
        this.currentTask = null;
      }
    }
  }

  private analysisOptions(job: CliJob, item: CliJobItem): AnalysisStartOptions {
    const settings = job.settings!.effective_settings;
    const fast = settings.analysis_mode === 'fast';
    return {
      videoPath: item.path,
      // Batch work calibrates automatically, as on the desktop batch page,
      // unless corners were given for this video.
      calibrationChoice: fast ? { method: 'none' } : item.calibration ? { method: 'manual', calibration: item.calibration } : { method: 'automatic' },
      device: 'auto',
      historyVisibility: 'visible',
      normalizeVariableFrameRate: settings.normalize_variable_frame_rate,
      analysisMode: settings.analysis_mode,
    };
  }

  private progressUpdater(item: CliJobItem) {
    return (stage: string, percent: number) => {
      item.stage = stage;
      item.percent = Math.max(0, Math.min(100, Math.round(percent)));
    };
  }

  private async analyzeItem(job: CliJob, item: CliJobItem): Promise<AnalysisResultV1 | null> {
    if (item.analysis_id) {
      try {
        return (await this.deps.loadAnalysis(item.analysis_id)).analysis;
      } catch {
        item.analysis_id = null;
        item.selection = null;
      }
    }
    item.status = 'analyzing';
    item.stage = null;
    item.percent = 0;
    await this.touch(job);
    let terminal: Terminal;
    try {
      terminal = await this.runTask(job, (sink) => this.deps.startAnalysis(sink, this.analysisOptions(job, item)), this.progressUpdater(item));
    } catch (error) {
      if (error instanceof JobCancelled || error instanceof JobStopped) throw error;
      item.status = 'failed';
      item.error = { phase: 'analysis', code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      return null;
    }
    if (terminal.type === 'analysis-result') {
      item.analysis_id = terminal.analysisId;
      item.rally_count = terminal.data.rallies.length;
      item.warning = terminal.data.processing?.mode === 'vfr_fallback' ? terminal.data.processing.warning_code ?? 'CFR_FALLBACK' : null;
      return terminal.data;
    }
    if (terminal.type === 'error' && /CANCELLED$/.test(terminal.code)) throw job.cancel_requested ? new JobCancelled() : new JobStopped();
    // As on the desktop batch page: the table must be marked by hand, the rest carries on.
    if (terminal.type === 'error' && !item.calibration && (terminal.code === 'AUTO_CALIBRATION_FAILED' || terminal.code === 'TABLE_MODEL_RESOURCE_ERROR')) {
      item.status = 'needs_calibration';
      item.error = { phase: 'analysis', code: terminal.code, message: terminal.message };
      return null;
    }
    item.status = 'failed';
    item.error = terminal.type === 'error'
      ? { phase: 'analysis', code: terminal.code, message: terminal.message }
      : { phase: 'analysis', code: 'UNEXPECTED_RESULT', message: `Unexpected ${terminal.type}.` };
    return null;
  }

  /** Builds the plan from the match now, then renders it; waits for review instead of guessing a score. */
  private async renderMatchOutput(job: CliJob, item: CliJobItem): Promise<void> {
    const { match_id: matchId, query } = job.match_export!;
    let selection: MatchSelection;
    try {
      selection = await this.deps.buildMatchPlan!(matchId, query);
    } catch (error) {
      item.status = 'failed';
      item.error = { phase: 'export', code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      return;
    }
    const { plan, ...report } = selection;
    item.match_report = report;
    item.matched_rallies = report.selected.length;
    if (!plan) {
      if (report.selected.length === 0) {
        item.status = 'skipped';
        item.skip_reason = 'no_matches';
      } else {
        item.status = 'blocked_by_review';
        item.error = { phase: 'export', code: 'SCORES_NEED_REVIEW', message: 'Some winners are undecided; the scoreboard output waits for the review.' };
      }
      return;
    }
    await this.renderPlanOutput(job, item, plan, 'match');
  }

  /** One output of an export plan; the plan was checked on submit and is checked again by the render. */
  private async renderPlanOutput(job: CliJob, item: CliJobItem, plan: ExportPlan = job.export_plan!, outputId: string = item.output_id!): Promise<void> {
    item.status = 'exporting';
    item.stage = null;
    item.percent = 0;
    await this.touch(job);
    let terminal: Terminal;
    try {
      terminal = await this.runTask(job, (sink) => this.deps.startPlanExport(sink, { plan, output_id: outputId }), this.progressUpdater(item));
    } catch (error) {
      if (error instanceof JobCancelled || error instanceof JobStopped) throw error;
      item.status = 'failed';
      item.error = { phase: 'export', code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      return;
    }
    if (terminal.type === 'batch-export-result') {
      item.status = 'done';
      item.output_path = terminal.data.outputPath;
      return;
    }
    if (terminal.type === 'error' && /CANCELLED$/.test(terminal.code)) throw job.cancel_requested ? new JobCancelled() : new JobStopped();
    if (terminal.type === 'error' && terminal.code === 'EXPORT_PLAN_BLOCKED') {
      item.status = 'blocked_by_review';
      item.error = { phase: 'export', code: terminal.code, message: 'A score in this output waits for a winner to be decided.' };
      return;
    }
    item.status = 'failed';
    item.error = terminal.type === 'error'
      ? { phase: 'export', code: terminal.code, message: terminal.message }
      : { phase: 'export', code: 'UNEXPECTED_RESULT', message: `Unexpected ${terminal.type}.` };
  }

  private async processItem(job: CliJob, item: CliJobItem): Promise<void> {
    if (job.export_plan) return this.renderPlanOutput(job, item);
    if (job.match_export) return this.renderMatchOutput(job, item);
    // Manual calibration was asked for: wait for corners rather than finding the table automatically.
    if (job.request!.settings.calibration_method === 'manual' && job.settings!.effective_settings.analysis_mode !== 'fast' && !item.calibration && !item.analysis_id) {
      item.status = 'needs_calibration';
      item.error = { phase: 'analysis', code: 'MANUAL_CALIBRATION_REQUESTED', message: 'Manual calibration was requested: give the table corners for this video.' };
      return;
    }
    const result = await this.analyzeItem(job, item);
    if (!result) return;
    item.rally_count = result.rallies.length;
    if (job.select! === 'analyze_only') {
      item.status = 'done';
      return;
    }
    if (!item.selection) {
      const choice = selectionForAnalysis(result, job.select!, job.settings!.effective_settings);
      if (choice.kind === 'unsupported') {
        item.status = 'failed';
        item.error = {
          phase: 'analysis',
          code: choice.reason === 'bounces_unavailable' ? 'BOUNCES_UNAVAILABLE' : 'DURATION_TIER_UNAVAILABLE',
          message: choice.reason === 'bounces_unavailable'
            ? 'This analysis has no bounce counts; the bounce condition cannot be applied.'
            : 'Duration tiers apply only to results without bounce counts.',
        };
        return;
      }
      item.matched_rallies = choice.matchedRallies;
      item.unknown_bounce_rallies = choice.unknownBounceRallies;
      if (choice.kind === 'skip') {
        // No video is made from nothing; this is a normal outcome.
        item.status = 'skipped';
        item.skip_reason = choice.reason;
        return;
      }
      item.selection = { value: choice.selection, mode_label: choice.modeLabel };
    }
    if (job.request!.output === 'merged') {
      item.status = 'done';
      return;
    }
    item.status = 'exporting';
    item.stage = null;
    item.percent = 0;
    await this.touch(job);
    let terminal: Terminal;
    try {
      terminal = await this.runTask(job, (sink) => this.deps.startExport(sink, {
        analysis_id: item.analysis_id!,
        selection: item.selection!.value,
        destination: 'source',
        mode_label: item.selection!.mode_label,
      }), this.progressUpdater(item));
    } catch (error) {
      if (error instanceof JobCancelled || error instanceof JobStopped) throw error;
      item.status = 'failed';
      item.error = { phase: 'export', code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      return;
    }
    if (terminal.type === 'export-result' && terminal.data.kind !== 'custom-artifacts') {
      item.status = 'done';
      item.output_path = terminal.data.outputPath;
      if (terminal.data.warning) {
        item.warning = terminal.data.warning.code;
        item.output_warning = true;
      }
      return;
    }
    if (terminal.type === 'error' && /CANCELLED$/.test(terminal.code)) throw job.cancel_requested ? new JobCancelled() : new JobStopped();
    item.status = 'failed';
    item.error = terminal.type === 'error'
      ? { phase: 'export', code: terminal.code, message: terminal.message }
      : { phase: 'export', code: 'UNEXPECTED_RESULT', message: `Unexpected ${terminal.type}.` };
  }

  private async mergeOutputs(job: CliJob): Promise<boolean> {
    const merged = job.merged!;
    const items = job.items.filter((item) => item.status === 'done' && item.analysis_id && item.selection);
    merged.status = 'running';
    await this.touch(job);
    let terminal: Terminal;
    try {
      const sources = await Promise.all(items.map(async (item) => {
        const { analysis, analyzed_at } = await this.deps.loadAnalysis(item.analysis_id!);
        return { index: item.index, analysis_id: item.analysis_id!, analyzed_at, analysis, selection: item.selection!.value };
      }));
      const plan = mergedExportPlan(sources);
      merged.plan = plan;
      if (!plan) {
        merged.status = 'skipped';
        return false;
      }
      terminal = await this.runTask(job, (sink) => this.deps.startPlanExport(sink, { plan, output_id: 'merged' }), () => undefined);
    } catch (error) {
      if (error instanceof JobCancelled || error instanceof JobStopped) throw error;
      merged.status = 'failed';
      merged.error = { code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      return true;
    }
    if (terminal.type === 'batch-export-result') {
      merged.status = 'done';
      merged.output_path = terminal.data.outputPath;
      return false;
    }
    if (terminal.type === 'error' && /CANCELLED$/.test(terminal.code)) throw job.cancel_requested ? new JobCancelled() : new JobStopped();
    if (terminal.type === 'error' && terminal.code === 'BATCH_EXPORT_EMPTY') {
      merged.status = 'skipped';
      return false;
    }
    merged.status = 'failed';
    merged.error = terminal.type === 'error' ? { code: terminal.code, message: terminal.message } : { code: 'UNEXPECTED_RESULT', message: terminal.type };
    return true;
  }

  private async runJob(job: CliJob): Promise<void> {
    job.status = 'running';
    await this.touch(job);
    let mergedFailed = false;
    try {
      // Corners given while the job runs put an earlier item back to pending: go round again.
      for (let next = job.items.find((item) => item.status === 'pending'); next; next = job.items.find((item) => item.status === 'pending')) {
        // Each item fails on its own; the rest of the job continues.
        await this.processItem(job, next);
        next.stage = null;
        next.percent = null;
        await this.touch(job);
      }
      // A merged video waits for every video, including those waiting for corners.
      if (job.merged && !job.items.some((item) => item.status === 'needs_calibration')) mergedFailed = await this.mergeOutputs(job);
      job.status = finalJobStatus(job.items, mergedFailed, false);
      job.finished_at = this.now();
    } catch (error) {
      if (error instanceof JobCancelled) this.finishCancelled(job);
      else {
        if (!(error instanceof JobStopped)) this.deps.log?.('ERROR', `Job ${job.id} stopped: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        for (const item of job.items) {
          if (item.status === 'analyzing' || item.status === 'exporting' || item.status === 'pending') item.status = 'interrupted';
        }
        job.status = 'interrupted';
        job.finished_at = this.now();
      }
    }
    job.waiting_for = null;
    await this.touch(job);
    this.deps.log?.('INFO', `Job ${job.id} ${job.status}.`);
    await this.deliverToPhone(job);
  }

  /**
   * Sends outputs made since the last send to the job's phone, once the job
   * has finished making them. A job waiting for review or corners sends
   * nothing yet, so each video goes once.
   */
  private async deliverToPhone(job: CliJob): Promise<void> {
    const phone = job.phone;
    if (!phone || !this.deps.sendToPhone || (job.status !== 'completed' && job.status !== 'partial_failure')) return;
    const sent = new Set(phone.sends.flatMap((record) => record.files));
    const files = [
      ...job.items.filter((item) => item.status === 'done' && item.output_path).map((item) => ({ localPath: item.output_path!, warning: item.output_warning === true })),
      ...(job.merged?.status === 'done' && job.merged.output_path ? [{ localPath: job.merged.output_path, warning: false }] : []),
    ].filter((file) => !sent.has(file.localPath));
    if (files.length === 0) return;
    try {
      const send = await this.deps.sendToPhone(phone.target, files);
      phone.sends.push({ send_job_id: send.jobId, files: files.map((file) => file.localPath), ...sendState(send) });
      phone.error = null;
    } catch (error) {
      phone.error = errorCode(error);
      this.deps.log?.('WARN', `Job ${job.id} could not queue its phone send: ${phone.error}.`);
    }
    await this.touch(job);
  }

  /** The phone send queue reported progress: keep the job's record of it current. */
  async phoneSendUpdated(send: AndroidSendJob): Promise<void> {
    for (const job of this.jobs.values()) {
      const record = job.phone?.sends.find((candidate) => candidate.send_job_id === send.jobId);
      if (!record) continue;
      const next = sendState(send);
      if (JSON.stringify(next) === JSON.stringify({ status: record.status, confirmation: record.confirmation, folder: record.folder, items: record.items })) return;
      Object.assign(record, next);
      await this.touch(job);
      return;
    }
  }

  /**
   * Sends a job's outputs to a phone: now if it has finished, otherwise when
   * it does. Files already sent to the job's phone are not sent again.
   */
  async armPhone(id: string, target: PhoneTarget, importId: string | null = null): Promise<CliJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const keep = job.phone && job.phone.target.digest === target.digest ? job.phone.sends : [];
    job.phone = { import_id: importId ?? job.phone?.import_id ?? null, target, sends: keep, error: null };
    await this.touch(job);
    if (!this.running || !this.queue.includes(id)) await this.deliverToPhone(job);
    return job;
  }

  private async prune(): Promise<void> {
    const keep = this.deps.retainFinished ?? 100;
    const finished = this.list().filter((job) => isTerminalJobStatus(job.status) && job.status !== 'interrupted');
    for (const job of finished.slice(keep)) {
      this.jobs.delete(job.id);
      await rm(this.file(job.id), { force: true }).catch(() => undefined);
    }
  }
}

function sendState(send: AndroidSendJob): Omit<PhoneSendRecord, 'send_job_id' | 'files'> {
  return {
    status: send.status,
    confirmation: send.confirmation,
    folder: send.folder,
    items: send.items.map((item) => ({ name: item.name, status: item.status, remote_path: item.remotePath, error: item.errorCode })),
  };
}

export type PhoneDeliveryStatus =
  | 'waiting_for_export' | 'nothing_to_send' | 'not_sent' | 'sending' | 'waiting_for_device'
  | 'awaiting_confirmation' | 'saved' | 'partial' | 'failed' | 'cancelled';

/** Where the phone copies stand. "saved" means written and read back, not that the gallery shows them yet. */
export function phoneView(job: CliJob) {
  const phone = job.phone;
  if (!phone) return null;
  const items = phone.sends.flatMap((record) => record.items);
  const settled = job.status === 'completed' || job.status === 'partial_failure';
  const count = (status: string) => items.filter((item) => item.status === status).length;
  let status: PhoneDeliveryStatus;
  if (phone.error) status = 'failed';
  else if (phone.sends.length === 0) status = settled ? 'nothing_to_send' : isTerminalJobStatus(job.status) && job.status !== 'waiting_user' ? 'not_sent' : 'waiting_for_export';
  else if (phone.sends.some((record) => record.status === 'awaiting_confirmation')) status = 'awaiting_confirmation';
  else if (phone.sends.some((record) => record.status === 'waiting_for_device')) status = 'waiting_for_device';
  else if (phone.sends.some((record) => record.status === 'queued' || record.status === 'running')) status = 'sending';
  else if (items.length > 0 && count('saved') === items.length) status = 'saved';
  else if (count('saved') > 0) status = 'partial';
  else if (items.length > 0 && count('cancelled') === items.length) status = 'cancelled';
  else status = 'failed';
  // A job made new outputs (a retry, a review) that are not sent yet.
  if ((status === 'saved' || status === 'partial') && !isTerminalJobStatus(job.status)) status = 'waiting_for_export';
  return {
    target: phone.target.label,
    storage: phone.target.storage_label,
    folder: phone.sends[0]?.folder ?? 'Movies/TTcut',
    import_id: phone.import_id,
    status,
    saved: count('saved'),
    needs_check: count('needs_check'),
    failed: count('failed'),
    pending: items.filter((item) => item.status === 'waiting' || item.status === 'sending' || item.status === 'verifying').length,
    error: phone.error,
    files: phone.sends.flatMap((record) => record.items.map((item, index) => ({
      computer: record.files[index] ?? null,
      phone_path: item.remote_path,
      status: item.status,
      error: item.error,
    }))),
  };
}

const PHONE_NEXT_ACTIONS: Partial<Record<PhoneDeliveryStatus, string>> = {
  waiting_for_device: 'connect_phone',
  awaiting_confirmation: 'confirm_phone_send',
  partial: 'retry_phone_send',
  failed: 'retry_phone_send',
};

/** What `jobs status` returns: counts, outputs and the next thing to do. */
export function jobView(job: CliJob) {
  const count = (status: CliItemStatus) => job.items.filter((item) => item.status === status).length;
  const analyzed = job.items.filter((item) => item.analysis_id !== null).length;
  const failed = count('failed');
  const nextAction = job.waiting_for === 'desktop_task' ? 'wait_for_desktop_task'
    : job.status === 'waiting_user' && job.items.some((item) => item.status === 'needs_calibration') ? 'provide_calibration'
    : job.status === 'waiting_user' ? 'review_scores'
    : job.status === 'interrupted' ? 'retry_job'
    : (job.status === 'partial_failure' || job.status === 'failed') && failed + (job.merged?.status === 'failed' ? 1 : 0) > 0 ? 'retry_failed_items'
    : null;
  const phone = phoneView(job);
  const phoneFor = (computer: string) => {
    const file = phone?.files.find((candidate) => candidate.computer === computer);
    return file ? { path: file.phone_path, status: file.status, error: file.error } : null;
  };
  const outputs = [
    ...job.items.filter((item) => item.output_path).map((item) => ({ item: item.index, computer: item.output_path!, phone: phoneFor(item.output_path!) })),
    ...(job.merged?.output_path ? [{ item: null, computer: job.merged.output_path, phone: phoneFor(job.merged.output_path) }] : []),
  ];
  return {
    job_id: job.id,
    status: job.status,
    created_at: job.created_at,
    finished_at: job.finished_at,
    kind: job.export_plan ? 'export_plan' : job.match_export ? 'match_export' : 'videos',
    select: job.select,
    output: job.export_plan ? 'plan' : job.match_export ? 'match' : job.request!.output,
    ...(job.match_export ? { match_id: job.match_export.match_id, query: job.match_export.query } : {}),
    effective_settings: job.settings?.effective_settings ?? null,
    overrides: job.settings?.overrides ?? [],
    progress: {
      total: job.items.length,
      analyzed,
      done: count('done'),
      skipped: count('skipped'),
      failed,
      needs_calibration: count('needs_calibration'),
      blocked_by_review: count('blocked_by_review'),
      cancelled: count('cancelled'),
      interrupted: count('interrupted'),
      pending: count('pending'),
      active: job.items.find((item) => item.status === 'analyzing' || item.status === 'exporting')?.index ?? null,
    },
    waiting_for: job.waiting_for,
    items: job.items.map((item) => ({
      index: item.index,
      ...(item.output_id ? { output_id: item.output_id } : {}),
      name: item.name,
      path: item.path,
      status: item.status,
      stage: item.stage,
      percent: item.percent,
      analysis_id: item.analysis_id,
      calibration: item.calibration ? 'given' : null,
      rally_count: item.rally_count,
      matched_rallies: item.matched_rallies,
      unknown_bounce_rallies: item.unknown_bounce_rallies,
      output_path: item.output_path,
      skip_reason: item.skip_reason,
      warning: item.warning,
      error: item.error,
      ...(item.match_report ? { match_report: item.match_report } : {}),
    })),
    merged: job.merged,
    rejected_inputs: job.rejected_inputs,
    outputs,
    phone,
    next_action: nextAction ?? (phone ? PHONE_NEXT_ACTIONS[phone.status] ?? null : null),
  };
}
