/**
 * Which phone videos a CLI scan offers: those shot on the asked day, in
 * local time, fixed when the request was made. A file without a capture time
 * is never placed on a day by its modification time; it is listed as
 * uncertain for the user or agent to decide.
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

export type PhoneScanVideo = {
  storage: string;
  folder: string;
  name: string;
  size: number;
  capturedAtMs: number | null;
  modifiedAtMs: number | null;
};

export type PhoneScanClass =
  | { kind: 'matched' }
  | { kind: 'uncertain'; reason: 'only_modified_time' | 'no_time' }
  | { kind: 'excluded'; reason: 'ttcut_output' | 'temporary' | 'other_day' };

export function classifyPhoneVideo(video: PhoneScanVideo, day: PhoneDay): PhoneScanClass {
  if (isTTcutPhoneFolder(video.folder)) return { kind: 'excluded', reason: 'ttcut_output' };
  if (isTemporaryPhoneFile(video.name)) return { kind: 'excluded', reason: 'temporary' };
  if (video.capturedAtMs !== null) {
    return video.capturedAtMs >= day.from.getTime() && video.capturedAtMs < day.to.getTime() ? { kind: 'matched' } : { kind: 'excluded', reason: 'other_day' };
  }
  if (video.modifiedAtMs === null) return { kind: 'uncertain', reason: 'no_time' };
  // A file copied or edited that day may have been shot on another: only a hint.
  return video.modifiedAtMs >= day.from.getTime() && video.modifiedAtMs < day.to.getTime()
    ? { kind: 'uncertain', reason: 'only_modified_time' }
    : { kind: 'excluded', reason: 'other_day' };
}
