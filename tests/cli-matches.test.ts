// @vitest-environment node
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import v6 from './fixtures/mobilenet-v4-result-v6.json';
import { analysisResultSchema } from '../src/shared/contracts';
import type { AppSettings, ComponentStatus, HistoryRecordV1 } from '../src/shared/contracts';
import type { AppEvent } from '../src/shared/api';
import { exportPlanSchema, planScoreConflicts, type PlanExportRequest } from '../src/shared/export-plan';
import { matchPlanState, type MatchSide } from '../src/domain/match-scoring';
import { createMatchCommandHandlers, matchPlanBuilder, type MatchCommandDependencies } from '../src/main/cli/match-commands';
import { CliJobManager, jobView } from '../src/main/cli/jobs';
import { MatchStore } from '../src/main/matches';
import type { TaskEventSink } from '../src/main/task-events';
import { mockJudgeUpdate } from './helpers/mock-judge';

const defaults = { language: 'zh-CN', calibration_method: 'automatic', pre_roll_seconds: 1.5, post_roll_seconds: 0.5, normalize_variable_frame_rate: false, scoreboard_style: 'classic', analysis_mode: 'standard' } as unknown as AppSettings;
const components = { analysis: { available: true }, media: { available: true } } as ComponentStatus;
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

function record(id: string, name: string, bounces: number[]): HistoryRecordV1 {
  return {
    id, analyzed_at: `analyzed-${id.slice(0, 4)}`,
    source: { path: `/videos/${name}`, name, size: 1, modified_time_ms: 1 },
    analysis: {
      video: { path: `/videos/${name}`, duration_seconds: 300 },
      rallies: bounces.map((count, index) => ({ id: `rally_${index + 1}`, index: index + 1, start_time_seconds: 10 + index * 20, end_time_seconds: 15 + index * 20, bounce_count: count })),
    },
  } as unknown as HistoryRecordV1;
}

describe('matches through the CLI', () => {
  let root = '';
  let store: MatchStore;
  let manager: CliJobManager;
  let deps: MatchCommandDependencies;
  let records: Map<string, HistoryRecordV1>;
  let renders: PlanExportRequest[];
  let ids = 0;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-matches-')));
    store = new MatchStore(path.join(root, 'matches'));
    records = new Map([[ID_A, record(ID_A, '第一局.mp4', [9, 3, 10, 12, 9])], [ID_B, record(ID_B, '第二局.mp4', [11])]]);
    renders = [];
    ids = 0;
    manager = new CliJobManager({
      directory: path.join(root, 'jobs'),
      startAnalysis: async () => { throw new Error('unused'); },
      startExport: async () => { throw new Error('unused'); },
      startPlanExport: async (sink: TaskEventSink, request: PlanExportRequest) => {
        renders.push(request);
        const event: AppEvent = { type: 'batch-export-result', taskId: 't', data: { outputPath: `/videos/第一局_TTcut_${request.plan.outputs[0]!.label}.mp4`, mediaUrl: 'x', width: 1, height: 1, skippedAnalysisIds: [] } };
        setImmediate(() => { if ('kind' in sink && sink.kind === 'task-event-listener') sink.emit(event); });
        return 't';
      },
      cancelTask: () => undefined,
      hasActiveTasks: () => false,
      loadAnalysis: async () => { throw new Error('unused'); },
      buildMatchPlan: (matchId, query) => matchPlanBuilder(deps)(matchId, query),
      sleep: () => new Promise((resolve) => setTimeout(resolve, 2)),
    });
    await manager.load();
    deps = {
      store, manager,
      openAnalysis: async (id) => {
        const found = records.get(id);
        if (!found) throw new Error('HISTORY_NOT_FOUND');
        return found;
      },
      loadConfiguredSettings: async () => ({}),
      defaultSettings: defaults,
      inspectComponents: async () => components,
      createMatchId: () => 'match_1',
      createJobId: () => `job_${++ids}`,
    };
  });
  afterEach(async () => {
    await manager.whenIdle();
    await rm(root, { recursive: true, force: true });
  });

  const handlers = () => createMatchCommandHandlers(deps);
  const call = async (command: `matches.${string}`, args: Record<string, unknown>) => (handlers() as Record<string, (value: unknown) => unknown>)[command]!(args) as Promise<Record<string, any>>;
  // What really happened: yellow (left) won 1, 4, 5; Lao Wang (right) won 2, 3, 6.
  const truth = new Map<string, MatchSide>([['p1', 'left'], ['p2', 'right'], ['p3', 'right'], ['p4', 'left'], ['p5', 'left'], ['p6', 'right']]);

  it('applies C5 tiers per v6 point without changing standard or manually added points', async () => {
    records.get(ID_A)!.analysis = analysisResultSchema.parse(v6);
    const match_id = 'match_1';
    await call('matches.create', {
      players: { left: { name: 'A' }, right: { name: 'B' } }, analysis_ids: [ID_A, ID_B],
    });
    await call('matches.update', {
      match_id, base_revision: 1,
      add_points: [{ after_point_id: 'p1', source_key: 's1', start_seconds: 18, end_seconds: 19 }],
    });
    const preview = await call('matches.plan', { match_id });
    expect(preview.plan.segments[0]).toMatchObject({ start_seconds: 3.5, end_seconds: 16.4 });
    const query = { pre_roll_seconds: 5, post_roll_seconds: 4 };
    const { plan } = await call('matches.plan', { match_id, ...query });
    expect(plan.segments[0]).toMatchObject({ start_seconds: 2.2, end_seconds: 17.7 });
    expect(plan.segments[1]).toMatchObject({ rally_id: null, start_seconds: 13, end_seconds: 23 });
    expect(plan.segments.at(-1)).toMatchObject({ source_key: 's2', start_seconds: 5, end_seconds: 19 });
    expect((await matchPlanBuilder(deps)(match_id, query)).plan).toEqual(plan);
  });

  it('judges, reviews and exports "my wins over 8 bounces with the score" exactly once', async () => {
    const created = await call('matches.create', {
      players: { left: { name: '我', appearance: '黄色球衣' }, right: { name: '老王', appearance: '蓝色球衣' } },
      format: { games_to_win: 1, points_per_game: 11, win_by: 2 },
      analysis_ids: [ID_A, ID_B],
    });
    expect(created).toMatchObject({ match_id: 'match_1', revision: 1, points: 6, undecided: 6, stale: false });
    expect(created.point_list.map((point: { analysis_id: string; rally_id: string }) => `${point.analysis_id.slice(0, 1)}:${point.rally_id}`))
      .toEqual(['1:rally_1', '1:rally_2', '1:rally_3', '1:rally_4', '1:rally_5', '2:rally_1']);

    // An answer naming a point that does not exist, or made from an old revision, changes nothing.
    await expect(call('matches.update', { match_id: 'match_1', ...mockJudgeUpdate(truth, 1, { outOfRange: ['p99'] }) })).rejects.toMatchObject({ code: 'invalid_arguments', details: { reason: 'unknown_point' } });
    await expect(call('matches.update', { match_id: 'match_1', ...mockJudgeUpdate(truth, 2, { staleRevision: false }) })).rejects.toMatchObject({ code: 'conflict', details: { current_revision: 1 } });
    // The judge gets point 3 wrong and cannot see point 6.
    const judged = await call('matches.update', { match_id: 'match_1', ...mockJudgeUpdate(truth, 1, { wrong: ['p3'], undecided: ['p6'] }) });
    expect(judged).toMatchObject({ revision: 2, applied: 6, decided: 5, undecided: 1, unconfirmed: 5 });
    expect(judged.review).toEqual([{ point_id: 'p6', number: 6, reason: 'winner_unknown' }]);
    const evaluation = await call('matches.evaluate', { match_id: 'match_1', labels: { schema_version: 1, labels: [...truth].map(([point_id, winner]) => ({ point_id, winner })) } });
    expect(evaluation.by_model).toEqual([expect.objectContaining({ model: 'mock-vision-1', labelled: 6, decided: 5, correct: 4, coverage: 0.833, accuracy: 0.8, wrong: ['p3'], undecided: ['p6'] })]);

    // Point 6 (11 bounces) may be a win: the scoreboard video waits instead of leaving it out or guessing.
    const submitted = await call('matches.export', { match_id: 'match_1', winner: 'left', bounces: { op: 'gt', value: 8 }, scoreboard: { style: 'classic' }, request_id: 'mine-1' });
    await manager.whenIdle();
    let job = jobView(manager.get(submitted.job_id)!);
    expect(job).toMatchObject({ status: 'waiting_user', next_action: 'review_scores', kind: 'match_export' });
    expect(job.items[0]).toMatchObject({ status: 'blocked_by_review', match_report: { undecided_candidates: ['p6'], complete: false } });
    expect(renders).toEqual([]);

    // The user knows it was 2:2 before point 5: the points since the start are put up for review.
    const anchored = await call('matches.update', { match_id: 'match_1', base_revision: 2, anchors: { set: [{ point_id: 'p5', score: { left: 2, right: 2, left_games: 0, right_games: 0 }, source: 'user' }] } });
    expect(anchored.review.map((item: { point_id: string; reason: string }) => `${item.point_id}:${item.reason}`)).toEqual(['p1:score_conflict', 'p2:score_conflict', 'p3:score_conflict', 'p4:score_conflict', 'p6:winner_unknown']);
    await manager.whenIdle();
    expect(renders).toEqual([]);

    // The user decides 3 and 6; an agent cannot overturn that afterwards.
    const reviewed = await call('matches.update', { match_id: 'match_1', base_revision: 3, judgments: [
      { point_id: 'p3', winner: 'right', by: 'user' }, { point_id: 'p6', winner: 'right', by: 'user' },
    ] });
    expect(reviewed.review).toEqual([]);
    await manager.whenIdle();
    job = jobView(manager.get(submitted.job_id)!);
    expect(job.status).toBe('completed');
    expect(renders).toHaveLength(1);
    const { plan } = renders[0]!;
    // My wins over 8 bounces: points 1, 4 and 5, each showing the score before it.
    expect(plan.segments.map((segment) => [segment.segment_id, segment.start_seconds, segment.end_seconds, `${segment.score!.left}:${segment.score!.right}`, segment.score!.left_name]))
      .toEqual([['p1', 8.5, 15.5], ['p4', 68.5, 75.5], ['p5', 88.5, 95.5]].map(([id, start, end], index) => [id, start, end, ['0:0', '1:2', '2:2'][index], '我']));
    expect(plan.outputs[0]).toMatchObject({ label: '我得分', scoreboard: { style: 'classic' } });
    expect(job.items[0]!.match_report).toMatchObject({ selected: ['p1', 'p4', 'p5'], unconfirmed: ['p1', 'p4', 'p5'], complete: true });
    expect(exportPlanSchema.parse(plan)).toBeTruthy();

    const overturn = await call('matches.update', { match_id: 'match_1', base_revision: 4, judgments: [{ point_id: 'p3', winner: 'left', by: 'agent', judged_by: 'mock-vision-1' }] });
    expect(overturn).toMatchObject({ kept_user_decisions: ['p3'], applied: 0 });
    // The same request again is the same job; a later change does not render it twice.
    await expect(call('matches.export', { match_id: 'match_1', winner: 'left', bounces: { op: 'gt', value: 8 }, scoreboard: { style: 'classic' }, request_id: 'mine-1' })).resolves.toMatchObject({ duplicate: true, job_id: submitted.job_id });
    await manager.whenIdle();
    expect(renders).toHaveLength(1);
  });

  it('refuses a plan whose scores no longer match the match, and holds one waiting for a winner', async () => {
    await call('matches.create', { players: { left: { name: '甲' }, right: { name: '乙' } }, analysis_ids: [ID_A] });
    const firstGame = new Map([...truth].filter(([id]) => id !== 'p6'));
    await call('matches.update', { match_id: 'match_1', ...mockJudgeUpdate(firstGame, 1, { undecided: ['p2'] }) });
    const planned = await call('matches.plan', { match_id: 'match_1', scoreboard: { style: 'red-blue' } });
    // Every point is selected, and points after the undecided one have no known score.
    expect(planned).toMatchObject({ plan: null, blocked: ['p3', 'p4', 'p5'] });
    const unscored = await call('matches.plan', { match_id: 'match_1' });
    expect(unscored.plan.segments.every((segment: { score?: unknown }) => segment.score === undefined)).toBe(true);
    await call('matches.update', { match_id: 'match_1', base_revision: 2, judgments: [{ point_id: 'p2', winner: 'right', by: 'user' }] });
    const ready = (await call('matches.plan', { match_id: 'match_1', scoreboard: { style: 'red-blue' } })).plan;
    const state = () => store.open('match_1').then((match) => new Map([['match_1', matchPlanState(match)]]));
    expect(planScoreConflicts(ready, 'match', await state())).toEqual({ conflicts: [], blocked: [] });
    // A later change makes this plan stale; a hand-edited score is a mismatch.
    const edited = structuredClone(ready);
    edited.segments[1].score.left = 7;
    expect(planScoreConflicts(edited, 'match', await state()).conflicts).toEqual([expect.objectContaining({ segment_id: 'p2', reason: 'score_mismatch' })]);
    await call('matches.update', { match_id: 'match_1', base_revision: 3, judgments: [{ point_id: 'p2', winner: null, by: 'user' }] });
    expect(planScoreConflicts(ready, 'match', await state()).conflicts.map((conflict) => conflict.reason)).toEqual(Array(5).fill('score_changed'));
    // An output with a scoreboard needs a score on every segment.
    const missing = structuredClone(ready);
    delete missing.segments[0].score;
    expect(exportPlanSchema.safeParse(missing).success).toBe(false);
    // A re-analysed video makes the match stale.
    records.set(ID_A, { ...records.get(ID_A)!, analyzed_at: 'again' });
    await expect(call('matches.plan', { match_id: 'match_1' })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'match_stale' } });
  });
});

describe('deciding points on the Agent page', () => {
  it('lists each point once, records the user decision and refuses an old revision', async () => {
    const { vi } = await import('vitest');
    vi.doMock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
    const { listMatchReviews, decideMatchPoint } = await import('../src/main/match-review');
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-review-')));
    try {
      const store = new MatchStore(path.join(root, 'matches'));
      const source = record(ID_A, '第一局.mp4', [9, 3, 10]);
      const { createMatch } = await import('../src/domain/match-update');
      const match = createMatch({ title: null, players: { left: { name: '我' }, right: { name: '老王' } }, format: { games_to_win: 3, points_per_game: 11, win_by: 2 }, start: { left: 0, right: 0, left_games: 0, right_games: 0 }, analysis_ids: [ID_A] },
        [{ analysis_id: ID_A, analyzed_at: source.analyzed_at, rallies: source.analysis.rallies }], 'match_9', 'now');
      match.anchors = [{ point_id: 'p3', score: { left: 0, right: 2, left_games: 0, right_games: 0 }, source: 'user' }];
      match.points[0] = { ...match.points[0]!, winner: 'left', decided_by: 'agent' };
      match.points[1] = { ...match.points[1]!, winner: 'right', decided_by: 'agent' };
      await store.create(match);
      const deps = { store: () => store, openRecord: async () => source, extractFrame: async () => '', registerImage: () => '', unregister: () => undefined };
      const [listed] = await listMatchReviews(deps);
      // 1:1 after two points disagrees with the known 0:2; point 3 is undecided.
      expect(listed!.items.map((item) => [item.point_id, item.reason, item.winner, item.video_name])).toEqual([
        ['p1', 'score_conflict', 'left', '第一局.mp4'], ['p2', 'score_conflict', 'right', '第一局.mp4'], ['p3', 'winner_unknown', null, '第一局.mp4'],
      ]);
      await expect(decideMatchPoint(deps, { match_id: 'match_9', revision: 1, point_id: 'p1', decision: 'right' })).resolves.toEqual({ revision: 2 });
      await expect(decideMatchPoint(deps, { match_id: 'match_9', revision: 1, point_id: 'p2', decision: 'right' })).rejects.toThrow('MATCH_REVISION_CONFLICT');
      await decideMatchPoint(deps, { match_id: 'match_9', revision: 2, point_id: 'p2', decision: 'right' });
      await decideMatchPoint(deps, { match_id: 'match_9', revision: 3, point_id: 'p3', decision: 'let' });
      expect(await listMatchReviews(deps)).toEqual([]);
      expect((await store.open('match_9')).points.slice(0, 2).map((point) => [point.winner, point.decided_by])).toEqual([['right', 'user'], ['right', 'user']]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
