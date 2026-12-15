import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isAndroidTransferErrorCode } from '../../shared/android-transfer';
import {
  AndroidTransferError,
  type AdapterDevice,
  type AdapterObject,
  type AdapterSession,
  type AdapterStorage,
  type AndroidTransferAdapter,
  type TransferOptions,
} from './adapter';

/**
 * Adapter for the out-of-process MTP helper (Windows WPD or macOS libmtp). One helper
 * process serves all devices; commands run serially in it. A command that makes no progress for
 * `stallTimeoutMs` kills the helper, which releases the USB interface; the next call restarts it.
 */

const ROOT_PARENT = '4294967295';

type HelperDevice = {
  handle: string;
  vendorId: number;
  productId: number;
  busy: boolean;
  manufacturer?: string;
  model?: string;
  serial?: string;
  friendlyName?: string;
  android?: boolean;
};

type HelperStorage = {
  handle: string;
  label: string;
  removable: boolean;
  filesystem?: string;
  readOnly: boolean;
  capacityBytes: number;
  freeBytes: number | null;
};

type HelperObject = { handle: string; name: string; isFolder: boolean; size: number; modifiedAt: number };

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  onProgress?: ((bytes: number) => void) | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  stallMs: number;
};

/**
 * How long a command may go without a reply or progress line. Listing a folder of thousands of
 * objects emits nothing until it ends (about 15 ms per object on Android), so it gets far longer
 * than a transfer, which reports progress at least every 200 ms while bytes move.
 */
const STALL_MS: Record<string, number> = { devices: 60_000, storages: 60_000, list: 180_000, mkdir: 60_000, delete: 60_000, close: 30_000, thumb: 10_000, range: 10_000 };

export type HelperAdapterOptions = {
  helperPath: string;
  /** No-progress limit for transfers; other commands use STALL_MS. */
  stallTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Receives the helper's diagnostic stderr lines (prefixed "ttcut: "), e.g. slow WPD calls. */
  log?: (line: string) => void;
};

export class MtpHelperAdapter implements AndroidTransferAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: HelperAdapterOptions) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const child = spawn(this.options.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.options.env ?? process.env });
    this.child = child;
    this.ready = new Promise<void>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      let started = false;
      lines.on('line', (line) => {
        if (this.child !== child) return;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
        if (!started && message.ready === true) { started = true; resolve(); return; }
        const pending = this.pending.get(Number(message.id));
        if (!pending) return;
        if (typeof message.progress === 'number') {
          this.arm(pending);
          pending.onProgress?.(message.progress);
          return;
        }
        this.pending.delete(Number(message.id));
        if (pending.timer) clearTimeout(pending.timer);
        if (message.ok === true) pending.resolve(message.result);
        else {
          const code = isAndroidTransferErrorCode(message.code) ? message.code : 'ANDROID_TRANSFER_FAILED';
          pending.reject(new AndroidTransferError(code, String(message.message ?? code)));
        }
      });
      const log = this.options.log;
      // Only the helper's own "ttcut:" lines; libmtp repeats device banners on every poll.
      if (log) createInterface({ input: child.stderr }).on('line', (line) => { if (line.startsWith('ttcut: ')) log(line.slice(7)); });
      else child.stderr.resume();
      child.stdin.on('error', () => {
        if (this.child === child) child.kill('SIGKILL');
      });
      child.once('error', (error) => {
        if (this.child === child) this.reset(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE', error.message));
        if (!started) reject(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE', error.message));
      });
      child.once('exit', () => {
        // A helper replaced after dispose() must not clear its successor.
        if (this.child === child) this.reset(new AndroidTransferError('ANDROID_DEVICE_DISCONNECTED', 'MTP helper exited'));
        if (!started) reject(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE', 'MTP helper exited'));
      });
    });
    return this.ready;
  }

  private reset(error: Error): void {
    this.child = null;
    this.ready = null;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private arm(pending: Pending): void {
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      // A blocked WPD driver can delay process exit even after TerminateProcess.
      // Settle the request now so the UI can recover and retry independently.
      const child = this.child;
      this.reset(new AndroidTransferError('ANDROID_DEVICE_DISCONNECTED', 'MTP helper stalled'));
      child?.kill('SIGKILL');
    }, pending.stallMs);
  }

  /** Runs one helper command; commands are serialised because libmtp is not thread-safe. */
  request<T>(command: string, args: string[] = [], transfer?: TransferOptions): Promise<T> {
    const run = async (): Promise<T> => {
      await this.start();
      transfer?.signal.throwIfAborted();
      const child = this.child!;
      const id = this.nextId++;
      return new Promise<T>((resolve, reject) => {
        const pending: Pending = {
          resolve: resolve as (value: unknown) => void,
          reject,
          onProgress: transfer?.onProgress,
          timer: null,
          stallMs: STALL_MS[command] ?? this.options.stallTimeoutMs ?? 60_000,
        };
        this.pending.set(id, pending);
        this.arm(pending);
        const onAbort = () => {
          if (process.platform === 'win32') {
            child.stdin.write(`0\tcancel\t${id}\n`);
            pending.stallMs = Math.min(pending.stallMs, 5000);
            this.arm(pending);
          } else child.kill('SIGUSR1');
        };
        transfer?.signal.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => transfer?.signal.removeEventListener('abort', onAbort);
        pending.resolve = (value) => { cleanup(); resolve(value as T); };
        pending.reject = (error) => { cleanup(); reject(error); };
        child.stdin.write(`${[String(id), command, ...args].map(encodeURIComponent).join('\t')}\n`);
      });
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async listDevices(): Promise<AdapterDevice[]> {
    const result = await this.request<{ mtp: HelperDevice[]; iphones: number }>('devices');
    const devices: AdapterDevice[] = result.mtp.map((device) => ({
      handle: device.handle,
      manufacturer: device.manufacturer ?? '',
      model: device.model ?? '',
      friendlyName: device.friendlyName || [device.manufacturer, device.model].filter(Boolean).join(' '),
      stableId: device.serial ? `mtp-serial:${device.vendorId}:${device.serial}` : null,
      kind: device.busy ? 'unknown' : device.android ? 'android' : 'unknown',
      busy: device.busy,
    }));
    for (let index = 0; index < result.iphones; index += 1) {
      devices.push({ handle: `iphone-${index}`, manufacturer: 'Apple', model: 'iPhone', friendlyName: 'iPhone', stableId: null, kind: 'iphone' });
    }
    return devices;
  }

  async openSession(deviceHandle: string): Promise<AdapterSession> {
    const devices = await this.listDevices();
    const device = devices.find((candidate) => candidate.handle === deviceHandle);
    if (!device) throw new AndroidTransferError('ANDROID_DEVICE_NOT_FOUND');
    if (device.busy) throw new AndroidTransferError('ANDROID_DEVICE_BUSY');
    return new HelperSession(this, deviceHandle);
  }

  dispose(): void {
    const child = this.child;
    this.reset(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE', 'MTP helper stopped'));
    child?.stdin.end();
  }
}

class HelperSession implements AdapterSession {
  constructor(private readonly adapter: MtpHelperAdapter, private readonly device: string) {}

  async storages(): Promise<AdapterStorage[]> {
    const storages = await this.adapter.request<HelperStorage[]>('storages', [this.device]);
    return storages.filter((storage) => !storage.readOnly).map((storage) => ({
      handle: storage.handle,
      label: storage.label,
      removable: storage.removable,
      fileSystem: storage.filesystem?.toLowerCase() === 'fat32' ? 'fat32'
        : storage.filesystem?.toLowerCase() === 'exfat' ? 'exfat' : 'unknown',
      freeBytes: storage.freeBytes,
      capacityBytes: storage.capacityBytes || null,
    }));
  }

  async listFolder(storageHandle: string, folderHandle: string | null): Promise<AdapterObject[]> {
    const objects = await this.adapter.request<HelperObject[]>('list', [this.device, storageHandle, folderHandle ?? ROOT_PARENT]);
    return objects.map((object) => ({
      handle: object.handle,
      name: object.name,
      isFolder: object.isFolder,
      size: object.size,
      capturedAtMs: null,
      modifiedAtMs: object.modifiedAt > 0 ? object.modifiedAt * 1000 : null,
    }));
  }

  async ensureFolder(storageHandle: string, folderPath: string): Promise<string> {
    let parent: string | null = null;
    for (const part of folderPath.split('/').filter(Boolean)) {
      const objects = await this.listFolder(storageHandle, parent);
      const existing = objects.find((object) => object.isFolder && object.name.toLowerCase() === part.toLowerCase());
      parent = existing
        ? existing.handle
        : await this.adapter.request<string>('mkdir', [this.device, storageHandle, parent ?? ROOT_PARENT, part]);
    }
    if (parent === null) throw new AndroidTransferError('ANDROID_FOLDER_UNWRITABLE');
    return parent;
  }

  async download(objectHandle: string, destinationPath: string, options: TransferOptions): Promise<void> {
    await this.adapter.request('get', [this.device, objectHandle, destinationPath], options);
  }

  upload(storageHandle: string, folderHandle: string, name: string, sourcePath: string, _size: number, options: TransferOptions): Promise<string> {
    return this.adapter.request<string>('put', [this.device, storageHandle, folderHandle, name, sourcePath], options);
  }

  async deleteObject(objectHandle: string): Promise<void> {
    await this.adapter.request('delete', [this.device, objectHandle]);
  }

  async readRange(objectHandle: string, offset: number, length: number): Promise<Buffer> {
    const destination = path.join(tmpdir(), `ttcut-range-${randomUUID()}`);
    try {
      const result = await this.adapter.request<{ bytes: number }>('range', [this.device, objectHandle, String(offset), String(length), destination]);
      if (result.bytes === 0) return Buffer.alloc(0);
      const data = await readFile(destination);
      if (data.length !== result.bytes || data.length > length) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'Range length mismatch');
      return data;
    } finally {
      await rm(destination, { force: true }).catch(() => undefined);
    }
  }

  async thumbnail(objectHandle: string, maxBytes: number): Promise<Buffer | null> {
    const destination = path.join(tmpdir(), `ttcut-thumb-${randomUUID()}`);
    try {
      const result = await this.adapter.request<{ bytes: number } | null>('thumb', [this.device, objectHandle, destination, String(maxBytes)]);
      if (!result) return null;
      const data = await readFile(destination);
      return data.length > 0 && data.length <= maxBytes ? data : null;
    } finally {
      await rm(destination, { force: true }).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.adapter.request('close', [this.device]).catch(() => undefined);
  }
}
