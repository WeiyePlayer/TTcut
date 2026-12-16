import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cliJobRequestSchema, effectiveSelect } from '../../domain/cli-jobs';
import { JobSettingsConflict, resolveJobSettings } from '../../domain/job-settings';
import { CliError } from '../../shared/cli-protocol';
import type { AppSettings, ComponentStatus } from '../../shared/contracts';
import type { CliHandlers } from './server';
import { jobView, type CliJob, type CliJobManager, type PhoneTarget } from './jobs';
import { resolveJobInputs } from './job-inputs';

export type JobCommandDependencies = {
  manager: CliJobManager;
  loadConfiguredSettings(): Promise<Partial<AppSettings>>;
  defaultSettings: Readonly<AppSettings>;
  inspectComponents(): Promise<ComponentStatus>;
  platform?: NodeJS.Platform;
  now?(): Date;
  createJobId?(): string;
  /** The videos a phone import copied, and the phone they go back to. */
  phoneImport?(importId: string): { paths: string[]; target: PhoneTarget | null };
};

const phoneArgsSchema = z.object({
  phone_import: z.string().regex(/^pimp_[a-z0-9]+$/).optional(),
  /** false: the finished videos stay on the computer only. */
  send_to_phone: z.boolean().optional(),
}).strict();

/** Takes the phone options off a job request and turns an import into its input paths. */
function phoneSource(rawArgs: Record<string, unknown>, deps: JobCommandDependencies) {
  const { phone_import: importRaw, send_to_phone: sendRaw, ...rest } = rawArgs;
  const phone = phoneArgsSchema.parse({ phone_import: importRaw, send_to_phone: sendRaw });
  if (!phone.phone_import) {
    if (phone.send_to_phone !== undefined) throw new CliError('invalid_arguments', 'send_to_phone goes with phone_import; use "ttcut phone send" for other jobs.');
    return { args: rest, phone: null };
  }
  if (Array.isArray(rest.inputs) && rest.inputs.length) throw new CliError('invalid_arguments', 'Give either input paths or phone_import, not both.');
  if (!deps.phoneImport) throw new CliError('capability_missing', 'Phone transfer is not available in this TTcut.');
  const resolved = deps.phoneImport(phone.phone_import);
  const target = phone.send_to_phone === false ? null : resolved.target;
  return {
    args: { ...rest, inputs: resolved.paths },
    phone: { import_id: phone.phone_import, target, computer_only: phone.send_to_phone === false },
  };
}

type Problem = { code: string; message: string };

export const requestIdSchema = z.string().min(1).max(128).regex(/^[\w.:-]+$/);
const jobIdSchema = z.object({ job_id: z.string().regex(/^job_[a-z0-9-]+$/) }).strict();

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function planJob(allArgs: Record<string, unknown>, deps: JobCommandDependencies) {
  const { args: rawArgs, phone } = phoneSource(allArgs, deps);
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
  if (request.settings.calibration_method === 'manual' && settings.effective_settings.analysis_mode !== 'fast') {
    notes.push('manual_calibration_waits_for_corners');
  } else if (settings.effective_settings.calibration_method === 'manual') {
    notes.push('batch_calibrates_automatically');
  }
  const components = await deps.inspectComponents();
  if (!components.analysis.available) problems.push({ code: 'analysis_component_missing', message: 'The analysis component is not available. Run "ttcut doctor".' });
  if (select !== 'analyze_only' && !components.media.available) problems.push({ code: 'media_component_missing', message: 'The media component is not available. Run "ttcut doctor".' });
  const { files, rejected } = await resolveJobInputs(request.inputs, request.recursive, deps.platform);
  if (files.length === 0) problems.push({ code: 'no_videos', message: 'No MP4 or MOV video was found in the inputs.' });
  if (phone && !phone.target && !phone.computer_only) notes.push('phone_send_target_unknown');
  return {
    request,
    select,
    settings,
    files,
    rejected,
    phone,
    view: {
      ready: problems.length === 0,
      problems,
      notes,
      select,
      output: request.output,
      destination: 'next_to_source',
      ...(phone ? { phone: { import_id: phone.import_id, send_back_to: phone.target ? { phone: phone.target.label, storage: phone.target.storage_label } : null } } : {}),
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
      const fingerprint = createHash('sha256').update(stableJson({
        request: plan.request,
        files: plan.files.map((file) => [file.path, file.size, file.modified_ms]),
        ...(plan.phone ? { phone: [plan.phone.import_id, plan.phone.target?.digest ?? null] } : {}),
      })).digest('hex');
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
        phone: plan.phone?.target ? { import_id: plan.phone.import_id, target: plan.phone.target, sends: [], error: null } : null,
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
