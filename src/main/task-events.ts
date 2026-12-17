import type { BrowserWindow } from 'electron';
import type { AppEvent } from '../shared/api';
import { IPC } from '../shared/ipc';

/**
 * Receives the events of one task. The desktop pages pass their window; work
 * started by the CLI passes a listener, so its events never reach a page that
 * did not start it.
 */
export type TaskEventListener = { readonly kind: 'task-event-listener'; emit(event: AppEvent): void };
export type TaskEventSink = BrowserWindow | TaskEventListener;

export function taskEventListener(emit: (event: AppEvent) => void): TaskEventListener {
  return { kind: 'task-event-listener', emit };
}

function isListener(sink: TaskEventSink): sink is TaskEventListener {
  return (sink as Partial<TaskEventListener>).kind === 'task-event-listener';
}

export function sendTaskEvent(sink: TaskEventSink, event: AppEvent): void {
  if (isListener(sink)) {
    sink.emit(event);
    return;
  }
  if (!sink.isDestroyed()) sink.webContents.send(IPC.taskEvent, event);
}

/** Native dialogs need a window; listener-driven tasks never open one. */
export function dialogWindow(sink: TaskEventSink): BrowserWindow {
  if (isListener(sink)) throw new Error('INVALID_REQUEST');
  return sink;
}
