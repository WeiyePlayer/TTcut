import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { classifyPhoneVideo, phoneDay, type PhoneDay } from '../../domain/phone-scan';
import type {
  AndroidConnectionState,
  AndroidDeviceSummary,
  AndroidImportJob,
  AndroidTransferErrorCode,
  AndroidVideoSummary,
} from '../../shared/android-transfer';
import { CliError } from '../../shared/cli-protocol';
import { transferErrorCode } from '../android-transfer/adapter';
import type { AndroidTransferController } from '../android-transfer/controller';
import type { EvidenceStore } from './evidence';
import { requestIdSchema } from './job-commands';
import { jobView, type CliJobManager, type PhoneTarget } from './jobs';
import type { CliHandlers } from './server';

/** How long phone sessions stay open after the last phone command, while nothing else needs them. */
const HOLD_MS = 10 * 60 * 1000;
/** Folders read to finish a scan root the quick scan cut short. */
const SUPPLEMENT_FOLDER_LIMIT = 200;
const SUPPLEMENT_DEPTH = 3;
const MAX_COVERS = 12;
/** Times a CLI import retries its failed files when the same phone comes back. */
const AUTO_RETRIES = 3;
const MAX_SCANS = 20;

/** Failures a reconnect of the same phone can fix. */
const RECONNECT_ERRORS: ReadonlySet<AndroidTransferErrorCode> = new Set([
  'ANDROID_DEVICE_DISCONNECTED', 'ANDROID_DEVICE_NOT_FOUND', 'ANDROID_SESSION_EXPIRED', 'ANDROID_DEVICE_BUSY', 'ANDROID_DEVICE_LOCKED',
]);

type ScanEntry = { ref: string; storage_id: string; object_id: string };
type Scan = { scan_id: string; device_id: string; device_name: string; day: PhoneDay; entries: Map<string, ScanEntry>; matched: string[] };
type PhoneImport = {
  import_id: string;
  android_job_id: string;
  request_id: string | null;
  fingerprint: string;
  scan_id: string;
  refs: string[];
  device_name: string;
  target: PhoneTarget | null;
  retries: number;
};

export type PhoneCommandDependencies = {
  controller(): AndroidTransferController | null;
  manager: CliJobManager;
  evidence: EvidenceStore;
  now?(): Date;
  createId?(): string;
};

const NEXT_ACTIONS: Record<AndroidConnectionState['status'], string | null> = {
  ready: null,
  waiting: 'connect_phone',
  unclassified: 'unlock_phone',
  busy: 'close_other_transfer_apps',
  iphone_only: 'connect_android_phone',
  helper_unavailable: 'repair_phone_component',
};

const WAITING_MESSAGES: Record<AndroidConnectionState['status'], string> = {
  ready: '',
  waiting: 'No Android phone is connected. Plug it in with a data cable, unlock it, and choose "File transfer" in its USB notification.',
  unclassified: 'The phone is connected but TTcut cannot open it. Unlock the phone, tap "Allow" if it asks, and choose "File transfer".',
  busy: 'Another program is using the phone. Close other phone transfer or sync apps.',
  iphone_only: 'Only an iPhone is connected. TTcut reads phones over USB from Android phones.',
  helper_unavailable: 'The phone transfer component is not available. Run "ttcut doctor" or reinstall TTcut.',
};

const scanSchema = z.object({
  device_id: z.string().min(1).max(128).optional(),
  day: z.string().min(1).max(16).default('today'),
}).strict();
const coversSchema = z.object({ scan_id: z.string().regex(/^pscan_[a-z0-9]+$/), refs: z.array(z.string().regex(/^v\d+$/)).min(1).max(MAX_COVERS) }).strict();
const importSchema = z.object({
  scan_id: z.string().regex(/^pscan_[a-z0-9]+$/),
  /** Omitted: every video shot on the scanned day. Uncertain files are imported only when named. */
  refs: z.array(z.string().regex(/^v\d+$/)).min(1).max(200).optional(),
  request_id: requestIdSchema.optional(),
}).strict();
const importIdSchema = z.object({ import_id: z.string().regex(/^pimp_[a-z0-9]+$/) }).strict();
const sendSchema = z.object({
  job_id: z.string().regex(/^job_[a-z0-9-]+$/),
  device_id: z.string().min(1).max(128).optional(),
  /** Sends files that wait because they were recovered after a problem. Only after the user agreed. */
  confirm: z.boolean().optional(),
  /** Sends again the files that failed. */
  retry: z.boolean().optional(),
}).strict();

function deviceView(device: AndroidDeviceSummary) {
  return {
    device_id: device.deviceId,
    name: device.displayName,
    tag: device.identityTag,
    trusted: device.trustedIdentity,
    storages: device.storages.map((storage) => ({ storage_id: storage.storageId, label: storage.label, removable: storage.removable, free_bytes: storage.freeBytes })),
  };
}

/** The storage a phone send writes to: internal storage when there is one, as the desktop does. */
function sendStorage(device: AndroidDeviceSummary): string | null {
  return (device.storages.find((storage) => !storage.removable) ?? device.storages[0])?.storageId ?? null;
}

/**
 * The `ttcut phone` commands: find the day's videos on a connected Android
 * phone, copy the chosen ones to the computer, and send a job's videos back.
 * Device sessions are the desktop's own; the panel and the CLI share them.
 */
export class CliPhone {
  private readonly scans = new Map<string, Scan>();
  private readonly imports = new Map<string, PhoneImport>();
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private attached: AndroidTransferController | null = null;

  constructor(private readonly deps: PhoneCommandDependencies) {}

  private id(prefix: string): string {
    return `${prefix}_${this.deps.createId?.() ?? randomBytes(6).toString('hex')}`;
  }

  /** The controller, with the CLI's observers attached once. */
  private controller(): AndroidTransferController {
    const controller = this.deps.controller();
    if (!controller) throw new CliError('capability_missing', WAITING_MESSAGES.helper_unavailable);
    this.attach(controller);
    return controller;
  }

  attach(controller = this.deps.controller()): void {
    if (!controller || this.attached === controller) return;
    this.attached = controller;
    controller.onEvent((event) => {
      if (event.type === 'send') void this.deps.manager.phoneSendUpdated(event.job);
      if (event.type === 'connection' && event.state.status === 'ready') this.retryAfterReconnect(controller);
      if (event.type === 'import') this.releaseWhenIdle();
    });
  }

  /** Keeps sessions open while the CLI works with the phone; let go some minutes after the last command. */
  private async hold(controller: AndroidTransferController): Promise<void> {
    await controller.holdForCli(true);
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.releaseWhenIdle(true);
    }, HOLD_MS);
    this.holdTimer.unref?.();
  }

  private releaseWhenIdle(expired = false): void {
    const controller = this.attached;
    if (!controller || (!expired && this.holdTimer)) return;
    // An import that may retry on reconnect still needs the phone watched.
    const waiting = [...this.imports.values()].some((record) => this.importState(controller, record).status === 'waiting_for_device');
    if (!waiting && !controller.imports.hasRunningJobs()) void controller.holdForCli(false);
  }

  /** The same phone is back: files a disconnect stopped are copied again, a few times at most. */
  private retryAfterReconnect(controller: AndroidTransferController): void {
    for (const record of this.imports.values()) {
      const job = controller.imports.job(record.android_job_id);
      if (!job || job.status === 'running' || record.retries >= AUTO_RETRIES) continue;
      if (!job.items.some((item) => item.status === 'failed' && item.errorCode && RECONNECT_ERRORS.has(item.errorCode))) continue;
      record.retries += 1;
      void controller.retryFailedImports(record.android_job_id).catch(() => undefined);
    }
  }

  private async state(controller: AndroidTransferController): Promise<AndroidConnectionState> {
    await this.hold(controller);
    return controller.refresh();
  }

  /** The phone to use: the one named, or the only one connected. Otherwise the user has something to do. */
  private pickDevice(state: AndroidConnectionState, deviceId?: string): AndroidDeviceSummary {
    if (state.status === 'helper_unavailable') throw new CliError('capability_missing', WAITING_MESSAGES.helper_unavailable);
    if (deviceId) {
      const device = state.devices.find((candidate) => candidate.deviceId === deviceId);
      if (device) return device;
      throw new CliError('waiting_user', 'That phone is no longer connected. Run "ttcut phone devices" and choose again.', { next_action: 'choose_device', devices: state.devices.map(deviceView) });
    }
    if (state.devices.length === 1) return state.devices[0]!;
    if (state.devices.length > 1) {
      throw new CliError('waiting_user', 'More than one phone is connected. Ask the user which one, then pass --device.', { next_action: 'choose_device', devices: state.devices.map(deviceView) });
    }
    throw new CliError('waiting_user', WAITING_MESSAGES[state.status] || WAITING_MESSAGES.waiting, { status: state.status, next_action: NEXT_ACTIONS[state.status] ?? 'connect_phone' });
  }

  private importState(controller: AndroidTransferController, record: PhoneImport) {
    const job: AndroidImportJob | null = controller.imports.job(record.android_job_id);
    if (!job) return { status: 'unknown' as const, job: null };
    const failed = job.items.filter((item) => item.status === 'failed');
    const waiting = failed.some((item) => item.errorCode && RECONNECT_ERRORS.has(item.errorCode)) && record.retries < AUTO_RETRIES;
    const status = job.status === 'running' ? 'importing' as const
      : job.status === 'cancelled' ? 'cancelled' as const
      : waiting ? 'waiting_for_device' as const
      : failed.length === 0 ? 'finished' as const
      : job.items.some((item) => item.status === 'ready') ? 'partial' as const : 'failed' as const;
    return { status, job };
  }

  private importView(controller: AndroidTransferController, record: PhoneImport) {
    const { status, job } = this.importState(controller, record);
    if (!job) throw new CliError('invalid_arguments', `Import ${record.import_id} is no longer known to TTcut (it was made before TTcut restarted).`);
    const ready = job.items.filter((item) => item.status === 'ready' && item.localPath && !item.unsupported);
    const nextAction = status === 'importing' ? 'wait'
      : status === 'waiting_for_device' ? 'connect_phone'
      : ready.length > 0 ? 'create_job'
      : status === 'cancelled' ? null : 'retry_import';
    return {
      import_id: record.import_id,
      status,
      phone: record.device_name,
      directory: job.directory,
      send_back_to: record.target ? { phone: record.target.label, storage: record.target.storage_label } : null,
      total: job.items.length,
      ready: ready.length,
      failed: job.items.filter((item) => item.status === 'failed').length,
      items: job.items.map((item, index) => ({
        ref: record.refs[index] ?? null,
        name: item.name,
        size: item.size,
        status: item.status,
        bytes_done: item.bytesDone,
        local_path: item.localPath,
        unsupported: item.unsupported,
        error: item.errorCode,
      })),
      ready_paths: ready.map((item) => item.localPath!),
      next_action: nextAction,
      ...(status === 'waiting_for_device' ? { message: 'The copy stopped when the phone went away. Reconnect the same phone and unlock it; the files that failed are copied again by themselves.' } : {}),
    };
  }

  private requireImport(args: Record<string, unknown>): PhoneImport {
    const { import_id: id } = importIdSchema.parse(args);
    const record = this.imports.get(id);
    if (!record) throw new CliError('invalid_arguments', `No phone import ${id} in this run of TTcut.`);
    return record;
  }

  /** For `jobs create --phone-import`: the copied videos and the phone they go back to. */
  importForJob(importId: string): { paths: string[]; target: PhoneTarget | null } {
    const controller = this.controller();
    const record = this.imports.get(importId);
    if (!record) throw new CliError('invalid_arguments', `No phone import ${importId} in this run of TTcut.`);
    const view = this.importView(controller, record);
    if (view.status === 'importing') throw new CliError('conflict', 'The videos are still being copied. Wait with "ttcut phone watch" first.', { reason: 'import_running', next_action: 'wait' });
    if (view.ready_paths.length === 0) throw new CliError('invalid_arguments', 'No video of this import reached the computer.', { status: view.status });
    return { paths: view.ready_paths, target: record.target };
  }

  private async scanStorage(controller: AndroidTransferController, deviceId: string, storageId: string) {
    const recent = await controller.recentVideos(deviceId, storageId);
    const videos = new Map<string, AndroidVideoSummary>(recent.videos.map((video) => [video.objectId, video]));
    const unscanned: string[] = [];
    let budget = SUPPLEMENT_FOLDER_LIMIT;
    // The quick scan stops after 3000 objects per root; read the rest of those roots folder by folder.
    for (const root of recent.truncatedFolders) {
      const queue: Array<{ folderId: string; depth: number; path: string }> = [{ folderId: root.folderId, depth: 0, path: root.path }];
      while (queue.length) {
        if (budget <= 0) {
          unscanned.push(...queue.map((entry) => entry.path));
          break;
        }
        const next = queue.shift()!;
        budget -= 1;
        const listing = await controller.listFolder(deviceId, storageId, next.folderId);
        for (const video of listing.videos) videos.set(video.objectId, video);
        if (next.depth < SUPPLEMENT_DEPTH) {
          for (const folder of listing.folders) queue.push({ folderId: folder.objectId, depth: next.depth + 1, path: `${listing.folder}/${folder.name}` });
        }
      }
    }
    return { videos: [...videos.values()], folders: recent.scanned.length + (SUPPLEMENT_FOLDER_LIMIT - budget), unscanned };
  }

  handlers(): CliHandlers {
    return {
      'phone.devices': async () => {
        const controller = this.controller();
        const state = await this.state(controller);
        const nextAction = state.status === 'ready' ? (state.devices.length > 1 ? 'choose_device' : null) : NEXT_ACTIONS[state.status];
        return {
          status: state.status,
          devices: state.devices.map(deviceView),
          next_action: nextAction,
          ...(state.status === 'ready' ? {} : { message: WAITING_MESSAGES[state.status] }),
        };
      },

      'phone.scan': async (args) => {
        const request = scanSchema.parse(args);
        const day = phoneDay(request.day, this.deps.now?.() ?? new Date());
        if (!day) throw new CliError('invalid_arguments', 'Give the day as today, yesterday or YYYY-MM-DD.');
        const controller = this.controller();
        const device = this.pickDevice(await this.state(controller), request.device_id);
        const matched: Array<{ video: AndroidVideoSummary; storage: { storageId: string; label: string }; atMs: number; source: 'capture_time' | 'file_name' }> = [];
        const uncertain: Array<{ video: AndroidVideoSummary; storage: { storageId: string; label: string }; reason: string }> = [];
        const excluded = { other_day: 0, ttcut_output: 0, temporary: 0 };
        const unscanned: Array<{ storage: string; folder: string }> = [];
        let folders = 0;
        for (const storage of device.storages) {
          const result = await this.scanStorage(controller, device.deviceId, storage.storageId);
          folders += result.folders;
          unscanned.push(...result.unscanned.map((folder) => ({ storage: storage.label, folder })));
          for (const video of result.videos) {
            const verdict = classifyPhoneVideo({ ...video, storage: storage.label }, day);
            if (verdict.kind === 'matched') matched.push({ video, storage, atMs: verdict.atMs, source: verdict.source });
            else if (verdict.kind === 'uncertain') uncertain.push({ video, storage, reason: verdict.reason });
            else excluded[verdict.reason] += 1;
          }
        }
        // Shooting order, so a merged video plays the day as it happened.
        matched.sort((left, right) => left.atMs - right.atMs || left.video.name.localeCompare(right.video.name));
        const scan: Scan = { scan_id: this.id('pscan'), device_id: device.deviceId, device_name: device.displayName, day, entries: new Map(), matched: [] };
        const entry = (video: AndroidVideoSummary, storageId: string) => {
          const ref = `v${scan.entries.size + 1}`;
          scan.entries.set(ref, { ref, storage_id: storageId, object_id: video.objectId });
          return ref;
        };
        const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
        const videos = matched.map(({ video, storage, atMs, source }) => {
          const ref = entry(video, storage.storageId);
          scan.matched.push(ref);
          return { ref, name: video.name, folder: video.folder, storage: storage.label, size: video.size, captured_at: iso(atMs), time_source: source };
        });
        const unsure = uncertain.map(({ video, storage, reason }) => ({
          ref: entry(video, storage.storageId), name: video.name, folder: video.folder, storage: storage.label, size: video.size, modified_at: iso(video.modifiedAtMs), reason,
        }));
        this.scans.set(scan.scan_id, scan);
        while (this.scans.size > MAX_SCANS) this.scans.delete(this.scans.keys().next().value!);
        return {
          scan_id: scan.scan_id,
          phone: { device_id: device.deviceId, name: device.displayName },
          day: { date: day.date, from: day.from.toISOString(), to: day.to.toISOString(), time_zone: day.time_zone },
          storages: device.storages.map((storage) => storage.label),
          folders_scanned: folders,
          videos,
          total_bytes: videos.reduce((sum, video) => sum + video.size, 0),
          uncertain: unsure,
          excluded,
          unscanned,
          next_action: videos.length ? 'import' : unsure.length ? 'choose_uncertain' : null,
        };
      },

      'phone.covers': async (args) => {
        const request = coversSchema.parse(args);
        const scan = this.scans.get(request.scan_id);
        if (!scan) throw new CliError('invalid_arguments', `No phone scan ${request.scan_id}; scan again.`);
        const controller = this.controller();
        await this.hold(controller);
        const directory = await this.deps.evidence.createSet('phone-covers');
        const covers = [];
        for (const ref of request.refs) {
          const entry = scan.entries.get(ref);
          if (!entry) throw new CliError('invalid_arguments', `No ${ref} in scan ${scan.scan_id}.`);
          let cover: string | null = null;
          try {
            const thumbnail = await controller.thumbnail(scan.device_id, entry.object_id);
            if (thumbnail) {
              cover = path.join(directory, `cover-${ref}.${thumbnail.mime === 'image/png' ? 'png' : 'jpg'}`);
              await writeFile(cover, Buffer.from(thumbnail.data, 'base64'));
            }
          } catch (error) {
            if (transferErrorCode(error) === 'ANDROID_SESSION_EXPIRED') throw new CliError('conflict', 'The phone was reconnected since the scan. Scan again.', { reason: 'scan_expired' });
          }
          covers.push({ ref, path: cover });
        }
        return { directory, covers, note: covers.some((cover) => !cover.path) ? 'no_cover_while_copying_or_unsupported' : null };
      },

      'phone.import': async (args) => {
        const request = importSchema.parse(args);
        const scan = this.scans.get(request.scan_id);
        if (!scan) throw new CliError('invalid_arguments', `No phone scan ${request.scan_id}; scan again.`);
        const refs = request.refs ?? scan.matched;
        if (refs.length === 0) throw new CliError('invalid_arguments', 'The scan found no video of that day. Name uncertain ones with --refs if they belong.');
        const fingerprint = `${scan.scan_id}:${[...refs].join(',')}`;
        const controller = this.controller();
        if (request.request_id) {
          const existing = [...this.imports.values()].find((record) => record.request_id === request.request_id);
          if (existing && existing.fingerprint === fingerprint) return { duplicate: true, ...this.importView(controller, existing) };
          if (existing) throw new CliError('conflict', `Request ID ${request.request_id} was already used for a different import.`, { import_id: existing.import_id });
        }
        const entries = refs.map((ref) => {
          const entry = scan.entries.get(ref);
          if (!entry) throw new CliError('invalid_arguments', `No ${ref} in scan ${scan.scan_id}.`);
          return entry;
        });
        await this.hold(controller);
        let job: AndroidImportJob;
        try {
          job = await controller.startImport(scan.device_id, entries.map((entry) => entry.object_id));
        } catch (error) {
          const code = transferErrorCode(error);
          if (code === 'ANDROID_SESSION_EXPIRED' || code === 'ANDROID_DEVICE_NOT_FOUND') throw new CliError('conflict', 'The phone was reconnected since the scan. Scan again.', { reason: 'scan_expired' });
          if (code === 'DISK_SPACE_LOW') throw new CliError('conflict', 'The computer does not have enough free space for these videos.', { reason: 'disk_space_low' });
          throw error;
        }
        // The phone the videos came from gets the finished videos, unless the job says otherwise.
        let target: PhoneTarget | null = null;
        const device = controller.devices.state().devices.find((candidate) => candidate.deviceId === scan.device_id);
        const storageId = device ? sendStorage(device) : null;
        if (storageId) {
          try {
            const resolved = controller.devices.sendTarget(scan.device_id, storageId);
            target = { digest: resolved.digest, label: resolved.label, storage_label: resolved.storageLabel, persistent: resolved.persistent };
          } catch { /* e.g. two storages share a label: the user picks with "phone send" */ }
        }
        const record: PhoneImport = {
          import_id: this.id('pimp'), android_job_id: job.jobId, request_id: request.request_id ?? null, fingerprint,
          scan_id: scan.scan_id, refs, device_name: scan.device_name, target, retries: 0,
        };
        this.imports.set(record.import_id, record);
        return { duplicate: false, ...this.importView(controller, record) };
      },

      'phone.status': (args) => {
        const record = this.requireImport(args);
        return this.importView(this.controller(), record);
      },

      'phone.retry': async (args) => {
        const record = this.requireImport(args);
        const controller = this.controller();
        await this.state(controller);
        record.retries = 0;
        try {
          await controller.retryFailedImports(record.android_job_id);
        } catch (error) {
          if (transferErrorCode(error) === 'ANDROID_DEVICE_NOT_FOUND') {
            throw new CliError('waiting_user', 'The phone these videos came from is not connected. Reconnect it and unlock it.', { next_action: 'connect_phone' });
          }
          throw error;
        }
        return this.importView(controller, record);
      },

      'phone.cancel': (args) => {
        const record = this.requireImport(args);
        const controller = this.controller();
        controller.imports.cancel(record.android_job_id);
        record.retries = AUTO_RETRIES;
        return this.importView(controller, record);
      },

      'phone.send': async (args) => {
        const request = sendSchema.parse(args);
        const job = this.deps.manager.get(request.job_id);
        if (!job) throw new CliError('invalid_arguments', `No job ${request.job_id}.`);
        const controller = this.controller();
        if (request.confirm || request.retry) {
          if (!job.phone) throw new CliError('invalid_arguments', 'This job sends nothing to a phone.');
          for (const record of job.phone.sends) {
            if (request.confirm && record.status === 'awaiting_confirmation') await controller.sends.confirm(record.send_job_id, true);
            if (request.retry && record.items.some((item) => item.status === 'failed' || item.status === 'needs_check')) await controller.sends.retryFailed(record.send_job_id, false);
          }
          if (request.retry && job.phone.error) await this.deps.manager.armPhone(job.id, job.phone.target);
          return jobView(this.deps.manager.get(job.id)!);
        }
        const device = this.pickDevice(await this.state(controller), request.device_id);
        const storageId = sendStorage(device);
        if (!storageId) throw new CliError('waiting_user', WAITING_MESSAGES.unclassified, { next_action: 'unlock_phone' });
        let resolved;
        try {
          resolved = controller.devices.sendTarget(device.deviceId, storageId);
        } catch {
          throw new CliError('waiting_user', 'TTcut cannot tell this phone\'s storages apart. Choose the phone on TTcut\'s phone page instead.', { next_action: 'choose_device_in_app' });
        }
        const target = { digest: resolved.digest, label: resolved.label, storage_label: resolved.storageLabel, persistent: resolved.persistent };
        return jobView((await this.deps.manager.armPhone(job.id, target))!);
      },
    };
  }
}
