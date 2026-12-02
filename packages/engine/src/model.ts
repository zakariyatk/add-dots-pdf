/* The document model the editor works on.

   A mark is a plain object in `item.shapes`, stored in PDF points. That is what
   lets undo, save, the JPG export and the thumbnails handle every mark type
   without extra wiring. Feature modules add their own mark types (`t`) with
   their own fields, so the index signature stays open. */

import type { Grad } from './gradient';

export type Pt = [number, number];

/** A PDF the pages were taken from. `id` groups pages that share one source. */
export interface Source {
  id: number | string;
  bytes: Uint8Array;
  name?: string;
}

export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface MarkBase {
  /** Mark type: rect, line, arrow, text, pin, or a module's own (ink, cloud, sig…). */
  t: string;
  a: Pt;
  /** Colour, #RRGGBB. */
  c: string;
  /** Opacity 0..1 (default 1). */
  o?: number;
  /** Rotation in degrees, about the mark's centre (text: about its anchor `a`). */
  r?: number;
  /** Hidden in the Layers panel: skipped on screen and left out of the saved PDF. */
  hide?: boolean;
  /** Its layer's opacity 0..1 (default 1), set on each member by the Layers
      panel: the whole mark fades by it, on top of its own opacity `o`. */
  lo?: number;
  [key: string]: unknown;
}

/** A two-point mark: box, line, arrow, and most module marks. */
export interface Mark extends MarkBase {
  b: Pt;
  /** Stroke width in points. */
  w: number;
  /** Dash style: 0 solid, 1 dashed, 2 dotted. */
  d?: number;
  /** Line cap: 0 butt, 1 round (default), 2 square. */
  cap?: number;
  /** Line join: 0 miter, 1 round (default), 2 bevel. */
  j?: number;
  /** Fill colour, for any closed shape: a box, circle, cloud, closed
      Continuous Line or Pen path, or a shape from Edit Object or Pathfinder. */
  fill?: string | null;
  /** No outline: a closed shape can keep just its fill, or neither. */
  nos?: boolean;
  /** A gradient over the fill (gradient.ts); `fill` stays its first colour. */
  grad?: Grad | null;
}

/** A standard PDF font, or 'g:<id>': a Google Font the page supplies (see SaveHooks.fonts). */
export type StandardFamily = 'helv' | 'times' | 'cour';
export type FontFamily = StandardFamily | `g:${string}`;
/** Paragraph alignment, as Illustrator's Paragraph panel has it. On text set
    one line per paragraph (as every text mark is), the three "justify, last
    line …" kinds read as left, centre and right, and "justify all" spreads
    every line across the widest one. */
export type Align =
  'left' | 'center' | 'right' | 'justify' | 'justify-center' | 'justify-right' | 'justify-all';

/** A font of the page, as a table to write text in it again: the characters
    it can draw there, each with its code, and the codes' widths (Edit
    Object's Text, contenttext.ts). */
export interface PageFont {
  /** its name in the page's resources */
  res: string;
  twoByte: boolean;
  /** character -> code */
  map: Record<string, number>;
  /** code -> width, in thousandths of the font size */
  w: Record<number, number>;
}

/** One stretch of a text mark's text, `n` characters (UTF-16 units) on from
    where the last run ended. A field left out is the mark's own. */
export interface StyleRun {
  n: number;
  /** a font and size of its own, for part of the text (Character, on a selection) */
  f?: FontFamily;
  size?: number;
  c?: string;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  k?: boolean;
}

/** A text mark has one point, its baseline anchor `a`. Careful: here `b` means
    bold, not a second point. */
export interface TextMark extends MarkBase {
  t: 'text';
  text: string;
  size: number;
  f: FontFamily;
  /** bold, italic, underline, strikethrough */
  b?: boolean;
  i?: boolean;
  u?: boolean;
  k?: boolean;
  align?: Align;
  /** leading: baseline to baseline, in points; none means auto (120% of the size) */
  lh?: number | null;
  /** tracking: extra space after each character, in thousandths of an em */
  tr?: number | null;
  bg?: string | null;
  bgOp?: number;
  /** Styles of stretches of the text, as Word keeps them: each run covers the
      next `n` characters (newlines count). None means the mark's own style
      throughout. */
  runs?: StyleRun[] | null;
  /** A block painted under replaced text, in PDF points. */
  patch?: (Crop & { c: string }) | null;
  /** Lifted from the page by Edit Object: the page's own font, and the
      family, bold and italic the mark had then. While it keeps those, text
      the font can draw is saved in it (pagefont.ts). */
  pf?: (PageFont & { f: FontFamily; b: boolean; i: boolean }) | null;
  /** Area text, as Illustrator's: the frame's width and height in points.
      The text wraps inside the width (layoutText) and what does not fit the
      height overflows, hidden. Without them it is point text, one line until
      a line break, as wide as it runs. The frame's top is s.a[1] + size;
      its left is s.a[0]. */
  aw?: number | null;
  ah?: number | null;
  /** Area text's Auto Size, as Illustrator's: the frame grows down as lines
      are typed or pasted in, so none is ever hidden; it is never shorter
      than `ah`, the height drawn (textRect, fitHeight). Sizing the frame's
      height by hand turns it off. */
  fit?: boolean | null;
}

/** One page in the editor: page `num` (1-based) of `src`, plus what was done to it. */
export interface PageItem {
  src: Source;
  num: number;
  /** Extra rotation on top of the page's own, in degrees. */
  rot: number;
  crop?: Crop | null;
  shapes: AnyMark[];
  [key: string]: unknown;
}

export type AnyMark = Mark | TextMark;

export function isText(s: AnyMark): s is TextMark {
  return s.t === 'text';
}
