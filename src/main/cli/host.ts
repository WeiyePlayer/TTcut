import { app } from 'electron';
import { CLI_PROTOCOL_VERSION } from '../../shared/cli-protocol';
import { inspectInstalledComponents } from '../component-status';
import { logLine } from '../logger';
import { getPlatformCompatibility } from '../platform-compatibility';
import { DEFAULT_SETTINGS, loadConfiguredSettings, loadSettings } from '../settings';
import { createCliCommandHandlers } from './commands';
import { cliEndpointAddress, createCliToken, removeCliDescriptorSync, writeCliDescriptor } from './endpoint';
import { CliServer } from './server';

let server: CliServer | null = null;

function log(level: string, message: string): void {
  void logLine('cli', level, message).catch(() => undefined);
}

/** Serves the local `ttcut` command for this profile. Failure leaves the desktop app usable. */
export async function startCliHost(productName: string): Promise<void> {
  if (server) return;
  const userData = app.getPath('userData');
  const token = createCliToken();
  const endpoint = cliEndpointAddress(userData);
  const candidate = new CliServer({
    token,
    handlers: createCliCommandHandlers({
      appVersion: app.getVersion(),
      productName,
      platform: process.platform,
      arch: process.arch,
      loadSettings,
      loadConfiguredSettings,
      defaultSettings: DEFAULT_SETTINGS,
      inspectComponents: inspectInstalledComponents,
      platformCompatibility: getPlatformCompatibility,
    }),
    onRequest: ({ command, code, error }) => {
      // Command names and outcomes only: arguments may hold private paths or names.
      const detail = code === 'internal_error' && error instanceof Error ? ` ${error.stack ?? error.message}` : '';
      log(code === 'ok' ? 'INFO' : 'WARN', `request command=${command ?? '-'} result=${code}${detail}`);
    },
  });
  try {
    await candidate.listen(endpoint);
    await writeCliDescriptor(userData, {
      schema_version: 1,
      protocol_version: CLI_PROTOCOL_VERSION,
      transport: endpoint.transport,
      address: endpoint.address,
      token,
      pid: process.pid,
      app_version: app.getVersion(),
    });
    server = candidate;
    // Covers signals and crashes that skip will-quit; the command also treats a dead endpoint as not running.
    process.once('exit', () => removeCliDescriptorSync(userData, process.pid));
    log('INFO', `CLI endpoint ready (${endpoint.transport}).`);
  } catch (error) {
    await candidate.close().catch(() => undefined);
    log('ERROR', `CLI endpoint unavailable: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}

export function stopCliHost(): void {
  const current = server;
  server = null;
  if (!current) return;
  // Remove the descriptor first and synchronously: quitting may not wait for promises.
  removeCliDescriptorSync(app.getPath('userData'), process.pid);
  void current.close().catch(() => undefined);
}
