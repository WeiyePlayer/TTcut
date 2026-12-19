import { useEffect, useMemo, useRef, useState } from 'react';
import type { SelectedVideo } from '../shared/api';
import type { AnalysisResultV1, CutGroup } from '../shared/contracts';
import { formatTimestamp } from '../domain/time';
import { CompatibleVideo } from './CompatibleVideo';
import { ButtonHint, Icon } from './Icon';
import type { Messages } from './i18n';
import { NativePreviewSurface } from './NativePreviewSurface';
import { useCompatiblePreview } from './use-compatible-preview';
import { useCustomPlayback } from './use-custom-playback';
import { useNativePreview } from './use-native-preview';

const noop = () => undefined;

// Preview the same source ranges used for this selection without creating or editing a draft.
export function SelectionPreview({ video, analysis, groups, t }: {
  video: SelectedVideo;
  analysis: AnalysisResultV1;
  groups: CutGroup[];
  t: Messages;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const metadata = analysis.source_video?.path === video.path ? analysis.source_video : analysis.video;
  const useNative = window.ttcut.platform === 'win32' && Boolean(window.ttcut.nativePreviewOpen);
  const browser = useCompatiblePreview(videoRef, video.mediaUrl, metadata.video_codec, useNative);
  const native = useNativePreview(video.mediaUrl, useNative);
  const preview = useNative ? native : browser;
  const clips = useMemo(() => groups.map(({ start, end, rallyIds }, index) => ({
    clipId: String(index), source: 'detected' as const, sourceRallyId: rallyIds[0] ?? null, rallyIndex: index + 1,
    selected: true, start, end, defaultStart: start, defaultEnd: end, bounceCount: null,
  })), [groups]);
  const { playClip, tick, togglePlayback } = useCustomPlayback({
    videoRef, preview, clips, mode: 'rallies', duration: metadata.duration_seconds,
    onModeChange: noop, onTime: setTime, onLocate: noop,
  });
  native.onFrame.current = event => { setPlaying(!event.paused && !event.ended); tick(); };
  useEffect(() => {
    if (preview.status === 'ready' && clips[0]) playClip(clips[0]);
  }, [clips, playClip, preview.status]);
  useEffect(() => {
    const element = videoRef.current;
    if (!playing || !element?.requestVideoFrameCallback) return;
    let frame: number;
    const advance = () => { tick(false); frame = element.requestVideoFrameCallback(advance); };
    frame = element.requestVideoFrameCallback(advance);
    return () => element.cancelVideoFrameCallback(frame);
  }, [playing, tick]);
  useEffect(() => {
    const space = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || event.isComposing || document.querySelector('[aria-modal="true"]')) return;
      if (event.target instanceof HTMLElement && event.target.closest('button, input, select')) return;
      event.preventDefault();
      togglePlayback();
    };
    window.addEventListener('keydown', space);
    return () => window.removeEventListener('keydown', space);
  }, [togglePlayback]);
  return <section className="selection-preview" aria-label={t.previewSelection}>
    <div className="custom-monitor-slot"><div className="custom-monitor">
      {preview.status !== 'ready' && <div className="custom-preview-status" role="status">
        {preview.status === 'preparing' ? t.previewPreparing : t.previewFailed}
        {preview.status === 'failed' && <button onClick={preview.retry}>{t.previewRetry}</button>}
      </div>}
      {useNative ? <NativePreviewSurface preview={native} label={t.togglePlayback} onToggle={togglePlayback}
        scoreboard={{ enabled: false, x: 0, y: 0, scale: 1, aspect: metadata.width / metadata.height, left: 0, right: 0, leftName: '', rightName: '' }}
        onPosition={noop} onEdit={noop} onWinner={noop} /> :
        <CompatibleVideo ref={videoRef} src={preview.url} hdr={Boolean(metadata.native_video && metadata.native_video.hdr !== 'sdr')}
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onTimeUpdate={() => tick()} onSeeked={() => tick()}
          onClick={togglePlayback} playsInline preload="auto" />}
    </div></div>
    <div className="transport">
      <button type="button" className="timeline-tool play-button" aria-label={t.togglePlayback} aria-keyshortcuts="Space" onClick={togglePlayback}>
        <Icon name={playing ? 'pause' : 'play'} size={18} /><ButtonHint label={t.togglePlayback} keys="Space" />
      </button>
      <span>{formatTimestamp(time)}</span>
      <div className="preview-ranges">{clips.map(clip => <button key={clip.clipId}
        aria-current={time >= clip.start && time < clip.end} onClick={() => playClip(clip)}
        title={`${formatTimestamp(clip.start)} – ${formatTimestamp(clip.end)}`}>{clip.rallyIndex}</button>)}</div>
    </div>
  </section>;
}
