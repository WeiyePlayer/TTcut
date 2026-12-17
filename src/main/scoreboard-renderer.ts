import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';
import type { ScoreboardRenderRequest } from '../shared/api';
import { IPC } from '../shared/ipc';

const RENDER_TIMEOUT_MS = 30_000;

/**
 * Draws scoreboards in a hidden window that loads TTcut's own page and
 * fonts, for exports with no desktop page behind them. The window lives only
 * for one request, so it never keeps TTcut running on its own.
 */
export async function renderScoreboardsHeadless(request: ScoreboardRenderRequest): Promise<string[]> {
  if (request.items.length === 0) return [];
  const window = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  const id = randomUUID();
  let listener: ((event: IpcMainEvent, replyId: string, value: unknown) => void) | null = null;
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SCOREBOARD_RENDER_TIMEOUT')), RENDER_TIMEOUT_MS);
      listener = (event, replyId, value) => {
        if (event.sender !== window.webContents) return;
        if (replyId === 'ready') {
          window.webContents.send(IPC.scoreboardRenderRequest, id, request);
          return;
        }
        if (replyId !== id) return;
        clearTimeout(timer);
        const reply = value as { images?: unknown; error?: string } | null;
        const images = reply?.images;
        if (Array.isArray(images) && images.length === request.items.length && images.every((image) => typeof image === 'string')) resolve(images as string[]);
        else reject(new Error(reply?.error ? `SCOREBOARD_RENDER_FAILED: ${reply.error}` : 'SCOREBOARD_RENDER_FAILED'));
      };
      ipcMain.on(IPC.scoreboardRenderResult, listener);
      window.webContents.once('render-process-gone', () => {
        clearTimeout(timer);
        reject(new Error('SCOREBOARD_RENDER_FAILED'));
      });
      const loaded = MAIN_WINDOW_VITE_DEV_SERVER_URL
        ? window.loadURL(`${MAIN_WINDOW_VITE_DEV_SERVER_URL}#scoreboard-renderer`)
        : window.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), { hash: 'scoreboard-renderer' });
      loaded.catch((error: unknown) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } finally {
    if (listener) ipcMain.removeListener(IPC.scoreboardRenderResult, listener);
    if (!window.isDestroyed()) window.destroy();
  }
}
