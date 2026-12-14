import { MOBILENET_SMALL, smallPlayDuration, type MobilenetSmallRally, type Rally } from '../shared/contracts';

/** Fast-mode clip policy. Recognition already includes the serve, so the
 * standard-mode pre/post-roll settings and gap merging never apply here. */
export const SMALL_MIN_PLAY_SECONDS = MOBILENET_SMALL.min_play_seconds;
export const SMALL_SERVE_LEAD_SECONDS = 0.6;
export const SMALL_POST_ROLL_SECONDS = 0.2;
const EPSILON = 1e-9;

export function isSmallRally(rally: Rally): rally is MobilenetSmallRally {
  return 'phases' in rally;
}

export { smallPlayDuration };

export function keepsSmallRally(rally: MobilenetSmallRally): boolean {
  return smallPlayDuration(rally) + EPSILON >= SMALL_MIN_PLAY_SECONDS;
}

/** Keep the last 0.6 s of a long serve preparation, or 0.6 s before a short one. */
export function smallClipStart(rally: MobilenetSmallRally): number {
  if (rally.default_clip_start_time_seconds !== undefined) return Math.max(0, rally.default_clip_start_time_seconds);
  const firstPlay = rally.phases.find((phase) => phase.label === 'play');
  const serve = rally.phases.find((phase) => phase.label === 'serve'
    && (!firstPlay || phase.end_sec <= firstPlay.start_sec));
  const start = serve && serve.end_sec - serve.start_sec + EPSILON >= SMALL_SERVE_LEAD_SECONDS
    ? serve.end_sec - SMALL_SERVE_LEAD_SECONDS
    : rally.start_time_seconds - SMALL_SERVE_LEAD_SECONDS;
  return Math.max(0, start);
}

export function smallClipEnd(rally: MobilenetSmallRally, videoDuration: number): number {
  return Math.min(videoDuration, rally.end_time_seconds + SMALL_POST_ROLL_SECONDS);
}
