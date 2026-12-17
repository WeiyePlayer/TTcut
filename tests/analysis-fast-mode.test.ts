// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppEvent } from '../src/shared/api';
import { MOBILENET_V4 } from '../src/shared/contracts';
import workerResult from './fixtures/mobilenet-v4-result-v5.json';

const state = vi.hoisted(() => ({
  spawn: vi.fn(), probe: vi.fn(), prepare: vi.fn(), log: vi.fn(), upsert: vi.fn(),
  requests: [] as unknown[], envs: [] as NodeJS.ProcessEnv[],
}));
vi.mock('node:child_process', () => ({ spawn: state.spawn, default: { spawn: state.spawn } }));
vi.mock('../src/main/macos/analysis', () => ({ startMacAnalysis: vi.fn() }));
vi.mock('../src/main/logger', () => ({ logLine: state.log }));
vi.mock('../src/main/probe', () => ({ probeVideo: state.probe }));
vi.mock('../src/main/components', () => ({
  resolveUsableAnalysisComponents: vi.fn().mockResolvedValue({
    python: 'python', worker: 'worker', runtimeVariant: 'external', blurballWeights: 'blurball.onnx',
    tableAnalyzeWeights: 'table.onnx',
    mobilenetV4Weights: `C:/models/${MOBILENET_V4.onnx_filename}`,
    mobilenetV4Policy: `C:/models/${MOBILENET_V4.policy_filename}`,
  }),
  resolveUsableMediaComponents: vi.fn().mockResolvedValue({ ffmpeg: 'C:/bin/ffmpeg.exe', ffprobe: 'C:/bin/ffprobe.exe', mediaEncoder: 'libx264' }),
}));
vi.mock('../src/main/processing-media', () => ({
  CfrNormalizationError: class extends Error {}, prepareProcessingMedia: state.prepare,
  retainOriginalVfrMedia: vi.fn(), removeProcessingCache: vi.fn(), targetFrameRateRatio: () => '30/1',
}));
vi.mock('../src/main/history', () => ({ getHistoryStore: () => ({ hasProcessingMediaReference: vi.fn(), upsert: state.upsert }) }));

import { startAnalysis } from '../src/main/analysis';
import { activeTaskIds, cancelTask } from '../src/main/processes';

const actualPlatform = process.platform;
const video = {
  ...workerResult.video, path: 'C:/video/match.mp4', video_codec: 'hevc', audio_codec: 'aac', container: 'mp4',
  color_transfer: 'smpte2084', variable_frame_rate: false,
};

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  state.requests.length = 0; state.envs.length = 0; state.spawn.mockReset(); state.upsert.mockReset();
  state.probe.mockResolvedValue(video);
  state.prepare.mockResolvedValue({ metadata: video, mode: 'source_cfr', targetFpsRatio: null,
    encoder: null, warningCode: null, cacheCreated: false, cachePath: null });
  state.log.mockResolvedValue(undefined);
  state.upsert.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111' });
  state.spawn.mockImplementation((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    state.envs.push(options.env);
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    const child = Object.assign(new EventEmitter(), {
      stdout, stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }), killed: false, kill: vi.fn(),
      stdin: { end: (line: string) => {
        const request = JSON.parse(line) as { task_id: string };
        state.requests.push(request);
        queueMicrotask(() => {
          stdout.emit('data', `${JSON.stringify({ type: 'result', task_id: request.task_id, data: workerResult })}\n`);
          child.emit('close', 0, null);
        });
      } },
    });
    return child;
  });
});

afterEach(async () => {
  for (const taskId of activeTaskIds()) await cancelTask(taskId, 'user');
  Object.defineProperty(process, 'platform', { value: actualPlatform });
});

function capture() {
  const events: AppEvent[] = [];
  const window = { isDestroyed: () => false, webContents: { send: (_: string, event: AppEvent) => events.push(event) } } as unknown as BrowserWindow;
  return { events, window };
}

it('runs MobileNetV4 fast analysis without calibration through the bundled FFmpeg', async () => {
  const { events, window } = capture();
  await startAnalysis(window, { videoPath: video.path, calibrationChoice: { method: 'none' }, device: 'auto',
    historyVisibility: 'visible', normalizeVariableFrameRate: false, analysisMode: 'fast' });
  await vi.waitFor(() => expect(events.filter((event) => event.type !== 'progress')).toEqual([expect.objectContaining({ type: 'analysis-result' })]));

  expect(state.requests[0]).toMatchObject({
    schema_version: 7, analysis_mode: 'fast', rally_recognition: { method: 'mobilenet_v4' }, sampling_fps: 6,
    video_metadata: {
      width: video.width, height: video.height, hdr: true,
      video_duration_seconds: video.video_duration_seconds,
    },
  });
  expect(state.requests[0]).not.toHaveProperty('calibration_choice');
  expect(state.envs[0]).toMatchObject({
    TTCUT_MOBILENET_V4_WEIGHTS: `C:/models/${MOBILENET_V4.onnx_filename}`,
    TTCUT_MOBILENET_V4_POLICY: `C:/models/${MOBILENET_V4.policy_filename}`,
    TTCUT_FFMPEG: 'C:/bin/ffmpeg.exe', TTCUT_FFPROBE: 'C:/bin/ffprobe.exe',
  });
  expect(state.envs[0]).not.toHaveProperty('TTCUT_TABLE_ANALYZE_WEIGHTS');
  expect(state.envs[0]).not.toHaveProperty('TTCUT_MOBILENET_SMALL_WEIGHTS');
  expect(state.upsert).toHaveBeenCalledWith(expect.objectContaining({ schema_version: 5 }), undefined, true);
  const result = events.find((event) => event.type === 'analysis-result')!;
  expect(result).not.toHaveProperty('calibration');
});

it('rejects a calibration choice that does not match the processing mode', async () => {
  const { window } = capture();
  await expect(startAnalysis(window, { videoPath: video.path, calibrationChoice: { method: 'automatic' }, device: 'auto',
    historyVisibility: 'visible', normalizeVariableFrameRate: false, analysisMode: 'fast' })).rejects.toThrow('INVALID_REQUEST');
  await expect(startAnalysis(window, { videoPath: video.path, calibrationChoice: { method: 'none' }, device: 'auto',
    historyVisibility: 'visible', normalizeVariableFrameRate: false })).rejects.toThrow('INVALID_REQUEST');
  expect(state.spawn).not.toHaveBeenCalled();
});
