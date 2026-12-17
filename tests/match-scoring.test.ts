import { describe, expect, it } from 'vitest';
import { awardPoint, scoreMatch, type MatchPoint, type MatchSide } from '../src/domain/match-scoring';

const format = { games_to_win: 3, points_per_game: 11, win_by: 2 };
const start = { left: 0, right: 0, left_games: 0, right_games: 0 };
const point = (n: number, winner: MatchSide | null, extra: Partial<MatchPoint> = {}): MatchPoint => ({
  point_id: `p${n}`, source_key: 'a', rally_id: `rally_${n}`, start_seconds: n * 10, end_seconds: n * 10 + 5,
  bounce_count: 4, status: 'counted', winner, decided_by: winner ? 'agent' : null, ...extra,
});
const points = (winners: Array<MatchSide | null>) => winners.map((winner, index) => point(index + 1, winner));
const shown = (score: { left: number; right: number } | null) => score && `${score.left}:${score.right}`;

describe('match scoring', () => {
  it('shows the score before each point, whatever is later selected (plan §7.3 regression)', () => {
    // Zhang (left) and Li (right) win: Zhang, Li, Li, Zhang, Zhang.
    const scored = scoreMatch({ format, start, anchors: [], points: points(['left', 'right', 'right', 'left', 'left']) });
    expect(scored.points.map((entry) => shown(entry.before))).toEqual(['0:0', '1:0', '1:1', '1:2', '2:2']);
    // Only Zhang's points 1, 4 and 5: 0:0, 1:2, 2:2; the score belongs to the point, not to the cut order.
    expect(scored.points.filter((entry) => entry.winner === 'left').map((entry) => shown(entry.before))).toEqual(['0:0', '1:2', '2:2']);
    expect(scored).toMatchObject({ final: { left: 3, right: 2 }, review: [], unconfirmed: 5 });
  });

  it('plays deuce, closes games and the match, and flags points after it', () => {
    let score = { left: 10, right: 10, left_games: 0, right_games: 0 };
    score = awardPoint(score, 'left', format);
    expect(score).toEqual({ left: 11, right: 10, left_games: 0, right_games: 0 });
    score = awardPoint(score, 'left', format);
    expect(score).toEqual({ left: 0, right: 0, left_games: 1, right_games: 0 });
    const oneGame = { games_to_win: 1, points_per_game: 3, win_by: 2 };
    const scored = scoreMatch({ format: oneGame, start, anchors: [], points: points(['left', 'left', 'left', 'right']) });
    expect(scored.winner).toBe('left');
    expect(scored.points.map((entry) => entry.game)).toEqual([1, 1, 1, 2]);
    expect(scored.review).toEqual([{ point_id: 'p4', number: 4, reason: 'after_match_end' }]);
  });

  it('does not guess past an unknown winner, and picks the count up again at a known score', () => {
    const scored = scoreMatch({
      format, start,
      points: points(['left', null, 'right', 'left', 'left']),
      anchors: [{ point_id: 'p4', score: { left: 2, right: 1, left_games: 0, right_games: 0 }, source: 'user' }],
    });
    expect(scored.points.map((entry) => shown(entry.before))).toEqual(['0:0', '1:0', null, '2:1', '3:1']);
    expect(scored.review).toEqual([{ point_id: 'p2', number: 2, reason: 'winner_unknown' }]);
    expect(scored.final).toEqual({ left: 4, right: 1, left_games: 0, right_games: 0 });
  });

  it('locates a disagreement with a known score among the points nobody confirmed', () => {
    const list = points(['left', 'left', 'right', 'left']);
    list[1] = { ...list[1]!, decided_by: 'user' };
    const scored = scoreMatch({
      format, start, points: list,
      // The user says it was 2:2 before point 4: one of points 1-3 went the other way.
      anchors: [{ point_id: 'p4', score: { left: 2, right: 2, left_games: 0, right_games: 0 }, source: 'user' }],
    });
    expect(scored.review.map((item) => [item.point_id, item.reason])).toEqual([['p1', 'score_conflict'], ['p3', 'score_conflict']]);
    expect(scored.points[3]!.before).toEqual({ left: 2, right: 2, left_games: 0, right_games: 0 });
  });

  it('shows the score during lets and non-points without changing it', () => {
    const list = points(['left', null, 'right']);
    list[1] = { ...list[1]!, status: 'let' };
    const scored = scoreMatch({ format, start: { left: 5, right: 3, left_games: 1, right_games: 0 }, anchors: [], points: list });
    expect(scored.points.map((entry) => shown(entry.before))).toEqual(['5:3', '6:3', '6:3']);
    expect(scored.review).toEqual([]);
    expect(scored.points[0]!.game).toBe(2);
  });
});
