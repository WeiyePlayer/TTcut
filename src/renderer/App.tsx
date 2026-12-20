import { SelectionPreview } from './SelectionPreview';
import { Modal } from './Modal';
import { ButtonHint, Icon } from './Icon';
import { ExportVideoPreview } from './ExportVideoPreview';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DURATION_HIGHLIGHT_SECONDS,
  DURATION_HIGHLIGHT_TIER_VALUES,
  isFastRecognitionMethod,
  rallyRecognitionMethod,
  usesDurationHighlights,
  type AnalysisMode,
  type AnalysisResultV1,
  type AppSettings,
  type Calibration,
  type CutGroup,
  type CutSelectionV1,
  type CustomArtifactExportFailures,
  type ExportRequest,
  type ScoreboardPosition,
  type ExportResult,
  type ExportWarning,
  type HistorySummaryV1,
  type DurationHighlightTier,
  type UpdateState,
  type VideoMetadata,
} from '../shared/contracts';
import type { AppEvent, BootstrapData, SelectedVideo } from '../shared/api';
import { DONATION_URL, GITHUB_URL, RELEASES_URL, WEBSITE_URL } from '../shared/urls';
import { formatTimestamp } from '../domain/time';
import { createCutGroups, exportExclusions, usesFastRollTiers } from '../domain/segments';
import { groupHistoryEntries } from '../domain/history-groups';
import { scoreboardDisplayDimensions, scoreboardName } from '../domain/scoreboard';
import { createCustomClipDraft, customExportSegments, resolvedSelectedClipScores, setCustomClipSelected, type CustomRallyClip } from '../domain/custom-clips';
import type { CustomPlaybackMode } from '../domain/custom-playback';
import { normalizeCalibrationPoints, validateCalibration } from '../domain/calibration';
import { isSupportedVideoFileName } from '../domain/video-input';
import { isSupportPromptSuppressed, suppressSupportPromptForThirtyDays } from '../domain/support-prompt';
import { errorCode, interpolate, messages, type Language, type Messages } from './i18n';
import { MultiTaskPage } from './MultiTaskPage';
import { PendingPhoneSends, PhoneImportDialog, PhoneSaveOption, PhoneSendStatus, PhoneTransferProgress, SaveToPhoneButton, phoneSendInProgress, useAndroidTransfer, useTaskPhoneSend } from './AndroidTransfer';
import { OutputLocations } from './OutputLocations';
import { exportStagePercent, phoneStagePercent } from '../domain/phone-send-progress';
import { CalibrationSurface } from './CalibrationSurface';
import { SupportPrompt } from './SupportPrompt';
import { CustomCutPage } from './CustomCutPage';
import { useCustomClipHistory } from './use-custom-clip-history';
import { renderScoreboardImage } from './scoreboard-canvas';
import { GlassRadioGroup } from './GlassRadioGroup';
import { ScoreboardStyleSelector } from './ScoreboardStyleSelector';
import { UpdatePrompt } from './UpdatePrompt';
import { AgentPage } from './AgentPage';
import packageJson from '../../package.json';
import captureGuideImage from './assets/pingpong-table-with-pose-mannequins.png';
import ttcutIcon from './assets/ttcut-icon.png';
import contactAuthorQr from './assets/contact-author-qr.png';

type View = 'auto' | 'history' | 'settings' | 'agent' | 'multi';
type Step = 'select' | 'calibrate' | 'analyzing' | 'empty' | 'mode' | 'preview' | 'custom' | 'cutting' | 'complete' | 'error';
type ScoreboardSetting = ScoreboardPosition & { enabled: boolean };
type CustomOutputs = NonNullable<ExportRequest['outputs']>;
/** The editor state as last loaded or confirmed saved; identical references mean nothing changed. */
type CustomEditorSnapshot = {
  clips: CustomRallyClip[] | null;
  playbackMode: CustomPlaybackMode;
  scoreboard: ScoreboardSetting;
  /** The editor's automatic fit of `scoreboard` into the frame, equally unedited. */
  fittedScoreboard?: ScoreboardSetting;
  outputs: CustomOutputs;
};
const DEFAULT_SCOREBOARD: ScoreboardSetting = { enabled: false, x: 0.78, y: 0.04, scale: 1, left_name: 'A', right_name: 'B' };
/** Short local date and time for history versions; unparseable legacy values are shown as stored. */
function historyTime(value: string, language: Language): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

function historyVersionLabel(entry: HistorySummaryV1, t: Messages, language: Language): string {
  if (entry.has_draft) {
    return entry.draft_saved_at ? interpolate(t.historyDraftSavedAt, { time: historyTime(entry.draft_saved_at, language) }) : t.historyLegacyDraft;
  }
  return interpolate(t.historyAnalyzedAt, { time: historyTime(entry.analyzed_at, language) });
}

/** A source with one version keeps the original wording; versions name their date and draft. */
function deleteHistoryMessage(entry: HistorySummaryV1, entries: HistorySummaryV1[], t: Messages, language: Language): string {
  const versionCount = entry.source_key ? entries.filter((candidate) => candidate.source_key === entry.source_key).length : 1;
  if (versionCount <= 1 && !entry.has_draft) return t.deleteHistoryConfirm;
  const time = historyTime(entry.has_draft && entry.draft_saved_at ? entry.draft_saved_at : entry.analyzed_at, language);
  return interpolate(entry.has_draft ? t.deleteHistoryVersionDraft : t.deleteHistoryVersionAnalysis, { time });
}

const defaultCustomOutputs = (): CustomOutputs => ({ combined_video: true, rally_videos: false, premiere_xml: false });
const sameOutputs = (left: CustomOutputs, right: CustomOutputs) => left.combined_video === right.combined_video
  && left.rally_videos === right.rally_videos && left.premiere_xml === right.premiere_xml;
const sameCustomSnapshot = (left: CustomEditorSnapshot | null, right: CustomEditorSnapshot) => Boolean(left
  && left.clips === right.clips && left.playbackMode === right.playbackMode
  && (left.scoreboard === right.scoreboard || left.fittedScoreboard === right.scoreboard) && left.outputs === right.outputs);
type VideoTaskOwner = 'single' | 'multi' | null;
type PointName = keyof Calibration['points'];

const appVersion = packageJson.version;
const pointOrder: PointName[] = ['top_left', 'top_right', 'bottom_right', 'bottom_left'];

function fileSize(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024).toFixed(1)} KB`;
}

function localizedError(code: string, translations: Messages): string {
  return translations.errors[code as keyof typeof translations.errors] ?? translations.errors.UNKNOWN;
}

function ArtifactFailureReasons({ failures, translations }: {
  failures: Pick<CustomArtifactExportFailures, 'failedRallies' | 'xmlFailure'>;
  translations: Messages;
}) {
  const videoCodes = [...new Set(failures.failedRallies.map((failure) => failure.code))];
  if (!videoCodes.length && !failures.xmlFailure) return null;
  return <div className="artifact-failures" role="status">
    {videoCodes.map((code) => <div key={code}>
      <strong>{translations.exportRallyVideos}</strong><span>{localizedError(code, translations)}</span><code>{code}</code>
    </div>)}
    {failures.xmlFailure && <div>
      <strong>{translations.exportPremiereXml}</strong><span>{localizedError(failures.xmlFailure.code, translations)}</span><code>{failures.xmlFailure.code}</code>
    </div>}
  </div>;
}

function updateErrorMessage(code: string | null, language: Language): string {
  if (code === 'UPDATE_DOWNLOAD_FAILED') {
    return language === 'zh-CN'
      ? '更新下载失败，请检查网络后重新检查更新。'
      : 'Update download failed. Check your network connection, then check for updates again.';
  }
  if (code === 'UPDATE_VERIFICATION_FAILED') {
    return language === 'zh-CN'
      ? '下载的更新无法验证，请从官方发布页手动下载安装。'
      : 'The downloaded update could not be verified. Download it manually from the official release page.';
  }
  return language === 'zh-CN'
    ? '检查更新失败，请检查网络后重试。'
    : 'Update check failed. Check your network connection and try again.';
}

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  const [settings, setSettings] = useState<AppSettings>({
    language: 'zh-CN', calibration_method: 'automatic',
    pre_roll_seconds: 2.5, post_roll_seconds: 2,
    normalize_variable_frame_rate: false, analysis_mode: 'standard',
  });
  const [view, setView] = useState<View>('auto');
  const [previewGroups, setPreviewGroups] = useState<CutGroup[]>([]);
  const [resumeClip, setResumeClip] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('select');
  const [video, setVideo] = useState<SelectedVideo | null>(null);
  const [metadata, setMetadata] = useState<VideoMetadata | null>(null);
  const [points, setPoints] = useState<Partial<Record<PointName, [number, number]>>>({});
  const [analysis, setAnalysis] = useState<AnalysisResultV1 | null>(null);
  const [analysisWarning, setAnalysisWarning] = useState<ExportWarning | null>(null);
  const [analysisId, setAnalysisId] = useState<string | null>(null);
  const [forceManual, setForceManual] = useState(false);
  const [multiVideos, setMultiVideos] = useState<SelectedVideo[]>([]);
  const [updateState, setUpdateState] = useState<UpdateState>({ status: 'idle', version: null, message: null });
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(null);
  const [updateActionPending, setUpdateActionPending] = useState(false);
  const updateActionRef = useRef(false);
  const [mode, setMode] = useState<'all' | 'highlight' | 'custom'>('all');
  const [bounceThreshold, setBounceThreshold] = useState<3 | 5 | 7>(5);
  const [durationTier, setDurationTier] = useState<DurationHighlightTier>('rally');
  const customHistory = useCustomClipHistory();
  const { clips: customDraft, edit: setCustomDraft, load: loadCustomDraft } = customHistory;
  const [customScoreboardDraft, setCustomScoreboard] = useState<ScoreboardSetting>(DEFAULT_SCOREBOARD);
  const customScoreboard = useMemo(() => ({ ...customScoreboardDraft, style: settings.scoreboard_style ?? 'classic' }), [customScoreboardDraft, settings.scoreboard_style]);
  const [customPlaybackMode, setCustomPlaybackMode] = useState<CustomPlaybackMode>('source');
  const [customSaveError, setCustomSaveError] = useState(false);
  const [customSaveVersion, setCustomSaveVersion] = useState(0);
  const [customResetVersion, setCustomResetVersion] = useState(0);
  const customSaveRef = useRef<Promise<void>>(Promise.resolve());
  const customBaselineRef = useRef<CustomEditorSnapshot | null>(null);
  const [customOutputs, setCustomOutputs] = useState<NonNullable<ExportRequest['outputs']>>({
    combined_video: true,
    rally_videos: false,
    premiere_xml: false,
  });
  const [progress, setProgress] = useState({ percent: 0, stage: 'probe' });
  const [activeTask, setActiveTask] = useState<string | null>(null);
  /** The original on this computer: never the constant-frame-rate cache or a preview proxy. */
  const [sourcePath, setSourcePath] = useState<string | null>(null);
  /** The export whose videos are also saved to a phone; its bar covers export then transfer. */
  const [phoneExportTask, setPhoneExportTask] = useState<string | null>(null);
  const phoneExportRef = useRef(false);
  const [exportPhase, setExportPhase] = useState<'computer' | 'phone'>('computer');
  const [lastExportTask, setLastExportTask] = useState<string | null>(null);
  const pendingExportStartRef = useRef<{ terminalTaskIds: Set<string> } | null>(null);
  const [videoTaskOwner, setVideoTaskOwnerState] = useState<VideoTaskOwner>(null);
  const videoTaskOwnerRef = useRef<VideoTaskOwner>(null);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<{ code: string; recoveredOutputPath?: string; artifacts?: CustomArtifactExportFailures } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [supportPromptVisible, setSupportPromptVisible] = useState(false);
  const [closeDialog, setCloseDialog] = useState(false);
  const [phoneImportOpen, setPhoneImportOpen] = useState(false);
  const android = useAndroidTransfer();
  const phoneTransferring = android.sendJobs.some((job) => job.status === 'running' || job.status === 'queued')
    || Object.values(android.importJobs).some((job) => job.status === 'running');
  const [languageTransition, setLanguageTransition] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [videoSelectionPending, setVideoSelectionPending] = useState(false);
  const videoSelectionPendingRef = useRef(false);
  const multiActiveRef = useRef(false);
  const settingsRef = useRef(settings);
  const [historyEntries, setHistoryEntries] = useState<HistorySummaryV1[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyConfirmation, setHistoryConfirmation] = useState<{ kind: 'delete'; entry: HistorySummaryV1 } | { kind: 'clear' } | null>(null);
  const [historyQuery, setHistoryQuery] = useState('');
  const [onlyDrafts, setOnlyDrafts] = useState(false);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [tipsPinned, setTipsPinned] = useState(false);
  const showHistoryFilters = historyEntries.length > 6;
  const historyGroups = useMemo(() => groupHistoryEntries(showHistoryFilters
    ? historyEntries.filter(entry => (!onlyDrafts || entry.has_draft)
      && entry.video_name.toLowerCase().includes(historyQuery.trim().toLowerCase()))
    : historyEntries), [historyEntries, showHistoryFilters, onlyDrafts, historyQuery]);
  const [missingComponents, setMissingComponents] = useState<string[] | null>(null);
  const exportOriginRef = useRef<'mode' | 'custom'>('mode');
  // The mode of the single-video analysis in flight; settings may change meanwhile.
  const runModeRef = useRef<AnalysisMode>('standard');
  const updateVideoTaskOwner = useCallback((owner: VideoTaskOwner) => {
    videoTaskOwnerRef.current = owner;
    setVideoTaskOwnerState(owner);
  }, []);
  const t = messages(settings.language as Language);
  const isMac = window.ttcut.platform === 'darwin';
  const platformSupported = bootstrap?.platformCompatibility.status === 'supported';
  const useManualCalibration = settings.calibration_method === 'manual' || forceManual;
  const platformDetail = !bootstrap
    ? ''
    : isMac
      ? (settings.language === 'en' ? 'Requires macOS 15 or later on Apple Silicon (arm64).' : '需要 macOS 15 或更高版本，以及 Apple Silicon（arm64）芯片。')
      : platformSupported
      ? interpolate(t.platformSupportedDetail, { build: bootstrap.platformCompatibility.build_number ?? '—' })
      : bootstrap.platformCompatibility.reason === 'probe_failed'
        ? t.platformProbeFailedDetail
        : t.platformUnsupportedDetail;
  const showSupportPrompt = useCallback(() => {
    if (!isSupportPromptSuppressed()) setSupportPromptVisible(true);
  }, []);

  useEffect(() => {
    void window.ttcut.bootstrap().then((data) => {
      setBootstrap(data);
      setSettings(data.settings);
      settingsRef.current = data.settings;
      if (data.platformCompatibility.status !== 'supported' || !data.components.analysis.available || !data.components.media.available) {
        setView('settings');
      }
    });
    const removeTask = window.ttcut.onTaskEvent((event: AppEvent) => {
      if (multiActiveRef.current) return;
      if (event.type === 'export-result' || event.type === 'error') {
        pendingExportStartRef.current?.terminalTaskIds.add(event.taskId);
      }
      if (event.type === 'progress') {
        setActiveTask(event.data.taskId);
        setProgress({ percent: event.data.percent, stage: event.data.stage });
      } else if (event.type === 'analysis-result') {
        setActiveTask(null);
        if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
        setAnalysisId(event.analysisId);
        setAnalysis(event.data);
        loadCustomDraft(null);
        setCustomScoreboard(DEFAULT_SCOREBOARD);
        setCustomPlaybackMode('source');
        setCustomOutputs({ combined_video: true, rally_videos: false, premiere_xml: false });
        setAnalysisWarning(event.data.processing?.mode === 'vfr_fallback' && event.data.processing.warning_code
          ? { code: event.data.processing.warning_code, message: event.data.processing.warning_code }
          : null);
        if (event.data.rallies.length > 0 && event.data.processing?.mode === 'normalized_cfr' && event.data.video.path !== video?.path) {
          void Promise.resolve(window.ttcut.acceptDroppedVideo(event.data.video.path)).then((processed) => {
            if (!processed) return;
            setVideo((current) => current ? { ...processed, name: current.name } : processed);
          }).catch(() => undefined);
        }
        if (event.data.processing?.mode === 'vfr_fallback') {
          setToast(settingsRef.current.language === 'zh-CN'
            ? `固定帧率预处理失败，已使用原始可变帧率视频继续分析（${event.data.processing.warning_code ?? 'CFR_FALLBACK'}）。`
            : `CFR preprocessing failed; analysis continued with the original VFR video (${event.data.processing.warning_code ?? 'CFR_FALLBACK'}).`);
        }
        setPoints(event.calibration?.points ?? {});
        setStep(event.data.rallies.length ? 'mode' : 'empty');
      } else if (event.type === 'calibration-result' || event.type === 'batch-export-result') {
        return;
      } else if (event.type === 'export-result') {
        setActiveTask(null);
        if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
        setExportResult(event.data);
        // With a phone save the same bar continues with the transfer; the output page opens once
        // the phone confirmed every video, or as soon as the save needs the user.
        if (phoneExportRef.current) {
          setExportPhase('phone');
          return;
        }
        setStep('complete');
        showSupportPrompt();
      } else {
        if (settingsRef.current.calibration_method === 'automatic'
          && ['AUTO_CALIBRATION_FAILED', 'TABLE_MODEL_RESOURCE_ERROR'].includes(event.code)) {
          setActiveTask(null);
          if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
          setForceManual(true);
          setToast(event.code === 'TABLE_MODEL_RESOURCE_ERROR'
            ? (settingsRef.current.language === 'zh-CN' ? '自动标定模型不可用，请改用手动标定。' : 'The automatic calibration model is unavailable. Please calibrate manually.')
            : (settingsRef.current.language === 'zh-CN' ? '自动标定不可靠，请改用手动标定。' : 'Automatic calibration was unreliable. Please calibrate manually.'));
          setStep('calibrate');
          return;
        }
        if (event.code === 'EXPORT_CANCELLED') {
          setActiveTask(null);
          if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
          setStep(exportOriginRef.current);
          return;
        }
        if (event.code === 'ANALYSIS_CANCELLED') {
          setActiveTask(null);
          if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
          setStep(runModeRef.current === 'fast' ? 'select' : 'calibrate');
          return;
        }
        setActiveTask(null);
        if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
        setError({
          code: event.code,
          ...(event.recoveredOutputPath ? { recoveredOutputPath: event.recoveredOutputPath } : {}),
          ...(event.artifacts ? { artifacts: event.artifacts } : {}),
        });
        setStep('error');
      }
    });
    const removeClose = window.ttcut.onCloseRequested(() => setCloseDialog(true));
    const removeUpdate = window.ttcut.onUpdateState(setUpdateState);
    void window.ttcut.getUpdateState().then(setUpdateState);
    return () => { removeTask(); removeClose(); removeUpdate(); };
  }, [showSupportPrompt, updateVideoTaskOwner]);

  useEffect(() => { settingsRef.current = settings; }, [settings]);
  // While this window holds a custom draft in memory it may autosave it, so the CLI must not write it.
  const editingAnalysisId = analysisId && customDraft !== null ? analysisId : null;
  useEffect(() => { window.ttcut.reportCustomEditor?.(editingAnalysisId); }, [editingAnalysisId]);
  useEffect(() => {
    setCustomSaveError(false);
    if (!analysisId || customDraft === null) return;
    const snapshot: CustomEditorSnapshot = {
      clips: customDraft, playbackMode: customPlaybackMode, scoreboard: customScoreboardDraft, outputs: customOutputs,
    };
    // Loading a draft or opening the editor is not an edit: only persist state
    // that differs from what was loaded or already saved.
    if (sameCustomSnapshot(customBaselineRef.current, snapshot)) return;
    let current = true;
    customSaveRef.current = window.ttcut.saveCustomEditorDraft(analysisId, {
      schema_version: 1, clips: customDraft, playbackMode: customPlaybackMode, scoreboard: customScoreboard, outputs: customOutputs,
    }).then(() => { customBaselineRef.current = snapshot; }, () => { if (current) setCustomSaveError(true); });
    return () => { current = false; };
  }, [analysisId, customDraft, customPlaybackMode, customScoreboard, customScoreboardDraft, customOutputs, customSaveVersion]);
  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 3_000);
    return () => window.clearTimeout(timeout);
  }, [toast]);
  const updatePromptKey = `${updateState.status}:${updateState.version}`;
  const updatePromptVisible = Boolean(bootstrap && updateState.version
    && (updateState.status === 'available' || updateState.status === 'downloaded') && dismissedUpdate !== updatePromptKey);
  const runUpdateAction = async (action: 'check' | 'download' | 'skip' | 'restart') => {
    if (updateActionRef.current) return;
    updateActionRef.current = true;
    setUpdateActionPending(true);
    try {
      if (action === 'restart') {
        await window.ttcut.restartToUpdate();
      } else if (action === 'check') {
        setDismissedUpdate(null);
        setUpdateState(await window.ttcut.checkForUpdates());
      } else if (updateState.version) {
        setUpdateState(await (action === 'download'
          ? window.ttcut.downloadUpdate(updateState.version)
          : window.ttcut.skipUpdate(updateState.version)));
      }
    } catch {
      setToast(settings.language === 'zh-CN' ? '更新操作失败，请重试。' : 'The update action failed. Please try again.');
    } finally {
      updateActionRef.current = false;
      setUpdateActionPending(false);
    }
  };

  const reset = useCallback(() => {
    setStep('select'); setVideo(null); setMetadata(null); setPoints({}); setAnalysis(null); setAnalysisId(null); setForceManual(false);
    setAnalysisWarning(null);
    setCustomPlaybackMode('source');
    setMode('all'); setBounceThreshold(5); setDurationTier('rally'); loadCustomDraft(null); setCustomScoreboard(DEFAULT_SCOREBOARD); setCustomOutputs({ combined_video: true, rally_videos: false, premiere_xml: false }); setProgress({ percent: 0, stage: 'probe' });
    setActiveTask(null); setExportResult(null); setError(null); setSourcePath(null);
    phoneExportRef.current = false; setPhoneExportTask(null); setExportPhase('computer'); setLastExportTask(null);
    if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
  }, [updateVideoTaskOwner]);

  /**
   * `analyze` starts automatic calibration and analysis right away (videos imported from a phone);
   * manual calibration keeps the usual calibration page. It uses the video and metadata of this
   * call, never state left from a previous video.
   */
  const acceptVideo = async (selected: SelectedVideo | null, options: { analyze?: boolean } = {}) => {
    if (!selected) return;
    try {
      const info = await window.ttcut.probeVideo(selected.path);
      const fast = settingsRef.current.analysis_mode === 'fast';
      setVideo(selected); setMetadata(info); setSourcePath(selected.path); setPoints({}); setAnalysis(null); setAnalysisId(null); setAnalysisWarning(null); setForceManual(false); setError(null); setView('auto');
      runModeRef.current = fast ? 'fast' : 'standard';
      // Fast mode has no table step: analysis starts as soon as the video is probed.
      if (fast) await startAnalysis({ video: selected, metadata: info, mode: 'fast' });
      else {
        setStep('calibrate');
        if (options.analyze && settingsRef.current.calibration_method === 'automatic') await startAnalysis({ video: selected, metadata: info });
      }
    } catch (caught) {
      setError({ code: errorCode(caught) }); setStep('error');
    }
  };

  const acceptVideos = async (selected: SelectedVideo[], options: { analyze?: boolean } = {}) => {
    if (!selected.length) return;
    if (selected.length === 1) {
      await acceptVideo(selected[0] ?? null, options);
      return;
    }
    multiActiveRef.current = true;
    updateVideoTaskOwner('multi');
    setMultiVideos(selected);
    setView('multi');
  };
  const loadSelectedVideos = async (load: () => Promise<SelectedVideo[]>, options: { analyze?: boolean } = {}) => {
    if (videoSelectionPendingRef.current) return;
    videoSelectionPendingRef.current = true;
    setVideoSelectionPending(true);
    try {
      await acceptVideos(await load(), options);
    } catch (caught) {
      setError({ code: errorCode(caught) });
      setStep('error');
    } finally {
      videoSelectionPendingRef.current = false;
      setVideoSelectionPending(false);
    }
  };
  const choose = async () => loadSelectedVideos(() => window.ttcut.selectVideos());
  const allPoints = metadata && pointOrder.every((name) => points[name]);
  const calibrationValue: Calibration | null = metadata && allPoints ? {
    video_width: metadata.width,
    video_height: metadata.height,
    points: normalizeCalibrationPoints(pointOrder.map((name) => points[name]!)),
  } : null;
  const calibrationIssue = calibrationValue ? validateCalibration(calibrationValue) : null;
  const analysisUsesContinuousVisibility = analysis ? usesDurationHighlights(rallyRecognitionMethod(analysis)) : false;
  const analysisIsFast = analysis ? isFastRecognitionMethod(rallyRecognitionMethod(analysis)) : runModeRef.current === 'fast';
  const highlights = analysis?.rallies.filter((rally) => (
    analysisUsesContinuousVisibility
      ? rally.end_time_seconds - rally.start_time_seconds > DURATION_HIGHLIGHT_SECONDS[durationTier]
      : 'bounce_count' in rally && typeof rally.bounce_count === 'number' && rally.bounce_count > bounceThreshold
  )) ?? [];
  const selectedCount = mode === 'all'
    ? analysis?.rallies.length ?? 0
    : mode === 'highlight'
      ? highlights.length
      : customDraft?.filter((clip) => clip.selected).length ?? 0;

  const openCustomEditor = () => {
    if (!analysis) return;
    setMode('custom');
    if (customDraft === null) resetCustomEditor(false);
    setStep('custom');
  };

  // Fitting an unedited scoreboard to the frame keeps the state unedited; after
  // a real edit the fitted value is simply part of the next save. The original
  // stays accepted too: the parent's save effect may still see it this commit.
  const normalizeCustomScoreboard = useCallback((value: ScoreboardSetting) => {
    const baseline = customBaselineRef.current;
    if (baseline && (baseline.scoreboard === customScoreboardDraft || baseline.fittedScoreboard === customScoreboardDraft)) {
      customBaselineRef.current = { ...baseline, fittedScoreboard: value };
    }
    setCustomScoreboard(value);
  }, [customScoreboardDraft]);

  /** Applies editor state without treating it as an edit; nothing is saved until it changes. */
  const loadCustomEditorState = (snapshot: CustomEditorSnapshot) => {
    customBaselineRef.current = snapshot;
    loadCustomDraft(snapshot.clips);
    setCustomPlaybackMode(snapshot.playbackMode);
    setCustomScoreboard(snapshot.scoreboard);
    setCustomOutputs(snapshot.outputs);
  };

  /** `persist` marks an explicit user reset; the editor's first draft is only a baseline. */
  const resetCustomEditor = (persist: boolean) => {
    if (!analysis) return;
    const snapshot: CustomEditorSnapshot = {
      clips: createCustomClipDraft(
        analysis.rallies,
        settings.pre_roll_seconds,
        settings.post_roll_seconds,
        analysis.video.duration_seconds,
        analysis.video.fps,
        rallyRecognitionMethod(analysis),
        exportExclusions(analysis),
        usesFastRollTiers(analysis),
      ),
      playbackMode: 'source',
      scoreboard: DEFAULT_SCOREBOARD,
      outputs: defaultCustomOutputs(),
    };
    if (persist) {
      loadCustomDraft(snapshot.clips);
      setCustomPlaybackMode(snapshot.playbackMode);
      setCustomScoreboard(snapshot.scoreboard);
      setCustomOutputs(snapshot.outputs);
    } else {
      loadCustomEditorState(snapshot);
    }
    setCustomResetVersion((value) => value + 1);
  };


  /**
   * `prepared` is a video just accepted, before its state settles: it runs
   * automatic calibration, or fast mode when `mode` is 'fast'.
   */
  const startAnalysis = async (prepared?: { video: SelectedVideo; metadata: VideoMetadata; mode?: 'fast' }) => {
    const fast = prepared?.mode === 'fast';
    const targetVideo = prepared?.video ?? video;
    const targetMetadata = prepared?.metadata ?? metadata;
    const manual = prepared ? false : useManualCalibration;
    if (!platformSupported || !bootstrap?.components.analysis.available) {
      if (fast) setStep('select');
      return;
    }
    if (!targetVideo || !targetMetadata || (manual && (!calibrationValue || calibrationIssue))) return;
    if (videoTaskOwnerRef.current) return;
    runModeRef.current = fast ? 'fast' : 'standard';
    updateVideoTaskOwner('single');
    setStep('analyzing'); setProgress({ percent: 0, stage: 'load_model' });
    try {
      setActiveTask(await window.ttcut.startAnalysis({
        videoPath: targetVideo.path,
        calibrationChoice: fast
          ? { method: 'none' }
          : manual ? { method: 'manual', calibration: calibrationValue! } : { method: 'automatic' },
        device: 'auto',
        historyVisibility: 'visible',
        normalizeVariableFrameRate: settingsRef.current.normalize_variable_frame_rate,
        analysisMode: fast ? 'fast' : 'standard',
      }));
    } catch (caught) {
      if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
      setError({ code: errorCode(caught) }); setStep('error');
    }
  };

  const recalibrate = () => {
    setAnalysis(null);
    setAnalysisId(null);
    setAnalysisWarning(null);
    setForceManual(true);
    setStep('calibrate');
  };

  const modeSelection = (): CutSelectionV1 => {
    const rolls = { pre_roll_seconds: settings.pre_roll_seconds, post_roll_seconds: settings.post_roll_seconds };
    if (mode !== 'highlight') return { mode: 'all', ...rolls };
    return analysisUsesContinuousVisibility
      ? { mode, criterion: { kind: 'duration_tier', tier: durationTier }, ...rolls }
      : { mode, criterion: { kind: 'bounce_count', threshold: bounceThreshold }, ...rolls };
  };

  const startCutting = async (preparedSelection?: CutSelectionV1, outputs?: ExportRequest['outputs']) => {
    const mediaRequired = (outputs?.combined_video ?? true) || outputs?.rally_videos === true;
    if (!analysis || !analysisId || !platformSupported || (mediaRequired && !outputs?.premiere_xml && !bootstrap?.components.media.available)) return;
    if (!preparedSelection && selectedCount === 0) return;
    if (!preparedSelection && mode === 'custom') return;
    const selection = preparedSelection ?? modeSelection();
    if (selection.mode === 'custom' && selection.segments.length === 0) return;
    exportOriginRef.current = selection.mode === 'custom' ? 'custom' : 'mode';
    // Only videos go to the phone: an XML-only export keeps its usual progress.
    const sendsVideoToPhone = android.available && android.saveChoice.enabled && ((outputs?.combined_video ?? true) || outputs?.rally_videos === true);
    phoneExportRef.current = sendsVideoToPhone;
    setPhoneExportTask(null);
    setExportPhase('computer');
    updateVideoTaskOwner('single');
    setStep('cutting'); setProgress({ percent: 0, stage: 'preparing' });
    try {
      const exportSnapshot: CustomEditorSnapshot = {
        clips: customDraft, playbackMode: customPlaybackMode, scoreboard: customScoreboardDraft,
        outputs: outputs && !sameOutputs(outputs, customOutputs) ? outputs : customOutputs,
      };
      if (selection.mode === 'custom' && customDraft && !sameCustomSnapshot(customBaselineRef.current, exportSnapshot)) {
        customSaveRef.current = window.ttcut.saveCustomEditorDraft(analysisId, {
          schema_version: 1, clips: customDraft, playbackMode: customPlaybackMode, scoreboard: customScoreboard, outputs: exportSnapshot.outputs,
        }).then(() => { customBaselineRef.current = exportSnapshot; setCustomSaveError(false); }, () => setCustomSaveError(true));
        // The current ranges are part of the export request even when draft
        // persistence fails; Main separately validates their source for export.
        await customSaveRef.current;
      }
      let scoreboardRequest: ExportRequest['scoreboard'];
      if (mediaRequired && selection.mode === 'custom' && customScoreboard.enabled && customDraft) {
        const scores = resolvedSelectedClipScores(customDraft);
        scoreboardRequest = {
          x: customScoreboard.x,
          y: customScoreboard.y,
          scale: customScoreboard.scale,
          style: customScoreboard.style,
          left_name: customScoreboard.left_name,
          right_name: customScoreboard.right_name,
          scores: customDraft.filter((clip) => clip.selected).map((clip) => ({
            clip_id: clip.clipId, ...scores.get(clip.clipId)!,
          })),
        };
        try {
          if (document.fonts) {
            const names = `${scoreboardName(customScoreboard.left_name, 'A')}${scoreboardName(customScoreboard.right_name, 'B')}0123456789`;
            await document.fonts.load('800 24px "Noto Sans SC Variable"', names);
          }
          const display = scoreboardDisplayDimensions(analysis.video);
          scoreboardRequest.scores = scoreboardRequest.scores.map((score) => ({
            ...score, image_data: renderScoreboardImage(display.width, display.height, customScoreboard, score),
          }));
        } catch {
          if (!outputs?.premiere_xml) throw new Error('SCOREBOARD_RENDER_FAILED');
          // Keep both requested artifacts: Main can write XML independently and
          // report the video preparation failure without dropping its overlay.
          scoreboardRequest.scores = scoreboardRequest.scores.map((score) => ({ ...score, image_error: 'SCOREBOARD_RENDER_FAILED' }));
        }
      }
      const pending = { terminalTaskIds: new Set<string>() };
      pendingExportStartRef.current = pending;
      const taskId = await window.ttcut.startExport({
        analysis_id: analysisId,
        selection,
        destination: 'source',
        ...(scoreboardRequest ? { scoreboard: scoreboardRequest } : {}),
        ...(outputs ? { outputs } : {}),
      });
      if (!pending.terminalTaskIds.has(taskId)) setActiveTask(taskId);
      if (pendingExportStartRef.current === pending) pendingExportStartRef.current = null;
      setLastExportTask(taskId);
      if (sendsVideoToPhone) {
        setPhoneExportTask(taskId);
        void android.sendExport(taskId);
      }
    } catch (caught) {
      phoneExportRef.current = false;
      pendingExportStartRef.current = null;
      if (videoTaskOwnerRef.current === 'single') updateVideoTaskOwner(null);
      setError({ code: errorCode(caught) }); setStep('error');
    }
  };

  const changeLanguage = async (language: Language) => {
    if (language === settings.language) return;
    setLanguageTransition(true);
    await new Promise((resolve) => setTimeout(resolve, 160));
    const next = await window.ttcut.saveSettings({ ...settings, language });
    setSettings(next);
    settingsRef.current = next;
    document.documentElement.lang = language;
    await new Promise((resolve) => setTimeout(resolve, 160));
    setLanguageTransition(false);
  };

  /**
   * One Mac switch drives both hardware decoding (analysis) and encoding (export). Legacy settings
   * with only one of them on show neither choice until the user picks; a failed save restores
   * what was shown. Tasks read the setting when they start, so a change applies to the next one.
   */
  const hardwareAcceleration = settings.mac_hardware_decode === true && settings.mac_hardware_encode === true
    ? true
    : (settings.mac_hardware_decode === true) !== (settings.mac_hardware_encode === true) ? null : false;
  const [hardwareSaveFailed, setHardwareSaveFailed] = useState(false);
  const saveHardwareAcceleration = async (enabled: boolean) => {
    const previous = settingsRef.current;
    setHardwareSaveFailed(false);
    try {
      await saveRolls({ mac_hardware_decode: enabled, mac_hardware_encode: enabled });
    } catch {
      setSettings(previous);
      settingsRef.current = previous;
      setHardwareSaveFailed(true);
    }
  };

  const saveRolls = async (partial: Partial<AppSettings>) => {
    const next = { ...settings, ...partial };
    setSettings(next);
    settingsRef.current = next;
    const saved = await window.ttcut.saveSettings(next);
    setSettings(saved);
    settingsRef.current = saved;
  };

  const loadHistory = async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      setHistoryEntries(await window.ttcut.listHistory());
    } catch (caught) {
      setHistoryError(errorCode(caught));
    } finally {
      setHistoryLoading(false);
    }
  };

  const showHistory = () => {
    setExpandedGroup(null);
    setHistoryQuery('');
    setOnlyDrafts(false);
    setView('history');
    void loadHistory();
  };

  const openHistory = async (id: string, editDraft = false) => {
    if (videoTaskOwnerRef.current) return;
    try {
      await customSaveRef.current;
      const opened = await window.ttcut.openHistory(id);
      if (videoTaskOwnerRef.current) return;
      if (multiActiveRef.current) discardMulti();
      setVideo(opened.video);
      setSourcePath(opened.sourcePath ?? null);
      phoneExportRef.current = false; setPhoneExportTask(null); setLastExportTask(null);
      setMetadata(opened.analysis.video);
      setAnalysis(opened.analysis);
      setAnalysisWarning(opened.analysis.processing?.mode === 'vfr_fallback' && opened.analysis.processing.warning_code
        ? { code: opened.analysis.processing.warning_code, message: opened.analysis.processing.warning_code }
        : null);
      setAnalysisId(opened.analysisId);
      setPoints(opened.calibration?.points ?? {});
      runModeRef.current = isFastRecognitionMethod(rallyRecognitionMethod(opened.analysis)) ? 'fast' : 'standard';
      const draft = opened.customEditorDraft;
      const resume = editDraft && !!draft;
      setMode(resume ? 'custom' : 'all');
      setBounceThreshold(5);
      setDurationTier('rally');
      loadCustomEditorState({
        clips: draft?.clips ?? null,
        playbackMode: draft?.playbackMode ?? 'source',
        scoreboard: draft?.scoreboard ?? DEFAULT_SCOREBOARD,
        outputs: draft?.outputs ?? defaultCustomOutputs(),
      });
      setExportResult(null);
      setError(null);
      setStep(resume ? 'custom' : 'mode');
      setView('auto');
    } catch (caught) {
      const code = errorCode(caught);
      await loadHistory();
      setHistoryError(code);
    }
  };

  const confirmHistoryAction = async () => {
    const confirmation = historyConfirmation;
    if (!confirmation || videoTaskOwnerRef.current) return;
    setHistoryConfirmation(null);
    setHistoryError(null);
    try {
      if (confirmation.kind === 'clear') await window.ttcut.clearHistory();
      else await window.ttcut.deleteHistory(confirmation.entry.id);
      await loadHistory();
    } catch (caught) {
      setHistoryError(errorCode(caught));
    }
  };

  const refreshComponents = async () => {
    const components = await window.ttcut.refreshComponents();
    setBootstrap((current) => current ? { ...current, components } : current);
    const missing = [
      ...(!components.analysis.available ? [t.analysisComponent] : []),
      ...(!components.media.available ? [t.mediaComponent] : []),
    ];
    setMissingComponents(missing.length > 0 ? missing : null);
  };

  const phoneSend = useTaskPhoneSend(phoneExportTask);
  const phoneExportPlanned = step === 'cutting' && phoneExportRef.current;
  /** After the computer export, the same page shows the transfer until the phone confirmed it. */
  const phoneStageVisible = step === 'cutting' && exportPhase === 'phone';
  const phoneStagePercentValue = phoneSend.job ? phoneStagePercent(phoneSend.job.items) : null;
  const stagePercent = phoneExportPlanned && exportPhase === 'computer' ? exportStagePercent(progress.percent) : progress.percent;
  useEffect(() => {
    if (!phoneStageVisible || !exportResult) return;
    if (phoneSendInProgress(phoneSend.outcome)) return;
    setStep('complete');
    showSupportPrompt();
  }, [phoneStageVisible, exportResult, phoneSend.outcome, showSupportPrompt]);

  const tableRecognitionStage = progress.stage === 'table_sampling'
    || progress.stage === 'table_model'
    || progress.stage === 'table_inference';
  const stageText = tableRecognitionStage
    ? (settings.language === 'zh-CN' ? '正在识别球桌' : 'Recognizing table')
    : t.stages[progress.stage as keyof typeof t.stages] ?? progress.stage;
  const canReturnToSelection = (view === 'multi' && videoTaskOwner !== 'multi') || (
    view === 'auto'
      && step !== 'select'
      && step !== 'analyzing'
      && step !== 'cutting'
      && Boolean(video)
      && !activeTask
  );
  const failedClip = exportResult?.kind === 'custom-artifacts' && customDraft
    ? customDraft.find(clip => exportResult.failedRallies.some(failure =>
      failure.clipId ? failure.clipId === clip.clipId
        : failure.rallyIndex === clip.rallyIndex && (!failure.rallyId || failure.rallyId === clip.sourceRallyId)))
    : undefined;
  const customWorkspace = view === 'auto' && step === 'custom';
  const discardMulti = () => {
    multiActiveRef.current = false;
    setMultiVideos([]);
    if (videoTaskOwnerRef.current === 'multi') updateVideoTaskOwner(null);
  };
  const handleMultiTaskStateChange = (active: boolean) => {
    if (active && videoTaskOwnerRef.current !== 'multi') updateVideoTaskOwner('multi');
    if (!active && videoTaskOwnerRef.current === 'multi') updateVideoTaskOwner(null);
  };
  const requestView = (target: Exclude<View, 'multi'>) => {
    if (target === 'history') {
      showHistory();
      return;
    }
    if (target === 'settings' || target === 'agent') {
      setView(target);
      return;
    }
    setView(multiVideos.length > 0 ? 'multi' : 'auto');
  };
  const newCut = () => {
    if (videoTaskOwnerRef.current) return;
    if (multiVideos.length > 0) discardMulti();
    reset();
    setView('auto');
  };
  const backLabel = customWorkspace || step === 'preview' ? t.toModes : t.toSelect;
  const returnToSelection = () => {
    if (view === 'auto' && step === 'preview') {
      setStep('mode');
      return;
    }
    if (view === 'auto' && step === 'custom') {
      setMode('all');
      setStep('mode');
      return;
    }
    newCut();
  };

  useEffect(() => {
    if (!canReturnToSelection) return;
    const goBack = (event: KeyboardEvent) => {
      const shortcut = isMac ? event.metaKey && event.key === '[' : event.altKey && event.key === 'ArrowLeft';
      if (!shortcut || event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.shiftKey
        || document.querySelector('dialog[open], [aria-modal="true"]')
        || (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, select, textarea')))) return;
      event.preventDefault();
      returnToSelection();
    };
    window.addEventListener('keydown', goBack);
    return () => window.removeEventListener('keydown', goBack);
  });

  return (
    <div className={`app-shell ${isMac ? 'macos-shell' : ''} ${languageTransition ? 'language-changing' : ''} ${customWorkspace ? 'custom-workspace-shell' : ''}`}>
      <header className="titlebar" onDoubleClick={() => void window.ttcut.toggleMaximize()}>
        {canReturnToSelection && (
          <button
            type="button"
            className="workflow-back" aria-keyshortcuts={isMac ? 'Meta+[' : 'Alt+ArrowLeft'}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={returnToSelection}
          >
            <Icon name="back" size={16} />{backLabel}
            <ButtonHint label={t.back} keys={isMac ? '⌘[' : 'Alt+←'} />
          </button>
        )}
        <div className="titlebar-spacer" />
        {customWorkspace && <button type="button" className="new-cut" onDoubleClick={event => event.stopPropagation()} onClick={newCut}><Icon name="add" size={16} />{t.newCut}</button>}
        {!isMac && <div className="window-controls" onDoubleClick={(event) => event.stopPropagation()}>
          <button type="button" aria-label="Minimize" onClick={() => void window.ttcut.minimize()}><Icon name="minimize" size={16} /></button>
          <button type="button" aria-label="Maximize or restore" onClick={() => void window.ttcut.toggleMaximize()}><Icon name="maximize" size={16} /></button>
          <button type="button" className="close-control" aria-label="Close" onClick={() => void window.ttcut.close()}><Icon name="close" size={16} /></button>
        </div>}
      </header>
      <aside className="sidebar">
        <div className="brand"><img className="brand-icon" src={ttcutIcon} alt="" /><span>TTcut</span></div>
        <nav aria-label="Primary navigation">
          <button aria-label={t.autoCut} title={t.autoCut} className={view === 'auto' || view === 'multi' ? 'active' : ''} onClick={() => requestView('auto')}><Icon className="sidebar-icon" size={22} name="scissors" /><span className="sidebar-label">{t.autoCut}</span>{videoTaskOwner && view !== 'auto' && view !== 'multi' && <small className="nav-progress">{videoTaskOwner === 'single' && !phoneStageVisible ? `${Math.round(stagePercent)}%` : '…'}</small>}</button>
          <button aria-label={t.history} title={t.history} className={view === 'history' ? 'active' : ''} onClick={() => requestView('history')}><Icon className="sidebar-icon" size={22} name="history" /><span className="sidebar-label">{t.history}</span></button>
          <button aria-label={t.agentNav} title={t.agentNav} className={view === 'agent' ? 'active' : ''} onClick={() => requestView('agent')}><Icon className="sidebar-icon" size={22} name="agent" /><span className="sidebar-label">{t.agentNav}</span></button>
        </nav>
        <button aria-label={t.settings} title={t.settings} className={`settings-link ${view === 'settings' ? 'active' : ''}`} onClick={() => requestView('settings')}><Icon className="sidebar-icon" size={22} name="settings" /><span className="sidebar-label">{t.settings}</span></button>
      </aside>

      <main className="main-content">
        {multiVideos.length > 0 && (
          <div hidden={view !== 'multi'}>
            <MultiTaskPage
              initialVideos={multiVideos}
              preRoll={settings.pre_roll_seconds}
              postRoll={settings.post_roll_seconds}
              analysisMode={settings.analysis_mode}
              normalizeVariableFrameRate={settings.normalize_variable_frame_rate}
              language={settings.language}
              onTaskStateChange={handleMultiTaskStateChange}
              onOpenAnalysis={(id) => { discardMulti(); void openHistory(id); }}
              onCompletableTasksFinished={showSupportPrompt}
            />
          </div>
        )}
        {view !== 'multi' && (view === 'agent' ? (
          <AgentPage language={settings.language} translations={t} />
        ) : view === 'settings' ? (
          <section className="page settings-page">
            <div className="page-heading settings-heading"><h1>{t.settings}</h1>
                  <button className="secondary" disabled={updateActionPending || updateState.status === 'checking' || updateState.status === 'downloading'} onClick={() => updateState.status === 'available' ? setDismissedUpdate(null) : void runUpdateAction(updateState.status === 'downloaded' ? 'restart' : 'check')}>{updateState.status === 'checking' ? (settings.language === 'zh-CN' ? '正在检查…' : 'Checking…') : updateState.status === 'downloading' ? (settings.language === 'zh-CN' ? '正在下载…' : 'Downloading…') : updateState.status === 'downloaded' ? (settings.language === 'zh-CN' ? '立即重启' : 'Restart now') : updateState.status === 'available' ? (settings.language === 'zh-CN' ? '查看更新' : 'View update') : (settings.language === 'zh-CN' ? '检查更新' : 'Check updates')}</button>
                  {updateState.status === 'error' && updateState.message === 'UPDATE_VERIFICATION_FAILED' && (
                    <button className="secondary" onClick={() => void window.ttcut.openExternalUrl(RELEASES_URL)}>
                      {settings.language === 'zh-CN' ? '手动下载更新' : 'Download update manually'}
                    </button>
                  )}
              </div>
                {updateState.status !== 'idle' && <p className="update-detail">{updateState.status === 'up-to-date' ? (settings.language === 'zh-CN' ? '当前已是最新稳定版。' : 'You are using the latest stable version.') : updateState.status === 'available' ? (settings.language === 'zh-CN' ? `发现新版本 ${updateState.version}，可选择更新或跳过此版本。` : `Version ${updateState.version} is available. You can update or skip this version.`) : updateState.status === 'skipped' ? (settings.language === 'zh-CN' ? `已跳过版本 ${updateState.version}，手动检查更新可重新选择。` : `Version ${updateState.version} was skipped. Check for updates to choose again.`) : updateState.status === 'downloading' ? (settings.language === 'zh-CN' ? `正在下载 ${updateState.version}，完成后可选择重启安装。` : `Downloading ${updateState.version}. You can choose to restart when it is ready.`) : updateState.status === 'downloaded' ? (settings.language === 'zh-CN' ? `版本 ${updateState.version} 已下载，点击“立即重启”安装。` : `Version ${updateState.version} is ready. Click Restart now to install.`) : updateState.status === 'error' ? updateErrorMessage(updateState.message, settings.language) : updateState.status === 'unsupported' ? (settings.language === 'zh-CN' ? (isMac ? '本测试版暂不提供自动更新。' : '开发环境或当前平台不支持自动更新。') : (isMac ? 'Automatic updates are unavailable in this test build.' : 'Automatic updates are unavailable in this environment.')) : ''}</p>}
            <div className="settings-grid">
              <article className="card about-card">
                <div className="about-brand"><img src={ttcutIcon} alt="" /><div><h2>TTcut</h2><p>{settings.language === 'zh-CN' ? `当前版本 ${bootstrap?.version ?? ''}` : `Version ${bootstrap?.version ?? ''}`}</p></div></div>
                <div className="about-actions">
                  <button className="secondary" onClick={() => void window.ttcut.openExternalUrl(WEBSITE_URL)}>{settings.language === 'zh-CN' ? '官方网站' : 'Website'}</button>
                  <button className="secondary" onClick={() => void window.ttcut.openExternalUrl(GITHUB_URL)}>GitHub</button>
                  <div className="contact-author">
                    <button className="secondary contact-author-button" type="button" aria-describedby="contact-author-qr">{settings.language === 'zh-CN' ? '联系作者' : 'Contact author'}</button>
                    <div className="contact-author-qr" id="contact-author-qr" role="tooltip">
                      <img src={contactAuthorQr} alt={settings.language === 'zh-CN' ? '联系作者微信二维码' : 'WeChat QR code for contacting the author'} />
                      <span>{settings.language === 'zh-CN' ? '微信扫码联系作者' : 'Scan with WeChat to contact the author'}</span>
                    </div>
                  </div>
                  <button className="secondary donate-button" onClick={() => void window.ttcut.openExternalUrl(DONATION_URL)}>{settings.language === 'zh-CN' ? '打赏作者' : 'Support author'}</button>
                </div>

              </article>
              <article className="card setting-card">
                <div><h2>{t.language}</h2></div>
                <GlassRadioGroup
                  ariaLabel={t.language}
                  className="compact"
                  idPrefix="settings-language"
                  name="settings-language"
                  onChange={(language) => void changeLanguage(language)}
                  options={[{ value: 'zh-CN', label: t.chinese }, { value: 'en', label: t.english }] as const}
                  value={settings.language as Language}
                />
              </article>
              <article className="card setting-card">
                <div><h2>{t.analysisMode}</h2></div>
                <GlassRadioGroup
                  ariaLabel={t.analysisMode}
                  className="compact"
                  idPrefix="settings-analysis-mode"
                  name="settings-analysis-mode"
                  onChange={(analysis_mode) => void saveRolls({ analysis_mode })}
                  options={[
                    { value: 'standard', label: t.analysisModeStandard },
                    { value: 'fast', label: t.analysisModeFast },
                  ] as const}
                  value={settings.analysis_mode}
                />
              </article>
              <article className="card timing-settings-card">
                <section className="timing-setting">
                  <div><h2>{t.preRoll}</h2><p>{t.preRollSettingDetail}</p></div>
                  <GlassRadioGroup
                    ariaLabel={t.preRoll}
                    className="timing-toggle"
                    idPrefix="settings-pre-roll"
                    name="settings-pre-roll"
                    onChange={(pre_roll_seconds) => void saveRolls({ pre_roll_seconds })}
                    options={([1.5, 2.5, 5] as const).map((value, index) => ({ value, label: [t.short, t.medium, t.long][index] }))}
                    value={settings.pre_roll_seconds}
                  />
                </section>
                <section className="timing-setting">
                  <div><h2>{t.postRoll}</h2><p>{t.postRollSettingDetail}</p></div>
                  <GlassRadioGroup
                    ariaLabel={t.postRoll}
                    className="timing-toggle"
                    idPrefix="settings-post-roll"
                    name="settings-post-roll"
                    onChange={(post_roll_seconds) => void saveRolls({ post_roll_seconds })}
                    options={([0.5, 1, 2, 4] as const).map((value, index) => ({ value, label: [t.veryShort, t.short, t.medium, t.long][index] }))}
                    value={settings.post_roll_seconds}
                  />
                </section>
              </article>
              <article className="card scoreboard-style-setting">
                <h2>{t.scoreboardStyle}</h2>
                <ScoreboardStyleSelector value={settings.scoreboard_style ?? 'classic'} onChange={scoreboard_style => void saveRolls({ scoreboard_style })} translations={t} />
              </article>
              {isMac && (
                <article className="card setting-card hardware-setting">
                  <div>
                    <h2>{t.hardwareAcceleration}</h2>
                    <p>{t.hardwareAccelerationDetail}</p>
                    {hardwareAcceleration === null && <p className="setting-note" role="status">{t.hardwareAccelerationLegacy}</p>}
                    {videoTaskOwner && <p className="setting-note">{t.hardwareAccelerationBusy}</p>}
                    {hardwareSaveFailed && <p className="setting-note setting-error" role="alert">{t.hardwareAccelerationSaveFailed}</p>}
                  </div>
                  <GlassRadioGroup
                    ariaLabel={t.hardwareAcceleration}
                    className="compact"
                    disabled={Boolean(videoTaskOwner)}
                    idPrefix="settings-hardware-acceleration"
                    name="settings-hardware-acceleration"
                    onChange={(enabled) => void saveHardwareAcceleration(enabled)}
                    options={[{ value: false, label: t.off }, { value: true, label: t.on }] as const}
                    value={hardwareAcceleration}
                  />
                </article>
              )}
              <article className="card setting-card">
                <div>
                  <h2>{t.normalizeVariableFrameRate}</h2>
                  <p>{t.normalizeVariableFrameRateDetail}</p>
                </div>
                <GlassRadioGroup
                  ariaLabel={t.normalizeVariableFrameRate}
                  className="compact"
                  idPrefix="settings-normalize-variable-frame-rate"
                  name="settings-normalize-variable-frame-rate"
                  onChange={(normalize_variable_frame_rate) => void saveRolls({ normalize_variable_frame_rate })}
                  options={[
                    { value: false, label: t.off },
                    { value: true, label: t.on },
                  ] as const}
                  value={settings.normalize_variable_frame_rate}
                />
              </article>
              <article className="card setting-card">
                <div><h2>{settings.language === 'zh-CN' ? '球台标定' : 'Table calibration'}</h2><p>{settings.language === 'zh-CN' ? '选择标准模式单视频流程使用的球台标定方式。自动标定从视频中均匀取 12 帧识别球桌，取至少 6 帧位置一致的结果；找不到稳定球桌或画面中有多个机位时，改为手动标定。多任务会先自动标定，失败项目可手动补充。' : 'Choose the calibration method for single standard-mode videos. Automatic calibration finds the table in 12 evenly spaced frames and uses it when at least 6 agree; with no stable table or several camera positions it asks for manual calibration. Batch tasks calibrate automatically first, with manual recovery for failed items.'}</p></div>
                <GlassRadioGroup
                  ariaLabel={settings.language === 'zh-CN' ? '球台标定方式' : 'Table calibration method'}
                  className="compact"
                  idPrefix="settings-calibration"
                  name="settings-calibration"
                  onChange={(calibration_method) => void saveRolls({ calibration_method })}
                  options={[
                    { value: 'manual', label: settings.language === 'zh-CN' ? '手动' : 'Manual' },
                    { value: 'automatic', label: settings.language === 'zh-CN' ? '自动' : 'Automatic' },
                  ] as const}
                  value={settings.calibration_method}
                />
              </article>
              <article className="card components-card">
                <h2>{t.components}</h2>
                <div className="component-row"><div><strong>{t.analysisComponent}</strong><span>{bootstrap?.components.analysis.version ?? (bootstrap?.components.analysis.available ? t.available : bootstrap ? t.unavailable : '—')}</span>{bootstrap?.components.analysis.path && <span>{t.componentPath}: {bootstrap.components.analysis.path}</span>}</div><span className={`status ${bootstrap?.components.analysis.available ? 'ok' : ''}`}>{bootstrap?.components.analysis.available ? t.available : bootstrap ? t.unavailable : '—'}</span></div>
                <div className="component-row"><div><strong>{t.mediaComponent}</strong><span>{bootstrap?.components.media.version ?? (bootstrap?.components.media.available ? t.available : bootstrap ? t.unavailable : '—')}</span>{bootstrap?.components.media.available && <span>{t.activeEncoder}: {isMac ? (settings.mac_hardware_encode ? t.preferVideoToolbox : 'x264 / x265') : bootstrap.components.media.active_encoder === 'libx264' ? t.x264 : t.openh264}</span>}{bootstrap?.components.media.path && <span>{t.componentPath}: {bootstrap.components.media.path}</span>}</div><span className={`status ${bootstrap?.components.media.available ? 'ok' : ''}`}>{bootstrap?.components.media.available ? t.available : bootstrap ? t.unavailable : '—'}</span></div>
                <div className="component-row"><div><strong>{t.acceleration}</strong><span>{isMac ? 'Core ML · CPU / GPU' : bootstrap?.components.analysis.acceleration === 'directml' ? 'DirectML · GPU / CPU' : bootstrap?.components.analysis.acceleration === 'cpu' ? t.cpu : t.unavailable}</span></div></div>
              </article>
              <article className="card setup-card">
                <div className="setup-heading">
                  <div><h2>{settings.language === 'en' ? 'Component integrity check' : '组件完整性检测'}</h2></div>
                  <button className="secondary" onClick={() => void refreshComponents()}>{t.refreshComponents}</button>
                </div>
                {(bootstrap?.components.analysis.detail || bootstrap?.components.media.detail) && (
                  <p role="alert">{t.componentCheckHelp}</p>
                )}
              </article>
              <article className="card actions-card">
                <div><h2>{t.version}</h2><p>{appVersion}</p></div>
                <button className="secondary" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button>
                <button className="secondary" onClick={() => void window.ttcut.openLicenses()}>{t.licenses}</button>
              </article>
            </div>
          </section>
        ) : view === 'history' ? (
          <section className="page history-page">
            <div className="history-header"><div className="page-heading"><h1>{t.history}</h1></div><button className="secondary" disabled={historyEntries.length === 0 || Boolean(activeTask || videoTaskOwner)} onClick={() => setHistoryConfirmation({ kind: 'clear' })}>{t.clearHistory}</button></div>
            {showHistoryFilters && <div className="history-filters">
              <input type="search" aria-label={t.findVideo} placeholder={t.findVideo} value={historyQuery} onChange={event => setHistoryQuery(event.target.value)} />
              <label><input type="checkbox" checked={onlyDrafts} onChange={event => setOnlyDrafts(event.target.checked)} /> {t.onlyDrafts}</label>
            </div>}
            {historyError && <div className="history-error" role="alert"><span>{localizedError(historyError, t)}</span><button className="text-button" onClick={() => void loadHistory()}>{t.retry}</button></div>}
            {historyLoading ? (
              <div className="history-loading" role="status">{t.loadingHistory}</div>
            ) : historyEntries.length === 0 ? (
              <div className="empty-state history-empty"><span><Icon name="history" size={28} /></span><h1>{t.noHistory}</h1><p>{t.noHistoryDetail}</p><button className="primary" onClick={() => requestView('auto')}>{t.startFirstAnalysis}</button></div>
            ) : (
              <div className="history-grid">
                {!historyGroups.length && <p>{t.nothingFound}</p>}
                {historyGroups.map(({ key, primary, versions }) => {
                  const unavailable = primary.source_status !== 'available';
                  const busy = Boolean(activeTask || videoTaskOwner);
                  const expanded = expandedGroup === key;
                  return <article className={`history-card card ${unavailable ? 'unavailable' : ''}`} key={key}
                    onBlur={event => {
                      if (expanded && !event.currentTarget.contains(event.relatedTarget) && !historyConfirmation) setExpandedGroup(null);
                    }}
                    onKeyDown={event => {
                      if (expanded && event.key === 'Escape') {
                        setExpandedGroup(null);
                        event.currentTarget.querySelector<HTMLButtonElement>('.history-versions-toggle')?.focus();
                      }
                    }}>
                    <button className="history-open" disabled={unavailable || busy} onClick={() => void openHistory(primary.id)}>
                      <div className="history-cover">{primary.cover_url ? <img src={primary.cover_url} alt="" /> : <span className="history-placeholder" title={t.coverUnavailable}><Icon name="video" size={36} /></span>}{primary.has_draft && <span className="history-cover-label">{historyVersionLabel(primary, t, settings.language)}</span>}</div>
                      <div className="history-info"><strong title={primary.video_name}>{primary.video_name}</strong><div><span>{interpolate(t.historyRallies, { count: primary.rally_count })}</span><span>{formatTimestamp(primary.duration_seconds)}</span></div>{unavailable && <small>{primary.source_status === 'missing' ? t.historyMissing : t.historyChanged}</small>}</div>
                    </button>
                    {primary.has_draft && !unavailable && <button type="button" className="text-button history-resume" disabled={busy} onClick={() => void openHistory(primary.id, true)}>{t.editDraft}</button>}
                    {versions.length > 1 && <button className="history-versions-toggle" aria-expanded={expanded} aria-label={expanded ? t.historyHideVersions : interpolate(t.historyVersionCount, { count: versions.length })} onClick={() => setExpandedGroup(expanded ? null : key)}>{interpolate(t.historyVersionCount, { count: versions.length })}</button>}
                    {versions.length > 1 && expanded && <ul className="history-versions" aria-label={interpolate(t.historyVersionsLabel, { name: primary.video_name })}>
                      {versions.map((version) => {
                        const versionUnavailable = version.source_status !== 'available';
                        const label = historyVersionLabel(version, t, settings.language);
                        return <li key={version.id}>
                          <div><span>{label}</span><small>{interpolate(t.historyRallies, { count: version.rally_count })}{version.completion_kind === 'export' ? ` · ${t.historyExportedMark}` : ''}</small></div>
                          <button className="text-button" disabled={versionUnavailable || busy} onClick={() => void openHistory(version.id, version.has_draft)}>{version.has_draft && !versionUnavailable ? t.editDraft : t.historyOpenVersion}</button>
                          <button className="history-version-delete" disabled={busy} aria-label={interpolate(t.deleteHistoryVersionItem, { name: version.video_name, time: historyTime(version.draft_saved_at ?? version.analyzed_at, settings.language) })} onClick={() => setHistoryConfirmation({ kind: 'delete', entry: version })}><Icon name="del" size={16} /></button>
                        </li>;
                      })}
                    </ul>}
                    {versions.length === 1 && <button className="history-delete" disabled={busy} aria-label={interpolate(t.deleteHistoryItem, { name: primary.video_name })} onClick={() => setHistoryConfirmation({ kind: 'delete', entry: primary })}><Icon name="del" size={16} /></button>}
                  </article>;
                })}
              </div>
            )}
          </section>
        ) : (
          <section className="page auto-page">
            {customSaveError && (step === 'cutting' || step === 'complete') && (
              <div className="notice" role="alert">{t.customSaveFailed}<button className="text-button" type="button" onClick={() => setCustomSaveVersion((version) => version + 1)}>{t.retry}</button></div>
            )}
            {bootstrap && !platformSupported && step === 'select' && (
              <div className="notice platform-notice"><strong>{t.platformUnsupported}</strong><span>{platformDetail}</span><button className="secondary" onClick={() => setView('settings')}>{t.openSetup}</button></div>
            )}
            {bootstrap && platformSupported && (!bootstrap.components.analysis.available || !bootstrap.components.media.available) && step === 'select' && (
              <div className="notice"><strong>{t.componentMissing}</strong><span>{t.componentMissingDetail}</span><button className="secondary" onClick={() => setView('settings')}>{t.openSetup}</button></div>
            )}
            {analysisWarning && analysis && !['select', 'calibrate', 'analyzing', 'cutting'].includes(step) && (
              <section className="export-warning processing-warning" role="alert" aria-labelledby="processing-warning-title">
                <div className="export-warning-heading">
                  <span aria-hidden="true"><Icon name="warning" /></span>
                  <div><strong id="processing-warning-title">{settings.language === 'zh-CN' ? '已回退使用原始可变帧率视频' : 'Fell back to the original variable-frame-rate video'}</strong><p>{localizedError(analysisWarning.code, t)}</p></div>
                  <button className="secondary" type="button" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button>
                </div>
                <div className="export-warning-summary"><code>{analysisWarning.code}</code><span>{localizedError(analysisWarning.code, t)}</span></div>
              </section>
            )}
            {step === 'select' && (
              <div className="center-stage">
                <div className="page-heading centered"><h1>{t.selectTitle}</h1></div>
                {/* The zone takes drops and blank-area clicks; the computer and phone choices are
                    sibling buttons, so each click or key press opens exactly one picker. */}
                <div
                  className={`drop-zone ${dragging ? 'dragging' : ''} ${videoSelectionPending ? 'is-pending' : ''}`}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest('button') || videoSelectionPending) return;
                    void choose();
                  }}
                  onDragEnter={(event) => { event.preventDefault(); if (!videoSelectionPending) setDragging(true); }}
                  onDragOver={(event) => event.preventDefault()}
                  onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
                  onDrop={(event) => {
                    event.preventDefault(); setDragging(false);
                    if (videoSelectionPending) return;
                    const files = [...event.dataTransfer.files].filter((file) => isSupportedVideoFileName(file.name));
                    if (!files.length) { setToast(t.invalidFile); return; }
                    void loadSelectedVideos(() => Promise.all(files.map((file) => window.ttcut.acceptDroppedVideo(window.ttcut.pathForDroppedFile(file)))));
                  }}
                >
                  <Icon name="import" className="drop-icon" size={44} />
                  <strong>{t.dropHint}</strong>
                  <div className="source-buttons">
                    <button type="button" className="primary drop-zone-choose" disabled={videoSelectionPending} aria-busy={videoSelectionPending} onClick={() => void choose()}>{videoSelectionPending ? t.stages.probe : t.computer}</button>
                    {android.available && <button className="secondary phone-import-trigger" type="button" disabled={videoSelectionPending} onClick={() => setPhoneImportOpen(true)}>{t.android.importFromPhone}</button>}
                  </div>
                </div>
                <div className={`capture-help ${tipsPinned ? 'pinned' : ''}`} onBlur={() => setTipsPinned(false)} onKeyDown={event => { if (event.key === 'Escape') setTipsPinned(false); }}>
                  <button type="button" className="capture-help-trigger" aria-label={t.captureGuideTitle} aria-expanded={tipsPinned} onClick={() => setTipsPinned(!tipsPinned)}>
                    <Icon name="guide" size={16} />{t.shootingTips}
                  </button>
                  <div className="capture-help-card" role="tooltip">
                    <h2>{t.captureGuideTitle}</h2>
                    <img src={captureGuideImage} alt={t.captureGuideImageAlt} />
                  </div>
                </div>
                <PendingPhoneSends copy={t.android} />
              </div>
            )}

            {step === 'calibrate' && video && metadata && (
              <div className="workflow-page">
                <div className="page-heading"><h1>{t.calibrationTitle}</h1>{useManualCalibration && <p>{t.calibrationDescription}</p>}</div>
                <div className="file-summary card"><div><span>{t.fileName}</span><strong title={video.name}>{video.name}</strong></div><div><span>{t.fileSize}</span><strong>{fileSize(video.size)}</strong></div><div><span>{t.duration}</span><strong>{formatTimestamp(metadata.duration_seconds)}</strong></div><div><span>{t.resolution}</span><strong>{metadata.width} × {metadata.height}</strong></div><div><span>{t.frameRate}</span><strong>{metadata.fps.toFixed(3)} fps</strong></div></div>
                {useManualCalibration ? <>
                  <CalibrationSurface video={video} metadata={metadata} points={points} onPointsChange={setPoints} language={settings.language} />
                  {calibrationIssue && <p className="calibration-error" role="alert">{t.invalidCalibration}</p>}
                </> : <div className="card automatic-calibration"><Icon name="table" size={28} /><h2>{settings.language === 'zh-CN' ? '自动球台标定' : 'Automatic table calibration'}</h2></div>}
                <div className="footer-actions">
                  {useManualCalibration && <div className="point-legend">{[t.point1, t.point2, t.point3, t.point4].map((label, index) => <span className={points[pointOrder[index]!] ? 'done' : ''} key={label}><b>{index + 1}</b>{label.replace(/^\d\s/, '')}</span>)}</div>}
                  {useManualCalibration && <button className="secondary" onClick={() => setPoints({})}>{t.resetPoints}</button>}<button className="primary" disabled={(useManualCalibration && (!allPoints || Boolean(calibrationIssue))) || !platformSupported || !bootstrap?.components.analysis.available} onClick={() => void startAnalysis()}>{t.startAnalysis}</button></div>
              </div>
            )}

            {(step === 'analyzing' || (step === 'cutting' && !phoneStageVisible)) && (
              <div className="progress-stage">
                <h1>{step === 'analyzing' && progress.stage === 'load_model' ? t.analyzing : stageText}</h1>
                <p>{video?.name}</p>
                <div className="progress-line">
                  <div className="progress-track" role="progressbar" aria-label={stageText} aria-valuenow={Math.round(stagePercent)}><span style={{ width: `${stagePercent}%` }} /></div>
                  <strong>{Math.round(stagePercent)}%</strong>
                </div>
                {step === 'cutting' && phoneExportPlanned && <small className="phone-hint">{interpolate(t.android.exportThenSend, { device: phoneSend.device || t.android.device })}</small>}
                {activeTask && <button className="secondary" onClick={() => void window.ttcut.cancelTask(activeTask)}>{t.cancel}</button>}
              </div>
            )}

            {step === 'cutting' && phoneStageVisible && (
              <div className="progress-stage phone-stage">
                <div className="progress-orb"><span>{phoneSend.job ? `${phoneStagePercentValue ?? '…'}${phoneStagePercentValue === null ? '' : '%'}` : '…'}</span></div>
                {phoneSend.job
                  ? <PhoneTransferProgress job={phoneSend.job} device={phoneSend.device} copy={t.android} />
                  : <p className="phone-status" role="status">{t.android.exportedWaitingQueue}</p>}
                <div className="footer-actions">
                  <button className="secondary" type="button" disabled={!phoneSend.job} onClick={() => phoneSend.job && void window.ttcut.android?.cancelSend(phoneSend.job.jobId)}>{t.android.stopSend}</button>
                  <button className="primary" type="button" onClick={() => { setStep('complete'); showSupportPrompt(); }}>{t.android.viewOutput}</button>
                </div>
              </div>
            )}

            {step === 'empty' && (
              <div className="empty-state"><span><Icon name="video" size={28} /></span><h1>{t.noRallies}</h1>{!analysisIsFast && <p>{t.noRalliesDetail}</p>}<div className="footer-actions"><button className="secondary" onClick={reset}>{t.chooseAnother}</button>{!analysisIsFast && <button className="primary" onClick={recalibrate}>{t.recalibrate}</button>}</div></div>
            )}

            {step === 'mode' && analysis && (
              <div className="workflow-page mode-page">
                <div className="page-heading"><h1>{t.modeTitle}</h1><p>{interpolate(t.detected, { count: analysis.rallies.length })}</p></div>
                <div className="mode-grid">
                  {([
                    ['all', t.all, t.allDetail], ['highlight', t.highlight, analysisUsesContinuousVisibility ? t.highlightDurationDetail : t.highlightDetail], ['custom', t.custom, t.customDetail],
                  ] as const).map(([value, title, detail]) => (
                    <button key={value} className={`mode-card ${value !== 'custom' && mode === value ? 'selected' : ''} ${value === 'custom' ? 'mode-card-navigate' : ''}`} onClick={() => { if (value === 'custom') openCustomEditor(); else setMode(value); }}>
                      {value === 'custom' ? <span className="mode-card-chevron" aria-hidden="true" /> : <span className="radio-dot" />}
                      <strong>{title}</strong><small>{detail}</small>
                    </button>
                  ))}
                </div>
                {mode === 'highlight' && <div className="card inline-setting"><div><h2>{analysisUsesContinuousVisibility ? t.durationTier : t.threshold}</h2></div>{analysisUsesContinuousVisibility ? <GlassRadioGroup ariaLabel={t.durationTier} className="compact" idPrefix="single-duration-tier" name="single-duration-tier" onChange={setDurationTier} options={DURATION_HIGHLIGHT_TIER_VALUES.map((value) => ({ value, label: value === 'short_rally' ? t.shortRallyTier : value === 'rally' ? t.rallyTier : t.longRallyTier }))} value={durationTier} /> : <GlassRadioGroup ariaLabel={t.threshold} className="compact" idPrefix="single-threshold" name="single-threshold" onChange={setBounceThreshold} options={[3, 5, 7].map((value) => ({ value: value as 3 | 5 | 7, label: `> ${value}` }))} value={bounceThreshold} />}{highlights.length === 0 && <span className="inline-error">{analysisUsesContinuousVisibility ? t.noDurationHighlights : t.noHighlights}</span>}</div>}
                <PhoneSaveOption copy={t.android} />
                <div className="footer-actions">
                  <span>{selectedCount} / {analysis.rallies.length} {t.rally}</span>
                  <button type="button" className="secondary" disabled={!selectedCount || !video} onClick={() => {
                    try {
                      setPreviewGroups(createCutGroups(analysis, modeSelection()));
                      setStep('preview');
                    } catch (caught) {
                      setToast(localizedError(errorCode(caught), t));
                    }
                  }}>{t.previewSelection}</button>
                  <button className="primary" disabled={selectedCount === 0 || !platformSupported || !bootstrap?.components.media.available} onClick={() => void startCutting()}>{t.exportVideo}</button></div>
              </div>
            )}

            {step === 'preview' && analysis && video && <SelectionPreview video={video} analysis={analysis} groups={previewGroups} t={t} />}

            {step === 'custom' && analysis && video && customDraft && (
              <CustomCutPage
                key={customResetVersion}
                resumeClip={resumeClip}
                onResumed={() => setResumeClip(null)}
                video={video}
                analysis={analysis}
                clips={customDraft}
                scoreboard={customScoreboard}
                onScoreboardChange={setCustomScoreboard}
                onScoreboardNormalize={normalizeCustomScoreboard}
                playbackMode={customPlaybackMode}
                onPlaybackModeChange={setCustomPlaybackMode}
                translations={t}
                language={settings.language}
                autoGuideAllowed={!missingComponents && !historyConfirmation && !closeDialog && !updatePromptVisible}
                mediaAvailable={Boolean(platformSupported && bootstrap?.components.media.available)}
                outputs={customOutputs}
                onOutputsChange={setCustomOutputs}
                onClipsChange={setCustomDraft}
                canUndo={customHistory.canUndo}
                canRedo={customHistory.canRedo}
                onUndo={customHistory.undo}
                onRedo={customHistory.redo}
                onEditStart={customHistory.begin}
                onEditEnd={customHistory.commit}
                onReset={() => resetCustomEditor(true)}
                saveError={customSaveError}
                onRetrySave={() => setCustomSaveVersion((version) => version + 1)}
                onToggleAll={(selected) => {
                  if (!selected) {
                    setCustomDraft((current) => current?.map((clip) => ({ ...clip, selected: false })) ?? null);
                    return;
                  }
                  setCustomDraft((current) => current?.reduce(
                    (next, clip) => setCustomClipSelected(
                      next,
                      clip.clipId,
                      true,
                      analysis.video.duration_seconds,
                      analysis.video.fps,
                    ),
                    current,
                  ) ?? null);
                }}
                onExport={(outputs) => void startCutting({ mode: 'custom', segments: customExportSegments(customDraft) }, outputs)}
              />
            )}

            {step === 'complete' && exportResult && exportResult.kind === 'custom-artifacts' && (
              <div className="workflow-page success-page">
                <div className={`success-heading${exportResult.partialSuccess ? ' partial' : ''}`}>
                  <span><Icon name={exportResult.partialSuccess ? 'warning' : 'check'} size={24} /></span>
                  <h1>{exportResult.partialSuccess ? t.partialTitle : t.exportComplete}</h1>
                </div>
                <OutputLocations result={exportResult} sourcePath={sourcePath} analysisId={analysisId} copy={t} hideVideoReveal />
                <PhoneSendStatus taskId={exportResult.taskId} copy={t.android} />
                <div className="card output-details custom-artifact-details">
                  {(exportResult.requestedOutputs?.rallyVideos ?? true) && <div><span>{t.exportRallyVideos}</span><strong>{interpolate(t.exportedRallyVideos, { count: exportResult.rallyVideos.length })}</strong></div>}
                  {(exportResult.requestedOutputs?.premiereXml ?? true) && <div><span>{t.exportPremiereXml}</span><strong>{exportResult.premiereXml ? t.exported : t.notExported}</strong></div>}
                </div>
                {exportResult.partialSuccess && <div className="notice" role="status">
                  <span>
                    {exportResult.failedRallies.length > 0 && interpolate(t.failedRallyDetails, {
                      rallies: exportResult.failedRallies.map(failure => failure.rallyIndex ?? failure.rallyId ?? '?').join(', '),
                    })}
                    {exportResult.xmlFailure && ` ${t.xmlExportFailed}`}
                  </span>
                  {failedClip && <button className="secondary" onClick={() => {
                    setResumeClip(failedClip.clipId);
                    setStep('custom');
                  }}>{interpolate(t.backToRally, { number: failedClip.rallyIndex })}</button>}
                </div>}
                {exportResult.premiereXml?.quantizedForVfr && <div className="notice" role="status"><span>{t.xmlVfrNotice}</span></div>}
                {exportResult.partialSuccess && <details className="export-diagnostics">
                  <summary>{t.technicalDetails}</summary>
                  <ArtifactFailureReasons failures={exportResult} translations={t} />
                  <button className="secondary" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button>
                </details>}
                <div className="footer-actions"><SaveToPhoneButton taskId={exportResult.taskId} copy={t.android} /><button className="secondary" onClick={() => void window.ttcut.openOutputDirectory(exportResult.outputDirectory)}>{t.openFolder}</button><button className="primary" onClick={reset}>{t.cutAnother}</button></div>
              </div>
            )}

            {step === 'complete' && exportResult && exportResult.kind !== 'custom-artifacts' && (
              <div className="workflow-page success-page">
                <div className="success-heading"><span><Icon name="check" size={24} /></span><div><h1>{t.exportComplete}</h1></div></div>
                {Math.abs(exportResult.timing.driftSeconds) > 0.1 && (
                  <div className="notice" role="status"><span>{interpolate(t.exportTimingNotice, {
                    drift: `${exportResult.timing.driftSeconds >= 0 ? '+' : ''}${exportResult.timing.driftSeconds.toFixed(2)}`,
                    allowed: exportResult.timing.allowedDriftSeconds.toFixed(2),
                  })}</span></div>
                )}
                <ExportVideoPreview hdr={(exportResult.outputColor
                  ? exportResult.outputColor.media_fidelity?.hdr ?? exportResult.outputMediaFidelity?.hdr ?? 'sdr'
                  : exportResult.outputMediaFidelity?.hdr ?? analysis?.video.media_fidelity?.hdr ?? analysis?.video.native_video?.hdr ?? 'sdr') !== 'sdr'} className="output-preview" src={exportResult.mediaUrl} controls preload="metadata" />
                <OutputLocations result={exportResult} sourcePath={sourcePath} analysisId={analysisId} copy={t} hideVideoReveal />
                <PhoneSendStatus taskId={exportResult.taskId} copy={t.android} />
                <div className="footer-actions"><SaveToPhoneButton taskId={exportResult.taskId} copy={t.android} /><button className="secondary" onClick={() => void window.ttcut.revealOutput(exportResult.outputPath)}>{t.openFolder}</button><button className="primary" onClick={reset}>{t.cutAnother}</button></div>
                {exportResult.warning && (
                  <section className="export-warning" role="alert" aria-labelledby="export-warning-title">
                    <div className="export-warning-heading">
                      <span aria-hidden="true"><Icon name="warning" /></span>
                      <div><strong id="export-warning-title">{t.exportWarningTitle}</strong><p>{t.exportWarningDetail}</p></div>
                      <button className="secondary" type="button" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button>
                    </div>
                    <div className="export-warning-summary"><code>{exportResult.warning.code}</code><span>{localizedError(exportResult.warning.code, t)}</span></div>
                    <details><summary>{t.technicalDetails}</summary><pre>{exportResult.warning.message}</pre></details>
                  </section>
                )}
              </div>
            )}

            {step === 'error' && error && (
              <div className="empty-state error-state">
                <span><Icon name="warning" size={24} /></span><h1>{t.errorTitle}</h1><p>{localizedError(error.artifacts
                  ? error.artifacts.requestedOutputs.rallyVideos && error.artifacts.requestedOutputs.premiereXml
                    ? 'CUSTOM_ARTIFACT_EXPORT_FAILED' : error.artifacts.requestedOutputs.premiereXml
                      ? 'PREMIERE_XML_FAILED' : 'RALLY_VIDEOS_EXPORT_FAILED'
                  : error.code, t)}</p><code>{error.code}</code>
                {error.artifacts && <ArtifactFailureReasons failures={error.artifacts} translations={t} />}
                {error.recoveredOutputPath && (
                  <div className="card output-details"><div><span>{t.recoveredOutput}</span><strong>{error.recoveredOutputPath}</strong></div></div>
                )}
                {error.recoveredOutputPath && <PhoneSendStatus taskId={lastExportTask} copy={t.android} />}
                <small>{t.technicalLog}</small>
                <div className="error-actions">
                  <button className="secondary" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button>
                  {error.recoveredOutputPath && <button className="secondary" onClick={() => void window.ttcut.revealOutput(error.recoveredOutputPath!)}>{t.openRecoveredOutput}</button>}
                  <button className="primary" onClick={() => {
                    const returnToCustom = error.code === 'INVALID_CUSTOM_SEGMENTS' && exportOriginRef.current === 'custom' && analysis;
                    setError(null);
                    setStep(returnToCustom ? 'custom' : video && metadata && !analysisIsFast ? 'calibrate' : 'select');
                  }}>{t.retry}</button>
                </div>
              </div>
            )}
          </section>
        ))}
        {supportPromptVisible && (
          <SupportPrompt
            copy={t}
            onSponsor={() => void window.ttcut.openExternalUrl(DONATION_URL)}
            onReject={() => setSupportPromptVisible(false)}
            onSnooze={() => {
              suppressSupportPromptForThirtyDays();
              setSupportPromptVisible(false);
            }}
          />
        )}
      </main>

      {toast && <div className="toast" role="status">{toast}</div>}
      {updatePromptVisible && updateState.version && (
        <UpdatePrompt
          version={updateState.version}
          downloaded={updateState.status === 'downloaded'}
          language={settings.language}
          busy={updateActionPending}
          onLater={() => setDismissedUpdate(updatePromptKey)}
          onDownload={() => void runUpdateAction('download')}
          onSkip={() => void runUpdateAction('skip')}
          onRestart={() => void runUpdateAction('restart')}
        />
      )}
      {languageTransition && <div className="language-loader"><span /></div>}
      {missingComponents && <Modal onDismiss={() => setMissingComponents(null)}><div className="modal" role="dialog" aria-modal="true" aria-label={t.componentCheckTitle}><h2>{t.componentCheckTitle}</h2><p>{interpolate(t.missingComponentsMessage, { components: missingComponents.join(settings.language === 'zh-CN' ? '、' : ', ') })}</p><p>{t.componentCheckHelp}</p><div><button className="secondary" onClick={() => void window.ttcut.revealLogs()}>{t.logs}</button><button className="primary" onClick={() => setMissingComponents(null)}>{t.confirm}</button></div></div></Modal>}
      {historyConfirmation && <Modal onDismiss={() => setHistoryConfirmation(null)}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="historyConfirmation-title"><h2 id="historyConfirmation-title">{historyConfirmation.kind === 'clear' ? t.clearHistoryTitle : t.deleteHistoryTitle}</h2><p>{historyConfirmation.kind === 'clear' ? t.clearHistoryConfirm : deleteHistoryMessage(historyConfirmation.entry, historyEntries, t, settings.language)}</p><div><button className="secondary" onClick={() => setHistoryConfirmation(null)}>{t.cancel}</button><button className="primary destructive-confirm" onClick={() => void confirmHistoryAction()}>{t.confirmDelete}</button></div></div></Modal>}
      {phoneImportOpen && <PhoneImportDialog copy={t.android} onClose={() => setPhoneImportOpen(false)} onImported={(videos) => { setPhoneImportOpen(false); void loadSelectedVideos(async () => videos, { analyze: true }); }} />}
      {closeDialog && <Modal onDismiss={() => { setCloseDialog(false); void window.ttcut.confirmClose('cancel'); }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="closeDialog-title"><h2 id="closeDialog-title">{t.closeTitle}</h2><p>{t.closeDetail}{phoneTransferring ? `${settings.language === 'zh-CN' ? '' : ' '}${t.android.exitPending}` : ''}</p><div><button className="secondary" onClick={() => { setCloseDialog(false); void window.ttcut.confirmClose('cancel'); }}>{t.cancel}</button><button className="secondary" onClick={() => { setCloseDialog(false); void window.ttcut.confirmClose('minimize'); }}>{t.minimize}</button><button className="primary" onClick={() => void window.ttcut.confirmClose('exit')}>{t.exit}</button></div></div></Modal>}
    </div>
  );
}
