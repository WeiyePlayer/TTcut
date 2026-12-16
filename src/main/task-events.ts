import type { BrowserWindow } from 'electron';
import type { AppEvent } from '../shared/api';
import { IPC } from '../shared/ipc';

export type TaskListener = (event: AppEvent) => void;
export type TaskTarget = BrowserWindow | TaskListener;

export function sendTaskEvent(target: TaskTarget, event: AppEvent): void {
  if (typeof target === 'function') target(event);
  else if (!target.isDestroyed()) target.webContents.send(IPC.taskEvent, event);
}
