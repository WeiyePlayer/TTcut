/** Where in a rally to look. `end` shows how the point was won, `start` the serve, `full` the whole rally. */
export const INSPECT_WINDOWS = ['end', 'start', 'full'] as const;
export type InspectWindow = typeof INSPECT_WINDOWS[number];

type Range = { start_time_seconds: number; end_time_seconds: number };

const round = (value: number) => Math.round(value * 1000) / 1000;

/** The time span a window covers, inside the video. */
export function inspectRange(rally: Range, window: InspectWindow, durationSeconds: number): { start: number; end: number } {
  const { start_time_seconds: start, end_time_seconds: end } = rally;
  const range = window === 'end' ? { start: Math.max(start, end - 1.5), end: end + 0.5 }
    : window === 'start' ? { start: start - 0.3, end: Math.min(end, start + 1.2) }
    : { start, end };
  return { start: round(Math.max(0, range.start)), end: round(Math.min(durationSeconds, range.end)) };
}

/** `count` evenly spaced times across the window, both ends included. */
export function inspectFrameTimes(rally: Range, window: InspectWindow, count: number, durationSeconds: number): number[] {
  const { start, end } = inspectRange(rally, window, durationSeconds);
  if (count <= 1) return [round((start + end) / 2)];
  return Array.from({ length: count }, (_, index) => round(start + (end - start) * index / (count - 1)));
}

/** At most four seconds with sound: the end of the rally, its serve, or its first seconds. */
export function inspectClipRange(rally: Range, window: InspectWindow, durationSeconds: number): { start: number; end: number } {
  const { start_time_seconds: start, end_time_seconds: end } = rally;
  const range = window === 'end' ? { start: Math.max(start - 0.5, end - 3), end: end + 1 }
    : window === 'start' ? { start: start - 0.5, end: start + 3.5 }
    : { start, end: Math.min(end, start + 4) };
  return { start: round(Math.max(0, range.start)), end: round(Math.min(durationSeconds, range.end)) };
}

/** Frames spread over the video for marking the table, away from the very start and end. */
export function calibrationFrameTimes(durationSeconds: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => round(durationSeconds * (0.1 + 0.8 * (count === 1 ? 0.5 : index / (count - 1)))));
}
