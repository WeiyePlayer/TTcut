import { startMacAnalysis } from './macos/analysis';
import { sendTaskEvent, type TaskEventSink } from './task-events';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MOBILENET_V4_DUAL,
  analysisRequestSchema,
  analysisResultSchema,
  currentFastAnalysisResultSchema,
  calibrationResultSchema,
  workerEventSchema,
  type AnalysisMode,
  type AnalysisResultV1,
  type BallModelProfile,
  type Calibration,
  type CalibrationChoice,
  type BlurBallAnalysisMode,
  type RallyRecognitionMethod,
  type TableAnalysis,
  type WorkerEventV1,
} from '../shared/contracts';
import type { AppEvent } from '../shared/api';
import {
  beginTrackedTask,
  endTrackedTask,
  getTaskController,
  hasActiveTasks,
  spawnTracked,
} from './processes';
import { resolveUsableAnalysisComponents, resolveUsableMediaComponents } from './components';
import { logLine } from './logger';
import { getHistoryStore } from './history';
import { HDR_TRANSFERS } from './hdr-transfers';
import { probeVideo } from './probe';
import { overallAnalysisProgress } from '../domain/analysis-progress';
import { requestedAnalysisDevice } from '../domain/analysis-device';
import { analysisProcessEnvironment } from './analysis-environment';
import { pythonRuntimeLaunch } from './python-runtime';
import { reconcileAnalysisVideoMetadata } from '../domain/analysis-result';
import {
  CfrNormalizationError,
  prepareProcessingMedia,
  retainOriginalVfrMedia,
  removeProcessingCache,
  targetFrameRateRatio,
  type ProcessingMediaOutcome,
} from './processing-media';

function send(window: TaskEventSink, event: AppEvent): void {
  sendTaskEvent(window, event);
}

type WorkerFailure = Error & { code: string; logPath?: string; cancelled?: boolean };
type ProcessingProgressMode = 'source' | 'normalized';

function safeTargetFrameRateRatio(metadata: Awaited<ReturnType<typeof probeVideo>>): string | null {
  try {
    return targetFrameRateRatio(metadata);
  } catch {
    return null;
  }
}

function workerFailure(code: string, message: string, options: { logPath?: string; cancelled?: boolean } = {}): WorkerFailure {
  return Object.assign(new Error(message), { code, ...options }) as WorkerFailure;
}

function workerEnvironment(
  components: Awaited<ReturnType<typeof resolveUsableAnalysisComponents>>,
  includeBlurball: boolean,
  includeTrackNet = false,
): NodeJS.ProcessEnv {
  return {
    ...analysisProcessEnvironment(process.env),
    ...(includeBlurball ? { TTCUT_BLURBALL_WEIGHTS: components.blurballWeights } : {}),
    ...(includeTrackNet && components.tracknetWeights ? { TTCUT_TRACKNET_WEIGHTS: components.tracknetWeights } : {}),
    TTCUT_TABLENET_D2_WEIGHTS: components.tableNetD2Weights,
    // TableNet D2 samples are decoded (and HDR tone-mapped) by the bundled FFmpeg when present.
    ...(components.ffmpeg ? { TTCUT_FFMPEG: components.ffmpeg } : {}),
  };
}

/** Fast analysis decodes with the bundled FFmpeg; end-user machines have none on PATH. */
function fastWorkerEnvironment(
  components: Awaited<ReturnType<typeof resolveUsableAnalysisComponents>>,
  media: { ffmpeg: string; ffprobe: string },
): NodeJS.ProcessEnv {
  return {
    ...analysisProcessEnvironment(process.env),
    TTCUT_RALLY_4X3_WEIGHTS: components.rally4x3Weights,
    TTCUT_RALLY_FULL_WEIGHTS: components.rallyFullWeights,
    TTCUT_TABLENET_D2_WEIGHTS: components.tableNetD2Weights,
    TTCUT_RALLY_POLICY: components.rallyPolicy,
    TTCUT_FFMPEG: media.ffmpeg,
    TTCUT_FFPROBE: media.ffprobe,
  };
}


async function runWorker<T>(options: {
  taskId: string;
  executable: string;
  module: string;
  runtimeVariant: Awaited<ReturnType<typeof resolveUsableAnalysisComponents>>['runtimeVariant'];
  cwd: string;
  env: NodeJS.ProcessEnv;
  request: unknown;
  parseResult: (data: unknown) => T;
  onProgress: (event: Extract<WorkerEventV1, { type: 'progress' }>) => void;
}): Promise<T> {
  const { taskId, executable, module, runtimeVariant, cwd, env, request, parseResult, onProgress } = options;
  const launch = pythonRuntimeLaunch(executable, { module, worker: cwd }, env, runtimeVariant);
  return new Promise<T>((resolve, reject) => {
    const child = spawnTracked(taskId, executable, launch.args, { cwd, env: launch.env });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdoutBuffer = '';
    let result: T | null = null;
    let terminalFailure: WorkerFailure | null = null;
    const fail = (failure: WorkerFailure, terminate = true) => {
      if (!terminalFailure) terminalFailure = failure;
      if (terminate && !child.killed) child.kill('SIGTERM');
    };
    const parseLine = (line: string) => {
      if (!line.trim() || terminalFailure) return;
      try {
        const parsed = workerEventSchema.parse(JSON.parse(line)) as WorkerEventV1;
        if (parsed.task_id !== taskId) throw new Error('Worker task ID mismatch');
        if (result !== null) throw new Error('Worker emitted an event after its terminal result.');
        if (parsed.type === 'progress') onProgress(parsed);
        else if (parsed.type === 'result') result = parseResult(parsed.data);
        else fail(workerFailure(parsed.code, parsed.message, parsed.log_path ? { logPath: parsed.log_path } : {}));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        void logLine(taskId, 'ERROR', `Invalid worker JSONL: ${line} :: ${detail}`);
        fail(workerFailure('INVALID_WORKER_OUTPUT', 'Worker output was invalid.'));
      }
    };
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      lines.forEach(parseLine);
    });
    child.stderr.on('data', (chunk: string) => void logLine(taskId, 'WORKER', chunk));
    child.once('error', (error) => fail(workerFailure('WORKER_EXITED', error.message), false));
    child.once('close', (code, signal) => {
      if (stdoutBuffer.trim()) parseLine(stdoutBuffer);
      const controller = getTaskController(taskId);
      if (controller?.cancelRequested) {
        reject(workerFailure('ANALYSIS_CANCELLED', 'Analysis was cancelled.', { cancelled: true }));
      } else if (terminalFailure) {
        reject(terminalFailure);
      } else if (result === null || code !== 0 || signal !== null) {
        reject(workerFailure('WORKER_EXITED', `Worker exited without a valid result (code ${String(code)}, signal ${String(signal)}).`));
      } else {
        resolve(result);
      }
    });
    child.stdin.end(`${JSON.stringify(request)}\n`, 'utf8');
  });
}

function emitProgress(
  window: TaskEventSink,
  taskId: string,
  event: Extract<WorkerEventV1, { type: 'progress' }>,
  calibrationMethod: CalibrationChoice['method'],
  analysisMode: BlurBallAnalysisMode,
  processingMode: ProcessingProgressMode,
): void {
  send(window, {
    type: 'progress',
    data: {
      taskId,
      kind: 'analysis',
      stage: event.stage,
      percent: overallAnalysisProgress(event.stage, event.percent, calibrationMethod, analysisMode, processingMode),
      current: event.current,
      total: event.total,
    },
  });
}

function workerVideoMetadata(metadata: Awaited<ReturnType<typeof probeVideo>>) {
  return {
    duration_seconds: metadata.duration_seconds,
    fps: metadata.fps,
    frame_count: metadata.frame_count ?? null,
    variable_frame_rate: metadata.variable_frame_rate,
  };
}

export async function startAnalysis(
  window: TaskEventSink,
  value: {
    videoPath: string;
    calibrationChoice: CalibrationChoice;
    device: 'auto' | 'cuda' | 'cpu';
    historyVisibility: 'visible' | 'deferred';
    normalizeVariableFrameRate: boolean;
    analysisMode?: AnalysisMode;
  },
): Promise<string> {
  if (process.platform === 'darwin') return startMacAnalysis(window, value);
  if (hasActiveTasks()) throw new Error('TASK_BUSY');
  const fast = value.analysisMode === 'fast';
  if (fast !== (value.calibrationChoice.method === 'none')) throw new Error('INVALID_REQUEST');
  const initialStat = await stat(value.videoPath).catch(() => null);
  let sourceMetadata = await probeVideo(value.videoPath);
  if ((value.calibrationChoice.method === 'manual' || value.calibrationChoice.method === 'precalibrated')
    && (sourceMetadata.width !== value.calibrationChoice.calibration.video_width
      || sourceMetadata.height !== value.calibrationChoice.calibration.video_height)) {
    throw new Error('INVALID_CALIBRATION');
  }
  const taskId = randomUUID();
  const requestedDevice = requestedAnalysisDevice(value.device);
  const analysisComponents = await resolveUsableAnalysisComponents(requestedDevice);
  if (!analysisComponents.python) throw new Error('RUNTIME_MISSING');
  const ballModelProfile: BallModelProfile = analysisComponents.tracknetWeights ? 'tracknet_v1' : 'blurball_v1';
  const effectiveAnalysisMode: BlurBallAnalysisMode = 'full';
  const python = analysisComponents.python;
  const mediaComponents = await resolveUsableMediaComponents();
  if (fast && (!mediaComponents.ffmpeg || !mediaComponents.ffprobe)) throw new Error('MEDIA_COMPONENT_MISSING');
  const encoder = mediaComponents.mediaEncoder === 'unavailable' ? null : mediaComponents.mediaEncoder;
  const controller = beginTrackedTask(taskId);
  let processing: ProcessingMediaOutcome | null = null;
  let historySaved = false;
  let terminalEvent: Extract<AppEvent, { type: 'analysis-result' | 'error' }> | null = null;

  void (async () => {
    try {
      let calibrationChoice: CalibrationChoice = value.calibrationChoice;
      if (calibrationChoice.method === 'automatic') {
        const calibrationRequest = analysisRequestSchema.parse({
          schema_version: 1,
          task_id: taskId,
          video_path: sourceMetadata.path,
          device: requestedDevice,
          video_metadata: {
            ...workerVideoMetadata(sourceMetadata),
            hdr: HDR_TRANSFERS.has(sourceMetadata.color_transfer ?? ''),
          },
          calibration_choice: calibrationChoice,
        });
        const calibrationData = await runWorker({
          taskId,
          executable: python,
          module: 'ttcut_worker.calibration_worker',
          runtimeVariant: analysisComponents.runtimeVariant,
          cwd: analysisComponents.worker,
          env: workerEnvironment(analysisComponents, false),
          request: calibrationRequest,
          parseResult: (data): { calibration: Calibration; table_analysis: TableAnalysis } => calibrationResultSchema.parse(data),
          onProgress: (event) => emitProgress(
            window,
            taskId,
            event,
            'automatic',
            effectiveAnalysisMode,
            value.normalizeVariableFrameRate && sourceMetadata.variable_frame_rate ? 'normalized' : 'source',
          ),
        });
        calibrationChoice = {
          method: 'precalibrated',
          calibration: calibrationData.calibration,
          table_analysis: calibrationData.table_analysis,
        };
      }

      // The initial probe feeds the calibration UI/worker. Re-probe after automatic calibration
      // (or if the source file changed) so VFR detection and cache identity match the file entering processing.
      const currentStat = value.calibrationChoice.method === 'automatic' || !initialStat
        ? null
        : await stat(value.videoPath).catch(() => null);
      if (
        value.calibrationChoice.method === 'automatic'
        || !initialStat
        || !currentStat
        || initialStat.size !== currentStat.size
        || initialStat.mtimeMs !== currentStat.mtimeMs
      ) {
        sourceMetadata = await probeVideo(value.videoPath, controller.signal);
      }
      const chosenCalibration = 'calibration' in calibrationChoice ? calibrationChoice.calibration : undefined;
      if (chosenCalibration && (sourceMetadata.width !== chosenCalibration.video_width
        || sourceMetadata.height !== chosenCalibration.video_height)) {
        throw workerFailure('INVALID_CALIBRATION', 'The source dimensions changed during calibration.');
      }

      const canNormalize = Boolean(mediaComponents.ffmpeg)
        && mediaComponents.mediaEncoder !== 'unavailable';
      if (controller.cancelRequested || controller.signal.aborted) {
        throw new CfrNormalizationError('CFR_NORMALIZATION_CANCELLED', 'CFR normalization was cancelled.', true);
      }
      if (!sourceMetadata.variable_frame_rate) {
        processing = await prepareProcessingMedia(
          taskId,
          sourceMetadata,
          encoder ?? 'libx264',
          mediaComponents.ffmpeg ?? '',
          controller.signal,
          () => undefined,
        );
      } else if (!value.normalizeVariableFrameRate) {
        processing = retainOriginalVfrMedia(sourceMetadata);
      } else if (!canNormalize) {
        if (controller.cancelRequested || controller.signal.aborted) {
          throw new CfrNormalizationError('CFR_NORMALIZATION_CANCELLED', 'CFR normalization was cancelled.', true);
        }
        send(window, {
          type: 'progress',
          data: {
            taskId,
            kind: 'analysis',
            stage: 'video_normalization',
            percent: value.calibrationChoice.method === 'automatic' ? 5 : 0,
          },
        });
        processing = {
          metadata: sourceMetadata,
          mode: 'vfr_fallback',
          targetFpsRatio: safeTargetFrameRateRatio(sourceMetadata),
          encoder,
          warningCode: 'CFR_MEDIA_COMPONENT_MISSING',
          cachePath: null,
          cacheKey: null,
          cacheCreated: false,
        };
        send(window, {
          type: 'progress',
          data: {
            taskId,
            kind: 'analysis',
            stage: 'video_normalization',
            percent: value.calibrationChoice.method === 'automatic' ? 30 : 25,
          },
        });
      } else {
        try {
          send(window, {
            type: 'progress',
            data: {
              taskId,
              kind: 'analysis',
              stage: 'video_normalization',
              percent: value.calibrationChoice.method === 'automatic' ? 5 : 0,
            },
          });
          processing = await prepareProcessingMedia(
            taskId,
            sourceMetadata,
            encoder!,
            mediaComponents.ffmpeg!,
            controller.signal,
            (percent) => send(window, {
              type: 'progress',
              data: {
                taskId,
                kind: 'analysis',
                stage: 'video_normalization',
                percent: (value.calibrationChoice.method === 'automatic' ? 5 : 0) + percent * 0.25,
              },
            }),
          );
        } catch (error) {
          if (controller.cancelRequested || controller.signal.aborted
            || (error instanceof CfrNormalizationError && error.cancelled)) {
            throw new CfrNormalizationError('CFR_NORMALIZATION_CANCELLED', 'CFR normalization was cancelled.', true);
          }
          if (error instanceof CfrNormalizationError && error.code === 'INPUT_MOVED') throw error;
          const warningCode = error instanceof CfrNormalizationError ? error.code : 'CFR_TRANSCODE_FAILED';
          await logLine(taskId, 'WARN', `CFR normalization failed; continuing with source VFR: ${warningCode}`).catch(() => undefined);
          processing = {
            metadata: sourceMetadata,
            mode: 'vfr_fallback',
            targetFpsRatio: safeTargetFrameRateRatio(sourceMetadata),
            encoder,
            warningCode,
            cachePath: null,
            cacheKey: null,
            cacheCreated: false,
          };
          send(window, {
            type: 'progress',
            data: {
              taskId,
              kind: 'analysis',
              stage: 'video_normalization',
              percent: value.calibrationChoice.method === 'automatic' ? 30 : 25,
            },
          });
        }
      }
      if (!processing) throw workerFailure('CFR_PROCESSING_MEDIA_MISSING', 'Processing media was not prepared.');
      const processingMedia = processing;
      const request = fast ? analysisRequestSchema.parse({
        schema_version: 7,
        task_id: taskId,
        video_path: processingMedia.metadata.path,
        device: requestedDevice,
        video_metadata: {
          ...workerVideoMetadata(processingMedia.metadata),
          width: processingMedia.metadata.width,
          height: processingMedia.metadata.height,
          hdr: HDR_TRANSFERS.has(processingMedia.metadata.color_transfer ?? ''),
          video_duration_seconds:
            processingMedia.metadata.video_duration_seconds !== undefined
            && processingMedia.metadata.video_duration_seconds !== null
            && processingMedia.metadata.video_duration_seconds > 0
              ? processingMedia.metadata.video_duration_seconds
              : null,
        },
        analysis_mode: 'fast',
        rally_recognition: { method: 'mobilenet_v4' },
        sampling_fps: MOBILENET_V4_DUAL.analysis_fps,
      }) : analysisRequestSchema.parse({
        schema_version: ballModelProfile === 'tracknet_v1' ? 4 : 5,
        task_id: taskId,
        video_path: processingMedia.metadata.path,
        device: requestedDevice,
        video_metadata: workerVideoMetadata(processingMedia.metadata),
        calibration_choice: calibrationChoice,
        ball_model_profile: ballModelProfile,
        analysis: { mode: 'full', confidence_threshold: 0.30 },
        rally_recognition: { method: ballModelProfile === 'tracknet_v1' ? 'continuous_visibility' : 'hybrid_motion_bounce' },
      });
      const workerResult = await runWorker({
        taskId,
        executable: python,
        module: 'ttcut_worker.worker',
        runtimeVariant: analysisComponents.runtimeVariant,
        cwd: analysisComponents.worker,
        env: fast
          ? fastWorkerEnvironment(analysisComponents, { ffmpeg: mediaComponents.ffmpeg!, ffprobe: mediaComponents.ffprobe! })
          : workerEnvironment(
            analysisComponents,
            ballModelProfile === 'blurball_v1',
            ballModelProfile === 'tracknet_v1',
          ),
        request,
        // New fast tasks must be v6 (Step 1250 + C5); never accept v5, a mix or an unknown policy.
        parseResult: (data): AnalysisResultV1 => (fast ? currentFastAnalysisResultSchema : analysisResultSchema).parse(data),
        onProgress: (event) => emitProgress(
          window,
          taskId,
          event,
          value.calibrationChoice.method,
          effectiveAnalysisMode,
          processingMedia.mode === 'normalized_cfr' ? 'normalized' : 'source',
        ),
      });
      const data = (fast ? currentFastAnalysisResultSchema : analysisResultSchema).parse({
        ...workerResult,
        video: reconcileAnalysisVideoMetadata(workerResult.video, processingMedia.metadata),
        source_video: sourceMetadata,
        processing: {
          mode: processingMedia.mode,
          target_fps_ratio: processingMedia.targetFpsRatio,
          encoder: processingMedia.encoder,
          warning_code: processingMedia.warningCode,
        },
      });
      // Fast results are calibration-free; never attach a placeholder table.
      const calibration: Calibration | undefined = fast ? undefined : data.calibration ?? chosenCalibration;
      if (!fast && !calibration) throw workerFailure('ANALYSIS_CALIBRATION_MISSING', 'Worker did not return calibration.');
      if (controller.cancelRequested || controller.signal.aborted) {
        throw workerFailure('ANALYSIS_CANCELLED', 'Analysis was cancelled.', { cancelled: true });
      }
      let record: Awaited<ReturnType<ReturnType<typeof getHistoryStore>['upsert']>>;
      try {
        record = await getHistoryStore().upsert(
          data,
          calibration,
          value.historyVisibility === 'visible' || data.rallies.length === 0,
        );
      } catch (error) {
        throw workerFailure('ANALYSIS_SAVE_FAILED', error instanceof Error ? error.message : String(error));
      }
      historySaved = true;
      await logLine(taskId, 'INFO', `Analysis saved: ${JSON.stringify({
        decodedFrames: workerResult.video.frame_count,
        rallyCount: workerResult.rallies.length,
        calibration,
        model: fast ? 'mobilenet_v4' : ballModelProfile,
        fastModel: 'fast_model' in workerResult ? workerResult.fast_model : undefined,
        modelInput: workerResult.model_provenance?.main_input,
        analysisRoi: workerResult.model_provenance?.roi,
        trajectory: workerResult.model_provenance?.trajectory,
        processingMode: processingMedia.mode,
        recognition: 'rally_recognition' in workerResult ? workerResult.rally_recognition : 'bounce_events',
      })}`).catch(() => undefined);
      if (controller.cancelRequested || controller.signal.aborted) {
        throw workerFailure('ANALYSIS_CANCELLED', 'Analysis was cancelled.', { cancelled: true });
      }
      terminalEvent = { type: 'analysis-result', taskId, analysisId: record.id, ...(calibration ? { calibration } : {}), data };
    } catch (error) {
      const cancelled = controller.cancelRequested
        || (error instanceof CfrNormalizationError && error.cancelled)
        || (error instanceof Error && 'cancelled' in error && Boolean((error as WorkerFailure).cancelled));
      const code = cancelled ? 'ANALYSIS_CANCELLED'
        : error instanceof Error && 'code' in error ? String((error as WorkerFailure).code) : 'ANALYSIS_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      const logPath = error instanceof Error && 'logPath' in error ? String((error as WorkerFailure).logPath) : undefined;
      await logLine(taskId, 'ERROR', `Analysis failed: ${message}`).catch(() => undefined);
      terminalEvent = { type: 'error', taskId, code, message, ...(logPath ? { logPath } : {}) };
    } finally {
      if (!historySaved && processing?.cacheCreated && processing.cachePath) {
        const stillReferenced = await getHistoryStore().hasProcessingMediaReference(processing.cachePath).catch(() => true);
        if (!stillReferenced) {
          await removeProcessingCache({
            schema_version: 1,
            video: processing.metadata,
            source_video: sourceMetadata,
            processing: {
              mode: processing.mode,
              target_fps_ratio: processing.targetFpsRatio,
              encoder: processing.encoder,
              warning_code: processing.warningCode,
            },
            rallies: [],
          } as AnalysisResultV1).catch(() => undefined);
        }
      }
      endTrackedTask(taskId);
      if (terminalEvent) send(window, terminalEvent);
    }
  })();
  void logLine(taskId, 'INFO', `Analysis started for ${path.basename(sourceMetadata.path)}`);
  void logLine(taskId, 'INFO', `Analysis input: ${JSON.stringify({
    requestedDevice,
    pixelFormat: sourceMetadata.pixel_format,
    colorTransfer: sourceMetadata.color_transfer,
    colorPrimaries: sourceMetadata.color_primaries,
    codec: sourceMetadata.video_codec, width: sourceMetadata.width, height: sourceMetadata.height,
    fps: sourceMetadata.fps, frameCount: sourceMetadata.frame_count,
    variableFrameRate: sourceMetadata.variable_frame_rate,
    calibrationMethod: value.calibrationChoice.method, analysisMode: fast ? 'fast' : effectiveAnalysisMode,
    rallyRecognitionMethod: fast ? 'mobilenet_v4' : ballModelProfile === 'tracknet_v1' ? 'continuous_visibility' : 'hybrid_motion_bounce',
    ...(fast ? { samplingFps: MOBILENET_V4_DUAL.analysis_fps } : { confidenceThreshold: 0.30 }),
    normalizeVariableFrameRate: value.normalizeVariableFrameRate,
  })}`).catch(() => undefined);
  return taskId;
}
