import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(app, 'index.html'), 'utf8');
const sw = readFileSync(join(app, 'public', 'sw.js'), 'utf8');

/* Every file the page itself loads: local <script src> and <link href>
   (data: and http(s): URLs are skipped). */
const localRefs = [...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)]
  .map((m) => m[1]!)
  .filter((u) => !/^(?:data:|https?:|\/\/)/.test(u));

/* The list the service worker caches for offline launches. */
const shellMatch = /const SHELL = \[([\s\S]*?)\];/.exec(sw);
const shell = shellMatch ? [...shellMatch[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!) : [];

/* a TrueType font's tables, by tag: where each starts */
function tables(b: Buffer): Record<string, number> {
  const t: Record<string, number> = {};
  for (let i = 0, n = b.readUInt16BE(4); i < n; i++) {
    const at = 12 + i * 16;
    t[b.toString('latin1', at, at + 4)] = b.readUInt32BE(at + 8);
  }
  return t;
}
/* how many of its glyphs have an odd length */
function oddGlyphs(b: Buffer): number {
  const t = tables(b);
  const longLoca = b.readInt16BE(t['head']! + 50) === 1;
  const numGlyphs = b.readUInt16BE(t['maxp']! + 4);
  const at = (i: number) =>
    longLoca ? b.readUInt32BE(t['loca']! + i * 4) : b.readUInt16BE(t['loca']! + i * 2) * 2;
  let odd = 0;
  for (let i = 0; i < numGlyphs; i++) odd += (at(i + 1) - at(i)) % 2;
  return odd;
}

describe('web app shell', () => {
  it('finds the files index.html loads', () => {
    expect(localRefs).toContain('js/core.js');
    expect(localRefs.length).toBeGreaterThan(15);
  });

  it.each(localRefs)('%s exists under public/', (ref) => {
    expect(existsSync(join(app, 'public', ref))).toBe(true);
  });

  it('service worker SHELL lists files that exist', () => {
    expect(shell.length).toBeGreaterThan(0);
    for (const f of shell.filter((u) => u !== './')) {
      expect(existsSync(join(app, 'public', f)), f).toBe(true);
    }
  });

  /* A script the page needs but the worker doesn't cache is missing when the
     installed app opens offline. */
  it.each(localRefs.filter((u) => u.startsWith('js/')))('%s is cached for offline use', (ref) => {
    expect(shell).toContain(ref);
  });
});

/* PDFium draws the zoomed-in parts of heavy pages (js/render-worker.js). The
   render worker loads it the first time a page proves heavy, so it is not in
   the offline cache: without it, pdf.js draws those parts. */
describe('vendored PDFium', () => {
  /* the package's exports map hides dist/: found beside its main entry */
  const dist = dirname(createRequire(join(app, 'package.json')).resolve('@embedpdf/pdfium'));
  it.each([
    ['js/vendor/pdfium/pdfium.esm.js', 'index.browser.js'],
    ['js/vendor/pdfium/pdfium.wasm', 'pdfium.wasm'],
  ])('%s is identical to @embedpdf/pdfium/dist/%s', (file, name) => {
    const ours = readFileSync(join(app, 'public', file));
    expect(ours.equals(readFileSync(join(dist, name)))).toBe(true);
  });
  it('ships its licences', () => {
    const dir = join(app, 'public', 'js', 'vendor', 'pdfium');
    expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toContain('MIT');
    expect(readFileSync(join(dir, 'LICENSE.pdfium'), 'utf8')).toContain('Apache License');
  });
  it('is loaded by the render worker from where it is vendored', () => {
    const worker = readFileSync(join(app, 'public', 'js', 'render-worker.js'), 'utf8');
    expect(worker).toContain("import('./vendor/pdfium/pdfium.esm.js')");
    expect(worker).toContain("fetch('vendor/pdfium/pdfium.wasm')");
  });
});

/* Loaded by core.js the first time a save needs a character the standard PDF
   fonts lack. Both are copies of the versions pinned in packages/engine, where
   the tests use them, so the app saves what the tests check. */
describe('vendored Unicode font support', () => {
  const engine = createRequire(join(app, '../../packages/engine/package.json'));
  it.each([
    ['js/vendor/fontkit.umd.min.js', '@pdf-lib/fontkit/dist/fontkit.umd.min.js'],
    ['assets/fonts/DejaVuSans.ttf', 'dejavu-fonts-ttf/ttf/DejaVuSans.ttf'],
  ])('%s is identical to %s', (file, pkg) => {
    const ours = readFileSync(join(app, 'public', file));
    expect(ours.equals(readFileSync(engine.resolve(pkg)))).toBe(true);
    expect(shell).toContain(file);
  });

  /* Noto Emoji has no npm package. The app's copy is built by
     scripts/fonts/build-noto-emoji.py (fontTools 4.60.1, deterministic) from
     google/fonts' ofl/notoemoji/NotoEmoji[wght].ttf at commit
     23e54b51ddffbc7713c583748e3bd86f62b1fa4a; see assets/fonts/README.md */
  it('assets/fonts/NotoEmoji.ttf is the build of the pinned google/fonts file', () => {
    const sha = createHash('sha256')
      .update(readFileSync(join(app, 'public/assets/fonts/NotoEmoji.ttf')))
      .digest('hex');
    expect(sha).toBe('ac16e452857b827d5d331f90b12cd39fa2b5284d6ec816a5f1618d580dfcf089');
  });

  /* fontkit writes a subset's glyph offsets halved (the short loca format)
     but copies glyphs unpadded, so one odd-length glyph shifts every glyph
     after it and they print blank. Every font the app embeds must have even
     glyph lengths. */
  it.each(['DejaVuSans.ttf', 'NotoEmoji.ttf'])('%s: every glyph has an even length', (name) => {
    const b = readFileSync(join(app, 'public/assets/fonts', name));
    expect(b.readUInt16BE(tables(b)['maxp']! + 4)).toBeGreaterThan(1000);
    expect(oddGlyphs(b)).toBe(0);
  });

  it('ships the font licences', () => {
    expect(readFileSync(join(app, 'public/assets/fonts/DejaVuSans-LICENSE.txt'), 'utf8')).toMatch(
      /Bitstream Vera/,
    );
    expect(readFileSync(join(app, 'public/assets/fonts/NotoEmoji-LICENSE.txt'), 'utf8')).toMatch(
      /SIL Open Font License/,
    );
  });

  /* The Google Fonts for text (js/fonts-list.js): each style the list says a
     family has is there, padded like the fonts above, with its licence. */
  const gdir = join(app, 'public/assets/fonts/google');
  const listSrc = readFileSync(join(app, 'public/js/fonts-list.js'), 'utf8');
  const gfonts = JSON.parse(listSrc.slice(listSrc.indexOf('['), listSrc.lastIndexOf(']') + 1)) as {
    id: string;
    styles: number[];
    group: string;
    script?: string;
  }[];
  it('offers 80 to 90 Google Fonts, each in a group', () => {
    expect(gfonts.length).toBeGreaterThanOrEqual(80);
    expect(gfonts.length).toBeLessThanOrEqual(90);
    expect(gfonts.every((f) => typeof f.group === 'string' && f.group.length > 0)).toBe(true);
  });
  /* the scripts the engine draws with a font of their own (E.scriptOf), each
     with exactly one family to draw it, on screen and in the saved PDF */
  it('has one fallback family for each Asian script', () => {
    const scripts = gfonts.filter((f) => f.script).map((f) => f.script);
    expect(scripts.sort()).toEqual([
      'Beng',
      'Deva',
      'Gujr',
      'Guru',
      'Hang',
      'Hani',
      'Khmr',
      'Knda',
      'Laoo',
      'Mlym',
      'Mymr',
      'Sinh',
      'Taml',
      'Telu',
      'Thai',
    ]);
    expect(gfonts.filter((f) => f.group === 'Malayalam').length).toBeGreaterThanOrEqual(5);
  });
  const gfiles = gfonts.flatMap((f) =>
    ['r', 'b', 'i', 'bi'].filter((_, i) => f.styles[i]).map((k) => f.id + '-' + k + '.ttf'),
  );
  it.each(gfiles)('google/%s: every glyph has an even length', (name) => {
    expect(oddGlyphs(readFileSync(join(gdir, name)))).toBe(0);
  });
  it.each(gfonts.map((f) => f.id))('google/%s ships its licence', (id) => {
    expect(readFileSync(join(gdir, id + '-LICENSE.txt'), 'utf8')).toMatch(
      /SIL Open Font License|Apache License|UBUNTU FONT LICENCE/,
    );
  });

  it('core.js loads them from those paths', () => {
    const core = readFileSync(join(app, 'public/js/core.js'), 'utf8');
    expect(core).toContain("'js/vendor/fontkit.umd.min.js'");
    expect(core).toContain("'assets/fonts/DejaVuSans.ttf'");
    expect(core).toContain("'assets/fonts/NotoEmoji.ttf'");
  });
});
