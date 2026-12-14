import { describe, expect, it } from 'vitest';
import { createCustomClipDraft } from '../src/domain/custom-clips';
import { buildCutGroups, createCutGroups } from '../src/domain/segments';
import { keepsSmallRally, smallClipEnd, smallClipStart } from '../src/domain/small-rally-policy';
import {
  analysisResultSchema,
  hasBounceCounts,
  mobilenetSmallAnalysisResultV4Schema,
  usesDurationHighlights,
  type MobilenetSmallRally,
} from '../src/shared/contracts';
import workerResult from './fixtures/mobilenet-small-result-v4.json';

type Phase = MobilenetSmallRally['phases'][number];

function phase(label: Phase['label'], start: number, end: number): Phase {
  return {
    label, start_sec: start, end_sec: end, duration_sec: end - start,
    start_frame: Math.round(start * 6) + 1, end_frame: Math.max(Math.round(start * 6) + 1, Math.round(end * 6)),
  };
}

function small(index: number, phases: Phase[]): MobilenetSmallRally {
  const hasServe = phases.some((item) => item.label === 'serve');
  const hasPlay = phases.some((item) => item.label === 'play');
  return {
    id: `rally_${String(index).padStart(3, '0')}`, index,
    start_time_seconds: phases[0]!.start_sec, end_time_seconds: phases.at(-1)!.end_sec,
    kind: hasServe && hasPlay ? 'serve_and_play' : hasServe ? 'serve_only' : 'play_only',
    has_serve: hasServe, has_play: hasPlay, touches_video_start: phases[0]!.start_sec === 0, touches_video_end: false, phases,
  };
}

describe('fast clip policy', () => {
  it('keeps the last 0.6 s of a long serve and 0.6 s before a short one', () => {
    expect(smallClipStart(small(1, [phase('serve', 10, 13), phase('play', 13, 18)]))).toBeCloseTo(12.4);
    expect(smallClipStart(small(1, [phase('serve', 10, 10.5), phase('play', 10.5, 18)]))).toBeCloseTo(9.4);
    expect(smallClipStart(small(1, [phase('play', 10, 18)]))).toBeCloseTo(9.4);
    expect(smallClipStart(small(1, [phase('play', 0.2, 4)]))).toBe(0);
    expect(smallClipStart({ ...small(1, [phase('serve', 10, 13), phase('play', 13, 18)]), default_clip_start_time_seconds: 11 })).toBe(11);
  });

  it('adds a 0.2 s tail bounded by the video', () => {
    const rally = small(1, [phase('serve', 10, 11), phase('play', 11, 18)]);
    expect(smallClipEnd(rally, 60)).toBeCloseTo(18.2);
    expect(smallClipEnd(rally, 18.1)).toBe(18.1);
  });

  it('needs two seconds of play', () => {
    expect(keepsSmallRally(small(1, [phase('serve', 0, 5), phase('play', 5, 6.9)]))).toBe(false);
    expect(keepsSmallRally(small(1, [phase('play', 1, 2), phase('serve', 2, 3), phase('play', 3, 4)]))).toBe(true);
  });

  it('ignores the configured rolls and never merges across a raw gap', () => {
    const first = small(1, [phase('serve', 10, 12), phase('play', 12, 16)]);
    const second = small(2, [phase('serve', 17, 18), phase('play', 18, 22)]);
    for (const [pre, post] of [[2.5, 1], [5, 4], [1.5, 0.5]] as const) {
      const groups = buildCutGroups([first, second], pre, post, 60, 'mobilenet_small');
      expect(groups.map((group) => [group.start, group.end])).toEqual([
        [expect.closeTo(11.4), expect.closeTo(16.2)],
        [expect.closeTo(17.4), expect.closeTo(22.2)],
      ]);
    }
    // Clips that touch are still joined rather than overlapping in the output.
    const touching = small(2, [phase('play', 16.5, 20)]);
    expect(buildCutGroups([first, touching], 2.5, 1, 60, 'mobilenet_small')).toHaveLength(1);
  });

  it('uses duration tiers and no bounce counts', () => {
    expect(usesDurationHighlights('mobilenet_small')).toBe(true);
    expect(hasBounceCounts(analysisResultSchema.parse(workerResult))).toBe(false);
  });
});

describe('fast analysis result', () => {
  it('accepts a real worker result and cuts it with the fast policy', () => {
    const parsed = analysisResultSchema.parse(workerResult);
    expect(parsed.schema_version).toBe(4);
    const groups = createCutGroups(parsed, { mode: 'all', pre_roll_seconds: 5, post_roll_seconds: 4 });
    expect(groups).toHaveLength(parsed.rallies.length);
    for (const [index, group] of groups.entries()) {
      const rally = parsed.rallies[index] as MobilenetSmallRally;
      expect(group.start).toBeCloseTo(smallClipStart(rally));
      expect(group.end).toBeCloseTo(smallClipEnd(rally, parsed.video.duration_seconds));
    }
    const custom = createCustomClipDraft(parsed.rallies, 5, 4, parsed.video.duration_seconds, parsed.video.fps, 'mobilenet_small');
    expect(custom.map((clip) => clip.defaultStart)).toEqual(groups.map((group) => expect.closeTo(group.start, 3)));
    expect(custom.map((clip) => clip.defaultEnd)).toEqual(groups.map((group) => expect.closeTo(group.end, 3)));
    expect(custom.every((clip) => clip.bounceCount === null)).toBe(true);
  });

  it('rejects calibration, short play, overlaps and invented provenance', () => {
    const base = structuredClone(workerResult);
    const rejects = (change: (value: typeof base) => void) => {
      const value = structuredClone(base);
      change(value);
      expect(mobilenetSmallAnalysisResultV4Schema.safeParse(value).success).toBe(false);
    };
    expect(mobilenetSmallAnalysisResultV4Schema.safeParse(base).success).toBe(true);
    rejects((value) => Object.assign(value, { calibration: { video_width: 1, video_height: 1, points: {} } }));
    rejects((value) => { value.rallies[0]!.phases = value.rallies[0]!.phases.filter((item) => item.label !== 'play'); });
    rejects((value) => { value.rallies[1]!.start_time_seconds = value.rallies[0]!.end_time_seconds - 1; });
    rejects((value) => { value.rallies[0]!.id = 'rally_002'; });
    rejects((value) => { value.small_model.checkpoint_sha256 = '0'.repeat(64); });
    rejects((value) => { value.rally_recognition.analysis_fps = 30 as 6; });
  });
});
