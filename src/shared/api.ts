import type {
  AnalysisMode,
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
import type { AgentStatus } from './agent';
import type { NativePreviewCommand, NativePreviewEvent, NativePreviewOpen } from './native-preview';
import type {
  AndroidConnectionState,
  AndroidFolderListing,
  AndroidImportJob,
  AndroidSendJob,
  AndroidTransferEvent,
  AndroidVideoSummary,
  AndroidRecentVideos,
  AndroidThumbnail,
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
  | { type: 'analysis-result'; taskId: string; analysisId: string; calibration?: Calibration; data: AnalysisResultV1 }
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
  calibration?: Calibration;
  customEditorDraft?: CustomEditorDraft;
  /** The recorded original on this computer; `video` may be a constant-frame-rate cache. */
  sourcePath?: string;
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
    analysisMode?: AnalysisMode;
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
  /** Shows the recorded original of a history analysis in the file manager; Main resolves the path. */
  revealSource(analysisId: string): Promise<void>;
  /** Writes plain text, such as a displayed file path, to the system clipboard. */
  copyText(text: string): Promise<void>;
  openOutputDirectory(path: string): Promise<void>;
  revealLogs(): Promise<void>;
  /** Where an agent reads its TTcut setup, and whether one has called the `ttcut` command. */
  getAgentStatus(): Promise<AgentStatus>;
  /** Which analysis has its custom edit loaded in this window (null: none), so other writers keep off its draft. */
  reportCustomEditor(analysisId: string | null): void;
  /** Matches with points the user should decide; deciding one lets waiting exports continue. */
  listMatchReviews(): Promise<import('./agent').MatchReviewSummary[]>;
  decideMatchPoint(decision: import('./agent').MatchPointDecision): Promise<{ revision: number }>;
  /** A frame just after the point ends, as a media URL. */
  matchPointFrame(matchId: string, pointId: string): Promise<string>;
  /** Used only by TTcut's hidden scoreboard window: draws scoreboards for an export without the desktop page. */
  serveScoreboardRenders?(render: (request: ScoreboardRenderRequest) => Promise<string[]>): void;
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
  /** Lists recent videos; with `scanId`, each folder also arrives early as a 'recent-batch' event. */
  recentVideos(input: { deviceId: string; storageId: string; scanId?: string }): Promise<AndroidRecentVideos>;
  /** The phone's own thumbnail of a listed video, or null; never reads the video itself. */
  thumbnail(input: { deviceId: string; objectId: string }): Promise<AndroidThumbnail>;
  startImport(input: { deviceId: string; objectIds: string[] }): Promise<AndroidImportJob>;
  cancelImport(jobId: string): Promise<void>;
  retryImport(jobId: string, itemId: string): Promise<void>;
  /** Copies every failed or cancelled item of the job again; copied items are kept. */
  retryFailedImports(jobId: string): Promise<void>;
  acceptImport(jobId: string): Promise<SelectedVideo[]>;
  /** The computer folder new imports are created in. */
  importDestination(): Promise<string>;
  sendJobs(): Promise<AndroidSendJob[]>;
  confirmSend(jobId: string, acceptWarnings: boolean): Promise<void>;
  cancelSend(jobId: string): Promise<void>;
  retrySend(jobId: string, itemId: string): Promise<void>;
  /** Sends a stopped job's failed items again; `includeUnconfirmed` after the user checked the phone. */
  retryFailedSends(jobId: string, includeUnconfirmed: boolean): Promise<void>;
  retargetSend(jobId: string, target: { deviceId: string; storageId: string }): Promise<AndroidSendJob>;
  /** Saves an export task's verified outputs to a phone; progress arrives as 'export-send' and 'send' events. */
  sendExportOutputs(taskId: string, target: { deviceId: string; storageId: string }): Promise<{ status: 'armed' | 'queued'; jobId: string | null }>;
  onEvent(listener: (event: AndroidTransferEvent) => void): () => void;
}

/** Scoreboards to draw, each with the video size it will be laid over; answered with PNG data URLs. */
export type ScoreboardRenderRequest = {
  items: Array<{
    video_width: number;
    video_height: number;
    position: import('./contracts').ScoreboardPosition;
    score: import('./contracts').ScoreboardScore;
  }>;
};
