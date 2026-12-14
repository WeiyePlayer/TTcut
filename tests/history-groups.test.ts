import { describe, expect, it } from 'vitest';
import { groupHistoryEntries, historyActivityTime } from '../src/domain/history-groups';
import type { HistorySummaryV1 } from '../src/shared/contracts';

function entry(id: string, values: Partial<HistorySummaryV1> = {}): HistorySummaryV1 {
  return {
    schema_version: 1, id, analyzed_at: '2026-12-01T10:00:00.000Z', video_name: `${id}.mp4`, rally_count: 3,
    duration_seconds: 60, cover_url: null, source_status: 'available', completion_kind: 'analysis', output_path: null,
    ...values,
  };
}

describe('history groups', () => {
  it('uses the latest of analysis, draft and export time as activity', () => {
    expect(historyActivityTime(entry('a'))).toBe('2026-12-01T10:00:00.000Z');
    expect(historyActivityTime(entry('a', { draft_saved_at: '2026-12-03T00:00:00.000Z', exported_at: '2026-12-02T00:00:00.000Z' })))
      .toBe('2026-12-03T00:00:00.000Z');
    expect(historyActivityTime(entry('a', { draft_saved_at: null, exported_at: null }))).toBe('2026-12-01T10:00:00.000Z');
  });

  it('groups versions of one source and prefers the most recently edited draft as the card', () => {
    const latestAnalysis = entry('latest', { source_key: 'match', analyzed_at: '2026-12-14T09:10:00.000Z', rally_count: 82 });
    const refined = entry('refined', { source_key: 'match', analyzed_at: '2026-12-12T08:00:00.000Z',
      has_draft: true, draft_saved_at: '2026-12-13T21:36:00.000Z' });
    const olderDraft = entry('older', { source_key: 'match', analyzed_at: '2026-12-10T08:00:00.000Z', has_draft: true });
    const other = entry('other', { source_key: 'other', analyzed_at: '2026-12-11T08:00:00.000Z' });

    const groups = groupHistoryEntries([latestAnalysis, other, refined, olderDraft]);

    expect(groups.map((group) => group.key)).toEqual(['match', 'other']);
    expect(groups[0]!.primary.id).toBe('refined');
    expect(groups[0]!.versions.map((version) => version.id)).toEqual(['latest', 'refined', 'older']);
    expect(groups[1]!.primary.id).toBe('other');
  });

  it('falls back to the newest version without drafts and orders groups by recent activity', () => {
    const exportedLater = entry('exported', { source_key: 'a', analyzed_at: '2026-12-01T00:00:00.000Z', exported_at: '2026-12-20T00:00:00.000Z' });
    const newer = entry('newer', { source_key: 'b', analyzed_at: '2026-12-10T00:00:00.000Z' });
    const groups = groupHistoryEntries([newer, exportedLater]);
    expect(groups.map((group) => group.primary.id)).toEqual(['exported', 'newer']);
  });

  it('keeps entries without a source key as separate cards in their original order', () => {
    const groups = groupHistoryEntries([entry('first'), entry('second')]);
    expect(groups.map((group) => group.primary.id)).toEqual(['first', 'second']);
    expect(groups.every((group) => group.versions.length === 1)).toBe(true);
  });
});
