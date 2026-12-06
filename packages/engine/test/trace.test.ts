import * as PDFLib from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  buildPdf,
  createTextMeasurer,
  insertPainters,
  prepareInsert,
  traceMarks,
  traced,
  type AnyMark,
  type ImageMark,
  type PageItem,
} from '../src';

/* Image Trace (apps/web js/trace.js): a traced picture keeps its trace on
   its image mark, in the picture's own pixels, and saves as those paths,
   in vector, never as pixels. Expand puts traceMarks' marks on the page. */

/** a 1 x 1 PNG: the picture placed (its pixels are never needed once traced) */
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

/** a square, (x, y) to (x + n, y + n) in pixels, as a closed flat path of straight cubic segments */
function square(x: number, y: number, n: number, ccw = false): number[] {
  const c = [
    [x, y],
    [x + n, y],
    [x + n, y + n],
    [x, y + n],
  ];
  if (ccw) c.reverse();
  c.push(c[0]!);
  const d: number[] = [c[0]![0]!, c[0]![1]!];
  for (let i = 1; i < c.length; i++) {
    const a = c[i - 1]!,
      b = c[i]!;
    d.push(a[0]!, a[1]!, b[0]!, b[1]!, b[0]!, b[1]!);
  }
  return d;
}

/** a 100 x 50 pixel picture traced: a red square, a blue frame (square with a hole), a black stroke */
function tracedImage(extra: Record<string, unknown> = {}): ImageMark {
  return {
    t: 'image',
    url: PNG,
    a: [100, 300],
    b: [300, 400],
    trace: {
      p: { mode: 'color' },
      v: {
        w: 100,
        h: 50,
        items: [
          { f: '#DD2211', l: [square(0, 0, 20)] },
          { f: '#1144EE', l: [square(40, 0, 40), square(50, 10, 20, true)] },
          { s: '#000000', sw: 2, l: [[0, 45, 30, 45, 60, 45, 90, 45]] },
        ],
      },
    },
    ...extra,
  } as unknown as ImageMark;
}

async function save(s: AnyMark) {
  const d = await PDFLib.PDFDocument.create();
  d.addPage([595.28, 841.89]);
  const src = { id: 'f', name: 'f.pdf', bytes: await d.save() };
  const items = [{ src, num: 1, rot: 0, crop: null, shapes: [s] }] as unknown as PageItem[];
  const bytes = await buildPdf(
    items,
    null,
    {},
    { measure: await createTextMeasurer(), shapePainters: insertPainters, prepare: [prepareInsert] },
  );
  const doc = await PDFLib.PDFDocument.load(bytes);
  let images = 0;
  doc.context.enumerateIndirectObjects().forEach(([, o]) => {
    if (
      o instanceof PDFLib.PDFRawStream &&
      o.dict.get(PDFLib.PDFName.of('Subtype')) === PDFLib.PDFName.of('Image')
    )
      images++;
  });
  const page = doc.getPage(0);
  const contents = page.node.Contents();
  const refs =
    contents instanceof PDFLib.PDFArray ? contents.asArray() : [page.node.get(PDFLib.PDFName.of('Contents'))];
  let ops = '';
  for (const r of refs) {
    const st = doc.context.lookup(r as PDFLib.PDFRef);
    if (st instanceof PDFLib.PDFRawStream)
      ops += Buffer.from(PDFLib.decodePDFRawStream(st).decode()).toString('latin1');
  }
  return { images, ops };
}

describe('Image Trace: the traced picture', () => {
  it('is traced only once a trace has come back', () => {
    expect(traced(tracedImage())).toBe(true);
    expect(traced({ t: 'image', url: PNG, a: [0, 0], b: [1, 1] } as unknown as AnyMark)).toBe(false);
    expect(traced(tracedImage({ trace: { p: {}, v: null } }))).toBe(false);
  });

  it('becomes Pen paths, a compound Shape for an area with a hole, and stroked Pen paths', () => {
    const m = traceMarks(tracedImage()) as unknown as Record<string, unknown>[];
    expect(m.map((x) => x.t)).toEqual(['pen', 'vpath', 'pen']);
    expect(m[0]).toMatchObject({ fill: '#DD2211', nos: true });
    expect(m[1]).toMatchObject({ fill: '#1144EE', nos: true, k: 'MCCCCZMCCCCZ' });
    /* the stroke: its width scaled from pixels to points (2 px at 2 pt a pixel), round */
    expect(m[2]).toMatchObject({ c: '#000000', w: 4, cap: 1, j: 1 });
    expect(m[2]!.fill).toBeUndefined();
  });

  it("maps the picture's pixels into its box, y down to y up", () => {
    const pen = traceMarks(tracedImage())[0] as unknown as { pts: number[][] };
    /* pixel (0, 0) is the box's top left; (20, 20) is 40 points right and 40 down */
    expect(pen.pts[0]).toEqual([100, 400]);
    expect(pen.pts).toContainEqual([140, 360]);
  });

  it('turns with the picture', () => {
    const pen = traceMarks(tracedImage({ r: 90 }))[0] as unknown as { pts: number[][] };
    const flat = traceMarks(tracedImage())[0] as unknown as { pts: number[][] };
    expect(pen.pts[0]).not.toEqual(flat.pts[0]);
    /* about the box's middle (200, 350): the distance to it is kept */
    const r = (p: number[]) => Math.hypot(p[0]! - 200, p[1]! - 350);
    expect(r(pen.pts[0]!)).toBeCloseTo(r(flat.pts[0]!), 2);
  });

  it("keeps the picture's opacity and layer", () => {
    const m = traceMarks(tracedImage({ o: 0.5, layer: 'L2', lo: 0.8 })) as unknown as Record<
      string,
      unknown
    >[];
    for (const x of m) expect(x).toMatchObject({ o: 0.5, layer: 'L2', lo: 0.8 });
  });
});

describe('Image Trace: saved', () => {
  it('saves as vector paths, with no picture in the file', async () => {
    const got = await save(tracedImage());
    expect(got.images).toBe(0);
    /* Bézier curves (c) and fills, in the trace's colours */
    expect(got.ops).toMatch(/ c\n/);
    expect(got.ops).toMatch(/0\.866\d* 0\.133\d* 0\.066\d* rg/);
    expect(got.ops).toMatch(/0\.066\d* 0\.266\d* 0\.933\d* rg/);
  });

  it('saves the picture itself until it is traced', async () => {
    const got = await save({ t: 'image', url: PNG, a: [100, 300], b: [300, 400] } as unknown as AnyMark);
    expect(got.images).toBe(1);
  });
});
