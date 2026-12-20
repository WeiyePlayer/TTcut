import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CliError } from '../../shared/cli-protocol';
import { createCustomClipDraft, customExportSegments } from '../../domain/custom-clips';
import { exportExclusions, usesFastRollTiers } from '../../domain/segments';
import {
  customEditorDraftSchema, hasBounceCounts, rallyRecognitionMethod,
  type AppSettings, type ComponentStatus, type CustomEditorDraft, type HistoryRecordV1, type Rally,
} from '../../shared/contracts';
import {
  exportPlanSchema, planConflicts, planScoreConflicts,
  type ExportPlan, type PlanConflict, type PlanMatchState, type PlanReviewBlock, type PlanSourceState,
} from '../../shared/export-plan';
import { requestIdSchema, stableJson } from './job-commands';
import { jobView, type CliJob, type CliJobManager } from './jobs';
import type { CliHandlers } from './server';

export type LibraryCommandDependencies = {
  manager: CliJobManager;
  /** Analyses shown in TTcut's history, newest first, with whether their source is still there. */
  listAnalyses(): Promise<Array<{ record: HistoryRecordV1; sourceStatus: 'available' | 'missing' | 'changed' }>>;
  openAnalysis(analysisId: string): Promise<HistoryRecordV1>;
  loadConfiguredSettings(): Promise<Partial<AppSettings>>;
  defaultSettings: Readonly<AppSettings>;
  inspectComponents(): Promise<ComponentStatus>;
  /** Saves a whole draft if the stored revision is still `expectedRevision`; returns the new revision. */
  saveDraft(analysisId: string, draft: CustomEditorDraft, expectedRevision: number | null): Promise<number>;
  /** The analysis whose custom edit the desktop window has loaded, if any. */
  desktopEditingAnalysis(): string | null;
  /** The scored matches an output's scores come from. */
  planMatchStates(plan: ExportPlan, outputId: string): Promise<Map<string, PlanMatchState>>;
  now?(): Date;
  createJobId?(): string;
};

const analysisIdSchema = z.string().uuid();
const roll = z.number().finite().min(0).max(30);
const draftSaveSchema = z.object({
  analysis_id: analysisIdSchema,
  /** The revision the draft was read at; null when `drafts show` reported no saved draft. */
  base_revision: z.number().int().positive().nullable(),
  draft: customEditorDraftSchema,
}).strict();
const ralliesArgsSchema = z.object({
  analysis_id: analysisIdSchema,
  bounces: z.object({ op: z.enum(['gt', 'gte']), value: z.number().int().min(0).max(999) }).strict().optional(),
  pre_roll_seconds: roll.optional(),
  post_roll_seconds: roll.optional(),
}).strict();

function rallyBounces(rally: Rally): number | null {
  return 'bounce_count' in rally && typeof rally.bounce_count === 'number' ? rally.bounce_count : null;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

async function openOrNull(deps: LibraryCommandDependencies, analysisId: string): Promise<HistoryRecordV1 | null> {
  try {
    return await deps.openAnalysis(analysisId);
  } catch {
    return null;
  }
}

type Problem = { code: string; message: string; source_key?: string; output_id?: string; conflicts?: PlanConflict[] };

/** Validates a plan against history now: what `exports check` shows and `exports render` requires. */
async function checkPlan(rawPlan: unknown, deps: LibraryCommandDependencies) {
  const plan = exportPlanSchema.parse(rawPlan);
  const problems: Problem[] = [];
  const records = new Map<string, HistoryRecordV1>();
  for (const source of plan.sources) {
    const record = await openOrNull(deps, source.analysis_id);
    if (record) records.set(source.source_key, record);
    else problems.push({ code: 'analysis_not_found', source_key: source.source_key, message: `Analysis ${source.analysis_id} is not in TTcut's history, or its source video is gone.` });
  }
  const states = new Map<string, PlanSourceState>([...records].map(([key, record]) => [key, {
    analyzed_at: record.analyzed_at, draft_revision: record.draft_revision ?? null, duration_seconds: record.analysis.video.duration_seconds,
  }]));
  const outputs = await Promise.all(plan.outputs.map(async (output) => {
    const segments = output.segment_ids.map((id) => plan.segments.find((segment) => segment.segment_id === id)!);
    const usable = segments.every((segment) => states.has(segment.source_key));
    const scores = usable ? planScoreConflicts(plan, output.output_id, await deps.planMatchStates(plan, output.output_id)) : { conflicts: [], blocked: [] as PlanReviewBlock[] };
    const conflicts = usable ? [...planConflicts(plan, output.output_id, states), ...scores.conflicts] : [];
    if (conflicts.length) problems.push({ code: 'plan_stale', output_id: output.output_id, conflicts, message: `Output ${output.output_id} no longer matches its sources.` });
    // A rally split or repeated is still one rally.
    const rallies = new Set(segments.filter((segment) => segment.rally_id).map((segment) => `${segment.source_key}\u0000${segment.rally_id}`));
    const first = records.get(segments[0]!.source_key);
    return {
      output_id: output.output_id,
      label: output.label,
      segments: segments.length,
      rallies: rallies.size,
      duration_seconds: round(segments.reduce((sum, segment) => sum + segment.end_seconds - segment.start_seconds, 0)),
      sources: [...new Set(segments.map((segment) => segment.source_key))],
      saved_next_to: first ? first.analysis.source_video?.path ?? first.source.path : null,
      scoreboard: output.scoreboard ? output.scoreboard.style : null,
      // Scores that wait for a winner to be decided: this output is held until the match is reviewed.
      blocked_by_review: scores.blocked,
    };
  }));
  if (!(await deps.inspectComponents()).media.available) problems.push({ code: 'media_component_missing', message: 'The media component is not available. Run "ttcut doctor".' });
  return { plan, records, view: { ready: problems.length === 0, problems, outputs } };
}

async function requireAnalysis(deps: LibraryCommandDependencies, analysisId: string): Promise<HistoryRecordV1> {
  const record = await openOrNull(deps, analysisId);
  if (!record) throw new CliError('invalid_arguments', `Analysis ${analysisId} is not in TTcut's history, or its source video is gone.`);
  return record;
}

/** What the desktop's custom page starts from when a video has no saved draft. */
function initialDraft(record: HistoryRecordV1, settings: Pick<AppSettings, 'pre_roll_seconds' | 'post_roll_seconds'>): CustomEditorDraft {
  const { analysis } = record;
  return {
    schema_version: 1,
    clips: createCustomClipDraft(analysis.rallies, settings.pre_roll_seconds, settings.post_roll_seconds,
      analysis.video.duration_seconds, analysis.video.fps, rallyRecognitionMethod(analysis), exportExclusions(analysis),
      usesFastRollTiers(analysis)),
    playbackMode: 'source',
    outputs: { combined_video: true, rally_videos: false, premiere_xml: false },
  };
}

export function createLibraryCommandHandlers(deps: LibraryCommandDependencies): CliHandlers {
  return {
    async 'drafts.show'(rawArgs) {
      const { analysis_id: analysisId } = z.object({ analysis_id: analysisIdSchema }).strict().parse(rawArgs);
      const record = await requireAnalysis(deps, analysisId);
      const stored = record.custom_editor_draft ?? null;
      const draft = stored ?? initialDraft(record, { ...deps.defaultSettings, ...await deps.loadConfiguredSettings() });
      return {
        analysis_id: record.id,
        analyzed_at: record.analyzed_at,
        // Pass this back as base_revision when saving.
        revision: record.draft_revision ?? null,
        saved_at: record.draft_saved_at ?? null,
        stored: stored !== null,
        editing_in_desktop: deps.desktopEditingAnalysis() === record.id,
        draft,
        // Selected clips as they would be exported, for building an export plan with this draft_revision.
        selected_segments: customExportSegments(draft.clips).map((segment) => ({
          clip_id: segment.clip_id,
          rally_id: 'rally_id' in segment ? segment.rally_id : null,
          start_seconds: segment.start_time_seconds,
          end_seconds: segment.end_time_seconds,
        })),
      };
    },

    async 'drafts.save'(rawArgs) {
      const args = draftSaveSchema.parse(rawArgs);
      if (deps.desktopEditingAnalysis() === args.analysis_id) {
        // The window would autosave its own copy over this one.
        throw new CliError('conflict', 'This video is open in TTcut\'s custom editor. Ask the user to leave it (open another video or start a new one), then read the draft again.', { reason: 'editing_in_desktop' });
      }
      await requireAnalysis(deps, args.analysis_id);
      try {
        const revision = await deps.saveDraft(args.analysis_id, args.draft, args.base_revision);
        return { analysis_id: args.analysis_id, revision };
      } catch (error) {
        if (error instanceof Error && error.message === 'DRAFT_REVISION_CONFLICT') {
          const current = (error as { currentRevision?: number | null }).currentRevision ?? null;
          throw new CliError('conflict', `The draft changed since revision ${args.base_revision ?? 'none'}; it is now ${current ?? 'none'}. Read it again and reapply the change.`, { reason: 'draft_changed', current_revision: current });
        }
        if (error instanceof Error && /^INVALID_CUSTOM_(DRAFT|SEGMENTS)$/.test(error.message)) {
          throw new CliError('invalid_arguments', `The draft is not valid for this video (${error.message}): clips must lie within the video, detected clips must name its rallies, and exactly one of combined_video or rally_videos/premiere_xml is chosen.`);
        }
        throw error;
      }
    },

    async 'analyses.list'() {
      const entries = await deps.listAnalyses();
      return {
        analyses: entries.filter(({ record }) => record.visible_in_history !== false).map(({ record, sourceStatus }) => ({
          analysis_id: record.id,
          analyzed_at: record.analyzed_at,
          video_name: record.source.name,
          video_path: record.source.path,
          source_status: sourceStatus,
          duration_seconds: record.analysis.video.duration_seconds,
          rally_count: record.analysis.rallies.length,
          has_bounce_counts: hasBounceCounts(record.analysis),
          draft_revision: record.draft_revision ?? null,
        })),
      };
    },

    async 'rallies.list'(rawArgs) {
      const args = ralliesArgsSchema.parse(rawArgs);
      const record = await openOrNull(deps, args.analysis_id);
      if (!record) throw new CliError('invalid_arguments', `Analysis ${args.analysis_id} is not in TTcut's history, or its source video is gone.`);
      const counted = hasBounceCounts(record.analysis);
      if (args.bounces && !counted) {
        throw new CliError('capability_missing', 'This analysis has no bounce counts (fast mode or duration-based recognition). Analyse it again in standard mode to filter by bounces.', { reason: 'bounces_unavailable' });
      }
      const configured = { ...deps.defaultSettings, ...await deps.loadConfiguredSettings() };
      const pre = args.pre_roll_seconds ?? configured.pre_roll_seconds;
      const post = args.post_roll_seconds ?? configured.post_roll_seconds;
      const duration = record.analysis.video.duration_seconds;
      const rallies = record.analysis.rallies.filter((rally) => {
        if (!args.bounces) return true;
        const bounces = rallyBounces(rally);
        return bounces !== null && (args.bounces.op === 'gt' ? bounces > args.bounces.value : bounces >= args.bounces.value);
      });
      return {
        analysis_id: record.id,
        analyzed_at: record.analyzed_at,
        draft_revision: record.draft_revision ?? null,
        video_name: record.source.name,
        duration_seconds: duration,
        recognition: rallyRecognitionMethod(record.analysis),
        has_bounce_counts: counted,
        rally_count: record.analysis.rallies.length,
        matched: rallies.length,
        rolls: { pre_roll_seconds: pre, post_roll_seconds: post },
        rallies: rallies.map((rally) => ({
          rally_id: rally.id,
          index: rally.index,
          start_seconds: rally.start_time_seconds,
          end_seconds: rally.end_time_seconds,
          duration_seconds: round(rally.end_time_seconds - rally.start_time_seconds),
          bounce_count: counted ? rallyBounces(rally) : null,
          // One segment per rally with the rolls applied; neighbours may overlap, which a plan allows.
          cut: { start_seconds: round(Math.max(0, rally.start_time_seconds - pre)), end_seconds: round(Math.min(duration, rally.end_time_seconds + post)) },
        })),
      };
    },

    async 'exports.check'(args) {
      const { plan: rawPlan, ...rest } = args;
      if (Object.keys(rest).length) throw new CliError('invalid_arguments', 'exports check takes only a plan.');
      return (await checkPlan(rawPlan, deps)).view;
    },

    async 'exports.render'(args) {
      const { plan: rawPlan, request_id: rawRequestId, ...rest } = args;
      if (Object.keys(rest).length) throw new CliError('invalid_arguments', 'exports render takes a plan and an optional request ID.');
      const requestId = rawRequestId === undefined ? null : requestIdSchema.parse(rawRequestId);
      const checked = await checkPlan(rawPlan, deps);
      // The same plan with the same revisions is the same work.
      const fingerprint = createHash('sha256').update(stableJson({ export_plan: checked.plan })).digest('hex');
      if (requestId) {
        const existing = deps.manager.findByRequestId(requestId);
        if (existing && existing.fingerprint === fingerprint) return { duplicate: true, ...jobView(existing) };
        if (existing) throw new CliError('conflict', `Request ID ${requestId} was already used for a different job.`, { job_id: existing.id });
      }
      if (!checked.view.ready) {
        const codes = new Set(checked.view.problems.map((problem) => problem.code));
        const code = codes.has('plan_stale') ? 'conflict' : codes.has('media_component_missing') ? 'capability_missing' : 'invalid_arguments';
        throw new CliError(code, checked.view.problems.map((problem) => problem.message).join(' '), { problems: checked.view.problems });
      }
      const plan: ExportPlan = checked.plan;
      const now = (deps.now?.() ?? new Date()).toISOString();
      const job: CliJob = {
        schema_version: 1,
        id: deps.createJobId?.() ?? `job_${randomUUID()}`,
        request_id: requestId,
        fingerprint,
        created_at: now,
        updated_at: now,
        finished_at: null,
        status: 'queued',
        request: null,
        select: null,
        settings: null,
        export_plan: plan,
        rejected_inputs: [],
        items: plan.outputs.map((output, index) => {
          const record = checked.records.get(plan.segments.find((segment) => segment.segment_id === output.segment_ids[0])!.source_key)!;
          return {
            path: record.analysis.source_video?.path ?? record.source.path,
            name: output.label,
            size: record.source.size,
            modified_ms: record.source.modified_time_ms,
            index: index + 1,
            output_id: output.output_id,
            // Rendered once its scores are known; the other outputs go ahead.
            status: checked.view.outputs[index]!.blocked_by_review.length ? 'blocked_by_review' : 'pending',
            stage: null,
            percent: null,
            analysis_id: null,
            rally_count: null,
            matched_rallies: checked.view.outputs[index]!.rallies,
            unknown_bounce_rallies: null,
            selection: null,
            output_path: null,
            skip_reason: null,
            warning: null,
            error: null,
          };
        }),
        merged: null,
        waiting_for: null,
        cancel_requested: false,
      };
      await deps.manager.submit(job);
      return { duplicate: false, ...jobView(job) };
    },
  };
}
