import { readFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import * as PDFLib from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  EMBED_FILE,
  buildPdf,
  createTextMeasurer,
  scriptOf,
  textRuns,
  type FontFileSource,
  type PageItem,
} from '../src';
import { EMOJI_PATH, FONT_PATH, pageTexts } from './support/unicode';

/* Malayalam, Devanagari, Tamil, Thai, Chinese, Korean…: typed in any font,
   they save in a font made for the script, shaped (conjuncts, reordered vowel
   signs) and searchable; and a text mark can be in such a font outright. */

const google = (name: string) =>
  readFileSync(new URL('../../../apps/web/public/assets/fonts/google/' + name, import.meta.url));

const SCRIPT_FONT: Record<string, string> = {
  Mlym: 'noto-sans-malayalam-r.ttf',
  Deva: 'noto-sans-devanagari-r.ttf',
  Taml: 'noto-sans-tamil-r.ttf',
  Thai: 'noto-sans-thai-r.ttf',
  Hani: 'noto-sans-sc-r.ttf',
  Hang: 'noto-sans-kr-r.ttf',
};
const loaded: string[] = [];
const unicode = {
  load: () => ({ fontkit, bytes: readFileSync(FONT_PATH) }),
  loadEmoji: () => readFileSync(EMOJI_PATH),
  loadScript: (sc: string) => {
    loaded.push(sc);
    return SCRIPT_FONT[sc] ? google(SCRIPT_FONT[sc]) : null;
  },
};

async function save(text: string, f = 'helv', fonts?: FontFileSource) {
  const d = await PDFLib.PDFDocument.create();
  d.addPage([595.28, 841.89]);
  const src = { id: 's' + Math.random(), name: 's.pdf', bytes: await d.save() };
  const items = [
    {
      src,
      num: 1,
      rot: 0,
      crop: null,
      shapes: [{ t: 'text', a: [40, 700], text, size: 18, c: '#000000', f }],
    },
  ] as unknown as PageItem[];
  return buildPdf(items, null, {}, { measure: await createTextMeasurer(), unicode, fonts });
}

async function fontNames(bytes: Uint8Array): Promise<string[]> {
  const d = await PDFLib.PDFDocument.load(bytes);
  const N = PDFLib.PDFName.of;
  const out: string[] = [];
  for (const [, o] of d.context.enumerateIndirectObjects())
    if (o instanceof PDFLib.PDFDict && o.get(N('Type')) === N('Font') && o.get(N('Subtype')) === N('Type0'))
      out.push(String(o.get(N('BaseFont'))));
  return out;
}

/* the same characters, in any order: a reader gets a reordered vowel sign
   where it is drawn, before its consonant */
const chars = (s: string) => Array.from(s.replace(/\s/g, '')).sort().join('');

describe('Asian scripts', () => {
  it('knows the scripts by code point', () => {
    expect(scriptOf('മ'.codePointAt(0)!)).toBe('Mlym');
    expect(scriptOf('ह'.codePointAt(0)!)).toBe('Deva');
    expect(scriptOf('த'.codePointAt(0)!)).toBe('Taml');
    expect(scriptOf('ก'.codePointAt(0)!)).toBe('Thai');
    expect(scriptOf('中'.codePointAt(0)!)).toBe('Hani');
    expect(scriptOf('か'.codePointAt(0)!)).toBe('Hani');
    expect(scriptOf('한'.codePointAt(0)!)).toBe('Hang');
    expect(scriptOf('A'.codePointAt(0)!)).toBe(null);
    expect(scriptOf('α'.codePointAt(0)!)).toBe(null);
  });

  it('saves Malayalam typed in Helvetica in Noto Sans Malayalam, and it reads back', async () => {
    loaded.length = 0;
    const text = 'Kerala: കേരളം ക്ഷ്മ ശ്രീ സ്ത്രീ';
    const bytes = await save(text);
    expect(loaded).toEqual(['Mlym']);
    expect((await fontNames(bytes)).some((n) => /NotoSansMalayalam/.test(n))).toBe(true);
    const back = (await pageTexts(bytes))[0]!;
    expect(back).toContain('Kerala:');
    expect(chars(back)).toBe(chars(text));
  });

  it('draws each script in its own font, side by side', async () => {
    loaded.length = 0;
    const text = 'മലയാളം हिन्दी தமிழ் ภาษาไทย 中文 한국어 ✓';
    const bytes = await save(text);
    expect(new Set(loaded)).toEqual(new Set(['Mlym', 'Deva', 'Taml', 'Thai', 'Hani', 'Hang']));
    const names = (await fontNames(bytes)).join(' ');
    for (const n of [
      'NotoSansMalayalam',
      'NotoSansDevanagari',
      'NotoSansTamil',
      'NotoSansThai',
      'NotoSansSC',
      'NotoSansKR',
      'DejaVuSans',
    ])
      expect(names).toContain(n);
    expect(chars((await pageTexts(bytes))[0]!)).toBe(chars(text));
  });

  it('a conjunct is one glyph, not its letters side by side', async () => {
    const font = fontkit.create(google('noto-sans-malayalam-r.ttf')) as unknown as {
      layout(t: string, f?: object): { glyphs: { id: number }[] };
    };
    /* ക്ഷ: three code points, one glyph once shaped */
    expect(
      font.layout('ക്ഷ', { mark: false, mkmk: false, abvm: false, blwm: false, dist: false }).glyphs,
    ).toHaveLength(1);
  });

  it('shapes each script on its own, so Latin before Malayalam does not stop its vowel signs moving', async () => {
    const d = await PDFLib.PDFDocument.create();
    d.registerFontkit(fontkit);
    const manjari = await d.embedFont(google('manjari-r.ttf'), EMBED_FILE);
    const runs = textRuns('Kerala: കേരളം, 2024 ok', manjari);
    expect(runs.map((r) => r.text)).toEqual(['Kerala: ', 'കേരളം, 2024 ', 'ok']);
    /* കേ is drawn േ then ക */
    const e = (
      manjari as unknown as {
        embedder: { font: { layout(t: string, f: object): { glyphs: { codePoints: number[] }[] } } };
      }
    ).embedder;
    expect(e.font.layout(runs[1]!.text, EMBED_FILE.features).glyphs[0]!.codePoints).toEqual([0x0d47]);
  });

  it('a text mark in a Malayalam Google Font saves in it', async () => {
    const fonts: FontFileSource = {
      load: async (f) => (f === 'g:manjari' ? { fontkit, bytes: google('manjari-r.ttf') } : null),
    };
    const text = 'മലയാളം കേരളം';
    const bytes = await save(text, 'g:manjari', fonts);
    expect((await fontNames(bytes)).some((n) => /Manjari/.test(n))).toBe(true);
    expect(chars((await pageTexts(bytes))[0]!)).toBe(chars(text));
  });

  it('without a script font the save still completes', async () => {
    const bytes = await save('ខ្មែរ Khmer');
    expect((await pageTexts(bytes))[0]).toContain('Khmer');
  });
});
