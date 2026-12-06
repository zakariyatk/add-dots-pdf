import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

/* js/imgread.js as the page loads it: reading any picture file. Here, its
   TIFF decoder (browsers draw every other kind themselves) and how it tells
   the kinds apart. */
const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'imgread.js'),
  'utf8',
);
type Api = {
  decodeTiff: (b: Uint8Array) => Promise<{ w: number; h: number; rgba: Uint8ClampedArray }>;
  kindOf: (name: string, type: string, b: Uint8Array) => string;
  ACCEPT: string;
};
const ctx: Record<string, unknown> & { window: { ADDPDF_IMGREAD?: Api } } = {
  window: {},
  DecompressionStream,
  Blob,
  Response,
  Uint8ClampedArray,
};
runInNewContext(src, ctx);
const R = ctx.window.ADDPDF_IMGREAD!;

/* ---------------- a small TIFF writer, for the tests ---------------- */
type Tag = [number, number, number[]]; /* tag, type (3 short, 4 long), values */
function tiff(le: boolean, w: number, h: number, strips: Uint8Array[], tags: Tag[]): Uint8Array {
  const all: Tag[] = [[256, 4, [w]], [257, 4, [h]], ...tags];
  const n = all.length + 3; /* + offsets, counts, rows per strip */
  const ifd = 8;
  let at = ifd + 2 + n * 12 + 4;
  const extra: { at: number; vals: number[]; type: number }[] = [];
  const offsets: number[] = [];
  const dataStart = () => at;
  /* values too big for the entry go after the IFD */
  const entries: Tag[] = [...all];
  const bodies = strips;
  const rows = Math.ceil(h / strips.length);
  entries.push([278, 4, [rows]]);
  const sized = entries.map(([t, ty, v]) => {
    const sz = (ty === 3 ? 2 : 4) * v.length;
    if (sz > 4) {
      extra.push({ at, vals: v, type: ty });
      const o = at;
      at += sz;
      return [t, ty, v, o] as const;
    }
    return [t, ty, v, -1] as const;
  });
  const stripAt = dataStart();
  let p = stripAt;
  for (const b of bodies) {
    offsets.push(p);
    p += b.length;
  }
  const offAt = p,
    cntAt = p + 4 * strips.length;
  const size = cntAt + 4 * strips.length;
  const u8 = new Uint8Array(size);
  const dv = new DataView(u8.buffer);
  u8.set(le ? [0x49, 0x49] : [0x4d, 0x4d], 0);
  dv.setUint16(2, 42, le);
  dv.setUint32(4, ifd, le);
  const list = [
    ...sized,
    [273, 4, offsets, strips.length > 1 ? offAt : -1] as const,
    [279, 4, bodies.map((b) => b.length), strips.length > 1 ? cntAt : -1] as const,
  ].sort((a, b) => a[0] - b[0]);
  dv.setUint16(ifd, list.length, le);
  list.forEach(([t, ty, v, o], i) => {
    const e = ifd + 2 + i * 12;
    dv.setUint16(e, t, le);
    dv.setUint16(e + 2, ty, le);
    dv.setUint32(e + 4, v.length, le);
    const put = (base: number) =>
      v.forEach((x, k) => (ty === 3 ? dv.setUint16(base + k * 2, x, le) : dv.setUint32(base + k * 4, x, le)));
    if (o >= 0) {
      dv.setUint32(e + 8, o, le);
      put(o);
    } else put(e + 8);
  });
  bodies.forEach((b, i) => u8.set(b, offsets[i]!));
  return u8;
}
const RGB = (): Tag[] => [
  [258, 3, [8, 8, 8]],
  [259, 3, [1]],
  [262, 3, [2]],
  [277, 3, [3]],
];
/** 3 x 2: red, green, blue / white, black, grey */
const PIX = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 128, 128, 128];
const px = (r: { rgba: Uint8ClampedArray }, i: number) => Array.from(r.rgba.slice(i * 4, i * 4 + 4));

function packBits(b: number[]): Uint8Array {
  /* literal runs only, at most 128 a run */
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 128) {
    const run = b.slice(i, i + 128);
    out.push(run.length - 1, ...run);
  }
  return Uint8Array.from(out);
}
/** TIFF LZW (MSB first, early change) */
function lzw(data: number[]): Uint8Array {
  const out: number[] = [];
  let buf = 0,
    bits = 0,
    width = 9;
  const emit = (code: number) => {
    buf = (buf << width) | code;
    bits += width;
    while (bits >= 8) {
      out.push((buf >> (bits - 8)) & 255);
      bits -= 8;
      buf &= (1 << bits) - 1;
    }
  };
  let dict = new Map<string, number>();
  let next = 258;
  const reset = () => {
    dict = new Map();
    for (let k = 0; k < 256; k++) dict.set(String(k), k);
    next = 258;
    width = 9;
  };
  reset();
  emit(256);
  let w = '';
  for (const c of data) {
    const wc = w ? w + ',' + c : String(c);
    if (dict.has(wc)) w = wc;
    else {
      emit(dict.get(w)!);
      dict.set(wc, next++);
      /* libtiff's encoder: wider once the next code would not fit; full, a Clear */
      if (next > (1 << width) - 1 && width < 12) width++;
      if (next >= 4094) {
        emit(256);
        reset();
      }
      w = String(c);
    }
  }
  if (w) emit(dict.get(w)!);
  emit(257);
  if (bits) out.push((buf << (8 - bits)) & 255);
  return Uint8Array.from(out);
}

describe('kinds of picture', () => {
  it('tells PNG, JPEG, TIFF and HEIC by their first bytes, whatever the name', () => {
    expect(R.kindOf('a.bin', '', Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe('png');
    expect(R.kindOf('a.png', '', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(R.kindOf('a', '', Uint8Array.from([0x49, 0x49, 42, 0]))).toBe('tiff');
    expect(R.kindOf('a', '', Uint8Array.from([0x4d, 0x4d, 0, 42]))).toBe('tiff');
    const heic = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
    expect(R.kindOf('IMG.jpg', '', heic)).toBe('heic');
    expect(R.kindOf('a.gif', 'image/gif', Uint8Array.from([0x47, 0x49, 0x46, 0x38]))).toBe('other');
  });
  it('offers every picture kind in the file picker', () => {
    for (const e of [
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.bmp',
      '.svg',
      '.tif',
      '.tiff',
      '.avif',
      '.ico',
    ])
      expect(R.ACCEPT.split(',')).toContain(e);
  });
});

describe('TIFF', () => {
  it('reads uncompressed RGB, little- and big-endian', async () => {
    for (const le of [true, false]) {
      const r = await R.decodeTiff(tiff(le, 3, 2, [Uint8Array.from(PIX)], RGB()));
      expect([r.w, r.h]).toEqual([3, 2]);
      expect(px(r, 0)).toEqual([255, 0, 0, 255]);
      expect(px(r, 2)).toEqual([0, 0, 255, 255]);
      expect(px(r, 5)).toEqual([128, 128, 128, 255]);
    }
  });
  it('reads PackBits, LZW and Deflate', async () => {
    const tags = (c: number): Tag[] => RGB().map((t) => (t[0] === 259 ? [259, 3, [c]] : t));
    for (const [c, body] of [
      [32773, packBits(PIX)],
      [5, lzw(PIX)],
      [8, Uint8Array.from(deflateSync(Uint8Array.from(PIX)))],
    ] as [number, Uint8Array][]) {
      const r = await R.decodeTiff(tiff(true, 3, 2, [body], tags(c)));
      expect(Array.from(r.rgba.filter((_, i) => i % 4 < 3)), String(c)).toEqual(PIX);
    }
  });
  it('reads LZW long enough to widen its codes', async () => {
    const w = 64,
      h = 40;
    const data: number[] = [];
    for (let i = 0; i < w * h; i++) data.push((i * 7) & 255, (i * 13) & 255, (i * 3) & 255);
    const tags = RGB().map((t) => (t[0] === 259 ? ([259, 3, [5]] as Tag) : t));
    const r = await R.decodeTiff(tiff(true, w, h, [lzw(data)], tags));
    expect(Array.from(r.rgba.filter((_, i) => i % 4 < 3))).toEqual(data);
  });
  it('reads Deflate with the horizontal predictor', async () => {
    const diff = PIX.slice();
    for (let y = 0; y < 2; y++)
      for (let x = 3 * 3 - 1; x >= 3; x--)
        diff[y * 9 + x] = (PIX[y * 9 + x]! - PIX[y * 9 + x - 3]! + 256) & 255;
    const tags: Tag[] = [...RGB().map((t) => (t[0] === 259 ? ([259, 3, [8]] as Tag) : t)), [317, 3, [2]]];
    const r = await R.decodeTiff(
      tiff(true, 3, 2, [Uint8Array.from(deflateSync(Uint8Array.from(diff)))], tags),
    );
    expect(Array.from(r.rgba.filter((_, i) => i % 4 < 3))).toEqual(PIX);
  });
  it('reads RGBA, with its transparency', async () => {
    const body = Uint8Array.from([255, 0, 0, 255, 0, 0, 255, 0]);
    const r = await R.decodeTiff(
      tiff(
        true,
        2,
        1,
        [body],
        [
          [258, 3, [8, 8, 8, 8]],
          [259, 3, [1]],
          [262, 3, [2]],
          [277, 3, [4]],
          [338, 3, [2]],
        ],
      ),
    );
    expect(px(r, 0)).toEqual([255, 0, 0, 255]);
    expect(px(r, 1)[3]).toBe(0);
  });
  it('reads bilevel (white is zero, and black is zero), grey and a 4-bit palette', async () => {
    /* 1 bit: 8 pixels in one byte, 10110000 */
    const bw = (photo: number) =>
      R.decodeTiff(
        tiff(
          true,
          4,
          1,
          [Uint8Array.from([0b10110000])],
          [
            [258, 3, [1]],
            [259, 3, [1]],
            [262, 3, [photo]],
            [277, 3, [1]],
          ],
        ),
      );
    const bz = await bw(1);
    expect([0, 1, 2, 3].map((i) => px(bz, i)[0])).toEqual([255, 0, 255, 255]);
    const wz = await bw(0);
    expect([0, 1, 2, 3].map((i) => px(wz, i)[0])).toEqual([0, 255, 0, 0]);
    const grey = await R.decodeTiff(
      tiff(
        true,
        2,
        1,
        [Uint8Array.from([30, 200])],
        [
          [258, 3, [8]],
          [259, 3, [1]],
          [262, 3, [1]],
          [277, 3, [1]],
        ],
      ),
    );
    expect(px(grey, 1)).toEqual([200, 200, 200, 255]);
    /* 4-bit palette: index 1 red, index 2 blue */
    const map = new Array(48).fill(0);
    map[1] = 65535; /* red of 1 */
    map[32 + 2] = 65535; /* blue of 2 */
    const pal = await R.decodeTiff(
      tiff(
        true,
        2,
        1,
        [Uint8Array.from([0x12])],
        [
          [258, 3, [4]],
          [259, 3, [1]],
          [262, 3, [3]],
          [277, 3, [1]],
          [320, 3, map],
        ],
      ),
    );
    expect(px(pal, 0)).toEqual([255, 0, 0, 255]);
    expect(px(pal, 1)).toEqual([0, 0, 255, 255]);
  });
  it('reads a picture in several strips', async () => {
    const r = await R.decodeTiff(
      tiff(true, 3, 2, [Uint8Array.from(PIX.slice(0, 9)), Uint8Array.from(PIX.slice(9))], RGB()),
    );
    expect(px(r, 3)).toEqual([255, 255, 255, 255]);
    expect(px(r, 4)).toEqual([0, 0, 0, 255]);
  });
  it('says plainly what it cannot read', async () => {
    const tags = RGB().map((t) => (t[0] === 259 ? ([259, 3, [7]] as Tag) : t));
    await expect(R.decodeTiff(tiff(true, 3, 2, [Uint8Array.from(PIX)], tags))).rejects.toThrow(
      /JPEG-compressed TIFF/,
    );
  });
});
