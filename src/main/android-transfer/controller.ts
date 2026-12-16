import path from 'node:path';
import type {
  AndroidConnectionState,
  AndroidFolderListing,
  AndroidImportJob,
  AndroidRecentVideos,
  AndroidThumbnail,
  AndroidSendIntent,
  AndroidSendJob,
  AndroidTransferEvent,
  AndroidVideoSummary,
} from '../../shared/android-transfer';
import { AndroidTransferError, type AdapterSession, type AndroidTransferAdapter } from './adapter';
import { AndroidDeviceManager, type DeviceManagerDependencies, type ObjectOrigin } from './device-manager';
import { loadIdentitySecret } from './identity';
import { AndroidImportService } from './import-service';
import { AndroidSendService } from './send-service';
import { ExportOutputRegistry } from './export-outputs';
import { transferErrorCode } from './adapter';

export type ControllerDependencies = {
  adapter: AndroidTransferAdapter;
  /** Directory for the identity key and the send manifest. */
  stateDirectory: string;
  importRoot(): string;
  verifyReadable?: ((filePath: string) => Promise<boolean>) | undefined;
  emit(event: AndroidTransferEvent): void;
  log(level: 'INFO' | 'WARN' | 'ERROR', message: string): void;
  /** Whether an export task with this id is still running in Main. */
  isExportRunning?: ((taskId: string) => boolean) | undefined;
  /** Turns a phone video's first keyframe into a cover; see DeviceManagerDependencies. */
  decodeCover?: DeviceManagerDependencies['decodeCover'];
  pollIntervalMs?: number;
};

/**
 * Ties device sessions, imports and the send queue together. Devices are only enumerated while
 * the phone panel is open or a send waits for its device; nothing is scanned otherwise.
 */
export class AndroidTransferController {
  readonly devices: AndroidDeviceManager;
  readonly imports: AndroidImportService;
  readonly sends: AndroidSendService;
  readonly exportOutputs = new ExportOutputRegistry();
  private panelOpen = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<AndroidConnectionState> | null = null;
  private secret: Promise<Buffer> | null = null;
  private loaded: Promise<void> | null = null;
  private readonly importOrigins = new Map<string, { origin: ObjectOrigin; deviceId: string }>();
  private readonly listeners = new Set<(event: AndroidTransferEvent) => void>();
  /** Set while a CLI phone task needs the connection: devices stay open and are watched. */
  private cliHold = false;

  constructor(private readonly dependencies: ControllerDependencies) {
    this.devices = new AndroidDeviceManager({
      adapter: dependencies.adapter,
      identitySecret: () => (this.secret ??= loadIdentitySecret(dependencies.stateDirectory)),
      ...(dependencies.decodeCover ? { decodeCover: dependencies.decodeCover } : {}),
    });
    this.imports = new AndroidImportService({
      importRoot: dependencies.importRoot,
      sessionFor: (deviceId) => this.devices.sessionFor(deviceId),
      verifyReadable: dependencies.verifyReadable,
      onUpdate: (job) => this.emit({ type: 'import', job }),
      onDisconnected: (session) => this.deviceLost(session),
    });
    this.sends = new AndroidSendService({
      manifestPath: path.join(dependencies.stateDirectory, 'android-send-manifest.json'),
      targetFor: (digest) => this.devices.targetFor(digest),
      onUpdate: (job) => {
        this.emit({ type: 'send', job });
        this.updateWatching();
      },
      onDisconnected: (session) => this.deviceLost(session),
      log: dependencies.log,
    });
  }

  /** Events also reach Main-side observers such as the CLI, besides the window. */
  onEvent(listener: (event: AndroidTransferEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AndroidTransferEvent): void {
    this.dependencies.emit(event);
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* an observer must never break a transfer */ }
    }
  }

  /**
   * Keeps phone sessions (and the ids a scan issued) while a CLI phone task
   * needs them, and watches for the phone to come back. Released like the
   * panel: idle sessions close once nothing needs them.
   */
  async holdForCli(hold: boolean): Promise<void> {
    if (this.cliHold === hold) return;
    this.cliHold = hold;
    this.updateWatching();
    if (!hold && !this.panelOpen && !this.imports.hasRunningJobs() && !this.sends.hasPendingWork()) await this.devices.release();
  }

  /** Restores pending sends from the last run; they wait for the user's confirmation. */
  load(): Promise<void> {
    return (this.loaded ??= this.sends.load());
  }

  async openPanel(): Promise<AndroidConnectionState> {
    this.panelOpen = true;
    this.updateWatching();
    return this.refresh();
  }

  /** Closes the panel; idle sessions are released unless an import or send still needs them. */
  async closePanel(): Promise<void> {
    this.panelOpen = false;
    this.updateWatching();
    if (!this.cliHold && !this.imports.hasRunningJobs() && !this.sends.hasPendingWork()) await this.devices.release();
  }

  refresh(): Promise<AndroidConnectionState> {
    this.refreshing ??= this.devices.refresh().then((state) => {
      this.emit({ type: 'connection', state });
      this.sends.pump();
      return state;
    }).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private deviceLost(session: AdapterSession): void {
    this.devices.forget(session);
    this.updateWatching();
    void this.refresh().catch(() => undefined);
  }

  listFolder(deviceId: string, storageId: string, folderId: string | null): Promise<AndroidFolderListing> {
    return this.devices.listFolder(deviceId, storageId, folderId);
  }

  recentVideos(deviceId: string, storageId: string, scanId?: string): Promise<AndroidRecentVideos> {
    const onBatch = scanId ? (videos: AndroidVideoSummary[]) => this.emit({ type: 'recent-batch', scanId, videos }) : undefined;
    return this.devices.recentVideos(deviceId, storageId, onBatch);
  }

  /**
   * A cover for a listed video. Copies and sends come first: while one moves bytes, covers wait as
   * placeholders (not remembered as failures) instead of queuing behind it on the phone.
   */
  async thumbnail(deviceId: string, objectId: string): Promise<AndroidThumbnail> {
    if (this.imports.hasRunningJobs() || this.sends.isTransferring()) return null;
    return this.devices.thumbnail(deviceId, objectId);
  }

  async startImport(deviceId: string, objectIds: string[]): Promise<AndroidImportJob> {
    const entries = this.devices.objectsFor(deviceId, objectIds);
    const job = await this.imports.start(deviceId, entries);
    for (const item of job.items) {
      const origin = this.devices.originOf(deviceId, item.objectId);
      if (origin) this.importOrigins.set(`${job.jobId}:${item.itemId}`, { origin, deviceId });
    }
    return job;
  }

  /**
   * Retries one import item. After a reconnect the old ids are gone, so the file is found again on
   * the same trusted phone by storage, folder, name and size before copying restarts.
   */
  async retryImport(jobId: string, itemId: string): Promise<void> {
    await this.rebindImport(jobId, itemId);
    await this.imports.retry(jobId, itemId);
  }

  /** Retries every failed or cancelled item of a finished import job; copied items are kept. */
  async retryFailedImports(jobId: string): Promise<void> {
    const job = this.imports.job(jobId);
    if (!job) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_JOB');
    const itemIds = job.items.filter((item) => item.status === 'failed' || item.status === 'cancelled').map((item) => item.itemId);
    for (const itemId of itemIds) await this.rebindImport(jobId, itemId);
    await this.imports.retryMany(jobId, itemIds);
  }

  private async rebindImport(jobId: string, itemId: string): Promise<void> {
    const key = `${jobId}:${itemId}`;
    const binding = this.importOrigins.get(key);
    if (binding && !this.devices.sessionFor(binding.deviceId)) {
      await this.refresh();
      const found = await this.devices.locate(binding.origin);
      if (!found) throw new AndroidTransferError('ANDROID_DEVICE_NOT_FOUND');
      this.imports.rebind(jobId, itemId, found.deviceId, found.objectId, found.object);
      this.importOrigins.set(key, { origin: binding.origin, deviceId: found.deviceId });
    }
  }

  /** Ready local paths of an import job, for handing to the existing video selection flow. */
  readyImportPaths(jobId: string): string[] {
    const job = this.imports.job(jobId);
    if (!job) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_JOB');
    return job.items.filter((item) => item.status === 'ready' && !item.unsupported && item.localPath).map((item) => item.localPath!);
  }

  /**
   * Queues computer files produced by an export for the device the user confirmed. Callers pass
   * only paths Main itself registered for that export; renderer input never reaches here as a path.
   */
  async queueSend(intent: AndroidSendIntent, files: Array<{ localPath: string; warning: boolean }>): Promise<AndroidSendJob> {
    await this.load();
    const target = this.devices.sendTarget(intent.deviceId, intent.storageId);
    if (!target.persistent) this.dependencies.log('INFO', 'Android send bound to this connection: the phone exposes no unique stable id.');
    const job = await this.sends.enqueue({
      targetDigest: target.digest,
      targetLabel: target.label,
      storageLabel: target.storageLabel,
      files,
    });
    this.updateWatching();
    return job;
  }

  /**
   * Saves an export's outputs to the phone the user picked. The target is fixed now; the files are
   * queued once the export finishes (at once if it already has). Repeating the request for the
   * same task and phone returns the existing send instead of sending twice.
   */
  async armExportSend(taskId: string, intent: AndroidSendIntent): Promise<{ status: 'armed' | 'queued'; jobId: string | null }> {
    await this.load();
    const target = this.devices.sendTarget(intent.deviceId, intent.storageId);
    const existing = this.exportOutputs.sentJob(taskId, target.digest);
    if (existing) return { status: existing === 'pending' ? 'armed' : 'queued', jobId: existing === 'pending' ? null : existing };
    if (!this.exportOutputs.finished(taskId) && !this.dependencies.isExportRunning?.(taskId)) {
      throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_EXPORT_TASK');
    }
    this.exportOutputs.markSent(taskId, target.digest, 'pending');
    const emit = (status: 'armed' | 'queued' | 'nothing_to_send' | 'failed', jobId: string | null, errorCode: ReturnType<typeof transferErrorCode> | null) => {
      this.emit({ type: 'export-send', taskId, status, jobId, errorCode });
    };
    const queue = async () => {
      const outputs = await this.exportOutputs.outputs(taskId);
      if (!outputs?.length) { emit('nothing_to_send', null, null); return null; }
      try {
        const job = await this.sends.enqueue({ targetDigest: target.digest, targetLabel: target.label, storageLabel: target.storageLabel, files: outputs });
        this.exportOutputs.markSent(taskId, target.digest, job.jobId);
        this.updateWatching();
        emit('queued', job.jobId, null);
        return job.jobId;
      } catch (error) {
        // Allow another attempt, e.g. after the user restored a moved file.
        this.exportOutputs.clearSent(taskId, target.digest);
        emit('failed', null, transferErrorCode(error));
        return null;
      }
    };
    if (this.exportOutputs.finished(taskId)) {
      const jobId = await queue();
      return { status: jobId ? 'queued' : 'armed', jobId };
    }
    emit('armed', null, null);
    void queue();
    return { status: 'armed', jobId: null };
  }

  /** Sends a job's unsent items to a newly picked phone, e.g. after an untrusted phone reconnected. */
  async retargetSend(jobId: string, intent: AndroidSendIntent): Promise<AndroidSendJob> {
    await this.load();
    const target = this.devices.sendTarget(intent.deviceId, intent.storageId);
    const job = await this.sends.retarget(jobId, { targetDigest: target.digest, targetLabel: target.label, storageLabel: target.storageLabel });
    this.updateWatching();
    return job;
  }

  hasPendingWork(): boolean {
    return this.imports.hasRunningJobs() || this.sends.hasPendingWork();
  }

  /** Work that app exit would interrupt, so closing asks first. */
  isTransferring(): boolean {
    return this.imports.hasRunningJobs() || this.sends.isTransferring();
  }

  /** Aborts transfers for app exit; unfinished sends stay in the manifest. */
  async shutdown(): Promise<void> {
    this.stopWatching();
    this.imports.cancelAll();
    this.sends.abortAll();
    await this.devices.release();
    this.dependencies.adapter.dispose?.();
  }

  private updateWatching(): void {
    const waiting = this.sends.jobsSnapshot().some((job) => job.status === 'waiting_for_device');
    if (this.panelOpen || this.cliHold || waiting) this.startWatching();
    else this.stopWatching();
  }

  private startWatching(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.refresh().catch(() => undefined); }, this.dependencies.pollIntervalMs ?? 2000);
    this.timer.unref?.();
  }

  private stopWatching(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
