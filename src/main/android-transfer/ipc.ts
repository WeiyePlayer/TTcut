import path from 'node:path';
import { app, ipcMain, type BrowserWindow } from 'electron';
import type { SelectedVideo } from '../../shared/api';
import {
  androidImportRequestSchema,
  androidImportRetryRequestSchema,
  androidJobRequestSchema,
  androidListFolderRequestSchema,
  androidRecentVideosRequestSchema,
  androidThumbnailRequestSchema,
  androidSendConfirmRequestSchema,
  androidSendRetargetRequestSchema,
  androidSendRetryFailedRequestSchema,
  androidExportSendRequestSchema,
  type AndroidTransferEvent,
} from '../../shared/android-transfer';
import { IPC } from '../../shared/ipc';
import { logLine } from '../logger';
import { constants, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { macRuntimeRoot, verifyMacRuntime } from '../macos/runtime';
import { lazyAdapter, unavailableAdapter, type AndroidTransferAdapter } from './adapter';
import { MtpHelperAdapter } from './mtp-helper-adapter';
import { MockAndroidAdapter } from './mock-adapter';
import { onExportTerminal } from '../export-observers';
import { activeTaskIds } from '../processes';
import { AndroidTransferController } from './controller';
import { decodeCoverFrame } from './cover-decoder';
import { resolveComponents } from '../components';

/** Helper diagnostics (command timings, driver messages) go to the phone log, not the UI. */
function helperLog(line: string): void {
  void logLine('android', 'INFO', `[helper] ${line.slice(0, 500)}`).catch(() => undefined);
}

/** The bundled FFmpeg, used to decode phone video covers without validating the whole runtime. */
async function coverFfmpeg(): Promise<string> {
  return process.platform === 'darwin' ? path.join(macRuntimeRoot(), 'bin', 'ffmpeg') : (await resolveComponents()).ffmpeg!;
}

function createAdapter(): AndroidTransferAdapter {
  const mock = e2eMockAdapter();
  if (mock) return mock;
  if (process.platform === 'win32') return lazyAdapter(async () => {
    const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.runtime');
    const helperPath = path.join(root, 'windows', 'ttcut-wpd-helper.exe');
    await access(helperPath, constants.X_OK);
    return new MtpHelperAdapter({ helperPath, log: helperLog });
  });
  if (process.platform !== 'darwin') return unavailableAdapter;
  return lazyAdapter(async () => {
    await verifyMacRuntime();
    const helperPath = path.join(macRuntimeRoot(), 'bin', 'ttcut-mtp-helper');
    await access(helperPath, constants.X_OK);
    return new MtpHelperAdapter({ helperPath, log: helperLog });
  });
}

/**
 * Development UI checks only (never packaged builds): TTCUT_E2E=1 plus
 * TTCUT_E2E_ANDROID_MOCK_VIDEO=<small playable video> shows one simulated phone holding copies of it.
 */
function e2eMockVideo(): string | null {
  const video = process.env.TTCUT_E2E_ANDROID_MOCK_VIDEO;
  return !app.isPackaged && process.env.TTCUT_E2E === '1' && video ? video : null;
}

function e2eMockAdapter(): AndroidTransferAdapter | null {
  const video = e2eMockVideo();
  if (!video) return null;
  const adapter = new MockAndroidAdapter();
  adapter.addDevice('phone', { manufacturer: 'Xiaomi', model: 'Test phone', storages: { internal: { label: '内部共享存储空间', freeBytes: 64 * 1024 ** 3 } } });
  const content = readFileSync(video);
  const now = Date.now();
  // Optional TTCUT_E2E_ANDROID_MOCK_COVER=<JPEG or PNG>: the first two files carry it as their phone
  // thumbnail, the last has none, so covers and placeholders can be checked side by side.
  const cover = process.env.TTCUT_E2E_ANDROID_MOCK_COVER ? readFileSync(process.env.TTCUT_E2E_ANDROID_MOCK_COVER) : null;
  ['DCIM/Camera/VID_20261214_101500.mp4', 'DCIM/Camera/VID_20261213_193012.mp4', 'Movies/WeChat/match_final.mp4']
    .forEach((file, index) => {
      const handle = adapter.addFile('phone', 'internal', file, content, { modifiedAtMs: now - index * 26 * 3_600_000 });
      if (cover && index < 2) adapter.setThumbnail('phone', handle, cover);
    });
  adapter.chunkSize = 1024 * 1024;
  adapter.chunkDelayMs = 10;
  return adapter;
}

let controller: AndroidTransferController | null = null;

export function androidTransfer(): AndroidTransferController | null {
  return controller;
}

export function importRootDirectory(): string {
  // Development test runs (simulated or real phone) keep imports in the test profile, never in the
  // user's Movies folder.
  if (!app.isPackaged && process.env.TTCUT_E2E === '1') return path.join(app.getPath('userData'), 'Imports');
  return path.join(app.getPath('videos'), 'TTcut', 'Imports');
}

export type AndroidIpcDependencies = {
  window(): BrowserWindow | null;
  selectedVideo(filePath: string): Promise<SelectedVideo>;
  verifyReadable(filePath: string): Promise<boolean>;
};

export function registerAndroidTransferIpc(dependencies: AndroidIpcDependencies): AndroidTransferController {
  const emit = (event: AndroidTransferEvent) => {
    const window = dependencies.window();
    if (window && !window.isDestroyed()) window.webContents.send(IPC.androidEvent, event);
  };
  controller = new AndroidTransferController({
    adapter: createAdapter(),
    stateDirectory: path.join(app.getPath('userData'), 'android-transfer'),
    importRoot: importRootDirectory,
    verifyReadable: dependencies.verifyReadable,
    emit,
    log: (level, message) => { void logLine('android', level, message).catch(() => undefined); },
    isExportRunning: (taskId) => activeTaskIds().includes(taskId),
    decodeCover: async (frame) => decodeCoverFrame(await coverFfmpeg(), frame),
  });
  const active = controller;
  onExportTerminal((event) => active.exportOutputs.record(event));
  void active.load().then(() => {
    for (const job of active.sends.jobsSnapshot()) emit({ type: 'send', job });
  });

  ipcMain.handle(IPC.androidConnect, () => active.openPanel());
  ipcMain.handle(IPC.androidRelease, () => active.closePanel());
  ipcMain.handle(IPC.androidRefresh, () => active.refresh());
  ipcMain.handle(IPC.androidListFolder, (_event, value: unknown) => {
    const request = androidListFolderRequestSchema.parse(value);
    return active.listFolder(request.deviceId, request.storageId, request.folderId);
  });
  ipcMain.handle(IPC.androidRecentVideos, (_event, value: unknown) => {
    const request = androidRecentVideosRequestSchema.parse(value);
    return active.recentVideos(request.deviceId, request.storageId, request.scanId);
  });
  ipcMain.handle(IPC.androidThumbnail, (_event, value: unknown) => {
    const request = androidThumbnailRequestSchema.parse(value);
    return active.thumbnail(request.deviceId, request.objectId);
  });
  ipcMain.handle(IPC.androidImportStart, (_event, value: unknown) => {
    const request = androidImportRequestSchema.parse(value);
    return active.startImport(request.deviceId, request.objectIds);
  });
  ipcMain.handle(IPC.androidImportCancel, (_event, value: unknown) => {
    active.imports.cancel(androidJobRequestSchema.parse(value).jobId);
  });
  ipcMain.handle(IPC.androidImportRetry, (_event, value: unknown) => {
    const request = androidImportRetryRequestSchema.parse(value);
    return active.retryImport(request.jobId, request.itemId);
  });
  ipcMain.handle(IPC.androidImportRetryFailed, (_event, value: unknown) => active.retryFailedImports(androidJobRequestSchema.parse(value).jobId));
  ipcMain.handle(IPC.androidImportAccept, (_event, value: unknown) => {
    // Only copies this import job verified and published are handed to the editing flow.
    const paths = active.readyImportPaths(androidJobRequestSchema.parse(value).jobId);
    return Promise.all(paths.map(dependencies.selectedVideo));
  });
  ipcMain.handle(IPC.androidImportDestination, () => importRootDirectory());
  ipcMain.handle(IPC.androidSendJobs, async () => {
    await active.load();
    return active.sends.jobsSnapshot();
  });
  ipcMain.handle(IPC.androidSendConfirm, (_event, value: unknown) => {
    const request = androidSendConfirmRequestSchema.parse(value);
    return active.sends.confirm(request.jobId, request.acceptWarnings);
  });
  ipcMain.handle(IPC.androidSendCancel, (_event, value: unknown) => active.sends.cancel(androidJobRequestSchema.parse(value).jobId));
  ipcMain.handle(IPC.androidExportSend, (_event, value: unknown) => {
    const request = androidExportSendRequestSchema.parse(value);
    return active.armExportSend(request.taskId, { deviceId: request.deviceId, storageId: request.storageId });
  });
  ipcMain.handle(IPC.androidSendRetarget, (_event, value: unknown) => {
    const request = androidSendRetargetRequestSchema.parse(value);
    return active.retargetSend(request.jobId, { deviceId: request.deviceId, storageId: request.storageId });
  });
  ipcMain.handle(IPC.androidSendRetry, (_event, value: unknown) => {
    const request = androidImportRetryRequestSchema.parse(value);
    return active.sends.retry(request.jobId, request.itemId);
  });
  ipcMain.handle(IPC.androidSendRetryFailed, (_event, value: unknown) => {
    const request = androidSendRetryFailedRequestSchema.parse(value);
    return active.sends.retryFailed(request.jobId, request.includeUnconfirmed);
  });
  return active;
}
