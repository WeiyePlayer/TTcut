import { z } from 'zod';
import {
  HIGHLIGHT_VALUES,
  hasBounceCounts,
  rallyRecognitionMethod,
  usesDurationHighlights,
  type AnalysisResultV1,
  type CutSelectionV1,
  type DurationHighlightTier,
  type Rally,
} from '../shared/contracts';
import { jobSettingsRequestSchema, type EffectiveHighlight, type EffectiveJobSettings } from './job-settings';
import type { ExportPlan } from '../shared/export-plan';
import { buildCutGroups, createCutGroups, exportExclusions, selectRallies, SelectionError, usesFastRollTiers } from './segments';

export const CLI_JOB_MAX_INPUTS = 500;

export const cliJobRequestSchema = z.object({
  /** Files or folders as the user named them; folders are read one level deep unless recursive. */
  inputs: z.array(z.string().min(1).max(4096)).min(1).max(CLI_JOB_MAX_INPUTS),
  recursive: z.boolean().default(false),
  /** Omitted: highlights when a highlight condition is given, otherwise every rally, like the desktop batch page. */
  select: z.enum(['all', 'highlights', 'analyze_only']).optional(),
  /** separate: one video per source. merged: one video for the whole job. */
  output: z.enum(['separate', 'merged']).default('separate'),
  settings: jobSettingsRequestSchema.default({}),
}).strict().superRefine((request, context) => {
  if (request.settings.highlight && request.select && request.select !== 'highlights') {
    context.addIssue({ code: 'custom', path: ['select'], message: 'A highlight condition needs select=highlights.' });
  }
  if (request.select === 'analyze_only' && request.output === 'merged') {
    context.addIssue({ code: 'custom', path: ['output'], message: 'analyze_only produces no video to merge.' });
  }
});
export type CliJobRequest = z.infer<typeof cliJobRequestSchema>;
export type CliJobSelect = NonNullable<CliJobRequest['select']>;

export function effectiveSelect(request: CliJobRequest): CliJobSelect {
  return request.select ?? (request.settings.highlight ? 'highlights' : 'all');
}

/** The desktop page labels, so CLI outputs sort next to desktop ones. */
const TIER_LABELS: Record<DurationHighlightTier, string> = { short_rally: '短回合', rally: '相持', long_rally: '长相持' };

function isTierThreshold(value: number): value is typeof HIGHLIGHT_VALUES[number] {
  return (HIGHLIGHT_VALUES as readonly number[]).includes(value);
}

export type MergeSource = { index: number; analysis_id: string; analyzed_at: string; analysis: AnalysisResultV1; selection: CutSelectionV1 };

/**
 * One merged video as an export plan: each source's groups in time order,
 * sources in job order, named like the desktop's merged export. Desktop
 * selections expand exactly as the batch export expands them; other bounce
 * counts use the custom segments chosen for the item. Null when nothing matched.
 */
export function mergedExportPlan(sources: readonly MergeSource[], label = '合并集锦'): ExportPlan | null {
  const plan: ExportPlan = { schema_version: 1, sources: [], segments: [], outputs: [] };
  for (const source of sources) {
    let groups: Array<{ start: number; end: number; rallyId: string | null }>;
    if (source.selection.mode === 'custom') {
      groups = source.selection.segments.map((segment) => ({ start: segment.start_time_seconds, end: segment.end_time_seconds, rallyId: 'rally_id' in segment ? segment.rally_id : null }));
    } else {
      try {
        groups = createCutGroups(source.analysis, source.selection).map((group) => ({ start: group.start, end: group.end, rallyId: group.rallyIds[0] ?? null }));
      } catch (error) {
        if (!(error instanceof SelectionError) || !['NO_RALLIES', 'NO_HIGHLIGHTS'].includes(error.code)) throw error;
        groups = [];
      }
    }
    groups = groups.filter((group) => group.end > group.start).sort((left, right) => left.start - right.start);
    if (groups.length === 0) continue;
    const key = `item-${source.index}`;
    plan.sources.push({ source_key: key, analysis_id: source.analysis_id, analyzed_at: source.analyzed_at, draft_revision: null });
    for (const [position, group] of groups.entries()) {
      plan.segments.push({ segment_id: `${key}-${position + 1}`, source_key: key, rally_id: group.rallyId, start_seconds: group.start, end_seconds: group.end });
    }
  }
  if (plan.segments.length === 0) return null;
  plan.outputs.push({ output_id: 'merged', segment_ids: plan.segments.map((segment) => segment.segment_id), label });
  return plan;
}

export type ItemSelection =
  | { kind: 'export'; selection: CutSelectionV1; modeLabel: string; matchedRallies: number; unknownBounceRallies: number }
  | { kind: 'skip'; reason: 'no_rallies' | 'no_matches'; matchedRallies: 0; unknownBounceRallies: number }
  | { kind: 'unsupported'; reason: 'bounces_unavailable' | 'duration_tier_unavailable' };

function rallyBounces(rally: Rally): number | null {
  return 'bounce_count' in rally && typeof rally.bounce_count === 'number' ? rally.bounce_count : null;
}

/** Applies the job's resolved condition to one analysis, the way the desktop would. */
export function selectionForAnalysis(
  result: AnalysisResultV1,
  select: Exclude<CliJobSelect, 'analyze_only'>,
  settings: Pick<EffectiveJobSettings, 'highlight' | 'pre_roll_seconds' | 'post_roll_seconds'>,
): ItemSelection {
  const rolls = { pre_roll_seconds: settings.pre_roll_seconds, post_roll_seconds: settings.post_roll_seconds };
  if (result.rallies.length === 0) return { kind: 'skip', reason: 'no_rallies', matchedRallies: 0, unknownBounceRallies: 0 };
  const method = rallyRecognitionMethod(result);
  const counted = (selection: CutSelectionV1, modeLabel: string): ItemSelection => {
    try {
      return { kind: 'export', selection, modeLabel, matchedRallies: selectRallies(result, selection).length, unknownBounceRallies: 0 };
    } catch (error) {
      if (error instanceof SelectionError && (error.code === 'NO_HIGHLIGHTS' || error.code === 'NO_RALLIES')) {
        return { kind: 'skip', reason: 'no_matches', matchedRallies: 0, unknownBounceRallies: 0 };
      }
      throw error;
    }
  };
  if (select === 'all') return counted({ mode: 'all', ...rolls }, '所有回合');

  const highlight = settings.highlight;
  if (highlight.kind === 'product_default') {
    if (usesDurationHighlights(method)) {
      return counted({ mode: 'highlight', criterion: { kind: 'duration_tier', tier: highlight.duration_tier }, ...rolls }, `精彩回合_${TIER_LABELS[highlight.duration_tier]}`);
    }
    if (!hasBounceCounts(result) || !isTierThreshold(highlight.bounce_threshold)) return { kind: 'unsupported', reason: 'bounces_unavailable' };
    return counted({ mode: 'highlight', criterion: { kind: 'bounce_count', threshold: highlight.bounce_threshold }, ...rolls }, `精彩回合_${highlight.bounce_threshold}板`);
  }
  if (highlight.kind === 'duration_tier') {
    if (!usesDurationHighlights(method)) return { kind: 'unsupported', reason: 'duration_tier_unavailable' };
    return counted({ mode: 'highlight', criterion: { kind: 'duration_tier', tier: highlight.tier }, ...rolls }, `精彩回合_${TIER_LABELS[highlight.tier]}`);
  }

  // An explicit bounce count. Never fall back to durations or the nearest tier.
  if (!hasBounceCounts(result)) return { kind: 'unsupported', reason: 'bounces_unavailable' };
  const label = highlight.op === 'gt' ? `精彩回合_${highlight.value}板` : `精彩回合_至少${highlight.value}板`;
  if (highlight.op === 'gt' && isTierThreshold(highlight.value)) {
    return counted({ mode: 'highlight', criterion: { kind: 'bounce_count', threshold: highlight.value }, ...rolls }, label);
  }
  let unknown = 0;
  const matched = result.rallies.filter((rally) => {
    const bounces = rallyBounces(rally);
    if (bounces === null) {
      unknown += 1;
      return false;
    }
    return highlight.op === 'gt' ? bounces > highlight.value : bounces >= highlight.value;
  });
  if (matched.length === 0) return { kind: 'skip', reason: 'no_matches', matchedRallies: 0, unknownBounceRallies: unknown };
  // Same grouping and rolls as a desktop highlight export, sent as custom segments.
  const groups = buildCutGroups(matched, settings.pre_roll_seconds, settings.post_roll_seconds, result.video.duration_seconds, method,
    exportExclusions(result), usesFastRollTiers(result), result.video.fps);
  if (groups.length === 0) return { kind: 'skip', reason: 'no_matches', matchedRallies: 0, unknownBounceRallies: unknown };
  return {
    kind: 'export',
    modeLabel: label,
    matchedRallies: matched.length,
    unknownBounceRallies: unknown,
    selection: {
      mode: 'custom',
      segments: groups.map((group, index) => ({
        clip_id: `cli-${index + 1}`,
        source: 'detected' as const,
        rally_id: group.rallyIds[0]!,
        display_index: index + 1,
        start_time_seconds: group.start,
        end_time_seconds: group.end,
      })),
    },
  };
}

export const CLI_JOB_STATUSES = ['queued', 'running', 'waiting_user', 'completed', 'partial_failure', 'failed', 'cancelled', 'interrupted'] as const;
export type CliJobStatus = typeof CLI_JOB_STATUSES[number];
/** needs_calibration: the table corners must come from the agent or the user before this video is analyzed. */
/** blocked_by_review: an output whose scores wait for undecided winners. */
export const CLI_ITEM_STATUSES = ['pending', 'analyzing', 'exporting', 'needs_calibration', 'blocked_by_review', 'done', 'skipped', 'failed', 'cancelled', 'interrupted'] as const;
export type CliItemStatus = typeof CLI_ITEM_STATUSES[number];

export function isTerminalJobStatus(status: CliJobStatus): boolean {
  return status !== 'queued' && status !== 'running';
}

/**
 * done and skipped (no rallies or no matches) both count as handled. A failed
 * merged video fails the job: it was the only output asked for.
 */
export function finalJobStatus(items: ReadonlyArray<{ status: CliItemStatus }>, mergedFailed: boolean, cancelled: boolean): CliJobStatus {
  if (cancelled) return 'cancelled';
  // The rest is done; the job resumes when the corners arrive.
  if (items.some((item) => item.status === 'needs_calibration' || item.status === 'blocked_by_review')) return 'waiting_user';
  if (mergedFailed) return 'failed';
  const handled = items.filter((item) => item.status === 'done' || item.status === 'skipped').length;
  if (handled === items.length) return 'completed';
  return handled === 0 ? 'failed' : 'partial_failure';
}
