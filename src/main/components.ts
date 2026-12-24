import { createReadStream } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { app } from 'electron';
import { MOBILENET_V4_DUAL, TABLENET_D2, type ComponentStatus } from '../shared/contracts';
import { ProcessExecutionError, runProcess, type ProcessResult } from './processes';
import { inspectMacComponents, macMediaComponents } from './macos/runtime';
import { resolveInstallationLayout } from './installation-layout';
import { logLine } from './logger';
import { pythonRuntimeLaunch } from './python-runtime';

const PYTHON_VERSION = '3.12.13';
const NUMPY_VERSION = '2.5.1';
const OPENCV_VERSION = '4.13.0';
const ONNXRUNTIME_VERSION = '1.24.3';
export const RALLY_POLICY_FILENAME = MOBILENET_V4_DUAL.policy_filename;

export type AnalysisRuntimeDiagnostics = {
  pythonExecutable: string;
  onnxRuntimeVersion: string | null;
  modulePaths: Record<string, string>;
  providers: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
};

export class AnalysisRuntimeValidationError extends Error {
  readonly diagnostics: AnalysisRuntimeDiagnostics;
  constructor(code: string, diagnostics: AnalysisRuntimeDiagnostics, options?: ErrorOptions) {
    super(code, options);
    this.name = 'AnalysisRuntimeValidationError';
    this.diagnostics = diagnostics;
  }
}

export type RuntimeLocation = 'bundled' | 'external';
export type MediaEncoder = 'libopenh264' | 'libx264' | 'libx265';
export type ComponentPaths = {
  python: string | null;
  runtimeVariant: RuntimeLocation | null;
  worker: string;
  blurballWeights: string;
  tracknetWeights: string | null;
  tableNetD2Weights: string;
  rally4x3Weights: string;
  rallyFullWeights: string;
  rallyPolicy: string;
  ffmpeg: string | null;
  ffprobe: string | null;
  mediaEncoder: MediaEncoder | 'unavailable';
};

async function exists(value: string): Promise<boolean> {
  try { await access(value); return true; } catch { return false; }
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function validateBundledModels(paths: ComponentPaths): Promise<void> {
  const manifestPath = appResource('resources', 'model-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    schema_version?: number;
    opset?: number;
    models?: Array<{ filename?: string; size_bytes?: number; sha256?: string; source_sha256?: string; view?: string }>;
    policies?: Array<{ filename?: string; size_bytes?: number; sha256?: string; bound_checkpoint_sha256?: string }>;
  };
  const views = MOBILENET_V4_DUAL.views;
  const expected = new Map([
    ['blurball_best.onnx', paths.blurballWeights],
    [TABLENET_D2.onnx_filename, paths.tableNetD2Weights],
    [views.center_4x3.onnx_filename, paths.rally4x3Weights],
    [views.full_frame.onnx_filename, paths.rallyFullWeights],
  ]);
  const expectedPolicies = new Map([[RALLY_POLICY_FILENAME, paths.rallyPolicy]]);
  if (manifest.schema_version !== 4 || manifest.opset !== 20 || manifest.models?.length !== expected.size
    || manifest.policies?.length !== expectedPolicies.size) {
    throw new Error('MODEL_MANIFEST_INVALID');
  }
  const verify = async (entries: Array<{ filename?: string; size_bytes?: number; sha256?: string }>, files: Map<string, string>) => {
    const checks: Array<{ file: string; sizeBytes: number; expectedSha: string }> = [];
    for (const entry of entries) {
      const file = entry.filename ? files.get(entry.filename) : undefined;
      if (!file || typeof entry.size_bytes !== 'number' || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) {
        throw new Error('MODEL_MANIFEST_INVALID');
      }
      checks.push({ file, sizeBytes: entry.size_bytes, expectedSha: entry.sha256! });
      files.delete(entry.filename!);
    }
    if (files.size) throw new Error('MODEL_MANIFEST_INVALID');
    await Promise.all(checks.map(async ({ file, sizeBytes, expectedSha }) => {
      const fileStat = await stat(file);
      if (fileStat.size !== sizeBytes || await sha256(file) !== expectedSha) throw new Error('MODEL_HASH_MISMATCH');
    }));
  };
  await Promise.all([verify(manifest.models, expected), verify(manifest.policies, expectedPolicies)]);
  // The frozen Balanced Viterbi + C5 policy and both views are bound to the exact Step 1250 checkpoint;
  // TableNet D2 is bound to frozen_D2_v1.
  const source = (filename: string) => manifest.models!.find((model) => model.filename === filename);
  const policy = manifest.policies[0]!;
  const viewsBound = (Object.entries(views) as Array<[string, { onnx_filename: string }]>).every(([view, entry]) => (
    source(entry.onnx_filename)?.source_sha256 === MOBILENET_V4_DUAL.checkpoint_sha256
    && source(entry.onnx_filename)?.view === view
  ));
  if (policy.sha256 !== MOBILENET_V4_DUAL.config_sha256 || policy.bound_checkpoint_sha256 !== MOBILENET_V4_DUAL.checkpoint_sha256
    || !viewsBound || source(TABLENET_D2.onnx_filename)?.source_sha256 !== TABLENET_D2.checkpoint_sha256) {
    throw new Error('MODEL_MANIFEST_INVALID');
  }
}

function appResource(...parts: string[]): string {
  return path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), ...parts);
}

function windowsRuntime(...parts: string[]): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'windows', ...parts)
    : path.join(app.getAppPath(), '.runtime', 'windows', ...parts);
}

export function managedComponentsRoot(): string {
  if (process.platform === 'darwin') return path.join(app.getPath('userData'), 'data', 'components');
  try { return resolveInstallationLayout().componentRoot; } catch { return path.join(app.getPath('userData'), 'legacy-components'); }
}

async function localTrackNetWeight(): Promise<string | null> {
  if (app.isPackaged || process.env.TTCUT_ENABLE_LOCAL_TRACKNET !== '1') return null;
  const configured = process.env.TTCUT_TRACKNET_WEIGHTS?.trim();
  return configured && await exists(path.resolve(configured)) ? path.resolve(configured) : null;
}

export async function resolveComponents(
  _device: 'auto' | 'directml' | 'cuda' | 'cpu' = 'auto',
): Promise<ComponentPaths> {
  const tracknetWeights = await localTrackNetWeight();
  const externalPython = !app.isPackaged && tracknetWeights ? process.env.TTCUT_PYTHON?.trim() : null;
  const externalFfmpeg = !app.isPackaged ? process.env.TTCUT_FFMPEG?.trim() : null;
  const externalFfprobe = !app.isPackaged ? process.env.TTCUT_FFPROBE?.trim() : null;
  return {
    python: externalPython || windowsRuntime('python', 'python.exe'),
    runtimeVariant: externalPython ? 'external' : 'bundled',
    worker: appResource('worker'),
    blurballWeights: process.env.TTCUT_BLURBALL_WEIGHTS || appResource('resources', 'models', 'blurball_best.onnx'),
    tracknetWeights,
    tableNetD2Weights: process.env.TTCUT_TABLENET_D2_WEIGHTS || appResource('resources', 'models', TABLENET_D2.onnx_filename),
    rally4x3Weights: process.env.TTCUT_RALLY_4X3_WEIGHTS
      || appResource('resources', 'models', MOBILENET_V4_DUAL.views.center_4x3.onnx_filename),
    rallyFullWeights: process.env.TTCUT_RALLY_FULL_WEIGHTS
      || appResource('resources', 'models', MOBILENET_V4_DUAL.views.full_frame.onnx_filename),
    rallyPolicy: process.env.TTCUT_RALLY_POLICY || appResource('resources', 'models', RALLY_POLICY_FILENAME),
    ffmpeg: externalFfmpeg || windowsRuntime('ffmpeg', 'ffmpeg.exe'),
    ffprobe: externalFfprobe || windowsRuntime('ffmpeg', 'ffprobe.exe'),
    mediaEncoder: 'libx264',
  };
}

function parseRuntimeOutput(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error('ANALYSIS_RUNTIME_EMPTY_OUTPUT');
  return JSON.parse(line) as Record<string, unknown>;
}

function diagnostics(python: string, result: ProcessResult, value: Record<string, unknown> = {}): AnalysisRuntimeDiagnostics {
  return {
    pythonExecutable: typeof value.python_executable === 'string' ? value.python_executable : python,
    onnxRuntimeVersion: typeof value.onnxruntime === 'string' ? value.onnxruntime : null,
    modulePaths: value.module_paths && typeof value.module_paths === 'object'
      ? Object.fromEntries(Object.entries(value.module_paths).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {},
    providers: Array.isArray(value.providers) ? value.providers.filter((item): item is string => typeof item === 'string') : [],
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.code,
  };
}

export function analysisRuntimeDiagnostics(error: unknown): AnalysisRuntimeDiagnostics | null {
  let current = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof AnalysisRuntimeValidationError) return current.diagnostics;
    current = current.cause;
  }
  return null;
}

export function formatAnalysisRuntimeDiagnostics(error: unknown): string | null {
  const value = analysisRuntimeDiagnostics(error);
  if (!value) return null;
  return [
    `python.exe path=${JSON.stringify(value.pythonExecutable)}`,
    `onnxruntime=${JSON.stringify(value.onnxRuntimeVersion)}`,
    `module paths=${JSON.stringify(value.modulePaths)}`,
    `providers=${JSON.stringify(value.providers)}`,
    `exit code=${JSON.stringify(value.exitCode)}`,
    `stdout=${JSON.stringify(value.stdout.slice(0, 7000))}`,
    `stderr=${JSON.stringify(value.stderr.slice(0, 7000))}`,
  ].join('; ');
}

export async function validateAnalysisRuntime(
  python: string,
  _expectedVariant?: unknown,
): Promise<{ version: string; pythonVersion: string; onnxRuntimeVersion: string; modulePaths: Record<string, string>; acceleration: 'directml' | 'cpu'; variant: 'bundled' }> {
  const paths = await resolveComponents();
  let result: ProcessResult;
  const launch = pythonRuntimeLaunch(python, { code: [
    'import json,sys,os,cv2,numpy,onnxruntime as ort',
    'module_paths={"opencv":os.path.realpath(cv2.__file__),"numpy":os.path.realpath(numpy.__file__),"onnxruntime":os.path.realpath(ort.__file__)}',
    '_ttcut_site=os.path.normcase(os.path.join(os.path.realpath(_ttcut_root),"Lib","site-packages"))',
    'dependency_paths_valid=all(os.path.normcase(file).startswith(_ttcut_site+os.sep) for file in module_paths.values())',
    'print(json.dumps({"python_executable":sys.executable,"python":sys.version.split()[0],"opencv":cv2.__version__,"numpy":numpy.__version__,"onnxruntime":ort.__version__,"providers":ort.get_available_providers(),"module_paths":module_paths,"dependency_paths_valid":dependency_paths_valid}))',
  ].join('\n') }, process.env);
  try {
    result = await runProcess(python, launch.args, { timeoutMs: 30_000, env: launch.env });
  } catch (error) {
    const raw = error instanceof ProcessExecutionError
      ? { code: error.exitCode ?? -1, stdout: error.stdout, stderr: error.stderr }
      : { code: -1, stdout: '', stderr: String(error) };
    throw new AnalysisRuntimeValidationError('ANALYSIS_RUNTIME_SELF_TEST_FAILED', diagnostics(python, raw), { cause: error });
  }
  let value: Record<string, unknown>;
  try { value = parseRuntimeOutput(result.stdout); } catch (error) {
    throw new AnalysisRuntimeValidationError('ANALYSIS_RUNTIME_SELF_TEST_FAILED', diagnostics(python, result), { cause: error });
  }
  const providers = Array.isArray(value.providers) ? value.providers : [];
  if (value.python !== PYTHON_VERSION || value.numpy !== NUMPY_VERSION || value.opencv !== OPENCV_VERSION
      || value.onnxruntime !== ONNXRUNTIME_VERSION || !providers.includes('CPUExecutionProvider')) {
    throw new AnalysisRuntimeValidationError('ANALYSIS_RUNTIME_VERSION_MISMATCH', diagnostics(python, result, value));
  }
  if (value.dependency_paths_valid !== true) {
    throw new AnalysisRuntimeValidationError('ANALYSIS_RUNTIME_DEPENDENCY_OUTSIDE_BUNDLE', diagnostics(python, result, value));
  }
  let acceleration: 'directml' | 'cpu' = 'cpu';
  if (providers.includes('DmlExecutionProvider') && process.env.TTCUT_FORCE_ONNX_CPU !== '1') {
    try {
      const probeLaunch = pythonRuntimeLaunch(python, { code: [
        'import json,sys',
        `sys.path.append(${JSON.stringify(paths.worker)})`,
        'from ttcut_worker.directml_probe import select_configuration',
        `print(json.dumps(select_configuration(${JSON.stringify(paths.blurballWeights)})))`,
      ].join('\n') }, process.env);
      const probe = await runProcess(python, probeLaunch.args, {
        timeoutMs: 180_000, env: probeLaunch.env,
      });
      const configuration = parseRuntimeOutput(probe.stdout);
      if (configuration.provider === 'directml' && [16, 8, 4, 2, 1].includes(Number(configuration.batch_size))) acceleration = 'directml';
      await logLine('components', 'INFO', `BlurBall model probe: ${probe.stdout.trim()}; ${probe.stderr.trim()}`);
    } catch (error) {
      await logLine('components', 'WARN', `BlurBall DirectML probe failed; CPU selected: ${String(error)}`).catch(() => undefined);
    }
  }
  return {
    version: `Python ${value.python} / ONNX Runtime ${value.onnxruntime}`,
    pythonVersion: String(value.python),
    onnxRuntimeVersion: String(value.onnxruntime),
    modulePaths: diagnostics(python, result, value).modulePaths,
    acceleration,
    variant: 'bundled',
  };
}

export async function validateAnalysisComponent(python: string, expected?: unknown) {
  return validateAnalysisRuntime(python, expected);
}

export async function activateManagedAnalysisRuntime(_variant: unknown): Promise<void> {
  // Compatibility no-op for old migration helpers. Production uses the immutable bundled runtime.
}

let validatedMediaCache: { key: string; promise: Promise<void> } | null = null;
let validatedAnalysisCache: { key: string; promise: Promise<void> } | null = null;

function clearComponentValidationCaches(): void {
  validatedMediaCache = null;
  validatedAnalysisCache = null;
}

export async function resolveUsableAnalysisComponents(
  device: 'auto' | 'directml' | 'cuda' | 'cpu',
  _activateRuntime = true,
): Promise<ComponentPaths> {
  const paths = await resolveComponents(device);
  const pythonInfo = paths.python ? await stat(paths.python).catch(() => null) : null;
  if (!paths.python || !pythonInfo?.isFile()) throw new Error('RUNTIME_MISSING');
  if (paths.runtimeVariant === 'external' && paths.tracknetWeights) return paths;
  const key = JSON.stringify([
    paths.python, pythonInfo.size, pythonInfo.mtimeMs, paths.blurballWeights,
    process.env.TTCUT_FORCE_ONNX_CPU ?? '',
  ]);
  if (validatedAnalysisCache?.key !== key) {
    const promise = validateAnalysisRuntime(paths.python).then(() => undefined);
    const entry = { key, promise };
    validatedAnalysisCache = entry;
    void promise.catch(() => { if (validatedAnalysisCache === entry) validatedAnalysisCache = null; });
  }
  await validatedAnalysisCache.promise;
  return paths;
}

export async function validateMediaComponent(
  ffmpeg: string,
  ffprobe: string,
  encoder: MediaEncoder = 'libx264',
): Promise<{ version: string; encoder: MediaEncoder }> {
  const [version, probeVersion, encoders] = await Promise.all([
    runProcess(ffmpeg, ['-version'], { timeoutMs: 10_000 }),
    runProcess(ffprobe, ['-version'], { timeoutMs: 10_000 }),
    runProcess(ffmpeg, ['-hide_banner', '-encoders'], { timeoutMs: 10_000 }),
  ]);
  const requiredEncoders = encoder === 'libopenh264' ? ['libopenh264'] : ['libx264', 'libx265'];
  if (!/ffmpeg version/i.test(version.stdout) || !/ffprobe version/i.test(probeVersion.stdout)
      || requiredEncoders.some((name) => !new RegExp(`\\b${name}\\b`).test(encoders.stdout))) {
    throw new Error('MEDIA_RUNTIME_INVALID');
  }
  return { version: version.stdout.split(/\r?\n/)[0]?.replace(/^ffmpeg version\s+/, '') ?? 'unknown', encoder };
}

export async function validateX264EightKCapability(ffmpeg: string): Promise<void> {
  try {
    await runProcess(ffmpeg, [
      '-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=7680x4320:r=1:d=1',
      '-frames:v', '1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-pix_fmt', 'yuv420p', '-f', 'null', '-',
    ], { timeoutMs: 60_000 });
  } catch (error) { throw new Error('X264_8K_SELF_TEST_FAILED', { cause: error }); }
}

export async function resolveUsableMediaComponents(): Promise<Pick<ComponentPaths, 'ffmpeg' | 'ffprobe' | 'mediaEncoder'>> {
  if (process.platform === 'darwin') return macMediaComponents();
  const paths = await resolveComponents();
  const [ffmpegInfo, ffprobeInfo] = await Promise.all([
    paths.ffmpeg ? stat(paths.ffmpeg).catch(() => null) : Promise.resolve(null),
    paths.ffprobe ? stat(paths.ffprobe).catch(() => null) : Promise.resolve(null),
  ]);
  if (!paths.ffmpeg || !paths.ffprobe || !ffmpegInfo?.isFile() || !ffprobeInfo?.isFile()) {
    throw new Error('MEDIA_COMPONENT_MISSING');
  }
  const key = JSON.stringify([
    paths.ffmpeg, ffmpegInfo.size, ffmpegInfo.mtimeMs,
    paths.ffprobe, ffprobeInfo.size, ffprobeInfo.mtimeMs, 'libx264',
  ]);
  if (validatedMediaCache?.key !== key) {
    const promise = validateMediaComponent(paths.ffmpeg, paths.ffprobe).then(() => undefined);
    const entry = { key, promise };
    validatedMediaCache = entry;
    void promise.catch(() => { if (validatedMediaCache === entry) validatedMediaCache = null; });
  }
  await validatedMediaCache.promise;
  return { ffmpeg: paths.ffmpeg, ffprobe: paths.ffprobe, mediaEncoder: 'libx264' };
}

export async function inspectComponentPaths(paths: ComponentPaths): Promise<ComponentStatus> {
  clearComponentValidationCaches();
  const recordFailure = async (stage: string, error: unknown) => {
    const runtime = formatAnalysisRuntimeDiagnostics(error);
    const processResult = error instanceof ProcessExecutionError ? {
      stdout: error.stdout, stderr: error.stderr, exitCode: error.exitCode,
    } : undefined;
    await logLine('app', 'ERROR', `Component check failed (${stage}): ${JSON.stringify({
      paths, error: error instanceof Error ? error.stack ?? error.message : String(error), processResult,
    })}; ${runtime ?? ''}`).catch(() => undefined);
  };
  let analysisVersion: string | null = null;
  let acceleration: 'directml' | 'cpu' | 'unavailable' = 'unavailable';
  let analysisDetail: string | null = null;
  let modelsAvailable = false;
  let modelDetail: string | null = null;
  try { await validateBundledModels(paths); modelsAvailable = true; }
  catch (error) {
    modelDetail = error instanceof Error ? error.message : String(error);
    await recordFailure('models', error);
  }
  if (paths.python && modelsAvailable) {
    try {
      const result = await validateAnalysisRuntime(paths.python);
      analysisVersion = `${result.version} (bundled)`;
      acceleration = result.acceleration;
      await logLine('app', 'INFO', `Bundled analysis runtime: ${JSON.stringify({
        python: paths.python, version: result.version, module_paths: result.modulePaths,
      })}`).catch(() => undefined);
    } catch (error) {
      analysisDetail = error instanceof Error ? error.message : String(error);
      await recordFailure('analysis runtime', error);
    }
  } else { analysisDetail = !paths.python ? 'ANALYSIS_RUNTIME_MISSING' : modelDetail ?? 'MODEL_RESOURCE_MISSING'; }

  let mediaVersion: string | null = null;
  let mediaDetail: string | null = null;
  if (paths.ffmpeg && paths.ffprobe) {
    try {
      mediaVersion = (await validateMediaComponent(paths.ffmpeg, paths.ffprobe)).version;
      await validateX264EightKCapability(paths.ffmpeg);
    }
    catch (error) {
      mediaDetail = error instanceof Error ? error.message : String(error);
      await recordFailure('media runtime', error);
    }
  } else { mediaDetail = 'MEDIA_RUNTIME_MISSING'; }
  return {
    analysis: {
      available: Boolean(paths.python && modelsAvailable && !analysisDetail),
      version: analysisVersion, path: paths.python, acceleration, detail: analysisDetail,
    },
    media: {
      available: Boolean(paths.ffmpeg && paths.ffprobe && !mediaDetail),
      version: mediaVersion, path: paths.ffmpeg,
      active_encoder: mediaDetail ? 'unavailable' : 'libx264',
      x264_available: !mediaDetail, detail: mediaDetail,
    },
  };
}

export async function inspectComponents(): Promise<ComponentStatus> {
  if (process.platform === 'darwin') return inspectMacComponents();
  return inspectComponentPaths(await resolveComponents());
}
