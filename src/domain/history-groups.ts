import type { HistorySummaryV1 } from '../shared/contracts';

export type HistoryGroup = {
  key: string;
  /** The version the card represents: the most recently active draft, else the newest version. */
  primary: HistorySummaryV1;
  /** Every version of the source, most recently active first. */
  versions: HistorySummaryV1[];
};

/** Latest of analysis, draft edit and export time; ISO strings compare chronologically. */
export function historyActivityTime(entry: HistorySummaryV1): string {
  return [entry.analyzed_at, entry.draft_saved_at ?? '', entry.exported_at ?? '']
    .reduce((latest, value) => (value > latest ? value : latest), '');
}

/**
 * Groups history versions by source fingerprint. Entries from a Main process
 * without source keys stay ungrouped. Ties keep the order Main returned.
 */
export function groupHistoryEntries(entries: HistorySummaryV1[]): HistoryGroup[] {
  const groups = new Map<string, HistorySummaryV1[]>();
  for (const entry of entries) {
    const key = entry.source_key ?? `id:${entry.id}`;
    const versions = groups.get(key);
    if (versions) versions.push(entry);
    else groups.set(key, [entry]);
  }
  const byActivity = (left: HistorySummaryV1, right: HistorySummaryV1) =>
    historyActivityTime(right).localeCompare(historyActivityTime(left));
  return [...groups.entries()]
    .map(([key, versions]) => {
      const sorted = [...versions].sort(byActivity);
      return { key, primary: sorted.find((entry) => entry.has_draft) ?? sorted[0]!, versions: sorted };
    })
    .sort((left, right) => byActivity(left.versions[0]!, right.versions[0]!));
}
