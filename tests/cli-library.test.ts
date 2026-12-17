import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import provenance from './fixtures/hybrid-provenance.json';
import mobilenetResult from './fixtures/mobilenet-small-result-v4.json';
import { CliError } from '../src/shared/cli-protocol';
import { analysisResultSchema, type AnalysisResultV1, type AppSettings, type ComponentStatus, type CustomEditorDraft, type HistoryRecordV1 } from '../src/shared/contracts';
import { createCustomClipDraft } from '../src/domain/custom-clips';
import type { ExportPlanInput, PlanExportRequest } from '../src/shared/export-plan';
import { createLibraryCommandHandlers } from '../src/main/cli/library-commands';
import { CliJobManager, jobView } from '../src/main/cli/jobs';
import type { TaskEventSink } from '../src/main/task-events';

const defaults = { pre_roll_seconds: 2.5, post_roll_seconds: 1 } as AppSettings;
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];

function hybrid(rallies: Array<[start: number, end: number, bounces: number]>, duration = 60): AnalysisResultV1 {
  const times: number[] = [];
  return analysisResultSchema.parse({
    schema_version: 3,
    video: { path: 'v.mp4', duration_seconds: duration, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' },
    rally_recognition: structuredClone(provenance),
    rallies: rallies.map(([start, end, bounces], index) => {
      for (let bounce = 0; bounce < bounces; bounce += 1) times.push(Number((start + (end - start) * (bounce + 0.5) / bounces).toFixed(3)));
      return { id: `rally_${String(index + 1).padStart(3, '0')}`, index: index + 1, start_time_seconds: start, end_time_seconds: end, bounce_count: bounces };
    }),
    bounce_times_seconds: times,
    excluded_fragments: [],
  });
}

function record(id: string, analysis: AnalysisResultV1, extra: Partial<HistoryRecordV1> = {}): HistoryRecordV1 {
  return {
    schema_version: 1, id, analyzed_at: `analyzed-${id.slice(0, 1)}`, visible_in_history: true, completion_kind: 'analysis', output_path: null,
    source: { path: `/videos/${id.slice(0, 1)}.mp4`, name: `${id.slice(0, 1)}.mp4`, size: 10, modified_time_ms: 5 },
    analysis, ...extra,
  } as HistoryRecordV1;
}

class FakePlanTasks {
  started: PlanExportRequest[] = [];
  failing = new Set<string>();
  async startPlanExport(sink: TaskEventSink, request: PlanExportRequest): Promise<string> {
    this.started.push(request);
    const taskId = `task-${this.started.length}`;
    setImmediate(() => {
      if (!('kind' in sink)) return;
      sink.emit(this.failing.has(request.output_id)
        ? { type: 'error', taskId, code: 'EXPORT_FAILED', message: 'boom' }
        : { type: 'batch-export-result', taskId, data: { outputPath: `/videos/out-${request.output_id}.mp4`, mediaUrl: 'x', width: 1, height: 1, skippedAnalysisIds: [] } });
    });
    return taskId;
  }
}

describe('CLI library and export plans', () => {
  let root: string;
  let records: Map<string, HistoryRecordV1>;
  let media: boolean;
  let tasks: FakePlanTasks;
  let manager: CliJobManager;
  let jobs = 0;
  let editing: string | null;
  let saved: Array<{ id: string; draft: CustomEditorDraft; expected: number | null }>;

  const handlers = () => createLibraryCommandHandlers({
    manager,
    listAnalyses: async () => [...records.values()].map((value) => ({ record: value, sourceStatus: 'available' as const })),
    openAnalysis: async (id) => {
      const found = records.get(id);
      if (!found) throw new Error('HISTORY_NOT_FOUND');
      return found;
    },
    loadConfiguredSettings: async () => ({ pre_roll_seconds: 1.5 }),
    defaultSettings: defaults,
    inspectComponents: async () => ({ analysis: { available: true }, media: { available: media } }) as ComponentStatus,
    createJobId: () => `job_${++jobs}`,
    desktopEditingAnalysis: () => editing,
    planMatchStates: async () => new Map(),
    // Mirrors the history store: refuse unless the stored revision matches.
    saveDraft: async (id, draft, expected) => {
      const current = records.get(id)!;
      if ((current.draft_revision ?? null) !== expected) throw Object.assign(new Error('DRAFT_REVISION_CONFLICT'), { currentRevision: current.draft_revision ?? null });
      if (draft.clips.some((clip) => clip.end > current.analysis.video.duration_seconds)) throw new Error('INVALID_CUSTOM_DRAFT');
      saved.push({ id, draft, expected });
      const revision = (current.draft_revision ?? 0) + 1;
      records.set(id, { ...current, custom_editor_draft: draft, draft_revision: revision });
      return revision;
    },
  });

  const plan = (overrides: Partial<ExportPlanInput> = {}): ExportPlanInput => ({
    schema_version: 1,
    sources: [
      { source_key: 'one', analysis_id: ids[0]!, analyzed_at: 'analyzed-1' },
      { source_key: 'two', analysis_id: ids[1]!, analyzed_at: 'analyzed-2' },
    ],
    segments: [
      { segment_id: 'a', source_key: 'two', rally_id: 'rally_001', start_seconds: 1, end_seconds: 4 },
      { segment_id: 'b', source_key: 'one', rally_id: 'rally_002', start_seconds: 20, end_seconds: 25 },
      { segment_id: 'c', source_key: 'one', rally_id: 'rally_002', start_seconds: 25, end_seconds: 27 },
    ],
    outputs: [
      { output_id: 'reel', segment_ids: ['a', 'b', 'c'], label: '我的集锦' },
      { output_id: 'single', segment_ids: ['b'], label: '第二回合' },
    ],
    ...overrides,
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-library-')));
    media = true;
    jobs = 0;
    editing = null;
    saved = [];
    records = new Map([
      [ids[0]!, record(ids[0]!, hybrid([[2, 6, 3], [21, 26, 9], [58, 59.5, 12]]))],
      [ids[1]!, record(ids[1]!, hybrid([[2, 3.5, 8]]), { draft_revision: 2 })],
      [ids[2]!, record(ids[2]!, analysisResultSchema.parse(mobilenetResult), { visible_in_history: false })],
    ]);
    tasks = new FakePlanTasks();
    manager = new CliJobManager({
      directory: path.join(root, 'jobs'),
      startAnalysis: async () => { throw new Error('not used'); },
      startExport: async () => { throw new Error('not used'); },
      startPlanExport: (sink, request) => tasks.startPlanExport(sink, request),
      cancelTask: () => undefined,
      hasActiveTasks: () => false,
      loadAnalysis: async () => { throw new Error('not used'); },
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
      busyPollMs: 5,
    });
    await manager.load();
  });
  afterEach(async () => {
    await manager.whenIdle();
    await rm(root, { recursive: true, force: true });
  });

  it('shows the draft the desktop would start from, then saves only over the revision read', async () => {
    const shown = await handlers()['drafts.show']!({ analysis_id: ids[0] }) as Record<string, any>;
    const analysis = records.get(ids[0]!)!.analysis;
    expect(shown).toMatchObject({ revision: null, stored: false, editing_in_desktop: false, analyzed_at: 'analyzed-1' });
    expect(shown.draft.clips).toEqual(createCustomClipDraft(analysis.rallies, 1.5, 1, 60, 30, 'continuous_visibility', []));
    expect(shown.selected_segments.map((segment: { rally_id: string }) => segment.rally_id)).toEqual(['rally_001', 'rally_002', 'rally_003']);

    const draft: CustomEditorDraft = { ...shown.draft, clips: shown.draft.clips.map((clip: { clipId: string }) => ({ ...clip, selected: clip.clipId === 'rally_002' })) };
    await expect(handlers()['drafts.save']!({ analysis_id: ids[0], base_revision: null, draft })).resolves.toEqual({ analysis_id: ids[0], revision: 1 });
    const after = await handlers()['drafts.show']!({ analysis_id: ids[0] }) as Record<string, any>;
    expect(after).toMatchObject({ revision: 1, stored: true });
    expect(after.selected_segments.map((segment: { clip_id: string }) => segment.clip_id)).toEqual(['rally_002']);

    // Someone else saved in between: refused with the current revision.
    await expect((async () => handlers()['drafts.save']!({ analysis_id: ids[0], base_revision: null, draft }))())
      .rejects.toMatchObject({ code: 'conflict', details: { reason: 'draft_changed', current_revision: 1 } });
    expect(saved).toHaveLength(1);
  });

  it('never writes a draft the desktop has open, and rejects drafts that do not fit the video', async () => {
    const shown = await handlers()['drafts.show']!({ analysis_id: ids[0] }) as Record<string, any>;
    editing = ids[0]!;
    expect(await handlers()['drafts.show']!({ analysis_id: ids[0] })).toMatchObject({ editing_in_desktop: true });
    await expect((async () => handlers()['drafts.save']!({ analysis_id: ids[0], base_revision: null, draft: shown.draft }))())
      .rejects.toMatchObject({ code: 'conflict', details: { reason: 'editing_in_desktop' } });
    editing = ids[1]!;
    const tooLong = { ...shown.draft, clips: shown.draft.clips.map((clip: { end: number }) => ({ ...clip, end: 99 })) };
    await expect((async () => handlers()['drafts.save']!({ analysis_id: ids[0], base_revision: null, draft: tooLong }))())
      .rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect((async () => handlers()['drafts.save']!({ analysis_id: ids[0], draft: shown.draft }))()).rejects.toThrow();
    expect(saved).toEqual([]);
  });

  it('lists analyses shown in history', async () => {
    const result = await handlers()['analyses.list']!({}) as { analyses: Array<Record<string, unknown>> };
    expect(result.analyses.map((item) => [item.analysis_id, item.rally_count, item.has_bounce_counts, item.draft_revision])).toEqual([
      [ids[0], 3, true, null], [ids[1], 1, true, 2],
    ]);
  });

  it('lists rallies with bounce counts and cut times from the saved rolls, filtered by bounces', async () => {
    const result = await handlers()['rallies.list']!({ analysis_id: ids[0], bounces: { op: 'gte', value: 9 } }) as Record<string, any>;
    expect(result).toMatchObject({ analyzed_at: 'analyzed-1', has_bounce_counts: true, rally_count: 3, matched: 2, rolls: { pre_roll_seconds: 1.5, post_roll_seconds: 1 } });
    expect(result.rallies).toEqual([
      { rally_id: 'rally_002', index: 2, start_seconds: 21, end_seconds: 26, duration_seconds: 5, bounce_count: 9, cut: { start_seconds: 19.5, end_seconds: 27 } },
      // Clamped to the end of the video.
      { rally_id: 'rally_003', index: 3, start_seconds: 58, end_seconds: 59.5, duration_seconds: 1.5, bounce_count: 12, cut: { start_seconds: 56.5, end_seconds: 60 } },
    ]);
    const strict = await handlers()['rallies.list']!({ analysis_id: ids[0], bounces: { op: 'gt', value: 9 }, pre_roll_seconds: 0, post_roll_seconds: 0 }) as Record<string, any>;
    expect(strict.rallies.map((rally: { rally_id: string; cut: unknown }) => [rally.rally_id, rally.cut])).toEqual([['rally_003', { start_seconds: 58, end_seconds: 59.5 }]]);
  });

  it('refuses a bounce filter on results without bounce counts, and unknown analyses', async () => {
    const plain = await handlers()['rallies.list']!({ analysis_id: ids[2] }) as Record<string, any>;
    expect(plain.has_bounce_counts).toBe(false);
    expect(plain.rallies.every((rally: { bounce_count: unknown }) => rally.bounce_count === null)).toBe(true);
    await expect((async () => handlers()['rallies.list']!({ analysis_id: ids[2], bounces: { op: 'gt', value: 3 } }))()).rejects.toMatchObject({ code: 'capability_missing' });
    await expect((async () => handlers()['rallies.list']!({ analysis_id: '44444444-4444-4444-8444-444444444444' }))()).rejects.toBeInstanceOf(CliError);
  });

  it('checks a plan: outputs, rallies counted once, and what blocks it', async () => {
    const ready = await handlers()['exports.check']!({ plan: plan() }) as Record<string, any>;
    expect(ready).toMatchObject({ ready: true, problems: [] });
    expect(ready.outputs[0]).toEqual({ output_id: 'reel', label: '我的集锦', segments: 3, rallies: 2, duration_seconds: 10, sources: ['two', 'one'], saved_next_to: '/videos/2.mp4', scoreboard: null, blocked_by_review: [] });

    records.set(ids[0]!, record(ids[0]!, hybrid([[2, 6, 3]], 22), { analyzed_at: 'analyzed-again' }));
    media = false;
    const blocked = await handlers()['exports.check']!({ plan: plan({ sources: [...plan().sources, { source_key: 'gone', analysis_id: '44444444-4444-4444-8444-444444444444', analyzed_at: 'x' }] }) }) as Record<string, any>;
    expect(blocked.ready).toBe(false);
    expect(blocked.problems.map((problem: { code: string; output_id?: string }) => [problem.code, problem.output_id ?? null])).toEqual([
      ['analysis_not_found', null], ['plan_stale', 'reel'], ['plan_stale', 'single'], ['media_component_missing', null],
    ]);
    expect(blocked.problems[1].conflicts).toEqual(expect.arrayContaining([
      { source_key: 'one', reason: 'analysis_changed', current: { analyzed_at: 'analyzed-again' } },
      { segment_id: 'b', reason: 'outside_source', duration_seconds: 22 },
    ]));
  });

  it('renders each output as an item, retries only the failed one, and never renders a repeated request twice', async () => {
    tasks.failing.add('single');
    const submitted = await handlers()['exports.render']!({ plan: plan(), request_id: 'reel-1' }) as Record<string, any>;
    expect(submitted).toMatchObject({ duplicate: false, kind: 'export_plan', output: 'plan', effective_settings: null });
    await manager.whenIdle();
    let view = jobView(manager.get('job_1')!);
    expect(view.status).toBe('partial_failure');
    expect(view.items.map((item) => [item.output_id, item.name, item.status, item.matched_rallies, item.output_path])).toEqual([
      ['reel', '我的集锦', 'done', 2, '/videos/out-reel.mp4'],
      ['single', '第二回合', 'failed', 1, null],
    ]);
    expect(tasks.started.map((request) => request.output_id)).toEqual(['reel', 'single']);

    const again = await handlers()['exports.render']!({ plan: plan(), request_id: 'reel-1' }) as Record<string, any>;
    expect(again).toMatchObject({ duplicate: true, job_id: 'job_1' });
    await expect((async () => handlers()['exports.render']!({ plan: plan({ outputs: [plan().outputs[1]!] }), request_id: 'reel-1' }))()).rejects.toMatchObject({ code: 'conflict' });

    tasks.failing.clear();
    await manager.retry('job_1');
    await manager.whenIdle();
    view = jobView(manager.get('job_1')!);
    expect(view.status).toBe('completed');
    expect(tasks.started.map((request) => request.output_id)).toEqual(['reel', 'single', 'single']);
  });

  it('refuses to render a stale plan or without the media component', async () => {
    records.set(ids[1]!, record(ids[1]!, hybrid([[2, 3.5, 8]]), { draft_revision: 2, analyzed_at: 'newer' }));
    await expect((async () => handlers()['exports.render']!({ plan: plan() }))()).rejects.toMatchObject({ code: 'conflict' });
    records.set(ids[1]!, record(ids[1]!, hybrid([[2, 3.5, 8]]), { draft_revision: 2 }));
    media = false;
    await expect((async () => handlers()['exports.render']!({ plan: plan() }))()).rejects.toMatchObject({ code: 'capability_missing' });
    expect(manager.list()).toEqual([]);
  });
});
