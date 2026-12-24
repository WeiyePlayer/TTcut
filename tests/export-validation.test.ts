import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoMetadata } from '../src/shared/contracts';

const state = vi.hoisted(() => ({
  probeVideo: vi.fn(),
}));

vi.mock('electron', () => ({
  dialog: { showSaveDialog: vi.fn() },
}));

vi.mock('../src/main/probe', () => ({
  hasHdrFrameSideData: vi.fn().mockResolvedValue(false),
  probeAudioPacketBoundaries: vi.fn(),
  probeKeyframes: vi.fn(),
  probeStreamSignature: vi.fn(),
  probeVideo: state.probeVideo,
  sameStreamSignature: vi.fn(),
}));

import { validateExportOutput } from '../src/main/export';

const source: VideoMetadata = {
  path: 'source.mp4',
  duration_seconds: 2,
  width: 320,
  height: 240,
  fps: 60,
  nominal_fps: 60,
  variable_frame_rate: false,
  video_codec: 'h264',
  audio_codec: 'aac',
  container: 'mp4',
  frame_count: 120,
  average_bitrate: 1_000_000,
  audio_bitrate: 128_000,
  pixel_format: 'yuv420p',
  audio_sample_rate: 44_100,
  audio_channels: 2,
  video_duration_seconds: 2,
  audio_duration_seconds: 2,
  video_start_time_seconds: 0,
  audio_start_time_seconds: 0,
  video_time_base: '1/15360',
  audio_time_base: '1/44100',
  rotation: 0,
  sample_aspect_ratio: '1:1',
  display_aspect_ratio: '4:3',
  color_range: 'tv',
  color_space: 'bt709',
  color_transfer: 'bt709',
  color_primaries: 'bt709',
};

describe('export timestamp validation', () => {
  let directory: string;
  let output: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'ttcut-export-validation-'));
    output = path.join(directory, 'output.mp4');
    await writeFile(output, Buffer.alloc(2048));
    state.probeVideo.mockReset();
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('accepts an AAC-frame-sized start offset at 44.1 kHz', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      video_start_time_seconds: 1024 / 44_100,
      audio_start_time_seconds: 0,
    });

    await expect(validateExportOutput(output, { targetSeconds: 2, segmentCount: 1 }, source)).resolves.toBeDefined();
  });
  it('validates convertible dynamic HDR against the SDR output instead of the source HDR tags', async () => {
    const hdr: VideoMetadata = { ...source, video_codec: 'hevc', pixel_format: 'yuv420p10le',
      color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc',
      media_fidelity: { hdr: 'hdr10Plus', bit_depth: 10, chroma: '420', mastering_display: null, max_cll: null } };
    state.probeVideo.mockResolvedValue({ ...source, path: output });
    await expect(validateExportOutput(output, { targetSeconds: 2, segmentCount: 1 }, hdr)).resolves.toMatchObject({ metadata: { video_codec: 'h264' } });
  });
  it('rejects leftover mastering metadata in a tone-mapped SDR output', async () => {
    const hdr: VideoMetadata = { ...source, video_codec: 'hevc', color_transfer: 'smpte2084',
      media_fidelity: { hdr: 'hdr10Plus', bit_depth: 10, chroma: '420', mastering_display: null, max_cll: null } };
    state.probeVideo.mockResolvedValue({ ...source, path: output,
      media_fidelity: { hdr: 'sdr', bit_depth: 8, chroma: '420', mastering_display: 'stale HDR mastering display', max_cll: null } });
    await expect(validateExportOutput(output, { targetSeconds: 2, segmentCount: 1 }, hdr)).rejects.toThrow('EXPORT_HDR_MISMATCH');
  });

  it('accepts output duration drift within the domain tolerance', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      duration_seconds: 3.99,
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 73 },
      source,
    )).resolves.toBeDefined();
  });

  it('rejects output duration drift beyond the domain tolerance', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      duration_seconds: 4.01,
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
    )).rejects.toThrow('EXPORT_DURATION_MISMATCH');
  });

  it('rejects an audio start timestamp beyond the frame-based tolerance', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      video_start_time_seconds: 0,
      audio_start_time_seconds: -0.1,
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
    )).rejects.toThrow('EXPORT_TIMESTAMP_INVALID');
  });

  it('reports A/V durations and preserves the synchronization error code', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      duration_seconds: 2.25,
      video_duration_seconds: 2.25,
      audio_duration_seconds: 2,
    });

    const validation = validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
    );
    await expect(validation).rejects.toMatchObject({
      exportCode: 'EXPORT_AV_SYNC_MISMATCH',
    });
    await expect(validation).rejects.toThrow(
      'EXPORT_AV_SYNC_MISMATCH: video=2.250000 audio=2.000000 delta=0.250000 allowed=0.100000',
    );
  });

  it('keeps mismatched color metadata fatal after the encoder repair path', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      color_transfer: 'smpte170m',
      color_primaries: 'bt470bg',
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
    )).rejects.toThrow('EXPORT_METADATA_MISMATCH:color_transfer');
  });

  it('accepts a physically normalized portrait output without copied rotation metadata', async () => {
    const rotatedSource: VideoMetadata = {
      ...source,
      width: 1080,
      height: 1920,
      rotation: -90,
    };
    state.probeVideo.mockResolvedValue({
      ...rotatedSource,
      path: output,
      rotation: null,
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      rotatedSource,
      'normalized',
    )).resolves.toBeDefined();
    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      rotatedSource,
    )).rejects.toThrow('EXPORT_ROTATION_MISMATCH');
  });

  it('reports a structural codec failure before an excessive duration drift', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      duration_seconds: 20,
      video_codec: 'hevc',
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 100 },
      source,
    )).rejects.toThrow('EXPORT_CODEC_UNSUPPORTED');
  });

  it('validates extra timing expectations in a single probe pass', async () => {
    state.probeVideo.mockResolvedValue({
      ...source,
      path: output,
      duration_seconds: 2,
      video_duration_seconds: 2,
      audio_duration_seconds: 2,
    });

    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
      'preserved',
      undefined,
      [{ targetSeconds: 2.05, segmentCount: 1 }],
    )).resolves.toBeDefined();
    expect(state.probeVideo).toHaveBeenCalledTimes(1);

    state.probeVideo.mockClear();
    await expect(validateExportOutput(
      output,
      { targetSeconds: 2, segmentCount: 1 },
      source,
      'preserved',
      undefined,
      [{ targetSeconds: 5, segmentCount: 1 }],
    )).rejects.toThrow('EXPORT_DURATION_MISMATCH');
    expect(state.probeVideo).toHaveBeenCalledTimes(1);
  });
});
