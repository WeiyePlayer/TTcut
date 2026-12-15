import type { AndroidDeviceKind, AndroidStorageFileSystem, AndroidTransferErrorCode } from '../../shared/android-transfer';

/**
 * Platform boundary for MTP access. Windows (WPD) and macOS (libmtp) helpers implement it out of
 * process; tests use the in-memory adapter. Handles are only valid inside the session that issued
 * them and must not be persisted.
 */

export type AdapterDevice = {
  /** Adapter-local handle for opening a session; changes across reconnects. */
  handle: string;
  manufacturer: string;
  model: string;
  friendlyName: string;
  /** Stable system id (WPD PnP id, USB serial). Null when the device exposes none. */
  stableId: string | null;
  kind: AndroidDeviceKind;
  /** Present but held by another program, so its kind could not be read. */
  busy?: boolean;
};

export type AdapterStorage = {
  handle: string;
  label: string;
  removable: boolean;
  fileSystem: AndroidStorageFileSystem;
  freeBytes: number | null;
  capacityBytes: number | null;
};

export type AdapterObject = {
  handle: string;
  name: string;
  isFolder: boolean;
  size: number;
  capturedAtMs: number | null;
  modifiedAtMs: number | null;
};

export type TransferOptions = {
  signal: AbortSignal;
  onProgress(bytesDone: number): void;
};

export interface AdapterSession {
  storages(): Promise<AdapterStorage[]>;
  /** Lists one folder; `folderHandle` null means the storage root. */
  listFolder(storageHandle: string, folderHandle: string | null): Promise<AdapterObject[]>;
  /** Resolves a slash-separated path below the storage root, creating missing folders. */
  ensureFolder(storageHandle: string, folderPath: string): Promise<string>;
  /** Streams an object into `destinationPath`, which the caller owns. */
  download(objectHandle: string, destinationPath: string, options: TransferOptions): Promise<void>;
  /** Writes `sourcePath` as a new object and returns its handle after the device commits it. */
  upload(storageHandle: string, folderHandle: string, name: string, sourcePath: string, size: number, options: TransferOptions): Promise<string>;
  deleteObject(objectHandle: string): Promise<void>;
  /**
   * The device's own thumbnail of an object, never the object's content; null when it has none
   * of at most `maxBytes`. Adapters without thumbnail access leave this out.
   */
  thumbnail?(objectHandle: string, maxBytes: number): Promise<Buffer | null>;
  /**
   * At most `length` bytes of an object from `offset`, shorter only at its end. Used to read a
   * video's index and first frame for a cover when the device has no thumbnail.
   */
  readRange?(objectHandle: string, offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface AndroidTransferAdapter {
  listDevices(): Promise<AdapterDevice[]>;
  openSession(deviceHandle: string): Promise<AdapterSession>;
  /** Ends helper processes; sessions must already be closed. */
  dispose?(): void;
}

/** Error raised by adapters and the transfer services with a contract error code. */
export class AndroidTransferError extends Error {
  constructor(readonly code: AndroidTransferErrorCode, message: string = code) {
    super(message);
    this.name = 'AndroidTransferError';
  }
}

export function transferErrorCode(error: unknown): AndroidTransferErrorCode {
  if (error instanceof AndroidTransferError) return error.code;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC') return 'DISK_SPACE_LOW';
  if (code === 'ABORT_ERR' || (error as Error | undefined)?.name === 'AbortError') return 'ANDROID_TRANSFER_CANCELLED';
  return 'ANDROID_TRANSFER_FAILED';
}

/**
 * Creates the real adapter on first use. A failure (missing or corrupt helper) is reported as
 * ANDROID_HELPER_UNAVAILABLE and retried on the next call, so local editing never depends on it.
 */
export function lazyAdapter(create: () => Promise<AndroidTransferAdapter>): AndroidTransferAdapter {
  let adapter: Promise<AndroidTransferAdapter> | null = null;
  const resolve = () => {
    adapter ??= create().catch((error) => {
      adapter = null;
      throw new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE', String((error as Error)?.message ?? error));
    });
    return adapter;
  };
  let created: AndroidTransferAdapter | null = null;
  return {
    listDevices: async () => (created = await resolve()).listDevices(),
    openSession: async (handle) => (created = await resolve()).openSession(handle),
    dispose: () => created?.dispose?.(),
  };
}

/** Adapter used where no helper is packaged yet: reports itself unavailable instead of guessing. */
export const unavailableAdapter: AndroidTransferAdapter = {
  listDevices: () => Promise.reject(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE')),
  openSession: () => Promise.reject(new AndroidTransferError('ANDROID_HELPER_UNAVAILABLE')),
};
