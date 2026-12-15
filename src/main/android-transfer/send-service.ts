import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ANDROID_TRANSFER_ERROR_CODES,
  type AndroidSendItemStatus,
  type AndroidSendJob,
  type AndroidSendJobStatus,
  type AndroidTransferErrorCode,
} from '../../shared/android-transfer';
import { AndroidTransferError, transferErrorCode, type AdapterSession, type AdapterStorage } from './adapter';
import { sanitizeFileName, uniqueFileName } from './file-names';

export const DEFAULT_SEND_FOLDER = 'Movies/TTcut';
const FAT32_MAX_FILE_BYTES = 2 ** 32 - 1;

const manifestItemSchema = z.object({
  itemId: z.string(),
  localPath: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  /** Allocated before the first write; its presence means a write may have reached the device. */
  remoteName: z.string().nullable(),
  status: z.enum(['waiting', 'sending', 'verifying', 'saved', 'needs_check', 'failed', 'cancelled']),
  errorCode: z.enum(ANDROID_TRANSFER_ERROR_CODES).nullable(),
  warning: z.boolean(),
});
const manifestJobSchema = z.object({
  jobId: z.string(),
  targetDigest: z.string(),
  targetLabel: z.string(),
  storageLabel: z.string(),
  folder: z.string(),
  createdAt: z.number(),
  status: z.enum(['queued', 'running', 'waiting_for_device', 'awaiting_confirmation', 'finished', 'cancelled']),
  warningsAccepted: z.boolean(),
  items: z.array(manifestItemSchema),
});
const manifestSchema = z.object({ version: z.literal(1), jobs: z.array(manifestJobSchema) });

type SendJobRecord = z.infer<typeof manifestJobSchema>;
type SendItemRecord = z.infer<typeof manifestItemSchema>;

export type SendTarget = {
  session: AdapterSession;
  /** Only a trusted identity may resume work without the user choosing the device again. */
  trusted: boolean;
};

export type SendServiceDependencies = {
  manifestPath: string;
  targetFor(digest: string): SendTarget | null;
  onUpdate(job: AndroidSendJob): void;
  /**
   * Called when a transfer finds the device gone. The owner must stop offering that session and
   * call `pump` again once devices were re-enumerated.
   */
  onDisconnected(session: AdapterSession): void;
  log(level: 'INFO' | 'WARN' | 'ERROR', message: string): void;
  progressIntervalMs?: number;
};

export type EnqueueSendInput = {
  targetDigest: string;
  targetLabel: string;
  storageLabel: string;
  folder?: string;
  /** Final computer files registered by this export. `warning` marks recovered outputs. */
  files: Array<{ localPath: string; warning: boolean }>;
};

const TERMINAL_ITEM: ReadonlySet<AndroidSendItemStatus> = new Set(['saved', 'needs_check', 'failed', 'cancelled']);

/**
 * Send-back queue. Each target device runs one job at a time; every item keeps the computer file's
 * size and modification time so a replaced file is never sent, and the remote name is allocated
 * and persisted before the first byte so an interrupted write can be reconciled instead of
 * duplicated.
 */
export class AndroidSendService {
  private readonly jobs = new Map<string, SendJobRecord>();
  private readonly running = new Map<string, AbortController>();
  private readonly lastEmit = new Map<string, number>();
  private readonly progress = new Map<string, number>();
  private writeChain: Promise<void> = Promise.resolve();
  private manifestHealthy = true;

  constructor(private readonly dependencies: SendServiceDependencies) {}

  /**
   * Restores jobs left by a previous run. They wait for the user to confirm before anything is
   * sent again; items interrupted mid-write keep their remote name for reconciliation.
   */
  async load(): Promise<void> {
    const raw = await readFile(this.dependencies.manifestPath, 'utf8').catch(() => null);
    if (!raw) return;
    const parsed = manifestSchema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })());
    if (!parsed.success) {
      this.dependencies.log('WARN', 'Android send manifest unreadable; pending sends were dropped.');
      return;
    }
    for (const job of parsed.data.jobs) {
      if (job.status === 'finished' || job.status === 'cancelled') continue;
      job.status = 'awaiting_confirmation';
      this.jobs.set(job.jobId, job);
    }
  }

  jobsSnapshot(): AndroidSendJob[] {
    return [...this.jobs.values()].map((job) => this.view(job));
  }

  job(jobId: string): AndroidSendJob | null {
    const job = this.jobs.get(jobId);
    return job ? this.view(job) : null;
  }

  manifestWritable(): boolean {
    return this.manifestHealthy;
  }

  /** True while a job is running or waiting to resume; used by the exit prompt. */
  hasPendingWork(): boolean {
    return [...this.jobs.values()].some((job) => job.status !== 'finished' && job.status !== 'cancelled');
  }

  /** True while bytes are moving or about to; waiting jobs stay in the manifest across exit. */
  isTransferring(): boolean {
    return [...this.jobs.values()].some((job) => job.status === 'running' || job.status === 'queued');
  }

  async enqueue(input: EnqueueSendInput): Promise<AndroidSendJob> {
    if (!input.files.length) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'NO_FILES');
    const items: SendItemRecord[] = [];
    for (const file of input.files) {
      const resolved = path.resolve(file.localPath);
      const info = await stat(resolved);
      if (!info.isFile() || info.size <= 0) throw new AndroidTransferError('ANDROID_SOURCE_CHANGED');
      items.push({
        itemId: randomUUID(), localPath: resolved, name: path.basename(resolved), size: info.size, mtimeMs: info.mtimeMs,
        remoteName: null, status: 'waiting', errorCode: null, warning: file.warning,
      });
    }
    const hasWarnings = items.some((item) => item.warning);
    const job: SendJobRecord = {
      jobId: randomUUID(),
      targetDigest: input.targetDigest,
      targetLabel: input.targetLabel,
      storageLabel: input.storageLabel,
      folder: input.folder ?? DEFAULT_SEND_FOLDER,
      createdAt: Date.now(),
      status: hasWarnings ? 'awaiting_confirmation' : 'queued',
      warningsAccepted: false,
      items,
    };
    this.jobs.set(job.jobId, job);
    await this.persist();
    this.emit(job, true);
    this.pump();
    return this.view(job);
  }

  /** Confirms a restored job or one carrying recovered outputs; warnings must be accepted explicitly. */
  async confirm(jobId: string, acceptWarnings: boolean): Promise<void> {
    const job = this.requireJob(jobId);
    if (job.status !== 'awaiting_confirmation') return;
    if (job.items.some((item) => item.warning && !TERMINAL_ITEM.has(item.status)) && !acceptWarnings) {
      throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'WARNINGS_NOT_ACCEPTED');
    }
    job.warningsAccepted = job.warningsAccepted || acceptWarnings;
    job.status = 'queued';
    await this.persist();
    this.emit(job, true);
    this.pump();
  }

  /** Cancels a job. Cancelled work never resumes by itself; partial objects are left to reconcile only on retry. */
  async cancel(jobId: string): Promise<void> {
    const job = this.requireJob(jobId);
    if (job.status === 'finished' || job.status === 'cancelled') return;
    job.status = 'cancelled';
    const controller = this.running.get(jobId);
    for (const item of job.items) {
      // A running write is settled by its own abort; anything else stops here.
      if (TERMINAL_ITEM.has(item.status)) continue;
      if (controller && (item.status === 'sending' || item.status === 'verifying')) continue;
      item.status = 'cancelled';
      item.errorCode = 'ANDROID_TRANSFER_CANCELLED';
    }
    controller?.abort();
    await this.persist();
    this.emit(job, true);
  }

  /** Re-queues one failed, cancelled or unconfirmed item of a finished or cancelled job. */
  async retry(jobId: string, itemId: string): Promise<void> {
    const job = this.requireJob(jobId);
    const item = job.items.find((candidate) => candidate.itemId === itemId);
    if (!item) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_ITEM');
    await this.requeue(job, [item]);
  }

  /**
   * Sends the failed and cancelled items of a stopped job again, without touching saved ones. Items
   * whose write could not be confirmed are only included once the user checked the phone, so an
   * unconfirmed copy is never duplicated blindly.
   */
  async retryFailed(jobId: string, includeUnconfirmed: boolean): Promise<void> {
    const job = this.requireJob(jobId);
    await this.requeue(job, job.items.filter((item) => item.status === 'failed' || item.status === 'cancelled'
      || (includeUnconfirmed && item.status === 'needs_check')));
  }

  private async requeue(job: SendJobRecord, items: SendJobRecord['items']): Promise<void> {
    if (job.status !== 'finished' && job.status !== 'cancelled') throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'JOB_ACTIVE');
    const pending = items.filter((item) => item.status !== 'saved');
    if (!pending.length) return;
    for (const item of pending) {
      item.status = 'waiting';
      item.errorCode = null;
    }
    job.status = pending.some((item) => item.warning) && !job.warningsAccepted ? 'awaiting_confirmation' : 'queued';
    await this.persist();
    this.emit(job, true);
    this.pump();
  }

  /**
   * Moves every unsent item of a job to a newly picked target as a new job; the old job keeps what
   * it already saved and stops. Remote names are allocated afresh on the new phone, and the
   * recorded size and modification time still guard against a replaced computer file.
   */
  async retarget(jobId: string, target: { targetDigest: string; targetLabel: string; storageLabel: string }): Promise<AndroidSendJob> {
    const job = this.requireJob(jobId);
    if (this.running.has(jobId)) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'JOB_ACTIVE');
    const remaining = job.items.filter((item) => item.status !== 'saved');
    if (!remaining.length) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'NOTHING_TO_SEND');
    const next: SendJobRecord = {
      jobId: randomUUID(),
      targetDigest: target.targetDigest,
      targetLabel: target.targetLabel,
      storageLabel: target.storageLabel,
      folder: job.folder,
      createdAt: Date.now(),
      status: 'queued',
      warningsAccepted: job.warningsAccepted,
      items: remaining.map((item) => ({ ...item, itemId: randomUUID(), remoteName: null, status: 'waiting', errorCode: null })),
    };
    if (next.items.some((item) => item.warning) && !next.warningsAccepted) next.status = 'awaiting_confirmation';
    for (const item of remaining) {
      item.status = 'cancelled';
      item.errorCode = 'ANDROID_TRANSFER_CANCELLED';
    }
    job.status = job.items.some((item) => item.status === 'saved') ? 'finished' : 'cancelled';
    this.jobs.set(next.jobId, next);
    await this.persist();
    this.emit(job, true);
    this.emit(next, true);
    this.pump();
    return this.view(next);
  }

  /** Aborts running transfers for exit; jobs stay in the manifest for the next run. */
  abortAll(): void {
    for (const controller of this.running.values()) controller.abort();
  }

  /** Starts runnable jobs whose trusted target is connected. Call after connection changes. */
  pump(): void {
    const busyTargets = new Set([...this.running.keys()].map((jobId) => this.jobs.get(jobId)?.targetDigest));
    const ordered = [...this.jobs.values()].sort((left, right) => left.createdAt - right.createdAt);
    for (const job of ordered) {
      if (job.status !== 'queued' && job.status !== 'waiting_for_device') continue;
      if (busyTargets.has(job.targetDigest)) continue;
      const target = this.dependencies.targetFor(job.targetDigest);
      if (!target?.trusted) {
        if (job.status !== 'waiting_for_device') {
          job.status = 'waiting_for_device';
          this.emit(job, true);
        }
        continue;
      }
      busyTargets.add(job.targetDigest);
      void this.run(job, target.session);
    }
  }

  private requireJob(jobId: string): SendJobRecord {
    const job = this.jobs.get(jobId);
    if (!job) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_JOB');
    return job;
  }

  private async run(job: SendJobRecord, session: AdapterSession): Promise<void> {
    const controller = new AbortController();
    this.running.set(job.jobId, controller);
    job.status = 'running';
    this.emit(job, true);
    let disconnected = false;
    try {
      const storage = await this.resolveStorage(session, job);
      const folderHandle = await session.ensureFolder(storage.handle, job.folder)
        .catch((error) => { throw error instanceof AndroidTransferError && error.code === 'ANDROID_DEVICE_DISCONNECTED' ? error : new AndroidTransferError('ANDROID_FOLDER_UNWRITABLE'); });
      for (const item of job.items) {
        if ((job.status as AndroidSendJobStatus) === 'cancelled') break;
        if (item.status !== 'waiting' && item.status !== 'sending' && item.status !== 'verifying') continue;
        const outcome = await this.sendItem(job, item, session, storage, folderHandle, controller.signal);
        if (outcome === 'disconnected') { disconnected = true; break; }
      }
    } catch (error) {
      const code = transferErrorCode(error);
      if (code === 'ANDROID_DEVICE_DISCONNECTED') disconnected = true;
      else {
        for (const item of job.items) {
          if (!TERMINAL_ITEM.has(item.status)) { item.status = 'failed'; item.errorCode = code; }
        }
      }
    } finally {
      this.running.delete(job.jobId);
    }
    if ((job.status as AndroidSendJobStatus) !== 'cancelled') {
      job.status = disconnected ? 'waiting_for_device' : 'finished';
    } else {
      for (const item of job.items) {
        if (item.status === 'sending' || item.status === 'verifying') {
          item.status = 'cancelled';
          item.errorCode = 'ANDROID_TRANSFER_CANCELLED';
        }
      }
    }
    await this.persist();
    this.emit(job, true);
    if (disconnected) {
      this.dependencies.log('INFO', `Android send ${job.jobId} paused: device disconnected.`);
      this.dependencies.onDisconnected(session);
    } else {
      this.pump();
    }
  }

  private async resolveStorage(session: AdapterSession, job: SendJobRecord): Promise<AdapterStorage> {
    const storages = await session.storages();
    const matches = storages.filter((storage) => storage.label === job.storageLabel);
    if (matches.length !== 1) throw new AndroidTransferError('ANDROID_FOLDER_UNWRITABLE', 'STORAGE_NOT_FOUND');
    return matches[0]!;
  }

  private async sendItem(
    job: SendJobRecord,
    item: SendItemRecord,
    session: AdapterSession,
    storage: AdapterStorage,
    folderHandle: string,
    signal: AbortSignal,
  ): Promise<'done' | 'disconnected'> {
    const fail = (code: AndroidTransferErrorCode, status: AndroidSendItemStatus = 'failed') => {
      item.status = status;
      item.errorCode = code;
      this.progress.delete(item.itemId);
    };
    try {
      const listing = await session.listFolder(storage.handle, folderHandle);
      if (item.remoteName !== null) {
        // A previous attempt may have reached the device: reconcile before writing anything.
        const existing = listing.find((object) => !object.isFolder && object.name === item.remoteName);
        if (existing && existing.size === item.size) {
          item.status = 'saved';
          item.errorCode = null;
          await this.persist();
          return 'done';
        }
        if (existing && existing.size < item.size) {
          // Our allocated name with fewer bytes is our own unfinished write.
          await session.deleteObject(existing.handle);
        } else if (existing) {
          fail('ANDROID_WRITE_UNCONFIRMED', 'needs_check');
          return 'done';
        }
      }
      const local = await stat(item.localPath).catch(() => null);
      if (!local?.isFile() || local.size !== item.size || local.mtimeMs !== item.mtimeMs) {
        fail('ANDROID_SOURCE_CHANGED');
        return 'done';
      }
      if (storage.fileSystem === 'fat32' && item.size > FAT32_MAX_FILE_BYTES) {
        fail('ANDROID_FILE_TOO_LARGE_FOR_STORAGE');
        return 'done';
      }
      if (storage.freeBytes !== null && storage.freeBytes < item.size) {
        fail('ANDROID_STORAGE_FULL');
        return 'done';
      }
      if (item.remoteName === null) {
        const taken = listing.map((object) => object.name);
        item.remoteName = uniqueFileName(sanitizeFileName(item.name), taken);
      }
      item.status = 'sending';
      this.progress.set(item.itemId, 0);
      await this.persist();
      this.emit(job, true);
      await session.upload(storage.handle, folderHandle, item.remoteName, item.localPath, item.size, {
        signal,
        onProgress: (bytes) => {
          this.progress.set(item.itemId, bytes);
          this.emit(job, false);
        },
      });
      item.status = 'verifying';
      this.emit(job, true);
      const after = await session.listFolder(storage.handle, folderHandle);
      const written = after.find((object) => !object.isFolder && object.name === item.remoteName);
      if (written?.size === item.size) {
        item.status = 'saved';
        item.errorCode = null;
        this.progress.delete(item.itemId);
      } else {
        fail('ANDROID_WRITE_UNCONFIRMED', 'needs_check');
      }
      await this.persist();
      return 'done';
    } catch (error) {
      const code = signal.aborted ? 'ANDROID_TRANSFER_CANCELLED' : transferErrorCode(error);
      if (code === 'ANDROID_DEVICE_DISCONNECTED') {
        // Keep 'sending' with the allocated name: the next connection reconciles it.
        if (item.status === 'verifying') item.status = 'sending';
        this.progress.delete(item.itemId);
        return 'disconnected';
      }
      fail(code, code === 'ANDROID_TRANSFER_CANCELLED' ? 'cancelled' : 'failed');
      await this.persist();
      return 'done';
    }
  }

  private view(job: SendJobRecord): AndroidSendJob {
    return {
      jobId: job.jobId,
      targetLabel: job.targetLabel,
      storageLabel: job.storageLabel,
      folder: job.folder,
      status: job.status,
      confirmation: job.status !== 'awaiting_confirmation' ? null
        : job.items.some((item) => item.warning && !TERMINAL_ITEM.has(item.status)) && !job.warningsAccepted ? 'warning' : 'resume',
      items: job.items.map((item) => ({
        itemId: item.itemId,
        name: item.name,
        size: item.size,
        status: item.status,
        bytesDone: item.status === 'saved' ? item.size : this.progress.get(item.itemId) ?? 0,
        remotePath: item.status === 'saved' && item.remoteName ? `${job.folder}/${item.remoteName}` : null,
        errorCode: item.errorCode,
      })),
    };
  }

  private emit(job: SendJobRecord, force: boolean): void {
    const now = Date.now();
    const last = this.lastEmit.get(job.jobId) ?? 0;
    if (!force && now - last < (this.dependencies.progressIntervalMs ?? 200)) return;
    this.lastEmit.set(job.jobId, now);
    this.dependencies.onUpdate(this.view(job));
  }

  /**
   * Writes unfinished jobs to the manifest. A failed write never fails the send or the export: the
   * job keeps running in memory and the failure is logged.
   */
  private persist(): Promise<void> {
    const snapshot = {
      version: 1 as const,
      jobs: [...this.jobs.values()].filter((job) => job.status !== 'finished' && job.status !== 'cancelled'),
    };
    const body = `${JSON.stringify(snapshot, null, 2)}\n`;
    const target = this.dependencies.manifestPath;
    this.writeChain = this.writeChain.then(async () => {
      try {
        await mkdir(path.dirname(target), { recursive: true });
        const temporary = `${target}.${process.pid}.tmp`;
        await writeFile(temporary, body, 'utf8');
        await rename(temporary, target);
        this.manifestHealthy = true;
      } catch (error) {
        this.manifestHealthy = false;
        this.dependencies.log('WARN', `Android send manifest write failed: ${String(error)}`);
      }
    });
    return this.writeChain;
  }
}
