/**
 * One progress bar for "export on the computer, then save to the phone". The split is a display
 * weight, not a time estimate: the computer export fills 0–80 %, the phone transfer 80–99 %, and
 * 100 % is reached only once every video on the phone was verified.
 */

export const COMPUTER_EXPORT_SHARE = 80;
const PHONE_SHARE = 100 - COMPUTER_EXPORT_SHARE;

type SendItemProgress = { size: number; bytesDone: number; status: string };

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/** Share of the bar for a computer export at `exportPercent` (0–100). */
export function exportStagePercent(exportPercent: number): number {
  return Math.floor((clampPercent(exportPercent) * COMPUTER_EXPORT_SHARE) / 100);
}

/** Bytes counted as done for the transfer: saved items count in full. */
export function phoneBytes(items: readonly SendItemProgress[]): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const item of items) {
    const size = Math.max(0, item.size);
    total += size;
    done += item.status === 'saved' ? size : Math.min(size, Math.max(0, item.bytesDone));
  }
  return { done, total };
}

/**
 * The bar during the phone transfer. Rounded down and capped at 99 % until every item is saved, so
 * it never shows done early; null when no reliable total size is known.
 */
export function phoneStagePercent(items: readonly SendItemProgress[]): number | null {
  if (items.length && items.every((item) => item.status === 'saved')) return 100;
  const { done, total } = phoneBytes(items);
  if (!(total > 0)) return null;
  return Math.min(99, COMPUTER_EXPORT_SHARE + Math.floor((PHONE_SHARE * done) / total));
}
