import { describe, expect, it } from 'vitest';
import { createCustomClipDraft, resizeCustomClip } from '../src/domain/custom-clips';
import { buildCutGroups, createCutGroups, usesFastRollTiers } from '../src/domain/segments';
import { fastPostRollDelta, fastPreRollDelta } from '../src/domain/small-rally-policy';
import { analysisResultSchema, type AnalysisResultV1, type MobilenetV4Rally } from '../src/shared/contracts';
import v5Result from './fixtures/mobilenet-v4-result-v5.json';
import v6Result from './fixtures/mobilenet-v4-result-v6.json';

type Phase = MobilenetV4Rally['phases'][number];
const phase = (label: Phase['label'], start: number, end: number): Phase => ({
  label, start_sec: start, end_sec: end, duration_sec: end - start,
  start_frame: Math.round(start * 6) + 1, end_frame: Math.max(Math.round(start * 6) + 1, Math.round(end * 6)),
});

function rally(index: number, phases: Phase[], defaultStart: number, defaultEnd: number): MobilenetV4Rally {
  const hasServe = phases.some((item) => item.label === 'serve');
  const hasPlay = phases.some((item) => item.label === 'play');
  return {
    id: `rally_${String(index).padStart(3, '0')}`, index, source_rally_id: index,
    start_time_seconds: phases[0]!.start_sec, end_time_seconds: phases.at(-1)!.end_sec,
    kind: hasServe && hasPlay ? 'serve_and_play' : 'play_only',
    has_serve: hasServe, has_play: hasPlay, touches_video_start: false, touches_video_end: false, phases,
    default_clip_start_time_seconds: defaultStart, default_clip_end_time_seconds: defaultEnd,
  };
}

const longServe = rally(1, [phase('serve', 10, 12), phase('play', 12, 15)], 10.5, 15.2);
const shortServe = rally(1, [phase('serve', 10, 10.2), phase('play', 10.2, 14)], 10, 14.2);
const playOnly = rally(1, [phase('play', 0.2, 2.2)], 0, 2.4);
const atEnd = rally(1, [phase('serve', 37, 38), phase('play', 38, 39.8)], 37, 40);

function bounds(item: MobilenetV4Rally, pre: number, post: number, duration = 60): [number, number] {
  const [group] = buildCutGroups([item], pre, post, duration, 'mobilenet_v4', [], true);
  return [group!.start, group!.end];
}

describe('fast-mode (v6) roll tiers', () => {
  it.each([
    ['medium / short keeps C5', longServe, 2.5, 1, [10.5, 15.2]],
    ['medium / medium adds the default 0.5 s', longServe, 2.5, 2, [10.5, 15.7]],
    ['long / long moves both outward', longServe, 5, 4, [9.7, 16.2]],
    ['short / shortest moves both inward', longServe, 1.5, 0.5, [11.0, 14.9]],
    ['a later start never cuts into play', shortServe, 1.5, 2, [10.2, 14.7]],
    ['the start never goes below zero', playOnly, 5, 2, [0, 2.9]],
  ] as const)('%s', (_name, item, pre, post, expected) => {
    const [start, end] = bounds(item, pre, post);
    expect(start).toBeCloseTo(expected[0], 9);
    expect(end).toBeCloseTo(expected[1], 9);
  });

  it('never runs past the source end', () => {
    const [start, end] = bounds(atEnd, 2.5, 4, 40);
    expect([start, end]).toEqual([37, 40]);
  });

  it('maps unknown stored values to the medium tier', () => {
    expect(fastPreRollDelta(3)).toBe(0);
    expect(fastPostRollDelta(3)).toBe(0.5);
  });

  it('merges clips that touch after the deltas and still respects exclusions', () => {
    const first = rally(1, [phase('serve', 10, 11), phase('play', 11, 14)], 10, 14.2);
    const second = rally(2, [phase('serve', 15, 16), phase('play', 16, 19)], 15, 19.2);
    expect(buildCutGroups([first, second], 2.5, 1, 60, 'mobilenet_v4', [], true)).toHaveLength(2);
    const merged = buildCutGroups([first, second], 5, 4, 60, 'mobilenet_v4', [], true);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.rallyIds).toEqual(['rally_001', 'rally_002']);
    const excluded = buildCutGroups([first, second], 5, 4, 60, 'mobilenet_v4',
      [{ start_time_seconds: 14.6, end_time_seconds: 14.7 }], true);
    expect(excluded).toHaveLength(2);
    expect(excluded[0]!.end).toBeCloseTo(14.6, 9);
  });

  it('applies to v6 records only; v5 history keeps its saved C3 boundaries', () => {
    const v6 = analysisResultSchema.parse(v6Result) as AnalysisResultV1;
    const v5 = analysisResultSchema.parse(v5Result) as AnalysisResultV1;
    expect(usesFastRollTiers(v6)).toBe(true);
    expect(usesFastRollTiers(v5)).toBe(false);
    const selection = (pre: 1.5 | 2.5 | 5, post: 0.5 | 1 | 2 | 4) => ({ mode: 'all' as const, pre_roll_seconds: pre, post_roll_seconds: post });
    for (const [pre, post] of [[1.5, 0.5], [2.5, 2], [5, 4]] as const) {
      expect(createCutGroups(v5, selection(pre, post)).map((group) => [group.start, group.end]))
        .toEqual(createCutGroups(v5, selection(2.5, 1)).map((group) => [group.start, group.end]));
    }
    const groups = createCutGroups(v6, selection(2.5, 1));
    expect(groups.map((group) => [group.start, group.end])).toEqual([[3, 16.7], [21, 27.2], [33.4, 37.36666666666667]]);
    const rolled = createCutGroups(v6, selection(5, 2));
    expect(rolled[0]!.start).toBeCloseTo(2.2, 9);
    expect(rolled[0]!.end).toBeCloseTo(17.2, 9);
  });

  it('starts custom drafts from the same rolled boundaries and never re-applies them after editing', () => {
    const v6 = analysisResultSchema.parse(v6Result) as AnalysisResultV1;
    const groups = createCutGroups(v6, { mode: 'all', pre_roll_seconds: 5, post_roll_seconds: 2 });
    const draft = createCustomClipDraft(v6.rallies, 5, 2, v6.video.duration_seconds, v6.video.fps, 'mobilenet_v4', [], true);
    expect(draft.map((clip) => [clip.start, clip.end])).toEqual(groups.map((group) => [
      Math.round(group.start * 1e6) / 1e6, Math.round(group.end * 1e6) / 1e6,
    ]).map(([start, end]) => [expect.closeTo(start!, 3), expect.closeTo(end!, 3)]));
    const edited = resizeCustomClip(draft, draft[0]!.clipId, 'start', 4, v6.video.duration_seconds, v6.video.fps);
    expect(edited[0]!.start).toBeCloseTo(4, 3);
    const v5 = analysisResultSchema.parse(v5Result) as AnalysisResultV1;
    const legacy = createCustomClipDraft(v5.rallies, 5, 4, v5.video.duration_seconds, v5.video.fps, 'mobilenet_v4', [], false);
    expect(legacy[0]!.start).toBeCloseTo(2, 6);
  });
});
