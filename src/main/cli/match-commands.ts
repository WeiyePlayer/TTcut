import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { evaluateJudgments, judgmentLabelsSchema, scoreMatch, type Match, type ScoredMatch } from '../../domain/match-scoring';
import {
  applyMatchUpdate, createMatch, matchCreateSchema, matchExportPlan, matchQuerySchema, matchUpdateSchema,
  MatchUpdateError, type MatchQuery, type MatchSelection,
} from '../../domain/match-update';
import { CliError } from '../../shared/cli-protocol';
import type { AppSettings, ComponentStatus, HistoryRecordV1 } from '../../shared/contracts';
import { MatchRevisionConflict, type MatchStore } from '../matches';
import { requestIdSchema, stableJson } from './job-commands';
import { jobView, type CliJob, type CliJobManager } from './jobs';
import type { CliHandlers } from './server';

export type MatchCommandDependencies = {
  store: MatchStore;
  manager: CliJobManager;
  openAnalysis(analysisId: string): Promise<HistoryRecordV1>;
  loadConfiguredSettings(): Promise<Partial<AppSettings>>;
  defaultSettings: Readonly<AppSettings>;
  inspectComponents(): Promise<ComponentStatus>;
  now?(): Date;
  createMatchId?(): string;
  createJobId?(): string;
};

const matchIdSchema = z.string().regex(/^match_[a-z0-9-]+$/);

async function requireMatch(deps: MatchCommandDependencies, matchId: unknown): Promise<Match> {
  const id = matchIdSchema.parse(matchId);
  try {
    return await deps.store.open(id);
  } catch {
    throw new CliError('invalid_arguments', `No match ${id}.`);
  }
}

/** Each source's history state now: a re-analysed or deleted video makes the match stale. */
async function sourceStates(deps: MatchCommandDependencies, match: Match) {
  const analyses = new Map<string, HistoryRecordV1['analysis']>();
  const states = await Promise.all(match.sources.map(async (source) => {
    const record = await deps.openAnalysis(source.analysis_id).catch(() => null);
    if (record) analyses.set(source.source_key, record.analysis);
    return {
      ...source,
      video_name: record?.source.name ?? null,
      duration_seconds: record?.analysis.video.duration_seconds ?? null,
      status: !record ? 'missing' as const : record.analyzed_at !== source.analyzed_at ? 'analysis_changed' as const : 'current' as const,
    };
  }));
  return { states, analyses };
}

function matchSummary(match: Match, scored: ScoredMatch) {
  const counted = match.points.filter((point) => point.status === 'counted');
  return {
    match_id: match.match_id,
    revision: match.revision,
    title: match.title,
    players: match.players,
    updated_at: match.updated_at,
    points: counted.length,
    decided: counted.filter((point) => point.winner).length,
    decided_by_user: counted.filter((point) => point.winner && point.decided_by === 'user').length,
    undecided: counted.filter((point) => !point.winner).length,
    review: scored.review.length,
    final: scored.final,
    winner: scored.winner,
  };
}

async function matchView(deps: MatchCommandDependencies, match: Match) {
  const scored = scoreMatch(match);
  const { states: sources } = await sourceStates(deps, match);
  const analysisOf = new Map(match.sources.map((source) => [source.source_key, source.analysis_id]));
  return {
    ...matchSummary(match, scored),
    format: match.format,
    start: match.start,
    sources,
    stale: sources.some((source) => source.status !== 'current'),
    anchors: match.anchors,
    review: scored.review,
    unconfirmed: scored.unconfirmed,
    point_list: match.points.map((point, index) => ({
      point_id: point.point_id,
      number: index + 1,
      analysis_id: analysisOf.get(point.source_key)!,
      source_key: point.source_key,
      rally_id: point.rally_id,
      start_seconds: point.start_seconds,
      end_seconds: point.end_seconds,
      bounce_count: point.bounce_count,
      status: point.status,
      winner: point.winner,
      decided_by: point.decided_by,
      judged_by: point.judged_by ?? null,
      note: point.note ?? null,
      before: scored.points[index]!.before,
      game: scored.points[index]!.game,
    })),
  };
}

async function selection(deps: MatchCommandDependencies, match: Match, query: MatchQuery): Promise<MatchSelection> {
  const { states: sources, analyses } = await sourceStates(deps, match);
  const stale = sources.filter((source) => source.status !== 'current');
  if (stale.length) {
    throw new CliError('conflict', 'An analysis of this match changed or is gone; create the match again from the current analyses.', {
      reason: 'match_stale', sources: stale.map(({ source_key, analysis_id, status }) => ({ source_key, analysis_id, status })),
    });
  }
  const settings = { ...deps.defaultSettings, ...await deps.loadConfiguredSettings() };
  return matchExportPlan(match, scoreMatch(match), query, settings, analyses);
}

/** Builds a match export's plan from the match as it is now; used again when the job resumes after a review. */
export function matchPlanBuilder(deps: MatchCommandDependencies) {
  return async (matchId: string, query: MatchQuery) => selection(deps, await deps.store.open(matchId), query);
}

export function createMatchCommandHandlers(deps: MatchCommandDependencies): CliHandlers {
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  return {
    async 'matches.create'(args) {
      const request = matchCreateSchema.parse(args);
      const records = await Promise.all(request.analysis_ids.map(async (id) => {
        try {
          return await deps.openAnalysis(id);
        } catch {
          throw new CliError('invalid_arguments', `Analysis ${id} is not in TTcut's history, or its source video is gone.`);
        }
      }));
      const match = createMatch(request, records.map((record) => ({ analysis_id: record.id, analyzed_at: record.analyzed_at, rallies: record.analysis.rallies })),
        deps.createMatchId?.() ?? `match_${randomUUID()}`, now());
      await deps.store.create(match);
      return matchView(deps, match);
    },

    async 'matches.list'() {
      return { matches: (await deps.store.list()).map((match) => matchSummary(match, scoreMatch(match))) };
    },

    async 'matches.show'(args) {
      const { match_id: matchId } = z.object({ match_id: matchIdSchema }).strict().parse(args);
      return matchView(deps, await requireMatch(deps, matchId));
    },

    async 'matches.update'(args) {
      const { match_id: matchId, ...rest } = args;
      const update = matchUpdateSchema.parse(rest);
      const match = await requireMatch(deps, matchId);
      const durations = new Map((await sourceStates(deps, match)).states.filter((source) => source.duration_seconds !== null).map((source) => [source.source_key, source.duration_seconds!]));
      try {
        const { base_revision: base, ...change } = update;
        const result = await deps.store.update(match.match_id, base, (current) => applyMatchUpdate(current, change, durations, now()));
        const view = await matchView(deps, result.match);
        // Outputs that waited for this review run again now.
        await deps.manager.matchChanged(result.match.match_id);
        return { ...result.report, ...view };
      } catch (error) {
        if (error instanceof MatchRevisionConflict) {
          throw new CliError('conflict', `The match changed since revision ${update.base_revision}; it is now ${error.currentRevision}. Show it again and reapply the change.`, { reason: 'match_changed', current_revision: error.currentRevision });
        }
        if (error instanceof MatchUpdateError) {
          throw new CliError('invalid_arguments', `Nothing was changed: ${error.reason} (${error.detail}).`, { reason: error.reason, detail: error.detail });
        }
        throw error;
      }
    },

    /** What needs a decision, with the times to look at. */
    async 'matches.review'(args) {
      const { match_id: matchId } = z.object({ match_id: matchIdSchema }).strict().parse(args);
      const view = await matchView(deps, await requireMatch(deps, matchId));
      const points = new Map(view.point_list.map((point) => [point.point_id, point]));
      return {
        match_id: view.match_id,
        revision: view.revision,
        players: view.players,
        items: view.review.map((item) => {
          const point = points.get(item.point_id)!;
          return { ...item, analysis_id: point.analysis_id, rally_id: point.rally_id, start_seconds: point.start_seconds, end_seconds: point.end_seconds, winner: point.winner, decided_by: point.decided_by, note: point.note };
        }),
        unconfirmed: view.unconfirmed,
      };
    },

    /** Winners compared with human labels, per model: for evaluating judging, never a pass mark. */
    async 'matches.evaluate'(args) {
      const { match_id: matchId, labels } = z.object({ match_id: matchIdSchema, labels: z.unknown() }).strict().parse(args);
      const match = await requireMatch(deps, matchId);
      return { match_id: match.match_id, revision: match.revision, ...evaluateJudgments(match, judgmentLabelsSchema.parse(labels)) };
    },

    /** The export plan a query gives, without rendering: for checking, or to edit and render yourself. */
    async 'matches.plan'(args) {
      const { match_id: matchId, ...rest } = args;
      const match = await requireMatch(deps, matchId);
      return { match_id: match.match_id, revision: match.revision, ...await selection(deps, match, matchQuerySchema.parse(rest)) };
    },

    /** Renders a query as a job. A scoreboard output waits for review and continues by itself after it. */
    async 'matches.export'(args) {
      const { match_id: matchId, request_id: rawRequestId, ...rest } = args;
      const query = matchQuerySchema.parse(rest);
      const requestId = rawRequestId === undefined ? null : requestIdSchema.parse(rawRequestId);
      const match = await requireMatch(deps, matchId);
      const fingerprint = createHash('sha256').update(stableJson({ match_export: { match_id: match.match_id, query } })).digest('hex');
      if (requestId) {
        const existing = deps.manager.findByRequestId(requestId);
        if (existing && existing.fingerprint === fingerprint) return { duplicate: true, ...jobView(existing) };
        if (existing) throw new CliError('conflict', `Request ID ${requestId} was already used for a different job.`, { job_id: existing.id });
      }
      if (!(await deps.inspectComponents()).media.available) throw new CliError('capability_missing', 'The media component is not available. Run "ttcut doctor".');
      // Refuses a stale match now rather than in the job.
      const preview = await selection(deps, match, query);
      const first = await deps.openAnalysis(match.sources[0]!.analysis_id);
      const created = now();
      const job: CliJob = {
        schema_version: 1,
        id: deps.createJobId?.() ?? `job_${randomUUID()}`,
        request_id: requestId,
        fingerprint,
        created_at: created,
        updated_at: created,
        finished_at: null,
        status: 'queued',
        request: null,
        select: null,
        settings: null,
        match_export: { match_id: match.match_id, query },
        rejected_inputs: [],
        items: [{
          path: first.analysis.source_video?.path ?? first.source.path,
          name: preview.plan?.outputs[0]!.label ?? query.label ?? match.title ?? match.match_id,
          size: first.source.size,
          modified_ms: first.source.modified_time_ms,
          index: 1,
          output_id: 'match',
          status: 'pending',
          stage: null,
          percent: null,
          analysis_id: null,
          rally_count: null,
          matched_rallies: preview.selected.length,
          unknown_bounce_rallies: preview.bounces_unknown.length,
          selection: null,
          output_path: null,
          skip_reason: null,
          warning: null,
          error: null,
        }],
        merged: null,
        waiting_for: null,
        cancel_requested: false,
      };
      await deps.manager.submit(job);
      return { duplicate: false, ...jobView(job) };
    },
  };
}
