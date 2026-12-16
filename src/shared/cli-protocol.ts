import { z } from 'zod';

/**
 * Local protocol between the `ttcut` command and the TTcut main process.
 * One JSON object per line in each direction. The main process owns every
 * file, device, history and task; the command only sends requests.
 */
export const CLI_PROTOCOL_VERSION = 1 as const;
export const CLI_MAX_LINE_BYTES = 1024 * 1024;
export const CLI_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export const CLI_COMMANDS = [
  'version',
  'capabilities',
  'doctor',
  'settings.show',
  'settings.resolve',
  'jobs.plan',
  'jobs.submit',
  'jobs.list',
  'jobs.status',
  'jobs.cancel',
  'jobs.retry',
  'analyses.list',
  'rallies.list',
  'exports.check',
  'exports.render',
  'drafts.show',
  'drafts.save',
  'frames.calibration',
  'calibration.check',
  'jobs.calibrate',
  'rallies.inspect',
  'evidence.clear',
  'matches.create',
  'matches.list',
  'matches.show',
  'matches.update',
  'matches.review',
  'matches.plan',
  'matches.export',
  'matches.evaluate',
  'phone.devices',
  'phone.scan',
  'phone.covers',
  'phone.import',
  'phone.status',
  'phone.retry',
  'phone.cancel',
  'phone.send',
] as const;
export type CliCommand = typeof CLI_COMMANDS[number];

export const CLI_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'unsupported_protocol',
  'unknown_command',
  'invalid_arguments',
  'conflict',
  'capability_missing',
  'waiting_user',
  'partial_failure',
  'cancelled',
  'unavailable',
  'internal_error',
] as const;
export type CliErrorCode = typeof CLI_ERROR_CODES[number];

/** Exit codes an agent can branch on without parsing messages. */
export const CLI_EXIT_CODES = {
  success: 0,
  failure: 1,
  invalid_arguments: 2,
  capability_missing: 3,
  waiting_user: 4,
  partial_failure: 5,
  cancelled: 6,
  unavailable: 7,
} as const;
export type CliExitCode = typeof CLI_EXIT_CODES[keyof typeof CLI_EXIT_CODES];

export function exitCodeForError(code: CliErrorCode): CliExitCode {
  switch (code) {
    case 'invalid_request':
    case 'unknown_command':
    case 'invalid_arguments':
    case 'conflict':
      return CLI_EXIT_CODES.invalid_arguments;
    case 'capability_missing':
      return CLI_EXIT_CODES.capability_missing;
    case 'waiting_user':
      return CLI_EXIT_CODES.waiting_user;
    case 'partial_failure':
      return CLI_EXIT_CODES.partial_failure;
    case 'cancelled':
      return CLI_EXIT_CODES.cancelled;
    case 'unavailable':
    case 'unsupported_protocol':
      return CLI_EXIT_CODES.unavailable;
    case 'unauthorized':
    case 'internal_error':
      return CLI_EXIT_CODES.failure;
  }
}

export const cliRequestSchema = z.object({
  protocol_version: z.literal(CLI_PROTOCOL_VERSION),
  request_id: z.string().min(1).max(128),
  token: z.string().regex(CLI_TOKEN_PATTERN),
  command: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()).default({}),
  client_version: z.string().min(1).max(64).optional(),
}).strict();
export type CliRequest = z.input<typeof cliRequestSchema>;

export const cliErrorSchema = z.object({
  code: z.enum(CLI_ERROR_CODES),
  message: z.string(),
  details: z.unknown().optional(),
}).strict();
export type CliErrorBody = z.infer<typeof cliErrorSchema>;

export const cliResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    schema_version: z.literal(CLI_PROTOCOL_VERSION),
    request_id: z.string().nullable(),
    ok: z.literal(true),
    result: z.unknown(),
  }).strict(),
  z.object({
    schema_version: z.literal(CLI_PROTOCOL_VERSION),
    request_id: z.string().nullable(),
    ok: z.literal(false),
    error: cliErrorSchema,
  }).strict(),
]);
export type CliResponse = z.infer<typeof cliResponseSchema>;

/** Written by the main process so the command can find and authenticate to it. */
export const cliEndpointDescriptorSchema = z.object({
  schema_version: z.literal(1),
  protocol_version: z.literal(CLI_PROTOCOL_VERSION),
  transport: z.enum(['pipe', 'unix']),
  address: z.string().min(1),
  token: z.string().regex(CLI_TOKEN_PATTERN),
  pid: z.number().int().positive(),
  app_version: z.string().min(1),
}).strict();
export type CliEndpointDescriptor = z.infer<typeof cliEndpointDescriptorSchema>;

/** An error whose code and message are safe to return to the caller. */
export class CliError extends Error {
  constructor(readonly code: CliErrorCode, message: string, readonly details?: unknown) {
    super(message);
    this.name = 'CliError';
  }
}
