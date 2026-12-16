// @vitest-environment node
import { mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CliError, type CliResponse } from '../src/shared/cli-protocol';
import { cliEndpointAddress } from '../src/main/cli/endpoint';
import { CliServer, type CliRequestOutcome } from '../src/main/cli/server';

const token = 'a'.repeat(64);

function request(command: string, args: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ protocol_version: 1, request_id: 'r1', token, command, args, ...overrides });
}

describe('CLI server requests', () => {
  const outcomes: CliRequestOutcome[] = [];
  const server = new CliServer({
    token,
    handlers: {
      version: () => ({ app_version: '1.0.0' }),
      'settings.resolve': (args) => z.object({ value: z.number() }).strict().parse(args),
      doctor: () => { throw new CliError('capability_missing', 'No analysis component.'); },
      capabilities: () => { throw new Error('secret path C:\\Users\\someone'); },
    },
    onRequest: (outcome) => outcomes.push(outcome),
  });

  beforeEach(() => { outcomes.length = 0; });

  it('answers a valid request', async () => {
    await expect(server.handleLine(request('version'))).resolves.toEqual({
      schema_version: 1, request_id: 'r1', ok: true, result: { app_version: '1.0.0' },
    });
    expect(outcomes).toEqual([{ command: 'version', code: 'ok' }]);
  });

  it('rejects malformed, foreign-protocol and unauthorized requests', async () => {
    expect((await server.handleLine('{not json')) as CliResponse).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await server.handleLine('[]')).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await server.handleLine(request('version', {}, { protocol_version: 2 }))).toMatchObject({ ok: false, error: { code: 'unsupported_protocol' } });
    expect(await server.handleLine(request('version', {}, { token: 'b'.repeat(64) }))).toMatchObject({ request_id: 'r1', ok: false, error: { code: 'unauthorized' } });
    const malformedToken = await server.handleLine(request('version', {}, { token: 'short' }));
    expect(malformedToken).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
    expect(JSON.stringify(malformedToken)).not.toContain('short');
    expect(await server.handleLine(request('version', {}, { extra: true }))).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it('reports unknown commands, invalid arguments and command errors with their codes', async () => {
    expect(await server.handleLine(request('jobs.submit'))).toMatchObject({ ok: false, error: { code: 'unknown_command' } });
    expect(await server.handleLine(request('settings.show'))).toMatchObject({ ok: false, error: { code: 'unknown_command' } });
    expect(await server.handleLine(request('settings.resolve', { value: 'x' }))).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } });
    expect(await server.handleLine(request('doctor'))).toMatchObject({ ok: false, error: { code: 'capability_missing', message: 'No analysis component.' } });
  });

  it('hides unexpected error details from the caller but passes them to the observer', async () => {
    const response = await server.handleLine(request('capabilities'));
    expect(response).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    expect(JSON.stringify(response)).not.toContain('someone');
    expect(outcomes.at(-1)?.error).toBeInstanceOf(Error);
  });
});

describe('CLI server socket', () => {
  let directory = '';
  let server: CliServer;
  let endpoint: ReturnType<typeof cliEndpointAddress>;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'ttcut-cli-'));
    endpoint = cliEndpointAddress(directory, process.platform, directory);
    server = new CliServer({ token, handlers: { version: () => ({ ok: 1 }) }, maxLineBytes: 1024 });
    await server.listen(endpoint);
  });

  afterEach(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });

  function exchange(payload: string, expectedLines: number): Promise<CliResponse[]> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint.address);
      let text = '';
      socket.on('data', (chunk) => {
        text += chunk.toString('utf8');
        const lines = text.split('\n').filter(Boolean);
        if (lines.length >= expectedLines) {
          socket.destroy();
          resolve(lines.map((line) => JSON.parse(line) as CliResponse));
        }
      });
      socket.on('error', reject);
      socket.on('connect', () => socket.write(payload));
    });
  }

  it('answers several requests on one connection in order, including split writes', async () => {
    const first = request('version', {}, { request_id: 'one' });
    const second = request('version', {}, { request_id: 'two' });
    const responses = await exchange(`${first}\n${second}\r\n`, 2);
    expect(responses.map((response) => response.request_id)).toEqual(['one', 'two']);
    expect(responses.every((response) => response.ok)).toBe(true);
  });

  it('closes a connection whose line exceeds the limit', async () => {
    const [response] = await exchange('x'.repeat(2048), 1);
    expect(response).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it.skipIf(process.platform === 'win32')('restricts the socket file to the current user', async () => {
    expect((await stat(endpoint.address)).mode & 0o777).toBe(0o600);
  });
});
