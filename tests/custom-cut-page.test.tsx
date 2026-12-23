import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUSTOM_GUIDE_STORAGE_KEY } from '../src/renderer/custom-guide-preference';
import { calculateRallyPlaybackScrollTop, CustomCutPage, findPlaybackTargetClip } from '../src/renderer/CustomCutPage';
import type { AnalysisResultV1, ExportRequest, ScoreboardPosition, ScoreboardStyle } from '../src/shared/contracts';
import type { SelectedVideo } from '../src/shared/api';
import { setCustomClipSelected, type CustomRallyClip } from '../src/domain/custom-clips';
import type { CustomPlaybackMode } from '../src/domain/custom-playback';
import { messages } from '../src/renderer/i18n';

/** The custom editor's export button is named after what it will write. */
const EXPORT_BUTTON = /^Export (video|clips|XML)$/;

const analysis: AnalysisResultV1 = {
  schema_version: 1,
  video: { path: 'D:/match.mp4', duration_seconds: 10, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: 'aac', container: 'mp4' },
  rallies: [{ id: 'rally_001', index: 1, bounce_count: 3, start_time_seconds: 3, end_time_seconds: 4 }],
  bounce_times_seconds: [3.2, 3.8, 7.2, 7.9],
};

const video: SelectedVideo = { path: analysis.video.path, name: 'match.mp4', size: 1, mediaUrl: 'ttcut-media://match' };
const initialClips: CustomRallyClip[] = [{
  clipId: 'rally_001', source: 'detected', sourceRallyId: 'rally_001', rallyIndex: 1, bounceCount: 3,
  defaultStart: 3, defaultEnd: 4, start: 3, end: 4, selected: true,
}];

const playbackClips: CustomRallyClip[] = [
  { clipId: 'rally_001', source: 'detected', sourceRallyId: 'rally_001', rallyIndex: 1, bounceCount: 3, defaultStart: 1, defaultEnd: 2, start: 1, end: 2, selected: true },
  { clipId: 'rally_002', source: 'detected', sourceRallyId: 'rally_002', rallyIndex: 2, bounceCount: 4, defaultStart: 4, defaultEnd: 5, start: 4, end: 5, selected: true },
  { clipId: 'rally_003', source: 'detected', sourceRallyId: 'rally_003', rallyIndex: 3, bounceCount: 5, defaultStart: 7, defaultEnd: 8, start: 7, end: 8, selected: false },
  { clipId: 'rally_004', source: 'detected', sourceRallyId: 'rally_004', rallyIndex: 4, bounceCount: 6, defaultStart: 9, defaultEnd: 10, start: 9, end: 10, selected: true },
];

const continuousBoardAnalysis: AnalysisResultV1 = {
  schema_version: 3,
  video: analysis.video,
  rallies: [{
    id: 'rally_001', index: 1, bounce_count: 2,
    start_time_seconds: 3, end_time_seconds: 4,
  }],
  bounce_times_seconds: [3.2, 3.8],
  rally_recognition: {
    method: 'continuous_visibility', start_visible_seconds: 0.2, end_invisible_seconds: 0.5,
    board_count: {
      detector: 'blurball_trajectory_change', minimum_interval_seconds: 0.315,
      source_path: 'worker/ttcut_worker/blurball_bounce.py',
      source_sha256: 'e1e7674cd1209a6f4deffe5ff0e57633e2859605f031b1c012cb2d16c9f49ea8',
      landing_region: 'expanded_table', table_length_margin_cm: 35, table_width_margin_cm: 25,
    },
  },
};

function Harness() {
  const [playbackMode, setPlaybackMode] = useState<CustomPlaybackMode>('source');
  const [clips, setClips] = useState(initialClips);
  const [outputs, setOutputs] = useState<NonNullable<ExportRequest['outputs']>>({ combined_video: true, rally_videos: false, premiere_xml: false });
  return <CustomCutPage video={video} analysis={analysis} clips={clips} playbackMode={playbackMode} onPlaybackModeChange={setPlaybackMode} translations={messages('en')} mediaAvailable onClipsChange={setClips} onToggleAll={vi.fn()} outputs={outputs} onOutputsChange={setOutputs} onExport={vi.fn()} />;
}

function PlaybackHarness({ clips = playbackClips }: { clips?: CustomRallyClip[] }) {
  const [playbackMode, setPlaybackMode] = useState<CustomPlaybackMode>('source');
  const [currentClips, setCurrentClips] = useState(clips);
  const [outputs, setOutputs] = useState<NonNullable<ExportRequest['outputs']>>({ combined_video: true, rally_videos: false, premiere_xml: false });
  return <CustomCutPage video={video} analysis={analysis} clips={currentClips} playbackMode={playbackMode} onPlaybackModeChange={setPlaybackMode} translations={messages('en')} mediaAvailable onClipsChange={setCurrentClips} onToggleAll={vi.fn()} outputs={outputs} onOutputsChange={setOutputs} onExport={vi.fn()} />;
}

function ScoreboardHarness({ language = 'en', style = 'classic' }: { language?: 'en' | 'zh-CN'; style?: ScoreboardStyle }) {
  useLayoutEffect(() => {
    const monitor = document.querySelector('.custom-monitor video')!;
    Object.defineProperties(monitor, { readyState: { configurable: true, value: 4 }, paused: { configurable: true, value: false }, videoWidth: { configurable: true, value: 1280 }, videoHeight: { configurable: true, value: 720 } });
  }, []);
  const [clips, setClips] = useState(playbackClips);
  const [scoreboard, setScoreboard] = useState<ScoreboardPosition & { enabled: boolean }>({ enabled: false, x: 0.78, y: 0.04, style });
  return <CustomCutPage video={video} analysis={analysis} clips={clips} scoreboard={scoreboard} onScoreboardChange={setScoreboard} playbackMode="source" onPlaybackModeChange={vi.fn()} translations={messages(language)} mediaAvailable onClipsChange={setClips} onToggleAll={vi.fn()} outputs={{ combined_video: true, rally_videos: false, premiere_xml: false }} onOutputsChange={vi.fn()} onExport={vi.fn()} />;
}

function ContinuousBoardHarness() {
  const [clips, setClips] = useState<CustomRallyClip[]>([{ ...initialClips[0]!, bounceCount: 2 }]);
  const [playbackMode, setPlaybackMode] = useState<CustomPlaybackMode>('source');
  const [outputs, setOutputs] = useState<NonNullable<ExportRequest['outputs']>>({ combined_video: true, rally_videos: false, premiere_xml: false });
  return <CustomCutPage video={video} analysis={continuousBoardAnalysis} clips={clips} playbackMode={playbackMode} onPlaybackModeChange={setPlaybackMode} translations={messages('zh-CN')} mediaAvailable onClipsChange={setClips} onToggleAll={vi.fn()} outputs={outputs} onOutputsChange={setOutputs} onExport={vi.fn()} />;
}

function SelectionHarness({ result = analysis }: { result?: AnalysisResultV1 }) {
  const [clips, setClips] = useState(playbackClips);
  const [playbackMode, setPlaybackMode] = useState<CustomPlaybackMode>('source');
  const [outputs, setOutputs] = useState<NonNullable<ExportRequest['outputs']>>({ combined_video: true, rally_videos: false, premiere_xml: false });
  return <CustomCutPage video={video} analysis={result} clips={clips} playbackMode={playbackMode} onPlaybackModeChange={setPlaybackMode} translations={messages('zh-CN')} mediaAvailable onClipsChange={setClips} onToggleAll={(selected) => setClips((current) => selected
    ? current.reduce((next, clip) => setCustomClipSelected(next, clip.clipId, true, result.video.duration_seconds, result.video.fps), current)
    : current.map((clip) => ({ ...clip, selected: false })))} outputs={outputs} onOutputsChange={setOutputs} onExport={vi.fn()} />;
}

function setVideoTime(videoElement: HTMLVideoElement, time: number) {
  Object.defineProperty(videoElement, 'currentTime', { configurable: true, value: time, writable: true });
  fireEvent.timeUpdate(videoElement);
}

function mockRallyListGeometry() {
  const scroll = document.querySelector<HTMLDivElement>('#custom-rally-scroll');
  const rows = [...document.querySelectorAll<HTMLTableRowElement>('.custom-rally-table tbody tr')];
  if (!scroll) throw new Error('Missing rally scroll.');
  Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 128 });
  Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 256 });
  Object.defineProperty(scroll, 'scrollTop', { configurable: true, value: 0, writable: true });
  rows.forEach((row, index) => {
    Object.defineProperty(row, 'offsetTop', { configurable: true, value: index * 64 });
    Object.defineProperty(row, 'offsetHeight', { configurable: true, value: 64 });
  });
  return { scroll, rows };
}

beforeEach(() => window.localStorage.setItem(CUSTOM_GUIDE_STORAGE_KEY, '1'));
afterEach(() => cleanup());

function scoreCell(side: 'A' | 'B', kind: 'points' | 'games' = 'points') {
return screen.getByLabelText(`${side} ${kind} (scroll to adjust, double-click to edit)`, { selector: 'span' });
}
function editCell(cell: HTMLElement, value: string) {
  fireEvent.doubleClick(cell);
  const input = within(cell).getByRole('textbox');
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
}
function winner(side: 'A' | 'B') {
  return screen.getByRole('button', { name: `${side} wins this rally; add one point in the next rally` });
}

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('keeps the normal rally list and selection controls while toggling the overlay (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  const button = screen.getByRole('button', { name: 'Scoreboard' });
  expect(button.querySelector('svg path')).toBeInTheDocument();
  expect(button.compareDocumentPosition(screen.getByRole('button', { name: 'Sequential playback' })) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-pressed', 'true');
  expect(document.querySelectorAll('.custom-rally-table tbody tr')).toHaveLength(4);
  expect(screen.getByRole('checkbox', { name: 'Rally 3' })).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Multi-select' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Clear all' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Scoreboard settings' })).toBeNull();
  expect(document.querySelector('.custom-rally-table input[type="text"]')).toBeNull();
  expect(screen.getByRole('button', { name: /Drag the scoreboard/ })).toBeInTheDocument();
  expect(winner('A')).toBeDisabled();
  fireEvent.click(button);
  expect(screen.queryByRole('button', { name: /Drag the scoreboard/ })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Rally 3' })).not.toBeChecked();
});

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('scores and plays the next selected rally, replacing prior choices without double counting and staying on the last rally (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  setVideoTime(monitor, 1.5);
  fireEvent.click(winner('A'));
  expect(monitor.currentTime).toBe(4);
  expect(scoreCell('A')).toHaveTextContent('1');
  setVideoTime(monitor, 1.5);
  expect(winner('A')).toHaveAttribute('aria-pressed', 'true');
  expect(scoreCell('A')).toHaveTextContent('0');
  fireEvent.click(winner('A'));
  expect(monitor.currentTime).toBe(4);
  expect(scoreCell('A')).toHaveTextContent('1');
  expect(scoreCell('B')).toHaveTextContent('0');
  setVideoTime(monitor, 1.5);
  fireEvent.click(winner('B'));
  expect(monitor.currentTime).toBe(4);
  setVideoTime(monitor, 1.5);
  expect(winner('A')).toHaveAttribute('aria-pressed', 'false');
  expect(winner('B')).toHaveAttribute('aria-pressed', 'true');
  setVideoTime(monitor, 4.5);
  expect(scoreCell('A')).toHaveTextContent('0');
  expect(scoreCell('B')).toHaveTextContent('1');
  fireEvent.click(winner('A'));
  expect(monitor.currentTime).toBe(9);
  expect(scoreCell('A')).toHaveTextContent('1');
  expect(scoreCell('B')).toHaveTextContent('1');
  fireEvent.click(winner('B'));
  expect(monitor.currentTime).toBe(9);
  expect(scoreCell('B')).toHaveTextContent('1');
});

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('edits all four numbers before the first rally, between rallies, and after the final rally (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  // The editor initially opens at zero, outside the first selected rally.
  editCell(scoreCell('A', 'games'), '1');
  editCell(scoreCell('B', 'games'), '2');
  editCell(scoreCell('A'), '4');
  editCell(scoreCell('B'), '3');
  expect(winner('A')).toBeDisabled();
  setVideoTime(monitor, 1.5);
  expect(scoreCell('A', 'games')).toHaveTextContent('1');
  expect(scoreCell('B', 'games')).toHaveTextContent('2');
  expect(scoreCell('A')).toHaveTextContent('4');
  expect(scoreCell('B')).toHaveTextContent('3');
  setVideoTime(monitor, 3);
  editCell(scoreCell('A'), '6');
  setVideoTime(monitor, 4.5);
  expect(scoreCell('A')).toHaveTextContent('6');
  setVideoTime(monitor, 1.5);
  expect(scoreCell('A')).toHaveTextContent('4');
  // An unselected rally must not receive the correction intended for the next selected one.
  setVideoTime(monitor, 7.5);
  editCell(scoreCell('B'), '8');
  setVideoTime(monitor, 10);
  expect(scoreCell('B')).toHaveTextContent('8');
  editCell(scoreCell('A'), '9');
  setVideoTime(monitor, 9.5);
  expect(scoreCell('A')).toHaveTextContent('9');
});

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('pauses on double-click so a playing rally cannot remove the score editor (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  setVideoTime(monitor, 1.9);
  const pause = vi.spyOn(monitor, 'pause');
  fireEvent.doubleClick(scoreCell('A'));
  expect(pause).toHaveBeenCalled();
  const input = within(scoreCell('A')).getByRole('textbox');
  fireEvent.change(input, { target: { value: '9' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(scoreCell('A')).toHaveTextContent('0');
  pause.mockRestore();
});

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('continues from manual scores and adjusts both columns by wheel without automatic game rules (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  setVideoTime(monitor, 1.5);
  editCell(scoreCell('A'), '11');
  editCell(scoreCell('B'), '3');
  fireEvent.wheel(scoreCell('A', 'games'), { deltaY: -100 });
  fireEvent.wheel(scoreCell('B', 'games'), { deltaY: 100 });
  fireEvent.click(winner('A'));
  setVideoTime(monitor, 4.5);
  expect(scoreCell('A')).toHaveTextContent('12');
  expect(scoreCell('B')).toHaveTextContent('3');
  expect(scoreCell('A', 'games')).toHaveTextContent('1');
  expect(scoreCell('B', 'games')).toHaveTextContent('0');
  fireEvent.wheel(scoreCell('A'), { deltaY: 100 });
  fireEvent.click(winner('B'));
  setVideoTime(monitor, 9.5);
  expect(scoreCell('A')).toHaveTextContent('11');
  expect(scoreCell('B')).toHaveTextContent('4');
  // An earlier correction does not overwrite a later explicit score anchor.
  setVideoTime(monitor, 1.5);
  editCell(scoreCell('A'), '8');
  setVideoTime(monitor, 9.5);
  expect(scoreCell('A')).toHaveTextContent('11');
});

it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('edits Unicode names on the overlay and normalizes leading zeros and empty scores (%s)', (style) => {
  render(<ScoreboardHarness style={style} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  setVideoTime(document.querySelector<HTMLVideoElement>('.custom-monitor video')!, 1.5);
  fireEvent.doubleClick(scoreCell('A'));
  const input = within(scoreCell('A')).getByRole<HTMLInputElement>('textbox');
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(1);
  fireEvent.change(input, { target: { value: '01' } });
  expect(input).toHaveValue('1');
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(scoreCell('A')).toHaveTextContent('0');
  editCell(scoreCell('A'), '2');
  expect(scoreCell('A')).toHaveTextContent('2');
  editCell(screen.getByLabelText('A name (double-click to edit)'), '王楚钦 Wang');
  expect(screen.getByLabelText('王楚钦 Wang name (double-click to edit)')).toHaveTextContent('王楚钦 Wang');
});

it('moves the scoreboard within the video frame when dragged', () => {
  render(<ScoreboardHarness />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  setVideoTime(document.querySelector<HTMLVideoElement>('.custom-monitor video')!, 1.5);
  const board = screen.getByRole('button', { name: /Drag the scoreboard/ });
  const plane = document.querySelector<HTMLDivElement>('.custom-scoreboard-plane')!;
  vi.spyOn(plane, 'getBoundingClientRect').mockReturnValue({ width: 1000, height: 500 } as DOMRect);
  Object.defineProperty(board, 'setPointerCapture', { value: vi.fn() });
  fireEvent.pointerDown(board, { pointerId: 1, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(board, { pointerId: 1, clientX: 120, clientY: 120 });
  expect(parseFloat(board.style.left)).toBeCloseTo(68.08, 2);
  expect(board).toHaveStyle({ top: '8%' });
});

it('retains name, game and point editing and next-rally scoring in the red-blue layout', () => {
  render(<ScoreboardHarness style="red-blue" />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  const board = screen.getByRole('button', { name: /Drag the scoreboard/ });
  expect(board).toHaveClass('is-red-blue');
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  editCell(scoreCell('A', 'games'), '2');
  editCell(scoreCell('A'), '9');
  fireEvent.wheel(scoreCell('B'), { deltaY: -1 });
  expect(scoreCell('B')).toHaveTextContent('1');
  setVideoTime(monitor, 1.5);
  fireEvent.click(winner('A'));
  expect(monitor.currentTime).toBe(4);
  expect(scoreCell('A')).toHaveTextContent('10');
  expect(scoreCell('A', 'games')).toHaveTextContent('2');
  editCell(screen.getByLabelText('A name (double-click to edit)', { selector: 'span' }), '红方');
  expect(screen.getByLabelText('红方 points (scroll to adjust, double-click to edit)', { selector: 'span' })).toHaveTextContent('10');
  const plane = document.querySelector<HTMLDivElement>('.custom-scoreboard-plane')!;
  vi.spyOn(plane, 'getBoundingClientRect').mockReturnValue({ width: 1000, height: 500 } as DOMRect);
  Object.defineProperty(board, 'setPointerCapture', { value: vi.fn() });
  fireEvent.pointerDown(board, { pointerId: 4, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(board, { pointerId: 4, clientX: 1000, clientY: 500 });
  fireEvent.pointerUp(board, { pointerId: 4 });
  expect(parseFloat(board.style.left)).toBeCloseTo(79);
  expect(parseFloat(board.style.top)).toBeCloseTo(69.315, 2);
  const handle = board.querySelector<HTMLElement>('.custom-scoreboard-resize-handle.is-bottom-right')!;
  Object.defineProperty(handle, 'setPointerCapture', { value: vi.fn() });
  fireEvent.pointerDown(handle, { pointerId: 5, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(handle, { pointerId: 5, clientX: 1000, clientY: 500 });
  expect(Number(board.style.transform.match(/scale\(([^)]+)\)/)?.[1])).toBeCloseTo(1);
});

it('resizes the scoreboard proportionally from a corner', () => {
  render(<ScoreboardHarness />);
  fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
  setVideoTime(document.querySelector<HTMLVideoElement>('.custom-monitor video')!, 1.5);
  const board = screen.getByRole('button', { name: /Drag the scoreboard/ });
  const handle = board.querySelector<HTMLElement>('.custom-scoreboard-resize-handle.is-bottom-right')!;
  const plane = document.querySelector<HTMLDivElement>('.custom-scoreboard-plane')!;
  vi.spyOn(plane, 'getBoundingClientRect').mockReturnValue({ width: 1000, height: 500 } as DOMRect);
  Object.defineProperty(handle, 'setPointerCapture', { value: vi.fn() });
  fireEvent.pointerDown(handle, { pointerId: 2, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(handle, { pointerId: 2, clientX: 62, clientY: 87 });
  const scale = Number(board.style.transform.match(/scale\(([^)]+)\)/)?.[1]);
  expect(scale).toBeCloseTo(0.85, 1);
  expect(parseFloat(board.style.left)).toBeCloseTo(68.08, 2);
  expect(board).toHaveStyle({ top: '4%' });
});

it.each(['.custom-rally-table tr', '.custom-rally-table input', '.playback-mode-toggle', '.custom-monitor video', '.custom-multi-select button'])('reserves Space for transport while focused on %s', async (selector) => {
  render(<Harness />);
  const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  let paused = true;
  Object.defineProperties(monitor, {
    paused: { configurable: true, get: () => paused }, readyState: { configurable: true, value: 4 },
    videoWidth: { configurable: true, value: 1280 }, videoHeight: { configurable: true, value: 720 },
  });
  const play = vi.spyOn(monitor, 'play').mockImplementation(async () => { paused = false; });
  const pause = vi.spyOn(monitor, 'pause').mockImplementation(() => { paused = true; });
  try {
    await act(async () => { fireEvent.click(document.querySelector('.custom-rally-table tr')!); });
    monitor.currentTime = 3.5;
    const target = document.querySelector<HTMLElement>(selector)!;
    act(() => target.focus());
    expect(fireEvent.keyDown(target, { key: ' ', code: 'Space' })).toBe(false);
    expect(paused).toBe(true);
    expect(monitor.currentTime).toBe(3.5);
    expect(fireEvent.keyDown(target, { key: ' ', code: 'Space', repeat: true })).toBe(false);
    expect(fireEvent.keyUp(target, { key: ' ', code: 'Space' })).toBe(false);
    expect(paused).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.keyDown(target, { key: ' ', code: 'Space' }); fireEvent.keyUp(target, { key: ' ', code: 'Space' }); });
    expect(paused).toBe(false);
    expect(monitor.currentTime).toBe(3.5);
    expect(play).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('checkbox', { name: 'Rally 1' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Sequential playback' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Multi-select options' })).toBeNull();
  } finally { play.mockRestore(); pause.mockRestore(); }
});

it('filters the displayed rallies without changing which clips are exported', () => {
  render(<PlaybackHarness />);
  fireEvent.click(screen.getByRole('button', { name: 'Multi-select' }));
  const filter = screen.getByRole('checkbox', { name: 'Selected only' });
  fireEvent.click(filter);
  expect(screen.queryByRole('checkbox', { name: 'Rally 3' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Rally 1' })).toBeChecked();
  fireEvent.click(filter);
  expect(screen.getByRole('checkbox', { name: 'Rally 3' })).not.toBeChecked();
});

it('cycles named playback modes and marks the chosen loop clip only in the list', () => {
  render(<PlaybackHarness />);
  const button = screen.getByRole('button', { name: 'Sequential playback' });
  expect(button).toHaveAttribute('title', 'Switch to rally playback and skip gaps');
  expect(button).not.toHaveAttribute('aria-pressed');
  expect(button).toHaveTextContent('Sequential playback');
  expect(screen.getByRole('combobox', { name: 'Playback mode' })).toHaveValue('source');
  fireEvent.click(button);
  expect(button).toHaveAccessibleName('Rally playback');
  fireEvent.click(button);
  expect(button).toHaveAccessibleName('Loop playback');
  expect(button).toHaveAttribute('title', 'Switch to sequential playback');
  expect(document.querySelector('.custom-rally-table tr[data-loop-target="true"]')).toBe(document.querySelectorAll('.custom-rally-table tr')[0]);
  expect(document.querySelector('.timeline-clip[data-loop-target="true"]')).toBeNull();
  fireEvent.click(document.querySelectorAll('.custom-rally-table tr')[2]!);
  expect(document.querySelector('.custom-rally-table tr[data-loop-target="true"]')).toBe(document.querySelectorAll('.custom-rally-table tr')[2]);
  expect(document.querySelector('.timeline-clip[data-loop-target="true"]')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Rally 3' })).not.toBeChecked();
  fireEvent.pointerDown(document.querySelector('.timeline-clip[data-clip-id="rally_002"]')!, { button: 0 });
  expect(document.querySelector('.custom-rally-table tr[data-loop-target="true"]')).toBe(document.querySelectorAll('.custom-rally-table tr')[1]);
  expect(document.querySelector('.timeline-clip[data-loop-target="true"]')).toBeNull();
});

it('does not intercept composing Space and preserves Enter rally activation', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  try {
    render(<Harness />);
    const monitor = document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
    Object.defineProperties(monitor, { readyState: { value: 4 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 } });
    expect(fireEvent.keyDown(window, { key: ' ', code: 'Space', isComposing: true })).toBe(true);
    expect(fireEvent.keyUp(window, { key: ' ', code: 'Space', isComposing: true })).toBe(true);
    expect(play).not.toHaveBeenCalled();
    const row = document.querySelector('.custom-rally-table tr')!;
    await act(async () => { fireEvent.keyDown(row, { key: 'Enter' }); });
    expect(monitor.currentTime).toBe(3);
    expect(play).toHaveBeenCalledOnce();
  } finally { play.mockRestore(); }
});

it('shows board counts for continuous-visibility results that include bounce metadata', () => {
  render(<ContinuousBoardHarness />);
  expect(screen.getByText('板数 2')).toBeVisible();
});

describe('custom multi-select card', () => {
  it('opens from Multi-select and keeps Select all and Clear all behavior', () => {
    render(<SelectionHarness />);
    const trigger = screen.getByRole('button', { name: '多选' });
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: '多选选项' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getAllByRole('checkbox', { name: /回合/ }).every((input) => (input as HTMLInputElement).checked)).toBe(true);
    expect(screen.queryByRole('dialog', { name: '多选选项' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }));
    expect(screen.getAllByRole('checkbox', { name: /回合/ }).every((input) => !(input as HTMLInputElement).checked)).toBe(true);
  });

  it('applies inclusive board matches on Enter without changing playback or removing clips', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      render(<SelectionHarness />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      setVideoTime(monitor, 4.5);
      fireEvent.click(screen.getByRole('button', { name: '多选' }));
      const input = screen.getByRole('textbox', { name: '板数大于等于' });
      fireEvent.change(input, { target: { value: '5' } });
      expect(screen.getByText('3 / 4')).toBeVisible();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getAllByRole('checkbox', { name: /回合/ }).map((checkbox) => (checkbox as HTMLInputElement).checked)).toEqual([false, false, true, true]);
      expect(document.querySelectorAll('.custom-rally-table tbody tr')).toHaveLength(4);
      expect(monitor.currentTime).toBe(4.5);
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: '多选选项' })).toBeNull();
    } finally { play.mockRestore(); pause.mockRestore(); }
  });

  it('accepts only 1–10 integers, permits clearing, and ignores empty Enter', () => {
    render(<SelectionHarness />);
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    const input = screen.getByRole('textbox', { name: '板数大于等于' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: '多选选项' })).toBeVisible();
    for (const value of ['0', '11', '-1', '1.5', 'abc', '01']) {
      fireEvent.change(input, { target: { value } });
      expect(input).toHaveValue('');
    }
    fireEvent.change(input, { target: { value: '1' } });
    expect(input).toHaveValue('1');
    fireEvent.change(input, { target: { value: '10' } });
    expect(input).toHaveValue('10');
    fireEvent.change(input, { target: { value: '20' } });
    expect(input).toHaveValue('10');
    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('0 / 4')).toBeVisible();
  });

  it('closes on Escape, an outside click, or focus leaving the card', () => {
    render(<SelectionHarness />);
    const trigger = screen.getByRole('button', { name: '多选' });
    fireEvent.click(trigger);
    const input = screen.getByRole('textbox', { name: '板数大于等于' });
    act(() => input.focus());
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    act(() => screen.getByRole('textbox', { name: '板数大于等于' }).focus());
    act(() => screen.getByRole('button', { name: '取消全选' }).focus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('disables board filtering for old continuous results without board metadata', () => {
    const legacy: AnalysisResultV1 = {
      schema_version: 2, video: analysis.video,
      rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 3, end_time_seconds: 4 }],
      rally_recognition: { method: 'continuous_visibility', start_visible_seconds: .2, end_invisible_seconds: .5 },
    };
    render(<SelectionHarness result={legacy} />);
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    expect(screen.getByRole('textbox', { name: '板数大于等于' })).toBeDisabled();
    expect(screen.getByText('重新分析后可按板数筛选')).toBeVisible();
    expect(screen.getByRole('button', { name: '全选' })).toBeEnabled();
  });
});

it.each([true, false])('uses the codec of the selected playback file (original=%s)', async (original) => {
  const prepareVideoPreview = vi.fn(() => new Promise<string>(() => {}));
  vi.stubGlobal('ttcut', { platform: 'win32', prepareVideoPreview });
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = { ...analysis, source_video: { ...analysis.video, path: 'D:/original.MOV', video_codec: 'hevc' } };
    const selected = { ...video, path: original ? result.source_video.path : result.video.path };
    render(<CustomCutPage video={selected} analysis={result} clips={initialClips} playbackMode="source" onPlaybackModeChange={vi.fn()} translations={messages('en')} mediaAvailable onClipsChange={vi.fn()} onToggleAll={vi.fn()} outputs={{ combined_video: true, rally_videos: false, premiere_xml: false }} onOutputsChange={vi.fn()} onExport={vi.fn()} />);
    await act(async () => {});
    expect(prepareVideoPreview).toHaveBeenCalledTimes(original ? 1 : 0);
  } finally {
    cleanup(); pause.mockRestore(); warn.mockRestore(); vi.unstubAllGlobals();
  }
});

describe('monitor playback speed', () => {
  const monitor = () => document.querySelector<HTMLVideoElement>('.custom-monitor video')!;
  const speed = () => screen.getByRole('combobox', { name: 'Playback speed' });
  const page = (props: Partial<Parameters<typeof CustomCutPage>[0]> = {}) => <CustomCutPage video={video} analysis={analysis} clips={initialClips} playbackMode="source" onPlaybackModeChange={vi.fn()} translations={messages('en')} mediaAvailable onClipsChange={vi.fn()} onToggleAll={vi.fn()} outputs={{ combined_video: true, rally_videos: false, premiere_xml: false }} onOutputsChange={vi.fn()} onExport={vi.fn()} {...props} />;

  it('starts at 1x and applies each speed without moving or pausing the monitor', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      render(page());
      expect(speed()).toHaveValue('1');
      expect(within(speed()).getAllByRole('option').map((option) => option.textContent)).toEqual(['0.25×', '0.5×', '1×', '1.25×', '1.5×']);
      expect(monitor().playbackRate).toBe(1);
      setVideoTime(monitor(), 3.5);
      for (const value of [0.25, 0.5, 1.25, 1.5, 1]) {
        fireEvent.change(speed(), { target: { value: String(value) } });
        expect(speed()).toHaveValue(String(value));
        expect(monitor().playbackRate).toBe(value);
        // A reload (compatible preview) falls back to this rate instead of 1x.
        expect(monitor().defaultPlaybackRate).toBe(value);
      }
      expect(monitor().currentTime).toBe(3.5);
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
    } finally { play.mockRestore(); pause.mockRestore(); }
  });

  it('returns to 1x for another video and whenever the page is reopened', () => {
    const view = render(page());
    fireEvent.change(speed(), { target: { value: '0.5' } });
    view.rerender(page({ video: { ...video, mediaUrl: 'ttcut-media://other' } }));
    expect(speed()).toHaveValue('1');
    expect(monitor().playbackRate).toBe(1);
    fireEvent.change(speed(), { target: { value: '1.5' } });
    view.unmount();
    render(page());
    expect(speed()).toHaveValue('1');
    expect(monitor().playbackRate).toBe(1);
  });

  it('never reaches the draft, outputs or export request', () => {
    const onExport = vi.fn(), onClipsChange = vi.fn(), onOutputsChange = vi.fn(), onPlaybackModeChange = vi.fn();
    render(page({ onExport, onClipsChange, onOutputsChange, onPlaybackModeChange }));
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    fireEvent.change(speed(), { target: { value: '0.25' } });
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    expect(onExport).toHaveBeenCalledTimes(2);
    expect(onExport.mock.calls[1]).toEqual(onExport.mock.calls[0]);
    expect(onClipsChange).not.toHaveBeenCalled();
    expect(onOutputsChange).not.toHaveBeenCalled();
    expect(onPlaybackModeChange).not.toHaveBeenCalled();
  });

  it('hands the keyboard back after a mouse choice but keeps focus for keyboard users', () => {
    render(page());
    act(() => speed().focus());
    fireEvent.pointerDown(speed());
    fireEvent.change(speed(), { target: { value: '0.5' } });
    expect(speed()).not.toHaveFocus();
    act(() => speed().focus());
    fireEvent.keyDown(speed(), { key: 'ArrowDown' });
    fireEvent.change(speed(), { target: { value: '1' } });
    expect(speed()).toHaveFocus();
  });
});

it('shows the Windows preview error and retries in place', async () => {
  const prepareVideoPreview = vi.fn()
    .mockRejectedValueOnce(new Error("Error invoking remote method 'video:prepare-preview': Error: PREVIEW_VALIDATION_FAILED:VIDEO_TRUNCATED"))
    .mockResolvedValueOnce('ttcut-media://proxy');
  vi.stubGlobal('ttcut', { platform: 'win32', prepareVideoPreview });
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = { ...analysis, video: { ...analysis.video, video_codec: 'hevc' } };
    render(<CustomCutPage video={video} analysis={result} clips={initialClips} playbackMode="source" onPlaybackModeChange={vi.fn()} translations={messages('en')} mediaAvailable onClipsChange={vi.fn()} onToggleAll={vi.fn()} outputs={{ combined_video: true, rally_videos: false, premiere_xml: false }} onOutputsChange={vi.fn()} onExport={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('PREVIEW_VALIDATION_FAILED:VIDEO_TRUNCATED');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(prepareVideoPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('Preparing compatible preview');
  } finally {
    cleanup(); pause.mockRestore(); warn.mockRestore(); error.mockRestore(); vi.unstubAllGlobals();
  }
});

it('shows board counts for continuous-visibility results that include bounce metadata', () => {
  render(<ContinuousBoardHarness />);
  expect(screen.getByText('板数 2')).toBeVisible();
});

describe('custom multi-select card', () => {
  it('opens from Multi-select and keeps Select all and Clear all behavior', () => {
    render(<SelectionHarness />);
    const trigger = screen.getByRole('button', { name: '多选' });
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: '多选选项' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getAllByRole('checkbox', { name: /回合/ }).every((input) => (input as HTMLInputElement).checked)).toBe(true);
    expect(screen.queryByRole('dialog', { name: '多选选项' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }));
    expect(screen.getAllByRole('checkbox', { name: /回合/ }).every((input) => !(input as HTMLInputElement).checked)).toBe(true);
  });

  it('applies inclusive board matches on Enter without changing playback or removing clips', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      render(<SelectionHarness />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      setVideoTime(monitor, 4.5);
      fireEvent.click(screen.getByRole('button', { name: '多选' }));
      const input = screen.getByRole('textbox', { name: '板数大于等于' });
      fireEvent.change(input, { target: { value: '5' } });
      expect(screen.getByText('3 / 4')).toBeVisible();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getAllByRole('checkbox', { name: /回合/ }).map((checkbox) => (checkbox as HTMLInputElement).checked)).toEqual([false, false, true, true]);
      expect(document.querySelectorAll('.custom-rally-table tbody tr')).toHaveLength(4);
      expect(monitor.currentTime).toBe(4.5);
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: '多选选项' })).toBeNull();
    } finally { play.mockRestore(); pause.mockRestore(); }
  });

  it('accepts only 1–10 integers, permits clearing, and ignores empty Enter', () => {
    render(<SelectionHarness />);
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    const input = screen.getByRole('textbox', { name: '板数大于等于' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: '多选选项' })).toBeVisible();
    for (const value of ['0', '11', '-1', '1.5', 'abc', '01']) {
      fireEvent.change(input, { target: { value } });
      expect(input).toHaveValue('');
    }
    fireEvent.change(input, { target: { value: '1' } });
    expect(input).toHaveValue('1');
    fireEvent.change(input, { target: { value: '10' } });
    expect(input).toHaveValue('10');
    fireEvent.change(input, { target: { value: '20' } });
    expect(input).toHaveValue('10');
    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('0 / 4')).toBeVisible();
  });

  it('closes on Escape, an outside click, or focus leaving the card', () => {
    render(<SelectionHarness />);
    const trigger = screen.getByRole('button', { name: '多选' });
    fireEvent.click(trigger);
    const input = screen.getByRole('textbox', { name: '板数大于等于' });
    act(() => input.focus());
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    act(() => screen.getByRole('textbox', { name: '板数大于等于' }).focus());
    act(() => screen.getByRole('button', { name: '取消全选' }).focus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('disables board filtering for old continuous results without board metadata', () => {
    const legacy: AnalysisResultV1 = {
      schema_version: 2, video: analysis.video,
      rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 3, end_time_seconds: 4 }],
      rally_recognition: { method: 'continuous_visibility', start_visible_seconds: .2, end_invisible_seconds: .5 },
    };
    render(<SelectionHarness result={legacy} />);
    fireEvent.click(screen.getByRole('button', { name: '多选' }));
    expect(screen.getByRole('textbox', { name: '板数大于等于' })).toBeDisabled();
    expect(screen.getByText('重新分析后可按板数筛选')).toBeVisible();
    expect(screen.getByRole('button', { name: '全选' })).toBeEnabled();
  });
});

describe('playback rally location', () => {
  it.each(['list', 'timeline'])('plays the requested clip after delayed metadata from the %s', async (entry) => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    try {
      render(<PlaybackHarness />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      if (entry === 'list') fireEvent.click(document.querySelectorAll('.custom-rally-table tbody tr')[1]!);
      else fireEvent.pointerDown(document.querySelector('.timeline-clip[data-clip-id="rally_002"]')!, { button: 0 });
      expect(play).not.toHaveBeenCalled();
      Object.defineProperties(monitor, { readyState: { value: 2 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 } });
      await act(async () => { fireEvent.loadedMetadata(monitor); });
      expect(monitor.currentTime).toBe(4);
      expect(play).toHaveBeenCalledOnce();
    } finally { play.mockRestore(); }
  });

  it('matches only selected clips with half-open boundaries', () => {
    expect(findPlaybackTargetClip(playbackClips, 1)).toMatchObject({ clipId: 'rally_001' });
    expect(findPlaybackTargetClip(playbackClips, 1.999)).toMatchObject({ clipId: 'rally_001' });
    expect(findPlaybackTargetClip(playbackClips, 2)).toBeNull();
    expect(findPlaybackTargetClip(playbackClips, 7.5)).toBeNull();
    expect(findPlaybackTargetClip(playbackClips, Number.NaN)).toBeNull();
  });

  it('keeps the target below one preceding row and clamps the scroll range', () => {
    expect(calculateRallyPlaybackScrollTop(0, [0, 64, 128], 128, 256)).toBe(0);
    expect(calculateRallyPlaybackScrollTop(2, [0, 64, 128], 128, 256)).toBe(64);
    expect(calculateRallyPlaybackScrollTop(3, [0, 64, 128, 192], 128, 256)).toBe(128);
  });

  it('cues natural entry once, retriggers explicit jumps, and expires after 500ms', () => {
    vi.useFakeTimers();
    try {
      render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      setVideoTime(monitor, 1.25);
      expect(document.querySelector('[data-playback-cue="true"]')).toHaveAttribute('data-playback-cue', 'true');
      act(() => vi.advanceTimersByTime(500));
      expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();

      setVideoTime(monitor, 1.5);
      expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();
      fireEvent.click(document.querySelectorAll('.custom-rally-table tbody tr')[0]!);
      expect(document.querySelector('[data-playback-cue="true"]')).toHaveAttribute('data-playback-cue', 'true');
      act(() => vi.advanceTimersByTime(500));
      expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('does not cue while scrubbing and commits the final playhead position on release', () => {
    render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    const viewport = document.querySelector('.timeline-viewport') as HTMLDivElement;
    const playhead = screen.getByRole('slider', { name: 'Custom cut timeline' });
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 100 });
    Object.defineProperty(viewport, 'scrollLeft', { configurable: true, value: 0, writable: true });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 78, width: 100, height: 78, toJSON: () => ({}) });
    Object.defineProperty(playhead, 'setPointerCapture', { configurable: true, value: vi.fn() });

    fireEvent.pointerDown(playhead, { pointerId: 9, clientX: 0.12 });
    expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();
    setVideoTime(monitor, 1.4);
    expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();
    fireEvent.pointerUp(playhead, { pointerId: 9, clientX: 0.12 });
    expect(document.querySelector('[data-playback-cue="true"]')).toHaveAttribute('data-playback-cue', 'true');
  });

  it('waits for an offscreen target scroll and keeps only the latest location', () => {
    vi.useFakeTimers();
    try {
      render(<PlaybackHarness />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      const { scroll, rows } = mockRallyListGeometry();
      const scrollTo = vi.fn();
      Object.defineProperty(scroll, 'scrollTo', { configurable: true, value: scrollTo });

      setVideoTime(monitor, 9.25);
      expect(scrollTo).toHaveBeenCalledWith({ top: 128, behavior: 'smooth' });
      expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();

      scroll.scrollTop = 128;
      setVideoTime(monitor, 4.25);
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });
      expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();

      act(() => vi.advanceTimersByTime(800));
      expect(scroll.scrollTop).toBe(0);
      expect(document.querySelector('[data-playback-cue="true"]')).toBe(rows[1]);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('does not cue an unselected clip', () => {
    render(<PlaybackHarness clips={[playbackClips[2]!]} />);
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    setVideoTime(monitor, 7.5);
    expect(document.querySelector('[data-playback-cue="true"]')).toBeNull();
  });

  it('keeps the current editing rally through gaps and switches on the next selected clip', () => {
    render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    const clip = (id: string) => document.querySelector(`.timeline-clip[data-clip-id="${id}"]`);

    setVideoTime(monitor, 1.5);
    expect(clip('rally_001')).toHaveClass('current-editing');
    expect(clip('rally_001')).toHaveAttribute('aria-current', 'true');
    expect(clip('rally_002')).not.toHaveClass('current-editing');

    setVideoTime(monitor, 3);
    expect(clip('rally_001')).toHaveClass('current-editing');
    setVideoTime(monitor, 4.5);
    expect(clip('rally_002')).toHaveClass('current-editing');
    expect(clip('rally_001')).not.toHaveClass('current-editing');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Rally 2' }));
    expect(document.querySelector('.timeline-clip[aria-current="true"]')).toBeNull();
  });
});

describe('manual timeline tools', () => {
  it('sets current clip boundaries with A/D without changing playback and ignores unsafe key contexts', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
      const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
      setVideoTime(monitor, 1.5);
      fireEvent.keyDown(document.body, { code: 'KeyA', key: 'a' });
      expect(screen.getByRole('slider', { name: 'Resize clip start 1' })).toHaveAttribute('aria-valuenow', '1.5');

      setVideoTime(monitor, 1.8);
      fireEvent.keyDown(document.body, { code: 'KeyD', key: 'd' });
      expect(screen.getByRole('slider', { name: 'Resize clip end 1' })).toHaveAttribute('aria-valuenow', '1.8');

      setVideoTime(monitor, 1.6);
      fireEvent.keyDown(document.body, { code: 'KeyA', key: 'a', repeat: true });
      expect(screen.getByRole('slider', { name: 'Resize clip start 1' })).toHaveAttribute('aria-valuenow', '1.5');

      fireEvent.click(screen.getByRole('button', { name: 'Multi-select' }));
      const input = screen.getByRole('textbox', { name: 'Bounces at least' });
      fireEvent.keyDown(input, { code: 'KeyD', key: 'd' });
      expect(screen.getByRole('slider', { name: 'Resize clip end 1' })).toHaveAttribute('aria-valuenow', '1.8');

      fireEvent.click(screen.getByRole('button', { name: 'Delete rally' }));
      setVideoTime(monitor, 1.7);
      fireEvent.keyDown(document.body, { code: 'KeyD', key: 'd' });
      fireEvent.click(screen.getByRole('button', { name: 'Delete rally' }));
      expect(screen.getByRole('slider', { name: 'Resize clip end 1' })).toHaveAttribute('aria-valuenow', '1.8');
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
    } finally { play.mockRestore(); pause.mockRestore(); }
  });

  it('creates a one-second current rally with A and repeatedly adjusts its end with D', () => {
    render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));

    setVideoTime(monitor, 2.5);
    fireEvent.keyDown(document.body, { code: 'KeyA', key: 'a' });
    let manualClips = document.querySelectorAll<HTMLElement>('.timeline-clip[data-clip-id^="manual_"]');
    expect(manualClips).toHaveLength(1);
    expect(manualClips[0]).toHaveClass('current-editing');
    const manualRow = screen.getByRole('checkbox', { name: 'Rally 2' }).closest('tr')!;
    expect(within(manualRow).getByText('1.0s')).toBeVisible();

    setVideoTime(monitor, 3.2);
    fireEvent.keyDown(document.body, { code: 'KeyD', key: 'd' });
    expect(within(manualRow).getByText('0.7s')).toBeVisible();
    setVideoTime(monitor, 3.6);
    fireEvent.keyDown(document.body, { code: 'KeyD', key: 'd' });
    expect(within(manualRow).getByText('1.1s')).toBeVisible();

    setVideoTime(monitor, 5.5);
    fireEvent.keyDown(document.body, { code: 'KeyA', key: 'a' });
    manualClips = document.querySelectorAll<HTMLElement>('.timeline-clip[data-clip-id^="manual_"]');
    expect(manualClips).toHaveLength(2);
    expect(document.querySelectorAll('.timeline-clip.current-editing')).toHaveLength(1);
    expect(manualClips[1]).toHaveClass('current-editing');

    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));
    expect(document.querySelectorAll('.timeline-clip[data-clip-id^="manual_"]')).toHaveLength(2);
  });

  it('does not add with A where a one-second clip would be invalid', () => {
    render(<PlaybackHarness clips={playbackClips.slice(0, 2)} />);
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));
    setVideoTime(monitor, 1.5);
    fireEvent.keyDown(document.body, { code: 'KeyA', key: 'a' });
    expect(document.querySelector('.timeline-clip[data-clip-id^="manual_"]')).toBeNull();
  });

  it.each(['.timeline-track-window', '.timeline-ruler'])('zooms with ordinary wheel input over %s only while the zoom tool is active', (target) => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    try {
      render(<Harness />);
      const viewport = document.querySelector<HTMLElement>('.timeline-viewport')!;
      const surface = document.querySelector(target)!;
      const zoom = screen.getByRole('button', { name: 'Zoom timeline' });
      expect(zoom.nextElementSibling).toBe(screen.getByRole('button', { name: 'Scoreboard' }));
      expect(screen.getByRole('button', { name: 'Sequential playback' }).closest('.transport')).toBeInTheDocument();
      fireEvent.wheel(surface, { deltaY: -120, clientX: 50 });
      expect(Number(viewport.dataset.zoom)).toBe(1);
      fireEvent.click(zoom);
      expect(zoom).toHaveAttribute('aria-pressed', 'true');
      const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120, clientX: 50 });
      fireEvent(surface, wheel);
      expect(wheel.defaultPrevented).toBe(true);
      expect(Number(viewport.dataset.zoom)).toBeCloseTo(1.18);
      fireEvent.wheel(surface, { deltaY: 120, clientX: 50 });
      expect(Number(viewport.dataset.zoom)).toBeCloseTo(1);
      fireEvent.click(zoom);
      fireEvent.wheel(surface, { deltaY: -120, clientX: 50 });
      expect(Number(viewport.dataset.zoom)).toBeCloseTo(1);
      fireEvent.wheel(surface, { ctrlKey: true, deltaY: -120, clientX: 50 });
      expect(Number(viewport.dataset.zoom)).toBeGreaterThan(1);
      fireEvent.wheel(surface, { metaKey: true, deltaY: 120, clientX: 50 });
      expect(Number(viewport.dataset.zoom)).toBeCloseTo(1);
    } finally { width.mockRestore(); }
  });

  it('makes zoom exclusive with editing tools and cancels it without changing playback or boundaries', () => {
    render(<Harness />);
    const zoom = screen.getByRole('button', { name: 'Zoom timeline' });
    const add = screen.getByRole('button', { name: 'Add rally' });
    const remove = screen.getByRole('button', { name: 'Delete rally' });
    fireEvent.click(add);
    fireEvent.click(zoom);
    expect(add).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('slider', { name: 'Resize clip start 1' })).toBeVisible();
    fireEvent.click(remove);
    expect(zoom).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(zoom);
    expect(remove).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Sequential playback' }));
    expect(zoom).toHaveAttribute('aria-pressed', 'true');
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    setVideoTime(monitor, 1.4);
    for (const target of [document.querySelector('.timeline-ruler')!, screen.getByRole('slider', { name: 'Custom cut timeline' }), screen.getByRole('slider', { name: 'Resize clip start 1' })]) {
      if (zoom.getAttribute('aria-pressed') === 'false') fireEvent.click(zoom);
      fireEvent.pointerDown(target, { button: 2, pointerId: 6, clientX: 50 });
      fireEvent.contextMenu(target);
      expect(zoom).toHaveAttribute('aria-pressed', 'false');
      expect(monitor.currentTime).toBe(1.4);
      expect(screen.getByRole('slider', { name: 'Resize clip start 1' })).toHaveAttribute('aria-valuenow', '3');
      expect(screen.getByRole('button', { name: 'Rally playback' })).not.toHaveAttribute('aria-pressed');
    }
  });

  it('removes hidden export options from tab order and returns focus after Escape', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: 'Export options' });
    expect(screen.queryByRole('group', { name: 'Custom export options' })).toBeNull();
    fireEvent.click(toggle);
    const checkbox = screen.getByRole('checkbox', { name: 'Export XML' });
    fireEvent.blur(toggle, { relatedTarget: null });
    fireEvent.click(screen.getByText('Export XML'));
    expect(checkbox).toBeChecked();
    act(() => checkbox.focus());
    expect(fireEvent.keyDown(checkbox, { key: ' ', code: 'Space' })).toBe(true);
    fireEvent.keyDown(checkbox, { key: 'Escape' });
    expect(toggle).toHaveFocus();
    expect(checkbox).not.toBeInTheDocument();
  });

  it('creates and deletes a one-second manual clip from the icon-only tools', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    render(<Harness />);
    const track = document.querySelector('.timeline-track-window') as HTMLDivElement;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 42, width: 100, height: 42, toJSON: () => ({}) });

    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));
    fireEvent.pointerDown(track, { button: 2, clientX: 70, clientY: 20 });
    fireEvent.contextMenu(track);
    expect(document.querySelector('.timeline-clip[data-clip-id^="manual_"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add rally' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));
    fireEvent.pointerDown(track, { clientX: 70, clientY: 20 });
    const manualClip = document.querySelector<HTMLElement>('.timeline-clip[data-clip-id^="manual_"]');
    expect(manualClip).not.toBeNull();
    expect(screen.getByText('Bounces 2')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Delete rally' }));
    fireEvent.pointerEnter(manualClip!);
    expect(manualClip).toHaveClass('delete-target');
    expect(manualClip!.querySelector('span')).toBeNull();
    fireEvent.pointerDown(manualClip!, { button: 2, clientX: 75, clientY: 20 });
    fireEvent.contextMenu(manualClip!);
    expect(document.querySelector('.timeline-clip[data-clip-id^="manual_"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Delete rally' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Delete rally' }));
    fireEvent.pointerEnter(manualClip!);
    fireEvent.pointerDown(manualClip!, { clientX: 75, clientY: 20 });
    expect(document.querySelector('.timeline-clip[data-clip-id^="manual_"]')).toBeNull();
    width.mockRestore();
  });
});
