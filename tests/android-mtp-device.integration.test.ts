// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AndroidTransferEvent } from '../src/shared/android-transfer';
import { AndroidTransferController } from '../src/main/android-transfer/controller';
import { MtpHelperAdapter } from '../src/main/android-transfer/mtp-helper-adapter';

/**
 * Real Android phone over USB on Windows or macOS. Runs only with
 *   TTCUT_ANDROID_DEVICE_TESTS=1 TTCUT_MTP_HELPER=<built helper>
 * and one unlocked Android phone in file-transfer mode. It writes test videos to Movies/TTcut on
 * that phone. TTCUT_ANDROID_CLEANUP_SHORT=1 removes only the verified short test clip.
 * Set TTCUT_ANDROID_IMPORT_MAX_BYTES to cap
 * the imported original (default: the largest listed video). TTCUT_ANDROID_LARGE_SEND=1 also
 * writes and reads back a playable test video larger than 4 GiB (bytes only; its bitrate is far
 * above phone decoder limits, so gallery playback is judged on the short clip).
 * TTCUT_ANDROID_CLEANUP_LARGE=1 removes that clip only after SHA-256 verification.
 */
const helper = process.env.TTCUT_MTP_HELPER;
const enabled = ['darwin', 'win32'].includes(process.platform) && process.env.TTCUT_ANDROID_DEVICE_TESTS === '1' && Boolean(helper);
const ffmpeg = process.env.TTCUT_FFMPEG ?? path.resolve(process.platform === 'win32'
  ? '.runtime/windows/ffmpeg/ffmpeg.exe' : 'macos/Vendor/native/bin/ffmpeg');

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function report(label: string, value: unknown): void {
  process.stdout.write(`[android-device] ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
}

describe.skipIf(!enabled)('real Android phone over MTP', () => {
  let root: string;
  let adapter: MtpHelperAdapter;
  let controller: AndroidTransferController;
  const events: AndroidTransferEvent[] = [];
  let deviceId = '';
  let storageId = '';

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ttcut-android-device-'));
    adapter = new MtpHelperAdapter({ helperPath: helper!, stallTimeoutMs: 60_000 });
    controller = new AndroidTransferController({
      adapter,
      stateDirectory: path.join(root, 'state'),
      importRoot: () => path.join(root, 'Imports'),
      emit: (event) => events.push(event),
      log: (level, message) => report(level, message),
      pollIntervalMs: 60_000,
    });
  });

  afterAll(async () => {
    await controller?.shutdown();
    adapter?.dispose();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const lastJob = <T extends 'import' | 'send'>(type: T, jobId: string) => [...events].reverse()
    .find((event) => event.type === type && 'job' in event && event.job.jobId === jobId) as Extract<AndroidTransferEvent, { type: T }> | undefined;

  async function until<T>(read: () => T | null | undefined | false, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('connects without a phone app and identifies the Android device', async () => {
    const started = Date.now();
    const state = await controller.openPanel();
    report('connect ms', Date.now() - started);
    expect(state.status).toBe('ready');
    expect(state.devices).toHaveLength(1);
    const device = state.devices[0]!;
    expect(device.trustedIdentity).toBe(true);
    report('device', { name: device.displayName, tag: device.identityTag, storages: device.storages.map((s) => ({ label: s.label, removable: s.removable, free: s.freeBytes })) });
    deviceId = device.deviceId;
    storageId = device.storages.find((storage) => !storage.removable)?.storageId ?? device.storages[0]!.storageId;
  });

  it('lists recent videos and imports one byte-complete original', async () => {
    const started = Date.now();
    const recent = await controller.recentVideos(deviceId, storageId);
    report('recent list ms', Date.now() - started);
    // Counts only: folder and file names on a personal phone stay out of logs.
    report('recent', { count: recent.videos.length, foldersScanned: recent.scanned.length, truncated: recent.truncated });
    expect(recent.videos.length).toBeGreaterThan(0);
    const cap = Number(process.env.TTCUT_ANDROID_IMPORT_MAX_BYTES ?? Number.MAX_SAFE_INTEGER);
    const candidates = recent.videos.filter((video) => video.size <= cap).sort((a, b) => b.size - a.size);
    const picked = candidates[0]!;
    report('import pick', { bytes: picked.size, over4GiB: picked.size > 2 ** 32 });

    const copyStarted = Date.now();
    const job = await controller.startImport(deviceId, [picked.objectId]);
    const done = await until(() => {
      const current = lastJob('import', job.jobId)?.job;
      return current?.status === 'finished' && current;
    }, 60 * 60_000);
    const seconds = (Date.now() - copyStarted) / 1000;
    const item = done.items[0]!;
    report('import result', { status: item.status, errorCode: item.errorCode, seconds, mbPerSecond: +(picked.size / 1e6 / seconds).toFixed(1) });
    expect(item.status).toBe('ready');
    expect((await stat(item.localPath!)).size).toBe(picked.size);
    if (picked.modifiedAtMs) expect(Math.abs((await stat(item.localPath!)).mtimeMs - picked.modifiedAtMs)).toBeLessThan(2000);
  }, 60 * 60_000);

  it.runIf(process.env.TTCUT_ANDROID_CANCEL_TEST === '1')('cancels a real download and keeps the session usable', async () => {
    const recent = await controller.recentVideos(deviceId, storageId);
    const picked = recent.videos.find((video) => video.size > 64 * 1024 * 1024);
    expect(picked).toBeDefined();
    const session = controller.devices.sessionFor(deviceId)!;
    const { object } = controller.devices.objectsFor(deviceId, [picked!.objectId])[0]!;
    const abort = new AbortController();
    const destination = path.join(root, 'cancel.part');
    await expect(session.download(object.handle, destination, {
      signal: abort.signal,
      onProgress: (bytes) => { if (bytes > 0) abort.abort(); },
    })).rejects.toMatchObject({ code: 'ANDROID_TRANSFER_CANCELLED' });
    expect((await stat(destination)).size).toBeLessThan(object.size);
    expect((await controller.listFolder(deviceId, storageId, null)).folders.length).toBeGreaterThan(0);
  }, 180_000);

  it('saves a TTcut output to Movies/TTcut and reads back identical bytes', async () => {
    const output = path.join(root, 'out', `TTcut 测试 ${randomUUID()}.mp4`);
    await mkdir(path.dirname(output), { recursive: true });
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=8',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-shortest', '-movflags', '+faststart', output,
    ]);
    const job = await controller.queueSend({ deviceId, storageId }, [{ localPath: output, warning: false }]);
    const done = await until(() => {
      const current = lastJob('send', job.jobId)?.job;
      return current?.status === 'finished' && current;
    }, 10 * 60_000);
    report('send result', { status: done.items[0]!.status, bytes: done.items[0]!.size, errorCode: done.items[0]!.errorCode });
    expect(done.items[0]!.status).toBe('saved');

    // Read the written object back through a fresh listing and compare bytes.
    const listing = await controller.listFolder(deviceId, storageId, null);
    const movies = listing.folders.find((folder) => folder.name.toLowerCase() === 'movies')!;
    const ttcut = (await controller.listFolder(deviceId, storageId, movies.objectId)).folders.find((folder) => folder.name === 'TTcut')!;
    const written = (await controller.listFolder(deviceId, storageId, ttcut.objectId)).videos
      .find((video) => `Movies/TTcut/${video.name}` === done.items[0]!.remotePath)!;
    const back = await controller.startImport(deviceId, [written.objectId]);
    const backDone = await until(() => {
      const current = lastJob('import', back.jobId)?.job;
      return current?.status === 'finished' && current;
    }, 10 * 60_000);
    expect(await sha256(backDone.items[0]!.localPath!)).toBe(await sha256(output));
    report('read-back', 'sha256 identical');
    if (process.env.TTCUT_ANDROID_CLEANUP_SHORT === '1') {
      expect(written.name).toBe(path.basename(output));
      const { object } = controller.devices.objectsFor(deviceId, [written.objectId])[0]!;
      await controller.devices.sessionFor(deviceId)!.deleteObject(object.handle);
      const remaining = await controller.listFolder(deviceId, storageId, ttcut.objectId);
      expect(remaining.videos.some((video) => video.name === written.name)).toBe(false);
      report('cleanup', 'removed verified short test clip');
    }
  }, 30 * 60_000);

  it.runIf(process.env.TTCUT_ANDROID_LARGE_SEND === '1')('writes and reads back an output larger than 4 GiB', async () => {
    const output = path.join(root, 'out', `TTcut 大文件测试 ${randomUUID()}.mp4`);
    await mkdir(path.dirname(output), { recursive: true });
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=50,noise=alls=60:allf=t',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=50', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '1',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', output,
    ]);
    const size = (await stat(output)).size;
    report('large output bytes', size);
    expect(size).toBeGreaterThan(2 ** 32);
    const target = controller.devices.sendTarget(deviceId, storageId);
    const sendStarted = Date.now();
    const job = await controller.queueSend({ deviceId, storageId }, [{ localPath: output, warning: false }]);
    const done = await until(() => {
      const current = lastJob('send', job.jobId)?.job;
      return current?.status === 'finished' && current;
    }, 60 * 60_000);
    const sendSeconds = (Date.now() - sendStarted) / 1000;
    report('large send', { status: done.items[0]!.status, errorCode: done.items[0]!.errorCode, seconds: sendSeconds, mbPerSecond: +(size / 1e6 / sendSeconds).toFixed(1) });
    expect(done.items[0]!.status).toBe('saved');

    // The send queue can reconnect while writing. Never use an expired id or
    // choose a replacement phone by display name for read-back and cleanup.
    if (!controller.devices.sessionFor(deviceId)) {
      expect(target.persistent).toBe(true);
      const session = controller.devices.targetFor(target.digest)?.session;
      expect(session).toBeDefined();
      const phone = controller.devices.state().devices.find((device) => controller.devices.sessionFor(device.deviceId) === session);
      expect(phone?.trustedIdentity).toBe(true);
      const matches = phone!.storages.filter((storage) => storage.label === target.storageLabel);
      expect(matches).toHaveLength(1);
      deviceId = phone!.deviceId;
      storageId = matches[0]!.storageId;
    }
    const movies = (await controller.listFolder(deviceId, storageId, null)).folders.find((folder) => folder.name.toLowerCase() === 'movies')!;
    const ttcut = (await controller.listFolder(deviceId, storageId, movies.objectId)).folders.find((folder) => folder.name === 'TTcut')!;
    const written = (await controller.listFolder(deviceId, storageId, ttcut.objectId)).videos
      .find((video) => `Movies/TTcut/${video.name}` === done.items[0]!.remotePath)!;
    expect(written.size).toBe(size);
    const readStarted = Date.now();
    const back = await controller.startImport(deviceId, [written.objectId]);
    const backDone = await until(() => {
      const current = lastJob('import', back.jobId)?.job;
      return current?.status === 'finished' && current;
    }, 60 * 60_000);
    expect(backDone.items[0]!.status).toBe('ready');
    const readSeconds = (Date.now() - readStarted) / 1000;
    const copy = backDone.items[0]!.localPath!;
    expect((await stat(copy)).size).toBe(size);
    const digest = await sha256(output);
    expect(await sha256(copy)).toBe(digest);
    report('large read-back', { bytes: size, seconds: readSeconds, mbPerSecond: +(size / 1e6 / readSeconds).toFixed(1), sha256: digest });
    if (process.env.TTCUT_ANDROID_CLEANUP_LARGE === '1') {
      expect(written.name).toBe(path.basename(output));
      const { object } = controller.devices.objectsFor(deviceId, [written.objectId])[0]!;
      await controller.devices.sessionFor(deviceId)!.deleteObject(object.handle);
      const remaining = await controller.listFolder(deviceId, storageId, ttcut.objectId);
      expect(remaining.videos.some((video) => video.name === written.name)).toBe(false);
      report('cleanup', 'removed verified large test clip');
    }
  }, 2 * 60 * 60_000);
});
