import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { startAnalysis } from '../analysis';
import { startExport } from '../export';
import { desktopEditingAnalysis } from '../editor-session';
import { getHistoryStore } from '../history';
import { planMatchStates, startPlanExport } from '../plan-export';
import { cancelTask, hasActiveTasks } from '../processes';
import type { AgentStatus } from '../../shared/agent';
import { CLI_PROTOCOL_VERSION } from '../../shared/cli-protocol';
import { inspectInstalledComponents } from '../component-status';
import { logLine } from '../logger';
import { getPlatformCompatibility } from '../platform-compatibility';
import { DEFAULT_SETTINGS, loadConfiguredSettings, loadSettings } from '../settings';
import { writeAgentKit } from './agent-kit';
import { createCliCommandHandlers } from './commands';
import { createJobCommandHandlers } from './job-commands';
import { createLibraryCommandHandlers } from './library-commands';
import { createEvidenceCommandHandlers } from './evidence-commands';
import { createMatchCommandHandlers, matchPlanBuilder, type MatchCommandDependencies } from './match-commands';
import { getMatchStore } from '../match-registry';
import { EvidenceStore } from './evidence';
import { CliPhone } from './phone-commands';
import { androidTransfer } from '../android-transfer/ipc';
import { resolveUsableMediaComponents } from '../components';
import { probeVideo } from '../probe';
import { runProcess } from '../processes';
import { CliJobManager } from './jobs';
import { cliEndpointAddress, createCliToken, removeCliDescriptorSync, writeCliDescriptor } from './endpoint';
import { CliServer } from './server';

let server: CliServer | null = null;
let jobs: CliJobManager | null = null;
let setupPath: string | null = null;
let lastCall: AgentStatus['last_call'] = null;
let lastCallSavedAt = 0;
let readCapabilities: (() => Promise<unknown>) | null = null;
const LAST_CALL_SAVE_INTERVAL_MS = 10_000;

function lastCallFile(): string {
  return path.join(app.getPath('userData'), 'cli', 'last-call.json');
}

async function loadLastCall(): Promise<void> {
  try {
    const value = JSON.parse(await readFile(lastCallFile(), 'utf8')) as { at?: unknown; command?: unknown };
    if (typeof value.at === 'string' && typeof value.command === 'string') lastCall = { at: value.at, command: value.command };
  } catch {
    lastCall = null;
  }
}

/** Evidence for "callable": command name and time only. Watch polls often, so saves are spaced out. */
function recordCall(command: string): void {
  lastCall = { at: new Date().toISOString(), command };
  const now = Date.now();
  if (now - lastCallSavedAt < LAST_CALL_SAVE_INTERVAL_MS) return;
  lastCallSavedAt = now;
  const file = lastCallFile();
  const temporary = `${file}.${process.pid}.tmp`;
  void mkdir(path.dirname(file), { recursive: true })
    .then(() => writeFile(temporary, `${JSON.stringify(lastCall)}\n`, { mode: 0o600 }))
    .then(() => rename(temporary, file))
    .catch(() => undefined);
}

/** For the Agent page. */
export async function agentStatus(): Promise<AgentStatus> {
  let available: string[] = [];
  try {
    const result = await readCapabilities?.() as { features?: Record<string, { status?: string; scope?: string }> } | undefined;
    available = Object.entries(result?.features ?? {})
      .filter(([, feature]) => feature.status === 'available' && feature.scope === 'cli').map(([name]) => name);
  } catch {
    available = [];
  }
  return { endpoint: server ? 'ready' : 'unavailable', setup_path: setupPath, last_call: lastCall, available_features: available };
}

/** A CLI job owns the one task slot right now; desktop pages must not start another. */
export function cliTaskRunning(): boolean {
  return jobs?.isRunningTask() ?? false;
}

/** Before TTcut cancels all tasks to exit: CLI jobs stop starting work and stay resumable. */
export function stopCliJobs(): void {
  jobs?.stop();
}

/** CLI jobs that are queued or running, so closing TTcut can warn first. */
export function cliJobsUnfinished(): boolean {
  return jobs?.hasUnfinishedWork() ?? false;
}

function log(level: string, message: string): void {
  void logLine('cli', level, message).catch(() => undefined);
}

/** Serves the local `ttcut` command for this profile. Failure leaves the desktop app usable. */
export async function startCliHost(productName: string): Promise<void> {
  if (server) return;
  const userData = app.getPath('userData');
  const token = createCliToken();
  const endpoint = cliEndpointAddress(userData);
  let matchDeps: MatchCommandDependencies | null = null;
  const manager = new CliJobManager({
    directory: path.join(userData, 'cli', 'jobs'),
    startAnalysis,
    startExport,
    startPlanExport,
    cancelTask: (taskId) => cancelTask(taskId, 'user'),
    hasActiveTasks,
    loadAnalysis: async (analysisId) => {
      const record = await getHistoryStore().open(analysisId);
      return { analysis: record.analysis, analyzed_at: record.analyzed_at };
    },
    buildMatchPlan: (matchId, query) => matchPlanBuilder(matchDeps!)(matchId, query),
    sendToPhone: async (target, files) => {
      const controller = androidTransfer();
      if (!controller) throw new Error('ANDROID_HELPER_UNAVAILABLE');
      await controller.load();
      return controller.sends.enqueue({ targetDigest: target.digest, targetLabel: target.label, storageLabel: target.storage_label, files });
    },
    log,
  });
  try {
    await manager.load();
  } catch (error) {
    log('ERROR', `CLI jobs could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }
  jobs = manager;
  // A decision made on the Agent page lets exports that waited for it continue.
  getMatchStore().onChange((match) => { void manager.matchChanged(match.match_id); });
  matchDeps = {
    store: getMatchStore(),
    manager,
    openAnalysis: (analysisId) => getHistoryStore().open(analysisId),
    loadConfiguredSettings,
    defaultSettings: DEFAULT_SETTINGS,
    inspectComponents: inspectInstalledComponents,
  };
  const evidence = new EvidenceStore({
    root: path.join(userData, 'cli', 'evidence'),
    media: async () => {
      const components = await resolveUsableMediaComponents();
      return components.ffmpeg && components.mediaEncoder !== 'unavailable' ? { ffmpeg: components.ffmpeg, encoder: components.mediaEncoder } : null;
    },
    run: (executable, args, options) => runProcess(executable, args, options),
  });
  const phone = new CliPhone({ controller: androidTransfer, manager, evidence });
  // Send progress reaches jobs even when no phone command ran in this session.
  phone.attach();
  await loadLastCall();
  const baseHandlers = createCliCommandHandlers({
    appVersion: app.getVersion(),
    productName,
    platform: process.platform,
    arch: process.arch,
    loadSettings,
    loadConfiguredSettings,
    defaultSettings: DEFAULT_SETTINGS,
    inspectComponents: inspectInstalledComponents,
    platformCompatibility: getPlatformCompatibility,
  });
  readCapabilities = async () => baseHandlers.capabilities?.({});
  const candidate = new CliServer({
    token,
    handlers: {
      ...createLibraryCommandHandlers({
        manager,
        listAnalyses: async () => (await getHistoryStore().list(false)).map(({ record, sourceStatus }) => ({ record, sourceStatus })),
        openAnalysis: (analysisId) => getHistoryStore().open(analysisId),
        loadConfiguredSettings,
        defaultSettings: DEFAULT_SETTINGS,
        inspectComponents: inspectInstalledComponents,
        saveDraft: (analysisId, draft, expectedRevision) => getHistoryStore().saveCustomEditorDraft(analysisId, draft, { expectedRevision }),
        desktopEditingAnalysis,
        planMatchStates,
      }),
      ...createMatchCommandHandlers(matchDeps),
      ...createEvidenceCommandHandlers({
        manager,
        store: evidence,
        probe: (videoPath) => probeVideo(videoPath, undefined, 'interactive'),
        openAnalysis: (analysisId) => getHistoryStore().open(analysisId),
      }),
      ...createJobCommandHandlers({
        manager,
        loadConfiguredSettings,
        defaultSettings: DEFAULT_SETTINGS,
        inspectComponents: inspectInstalledComponents,
        phoneImport: (importId) => phone.importForJob(importId),
      }),
      ...phone.handlers(),
      ...baseHandlers,
    },
    onRequest: ({ command, code, error }) => {
      if (code === 'ok' && command) recordCall(command);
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
  try {
    // Rewritten each start, so upgrades and a moved install are picked up without the user doing anything.
    const userDataDir = app.commandLine.getSwitchValue('user-data-dir');
    const paths = await writeAgentKit({
      directory: path.join(userData, 'agent'),
      platform: process.platform,
      appVersion: app.getVersion(),
      executable: process.execPath,
      appPath: app.isPackaged ? null : app.getAppPath(),
      userDataDir: userDataDir || null,
    });
    setupPath = paths.setup;
  } catch (error) {
    log('ERROR', `Agent setup files unavailable: ${error instanceof Error ? error.message : String(error)}`);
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
