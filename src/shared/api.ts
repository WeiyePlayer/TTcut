import type {
  AnalysisResultV1,
  BatchExportRequest,
  BatchExportResult,
  AppSettings,
  Calibration,
  CalibrationChoice,
  CustomEditorDraft,
  TableAnalysis,
  ComponentStatus,
  CutSelectionV1,
  CustomArtifactExportFailures,
  ExportResult,
  ExportTimingInfo,
  ExportRequest,
  HistorySummaryV1,
  PlatformCompatibility,
  TaskProgress,
  VideoMetadata,
  UpdateState,
} from './contracts';
import type { NativePreviewCommand, NativePreviewEvent, NativePreviewOpen } from './native-preview';
import type {
  AndroidConnectionState,
  AndroidFolderListing,
  AndroidImportJob,
  AndroidSendJob,
  AndroidTransferEvent,
  AndroidVideoSummary,
} from './android-transfer';

export type { ExportTimingInfo } from './contracts';

export type SelectedVideo = {
  path: string;
  name: string;
  size: number;
  mediaUrl: string;
};

export type BootstrapData = {
  windowState?: { visible: boolean };
  capabilities?: { managedComponents: boolean; nativeWindow: boolean; shutdown: boolean; automaticUpdates: boolean };
  version: string;
  settings: AppSettings;
  components: ComponentStatus;
  platformCompatibility: PlatformCompatibility;
  logsPath: string;
};

export type AppEvent =
  | { type: 'progress'; data: TaskProgress }
  | { type: 'analysis-result'; taskId: string; analysisId: string; calibration: Calibration; data: AnalysisResultV1 }
  | { type: 'calibration-result'; taskId: string; calibration: Calibration; tableAnalysis: TableAnalysis }
  | { type: 'export-result'; taskId: string; data: ExportResult }
  | { type: 'batch-export-result'; taskId: string; data: BatchExportResult }
  | {
    type: 'error';
    taskId: string;
    code: string;
    message: string;
    logPath?: string;
    recoveredOutputPath?: string;
    timing?: ExportTimingInfo;
    artifacts?: CustomArtifactExportFailures;
  };

export type HistoryOpenResultV1 = {
  analysisId: string;
  video: SelectedVideo;
  analysis: AnalysisResultV1;
  calibration: Calibration;
  customEditorDraft?: CustomEditorDraft;
};

export interface TTcutApi {
  readonly platform?: string;
  nativePreviewOpen?(input: NativePreviewOpen): Promise<void>;
  nativePreviewCommand?(sessionId: string, command: NativePreviewCommand): Promise<void>;
  nativePreviewClose?(sessionId: string): Promise<void>;
  onNativePreviewEvent?(listener: (event: NativePreviewEvent) => void): () => void;
  preparePreview?(mediaUrl: string, taskId: string): Promise<string>;
  bootstrap(): Promise<BootstrapData>;
  saveSettings(settings: AppSettings): Promise<AppSettings>;
  refreshComponents(): Promise<ComponentStatus>;
  selectVideo(): Promise<SelectedVideo | null>;
  selectVideos(): Promise<SelectedVideo[]>;
  pathForDroppedFile(file: File): string;
  acceptDroppedVideo(path: string): Promise<SelectedVideo>;
  probeVideo(path: string): Promise<VideoMetadata>;
  prepareVideoPreview(mediaUrl: string): Promise<string>;
  extractPreviewFrame?(mediaUrl: string, seconds: number): Promise<string>;
  startAutoCalibration(input: {
    videoPath: string;
    device: 'auto' | 'directml' | 'cuda' | 'cpu';
  }): Promise<string>;
  startAnalysis(input: {
    videoPath: string;
    calibrationChoice: CalibrationChoice;
    device: 'auto' | 'directml' | 'cuda' | 'cpu';
    historyVisibility: 'visible' | 'deferred';
    normalizeVariableFrameRate: boolean;
  }): Promise<string>;
  startExport(input: ExportRequest): Promise<string>;
  startBatchExport(input: BatchExportRequest): Promise<string>;
  listHistory(): Promise<HistorySummaryV1[]>;
  openHistory(id: string): Promise<HistoryOpenResultV1>;
  saveCustomEditorDraft(id: string, draft: CustomEditorDraft): Promise<void>;
  deleteHistory(id: string): Promise<void>;
  deleteAnalysis(id: string): Promise<void>;
  clearHistory(): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  onTaskEvent(listener: (event: AppEvent) => void): () => void;
  revealOutput(path: string): Promise<void>;
  openOutputDirectory(path: string): Promise<void>;
  revealLogs(): Promise<void>;
  openLicenses(): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateState>;
  downloadUpdate(version: string): Promise<UpdateState>;
  skipUpdate(version: string): Promise<UpdateState>;
  restartToUpdate(): Promise<void>;
  onUpdateState(listener: (state: UpdateState) => void): () => void;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  confirmClose(action: 'exit' | 'minimize' | 'cancel'): Promise<void>;
  shutdownSystem(): Promise<void>;
  onCloseRequested(listener: () => void): () => void;
  android?: AndroidTransferApi;
}

/** Android USB import and send-back. Ids are opaque handles issued by Main for this connection. */
export interface AndroidTransferApi {
  connect(): Promise<AndroidConnectionState>;
  release(): Promise<void>;
  refresh(): Promise<AndroidConnectionState>;
  listFolder(input: { deviceId: string; storageId: string; folderId: string | null }): Promise<AndroidFolderListing>;
  recentVideos(input: { deviceId: string; storageId: string }): Promise<{ videos: AndroidVideoSummary[]; scanned: string[]; truncated: boolean }>;
  startImport(input: { deviceId: string; objectIds: string[] }): Promise<AndroidImportJob>;
  cancelImport(jobId: string): Promise<void>;
  retryImport(jobId: string, itemId: string): Promise<void>;
  acceptImport(jobId: string): Promise<SelectedVideo[]>;
  sendJobs(): Promise<AndroidSendJob[]>;
  confirmSend(jobId: string, acceptWarnings: boolean): Promise<void>;
  cancelSend(jobId: string): Promise<void>;
  retrySend(jobId: string, itemId: string): Promise<void>;
  retargetSend(jobId: string, target: { deviceId: string; storageId: string }): Promise<AndroidSendJob>;
  /** Saves an export task's verified outputs to a phone; progress arrives as 'export-send' and 'send' events. */
  sendExportOutputs(taskId: string, target: { deviceId: string; storageId: string }): Promise<{ status: 'armed' | 'queued'; jobId: string | null }>;
  onEvent(listener: (event: AndroidTransferEvent) => void): () => void;
}
