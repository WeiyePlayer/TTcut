import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agentKitPaths, batchQuote, launcherCommand, launcherScript, powershellQuote, setupDocument, shellQuote, skillDocument, writeAgentKit,
  type AgentKitTarget,
} from '../src/main/cli/agent-kit';
import { CLI_PROTOCOL_VERSION } from '../src/shared/cli-protocol';

const run = promisify(execFile);

function target(overrides: Partial<AgentKitTarget> = {}): AgentKitTarget {
  return {
    directory: '/Users/me/Library/Application Support/TTcut/agent',
    platform: 'darwin',
    appVersion: '1.3.12',
    executable: '/Applications/TTcut.app/Contents/MacOS/TTcut',
    appPath: null,
    userDataDir: null,
    ...overrides,
  };
}

describe('quoting', () => {
  it('keeps every character literal for each shell', () => {
    expect(shellQuote("/a b/it's/球")).toBe("'/a b/it'\\''s/球'");
    expect(powershellQuote("C:\\a b\\it's\\$x")).toBe("'C:\\a b\\it''s\\$x'");
    expect(batchQuote('C:\\100% 球\\TTcut.exe')).toBe('"C:\\100%% 球\\TTcut.exe"');
    expect(() => batchQuote('C:\\a"b')).toThrow();
  });
});

describe('launcher', () => {
  it('runs the installed executable with the CLI switch, and the profile and app folder when set', () => {
    expect(launcherScript(target())).toContain("exec '/Applications/TTcut.app/Contents/MacOS/TTcut' '--ttcut-cli' \"$@\"");
    const development = launcherScript(target({ appPath: '/src/TTcut', userDataDir: '/tmp/p q' }));
    expect(development).toContain("'/src/TTcut' '--ttcut-cli' '--user-data-dir=/tmp/p q' \"$@\"");
  });

  it('writes a Windows batch file that keeps Unicode paths and the exit code', () => {
    const script = launcherScript(target({
      platform: 'win32', directory: 'C:\\Users\\me\\AppData\\Roaming\\TTcut\\agent', executable: 'C:\\Program Files\\乒乓\\TTcut.exe',
    }));
    expect(script.split('\r\n')).toEqual(expect.arrayContaining([
      '@echo off',
      'chcp 65001 >nul',
      '"C:\\Program Files\\乒乓\\TTcut.exe" "--ttcut-cli" %*',
      'exit /b %TTCUT_STATUS%',
    ]));
    expect(script).not.toMatch(/[^\r]\n/);
  });

  it.skipIf(process.platform === 'win32')('passes arguments through unchanged from a path with spaces, quotes and Chinese', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-kit-')));
    try {
      const appDir = path.join(root, "it's 乒乓 app");
      await mkdir(appDir);
      const executable = path.join(appDir, 'TTcut');
      await writeFile(executable, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
      const paths = await writeAgentKit(target({ directory: path.join(root, 'Application Support', 'agent'), platform: process.platform, executable }));
      const { stdout } = await run(paths.launcher, ['jobs', 'plan', '/v/a b.mp4', '$HOME', "it's"]);
      expect(stdout.split('\n').slice(0, -1)).toEqual(['--ttcut-cli', 'jobs', 'plan', '/v/a b.mp4', '$HOME', "it's"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('setup and skill documents', () => {
  it('point at the real launcher, quoted, and stay read-only during setup', () => {
    const value = target();
    const paths = agentKitPaths(value.directory, value.platform);
    const setup = setupDocument(value, paths);
    expect(setup).toContain(`${shellQuote(paths.launcher)} version --json`);
    expect(setup).toContain(`${shellQuote(paths.launcher)} capabilities --json`);
    expect(setup).toContain(`${shellQuote(paths.launcher)} doctor --json`);
    expect(setup).toContain(paths.skill);
    expect(setup).toContain(`protocol ${CLI_PROTOCOL_VERSION}`);
    expect(setup).toMatch(/Do not start a job during setup/);
    const skill = skillDocument(value, paths);
    expect(skill.startsWith('---\nname: ttcut\ndescription: ')).toBe(true);
    expect(skill).toContain(shellQuote(paths.launcher));
    expect(skill).toContain('--request-id');
  });

  it('uses PowerShell quoting and a direct fallback on Windows', () => {
    const value = target({ platform: 'win32', directory: "C:\\Users\\o'neil\\AppData\\Roaming\\TTcut\\agent", executable: 'C:\\Program Files\\TTcut\\TTcut.exe' });
    const paths = agentKitPaths(value.directory, value.platform);
    expect(paths.launcher).toBe("C:\\Users\\o'neil\\AppData\\Roaming\\TTcut\\agent\\bin\\ttcut.cmd");
    expect(launcherCommand(paths, 'win32')).toBe("& 'C:\\Users\\o''neil\\AppData\\Roaming\\TTcut\\agent\\bin\\ttcut.cmd'");
    expect(setupDocument(value, paths)).toContain("& 'C:\\Program Files\\TTcut\\TTcut.exe' '--ttcut-cli' version --json");
  });
});

describe('writeAgentKit', () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), 'ttcut-kit-'))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('writes every file, can be repeated, and follows a moved install', async () => {
    const first = target({ directory: path.join(root, 'agent'), platform: process.platform === 'win32' ? 'win32' : 'darwin' });
    const paths = await writeAgentKit(first);
    for (const file of [paths.setup, paths.launcher, paths.reference, path.join(paths.skill, 'SKILL.md'), path.join(root, 'agent', 'kit.json')]) {
      expect((await stat(file)).isFile()).toBe(true);
    }
    if (process.platform !== 'win32') expect((await stat(paths.launcher)).mode & 0o777).toBe(0o755);
    const before = await stat(paths.setup);
    await writeAgentKit(first);
    expect((await stat(paths.setup)).mtimeMs).toBe(before.mtimeMs);

    await writeAgentKit({ ...first, executable: '/Applications/Moved/TTcut.app/Contents/MacOS/TTcut', appVersion: '1.4.0' });
    expect(await readFile(paths.launcher, 'utf8')).toContain('/Applications/Moved/TTcut.app');
    expect(JSON.parse(await readFile(path.join(root, 'agent', 'kit.json'), 'utf8'))).toMatchObject({ app_version: '1.4.0', setup: paths.setup });
  });
});
