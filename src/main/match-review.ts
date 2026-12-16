import { ipcMain } from 'electron';
import { scoreMatch } from '../domain/match-scoring';
import { applyMatchUpdate } from '../domain/match-update';
import type { MatchPointDecision, MatchReviewSummary } from '../shared/agent';
import type { HistoryRecordV1 } from '../shared/contracts';
import { IPC } from '../shared/ipc';
import type { MatchStore } from './matches';

export type MatchReviewDependencies = {
  store(): MatchStore;
  openRecord(analysisId: string): Promise<HistoryRecordV1>;
  /** A JPEG of the video at that time. */
  extractFrame(videoPath: string, seconds: number): Promise<string>;
  registerImage(filePath: string): string;
  unregister(mediaUrl: string): void;
};

/** Matches with points that need the user, oldest point first. */
export async function listMatchReviews(deps: MatchReviewDependencies): Promise<MatchReviewSummary[]> {
  const summaries: MatchReviewSummary[] = [];
  for (const match of await deps.store().list()) {
    const scored = scoreMatch(match);
    if (scored.review.length === 0) continue;
    const names = new Map<string, string | null>();
    for (const source of match.sources) names.set(source.source_key, await deps.openRecord(source.analysis_id).then((record) => record.source.name, () => null));
    const points = new Map(match.points.map((point) => [point.point_id, point]));
    const seen = new Set<string>();
    summaries.push({
      match_id: match.match_id, revision: match.revision, title: match.title,
      players: { left: match.players.left.name, right: match.players.right.name },
      // One entry per point: a point may be both undecided and in a conflict.
      items: scored.review.filter((item) => !seen.has(item.point_id) && seen.add(item.point_id)).map((item) => {
        const point = points.get(item.point_id)!;
        return {
          point_id: item.point_id, number: item.number, reason: item.reason, video_name: names.get(point.source_key) ?? null,
          start_seconds: point.start_seconds, end_seconds: point.end_seconds,
          winner: point.decided_by === 'agent' ? point.winner : null, note: point.note ?? null,
        };
      }),
    });
  }
  return summaries;
}

/** Records the user's decision; a decision made on an older revision is refused. */
export async function decideMatchPoint(deps: MatchReviewDependencies, decision: MatchPointDecision): Promise<{ revision: number }> {
  const judgment = decision.decision === 'left' || decision.decision === 'right'
    ? { point_id: decision.point_id, winner: decision.decision, status: 'counted' as const, by: 'user' as const }
    : { point_id: decision.point_id, winner: null, status: decision.decision, by: 'user' as const };
  const result = await deps.store().update(decision.match_id, decision.revision, (current) => applyMatchUpdate(current, { judgments: [judgment] }, new Map(), new Date().toISOString()));
  return { revision: result.match.revision };
}

export function registerMatchReviewIpc(deps: MatchReviewDependencies): void {
  let frameUrl: string | null = null;
  ipcMain.handle(IPC.matchReviews, () => listMatchReviews(deps));
  ipcMain.handle(IPC.matchDecide, (_event, value: unknown) => {
    const input = value as Partial<MatchPointDecision> | null;
    if (!input || typeof input.match_id !== 'string' || typeof input.point_id !== 'string' || !Number.isInteger(input.revision)
      || !['left', 'right', 'let', 'not_a_point'].includes(String(input.decision))) throw new Error('INVALID_INPUT');
    return decideMatchPoint(deps, input as MatchPointDecision);
  });
  ipcMain.handle(IPC.matchPointFrame, async (_event, matchId: unknown, pointId: unknown) => {
    if (typeof matchId !== 'string' || typeof pointId !== 'string') throw new Error('INVALID_INPUT');
    const match = await deps.store().open(matchId);
    const point = match.points.find((candidate) => candidate.point_id === pointId);
    const source = match.sources.find((candidate) => candidate.source_key === point?.source_key);
    if (!point || !source) throw new Error('INVALID_INPUT');
    const record = await deps.openRecord(source.analysis_id);
    // Just after the rally ends: where the ball went decides the point.
    const frame = await deps.extractFrame(record.analysis.video.path, point.end_seconds + 0.3);
    if (frameUrl) deps.unregister(frameUrl);
    frameUrl = deps.registerImage(frame);
    return frameUrl;
  });
}
