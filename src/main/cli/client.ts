import net from 'node:net';
import {
  CLI_EXIT_CODES,
  CLI_MAX_LINE_BYTES,
  CLI_PROTOCOL_VERSION,
  cliResponseSchema,
  exitCodeForError,
  type CliCommand,
  type CliEndpointDescriptor,
  type CliErrorCode,
  type CliResponse,
} from '../../shared/cli-protocol';

/** The switch that turns the TTcut executable into the `ttcut` command. */
export const CLI_SWITCH = '--ttcut-cli';
/** Marks a desktop instance that the command started, so it can open without taking focus. */
export const CLI_LAUNCHED_SWITCH = '--ttcut-launched-by-cli';

export type ParsedCli =
  | { kind: 'help'; json: boolean }
  | { kind: 'command'; command: CliCommand; args: Record<string, unknown>; inputFile: string | null; json: boolean; launch: boolean; timeoutSeconds: number }
  | { kind: 'error'; json: boolean; message: string };

export const CLI_USAGE = `Usage: ttcut [--json] [--no-launch] [--timeout <seconds>] <command>

Commands:
  version                 TTcut and protocol versions
  capabilities            What this TTcut can do now, feature by feature
  doctor                  Check the platform and bundled components
  settings show           Saved settings and product defaults
  settings resolve        Settings one job would run with; nothing is saved
      --analysis-mode standard|fast
      --calibration automatic|manual
      --pre-roll 1.5|2.5|5          --post-roll 0.5|1|2|4
      --normalize-vfr | --no-normalize-vfr
      --scoreboard-style classic|classic-orange|classic-green|red-blue
      --bounces-gt <n> | --bounces-gte <n> | --duration-tier short_rally|rally|long_rally
      --input <file.json>           The same fields as a JSON object
  help                    This help (with --json: machine-readable)

--json prints exactly one JSON object on stdout. Exit codes: 0 success,
1 failure, 2 invalid arguments or conflict, 3 missing capability,
4 waiting for the user, 5 partial failure, 6 cancelled, 7 TTcut unavailable.`;

export const CLI_HELP_JSON = {
  protocol_version: CLI_PROTOCOL_VERSION,
  global_options: ['--json', '--no-launch', '--timeout <seconds>'],
  commands: {
    version: { args: [] },
    capabilities: { args: [] },
    doctor: { args: [] },
    'settings show': { args: [] },
    'settings resolve': {
      args: ['--analysis-mode', '--calibration', '--pre-roll', '--post-roll', '--normalize-vfr', '--no-normalize-vfr',
        '--scoreboard-style', '--bounces-gt', '--bounces-gte', '--duration-tier', '--input'],
    },
  },
  exit_codes: CLI_EXIT_CODES,
} as const;

const DEFAULT_TIMEOUT_SECONDS = 60;

/** Arguments after the CLI switch; Chromium's --user-data-dir is consumed by Electron and skipped here. */
export function cliArguments(argv: readonly string[]): string[] | null {
  const index = argv.indexOf(CLI_SWITCH);
  if (index < 0) return null;
  return argv.slice(index + 1).filter((value) => !value.startsWith('--user-data-dir'));
}

function numberValue(flag: string, raw: string | undefined): number {
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${flag} needs a number.`);
  return value;
}

export function parseCliArguments(input: readonly string[]): ParsedCli {
  let json = false;
  let launch = true;
  let help = false;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  const rest: string[] = [];
  try {
    // Global options may appear anywhere.
    for (let index = 0; index < input.length; index += 1) {
      const value = input[index]!;
      if (value === '--json') json = true;
      else if (value === '--no-launch') launch = false;
      else if (value === '--help' || value === '-h') help = true;
      else if (value === '--timeout') {
        timeoutSeconds = numberValue('--timeout', input[index + 1]);
        index += 1;
        if (timeoutSeconds <= 0 || timeoutSeconds > 3600) throw new Error('--timeout must be between 0 and 3600 seconds.');
      } else rest.push(value);
    }
    if (help) return { kind: 'help', json };
    const firstOption = rest.findIndex((value) => value.startsWith('-'));
    const words = firstOption < 0 ? rest : rest.slice(0, firstOption);
    const options = firstOption < 0 ? [] : rest.slice(firstOption);
    const name = words.join(' ');
    if (!name || name === 'help') return { kind: 'help', json };
    const simple: Record<string, CliCommand> = {
      version: 'version', capabilities: 'capabilities', doctor: 'doctor', 'settings show': 'settings.show',
    };
    if (Object.hasOwn(simple, name)) {
      if (options.length) throw new Error(`${name} takes no options.`);
      return { kind: 'command', command: simple[name]!, args: {}, inputFile: null, json, launch, timeoutSeconds };
    }
    if (name !== 'settings resolve') throw new Error(`Unknown command: ${name}. Run "ttcut help".`);
    const request: Record<string, unknown> = {};
    let inputFile: string | null = null;
    const set = (key: string, value: unknown) => {
      if (Object.hasOwn(request, key)) throw new Error(`Only one value may be given for ${key}.`);
      request[key] = value;
    };
    for (let index = 0; index < options.length; index += 1) {
      const flag = options[index]!;
      const next = () => {
        const value = options[index + 1];
        if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
        index += 1;
        return value;
      };
      switch (flag) {
        case '--analysis-mode': set('analysis_mode', next()); break;
        case '--calibration': set('calibration_method', next()); break;
        case '--pre-roll': set('pre_roll_seconds', numberValue(flag, next())); break;
        case '--post-roll': set('post_roll_seconds', numberValue(flag, next())); break;
        case '--normalize-vfr': set('normalize_variable_frame_rate', true); break;
        case '--no-normalize-vfr': set('normalize_variable_frame_rate', false); break;
        case '--scoreboard-style': set('scoreboard_style', next()); break;
        case '--bounces-gt': set('highlight', { kind: 'bounces', op: 'gt', value: numberValue(flag, next()) }); break;
        case '--bounces-gte': set('highlight', { kind: 'bounces', op: 'gte', value: numberValue(flag, next()) }); break;
        case '--duration-tier': set('highlight', { kind: 'duration_tier', tier: next() }); break;
        case '--input': inputFile = next(); break;
        default: throw new Error(`Unknown option for settings resolve: ${flag}`);
      }
    }
    if (inputFile && Object.keys(request).length) throw new Error('Use either --input or individual options, not both.');
    return { kind: 'command', command: 'settings.resolve', args: request, inputFile, json, launch, timeoutSeconds };
  } catch (error) {
    return { kind: 'error', json, message: error instanceof Error ? error.message : String(error) };
  }
}

export type CliClientDependencies = {
  clientVersion: string;
  readDescriptor(): Promise<CliEndpointDescriptor | null>;
  /** Starts a TTcut desktop instance for this profile and returns at once. */
  launchApp(): void;
  readTextFile(filePath: string): Promise<string>;
  write(stream: 'stdout' | 'stderr', text: string): Promise<void>;
  createRequestId(): string;
  sleep?(milliseconds: number): Promise<void>;
  launchTimeoutMs?: number;
};

class ConnectionUnavailable extends Error {}

function localFailure(code: CliErrorCode, message: string): CliResponse {
  return { schema_version: CLI_PROTOCOL_VERSION, request_id: null, ok: false, error: { code, message } };
}

/** Sends one request and waits for its single response line. */
export function sendCliRequest(descriptor: CliEndpointDescriptor, payload: object, timeoutMs: number): Promise<CliResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let buffered = Buffer.alloc(0);
    const socket = net.createConnection(descriptor.address);
    const finish = (error: Error | null, response?: CliResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(response!);
    };
    const timer = setTimeout(() => finish(connected
      ? new Error('TTcut did not answer in time.')
      : new ConnectionUnavailable('TTcut did not accept the connection in time.')), timeoutMs);
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > CLI_MAX_LINE_BYTES * 64) return finish(new Error('TTcut sent an oversized response.'));
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      try {
        finish(null, cliResponseSchema.parse(JSON.parse(buffered.subarray(0, newline).toString('utf8'))));
      } catch {
        finish(new Error('TTcut sent a response this command cannot read.'));
      }
    });
    socket.on('error', (error) => finish(connected ? error : new ConnectionUnavailable(error.message)));
    socket.on('close', () => finish(connected ? new Error('TTcut closed the connection before answering.') : new ConnectionUnavailable('TTcut is not running.')));
  });
}

async function emit(deps: CliClientDependencies, json: boolean, response: CliResponse): Promise<number> {
  if (json) await deps.write('stdout', `${JSON.stringify(response)}\n`);
  else if (response.ok) await deps.write('stdout', `${JSON.stringify(response.result, null, 2)}\n`);
  else await deps.write('stderr', `ttcut: ${response.error.code}: ${response.error.message}\n`);
  return response.ok ? CLI_EXIT_CODES.success : exitCodeForError(response.error.code);
}

export async function runCli(argv: readonly string[], deps: CliClientDependencies): Promise<number> {
  const parsed = parseCliArguments(argv);
  if (parsed.kind === 'help') {
    if (parsed.json) return emit(deps, true, { schema_version: CLI_PROTOCOL_VERSION, request_id: null, ok: true, result: CLI_HELP_JSON });
    await deps.write('stdout', `${CLI_USAGE}\n`);
    return CLI_EXIT_CODES.success;
  }
  if (parsed.kind === 'error') return emit(deps, parsed.json, localFailure('invalid_arguments', parsed.message));

  let args = parsed.args;
  if (parsed.inputFile) {
    try {
      const value = JSON.parse(await deps.readTextFile(parsed.inputFile)) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      args = value as Record<string, unknown>;
    } catch {
      return emit(deps, parsed.json, localFailure('invalid_arguments', 'The --input file must contain one JSON object.'));
    }
  }

  const sleep = deps.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const timeoutMs = parsed.timeoutSeconds * 1000;
  const send = async (): Promise<CliResponse> => {
    const descriptor = await deps.readDescriptor();
    if (!descriptor) throw new ConnectionUnavailable('TTcut is not running.');
    return sendCliRequest(descriptor, {
      protocol_version: CLI_PROTOCOL_VERSION,
      request_id: deps.createRequestId(),
      token: descriptor.token,
      command: parsed.command,
      args,
      client_version: deps.clientVersion,
    }, timeoutMs);
  };

  try {
    try {
      return await emit(deps, parsed.json, await send());
    } catch (error) {
      if (!(error instanceof ConnectionUnavailable)) throw error;
      if (!parsed.launch) return emit(deps, parsed.json, localFailure('unavailable', 'TTcut is not running. Start TTcut or omit --no-launch.'));
    }
    // The desktop instance owns all work; start it and wait until it accepts connections.
    deps.launchApp();
    const deadline = Date.now() + (deps.launchTimeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      await sleep(250);
      try {
        return await emit(deps, parsed.json, await send());
      } catch (error) {
        if (!(error instanceof ConnectionUnavailable)) throw error;
      }
    }
    return emit(deps, parsed.json, localFailure('unavailable', 'TTcut did not start in time. Open TTcut and try again.'));
  } catch (error) {
    return emit(deps, parsed.json, localFailure('internal_error', error instanceof Error ? error.message : String(error)));
  }
}
