import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useNativePreview } from '../src/renderer/use-native-preview';
import { NativePreviewSurface } from '../src/renderer/NativePreviewSurface';
import type { NativePreviewEvent, PreviewScoreboard, PreviewSpeed } from '../src/shared/native-preview';
let preview: ReturnType<typeof useNativePreview>;
function Harness(){preview=useNativePreview('ttcut-media://media/test',true);return <div ref={preview.surfaceRef}/>;}
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.useRealTimers();vi.restoreAllMocks();});
it('hit tests Chromium pointer and wheel input instead of playing through the scoreboard', () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  const input = { current: null as ((event: NativePreviewEvent) => void) | null };
  const send = vi.fn(), onWinner = vi.fn(), onEdit = vi.fn(), onToggle = vi.fn(), onPosition = vi.fn();
  const native = { send, status: 'ready', onInput: input, surfaceRef: { current: null } } as unknown as ReturnType<typeof useNativePreview>;
  const board: PreviewScoreboard = { enabled: true, x: .1, y: .1, scale: 1, aspect: 2, left: 4, right: 3, leftGames: 2, rightGames: 1, leftName: 'A', rightName: 'B', clipId: 'first' };
  const view = render(<NativePreviewSurface preview={native} scoreboard={board} onPosition={onPosition} onWinner={onWinner} onEdit={onEdit} onToggle={onToggle} label="Preview" />);
  const surface = view.getByRole('button', { name: 'Preview' });
  surface.setPointerCapture = vi.fn();
  // Letterboxed surface with a nonzero page offset: input must use video coordinates.
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({ left: 50, top: 30, width: 1000, height: 700 } as DOMRect);
  const point = (rx: number, ry: number) => ({ clientX: 150 + 280 * rx, clientY: 180 + 280 / 5.2 * ry, button: 0 });
  const click = (rx: number, ry: number) => {
    const position = point(rx, ry);
    fireEvent.pointerDown(surface, position); fireEvent.pointerUp(surface, position); fireEvent.click(surface, { ...position, detail: 1 });
  };
  click(1.08, .25);
  expect(onWinner).toHaveBeenCalledExactlyOnceWith('first', 'left');
  click(.3, .75); click(.3, .75);
  expect(send).toHaveBeenLastCalledWith({ type: 'scoreboard-edit', field: 'rightName', clipId: 'first' });
  fireEvent.wheel(surface, { ...point(.94, .25), deltaY: -100 });
  expect(onEdit).toHaveBeenLastCalledWith('first', 'left', '5');
  fireEvent.wheel(surface, { ...point(.82, .75), deltaY: 100 });
  expect(onEdit).toHaveBeenLastCalledWith('first', 'rightGames', '0');
  expect(onToggle).not.toHaveBeenCalled();
  fireEvent.pointerDown(surface, point(.3, .25));
  fireEvent.pointerMove(surface, { clientX: 2000, clientY: 1600 });
  fireEvent.pointerUp(surface, { clientX: 2000, clientY: 1600 });
  expect(onPosition.mock.lastCall![0].x).toBeCloseTo(1 - .28 * 1.14);
  expect(onPosition.mock.lastCall![0].y).toBeCloseTo(1 - .28 * 2 / 5.2);
  click(-.2, 2);
  expect(onToggle).toHaveBeenCalledOnce();
});
it('routes native winner, wheel and inline edits to the rally captured at pointer down', () => {
  const input = { current: null as ((event: NativePreviewEvent) => void) | null };
  const send = vi.fn(), onWinner = vi.fn(), onEdit = vi.fn(), onToggle = vi.fn();
  const native = { send, status: 'ready', onInput: input, surfaceRef: { current: null } } as unknown as ReturnType<typeof useNativePreview>;
  let board: PreviewScoreboard = { enabled: true, x: .1, y: .1, scale: 1, aspect: 2, left: 4, right: 3, leftGames: 2, rightGames: 1, leftName: 'A', rightName: 'B', clipId: 'first' };
  const ui = () => <NativePreviewSurface preview={native} scoreboard={board} onPosition={vi.fn()} onWinner={onWinner} onEdit={onEdit} onToggle={onToggle} label="Preview" />;
  const view = render(ui());
  const point = (rx: number, ry: number) => ({ x: 100 + 280 * rx, y: 50 + 280 / 5.2 * ry, width: 1000, height: 500 });
  const pointer = (action: 'down' | 'up', rx: number, ry: number) => input.current!({ sessionId: 'test', type: 'pointer', action, ...point(rx, ry) });
  pointer('down', 1.08, .25);
  board = { ...board, clipId: 'next' }; view.rerender(ui());
  pointer('up', 1.08, .25);
  expect(onWinner).toHaveBeenCalledWith('first', 'left');
  expect(onToggle).not.toHaveBeenCalled();
  input.current!({ sessionId: 'test', type: 'wheel', delta: 120, ...point(.82, .75) });
  expect(onEdit).toHaveBeenLastCalledWith('next', 'rightGames', '2');
  input.current!({ sessionId: 'test', type: 'wheel', delta: -120, ...point(.94, .25) });
  expect(onEdit).toHaveBeenLastCalledWith('next', 'left', '3');
  pointer('down', .3, .25); pointer('up', .3, .25); pointer('down', .3, .25); pointer('up', .3, .25);
  expect(send).toHaveBeenLastCalledWith({ type: 'scoreboard-edit', field: 'leftName', clipId: 'next' });
  input.current!({ sessionId: 'test', type: 'scoreboard-edit', field: 'left', clipId: 'first', value: '8' });
  expect(onEdit).toHaveBeenLastCalledWith('first', 'left', '8');
});
it('keeps displaying coalesced keyframes during continuous drag, then sends only the final exact seek',async()=>{
  vi.useFakeTimers();const command=vi.fn().mockResolvedValue(undefined),close=vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
  vi.stubGlobal('ttcut',{nativePreviewOpen:vi.fn().mockResolvedValue(undefined),nativePreviewCommand:command,nativePreviewClose:close,onNativePreviewEvent:()=>()=>{}});
  const view=render(<Harness/>);await act(async()=>{});command.mockClear();
  act(()=>preview.seekTo(1,false,false));await act(async()=>vi.advanceTimersByTimeAsync(20));
  act(()=>preview.seekTo(2,false,false));await act(async()=>vi.advanceTimersByTimeAsync(25));
  const seeks=()=>command.mock.calls.map(([,c])=>c).filter(c=>c.type==='seek');
  expect(seeks()).toEqual([expect.objectContaining({time:2,exact:false})]);
  act(()=>preview.seekTo(3,false,false));act(()=>preview.seekTo(3.14,false,true));await act(async()=>vi.advanceTimersByTimeAsync(60));
  expect(seeks()).toHaveLength(2);expect(seeks()[1]).toMatchObject({time:3.14,exact:true});
  act(()=>preview.seekTo(4,false,false));view.unmount();await act(async()=>vi.advanceTimersByTimeAsync(60));
  expect(seeks()).toHaveLength(2);expect(close).toHaveBeenCalledOnce();
});

it('hit tests red-blue cards and disables winner buttons while editing the next rally in a gap', () => {
  const input = { current: null as ((event: NativePreviewEvent) => void) | null };
  const send = vi.fn(), onEdit = vi.fn(), onWinner = vi.fn(), onToggle = vi.fn(), onPosition = vi.fn();
  const native = { send, status: 'ready', onInput: input, surfaceRef: { current: null } } as unknown as ReturnType<typeof useNativePreview>;
  let board: PreviewScoreboard = { enabled: true, style: 'red-blue', winnerEnabled: false, x: .1, y: .1, scale: 1, aspect: 2, left: 4, right: 3, leftGames: 2, rightGames: 1, leftName: 'A', rightName: 'B', clipId: 'next' };
  const ui = () => <NativePreviewSurface preview={native} scoreboard={board} onPosition={onPosition} onWinner={onWinner} onEdit={onEdit} onToggle={onToggle} label="Preview" />;
  const view = render(ui());
  const point = (rx: number, ry: number) => ({ x: 100 + 210 * rx, y: 50 + 210 / 1.46 * ry, width: 1000, height: 500 });
  const click = (rx: number, ry: number) => {
    input.current!({ sessionId: 'test', type: 'pointer', action: 'down', ...point(rx, ry) });
    input.current!({ sessionId: 'test', type: 'pointer', action: 'up', ...point(rx, ry) });
  };
  click(.2125, 1.12);
  expect(onWinner).not.toHaveBeenCalled();
  expect(onToggle).not.toHaveBeenCalled();
  click(.7875, .1); click(.7875, .1);
  expect(send.mock.calls.slice(-2)).toEqual([[{ type: 'pause', paused: true }], [{ type: 'scoreboard-edit', field: 'rightGames', clipId: 'next' }]]);
  input.current!({ sessionId: 'test', type: 'wheel', delta: 120, ...point(.2125, .5) });
  expect(onEdit).toHaveBeenLastCalledWith('next', 'left', '5');
  board = { ...board, winnerEnabled: true }; view.rerender(ui());
  click(.7875, 1.12);
  expect(onWinner).toHaveBeenCalledWith('next', 'right');
  input.current!({ sessionId: 'test', type: 'pointer', action: 'down', ...point(.2125, .5) });
  input.current!({ sessionId: 'test', type: 'pointer', action: 'move', x: 2000, y: 1600, width: 1000, height: 500 });
  expect(onPosition.mock.lastCall![0].y).toBeCloseTo(1 - .21 * 2 / 1.46 * 1.2);
});

it('forwards Ctrl+Z and Ctrl+Shift+Z from the video HWND with browser key names', () => {
  const input = { current: null as ((event: NativePreviewEvent) => void) | null };
  const native = { send: vi.fn(), status: 'ready', onInput: input, surfaceRef: { current: null } } as unknown as ReturnType<typeof useNativePreview>;
  const board: PreviewScoreboard = { enabled: true, x: 0, y: 0, scale: 1, aspect: 2, left: 0, right: 0, leftName: 'A', rightName: 'B' };
  render(<NativePreviewSurface preview={native} scoreboard={board} onPosition={vi.fn()} onWinner={vi.fn()} onEdit={vi.fn()} onToggle={vi.fn()} label="Preview" />);
  const keys: KeyboardEvent[] = [];
  const listener = (event: KeyboardEvent) => keys.push(event);
  window.addEventListener('keydown', listener);
  try {
    input.current!({ sessionId: 'test', type: 'key', key: 'KeyZ', ctrl: true, shift: false });
    input.current!({ sessionId: 'test', type: 'key', key: 'KeyZ', ctrl: true, shift: true });
    expect(keys.map(({ key, code, ctrlKey, shiftKey }) => ({ key, code, ctrlKey, shiftKey }))).toEqual([
      { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: false },
      { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true },
    ]);
  } finally { window.removeEventListener('keydown', listener); }
});

it('keeps the native child hidden beneath an open guide and restores it after dismissal', async () => {
  vi.useFakeTimers();
  const open = vi.fn().mockResolvedValue(undefined), command = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ttcut', { nativePreviewOpen: open, nativePreviewCommand: command, nativePreviewClose: vi.fn().mockResolvedValue(undefined), onNativePreviewEvent: () => () => {} });
  vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 1000, height: 500 } as DOMRect);
  const view = render(<><dialog open /> <Harness /></>);
  await act(async () => {});
  expect(open.mock.calls[0]![0].bounds.visible).toBe(false);
  view.rerender(<><Harness /></>);
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(command.mock.calls.some(([, value]) => value.type === 'bounds' && value.bounds.visible)).toBe(true);
});
it('sends the speed to the current session and again to a session opened for another source', async () => {
  const open = vi.fn().mockResolvedValue(undefined), command = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ttcut', { nativePreviewOpen: open, nativePreviewCommand: command, nativePreviewClose: vi.fn().mockResolvedValue(undefined), onNativePreviewEvent: () => () => {} });
  function SpeedHarness({ source, speed }: { source: string; speed: PreviewSpeed }) {
    const native = useNativePreview(source, true, speed);
    return <div ref={native.surfaceRef} />;
  }
  const speeds = () => command.mock.calls.filter(([, value]) => value.type === 'speed').map(([id, value]) => [id, value.speed]);
  const view = render(<SpeedHarness source="ttcut-media://media/a" speed={1} />);
  await act(async () => {});
  const first = open.mock.calls[0]![0].sessionId;
  view.rerender(<SpeedHarness source="ttcut-media://media/a" speed={0.25} />);
  await act(async () => {});
  expect(open).toHaveBeenCalledTimes(1);
  expect(speeds()).toEqual([[first, 1], [first, 0.25]]);
  view.rerender(<SpeedHarness source="ttcut-media://media/b" speed={0.25} />);
  await act(async () => {});
  const second = open.mock.calls[1]![0].sessionId;
  expect(second).not.toBe(first);
  expect(speeds().at(-1)).toEqual([second, 0.25]);
});
