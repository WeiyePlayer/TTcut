import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cliJobRequestSchema, effectiveSelect, mergedOutputSupported } from '../../domain/cli-jobs';
import { JobSettingsConflict, resolveJobSettings } from '../../domain/job-settings';
import { CliError } from '../../shared/cli-protocol';
import type { AppSettings, ComponentStatus } from '../../shared/contracts';
import type { CliHandlers } from './server';
import { jobView, type CliJob, type CliJobManager } from './jobs';
import { resolveJobInputs } from './job-inputs';

export type JobCommandDependencies = {
  manager: CliJobManager;
  loadConfiguredSettings(): Promise<Partial<AppSettings>>;
  defaultSettings: Readonly<AppSettings>;
  inspectComponents(): Promise<ComponentStatus>;
  platform?: NodeJS.Platform;
  now?(): Date;
  createJobId?(): string;
};

type Problem = { code: string; message: string };

const requestIdSchema = z.string().min(1).max(128).regex(/^[\w.:-]+$/);
const jobIdSchema = z.object({ job_id: z.string().regex(/^job_[a-z0-9-]+$/) }).strict();

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function planJob(rawArgs: Record<string, unknown>, deps: JobCommandDependencies) {
  const request = cliJobRequestSchema.parse(rawArgs);
  let settings;
  try {
    settings = resolveJobSettings(await deps.loadConfiguredSettings(), request.settings, deps.defaultSettings as AppSettings);
  } catch (error) {
    if (error instanceof JobSettingsConflict) throw new CliError('conflict', error.message, { reason: error.reason });
    throw error;
  }
  const select = effectiveSelect(request);
  const problems: Problem[] = [];
  const notes: string[] = [];
  if (request.settings.calibration_method === 'manual') {
    problems.push({ code: 'manual_calibration_unavailable', message: 'Manual table corners cannot be given through the CLI yet. Calibrate in TTcut, or allow automatic calibration.' });
  } else if (settings.effective_settings.calibration_method === 'manual') {
    notes.push('batch_calibrates_automatically');
  }
  if (request.output === 'merged' && !mergedOutputSupported(select, settings.effective_settings.highlight)) {
    problems.push({ code: 'merged_bounce_condition_unavailable', message: 'A merged video supports more than 3, 5 or 7 bounces for now. Use separate outputs for other counts.' });
  }
  const components = await deps.inspectComponents();
  if (!components.analysis.available) problems.push({ code: 'analysis_component_missing', message: 'The analysis component is not available. Run "ttcut doctor".' });
  if (select !== 'analyze_only' && !components.media.available) problems.push({ code: 'media_component_missing', message: 'The media component is not available. Run "ttcut doctor".' });
  const { files, rejected } = await resolveJobInputs(request.inputs, request.recursive, deps.platform);
  if (files.length === 0) problems.push({ code: 'no_videos', message: 'No MP4 or MOV video was found in the inputs.' });
  return {
    request,
    select,
    settings,
    files,
    rejected,
    view: {
      ready: problems.length === 0,
      problems,
      notes,
      select,
      output: request.output,
      destination: 'next_to_source',
      inputs: {
        count: files.length,
        total_bytes: files.reduce((sum, file) => sum + file.size, 0),
        files: files.map((file, index) => ({ index: index + 1, name: file.name, path: file.path, size: file.size })),
        rejected,
      },
      effective_settings: settings.effective_settings,
      sources: settings.sources,
      overrides: settings.overrides,
    },
  };
}

function requireJob(deps: JobCommandDependencies, args: Record<string, unknown>): CliJob {
  const { job_id: id } = jobIdSchema.parse(args);
  const job = deps.manager.get(id);
  if (!job) throw new CliError('invalid_arguments', `No job ${id}.`);
  return job;
}

export function createJobCommandHandlers(deps: JobCommandDependencies): CliHandlers {
  return {
    async 'jobs.plan'(args) {
      return (await planJob(args, deps)).view;
    },

    async 'jobs.submit'(args) {
      const { request_id: rawRequestId, ...rest } = args;
      const requestId = rawRequestId === undefined ? null : requestIdSchema.parse(rawRequestId);
      const plan = await planJob(rest, deps);
      const fingerprint = createHash('sha256').update(stableJson({ request: plan.request, files: plan.files.map((file) => [file.path, file.size, file.modified_ms]) })).digest('hex');
      if (requestId) {
        const existing = deps.manager.findByRequestId(requestId);
        // A repeated submit returns the job it already created; a different job under the same ID is refused.
        if (existing && existing.fingerprint === fingerprint) return { duplicate: true, ...jobView(existing) };
        if (existing) throw new CliError('conflict', `Request ID ${requestId} was already used for a different job.`, { job_id: existing.id });
      }
      if (!plan.view.ready) {
        const missing = plan.view.problems.some((problem) => problem.code !== 'no_videos');
        throw new CliError(missing ? 'capability_missing' : 'invalid_arguments', plan.view.problems.map((problem) => problem.message).join(' '), { problems: plan.view.problems, rejected: plan.rejected });
      }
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
        request: plan.request,
        select: plan.select,
        settings: plan.settings,
        rejected_inputs: plan.rejected,
        items: plan.files.map((file, index) => ({
          ...file,
          index: index + 1,
          status: 'pending',
          stage: null,
          percent: null,
          analysis_id: null,
          rally_count: null,
          matched_rallies: null,
          unknown_bounce_rallies: null,
          selection: null,
          output_path: null,
          skip_reason: null,
          warning: null,
          error: null,
        })),
        merged: plan.request.output === 'merged' ? { status: 'pending', output_path: null, error: null } : null,
        waiting_for: null,
        cancel_requested: false,
      };
      await deps.manager.submit(job);
      return { duplicate: false, notes: plan.view.notes, ...jobView(job) };
    },

    'jobs.list'() {
      return {
        jobs: deps.manager.list().map((job) => {
          const view = jobView(job);
          return { job_id: view.job_id, status: view.status, created_at: view.created_at, finished_at: view.finished_at, progress: view.progress, next_action: view.next_action };
        }),
      };
    },

    'jobs.status'(args) {
      return jobView(requireJob(deps, args));
    },

    async 'jobs.cancel'(args) {
      const job = requireJob(deps, args);
      // Stops only this job. Source videos, drafts and finished outputs stay.
      return jobView((await deps.manager.cancel(job.id))!);
    },

    async 'jobs.retry'(args) {
      const { item, ...rest } = args;
      const job = requireJob(deps, rest);
      const itemIndex = item === undefined ? undefined : z.number().int().positive().parse(item);
      if (itemIndex !== undefined && !job.items.some((candidate) => candidate.index === itemIndex)) {
        throw new CliError('invalid_arguments', `Job ${job.id} has no item ${itemIndex}.`);
      }
      if (job.status === 'queued' || job.status === 'running') throw new CliError('conflict', `Job ${job.id} is still ${job.status}.`);
      return jobView((await deps.manager.retry(job.id, itemIndex))!);
    },
  };
}
