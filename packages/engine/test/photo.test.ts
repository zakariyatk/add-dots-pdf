import { deflateSync } from 'node:zlib';
import * as PDFLib from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  buildPdf,
  createTextMeasurer,
  insertPainters,
  picOf,
  prepareInsert,
  type ImageMark,
  type PageItem,
} from '../src';

/* Photo (apps/web js/photo.js): a picture edited keeps the one placed in
   `url` and its settings in `ph`; the copy made from them, `rend`, is what
   the saved PDF shows, at the opacity the mark has. */

/** a one-colour PNG, w × h pixels, as a data: URL */
function png(w: number, h: number, rgb: [number, number, number]): string {
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (const v of b) c = crcTable[(c ^ v) & 255]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, w);
  iv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(deflateSync(raw))),
    chunk('IEND', new Uint8Array(0)),
  ];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return 'data:image/png;base64,' + Buffer.from(all).toString('base64');
}

async function save(s: ImageMark) {
  const d = await PDFLib.PDFDocument.create();
  d.addPage([595.28, 841.89]);
  const src = { id: 'f', name: 'f.pdf', bytes: await d.save() };
  const items = [{ src, num: 1, rot: 0, crop: null, shapes: [s] }] as unknown as PageItem[];
  const bytes = await buildPdf(
    items,
    null,
    {},
    {
      measure: await createTextMeasurer(),
      shapePainters: insertPainters,
      prepare: [prepareInsert],
    },
  );
  const doc = await PDFLib.PDFDocument.load(bytes);
  const images: [number, number][] = [];
  const opacities: number[] = [];
  doc.context.enumerateIndirectObjects().forEach(([, o]) => {
    if (
      o instanceof PDFLib.PDFRawStream &&
      o.dict.get(PDFLib.PDFName.of('Subtype')) === PDFLib.PDFName.of('Image')
    )
      images.push([
        (o.dict.get(PDFLib.PDFName.of('Width')) as PDFLib.PDFNumber).asNumber(),
        (o.dict.get(PDFLib.PDFName.of('Height')) as PDFLib.PDFNumber).asNumber(),
      ]);
  });
  /* the page's graphics states: the opacity each sets */
  const gs = doc.getPage(0).node.Resources()?.lookup(PDFLib.PDFName.of('ExtGState'));
  if (gs instanceof PDFLib.PDFDict)
    gs.entries().forEach(([, v]) => {
      const g = doc.context.lookup(v);
      const ca = g instanceof PDFLib.PDFDict ? g.get(PDFLib.PDFName.of('ca')) : null;
      if (ca instanceof PDFLib.PDFNumber) opacities.push(ca.asNumber());
    });
  return { images, opacities };
}

describe('Photo: an edited picture in the saved PDF', () => {
  it('embeds the copy made from the settings, not the picture placed', async () => {
    const url = png(40, 20, [200, 30, 30]);
    const rend = png(10, 20, [30, 30, 200]);
    const s = {
      t: 'image',
      url,
      rend,
      ph: { crop: { x: 0, y: 0, w: 0.25, h: 1 } },
      a: [100, 100],
      b: [150, 200],
    } as unknown as ImageMark;
    expect(picOf(s)).toBe(rend);
    const got = await save(s);
    expect(got.images).toEqual([[10, 20]]);
  });

  it('embeds the picture placed when there are no settings (Original image)', async () => {
    const url = png(40, 20, [200, 30, 30]);
    const rend = png(10, 20, [30, 30, 200]);
    /* a copy left over with no settings is never used */
    const s = { t: 'image', url, rend, a: [100, 100], b: [150, 200] } as unknown as ImageMark;
    expect(picOf(s)).toBe(url);
    expect((await save(s)).images).toEqual([[40, 20]]);
  });

  it('draws it at the opacity the mark has', async () => {
    const url = png(8, 8, [10, 120, 10]);
    const got = await save({ t: 'image', url, o: 0.6, a: [100, 100], b: [150, 150] } as unknown as ImageMark);
    expect(got.opacities).toContain(0.6);
    const full = await save({ t: 'image', url, a: [100, 100], b: [150, 150] } as unknown as ImageMark);
    expect(full.opacities).not.toContain(0.6);
  });
});
