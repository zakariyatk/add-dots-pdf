import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/* js/tracecore.js as the page loads it: Image Trace's tracing, a classic
   script that puts its API on the window (here, on the context it runs in).
   A picture's pixels in, cubic Bézier paths out, in the picture's pixels. */
const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'tracecore.js'),
  'utf8',
);
type Item = { f?: string | null; s?: string | null; sw?: number; l: number[][] };
type Result = {
  w: number;
  h: number;
  items: Item[];
  stats: { paths: number; anchors: number; colors: number };
};
type Img = { width: number; height: number; data: Uint8ClampedArray };
type Api = {
  trace: (img: Img, p: Record<string, unknown>, step?: (stage: string, f: number) => void) => Result;
  presets: [string, string, Record<string, unknown>][];
  settings: (p: Record<string, unknown>) => Record<string, unknown>;
  preset: (name: string) => Record<string, unknown>;
  BASE: Record<string, unknown>;
};
const ctx: { window: { ADDPDF_TRACE?: Api } } = { window: {} };
runInNewContext(src, ctx);
const T = ctx.window.ADDPDF_TRACE!;

type RGB = [number, number, number];
/** a picture painted pixel by pixel: paint(x, y) gives the colour there */
function picture(w: number, h: number, paint: (x: number, y: number) => RGB | null): Img {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const c = paint(x, y),
        i = (y * w + x) * 4;
      if (!c) continue; /* left transparent */
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  return { width: w, height: h, data };
}
const WHITE: RGB = [255, 255, 255],
  BLACK: RGB = [0, 0, 0],
  RED: RGB = [220, 40, 30],
  BLUE: RGB = [30, 70, 220];

/** a black ring (a disc with a hole) on white */
const ring = picture(120, 120, (x, y) => {
  const r = Math.hypot(x + 0.5 - 60, y + 0.5 - 60);
  return r < 45 && r > 22 ? BLACK : WHITE;
});

/** every point of every path, as [x, y] */
function points(res: Result): number[][] {
  const out: number[][] = [];
  for (const it of res.items)
    for (const d of it.l) for (let i = 0; i + 1 < d.length; i += 2) out.push([d[i]!, d[i + 1]!]);
  return out;
}
/** points along a flat path of cubic segments (anchor, out, in, anchor…), many to each segment */
function sample(d: number[], per = 24): number[][] {
  const out: number[][] = [];
  const P = (k: number) => [d[2 * k]!, d[2 * k + 1]!];
  for (let k = 0; 2 * (k + 3) + 1 < d.length; k += 3) {
    const [a, b, c, e] = [P(k), P(k + 1), P(k + 2), P(k + 3)];
    for (let j = 0; j < per; j++) {
      const t = j / per,
        u = 1 - t;
      out.push(
        [0, 1].map(
          (i) => u * u * u * a[i]! + 3 * u * u * t * b[i]! + 3 * u * t * t * c[i]! + t * t * t * e[i]!,
        ),
      );
    }
  }
  return out;
}
/** the area a path's curve encloses (signed: the way round it runs) */
function area(d: number[]): number {
  const q = sample(d);
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const p = q[i]!,
      n = q[(i + 1) % q.length]!;
    a += p[0]! * n[1]! - n[0]! * p[1]!;
  }
  return a / 2;
}
/** the anchors of a flat path */
function anchorsOf(d: number[]): number[][] {
  const out: number[][] = [];
  for (let k = 0; 2 * k + 1 < d.length; k += 3) out.push([d[2 * k]!, d[2 * k + 1]!]);
  return out;
}

describe('presets and settings', () => {
  it('has every preset Illustrator offers', () => {
    const names = T.presets.map((p) => p[1]);
    for (const n of [
      'Auto Color',
      'High Fidelity Photo',
      'Low Fidelity Photo',
      '3 Colors',
      '6 Colors',
      '16 Colors',
      'Shades of Gray',
      'Black and White Logo',
      'Sketched Art',
      'Silhouettes',
      'Line Art',
    ])
      expect(names).toContain(n);
  });
  it('fills a preset out from the defaults and keeps its name', () => {
    const p = T.preset('colors3');
    expect(p.mode).toBe('color');
    expect(p.colors).toBe(3);
    expect(p.preset).toBe('colors3');
    for (const k of Object.keys(T.BASE)) expect(p).toHaveProperty(k);
  });
  it('keeps settings in range', () => {
    const p = T.settings({ paths: 400, corners: -5, colors: 0, mode: 'nonsense' });
    expect(p.paths).toBeLessThanOrEqual(100);
    expect(p.corners).toBeGreaterThanOrEqual(0);
    expect(p.colors).toBeGreaterThanOrEqual(2);
    expect(['color', 'gray', 'bw']).toContain(p.mode);
  });
});

describe('tracing', () => {
  it('traces black and white into cubic paths, a hole kept as a hole', () => {
    const res = T.trace(ring, { mode: 'bw', ignoreWhite: true });
    expect(res.w).toBe(120);
    expect(res.h).toBe(120);
    expect(res.items.length).toBe(1);
    const it0 = res.items[0]!;
    expect(it0.f).toBe('#000000');
    /* the ring: an outside and its hole, one compound path */
    expect(it0.l.length).toBe(2);
    for (const d of it0.l) {
      /* anchor, (out, in, anchor)…: 3n + 1 points, closed */
      expect((d.length / 2 - 1) % 3).toBe(0);
      expect(d[0]).toBeCloseTo(d[d.length - 2]!, 6);
      expect(d[1]).toBeCloseTo(d[d.length - 1]!, 6);
    }
    /* the outside and the hole run opposite ways round */
    const a0 = area(it0.l[0]!),
      a1 = area(it0.l[1]!);
    expect(Math.sign(a0)).not.toBe(Math.sign(a1));
    /* close to the true areas: pi·45² and pi·22² */
    expect(Math.abs(Math.abs(a0) - Math.PI * 45 * 45) / (Math.PI * 45 * 45)).toBeLessThan(0.03);
    expect(Math.abs(Math.abs(a1) - Math.PI * 22 * 22) / (Math.PI * 22 * 22)).toBeLessThan(0.05);
    /* and round: every point of the curves within a pixel and a half of its circle */
    for (const [d, r] of [
      [it0.l[0]!, 45],
      [it0.l[1]!, 22],
    ] as [number[], number][])
      for (const [x, y] of sample(d)) expect(Math.abs(Math.hypot(x! - 60, y! - 60) - r)).toBeLessThan(1.5);
    /* curves, not a staircase: a few dozen anchors for two circles */
    expect(res.stats.anchors).toBeLessThan(80);
  });

  it('keeps every anchor inside the picture', () => {
    const res = T.trace(ring, { mode: 'bw' });
    for (const [x, y] of res.items.flatMap((i) => i.l.flatMap(anchorsOf))) {
      expect(x).toBeGreaterThanOrEqual(-1);
      expect(x).toBeLessThanOrEqual(121);
      expect(y).toBeGreaterThanOrEqual(-1);
      expect(y).toBeLessThanOrEqual(121);
    }
  });

  it('leaves white out with Ignore White, and fills it without', () => {
    const on = T.trace(ring, { mode: 'bw', ignoreWhite: true });
    const off = T.trace(ring, { mode: 'bw', ignoreWhite: false });
    expect(on.items.some((i) => i.f === '#FFFFFF')).toBe(false);
    expect(off.items.some((i) => i.f === '#FFFFFF')).toBe(true);
  });

  it('finds the colours of a colour picture, largest area first', () => {
    /* red on the left, blue on the right, a white strip between */
    const img = picture(90, 60, (x) => (x < 40 ? RED : x < 50 ? WHITE : BLUE));
    const res = T.trace(img, { mode: 'color', palette: 'limited', colors: 3, noise: 2 });
    expect(res.stats.colors).toBe(3);
    const fills = res.items.map((i) => i.f);
    const near = (hex: string | null | undefined, c: RGB) => {
      const v = parseInt(String(hex).slice(1), 16);
      return Math.abs((v >> 16) - c[0]) + Math.abs(((v >> 8) & 255) - c[1]) + Math.abs((v & 255) - c[2]) < 30;
    };
    expect(fills.some((f) => near(f, RED))).toBe(true);
    expect(fills.some((f) => near(f, BLUE))).toBe(true);
    /* bottom first: the biggest area is under the smaller ones */
    const sizes = res.items.map((i) => Math.abs(area(i.l[0]!)));
    expect(sizes[0]).toBeCloseTo(Math.max(...sizes), 3);
  });

  it('takes away specks smaller than Noise', () => {
    /* white with a 2 x 2 black speck and a 20 x 20 black square */
    const img = picture(60, 60, (x, y) =>
      (x >= 5 && x < 7 && y >= 5 && y < 7) || (x >= 30 && x < 50 && y >= 30 && y < 50) ? BLACK : WHITE,
    );
    const lo = T.trace(img, { mode: 'bw', ignoreWhite: true, noise: 1 });
    const hi = T.trace(img, { mode: 'bw', ignoreWhite: true, noise: 10 });
    const loops = (r: Result) => r.items.reduce((n, i) => n + i.l.length, 0);
    expect(loops(lo)).toBe(2);
    expect(loops(hi)).toBe(1);
  });

  it("keeps a square's corners as corners", () => {
    const img = picture(60, 60, (x, y) => (x >= 10 && x < 50 && y >= 10 && y < 50 ? BLACK : WHITE));
    const res = T.trace(img, { mode: 'bw', ignoreWhite: true, corners: 75 });
    const anchors = anchorsOf(res.items[0]!.l[0]!);
    for (const c of [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ])
      expect(anchors.some((a) => Math.hypot(a[0]! - c[0]!, a[1]! - c[1]!) < 1.01)).toBe(true);
  });

  it('follows more closely with more Paths', () => {
    const lo = T.trace(ring, { mode: 'bw', ignoreWhite: true, paths: 0 });
    const hi = T.trace(ring, { mode: 'bw', ignoreWhite: true, paths: 100 });
    expect(hi.stats.anchors).toBeGreaterThanOrEqual(lo.stats.anchors);
  });

  it('traces a line as a stroke along its middle with Strokes', () => {
    /* a 6 px black bar across white */
    const img = picture(100, 40, (x, y) => (x >= 10 && x < 90 && y >= 17 && y < 23 ? BLACK : WHITE));
    const res = T.trace(img, { mode: 'bw', fills: false, strokes: true, stroke: 10, ignoreWhite: true });
    expect(res.items.length).toBeGreaterThan(0);
    for (const i of res.items) {
      expect(i.f ?? null).toBeNull();
      expect(i.s).toBe('#000000');
      expect(i.sw!).toBeGreaterThan(2);
      expect(i.sw!).toBeLessThan(10);
    }
    /* along the bar's middle */
    for (const [, y] of points(res)) expect(Math.abs(y! - 20)).toBeLessThan(3);
  });

  it('traces Grayscale into shades of gray', () => {
    const img = picture(90, 30, (x) => (x < 30 ? [20, 20, 20] : x < 60 ? [128, 128, 128] : [235, 235, 235]));
    const res = T.trace(img, { mode: 'gray', colors: 3 });
    for (const i of res.items) {
      const v = parseInt(String(i.f).slice(1), 16);
      expect(v >> 16).toBe((v >> 8) & 255);
      expect(v >> 16).toBe(v & 255);
    }
    expect(res.stats.colors).toBe(3);
  });

  it('leaves transparent pixels out', () => {
    const img = picture(40, 40, (x, y) => (x >= 10 && x < 30 && y >= 10 && y < 30 ? RED : null));
    const res = T.trace(img, { mode: 'color', palette: 'limited', colors: 4 });
    expect(res.items.length).toBe(1);
    expect(res.items[0]!.l.length).toBe(1);
  });

  it('runs every preset on a colour picture', () => {
    const img = picture(64, 48, (x, y) => (Math.hypot(x - 32, y - 24) < 16 ? RED : x < 20 ? BLUE : WHITE));
    for (const [name] of T.presets) {
      const res = T.trace(img, T.preset(name));
      expect(res.items.length, name).toBeGreaterThan(0);
      for (const it of res.items) for (const d of it.l) expect(d.every(Number.isFinite), name).toBe(true);
    }
  });

  it('says how far it has got', () => {
    const steps: number[] = [];
    T.trace(ring, { mode: 'bw' }, (_s, f) => steps.push(f));
    expect(steps.length).toBeGreaterThan(2);
    expect(steps[steps.length - 1]).toBe(1);
  });
});
