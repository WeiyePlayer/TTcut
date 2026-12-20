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
  | { kind: 'command'; command: CliCommand; args: Record<string, unknown>; inputFile: string | null; inputKey?: 'plan' | 'draft' | 'corners' | 'labels'; json: boolean; launch: boolean; timeoutSeconds: number }
  | { kind: 'watch'; jobId: string; target?: 'import'; intervalSeconds: number; maxWaitSeconds: number | null; jsonl: boolean; json: boolean; launch: boolean; timeoutSeconds: number }
  | { kind: 'error'; json: boolean; message: string };

const SETTINGS_HELP = `      --analysis-mode standard|fast   (default fast; bounces or --calibration switch to standard)
      --calibration automatic|manual
      --pre-roll 1.5|2.5|5          --post-roll 0.5|1|2|4
      --normalize-vfr | --no-normalize-vfr
      --scoreboard-style classic|classic-orange|classic-green|red-blue
      --bounces-gt <n> | --bounces-gte <n> | --duration-tier short_rally|rally|long_rally`;

export const CLI_USAGE = `Usage: ttcut [--json] [--no-launch] [--timeout <seconds>] <command>

Commands:
  version                 TTcut and protocol versions
  capabilities            What this TTcut can do now, feature by feature
  doctor                  Check the platform and bundled components
  settings show           Saved settings and product defaults
  settings resolve        Settings one job would run with; nothing is saved
${SETTINGS_HELP}
      --input <file.json>           The same fields as a JSON object
  jobs plan <path>...     Check videos and settings for a job without starting it
  jobs submit <path>...   Start the job; prints its ID at once
      --recursive                   Include subfolders of named folders
      --select all|highlights|analyze-only
      --output separate|merged      One video per source, or one for the job
      --request-id <id>             (submit) Repeating it returns the same job
      --phone-import <import-id>    Instead of paths: the videos a phone import copied;
                                    the finished videos go back to that phone
      --computer-only               (with --phone-import) Keep them on the computer only
      (and the settings options above; --input <file.json> takes the whole request)
  jobs list               Recent jobs
  jobs status <job-id>    Progress, outputs and the next action
  jobs watch <job-id>     Wait until the job finishes
      --interval <seconds>  --max-wait <seconds>  --jsonl (one progress object per line)
  jobs cancel <job-id>    Stop this job; sources and finished videos stay
  jobs retry <job-id>     Run failed, cancelled or interrupted items again
      --item <n>                    Only this item
  jobs calibrate <job-id> --item <n> --input <corners.json>
                          Table corners for an item waiting for them; it is analyzed again
  frames calibration <video>  Frames to mark the table corners on
      --count <1-6> | --at <seconds> (repeatable)
  calibration check <video> --input <corners.json> [--frame <frame.jpg>]
                          Check corners and draw them on the frame; changes nothing
  analyses list           Analyses in TTcut's history, with their IDs
  rallies list <analysis-id>  Rallies with times, bounce counts and cut times
      --bounces-gt <n> | --bounces-gte <n>
      --pre-roll <seconds> --post-roll <seconds>  (cut times; default: settings)
  rallies inspect <analysis-id> <rally-id>  Frames of one rally, to judge it
      --window end|start|full  --frames <1-12>  --sheet  --clip (at most 4 s)
  evidence clear          Delete every frame, sheet and clip TTcut gave out
  matches create --input <match.json>   A match from analyses: players, format, start score
  matches list            Scored matches
  matches show <match-id> Points with winners, the score before each, and what needs review
  matches update <match-id> --input <update.json>
                          Winners, lets, known scores, missed points (needs base_revision)
  matches review <match-id>  Points waiting for a decision, with their times
  matches evaluate <match-id> --input <labels.json>
                          Winners compared with human labels, per model
  matches plan <match-id>    The export plan a query gives, without rendering
  matches export <match-id>  Render it; a scoreboard output waits for review, then continues
      --winner left|right  --bounces-gt <n> | --bounces-gte <n>  --scoreboard <style>
      --label <name>  --pre-roll <s> --post-roll <s>  --request-id <id> (export)
  drafts show <analysis-id>   The custom-edit draft (or the one TTcut would start from)
  drafts save <analysis-id> --input <draft.json> --base-revision <n|none>
                          Replace the draft, if nobody saved it since that revision
  exports check --input <plan.json>   Check an export plan without rendering it
  exports render --input <plan.json>  Render every output of an export plan as a job
      --request-id <id>             Repeating it returns the same job
  phone devices           Connected Android phones and what to do if none is ready
  phone scan              Videos shot on a day on the phone (default: today, local time)
      --day today|yesterday|YYYY-MM-DD  --device <device-id>
  phone covers <scan-id> --refs v1,v2   The phone's own covers of some videos (at most 12)
  phone import <scan-id>  Copy the day's videos (or --refs v1,v3) to the computer
      --request-id <id>             Repeating it returns the same import
  phone status <import-id>  Copy progress and the computer paths
  phone watch <import-id>   Wait until the copy finishes  --interval  --max-wait
  phone retry <import-id>   Copy the failed files again
  phone cancel <import-id>  Stop copying; files already copied stay
  phone send <job-id>     Send the job's videos to a phone (now, or when it finishes)
      --device <device-id>  --confirm (recovered videos, after the user agreed)  --retry
  help                    This help (with --json: machine-readable)

Paths must be absolute. --json prints exactly one JSON object on stdout.
Exit codes: 0 success, 1 failure, 2 invalid arguments or conflict,
3 missing capability, 4 waiting for the user, 5 partial failure,
6 cancelled, 7 TTcut unavailable.`;

const SETTINGS_FLAGS = ['--analysis-mode', '--calibration', '--pre-roll', '--post-roll', '--normalize-vfr', '--no-normalize-vfr',
  '--scoreboard-style', '--bounces-gt', '--bounces-gte', '--duration-tier'] as const;

export const CLI_HELP_JSON = {
  protocol_version: CLI_PROTOCOL_VERSION,
  global_options: ['--json', '--no-launch', '--timeout <seconds>'],
  commands: {
    version: { args: [] },
    capabilities: { args: [] },
    doctor: { args: [] },
    'settings show': { args: [] },
    'settings resolve': { args: [...SETTINGS_FLAGS, '--input'] },
    'jobs plan': { positional: '<path>...', args: ['--recursive', '--select', '--output', '--phone-import', '--computer-only', ...SETTINGS_FLAGS, '--input'] },
    'jobs submit': { positional: '<path>...', args: ['--recursive', '--select', '--output', '--request-id', '--phone-import', '--computer-only', ...SETTINGS_FLAGS, '--input'] },
    'jobs list': { args: [] },
    'jobs status': { positional: '<job-id>', args: [] },
    'jobs watch': { positional: '<job-id>', args: ['--interval', '--max-wait', '--jsonl'] },
    'jobs cancel': { positional: '<job-id>', args: [] },
    'jobs retry': { positional: '<job-id>', args: ['--item'] },
    'analyses list': { args: [] },
    'rallies list': { positional: '<analysis-id>', args: ['--bounces-gt', '--bounces-gte', '--pre-roll', '--post-roll'] },
    'exports check': { args: ['--input'] },
    'exports render': { args: ['--input', '--request-id'] },
    'drafts show': { positional: '<analysis-id>', args: [] },
    'drafts save': { positional: '<analysis-id>', args: ['--input', '--base-revision'] },
    'jobs calibrate': { positional: '<job-id>', args: ['--item', '--input'] },
    'frames calibration': { positional: '<video>', args: ['--count', '--at'] },
    'calibration check': { positional: '<video>', args: ['--input', '--frame'] },
    'rallies inspect': { positional: '<analysis-id> <rally-id>', args: ['--window', '--frames', '--sheet', '--clip'] },
    'evidence clear': { args: [] },
    'matches create': { args: ['--input'] },
    'matches list': { args: [] },
    'matches show': { positional: '<match-id>', args: [] },
    'matches update': { positional: '<match-id>', args: ['--input'] },
    'matches review': { positional: '<match-id>', args: [] },
    'matches evaluate': { positional: '<match-id>', args: ['--input'] },
    'matches plan': { positional: '<match-id>', args: ['--winner', '--bounces-gt', '--bounces-gte', '--scoreboard', '--label', '--pre-roll', '--post-roll'] },
    'matches export': { positional: '<match-id>', args: ['--winner', '--bounces-gt', '--bounces-gte', '--scoreboard', '--label', '--pre-roll', '--post-roll', '--request-id'] },
    'phone devices': { args: [] },
    'phone scan': { args: ['--day', '--device'] },
    'phone covers': { positional: '<scan-id>', args: ['--refs'] },
    'phone import': { positional: '<scan-id>', args: ['--refs', '--request-id'] },
    'phone status': { positional: '<import-id>', args: [] },
    'phone watch': { positional: '<import-id>', args: ['--interval', '--max-wait', '--jsonl'] },
    'phone retry': { positional: '<import-id>', args: [] },
    'phone cancel': { positional: '<import-id>', args: [] },
    'phone send': { positional: '<job-id>', args: ['--device', '--confirm', '--retry'] },
  },
  match: {
    create: '{title?, players: {left: {name, appearance?}, right: {name, appearance?}}, format?: {games_to_win: 3, points_per_game: 11, win_by: 2}, start?: {left, right, left_games, right_games}, analysis_ids: [...]}',
    update: '{base_revision, judgments?: [{point_id, winner: "left"|"right"|null, status?: "counted"|"let"|"not_a_point", by: "agent"|"user", judged_by?, note?}], anchors?: {set?: [{point_id, score: {left, right, left_games, right_games}, source: "user"|"screen"}], remove?: [point_id]}, add_points?: [{after_point_id, source_key, start_seconds, end_seconds, winner?, by?}], players?, format?, start?, title?}',
    rules: [
      'left and right are the scoreboard rows, fixed to the players; changing ends never swaps them.',
      'An agent judgment never replaces a winner the user decided (by: "user").',
      'An unknown winner leaves later scores unknown until a known score (anchor); nothing is guessed.',
      'A known score that disagrees with the winners before it puts those points up for review.',
    ],
  },
  table_corners: {
    schema_version: 1,
    shape: '{schema_version: 1, frame_width, frame_height, points: [[x, y], [x, y], [x, y], [x, y]]}',
    rules: [
      'Points are the four outer corners of the table top, in pixels of the frame TTcut gave out, in any order.',
      'frame_width and frame_height are that frame\'s size as TTcut reported it.',
    ],
  },
  export_plan: {
    schema_version: 1,
    shape: '{schema_version: 1, sources: [{source_key, analysis_id, analyzed_at, draft_revision?}], segments: [{segment_id, source_key, rally_id?, start_seconds, end_seconds}], outputs: [{output_id, segment_ids, label}]}',
    rules: [
      'Each analysis is listed once as a source; segments refer to it by source_key.',
      'Segments are rendered exactly as given, in the order an output lists them; a rally may appear in several segments.',
      'analyzed_at (and draft_revision, when set) must match the analysis now, or the output is refused as stale.',
      'label becomes part of the file name, saved next to the source of the first segment.',
    ],
  },
  job_exit_codes: { completed: 0, waiting_user: 4, partial_failure: 5, failed: 1, cancelled: 6, interrupted: 1 },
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

/** Reads the settings options into a job-settings request. Returns false for other flags. */
function readSettingsFlag(flag: string, next: () => string, set: (key: string, value: unknown) => void): boolean {
  switch (flag) {
    case '--analysis-mode': set('analysis_mode', next()); return true;
    case '--calibration': set('calibration_method', next()); return true;
    case '--pre-roll': set('pre_roll_seconds', numberValue(flag, next())); return true;
    case '--post-roll': set('post_roll_seconds', numberValue(flag, next())); return true;
    case '--normalize-vfr': set('normalize_variable_frame_rate', true); return true;
    case '--no-normalize-vfr': set('normalize_variable_frame_rate', false); return true;
    case '--scoreboard-style': set('scoreboard_style', next()); return true;
    case '--bounces-gt': set('highlight', { kind: 'bounces', op: 'gt', value: numberValue(flag, next()) }); return true;
    case '--bounces-gte': set('highlight', { kind: 'bounces', op: 'gte', value: numberValue(flag, next()) }); return true;
    case '--duration-tier': set('highlight', { kind: 'duration_tier', tier: next() }); return true;
    default: return false;
  }
}

function setter(target: Record<string, unknown>) {
  return (key: string, value: unknown) => {
    if (Object.hasOwn(target, key)) throw new Error(`Only one value may be given for ${key}.`);
    target[key] = value;
  };
}

const COMMAND_WORDS: Record<string, CliCommand | 'jobs.watch' | 'phone.watch'> = {
  version: 'version',
  capabilities: 'capabilities',
  doctor: 'doctor',
  'settings show': 'settings.show',
  'settings resolve': 'settings.resolve',
  'jobs plan': 'jobs.plan',
  'jobs submit': 'jobs.submit',
  'jobs list': 'jobs.list',
  'jobs status': 'jobs.status',
  'jobs watch': 'jobs.watch',
  'jobs cancel': 'jobs.cancel',
  'jobs retry': 'jobs.retry',
  'analyses list': 'analyses.list',
  'rallies list': 'rallies.list',
  'exports check': 'exports.check',
  'exports render': 'exports.render',
  'drafts show': 'drafts.show',
  'drafts save': 'drafts.save',
  'jobs calibrate': 'jobs.calibrate',
  'frames calibration': 'frames.calibration',
  'calibration check': 'calibration.check',
  'rallies inspect': 'rallies.inspect',
  'evidence clear': 'evidence.clear',
  'matches create': 'matches.create',
  'matches list': 'matches.list',
  'matches show': 'matches.show',
  'matches update': 'matches.update',
  'matches review': 'matches.review',
  'matches plan': 'matches.plan',
  'matches export': 'matches.export',
  'matches evaluate': 'matches.evaluate',
  'phone devices': 'phone.devices',
  'phone scan': 'phone.scan',
  'phone covers': 'phone.covers',
  'phone import': 'phone.import',
  'phone status': 'phone.status',
  'phone watch': 'phone.watch',
  'phone retry': 'phone.retry',
  'phone cancel': 'phone.cancel',
  'phone send': 'phone.send',
};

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
    if (help || rest.length === 0 || rest[0] === 'help') return { kind: 'help', json };
    const two = rest.slice(0, 2).join(' ');
    const wordCount = Object.hasOwn(COMMAND_WORDS, two) ? 2 : Object.hasOwn(COMMAND_WORDS, rest[0]!) ? 1 : 0;
    if (wordCount === 0) throw new Error(`Unknown command: ${rest.slice(0, 2).join(' ')}. Run "ttcut help".`);
    const name = rest.slice(0, wordCount).join(' ');
    const command = COMMAND_WORDS[name]!;
    const tokens = rest.slice(wordCount);

    const args: Record<string, unknown> = {};
    const settings: Record<string, unknown> = {};
    const positionals: string[] = [];
    let inputFile: string | null = null;
    let intervalSeconds = 2;
    let maxWaitSeconds: number | null = null;
    let jsonl = false;
    const isJobRequest = command === 'jobs.plan' || command === 'jobs.submit';
    const isExport = command === 'exports.check' || command === 'exports.render';
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      const next = () => {
        const value = tokens[index + 1];
        if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value.`);
        index += 1;
        return value;
      };
      if (!token.startsWith('--')) {
        positionals.push(token);
        continue;
      }
      if (command === 'settings.resolve' || isJobRequest) {
        if (readSettingsFlag(token, next, setter(command === 'settings.resolve' ? args : settings))) continue;
        if (token === '--input') { inputFile = next(); continue; }
      }
      if (isJobRequest) {
        if (token === '--recursive') { setter(args)('recursive', true); continue; }
        if (token === '--select') { setter(args)('select', next().replace('-', '_')); continue; }
        if (token === '--output') { setter(args)('output', next()); continue; }
        if (token === '--request-id' && command === 'jobs.submit') { setter(args)('request_id', next()); continue; }
        if (token === '--phone-import') { setter(args)('phone_import', next()); continue; }
        if (token === '--computer-only') { setter(args)('send_to_phone', false); continue; }
      }
      if (command === 'phone.scan') {
        if (token === '--day') { setter(args)('day', next()); continue; }
        if (token === '--device') { setter(args)('device_id', next()); continue; }
      }
      if ((command === 'phone.covers' || command === 'phone.import') && token === '--refs') { setter(args)('refs', next().split(',').map((ref) => ref.trim()).filter(Boolean)); continue; }
      if (command === 'phone.import' && token === '--request-id') { setter(args)('request_id', next()); continue; }
      if (command === 'phone.send') {
        if (token === '--device') { setter(args)('device_id', next()); continue; }
        if (token === '--confirm') { setter(args)('confirm', true); continue; }
        if (token === '--retry') { setter(args)('retry', true); continue; }
      }
      if ((command === 'jobs.retry' || command === 'jobs.calibrate') && token === '--item') { setter(args)('item', numberValue(token, next())); continue; }
      if ((command === 'jobs.calibrate' || command === 'calibration.check') && token === '--input') { inputFile = next(); continue; }
      if (command === 'calibration.check' && token === '--frame') { setter(args)('frame_path', next()); continue; }
      if (command === 'frames.calibration') {
        if (token === '--count') { setter(args)('count', numberValue(token, next())); continue; }
        if (token === '--at') { args.at = [...(args.at as number[] | undefined ?? []), numberValue(token, next())]; continue; }
      }
      if (command === 'matches.create' || command === 'matches.update' || command === 'matches.evaluate') {
        if (token === '--input') { inputFile = next(); continue; }
      }
      if (command === 'matches.plan' || command === 'matches.export') {
        if (token === '--winner') { setter(args)('winner', next()); continue; }
        if (token === '--bounces-gt' || token === '--bounces-gte') { setter(args)('bounces', { op: token === '--bounces-gt' ? 'gt' : 'gte', value: numberValue(token, next()) }); continue; }
        if (token === '--scoreboard') { setter(args)('scoreboard', { style: next() }); continue; }
        if (token === '--label') { setter(args)('label', next()); continue; }
        if (token === '--pre-roll') { setter(args)('pre_roll_seconds', numberValue(token, next())); continue; }
        if (token === '--post-roll') { setter(args)('post_roll_seconds', numberValue(token, next())); continue; }
        if (token === '--request-id' && command === 'matches.export') { setter(args)('request_id', next()); continue; }
      }
      if (command === 'rallies.inspect') {
        if (token === '--window') { setter(args)('window', next()); continue; }
        if (token === '--frames') { setter(args)('frames', numberValue(token, next())); continue; }
        if (token === '--sheet') { setter(args)('sheet', true); continue; }
        if (token === '--clip') { setter(args)('clip', true); continue; }
      }
      if (command === 'rallies.list') {
        if (token === '--bounces-gt' || token === '--bounces-gte') { setter(args)('bounces', { op: token === '--bounces-gt' ? 'gt' : 'gte', value: numberValue(token, next()) }); continue; }
        if (token === '--pre-roll') { setter(args)('pre_roll_seconds', numberValue(token, next())); continue; }
        if (token === '--post-roll') { setter(args)('post_roll_seconds', numberValue(token, next())); continue; }
      }
      if (command === 'drafts.save') {
        if (token === '--input') { inputFile = next(); continue; }
        if (token === '--base-revision') {
          const raw = next();
          setter(args)('base_revision', raw === 'none' ? null : numberValue(token, raw));
          continue;
        }
      }
      if (isExport) {
        if (token === '--input') { inputFile = next(); continue; }
        if (token === '--request-id' && command === 'exports.render') { setter(args)('request_id', next()); continue; }
      }
      if (command === 'jobs.watch' || command === 'phone.watch') {
        if (token === '--interval') { intervalSeconds = numberValue(token, next()); continue; }
        if (token === '--max-wait') { maxWaitSeconds = numberValue(token, next()); continue; }
        if (token === '--jsonl') { jsonl = true; continue; }
      }
      throw new Error(`Unknown option for ${name}: ${token}`);
    }

    const needsJobId = command === 'jobs.status' || command === 'jobs.watch' || command === 'jobs.cancel' || command === 'jobs.retry' || command === 'jobs.calibrate';
    if (needsJobId) {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one job ID.`);
      args.job_id = positionals[0];
    } else if (isJobRequest) {
      if (positionals.length) args.inputs = positionals;
      if (Object.keys(settings).length) args.settings = settings;
      if (inputFile && (positionals.length || Object.keys(settings).length || Object.keys(args).some((key) => key !== 'request_id'))) {
        throw new Error('Use either --input or paths and options, not both.');
      }
      if (!inputFile && positionals.length === 0 && !args.phone_import) throw new Error(`${name} needs at least one video or folder path, or --phone-import.`);
      if (args.phone_import && positionals.length) throw new Error('Use either paths or --phone-import, not both.');
      if (args.send_to_phone === false && !args.phone_import) throw new Error('--computer-only goes with --phone-import.');
    } else if (command === 'rallies.list' || command === 'drafts.show' || command === 'drafts.save') {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one analysis ID.`);
      args.analysis_id = positionals[0];
    } else if (command === 'matches.show' || command === 'matches.update' || command === 'matches.evaluate' || command === 'matches.review' || command === 'matches.plan' || command === 'matches.export') {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one match ID.`);
      args.match_id = positionals[0];
    } else if (command === 'phone.covers' || command === 'phone.import') {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one scan ID.`);
      args.scan_id = positionals[0];
    } else if (command === 'phone.status' || command === 'phone.watch' || command === 'phone.retry' || command === 'phone.cancel') {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one import ID.`);
      args.import_id = positionals[0];
    } else if (command === 'phone.send') {
      if (positionals.length !== 1) throw new Error('phone send needs exactly one job ID.');
      args.job_id = positionals[0];
    } else if (command === 'rallies.inspect') {
      if (positionals.length !== 2) throw new Error('rallies inspect needs an analysis ID and a rally ID.');
      [args.analysis_id, args.rally_id] = positionals;
    } else if (command === 'frames.calibration' || command === 'calibration.check') {
      if (positionals.length !== 1) throw new Error(`${name} needs exactly one video path.`);
      args.path = positionals[0];
    } else if (positionals.length) {
      throw new Error(`${name} takes no paths.`);
    }
    if (isExport && !inputFile) throw new Error(`${name} needs --input <plan.json>.`);
    if (command === 'drafts.save') {
      if (!inputFile) throw new Error('drafts save needs --input <draft.json>.');
      if (!Object.hasOwn(args, 'base_revision')) throw new Error('drafts save needs --base-revision (the revision from drafts show, or none).');
      return { kind: 'command', command, args, inputFile, inputKey: 'draft', json, launch, timeoutSeconds };
    }
    if ((command === 'matches.create' || command === 'matches.update' || command === 'matches.evaluate') && !inputFile) throw new Error(`${name} needs --input <file.json>.`);
    if (command === 'matches.evaluate') return { kind: 'command', command, args, inputFile, inputKey: 'labels', json, launch, timeoutSeconds };
    if (command === 'jobs.calibrate' || command === 'calibration.check') {
      if (!inputFile) throw new Error(`${name} needs --input <corners.json>.`);
      if (command === 'jobs.calibrate' && !Object.hasOwn(args, 'item')) throw new Error('jobs calibrate needs --item <n>.');
      return { kind: 'command', command, args, inputFile, inputKey: 'corners', json, launch, timeoutSeconds };
    }
    if (command === 'settings.resolve' && inputFile && Object.keys(args).length) throw new Error('Use either --input or individual options, not both.');
    if (command === 'phone.covers' && !args.refs) throw new Error('phone covers needs --refs v1,v2.');
    if (command === 'jobs.watch' || command === 'phone.watch') {
      if (intervalSeconds < 0.2 || intervalSeconds > 60) throw new Error('--interval must be between 0.2 and 60 seconds.');
      if (maxWaitSeconds !== null && maxWaitSeconds <= 0) throw new Error('--max-wait must be positive.');
      if (command === 'phone.watch') return { kind: 'watch', jobId: String(args.import_id), target: 'import', intervalSeconds, maxWaitSeconds, jsonl, json, launch, timeoutSeconds };
      return { kind: 'watch', jobId: String(args.job_id), intervalSeconds, maxWaitSeconds, jsonl, json, launch, timeoutSeconds };
    }
    if (isExport) return { kind: 'command', command, args, inputFile, inputKey: 'plan', json, launch, timeoutSeconds };
    return { kind: 'command', command, args, inputFile, json, launch, timeoutSeconds };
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

const JOB_EXIT_CODES: Record<string, number> = {
  completed: CLI_EXIT_CODES.success,
  partial_failure: CLI_EXIT_CODES.partial_failure,
  failed: CLI_EXIT_CODES.failure,
  cancelled: CLI_EXIT_CODES.cancelled,
  interrupted: CLI_EXIT_CODES.failure,
  waiting_user: CLI_EXIT_CODES.waiting_user,
};

type JobStatusView = {
  status: string;
  waiting_for: string | null;
  phone?: { status: string } | null;
  progress: Record<string, unknown>;
  items: Array<{ index: number; status: string; stage: string | null; percent: number | null }>;
};

export async function runCli(argv: readonly string[], deps: CliClientDependencies): Promise<number> {
  const parsed = parseCliArguments(argv);
  if (parsed.kind === 'help') {
    if (parsed.json) return emit(deps, true, { schema_version: CLI_PROTOCOL_VERSION, request_id: null, ok: true, result: CLI_HELP_JSON });
    await deps.write('stdout', `${CLI_USAGE}\n`);
    return CLI_EXIT_CODES.success;
  }
  if (parsed.kind === 'error') return emit(deps, parsed.json, localFailure('invalid_arguments', parsed.message));

  const sleep = deps.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const timeoutMs = parsed.timeoutSeconds * 1000;
  let launched = false;
  const attempt = async (command: CliCommand, args: Record<string, unknown>): Promise<CliResponse> => {
    const descriptor = await deps.readDescriptor();
    if (!descriptor) throw new ConnectionUnavailable('TTcut is not running.');
    return sendCliRequest(descriptor, {
      protocol_version: CLI_PROTOCOL_VERSION,
      request_id: deps.createRequestId(),
      token: descriptor.token,
      command,
      args,
      client_version: deps.clientVersion,
    }, timeoutMs);
  };
  /** Sends one request, starting TTcut once if it is not running. */
  const call = async (command: CliCommand, args: Record<string, unknown>): Promise<CliResponse> => {
    try {
      try {
        return await attempt(command, args);
      } catch (error) {
        if (!(error instanceof ConnectionUnavailable)) throw error;
        if (!parsed.launch) return localFailure('unavailable', 'TTcut is not running. Start TTcut or omit --no-launch.');
      }
      // The desktop instance owns all work; start it and wait until it accepts connections.
      if (!launched) {
        deps.launchApp();
        launched = true;
      }
      const deadline = Date.now() + (deps.launchTimeoutMs ?? 30_000);
      while (Date.now() < deadline) {
        await sleep(250);
        try {
          return await attempt(command, args);
        } catch (error) {
          if (!(error instanceof ConnectionUnavailable)) throw error;
        }
      }
      return localFailure('unavailable', 'TTcut did not start in time. Open TTcut and try again.');
    } catch (error) {
      return localFailure('internal_error', error instanceof Error ? error.message : String(error));
    }
  };

  if (parsed.kind === 'watch') return watchJob(parsed, call, deps, sleep);

  let args = parsed.args;
  if (parsed.inputFile) {
    try {
      const value = JSON.parse(await deps.readTextFile(parsed.inputFile)) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      // A plan or draft file is that object; options the parser allowed beside --input
      // (a request ID, the analysis ID and base revision of a draft) are kept.
      const body = parsed.inputKey ? { [parsed.inputKey]: value } : value as Record<string, unknown>;
      args = { ...body, ...parsed.args };
    } catch {
      return emit(deps, parsed.json, localFailure('invalid_arguments', 'The --input file must contain one JSON object.'));
    }
  }
  return emit(deps, parsed.json, await call(parsed.command, args));
}

/**
 * Polls a job until it finishes. --json prints only the final status; --jsonl
 * prints one progress object per change, then the final response.
 */
async function watchJob(
  parsed: Extract<ParsedCli, { kind: 'watch' }>,
  call: (command: CliCommand, args: Record<string, unknown>) => Promise<CliResponse>,
  deps: CliClientDependencies,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<number> {
  const machine = parsed.json || parsed.jsonl;
  const started = Date.now();
  let last = '';
  if (parsed.target === 'import') return watchImport(parsed, call, deps, sleep);
  while (true) {
    const response = await call('jobs.status', { job_id: parsed.jobId });
    if (!response.ok) return emit(deps, machine, response);
    const view = response.result as JobStatusView;
    const active = view.items.find((item) => item.status === 'analyzing' || item.status === 'exporting') ?? null;
    const snapshot = { status: view.status, waiting_for: view.waiting_for, progress: view.progress, active };
    const key = JSON.stringify(snapshot);
    if (key !== last) {
      last = key;
      if (parsed.jsonl) await deps.write('stdout', `${JSON.stringify({ schema_version: CLI_PROTOCOL_VERSION, type: 'progress', job_id: parsed.jobId, ...snapshot })}\n`);
      else if (!parsed.json) {
        const where = active ? ` item ${active.index} ${active.status}${active.stage ? ` ${active.stage}` : ''}${active.percent === null ? '' : ` ${active.percent}%`}` : '';
        await deps.write('stderr', `ttcut: ${view.status}${view.waiting_for ? ` (waiting for ${view.waiting_for})` : ''}${where}\n`);
      }
    }
    // A job whose videos go to a phone is done when they are saved there, or wait for the user.
    const phoneStatus = view.phone?.status ?? null;
    const phoneBusy = phoneStatus === 'waiting_for_export' || phoneStatus === 'sending';
    const finished = Object.hasOwn(JOB_EXIT_CODES, view.status) && !(phoneBusy && (view.status === 'completed' || view.status === 'partial_failure'));
    const timedOut = parsed.maxWaitSeconds !== null && Date.now() - started >= parsed.maxWaitSeconds * 1000;
    if (finished || timedOut) {
      await emit(deps, machine, response);
      // Still running after --max-wait: success, and result.status says so.
      if (!finished) return CLI_EXIT_CODES.success;
      const code = JOB_EXIT_CODES[view.status]!;
      if (code !== CLI_EXIT_CODES.success) return code;
      return phoneStatus ? PHONE_EXIT_CODES[phoneStatus] ?? code : code;
    }
    await sleep(parsed.intervalSeconds * 1000);
  }
}

const PHONE_EXIT_CODES: Record<string, number> = {
  waiting_for_device: CLI_EXIT_CODES.waiting_user,
  awaiting_confirmation: CLI_EXIT_CODES.waiting_user,
  partial: CLI_EXIT_CODES.partial_failure,
  failed: CLI_EXIT_CODES.partial_failure,
};

const IMPORT_EXIT_CODES: Record<string, number> = {
  finished: CLI_EXIT_CODES.success,
  partial: CLI_EXIT_CODES.partial_failure,
  failed: CLI_EXIT_CODES.failure,
  cancelled: CLI_EXIT_CODES.cancelled,
  waiting_for_device: CLI_EXIT_CODES.waiting_user,
};

/** Polls a phone import until the copy stops: finished, failed, cancelled or waiting for the phone. */
async function watchImport(
  parsed: Extract<ParsedCli, { kind: 'watch' }>,
  call: (command: CliCommand, args: Record<string, unknown>) => Promise<CliResponse>,
  deps: CliClientDependencies,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<number> {
  const machine = parsed.json || parsed.jsonl;
  const started = Date.now();
  let last = '';
  while (true) {
    const response = await call('phone.status', { import_id: parsed.jobId });
    if (!response.ok) return emit(deps, machine, response);
    const view = response.result as { status: string; ready: number; failed: number; total: number };
    const snapshot = { status: view.status, ready: view.ready, failed: view.failed, total: view.total };
    const key = JSON.stringify(snapshot);
    if (key !== last) {
      last = key;
      if (parsed.jsonl) await deps.write('stdout', `${JSON.stringify({ schema_version: CLI_PROTOCOL_VERSION, type: 'progress', import_id: parsed.jobId, ...snapshot })}\n`);
      else if (!parsed.json) await deps.write('stderr', `ttcut: ${view.status} ${view.ready}/${view.total}\n`);
    }
    const finished = Object.hasOwn(IMPORT_EXIT_CODES, view.status);
    const timedOut = parsed.maxWaitSeconds !== null && Date.now() - started >= parsed.maxWaitSeconds * 1000;
    if (finished || timedOut) {
      await emit(deps, machine, response);
      return finished ? IMPORT_EXIT_CODES[view.status]! : CLI_EXIT_CODES.success;
    }
    await sleep(parsed.intervalSeconds * 1000);
  }
}
