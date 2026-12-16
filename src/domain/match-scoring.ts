import { z } from 'zod';

/**
 * A match as the CLI scores it: an ordered list of points taken from one or
 * more analyses, who won each, and scores someone saw or said. Left and right
 * are the two scoreboard rows, fixed to the players: changing ends never
 * swaps names or points.
 */
export const MATCH_SIDES = ['left', 'right'] as const;
export type MatchSide = typeof MATCH_SIDES[number];

const name = z.string().trim().min(1).max(24).regex(/^[^\x00-\x1f\x7f]*$/u);
const count = z.number().int().min(0).max(999);
export const matchScoreSchema = z.object({ left: count, right: count, left_games: count, right_games: count }).strict();
export type MatchScore = z.infer<typeof matchScoreSchema>;

export const matchPlayerSchema = z.object({
  name,
  /** How to tell this player apart in the video, e.g. "黄色球衣"; for whoever judges points. */
  appearance: z.string().max(200).optional(),
}).strict();

export const matchFormatSchema = z.object({
  /** Best of 5 is 3. One game is 1. */
  games_to_win: z.number().int().min(1).max(7).default(3),
  points_per_game: z.number().int().min(1).max(99).default(11),
  win_by: z.number().int().min(1).max(5).default(2),
}).strict();
export type MatchFormat = z.infer<typeof matchFormatSchema>;

export const POINT_STATUSES = ['counted', 'let', 'not_a_point'] as const;
export type PointStatus = typeof POINT_STATUSES[number];

export type MatchPoint = {
  point_id: string;
  source_key: string;
  /** The analysis rally it came from; null for a point added by hand. */
  rally_id: string | null;
  start_seconds: number;
  end_seconds: number;
  bounce_count: number | null;
  /** counted: decides a point. let: replayed, no point. not_a_point: not a rally at all. */
  status: PointStatus;
  winner: MatchSide | null;
  /** Who decided the winner. A user's decision is never replaced by an agent's. */
  decided_by: 'agent' | 'user' | null;
  /** The model or tool that judged it, as the agent reported it. */
  judged_by?: string | undefined;
  /** The agent's reason, for review. */
  note?: string | undefined;
};

export type MatchAnchor = {
  /** The score before this point. */
  point_id: string;
  score: MatchScore;
  source: 'user' | 'screen';
};

export type MatchSource = { source_key: string; analysis_id: string; analyzed_at: string };

export type Match = {
  schema_version: 1;
  match_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  title: string | null;
  players: { left: z.infer<typeof matchPlayerSchema>; right: z.infer<typeof matchPlayerSchema> };
  format: MatchFormat;
  /** The score before the first point. */
  start: MatchScore;
  sources: MatchSource[];
  points: MatchPoint[];
  anchors: MatchAnchor[];
};

export type ReviewReason = 'winner_unknown' | 'score_conflict' | 'after_match_end';

export type ScoredPoint = {
  point_id: string;
  number: number;
  status: PointStatus;
  winner: MatchSide | null;
  decided_by: MatchPoint['decided_by'];
  /** The score shown during this point; null when an earlier unknown winner makes it unknowable. */
  before: MatchScore | null;
  game: number | null;
};

export type ReviewItem = {
  point_id: string;
  number: number;
  reason: ReviewReason;
  /** For score_conflict: the anchor that disagrees with the points before it. */
  anchor_point_id?: string;
  expected?: MatchScore;
  computed?: MatchScore;
};

export type ScoredMatch = {
  points: ScoredPoint[];
  /** The score after the last point, when known. */
  final: MatchScore | null;
  winner: MatchSide | null;
  review: ReviewItem[];
  /** Points whose winner an agent decided and nobody confirmed. */
  unconfirmed: number;
};

/** What an export plan is checked against: the match's revision, names and every point's score. */
export function matchPlanState(match: Match, scored: ScoredMatch = scoreMatch(match)) {
  const sources = new Map(match.sources.map((source) => [source.source_key, source]));
  return {
    revision: match.revision,
    names: { left: match.players.left.name, right: match.players.right.name },
    points: new Map(match.points.map((point, index) => [point.point_id, {
      analysis_id: sources.get(point.source_key)!.analysis_id,
      analyzed_at: sources.get(point.source_key)!.analyzed_at,
      before: scored.points[index]!.before,
    }])),
  };
}

const sameScore = (a: MatchScore, b: MatchScore) => a.left === b.left && a.right === b.right && a.left_games === b.left_games && a.right_games === b.right_games;

/** One point to `side`, closing the game when it is won. */
export function awardPoint(score: MatchScore, side: MatchSide, format: MatchFormat): MatchScore {
  const next = { ...score, [side]: score[side] + 1 };
  const other: MatchSide = side === 'left' ? 'right' : 'left';
  if (next[side] >= format.points_per_game && next[side] - next[other] >= format.win_by) {
    return { left: 0, right: 0, left_games: next.left_games + (side === 'left' ? 1 : 0), right_games: next.right_games + (side === 'right' ? 1 : 0) };
  }
  return next;
}

function matchWinner(score: MatchScore, format: MatchFormat): MatchSide | null {
  if (score.left_games >= format.games_to_win) return 'left';
  if (score.right_games >= format.games_to_win) return 'right';
  return null;
}

/**
 * The score before every point, in match order. A counted point with no
 * winner makes the following scores unknown until a known score (an anchor)
 * is reached; nothing is guessed to make the totals fit. An anchor that
 * disagrees with the points before it flags the points since the previous
 * reliable score that no user has decided, the likely misjudged or missing
 * ones. Lets and non-points show the score but change nothing.
 */
export function scoreMatch(match: Pick<Match, 'format' | 'start' | 'points' | 'anchors'>): ScoredMatch {
  const anchors = new Map(match.anchors.map((anchor) => [anchor.point_id, anchor]));
  const review: ReviewItem[] = [];
  const points: ScoredPoint[] = [];
  let current: MatchScore | null = { ...match.start };
  // Points since the last known score, for locating a conflict.
  let sinceAnchor: number[] = [];
  let decided: MatchSide | null = null;
  let unconfirmed = 0;
  match.points.forEach((point, index) => {
    const anchor = anchors.get(point.point_id);
    if (anchor) {
      if (current && !sameScore(current, anchor.score)) {
        for (const earlier of sinceAnchor) {
          const candidate = match.points[earlier]!;
          if (candidate.decided_by !== 'user' && candidate.status === 'counted') {
            review.push({ point_id: candidate.point_id, number: earlier + 1, reason: 'score_conflict', anchor_point_id: point.point_id, expected: anchor.score, computed: current });
          }
        }
      }
      current = { ...anchor.score };
      sinceAnchor = [];
      decided = matchWinner(current, match.format);
    }
    const before = current ? { ...current } : null;
    points.push({
      point_id: point.point_id, number: index + 1, status: point.status, winner: point.winner, decided_by: point.decided_by,
      before, game: before ? before.left_games + before.right_games + 1 : null,
    });
    if (point.status !== 'counted') return;
    sinceAnchor.push(index);
    if (point.winner && point.decided_by === 'agent') unconfirmed += 1;
    if (decided) review.push({ point_id: point.point_id, number: index + 1, reason: 'after_match_end' });
    if (!point.winner) {
      review.push({ point_id: point.point_id, number: index + 1, reason: 'winner_unknown' });
      current = null;
      return;
    }
    if (current) {
      current = awardPoint(current, point.winner, match.format);
      decided = matchWinner(current, match.format);
    }
  });
  review.sort((a, b) => a.number - b.number || a.reason.localeCompare(b.reason));
  return { points, final: current, winner: current ? matchWinner(current, match.format) : null, review, unconfirmed };
}

/** Human labels for a match: who won each point, or that nobody can tell. */
export const judgmentLabelsSchema = z.object({
  schema_version: z.literal(1),
  labels: z.array(z.object({
    point_id: z.string().min(1).max(64),
    winner: z.enum(MATCH_SIDES).nullable(),
  }).strict()).min(1).max(5000),
}).strict();
export type JudgmentLabels = z.infer<typeof judgmentLabelsSchema>;

/**
 * Compares the winners an agent gave with human labels, per model as the
 * agent reported it. Coverage is how many labelled points the agent decided;
 * accuracy is among those. For choosing defaults and telling users what to
 * expect, never as a pass mark.
 */
export function evaluateJudgments(match: Pick<Match, 'points'>, labels: JudgmentLabels) {
  const byId = new Map(match.points.map((point) => [point.point_id, point]));
  const groups = new Map<string, { labelled: number; decided: number; correct: number; wrong: string[]; undecided: string[] }>();
  const unknownIds: string[] = [];
  let unreadable = 0;
  for (const label of labels.labels) {
    const point = byId.get(label.point_id);
    if (!point) {
      unknownIds.push(label.point_id);
      continue;
    }
    // A point nobody can judge is kept apart: no answer is right or wrong for it.
    if (label.winner === null) {
      unreadable += 1;
      continue;
    }
    // A point the agent looked at but left undecided still counts against its coverage.
    const model = point.decided_by === 'user' ? 'user' : point.judged_by ?? (point.decided_by === 'agent' ? 'unknown' : 'none');
    const group = groups.get(model) ?? { labelled: 0, decided: 0, correct: 0, wrong: [], undecided: [] };
    groups.set(model, group);
    group.labelled += 1;
    if (!point.winner) group.undecided.push(point.point_id);
    else {
      group.decided += 1;
      if (point.winner === label.winner) group.correct += 1;
      else group.wrong.push(point.point_id);
    }
  }
  const rate = (part: number, whole: number) => (whole === 0 ? null : Math.round(part / whole * 1000) / 1000);
  return {
    unreadable_labels: unreadable,
    unknown_point_ids: unknownIds,
    by_model: [...groups].map(([model, group]) => ({
      model, labelled: group.labelled, decided: group.decided, correct: group.correct,
      coverage: rate(group.decided, group.labelled), accuracy: rate(group.correct, group.decided),
      wrong: group.wrong, undecided: group.undecided,
    })),
  };
}
