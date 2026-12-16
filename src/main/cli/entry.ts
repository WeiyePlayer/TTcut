import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { app } from 'electron';
import { CLI_EXIT_CODES } from '../../shared/cli-protocol';
import { CLI_LAUNCHED_SWITCH, runCli } from './client';
import { readCliDescriptor } from './endpoint';

function write(stream: 'stdout' | 'stderr', text: string): Promise<void> {
  const target = stream === 'stdout' ? process.stdout : process.stderr;
  return new Promise((resolve) => {
    try {
      target.write(text, () => resolve());
    } catch {
      resolve();
    }
  });
}

/** Starts the desktop instance for the same profile, detached from this command. */
function launchDesktop(): void {
  const userDataSwitch = app.commandLine.getSwitchValue('user-data-dir');
  const args = [
    // In development the Electron binary needs the app folder; a packaged app does not.
    ...(app.isPackaged ? [] : [app.getAppPath()]),
    ...(userDataSwitch ? [`--user-data-dir=${userDataSwitch}`] : []),
    CLI_LAUNCHED_SWITCH,
  ];
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => undefined);
  child.unref();
}

/**
 * Runs the TTcut executable as the `ttcut` command: no window, no
 * single-instance lock, one request to the desktop instance, then exit.
 */
export function runCliEntry(argv: string[]): void {
  if (process.platform === 'darwin') app.dock?.hide();
  void runCli(argv, {
    clientVersion: app.getVersion(),
    readDescriptor: () => readCliDescriptor(app.getPath('userData')),
    launchApp: launchDesktop,
    readTextFile: (filePath) => readFile(filePath, 'utf8'),
    write,
    createRequestId: randomUUID,
  }).catch(async (error: unknown) => {
    await write('stderr', `ttcut: ${error instanceof Error ? error.message : String(error)}\n`);
    return CLI_EXIT_CODES.failure;
  }).then((code) => app.exit(code));
}
