import { z } from 'zod';

/**
 * A versioned export plan (docs/ttcut-cli-development-plan.md §5.3). Segments are
 * already expanded into an ordered list before submission: the main process
 * only checks and renders them, it never re-selects rallies by a rule. The
 * desktop batch request (`batchExportRequestSchema`) stays separate.
 *
 * Scores and scoreboards are added with player scoring; until then a plan
 * carries none, and the strict schema rejects them.
 */
export const EXPORT_PLAN_VERSION = 1;
export const EXPORT_PLAN_LIMITS = { sources: 500, segments: 5000, outputs: 100 } as const;

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/, 'Use 1–64 letters, digits, "_", ".", ":" or "-".');
const seconds = z.number().finite().nonnegative();
/** Becomes part of a file name next to the source, so no separators, reserved or control characters. */
const label = z.string().trim().min(1).max(40)
  .refine((value) => !/[\\/:*?"<>|\u0000-\u001f]/.test(value) && !value.startsWith('.'), 'Not usable in a file name.');

export const exportPlanSchema = z.object({
  schema_version: z.literal(EXPORT_PLAN_VERSION),
  sources: z.array(z.object({
    source_key: key,
    analysis_id: z.string().uuid(),
    /** The analysis this plan was made from; a different one is a stale plan, never replaced silently. */
    analyzed_at: z.string().min(1),
    /** Set when segments came from a saved draft: that draft revision must still be current. */
    draft_revision: z.number().int().positive().nullable().default(null),
  }).strict()).min(1).max(EXPORT_PLAN_LIMITS.sources),
  segments: z.array(z.object({
    segment_id: key,
    source_key: key,
    /** The rally the segment shows. A rally may be used several times or split; counts use it once. */
    rally_id: z.string().min(1).max(128).nullable().default(null),
    /** Actual cut times on the source, with rolls and trims already applied. */
    start_seconds: seconds,
    end_seconds: seconds,
  }).strict()).min(1).max(EXPORT_PLAN_LIMITS.segments),
  outputs: z.array(z.object({
    output_id: key,
    /** One video made of these segments, in this order. */
    segment_ids: z.array(key).min(1).max(EXPORT_PLAN_LIMITS.segments),
    label,
  }).strict()).min(1).max(EXPORT_PLAN_LIMITS.outputs),
}).strict().superRefine((plan, context) => {
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: 'custom', path, message });
  const sourceKeys = new Set<string>();
  const analyses = new Set<string>();
  for (const [index, source] of plan.sources.entries()) {
    if (sourceKeys.has(source.source_key)) issue(['sources', index, 'source_key'], `Duplicate source_key ${source.source_key}.`);
    // One analysis is registered once and referenced by many segments, so nothing is expanded twice.
    if (analyses.has(source.analysis_id)) issue(['sources', index, 'analysis_id'], 'Each analysis may be listed once.');
    sourceKeys.add(source.source_key);
    analyses.add(source.analysis_id);
  }
  const segmentIds = new Set<string>();
  for (const [index, segment] of plan.segments.entries()) {
    if (segmentIds.has(segment.segment_id)) issue(['segments', index, 'segment_id'], `Duplicate segment_id ${segment.segment_id}.`);
    segmentIds.add(segment.segment_id);
    if (!sourceKeys.has(segment.source_key)) issue(['segments', index, 'source_key'], `Unknown source_key ${segment.source_key}.`);
    if (!(segment.end_seconds > segment.start_seconds)) issue(['segments', index, 'end_seconds'], 'A segment must end after it starts.');
  }
  const outputIds = new Set<string>();
  for (const [index, output] of plan.outputs.entries()) {
    if (outputIds.has(output.output_id)) issue(['outputs', index, 'output_id'], `Duplicate output_id ${output.output_id}.`);
    outputIds.add(output.output_id);
    const listed = new Set<string>();
    for (const [position, id] of output.segment_ids.entries()) {
      if (!segmentIds.has(id)) issue(['outputs', index, 'segment_ids', position], `Unknown segment_id ${id}.`);
      // To show a rally twice, give it two segments.
      if (listed.has(id)) issue(['outputs', index, 'segment_ids', position], `segment_id ${id} is listed twice.`);
      listed.add(id);
    }
  }
});

export type ExportPlan = z.infer<typeof exportPlanSchema>;
export type ExportPlanInput = z.input<typeof exportPlanSchema>;

export const planExportRequestSchema = z.object({
  plan: exportPlanSchema,
  output_id: key,
}).strict().superRefine((request, context) => {
  if (!request.plan.outputs.some((output) => output.output_id === request.output_id)) {
    context.addIssue({ code: 'custom', path: ['output_id'], message: `Unknown output_id ${request.output_id}.` });
  }
});

export type PlanExportRequest = z.infer<typeof planExportRequestSchema>;

/** The state of a source when the plan is rendered. */
export type PlanSourceState = { analyzed_at: string; draft_revision: number | null; duration_seconds: number };

export type PlanConflict =
  | { source_key: string; reason: 'analysis_changed'; current: { analyzed_at: string } }
  | { source_key: string; reason: 'draft_changed'; current: { draft_revision: number | null } }
  | { segment_id: string; reason: 'outside_source'; duration_seconds: number };

/**
 * Checks one output of a plan against what the sources are now. Every
 * conflict is returned; the caller refuses the whole output on any of them.
 */
export function planConflicts(plan: ExportPlan, outputId: string, current: ReadonlyMap<string, PlanSourceState>): PlanConflict[] {
  const output = plan.outputs.find((item) => item.output_id === outputId);
  if (!output) return [];
  const segments = output.segment_ids.map((id) => plan.segments.find((segment) => segment.segment_id === id)!);
  const used = new Set(segments.map((segment) => segment.source_key));
  const conflicts: PlanConflict[] = [];
  for (const source of plan.sources.filter((item) => used.has(item.source_key))) {
    const state = current.get(source.source_key)!;
    if (state.analyzed_at !== source.analyzed_at) {
      conflicts.push({ source_key: source.source_key, reason: 'analysis_changed', current: { analyzed_at: state.analyzed_at } });
    } else if (source.draft_revision !== null && state.draft_revision !== source.draft_revision) {
      conflicts.push({ source_key: source.source_key, reason: 'draft_changed', current: { draft_revision: state.draft_revision } });
    }
  }
  // Rounding in a probe may put the last frame a hair past the stated duration.
  const tolerance = 0.001;
  for (const segment of segments) {
    const duration = current.get(segment.source_key)!.duration_seconds;
    if (segment.end_seconds > duration + tolerance) conflicts.push({ segment_id: segment.segment_id, reason: 'outside_source', duration_seconds: duration });
  }
  return conflicts;
}
