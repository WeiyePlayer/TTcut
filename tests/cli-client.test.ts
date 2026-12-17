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

  it('builds job requests from paths and options in any order', () => {
    expect(parseCliArguments(['jobs', 'submit', '--select', 'highlights', '/v/a.mp4', '--bounces-gte', '8', '/v/day', '--recursive', '--output', 'merged', '--request-id', 'r-1', '--pre-roll', '5'])).toEqual({
      kind: 'command', command: 'jobs.submit', inputFile: null, json: false, launch: true, timeoutSeconds: 60,
      args: {
        inputs: ['/v/a.mp4', '/v/day'], select: 'highlights', recursive: true, output: 'merged', request_id: 'r-1',
        settings: { highlight: { kind: 'bounces', op: 'gte', value: 8 }, pre_roll_seconds: 5 },
      },
    });
    expect(parseCliArguments(['jobs', 'plan', '/v', '--select', 'analyze-only'])).toMatchObject({ args: { inputs: ['/v'], select: 'analyze_only' } });
    expect(parseCliArguments(['jobs', 'submit', '--input', 'job.json', '--request-id', 'r-2'])).toMatchObject({ inputFile: 'job.json', args: { request_id: 'r-2' } });
    expect(parseCliArguments(['jobs', 'status', 'job_1'])).toMatchObject({ command: 'jobs.status', args: { job_id: 'job_1' } });
    expect(parseCliArguments(['jobs', 'retry', 'job_1', '--item', '2'])).toMatchObject({ command: 'jobs.retry', args: { job_id: 'job_1', item: 2 } });
    expect(parseCliArguments(['jobs', 'watch', 'job_1', '--jsonl', '--interval', '0.5', '--max-wait', '30'])).toEqual({
      kind: 'watch', jobId: 'job_1', intervalSeconds: 0.5, maxWaitSeconds: 30, jsonl: true, json: false, launch: true, timeoutSeconds: 60,
    });
  });

  it('builds rally queries and export plan requests', () => {
    expect(parseCliArguments(['rallies', 'list', '11111111-1111-4111-8111-111111111111', '--bounces-gte', '8', '--pre-roll', '0'])).toMatchObject({
      command: 'rallies.list', args: { analysis_id: '11111111-1111-4111-8111-111111111111', bounces: { op: 'gte', value: 8 }, pre_roll_seconds: 0 },
    });
    expect(parseCliArguments(['analyses', 'list'])).toMatchObject({ command: 'analyses.list', args: {} });
    expect(parseCliArguments(['exports', 'render', '--input', 'plan.json', '--request-id', 'r-1'])).toMatchObject({
      command: 'exports.render', inputFile: 'plan.json', inputKey: 'plan', args: { request_id: 'r-1' },
    });
    expect(parseCliArguments(['drafts', 'save', '11111111-1111-4111-8111-111111111111', '--input', 'd.json', '--base-revision', 'none'])).toMatchObject({
      command: 'drafts.save', inputKey: 'draft', inputFile: 'd.json', args: { analysis_id: '11111111-1111-4111-8111-111111111111', base_revision: null },
    });
    expect(parseCliArguments(['drafts', 'save', 'id', '--input', 'd.json', '--base-revision', '3'])).toMatchObject({ args: { base_revision: 3 } });
    expect(parseCliArguments(['drafts', 'show', 'id'])).toMatchObject({ command: 'drafts.show', args: { analysis_id: 'id' } });
    expect(parseCliArguments(['jobs', 'calibrate', 'job_1', '--item', '2', '--input', 'c.json'])).toMatchObject({
      command: 'jobs.calibrate', inputKey: 'corners', inputFile: 'c.json', args: { job_id: 'job_1', item: 2 },
    });
    expect(parseCliArguments(['frames', 'calibration', '/v/a.mp4', '--at', '3', '--at', '9.5'])).toMatchObject({ command: 'frames.calibration', args: { path: '/v/a.mp4', at: [3, 9.5] } });
    expect(parseCliArguments(['calibration', 'check', '/v/a.mp4', '--input', 'c.json', '--frame', '/f.jpg'])).toMatchObject({
      command: 'calibration.check', inputKey: 'corners', args: { path: '/v/a.mp4', frame_path: '/f.jpg' },
    });
    expect(parseCliArguments(['rallies', 'inspect', 'id', 'rally_003', '--window', 'start', '--frames', '4', '--sheet', '--clip'])).toMatchObject({
      command: 'rallies.inspect', args: { analysis_id: 'id', rally_id: 'rally_003', window: 'start', frames: 4, sheet: true, clip: true },
    });
    expect(parseCliArguments(['matches', 'export', 'match_1', '--winner', 'left', '--bounces-gt', '8', '--scoreboard', 'classic', '--request-id', 'r1'])).toMatchObject({
      command: 'matches.export', args: { match_id: 'match_1', winner: 'left', bounces: { op: 'gt', value: 8 }, scoreboard: { style: 'classic' }, request_id: 'r1' },
    });
    expect(parseCliArguments(['matches', 'update', 'match_1', '--input', 'u.json'])).toMatchObject({ command: 'matches.update', inputFile: 'u.json', args: { match_id: 'match_1' } });
    expect(parseCliArguments(['matches', 'evaluate', 'match_1', '--input', 'l.json'])).toMatchObject({ inputKey: 'labels' });
    for (const argv of [
      ['matches', 'update', 'match_1'],
      ['matches', 'create'],
      ['matches', 'plan', 'match_1', '--request-id', 'r'],
      ['jobs', 'calibrate', 'job_1', '--input', 'c.json'],
      ['jobs', 'calibrate', 'job_1', '--item', '1'],
      ['calibration', 'check', '/v/a.mp4'],
      ['rallies', 'inspect', 'id'],
      ['drafts', 'save', 'id', '--input', 'd.json'],
      ['drafts', 'save', 'id', '--base-revision', '2'],
      ['drafts', 'show'],
      ['rallies', 'list'],
      ['exports', 'check'],
      ['exports', 'check', '--input', 'p.json', '--request-id', 'x'],
      ['exports', 'render', '/v/a.mp4', '--input', 'p.json'],
    ]) expect(parseCliArguments(argv).kind, argv.join(' ')).toBe('error');
  });

  it('reports argument mistakes locally', () => {
    for (const argv of [
      ['jobs', 'submit'],
      ['jobs', 'status'],
      ['jobs', 'status', 'job_1', 'job_2'],
      ['jobs', 'list', '/v'],
      ['jobs', 'plan', '/v', '--request-id', 'x'],
      ['jobs', 'submit', '--input', 'job.json', '/v'],
      ['jobs', 'watch', 'job_1', '--interval', '0'],
      ['jobs', 'cancel', 'job_1', '--item', '2'],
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

describe('phone arguments', () => {
  it('parses the phone commands and a job made from a phone import', () => {
    expect(parseCliArguments(['phone', 'scan', '--day', 'yesterday', '--device', 'd1'])).toMatchObject({ kind: 'command', command: 'phone.scan', args: { day: 'yesterday', device_id: 'd1' } });
    expect(parseCliArguments(['phone', 'import', 'pscan_1', '--refs', 'v1, v3', '--request-id', 'r'])).toMatchObject({ command: 'phone.import', args: { scan_id: 'pscan_1', refs: ['v1', 'v3'], request_id: 'r' } });
    expect(parseCliArguments(['phone', 'send', 'job_1', '--confirm'])).toMatchObject({ command: 'phone.send', args: { job_id: 'job_1', confirm: true } });
    expect(parseCliArguments(['phone', 'watch', 'pimp_1', '--max-wait', '60'])).toMatchObject({ kind: 'watch', jobId: 'pimp_1', target: 'import', maxWaitSeconds: 60 });
    expect(parseCliArguments(['jobs', 'submit', '--phone-import', 'pimp_1', '--computer-only', '--output', 'merged'])).toMatchObject({ command: 'jobs.submit', args: { phone_import: 'pimp_1', send_to_phone: false, output: 'merged' } });
    expect(parseCliArguments(['jobs', 'submit', '/a.mp4', '--phone-import', 'pimp_1'])).toMatchObject({ kind: 'error' });
    expect(parseCliArguments(['jobs', 'submit', '/a.mp4', '--computer-only'])).toMatchObject({ kind: 'error' });
    expect(parseCliArguments(['phone', 'covers', 'pscan_1'])).toMatchObject({ kind: 'error' });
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

  it('sends a plan file as the plan', async () => {
    let sent: unknown = null;
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { 'exports.render': (args) => { sent = args; return { job_id: 'job_1' }; } } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    const deps = dependencies({ readTextFile: async () => JSON.stringify({ schema_version: 1, sources: [] }) });
    await expect(runCli(['exports', 'render', '--input', 'plan.json', '--request-id', 'r-1', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.success);
    expect(sent).toEqual({ plan: { schema_version: 1, sources: [] }, request_id: 'r-1' });
  });

  it('sends a draft file with its analysis ID and base revision', async () => {
    let sent: unknown = null;
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { 'drafts.save': (args) => { sent = args; return { revision: 1 }; } } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    const deps = dependencies({ readTextFile: async () => JSON.stringify({ schema_version: 1, clips: [] }) });
    await expect(runCli(['drafts', 'save', 'a-1', '--input', 'd.json', '--base-revision', 'none', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.success);
    expect(sent).toEqual({ draft: { schema_version: 1, clips: [] }, analysis_id: 'a-1', base_revision: null });
  });

  it('keeps --request-id with a request file', async () => {
    let sent: unknown = null;
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { 'jobs.submit': (args) => { sent = args; return { job_id: 'job_1' }; } } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    const deps = dependencies({ readTextFile: async () => JSON.stringify({ inputs: ['/v/a.mp4'] }) });
    await expect(runCli(['jobs', 'submit', '--input', 'job.json', '--request-id', 'r-9', '--json'], deps)).resolves.toBe(CLI_EXIT_CODES.success);
    expect(sent).toEqual({ inputs: ['/v/a.mp4'], request_id: 'r-9' });
  });

  it('watches a job until it finishes and exits with its outcome', async () => {
    const statuses = ['queued', 'running', 'running', 'partial_failure'];
    let calls = 0;
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { 'jobs.status': () => {
      const status = statuses[Math.min(calls, statuses.length - 1)]!;
      calls += 1;
      return { job_id: 'job_1', status, waiting_for: null, progress: { done: calls }, items: [{ index: 1, status: status === 'running' ? 'analyzing' : 'pending', stage: null, percent: calls * 10 }] };
    } } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    await expect(runCli(['jobs', 'watch', 'job_1', '--jsonl'], dependencies())).resolves.toBe(CLI_EXIT_CODES.partial_failure);
    const lines = output.stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.slice(0, -1).every((line) => line.type === 'progress')).toBe(true);
    expect(lines.at(-1)).toMatchObject({ ok: true, result: { status: 'partial_failure' } });
    expect(calls).toBe(4);

    output = { stdout: '', stderr: '' };
    calls = 0;
    await expect(runCli(['jobs', 'watch', 'job_1', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.partial_failure);
    expect(output.stdout.trim().split('\n')).toHaveLength(1);
  });

  it('keeps watching until the videos reach the phone, and stops when the phone needs the user', async () => {
    const phones = ['waiting_for_export', 'sending', 'waiting_for_device'];
    let calls = 0;
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: {
      'jobs.status': () => {
        const phone = phones[Math.min(calls, phones.length - 1)]!;
        calls += 1;
        return { job_id: 'job_1', status: calls === 1 ? 'running' : 'completed', waiting_for: null, progress: {}, items: [], phone: { status: phone } };
      },
      'phone.status': () => {
        calls += 1;
        return { import_id: 'pimp_1', status: calls < 3 ? 'importing' : 'waiting_for_device', ready: 1, failed: 1, total: 2 };
      },
    } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    await expect(runCli(['jobs', 'watch', 'job_1', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.waiting_user);
    expect(calls).toBe(3);
    calls = 0;
    output = { stdout: '', stderr: '' };
    await expect(runCli(['phone', 'watch', 'pimp_1', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.waiting_user);
    expect(JSON.parse(output.stdout)).toMatchObject({ result: { status: 'waiting_for_device' } });
  });

  it('stops watching after --max-wait and reports the job still running', async () => {
    const token = createCliToken();
    const endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { 'jobs.status': () => ({ job_id: 'job_1', status: 'running', waiting_for: 'desktop_task', progress: {}, items: [] }) } });
    await server.listen(endpoint);
    await writeCliDescriptor(directory, { schema_version: 1, protocol_version: 1, ...endpoint, token, pid: process.pid, app_version: '1' });
    await expect(runCli(['jobs', 'watch', 'job_1', '--json', '--max-wait', '0.01', '--interval', '0.2'], dependencies({ sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))) })))
      .resolves.toBe(CLI_EXIT_CODES.success);
    expect(JSON.parse(output.stdout)).toMatchObject({ result: { status: 'running' } });
  });

  it('prints machine-readable help without contacting TTcut', async () => {
    await expect(runCli(['help', '--json'], dependencies())).resolves.toBe(CLI_EXIT_CODES.success);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, result: { protocol_version: 1, exit_codes: CLI_EXIT_CODES } });
  });
});
