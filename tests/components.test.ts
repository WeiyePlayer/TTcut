import { beforeAll as beforeWindowsSuite, afterAll as afterWindowsSuite } from 'vitest';
const actualPlatform = process.platform;
beforeWindowsSuite(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
afterWindowsSuite(() => Object.defineProperty(process, 'platform', { value: actualPlatform }));
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const appMock = vi.hoisted(() => ({
  root: '',
  isPackaged: false,
  getAppPath: (): string => appMock.root,
  getPath: () => process.cwd(),
}));

vi.mock('electron', () => ({ app: appMock }));
vi.mock('../src/main/processes', () => ({
  runProcess: vi.fn(async (executable: string, args: readonly string[]) => {
    if (args[0] === '-version') return { stdout: `${path.basename(executable, '.exe')} version bundled-x264\n`, stderr: '', code: 0 };
    if (args[0] === '-buildconf') return { stdout: '--enable-libx264', stderr: '', code: 0 };
    return { stdout: ' V..... libx264 H.264 / AVC\n V..... libx265 HEVC\n', stderr: '', code: 0 };
  }),
}));

import { resolveComponents, resolveUsableMediaComponents } from '../src/main/components';
import { runProcess } from '../src/main/processes';

let root = '';
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ttcut-components-'));
  appMock.root = root;
  const mediaRoot = path.join(root, '.runtime', 'windows', 'ffmpeg');
  await mkdir(mediaRoot, { recursive: true });
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) await writeFile(path.join(mediaRoot, name), 'fixture');
});
afterAll(async () => {
  delete process.env.TTCUT_ENABLE_LOCAL_TRACKNET;
  delete process.env.TTCUT_TRACKNET_WEIGHTS;
  await rm(root, { recursive: true, force: true });
});

describe('bundled production components', () => {
  it('resolves ONNX models, the bundled Python runtime, and x264 only', async () => {
    const components = await resolveComponents();
    expect(components.python).toBe(path.join(root, '.runtime', 'windows', 'python', 'python.exe'));
    expect(components.blurballWeights).toBe(path.join(root, 'resources', 'models', 'blurball_best.onnx'));
    expect(components.tableNetD2Weights).toBe(path.join(root, 'resources', 'models', 'tablenet_d2.onnx'));
    expect(components.rally4x3Weights).toBe(path.join(root, 'resources', 'models', 'mobilenetv4_dual1250_4x3_fp32.onnx'));
    expect(components.rallyFullWeights).toBe(path.join(root, 'resources', 'models', 'mobilenetv4_dual1250_full_fp32.onnx'));
    expect(components.rallyPolicy).toBe(path.join(root, 'resources', 'models', 'rally_decoder_v5_balanced_viterbi_dual1250_6fps.json'));
    expect(components.mediaEncoder).toBe('libx264');

    const media = await resolveUsableMediaComponents();
    expect(media.mediaEncoder).toBe('libx264');
    expect(media.ffmpeg).toBe(path.join(root, '.runtime', 'windows', 'ffmpeg', 'ffmpeg.exe'));
  });

  it('caches media component validation by binary stat and skips unused -buildconf', async () => {
    const runProcessMock = vi.mocked(runProcess);
    runProcessMock.mockClear();

    const first = await resolveUsableMediaComponents();
    const second = await resolveUsableMediaComponents();
    expect(second).toEqual(first);
    // Warm cache from previous test or first call should avoid redundant subprocesses.
    const callsAfterSecond = runProcessMock.mock.calls.length;
    await resolveUsableMediaComponents();
    expect(runProcessMock.mock.calls.length).toBe(callsAfterSecond);
    expect(runProcessMock.mock.calls.some(([, args]) => args[0] === '-buildconf')).toBe(false);

    // Modifying ffmpeg.exe invalidates the stat-keyed cache and triggers fresh validation.
    await writeFile(first.ffmpeg!, 'fixture-updated');
    await resolveUsableMediaComponents();
    expect(runProcessMock.mock.calls.length).toBeGreaterThan(callsAfterSecond);
    expect(runProcessMock.mock.calls.some(([, args]) => args[0] === '-buildconf')).toBe(false);
  });
});

describe('local TrackNet development weight lookup', () => {
  it('requires explicit development opt-in and is disabled for packaged builds', async () => {
    const weight = path.join(root, 'TrackNet_best.pt');
    const originalResourcesPath = process.resourcesPath;
    await writeFile(weight, 'local-test-only');
    process.env.TTCUT_TRACKNET_WEIGHTS = weight;
    try {
      expect((await resolveComponents()).tracknetWeights).toBeNull();
      process.env.TTCUT_ENABLE_LOCAL_TRACKNET = '1';
      expect((await resolveComponents()).tracknetWeights).toBe(path.resolve(weight));
      appMock.isPackaged = true;
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: root });
      expect((await resolveComponents()).tracknetWeights).toBeNull();
    } finally {
      appMock.isPackaged = false;
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: originalResourcesPath });
      delete process.env.TTCUT_ENABLE_LOCAL_TRACKNET;
      delete process.env.TTCUT_TRACKNET_WEIGHTS;
    }
  });
});
