/* Image Trace (apps/web js/trace.js, js/tracecore.js): a picture traced into
   vector paths, as Illustrator's Image Trace does.

   Until it is expanded, a traced picture is still its image mark, with the
   trace kept on it (s.trace): the settings it was traced with and the paths
   that came back, in the traced picture's own pixels, so they follow the
   picture wherever it is moved, sized or turned. It saves as those paths,
   never as pixels.

   traceMarks gives the paths as the marks they become: a Pen path for each
   filled or stroked path, a compound Shape (vpath) for a filled area with
   holes. Expand puts exactly these on the page, and the painter paints
   exactly these, so what is saved and what is expanded are the same. */

import { boxOf, rotPt, shapeMid } from './geometry';
import type { AnyMark, Mark, Pt } from './model';

/** One traced path: a fill or a stroke, its paths in the Pen path's flat
    form (anchor, out-handle, in-handle, anchor…, x then y), in the traced
    picture's pixels. More than one: an outside and its holes. */
export interface TraceItem {
  f?: string | null;
  s?: string | null;
  /** the stroke's width, in pixels */
  sw?: number;
  l: number[][];
}
export interface TraceData {
  /** the size the picture was traced at, in pixels */
  w: number;
  h: number;
  items: TraceItem[];
  stats?: { paths: number; anchors: number; colors: number };
}
export interface TraceState {
  /** the settings (js/tracecore.js BASE, and the preset's name) */
  p: Record<string, unknown>;
  /** what came back; none until the first trace is done */
  v?: TraceData | null;
  /** View: 'result', 'outlines', 'outlinesSource', 'source' (the screen only) */
  view?: string;
  /** Preview off: the settings changed wait for Trace */
  noPreview?: boolean;
}

interface TracedImage extends Mark {
  trace?: TraceState | null;
}

/** A picture with a trace to show and save in its place. */
export function traced(s: AnyMark): boolean {
  const t = (s as TracedImage).trace;
  return s.t === 'image' && !!t && !!t.v && Array.isArray(t.v.items) && t.v.items.length > 0;
}

/** The traced picture's pixels to page points: through its box, turned as
    it is turned. */
export function traceMapper(s: Mark, w: number, h: number): { at: (x: number, y: number) => Pt; k: number } {
  const b = boxOf(s),
    mid = shapeMid(s);
  const sx = (b.x2 - b.x1) / w,
    sy = (b.y2 - b.y1) / h;
  const r = s.r || 0;
  return {
    at: (x: number, y: number): Pt => {
      const q: Pt = [b.x1 + x * sx, b.y2 - y * sy];
      return r ? rotPt(q, mid, r) : q;
    },
    k: Math.sqrt(Math.abs(sx * sy)),
  };
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** The trace as the marks it becomes, bottom first. */
export function traceMarks(s: AnyMark): AnyMark[] {
  if (!traced(s)) return [];
  const im = s as TracedImage;
  const v = im.trace!.v!;
  const m = traceMapper(im, v.w, v.h);
  const pts = (d: number[]): Pt[] => {
    const out: Pt[] = [];
    for (let i = 0; i + 1 < d.length; i += 2) {
      const q = m.at(d[i]!, d[i + 1]!);
      out.push([round(q[0]), round(q[1])]);
    }
    return out;
  };
  const out: AnyMark[] = [];
  for (const it of v.items) {
    if (!it || !it.l || !it.l.length) continue;
    const look: Record<string, unknown> = {};
    if (im.o != null && im.o < 1) look.o = im.o;
    if (im.layer != null) look.layer = im.layer;
    if (im.lo != null && im.lo < 1) look.lo = im.lo;
    if (it.f) {
      if (it.l.length === 1) {
        /* one closed path: a Pen path, every point of it editable */
        out.push({
          t: 'pen',
          pts: pts(it.l[0]!),
          c: it.f,
          w: 1,
          fill: it.f,
          nos: true,
          ...look,
        } as unknown as AnyMark);
      } else {
        /* an outside and its holes: one compound Shape */
        let k = '';
        const all: Pt[] = [];
        for (const d of it.l) {
          const P = pts(d);
          if (P.length < 4) continue;
          k += 'M';
          all.push(P[0]!);
          for (let i = 1; i + 2 < P.length; i += 3) {
            k += 'C';
            all.push(P[i]!, P[i + 1]!, P[i + 2]!);
          }
          k += 'Z';
        }
        if (k)
          out.push({
            t: 'vpath',
            k,
            pts: all,
            c: it.f,
            w: 1,
            fill: it.f,
            nos: true,
            ...look,
          } as unknown as AnyMark);
      }
    } else if (it.s) {
      /* a centre line: a stroked Pen path, round at its ends and turns */
      for (const d of it.l) {
        const P = pts(d);
        if (P.length < 4) continue;
        out.push({
          t: 'pen',
          pts: P,
          c: it.s,
          w: round(Math.max(0.1, (it.sw || 1) * m.k)),
          cap: 1,
          j: 1,
          ...look,
        } as unknown as AnyMark);
      }
    }
  }
  return out;
}
