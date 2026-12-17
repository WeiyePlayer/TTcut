import { z } from 'zod';
import { calibrationFromCorners, CORNERS_PROBLEM_MESSAGES, cornersInFrame, tableCornersInputSchema, type TableCornersInput } from '../../domain/calibration-input';
import { calibrationFrameTimes, INSPECT_WINDOWS, inspectClipRange, inspectFrameTimes } from '../../domain/evidence-windows';
import { CliError } from '../../shared/cli-protocol';
import type { Calibration, HistoryRecordV1, VideoMetadata } from '../../shared/contracts';
import { EvidenceBudgetExceeded, MAX_FRAMES_PER_REQUEST, type EvidenceStore } from './evidence';
import { resolveJobInputs } from './job-inputs';
import { jobView, type CliJobManager } from './jobs';
import type { CliHandlers } from './server';

export type EvidenceCommandDependencies = {
  store: EvidenceStore;
  manager: CliJobManager;
  probe(videoPath: string): Promise<VideoMetadata>;
  openAnalysis(analysisId: string): Promise<HistoryRecordV1>;
};

const videoPathSchema = z.string().min(1).max(4096);
const time = z.number().finite().min(0);
const framesArgsSchema = z.object({
  path: videoPathSchema,
  at: z.array(time).min(1).max(6).optional(),
  count: z.number().int().min(1).max(6).default(4),
}).strict();
const checkArgsSchema = z.object({
  path: videoPathSchema,
  corners: tableCornersInputSchema,
  /** A frame from `frames calibration`, to draw the outline on. */
  frame_path: z.string().min(1).max(4096).optional(),
}).strict();
const calibrateArgsSchema = z.object({
  job_id: z.string().regex(/^job_[a-z0-9-]+$/),
  item: z.number().int().positive(),
  corners: tableCornersInputSchema,
}).strict();
const inspectArgsSchema = z.object({
  analysis_id: z.string().uuid(),
  rally_id: z.string().min(1).max(128),
  window: z.enum(INSPECT_WINDOWS).default('end'),
  frames: z.number().int().min(1).max(MAX_FRAMES_PER_REQUEST).default(6),
  sheet: z.boolean().default(false),
  clip: z.boolean().default(false),
}).strict();

/** One supported video the agent named by absolute path, as `jobs plan` would accept it. */
async function videoAt(deps: EvidenceCommandDependencies, input: string): Promise<VideoMetadata> {
  const { files, rejected } = await resolveJobInputs([input], false);
  if (!files[0]) throw new CliError('invalid_arguments', `Cannot use ${input}: ${rejected[0]?.reason ?? 'not_found'}.`, { reason: rejected[0]?.reason ?? 'not_found' });
  try {
    return await deps.probe(files[0].path);
  } catch (error) {
    throw new CliError('invalid_arguments', `TTcut cannot read ${input} as a video.`, { reason: error instanceof Error ? error.message : 'unreadable' });
  }
}

function mediaFailure(error: unknown): never {
  if (error instanceof Error && error.message === 'MEDIA_COMPONENT_MISSING') {
    throw new CliError('capability_missing', 'The media component is not available. Run "ttcut doctor".');
  }
  throw error;
}

/** Corners scaled to the video and checked; an invalid outline is refused with the reason. */
function checkedCalibration(corners: TableCornersInput, video: VideoMetadata): Calibration {
  const { calibration, problem } = calibrationFromCorners(corners, video);
  if (!calibration) throw new CliError('invalid_arguments', CORNERS_PROBLEM_MESSAGES[problem!], { reason: problem });
  return calibration;
}

export function createEvidenceCommandHandlers(deps: EvidenceCommandDependencies): CliHandlers {
  return {
    /** Frames to mark the table on. */
    async 'frames.calibration'(args) {
      const request = framesArgsSchema.parse(args);
      const video = await videoAt(deps, request.path);
      const times = request.at ?? calibrationFrameTimes(video.duration_seconds, request.count);
      const directory = await deps.store.createSet('calibration');
      const frames = await deps.store.frames(video, times, directory).catch(mediaFailure);
      return {
        video: { path: video.path, width: video.width, height: video.height, duration_seconds: video.duration_seconds },
        frames,
        next: 'Mark the four outer corners of the table top on one frame, in that frame\'s pixels, then run "calibration check".',
        expires_in_hours: 24,
      };
    },

    /** Checks corners without changing anything, and draws them on the frame. */
    async 'calibration.check'(args) {
      const request = checkArgsSchema.parse(args);
      const video = await videoAt(deps, request.path);
      const { calibration, problem } = calibrationFromCorners(request.corners, video);
      let overlay: string | null = null;
      if (request.frame_path) {
        if (!deps.store.contains(request.frame_path)) throw new CliError('invalid_arguments', 'frame_path must be a frame TTcut gave out.');
        const directory = await deps.store.createSet('check');
        // Draw what was sent even when it fails the checks, so the mistake is visible.
        const scale = { width: request.corners.frame_width, height: request.corners.frame_height };
        const drawn = calibration ? cornersInFrame(calibration, scale) : request.corners.points;
        overlay = await deps.store.overlay(request.frame_path, drawn, directory).catch(mediaFailure);
      }
      return {
        valid: calibration !== null,
        problem,
        message: problem ? CORNERS_PROBLEM_MESSAGES[problem] : null,
        calibration,
        overlay_path: overlay,
        overlay_legend: overlay ? 'Green outline; corners numbered 1 top left, 2 top right, 3 bottom right, 4 bottom left.' : null,
      };
    },

    /** Gives a waiting job item its table corners; that video is analyzed again with them. */
    async 'jobs.calibrate'(args) {
      const request = calibrateArgsSchema.parse(args);
      const job = deps.manager.get(request.job_id);
      if (!job) throw new CliError('invalid_arguments', `No job ${request.job_id}.`);
      const item = job.items.find((candidate) => candidate.index === request.item);
      if (!item) throw new CliError('invalid_arguments', `Job ${job.id} has no item ${request.item}.`);
      if (!job.settings || job.settings.effective_settings.analysis_mode === 'fast') {
        throw new CliError('invalid_arguments', 'This job does not calibrate: fast analysis needs no table corners.');
      }
      if (!['needs_calibration', 'failed', 'interrupted', 'cancelled'].includes(item.status) || (item.status === 'failed' && item.error?.phase !== 'analysis')) {
        throw new CliError('conflict', `Item ${item.index} is ${item.status}; only an item waiting for corners or whose analysis failed takes new ones.`, { status: item.status });
      }
      const calibration = checkedCalibration(request.corners, await videoAt(deps, item.path));
      return jobView((await deps.manager.calibrate(job.id, item.index, calibration))!);
    },

    /** Frames, a contact sheet or a short clip of one rally, for judging it. */
    async 'rallies.inspect'(args) {
      const request = inspectArgsSchema.parse(args);
      let record: HistoryRecordV1;
      try {
        record = await deps.openAnalysis(request.analysis_id);
      } catch {
        throw new CliError('invalid_arguments', `Analysis ${request.analysis_id} is not in TTcut's history, or its video is gone.`);
      }
      const rally = record.analysis.rallies.find((candidate) => candidate.id === request.rally_id);
      if (!rally) throw new CliError('invalid_arguments', `Analysis ${request.analysis_id} has no rally ${request.rally_id}.`);
      let video: VideoMetadata;
      try {
        video = await deps.probe(record.analysis.video.path);
      } catch {
        throw new CliError('invalid_arguments', 'The analyzed video cannot be read any more.');
      }
      const duration = video.duration_seconds;
      const directory = await deps.store.createSet('rally');
      const frames = await deps.store.frames(video, inspectFrameTimes(rally, request.window, request.frames, duration), directory).catch(mediaFailure);
      const sheet = request.sheet && frames.length > 1 ? await deps.store.sheet(frames, directory).catch(mediaFailure) : null;
      let clip = null;
      if (request.clip) {
        const range = inspectClipRange(rally, request.window, duration);
        try {
          clip = await deps.store.clip(video, range.start, range.end, directory);
        } catch (error) {
          if (error instanceof EvidenceBudgetExceeded) {
            throw new CliError('conflict', `This video's clip allowance is used up for today (${error.remainingSeconds}s left). Use frames instead.`, { reason: 'evidence_budget', remaining_seconds: error.remainingSeconds });
          }
          mediaFailure(error);
        }
      }
      return {
        analysis_id: request.analysis_id,
        rally: { rally_id: rally.id, index: rally.index, start_seconds: rally.start_time_seconds, end_seconds: rally.end_time_seconds },
        window: request.window,
        frames,
        sheet,
        clip,
        expires_in_hours: 24,
      };
    },

    async 'evidence.clear'() {
      return { removed_sets: await deps.store.clear() };
    },
  };
}
