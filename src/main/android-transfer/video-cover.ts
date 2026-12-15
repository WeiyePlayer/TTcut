/**
 * Covers for phones that offer no video thumbnail. Stock Android MTP serves thumbnails for images
 * only, so a phone video otherwise shows a placeholder. This reads the MP4 box headers, the moov
 * index and the first video sample with bounded range reads, never the rest of the video, and
 * returns that keyframe as an Annex B elementary stream for FFmpeg to decode into a still.
 */

/** Total bytes one cover may read from the phone. */
export const COVER_READ_BUDGET = 4 * 1024 * 1024;
/** Largest moov index read; longer recordings fall back to the placeholder. */
export const MAX_COVER_INDEX_BYTES = 3 * 1024 * 1024;
/** File extensions worth trying; other containers are not ISO BMFF. */
export const COVER_VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.3gp']);
/** Top-level boxes inspected before giving up on finding moov. */
const MAX_TOP_LEVEL_BOXES = 32;

export type RangeReader = (offset: number, length: number) => Promise<Buffer>;

export type CoverFrame = {
  codec: 'h264' | 'hevc';
  /** Parameter sets and the first sample, each NAL unit prefixed with a start code. */
  stream: Buffer;
  /** Clockwise display rotation from the track matrix. */
  rotation: 0 | 90 | 180 | 270;
};

type Box = { type: string; start: number; content: number; end: number };

/** Child boxes of `buffer[from, to)`, or null when a header overruns its parent. */
function children(buffer: Buffer, from: number, to: number): Box[] | null {
  const result: Box[] = [];
  let offset = from;
  while (offset + 8 <= to) {
    let size = buffer.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > to) return null;
      size = Number(buffer.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header || offset + size > to) return null;
    result.push({ type: buffer.toString('latin1', offset + 4, offset + 8), start: offset, content: offset + header, end: offset + size });
    offset += size;
  }
  return result;
}

function child(buffer: Buffer, parent: Box | null, type: string): Box | null {
  if (!parent) return null;
  return children(buffer, parent.content, parent.end)?.find((box) => box.type === type) ?? null;
}

function rotationOf(buffer: Buffer, tkhd: Box | null): CoverFrame['rotation'] {
  if (!tkhd) return 0;
  const version = buffer[tkhd.content];
  // Version and flags, times, track id and duration, then reserved, layer, group and volume.
  const matrix = tkhd.content + (version === 1 ? 52 : 40);
  if (matrix + 20 > tkhd.end) return 0;
  const a = buffer.readInt32BE(matrix);
  const b = buffer.readInt32BE(matrix + 4);
  const c = buffer.readInt32BE(matrix + 12);
  const d = buffer.readInt32BE(matrix + 16);
  const one = 0x10000;
  if (a === 0 && b === one && c === -one && d === 0) return 90;
  if (a === -one && b === 0 && c === 0 && d === -one) return 180;
  if (a === 0 && b === -one && c === one && d === 0) return 270;
  return 0;
}

/** NAL length size and parameter sets from an avcC or hvcC record. */
function decoderConfig(buffer: Buffer, box: Box): { lengthSize: number; parameterSets: Buffer[] } | null {
  const sets: Buffer[] = [];
  let offset = box.content;
  const take = (): boolean => {
    if (offset + 2 > box.end) return false;
    const length = buffer.readUInt16BE(offset);
    if (!length || offset + 2 + length > box.end) return false;
    sets.push(buffer.subarray(offset + 2, offset + 2 + length));
    offset += 2 + length;
    return true;
  };
  if (box.type === 'avcC') {
    if (box.content + 6 > box.end) return null;
    const lengthSize = (buffer[box.content + 4]! & 3) + 1;
    offset = box.content + 6;
    for (let count = buffer[box.content + 5]! & 0x1f; count > 0; count -= 1) if (!take()) return null;
    if (offset + 1 > box.end) return null;
    const pps = buffer[offset]!;
    offset += 1;
    for (let count = pps; count > 0; count -= 1) if (!take()) return null;
    return { lengthSize, parameterSets: sets };
  }
  if (box.content + 23 > box.end) return null;
  const lengthSize = (buffer[box.content + 21]! & 3) + 1;
  offset = box.content + 23;
  for (let arrays = buffer[box.content + 22]!; arrays > 0; arrays -= 1) {
    if (offset + 3 > box.end) return null;
    const count = buffer.readUInt16BE(offset + 1);
    offset += 3;
    for (let index = 0; index < count; index += 1) if (!take()) return null;
  }
  return { lengthSize, parameterSets: sets };
}

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** Length-prefixed NAL units of one sample as Annex B, or null when a length overruns it. */
function annexB(sample: Buffer, lengthSize: number): Buffer[] | null {
  const units: Buffer[] = [];
  let offset = 0;
  while (offset < sample.length) {
    if (offset + lengthSize > sample.length) return null;
    const length = sample.readUIntBE(offset, lengthSize);
    offset += lengthSize;
    if (!length || offset + length > sample.length) return null;
    units.push(START_CODE, sample.subarray(offset, offset + length));
    offset += length;
  }
  return units.length ? units : null;
}

type VideoTrack = { codec: CoverFrame['codec']; rotation: CoverFrame['rotation']; config: { lengthSize: number; parameterSets: Buffer[] }; offset: number; size: number };

/** The first video track's codec, rotation and first sample location in a moov box. */
export function firstVideoSample(moov: Buffer): VideoTrack | null {
  if (moov.length < 8 || moov.toString('latin1', 4, 8) !== 'moov') return null;
  const tracks = children(moov, moov.readUInt32BE(0) === 1 ? 16 : 8, moov.length);
  if (!tracks) return null;
  for (const trak of tracks.filter((box) => box.type === 'trak')) {
    const mdia = child(moov, trak, 'mdia');
    const hdlr = child(moov, mdia, 'hdlr');
    if (!hdlr || hdlr.content + 12 > hdlr.end || moov.toString('latin1', hdlr.content + 8, hdlr.content + 12) !== 'vide') continue;
    const stbl = child(moov, child(moov, mdia, 'minf'), 'stbl');
    const stsd = child(moov, stbl, 'stsd');
    if (!stsd || stsd.content + 8 > stsd.end) return null;
    const entry = children(moov, stsd.content + 8, stsd.end)?.[0];
    if (!entry) return null;
    const codec = ['avc1', 'avc3', 'dva1', 'dvav'].includes(entry.type) ? 'h264'
      : ['hvc1', 'hev1', 'dvh1', 'dvhe'].includes(entry.type) ? 'hevc' : null;
    // A visual sample entry has 78 bytes of fields before its child boxes.
    const configBox = codec && entry.content + 78 <= entry.end
      ? children(moov, entry.content + 78, entry.end)?.find((box) => box.type === (codec === 'h264' ? 'avcC' : 'hvcC'))
      : null;
    const config = configBox ? decoderConfig(moov, configBox) : null;
    if (!codec || !config || !config.parameterSets.length) return null;
    const stsz = child(moov, stbl, 'stsz');
    if (!stsz || stsz.content + 12 > stsz.end) return null;
    const fixed = moov.readUInt32BE(stsz.content + 4);
    if (!moov.readUInt32BE(stsz.content + 8)) return null;
    if (!fixed && stsz.content + 16 > stsz.end) return null;
    const size = fixed || moov.readUInt32BE(stsz.content + 12);
    const stco = child(moov, stbl, 'stco');
    const co64 = child(moov, stbl, 'co64');
    let offset: number;
    if (stco && stco.content + 12 <= stco.end && moov.readUInt32BE(stco.content + 4)) offset = moov.readUInt32BE(stco.content + 8);
    else if (co64 && co64.content + 16 <= co64.end && moov.readUInt32BE(co64.content + 4)) offset = Number(moov.readBigUInt64BE(co64.content + 8));
    else return null;
    return { codec, rotation: rotationOf(moov, child(moov, trak, 'tkhd')), config, offset, size };
  }
  return null;
}

/**
 * The first video frame of an MP4 of `fileSize` bytes as an elementary stream, reading at most
 * COVER_READ_BUDGET bytes through `read`. Null for fragmented files, unsupported codecs, an index
 * or keyframe too large for the budget, or anything malformed.
 */
export async function readCoverFrame(read: RangeReader, fileSize: number): Promise<CoverFrame | null> {
  let budget = COVER_READ_BUDGET;
  const bounded = async (offset: number, length: number): Promise<Buffer | null> => {
    if (offset < 0 || length <= 0 || offset + length > fileSize || length > budget) return null;
    budget -= length;
    const data = await read(offset, length);
    return data.length === length ? data : null;
  };
  let moov: Buffer | null = null;
  let offset = 0;
  for (let index = 0; index < MAX_TOP_LEVEL_BOXES && offset + 8 <= fileSize; index += 1) {
    const header = await bounded(offset, Math.min(16, fileSize - offset));
    if (!header) return null;
    let size = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    if (size === 1) {
      if (header.length < 16) return null;
      size = Number(header.readBigUInt64BE(8));
    } else if (size === 0) {
      size = fileSize - offset;
    }
    if (size < 8 || offset + size > fileSize) return null;
    if (type === 'moof') return null;
    if (type === 'moov') {
      if (size > MAX_COVER_INDEX_BYTES) return null;
      moov = await bounded(offset, size);
      break;
    }
    offset += size;
  }
  if (!moov) return null;
  const track = firstVideoSample(moov);
  if (!track) return null;
  const sample = await bounded(track.offset, track.size);
  if (!sample) return null;
  const units = annexB(sample, track.config.lengthSize);
  if (!units) return null;
  return {
    codec: track.codec,
    rotation: track.rotation,
    stream: Buffer.concat([...track.config.parameterSets.flatMap((set) => [START_CODE, set]), ...units]),
  };
}
