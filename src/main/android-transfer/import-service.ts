import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat, statfs, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { AndroidImportItem, AndroidImportJob } from '../../shared/android-transfer';
import { AndroidTransferError, transferErrorCode, type AdapterObject, type AdapterSession } from './adapter';
import { sanitizeFileName, uniqueFileName } from './file-names';

const TEMP_PREFIX = '.ttcut-import-';

/** Free bytes for unprivileged writes on the volume holding `directory`; null when unknown. */
export async function freeBytes(directory: string): Promise<number | null> {
  try {
    const info = await statfs(directory, { bigint: true });
    const value = info.bavail * info.bsize;
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
  } catch {
    return null;
  }
}

/** `<root>/<YYYY-MM-DD>-<6 hex>`, a fresh directory for one import job. */
export async function createImportDirectory(root: string, now = new Date()): Promise<string> {
  const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const directory = path.join(root, `${day}-${randomBytes(3).toString('hex')}`);
    await mkdir(root, { recursive: true });
    try {
      await mkdir(directory);
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('IMPORT_DIRECTORY_EXHAUSTED');
}

/**
 * Publishes `temporary` under a unique name in its directory without replacing any existing file:
 * the final name is reserved with an exclusive create, then the finished copy is renamed onto that
 * reservation, which only ever replaces the empty file this call created.
 */
export async function publishWithoutOverwrite(temporary: string, desiredName: string): Promise<string> {
  const directory = path.dirname(temporary);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const taken = (await readdir(directory)).filter((name) => !name.startsWith(TEMP_PREFIX));
    const target = path.join(directory, uniqueFileName(desiredName, taken));
    let reservation: Awaited<ReturnType<typeof open>>;
    try {
      reservation = await open(target, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    await reservation.close();
    try {
      await rename(temporary, target);
      return target;
    } catch (error) {
      await rm(target, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  throw new Error('IMPORT_PUBLISH_EXHAUSTED');
}

export type ImportObjectOptions = {
  session: AdapterSession;
  object: AdapterObject;
  directory: string;
  signal: AbortSignal;
  onProgress(bytesDone: number): void;
  onVerifying?(): void;
  /** Returns false when the published copy cannot be decoded for editing. */
  verifyReadable?: ((filePath: string) => Promise<boolean>) | undefined;
};

/**
 * Copies one device object into `directory`: the bytes go to an exclusive temporary file, its
 * size is checked against the device's report, and only then is it published under a unique
 * name with the device's modification time. On any failure only this call's temporary is removed.
 */
export async function importObject(options: ImportObjectOptions): Promise<{ localPath: string; unsupported: boolean }> {
  const { session, object, directory, signal } = options;
  const temporary = path.join(directory, `${TEMP_PREFIX}${randomUUID()}.part`);
  try {
    signal.throwIfAborted();
    await session.download(object.handle, temporary, { signal, onProgress: options.onProgress });
    signal.throwIfAborted();
    options.onVerifying?.();
    const info = await stat(temporary);
    if (!info.isFile() || info.size <= 0 || (object.size > 0 && info.size !== object.size)) {
      throw new AndroidTransferError('ANDROID_IMPORT_VERIFY_FAILED');
    }
    const localPath = await publishWithoutOverwrite(temporary, sanitizeFileName(object.name));
    const modified = object.modifiedAtMs ?? object.capturedAtMs;
    if (modified !== null && Number.isFinite(modified) && modified > 0) {
      await utimes(localPath, new Date(), new Date(modified)).catch(() => undefined);
    }
    const readable = options.verifyReadable ? await options.verifyReadable(localPath).catch(() => false) : true;
    return { localPath, unsupported: !readable };
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export type ImportJobRuntime = {
  job: AndroidImportJob;
  objects: Map<string, AdapterObject>;
  controller: AbortController | null;
};

export type ImportServiceDependencies = {
  importRoot(): string;
  sessionFor(deviceId: string): AdapterSession | null;
  verifyReadable?: ((filePath: string) => Promise<boolean>) | undefined;
  onUpdate(job: AndroidImportJob): void;
  /** Called when a transfer finds the device gone, so its session can be dropped at once. */
  onDisconnected?(session: AdapterSession): void;
  /** Minimum interval between progress updates for one job. */
  progressIntervalMs?: number;
  now?(): number;
};

/** Runs import jobs: one item at a time per job, cancellable, with per-item retry. */
export class AndroidImportService {
  private readonly jobs = new Map<string, ImportJobRuntime>();

  constructor(private readonly dependencies: ImportServiceDependencies) {}

  job(jobId: string): AndroidImportJob | null {
    const runtime = this.jobs.get(jobId);
    return runtime ? structuredClone(runtime.job) : null;
  }

  hasRunningJobs(): boolean {
    return [...this.jobs.values()].some((runtime) => runtime.job.status === 'running');
  }

  /** Validates space and creates the job directory, then copies items in the background. */
  async start(deviceId: string, entries: Array<{ objectId: string; object: AdapterObject }>): Promise<AndroidImportJob> {
    const objects = entries.map((entry) => entry.object);
    if (!objects.length) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'NO_OBJECTS');
    if (!this.dependencies.sessionFor(deviceId)) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
    const root = this.dependencies.importRoot();
    await mkdir(root, { recursive: true });
    const available = await freeBytes(root);
    const needed = objects.reduce((total, object) => total + object.size, 0);
    if (available !== null && available < needed) throw new AndroidTransferError('DISK_SPACE_LOW');
    const directory = await createImportDirectory(root);
    const job: AndroidImportJob = {
      jobId: randomUUID(),
      deviceId,
      directory,
      status: 'running',
      items: entries.map(({ objectId, object }) => ({
        itemId: randomUUID(),
        objectId,
        name: object.name,
        size: object.size,
        status: 'waiting',
        bytesDone: 0,
        localPath: null,
        unsupported: false,
        errorCode: null,
      })),
    };
    const runtime: ImportJobRuntime = { job, objects: new Map(entries.map((entry) => [entry.objectId, entry.object])), controller: null };
    this.jobs.set(job.jobId, runtime);
    this.emit(runtime, true);
    void this.run(runtime, job.items.map((item) => item.itemId));
    return structuredClone(job);
  }

  cancel(jobId: string): void {
    const runtime = this.jobs.get(jobId);
    if (!runtime || runtime.job.status !== 'running') return;
    runtime.job.status = 'cancelled';
    runtime.controller?.abort();
    for (const item of runtime.job.items) {
      if (item.status === 'waiting') item.status = 'cancelled';
    }
    this.emit(runtime, true);
  }

  /** Retries one failed or cancelled item of a job that is not running. */
  retry(jobId: string, itemId: string): Promise<void> {
    return this.retryMany(jobId, [itemId]);
  }

  /**
   * Retries failed or cancelled items of a job that is not running, in one pass. Items that are
   * already copied are left alone, so nothing verified is copied twice.
   */
  async retryMany(jobId: string, itemIds: string[]): Promise<void> {
    const runtime = this.jobs.get(jobId);
    const items = itemIds.map((itemId) => runtime?.job.items.find((candidate) => candidate.itemId === itemId));
    if (!runtime || items.some((item) => !item)) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_ITEM');
    if (runtime.job.status === 'running') throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'JOB_RUNNING');
    const retryable = items.filter((item) => item!.status === 'failed' || item!.status === 'cancelled');
    if (!retryable.length) return;
    if (!this.dependencies.sessionFor(runtime.job.deviceId)) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
    runtime.job.status = 'running';
    for (const item of retryable) {
      item!.status = 'waiting';
      item!.errorCode = null;
      item!.bytesDone = 0;
    }
    this.emit(runtime, true);
    void this.run(runtime, retryable.map((item) => item!.itemId));
  }

  /**
   * Points one item at the same file found again on a new connection, so it can be retried after
   * the phone was unplugged. The job follows the new connection.
   */
  rebind(jobId: string, itemId: string, deviceId: string, objectId: string, object: AdapterObject): void {
    const runtime = this.jobs.get(jobId);
    const item = runtime?.job.items.find((candidate) => candidate.itemId === itemId);
    if (!runtime || !item) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_ITEM');
    if (runtime.job.status === 'running') throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'JOB_RUNNING');
    runtime.job.deviceId = deviceId;
    item.objectId = objectId;
    runtime.objects.set(objectId, object);
  }

  /** Aborts every running job and waits for nothing: temporaries are removed by the copy itself. */
  cancelAll(): void {
    for (const jobId of this.jobs.keys()) this.cancel(jobId);
  }

  private lastEmit = new Map<string, number>();

  private emit(runtime: ImportJobRuntime, force: boolean): void {
    const now = this.dependencies.now?.() ?? Date.now();
    const interval = this.dependencies.progressIntervalMs ?? 200;
    const last = this.lastEmit.get(runtime.job.jobId) ?? 0;
    if (!force && now - last < interval) return;
    this.lastEmit.set(runtime.job.jobId, now);
    this.dependencies.onUpdate(structuredClone(runtime.job));
  }

  private async run(runtime: ImportJobRuntime, itemIds: string[]): Promise<void> {
    for (const itemId of itemIds) {
      const item = runtime.job.items.find((candidate) => candidate.itemId === itemId)!;
      if (runtime.job.status !== 'running') break;
      await this.copyItem(runtime, item);
    }
    if (runtime.job.status === 'running') runtime.job.status = 'finished';
    runtime.controller = null;
    this.emit(runtime, true);
  }

  private async copyItem(runtime: ImportJobRuntime, item: AndroidImportItem): Promise<void> {
    const session = this.dependencies.sessionFor(runtime.job.deviceId);
    const object = runtime.objects.get(item.objectId);
    if (!session || !object) {
      item.status = 'failed';
      item.errorCode = 'ANDROID_SESSION_EXPIRED';
      this.emit(runtime, true);
      return;
    }
    const controller = new AbortController();
    runtime.controller = controller;
    item.status = 'copying';
    item.bytesDone = 0;
    this.emit(runtime, true);
    try {
      const available = await freeBytes(runtime.job.directory);
      if (available !== null && available < object.size) throw new AndroidTransferError('DISK_SPACE_LOW');
      const result = await importObject({
        session,
        object,
        directory: runtime.job.directory,
        signal: controller.signal,
        onProgress: (bytes) => {
          item.bytesDone = bytes;
          this.emit(runtime, false);
        },
        onVerifying: () => {
          item.status = 'verifying';
          this.emit(runtime, true);
        },
        verifyReadable: this.dependencies.verifyReadable,
      });
      item.status = 'ready';
      item.bytesDone = object.size;
      item.localPath = result.localPath;
      item.unsupported = result.unsupported;
    } catch (error) {
      const code = controller.signal.aborted ? 'ANDROID_TRANSFER_CANCELLED' : transferErrorCode(error);
      if (code === 'ANDROID_DEVICE_DISCONNECTED') this.dependencies.onDisconnected?.(session);
      item.status = code === 'ANDROID_TRANSFER_CANCELLED' ? 'cancelled' : 'failed';
      item.errorCode = code;
      item.bytesDone = 0;
    }
    this.emit(runtime, true);
  }
}
