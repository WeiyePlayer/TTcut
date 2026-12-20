// @vitest-environment node
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import provenance from './fixtures/hybrid-provenance.json';
import { CliError } from '../src/shared/cli-protocol';
import { analysisResultSchema, type AnalysisResultV1, type AppSettings, type ComponentStatus } from '../src/shared/contracts';
import type { AppEvent } from '../src/shared/api';
import type { PlanExportRequest } from '../src/shared/export-plan';
import { createJobCommandHandlers } from '../src/main/cli/job-commands';
import { CliJobManager, jobView, type AnalysisStartOptions } from '../src/main/cli/jobs';
import { taskEventListener, type TaskEventSink } from '../src/main/task-events';

const defaults: AppSettings = {
  language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 2.5, post_roll_seconds: 1,
  normalize_variable_frame_rate: false, scoreboard_style: 'classic', analysis_mode: 'standard',
};
const components: ComponentStatus = {
  analysis: { available: true, version: '1', path: null, acceleration: 'cpu', detail: null },
  media: { available: true, version: '1', path: null, active_encoder: 'libx264', x264_available: true, detail: null },
};

function hybrid(bounces: number[]): AnalysisResultV1 {
  const times: number[] = [];
  const rallies = bounces.map((count, index) => {
    const start = 10 + index * 20;
    for (let bounce = 0; bounce < count; bounce += 1) times.push(start + 0.4 * (bounce + 1));
    return { id: `rally_${String(index + 1).padStart(3, '0')}`, index: index + 1, start_time_seconds: start, end_time_seconds: start + 0.4 * (count + 1), bounce_count: count };
  });
  return analysisResultSchema.parse({
    schema_version: 3,
    video: { path: 'v.mp4', duration_seconds: 200, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' },
    rally_recognition: structuredClone(provenance), rallies, bounce_times_seconds: times, excluded_fragments: [],
  });
}

type Behaviour = { analysis?: AnalysisResultV1 | { error: string }; export?: { error: string } };

/** Fake task modules: each start emits progress, then a terminal event, through the sink it was given. */
class FakeTasks {
  behaviour = new Map<string, Behaviour>();
  analyses = new Map<string, AnalysisResultV1>();
  started: Array<{ kind: string; target: string; options?: unknown }> = [];
  active = false;
  hold: { release: () => void } | null = null;
  cancelled: string[] = [];
  private pending = new Map<string, (event: AppEvent) => void>();
  private counter = 0;

  private emit(sink: TaskEventSink, event: AppEvent) {
    if ('kind' in sink && sink.kind === 'task-event-listener') sink.emit(event);
  }

  async startAnalysis(sink: TaskEventSink, options: AnalysisStartOptions): Promise<string> {
    const taskId = `task-${++this.counter}`;
    this.started.push({ kind: 'analysis', target: path.basename(options.videoPath), options });
    const behaviour = this.behaviour.get(path.basename(options.videoPath))?.analysis ?? hybrid([9]);
    const finish = (event: AppEvent) => setImmediate(() => this.emit(sink, event));
    this.pending.set(taskId, finish);
    setImmediate(async () => {
      this.emit(sink, { type: 'progress', data: { taskId, kind: 'analysis', stage: 'detecting', percent: 40 } });
      if (this.hold) await new Promise<void>((resolve) => { this.hold!.release = resolve; });
      if (!this.pending.has(taskId)) return;
      this.pending.delete(taskId);
      if ('error' in behaviour) finish({ type: 'error', taskId, code: behaviour.error, message: behaviour.error });
      else {
        const analysisId = `analysis-${path.basename(options.videoPath)}`;
        this.analyses.set(analysisId, behaviour);
        finish({ type: 'analysis-result', taskId, analysisId, data: behaviour });
      }
    });
    return taskId;
  }

  async startExport(sink: TaskEventSink, request: { analysis_id: string; mode_label?: string | undefined }): Promise<string> {
    const taskId = `task-${++this.counter}`;
    this.started.push({ kind: 'export', target: request.analysis_id, options: request });
    const failure = [...this.behaviour.entries()].find(([name]) => request.analysis_id === `analysis-${name}`)?.[1].export;
    setImmediate(() => this.emit(sink, failure
      ? { type: 'error', taskId, code: failure.error, message: failure.error }
      : { type: 'export-result', taskId, data: { taskId, analysisId: request.analysis_id, outputPath: `/out/${request.analysis_id}_${request.mode_label}.mp4`, outputName: 'x', mediaUrl: 'x', timing: {} as never } }));
    return taskId;
  }

  async startPlanExport(sink: TaskEventSink, request: PlanExportRequest): Promise<string> {
    const taskId = `task-${++this.counter}`;
    this.started.push({ kind: 'plan', target: String(request.plan.segments.length), options: request });
    setImmediate(() => this.emit(sink, { type: 'batch-export-result', taskId, data: { outputPath: '/out/merged.mp4', mediaUrl: 'x', width: 1, height: 1, skippedAnalysisIds: [] } }));
    return taskId;
  }

  cancelTask(taskId: string) {
    this.cancelled.push(taskId);
    const finish = this.pending.get(taskId);
    this.pending.delete(taskId);
    finish?.({ type: 'error', taskId, code: 'ANALYSIS_CANCELLED', message: 'cancelled' });
    this.hold?.release();
  }
}

describe('CLI jobs', () => {
  let root = '';
  let tasks: FakeTasks;
  let manager: CliJobManager;
  let configured: Partial<AppSettings>;
  let ids = 0;

  const handlers = () => createJobCommandHandlers({
    manager,
    loadConfiguredSettings: async () => configured,
    defaultSettings: defaults,
    inspectComponents: async () => components,
    createJobId: () => `job_${++ids}`,
  });

  const makeManager = () => new CliJobManager({
    directory: path.join(root, 'jobs'),
    startAnalysis: (sink, options) => tasks.startAnalysis(sink, options),
    startExport: (sink, request) => tasks.startExport(sink, request),
    startPlanExport: (sink, request) => tasks.startPlanExport(sink, request),
    cancelTask: (taskId) => tasks.cancelTask(taskId),
    hasActiveTasks: () => tasks.active,
    loadAnalysis: async (id) => {
      const found = tasks.analyses.get(id);
      if (!found) throw new Error('HISTORY_NOT_FOUND');
      return { analysis: found, analyzed_at: `analyzed-${id}` };
    },
    sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    busyPollMs: 5,
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-jobs-')));
    for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) await writeFile(path.join(root, name), 'video');
    tasks = new FakeTasks();
    configured = {};
    ids = 0;
    manager = makeManager();
    await manager.load();
  });
  afterEach(async () => {
    await manager.whenIdle();
    await rm(root, { recursive: true, force: true });
  });

  const video = (name: string) => path.join(root, name);

  it('plans without starting anything and reports settings, rejects and notes', async () => {
    configured = { analysis_mode: 'fast', calibration_method: 'manual' };
    const plan = await handlers()['jobs.plan']!({ inputs: [video('a.mp4'), video('missing.mp4')], settings: { highlight: { kind: 'bounces', op: 'gt', value: 8 } } }) as Record<string, any>;
    expect(plan).toMatchObject({
      ready: true, select: 'highlights', output: 'separate', notes: ['batch_calibrates_automatically'],
      inputs: { count: 1, rejected: [{ reason: 'not_found' }] },
      effective_settings: { analysis_mode: 'standard', highlight: { kind: 'bounces', op: 'gt', value: 8 } },
      overrides: [{ key: 'analysis_mode', reason: 'bounces_required' }],
    });
    expect(tasks.started).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it('waits for corners when manual calibration is asked for, and accepts any bounce count for a merged video', async () => {
    const plan = await handlers()['jobs.plan']!({ inputs: [video('a.mp4')], output: 'merged', settings: { calibration_method: 'manual', highlight: { kind: 'bounces', op: 'gte', value: 8 } } }) as Record<string, any>;
    expect(plan).toMatchObject({ ready: true, problems: [], notes: ['manual_calibration_waits_for_corners'] });
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')], output: 'merged', settings: { calibration_method: 'manual' } });
    await manager.whenIdle();
    const view = jobView(manager.get('job_1')!);
    // Nothing is analyzed with an automatically found table; the merged video waits too.
    expect(view).toMatchObject({ status: 'waiting_user', next_action: 'provide_calibration', progress: { needs_calibration: 2 }, merged: { status: 'pending' } });
    expect(view.items.map((item) => item.error?.code)).toEqual(['MANUAL_CALIBRATION_REQUESTED', 'MANUAL_CALIBRATION_REQUESTED']);
    expect(tasks.started).toEqual([]);

    // Not a table tennis video after all: the waiting job can be cancelled.
    await handlers()['jobs.cancel']!({ job_id: 'job_1' });
    const cancelled = jobView(manager.get('job_1')!);
    expect(cancelled).toMatchObject({ status: 'cancelled', next_action: null, merged: { status: 'cancelled' } });
    expect(cancelled.items.map((item) => item.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('carries on past a table it cannot find, then analyzes that video with the corners given', async () => {
    tasks.behaviour.set('b.mp4', { analysis: { error: 'AUTO_CALIBRATION_FAILED' } });
    // Calibration only happens in standard mode; CLI jobs are fast unless asked otherwise.
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4'), video('c.mp4')], output: 'merged',
      settings: { analysis_mode: 'standard' } });
    await manager.whenIdle();
    let view = jobView(manager.get('job_1')!);
    expect(view.items.map((item) => item.status)).toEqual(['done', 'needs_calibration', 'done']);
    expect(view).toMatchObject({ status: 'waiting_user', next_action: 'provide_calibration', merged: { status: 'pending' } });
    expect(tasks.started.filter((task) => task.kind === 'plan')).toEqual([]);

    tasks.behaviour.delete('b.mp4');
    tasks.started = [];
    const calibration = { video_width: 1280, video_height: 720, points: { top_left: [400, 200], top_right: [880, 200], bottom_right: [1050, 620], bottom_left: [230, 620] } } as const;
    await manager.calibrate('job_1', 2, structuredClone(calibration) as never);
    await manager.whenIdle();
    view = jobView(manager.get('job_1')!);
    expect(view).toMatchObject({ status: 'completed', merged: { status: 'done' } });
    expect(view.items[1]).toMatchObject({ status: 'done', calibration: 'given' });
    // Only b was analyzed again, with the corners; the merged video then took all three.
    expect(tasks.started.filter((task) => task.kind === 'analysis').map((task) => task.options)).toEqual([
      expect.objectContaining({ videoPath: video('b.mp4'), calibrationChoice: { method: 'manual', calibration } }),
    ]);
    expect(tasks.started.filter((task) => task.kind === 'plan')).toHaveLength(1);
  });

  it('analyzes and exports each video, continuing past a failure and a video without matches', async () => {
    tasks.behaviour.set('b.mp4', { analysis: { error: 'WORKER_EXITED' } });
    tasks.behaviour.set('c.mp4', { analysis: hybrid([3, 4]) });
    const submitted = await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4'), video('c.mp4')], settings: { highlight: { kind: 'bounces', op: 'gt', value: 8 } } }) as Record<string, any>;
    expect(submitted).toMatchObject({ duplicate: false, job_id: 'job_1', status: expect.stringMatching(/^(queued|running)$/) });
    await manager.whenIdle();
    const view = jobView(manager.get('job_1')!);
    expect(view.status).toBe('partial_failure');
    expect(view.items.map((item) => [item.name, item.status, item.skip_reason, item.error?.code ?? null])).toEqual([
      ['a.mp4', 'done', null, null], ['b.mp4', 'failed', null, 'WORKER_EXITED'], ['c.mp4', 'skipped', 'no_matches', null],
    ]);
    expect(view.outputs).toEqual([{ item: 1, computer: '/out/analysis-a.mp4_精彩回合_8板.mp4', phone: null }]);
    expect(view.next_action).toBe('retry_failed_items');
    expect(tasks.started.filter((task) => task.kind === 'analysis').map((task) => task.options)).toEqual(
      ['a.mp4', 'b.mp4', 'c.mp4'].map((name) => expect.objectContaining({ videoPath: video(name), calibrationChoice: { method: 'automatic' }, historyVisibility: 'visible', analysisMode: 'standard' })),
    );
    // The custom selection for "more than 8" reached the export.
    expect(tasks.started.find((task) => task.kind === 'export')?.options).toMatchObject({ destination: 'source', selection: { mode: 'custom' } });
    const saved = JSON.parse(await readFile(path.join(root, 'jobs', 'job_1.json'), 'utf8'));
    expect(saved.status).toBe('partial_failure');
  });

  it('retries only failed items and reuses an analysis whose export failed', async () => {
    tasks.behaviour.set('a.mp4', { export: { error: 'DISK_SPACE_LOW' } });
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')] });
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!).items.map((item) => item.status)).toEqual(['failed', 'done']);
    tasks.behaviour.delete('a.mp4');
    tasks.started = [];
    await handlers()['jobs.retry']!({ job_id: 'job_1' });
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!).status).toBe('completed');
    expect(tasks.started.map((task) => task.kind)).toEqual(['export']);
  });

  it('waits while the desktop runs a task, then continues', async () => {
    tasks.active = true;
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4')] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(jobView(manager.get('job_1')!)).toMatchObject({ status: 'running', waiting_for: 'desktop_task', next_action: 'wait_for_desktop_task' });
    expect(tasks.started).toEqual([]);
    tasks.active = false;
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!)).toMatchObject({ status: 'completed', waiting_for: null });
  });

  it('cancels the running task and the rest of the job only', async () => {
    tasks.hold = { release: () => undefined };
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.isRunningTask()).toBe(true);
    await handlers()['jobs.cancel']!({ job_id: 'job_1' });
    await manager.whenIdle();
    const view = jobView(manager.get('job_1')!);
    expect(view.status).toBe('cancelled');
    expect(view.items.map((item) => item.status)).toEqual(['cancelled', 'cancelled']);
    expect(tasks.cancelled).toEqual(['task-1']);
  });

  it('leaves the job interrupted, without starting the next item, when TTcut stops for exit', async () => {
    tasks.hold = { release: () => undefined };
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')] });
    await handlers()['jobs.submit']!({ inputs: [video('c.mp4')] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.stop();
    // What the desktop's exit path does next: cancel every task.
    tasks.cancelTask('task-1');
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!)).toMatchObject({ status: 'interrupted', next_action: 'retry_job' });
    expect(jobView(manager.get('job_1')!).items.map((item) => item.status)).toEqual(['interrupted', 'interrupted']);
    expect(manager.get('job_2')!.status).toBe('queued');
    expect(tasks.started.map((task) => task.target)).toEqual(['a.mp4']);
  });

  it('merges the job into one video after analyzing every item', async () => {
    tasks.behaviour.set('b.mp4', { analysis: hybrid([2]) });
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')], output: 'merged', settings: { highlight: { kind: 'bounces', op: 'gt', value: 7 } } });
    await manager.whenIdle();
    const view = jobView(manager.get('job_1')!);
    expect(view).toMatchObject({ status: 'completed', merged: { status: 'done', output_path: '/out/merged.mp4' } });
    expect(view.items.map((item) => item.status)).toEqual(['done', 'skipped']);
    expect(tasks.started.map((task) => task.kind)).toEqual(['analysis', 'analysis', 'plan']);
    const request = tasks.started.at(-1)!.options as PlanExportRequest;
    expect(request.output_id).toBe('merged');
    expect(request.plan.sources).toEqual([{ source_key: 'item-1', analysis_id: 'analysis-a.mp4', analyzed_at: 'analyzed-analysis-a.mp4', draft_revision: null }]);
    expect(request.plan.outputs[0]).toMatchObject({ label: '合并集锦', segment_ids: ['item-1-1'] });
    expect(manager.get('job_1')!.merged!.plan).toEqual(request.plan);
  });

  it('merges a bounce count the desktop highlights do not offer', async () => {
    tasks.behaviour.set('b.mp4', { analysis: hybrid([7, 8]) });
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')], output: 'merged', settings: { highlight: { kind: 'bounces', op: 'gte', value: 8 } } });
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!)).toMatchObject({ status: 'completed', merged: { status: 'done' } });
    const request = tasks.started.at(-1)!.options as PlanExportRequest;
    expect(request.plan.segments.map((segment) => [segment.source_key, segment.rally_id])).toEqual([['item-1', 'rally_001'], ['item-2', 'rally_002']]);
  });

  it('returns the same job for a repeated request ID and refuses a different job under it', async () => {
    const first = await handlers()['jobs.submit']!({ request_id: 'agent-1', inputs: [video('a.mp4')] }) as Record<string, any>;
    const again = await handlers()['jobs.submit']!({ request_id: 'agent-1', inputs: [video('a.mp4')] }) as Record<string, any>;
    expect(again).toMatchObject({ duplicate: true, job_id: first.job_id });
    await expect((async () => handlers()['jobs.submit']!({ request_id: 'agent-1', inputs: [video('b.mp4')] }))()).rejects.toBeInstanceOf(CliError);
    expect(manager.list()).toHaveLength(1);
  });

  it('marks unfinished work interrupted after a restart and resumes it on retry', async () => {
    tasks.hold = { release: () => undefined };
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4'), video('b.mp4')] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A new manager reads what the old process left on disk.
    const restarted = makeManager();
    await restarted.load();
    const view = jobView(restarted.get('job_1')!);
    expect(view).toMatchObject({ status: 'interrupted', next_action: 'retry_job' });
    expect(view.items.map((item) => item.status)).toEqual(['interrupted', 'interrupted']);
    tasks.hold.release();
    tasks.hold = null;
    await manager.whenIdle();
    manager = restarted;
    await handlers()['jobs.retry']!({ job_id: 'job_1' });
    await manager.whenIdle();
    expect(jobView(manager.get('job_1')!).status).toBe('completed');
  });

  it('reports unknown jobs and items', async () => {
    await expect((async () => handlers()['jobs.status']!({ job_id: 'job_404' }))()).rejects.toMatchObject({ code: 'invalid_arguments' });
    await handlers()['jobs.submit']!({ inputs: [video('a.mp4')] });
    await manager.whenIdle();
    await expect((async () => handlers()['jobs.retry']!({ job_id: 'job_1', item: 9 }))()).rejects.toMatchObject({ code: 'invalid_arguments' });
  });
});

describe('task event listener', () => {
  it('passes events to the listener instead of a window', () => {
    const events: AppEvent[] = [];
    const sink = taskEventListener((event) => events.push(event));
    expect(sink.kind).toBe('task-event-listener');
    sink.emit({ type: 'progress', data: { taskId: 't', kind: 'analysis', stage: 's', percent: 1 } });
    expect(events).toHaveLength(1);
  });
});
