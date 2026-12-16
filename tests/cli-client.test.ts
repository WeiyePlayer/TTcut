// @vitest-environment node
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_EXIT_CODES, type CliEndpointDescriptor } from '../src/shared/cli-protocol';
import { cliArguments, parseCliArguments, runCli, type CliClientDependencies } from '../src/main/cli/client';
import { cliDescriptorPath, cliEndpointAddress, createCliToken, readCliDescriptor, removeCliDescriptor, removeCliDescriptorSync, writeCliDescriptor } from '../src/main/cli/endpoint';
import { CliServer } from '../src/main/cli/server';

describe('CLI arguments', () => {
  it('takes only the arguments after the CLI switch and skips the profile switch', () => {
    expect(cliArguments(['TTcut.exe', '--user-data-dir=C:\\p', 'version'])).toBeNull();
    expect(cliArguments(['TTcut.exe', '--ttcut-cli', '--user-data-dir=C:\\p', 'version', '--json'])).toEqual(['version', '--json']);
  });

  it('parses simple commands and global options anywhere', () => {
    expect(parseCliArguments(['--json', 'settings', 'show'])).toMatchObject({ kind: 'command', command: 'settings.show', json: true, launch: true });
    expect(parseCliArguments(['doctor', '--no-launch', '--timeout', '5'])).toMatchObject({ kind: 'command', command: 'doctor', launch: false, timeoutSeconds: 5 });
    expect(parseCliArguments([])).toEqual({ kind: 'help', json: false });
    expect(parseCliArguments(['version', '--help', '--json'])).toEqual({ kind: 'help', json: true });
  });

  it('builds a settings request from options', () => {
    expect(parseCliArguments(['settings', 'resolve', '--analysis-mode', 'fast', '--pre-roll', '5', '--no-normalize-vfr', '--bounces-gt', '8'])).toMatchObject({
      kind: 'command',
      command: 'settings.resolve',
      args: { analysis_mode: 'fast', pre_roll_seconds: 5, normalize_variable_frame_rate: false, highlight: { kind: 'bounces', op: 'gt', value: 8 } },
    });
    expect(parseCliArguments(['settings', 'resolve', '--input', 'job.json'])).toMatchObject({ inputFile: 'job.json', args: {} });
  });

  it('reports argument mistakes locally', () => {
    for (const argv of [
      ['jobs', 'submit'],
      ['constructor'],
      ['version', '--analysis-mode', 'fast'],
      ['settings', 'resolve', '--pre-roll'],
      ['settings', 'resolve', '--pre-roll', 'soon'],
      ['settings', 'resolve', '--bounces-gt', '8', '--duration-tier', 'rally'],
      ['settings', 'resolve', '--input', 'a.json', '--pre-roll', '5'],
      ['settings', 'resolve', '--colour', 'red'],
      ['version', '--timeout', '0'],
    ]) {
      expect(parseCliArguments(argv).kind, argv.join(' ')).toBe('error');
    }
  });
});

describe('CLI endpoint descriptor', () => {
  let directory = '';
  beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), 'ttcut-endpoint-')); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('derives one pipe per Windows profile regardless of case and a short socket elsewhere', () => {
    const upper = cliEndpointAddress('C:\\Users\\A\\AppData\\Roaming\\TTcut', 'win32');
    const lower = cliEndpointAddress('c:\\users\\a\\appdata\\roaming\\ttcut', 'win32');
    expect(upper).toEqual(lower);
    expect(upper.address).toMatch(/^\\\\\.\\pipe\\ttcut-cli-[a-f0-9]{16}$/);
    expect(cliEndpointAddress('C:\\Users\\A\\AppData\\Roaming\\TTcut-Beta', 'win32').address).not.toBe(upper.address);
    const unix = cliEndpointAddress('/Users/a/Library/Application Support/TTcut-Electron', 'darwin', '/var/folders/xy/T');
    expect(unix).toEqual({ transport: 'unix', address: expect.stringMatching(/^\/var\/folders\/xy\/T\/ttcut-cli-[a-f0-9]{16}\.sock$/) });
  });

  it('writes, reads and removes only its own descriptor', async () => {
    const descriptor: CliEndpointDescriptor = {
      schema_version: 1, protocol_version: 1, transport: 'unix', address: '/tmp/x.sock', token: createCliToken(), pid: 100, app_version: '1.3.12',
    };
    await writeCliDescriptor(directory, descriptor);
    await expect(readCliDescriptor(directory)).resolves.toEqual(descriptor);
    if (process.platform !== 'win32') expect((await stat(cliDescriptorPath(directory))).mode & 0o777).toBe(0o600);
    await removeCliDescriptor(directory, 200);
    await expect(readCliDescriptor(directory)).resolves.toEqual(descriptor);
    await removeCliDescriptor(directory, 100);
    await expect(readCliDescriptor(directory)).resolves.toBeNull();
    await writeCliDescriptor(directory, descriptor);
    removeCliDescriptorSync(directory, 200);
    await expect(readCliDescriptor(directory)).resolves.toEqual(descriptor);
    removeCliDescriptorSync(directory, 100);
    await expect(readCliDescriptor(directory)).resolves.toBeNull();
    expect(() => removeCliDescriptorSync(directory, 100)).not.toThrow();
  });
});

describe('CLI client', () => {
  let directory = '';
  let server: CliServer | null = null;
  let output: { stdout: string; stderr: string };

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'ttcut-client-'));
    output = { stdout: '', stderr: '' };
  });
  afterEach(async () => {
    await server?.close();
    server = null;
    await rm(directory, { recursive: true, force: true });
  });

  async function startServer(): Promise<void> {
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { version: () => ({ app_version: '9.9.9' }) } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '9.9.9' });
  }

  function dependencies(overrides: Partial<CliClientDependencies> = {}): CliClientDependencies {
    return {
      clientVersion: '9.9.9',
      readDescriptor: () => readCliDescriptor(directory),
      launchApp: () => { throw new Error('unexpected launch'); },
      readTextFile: async () => '{}',
      write: async (stream, text) => { output[stream] += text; },
      createRequestId: () => 'request-1',
      sleep: async () => undefined,
      ...overrides,
    };
  }

  it('prints exactly one JSON object with --json', async () => {
    await startServer();
    await expect(runCli(['version', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.success);
    expect(output.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output.stdout)).toEqual({ schema_version: 1, request_id: 'request-1', ok: true, result: { app_version: '9.9.9' } });
  });

  it('maps server errors to exit codes', async () => {
    await startServer();
    await expect(runCli(['doctor', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.invalid_arguments);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, error: { code: 'unknown_command' } });
  });

  it('does not start TTcut with --no-launch', async () => {
    await expect(runCli(['version', '--json', '--no-launch'], dependencies())).resolves.toBe(CLI_EXIT_CODES.unavailable);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('starts TTcut when it is not running and waits for its endpoint', async () => {
    let launches = 0;
    const deps = dependencies({ launchApp: () => { launches += 1; void startServer(); } });
    await expect(runCli(['version', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.success);
    expect(launches).toBe(1);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, result: { app_version: '9.9.9' } });
  });

  it('treats a stale descriptor as not running', async () => {
    await writeCliDescriptor(directory, {
      schema_version: 1, protocol_version: 1, ...cliEndpointAddress(directory, process.platform, directory), token: createCliToken(), pid: 1, app_version: '1',
    });
    await expect(runCli(['version', '--json', '--no-launch'], dependencies())).resolves.toBe(CLI_EXIT_CODES.unavailable);
  });

  it('gives up when TTcut does not start in time', async () => {
    const deps = dependencies({ launchApp: () => undefined, launchTimeoutMs: 0 });
    await expect(runCli(['version', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.unavailable);
  });

  it('reads --input as one JSON object and rejects anything else', async () => {
    const deps = dependencies({ readTextFile: async () => '[1, 2]' });
    await expect(runCli(['settings', 'resolve', '--input', 'job.json', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.invalid_arguments);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } });
  });

  it('prints machine-readable help without contacting TTcut', async () => {
    await expect(runCli(['help', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.success);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, result: { protocol_version: 1, exit_codes: CLI_EXIT_CODES } });
  });
});
