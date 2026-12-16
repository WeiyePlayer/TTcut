// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/main/cli';
import { startAnalysis } from '../src/main/analysis';
import { startExport } from '../src/main/export';
import { sendTaskEvent } from '../src/main/task-events';
import { analysisResultSchema } from '../src/shared/contracts';
import fastResult from './fixtures/mobilenet-small-result-v4.json';

vi.mock('../src/main/analysis', () => ({ startAnalysis: vi.fn() }));
vi.mock('../src/main/export', () => ({ startExport: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => root } }));

const analysisId = '11111111-1111-4111-8111-111111111111';
const progress = vi.fn();
let root: string;
let video: string;
const run = (...args: string[]) => runCli(args, progress, new AbortController().signal);

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ttcut-cli-'));
  video = path.join(root, '比赛 1.MOV');
  await writeFile(video, 'fixture');
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(startAnalysis).mockImplementation(async (target) => {
    sendTaskEvent(target, { type: 'progress', data: { taskId: 'a', kind: 'analysis', stage: 'analysis', percent: 30 } });
    sendTaskEvent(target, { type: 'analysis-result', taskId: 'a', analysisId, data: analysisResultSchema.parse(fastResult) });
    return 'a';
  });
  vi.mocked(startExport).mockImplementation(async (target) => {
    sendTaskEvent(target, { type: 'export-result', taskId: 'e', data: {
      taskId: 'e', analysisId, outputPath: 'out.mp4', outputName: 'out.mp4', mediaUrl: 'ttcut-media://media/token',
      timing: { segmentCount: 1, actualSeconds: 6, targetSeconds: 6, driftSeconds: 0, allowedDriftSeconds: 0.1 },
    } });
    return 'e';
  });
});

it('returns rally times even when analysis finishes before startup resolves', async () => {
  const result = await run('analyze', video, '--analysis', 'fast');
  expect(result).toMatchObject({ ok: true, analysisId, method: 'mobilenet_small', rallies: fastResult.rallies });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ percent: 30 }));
  expect(startAnalysis).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
    videoPath: video, calibrationChoice: { method: 'none' }, analysisMode: 'fast', historyVisibility: 'visible',
  }));
  expect(startExport).not.toHaveBeenCalled();
});

it('cuts duration highlights without a save dialog and returns the published file', async () => {
  const result = await run('cut', video, '--mode', 'highlight', '--analysis', 'fast');
  expect(result).toMatchObject({ ok: true, outputPath: 'out.mp4', analysisId });
  expect(result).not.toHaveProperty('mediaUrl');
  expect(startExport).toHaveBeenCalledWith(expect.any(Function), {
    analysis_id: analysisId, destination: 'source',
    selection: { mode: 'highlight', criterion: { kind: 'duration_tier', tier: 'rally' }, pre_roll_seconds: 2.5, post_roll_seconds: 1 },
  });
});

it('passes exact manual ranges to export without reanalysis', async () => {
  expect(await run('export', analysisId, '--segments', '[[0,1.5],[3,5]]')).toMatchObject({ ok: true });
  expect(startAnalysis).not.toHaveBeenCalled();
  expect(vi.mocked(startExport).mock.calls[0]![1].selection).toMatchObject({
    mode: 'custom', segments: [
      { source: 'manual', display_index: 1, start_time_seconds: 0, end_time_seconds: 1.5 },
      { source: 'manual', display_index: 2, start_time_seconds: 3, end_time_seconds: 5 },
    ],
  });
});

it('preserves the analysis ID and recovery details when a cut fails during export', async () => {
  vi.mocked(startExport).mockImplementationOnce(async (target) => {
    sendTaskEvent(target, { type: 'error', taskId: 'e', code: 'EXPORT_FAILED', message: 'failed', recoveredOutputPath: 'recovered.mp4' });
    return 'e';
  });
  expect(await run('cut', video)).toMatchObject({
    ok: false, analysisId, error: { code: 'EXPORT_FAILED', recoveredOutputPath: 'recovered.mp4' },
  });
  expect(startAnalysis).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
    calibrationChoice: { method: 'automatic' }, historyVisibility: 'deferred',
  }));
});

it('rejects invalid options and ranges before starting a task', async () => {
  for (const args of [
    ['cut', video, '--mode', 'all', '--mode', 'highlight'], ['probe', video, '--analysis', 'standard'],
    ['export', '../record'], ['export', analysisId, '--mode', 'all', '--segments', '[[0,1]]'],
    ['cut', video, '--segments', '[[2,4],[3,5]]'], ['cut', video, '--segments', '[]'],
    ['cut', video, '--segments', '[[0,"2"]]'], ['cut', video, '--segments', 'bad json'],
    ['cut', video, '--unknown'], ['cut', video, 'extra'],
  ]) expect(await run(...args)).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS' } });
  expect(startAnalysis).not.toHaveBeenCalled();
  expect(startExport).not.toHaveBeenCalled();
});
