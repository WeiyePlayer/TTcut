import { z } from 'zod';

/**
 * Contracts for Android USB (MTP) import and send-back. Device, storage and object ids are
 * opaque, session-scoped handles issued by Main; the renderer never submits local file paths
 * through these channels.
 */

const handle = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const ANDROID_TRANSFER_ERROR_CODES = [
  'ANDROID_HELPER_UNAVAILABLE',
  'ANDROID_DEVICE_NOT_FOUND',
  'ANDROID_DEVICE_DISCONNECTED',
  'ANDROID_DEVICE_BUSY',
  'ANDROID_DEVICE_LOCKED',
  'ANDROID_SESSION_EXPIRED',
  'ANDROID_TARGET_UNTRUSTED',
  'ANDROID_STORAGE_FULL',
  'ANDROID_FILE_TOO_LARGE_FOR_STORAGE',
  'ANDROID_FOLDER_UNWRITABLE',
  'ANDROID_SOURCE_CHANGED',
  'ANDROID_IMPORT_VERIFY_FAILED',
  'ANDROID_WRITE_UNCONFIRMED',
  'ANDROID_TRANSFER_CANCELLED',
  'ANDROID_TRANSFER_FAILED',
  'DISK_SPACE_LOW',
] as const;
export type AndroidTransferErrorCode = typeof ANDROID_TRANSFER_ERROR_CODES[number];

export function isAndroidTransferErrorCode(value: unknown): value is AndroidTransferErrorCode {
  return typeof value === 'string' && (ANDROID_TRANSFER_ERROR_CODES as readonly string[]).includes(value);
}

export type AndroidDeviceKind = 'android' | 'iphone' | 'unknown';
export type AndroidStorageFileSystem = 'fat32' | 'exfat' | 'other' | 'unknown';

export type AndroidStorageSummary = {
  storageId: string;
  label: string;
  removable: boolean;
  fileSystem: AndroidStorageFileSystem;
  freeBytes: number | null;
  capacityBytes: number | null;
};

export type AndroidDeviceSummary = {
  deviceId: string;
  kind: AndroidDeviceKind;
  displayName: string;
  /** Short, non-reversible tag that tells two identical models apart; null when identity is missing. */
  identityTag: string | null;
  /** False when the device lacks a stable id or shares it with another connected device. */
  trustedIdentity: boolean;
  storages: AndroidStorageSummary[];
};

export type AndroidConnectionStatus =
  | 'ready'
  | 'waiting'
  | 'iphone_only'
  | 'unclassified'
  | 'busy'
  | 'helper_unavailable';

export type AndroidConnectionState = {
  status: AndroidConnectionStatus;
  devices: AndroidDeviceSummary[];
};

export type AndroidVideoSummary = {
  objectId: string;
  name: string;
  folder: string;
  size: number;
  capturedAtMs: number | null;
  modifiedAtMs: number | null;
};

export type AndroidFolderEntry = { objectId: string; name: string };

export type AndroidRecentVideos = {
  /** In arrival order: camera first, then Movies and Pictures, each folder sorted newest first. */
  videos: AndroidVideoSummary[];
  scanned: string[];
  truncated: boolean;
  /** Scan roots cut short, with a folder id that opens them in "browse". */
  truncatedFolders: Array<{ folderId: string; path: string }>;
};

/** A device thumbnail Main validated (format, bytes, pixels), base64-encoded; null when none. */
export type AndroidThumbnail = { mime: 'image/jpeg' | 'image/png'; data: string } | null;

export type AndroidFolderListing = {
  folder: string;
  folders: AndroidFolderEntry[];
  videos: AndroidVideoSummary[];
};

export type AndroidImportItemStatus = 'waiting' | 'copying' | 'verifying' | 'ready' | 'failed' | 'cancelled';
export type AndroidImportItem = {
  itemId: string;
  objectId: string;
  name: string;
  size: number;
  status: AndroidImportItemStatus;
  bytesDone: number;
  /** Final computer path; set only once the copy was verified and published. */
  localPath: string | null;
  /** True when the copy was kept but could not be decoded for editing. */
  unsupported: boolean;
  errorCode: AndroidTransferErrorCode | null;
};

export type AndroidImportJob = {
  jobId: string;
  deviceId: string;
  directory: string;
  status: 'running' | 'finished' | 'cancelled';
  items: AndroidImportItem[];
};

export type AndroidSendItemStatus =
  | 'waiting'
  | 'sending'
  | 'verifying'
  | 'saved'
  | 'needs_check'
  | 'failed'
  | 'cancelled';
export type AndroidSendItem = {
  itemId: string;
  name: string;
  size: number;
  status: AndroidSendItemStatus;
  bytesDone: number;
  remotePath: string | null;
  errorCode: AndroidTransferErrorCode | null;
};

export type AndroidSendJobStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_device'
  | 'awaiting_confirmation'
  | 'finished'
  | 'cancelled';
export type AndroidSendJob = {
  jobId: string;
  targetLabel: string;
  /** Display name of the phone storage the job writes to, e.g. "内部存储". */
  storageLabel: string;
  folder: string;
  status: AndroidSendJobStatus;
  /** Why an 'awaiting_confirmation' job waits: a recovered output, or work left by the last run. */
  confirmation: 'warning' | 'resume' | null;
  items: AndroidSendItem[];
};

/** Outcome of asking to save an export's outputs to a phone. */
export type AndroidExportSendStatus = 'armed' | 'queued' | 'nothing_to_send' | 'failed';

export type AndroidTransferEvent =
  | { type: 'connection'; state: AndroidConnectionState }
  | { type: 'recent-batch'; scanId: string; videos: AndroidVideoSummary[] }
  | { type: 'export-send'; taskId: string; status: AndroidExportSendStatus; jobId: string | null; errorCode: AndroidTransferErrorCode | null }
  | { type: 'import'; job: AndroidImportJob }
  | { type: 'send'; job: AndroidSendJob };

export const androidListFolderRequestSchema = z.object({
  deviceId: handle,
  storageId: handle,
  folderId: handle.nullable(),
}).strict();

export const androidRecentVideosRequestSchema = z.object({
  deviceId: handle,
  storageId: handle,
  /** Tags 'recent-batch' events of this scan, so a stale scan cannot fill a newer list. */
  scanId: handle.optional(),
}).strict();

export const androidThumbnailRequestSchema = z.object({ deviceId: handle, objectId: handle }).strict();

export const androidImportRequestSchema = z.object({
  deviceId: handle,
  objectIds: z.array(handle).min(1).max(200).refine((ids) => new Set(ids).size === ids.length, 'duplicate objects'),
}).strict();

export const androidJobRequestSchema = z.object({ jobId: handle }).strict();
export const androidSendRetryFailedRequestSchema = z.object({ jobId: handle, includeUnconfirmed: z.boolean() }).strict();
export const androidImportRetryRequestSchema = z.object({ jobId: handle, itemId: handle }).strict();

/**
 * Send-back intent carried by export requests. A missing intent means off. `deviceId` must name a
 * device the user picked in this session; Main resolves it to a persisted identity digest.
 */
export const androidSendIntentSchema = z.object({
  deviceId: handle,
  storageId: handle,
}).strict();
export type AndroidSendIntent = z.infer<typeof androidSendIntentSchema>;

/** Saves the verified outputs of one export task (running or finished in this run) to a phone. */
export const androidExportSendRequestSchema = z.object({
  taskId: z.string().uuid(),
  deviceId: handle,
  storageId: handle,
}).strict();

export const androidSendRetargetRequestSchema = z.object({
  jobId: handle,
  deviceId: handle,
  storageId: handle,
}).strict();

export const androidSendConfirmRequestSchema = z.object({
  jobId: handle,
  /** Required when the job carries a recovered output that finished with a warning. */
  acceptWarnings: z.boolean(),
}).strict();
