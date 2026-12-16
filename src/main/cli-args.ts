import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ANALYSIS_MODE_VALUES, type CustomExportSegment } from '../shared/contracts';

export const usage = [
  'TTcut --cli probe <video>',
  'TTcut --cli analyze <video> [--analysis standard|fast]',
  'TTcut --cli export <analysisId> [--mode all|highlight | --segments "[[1,3.5],[8,12]]"]',
  'TTcut --cli cut <video> [--analysis standard|fast] [--mode all|highlight | --segments "[[1,3.5],[8,12]]"]',
];

const ranges = z.array(z.tuple([z.number().nonnegative(), z.number().positive()])).min(1);

function parseSegments(json: string): CustomExportSegment[] {
  const times = ranges.parse(JSON.parse(json));
  return times.map(([start, end], index) => {
    if (end <= start || (index > 0 && start < times[index - 1]![1])) {
      throw new Error('Expected increasing, non-overlapping [start, end] pairs in seconds.');
    }
    return {
      source: 'manual', clip_id: `cli_${index + 1}`, display_index: index + 1,
      start_time_seconds: start, end_time_seconds: end,
    };
  });
}

export function parseCliArgs(args: string[]) {
  if (!args.length || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]!))) {
    return { command: 'help' } as const;
  }
  const { positionals, values, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: { mode: { type: 'string' }, analysis: { type: 'string' }, segments: { type: 'string' } },
  });
  if (tokens.filter((token) => token.kind === 'option').length !== Object.keys(values).length) {
    throw new Error('Duplicate option.');
  }
  const [command, input] = z.tuple([
    z.enum(['probe', 'analyze', 'export', 'cut']), z.string().min(1),
  ]).parse(positionals);
  if (values.analysis !== undefined && command !== 'cut' && command !== 'analyze') {
    throw new Error('--analysis requires analyze or cut.');
  }
  if (values.mode !== undefined || values.segments !== undefined) {
    if (command !== 'export' && command !== 'cut') throw new Error('--mode and --segments require export or cut.');
    if (values.mode !== undefined && values.segments !== undefined) throw new Error('Choose --mode or --segments.');
  }
  if (command === 'export') z.string().uuid().parse(input);
  return {
    command, input,
    analysis: z.enum(ANALYSIS_MODE_VALUES).optional().parse(values.analysis),
    mode: z.enum(['all', 'highlight']).default('all').parse(values.mode),
    segments: values.segments === undefined ? undefined : parseSegments(values.segments),
  };
}
