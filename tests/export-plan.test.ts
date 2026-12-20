import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '../src/shared/api';
import type { HistoryRecordV1 } from '../src/shared/contracts';
import { exportPlanSchema, planConflicts, planExportRequestSchema, type ExportPlanInput } from '../src/shared/export-plan';

const state = vi.hoisted(() => ({
  records: new Map<string, HistoryRecordV1>(),
  run: vi.fn(),
  validate: vi.fn(),
  markVisible: vi.fn().mockResolvedValue(undefined),
  videos: '',
}));
vi.mock('electron', () => ({ dialog: {}, app: { getPath: (name: string) => (name === 'videos' || name === 'userData' ? state.videos : '') } }));
vi.mock('../src/main/logger', () => ({ logLine: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/main/history', () => ({ getHistoryStore: () => ({ open: async (id: string) => state.records.get(id), markVisible: state.markVisible }) }));
vi.mock('../src/main/media-protocol', () => ({ registerMediaPath: (value: string) => `media:${value}` }));
vi.mock('../src/main/probe', () => ({
  // Windows re-probes legacy histories without media_fidelity before rendering.
  probeVideo: async (file: string) => {
    const record = [...state.records.values()].find(({ source }) => source.path === file);
    if (!record) throw new Error(`Unexpected probe: ${file}`);
    return record.analysis.video;
  },
}));
vi.mock('../src/main/components', () => ({ resolveUsableMediaComponents: vi.fn().mockResolvedValue({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', mediaEncoder: 'libx264' }) }));
vi.mock('../src/main/export', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/export')>(),
  assertExportPreconditions: vi.fn().mockResolvedValue(undefined),
  runFfmpeg: state.run,
  validateExportOutput: state.validate,
}));

import { startPlanExport } from '../src/main/plan-export';
import { cancelAllTasksAndWait, hasActiveTasks } from '../src/main/processes';
import { taskEventListener } from '../src/main/task-events';

const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

function plan(overrides: Partial<ExportPlanInput> = {}): ExportPlanInput {
  return {
    schema_version: 1,
    sources: [
      { source_key: 'a', analysis_id: ids[0]!, analyzed_at: '2026-12-01T00:00:00.000Z' },
      { source_key: 'b', analysis_id: ids[1]!, analyzed_at: '2026-12-02T00:00:00.000Z', draft_revision: 3 },
    ],
    segments: [
      { segment_id: 's1', source_key: 'b', rally_id: 'rally_002', start_seconds: 4, end_seconds: 5 },
      { segment_id: 's2', source_key: 'a', rally_id: 'rally_001', start_seconds: 1, end_seconds: 2 },
      // The same rally again, and split in two.
      { segment_id: 's3', source_key: 'a', rally_id: 'rally_001', start_seconds: 1, end_seconds: 2 },
      { segment_id: 's4a', source_key: 'b', rally_id: 'rally_003', start_seconds: 6, end_seconds: 6.5 },
      { segment_id: 's4b', source_key: 'b', rally_id: 'rally_003', start_seconds: 6.5, end_seconds: 7 },
    ],
    outputs: [{ output_id: 'all', segment_ids: ['s1', 's2', 's3', 's4a', 's4b'], label: '精彩回合_至少8板' }],
    ...overrides,
  };
}

describe('export plan schema', () => {
  it('accepts repeated and split rallies from one registered analysis', () => {
    expect(exportPlanSchema.parse(plan()).sources[0]!.draft_revision).toBeNull();
  });

  it.each([
    ['a duplicate segment_id', { segments: [...plan().segments, { segment_id: 's1', source_key: 'a', start_seconds: 0, end_seconds: 1 }] }],
    ['a duplicate source_key', { sources: [...plan().sources, { source_key: 'a', analysis_id: '33333333-3333-4333-8333-333333333333', analyzed_at: 'x' }] }],
    ['one analysis listed twice', { sources: [...plan().sources, { source_key: 'c', analysis_id: ids[0]!, analyzed_at: 'x' }] }],
    ['an unknown source', { segments: [{ segment_id: 's1', source_key: 'z', start_seconds: 0, end_seconds: 1 }] }],
    ['an empty segment', { segments: [{ segment_id: 's1', source_key: 'a', start_seconds: 2, end_seconds: 2 }], outputs: [{ output_id: 'o', segment_ids: ['s1'], label: 'x' }] }],
    ['an unknown segment in an output', { outputs: [{ output_id: 'o', segment_ids: ['nope'], label: 'x' }] }],
    ['a segment listed twice in an output', { outputs: [{ output_id: 'o', segment_ids: ['s1', 's1'], label: 'x' }] }],
    ['a duplicate output_id', { outputs: [{ output_id: 'o', segment_ids: ['s1'], label: 'x' }, { output_id: 'o', segment_ids: ['s2'], label: 'y' }] }],
    ['a label with a path', { outputs: [{ output_id: 'o', segment_ids: ['s1'], label: '../x' }] }],
    ['a score, until player scoring exists', { segments: [{ segment_id: 's1', source_key: 'a', start_seconds: 0, end_seconds: 1, score: { a: 1 } }] }],
  ])('rejects %s', (_name, overrides) => {
    expect(exportPlanSchema.safeParse(plan(overrides as Partial<ExportPlanInput>)).success).toBe(false);
  });

  it('rejects a request for an output the plan does not have', () => {
    expect(planExportRequestSchema.safeParse({ plan: plan(), output_id: 'other' }).success).toBe(false);
  });

  it('reports every stale source and every segment past the end of its source', () => {
    const parsed = exportPlanSchema.parse(plan());
    const current = new Map([
      ['a', { analyzed_at: '2026-12-09T00:00:00.000Z', draft_revision: null, duration_seconds: 8 }],
      ['b', { analyzed_at: '2026-12-02T00:00:00.000Z', draft_revision: 4, duration_seconds: 6.8 }],
    ]);
    expect(planConflicts(parsed, 'all', current)).toEqual([
      { source_key: 'a', reason: 'analysis_changed', current: { analyzed_at: '2026-12-09T00:00:00.000Z' } },
      { source_key: 'b', reason: 'draft_changed', current: { draft_revision: 4 } },
      { segment_id: 's4b', reason: 'outside_source', duration_seconds: 6.8 },
    ]);
  });
});

describe('plan export task', () => {
  let root: string;
  let events: AppEvent[];
  const sink = () => taskEventListener((event) => events.push(event));

  beforeEach(async () => {
    events = [];
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-plan-'));
    state.videos = root;
    state.run.mockReset().mockImplementation(async (_window, _id, _exe, args: string[]) => {
      if (args.at(-1) !== '-') await writeFile(args.at(-1)!, 'video');
    });
    state.validate.mockReset().mockImplementation(async (_file, _timing, profile) => ({ metadata: profile }));
    for (const [index, id] of ids.entries()) {
      const source = path.join(root, `video-${index}.mp4`);
      state.records.set(id, {
        id, analyzed_at: plan().sources[index]!.analyzed_at, draft_revision: index === 1 ? 3 : undefined,
        source: { path: source, name: path.basename(source), size: 1, modified_time_ms: 1 },
        analysis: { schema_version: 1, video: { path: source, duration_seconds: 8, width: 320, height: 180, fps: 30,
          variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' }, rallies: [] },
      } as unknown as HistoryRecordV1);
    }
  });
  afterEach(async () => {
    await cancelAllTasksAndWait();
    await rm(root, { recursive: true, force: true });
  });

  async function terminal(): Promise<AppEvent> {
    await vi.waitFor(() => expect(events.some((event) => event.type === 'batch-export-result' || event.type === 'error')).toBe(true));
    return events.find((event) => event.type === 'batch-export-result' || event.type === 'error')!;
  }

  it('renders the segments in plan order with their exact times, named after the first segment\'s source', async () => {
    await startPlanExport(sink(), { plan: plan(), output_id: 'all' });
    const result = await terminal();
    expect(result).toMatchObject({ type: 'batch-export-result', data: { outputPath: path.join(root, 'video-1_TTcut_精彩回合_至少8板.mp4'), skippedAnalysisIds: [] } });
    const cuts = state.run.mock.calls.filter((call) => call[6]?.segmentIndex).map((call) => {
      const args = call[3] as string[];
      return [path.basename(args[args.indexOf('-i') + 1]!), Number(args[args.indexOf('-ss') + 1])];
    });
    expect(cuts.map(([file]) => file)).toEqual(['video-1.mp4', 'video-0.mp4', 'video-0.mp4', 'video-1.mp4', 'video-1.mp4']);
    expect(cuts.map(([, start]) => start)).toEqual([4, 1, 1, 6, 6.5]);
    expect(hasActiveTasks()).toBe(false);
  });

  it('refuses a stale plan without rendering anything', async () => {
    state.records.get(ids[1]!)!.draft_revision = 4;
    await startPlanExport(sink(), { plan: plan(), output_id: 'all' });
    expect(await terminal()).toMatchObject({ type: 'error', code: 'EXPORT_PLAN_STALE' });
    expect(state.run).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses an invalid plan before taking the task slot', async () => {
    await expect(startPlanExport(sink(), { plan: plan({ outputs: [] }), output_id: 'all' })).rejects.toThrow();
    expect(hasActiveTasks()).toBe(false);
  });
});
