// @vitest-environment node
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ root: '', run: vi.fn(), log: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => mock.root } }));
vi.mock('../src/main/logger', () => ({ logLine: mock.log }));
vi.mock('../src/main/processes', async (original) => ({
  ...await original<typeof import('../src/main/processes')>(), runProcess: mock.run,
}));
import { inspectComponentPaths, type ComponentPaths } from '../src/main/components';
import { ProcessExecutionError } from '../src/main/processes';
import { MOBILENET_SMALL } from '../src/shared/contracts';

const POLICY = 'rally_decoder_v5_merged75v_ema_6fps.json';

let paths: ComponentPaths;
beforeEach(async () => {
  mock.root = await mkdtemp(path.join(os.tmpdir(), 'ttcut-inspection-'));
  const modelRoot = path.join(mock.root, 'resources', 'models');
  await mkdir(modelRoot, { recursive: true });
  const bytes = Buffer.from('test model');
  const models = ['blurball_best.onnx', 'table_analyze.onnx', 'mobilenet_small.onnx'].map((filename) => ({
    filename, size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(filename === 'mobilenet_small.onnx' ? { source_sha256: MOBILENET_SMALL.checkpoint_sha256 } : {}),
  }));
  for (const { filename } of models) await writeFile(path.join(modelRoot, filename), bytes);
  const policySource = path.resolve('resources', 'models', POLICY);
  await copyFile(policySource, path.join(modelRoot, POLICY));
  const policy = await readFile(policySource);
  await writeFile(path.join(mock.root, 'resources', 'model-manifest.json'), JSON.stringify({
    schema_version: 3, opset: 20, models,
    policies: [{
      filename: POLICY, size_bytes: policy.length, sha256: createHash('sha256').update(policy).digest('hex'),
      bound_checkpoint_sha256: MOBILENET_SMALL.checkpoint_sha256,
    }],
  }));
  paths = {
    python: path.join(mock.root, 'python.exe'), runtimeVariant: 'bundled', worker: path.join(mock.root, 'worker'),
    blurballWeights: path.join(modelRoot, 'blurball_best.onnx'), tracknetWeights: null,
    tableAnalyzeWeights: path.join(modelRoot, 'table_analyze.onnx'),
    mobilenetSmallWeights: path.join(modelRoot, 'mobilenet_small.onnx'),
    mobilenetSmallPolicy: path.join(modelRoot, POLICY),
    ffmpeg: 'ffmpeg.exe', ffprobe: 'ffprobe.exe', mediaEncoder: 'libx264',
  };
  mock.log.mockReset().mockResolvedValue(undefined);
  mock.run.mockReset().mockImplementation(async (executable: string, args: string[]) => ({
    code: 0, stderr: '', stdout: args.includes('-c') ? JSON.stringify({
      python: '3.12.13', numpy: '2.5.1', opencv: '4.13.0', onnxruntime: '1.24.3', providers: ['CPUExecutionProvider'],
      module_paths: { numpy: 'bundled/numpy', opencv: 'bundled/cv2', onnxruntime: 'bundled/onnxruntime' }, dependency_paths_valid: true,
    }) : args[0] === '-version' ? `${executable.replace('.exe', '')} version fixture` : 'libx264 libx265',
  }));
});
afterEach(async () => { await rm(mock.root, { recursive: true, force: true }); });

describe('component failure diagnostics', () => {
  it('retains Python import failure streams in app.log without reporting a crash', async () => {
    mock.run.mockRejectedValueOnce(new ProcessExecutionError('python exited', {
      exitCode: 1, signal: null, stdout: 'import probe',
      stderr: 'ImportError: DLL load failed while importing onnxruntime_pybind11_state',
    }));
    const result = await inspectComponentPaths(paths);
    expect(result.analysis).toMatchObject({ available: false, detail: 'ANALYSIS_RUNTIME_SELF_TEST_FAILED' });
    expect(result.media.available).toBe(true);
    expect(mock.log).toHaveBeenCalledWith('app', 'ERROR', expect.stringContaining('Component check failed (analysis runtime)'));
    const text = mock.log.mock.calls[0]![2];
    expect(text).toContain(JSON.stringify(paths.python));
    expect(text).toContain('exit code=1');
    expect(text).toContain('stdout="import probe"');
    expect(text).toContain('DLL load failed');
  });

  it('identifies corrupt models before running Python', async () => {
    await writeFile(paths.blurballWeights, 'corrupt');
    const result = await inspectComponentPaths(paths);
    expect(result.analysis).toMatchObject({ available: false, detail: 'MODEL_HASH_MISMATCH' });
    expect(mock.log).toHaveBeenCalledWith('app', 'ERROR', expect.stringContaining('Component check failed (models)'));
    expect(mock.run.mock.calls.some(([, args]) => args.includes('-c'))).toBe(false);
  });

  it('keeps the original failure when logging is unavailable', async () => {
    mock.log.mockRejectedValue(new Error('EACCES'));
    mock.run.mockRejectedValueOnce(new Error('spawn ENOENT'));
    await expect(inspectComponentPaths(paths)).resolves.toMatchObject({ analysis: { available: false, detail: 'ANALYSIS_RUNTIME_SELF_TEST_FAILED' } });
  });

  it('accepts healthy CPU-only components', async () => {
    await expect(inspectComponentPaths(paths)).resolves.toMatchObject({
      analysis: { available: true, acceleration: 'cpu', detail: null }, media: { available: true, detail: null },
    });
    expect(mock.log).toHaveBeenCalledWith('app', 'INFO', expect.stringContaining('"module_paths":{"numpy":"bundled/numpy"'));
  });

  it('rejects a bundled media runtime that cannot encode HEVC', async () => {
    const original = mock.run.getMockImplementation()!;
    mock.run.mockImplementation((executable, args) => args.includes('-encoders')
      ? Promise.resolve({ code: 0, stdout: 'libx264', stderr: '' }) : original(executable, args));
    await expect(inspectComponentPaths(paths)).resolves.toMatchObject({
      analysis: { available: true }, media: { available: false, detail: 'MEDIA_RUNTIME_INVALID' },
    });
  });
});
