import { describe, expect, it } from 'vitest';
import {
  createCustomClipDraft,
  customExportSegments,
  resizeCustomClip,
  setCustomClipSelected,
  validateCustomExportSegments,
} from '../src/domain/custom-clips';
import { buildCutGroups, createCutGroups } from '../src/domain/segments';
import {
  c3ClipEnd,
  c3ClipStart,
  keepsC3Rally,
  keepsSmallRally,
  smallClipEnd,
  smallClipStart,
} from '../src/domain/small-rally-policy';
import {
  analysisResultSchema,
  hasBounceCounts,
  isFastAnalysisResult,
  isFastRecognitionMethod,
  mobilenetSmallAnalysisResultV4Schema,
  mobilenetV4AnalysisResultV5Schema,
  usesDurationHighlights,
  type MobilenetSmallRally,
  type MobilenetV4Rally,
} from '../src/shared/contracts';
import legacyV4Result from './fixtures/mobilenet-small-result-v4.json';
import v4ResultV5 from './fixtures/mobilenet-v4-result-v5.json';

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

function v4Rally(index: number, phases: Phase[], duration = 60): MobilenetV4Rally {
  const base = small(index, phases);
  if (base.kind === 'serve_only') throw new Error('v4 rallies require play');
  const clipStart = c3ClipStart(base, duration);
  const clipEnd = c3ClipEnd(base, duration);
  return {
    ...base,
    kind: base.kind,
    source_rally_id: index,
    default_clip_start_time_seconds: clipStart,
    default_clip_end_time_seconds: clipEnd,
  };
}

describe('legacy MobileNetV3-Small v4 clip policy (history preservation)', () => {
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

  it('ignores configured rolls and cuts legacy v4 history with original 2 s policy', () => {
    const parsed = analysisResultSchema.parse(legacyV4Result);
    expect(parsed.schema_version).toBe(4);
    expect(isFastAnalysisResult(parsed)).toBe(true);
    expect(usesDurationHighlights('mobilenet_small')).toBe(true);
    expect(hasBounceCounts(parsed)).toBe(false);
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

  it('still strictly validates legacy v4 results', () => {
    const base = structuredClone(legacyV4Result);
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

describe('MobileNetV4 C3 v2 clip policy and schema v5', () => {
  it('filters each rally kind by exact C3 v2 thresholds and drops standalone serve_only', () => {
    // serve_only: dropped (both short and long)
    expect(keepsC3Rally(small(1, [phase('serve', 1, 1.5)]))).toBe(false);
    expect(keepsC3Rally(small(2, [phase('serve', 3, 7)]))).toBe(false);
    // serve_and_play: < 1.5 dropped, == 1.5 kept, > 1.5 kept (including merged split play phases)
    expect(keepsC3Rally(small(3, [phase('serve', 10, 12), phase('play', 12, 13.4)]))).toBe(false);
    expect(keepsC3Rally(small(4, [phase('serve', 10, 12), phase('play', 12, 13.5)]))).toBe(true);
    expect(keepsC3Rally(small(5, [phase('serve', 10, 11), phase('play', 11, 11.8), phase('play', 12.6, 13.4)]))).toBe(true);
    // play_only: < 2.0 dropped, == 2.0 kept, > 2.0 kept
    expect(keepsC3Rally(small(6, [phase('play', 20, 21.9)]))).toBe(false);
    expect(keepsC3Rally(small(7, [phase('play', 20, 22.0)]))).toBe(true);
    expect(keepsC3Rally(small(8, [phase('play', 20, 23.0)]))).toBe(true);
  });

  it('computes exact C3 default clip starts and ends', () => {
    expect(c3ClipStart(small(1, [phase('serve', 10, 11), phase('play', 11, 14)]))).toBeCloseTo(10.0);
    expect(c3ClipStart(small(1, [phase('serve', 10, 14), phase('play', 14, 17)]))).toBeCloseTo(11.5);
    expect(c3ClipStart(small(1, [phase('serve', 10, 11.5)]))).toBeCloseTo(10.0);
    expect(c3ClipStart(small(1, [phase('serve', 10, 14.0)]))).toBeCloseTo(11.5);
    expect(c3ClipStart(small(1, [phase('play', 10, 13)]))).toBeCloseTo(9.4);
    expect(c3ClipStart(small(1, [phase('play', 0.2, 3)]))).toBe(0);
    expect(c3ClipEnd(small(1, [phase('serve', 58, 59.9)]), 60)).toBe(60);
  });

  it('merges overlapping/touching C3 default clips within 1e-6 s without bridging positive gaps or ignoring user rolls', () => {
    const first = v4Rally(1, [phase('serve', 10, 12), phase('play', 12, 15)], 60); // [10.0, 15.2]
    const overlap = v4Rally(2, [phase('play', 15.7, 18.0)], 60); // [15.1, 18.2] overlaps first!
    const separate = v4Rally(3, [phase('serve', 18.3, 19.0), phase('play', 19.0, 21.0)], 60); // [18.3, 21.2], 0.1 s gap > 1e-6

    for (const [pre, post] of [[1.5, 0.5], [2.5, 1], [5, 4]] as const) {
      const groups = buildCutGroups([first, overlap, separate], pre, post, 60, 'mobilenet_v4');
      expect(groups).toHaveLength(2);
      expect(groups[0]!.start).toBeCloseTo(10.0);
      expect(groups[0]!.end).toBeCloseTo(18.2);
      expect(groups[0]!.rallyIds).toEqual(['rally_001', 'rally_002']);
      expect(groups[1]!.start).toBeCloseTo(18.3);
      expect(groups[1]!.end).toBeCloseTo(21.2);
      expect(groups[1]!.rallyIds).toEqual(['rally_003']);
    }
  });

  it('accepts schema v5 with serve_and_play (including merged split phases) and play_only and supports full custom edit/export', () => {
    const parsed = analysisResultSchema.parse(v4ResultV5);
    expect(parsed.schema_version).toBe(5);
    expect(isFastRecognitionMethod('mobilenet_v4')).toBe(true);
    expect(isFastAnalysisResult(parsed)).toBe(true);
    expect(usesDurationHighlights('mobilenet_v4')).toBe(true);
    expect(hasBounceCounts(parsed)).toBe(false);

    const mergedSplit = parsed.rallies.find((r) => 'phases' in r && r.phases.filter((p) => p.label === 'play').length > 1) as MobilenetV4Rally | undefined;
    expect(mergedSplit).toBeDefined();
    const groups = createCutGroups(parsed, { mode: 'all', pre_roll_seconds: 5, post_roll_seconds: 4 });
    expect(groups).toHaveLength(parsed.rallies.length);
    for (const [index, group] of groups.entries()) {
      const rally = parsed.rallies[index] as MobilenetV4Rally;
      expect(group.start).toBeCloseTo(rally.default_clip_start_time_seconds, 6);
      expect(group.end).toBeCloseTo(rally.default_clip_end_time_seconds, 6);
    }

    // Custom editor: merged split rally clip can be resized, deselected, reselected, and exported
    const draft = createCustomClipDraft(parsed.rallies, 5, 4, parsed.video.duration_seconds, parsed.video.fps, 'mobilenet_v4');
    const splitClip = draft.find((clip) => clip.sourceRallyId === mergedSplit!.id)!;
    expect(splitClip.defaultStart).toBeCloseTo(mergedSplit!.default_clip_start_time_seconds, 5);
    expect(splitClip.defaultEnd).toBeCloseTo(mergedSplit!.default_clip_end_time_seconds, 5);
    expect(splitClip.bounceCount).toBeNull();

    const resized = resizeCustomClip(draft, splitClip.clipId, 'end', splitClip.end + 0.3, parsed.video.duration_seconds, parsed.video.fps);
    expect(resized.find((c) => c.clipId === splitClip.clipId)!.end).toBeCloseTo(splitClip.end + 0.3, 5);

    const validatedAll = validateCustomExportSegments(parsed, customExportSegments(resized));
    expect(validatedAll.some((seg) => seg.sourceRallyId === mergedSplit!.id)).toBe(true);

    const deselected = setCustomClipSelected(resized, splitClip.clipId, false, parsed.video.duration_seconds, parsed.video.fps);
    const validatedWithoutSplit = validateCustomExportSegments(parsed, customExportSegments(deselected));
    expect(validatedWithoutSplit.some((seg) => seg.sourceRallyId === mergedSplit!.id)).toBe(false);
  });

  it('strictly rejects invalid schema v5 results (serve_only, calibration, bad thresholds, bad default bounds, bad provenance)', () => {
    const base = structuredClone(v4ResultV5);
    const rejects = (change: (value: typeof base) => void) => {
      const value = structuredClone(base);
      change(value);
      expect(mobilenetV4AnalysisResultV5Schema.safeParse(value).success).toBe(false);
    };
    expect(mobilenetV4AnalysisResultV5Schema.safeParse(base).success).toBe(true);
    rejects((value) => Object.assign(value, { calibration: { video_width: 1, video_height: 1, points: {} } }));
    // serve_only must be rejected under c3_v2
    rejects((value) => {
      const first = value.rallies[0]!;
      first.kind = 'serve_only' as 'serve_and_play';
      first.has_play = false;
      first.phases = first.phases.filter((p) => p.label === 'serve');
      first.end_time_seconds = first.phases[0]!.end_sec;
      first.default_clip_start_time_seconds = first.end_time_seconds - 2.5;
      first.default_clip_end_time_seconds = first.end_time_seconds + 0.2;
    });
    // Tampering default clip bounds must fail
    rejects((value) => { value.rallies[0]!.default_clip_start_time_seconds += 0.5; });
    rejects((value) => { value.rallies[0]!.default_clip_end_time_seconds -= 0.1; });
    // Non-increasing source_rally_id must fail
    rejects((value) => { value.rallies[1]!.source_rally_id = value.rallies[0]!.source_rally_id; });
    // serve_and_play with play < 1.5 s must fail
    rejects((value) => {
      const play = value.rallies[0]!.phases.find((p) => p.label === 'play')!;
      play.end_sec = play.start_sec + 1.0;
      play.duration_sec = 1.0;
      value.rallies[0]!.end_time_seconds = play.end_sec;
      value.rallies[0]!.default_clip_end_time_seconds = play.end_sec + 0.2;
    });
    // play_only with play < 2.0 s must fail
    rejects((value) => {
      const po = value.rallies.find((r) => r.kind === 'play_only')!;
      po.phases[0]!.end_sec = po.phases[0]!.start_sec + 1.5;
      po.phases[0]!.duration_sec = 1.5;
      po.end_time_seconds = po.phases[0]!.end_sec;
      po.default_clip_end_time_seconds = po.end_time_seconds + 0.2;
    });
    // Wrong checkpoint / config / fps / dimensions must fail
    rejects((value) => { value.fast_model.checkpoint_sha256 = '0'.repeat(64); });
    rejects((value) => { value.fast_model.config_sha256 = '0'.repeat(64); });
    rejects((value) => { value.fast_model.input_width = 455 as 340; });
    rejects((value) => { value.rally_recognition.analysis_fps = 30 as 6; });
  });
});
