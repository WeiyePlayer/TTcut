// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { AppEvent } from '../src/shared/api';
import { analysisResultSchema, MOBILENET_V4_DUAL, TABLENET_D2 } from '../src/shared/contracts';
import legacyV6 from './fixtures/mobilenet-v4-result-v6.json';
import v5Result from './fixtures/mobilenet-v4-result-v5.json';

const state = vi.hoisted(() => ({
  spawn: vi.fn(), probe: vi.fn(), prepare: vi.fn(), log: vi.fn(), upsert: vi.fn(),
  requests: [] as unknown[], envs: [] as NodeJS.ProcessEnv[], result: null as unknown,
}));
vi.mock('node:child_process', () => ({ spawn: state.spawn, default: { spawn: state.spawn } }));
vi.mock('../src/main/macos/analysis', () => ({ startMacAnalysis: vi.fn() }));
vi.mock('../src/main/logger', () => ({ logLine: state.log }));
vi.mock('../src/main/probe', () => ({ probeVideo: state.probe }));
vi.mock('../src/main/components', () => ({
  resolveUsableAnalysisComponents: vi.fn().mockResolvedValue({
    python: 'python', worker: 'worker', runtimeVariant: 'external', blurballWeights: 'blurball.onnx',
    tableNetD2Weights: `C:/models/${TABLENET_D2.onnx_filename}`,
    rally4x3Weights: `C:/models/${MOBILENET_V4_DUAL.views.center_4x3.onnx_filename}`,
    rallyFullWeights: `C:/models/${MOBILENET_V4_DUAL.views.full_frame.onnx_filename}`,
    rallyPolicy: `C:/models/${MOBILENET_V4_DUAL.policy_filename}`,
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
const workerResult = structuredClone(legacyV6);
Object.assign(workerResult.rally_recognition.view_selection, {
  method: TABLENET_D2.view_method, constants: TABLENET_D2.view_constants,
});

it('keeps saved v6 records with the original view method readable', () => {
  expect(analysisResultSchema.parse(legacyV6)).toEqual(legacyV6);
});
const video = {
  ...workerResult.video, path: 'C:/video/match.mp4', video_codec: 'hevc', audio_codec: 'aac', container: 'mp4',
  color_transfer: 'smpte2084', variable_frame_rate: false,
};

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  state.requests.length = 0; state.envs.length = 0; state.spawn.mockReset(); state.upsert.mockReset();
  state.result = workerResult;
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
          // The real worker reports the D2 view choice before loading the rally model.
          for (const [stage, current, total] of [['view_selection', 0, 24], ['view_selection', 24, 24], ['load_model', 1, 1]] as const) {
            stdout.emit('data', `${JSON.stringify({ type: 'progress', task_id: request.task_id, stage, current, total, percent: current / total * 100 })}\n`);
          }
          stdout.emit('data', `${JSON.stringify({ type: 'result', task_id: request.task_id, data: state.result })}\n`);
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
    TTCUT_RALLY_4X3_WEIGHTS: `C:/models/${MOBILENET_V4_DUAL.views.center_4x3.onnx_filename}`,
    TTCUT_RALLY_FULL_WEIGHTS: `C:/models/${MOBILENET_V4_DUAL.views.full_frame.onnx_filename}`,
    TTCUT_TABLENET_D2_WEIGHTS: `C:/models/${TABLENET_D2.onnx_filename}`,
    TTCUT_RALLY_POLICY: `C:/models/${MOBILENET_V4_DUAL.policy_filename}`,
    TTCUT_FFMPEG: 'C:/bin/ffmpeg.exe', TTCUT_FFPROBE: 'C:/bin/ffprobe.exe',
  });
  for (const removed of ['TTCUT_TABLE_ANALYZE_WEIGHTS', 'TTCUT_MOBILENET_SMALL_WEIGHTS', 'TTCUT_MOBILENET_V4_WEIGHTS', 'TTCUT_MOBILENET_V4_POLICY']) {
    expect(state.envs[0]).not.toHaveProperty(removed);
  }
  expect(state.upsert).toHaveBeenCalledWith(expect.objectContaining({ schema_version: 6 }), undefined, true);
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

type Mutable = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function mutated(change: (result: Mutable) => void): unknown {
  const result = structuredClone(workerResult) as Mutable;
  change(result);
  return result;
}

it.each([
  ['a stale v1 worker result', () => legacyV6],
  ['a v2 method with v1 constants', () => mutated(r => { r.rally_recognition.view_selection.constants = legacyV6.rally_recognition.view_selection.constants; })],
  ['a crop ignoring the off-center majority', () => mutated(r => {
    Object.assign(r.rally_recognition.view_selection.segments[0], { left: 0.3445, right: 0.8153, width: 0.4708 });
  })],
  ['a v5 result', () => v5Result],
  ['a missing view_selection', () => mutated((result) => { delete result.rally_recognition.view_selection; })],
  ['a view that does not match the model', () => mutated((result) => { result.fast_model.view = 'full_frame'; })],
  ['the full-frame file for a 4:3 view', () => mutated((result) => {
    result.fast_model.model_filename = MOBILENET_V4_DUAL.views.full_frame.onnx_filename;
  })],
  ['the C5 id with the old policy digest', () => mutated((result) => { result.fast_model.config_sha256 = '07818555c062683faa71f0caf2b6713168d269a00bb055454eedc9a86a66e9c1'; })],
  ['the right digest with the C3 lead', () => mutated((result) => { result.rally_recognition.clip_policy.max_serve_lead_seconds = 2.5; })],
  ['a long serve that keeps the C3 start', () => mutated((result) => { result.rallies[0].default_clip_start_time_seconds = 2.0; })],
  ['an unknown policy id', () => mutated((result) => { result.rally_recognition.clip_policy.id = 'c4_v1'; })],
  ['an empty v5 result', () => ({ ...v5Result, rallies: [], segments: [] })],
  ['a crop reason with the full frame', () => mutated((result) => {
    result.rally_recognition.view_selection.view = 'full_frame';
    result.fast_model.view = 'full_frame';
    result.fast_model.model_filename = MOBILENET_V4_DUAL.views.full_frame.onnx_filename;
    result.fast_model.input_width = 448; result.fast_model.input_height = 252;
    result.fast_model.preprocessing = MOBILENET_V4_DUAL.views.full_frame.preprocessing;
  })],
])('never saves %s from a new fast analysis', async (_name, make) => {
  state.result = make();
  const { events, window } = capture();
  await startAnalysis(window, { videoPath: video.path, calibrationChoice: { method: 'none' }, device: 'auto',
    historyVisibility: 'visible', normalizeVariableFrameRate: false, analysisMode: 'fast' });
  await vi.waitFor(() => expect(events.some((event) => event.type === 'error')).toBe(true));
  expect(state.upsert).not.toHaveBeenCalled();
});

it.each([
  ['table_off_center', (selection: Mutable) => {
    Object.assign(selection, { view: 'full_frame', reason: 'table_off_center' });
    Object.assign(selection.segments[0], { left: 0.3445, right: 0.8153, width: 0.4708 });
  }],
  ['table_too_wide', (selection: Mutable) => {
    Object.assign(selection, { view: 'full_frame', reason: 'table_too_wide', crop_votes: 0 });
    selection.segments[0].crop_vote = false;
  }],
  // A D2 failure keeps the safe full frame and still records the twelve positions.
  ['inference_error', (selection: Mutable) => {
    Object.assign(selection, { view: 'full_frame', reason: 'inference_error', crop_votes: 0, reliable_count: 0, segments: [], camera_changes: 0, error: 'RuntimeError: bad frame' });
    selection.samples = selection.samples.map((sample: Mutable) => ({ ...sample, actual_time_seconds: null, reliable: false, failure_reason: 'inference_error', left: null, right: null, top: null, bottom: null }));
  }],
] as const)('accepts a consistent full-frame v6 result (%s)', async (_reason, select) => {
  state.result = mutated((result) => {
    select(result.rally_recognition.view_selection);
    Object.assign(result.fast_model, {
      view: 'full_frame', model_filename: MOBILENET_V4_DUAL.views.full_frame.onnx_filename, input_width: 448, input_height: 252,
      preprocessing: MOBILENET_V4_DUAL.views.full_frame.hdr_preprocessing,
    });
  });
  const { events, window } = capture();
  await startAnalysis(window, { videoPath: video.path, calibrationChoice: { method: 'none' }, device: 'auto',
    historyVisibility: 'visible', normalizeVariableFrameRate: false, analysisMode: 'fast' });
  await vi.waitFor(() => expect(events.filter((event) => event.type !== 'progress')).toEqual([expect.objectContaining({ type: 'analysis-result' })]));
  expect(state.upsert).toHaveBeenCalledWith(expect.objectContaining({ schema_version: 6 }), undefined, true);
});
