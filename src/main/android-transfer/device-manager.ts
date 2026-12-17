import { randomBytes } from 'node:crypto';
import { isSupportedVideoFileName } from '../../domain/video-input';
import type {
  AndroidConnectionState,
  AndroidConnectionStatus,
  AndroidDeviceSummary,
  AndroidFolderListing,
  AndroidRecentVideos,
  AndroidStorageSummary,
  AndroidThumbnail,
  AndroidVideoSummary,
} from '../../shared/android-transfer';
import {
  AndroidTransferError,
  transferErrorCode,
  type AdapterDevice,
  type AdapterObject,
  type AdapterSession,
  type AdapterStorage,
  type AndroidTransferAdapter,
} from './adapter';
import { resolveIdentities, type ResolvedIdentity } from './identity';
import { acceptThumbnail, MAX_THUMBNAIL_BYTES, ThumbnailCache } from './thumbnails';
import { COVER_VIDEO_EXTENSIONS, readCoverFrame, type CoverFrame } from './video-cover';

/** Folders scanned for "recent" videos, in priority order, with how deep to descend. */
export const RECENT_VIDEO_FOLDERS: ReadonlyArray<{ path: string; depth: number }> = [
  { path: 'DCIM/Camera', depth: 0 },
  { path: 'Movies', depth: 2 },
  { path: 'Pictures', depth: 2 },
];
/** Objects examined per root folder, so a huge camera roll cannot hide Movies or Pictures. */
const RECENT_SCAN_LIMIT_PER_ROOT = 3000;

function opaqueId(): string {
  return randomBytes(12).toString('base64url');
}

type ConnectedStorage = { id: string; adapter: AdapterStorage };

type ConnectedDevice = {
  id: string;
  adapter: AdapterDevice;
  identity: ResolvedIdentity;
  session: AdapterSession;
  storages: Map<string, ConnectedStorage>;
  /** Objects this session has shown the renderer, by opaque id. */
  objects: Map<string, { storageId: string; object: AdapterObject; folder: string }>;
  /** Folder handle → display path, for objects listed so far. */
  folderPaths: Map<string, string>;
  /** Serialises cover reads on this phone; transfers and listings are never queued behind more than one. */
  thumbnailQueue: Promise<unknown>;
};

/** Where an object lives, in terms that survive a reconnect of the same trusted phone. */
export type ObjectOrigin = { digest: string; storageLabel: string; folder: string; name: string; size: number };

/** Persisted target of a send. `persistent` false means it is bound to one connection only. */
export type ResolvedSendTarget = { digest: string; label: string; storageLabel: string; persistent: boolean };

const SESSION_TARGET_PREFIX = 'session:';

export type DeviceManagerDependencies = {
  adapter: AndroidTransferAdapter;
  identitySecret(): Promise<Buffer>;
  /** Longest wait for one device thumbnail before the cover falls back to a placeholder. */
  thumbnailTimeoutMs?: number;
  /**
   * Decodes a video's first keyframe into a JPEG or PNG. Used when the phone offers no thumbnail
   * of its own, as stock Android does for every video. Left out, such videos keep a placeholder.
   */
  decodeCover?(frame: CoverFrame): Promise<Buffer | null>;
};

/**
 * Owns device sessions and the opaque ids handed to the renderer. Ids are valid only while the
 * same physical connection stays open; a reconnect issues new ids so stale selections fail.
 */
export class AndroidDeviceManager {
  private readonly devices = new Map<string, ConnectedDevice>();
  private lastStatus: AndroidConnectionStatus = 'waiting';
  private readonly thumbnails = new ThumbnailCache();

  constructor(private readonly dependencies: DeviceManagerDependencies) {}

  /** Re-enumerates devices, keeps sessions of devices still present and opens new ones. */
  async refresh(): Promise<AndroidConnectionState> {
    let listed: AdapterDevice[];
    try {
      listed = await this.dependencies.adapter.listDevices();
    } catch (error) {
      await this.release();
      this.lastStatus = transferErrorCode(error) === 'ANDROID_DEVICE_BUSY' ? 'busy' : 'helper_unavailable';
      return this.state();
    }
    const present = new Set(listed.map((device) => device.handle));
    for (const [id, device] of this.devices) {
      if (!present.has(device.adapter.handle)) {
        this.devices.delete(id);
        this.thumbnails.clear(`${id}:`);
        await device.session.close().catch(() => undefined);
      }
    }
    const secret = await this.dependencies.identitySecret();
    const identities = resolveIdentities(listed.filter((device) => device.kind === 'android'), secret);
    let busy = listed.some((device) => device.busy === true);
    for (const adapterDevice of listed) {
      if (adapterDevice.kind !== 'android') continue;
      const identity = identities.get(adapterDevice.handle)!;
      const existing = [...this.devices.values()].find((device) => device.adapter.handle === adapterDevice.handle);
      if (existing) {
        existing.identity = identity;
        continue;
      }
      try {
        const session = await this.dependencies.adapter.openSession(adapterDevice.handle);
        const storages = new Map<string, ConnectedStorage>();
        for (const storage of await session.storages()) {
          const id = opaqueId();
          storages.set(id, { id, adapter: storage });
        }
        // A locked phone may expose its USB device before it exposes any storage.
        // Reopen on the next poll instead of retaining an unusable session forever.
        if (!storages.size) {
          await session.close();
          continue;
        }
        const id = opaqueId();
        this.devices.set(id, { id, adapter: adapterDevice, identity, session, storages, objects: new Map(), folderPaths: new Map(), thumbnailQueue: Promise.resolve() });
      } catch (error) {
        if (transferErrorCode(error) === 'ANDROID_DEVICE_BUSY') busy = true;
      }
    }
    if (this.devices.size) this.lastStatus = 'ready';
    else if (busy) this.lastStatus = 'busy';
    else if (listed.some((device) => device.kind === 'iphone') && !listed.some((device) => device.kind === 'android')) this.lastStatus = 'iphone_only';
    else if (listed.length) this.lastStatus = 'unclassified';
    else this.lastStatus = 'waiting';
    return this.state();
  }

  state(): AndroidConnectionState {
    return { status: this.lastStatus, devices: [...this.devices.values()].map((device) => this.summary(device)) };
  }

  private summary(device: ConnectedDevice): AndroidDeviceSummary {
    return {
      deviceId: device.id,
      kind: 'android',
      displayName: device.adapter.friendlyName || `${device.adapter.manufacturer} ${device.adapter.model}`.trim(),
      identityTag: device.identity.tag,
      trustedIdentity: device.identity.trusted,
      storages: [...device.storages.values()].map((storage): AndroidStorageSummary => ({
        storageId: storage.id,
        label: storage.adapter.label,
        removable: storage.adapter.removable,
        fileSystem: storage.adapter.fileSystem,
        freeBytes: storage.adapter.freeBytes,
        capacityBytes: storage.adapter.capacityBytes,
      })),
    };
  }

  private device(deviceId: string): ConnectedDevice {
    const device = this.devices.get(deviceId);
    if (!device) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
    return device;
  }

  private storage(device: ConnectedDevice, storageId: string): ConnectedStorage {
    const storage = device.storages.get(storageId);
    if (!storage) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
    return storage;
  }

  /** Drops the device owning `session` after a transfer saw it disconnect; ids it issued expire. */
  forget(session: AdapterSession): void {
    for (const [id, device] of this.devices) {
      if (device.session !== session) continue;
      this.devices.delete(id);
      this.thumbnails.clear(`${id}:`);
      void session.close().catch(() => undefined);
    }
  }

  sessionFor(deviceId: string): AdapterSession | null {
    return this.devices.get(deviceId)?.session ?? null;
  }

  /**
   * The connected device a send target names, for (re)starting sends; null when absent. A
   * connection-bound target matches only the connection it was picked on.
   */
  targetFor(digest: string): { session: AdapterSession; trusted: boolean } | null {
    if (digest.startsWith(SESSION_TARGET_PREFIX)) {
      const device = this.devices.get(digest.slice(SESSION_TARGET_PREFIX.length));
      return device ? { session: device.session, trusted: true } : null;
    }
    const device = [...this.devices.values()].find((candidate) => candidate.identity.digest === digest);
    return device ? { session: device.session, trusted: device.identity.trusted } : null;
  }

  /**
   * Resolves a user-picked target into what the send queue persists. A phone without a unique
   * stable id can still be picked, but only for this connection: after a reconnect nothing is
   * sent until the user picks it again, so another phone can never receive it by accident.
   */
  sendTarget(deviceId: string, storageId: string): ResolvedSendTarget {
    const device = this.device(deviceId);
    const storage = this.storage(device, storageId);
    const ambiguous = [...device.storages.values()].filter((candidate) => candidate.adapter.label === storage.adapter.label).length > 1;
    if (ambiguous) throw new AndroidTransferError('ANDROID_TARGET_UNTRUSTED', 'AMBIGUOUS_STORAGE');
    const label = this.summary(device).displayName;
    if (device.identity.trusted && device.identity.digest) {
      return { digest: device.identity.digest, label, storageLabel: storage.adapter.label, persistent: true };
    }
    return { digest: `${SESSION_TARGET_PREFIX}${device.id}`, label, storageLabel: storage.adapter.label, persistent: false };
  }

  /** Reconnect-proof description of a listed file; null when its phone has no trusted identity. */
  originOf(deviceId: string, objectId: string): ObjectOrigin | null {
    const device = this.devices.get(deviceId);
    const entry = device?.objects.get(objectId);
    if (!device || !entry || entry.object.isFolder || !device.identity.trusted || !device.identity.digest) return null;
    const storage = device.storages.get(entry.storageId);
    if (!storage) return null;
    return { digest: device.identity.digest, storageLabel: storage.adapter.label, folder: entry.folder, name: entry.object.name, size: entry.object.size };
  }

  /**
   * Finds a file again on the current connection of the same trusted phone, by storage, folder,
   * name and size. Returns null when the phone is absent or the file moved or changed.
   */
  async locate(origin: ObjectOrigin): Promise<{ deviceId: string; objectId: string; object: AdapterObject } | null> {
    const device = [...this.devices.values()].find((candidate) => candidate.identity.trusted && candidate.identity.digest === origin.digest);
    if (!device) return null;
    const storages = [...device.storages.values()].filter((candidate) => candidate.adapter.label === origin.storageLabel);
    if (storages.length !== 1) return null;
    const storage = storages[0]!;
    const list = (handle: string | null) => device.session.listFolder(storage.adapter.handle, handle);
    const parent = origin.folder ? (await this.findFolderObject(origin.folder, list))?.object.handle ?? null : null;
    if (origin.folder && parent === null) return null;
    const objects = await device.session.listFolder(storage.adapter.handle, parent);
    const object = objects.find((candidate) => !candidate.isFolder && candidate.name === origin.name && candidate.size === origin.size);
    if (!object) return null;
    return { deviceId: device.id, objectId: this.remember(device, storage.id, object, origin.folder), object };
  }

  /** Objects previously listed to the renderer, resolved for import. Unknown ids are rejected. */
  objectsFor(deviceId: string, objectIds: string[]): Array<{ objectId: string; object: AdapterObject }> {
    const device = this.device(deviceId);
    return objectIds.map((objectId) => {
      const entry = device.objects.get(objectId);
      if (!entry || entry.object.isFolder) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
      return { objectId, object: entry.object };
    });
  }

  private remember(device: ConnectedDevice, storageId: string, object: AdapterObject, folder: string): string {
    for (const [id, entry] of device.objects) {
      if (entry.object.handle === object.handle && entry.storageId === storageId) {
        entry.object = object;
        return id;
      }
    }
    const id = opaqueId();
    device.objects.set(id, { storageId, object, folder });
    return id;
  }

  private video(device: ConnectedDevice, storageId: string, object: AdapterObject, folder: string): AndroidVideoSummary {
    return {
      objectId: this.remember(device, storageId, object, folder),
      name: object.name,
      folder,
      size: object.size,
      capturedAtMs: object.capturedAtMs,
      modifiedAtMs: object.modifiedAtMs,
    };
  }

  /** Lists one folder; `folderId` null is the storage root. Only MP4/MOV files are returned. */
  async listFolder(deviceId: string, storageId: string, folderId: string | null): Promise<AndroidFolderListing> {
    const device = this.device(deviceId);
    const storage = this.storage(device, storageId);
    let folderHandle: string | null = null;
    let folderPath = '';
    if (folderId !== null) {
      const entry = device.objects.get(folderId);
      if (!entry?.object.isFolder || entry.storageId !== storageId) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
      folderHandle = entry.object.handle;
      folderPath = entry.folder ? `${entry.folder}/${entry.object.name}` : entry.object.name;
    }
    const objects = await device.session.listFolder(storage.adapter.handle, folderHandle);
    return {
      folder: folderPath,
      folders: objects.filter((object) => object.isFolder && !object.name.startsWith('.'))
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((object) => ({ objectId: this.remember(device, storageId, object, folderPath), name: object.name })),
      videos: sortVideos(objects.filter((object) => !object.isFolder && isSupportedVideoFileName(object.name))
        .map((object) => this.video(device, storageId, object, folderPath))),
    };
  }

  /**
   * Scans the common camera and movie folders for MP4/MOV files. Each folder's videos are passed
   * to `onBatch` as soon as it is listed, camera first, so the list fills while slower folders are
   * still read; within one scan every folder is listed once. The result keeps that arrival order,
   * so files already shown never move. Roots cut short are returned with a folder id to browse.
   */
  async recentVideos(deviceId: string, storageId: string, onBatch?: (videos: AndroidVideoSummary[]) => void): Promise<AndroidRecentVideos> {
    const device = this.device(deviceId);
    const storage = this.storage(device, storageId);
    const listings = new Map<string, Promise<AdapterObject[]>>();
    const list = (handle: string | null) => {
      const key = handle ?? '';
      let listing = listings.get(key);
      if (!listing) {
        listing = device.session.listFolder(storage.adapter.handle, handle);
        listings.set(key, listing);
      }
      return listing;
    };
    const videos: AndroidVideoSummary[] = [];
    const scanned: string[] = [];
    const truncatedFolders: AndroidRecentVideos['truncatedFolders'] = [];
    let visited = 0;
    let truncated = false;
    const walk = async (handle: string, folder: string, depth: number): Promise<void> => {
      if (visited >= RECENT_SCAN_LIMIT_PER_ROOT) { truncated = true; return; }
      const objects = await list(handle);
      visited += objects.length;
      scanned.push(folder);
      const batch = sortVideos(objects.filter((object) => !object.isFolder && isSupportedVideoFileName(object.name))
        .map((object) => this.video(device, storageId, object, folder)));
      if (batch.length) {
        videos.push(...batch);
        onBatch?.(batch);
      }
      if (depth <= 0) return;
      for (const object of objects) {
        if (object.isFolder && !object.name.startsWith('.')) await walk(object.handle, `${folder}/${object.name}`, depth - 1);
      }
    };
    for (const root of RECENT_VIDEO_FOLDERS) {
      const found = await this.findFolderObject(root.path, list);
      if (!found) continue;
      visited = 0;
      truncated = false;
      await walk(found.object.handle, root.path, root.depth);
      if (truncated) truncatedFolders.push({ folderId: this.remember(device, storageId, found.object, found.parentPath), path: root.path });
    }
    return { videos, scanned, truncated: truncatedFolders.length > 0, truncatedFolders };
  }

  /**
   * A listed video's cover, validated and cached for this connection: the device's own thumbnail,
   * or else its first keyframe read through bounded range reads (COVER_READ_BUDGET). Reads are
   * serial per phone and bounded in time; the video itself is never copied for a cover.
   */
  async thumbnail(deviceId: string, objectId: string): Promise<AndroidThumbnail> {
    const device = this.device(deviceId);
    const entry = device.objects.get(objectId);
    if (!entry || entry.object.isFolder) throw new AndroidTransferError('ANDROID_SESSION_EXPIRED');
    const session = device.session;
    const decode = this.dependencies.decodeCover;
    const extension = entry.object.name.slice(entry.object.name.lastIndexOf('.')).toLowerCase();
    const frameCover = session.readRange && decode && COVER_VIDEO_EXTENSIONS.has(extension)
      ? async () => {
        const frame = await readCoverFrame((offset, length) => session.readRange!(entry.object.handle, offset, length), entry.object.size);
        if (!frame) return null;
        const cover = await decode(frame);
        // Reuse the keyframe on a transient decoder failure, without another USB read.
        if (cover || expired || this.devices.get(device.id) !== device) return cover;
        return decode(frame);
      }
      : null;
    const own = session.thumbnail?.bind(session);
    if (!own && !frameCover) return null;
    const read = async (): Promise<Buffer | null> => {
      const data = own ? await own(entry.object.handle, MAX_THUMBNAIL_BYTES) : null;
      return acceptThumbnail(data) || !frameCover ? data : frameCover();
    };
    const key = `${device.id}:${entry.storageId}:${entry.object.handle}:${entry.object.size}:${entry.object.modifiedAtMs ?? ''}`;
    const cached = this.thumbnails.get(key);
    if (cached !== undefined) return cached;
    const timeoutMs = this.dependencies.thumbnailTimeoutMs ?? 10_000;
    let expired = false;
    const task = device.thumbnailQueue.then(async () => {
      const again = this.thumbnails.get(key);
      if (again !== undefined) return again;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const data = await Promise.race([
          read(),
          new Promise<null>((resolve) => { timer = setTimeout(() => { expired = true; resolve(null); }, timeoutMs); }),
        ]);
        const value = acceptThumbnail(data);
        if (!expired && this.devices.get(device.id) === device) this.thumbnails.set(key, value);
        return value;
      } catch (error) {
        if (transferErrorCode(error) === 'ANDROID_DEVICE_DISCONNECTED') throw error;
        if (this.devices.get(device.id) === device) this.thumbnails.set(key, null);
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
    device.thumbnailQueue = task.catch(() => undefined);
    return task;
  }

  /** Bytes of covers currently held in memory. */
  thumbnailCacheBytes(): number {
    return this.thumbnails.size;
  }

  private async findFolderObject(folderPath: string, list: (handle: string | null) => Promise<AdapterObject[]>): Promise<{ object: AdapterObject; parentPath: string } | null> {
    let parent: string | null = null;
    let match: AdapterObject | undefined;
    const parts = folderPath.split('/');
    for (const part of parts) {
      const objects: AdapterObject[] = await list(parent);
      match = objects.find((object) => object.isFolder && object.name.toLowerCase() === part.toLowerCase());
      if (!match) return null;
      parent = match.handle;
    }
    return match ? { object: match, parentPath: parts.slice(0, -1).join('/') } : null;
  }

  /** Closes every session; ids issued so far become invalid. */
  async release(): Promise<void> {
    const devices = [...this.devices.values()];
    this.devices.clear();
    this.thumbnails.clear();
    await Promise.all(devices.map((device) => device.session.close().catch(() => undefined)));
  }
}

/** Newest capture first, then modification time, then name. */
export function sortVideos(videos: AndroidVideoSummary[]): AndroidVideoSummary[] {
  const time = (video: AndroidVideoSummary) => video.capturedAtMs ?? video.modifiedAtMs;
  return [...videos].sort((left, right) => {
    const a = time(left);
    const b = time(right);
    if (a !== null && b !== null && a !== b) return b - a;
    if (a !== null && b === null) return -1;
    if (a === null && b !== null) return 1;
    return left.name.localeCompare(right.name);
  });
}
