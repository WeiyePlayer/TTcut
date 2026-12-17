import { z } from 'zod';
import type { Calibration } from '../shared/contracts';
import { normalizeCalibrationPoints, validateCalibration, type CalibrationIssue, type CalibrationPoint } from './calibration';

const coordinate = z.number().finite();

/**
 * Four table corners an agent picked on a frame TTcut gave it, in that frame's
 * pixels and in any order. The frame size says how to scale them back to the
 * video, so a downscaled frame never puts the corners in the wrong place.
 */
export const tableCornersInputSchema = z.object({
  schema_version: z.literal(1),
  frame_width: z.number().int().positive().max(16_384),
  frame_height: z.number().int().positive().max(16_384),
  points: z.array(z.tuple([coordinate, coordinate])).length(4),
}).strict();
export type TableCornersInput = z.infer<typeof tableCornersInputSchema>;

export type CornersProblem = CalibrationIssue | 'frame_mismatch';

/**
 * Scales the corners to the displayed video size, orders them as the desktop
 * does and runs the desktop's geometry checks. A frame whose shape differs
 * from the video's (another video, or a cropped frame) is refused rather than
 * stretched.
 */
export function calibrationFromCorners(
  input: TableCornersInput,
  video: { width: number; height: number },
): { calibration: Calibration | null; problem: CornersProblem | null } {
  const frameAspect = input.frame_width / input.frame_height;
  const videoAspect = video.width / video.height;
  // Scaling to even sizes moves the aspect ratio by a pixel or two at most.
  if (Math.abs(frameAspect - videoAspect) / videoAspect > 0.02) return { calibration: null, problem: 'frame_mismatch' };
  const scaleX = video.width / input.frame_width;
  const scaleY = video.height / input.frame_height;
  const points = input.points.map(([x, y]) => [
    Math.min(video.width - 1, Math.max(0, Math.round(x * scaleX * 100) / 100)),
    Math.min(video.height - 1, Math.max(0, Math.round(y * scaleY * 100) / 100)),
  ] as CalibrationPoint);
  // Corners outside the frame are an error, not something to clamp quietly.
  if (input.points.some(([x, y]) => x < 0 || y < 0 || x > input.frame_width || y > input.frame_height)) {
    return { calibration: null, problem: 'out_of_bounds' };
  }
  const calibration: Calibration = { video_width: video.width, video_height: video.height, points: normalizeCalibrationPoints(points) };
  const problem = validateCalibration(calibration);
  return { calibration: problem ? null : calibration, problem };
}

/** The corners of a calibration in a frame of the given size, for drawing a check overlay. */
export function cornersInFrame(calibration: Calibration, frame: { width: number; height: number }): CalibrationPoint[] {
  const scaleX = frame.width / calibration.video_width;
  const scaleY = frame.height / calibration.video_height;
  const { top_left, top_right, bottom_right, bottom_left } = calibration.points;
  return [top_left, top_right, bottom_right, bottom_left].map(([x, y]) => [x * scaleX, y * scaleY] as CalibrationPoint);
}

export const CORNERS_PROBLEM_MESSAGES: Record<CornersProblem, string> = {
  frame_mismatch: 'frame_width and frame_height do not match this video\'s shape. Use the size TTcut reported with the frame.',
  out_of_bounds: 'A corner is outside the frame.',
  overlap: 'Two corners are on top of each other.',
  not_convex: 'The four corners do not form a convex table outline. Mark the four outer corners of the table top.',
  area_too_small: 'The table outline is too small. Mark the four outer corners of the table top, not a part of it.',
};
