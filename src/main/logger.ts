import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';

let logDirectory = '';
let ensuredLogDirectory = '';

export function getLogDirectory(): string {
  if (!logDirectory) logDirectory = path.join(app.getPath('userData'), 'logs');
  return logDirectory;
}

export function getLogPath(taskId = 'app'): string {
  return path.join(getLogDirectory(), `${taskId}.log`);
}

export async function logLine(taskId: string, level: string, message: string): Promise<void> {
  const dir = getLogDirectory();
  if (ensuredLogDirectory !== dir) {
    await mkdir(dir, { recursive: true });
    ensuredLogDirectory = dir;
  }
  const sanitized = message.replace(/[\r\n]+/g, ' ').slice(0, 20_000);
  const line = `${new Date().toISOString()} | ${level} | ${sanitized}\n`;
  try {
    await appendFile(getLogPath(taskId), line, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await mkdir(dir, { recursive: true });
      ensuredLogDirectory = dir;
      await appendFile(getLogPath(taskId), line, 'utf8');
      return;
    }
    throw error;
  }
}

