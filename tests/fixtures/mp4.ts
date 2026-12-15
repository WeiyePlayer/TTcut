/** Synthetic camera MP4s for phone cover tests: ftyp, mdat with one sample, then moov. */
export function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

function u32(...values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => buffer.writeInt32BE(value | 0, index * 4));
  return buffer;
}

const ONE = 0x10000;
const MATRIX: Record<number, number[]> = {
  0: [ONE, 0, 0, 0, ONE, 0, 0, 0, 0x40000000],
  90: [0, ONE, 0, -ONE, 0, 0, 0, 0, 0x40000000],
  180: [-ONE, 0, 0, 0, -ONE, 0, 0, 0, 0x40000000],
  270: [0, -ONE, 0, ONE, 0, 0, 0, 0, 0x40000000],
};

function tkhd(rotation: number): Buffer {
  // Version 0: flags, times, track id, reserved, duration, reserved, layer, group, volume, reserved.
  return box('tkhd', Buffer.alloc(4), Buffer.alloc(20), Buffer.alloc(16), u32(...MATRIX[rotation]!), u32(320 * ONE, 180 * ONE));
}

export const SPS = Buffer.from([0x67, 0x42, 0xc0, 0x1e]);
export const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
export const VPS = Buffer.from([0x40, 0x01, 0x0c]);

function avcC(): Buffer {
  return box('avcC', Buffer.from([1, 0x42, 0xc0, 0x1e, 0xff, 0xe1]), Buffer.from([0, SPS.length]), SPS, Buffer.from([1, 0, PPS.length]), PPS);
}

function hvcC(): Buffer {
  const fixed = Buffer.alloc(23);
  fixed[0] = 1;
  fixed[21] = 3;
  fixed[22] = 2;
  const array = (type: number, nal: Buffer) => Buffer.concat([Buffer.from([type, 0, 1, 0, nal.length]), nal]);
  return box('hvcC', fixed, array(32, VPS), array(33, SPS));
}

export type Mp4Options = { codec?: 'h264' | 'hevc'; rotation?: number; sample?: Buffer; co64?: boolean; fragmented?: boolean; audioFirst?: boolean };

/** ftyp, mdat holding one length-prefixed sample, then moov, as phone cameras write them. */
export function mp4(options: Mp4Options = {}): { file: Buffer; sample: Buffer } {
  const nal = options.sample ?? Buffer.from([0x65, 0x88, 0x84, 0x00, 0x33]);
  const sample = Buffer.concat([u32(nal.length), nal]);
  const ftyp = box('ftyp', Buffer.from('isom'), u32(0), Buffer.from('isomavc1'));
  const padding = Buffer.alloc(100, 0xaa);
  const mdat = box('mdat', padding, sample);
  const sampleOffset = ftyp.length + 8 + padding.length;
  const hevc = options.codec === 'hevc';
  const entry = box(hevc ? 'hvc1' : 'avc1', Buffer.alloc(78), hevc ? hvcC() : avcC());
  const chunks = options.co64
    ? box('co64', Buffer.alloc(4), u32(1, 0, sampleOffset))
    : box('stco', Buffer.alloc(4), u32(1, sampleOffset));
  const stbl = box('stbl', box('stsd', Buffer.alloc(4), u32(1), entry), box('stsz', Buffer.alloc(4), u32(0, 1, sample.length)), chunks);
  const video = box('trak', tkhd(options.rotation ?? 0), box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('vide'), Buffer.alloc(12)), box('minf', stbl)));
  const audio = box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('soun'), Buffer.alloc(12))));
  const moov = box('moov', ...(options.audioFirst ? [audio, video] : [video]));
  return { file: Buffer.concat([ftyp, mdat, options.fragmented ? box('moof', Buffer.alloc(8)) : moov]), sample: nal };
}
