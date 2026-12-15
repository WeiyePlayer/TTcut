// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { COVER_READ_BUDGET, readCoverFrame } from '../src/main/android-transfer/video-cover';
import { mp4, PPS, SPS, VPS } from './fixtures/mp4';

function reader(file: Buffer) {
  const reads: Array<[number, number]> = [];
  const read = async (offset: number, length: number) => {
    reads.push([offset, length]);
    return file.subarray(offset, offset + length);
  };
  return { read, reads };
}

const START = Buffer.from([0, 0, 0, 1]);

describe('phone video covers from the first keyframe', () => {
  it('returns H.264 parameter sets and the first sample as Annex B, reading only boxes and that sample', async () => {
    const { file, sample } = mp4({ audioFirst: true });
    const { read, reads } = reader(file);
    const frame = await readCoverFrame(read, file.length);
    expect(frame).toEqual({ codec: 'h264', rotation: 0, stream: Buffer.concat([START, SPS, START, PPS, START, sample]) });
    // 16-byte headers of ftyp, mdat and moov, then moov itself and the sample. Media data before
    // the sample (offset 32 to 132 here) is never read beyond a box header.
    expect(reads.filter(([, length]) => length > 16).every(([offset]) => offset >= 132)).toBe(true);
    expect(reads).toHaveLength(5);
  });

  it('reads HEVC and 64-bit chunk offsets', async () => {
    const { file, sample } = mp4({ codec: 'hevc', co64: true });
    const frame = await readCoverFrame(reader(file).read, file.length);
    expect(frame).toEqual({ codec: 'hevc', rotation: 0, stream: Buffer.concat([START, VPS, START, SPS, START, sample]) });
  });

  it.each([90, 180, 270])('reports a %i degree display rotation', async (rotation) => {
    const { file } = mp4({ rotation });
    expect((await readCoverFrame(reader(file).read, file.length))?.rotation).toBe(rotation);
  });

  it('gives up on fragmented files, truncated indexes and keyframes beyond the read budget', async () => {
    const fragmented = mp4({ fragmented: true }).file;
    expect(await readCoverFrame(reader(fragmented).read, fragmented.length)).toBeNull();
    const { file } = mp4();
    expect(await readCoverFrame(reader(file).read, file.length - 4)).toBeNull();
    const huge = mp4({ sample: Buffer.alloc(COVER_READ_BUDGET, 1) }).file;
    const { read, reads } = reader(huge);
    expect(await readCoverFrame(read, huge.length)).toBeNull();
    expect(reads.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(64 * 1024);
  });

  it('rejects a sample whose NAL lengths overrun it', async () => {
    const { file } = mp4();
    const broken = Buffer.from(file);
    broken.writeUInt32BE(999, broken.indexOf(Buffer.from([0x65, 0x88])) - 4);
    expect(await readCoverFrame(reader(broken).read, broken.length)).toBeNull();
  });
});
