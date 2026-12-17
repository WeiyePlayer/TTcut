import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AndroidImportJob, AndroidSendJob, AndroidTransferEvent } from '../src/shared/android-transfer';
import { androidImportRequestSchema } from '../src/shared/android-transfer';
import { unavailableAdapter } from '../src/main/android-transfer/adapter';
import { AndroidTransferController } from '../src/main/android-transfer/controller';
import { sanitizeFileName, uniqueFileName } from '../src/main/android-transfer/file-names';
import { MockAndroidAdapter } from '../src/main/android-transfer/mock-adapter';
import { sendableOutputs } from '../src/main/android-transfer/export-outputs';
import type { ExportTerminalEvent } from '../src/main/export-observers';
import type { CoverFrame } from '../src/main/android-transfer/video-cover';
import { mp4 } from './fixtures/mp4';

const KiB = 1024;

function bytes(size: number, seed = 1): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 31 + seed) & 0xff;
  return buffer;
}

async function waitFor<T>(read: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('Android file names', () => {
  it('drops directories, invalid characters and reserved names but keeps the extension', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\Windows\\周六比赛.MP4')).toBe('周六比赛.MP4');
    expect(sanitizeFileName('a<b>c:d"e|f?g*.mp4')).toBe('a_b_c_d_e_f_g_.mp4');
    expect(sanitizeFileName('CON.mp4')).toBe('_CON.mp4');
    expect(sanitizeFileName('...mp4')).toBe('video.mp4');
    expect(sanitizeFileName('clip. .mov')).toBe('clip.mov');
    const long = sanitizeFileName(`${'双打'.repeat(200)}.mp4`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
    expect(long.endsWith('.mp4')).toBe(true);
  });

  it('appends a number on case-insensitive clashes', () => {
    expect(uniqueFileName('a.mp4', [])).toBe('a.mp4');
    expect(uniqueFileName('a.mp4', ['A.MP4'])).toBe('a (2).mp4');
    expect(uniqueFileName('a.mp4', ['a.mp4', 'a (2).mp4'])).toBe('a (3).mp4');
  });

  it('rejects duplicate object ids in import requests', () => {
    expect(androidImportRequestSchema.safeParse({ deviceId: 'd1', objectIds: ['o1', 'o1'] }).success).toBe(false);
    expect(androidImportRequestSchema.safeParse({ deviceId: 'd1', objectIds: ['../x'] }).success).toBe(false);
  });
});

describe('export outputs sent to a phone', () => {
  const timing = { expectedSeconds: 1, actualSeconds: 1, driftSeconds: 0, allowedDriftSeconds: 1, segmentCount: 1 } as never;
  const combined = (warning?: boolean): ExportTerminalEvent => ({
    type: 'export-result', taskId: 't', data: {
      taskId: 't', analysisId: 'a', outputPath: '/out/all.mp4', outputName: 'all.mp4', mediaUrl: 'm', timing,
      ...(warning ? { warning: { code: 'EXPORT_DURATION_MISMATCH', message: 'x' } } : {}),
    },
  });

  it('sends the one verified combined video and flags recovered ones', () => {
    expect(sendableOutputs(combined())).toEqual([{ localPath: '/out/all.mp4', warning: false }]);
    expect(sendableOutputs(combined(true))).toEqual([{ localPath: '/out/all.mp4', warning: true }]);
  });

  it('sends only successful rally videos in rally order and never the XML', () => {
    const rallyVideos = Array.from({ length: 30 }, (_, index) => ({ clipId: `c${index}`, rallyIndex: index, outputPath: `/out/${index}.mp4` }))
      .filter((video) => video.rallyIndex !== 4 && video.rallyIndex !== 17)
      .reverse();
    const event: ExportTerminalEvent = { type: 'export-result', taskId: 't', data: {
      kind: 'custom-artifacts', taskId: 't', analysisId: 'a', outputDirectory: '/out', partialSuccess: true, rallyVideos,
      failedRallies: [{ rallyIndex: 4, code: 'X', message: 'x' }, { rallyIndex: 17, code: 'X', message: 'x' }],
      premiereXml: { outputPath: '/out/edit.xml', quantizedForVfr: false }, xmlFailure: null,
    } };
    const outputs = sendableOutputs(event)!;
    expect(outputs).toHaveLength(28);
    expect(outputs.map((output) => output.localPath)).toEqual(rallyVideos.map((video) => video.outputPath).reverse());
    expect(outputs.some((output) => output.localPath.endsWith('.xml'))).toBe(false);
    const xmlOnly: ExportTerminalEvent = { type: 'export-result', taskId: 't', data: { ...(event.data as object), rallyVideos: [] } as never };
    expect(sendableOutputs(xmlOnly)).toBeNull();
  });

  it('sends the merged batch video, nothing when cancelled, and recovered files with a warning', () => {
    expect(sendableOutputs({ type: 'batch-export-result', taskId: 't', data: { outputPath: '/out/merged.mp4', mediaUrl: 'm', width: 1, height: 1, skippedAnalysisIds: ['x'] } }))
      .toEqual([{ localPath: '/out/merged.mp4', warning: false }]);
    expect(sendableOutputs({ type: 'error', taskId: 't', code: 'EXPORT_CANCELLED', message: 'x', recoveredOutputPath: '/out/r.mp4' })).toBeNull();
    expect(sendableOutputs({ type: 'error', taskId: 't', code: 'EXPORT_FAILED', message: 'x', recoveredOutputPath: '/out/r.mp4' }))
      .toEqual([{ localPath: '/out/r.mp4', warning: true }]);
    expect(sendableOutputs({ type: 'error', taskId: 't', code: 'EXPORT_FAILED', message: 'x' })).toBeNull();
  });
});

describe('Android transfer controller', () => {
  let root: string;
  let adapter: MockAndroidAdapter;
  let events: AndroidTransferEvent[];
  let controller: AndroidTransferController;
  let manifestDirectory: string;

  const make = (options: { stateDirectory?: string; decodeCover?: (frame: CoverFrame) => Promise<Buffer | null> } = {}) => new AndroidTransferController({
    adapter,
    stateDirectory: options.stateDirectory ?? manifestDirectory,
    importRoot: () => path.join(root, 'Videos', 'TTcut', 'Imports'),
    emit: (event) => events.push(event),
    log: () => undefined,
    isExportRunning: (taskId) => runningExports.has(taskId),
    ...(options.decodeCover ? { decodeCover: options.decodeCover } : {}),
    pollIntervalMs: 60_000,
  });
  const runningExports = new Set<string>();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-android-'));
    manifestDirectory = path.join(root, 'state');
    adapter = new MockAndroidAdapter();
    adapter.chunkSize = 4 * KiB;
    events = [];
    controller = make();
  });

  afterEach(async () => {
    await controller.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  const latestImport = (jobId: string) => [...events].reverse()
    .find((event): event is { type: 'import'; job: AndroidImportJob } => event.type === 'import' && event.job.jobId === jobId)?.job;
  const latestSend = (jobId: string) => [...events].reverse()
    .find((event): event is { type: 'send'; job: AndroidSendJob } => event.type === 'send' && event.job.jobId === jobId)?.job;

  async function localOutput(name: string, size = 40 * KiB, seed = 7): Promise<string> {
    const directory = path.join(root, 'out');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, name);
    await writeFile(file, bytes(size, seed));
    return file;
  }

  describe('connection', () => {
    it('reports a missing helper, an empty port, iPhone-only and unclassified devices', async () => {
      const unavailable = new AndroidTransferController({
        adapter: unavailableAdapter, stateDirectory: manifestDirectory, importRoot: () => root,
        emit: () => undefined, log: () => undefined,
      });
      expect((await unavailable.openPanel()).status).toBe('helper_unavailable');
      await unavailable.shutdown();

      expect((await controller.openPanel()).status).toBe('waiting');
      adapter.addDevice('iphone', { kind: 'iphone', manufacturer: 'Apple', model: 'iPhone' });
      expect((await controller.refresh()).status).toBe('iphone_only');
      adapter.disconnect('iphone');
      adapter.addDevice('camera', { kind: 'unknown' });
      const state = await controller.refresh();
      expect(state.status).toBe('unclassified');
      expect(state.devices).toEqual([]);
    });

    it('reports a device held by another program as busy', async () => {
      adapter.addDevice('a');
      adapter.setFaults('a', { busy: true });
      expect((await controller.openPanel()).status).toBe('busy');
    });

    it('lists recent camera videos first, each folder newest first, and ignores other files', async () => {
      adapter.addDevice('a', { model: '15' });
      adapter.addFile('a', 'internal', 'DCIM/Camera/old.mp4', bytes(10), { capturedAtMs: 1_000 });
      adapter.addFile('a', 'internal', 'DCIM/Camera/new.MOV', bytes(10), { capturedAtMs: 3_000 });
      adapter.addFile('a', 'internal', 'DCIM/Camera/photo.jpg', bytes(10), { capturedAtMs: 4_000 });
      adapter.addFile('a', 'internal', 'Movies/Clips/mid.mp4', bytes(10), { modifiedAtMs: 2_000 });
      adapter.addFile('a', 'internal', 'Download/elsewhere.mp4', bytes(10), { modifiedAtMs: 9_000 });
      const state = await controller.openPanel();
      const device = state.devices[0]!;
      expect(device.displayName).toBe('Xiaomi 15');
      expect(device.trustedIdentity).toBe(true);
      const recent = await controller.recentVideos(device.deviceId, device.storages[0]!.storageId);
      // Arrival order: files already shown never move when a later folder arrives.
      expect(recent.videos.map((video) => video.name)).toEqual(['new.MOV', 'old.mp4', 'mid.mp4']);
      expect(recent.scanned).toEqual(['DCIM/Camera', 'Movies', 'Movies/Clips']);
      expect(recent.truncatedFolders).toEqual([]);
    });

    it('reports each folder of a recent scan as it is listed, and lists every folder once', async () => {
      adapter.addDevice('a');
      adapter.addFile('a', 'internal', 'DCIM/Camera/cam.mp4', bytes(10), { modifiedAtMs: 1_000 });
      adapter.addFile('a', 'internal', 'Movies/Clips/clip.mp4', bytes(10), { modifiedAtMs: 2_000 });
      adapter.addFile('a', 'internal', 'Pictures/pic.mp4', bytes(10), { modifiedAtMs: 3_000 });
      const device = (await controller.openPanel()).devices[0]!;
      adapter.reads.listings = 0;
      const recent = await controller.recentVideos(device.deviceId, device.storages[0]!.storageId, 'scan_1');
      const batches = events.filter((event): event is Extract<AndroidTransferEvent, { type: 'recent-batch' }> => event.type === 'recent-batch');
      expect(batches.map((event) => [event.scanId, event.videos.map((video) => video.name)])).toEqual([
        ['scan_1', ['cam.mp4']], ['scan_1', ['clip.mp4']], ['scan_1', ['pic.mp4']],
      ]);
      expect(recent.videos.map((video) => video.objectId)).toEqual(batches.flatMap((event) => event.videos.map((video) => video.objectId)));
      // Root, DCIM, Camera, Movies, Clips and Pictures: the root is read once, not once per scan root.
      expect(adapter.reads.listings).toBe(6);
    });

    it('names a scan root that was cut short so it can be browsed', async () => {
      adapter.addDevice('a');
      for (let index = 0; index < 3001; index += 1) adapter.addFile('a', 'internal', `Movies/f${index}.mp4`, bytes(1));
      adapter.addFile('a', 'internal', 'Movies/Sub/hidden.mp4', bytes(1));
      const device = (await controller.openPanel()).devices[0]!;
      const storageId = device.storages[0]!.storageId;
      const recent = await controller.recentVideos(device.deviceId, storageId);
      expect(recent.truncated).toBe(true);
      expect(recent.truncatedFolders.map((folder) => folder.path)).toEqual(['Movies']);
      const listing = await controller.listFolder(device.deviceId, storageId, recent.truncatedFolders[0]!.folderId);
      expect(listing.folder).toBe('Movies');
      expect(listing.folders.map((folder) => folder.name)).toEqual(['Sub']);
    }, 20_000);

    it('rejects object ids that were never listed or belong to an old connection', async () => {
      adapter.addDevice('a');
      adapter.addFile('a', 'internal', 'DCIM/Camera/a.mp4', bytes(10));
      let state = await controller.openPanel();
      const { deviceId, storages } = state.devices[0]!;
      const recent = await controller.recentVideos(deviceId, storages[0]!.storageId);
      await expect(controller.startImport(deviceId, ['unknown'])).rejects.toMatchObject({ code: 'ANDROID_SESSION_EXPIRED' });
      adapter.disconnect('a');
      await controller.refresh();
      adapter.connect('a');
      state = await controller.refresh();
      expect(state.devices[0]!.deviceId).not.toBe(deviceId);
      await expect(controller.startImport(deviceId, [recent.videos[0]!.objectId])).rejects.toMatchObject({ code: 'ANDROID_SESSION_EXPIRED' });
    });
  });

  describe('covers', () => {
    function png(width: number, height: number, extra = 16): Buffer {
      const header = Buffer.alloc(24 + extra);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
      header.writeUInt32BE(13, 8);
      header.write('IHDR', 12, 'latin1');
      header.writeUInt32BE(width, 16);
      header.writeUInt32BE(height, 20);
      return header;
    }

    async function listedWithCovers() {
      adapter.addDevice('a');
      const big = adapter.addFile('a', 'internal', 'DCIM/Camera/big.mp4', bytes(512 * KiB), { modifiedAtMs: 3_000 });
      const odd = adapter.addFile('a', 'internal', 'DCIM/Camera/odd.mp4', bytes(10), { modifiedAtMs: 2_000 });
      adapter.addFile('a', 'internal', 'DCIM/Camera/none.mp4', bytes(10), { modifiedAtMs: 1_000 });
      adapter.setThumbnail('a', big, png(320, 180));
      adapter.setThumbnail('a', odd, png(5000, 100));
      const device = (await controller.openPanel()).devices[0]!;
      const recent = await controller.recentVideos(device.deviceId, device.storages[0]!.storageId);
      return { deviceId: device.deviceId, videos: recent.videos };
    }

    it('reads only the phone thumbnail, validates it and serves repeats from the cache', async () => {
      const { deviceId, videos } = await listedWithCovers();
      const [big, odd, none] = videos;
      const cover = await controller.thumbnail(deviceId, big!.objectId);
      expect(cover).toEqual({ mime: 'image/png', data: png(320, 180).toString('base64') });
      expect(await controller.thumbnail(deviceId, big!.objectId)).toEqual(cover);
      // Oversized images and missing thumbnails become placeholders, remembered for a while too.
      expect(await controller.thumbnail(deviceId, odd!.objectId)).toBeNull();
      expect(await controller.thumbnail(deviceId, none!.objectId)).toBeNull();
      expect(await controller.thumbnail(deviceId, none!.objectId)).toBeNull();
      expect(adapter.reads.thumbnails).toBe(3);
      expect(adapter.reads.downloads).toBe(0);
      await expect(controller.thumbnail(deviceId, 'unknown')).rejects.toMatchObject({ code: 'ANDROID_SESSION_EXPIRED' });
    });

    it('falls back to the first keyframe, read by range, when the phone has no video thumbnail', async () => {
      const frames: CoverFrame[] = [];
      controller = make({ decodeCover: async (frame) => { frames.push(frame); return png(160, 90); } });
      adapter.rangeReads = true;
      const { file } = mp4({ rotation: 90 });
      adapter.addDevice('a');
      adapter.addFile('a', 'internal', 'DCIM/Camera/VID_1.mp4', file, { modifiedAtMs: 3_000 });
      adapter.addFile('a', 'internal', 'DCIM/Camera/broken.mp4', bytes(4 * KiB), { modifiedAtMs: 2_000 });
      const device = (await controller.openPanel()).devices[0]!;
      const [video, broken] = (await controller.recentVideos(device.deviceId, device.storages[0]!.storageId)).videos;
      expect(await controller.thumbnail(device.deviceId, video!.objectId)).toEqual({ mime: 'image/png', data: png(160, 90).toString('base64') });
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ codec: 'h264', rotation: 90 });
      // Not an MP4: the placeholder stays and nothing is decoded.
      expect(await controller.thumbnail(device.deviceId, broken!.objectId)).toBeNull();
      expect(frames).toHaveLength(1);
      expect(adapter.reads.thumbnails).toBe(2);
      expect(adapter.reads.downloads).toBe(0);
      expect(adapter.reads.rangeBytes).toBeLessThan(file.length + 64);
    });

    it('retries a failed cover decode once using the same keyframe and caches the recovery', async () => {
      const attempts: CoverFrame[] = [];
      controller = make({ decodeCover: async (frame) => {
        attempts.push(frame);
        return attempts.length === 1 ? null : png(160, 90);
      } });
      adapter.rangeReads = true;
      adapter.addDevice('a');
      adapter.addFile('a', 'internal', 'DCIM/Camera/retry.mp4', mp4({ rotation: 90 }).file);
      const device = (await controller.openPanel()).devices[0]!;
      const [video] = (await controller.recentVideos(device.deviceId, device.storages[0]!.storageId)).videos;
      const cover = await controller.thumbnail(device.deviceId, video!.objectId);
      expect(cover).not.toBeNull();
      expect(await controller.thumbnail(device.deviceId, video!.objectId)).toEqual(cover);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      expect(adapter.reads.thumbnails).toBe(1);
    });

    it('prefers the phone thumbnail and never range-reads when it is valid', async () => {
      controller = make({ decodeCover: async () => { throw new Error('unexpected decode'); } });
      adapter.rangeReads = true;
      const { deviceId, videos } = await listedWithCovers();
      expect(await controller.thumbnail(deviceId, videos[0]!.objectId)).not.toBeNull();
      expect(adapter.reads.rangeBytes).toBe(0);
    });

    it('leaves covers as placeholders while a copy is running, without remembering that', async () => {
      const { deviceId, videos } = await listedWithCovers();
      adapter.chunkSize = 1 * KiB;
      adapter.chunkDelayMs = 5;
      const job = await controller.startImport(deviceId, [videos[0]!.objectId]);
      expect(await controller.thumbnail(deviceId, videos[0]!.objectId)).toBeNull();
      expect(adapter.reads.thumbnails).toBe(0);
      controller.imports.cancel(job.jobId);
      await waitFor(() => latestImport(job.jobId)?.items[0]?.status === 'cancelled');
      expect(await controller.thumbnail(deviceId, videos[0]!.objectId)).not.toBeNull();
    });
  });

  describe('import', () => {
    async function listed(names: Array<[string, Buffer, number?]>) {
      adapter.addDevice('a');
      for (const [name, content, time] of names) {
        adapter.addFile('a', 'internal', `DCIM/Camera/${name}`, content, time ? { modifiedAtMs: time } : {});
      }
      const state = await controller.openPanel();
      const device = state.devices[0]!;
      const recent = await controller.recentVideos(device.deviceId, device.storages[0]!.storageId);
      return { deviceId: device.deviceId, videos: recent.videos };
    }

    it('copies, verifies and publishes with the phone time without touching the phone', async () => {
      const content = bytes(50 * KiB);
      const modified = Date.UTC(2026, 11, 12, 11, 20);
      const { deviceId, videos } = await listed([['周六比赛.mp4', content, modified]]);
      const job = await controller.startImport(deviceId, [videos[0]!.objectId]);
      const done = await waitFor(() => latestImport(job.jobId)?.status === 'finished' && latestImport(job.jobId));
      const item = done.items[0]!;
      expect(item.status).toBe('ready');
      expect(path.basename(item.localPath!)).toBe('周六比赛.mp4');
      expect(path.dirname(item.localPath!)).toBe(job.directory);
      expect(job.directory.startsWith(path.join(root, 'Videos', 'TTcut', 'Imports'))).toBe(true);
      expect(await readFile(item.localPath!)).toEqual(content);
      expect(Math.abs((await stat(item.localPath!)).mtimeMs - modified)).toBeLessThan(1000);
      expect(adapter.fileAt('a', 'internal', 'DCIM/Camera/周六比赛.mp4')).toEqual(content);
      expect(controller.readyImportPaths(job.jobId)).toEqual([item.localPath]);
    });

    it('keeps finished items when the cable drops mid-way and cleans only the partial copy', async () => {
      const { deviceId, videos } = await listed([
        ['1.mp4', bytes(20 * KiB, 1), 4000], ['2.mp4', bytes(20 * KiB, 2), 3000], ['3.mp4', bytes(20 * KiB, 3), 2000],
      ]);
      adapter.setFaults('a', { afterTransfers: 1, disconnectAfterBytes: 10 * KiB });
      const job = await controller.startImport(deviceId, videos.map((video) => video.objectId));
      const done = await waitFor(() => latestImport(job.jobId)?.status === 'finished' && latestImport(job.jobId));
      expect(done.items.map((item) => item.status)).toEqual(['ready', 'failed', 'failed']);
      expect(done.items[1]!.errorCode).toBe('ANDROID_DEVICE_DISCONNECTED');
      expect((await readdir(job.directory)).sort()).toEqual(['1.mp4']);
    });

    it('never overwrites an existing file and leaves no temporaries when cancelled', async () => {
      const { deviceId, videos } = await listed([['a.mp4', bytes(30 * KiB)]]);
      const first = await controller.startImport(deviceId, [videos[0]!.objectId]);
      await waitFor(() => latestImport(first.jobId)?.status === 'finished');
      // Importing into the same directory again must not replace the first copy.
      await writeFile(path.join(first.directory, 'marker'), '');
      const again = await controller.startImport(deviceId, [videos[0]!.objectId]);
      expect(again.directory).not.toBe(first.directory);

      adapter.chunkSize = 1 * KiB;
      adapter.chunkDelayMs = 5;
      const cancelled = await controller.startImport(deviceId, [videos[0]!.objectId]);
      await waitFor(() => latestImport(cancelled.jobId)?.items[0]?.status === 'copying');
      controller.imports.cancel(cancelled.jobId);
      const done = await waitFor(() => {
        const job = latestImport(cancelled.jobId);
        return job?.items[0]?.status === 'cancelled' && job;
      });
      expect(done.status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await readdir(cancelled.directory)).toEqual([]);
    });

    it('retries a failed item after reconnecting by finding the same file again', async () => {
      const content = bytes(20 * KiB);
      const { deviceId, videos } = await listed([['a.mp4', content]]);
      adapter.setFaults('a', { disconnectAfterBytes: 4 * KiB });
      const job = await controller.startImport(deviceId, [videos[0]!.objectId]);
      expect(job.items[0]!.objectId).toBe(videos[0]!.objectId);
      const failed = await waitFor(() => latestImport(job.jobId)?.status === 'finished' && latestImport(job.jobId));
      expect(failed.items[0]!.status).toBe('failed');

      await expect(controller.retryImport(job.jobId, failed.items[0]!.itemId)).rejects.toMatchObject({ code: 'ANDROID_DEVICE_NOT_FOUND' });
      adapter.connect('a');
      await controller.retryImport(job.jobId, failed.items[0]!.itemId);
      const done = await waitFor(() => {
        const current = latestImport(job.jobId);
        return current?.status === 'finished' && current.items[0]!.status === 'ready' && current;
      });
      expect(await readFile(done.items[0]!.localPath!)).toEqual(content);
      expect(done.items[0]!.objectId).not.toBe(videos[0]!.objectId);
    });

    it('retries every failed item at once and never copies a ready one again', async () => {
      const { deviceId, videos } = await listed([
        ['1.mp4', bytes(20 * KiB, 1), 4000], ['2.mp4', bytes(20 * KiB, 2), 3000], ['3.mp4', bytes(20 * KiB, 3), 2000],
      ]);
      adapter.setFaults('a', { afterTransfers: 1, disconnectAfterBytes: 10 * KiB });
      const job = await controller.startImport(deviceId, videos.map((video) => video.objectId));
      await waitFor(() => latestImport(job.jobId)?.status === 'finished');
      adapter.connect('a');
      adapter.reads.downloads = 0;
      await controller.retryFailedImports(job.jobId);
      const done = await waitFor(() => {
        const current = latestImport(job.jobId);
        return current?.status === 'finished' && current.items.every((item) => item.status === 'ready') && current;
      });
      expect(adapter.reads.downloads).toBe(2);
      expect((await readdir(job.directory)).sort()).toEqual(['1.mp4', '2.mp4', '3.mp4']);
      expect(done.items[0]!.localPath).toBe(path.join(job.directory, '1.mp4'));
    });

    it('does not retry against a file that changed on the phone after a reconnect', async () => {
      const { deviceId, videos } = await listed([['a.mp4', bytes(20 * KiB)]]);
      adapter.setFaults('a', { disconnectAfterBytes: 4 * KiB });
      const job = await controller.startImport(deviceId, [videos[0]!.objectId]);
      const failed = await waitFor(() => latestImport(job.jobId)?.status === 'finished' && latestImport(job.jobId));
      adapter.connect('a');
      adapter.addFile('a', 'internal', 'DCIM/Camera/b.mp4', bytes(10));
      // Same name, different size: a different video now sits at that path.
      adapter.replaceFile('a', 'internal', 'DCIM/Camera/a.mp4', bytes(30 * KiB));
      await expect(controller.retryImport(job.jobId, failed.items[0]!.itemId)).rejects.toMatchObject({ code: 'ANDROID_DEVICE_NOT_FOUND' });
    });
  });

  describe('send-back', () => {
    async function target(key = 'a', spec: Parameters<MockAndroidAdapter['addDevice']>[1] = {}) {
      adapter.addDevice(key, spec);
      const state = await controller.openPanel();
      const device = state.devices.find((candidate) => candidate.trustedIdentity && candidate.displayName.includes(spec.model ?? 'Mock')) ?? state.devices[0]!;
      return { deviceId: device.deviceId, storageId: device.storages[0]!.storageId };
    }

    it('writes a unique, byte-identical copy into Movies/TTcut and never overwrites', async () => {
      adapter.addDevice('a');
      adapter.addFile('a', 'internal', 'Movies/TTcut/match.mp4', bytes(10, 99));
      const state = await controller.openPanel();
      const device = state.devices[0]!;
      const file = await localOutput('match.mp4');
      const job = await controller.queueSend({ deviceId: device.deviceId, storageId: device.storages[0]!.storageId }, [{ localPath: file, warning: false }]);
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]).toMatchObject({ status: 'saved', remotePath: 'Movies/TTcut/match (2).mp4' });
      expect(adapter.fileAt('a', 'internal', 'Movies/TTcut/match (2).mp4')).toEqual(await readFile(file));
      expect(adapter.fileAt('a', 'internal', 'Movies/TTcut/match.mp4')).toEqual(bytes(10, 99));
      expect(controller.sends.hasPendingWork()).toBe(false);
    });

    it('sends nothing to a different phone of the same model and resumes on the original', async () => {
      const picked = await target('a', { model: 'K70' });
      const file = await localOutput('rally.mp4', 64 * KiB);
      adapter.setFaults('a', { disconnectAfterBytes: 16 * KiB });
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');

      adapter.addDevice('b', { model: 'K70' });
      await controller.refresh();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(adapter.filesIn('b', 'internal', 'Movies/TTcut')).toEqual([]);
      expect(latestSend(job.jobId)?.status).toBe('waiting_for_device');

      adapter.connect('a');
      await controller.refresh();
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]!.status).toBe('saved');
      // The partial object from the dropped write was ours and was replaced, not duplicated.
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual(['rally.mp4']);
      expect(adapter.fileAt('a', 'internal', 'Movies/TTcut/rally.mp4')).toEqual(await readFile(file));
    });

    it('records a write whose acknowledgement was lost without sending it twice', async () => {
      const picked = await target();
      const file = await localOutput('ack.mp4');
      adapter.setFaults('a', { loseUploadAck: true });
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');
      adapter.connect('a');
      await controller.refresh();
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]!.status).toBe('saved');
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual(['ack.mp4']);
    });

    it('refuses a computer file replaced after the export', async () => {
      const picked = await target();
      const file = await localOutput('changed.mp4');
      adapter.setFaults('a', { busy: false, disconnectAfterBytes: 1 });
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');
      await writeFile(file, bytes(40 * KiB, 3));
      await utimes(file, new Date(), new Date(Date.now() + 5000));
      adapter.connect('a');
      await controller.refresh();
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]).toMatchObject({ status: 'failed', errorCode: 'ANDROID_SOURCE_CHANGED' });
    });

    it('rejects files of 4 GiB or more on FAT32 storage before writing', async () => {
      const picked = await target('a', { storages: { sd: { label: 'SD card', removable: true, fileSystem: 'fat32' } } });
      const file = path.join(root, 'big.mp4');
      await writeFile(file, '');
      await truncate(file, 2 ** 32);
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]).toMatchObject({ status: 'failed', errorCode: 'ANDROID_FILE_TOO_LARGE_FOR_STORAGE' });
      expect(adapter.filesIn('a', 'sd', 'Movies/TTcut')).toEqual([]);
    });

    it('reports full storage per item and keeps sending the rest', async () => {
      const picked = await target('a', { storages: { internal: { freeBytes: 50 * KiB } } });
      const big = await localOutput('big.mp4', 60 * KiB);
      const small = await localOutput('small.mp4', 10 * KiB);
      const job = await controller.queueSend(picked, [{ localPath: big, warning: false }, { localPath: small, warning: false }]);
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items.map((item) => item.status)).toEqual(['failed', 'saved']);
      expect(done.items[0]!.errorCode).toBe('ANDROID_STORAGE_FULL');
    });

    it('resends every failed item in one retry, never a saved one, and names the storage', async () => {
      const picked = await target('a', { storages: { internal: { label: '内部存储', freeBytes: 50 * KiB } } });
      const first = await localOutput('first.mp4', 60 * KiB, 1);
      const second = await localOutput('second.mp4', 60 * KiB, 2);
      const small = await localOutput('small.mp4', 10 * KiB, 3);
      const job = await controller.queueSend(picked, [first, second, small].map((localPath) => ({ localPath, warning: false })));
      expect(job.storageLabel).toBe('内部存储');
      const stopped = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(stopped.items.map((item) => item.status)).toEqual(['failed', 'failed', 'saved']);
      adapter.setFreeBytes('a', 'internal', 10 * 1024 * KiB);
      await controller.sends.retryFailed(job.jobId, false);
      const done = await waitFor(() => {
        const current = latestSend(job.jobId);
        return current?.status === 'finished' && current.items.every((item) => item.status === 'saved') && current;
      });
      expect(done.items.map((item) => item.remotePath)).toEqual(['Movies/TTcut/first.mp4', 'Movies/TTcut/second.mp4', 'Movies/TTcut/small.mp4']);
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut').sort()).toEqual(['first.mp4', 'second.mp4', 'small.mp4']);
    });

    it('holds recovered outputs until the user accepts the warning', async () => {
      const picked = await target();
      const file = await localOutput('recovered.mp4');
      const job = await controller.queueSend(picked, [{ localPath: file, warning: true }]);
      expect(job.status).toBe('awaiting_confirmation');
      await expect(controller.sends.confirm(job.jobId, false)).rejects.toMatchObject({ code: 'ANDROID_TRANSFER_FAILED' });
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual([]);
      await controller.sends.confirm(job.jobId, true);
      await waitFor(() => latestSend(job.jobId)?.items[0]?.status === 'saved');
    });

    it('waits for confirmation after a restart and resumes the interrupted write', async () => {
      const picked = await target();
      const file = await localOutput('later.mp4', 64 * KiB);
      adapter.setFaults('a', { disconnectAfterBytes: 8 * KiB });
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');
      await controller.shutdown();

      events = [];
      controller = make();
      await controller.load();
      expect(controller.sends.job(job.jobId)?.status).toBe('awaiting_confirmation');
      adapter.connect('a');
      await controller.openPanel();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual(['later.mp4']);
      expect(adapter.fileAt('a', 'internal', 'Movies/TTcut/later.mp4')!.length).toBeLessThan(64 * KiB);

      await controller.sends.confirm(job.jobId, false);
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]!.status).toBe('saved');
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual(['later.mp4']);
      expect(adapter.fileAt('a', 'internal', 'Movies/TTcut/later.mp4')).toEqual(await readFile(file));
      expect(JSON.parse(await readFile(path.join(manifestDirectory, 'android-send-manifest.json'), 'utf8')).jobs).toEqual([]);
    });

    it('still sends when the manifest cannot be written', async () => {
      const picked = await target();
      // A directory where the manifest's temporary file goes makes every manifest write fail.
      await mkdir(path.join(manifestDirectory, `android-send-manifest.json.${process.pid}.tmp`), { recursive: true });
      const file = await localOutput('offline.mp4');
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      const done = await waitFor(() => latestSend(job.jobId)?.status === 'finished' && latestSend(job.jobId));
      expect(done.items[0]!.status).toBe('saved');
      expect(controller.sends.manifestWritable()).toBe(false);
    });

    it('binds a phone without a unique id to this connection and never resends after a reconnect', async () => {
      adapter.addDevice('a', { stableId: 'same', model: 'A' });
      adapter.addDevice('b', { stableId: 'same', model: 'B' });
      let state = await controller.openPanel();
      expect(state.devices.every((device) => !device.trustedIdentity)).toBe(true);
      const pickedA = state.devices.find((device) => device.displayName.endsWith('A'))!;
      const file = await localOutput('x.mp4', 64 * KiB);
      adapter.setFaults('a', { disconnectAfterBytes: 8 * KiB });
      const job = await controller.queueSend({ deviceId: pickedA.deviceId, storageId: pickedA.storages[0]!.storageId }, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');

      adapter.connect('a');
      state = await controller.refresh();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(latestSend(job.jobId)?.status).toBe('waiting_for_device');
      expect(adapter.filesIn('b', 'internal', 'Movies/TTcut')).toEqual([]);

      // The user picks the phone again; the unsent item moves to a new job for that connection.
      const againA = state.devices.find((device) => device.displayName.endsWith('A'))!;
      const moved = await controller.retargetSend(job.jobId, { deviceId: againA.deviceId, storageId: againA.storages[0]!.storageId });
      const done = await waitFor(() => latestSend(moved.jobId)?.status === 'finished' && latestSend(moved.jobId));
      expect(done.items[0]!.status).toBe('saved');
      expect(latestSend(job.jobId)?.status).toBe('cancelled');
      expect(adapter.fileAt('a', 'internal', `Movies/TTcut/${done.items[0]!.remotePath!.split('/').pop()}`)).toEqual(await readFile(file));
      expect(adapter.filesIn('b', 'internal', 'Movies/TTcut')).toEqual([]);
    });

    it('moves only unsent items when the user picks another phone', async () => {
      const picked = await target('a', { model: 'A' });
      adapter.addDevice('b', { model: 'B' });
      const state = await controller.refresh();
      const first = await localOutput('1.mp4', 8 * KiB, 1);
      const second = await localOutput('2.mp4', 64 * KiB, 2);
      adapter.setFaults('a', { afterTransfers: 1, disconnectAfterBytes: 8 * KiB });
      const job = await controller.queueSend(picked, [{ localPath: first, warning: false }, { localPath: second, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.status === 'waiting_for_device');
      const b = state.devices.find((device) => device.displayName.endsWith('B'))!;
      const moved = await controller.retargetSend(job.jobId, { deviceId: b.deviceId, storageId: b.storages[0]!.storageId });
      expect(moved.items.map((item) => item.name)).toEqual(['2.mp4']);
      await waitFor(() => latestSend(moved.jobId)?.status === 'finished');
      expect(adapter.filesIn('b', 'internal', 'Movies/TTcut')).toEqual(['2.mp4']);
      expect(latestSend(job.jobId)?.status).toBe('finished');
    });

    it('queues an export once it finishes, and never twice for the same phone', async () => {
      const picked = await target();
      const file = await localOutput('match.mp4');
      const taskId = '6f9619ff-8b86-4d11-b42d-00c04fc964ff';
      await expect(controller.armExportSend(taskId, picked)).rejects.toMatchObject({ code: 'ANDROID_TRANSFER_FAILED' });
      runningExports.add(taskId);
      expect(await controller.armExportSend(taskId, picked)).toEqual({ status: 'armed', jobId: null });
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual([]);
      controller.exportOutputs.record({ type: 'export-result', taskId, data: {
        taskId, analysisId: 'a', outputPath: file, outputName: 'match.mp4', mediaUrl: 'm',
        timing: { expectedSeconds: 1, actualSeconds: 1, driftSeconds: 0, allowedDriftSeconds: 1, segmentCount: 1 } as never,
      } });
      const queued = await waitFor(() => events.find((event) => event.type === 'export-send' && event.status === 'queued'));
      const jobId = (queued as { jobId: string }).jobId;
      await waitFor(() => latestSend(jobId)?.status === 'finished');
      expect(await controller.armExportSend(taskId, picked)).toEqual({ status: 'queued', jobId });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(adapter.filesIn('a', 'internal', 'Movies/TTcut')).toEqual(['match.mp4']);
    });

    it('sends an already finished export at once and holds recovered output for confirmation', async () => {
      const picked = await target();
      const file = await localOutput('recovered.mp4');
      const taskId = '7f9619ff-8b86-4d11-b42d-00c04fc964ff';
      controller.exportOutputs.record({ type: 'error', taskId, code: 'EXPORT_FAILED', message: 'x', recoveredOutputPath: file });
      const result = await controller.armExportSend(taskId, picked);
      expect(result.status).toBe('queued');
      expect(controller.sends.job(result.jobId!)?.status).toBe('awaiting_confirmation');
      const nothing = '8f9619ff-8b86-4d11-b42d-00c04fc964ff';
      controller.exportOutputs.record({ type: 'error', taskId: nothing, code: 'EXPORT_CANCELLED', message: 'x' });
      expect(await controller.armExportSend(nothing, picked)).toEqual({ status: 'armed', jobId: null });
      expect(events.some((event) => event.type === 'export-send' && event.taskId === nothing && event.status === 'nothing_to_send')).toBe(true);
    });

    it('cancels a running send and does not resume it on reconnect', async () => {
      const picked = await target();
      adapter.chunkSize = 1 * KiB;
      adapter.chunkDelayMs = 5;
      const file = await localOutput('stop.mp4', 200 * KiB);
      const job = await controller.queueSend(picked, [{ localPath: file, warning: false }]);
      await waitFor(() => latestSend(job.jobId)?.items[0]?.status === 'sending');
      await controller.sends.cancel(job.jobId);
      const done = await waitFor(() => latestSend(job.jobId)?.items[0]?.status === 'cancelled' && latestSend(job.jobId));
      expect(done.status).toBe('cancelled');
      await controller.refresh();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(latestSend(job.jobId)?.status).toBe('cancelled');
    });
  });
});
