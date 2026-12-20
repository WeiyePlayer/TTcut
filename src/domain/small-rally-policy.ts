import {
  MOBILENET_SMALL,
  MOBILENET_V4,
  MOBILENET_V4_DUAL,
  smallPlayDuration,
  type FastRally,
  type MobilenetSmallRally,
  type MobilenetV4Rally,
  type Rally,
  type RallyRecognitionMethod,
} from '../shared/contracts';

/** Legacy MobileNetV3-Small fast-mode clip policy (retained strictly for v4 history). */
export const SMALL_MIN_PLAY_SECONDS = MOBILENET_SMALL.min_play_seconds;
export const SMALL_SERVE_LEAD_SECONDS = 0.6;
export const SMALL_POST_ROLL_SECONDS = 0.2;

/** MobileNetV4 Balanced Viterbi + C3 v2 clip policy constants. */
export const C3_KEEP_SERVE_ONLY = MOBILENET_V4.keep_serve_only;
export const C3_SPLIT_MERGE_MAX_GAP_SECONDS = MOBILENET_V4.split_merge_max_gap_seconds;
export const C3_MIN_PLAY_WITH_SERVE_SECONDS = MOBILENET_V4.min_play_with_serve_seconds;
export const C3_MIN_PLAY_WITHOUT_SERVE_SECONDS = MOBILENET_V4.min_play_without_serve_seconds;
export const C3_MAX_SERVE_LEAD_SECONDS = MOBILENET_V4.max_serve_lead_seconds;
export const C3_FALLBACK_LEAD_SECONDS = MOBILENET_V4.fallback_lead_seconds;
export const C3_POST_ROLL_SECONDS = MOBILENET_V4.post_roll_seconds;
export const C3_MERGE_TOLERANCE_SECONDS = MOBILENET_V4.merge_tolerance_seconds;

/** MobileNetV4 dual Step 1250 + C5 (result schema 6): only the serve lead differs from C3. */
export const C5_MAX_SERVE_LEAD_SECONDS = MOBILENET_V4_DUAL.max_serve_lead_seconds;

/**
 * v6 clips end this long after the rally before the post-roll tier applies. The saved
 * ``default_clip_end_time_seconds`` keeps the model policy's 0.2 s so existing records still
 * validate; the cut boundary is derived from the rally end instead.
 */
export const C5_CLIP_END_PAD_SECONDS = 0.5;

/**
 * Fast-mode (v6) roll tiers. The stored pre/post-roll seconds are shared with standard mode;
 * fast mode maps each stored value to a delta on the C5 default boundary (positive = earlier
 * start / later end). Unknown values fall back to the medium tier.
 */
export const FAST_PRE_ROLL_DELTAS: ReadonlyMap<number, number> = new Map([[1.5, -0.2], [2.5, 0.3], [5, 1.1]]);
export const FAST_POST_ROLL_DELTAS: ReadonlyMap<number, number> = new Map([[0.5, 0], [1, 0.3], [2, 0.8], [4, 1.3]]);

const warnedRollValues = new Set<string>();
function rollDelta(table: ReadonlyMap<number, number>, value: number, kind: 'pre' | 'post'): number {
  const delta = table.get(value);
  if (delta !== undefined) return delta;
  const key = `${kind}:${value}`;
  if (!warnedRollValues.has(key)) {
    warnedRollValues.add(key);
    console.warn(`Unknown ${kind}-roll value ${value}; fast mode uses the medium tier.`);
  }
  return kind === 'pre' ? FAST_PRE_ROLL_DELTAS.get(2.5)! : FAST_POST_ROLL_DELTAS.get(2)!;
}

export function fastPreRollDelta(preRollSeconds: number): number {
  return rollDelta(FAST_PRE_ROLL_DELTAS, preRollSeconds, 'pre');
}

export function fastPostRollDelta(postRollSeconds: number): number {
  return rollDelta(FAST_POST_ROLL_DELTAS, postRollSeconds, 'post');
}

/**
 * v6 start with the pre-roll tier: ``clamp(a - delta, 0, U)`` where ``U`` is the first play start
 * for serve-and-play and the rally start otherwise, so a later start never cuts into the rally.
 */
export function rolledFastClipStart(rally: MobilenetV4Rally, defaultStart: number, preRollSeconds: number): number {
  const firstPlay = rally.kind === 'serve_and_play' ? rally.phases.find((phase) => phase.label === 'play') : undefined;
  const upper = firstPlay ? firstPlay.start_sec : rally.start_time_seconds;
  if (defaultStart > upper) return defaultStart;
  return Math.min(upper, Math.max(0, defaultStart - fastPreRollDelta(preRollSeconds)));
}

/** v6 default end: ``C5_CLIP_END_PAD_SECONDS`` after the (group) rally end, bounded by the source. */
export function c5ClipEnd(groupEnd: number, videoDuration: number): number {
  return Math.min(videoDuration, Math.min(videoDuration, groupEnd) + C5_CLIP_END_PAD_SECONDS);
}

/** v6 end with the post-roll tier, bounded by the source; callers keep it a frame after the start. */
export function rolledFastClipEnd(defaultEnd: number, postRollSeconds: number, videoDuration: number): number {
  return Math.min(videoDuration, Math.max(0, defaultEnd + fastPostRollDelta(postRollSeconds)));
}

const EPSILON = 1e-9;

export function isSmallRally(rally: Rally): rally is FastRally {
  return 'phases' in rally;
}

export function isMobilenetV4Rally(rally: Rally): rally is MobilenetV4Rally {
  return 'phases' in rally && 'default_clip_end_time_seconds' in rally;
}

export { smallPlayDuration };

export function keepsSmallRally(rally: MobilenetSmallRally): boolean {
  return smallPlayDuration(rally) + EPSILON >= SMALL_MIN_PLAY_SECONDS;
}

export function keepsC3Rally(
  rally: Pick<FastRally, 'kind' | 'phases' | 'start_time_seconds' | 'end_time_seconds'>,
  videoDuration?: number,
): boolean {
  const start = Math.max(0, rally.start_time_seconds);
  const end = videoDuration !== undefined ? Math.min(videoDuration, rally.end_time_seconds) : rally.end_time_seconds;
  if (end <= start) return false;
  if (rally.kind === 'serve_only') return C3_KEEP_SERVE_ONLY;
  const playSeconds = smallPlayDuration({
    phases: rally.phases,
    start_time_seconds: start,
    end_time_seconds: end,
  });
  if (rally.kind === 'serve_and_play') return playSeconds + EPSILON >= C3_MIN_PLAY_WITH_SERVE_SECONDS;
  if (rally.kind === 'play_only') return playSeconds + EPSILON >= C3_MIN_PLAY_WITHOUT_SERVE_SECONDS;
  return false;
}

/** Legacy MobileNetV3-Small start: keep the last 0.6 s of a long serve, or 0.6 s before a short one. */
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

export function smallClipEnd(rally: Pick<FastRally, 'end_time_seconds'>, videoDuration: number): number {
  return Math.min(videoDuration, rally.end_time_seconds + SMALL_POST_ROLL_SECONDS);
}

/** C3 clip start: uses saved default boundary if present, else computes the exact C3 lead rule. */
export function c3ClipStart(rally: FastRally, videoDuration?: number): number {
  if (isMobilenetV4Rally(rally)) return Math.max(0, rally.default_clip_start_time_seconds);
  const start = Math.max(0, rally.start_time_seconds);
  const end = videoDuration !== undefined ? Math.min(videoDuration, rally.end_time_seconds) : rally.end_time_seconds;
  if (rally.kind === 'serve_only') {
    return Math.max(start, end - C3_MAX_SERVE_LEAD_SECONDS);
  }
  if (rally.kind === 'serve_and_play') {
    const firstPlay = rally.phases.find((phase) => phase.label === 'play');
    if (!firstPlay) return start;
    return Math.max(start, firstPlay.start_sec - C3_MAX_SERVE_LEAD_SECONDS);
  }
  return Math.max(0, start - C3_FALLBACK_LEAD_SECONDS);
}

/** C3 clip end: uses saved default boundary if present, never applies post-roll twice. */
export function c3ClipEnd(rally: FastRally, videoDuration: number): number {
  if (isMobilenetV4Rally(rally)) {
    return Math.min(videoDuration, rally.default_clip_end_time_seconds);
  }
  const end = Math.min(videoDuration, rally.end_time_seconds);
  return Math.min(videoDuration, end + C3_POST_ROLL_SECONDS);
}

export function fastClipStart(rally: FastRally, method: RallyRecognitionMethod, videoDuration?: number): number {
  return method === 'mobilenet_v4' ? c3ClipStart(rally, videoDuration) : smallClipStart(rally);
}

export function fastClipEnd(rally: FastRally, groupEnd: number, videoDuration: number, method: RallyRecognitionMethod): number {
  if (method === 'mobilenet_v4') {
    if (isMobilenetV4Rally(rally) && Math.abs(groupEnd - rally.end_time_seconds) <= EPSILON) {
      return Math.min(videoDuration, rally.default_clip_end_time_seconds);
    }
    return Math.min(videoDuration, Math.min(videoDuration, groupEnd) + C3_POST_ROLL_SECONDS);
  }
  return smallClipEnd({ end_time_seconds: groupEnd }, videoDuration);
}
