import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { AndroidDeviceKind, AndroidStorageFileSystem } from '../../shared/android-transfer';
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
 * In-memory MTP adapter for tests and the development harness. Faults are injected per device so
 * services can be exercised against disconnects, lost acknowledgements, full storage and busy
 * devices without hardware.
 */

type MockNode = {
  handle: string;
  name: string;
  parent: string | null;
  storage: string;
  isFolder: boolean;
  content: Buffer;
  capturedAtMs: number | null;
  modifiedAtMs: number | null;
  thumbnail?: Buffer;
};

export type MockFaults = {
  /** Fails a transfer with DISCONNECTED after this many bytes. */
  disconnectAfterBytes?: number;
  /** Number of transfers that complete normally before `disconnectAfterBytes` applies. */
  afterTransfers?: number;
  /** The next upload commits on the device but the acknowledgement is lost. */
  loseUploadAck?: boolean;
  /** Opening a session fails as if another program holds the device. */
  busy?: boolean;
};

export type MockStorageSpec = {
  label?: string;
  removable?: boolean;
  fileSystem?: AndroidStorageFileSystem;
  capacityBytes?: number | null;
  /** When set, free space is reported and enforced; null means unknown. */
  freeBytes?: number | null;
};

export type MockDeviceSpec = {
  manufacturer?: string;
  model?: string;
  stableId?: string | null;
  kind?: AndroidDeviceKind;
  storages?: Record<string, MockStorageSpec>;
};

type MockStorageState = Required<Omit<MockStorageSpec, 'freeBytes' | 'capacityBytes'>> & {
  freeBytes: number | null;
  capacityBytes: number | null;
};

type MockDeviceState = {
  handle: string;
  spec: Required<Omit<MockDeviceSpec, 'storages'>>;
  storages: Map<string, MockStorageState>;
  nodes: Map<string, MockNode>;
  faults: MockFaults;
  connected: boolean;
  generation: number;
};

export class MockAndroidAdapter implements AndroidTransferAdapter {
  private readonly devices = new Map<string, MockDeviceState>();
  private nextHandle = 1;
  /** Chunk size used to report progress and to honour cancellation between writes. */
  chunkSize = 64 * 1024;
  /** Delay after each chunk, to keep a transfer in flight while a test acts on it. */
  chunkDelayMs = 0;

  /** @internal */
  pause(): Promise<void> {
    return new Promise((resolve) => (this.chunkDelayMs > 0 ? setTimeout(resolve, this.chunkDelayMs) : setImmediate(resolve)));
  }

  private id(prefix: string): string {
    const value = `${prefix}${this.nextHandle}`;
    this.nextHandle += 1;
    return value;
  }

  addDevice(key: string, spec: MockDeviceSpec = {}): void {
    const storages = new Map<string, MockStorageState>();
    for (const [storageKey, storage] of Object.entries(spec.storages ?? { internal: {} })) {
      storages.set(storageKey, {
        label: storage.label ?? 'Internal shared storage',
        removable: storage.removable ?? false,
        fileSystem: storage.fileSystem ?? 'other',
        capacityBytes: storage.capacityBytes ?? null,
        freeBytes: storage.freeBytes ?? null,
      });
    }
    this.devices.set(key, {
      handle: this.id('dev'),
      spec: {
        manufacturer: spec.manufacturer ?? 'Xiaomi',
        model: spec.model ?? 'Mock phone',
        stableId: spec.stableId === undefined ? `serial-${key}` : spec.stableId,
        kind: spec.kind ?? 'android',
      },
      storages,
      nodes: new Map(),
      faults: {},
      connected: true,
      generation: 0,
    });
  }

  private device(key: string): MockDeviceState {
    const device = this.devices.get(key);
    if (!device) throw new Error(`Unknown mock device ${key}`);
    return device;
  }

  /** Adds a file under a slash-separated path, creating folders. Returns its handle. */
  addFile(key: string, storageKey: string, filePath: string, content: Buffer, times: { capturedAtMs?: number; modifiedAtMs?: number } = {}): string {
    const device = this.device(key);
    const parts = filePath.split('/').filter(Boolean);
    const name = parts.pop()!;
    const parent = this.ensurePath(device, storageKey, parts);
    const handle = this.id('obj');
    device.nodes.set(handle, {
      handle, name, parent, storage: storageKey, isFolder: false, content,
      capturedAtMs: times.capturedAtMs ?? null, modifiedAtMs: times.modifiedAtMs ?? null,
    });
    return handle;
  }

  /** Gives a file a device thumbnail, as phones do for camera videos. */
  setThumbnail(key: string, handle: string, image: Buffer): void {
    const node = this.device(key).nodes.get(handle);
    if (!node || node.isFolder) throw new Error(`No mock file ${handle}`);
    node.thumbnail = image;
  }

  /** Thumbnail, range and full-content reads served so far, to prove covers never pull whole videos. */
  readonly reads = { thumbnails: 0, downloads: 0, listings: 0, rangeBytes: 0 };

  /** Offer range reads, as the real helpers do, so covers can fall back to a video's first frame. */
  rangeReads = false;

  /** Replaces the content of an existing file (keeps its handle), as if edited on the phone. */
  replaceFile(key: string, storageKey: string, filePath: string, content: Buffer): void {
    const device = this.device(key);
    const parts = filePath.split('/').filter(Boolean);
    const name = parts.pop()!;
    const parent = this.findPath(device, storageKey, parts);
    const node = [...device.nodes.values()].find((candidate) => candidate.storage === storageKey && candidate.parent === parent && candidate.name === name);
    if (!node) throw new Error(`No mock file ${filePath}`);
    node.content = content;
  }

  /** Returns the file at a slash-separated path, or null. */
  fileAt(key: string, storageKey: string, filePath: string): Buffer | null {
    const device = this.device(key);
    const parts = filePath.split('/').filter(Boolean);
    let parent: string | null = null;
    for (let index = 0; index < parts.length; index += 1) {
      const node = [...device.nodes.values()].find((candidate) => (
        candidate.storage === storageKey && candidate.parent === parent && candidate.name === parts[index]
      ));
      if (!node) return null;
      if (index === parts.length - 1) return node.isFolder ? null : node.content;
      parent = node.handle;
    }
    return null;
  }

  /** Names of files in a folder path. */
  filesIn(key: string, storageKey: string, folderPath: string): string[] {
    const device = this.device(key);
    const parent = this.findPath(device, storageKey, folderPath.split('/').filter(Boolean));
    if (parent === undefined) return [];
    return [...device.nodes.values()]
      .filter((node) => node.storage === storageKey && node.parent === parent && !node.isFolder)
      .map((node) => node.name);
  }

  /** Changes the free space a storage reports, e.g. after the user cleared some room. */
  setFreeBytes(key: string, storageKey: string, freeBytes: number | null): void {
    const storage = this.device(key).storages.get(storageKey);
    if (!storage) throw new Error(`Unknown mock storage ${storageKey}`);
    storage.freeBytes = freeBytes;
  }

  setFaults(key: string, faults: MockFaults): void {
    this.device(key).faults = { ...faults };
  }

  /** Unplugs the device: open sessions fail; a later `connect` issues new handles. */
  disconnect(key: string): void {
    const device = this.device(key);
    device.connected = false;
    device.generation += 1;
  }

  connect(key: string): void {
    const device = this.device(key);
    device.connected = true;
    device.handle = this.id('dev');
  }

  async listDevices(): Promise<AdapterDevice[]> {
    return [...this.devices.values()].filter((device) => device.connected).map((device) => ({
      handle: device.handle,
      manufacturer: device.spec.manufacturer,
      model: device.spec.model,
      friendlyName: `${device.spec.manufacturer} ${device.spec.model}`,
      stableId: device.spec.stableId,
      kind: device.spec.kind,
    }));
  }

  async openSession(deviceHandle: string): Promise<AdapterSession> {
    const device = [...this.devices.values()].find((candidate) => candidate.connected && candidate.handle === deviceHandle);
    if (!device) throw new AndroidTransferError('ANDROID_DEVICE_NOT_FOUND');
    if (device.faults.busy) throw new AndroidTransferError('ANDROID_DEVICE_BUSY');
    return new MockSession(this, device, device.generation);
  }

  /** @internal */
  ensurePath(device: MockDeviceState, storageKey: string, parts: string[]): string | null {
    let parent: string | null = null;
    for (const part of parts) {
      let folder = [...device.nodes.values()].find((node) => (
        node.storage === storageKey && node.parent === parent && node.isFolder && node.name === part
      ));
      if (!folder) {
        folder = {
          handle: this.id('obj'), name: part, parent, storage: storageKey, isFolder: true,
          content: Buffer.alloc(0), capturedAtMs: null, modifiedAtMs: null,
        };
        device.nodes.set(folder.handle, folder);
      }
      parent = folder.handle;
    }
    return parent;
  }

  /** @internal */
  findPath(device: MockDeviceState, storageKey: string, parts: string[]): string | null | undefined {
    let parent: string | null = null;
    for (const part of parts) {
      const folder = [...device.nodes.values()].find((node) => (
        node.storage === storageKey && node.parent === parent && node.isFolder && node.name === part
      ));
      if (!folder) return undefined;
      parent = folder.handle;
    }
    return parent;
  }

  /** @internal */
  newHandle(): string {
    return this.id('obj');
  }
}

class MockSession implements AdapterSession {
  private closed = false;

  constructor(
    readonly adapter: MockAndroidAdapter,
    private readonly device: MockDeviceState,
    private readonly generation: number,
  ) {
    if (adapter.rangeReads) {
      this.readRange = async (objectHandle, offset, length) => {
        this.assertAlive();
        const content = this.device.nodes.get(objectHandle)?.content;
        if (!content) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_OBJECT');
        const data = Buffer.from(content.subarray(offset, offset + length));
        this.adapter.reads.rangeBytes += data.length;
        return data;
      };
    }
  }

  // Declared, not defined: without range support the session must not have the property at all.
  declare readRange?: NonNullable<AdapterSession['readRange']>;

  private assertAlive(): void {
    if (this.closed || !this.device.connected || this.device.generation !== this.generation) {
      throw new AndroidTransferError('ANDROID_DEVICE_DISCONNECTED');
    }
  }

  private storage(handle: string): MockStorageState {
    const storage = this.device.storages.get(handle);
    if (!storage) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_STORAGE');
    return storage;
  }

  async storages(): Promise<AdapterStorage[]> {
    this.assertAlive();
    return [...this.device.storages.entries()].map(([handle, storage]) => ({ handle, ...storage }));
  }

  async thumbnail(objectHandle: string, maxBytes: number): Promise<Buffer | null> {
    this.assertAlive();
    this.adapter.reads.thumbnails += 1;
    const image = this.device.nodes.get(objectHandle)?.thumbnail;
    return image && image.length <= maxBytes ? Buffer.from(image) : null;
  }

  async listFolder(storageHandle: string, folderHandle: string | null): Promise<AdapterObject[]> {
    this.assertAlive();
    this.storage(storageHandle);
    this.adapter.reads.listings += 1;
    return [...this.device.nodes.values()]
      .filter((node) => node.storage === storageHandle && node.parent === folderHandle)
      .map((node) => ({
        handle: node.handle, name: node.name, isFolder: node.isFolder, size: node.content.length,
        capturedAtMs: node.capturedAtMs, modifiedAtMs: node.modifiedAtMs,
      }));
  }

  async ensureFolder(storageHandle: string, folderPath: string): Promise<string> {
    this.assertAlive();
    this.storage(storageHandle);
    const handle = this.adapter.ensurePath(this.device, storageHandle, folderPath.split('/').filter(Boolean));
    if (handle === null) throw new AndroidTransferError('ANDROID_FOLDER_UNWRITABLE');
    return handle;
  }

  /** Consumes the disconnect fault: returns the byte budget for this transfer, if any. */
  private takeDisconnectBudget(): number | null {
    const budget = this.device.faults.disconnectAfterBytes;
    if (budget === undefined) return null;
    if ((this.device.faults.afterTransfers ?? 0) > 0) {
      this.device.faults.afterTransfers! -= 1;
      return null;
    }
    delete this.device.faults.disconnectAfterBytes;
    return budget;
  }

  private unplug(): never {
    this.device.connected = false;
    this.device.generation += 1;
    throw new AndroidTransferError('ANDROID_DEVICE_DISCONNECTED');
  }

  async download(objectHandle: string, destinationPath: string, options: TransferOptions): Promise<void> {
    this.assertAlive();
    this.adapter.reads.downloads += 1;
    const node = this.device.nodes.get(objectHandle);
    if (!node || node.isFolder) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_OBJECT');
    const budget = this.takeDisconnectBudget();
    const output = createWriteStream(destinationPath, { flags: 'wx' });
    let done = 0;
    const chunkSize = this.adapter.chunkSize;
    const content = node.content;
    const session = this;
    async function* chunks() {
      for (let offset = 0; offset < content.length; offset += chunkSize) {
        options.signal.throwIfAborted();
        session.assertAlive();
        const chunk = content.subarray(offset, Math.min(content.length, offset + chunkSize));
        if (budget !== null && done + chunk.length > budget) {
          yield chunk.subarray(0, Math.max(0, budget - done));
          session.unplug();
        }
        done += chunk.length;
        options.onProgress(done);
        yield chunk;
        await session.adapter.pause();
      }
    }
    await pipeline(chunks, output, { signal: options.signal });
  }

  async upload(storageHandle: string, folderHandle: string, name: string, sourcePath: string, size: number, options: TransferOptions): Promise<string> {
    this.assertAlive();
    const storage = this.storage(storageHandle);
    const folder = this.device.nodes.get(folderHandle);
    if (!folder?.isFolder) throw new AndroidTransferError('ANDROID_FOLDER_UNWRITABLE');
    if (storage.fileSystem === 'fat32' && size >= 2 ** 32) throw new AndroidTransferError('ANDROID_FILE_TOO_LARGE_FOR_STORAGE');
    if (storage.freeBytes !== null && storage.freeBytes < size) throw new AndroidTransferError('ANDROID_STORAGE_FULL');
    const budget = this.takeDisconnectBudget();
    const loseAck = this.device.faults.loseUploadAck === true;
    if (loseAck) delete this.device.faults.loseUploadAck;
    const parts: Buffer[] = [];
    let done = 0;
    const session = this;
    const collect = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          options.signal.throwIfAborted();
          session.assertAlive();
          if (budget !== null && done + chunk.length > budget) {
            parts.push(chunk.subarray(0, Math.max(0, budget - done)));
            done = budget;
            session.unplug();
          }
          parts.push(chunk);
          done += chunk.length;
          options.onProgress(done);
          void session.adapter.pause().then(() => callback());
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    try {
      await pipeline(createReadStream(sourcePath, { highWaterMark: this.adapter.chunkSize }), collect, { signal: options.signal });
    } catch (error) {
      // Android removes an object whose transfer did not complete, except when the link dropped
      // after the last byte; model the common case: a partial object stays only on disconnect.
      if (error instanceof AndroidTransferError && error.code === 'ANDROID_DEVICE_DISCONNECTED' && done > 0) {
        this.store(storageHandle, folderHandle, name, Buffer.concat(parts));
      }
      throw error;
    }
    const handle = this.store(storageHandle, folderHandle, name, Buffer.concat(parts));
    if (storage.freeBytes !== null) storage.freeBytes -= size;
    if (loseAck) this.unplug();
    return handle;
  }

  private store(storageHandle: string, folderHandle: string, name: string, content: Buffer): string {
    const clash = [...this.device.nodes.values()].some((node) => node.parent === folderHandle && node.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'NAME_EXISTS');
    const handle = this.adapter.newHandle();
    this.device.nodes.set(handle, {
      handle, name, parent: folderHandle, storage: storageHandle, isFolder: false, content,
      capturedAtMs: null, modifiedAtMs: Date.now(),
    });
    return handle;
  }

  async deleteObject(objectHandle: string): Promise<void> {
    this.assertAlive();
    const node = this.device.nodes.get(objectHandle);
    if (!node || node.isFolder) throw new AndroidTransferError('ANDROID_TRANSFER_FAILED', 'UNKNOWN_OBJECT');
    this.device.nodes.delete(objectHandle);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
