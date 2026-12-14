import path from 'node:path';
import { app, ipcMain, type BrowserWindow } from 'electron';
import type { SelectedVideo } from '../../shared/api';
import {
  androidImportRequestSchema,
  androidImportRetryRequestSchema,
  androidJobRequestSchema,
  androidListFolderRequestSchema,
  androidSendConfirmRequestSchema,
  androidSendRetargetRequestSchema,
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

const storageRequestSchema = androidListFolderRequestSchema.pick({ deviceId: true, storageId: true }).strict();

/**
 * macOS uses the bundled libmtp helper after the runtime manifest verifies. Windows reports itself
 * unavailable until its WPD helper ships, rather than guessing at devices.
 */
function createAdapter(): AndroidTransferAdapter {
  const mock = e2eMockAdapter();
  if (mock) return mock;
  if (process.platform !== 'darwin') return unavailableAdapter;
  return lazyAdapter(async () => {
    await verifyMacRuntime();
    const helperPath = path.join(macRuntimeRoot(), 'bin', 'ttcut-mtp-helper');
    await access(helperPath, constants.X_OK);
    return new MtpHelperAdapter({ helperPath });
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
  ['DCIM/Camera/VID_20261214_101500.mp4', 'DCIM/Camera/VID_20261213_193012.mp4', 'Movies/WeChat/match_final.mp4']
    .forEach((file, index) => adapter.addFile('phone', 'internal', file, content, { modifiedAtMs: now - index * 26 * 3_600_000 }));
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
    const request = storageRequestSchema.parse(value);
    return active.recentVideos(request.deviceId, request.storageId);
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
  ipcMain.handle(IPC.androidImportAccept, (_event, value: unknown) => {
    // Only copies this import job verified and published are handed to the editing flow.
    const paths = active.readyImportPaths(androidJobRequestSchema.parse(value).jobId);
    return Promise.all(paths.map(dependencies.selectedVideo));
  });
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
  return active;
}
