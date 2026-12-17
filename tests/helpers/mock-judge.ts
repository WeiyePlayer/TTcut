import type { MatchSide } from '../../src/domain/match-scoring';

/**
 * A stand-in for a vision agent (plan §3.1 step 4): answers from human
 * labels, and can be told to get points wrong, leave them undecided, name a
 * point that does not exist or send an old revision. Tests use it to check
 * that TTcut's own checks catch what a real model might do, without
 * depending on any model.
 */
export type MockJudgeFaults = {
  wrong?: string[];
  undecided?: string[];
  /** Point IDs that are not in the match, sent along with the real ones. */
  outOfRange?: string[];
  staleRevision?: boolean;
};

export function mockJudgeUpdate(
  labels: ReadonlyMap<string, MatchSide>,
  revision: number,
  faults: MockJudgeFaults = {},
  model = 'mock-vision-1',
) {
  const flip = (side: MatchSide): MatchSide => (side === 'left' ? 'right' : 'left');
  const judgments = [...labels].map(([pointId, winner]) => ({
    point_id: pointId,
    winner: faults.undecided?.includes(pointId) ? null : faults.wrong?.includes(pointId) ? flip(winner) : winner,
    by: 'agent' as const,
    judged_by: model,
    note: faults.undecided?.includes(pointId) ? 'Last bounce hidden by a player.' : 'Last frames show where the ball ended.',
  }));
  for (const pointId of faults.outOfRange ?? []) judgments.push({ point_id: pointId, winner: 'left', by: 'agent', judged_by: model, note: '' });
  return { base_revision: faults.staleRevision ? revision - 1 : revision, judgments };
}
