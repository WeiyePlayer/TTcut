/**
 * Which phone videos a CLI scan offers: those shot on the asked day, in
 * local time, fixed when the request was made. The phone's capture time
 * decides; without one, a date the camera wrote into the file name
 * (VID_20261214_101500.mp4) does. A file with neither is never placed on a
 * day by its modification time; it is listed as uncertain for the user or
 * agent to decide.
 */

export type PhoneDay = { date: string; from: Date; to: Date; time_zone: string };

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function localDate(value: Date): string {
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** The half-open local day [from, to) for `today`, `yesterday` or a YYYY-MM-DD date. Null for an impossible date. */
export function phoneDay(day: string, now: Date, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): PhoneDay | null {
  let year: number; let month: number; let date: number;
  if (day === 'today' || day === 'yesterday') {
    year = now.getFullYear();
    month = now.getMonth();
    date = now.getDate() - (day === 'yesterday' ? 1 : 0);
  } else {
    const match = DATE_PATTERN.exec(day);
    if (!match) return null;
    year = Number(match[1]);
    month = Number(match[2]) - 1;
    date = Number(match[3]);
  }
  const from = new Date(year, month, date);
  if (day !== 'today' && day !== 'yesterday' && localDate(from) !== day) return null;
  const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
  return { date: localDate(from), from, to, time_zone: timeZone };
}

/** TTcut's own send-back folder: its videos are outputs, not new footage. */
export function isTTcutPhoneFolder(folder: string): boolean {
  return /^Movies\/TTcut(\/|$)/i.test(folder);
}

/** Hidden, pending or temporary files some camera and transfer apps leave behind. */
export function isTemporaryPhoneFile(name: string): boolean {
  return name.startsWith('.') || /\.(tmp|part|partial|pending)$/i.test(name) || /^\.?pending-/i.test(name);
}

// A camera date, optionally followed by a time: VID_20261214_101500, 20261214_101500,
// VID20261214101500, PXL_20261214_101500123, Screenrecorder-2026-12-14-10-15-00.
const NAME_TIME_PATTERN = /(?<!\d)(20\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[-_ T.]?([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d)\d{0,3})?(?!\d)/;

/**
 * When a file name says the video was shot, in ms. Local time, except Pixel
 * names (PXL_), which carry UTC. A date without a time gives local midnight.
 */
export function fileNameTime(name: string): number | null {
  const match = NAME_TIME_PATTERN.exec(name);
  if (!match) return null;
  const [year, month, date, hour = '0', minute = '0', second = '0'] = match.slice(1);
  const parts = [Number(year), Number(month) - 1, Number(date), Number(hour), Number(minute), Number(second)] as const;
  const utc = /^PXL_/i.test(name) && match[4] !== undefined;
  const at = utc ? new Date(Date.UTC(...parts)) : new Date(...parts);
  // Reject 20260231 and the like, which Date silently rolls over.
  const check = utc ? at.getUTCDate() : at.getDate();
  return check === parts[2] ? at.getTime() : null;
}

export type PhoneScanVideo = {
  storage: string;
  folder: string;
  name: string;
  size: number;
  capturedAtMs: number | null;
  modifiedAtMs: number | null;
};

export type PhoneScanClass =
  | { kind: 'matched'; atMs: number; source: 'capture_time' | 'file_name' }
  | { kind: 'uncertain'; reason: 'only_modified_time' | 'no_time' }
  | { kind: 'excluded'; reason: 'ttcut_output' | 'temporary' | 'other_day' };

export function classifyPhoneVideo(video: PhoneScanVideo, day: PhoneDay): PhoneScanClass {
  if (isTTcutPhoneFolder(video.folder)) return { kind: 'excluded', reason: 'ttcut_output' };
  if (isTemporaryPhoneFile(video.name)) return { kind: 'excluded', reason: 'temporary' };
  const inDay = (ms: number) => ms >= day.from.getTime() && ms < day.to.getTime();
  if (video.capturedAtMs !== null) {
    return inDay(video.capturedAtMs) ? { kind: 'matched', atMs: video.capturedAtMs, source: 'capture_time' } : { kind: 'excluded', reason: 'other_day' };
  }
  const named = fileNameTime(video.name);
  if (named !== null) {
    return inDay(named) ? { kind: 'matched', atMs: named, source: 'file_name' } : { kind: 'excluded', reason: 'other_day' };
  }
  if (video.modifiedAtMs === null) return { kind: 'uncertain', reason: 'no_time' };
  // A file copied or edited that day may have been shot on another: only a hint.
  return video.modifiedAtMs >= day.from.getTime() && video.modifiedAtMs < day.to.getTime()
    ? { kind: 'uncertain', reason: 'only_modified_time' }
    : { kind: 'excluded', reason: 'other_day' };
}
