import { describe, expect, it } from 'vitest';
import { acceptThumbnail, imageInfo, MAX_THUMBNAIL_BYTES, ThumbnailCache, THUMBNAIL_FAILURE_TTL_MS } from '../src/main/android-transfer/thumbnails';

function jpeg(width: number, height: number): Buffer {
  // SOI, an APP0 segment, then SOF0 with the frame size.
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

describe('phone thumbnails', () => {
  it('reads JPEG and PNG sizes and rejects anything else', () => {
    expect(imageInfo(jpeg(320, 240))).toEqual({ mime: 'image/jpeg', width: 320, height: 240 });
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(160, 16);
    png.writeUInt32BE(90, 20);
    expect(imageInfo(png)).toEqual({ mime: 'image/png', width: 160, height: 90 });
    expect(imageInfo(Buffer.from('<svg/>'))).toBeNull();
    expect(imageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull();
  });

  it('accepts only bounded images', () => {
    expect(acceptThumbnail(jpeg(320, 240))?.mime).toBe('image/jpeg');
    expect(acceptThumbnail(jpeg(4000, 240))).toBeNull();
    expect(acceptThumbnail(jpeg(0, 240))).toBeNull();
    expect(acceptThumbnail(Buffer.concat([jpeg(10, 10), Buffer.alloc(MAX_THUMBNAIL_BYTES)]))).toBeNull();
    expect(acceptThumbnail(null)).toBeNull();
  });

  it('evicts the least recently used covers past its byte budget and forgets failures after a while', () => {
    let now = 0;
    const cache = new ThumbnailCache(10, () => now);
    cache.set('a', { mime: 'image/png', data: 'xxxx' });
    cache.set('b', { mime: 'image/png', data: 'yyyy' });
    expect(cache.get('a')).not.toBeUndefined();
    cache.set('c', { mime: 'image/png', data: 'zzzz' });
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).not.toBeUndefined();
    expect(cache.size).toBe(8);
    cache.set('missing', null);
    expect(cache.get('missing')).toBeNull();
    now += THUMBNAIL_FAILURE_TTL_MS;
    expect(cache.get('missing')).toBeUndefined();
    cache.clear('a');
    expect(cache.get('a')).toBeUndefined();
  });
});
