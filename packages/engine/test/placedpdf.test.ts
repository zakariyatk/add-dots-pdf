import * as PDFLib from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  buildPdf,
  createTextMeasurer,
  insertPainters,
  placedPdf,
  prepareInsert,
  type ImageMark,
  type PageItem,
} from '../src';

/* A PDF page placed on a page (apps/web js/insert.js, Menu > Insert > PDF):
   an image mark that keeps the page itself (s.pdf) and saves as that page,
   in vector, not as its picture. */

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

async function onePage(): Promise<string> {
  const d = await PDFLib.PDFDocument.create();
  const f = await d.embedFont(PDFLib.StandardFonts.Helvetica);
  const p = d.addPage([300, 200]);
  p.drawText('Placed page', { x: 20, y: 100, size: 24, font: f });
  return 'data:application/pdf;base64,' + Buffer.from(await d.save()).toString('base64');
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
    { measure: await createTextMeasurer(), shapePainters: insertPainters, prepare: [prepareInsert] },
  );
  const doc = await PDFLib.PDFDocument.load(bytes);
  let images = 0,
    forms = 0,
    text = false;
  doc.context.enumerateIndirectObjects().forEach(([, o]) => {
    if (!(o instanceof PDFLib.PDFRawStream)) return;
    const sub = o.dict.get(PDFLib.PDFName.of('Subtype'));
    if (sub === PDFLib.PDFName.of('Image')) images++;
    if (sub === PDFLib.PDFName.of('Form')) {
      forms++;
      const t = Buffer.from(PDFLib.decodePDFRawStream(o).decode()).toString('latin1');
      if (/Tj|TJ/.test(t)) text = true;
    }
  });
  return { images, forms, text };
}

describe('a PDF page placed on a page', () => {
  it('saves as the page itself, its text and drawing in vector, with no picture', async () => {
    const s = {
      t: 'image',
      url: PNG,
      pdf: { url: await onePage() },
      a: [100, 500],
      b: [400, 700],
    } as unknown as ImageMark;
    expect(placedPdf(s)).toBe(true);
    const got = await save(s);
    expect(got.images).toBe(0);
    expect(got.forms).toBeGreaterThan(0);
    expect(got.text).toBe(true);
  });

  it('saves as its picture once edited in Photo', async () => {
    const s = {
      t: 'image',
      url: PNG,
      rend: PNG,
      ph: { adj: { sat: 10 } },
      pdf: { url: await onePage() },
      a: [100, 500],
      b: [400, 700],
    } as unknown as ImageMark;
    expect(placedPdf(s)).toBe(false);
    expect((await save(s)).images).toBe(1);
  });

  it('saves its picture when the page cannot be read', async () => {
    const s = {
      t: 'image',
      url: PNG,
      pdf: { url: 'data:application/pdf;base64,AAAA' },
      a: [100, 500],
      b: [400, 700],
    } as unknown as ImageMark;
    expect((await save(s)).images).toBe(1);
  });
});
