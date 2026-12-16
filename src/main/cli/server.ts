import { timingSafeEqual } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import net from 'node:net';
import { ZodError } from 'zod';
import {
  CLI_COMMANDS,
  CLI_MAX_LINE_BYTES,
  CLI_PROTOCOL_VERSION,
  CliError,
  cliRequestSchema,
  type CliCommand,
  type CliErrorCode,
  type CliResponse,
} from '../../shared/cli-protocol';

export type CliHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;
export type CliHandlers = Partial<Record<CliCommand, CliHandler>>;

export type CliRequestOutcome = {
  command: string | null;
  code: 'ok' | CliErrorCode;
  error?: unknown;
};

export type CliServerOptions = {
  token: string;
  handlers: CliHandlers;
  /** Called once per request with the command name only; arguments and token are never passed on. */
  onRequest?: (outcome: CliRequestOutcome) => void;
  maxLineBytes?: number;
};

function isCommand(value: string): value is CliCommand {
  return (CLI_COMMANDS as readonly string[]).includes(value);
}

function failure(requestId: string | null, code: CliErrorCode, message: string, details?: unknown): CliResponse {
  return {
    schema_version: CLI_PROTOCOL_VERSION,
    request_id: requestId,
    ok: false,
    error: details === undefined ? { code, message } : { code, message, details },
  };
}

function zodIssues(error: ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}

export class CliServer {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly token: Buffer;
  private readonly maxLineBytes: number;

  constructor(private readonly options: CliServerOptions) {
    this.token = Buffer.from(options.token, 'utf8');
    this.maxLineBytes = options.maxLineBytes ?? CLI_MAX_LINE_BYTES;
  }

  /** Handles one request line. Exposed for tests; the socket path uses the same code. */
  async handleLine(line: string): Promise<CliResponse> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return this.finish(null, failure(null, 'invalid_request', 'The request is not valid JSON.'));
    }
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    const requestId = typeof record?.request_id === 'string' && record.request_id.length <= 128 ? record.request_id : null;
    if (!record) return this.finish(null, failure(requestId, 'invalid_request', 'The request must be a JSON object.'));
    if (record.protocol_version !== CLI_PROTOCOL_VERSION) {
      return this.finish(null, failure(requestId, 'unsupported_protocol', `This TTcut speaks protocol ${CLI_PROTOCOL_VERSION}.`, { supported: [CLI_PROTOCOL_VERSION] }));
    }
    const request = cliRequestSchema.safeParse(record);
    if (!request.success) {
      // A malformed token is reported as unauthorized, never echoed.
      if (request.error.issues.some((issue) => issue.path[0] === 'token')) {
        return this.finish(null, failure(requestId, 'unauthorized', 'The request is not authorized.'));
      }
      return this.finish(null, failure(requestId, 'invalid_request', 'The request envelope is invalid.', zodIssues(request.error)));
    }
    const { command, args, request_id: id, token } = request.data;
    const presented = Buffer.from(token, 'utf8');
    if (presented.length !== this.token.length || !timingSafeEqual(presented, this.token)) {
      return this.finish(null, failure(id, 'unauthorized', 'The request is not authorized.'));
    }
    if (!isCommand(command) || !this.options.handlers[command]) {
      return this.finish(command, failure(id, 'unknown_command', `Unknown command: ${command}`, { commands: CLI_COMMANDS.filter((name) => this.options.handlers[name]) }));
    }
    try {
      const result = await this.options.handlers[command]!(args);
      return this.finish(command, { schema_version: CLI_PROTOCOL_VERSION, request_id: id, ok: true, result: result ?? null });
    } catch (error) {
      if (error instanceof CliError) return this.finish(command, failure(id, error.code, error.message, error.details), error);
      if (error instanceof ZodError) return this.finish(command, failure(id, 'invalid_arguments', 'The command arguments are invalid.', zodIssues(error)), error);
      return this.finish(command, failure(id, 'internal_error', 'TTcut could not complete the command. See the TTcut log for details.'), error);
    }
  }

  private finish(command: string | null, response: CliResponse, error?: unknown): CliResponse {
    try {
      this.options.onRequest?.({ command, code: response.ok ? 'ok' : response.error.code, ...(error === undefined ? {} : { error }) });
    } catch { /* Observers never change the response. */ }
    return response;
  }

  private attach(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    let buffered = Buffer.alloc(0);
    let queue = Promise.resolve();
    let rejected = false;
    socket.on('data', (chunk: Buffer) => {
      if (rejected) return;
      buffered = Buffer.concat([buffered, chunk]);
      let newline = buffered.indexOf(0x0a);
      while (newline >= 0) {
        const line = buffered.subarray(0, newline).toString('utf8').replace(/\r$/, '');
        buffered = buffered.subarray(newline + 1);
        if (line.trim()) {
          // Answer in request order on each connection.
          queue = queue.then(async () => {
            const response = await this.handleLine(line);
            if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
          }).catch(() => { socket.destroy(); });
        }
        newline = buffered.indexOf(0x0a);
      }
      if (buffered.length > this.maxLineBytes) {
        rejected = true;
        buffered = Buffer.alloc(0);
        const response = this.finish(null, failure(null, 'invalid_request', `A request line may not exceed ${this.maxLineBytes} bytes.`));
        queue = queue.then(() => { socket.end(`${JSON.stringify(response)}\n`); });
      }
    });
  }

  async listen(endpoint: { transport: 'pipe' | 'unix'; address: string }): Promise<void> {
    if (this.server) throw new Error('CLI_SERVER_ALREADY_LISTENING');
    // The single-instance lock makes any socket file left here stale.
    if (endpoint.transport === 'unix') await rm(endpoint.address, { force: true });
    const server = net.createServer((socket) => this.attach(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint.address, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (endpoint.transport === 'unix') await chmod(endpoint.address, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
