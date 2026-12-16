import { z } from 'zod';
import { scoreboardStyleSchema } from './contracts';

/**
 * A versioned export plan (docs/ttcut-cli-development-plan.md §5.3). Segments are
 * already expanded into an ordered list before submission: the main process
 * only checks and renders them, it never re-selects rallies by a rule. The
 * desktop batch request (`batchExportRequestSchema`) stays separate.
 *
 * A segment may carry the score shown while it plays, bound to a point of a
 * scored match: reordering, splitting or repeating segments never changes the
 * score they show. An output with a scoreboard needs a score on every segment.
 */
export const EXPORT_PLAN_VERSION = 1;
export const EXPORT_PLAN_LIMITS = { sources: 500, segments: 5000, outputs: 100 } as const;

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/, 'Use 1–64 letters, digits, "_", ".", ":" or "-".');
const seconds = z.number().finite().nonnegative();
const points = z.number().int().min(0).max(999);
const playerName = z.string().trim().min(1).max(24).regex(/^[^\x00-\x1f\x7f]*$/u);

export const segmentScoreSchema = z.object({
  match_id: z.string().regex(/^match_[a-z0-9-]+$/),
  /** The match revision the score was read at; another revision makes the plan stale. */
  match_revision: z.number().int().positive(),
  point_id: z.string().min(1).max(64),
  /** The score before this point, as \`matches show\` gives it. */
  left: points,
  right: points,
  left_games: points,
  right_games: points,
  left_name: playerName,
  right_name: playerName,
}).strict();
export type SegmentScore = z.infer<typeof segmentScoreSchema>;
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
    score: segmentScoreSchema.optional(),
  }).strict()).min(1).max(EXPORT_PLAN_LIMITS.segments),
  outputs: z.array(z.object({
    output_id: key,
    /** One video made of these segments, in this order. */
    segment_ids: z.array(key).min(1).max(EXPORT_PLAN_LIMITS.segments),
    label,
    /** Draws each segment's score; position and size as in the desktop editor. */
    scoreboard: z.object({
      style: scoreboardStyleSchema,
      x: z.number().finite().min(0).max(1).default(0.04),
      y: z.number().finite().min(0).max(1).default(0.05),
      scale: z.number().finite().min(0.5).max(3).default(1),
    }).strict().optional(),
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
      if (output.scoreboard && segmentIds.has(id) && !plan.segments.find((segment) => segment.segment_id === id)!.score) {
        issue(['outputs', index, 'segment_ids', position], `Segment ${id} has no score; an output with a scoreboard needs one on every segment.`);
      }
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
  | { segment_id: string; reason: 'match_not_found'; match_id: string }
  | { segment_id: string; reason: 'score_changed'; match_id: string; current: { match_revision: number } }
  | { segment_id: string; reason: 'score_mismatch'; point_id: string; current: Omit<SegmentScore, 'match_id' | 'match_revision' | 'point_id'> }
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

/** A scored match as a plan is checked against it. `before` is null where review is needed first. */
export type PlanMatchState = {
  revision: number;
  names: { left: string; right: string };
  /** Each point's analysis, as the match recorded it, and the score before it. */
  points: ReadonlyMap<string, { analysis_id: string; analyzed_at: string; before: { left: number; right: number; left_games: number; right_games: number } | null }>;
};

/** Segments of an output whose score waits for a winner to be decided. */
export type PlanReviewBlock = { segment_id: string; match_id: string; point_id: string };

/**
 * Checks the scores of one output against the matches now. Conflicts make
 * the plan stale, like a changed analysis. A score that is not known yet
 * (an earlier winner undecided) blocks the output until it is reviewed.
 */
export function planScoreConflicts(
  plan: ExportPlan,
  outputId: string,
  matches: ReadonlyMap<string, PlanMatchState>,
): { conflicts: PlanConflict[]; blocked: PlanReviewBlock[] } {
  const output = plan.outputs.find((item) => item.output_id === outputId);
  const conflicts: PlanConflict[] = [];
  const blocked: PlanReviewBlock[] = [];
  if (!output?.scoreboard) return { conflicts, blocked };
  // A point belongs to a segment only if it comes from the same analysis, made at the same time.
  const sourceOf = new Map(plan.sources.map((source) => [source.source_key, `${source.analysis_id}@${source.analyzed_at}`]));
  for (const id of output.segment_ids) {
    const segment = plan.segments.find((item) => item.segment_id === id)!;
    const score = segment.score!;
    const match = matches.get(score.match_id);
    if (!match) {
      conflicts.push({ segment_id: id, reason: 'match_not_found', match_id: score.match_id });
      continue;
    }
    if (match.revision !== score.match_revision) {
      conflicts.push({ segment_id: id, reason: 'score_changed', match_id: score.match_id, current: { match_revision: match.revision } });
      continue;
    }
    const point = match.points.get(score.point_id);
    const belongs = point !== undefined && `${point.analysis_id}@${point.analyzed_at}` === sourceOf.get(segment.source_key);
    if (belongs && point.before === null) {
      blocked.push({ segment_id: id, match_id: score.match_id, point_id: score.point_id });
      continue;
    }
    const before = belongs ? point.before : null;
    const current = { ...(before ?? { left: -1, right: -1, left_games: -1, right_games: -1 }), left_name: match.names.left, right_name: match.names.right };
    if (!before || before.left !== score.left || before.right !== score.right || before.left_games !== score.left_games
      || before.right_games !== score.right_games || match.names.left !== score.left_name || match.names.right !== score.right_name) {
      conflicts.push({ segment_id: id, reason: 'score_mismatch', point_id: score.point_id, current });
    }
  }
  return { conflicts, blocked };
}
