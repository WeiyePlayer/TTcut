// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppEvent } from '../src/shared/api';
import { mobilenetV4AnalysisResultV6Schema, currentTableAnalysisSchema, MOBILENET_V4_DUAL, TABLENET_D2 } from '../src/shared/contracts';
import { nativeEventSchema } from '../src/shared/native-contracts';
// Captured from the Swift TTcutWorker (debug build) on a real match clip and the full video:
// analyze_fast chose the 4:3 view with 12 crop votes; calibrate kept 9 consistent D2 frames.
import captured from './fixtures/macos-native-results.json';

// Replay the captured geometry with the current selection contract.
const native = structuredClone(captured);
Object.assign(native.fast.result.viewSelection, {
  method: TABLENET_D2.view_method, constants: TABLENET_D2.view_constants,
});

const state = vi.hoisted(() => ({
  call: vi.fn(), probe: vi.fn(), upsert: vi.fn(), events: [] as AppEvent[],
  digests: new Map<string, string>(),
}));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), isPackaged: false, getAppPath: () => tmpdir() } }));
vi.mock('../src/main/logger', () => ({ logLine: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/main/settings', () => ({ loadSettings: vi.fn().mockResolvedValue({ mac_hardware_decode: false }) }));
vi.mock('../src/main/processing-media', () => ({ removeProcessingCache: vi.fn() }));
vi.mock('../src/main/history', () => ({ getHistoryStore: () => ({ hasProcessingMediaReference: vi.fn(), upsert: state.upsert }) }));
vi.mock('../src/main/task-events', () => ({ sendTaskEvent: (_window: unknown, event: AppEvent) => state.events.push(event) }));
vi.mock('../src/main/macos/client', () => ({ callNative: state.call, probeMacVideo: state.probe, renderMacMedia: vi.fn() }));
vi.mock('../src/main/macos/runtime', () => ({
  MAC_FAST_MODEL_WEIGHTS: { center_4x3: 'Models/MobileNetV4Dual4x3.mlmodelc/weights/weight.bin', full_frame: 'Models/MobileNetV4DualFull.mlmodelc/weights/weight.bin' },
  MAC_TABLE_MODEL_WEIGHTS: 'Models/TableNetD2.mlmodelc/weights/weight.bin',
  macRuntimeFileSha256: async (file: string) => state.digests.get(file) ?? '0'.repeat(64),
}));

import { startMacAnalysis, startMacCalibration } from '../src/main/macos/analysis';

let folder = '';
let videoPath = '';
function metadata(info: typeof native.fast.video) {
  return {
    path: videoPath, duration_seconds: info.duration, video_duration_seconds: info.videoDuration,
    width: info.width, height: info.height, fps: info.fps, variable_frame_rate: info.variableFrameRate,
    video_codec: info.videoCodec, audio_codec: null, container: 'mov', frame_count: info.frameCount,
    native_video: { ...info, path: videoPath },
  };
}
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'ttcut-mac-native-'));
  videoPath = path.join(folder, 'match.mov');
  await writeFile(videoPath, 'video');
  state.events.length = 0; state.call.mockReset(); state.probe.mockReset(); state.upsert.mockReset();
  state.upsert.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111' });
  state.digests = new Map([
    ['Models/MobileNetV4Dual4x3.mlmodelc/weights/weight.bin', 'a'.repeat(64)],
    ['Models/MobileNetV4DualFull.mlmodelc/weights/weight.bin', 'b'.repeat(64)],
    ['Models/TableNetD2.mlmodelc/weights/weight.bin', 'c'.repeat(64)],
  ]);
});
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

async function terminal(): Promise<AppEvent> {
  await vi.waitFor(() => expect(state.events.some((event) => event.type !== 'progress')).toBe(true));
  return state.events.find((event) => event.type !== 'progress')!;
}

it('accepts the Swift worker output under the native and v6 contracts', async () => {
  // The raw worker events pass the native contract Main applies to every line.
  expect(() => nativeEventSchema.parse(native.fast.result)).not.toThrow();
  expect(() => nativeEventSchema.parse(native.calibration.result)).not.toThrow();
  state.probe.mockResolvedValue(metadata(native.fast.video));
  state.call.mockResolvedValue(nativeEventSchema.parse(native.fast.result));
  await startMacAnalysis({} as never, {
    videoPath, calibrationChoice: { method: 'none' }, device: 'auto', historyVisibility: 'visible',
    normalizeVariableFrameRate: false, analysisMode: 'fast',
  });
  const event = await terminal();
  expect(event).toMatchObject({ type: 'analysis-result' });
  const saved = mobilenetV4AnalysisResultV6Schema.parse(state.upsert.mock.calls[0]![0]);
  expect(saved.fast_model).toMatchObject({
    view: 'center_4x3', engine: 'coreml', model_filename: MOBILENET_V4_DUAL.views.center_4x3.coreml_filename,
    model_sha256: 'a'.repeat(64), input_width: 340, input_height: 255,
  });
  expect(saved.rally_recognition.view_selection).toMatchObject({
    view: 'center_4x3', reason: 'table_inside_crop', crop_votes: 12,
    model: { model_filename: TABLENET_D2.coreml_filename, model_sha256: 'c'.repeat(64) },
  });
  expect(saved.rally_recognition.clip_policy.id).toBe('c5_v1');
});

it('records the full-frame model digest when D2 picks the whole frame', async () => {
  const result = structuredClone(native.fast.result) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  Object.assign(result.viewSelection, { view: 'full_frame', reason: 'table_too_wide', crop_votes: 0 });
  for (const segment of result.viewSelection.segments) segment.crop_vote = false;
  Object.assign(result.fastModel, {
    view: 'full_frame', inputWidth: 448, inputHeight: 252, preprocessing: MOBILENET_V4_DUAL.views.full_frame.preprocessing,
  });
  state.probe.mockResolvedValue(metadata(native.fast.video));
  state.call.mockResolvedValue(nativeEventSchema.parse(result));
  await startMacAnalysis({} as never, {
    videoPath, calibrationChoice: { method: 'none' }, device: 'auto', historyVisibility: 'visible',
    normalizeVariableFrameRate: false, analysisMode: 'fast',
  });
  expect(await terminal()).toMatchObject({ type: 'analysis-result' });
  expect(state.upsert.mock.calls[0]![0].fast_model).toMatchObject({
    model_filename: MOBILENET_V4_DUAL.views.full_frame.coreml_filename, model_sha256: 'b'.repeat(64),
  });
});

it('never saves a native fast result without its view selection', async () => {
  const result = structuredClone(native.fast.result) as Record<string, unknown>;
  delete result.viewSelection;
  state.probe.mockResolvedValue(metadata(native.fast.video));
  state.call.mockResolvedValue(result);
  await startMacAnalysis({} as never, {
    videoPath, calibrationChoice: { method: 'none' }, device: 'auto', historyVisibility: 'visible',
    normalizeVariableFrameRate: false, analysisMode: 'fast',
  });
  expect(await terminal()).toMatchObject({ type: 'error' });
  expect(state.upsert).not.toHaveBeenCalled();
});

it('builds native table analysis v3 from the Swift TableNet D2 calibration', async () => {
  state.probe.mockResolvedValue(metadata(native.calibration.video));
  state.call.mockResolvedValue(nativeEventSchema.parse(native.calibration.result));
  await startMacCalibration({} as never, { videoPath, device: 'auto' });
  const event = await terminal();
  expect(event.type).toBe('calibration-result');
  if (event.type !== 'calibration-result') return;
  const table = currentTableAnalysisSchema.parse(event.tableAnalysis);
  expect(table).toMatchObject({
    schema_version: 3, engine: 'coreml', compute_units: 'cpuOnly', model_id: TABLENET_D2.model_id,
    model_sha256: 'c'.repeat(64), aggregation_rule: TABLENET_D2.aggregation_rule, hdr: false,
    aggregation: { reliable_count: 12, consistent_count: 9 },
  });
  expect(event.calibration.points.top_left).toEqual(native.calibration.result.tableAnalysis.aggregation.corners[0]);
});
