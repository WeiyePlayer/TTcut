import { z } from 'zod';
import { rallyRecognitionMethod, type AnalysisResultV1, type Rally } from '../shared/contracts';
import { buildCutGroups, exportExclusions, usesFastRollTiers } from './segments';
import {
  MATCH_SIDES, matchFormatSchema, matchPlayerSchema, matchScoreSchema, POINT_STATUSES,
  type Match, type MatchPoint, type MatchSource,
} from './match-scoring';

const id = z.string().min(1).max(64);
const startScore = { left: 0, right: 0, left_games: 0, right_games: 0 };

export const matchCreateSchema = z.object({
  title: z.string().trim().min(1).max(80).nullable().default(null),
  players: z.object({ left: matchPlayerSchema, right: matchPlayerSchema }).strict(),
  format: matchFormatSchema.default({ games_to_win: 3, points_per_game: 11, win_by: 2 }),
  start: matchScoreSchema.default(startScore),
  /** Analyses in the order they were filmed; every rally becomes a point, in time order. */
  analysis_ids: z.array(z.string().uuid()).min(1).max(50),
}).strict().superRefine((value, context) => {
  if (new Set(value.analysis_ids).size !== value.analysis_ids.length) context.addIssue({ code: 'custom', path: ['analysis_ids'], message: 'Each analysis may be listed once.' });
});
export type MatchCreate = z.infer<typeof matchCreateSchema>;

export const matchUpdateSchema = z.object({
  base_revision: z.number().int().positive(),
  title: z.string().trim().min(1).max(80).nullable().optional(),
  players: z.object({ left: matchPlayerSchema.optional(), right: matchPlayerSchema.optional() }).strict().optional(),
  format: z.object({
    games_to_win: z.number().int().min(1).max(7).optional(),
    points_per_game: z.number().int().min(1).max(99).optional(),
    win_by: z.number().int().min(1).max(5).optional(),
  }).strict().optional(),
  start: matchScoreSchema.optional(),
  /** Winners and statuses. `by: "user"` is what the user decided; an agent never overrides it. */
  judgments: z.array(z.object({
    point_id: id,
    winner: z.enum(MATCH_SIDES).nullable().optional(),
    status: z.enum(POINT_STATUSES).optional(),
    by: z.enum(['agent', 'user']),
    judged_by: z.string().max(80).optional(),
    note: z.string().max(500).optional(),
  }).strict()).max(5000).optional(),
  /** Scores known before a point: said by the user or read off a scoreboard in the video. */
  anchors: z.object({
    set: z.array(z.object({ point_id: id, score: matchScoreSchema, source: z.enum(['user', 'screen']) }).strict()).max(500).optional(),
    remove: z.array(id).max(500).optional(),
  }).strict().optional(),
  /** A missed point added by hand, after the point named (null: first). */
  add_points: z.array(z.object({
    after_point_id: id.nullable(),
    source_key: id,
    start_seconds: z.number().finite().min(0),
    end_seconds: z.number().finite().positive(),
    winner: z.enum(MATCH_SIDES).nullable().default(null),
    by: z.enum(['agent', 'user']).default('user'),
  }).strict()).max(200).optional(),
}).strict();
export type MatchUpdate = z.infer<typeof matchUpdateSchema>;

export class MatchUpdateError extends Error {
  constructor(readonly reason: 'unknown_point' | 'unknown_source' | 'outside_source', readonly detail: string) {
    super(`MATCH_UPDATE_${reason.toUpperCase()}`);
  }
}

function rallyBounces(rally: Rally): number | null {
  return 'bounce_count' in rally && typeof rally.bounce_count === 'number' ? rally.bounce_count : null;
}

/** A new match: one point per rally, every winner unknown. */
export function createMatch(
  request: MatchCreate,
  analyses: ReadonlyArray<{ analysis_id: string; analyzed_at: string; rallies: readonly Rally[] }>,
  matchId: string,
  now: string,
): Match {
  const sources: MatchSource[] = analyses.map((analysis, index) => ({ source_key: `s${index + 1}`, analysis_id: analysis.analysis_id, analyzed_at: analysis.analyzed_at }));
  const points: MatchPoint[] = [];
  analyses.forEach((analysis, index) => {
    const ordered = [...analysis.rallies].sort((a, b) => a.start_time_seconds - b.start_time_seconds || a.index - b.index);
    for (const rally of ordered) {
      points.push({
        point_id: `p${points.length + 1}`, source_key: sources[index]!.source_key, rally_id: rally.id,
        start_seconds: rally.start_time_seconds, end_seconds: rally.end_time_seconds, bounce_count: rallyBounces(rally),
        status: 'counted', winner: null, decided_by: null,
      });
    }
  });
  return {
    schema_version: 1, match_id: matchId, revision: 1, created_at: now, updated_at: now,
    title: request.title, players: request.players, format: request.format, start: request.start,
    sources, points, anchors: [],
  };
}

export type UpdateReport = { applied: number; kept_user_decisions: string[]; added_points: string[] };

/**
 * Applies a whole update or none of it. Unknown point or source IDs refuse
 * the update; an agent's judgment of a point the user decided is skipped
 * and reported, never applied.
 */
export function applyMatchUpdate(
  match: Match,
  update: Omit<MatchUpdate, 'base_revision'>,
  durations: ReadonlyMap<string, number>,
  now: string,
): { match: Match; report: UpdateReport } {
  const next: Match = structuredClone(match);
  const report: UpdateReport = { applied: 0, kept_user_decisions: [], added_points: [] };
  if (update.title !== undefined) next.title = update.title;
  if (update.players) next.players = { left: update.players.left ?? next.players.left, right: update.players.right ?? next.players.right };
  if (update.format) {
    const { games_to_win, points_per_game, win_by } = update.format;
    next.format = { games_to_win: games_to_win ?? next.format.games_to_win, points_per_game: points_per_game ?? next.format.points_per_game, win_by: win_by ?? next.format.win_by };
  }
  if (update.start) next.start = update.start;

  let manual = next.points.filter((point) => point.point_id.startsWith('m')).length;
  for (const added of update.add_points ?? []) {
    const source = next.sources.find((candidate) => candidate.source_key === added.source_key);
    if (!source) throw new MatchUpdateError('unknown_source', added.source_key);
    const duration = durations.get(source.source_key);
    if (!(added.end_seconds > added.start_seconds) || (duration !== undefined && added.end_seconds > duration + 0.001)) {
      throw new MatchUpdateError('outside_source', `${added.start_seconds}-${added.end_seconds}`);
    }
    const position = added.after_point_id === null ? 0 : next.points.findIndex((point) => point.point_id === added.after_point_id) + 1;
    if (position === 0 && added.after_point_id !== null) throw new MatchUpdateError('unknown_point', added.after_point_id);
    manual += 1;
    const point: MatchPoint = {
      point_id: `m${manual}`, source_key: source.source_key, rally_id: null,
      start_seconds: added.start_seconds, end_seconds: added.end_seconds, bounce_count: null,
      status: 'counted', winner: added.winner, decided_by: added.winner ? added.by : null,
    };
    next.points.splice(position, 0, point);
    report.added_points.push(point.point_id);
  }

  const byId = new Map(next.points.map((point) => [point.point_id, point]));
  for (const judgment of update.judgments ?? []) {
    const point = byId.get(judgment.point_id);
    if (!point) throw new MatchUpdateError('unknown_point', judgment.point_id);
    if (judgment.by === 'agent' && point.decided_by === 'user') {
      report.kept_user_decisions.push(point.point_id);
      continue;
    }
    if (judgment.winner !== undefined) point.winner = judgment.winner;
    if (judgment.status !== undefined) point.status = judgment.status;
    point.decided_by = point.winner || point.status !== 'counted' ? judgment.by : null;
    point.judged_by = judgment.by === 'agent' ? judgment.judged_by : undefined;
    point.note = judgment.note;
    report.applied += 1;
  }

  for (const removed of update.anchors?.remove ?? []) next.anchors = next.anchors.filter((anchor) => anchor.point_id !== removed);
  for (const anchor of update.anchors?.set ?? []) {
    if (!byId.has(anchor.point_id)) throw new MatchUpdateError('unknown_point', anchor.point_id);
    next.anchors = [...next.anchors.filter((existing) => existing.point_id !== anchor.point_id), anchor];
  }
  next.revision += 1;
  next.updated_at = now;
  return { match: next, report };
}

/** Which points of a match to cut, and how. */
export const matchQuerySchema = z.object({
  /** Only points this side won. */
  winner: z.enum(MATCH_SIDES).optional(),
  bounces: z.object({ op: z.enum(['gt', 'gte']), value: z.number().int().min(0).max(999) }).strict().optional(),
  /** Draw the score before each point, as it stood in the match. */
  scoreboard: z.object({
    style: z.enum(['classic', 'classic-orange', 'classic-green', 'red-blue']),
    x: z.number().finite().min(0).max(1).default(0.04),
    y: z.number().finite().min(0).max(1).default(0.05),
    scale: z.number().finite().min(0.5).max(3).default(1),
  }).strict().optional(),
  label: z.string().trim().min(1).max(40).optional(),
  pre_roll_seconds: z.number().finite().min(0).max(30).optional(),
  post_roll_seconds: z.number().finite().min(0).max(30).optional(),
}).strict();
export type MatchQuery = z.infer<typeof matchQuerySchema>;

export type MatchSelection = {
  plan: import('../shared/export-plan').ExportPlan | null;
  /** Points in the video, in match order. */
  selected: string[];
  /** Winner not decided yet, otherwise a hit: listed apart, never mixed into the hits. */
  undecided_candidates: string[];
  /** No bounce count for a bounce condition. */
  bounces_unknown: string[];
  /** Selected points whose score is not known yet; with a scoreboard the output waits for review. */
  blocked: string[];
  /** Selected points whose winner only an agent decided. */
  unconfirmed: string[];
  complete: boolean;
};

/**
 * Turns a match and a query into an export plan: one segment per point with
 * the rolls applied, in match order, each carrying the score before it. With
 * a scoreboard, the plan is withheld while any selected score is unknown or
 * an undecided point could be a hit, so no output shows a guessed score.
 */
export function matchExportPlan(
  match: import('./match-scoring').Match,
  scored: import('./match-scoring').ScoredMatch,
  query: MatchQuery,
  rolls: { pre_roll_seconds: number; post_roll_seconds: number },
  analyses: ReadonlyMap<string, AnalysisResultV1>,
): MatchSelection {
  const pre = query.pre_roll_seconds ?? rolls.pre_roll_seconds;
  const post = query.post_roll_seconds ?? rolls.post_roll_seconds;
  const result: MatchSelection = { plan: null, selected: [], undecided_candidates: [], bounces_unknown: [], blocked: [], unconfirmed: [], complete: true };
  const chosen: number[] = [];
  match.points.forEach((point, index) => {
    if (point.status !== 'counted') return;
    if (query.bounces) {
      if (point.bounce_count === null) {
        result.bounces_unknown.push(point.point_id);
        return;
      }
      if (query.bounces.op === 'gt' ? point.bounce_count <= query.bounces.value : point.bounce_count < query.bounces.value) return;
    }
    if (query.winner) {
      if (point.winner === null) {
        result.undecided_candidates.push(point.point_id);
        return;
      }
      if (point.winner !== query.winner) return;
    }
    chosen.push(index);
    result.selected.push(point.point_id);
    if (point.decided_by === 'agent') result.unconfirmed.push(point.point_id);
    if (scored.points[index]!.before === null) result.blocked.push(point.point_id);
  });
  result.complete = result.undecided_candidates.length === 0 && result.bounces_unknown.length === 0;
  if (chosen.length === 0) return result;
  if (query.scoreboard && (result.blocked.length > 0 || result.undecided_candidates.length > 0)) return result;
  const used = new Set(chosen.map((index) => match.points[index]!.source_key));
  // Keep one segment per scored point even when adjacent clips overlap.
  const fastRallies = new Map<string, Map<string, Rally>>();
  for (const key of used) {
    const analysis = analyses.get(key)!;
    if (usesFastRollTiers(analysis)) fastRallies.set(key, new Map(analysis.rallies.map((rally) => [rally.id, rally])));
  }
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const label = query.label ?? (query.winner ? `${match.players[query.winner].name}得分` : '比赛集锦');
  result.plan = {
    schema_version: 1,
    sources: match.sources.filter((source) => used.has(source.source_key)).map((source) => ({
      source_key: source.source_key, analysis_id: source.analysis_id, analyzed_at: source.analyzed_at, draft_revision: null,
    })),
    segments: chosen.map((index) => {
      const point = match.points[index]!;
      const before = scored.points[index]!.before;
      const analysis = analyses.get(point.source_key)!;
      const duration = analysis.video.duration_seconds;
      const byId = fastRallies.get(point.source_key);
      const rally = point.rally_id === null ? undefined : byId?.get(point.rally_id);
      const clip = rally && buildCutGroups(
        [rally], pre, post, duration, rallyRecognitionMethod(analysis), exportExclusions(analysis), true, analysis.video.fps,
      )[0];
      if (byId && point.rally_id !== null && !clip) throw new MatchUpdateError('unknown_point', point.point_id);
      return {
        segment_id: point.point_id,
        source_key: point.source_key,
        rally_id: point.rally_id,
        start_seconds: round(clip?.start ?? Math.max(0, point.start_seconds - pre)),
        end_seconds: round(clip?.end ?? Math.min(duration, point.end_seconds + post)),
        ...(query.scoreboard && before ? { score: {
          match_id: match.match_id, match_revision: match.revision, point_id: point.point_id, ...before,
          left_name: match.players.left.name, right_name: match.players.right.name,
        } } : {}),
      };
    }),
    outputs: [{
      output_id: 'match',
      segment_ids: chosen.map((index) => match.points[index]!.point_id),
      label: label.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 40) || '比赛集锦',
      ...(query.scoreboard ? { scoreboard: query.scoreboard } : {}),
    }],
  };
  return result;
}
