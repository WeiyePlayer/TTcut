import { prepareMacPreview } from './macos/preview';
import { registerNativePreviewIpc, closeNativePreviews } from './native-preview';
import path from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import {
  app,
  BrowserWindow,
  clipboard,
  Menu,
  dialog,
  ipcMain,
  powerSaveBlocker,
  protocol,
  shell,
} from 'electron';
import {
  BLURBALL_CONFIDENCE_THRESHOLD_MAX,
  BLURBALL_CONFIDENCE_THRESHOLD_MIN,
  BLURBALL_ANALYSIS_MODE_VALUES,
  RALLY_RECOGNITION_METHOD_VALUES,
  appSettingsSchema,
  ANALYSIS_MODE_DEFAULT,
  calibrationChoiceSchema,
  exportRequestSchema,
  historySummarySchema,
} from '../shared/contracts';
import { IPC } from '../shared/ipc';
import { startAnalysis } from './analysis';
import { startAutoCalibration } from './calibration';
import { inspectInstalledComponents, startupComponentStatus } from './component-status';
import { managedComponentsRoot } from './components';
import { cleanupLegacyComponents } from './legacy-component-cleanup';
import { purgeRemovedModelAssets } from './retired-model-assets';
import { startExport } from './export';
import { startBatchExport } from './batch-export';
import { getLogDirectory, logLine } from './logger';
import { installRuntimeDiagnostics, attachWindowDiagnostics } from './runtime-diagnostics';
import { getHistoryStore, historySourceKey } from './history';
import { clearMediaPaths, installMediaProtocol, registeredVideoPath, registerMediaPath, unregisterMediaPath } from './media-protocol';
import { disposePreviewMedia, hasPreviewMedia, preparePreviewMedia } from './preview-media';
import { disposePreviewFrames, extractPreviewFrame, hasPreviewFrames } from './preview-frame';
import { probeVideo } from './probe';
import {
  cancelAllTasksAndWait,
  cancelTask,
  configureTaskSuspensionBlocker,
  hasActiveTasks,
  hasBackgroundProcesses,
  hasPreemptibleTasks,
} from './processes';
import { loadSettings, saveSettings } from './settings';
import { getPlatformCompatibility } from './platform-compatibility';
import {
  SUPPORTED_VIDEO_EXTENSIONS,
  videoContainerFromFileName,
} from '../domain/video-input';
import { openExternalUrl } from './external-links';
import { getUpdater } from './updater';
import { requestSystemShutdown } from './system-power';
import { distributionIdentity } from './distribution';
import { androidTransfer, registerAndroidTransferIpc } from './android-transfer/ipc';
import { CLI_LAUNCHED_SWITCH, cliArguments } from './cli/client';
import { runCliEntry } from './cli/entry';
import { setDesktopEditingAnalysis } from './editor-session';
import { registerMatchReviewIpc } from './match-review';
import { getMatchStore } from './match-registry';
import { agentStatus, cliJobsUnfinished, cliTaskRunning, startCliHost, stopCliHost, stopCliJobs } from './cli/host';

protocol.registerSchemesAsPrivileged([{
  scheme: 'ttcut-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

let mainWindow: BrowserWindow | null = null;
let exitApproved = false;
const isMac = process.platform === 'darwin';
const previewFrameUrls = new Map<string, string>();
const distribution = distributionIdentity();
if (distribution.independentBeta) {
  app.setName(distribution.productName);
  app.setPath('userData', path.join(app.getPath('appData'), distribution.userDataDirectoryName));
  if (!isMac) app.setAppUserModelId(distribution.appId);
}
if (isMac) {
  const override = app.commandLine.getSwitchValue('user-data-dir');
  app.setPath('userData', override ? path.resolve(override) : path.join(app.getPath('appData'), 'TTcut-Electron', ...(app.isPackaged ? [] : ['development'])));
}
// Keep local packaged acceptance runs isolated using Electron's standard switch.
if (!isMac && app.commandLine.getSwitchValue('user-data-dir')) {
  app.setPath('userData', path.resolve(app.commandLine.getSwitchValue('user-data-dir')));
}


function e2eHarnessEnabled(): boolean {
  return !app.isPackaged && process.env.TTCUT_E2E === '1';
}

if (e2eHarnessEnabled() && process.env.TTCUT_E2E_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.TTCUT_E2E_USER_DATA));
}
if (e2eHarnessEnabled()) app.disableHardwareAcceleration();
// `TTcut --ttcut-cli <command>` runs as the local command instead of the desktop app.
const cliArgv = cliArguments(process.argv);
// A desktop instance started by the command opens without taking focus from the agent's terminal.
const launchedByCli = process.argv.includes(CLI_LAUNCHED_SWITCH);

function currentWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('WINDOW_UNAVAILABLE');
  return mainWindow;
}

async function selectedVideo(filePath: string) {
  const container = videoContainerFromFileName(filePath);
  if (!container) throw new Error('INVALID_INPUT');
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('INVALID_INPUT');
  return {
    path: path.resolve(filePath),
    name: path.basename(filePath),
    size: info.size,
    mediaUrl: registerMediaPath(filePath, container === 'mov' ? 'video/quicktime' : 'video/mp4'),
  };
}

/** Some task modules do not check the shared task slot themselves; a CLI job may hold it. */
function assertNoCliTask(): void {
  if (cliTaskRunning()) throw new Error('TASK_BUSY');
}

function registerIpc(): void {
  registerNativePreviewIpc();
  registerAndroidTransferIpc({
    window: () => mainWindow,
    selectedVideo,
    verifyReadable: (filePath) => probeVideo(filePath, undefined, 'interactive').then(() => true, () => false),
  });
  ipcMain.handle(IPC.appBootstrap, async () => {
    const [settings, components, platformCompatibility] = await Promise.all([
      loadSettings(), startupComponentStatus(), getPlatformCompatibility(),
    ]);
    if (!isMac && components.analysis.available && components.media.available) {
      void cleanupLegacyComponents(managedComponentsRoot()).catch((error) => (
        logLine('app', 'WARN', `Legacy component cleanup failed: ${String(error)}`).catch(() => undefined)
      ));
    }
    return {
      version: app.getVersion(),
      windowState: { visible: mainWindow?.isVisible() ?? false },
      settings,
      components,
      platformCompatibility,
      logsPath: getLogDirectory(),
      capabilities: { managedComponents: false, nativeWindow: isMac, shutdown: !isMac, automaticUpdates: !isMac && distribution.automaticUpdates },
    };
  });
  ipcMain.handle(IPC.previewPrepare, (_event, mediaUrl: unknown, taskId: unknown) => {
    if (!isMac || typeof mediaUrl !== 'string' || typeof taskId !== 'string' || !/^[a-f0-9-]{36}$/i.test(taskId)) throw new Error('INVALID_REQUEST');
    return prepareMacPreview(mediaUrl, taskId);
  });
  ipcMain.handle(IPC.settingsSave, (_event, value: unknown) => saveSettings(appSettingsSchema.parse(value)));
  ipcMain.handle(IPC.componentsRefresh, () => inspectInstalledComponents());
  ipcMain.handle(IPC.videoSelect, async () => {
    if (e2eHarnessEnabled()) {
      const fixture = process.env.TTCUT_E2E_VIDEO;
      if (!fixture) throw new Error('TTCUT_E2E_VIDEO is required by the test harness.');
      return selectedVideo(fixture);
    }
    const result = await dialog.showOpenDialog(currentWindow(), {
      title: 'Select MP4 or MOV video', properties: ['openFile'],
      filters: [{ name: 'MP4 or MOV video', extensions: [...SUPPORTED_VIDEO_EXTENSIONS] }],
    });
    return result.canceled || !result.filePaths[0] ? null : selectedVideo(result.filePaths[0]);
  });
  ipcMain.handle(IPC.videosSelect, async () => {
    if (e2eHarnessEnabled()) {
      const fixtures = process.env.TTCUT_E2E_VIDEOS
        ? JSON.parse(process.env.TTCUT_E2E_VIDEOS) as unknown
        : process.env.TTCUT_E2E_VIDEO ? [process.env.TTCUT_E2E_VIDEO] : [];
      if (!Array.isArray(fixtures) || !fixtures.every((value): value is string => typeof value === 'string')) {
        throw new Error('TTCUT_E2E_VIDEOS must be a JSON string array.');
      }
      return Promise.all(fixtures.map(selectedVideo));
    }
    const result = await dialog.showOpenDialog(currentWindow(), {
      title: 'Select MP4 or MOV videos', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'MP4 or MOV video', extensions: [...SUPPORTED_VIDEO_EXTENSIONS] }],
    });
    return result.canceled ? [] : Promise.all(result.filePaths.map(selectedVideo));
  });
  ipcMain.handle(IPC.videoAcceptDrop, (_event, value: unknown) => {
    if (typeof value !== 'string') throw new Error('INVALID_INPUT');
    return selectedVideo(value);
  });
  ipcMain.handle(IPC.videoProbe, (_event, value: unknown) => {
    if (typeof value !== 'string') throw new Error('INVALID_INPUT');
    return probeVideo(value, undefined, 'interactive');
  });
  ipcMain.handle(IPC.videoPreparePreview, async (_event, value: unknown) => {
    if (typeof value !== 'string') throw new Error('INVALID_INPUT');
    return registerMediaPath(await preparePreviewMedia(registeredVideoPath(value)));
  });
  ipcMain.handle(IPC.videoPreviewFrame, async (_event, value: unknown, seconds: unknown) => {
    if (typeof value !== 'string' || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error('INVALID_INPUT');
    }
    const source = registeredVideoPath(value);
    if (isMac) throw new Error('PREVIEW_FRAME_UNSUPPORTED');
    const frame = await extractPreviewFrame(source, seconds);
    const previous = previewFrameUrls.get(source);
    const url = registerMediaPath(frame, 'image/jpeg');
    if (previous) unregisterMediaPath(previous);
    previewFrameUrls.set(source, url);
    return url;
  });
  ipcMain.handle(IPC.calibrationStart, async (_event, value: unknown) => {
    assertNoCliTask();
    if (!value || typeof value !== 'object') throw new Error('INVALID_REQUEST');
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || !Object.hasOwn(record, 'videoPath') || !Object.hasOwn(record, 'device')) {
      throw new Error('INVALID_REQUEST');
    }
    if (typeof record.videoPath !== 'string') throw new Error('INVALID_REQUEST');
    const device = record.device;
    if (device !== 'auto' && device !== 'cuda' && device !== 'cpu') throw new Error('INVALID_REQUEST');
    return startAutoCalibration(currentWindow(), { videoPath: record.videoPath, device });
  });
  ipcMain.handle(IPC.analysisStart, async (_event, value: unknown) => {
    assertNoCliTask();
    if (!value || typeof value !== 'object') throw new Error('INVALID_REQUEST');
    const record = value as Record<string, unknown>;
    if (typeof record.videoPath !== 'string') throw new Error('INVALID_REQUEST');
    const device = record.device;
    if (device !== 'auto' && device !== 'cuda' && device !== 'cpu') throw new Error('INVALID_REQUEST');
    const historyVisibility = record.historyVisibility;
    if (historyVisibility !== 'visible' && historyVisibility !== 'deferred') throw new Error('INVALID_REQUEST');
    const normalizeVariableFrameRate = record.normalizeVariableFrameRate;
    if (typeof normalizeVariableFrameRate !== 'boolean') throw new Error('INVALID_REQUEST');
    const analysisMode = record.analysisMode ?? ANALYSIS_MODE_DEFAULT;
    if (analysisMode !== 'standard' && analysisMode !== 'fast') throw new Error('INVALID_REQUEST');
    const calibrationChoice = calibrationChoiceSchema.parse(record.calibrationChoice);
    // Fast analysis never calibrates; standard analysis always does.
    if ((analysisMode === 'fast') !== (calibrationChoice.method === 'none')) throw new Error('INVALID_REQUEST');
    return startAnalysis(currentWindow(), {
      videoPath: record.videoPath,
      calibrationChoice,
      device,
      historyVisibility,
      normalizeVariableFrameRate,
      analysisMode,
    });
  });
  ipcMain.handle(IPC.exportStart, async (_event, value: unknown) => {
    assertNoCliTask();
    return startExport(currentWindow(), exportRequestSchema.parse(value));
  });
  ipcMain.handle(IPC.batchExportStart, async (_event, value: unknown) => {
    assertNoCliTask();
    return startBatchExport(currentWindow(), value);
  });
  ipcMain.handle(IPC.historyList, async () => {
    const entries = await getHistoryStore().list(!hasActiveTasks());
    return historySummarySchema.array().parse(entries.map(({ record, coverPath, sourceStatus }) => ({
      schema_version: 1,
      id: record.id,
      analyzed_at: record.analyzed_at,
      video_name: record.source.name,
      rally_count: record.analysis.rallies.length,
      duration_seconds: record.analysis.video.duration_seconds,
      cover_url: coverPath ? registerMediaPath(coverPath, 'image/jpeg') : null,
      source_status: sourceStatus,
      completion_kind: record.completion_kind,
      output_path: record.output_path,
      source_key: historySourceKey(record.source),
      has_draft: Boolean(record.custom_editor_draft),
      draft_saved_at: record.draft_saved_at ?? null,
      exported_at: record.exported_at ?? null,
    })));
  });
  ipcMain.handle(IPC.historyOpen, async (_event, id: unknown) => {
    if (hasActiveTasks()) throw new Error('TASK_BUSY');
    if (typeof id !== 'string') throw new Error('INVALID_REQUEST');
    const record = await getHistoryStore().open(id);
    const cachedPath = record.analysis.processing?.mode === 'normalized_cfr' ? record.analysis.video.path : null;
    const hasCachedMedia = cachedPath && await stat(cachedPath).then((info) => info.isFile() && info.size > 0).catch(() => false);
    const previewPath = hasCachedMedia ? cachedPath! : record.source.path;
    const preview = await selectedVideo(previewPath);
    const analysis = record.analysis.processing
      ? record.analysis
      : { ...record.analysis, video: await probeVideo(record.source.path, undefined, 'interactive') };
    return {
      analysisId: record.id,
      video: { ...preview, name: record.source.name },
      calibration: record.calibration,
      analysis,
      customEditorDraft: record.custom_editor_draft,
      sourcePath: record.source.path,
    };
  });
  ipcMain.handle(IPC.customEditorDraftSave, async (_event, id: unknown, draft: unknown) => {
    if (typeof id !== 'string') throw new Error('INVALID_REQUEST');
    await getHistoryStore().saveCustomEditorDraft(id, draft);
  });
  ipcMain.handle(IPC.historyDelete, async (_event, id: unknown) => {
    if (hasActiveTasks()) throw new Error('TASK_BUSY');
    if (typeof id !== 'string') throw new Error('INVALID_REQUEST');
    await getHistoryStore().delete(id);
  });
  ipcMain.handle(IPC.analysisDelete, async (_event, id: unknown) => {
    if (hasActiveTasks()) throw new Error('TASK_BUSY');
    if (typeof id !== 'string') throw new Error('INVALID_REQUEST');
    // Batch rows only release their own pending analysis; visible history
    // versions and drafts are removed exclusively from the history page.
    await getHistoryStore().deletePendingAnalysis(id);
  });
  ipcMain.handle(IPC.historyClear, async () => {
    if (hasActiveTasks()) throw new Error('TASK_BUSY');
    await getHistoryStore().clear();
  });
  ipcMain.handle(IPC.taskCancel, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('INVALID_REQUEST');
    return cancelTask(taskId, 'user');
  });
  ipcMain.handle(IPC.outputReveal, async (_event, value: unknown) => {
    if (typeof value !== 'string') throw new Error('INVALID_REQUEST');
    if (e2eHarnessEnabled() && process.env.TTCUT_E2E_REVEAL_MARKER) {
      await writeFile(process.env.TTCUT_E2E_REVEAL_MARKER, path.resolve(value), 'utf8');
      return;
    }
    shell.showItemInFolder(path.resolve(value));
  });
  ipcMain.handle(IPC.sourceReveal, async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('INVALID_REQUEST');
    // The renderer names an analysis; the original's path comes from its history record.
    const sourcePath = (await getHistoryStore().open(id)).source.path;
    if (e2eHarnessEnabled() && process.env.TTCUT_E2E_REVEAL_MARKER) {
      await writeFile(process.env.TTCUT_E2E_REVEAL_MARKER, sourcePath, 'utf8');
      return;
    }
    shell.showItemInFolder(sourcePath);
  });
  ipcMain.handle(IPC.clipboardWriteText, (_event, value: unknown) => {
    if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('INVALID_REQUEST');
    clipboard.writeText(value);
  });
  ipcMain.handle(IPC.outputDirectoryOpen, async (_event, value: unknown) => {
    if (typeof value !== 'string') throw new Error('INVALID_REQUEST');
    const resolved = path.resolve(value);
    if (e2eHarnessEnabled() && process.env.TTCUT_E2E_REVEAL_MARKER) {
      await writeFile(process.env.TTCUT_E2E_REVEAL_MARKER, resolved, 'utf8');
      return;
    }
    const result = await shell.openPath(resolved);
    if (result) throw new Error('OUTPUT_DIRECTORY_OPEN_FAILED');
  });
  ipcMain.handle(IPC.logsReveal, () => shell.openPath(getLogDirectory()));
  ipcMain.handle(IPC.agentStatus, () => agentStatus());
  registerMatchReviewIpc({
    store: getMatchStore,
    openRecord: (analysisId) => getHistoryStore().open(analysisId),
    extractFrame: (videoPath, seconds) => extractPreviewFrame(videoPath, seconds),
    registerImage: (filePath) => registerMediaPath(filePath, 'image/jpeg'),
    unregister: unregisterMediaPath,
  });
  ipcMain.on(IPC.customEditorSession, (_event, analysisId: unknown) => setDesktopEditingAnalysis(analysisId));
  ipcMain.handle(IPC.licensesOpen, () => {
    const license = app.isPackaged
      ? path.join(process.resourcesPath, 'release-metadata', 'THIRD_PARTY_NOTICES.html')
      : path.join(app.getAppPath(), '.runtime', 'release-metadata', 'THIRD_PARTY_NOTICES.html');
    return shell.openPath(license);
  });
  ipcMain.handle(IPC.externalOpen, (_event, value: unknown) => openExternalUrl(value));
  ipcMain.handle(IPC.windowMinimize, () => currentWindow().minimize());
  ipcMain.handle(IPC.updateGetState, () => getUpdater().getState());
  ipcMain.handle(IPC.updateCheck, () => getUpdater().check());
  ipcMain.handle(IPC.updateDownload, (_event, version: unknown) => getUpdater().download(version));
  ipcMain.handle(IPC.updateSkip, (_event, version: unknown) => getUpdater().skip(version));
  ipcMain.handle(IPC.updateInstall, () => getUpdater().restartToInstall());
  ipcMain.handle(IPC.windowToggleMaximize, () => {
    const window = currentWindow();
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle(IPC.windowClose, () => currentWindow().close());
  ipcMain.handle(IPC.windowConfirmClose, async (_event, action: unknown) => {
    const window = currentWindow();
    if (action === 'cancel') return;
    if (action === 'minimize') {
      window.minimize();
      return;
    }
    if (action === 'exit') {
      exitApproved = true;
      stopCliJobs();
      await cancelAllTasksAndWait('app-exit');
      if (isMac) app.quit();
      else window.close();
    }
  });
  ipcMain.handle(IPC.systemShutdown, async () => {
    await logLine('app', 'INFO', 'System shutdown requested after a completed batch task.');
    try {
      await requestSystemShutdown({ isBusy: hasActiveTasks });
    } catch (error) {
      await logLine('app', 'ERROR', `System shutdown request failed: ${String(error)}`);
      throw error;
    }
  });
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 840,
    minHeight: 520,
    show: false,
    frame: isMac,
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 12 } } : {}),
    backgroundColor: '#FFFFFF',
    title: distribution.productName,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  attachWindowDiagnostics(mainWindow);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = MAIN_WINDOW_VITE_DEV_SERVER_URL && url.startsWith(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    if (!allowed) event.preventDefault();
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  mainWindow.on('close', (event) => {
    if (isMac && !exitApproved) { event.preventDefault(); mainWindow?.hide(); return; }
    if (!exitApproved && exitInterruptsWork()) {
      event.preventDefault();
      mainWindow?.webContents.send(IPC.windowCloseRequested);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; setDesktopEditingAnalysis(null); });
  // A reloaded or crashed page holds no draft until it reports one again.
  mainWindow.webContents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) setDesktopEditingAnalysis(null); });
  mainWindow.webContents.on('render-process-gone', () => setDesktopEditingAnalysis(null));
  mainWindow.once('ready-to-show', () => {
    if (launchedByCli) mainWindow?.showInactive();
    else mainWindow?.show();
  });
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) await mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  else await mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
}

/** Running tasks, phone transfers that exit would cut off mid-file, and unfinished CLI jobs. */
function exitInterruptsWork(): boolean {
  return hasActiveTasks() || Boolean(androidTransfer()?.isTransferring()) || cliJobsUnfinished();
}

function startDesktop(): void {
  installRuntimeDiagnostics();
  // One desktop instance per profile: it owns history, devices, tasks and the CLI endpoint.
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    configureTaskSuspensionBlocker(powerSaveBlocker);
    const compatibility = await getPlatformCompatibility();
    await logLine('app', 'INFO', `Platform compatibility gate disabled: ${JSON.stringify(compatibility)}`)
      .catch(() => undefined);
    try {
      if (!isMac) await purgeRemovedModelAssets(managedComponentsRoot());
    } catch (error) {
      await logLine('app', 'WARN', `Removed model asset cleanup could not finish: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        .catch(() => undefined);
    }
    if (isMac) Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]));
    installMediaProtocol();
    registerIpc();
    void startCliHost(distribution.productName);
    await createWindow();
    getUpdater().start(mainWindow);
  });

  app.on('activate', () => {
    if (isMac && mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });

  app.on('before-quit', async (event) => {
    if (getHistoryStore().hasPendingWrites() && !hasActiveTasks()) {
      event.preventDefault();
      await getHistoryStore().flush();
      app.quit();
      return;
    }
    if (hasPreviewMedia() || hasPreviewFrames()) {
      event.preventDefault();
      await Promise.all([disposePreviewMedia(), disposePreviewFrames()]);
      for (const url of previewFrameUrls.values()) unregisterMediaPath(url);
      previewFrameUrls.clear();
      app.quit();
      return;
    }
    if (!exitInterruptsWork()) {
      exitApproved = true;
      if (isMac && (hasBackgroundProcesses() || hasPreemptibleTasks())) { event.preventDefault(); stopCliJobs(); await cancelAllTasksAndWait('app-exit'); app.quit(); return; }
    }
    if (!exitApproved && exitInterruptsWork()) {
      event.preventDefault();
      if (isMac) { mainWindow?.show(); mainWindow?.webContents.send(IPC.windowCloseRequested); return; }
      exitApproved = true;
      stopCliJobs();
      await cancelAllTasksAndWait('app-exit');
      app.quit();
    }
  });

  app.on('will-quit', () => {
    // Unfinished sends stay in the manifest; the next run asks before resuming them.
    void androidTransfer()?.shutdown();
    stopCliHost();
  });

  app.on('window-all-closed', () => {
    void closeNativePreviews();
    clearMediaPaths();
    if (process.platform !== 'darwin') app.quit();
  });
}

if (cliArgv) runCliEntry(cliArgv);
else if (!app.requestSingleInstanceLock()) app.quit();
else startDesktop();
