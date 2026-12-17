import { describe, expect, it } from 'vitest';
import provenance from './fixtures/hybrid-provenance.json';
import mobilenetResult from './fixtures/mobilenet-small-result-v4.json';
import { cliJobRequestSchema, effectiveSelect, finalJobStatus, mergedExportPlan, selectionForAnalysis } from '../src/domain/cli-jobs';
import { createCutGroups } from '../src/domain/segments';
import { exportPlanSchema } from '../src/shared/export-plan';
import { validateCustomExportSegments } from '../src/domain/custom-clips';
import { analysisResultSchema, type AnalysisResultV1 } from '../src/shared/contracts';
import type { EffectiveHighlight } from '../src/domain/job-settings';

function hybrid(rallies: Array<[start: number, end: number, bounces: number]>): AnalysisResultV1 {
  const bounceTimes: number[] = [];
  const parsedRallies = rallies.map(([start, end, bounces], index) => {
    for (let bounce = 0; bounce < bounces; bounce += 1) bounceTimes.push(Number((start + (end - start) * (bounce + 0.5) / bounces).toFixed(3)));
    return { id: `rally_${String(index + 1).padStart(3, '0')}`, index: index + 1, start_time_seconds: start, end_time_seconds: end, bounce_count: bounces };
  });
  return analysisResultSchema.parse({
    schema_version: 3,
    video: { path: 'match.mp4', duration_seconds: 120, width: 1280, height: 720, fps: 30, variable_frame_rate: false, video_codec: 'h264', audio_codec: null, container: 'mp4' },
    rally_recognition: structuredClone(provenance),
    rallies: parsedRallies,
    bounce_times_seconds: bounceTimes,
    excluded_fragments: [],
  });
}

const rolls = { pre_roll_seconds: 2.5 as const, post_roll_seconds: 1 as const };
const settings = (highlight: EffectiveHighlight) => ({ ...rolls, highlight });
const productDefault: EffectiveHighlight = { kind: 'product_default', bounce_threshold: 5, duration_tier: 'rally' };

describe('CLI job requests', () => {
  it('defaults to every rally and separate outputs, and to highlights when a condition is given', () => {
    const plain = cliJobRequestSchema.parse({ inputs: ['/videos'] });
    expect(plain).toMatchObject({ recursive: false, output: 'separate', settings: {} });
    expect(effectiveSelect(plain)).toBe('all');
    expect(effectiveSelect(cliJobRequestSchema.parse({ inputs: ['/v'], settings: { highlight: { kind: 'bounces', op: 'gt', value: 8 } } }))).toBe('highlights');
  });

  it('rejects contradictory requests', () => {
    expect(cliJobRequestSchema.safeParse({ inputs: [] }).success).toBe(false);
    expect(cliJobRequestSchema.safeParse({ inputs: ['/v'], select: 'all', settings: { highlight: { kind: 'bounces', op: 'gt', value: 8 } } }).success).toBe(false);
    expect(cliJobRequestSchema.safeParse({ inputs: ['/v'], select: 'analyze_only', output: 'merged' }).success).toBe(false);
    expect(cliJobRequestSchema.safeParse({ inputs: ['/v'], destination: '/tmp' }).success).toBe(false);
  });

});

describe('merged export plan', () => {
  const first = hybrid([[10, 14, 7], [30, 36, 8], [60, 68, 9]]);
  const second = hybrid([[5, 9, 12], [40, 44, 2]]);
  const empty = hybrid([[5, 9, 1]]);
  const source = (index: number, analysis: AnalysisResultV1, selection: ReturnType<typeof pick>) => ({
    index, analysis_id: `${index}1111111-1111-4111-8111-111111111111`, analyzed_at: `t${index}`, analysis, selection,
  });
  const pick = (analysis: AnalysisResultV1, highlight: EffectiveHighlight) => {
    const choice = selectionForAnalysis(analysis, 'highlights', settings(highlight));
    if (choice.kind !== 'export') throw new Error(choice.kind);
    return choice.selection;
  };

  it('expands a desktop selection exactly as the merged batch export does', () => {
    const selection = pick(first, { kind: 'bounces', op: 'gt', value: 7 });
    const plan = mergedExportPlan([source(1, first, selection)])!;
    const groups = createCutGroups(first, selection).sort((a, b) => a.start - b.start);
    expect(plan.segments.map((segment) => [segment.start_seconds, segment.end_seconds])).toEqual(groups.map((group) => [group.start, group.end]));
    expect(plan.outputs).toEqual([{ output_id: 'merged', segment_ids: plan.segments.map((segment) => segment.segment_id), label: '合并集锦' }]);
  });

  it('merges any bounce count, keeps job order, leaves out sources without segments and is a valid plan', () => {
    const atLeastEight = { kind: 'bounces', op: 'gte', value: 8 } as const;
    const plan = mergedExportPlan([
      source(1, first, pick(first, atLeastEight)),
      source(2, empty, { mode: 'all', ...rolls }),
      source(3, second, pick(second, atLeastEight)),
    ])!;
    expect(exportPlanSchema.parse(plan)).toEqual(plan);
    expect(plan.sources.map((item) => [item.source_key, item.analyzed_at])).toEqual([['item-1', 't1'], ['item-2', 't2'], ['item-3', 't3']]);
    // 30–36 (8) and 60–68 (9) from the first video, every rally of the second, then 5–9 (12) from the third.
    expect(plan.segments.map((segment) => [segment.source_key, segment.rally_id])).toEqual([
      ['item-1', 'rally_002'], ['item-1', 'rally_003'], ['item-2', 'rally_001'], ['item-3', 'rally_001'],
    ]);
    expect(mergedExportPlan([])).toBeNull();
  });
});

describe('CLI selection per analysis', () => {
  const result = hybrid([[10, 14, 7], [30, 36, 8], [60, 68, 9], [90, 92, 3]]);

  it('uses the desktop highlight selection for the page default and tier counts', () => {
    expect(selectionForAnalysis(result, 'highlights', settings(productDefault))).toMatchObject({
      kind: 'export', modeLabel: '精彩回合_5板', matchedRallies: 3,
      selection: { mode: 'highlight', criterion: { kind: 'bounce_count', threshold: 5 } },
    });
    expect(selectionForAnalysis(result, 'highlights', settings({ kind: 'bounces', op: 'gt', value: 7 }))).toMatchObject({
      kind: 'export', matchedRallies: 2, selection: { mode: 'highlight', criterion: { threshold: 7 } },
    });
    expect(selectionForAnalysis(result, 'all', settings(productDefault))).toMatchObject({
      kind: 'export', modeLabel: '所有回合', matchedRallies: 4, selection: { mode: 'all', ...rolls },
    });
  });

  it('keeps "more than 8" and "at least 8" apart and exports them as valid custom segments', () => {
    const more = selectionForAnalysis(result, 'highlights', settings({ kind: 'bounces', op: 'gt', value: 8 }));
    const atLeast = selectionForAnalysis(result, 'highlights', settings({ kind: 'bounces', op: 'gte', value: 8 }));
    expect(more).toMatchObject({ kind: 'export', modeLabel: '精彩回合_8板', matchedRallies: 1 });
    expect(atLeast).toMatchObject({ kind: 'export', modeLabel: '精彩回合_至少8板', matchedRallies: 2 });
    if (atLeast.kind !== 'export' || atLeast.selection.mode !== 'custom') throw new Error('expected custom segments');
    expect(atLeast.selection.segments.map((segment) => 'rally_id' in segment && segment.rally_id)).toEqual(['rally_002', 'rally_003']);
    // The same rolls as a desktop highlight: 2.5 s before, 1 s after.
    expect(atLeast.selection.segments.map((segment) => [segment.start_time_seconds, segment.end_time_seconds])).toEqual([[27.5, 37], [57.5, 69]]);
    expect(validateCustomExportSegments(result, atLeast.selection.segments)).toHaveLength(2);
  });

  it('reports no rallies and no matches without making a video', () => {
    expect(selectionForAnalysis(hybrid([]), 'all', settings(productDefault))).toMatchObject({ kind: 'skip', reason: 'no_rallies' });
    expect(selectionForAnalysis(result, 'highlights', settings({ kind: 'bounces', op: 'gte', value: 12 }))).toMatchObject({ kind: 'skip', reason: 'no_matches' });
    expect(selectionForAnalysis(hybrid([[1, 3, 2]]), 'highlights', settings(productDefault))).toMatchObject({ kind: 'skip', reason: 'no_matches' });
  });

  it('never applies a bounce condition to a result without bounce counts', () => {
    const fast = analysisResultSchema.parse(mobilenetResult);
    expect(selectionForAnalysis(fast, 'highlights', settings({ kind: 'bounces', op: 'gt', value: 8 }))).toEqual({ kind: 'unsupported', reason: 'bounces_unavailable' });
    expect(selectionForAnalysis(fast, 'highlights', settings(productDefault))).toMatchObject({
      kind: expect.stringMatching(/^(export|skip)$/),
    });
    const tier = selectionForAnalysis(fast, 'highlights', settings(productDefault));
    if (tier.kind === 'export') expect(tier.selection).toMatchObject({ mode: 'highlight', criterion: { kind: 'duration_tier', tier: 'rally' } });
    expect(selectionForAnalysis(result, 'highlights', settings({ kind: 'duration_tier', tier: 'long_rally' }))).toEqual({ kind: 'unsupported', reason: 'duration_tier_unavailable' });
  });
});

describe('CLI job outcome', () => {
  it('counts skipped items as handled and fails a job whose merged video failed', () => {
    expect(finalJobStatus([{ status: 'done' }, { status: 'skipped' }], false, false)).toBe('completed');
    expect(finalJobStatus([{ status: 'done' }, { status: 'failed' }], false, false)).toBe('partial_failure');
    expect(finalJobStatus([{ status: 'failed' }], false, false)).toBe('failed');
    expect(finalJobStatus([{ status: 'done' }], true, false)).toBe('failed');
    expect(finalJobStatus([{ status: 'done' }], false, true)).toBe('cancelled');
  });
});
