import { ButtonHint, Icon } from './Icon';
import { Modal } from './Modal';
import { CompatibleVideo } from './CompatibleVideo';
import { NativePreviewSurface } from './NativePreviewSurface';
import { ScoreboardFields } from './ScoreboardFields';
import { useNativePreview } from './use-native-preview';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SelectedVideo } from '../shared/api';
import { hasBounceCounts, type AnalysisResultV1, type ExportRequest, type ScoreboardPosition, type ScoreboardScore } from '../shared/contracts';
import { SCOREBOARD_MAX_SCALE, SCOREBOARD_MIN_SCALE, scoreboardWidthFraction, scoreboardAspectRatio, scoreboardGamesColor, scoreboardPreviewWidthFraction, scoreboardPreviewHeightFraction, scoreboardHeightFraction, scoreboardDisplayDimensions, scoreboardName } from '../domain/scoreboard';
import {
  createManualCustomClip,
  deleteCustomClip,
  resizeCustomClip,
  resolvedSelectedClipScores,
  selectCustomClipsByBounceCount,
  setCustomClipSelected,
  splitCustomClip,
  type CustomRallyClip,
} from '../domain/custom-clips';
import { CustomTimeline, type TimelineToolMode } from './CustomTimeline';
import type { Language, Messages } from './i18n';
import { CustomEditingGuide } from './CustomEditingGuide';
import { PhoneSaveOption } from './AndroidTransfer';
import { customGuidePreference } from './custom-guide-preference';
import { useCompatiblePreview } from './use-compatible-preview';
import { useCustomPlayback } from './use-custom-playback';
import type { CustomPlaybackMode } from '../domain/custom-playback';
import { PREVIEW_SPEEDS, type PreviewSpeed } from '../shared/native-preview';

const PLAYBACK_CUE_DURATION_MS = 500;
const PLAYBACK_SCROLL_TIMEOUT_MS = 800;

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.matches('input, textarea, select'));
}

export function findPlaybackTargetClip(
  clips: readonly CustomRallyClip[],
  time: number,
): CustomRallyClip | null {
  if (!Number.isFinite(time)) return null;
  return clips.find((clip) => (
    clip.selected
    && Number.isFinite(clip.start)
    && Number.isFinite(clip.end)
    && time >= clip.start
    && time < clip.end
  )) ?? null;
}

export function calculateRallyPlaybackScrollTop(
  targetIndex: number,
  rowOffsets: readonly number[],
  clientHeight: number,
  scrollHeight: number,
): number {
  const previousRowOffset = targetIndex > 0 ? rowOffsets[targetIndex - 1] ?? 0 : 0;
  const safeOffset = Number.isFinite(previousRowOffset) ? Math.max(0, previousRowOffset) : 0;
  const maximumScroll = Math.max(0, scrollHeight - Math.max(0, clientHeight));
  return Math.max(0, Math.min(maximumScroll, safeOffset));
}

type PlaybackCue = {
  clipId: string;
  sequence: number;
};

type ScoreboardDrag = {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  scale: number;
  corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | null;
};

export function formatCustomClipTime(seconds: number): string {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalTenths = Math.round(safeSeconds * 10);
  const minutes = Math.floor(totalTenths / 600);
  const secondTenths = totalTenths % 600;
  const secondText = `${Math.floor(secondTenths / 10)}.${secondTenths % 10}`.padStart(4, '0');
  return `${String(minutes).padStart(2, '0')}:${secondText}`;
}

export function formatCustomClipDuration(start: number, end: number): string {
  return `${Math.max(0, end - start).toFixed(1)}s`;
}

export function calculateRallyScrollbar(scrollTop: number, clientHeight: number, scrollHeight: number) {
  const viewportHeight = Math.max(0, clientHeight);
  const maximumScroll = Math.max(0, scrollHeight - viewportHeight);
  if (viewportHeight === 0 || maximumScroll === 0) return { visible: false, height: 0, top: 0, maximumScroll };
  const nativeThumbHeight = viewportHeight * viewportHeight / Math.max(scrollHeight, 1);
  const height = Math.min(viewportHeight, Math.max(20, nativeThumbHeight / 2));
  const top = Math.max(0, Math.min(viewportHeight - height, scrollTop / maximumScroll * (viewportHeight - height)));
  return { visible: true, height, top, maximumScroll };
}

function customClipId(prefix: 'manual' | 'split'): string | null {
  if (typeof globalThis.crypto?.randomUUID === 'function') return `${prefix}_${globalThis.crypto.randomUUID()}`;
  if (typeof globalThis.crypto?.getRandomValues !== 'function') return null;
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function RallyScrollbar({ scrollRef, contentRef }: { scrollRef: React.RefObject<HTMLDivElement | null>; contentRef: React.RefObject<HTMLTableElement | null> }) {
  const [metrics, setMetrics] = useState(() => calculateRallyScrollbar(0, 0, 0));
  const dragRef = useRef<{ pointerId: number; startY: number; startScrollTop: number } | null>(null);

  const updateMetrics = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    setMetrics(calculateRallyScrollbar(scroll.scrollTop, scroll.clientHeight, scroll.scrollHeight));
  }, [scrollRef]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!scroll) return;
    updateMetrics();
    scroll.addEventListener('scroll', updateMetrics, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateMetrics);
    observer?.observe(scroll);
    if (content) observer?.observe(content);
    return () => {
      scroll.removeEventListener('scroll', updateMetrics);
      observer?.disconnect();
    };
  }, [contentRef, scrollRef, updateMetrics]);

  const beginDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY, startScrollTop: scroll.scrollTop };
  };

  const moveDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const scroll = scrollRef.current;
    const drag = dragRef.current;
    if (!scroll || !drag || drag.pointerId !== event.pointerId || metrics.height >= scroll.clientHeight) return;
    scroll.scrollTop = Math.max(0, Math.min(
      metrics.maximumScroll,
      drag.startScrollTop + (event.clientY - drag.startY) * metrics.maximumScroll / (scroll.clientHeight - metrics.height),
    ));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  if (!metrics.visible) return null;
  return <div className="custom-rally-scrollbar-thumb" role="scrollbar" aria-controls="custom-rally-scroll" aria-orientation="vertical" aria-valuemin={0} aria-valuemax={metrics.maximumScroll} aria-valuenow={scrollRef.current?.scrollTop ?? 0} style={{ height: metrics.height, transform: `translateY(${metrics.top}px)` }} onPointerDown={beginDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag} />;
}

export function CustomCutPage({
  resumeClip,
  onResumed,
  video,
  analysis,
  clips,
  scoreboard = { enabled: false, x: 0.78, y: 0.04 },
  onScoreboardChange = () => undefined,
  onScoreboardNormalize = onScoreboardChange,
  playbackMode,
  onPlaybackModeChange,
  translations,
  language = 'zh-CN',
  autoGuideAllowed = true,
  mediaAvailable,
  onClipsChange,
  onToggleAll,
  outputs,
  onOutputsChange,
  onExport,
  onReset,
  saveError = false,
  onRetrySave,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onEditStart,
  onEditEnd,
}: {
  resumeClip?: string | null;
  onResumed?(): void;
  video: SelectedVideo;
  analysis: AnalysisResultV1;
  clips: readonly CustomRallyClip[];
  scoreboard?: ScoreboardPosition & { enabled: boolean };
  onScoreboardChange?: (value: ScoreboardPosition & { enabled: boolean }) => void;
  /** Automatic fit of a stored scoreboard into this video's frame; not a user edit. */
  onScoreboardNormalize?: (value: ScoreboardPosition & { enabled: boolean }) => void;
  playbackMode: CustomPlaybackMode;
  onPlaybackModeChange: (mode: CustomPlaybackMode) => void;
  translations: Messages;
  language?: Language;
  autoGuideAllowed?: boolean;
  mediaAvailable: boolean;
  onClipsChange: (clips: CustomRallyClip[]) => void;
  onToggleAll: (selected: boolean) => void;
  outputs: NonNullable<ExportRequest['outputs']>;
  onOutputsChange: (outputs: NonNullable<ExportRequest['outputs']>) => void;
  onExport: (outputs: NonNullable<ExportRequest['outputs']>) => void;
  onReset?: () => void;
  saveError?: boolean;
  onRetrySave?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onEditStart?: () => void;
  onEditEnd?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const scoreboardPlaneRef = useRef<HTMLDivElement>(null);
  const scoreboardDragRef = useRef<ScoreboardDrag | null>(null);
  const rallyScrollRef = useRef<HTMLDivElement>(null);
  const rallyTableRef = useRef<HTMLTableElement>(null);
  const rallyRowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const multiSelectRef = useRef<HTMLDivElement>(null);
  const multiSelectButtonRef = useRef<HTMLButtonElement>(null);
  const guideButtonRef = useRef<HTMLButtonElement>(null);
  const multiSelectId = useId();
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [onlySelected, setOnlySelected] = useState(false);
  const playbackCueTimerRef = useRef<number | null>(null);
  const playbackScrollFrameRef = useRef<number | null>(null);
  const playbackScrollTimeoutRef = useRef<number | null>(null);
  const playbackFrameRequestRef = useRef<number | null>(null);
  const playbackLocationSequenceRef = useRef(0);
  const lastPlaybackClipIdRef = useRef<string | null>(null);
  const playbackTickRef = useRef<() => void>(() => undefined);
  const currentTimeRef = useRef(0);
  const previewMetadata = analysis.source_video?.path === video.path ? analysis.source_video : analysis.video;
  const displayDimensions = scoreboardDisplayDimensions(previewMetadata);
  const previewAspect = displayDimensions.width / displayDimensions.height;
  const scoreboardStyle = scoreboard.style ?? 'classic';
  const scoreboardBaseWidth = scoreboardWidthFraction(scoreboardStyle);
  const scoreboardBaseHeight = scoreboardHeightFraction(previewAspect, scoreboardStyle);
  const scoreboardPreviewWidth = scoreboardPreviewWidthFraction(scoreboardStyle);
  const scoreboardPreviewHeight = scoreboardPreviewHeightFraction(previewAspect, scoreboardStyle);
  const scoreboardScaleLimit = Math.min(SCOREBOARD_MAX_SCALE, 1 / scoreboardPreviewWidth, 1 / scoreboardPreviewHeight);
  const scoreboardScale = Math.min(scoreboard.scale ?? 1, scoreboardScaleLimit);
  const scoreboardMaxX = Math.max(0, 1 - scoreboardPreviewWidth * scoreboardScale);
  const scoreboardMaxY = Math.max(0, 1 - scoreboardPreviewHeight * scoreboardScale);
  const nativeEnabled = window.ttcut?.platform === 'win32' && Boolean(window.ttcut.nativePreviewOpen);
  const browserPreview = useCompatiblePreview(videoRef, video.mediaUrl, previewMetadata.video_codec, nativeEnabled);
  // Monitor-only: kept out of the draft, history and export request, and back to 1x for another video.
  const [speedChoice, setSpeedChoice] = useState<{ source: string; speed: PreviewSpeed }>({ source: video.mediaUrl, speed: 1 });
  const speed = speedChoice.source === video.mediaUrl ? speedChoice.speed : 1;
  const speedPointerRef = useRef(false);
  const nativePreview = useNativePreview(video.mediaUrl, nativeEnabled, speed);
  const preview = nativeEnabled ? nativePreview : browserPreview;
  useEffect(() => {
    const player = videoRef.current;
    if (!player) return;
    // Swapping in a compatible preview reloads the element, which resets
    // playbackRate to defaultPlaybackRate.
    player.defaultPlaybackRate = speed;
    player.playbackRate = speed;
  }, [speed]);
  const [currentTime, setCurrentTime] = useState(0);
  const [currentEditingClipId, setCurrentEditingClipId] = useState<string | null>(null);
  const [playbackCue, setPlaybackCue] = useState<PlaybackCue | null>(null);
  const [toolMode, setToolMode] = useState<TimelineToolMode>(null);
  const [exportOptionsOpen, setExportOptionsOpen] = useState(false);
  const [multiSelectOpen, setMultiSelectOpen] = useState(false);
  const [bounceFilterValue, setBounceFilterValue] = useState('');
  const [resetConfirmation, setResetConfirmation] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const selectedCount = clips.filter((clip) => clip.selected).length;
  const visibleClips = useMemo(() => onlySelected ? clips.filter(clip => clip.selected) : clips, [onlySelected, clips]);
  const selectedScores = useMemo(() => resolvedSelectedClipScores(clips), [clips]);
  const selectedScoreClips = clips.filter((clip) => clip.selected);
  const activeScoreClip = selectedScoreClips.find((clip) => currentTime >= clip.start && currentTime < clip.end);
  // Outside a rally, show/edit the next selected rally's starting score (or the
  // final selected rally after the end). Opening at time zero must allow edits.
  const currentScoreClip = activeScoreClip
    ?? selectedScoreClips.find((clip) => clip.start > currentTime)
    ?? selectedScoreClips.at(-1);
  const currentScore = currentScoreClip ? selectedScores.get(currentScoreClip.clipId) : null;
  const leftName = scoreboardName(scoreboard.left_name, 'A');
  const rightName = scoreboardName(scoreboard.right_name, 'B');
  const showBounceCounts = hasBounceCounts(analysis);

  useEffect(() => {
    if (scoreboard.enabled && (scoreboard.x > scoreboardMaxX || scoreboard.y > scoreboardMaxY || (scoreboard.scale ?? 1) > scoreboardScaleLimit)) {
      onScoreboardNormalize({ ...scoreboard, scale: scoreboardScale, x: Math.min(scoreboard.x, scoreboardMaxX), y: Math.min(scoreboard.y, scoreboardMaxY) });
    }
  }, [scoreboard, scoreboardMaxX, scoreboardMaxY, scoreboardScale, scoreboardScaleLimit, onScoreboardNormalize]);

  const openGuide = useCallback(() => {
    const intent = preview.getPlaybackIntent();
    // Cancel queued playback as well as a currently playing media element.
    preview.seekTo(intent.time, false);
    videoRef.current?.pause();
    setToolMode(null);
    setMultiSelectOpen(false);
    setMoreOpen(false);
    setExportOptionsOpen(false);
    setGuideOpen(true);
  }, [preview.getPlaybackIntent, preview.seekTo]);

  useEffect(() => {
    if (autoGuideAllowed && !resetConfirmation && !guideOpen && !customGuidePreference.hasSeen()) openGuide();
  }, [autoGuideAllowed, resetConfirmation, guideOpen, openGuide]);

  const closeGuide = () => {
    customGuidePreference.markSeen();
    setGuideOpen(false);
  };

  useEffect(() => {
    if (!multiSelectOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !multiSelectRef.current?.contains(event.target)) {
        setMultiSelectOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [multiSelectOpen]);

  const applyBounceFilter = () => {
    if (!showBounceCounts || !/^(?:[1-9]|10)$/.test(bounceFilterValue)) return;
    onClipsChange(selectCustomClipsByBounceCount(
      clips, Number(bounceFilterValue), analysis.video.duration_seconds, analysis.video.fps,
    ));
    setMultiSelectOpen(false);
    multiSelectButtonRef.current?.focus();
  };

  const clearPlaybackScrollWait = useCallback(() => {
    if (playbackScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(playbackScrollFrameRef.current);
      playbackScrollFrameRef.current = null;
    }
    if (playbackScrollTimeoutRef.current !== null) {
      window.clearTimeout(playbackScrollTimeoutRef.current);
      playbackScrollTimeoutRef.current = null;
    }
  }, []);

  const cancelPlaybackLocation = useCallback(() => {
    playbackLocationSequenceRef.current += 1;
    clearPlaybackScrollWait();
    if (playbackCueTimerRef.current !== null) {
      window.clearTimeout(playbackCueTimerRef.current);
      playbackCueTimerRef.current = null;
    }
    setPlaybackCue(null);
  }, [clearPlaybackScrollWait]);

  const showPlaybackCue = useCallback((clipId: string, sequence: number) => {
    if (playbackLocationSequenceRef.current !== sequence) return;
    if (playbackCueTimerRef.current !== null) window.clearTimeout(playbackCueTimerRef.current);
    setPlaybackCue({ clipId, sequence });
    playbackCueTimerRef.current = window.setTimeout(() => {
      playbackCueTimerRef.current = null;
      if (playbackLocationSequenceRef.current === sequence) setPlaybackCue(null);
    }, PLAYBACK_CUE_DURATION_MS);
  }, []);

  const beginPlaybackLocation = useCallback((clipId: string) => {
    cancelPlaybackLocation();
    const sequence = playbackLocationSequenceRef.current;
    const scroll = rallyScrollRef.current;
    const targetRow = rallyRowRefs.current.get(clipId);
    const targetIndex = visibleClips.findIndex((clip) => clip.clipId === clipId);
    if (!scroll || !targetRow || targetIndex < 0) return;

    const rowOffsets = visibleClips.map((clip) => rallyRowRefs.current.get(clip.clipId)?.offsetTop ?? 0);
    const targetScrollTop = calculateRallyPlaybackScrollTop(
      targetIndex,
      rowOffsets,
      scroll.clientHeight,
      scroll.scrollHeight,
    );
    const targetTop = targetRow.offsetTop;
    const targetBottom = targetTop + targetRow.offsetHeight;
    const viewportTop = scroll.scrollTop;
    const viewportBottom = viewportTop + scroll.clientHeight;
    const fullyVisible = scroll.clientHeight > 0
      && targetRow.offsetHeight > 0
      && targetTop >= viewportTop - 1
      && targetBottom <= viewportBottom + 1;
    if (fullyVisible || scroll.clientHeight <= 0) {
      showPlaybackCue(clipId, sequence);
      return;
    }

    const prefersReducedMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      scroll.scrollTo({ top: targetScrollTop, behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    } catch {
      scroll.scrollTop = targetScrollTop;
    }

    const finish = () => {
      if (playbackLocationSequenceRef.current !== sequence) return;
      clearPlaybackScrollWait();
      if (Math.abs(scroll.scrollTop - targetScrollTop) > 1) scroll.scrollTop = targetScrollTop;
      showPlaybackCue(clipId, sequence);
    };

    if (prefersReducedMotion || Math.abs(scroll.scrollTop - targetScrollTop) <= 1) {
      finish();
      return;
    }

    let stableFrames = 0;
    const startedAt = performance.now();
    const checkScroll = () => {
      if (playbackLocationSequenceRef.current !== sequence) return;
      if (Math.abs(scroll.scrollTop - targetScrollTop) <= 1) stableFrames += 1;
      else stableFrames = 0;
      if (stableFrames >= 2 || performance.now() - startedAt >= PLAYBACK_SCROLL_TIMEOUT_MS) {
        finish();
        return;
      }
      playbackScrollFrameRef.current = window.requestAnimationFrame(checkScroll);
    };
    playbackScrollFrameRef.current = window.requestAnimationFrame(checkScroll);
    playbackScrollTimeoutRef.current = window.setTimeout(finish, PLAYBACK_SCROLL_TIMEOUT_MS);
  }, [cancelPlaybackLocation, clearPlaybackScrollWait, visibleClips, showPlaybackCue]);

  const locatePlaybackClip = useCallback((time: number, reason: 'continuous' | 'commit') => {
    const target = findPlaybackTargetClip(clips, time);
    if (!target) {
      lastPlaybackClipIdRef.current = null;
      if (reason === 'commit') cancelPlaybackLocation();
      return;
    }
    if (reason === 'continuous' && lastPlaybackClipIdRef.current === target.clipId) return;
    lastPlaybackClipIdRef.current = target.clipId;
    beginPlaybackLocation(target.clipId);
  }, [beginPlaybackLocation, cancelPlaybackLocation, clips]);

  const requestNextVideoFrame = useCallback(() => {
    const player = videoRef.current;
    if (!player || player.paused || player.ended) return;
    const requestVideoFrameCallback = player.requestVideoFrameCallback;
    if (typeof requestVideoFrameCallback !== 'function') return;
    playbackFrameRequestRef.current = requestVideoFrameCallback.call(player, () => {
      playbackFrameRequestRef.current = null;
      playbackTickRef.current();
      requestNextVideoFrame();
    });
  }, []);

  const stopVideoFrameTracking = useCallback(() => {
    const player = videoRef.current;
    if (playbackFrameRequestRef.current === null) return;
    if (player && typeof player.cancelVideoFrameCallback === 'function') {
      player.cancelVideoFrameCallback(playbackFrameRequestRef.current);
    }
    playbackFrameRequestRef.current = null;
  }, []);

  const startVideoFrameTracking = useCallback(() => {
    if (playbackFrameRequestRef.current === null) requestNextVideoFrame();
  }, [requestNextVideoFrame]);

  const updatePlaybackTime = useCallback((time: number) => {
    currentTimeRef.current = time;
    setCurrentTime(time);
    const target = findPlaybackTargetClip(clips, time);
    if (target) setCurrentEditingClipId(target.clipId);
  }, [clips]);

  const playback = useCustomPlayback({
    videoRef, preview, clips, mode: playbackMode, duration: analysis.video.duration_seconds,
    onModeChange: onPlaybackModeChange, onTime: updatePlaybackTime, onLocate: locatePlaybackClip,
  });
  playbackTickRef.current = () => playback.tick(false);
  nativePreview.onFrame.current = (event) => { setPlaying(!event.paused && !event.ended); playback.tick(); if (event.ended) playback.ended(); };

  useEffect(() => {
    if (!moreOpen && !exportOptionsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.tool-menu, .custom-export-launcher')) {
        setMoreOpen(false);
        setExportOptionsOpen(false);
      }
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [moreOpen, exportOptionsOpen]);

  useEffect(() => () => {
    stopVideoFrameTracking();
    cancelPlaybackLocation();
  }, [cancelPlaybackLocation, stopVideoFrameTracking]);

  useEffect(() => {
    if (!playbackCue) return;
    const target = findPlaybackTargetClip(clips, currentTimeRef.current);
    if (target?.clipId !== playbackCue.clipId) cancelPlaybackLocation();
  }, [cancelPlaybackLocation, clips, playbackCue]);

  const { seek, togglePlayback, playClip } = playback;
  useEffect(() => {
    if (!resumeClip) return;
    const clip = clips.find(candidate => candidate.clipId === resumeClip);
    if (clip) seek(clip.start, 'commit');
    onResumed?.();
  }, [resumeClip, clips, seek, onResumed]);

  useEffect(() => {
    setCurrentEditingClipId((clipId) => (
      clipId && clips.some((clip) => clip.clipId === clipId && clip.selected) ? clipId : null
    ));
  }, [clips]);

  const resizeClipAt = useCallback((clipId: string, edge: 'start' | 'end', time: number) => {
    const nextClips = resizeCustomClip(
      clips,
      clipId,
      edge,
      time,
      analysis.video.duration_seconds,
      analysis.video.fps,
      showBounceCounts ? analysis.bounce_times_seconds : undefined,
    );
    onClipsChange(nextClips);
    const resized = nextClips.find((clip) => clip.clipId === clipId);
    return resized ? resized[edge] : time;
  }, [analysis, clips, onClipsChange, showBounceCounts]);

  const addManualAt = useCallback((start: number, makeCurrent = false) => {
    const clipId = customClipId('manual');
    if (!clipId) return false;
    const nextClips = createManualCustomClip(
      clips,
      clipId,
      start,
      analysis.video.duration_seconds,
      showBounceCounts ? analysis.bounce_times_seconds : undefined,
    );
    if (!nextClips) return false;
    onClipsChange(nextClips);
    if (makeCurrent) setCurrentEditingClipId(clipId);
    return true;
  }, [analysis, clips, onClipsChange, showBounceCounts]);

  const splitClipAt = (clipId: string, time: number) => {
    const rightId = customClipId('split');
    if (!rightId) return false;
    const next = splitCustomClip(clips, clipId, time, rightId, analysis.video.fps, showBounceCounts ? analysis.bounce_times_seconds : undefined);
    if (!next) return false;
    const boundary = next.find((clip) => clip.clipId === rightId)!.start;
    playback.remapSplitTarget(clipId, rightId, boundary);
    const target = clips.find((clip) => clip.clipId === clipId)!;
    if (currentEditingClipId === clipId && currentTimeRef.current >= boundary && currentTimeRef.current < target.end) {
      setCurrentEditingClipId(rightId);
    }
    onClipsChange(next);
    return true;
  };

  useEffect(() => {
    const handleEditShortcut = (event: KeyboardEvent) => {
      if ((moreOpen || exportOptionsOpen) && event.key === 'Escape') {
        event.preventDefault();
        (moreOpen ? guideButtonRef : exportButtonRef).current?.focus();
        setMoreOpen(false);
        setExportOptionsOpen(false);
        return;
      }
      if (guideOpen || !autoGuideAllowed || resetConfirmation || event.isComposing || event.repeat || event.altKey || isEditableShortcutTarget(event.target)) return;
      if (event.key === '?' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        openGuide();
        return;
      }
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        setToolMode(null);
        return;
      }
      const isMac = window.ttcut?.platform === 'darwin';
      const modifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!modifier) return;
      const key = event.key.toLowerCase();
      const action = key === 'z' ? (event.shiftKey ? onRedo : onUndo)
        : !isMac && key === 'y' && !event.shiftKey ? onRedo : undefined;
      if (!action) return;
      event.preventDefault(); event.stopPropagation(); action();
    };
    window.addEventListener('keydown', handleEditShortcut, true);
    return () => window.removeEventListener('keydown', handleEditShortcut, true);
  }, [onUndo, onRedo, resetConfirmation, guideOpen, autoGuideAllowed, moreOpen, exportOptionsOpen, openGuide]);

  useEffect(() => {
    const handleSpace = (event: KeyboardEvent) => {
      if (guideOpen || !autoGuideAllowed || resetConfirmation) return;
      if (event.target instanceof HTMLElement && event.target.closest('.custom-scoreboard input, .custom-export-launcher, .tool-menu, .custom-multi-select-card, select, dialog')) return;
      if (event.isComposing || (event.code !== 'Space' && event.key !== ' ')) return;
      // Own Space before row handlers and native button/checkbox activation.
      // Consume keyup and repeats too: neither should activate a focused tool.
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'keydown' && !event.repeat) togglePlayback();
    };
    window.addEventListener('keydown', handleSpace, true);
    window.addEventListener('keyup', handleSpace, true);
    return () => {
      window.removeEventListener('keydown', handleSpace, true);
      window.removeEventListener('keyup', handleSpace, true);
    };
  }, [togglePlayback, resetConfirmation, guideOpen, autoGuideAllowed]);

  useEffect(() => {
    const handleBoundaryShortcut = (event: KeyboardEvent) => {
      if (guideOpen || !autoGuideAllowed || resetConfirmation) return;
      if (event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || isEditableShortcutTarget(event.target)
        || (event.code !== 'KeyA' && event.code !== 'KeyD')
        || toolMode === 'delete' || toolMode === 'razor') return;

      if (toolMode === 'add' && event.code === 'KeyA') {
        event.preventDefault();
        event.stopPropagation();
        addManualAt(currentTimeRef.current, true);
        return;
      }

      if (!currentEditingClipId) return;
      event.preventDefault();
      event.stopPropagation();
      resizeClipAt(currentEditingClipId, event.code === 'KeyA' ? 'start' : 'end', currentTimeRef.current);
    };
    window.addEventListener('keydown', handleBoundaryShortcut, true);
    return () => window.removeEventListener('keydown', handleBoundaryShortcut, true);
  }, [addManualAt, currentEditingClipId, resizeClipAt, toolMode, resetConfirmation, guideOpen, autoGuideAllowed]);

  const toggleTool = (nextTool: Exclude<TimelineToolMode, null>) => {
    setToolMode((active) => active === nextTool ? null : nextTool);
  };

  const updateExportOutputs = (nextOutputs: NonNullable<ExportRequest['outputs']>) => {
    onOutputsChange({ ...nextOutputs, combined_video: !nextOutputs.rally_videos && !nextOutputs.premiere_xml });
  };

  const updateScore = (clipId: string, side: keyof ScoreboardScore, value: number) => {
    if (!Number.isInteger(value) || value < 0 || value > 999) return;
    const inherited = selectedScores.get(clipId) ?? { left: 0, right: 0 };
    onClipsChange(clips.map((clip) => clip.clipId === clipId
      ? { ...clip, score: { ...inherited, [side]: value } }
      : clip));
  };

  const updateWinner = (clipId: string, winner: 'left' | 'right') => {
    const index = clips.findIndex(clip => clip.clipId === clipId);
    if (index < 0) return;
    if (clips[index]?.winner !== winner) onClipsChange(clips.map(clip => clip.clipId === clipId ? { ...clip, winner } : clip));
    const next = clips.slice(index + 1).find(clip => clip.selected);
    if (next) playClip(next);
  };

  const moveScoreboard = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = scoreboardDragRef.current;
    const plane = scoreboardPlaneRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !plane) return;
    const bounds = plane.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const deltaX = (event.clientX - drag.startX) / bounds.width;
    const deltaY = (event.clientY - drag.startY) / bounds.height;
    if (!drag.corner) {
      onScoreboardChange({ ...scoreboard,
        x: Math.max(0, Math.min(1 - scoreboardPreviewWidth * drag.scale, drag.x + deltaX)),
        y: Math.max(0, Math.min(1 - scoreboardPreviewHeight * drag.scale, drag.y + deltaY)),
      });
      return;
    }
    const fromRight = drag.corner.endsWith('right');
    const fromBottom = drag.corner.startsWith('bottom');
    const anchorX = fromRight ? drag.x : drag.x + scoreboardBaseWidth * drag.scale;
    const anchorY = fromBottom ? drag.y : drag.y + scoreboardBaseHeight * drag.scale;
    const vectorX = (fromRight ? 1 : -1) * scoreboardBaseWidth;
    const vectorY = (fromBottom ? 1 : -1) * scoreboardBaseHeight;
    const requestedScale = drag.scale + (deltaX * vectorX + deltaY * vectorY) / (vectorX * vectorX + vectorY * vectorY);
    const maxScale = Math.min(
      SCOREBOARD_MAX_SCALE,
      (fromRight ? 1 - anchorX : anchorX) / scoreboardPreviewWidth,
      (fromBottom ? 1 - anchorY : anchorY) / scoreboardPreviewHeight,
    );
    const scale = Math.max(SCOREBOARD_MIN_SCALE, Math.min(maxScale, requestedScale));
    onScoreboardChange({ ...scoreboard, scale,
      x: Math.max(0, Math.min(1 - scoreboardPreviewWidth * scale, fromRight ? anchorX : anchorX - scoreboardBaseWidth * scale)),
      y: Math.max(0, Math.min(1 - scoreboardPreviewHeight * scale, fromBottom ? anchorY : anchorY - scoreboardBaseHeight * scale)),
    });
  };

  const mac = window.ttcut?.platform === 'darwin';
  const combined = !outputs.rally_videos && !outputs.premiere_xml;
  const exportLabel = combined ? translations.exportVideo
    : outputs.rally_videos && outputs.premiere_xml ? translations.exportBoth
    : outputs.rally_videos ? translations.exportClips : translations.exportXml;
  const modeLabels = { source: translations.sourcePlayback, rallies: translations.rallyPlayback, loop: translations.loopPlayback };
  const toolHints = { add: translations.addManualRally, delete: translations.deleteRally, razor: translations.razorTool, zoom: translations.zoomTimeline };
  return (
    <div className={`custom-cut-page${nativeEnabled ? ' native-monitor' : ''}`}>
      {saveError && <div className="notice" role="alert">{translations.customSaveFailed}<button className="text-button" type="button" onClick={onRetrySave}>{translations.retry}</button></div>}
      <div className="custom-workspace" onContextMenu={(event) => { event.preventDefault(); setToolMode(null); }}>
        <section className="custom-rally-list" aria-label={translations.rally}>
          <div className="table-tools">
            <div className="custom-list-selection"><strong>{`${selectedCount} / ${clips.length}`}</strong><span>{translations.rally}</span></div>
            <div className="custom-list-actions">
              <div ref={multiSelectRef} className="custom-multi-select" onBlur={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMultiSelectOpen(false);
              }} onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                setMultiSelectOpen(false);
                multiSelectButtonRef.current?.focus();
              }}>
                <button ref={multiSelectButtonRef} className="text-button" type="button" aria-haspopup="dialog" aria-expanded={multiSelectOpen} aria-controls={multiSelectOpen ? multiSelectId : undefined} onClick={() => setMultiSelectOpen((open) => !open)}>{translations.multiSelect}</button>
                {multiSelectOpen && <div id={multiSelectId} className="custom-multi-select-card" role="dialog" aria-label={translations.multiSelectOptions}>
                  <button className="custom-multi-select-all" type="button" onClick={() => {
                    onToggleAll(true);
                    setMultiSelectOpen(false);
                    multiSelectButtonRef.current?.focus();
                  }}>{translations.selectAll}</button>
                  <label className="export-checkbox">
                    <input type="checkbox" checked={onlySelected} onChange={event => setOnlySelected(event.target.checked)} />
                    <span className="export-checkbox-control" aria-hidden="true" />
                    <span className="export-checkbox-text">{translations.onlySelected}</span>
                  </label>
                  <form className="custom-bounce-filter" onSubmit={(event) => { event.preventDefault(); applyBounceFilter(); }}>
                    <label><span>{translations.threshold}</span><span aria-hidden="true">≥</span><input type="text" inputMode="numeric" pattern="([1-9]|10)" maxLength={2} required aria-label={translations.bounceFilterInput} aria-describedby={`${multiSelectId}-hint`} placeholder="1–10" value={bounceFilterValue} disabled={!showBounceCounts} onChange={(event) => {
                      const value = event.currentTarget.value;
                      if (/^(?:[1-9]|10)?$/.test(value)) setBounceFilterValue(value);
                    }} onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                      event.preventDefault();
                      applyBounceFilter();
                    }} /></label>
                    <small id={`${multiSelectId}-hint`}>{showBounceCounts ? translations.bounceFilterHint : translations.bounceFilterUnavailable}</small>
                  </form>
                </div>}
              </div>
              <button className="text-button" type="button" onClick={() => { setMultiSelectOpen(false); setOnlySelected(false); onToggleAll(false); }}>{translations.clearAll}</button>
            </div>
          </div>
          {onlySelected && <button type="button" className="filter-pill" onClick={() => setOnlySelected(false)}>{translations.onlySelected}<Icon name="close" size={14} /></button>}
          <div className="custom-rally-scroll-shell">
            <div ref={rallyScrollRef} id="custom-rally-scroll" className="table-scroll">
              <table ref={rallyTableRef} className="custom-rally-table"><tbody>{visibleClips.map((clip) => (
                <tr
                  key={clip.clipId}
                  ref={(row) => { if (row) rallyRowRefs.current.set(clip.clipId, row); else rallyRowRefs.current.delete(clip.clipId); }}
                  className={[currentEditingClipId === clip.clipId ? 'current-preview' : '', playbackMode === 'loop' && playback.loopClipId === clip.clipId ? 'is-loop-target' : '', playbackCue?.clipId === clip.clipId ? `is-playback-cue playback-cue-${playbackCue.sequence % 2 === 0 ? 'even' : 'odd'}` : ''].filter(Boolean).join(' ') || undefined}
                  data-playback-cue={playbackCue?.clipId === clip.clipId ? 'true' : undefined}
                  data-loop-target={playbackMode === 'loop' && playback.loopClipId === clip.clipId ? 'true' : undefined}
                  tabIndex={0}
                  onClick={() => playClip(clip)}
                  onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  playClip(clip);
                }}
                >
                  <td colSpan={4} className="custom-rally-cell">
                    <div className="custom-rally-row-content">
                      <div className="custom-rally-check" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                        <label className="rally-checkbox">
                          <input type="checkbox" aria-label={`${translations.rally} ${clip.rallyIndex}`} checked={clip.selected} onChange={(event) => onClipsChange(setCustomClipSelected(clips, clip.clipId, event.currentTarget.checked, analysis.video.duration_seconds, analysis.video.fps))} />
                          <span className="rally-checkbox-control" aria-hidden="true" />
                        </label>
                      </div>
                      <div>
                        <div className="custom-rally-meta"><strong>{translations.rally} {clip.rallyIndex}</strong>{showBounceCounts && <span title={clip.bounceCount === null ? translations.manualBounceUnavailable : undefined}>{translations.strokes} {clip.bounceCount ?? '—'}</span>}</div>
                        <div className="custom-rally-times"><span>{formatCustomClipTime(clip.start)}</span><span>{formatCustomClipDuration(clip.start, clip.end)}</span><span>{formatCustomClipTime(clip.end)}</span></div>
                      </div>
                    </div>
                  </td>
                </tr>
              ))}</tbody></table>
            </div>
            <RallyScrollbar scrollRef={rallyScrollRef} contentRef={rallyTableRef} />
          </div>
        </section>

        <div className="custom-workspace-right">
          <div className="custom-monitor-slot"><div className="custom-monitor">
            {preview.status !== 'ready' && <div className="custom-preview-status" role={preview.status === 'failed' ? 'alert' : 'status'}>
              <span>{preview.status === 'preparing' ? (nativeEnabled ? translations.previewOpening : translations.previewPreparing) : `${translations.previewFailed}${preview.error ? ` (${preview.error})` : ''}`}</span>
              {preview.status === 'failed' && <button type="button" onClick={preview.retry}>{translations.previewRetry}</button>}
            </div>}
            {nativeEnabled ? <NativePreviewSurface preview={nativePreview} label={translations.togglePlayback} onToggle={togglePlayback}
              scoreboard={{ enabled: scoreboard.enabled, style: scoreboardStyle, winnerEnabled: Boolean(activeScoreClip), x: Math.min(scoreboard.x, scoreboardMaxX), y: Math.min(scoreboard.y, scoreboardMaxY), scale: scoreboardScale, aspect: previewAspect, left: currentScore?.left ?? 0, right: currentScore?.right ?? 0, leftGames: currentScore?.left_games ?? 0, rightGames: currentScore?.right_games ?? 0, leftName, rightName, ...(currentScoreClip ? { clipId: currentScoreClip.clipId, ...(currentScoreClip.winner ? { winner: currentScoreClip.winner } : {}) } : {}) }}
              onWinner={updateWinner} onEdit={(clipId, field, value) => {
                if (field === 'leftName' || field === 'rightName') onScoreboardChange({ ...scoreboard, [field === 'leftName' ? 'left_name' : 'right_name']: value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 24).trim() });
                else updateScore(clipId, field === 'leftGames' ? 'left_games' : field === 'rightGames' ? 'right_games' : field, Number(value));
              }}
              onPosition={value => onScoreboardChange({ ...scoreboard, ...value })} />
              : <CompatibleVideo hdr={Boolean(analysis.video.native_video && analysis.video.native_video.hdr !== 'sdr')} ref={videoRef} src={preview.url} controls={false} preload={preview.url === video.mediaUrl ? 'metadata' : 'auto'} playsInline tabIndex={0} aria-label={translations.togglePlayback} onClick={togglePlayback} onLoadedMetadata={() => { lastPlaybackClipIdRef.current = null; playback.tick(); }} onPlay={() => { setPlaying(true); playback.tick(); startVideoFrameTracking(); }} onPause={() => { setPlaying(false); stopVideoFrameTracking(); }} onEnded={() => { setPlaying(false); stopVideoFrameTracking(); playback.ended(); }} onTimeUpdate={() => playback.tick()} onSeeked={() => playback.tick()} />}
            {!nativeEnabled && scoreboard.enabled && <div ref={scoreboardPlaneRef} className="custom-scoreboard-plane" style={{ '--source-aspect': String(previewAspect) } as React.CSSProperties}>
              <div className={`custom-scoreboard is-${scoreboardStyle}`} role="button" tabIndex={0} aria-label={translations.dragScoreboard} title={translations.dragScoreboard} style={{ '--scoreboard-aspect': scoreboardAspectRatio(scoreboardStyle), '--scoreboard-games-color': scoreboardGamesColor(scoreboardStyle), '--scoreboard-width': `${scoreboardBaseWidth * 100}%`, left: `${scoreboard.x * 100}%`, top: `${scoreboard.y * 100}%`, transform: `scale(${scoreboardScale})` } as React.CSSProperties} onClick={(event) => event.stopPropagation()} onPointerDown={(event) => {
                event.preventDefault(); event.stopPropagation(); (event.target as HTMLElement).setPointerCapture(event.pointerId);
                scoreboardDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: scoreboard.x, y: scoreboard.y, scale: scoreboardScale, corner: null };
              }} onPointerMove={moveScoreboard} onPointerUp={(event) => { if (scoreboardDragRef.current?.pointerId === event.pointerId) scoreboardDragRef.current = null; }} onPointerCancel={() => { scoreboardDragRef.current = null; }} onLostPointerCapture={() => { scoreboardDragRef.current = null; }} onKeyDown={(event) => {
                const delta = event.shiftKey ? 0.05 : 0.01;
                const next = { ...scoreboard };
                if (event.key === 'ArrowLeft') next.x = Math.max(0, next.x - delta);
                else if (event.key === 'ArrowRight') next.x = Math.min(scoreboardMaxX, next.x + delta);
                else if (event.key === 'ArrowUp') next.y = Math.max(0, next.y - delta);
                else if (event.key === 'ArrowDown') next.y = Math.min(scoreboardMaxY, next.y + delta);
                else return;
                event.preventDefault(); event.stopPropagation(); onScoreboardChange(next);
              }}>
                <ScoreboardFields key={currentScoreClip?.clipId ?? 'gap'} style={scoreboardStyle} names={[leftName, rightName]} score={currentScore ?? { left: 0, right: 0 }} enabled={Boolean(currentScoreClip)}
                  labels={{ name: translations.scoreboardEditName, games: translations.scoreboardGames, points: translations.scoreboardPoints }}
                  onEditStart={() => preview.seekTo(currentTimeRef.current, false)}
                  onName={(side, value) => onScoreboardChange({ ...scoreboard, [`${side}_name`]: value })}
                  onScore={(field, value) => { if (currentScoreClip) updateScore(currentScoreClip.clipId, field, value); }} />
                {(['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const).map((corner) => <span key={corner} className={`custom-scoreboard-resize-handle is-${corner}`} role="button" tabIndex={-1} aria-label={`${translations.resizeScoreboard} ${corner}`} onPointerDown={(event) => {
                  event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
                  scoreboardDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: scoreboard.x, y: scoreboard.y, scale: scoreboardScale, corner };
                }} />)}
              </div>
            </div>}
          </div></div>

          <div className="transport">
            <button type="button" className="timeline-tool play-button" aria-label={translations.togglePlayback} aria-keyshortcuts="Space" aria-pressed={playing} onClick={togglePlayback}>
              <Icon name={playing ? 'pause' : 'play'} size={18} />
              <ButtonHint label={translations.togglePlayback} keys="Space" />
            </button>
            <span className="transport-time">{formatCustomClipTime(currentTime)}<span> / {formatCustomClipTime(analysis.video.duration_seconds)}</span></span>
            <div className="playback-choice">
              <button className="playback-mode-toggle" type="button" title={playbackMode === 'source' ? translations.switchToRallyPlayback : playbackMode === 'rallies' ? translations.switchToLoopPlayback : translations.switchToSourcePlayback} onClick={() => playback.switchMode()}>{modeLabels[playbackMode]}</button>
              <label><Icon name="down" size={14} />
                <select aria-label={translations.playMode} value={playbackMode} onChange={event => playback.switchMode(event.target.value as CustomPlaybackMode)}>
                  {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            </div>
            <label className="playback-speed" title={translations.playbackSpeed}>
              <span aria-hidden="true">{speed}×</span><Icon name="down" size={14} />
              <select aria-label={translations.playbackSpeed} value={speed}
                onPointerDown={() => { speedPointerRef.current = true; }}
                onKeyDown={() => { speedPointerRef.current = false; }}
                onChange={event => {
                  setSpeedChoice({ source: video.mediaUrl, speed: Number(event.target.value) as PreviewSpeed });
                  // A focused select owns Space, A and D. Hand them back after a
                  // mouse choice; keyboard users keep focus to continue adjusting.
                  if (speedPointerRef.current) event.currentTarget.blur();
                  speedPointerRef.current = false;
                }}>
                {PREVIEW_SPEEDS.map(value => <option key={value} value={value}>{value}×</option>)}
              </select>
            </label>
            {scoreboard.enabled && !nativeEnabled && <div className="transport-winner" role="group" aria-label={translations.winnerTitle}>
              <span>{translations.winnerTitle}</span>
              {(['left', 'right'] as const).map(side => {
                const name = side === 'left' ? leftName : rightName;
                return <button type="button" className="custom-scoreboard-winner" key={side} disabled={!activeScoreClip} title={name}
                  aria-label={`${name} ${translations.scoreboardWinner}`} aria-pressed={activeScoreClip?.winner === side}
                  onClick={() => activeScoreClip && updateWinner(activeScoreClip.clipId, side)}>
                  {activeScoreClip?.winner === side && <Icon name="check" size={14} />}<span>{name}</span>
                </button>;
              })}
            </div>}
          </div>
          <CustomTimeline fitLabel={translations.fitTimeline} rallyLabel={translations.rally} clips={clips} duration={analysis.video.duration_seconds} fps={analysis.video.fps} currentTime={currentTime} currentEditingClipId={currentEditingClipId} timelineLabel={translations.timeline} resizeStartLabel={translations.resizeStart} resizeEndLabel={translations.resizeEnd} toolMode={toolMode} onSeek={seek} onScrubCancel={playback.cancelScrub} onPlayClip={playClip} onAddAt={addManualAt} onDeleteClip={(clipId) => onClipsChange(deleteCustomClip(clips, clipId))} onResize={resizeClipAt} onSplitClip={splitClipAt} onEditStart={onEditStart} onEditEnd={onEditEnd} scoreAnnotationLabel={translations.scoreAnnotated} />

          <div className="custom-timeline-actions">
            <div className="timeline-tool-buttons" role="group" aria-label={translations.timelineTools}>
              {(['add', 'razor', 'delete', 'zoom'] as const).map(tool =>
                <button key={tool} className={`timeline-tool tool-${tool}${toolMode === tool ? ' is-active' : ''}`}
                  type="button" aria-label={toolHints[tool]} aria-pressed={toolMode === tool} onClick={() => toggleTool(tool)}>
                  <Icon name={tool === 'delete' ? 'del' : tool === 'razor' ? 'split' : tool} />
                  <ButtonHint label={toolHints[tool]} keys={tool === 'zoom' ? (mac ? '⌘' : 'Ctrl') + (language === 'zh-CN' ? '+滚轮' : '+Scroll') : tool === 'add' && toolMode === tool ? 'A' : undefined} />
                </button>)}
              <button className={`timeline-tool scoreboard-tool${scoreboard.enabled ? ' is-active' : ''}`} type="button" aria-label={translations.addScoreboard} aria-pressed={scoreboard.enabled} onClick={() => onScoreboardChange({ ...scoreboard, enabled: !scoreboard.enabled })}>
                <Icon name="score" /><ButtonHint label={translations.addScoreboard} />
              </button>
              <button className="timeline-tool tool-undo" type="button" aria-label={translations.undoClipEdit} aria-keyshortcuts={mac ? 'Meta+Z' : 'Control+Z'} disabled={!canUndo} onClick={onUndo}>
                <Icon name="undo" /><ButtonHint label={translations.undoClipEdit} keys={mac ? '⌘Z' : 'Ctrl+Z'} />
              </button>
              <button className="timeline-tool" type="button" aria-label={translations.redoClipEdit} aria-keyshortcuts={mac ? 'Meta+Shift+Z' : 'Control+Y Control+Shift+Z'} disabled={!canRedo} onClick={onRedo}>
                <Icon name="redo" /><ButtonHint label={translations.redoClipEdit} keys={mac ? '⌘⇧Z' : 'Ctrl+Y'} />
              </button>
              <div className="tool-menu" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false); }}>
                <button ref={guideButtonRef} type="button" className="timeline-tool" aria-expanded={moreOpen} aria-label={translations.moreTools}
                  onClick={() => { setExportOptionsOpen(false); setMoreOpen(!moreOpen); }}>
                  <Icon name="more" />{!moreOpen && <ButtonHint label={translations.moreTools} />}
                </button>
                {moreOpen && <div className="more-panel">
                  <button type="button" className="custom-guide-trigger" aria-label={translations.customGuide.title} aria-haspopup="dialog" onClick={openGuide}><Icon name="guide" size={16} />{translations.customGuide.title}<kbd>?</kbd></button>
                  {onReset && <button type="button" onClick={() => { guideButtonRef.current?.focus(); setMoreOpen(false); setResetConfirmation(true); }}>
                    <Icon name="history" size={16} />{translations.resetCustomEdits}
                  </button>}
                </div>}
              </div>
            </div>
            {toolMode && <span className="tool-instruction">{toolHints[toolMode]} · {language === 'zh-CN' ? 'Esc 或右键退出' : 'Esc or right-click to exit'}</span>}
            <div className="custom-export-launcher" onBlur={event => {
              // Clicking label text blurs the trigger before the checkbox receives focus.
              if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setExportOptionsOpen(false);
            }}>
              <button className="primary floating-launch-start" type="button" disabled={!selectedCount || (combined && !mediaAvailable)} onClick={() => onExport({ combined_video: combined, rally_videos: outputs.rally_videos, premiere_xml: outputs.premiere_xml })}>{exportLabel}</button>
              <button type="button" className="primary export-toggle" aria-label={translations.outputMenu} aria-expanded={exportOptionsOpen} ref={exportButtonRef}
                onClick={() => { setMoreOpen(false); setExportOptionsOpen(!exportOptionsOpen); }}>
                <Icon name="down" size={18} />
              </button>
              {exportOptionsOpen && <div className="custom-export-options" role="group" aria-label={translations.customExportOptions}>
                <label className="export-checkbox">
                  <input type="checkbox" checked={combined} disabled={!mediaAvailable} onChange={() => updateExportOutputs({ combined_video: true, rally_videos: false, premiere_xml: false })} />
                  <span className="export-checkbox-control" aria-hidden="true" />
                  <span className="export-checkbox-text">{translations.mergedVideo}</span>
                </label>
                <label className="export-checkbox">
                  <input type="checkbox" checked={outputs.rally_videos} disabled={!mediaAvailable && !outputs.rally_videos} onChange={(event) => updateExportOutputs({ combined_video: false, rally_videos: event.currentTarget.checked, premiere_xml: outputs.premiere_xml })} />
                  <span className="export-checkbox-control" aria-hidden="true"><span className="export-checkbox-gloss" /></span>
                  <span className="export-checkbox-text">{translations.exportRallyVideos}</span>
                </label>
                <label className="export-checkbox">
                  <input type="checkbox" checked={outputs.premiere_xml} onChange={(event) => updateExportOutputs({ combined_video: false, rally_videos: outputs.rally_videos, premiere_xml: event.currentTarget.checked })} />
                  <span className="export-checkbox-control" aria-hidden="true"><span className="export-checkbox-gloss" /></span>
                  <span className="export-checkbox-text">{translations.exportPremiereXml}</span>
                </label>
                {(combined || outputs.rally_videos) && <PhoneSaveOption copy={translations.android} compact />}
                <div className="export-summary" aria-live="polite">
                  {combined ? `1 × ${translations.mergedVideo}` : [outputs.rally_videos && `${selectedCount} × ${translations.exportRallyVideos}`, outputs.premiere_xml && '1 × XML'].filter(Boolean).join(' + ')}
                </div>
              </div>}
            </div>
          </div>
        </div>
      </div>
      {guideOpen && autoGuideAllowed && <CustomEditingGuide copy={translations.customGuide} language={language} platform={window.ttcut?.platform ?? 'win32'} onClose={closeGuide} returnFocus={guideButtonRef} />}
      {resetConfirmation && <Modal onDismiss={() => setResetConfirmation(false)}>
        <div className="modal" role="dialog" aria-modal="true" aria-labelledby="custom-reset-title">
          <h2 id="custom-reset-title">{translations.resetCustomEdits}</h2>
          <p>{translations.resetCustomEditsConfirm}</p>
          <div><button className="secondary" type="button" onClick={() => setResetConfirmation(false)}>{translations.cancel}</button><button className="primary" type="button" onClick={() => { setResetConfirmation(false); onReset?.(); }}>{translations.resetCustomEdits}</button></div>
        </div>
      </Modal>}
    </div>
  );
}
