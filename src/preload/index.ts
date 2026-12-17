import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { TTcutApi, AppEvent } from '../shared/api';
import type { AnalysisMode, AppSettings, CalibrationChoice, ExportRequest } from '../shared/contracts';
import type { AndroidTransferEvent } from '../shared/android-transfer';
import { IPC } from '../shared/ipc';

const api: TTcutApi = {
  platform: process.platform,
  nativePreviewOpen: (input) => ipcRenderer.invoke(IPC.nativePreviewOpen, input),
  nativePreviewCommand: (sessionId, command) => ipcRenderer.invoke(IPC.nativePreviewCommand, sessionId, command),
  nativePreviewClose: (sessionId) => ipcRenderer.invoke(IPC.nativePreviewClose, sessionId),
  onNativePreviewEvent: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, value: import('../shared/native-preview').NativePreviewEvent) => listener(value);
    ipcRenderer.on(IPC.nativePreviewEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.nativePreviewEvent, wrapped);
  },
  preparePreview: (mediaUrl, taskId) => ipcRenderer.invoke(IPC.previewPrepare, mediaUrl, taskId),
  bootstrap: () => ipcRenderer.invoke(IPC.appBootstrap),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke(IPC.settingsSave, settings),
  refreshComponents: () => ipcRenderer.invoke(IPC.componentsRefresh),
  selectVideo: () => ipcRenderer.invoke(IPC.videoSelect),
  selectVideos: () => ipcRenderer.invoke(IPC.videosSelect),
  pathForDroppedFile: (file: File) => webUtils.getPathForFile(file),
  acceptDroppedVideo: (path: string) => ipcRenderer.invoke(IPC.videoAcceptDrop, path),
  probeVideo: (path: string) => ipcRenderer.invoke(IPC.videoProbe, path),
  prepareVideoPreview: (mediaUrl: string) => ipcRenderer.invoke(IPC.videoPreparePreview, mediaUrl),
  extractPreviewFrame: (mediaUrl: string, seconds: number) => ipcRenderer.invoke(IPC.videoPreviewFrame, mediaUrl, seconds),
  startAutoCalibration: (input: { videoPath: string; device: 'auto' | 'directml' | 'cuda' | 'cpu' }) => (
    ipcRenderer.invoke(IPC.calibrationStart, input)
  ),
  startAnalysis: (input: { videoPath: string; calibrationChoice: CalibrationChoice; device: 'auto' | 'directml' | 'cuda' | 'cpu'; historyVisibility: 'visible' | 'deferred'; normalizeVariableFrameRate: boolean; analysisMode?: AnalysisMode }) => (
    ipcRenderer.invoke(IPC.analysisStart, input)
  ),
  startExport: (input: ExportRequest) => ipcRenderer.invoke(IPC.exportStart, input),
  startBatchExport: (input) => ipcRenderer.invoke(IPC.batchExportStart, input),
  listHistory: () => ipcRenderer.invoke(IPC.historyList),
  openHistory: (id: string) => ipcRenderer.invoke(IPC.historyOpen, id),
  saveCustomEditorDraft: (id, draft) => ipcRenderer.invoke(IPC.customEditorDraftSave, id, draft),
  deleteHistory: (id: string) => ipcRenderer.invoke(IPC.historyDelete, id),
  deleteAnalysis: (id: string) => ipcRenderer.invoke(IPC.analysisDelete, id),
  clearHistory: () => ipcRenderer.invoke(IPC.historyClear),
  cancelTask: (taskId: string) => ipcRenderer.invoke(IPC.taskCancel, taskId),
  onTaskEvent: (listener: (event: AppEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, value: AppEvent) => listener(value);
    ipcRenderer.on(IPC.taskEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.taskEvent, wrapped);
  },
  revealOutput: (path: string) => ipcRenderer.invoke(IPC.outputReveal, path),
  revealSource: (analysisId: string) => ipcRenderer.invoke(IPC.sourceReveal, analysisId),
  copyText: (text: string) => ipcRenderer.invoke(IPC.clipboardWriteText, text),
  openOutputDirectory: (path: string) => ipcRenderer.invoke(IPC.outputDirectoryOpen, path),
  revealLogs: () => ipcRenderer.invoke(IPC.logsReveal),
  getAgentStatus: () => ipcRenderer.invoke(IPC.agentStatus),
  reportCustomEditor: (analysisId) => ipcRenderer.send(IPC.customEditorSession, analysisId),
  listMatchReviews: () => ipcRenderer.invoke(IPC.matchReviews),
  decideMatchPoint: (decision) => ipcRenderer.invoke(IPC.matchDecide, decision),
  matchPointFrame: (matchId, pointId) => ipcRenderer.invoke(IPC.matchPointFrame, matchId, pointId),
  serveScoreboardRenders: (render) => {
    ipcRenderer.on(IPC.scoreboardRenderRequest, (_event, id: string, request) => {
      render(request).then(
        (images) => ipcRenderer.send(IPC.scoreboardRenderResult, id, { images }),
        (error: unknown) => ipcRenderer.send(IPC.scoreboardRenderResult, id, { error: error instanceof Error ? error.message : String(error) }),
      );
    });
    ipcRenderer.send(IPC.scoreboardRenderResult, 'ready', null);
  },
  openLicenses: () => ipcRenderer.invoke(IPC.licensesOpen),
  openExternalUrl: (url: string) => ipcRenderer.invoke(IPC.externalOpen, url),
  getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState),
  checkForUpdates: () => ipcRenderer.invoke(IPC.updateCheck),
  downloadUpdate: (version) => ipcRenderer.invoke(IPC.updateDownload, version),
  skipUpdate: (version) => ipcRenderer.invoke(IPC.updateSkip, version),
  restartToUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  onUpdateState: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
    ipcRenderer.on(IPC.updateState, wrapped);
    return () => ipcRenderer.removeListener(IPC.updateState, wrapped);
  },
  minimize: () => ipcRenderer.invoke(IPC.windowMinimize),
  toggleMaximize: () => ipcRenderer.invoke(IPC.windowToggleMaximize),
  close: () => ipcRenderer.invoke(IPC.windowClose),
  confirmClose: (action: 'exit' | 'minimize' | 'cancel') => ipcRenderer.invoke(IPC.windowConfirmClose, action),
  shutdownSystem: () => ipcRenderer.invoke(IPC.systemShutdown),
  onCloseRequested: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(IPC.windowCloseRequested, wrapped);
    return () => ipcRenderer.removeListener(IPC.windowCloseRequested, wrapped);
  },
  android: {
    connect: () => ipcRenderer.invoke(IPC.androidConnect),
    release: () => ipcRenderer.invoke(IPC.androidRelease),
    refresh: () => ipcRenderer.invoke(IPC.androidRefresh),
    listFolder: (input) => ipcRenderer.invoke(IPC.androidListFolder, input),
    recentVideos: (input) => ipcRenderer.invoke(IPC.androidRecentVideos, input),
    thumbnail: (input) => ipcRenderer.invoke(IPC.androidThumbnail, input),
    startImport: (input) => ipcRenderer.invoke(IPC.androidImportStart, input),
    cancelImport: (jobId) => ipcRenderer.invoke(IPC.androidImportCancel, { jobId }),
    retryImport: (jobId, itemId) => ipcRenderer.invoke(IPC.androidImportRetry, { jobId, itemId }),
    retryFailedImports: (jobId) => ipcRenderer.invoke(IPC.androidImportRetryFailed, { jobId }),
    acceptImport: (jobId) => ipcRenderer.invoke(IPC.androidImportAccept, { jobId }),
    importDestination: () => ipcRenderer.invoke(IPC.androidImportDestination),
    sendJobs: () => ipcRenderer.invoke(IPC.androidSendJobs),
    confirmSend: (jobId, acceptWarnings) => ipcRenderer.invoke(IPC.androidSendConfirm, { jobId, acceptWarnings }),
    cancelSend: (jobId) => ipcRenderer.invoke(IPC.androidSendCancel, { jobId }),
    retrySend: (jobId, itemId) => ipcRenderer.invoke(IPC.androidSendRetry, { jobId, itemId }),
    retryFailedSends: (jobId, includeUnconfirmed) => ipcRenderer.invoke(IPC.androidSendRetryFailed, { jobId, includeUnconfirmed }),
    retargetSend: (jobId, target) => ipcRenderer.invoke(IPC.androidSendRetarget, { jobId, ...target }),
    sendExportOutputs: (taskId, target) => ipcRenderer.invoke(IPC.androidExportSend, { taskId, ...target }),
    onEvent: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: AndroidTransferEvent) => listener(value);
      ipcRenderer.on(IPC.androidEvent, wrapped);
      return () => ipcRenderer.removeListener(IPC.androidEvent, wrapped);
    },
  },
};

contextBridge.exposeInMainWorld('ttcut', api);
