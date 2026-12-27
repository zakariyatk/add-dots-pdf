/* Viewer smoke test: checks, in the built app and a real browser, the
   behaviour the performance work depends on and could break.

     npm run build && npm run smoke -w @adddots/web

   Pages load lazily (page 1 is drawn before the others are loaded, and each
   takes its real size when it arrives), so it checks sizes and order on a
   document of mixed page sizes, jumping, thumbnails, search, zooming far and
   near pages, opening a second file (the first is closed on the shared pdf.js
   worker), saving, cropping every page before they are all loaded, and that a
   form value the file already held is saved even when saving at once. Exits
   non-zero if any check fails. */

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as PDFLib from 'pdf-lib';
import { PDFArray, PDFDocument, PDFName, StandardFonts, decodePDFRawStream, degrees } from 'pdf-lib';
import { chromium } from 'playwright-core';
import { CORPUS_DIR, ensureCorpus } from './corpus.mjs';
import { digest } from '../../../packages/engine/test/fixtures/marks.fixture.js';
import { makeModulesFixture } from '../../../packages/engine/test/fixtures/modules.fixture.js';
import { makePinsFixture } from '../../../packages/engine/test/fixtures/pins.fixture.js';
import { serve } from './serve.mjs';

const PORT = 4176;
const URL = 'http://localhost:' + PORT + '/';
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''));
};

/* 60 pages in five sizes, some turned by the file itself */
async function mixedPdf() {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  const sizes = [
    [595, 842],
    [2384, 1684],
    [612, 792],
    [595, 842],
    [400, 1200],
  ];
  for (let i = 0; i < 60; i++) {
    const sz = sizes[i % sizes.length];
    const p = d.addPage(sz);
    if (i % 7 === 3) p.setRotation(degrees(90));
    p.drawText('Page ' + (i + 1) + ' engineer', { x: 40, y: sz[1] - 60, size: 24, font: f });
  }
  return d.save();
}

/* two columns of text, the first page drawn column by column, the second
   row by row (left line, then right line), each line in two runs */
async function columnsPdf() {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (const rowMajor of [false, true]) {
    const p = d.addPage([595, 842]);
    const lines = [];
    for (let c = 0; c < 2; c++) for (let i = 0; i < 20; i++) lines.push({ c, i });
    if (rowMajor) lines.sort((a, b) => a.i - b.i || a.c - b.c);
    for (const { c, i } of lines) {
      const x = 50 + c * 270,
        y = 780 - i * 18;
      const head = (c ? 'Right' : 'Left') + ' line ' + (i + 1) + ' of the column text';
      p.drawText(head, { x, y, size: 11, font: f });
      p.drawText('tail' + (i + 1), { x: x + f.widthOfTextAtSize(head + ' ', 11), y, size: 11, font: f });
    }
  }
  return d.save();
}

/* 400 pages, with a filled-in text field on the last one */
async function prefilledPdf() {
  const d = await PDFDocument.create();
  for (let i = 0; i < 400; i++) d.addPage([595, 842]);
  const t = d.getForm().createTextField('last');
  t.setText('Prefilled on page 400');
  t.addToPage(d.getPage(399), { x: 60, y: 700, width: 300, height: 20 });
  return d.save();
}

/* in the page: page 1's detail against pdf.js drawing the same part there,
   as the share of pixels that differ clearly */
async function detailDiff() {
  const it = window.ADDPDF.S.items[0],
    d = it.detail;
  const dpr = d.width / parseFloat(d.style.width);
  const x = parseFloat(d.style.left),
    y = parseFloat(d.style.top);
  /* its pixels first: drawn again meanwhile, the detail is replaced */
  const pa = d.getContext('2d').getImageData(0, 0, d.width, d.height).data;
  const ref = document.createElement('canvas');
  ref.width = d.width;
  ref.height = d.height;
  await it.page.render({
    canvasContext: ref.getContext('2d', { alpha: false }),
    viewport: it.vp,
    transform: [dpr, 0, 0, dpr, -x * dpr, -y * dpr],
  }).promise;
  const pb = ref.getContext('2d').getImageData(0, 0, d.width, d.height).data;
  let off = 0;
  for (let i = 0; i < pa.length; i += 4) {
    if (Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]) > 48)
      off++;
  }
  return { engine: it.detailEngine, percentOff: +((100 * off) / (pa.length / 4)).toFixed(3) };
}

/* in the page: page 1 is drawn at this zoom and its detail covers the screen */
function detailSharp() {
  const it = window.ADDPDF.S.items[0];
  return (
    !document.body.classList.contains('zooming') &&
    !!it.detail &&
    it.detail.isConnected &&
    it.detailKey === it.vp.scale + '/' + it.vp.rotation
  );
}

async function fresh(browser, query = '') {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(URL + query);
  await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
  return { ctx, page, errors };
}
/* waits for the new file's page 1: with a file already open, its page 1 is
   drawn from the start, and the new one takes a moment to replace it */
const open = async (page, path) => {
  await page.evaluate(() => (window.__before = window.ADDPDF.S.items[0] || null));
  await page.setInputFiles('#fileIn', path);
  await page.waitForFunction(
    () => {
      const it = window.ADDPDF.S.items[0];
      return it && it !== window.__before && it.rendered;
    },
    null,
    { timeout: 60000 },
  );
  /* a document opens with Properties in the sidebar (toolprops.js): show
     its Pages, as every check here was written with the thumbnails in view */
  await page.evaluate(() => {
    const b = document.getElementById('sTabPages');
    const pages = document.getElementById('railPages');
    if (b && (document.getElementById('rail').hidden || !pages || pages.hidden)) b.click();
  });
};
/* a document tab's frame, once the browser has it: the tab list has the tab
   as soon as its frame is made, a moment before the frame is known here */
const tabFrame = async (page, last = false) => {
  for (let i = 0; i < 40; i++) {
    const fr = page.frames().filter((f) => /[?&]tab=/.test(f.url()));
    if (fr.length) return last ? fr[fr.length - 1] : fr[0];
    await page.waitForTimeout(250);
  }
  return null;
};
const allLoaded = (page) =>
  page.waitForFunction(() => window.ADDPDF.S.items.every((i) => i.page && !i.estimated), null, {
    timeout: 120000,
  });
/* every page's box matches its real size at the current zoom */
const misSized = (page) =>
  page.evaluate(() => {
    const S = window.ADDPDF.S;
    return S.items
      .map((it, i) => {
        const v = it.page.getViewport({ scale: S.scale, rotation: it.page.rotate + it.rot });
        const off =
          Math.abs(it.box.offsetWidth - Math.floor(v.width)) > 1 ||
          Math.abs(it.box.offsetHeight - Math.floor(v.height)) > 1;
        return off ? i + 1 : 0;
      })
      .filter(Boolean);
  });

await ensureCorpus();
const MIXED = join(CORPUS_DIR, 'smoke-mixed-60p.pdf');
const PREFILLED = join(CORPUS_DIR, 'smoke-prefilled-400p.pdf');
writeFileSync(MIXED, await mixedPdf());
writeFileSync(PREFILLED, await prefilledPdf());
const COLUMNS = join(CORPUS_DIR, 'smoke-columns.pdf');
writeFileSync(COLUMNS, await columnsPdf());
/* the CAD sheets, the first turned a quarter by the file itself (/Rotate) */
const TURNED = join(CORPUS_DIR, 'smoke-cad-turned.pdf');
{
  const d = await PDFDocument.load(readFileSync(join(CORPUS_DIR, 'cad-a1-8sheets.pdf')));
  d.getPage(0).setRotation(degrees(90));
  writeFileSync(TURNED, await d.save());
}

const server = await serve(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist'), PORT);
const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL || undefined });
/* the checks below use the app without an account: sign-in is not required
   in them (js/config.js requireSignIn) unless a test sets it again. The
   sign-in page itself has its own check, with the accounts. */
{
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (opts) => {
    const c = await newContext(opts);
    await c.addInitScript(() => {
      window.ADDDOTS_CONFIG = Object.assign({ requireSignIn: false }, window.ADDDOTS_CONFIG || {});
      /* file after file in one page: each replaces the last, no tabs */
      window.ADDDOTS_NO_TABS = true;
    });
    return c;
  };
}
try {
  /* ---- a document of mixed sizes ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const loaded = await page.evaluate(() => window.ADDPDF.S.items.filter((i) => i.page).length);
    check('page 1 is drawn before every page is loaded', loaded < 60, { loadedAtFirstPaint: loaded });
    await allLoaded(page);
    await page.waitForTimeout(300);
    check(
      'every page takes its real size once loaded',
      (await misSized(page)).length === 0,
      await misSized(page),
    );
    const order = await page.evaluate(() =>
      window.ADDPDF.S.items.every(
        (it, i, a) => i === 0 || it.box.offsetTop >= a[i - 1].box.offsetTop + a[i - 1].box.offsetHeight - 1,
      ),
    );
    check('pages stand in order without overlapping', order);

    await page.evaluate(() => window.ADDPDF.goTo(47));
    await page
      .waitForFunction(() => window.ADDPDF.S.items[46].rendered, null, { timeout: 10000 })
      .catch(() => {});
    check('a jump draws the page jumped to', await page.evaluate(() => window.ADDPDF.S.items[46].rendered));
    await page.waitForTimeout(1500);
    const thumbs = await page.evaluate(
      () => window.ADDPDF.S.items.filter((i) => i.thumbDone && i.thumbCanvas.width > 1).length,
    );
    check('thumbnails are drawn near the visible part of the rail', thumbs > 0, { thumbs });

    await page.click('#btnFind');
    await page.fill('#findIn', 'engineer');
    await page.waitForFunction(() => /match/.test(document.getElementById('hitCount').textContent), null, {
      timeout: 30000,
    });
    check(
      'search reads every page',
      /^60 matches/.test(await page.textContent('#hitCount')),
      await page.textContent('#hitCount'),
    );

    /* zoom in and out on page 30: every page, near or far, at the new zoom, page 30 still on screen */
    await page.evaluate(() => window.ADDPDF.goTo(30));
    await page.waitForFunction(() => window.ADDPDF.S.current === 30, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    for (let i = 0; i < 3; i++) await page.click('#btnIn');
    await page.waitForTimeout(1200);
    for (let i = 0; i < 2; i++) await page.click('#btnOut');
    await page.waitForTimeout(1500);
    check(
      'after zooming, every page is at the new size',
      (await misSized(page)).length === 0,
      await misSized(page),
    );
    const cur = await page.evaluate(() => window.ADDPDF.S.current);
    check('after zooming, the page being read is still on screen', Math.abs(cur - 30) <= 1, { current: cur });
    /* a zoom the moment after a jump, while the stage still glides there:
       it used to stop the glide partway (page 8 for a jump to page 30) */
    await page.evaluate(() => window.ADDPDF.goTo(45));
    await page.click('#btnIn');
    await page.waitForTimeout(1500);
    const landed = await page.evaluate(() => window.ADDPDF.S.current);
    check('a zoom straight after a jump lands on the page jumped to', landed === 45, { current: landed });

    /* ---- a second file: the first is closed on the shared worker ---- */
    const workersBefore = page.workers().length;
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    /* the rail builds only the thumbnails near view, a second file too: its
       thumbnails, not yet sized, all stood at one spot and every one was
       built, tools and all (46,000 elements for 2,000 pages) */
    const built = () => page.evaluate(() => window.ADDPDF.S.items.filter((i) => i.thumbTools).length);
    const hidden = await built();
    /* the search tab covers the rail; back to its pages. On wide layouts
       #tabPages itself is hidden behind the icon-only side rail (which just
       calls .click() on it), so click it the same way rather than assume
       it's the one currently visible. */
    await page.evaluate(() => document.getElementById('tabPages').click());
    await page.waitForTimeout(1000);
    const shown = await built();
    check('a second file builds only the thumbnails near view', hidden <= 60 && shown > 0 && shown <= 60, {
      builtWhileSearchCovers: hidden,
      builtOnceShown: shown,
    });
    check(
      'a second file opens at page 1',
      await page.evaluate(() => document.getElementById('stage').scrollTop < 50),
    );
    await page.evaluate(() => window.ADDPDF.goTo(150));
    await page
      .waitForFunction(() => window.ADDPDF.S.items[149].rendered, null, { timeout: 10000 })
      .catch(() => {});
    check(
      'the second file draws after the first was closed',
      await page.evaluate(() => window.ADDPDF.S.items[149].rendered),
    );
    /* pdf.js's parser, the render worker and the render worker's own parser,
       and the save worker */
    check(
      'no new workers for the second file',
      page.workers().length === workersBefore && workersBefore <= 4,
      {
        before: workersBefore,
        after: page.workers().map((w) => w.url().replace(/^.*\//, '')),
      },
    );
    await page.click('#btnSaveAs');
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.click('#saveGo'),
    ]);
    const saved = await PDFDocument.load(readFileSync(await dl.path()));
    check('saving the second file keeps all 300 pages', saved.getPageCount() === 300, saved.getPageCount());

    /* a word found hundreds of times: the list is written a chunk at a time */
    await page.keyboard.press('Escape');
    await page.click('#btnFind');
    await page.fill('#findIn', 'engineer');
    await page.waitForFunction(() => /matches/.test(document.getElementById('hitCount').textContent), null, {
      timeout: 60000,
    });
    const found = await page.evaluate(() => ({
      matches: window.ADDPDF.S.hits.length,
      rows: document.querySelectorAll('#hitList .hit-item').length,
    }));
    check(
      'hundreds of matches: the list starts with the first 150 rows',
      found.matches > 300 && found.rows === 150,
      found,
    );
    await page.evaluate(() => {
      const r = document.getElementById('railFind');
      r.scrollTop = r.scrollHeight;
    });
    await page.waitForTimeout(300);
    const more = await page.evaluate(() => document.querySelectorAll('#hitList .hit-item').length);
    check('scrolled to its end, the list writes more rows', more > 150, { rows: more });
    await page.focus('#findIn');
    for (let i = 0; i < 320; i++) await page.keyboard.press('Enter');
    const stepped = await page.evaluate(() => {
      const i = window.ADDPDF.S.hitIndex,
        el = document.querySelectorAll('#hitList .hit-item')[i];
      return {
        hitIndex: i,
        active: !!el && el.classList.contains('active'),
        actives: document.querySelectorAll('#hitList .active').length,
      };
    });
    check(
      'stepping past the rows written shows the match stepped to, and only it, as active',
      stepped.hitIndex === 320 && stepped.active && stepped.actives === 1,
      stepped,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- text and search (Stage E) ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await page.waitForFunction(() => window.ADDPDF.S.items[0].tl.children.length > 10, null, {
      timeout: 30000,
    });
    /* a text page stays pdf.js's, in the worker: the same picture as pdf.js here */
    const same = await page.evaluate(async () => {
      const it = window.ADDPDF.S.items[0];
      /* the page's pixels and size as they are now: drawn again meanwhile
         (a relayout), its canvas is swapped and the old one emptied */
      const a = it.canvas,
        vp = it.vp;
      const pa = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
      const b = document.createElement('canvas');
      b.width = a.width;
      b.height = a.height;
      const rs = a.width / Math.floor(vp.width);
      await it.page.render({
        canvasContext: b.getContext('2d', { alpha: false }),
        viewport: vp,
        transform: Math.abs(rs - 1) > 0.01 ? [rs, 0, 0, rs, 0, 0] : null,
      }).promise;
      const pb = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
      let off = 0;
      for (let i = 0; i < pa.length; i += 4) {
        if (Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]) > 48)
          off++;
      }
      return { engine: it.engine, percentOff: +((100 * off) / (pa.length / 4)).toFixed(3) };
    });
    check(
      'a text page is drawn by pdf.js in the worker, the same as pdf.js draws it here',
      same.engine === 'pdfjs' && same.percentOff < 0.5,
      same,
    );
    /* the text of every page is read in the background once the pages are in */
    const indexed = await page
      .waitForFunction(() => window.ADDPDF.S.textCache.size === window.ADDPDF.S.items.length, null, {
        timeout: 60000,
        polling: 100,
      })
      .then(() => true)
      .catch(() => false);
    check('the text of every page is read in the background', indexed, {
      read: await page.evaluate(() => window.ADDPDF.S.textCache.size),
    });
    /* the words are laid out once and follow a zoom: the same elements, in
       the same places on the page, and pdf.js is not asked for the text again */
    const place = () =>
      page.evaluate(() => {
        const it = window.ADDPDF.S.items[0],
          ir = it.inner.getBoundingClientRect();
        return Array.from(it.tl.children)
          .slice(0, 40)
          .map((el) => {
            const r = el.getBoundingClientRect();
            return [(r.left - ir.left) / ir.width, (r.top - ir.top) / ir.height, r.width / ir.width];
          });
      });
    const before = await place();
    await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      window.__first = it.tl.firstChild;
      window.__reads = 0;
      const read = it.page.getTextContent.bind(it.page);
      it.page.getTextContent = (...a) => (window.__reads++, read(...a));
    });
    for (let i = 0; i < 3; i++) await page.click('#btnIn');
    await page.waitForTimeout(2500);
    const after = await place();
    let drift = 0;
    before.forEach((b, i) => b.forEach((v, k) => (drift = Math.max(drift, Math.abs(v - after[i][k])))));
    const kept = await page.evaluate(() => ({
      same: window.ADDPDF.S.items[0].tl.firstChild === window.__first,
      reads: window.__reads,
    }));
    check(
      'after a zoom the words are the same elements, not read or built again',
      kept.same && kept.reads === 0,
      kept,
    );
    check('and they sit where they did on the page (within 0.2% of its size)', drift < 0.002, {
      drift: +drift.toFixed(5),
    });

    await page.click('#btnFind');
    const t0 = Date.now();
    await page.fill('#findIn', 'engineer');
    await page.waitForFunction(() => /match/.test(document.getElementById('hitCount').textContent), null, {
      timeout: 30000,
    });
    const took = Date.now() - t0;
    check('with the text read, a search of 300 pages answers within a second', took < 1000, { ms: took });

    /* every match is listed: a limit of 400 used to leave each later page
       with only its first */
    await page.evaluate(() => window.ADDPDF.goTo(300));
    await page
      .waitForFunction(() => window.ADDPDF.S.items[299].tl.querySelectorAll('mark.hitw').length > 0, null, {
        timeout: 15000,
      })
      .catch(() => {});
    const last = await page.evaluate(() => {
      const S = window.ADDPDF.S,
        it = S.items[299];
      const marks = Array.from(it.tl.querySelectorAll('mark.hitw'));
      return {
        listed: S.hits.filter((h) => h.page === 300).length,
        marked: marks.length,
        wordOnly: marks.every(
          (m) =>
            m.textContent.toLowerCase() === 'engineer' &&
            m.getBoundingClientRect().width < m.parentNode.getBoundingClientRect().width + 0.5,
        ),
      };
    });
    check(
      'page 300 lists every match it has, and each is marked on the word alone',
      last.listed > 1 && last.listed === last.marked && last.wordOnly,
      last,
    );

    /* stepping through: each match stepped to is on screen, across pages too */
    await page.evaluate(() => window.ADDPDF.goTo(1));
    await page.waitForTimeout(800);
    await page.focus('#findIn');
    /* each step waits for its match to show: the first may need its page
       drawn again, having been far from the screen */
    const seen = [];
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press('Enter');
      const shown = await page
        .waitForFunction(
          () => {
            const m = document.querySelector('mark.hitw.now');
            if (!m) return false;
            const a = m.getBoundingClientRect(),
              s = document.getElementById('stage').getBoundingClientRect();
            return a.top >= s.top && a.bottom <= s.bottom;
          },
          null,
          { timeout: 5000, polling: 50 },
        )
        .then(() => true)
        .catch(() => false);
      seen.push(
        (shown ? '' : 'not shown:') +
          (await page.evaluate(() => window.ADDPDF.S.hits[window.ADDPDF.S.hitIndex].page)),
      );
    }
    check(
      'stepping through matches shows each on screen, on to the next page',
      seen.every((x) => /^\d+$/.test(x)) && new Set(seen).size > 1,
      seen,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- errors are kept in this browser, for a report (js/health.js) ---- */
  {
    const { ctx, page } = await fresh(browser);
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('smoke boom in C:/jobs/secret-plan.pdf');
      }, 0);
      Promise.reject(new Error('smoke promise left rejected'));
    });
    await page.waitForTimeout(300);
    const kept = await page.evaluate(() => window.ADDPDF_HEALTH.errors().map((e) => e.where + ': ' + e.msg));
    check(
      'an uncaught error and a rejected promise are kept, file names hidden',
      kept.some((m) => /page: .*smoke boom in C:\/jobs\/<file>\.pdf/.test(m)) &&
        kept.some((m) => /page \(promise\): smoke promise left rejected/.test(m)) &&
        !kept.join().includes('secret-plan'),
      kept,
    );
    /* still there after a reload, and copied for a report from the home screen */
    await page.reload();
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await page.click('#diagCopy');
    await page.waitForTimeout(200);
    const report = await page.evaluate(() => window.ADDPDF.lastDiagnostics || '');
    const note = await page.textContent('#diagNote');
    check(
      '"Copy diagnostics" gives the browser, the memory and the errors kept, after a reload too',
      /Browser: /.test(report) &&
        /Errors \(\d+/.test(report) &&
        report.includes('smoke boom') &&
        !report.includes('secret-plan') &&
        /2 errors recorded/.test(note),
      { note, lines: report.split('\n').length },
    );
    await ctx.close();
  }

  /* ---- unsaved work comes back after the tab closes (crash recovery) ---- */
  {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
      acceptDownloads: true,
    });
    const errors = [];
    const first = await ctx.newPage();
    first.on('pageerror', (e) => errors.push(e.message));
    await first.goto(URL);
    await first.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await open(first, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await first.evaluate(async () => {
      const S = window.ADDPDF.S;
      S.items[1].shapes.push({ t: 'rect', a: [60, 60], b: [200, 140], c: '#E2483D', w: 2, id: 'rec1' });
      S.items[2].rot = 90;
      await window.ADDPDF.recoverNow();
    });
    /* the tab goes, unsaved */
    await first.close({ runBeforeUnload: false });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await page
      .waitForFunction(() => !document.getElementById('hRecover').hidden, null, { timeout: 5000 })
      .catch(() => {});
    const offered = await page.evaluate(() => ({
      shown: !document.getElementById('hRecover').hidden,
      rows: document.querySelectorAll('#recoverList .rrow').length,
      text: document.getElementById('recoverList').textContent,
    }));
    check(
      'after the tab closes with unsaved work, the next start offers it back',
      offered.shown && offered.rows === 1 && /300 pages · 1 mark/.test(offered.text),
      offered,
    );
    await page.click('#recoverList .rrow .btn.primary');
    await page.waitForFunction(
      () => window.ADDPDF.S.items.length === 300 && window.ADDPDF.S.items[0].rendered,
      null,
      {
        timeout: 60000,
      },
    );
    const back = await page.evaluate(() => {
      const S = window.ADDPDF.S;
      return {
        pages: S.items.length,
        marks: S.items[1].shapes.length,
        mark: S.items[1].shapes[0]?.id,
        rot: S.items[2].rot,
      };
    });
    check(
      'Restore brings back every page, the mark and the turn',
      back.pages === 300 && back.marks === 1 && back.mark === 'rec1' && back.rot === 90,
      back,
    );
    /* saved: nothing is kept any more */
    await page.evaluate(() => window.ADDPDF.recoverNow());
    await page.click('#btnSaveAs');
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.click('#saveGo'),
    ]);
    await dl.delete();
    /* the copy is let go of in the background after the save: wait for it
       (a fixed half second was too little on a slower computer) */
    const counted = () =>
      page.evaluate(
        () =>
          new Promise((res) => {
            const r = indexedDB.open('adddots-pdf');
            r.onsuccess = () => {
              const tx = r.result.transaction(['recovery', 'recoverySrc'], 'readonly');
              const a = tx.objectStore('recovery').count(),
                b = tx.objectStore('recoverySrc').count();
              tx.oncomplete = () => {
                r.result.close();
                res({ records: a.result, files: b.result });
              };
            };
          }),
      );
    let left = await counted();
    for (let i = 0; i < 40 && (left.records || left.files); i++) {
      await page.waitForTimeout(250);
      left = await counted();
    }
    check('once saved, no unsaved work is kept', left.records === 0 && left.files === 0, left);
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- a device short of memory keeps fewer pages drawn (low-memory mode) ---- */
  {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    /* a 2 GB phone, as the browser reports it */
    await ctx.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 2 }),
    );
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    /* read down through thirty pages, a step at a time */
    const readDown = async (page) => {
      await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
      /* every page at its size first: until then the reader is held on page 1 */
      await page.waitForFunction(() => window.ADDPDF.S.items.every((i) => i.page && !i.estimated), null, {
        timeout: 60000,
      });
      for (let i = 0; i < 30; i++) {
        await page.mouse.move(700, 450);
        await page.mouse.wheel(0, 700);
        /* each screen read: its pages drawn */
        await page.waitForFunction(
          () => {
            const stage = document.getElementById('stage');
            const top = stage.scrollTop,
              bot = top + stage.clientHeight;
            return window.ADDPDF.S.items.every(
              (it) =>
                it.rendered ||
                !it.box ||
                !it.box.isConnected ||
                it.box.offsetTop > bot ||
                it.box.offsetTop + it.box.offsetHeight < top,
            );
          },
          null,
          { timeout: 20000, polling: 50 },
        );
      }
      await page.waitForTimeout(500);
    };
    const held = (page) =>
      page.evaluate(() => {
        const stage = document.getElementById('stage');
        const top = stage.scrollTop,
          bot = top + stage.clientHeight;
        const gaps = window.ADDPDF.S.items
          .filter((it) => it.rendered && it.box && it.box.isConnected)
          .map((it) => {
            const y = it.box.offsetTop,
              h = it.box.offsetHeight;
            return y + h < top ? top - (y + h) : y > bot ? y - bot : 0;
          });
        return { low: window.ADDPDF.lowMemory, drawn: gaps.length, far: Math.max(0, ...gaps), top };
      });
    await readDown(page);
    const low = await held(page);
    /* the same reading on this machine as it is */
    const usual = await fresh(browser);
    await readDown(usual.page);
    const normal = await held(usual.page);
    await usual.ctx.close();
    check(
      'a 2 GB device is in low-memory mode and keeps pages drawn only two screens out',
      low.low === true && low.drawn > 0 && low.far <= 1800 && (normal.low || normal.far > 1800),
      { low, normal },
    );
    const freed = await page.evaluate(() => window.ADDPDF.memoryPressure(true));
    const after = await held(page);
    check(
      'memory running short: every page off screen gives its picture back',
      freed && freed.pages > 0 && after.far === 0 && after.drawn > 0,
      { freed, after },
    );
    await page.evaluate(() => window.ADDPDF.memoryPressure(false));
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- accessibility: axe finds nothing, and the keyboard gets around ---- */
  {
    const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
    const { ctx, page, errors } = await fresh(browser);
    /* WCAG 2.1 A and AA, and axe's best practices. The words of the PDF
       itself (the text layer) are the document's, not the app's. */
    const audit = async () => {
      /* run, not added as a script tag: the page's content security policy
         (ADDDOTS_CSP=1) rightly refuses an inline script */
      if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(AXE + '\n;0');
      return page.evaluate(async () => {
        const r = await window.axe.run(
          { exclude: [['#stage .textLayer']] },
          { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] },
        );
        return r.violations.map(
          (v) =>
            v.id +
            ': ' +
            v.nodes
              .map((n) => n.target.join(' '))
              .slice(0, 3)
              .join(', '),
        );
      });
    };
    const found = {};
    found.home = await audit();
    const homeInert = await page.evaluate(() => document.getElementById('stage').inert);
    await open(page, MIXED);
    found.document = await audit();
    const title = await page.textContent('#docTitle');
    /* Save as… from the keyboard: focus goes into the popover, Escape brings it back */
    await page.focus('#btnSaveAs');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('savePop').hidden);
    found.save = await audit();
    const inSave = await page.evaluate(() => document.activeElement.id);
    await page.keyboard.press('Escape');
    const backSave = await page.evaluate(() => document.activeElement.id);
    await page.click('#ribEdit');
    await page.focus('#btnAdd');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('addPop').hidden);
    const inAdd = await page.evaluate(() => document.activeElement.id);
    await page.keyboard.press('Escape');
    const backAdd = await page.evaluate(() => document.activeElement.id);
    await page.click('#btnUi');
    found.darkInterface = await audit();
    const all = Object.values(found).flat();
    check(
      'axe finds no accessibility problem: home, document, Save, dark interface',
      all.length === 0,
      found,
    );
    check(
      'the app under the home screen is out of reach until it closes, and the document has a heading',
      homeInert === true && /smoke-mixed-60p\.pdf, 60 pages/.test(title),
      { homeInert, title },
    );
    check(
      'a popover opened from the keyboard takes the focus, and Escape gives it back',
      inSave === 'saveName' && backSave === 'btnSaveAs' && inAdd === 'addPdf' && backAdd === 'btnAdd',
      { inSave, backSave, inAdd, backAdd },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the phone app's page half (js/mobile.js), with the native side faked ---- */
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'allow' });
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 4; i++) pdf.addPage([595, 842]);
    const b64 = Buffer.from(await pdf.save()).toString('base64');
    /* what Capacitor's bridge would give the page: the app's plugin, which
       hands over the PDF the app was opened with and takes what Save writes */
    await ctx.addInitScript((data) => {
      window.__saved = [];
      window.Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          AddDots: {
            launchFile: () => Promise.resolve({ name: 'from-files.pdf', data }),
            addListener: (ev, fn) => (window.__openFile = fn),
            saveFile: (o) => (
              window.__saved.push({ name: o.name, type: o.type, bytes: atob(o.data).length }),
              Promise.resolve(window.__cancel ? { cancelled: true } : { name: o.name })
            ),
          },
        },
      };
    }, b64);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    const opened = await page
      .waitForFunction(
        () => {
          const a = window.ADDPDF;
          const it = a && a.S && a.S.items[0];
          return (
            it && it.rendered && a.S.sources[0] && { pages: a.S.items.length, name: a.S.sources[0].name }
          );
        },
        null,
        { timeout: 30000 },
      )
      .then((h) => h.jsonValue())
      .catch(() => null);
    check(
      'phone app: the PDF it was opened with opens',
      !!opened && opened.pages === 4 && opened.name === 'from-files.pdf',
      opened,
    );
    const sw = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
    check('phone app: no service worker', sw === 0, sw);
    /* Save, cancelled in the picker: still unsaved, popover still open */
    await page.evaluate(() => {
      window.__cancel = true;
      window.ADDPDF.S.items[0].shapes.push({
        t: 'rect',
        a: [60, 60],
        b: [200, 140],
        c: '#E2483D',
        w: 2,
        id: 'm1',
      });
    });
    await page.click('#btnSaveAs');
    await page.click('#saveGo');
    await page.waitForFunction(() => window.__saved.length === 1);
    await page.waitForTimeout(300);
    const cancelled = await page.evaluate(() => ({
      open: !document.getElementById('savePop').hidden,
      saved: window.__saved[0],
    }));
    check(
      'phone app: Save sends the PDF to the picker; cancelled, the Save popover stays open',
      cancelled.open && cancelled.saved.type === 'application/pdf' && cancelled.saved.bytes > 1000,
      cancelled,
    );
    await page.evaluate(() => (window.__cancel = false));
    await page.click('#saveGo');
    await page.waitForFunction(() => window.__saved.length === 2);
    await page.waitForTimeout(300);
    const done = await page.evaluate(() => ({
      closed: document.getElementById('savePop').hidden,
      toast: document.getElementById('toast').textContent,
    }));
    check(
      'phone app: saved, the popover closes and says where',
      done.closed && /Saved/.test(done.toast),
      done,
    );

    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- no Sign in and no Share anywhere (both come back later) ---- */
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await page.waitForTimeout(500);
    const none = await page.evaluate(() => ({
      account: ['authDlg', 'grpAccount', 'btnAccount', 'hAccount', 'hAcctTop'].filter((id) =>
        document.getElementById(id),
      ),
      share: ['btnShare', 'grpShare', 'shareModal'].filter((id) => document.getElementById(id)),
      lib: !!window.supabase,
    }));
    check(
      'no Sign in or Share in the app, and the account library is not loaded',
      !none.account.length && !none.share.length && !none.lib,
      none,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- where pdf.js's own worker cannot start inside the render worker
     (WebView2 in the Windows app), its code runs in the render worker's
     thread and pages are still drawn there ---- */
  {
    const { ctx, page, errors } = await fresh(browser, '?rwfake=1');
    await open(page, MIXED);
    const got = await page
      .waitForFunction(
        () => {
          const a = window.ADDPDF;
          return a.renderWorker() !== 'wait' && a.S.items[0].rendered
            ? {
                state: a.renderWorker(),
                mode: a.renderWorkerMode(),
                drawn: a.S.items.filter((i) => i.rendered).length,
              }
            : null;
        },
        null,
        { timeout: 30000 },
      )
      .then((h) => h.jsonValue())
      .catch(() => null);
    check(
      'render worker in same-thread mode: it starts and draws the pages',
      !!got && got.state === 'on' && got.mode === 'same-thread' && got.drawn > 0,
      got,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- saving in the worker writes the same file the page would ---- */
  {
    /* every module's marks (annotate, draw, leader, docops, insert,
       signature) and photo pins with their pages, as the engine's golden
       tests save them */
    const plain = (items) =>
      items.map((it) => ({
        ...it,
        src: {
          id: 'fx' + it.src.id,
          name: 'fixture.pdf',
          bytes: Buffer.from(it.src.bytes).toString('base64'),
        },
      }));
    const modules = plain(await makeModulesFixture(PDFLib));
    const pins = await makePinsFixture(PDFLib);
    const job = { modules, pins: plain(pins.items), locs: pins.locs };
    const saved = {};
    for (const mode of ['page', 'worker']) {
      const { ctx, page, errors } = await fresh(browser, mode === 'page' ? '?saveworker=0' : '');
      saved[mode] = await page.evaluate(async (job) => {
        const X = window.ADDPDF,
          S = X.S;
        const bin = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
        const srcs = {};
        const items = (list) =>
          list.map((it) => ({
            ...it,
            src:
              srcs[it.src.id] ||
              (srcs[it.src.id] = { id: it.src.id, name: it.src.name, bytes: bin(it.src.bytes) }),
          }));
        const b64 = (u8) => {
          let s = '';
          for (let i = 0; i < u8.length; i += 0x8000)
            s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
          return btoa(s);
        };
        S.baseName = 'fixture';
        S.locs = job.locs;
        const a = await X.buildPdf(items(job.modules), null, {});
        const by = X.savedBy;
        const b = await X.buildPdf(items(job.pins), null, { photos: true }, 'blob');
        return { by, modules: b64(a), pins: b64(new Uint8Array(await b.arrayBuffer())) };
      }, job);
      saved[mode].errors = errors;
      await ctx.close();
    }
    check('with the worker off, the page saves', saved.page.by === 'page', saved.page.by);
    check('the save worker builds the file', saved.worker.by === 'worker', saved.worker.by);
    const pages = async (b64) => digest(PDFLib, Buffer.from(b64, 'base64'));
    const [mp, mw, pp, pw] = await Promise.all([
      pages(saved.page.modules),
      pages(saved.worker.modules),
      pages(saved.page.pins),
      pages(saved.worker.pins),
    ]);
    check(
      "the worker's file draws every module's marks as the page's does",
      mp.length > 0 && JSON.stringify(mp) === JSON.stringify(mw),
      { pages: [mp.length, mw.length] },
    );
    check(
      "the worker's file has the same photo pins and photo pages",
      pp.length > 2 && JSON.stringify(pp) === JSON.stringify(pw),
      { pages: [pp.length, pw.length] },
    );
    check('no errors on the page', !saved.page.errors.length && !saved.worker.errors.length, [
      ...saved.page.errors,
      ...saved.worker.errors,
    ]);
  }

  /* ---- Save writes the marks onto the original (an incremental update) ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    const ORIG = join(CORPUS_DIR, 'medium-report-300p.pdf');
    const orig = readFileSync(ORIG);
    await open(page, ORIG);
    await allLoaded(page);
    await page.evaluate(() =>
      window.ADDPDF.S.items[1].shapes.push({ t: 'rect', a: [60, 60], b: [260, 160], c: '#E2483D', w: 3 }),
    );
    /* marks are fixed into the page unless the Save dialog's box is off */
    await page.evaluate(() => {
      document.getElementById('saveFlat').checked = false;
    });
    const save = async () => {
      await page.click('#btnSaveAs');
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        page.click('#saveGo'),
      ]);
      return readFileSync(await dl.path());
    };
    const a = await save();
    const appended = await page.evaluate(() => window.ADDPDF.appended);
    check(
      'Save writes the marks onto the original: its bytes as they were, then an update',
      appended === true && a.length > orig.length && Buffer.compare(a.subarray(0, orig.length), orig) === 0,
      { appended, updateBytes: a.length - orig.length },
    );
    const was = await PDFDocument.load(orig);
    const now = await PDFDocument.load(a);
    const contents = (d) => {
      const c = d.getPage(1).node.Contents();
      return c instanceof PDFArray ? c.size() : 1;
    };
    const annots = (d) =>
      (d.getPage(1).node.Annots()?.asArray() || []).map((r) =>
        String(d.context.lookup(r).get(PDFName.of('Subtype'))),
      );
    check(
      'the updated file has every page, and the box on page 2 as an editable comment',
      now.getPageCount() === 300 && contents(now) === contents(was) && annots(now).join() === '/Square',
      { pages: now.getPageCount(), annots: annots(now), contents: [contents(was), contents(now)] },
    );
    /* with "Flatten markups" on, the box is painted into the page */
    await page.click('#btnSaveAs');
    await page.check('#saveFlat');
    const [dlFlat] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.click('#saveGo'),
    ]);
    const flat = await PDFDocument.load(readFileSync(await dlFlat.path()));
    check(
      'with "Flatten markups" on, the box is painted into the page, not a comment',
      contents(flat) > contents(was) && !annots(flat).length,
      {
        annots: annots(flat),
        contents: contents(flat),
      },
    );
    await page.click('#btnSaveAs');
    await page.uncheck('#saveFlat');
    await page.click('#saveCancel');
    /* and the app opens it again */
    const AGAIN = join(CORPUS_DIR, 'smoke-appended.pdf');
    writeFileSync(AGAIN, a);
    await open(page, AGAIN);
    check(
      'the updated file opens and draws in the app',
      await page.evaluate(() => window.ADDPDF.S.items.length === 300 && window.ADDPDF.S.items[0].rendered),
    );
    /* pages moved: the file is rebuilt, as before */
    await page.evaluate(() => window.ADDPDF.moveItem(0, 1));
    const b = await save();
    const rebuilt = await page.evaluate(() => window.ADDPDF.appended);
    check(
      'with pages moved, Save rebuilds the file',
      rebuilt === false && (await PDFDocument.load(b)).getPageCount() === 300,
      {
        appended: rebuilt,
      },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- selecting text: across lines, over gaps, down one column ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    await page.waitForFunction(
      () =>
        window.ADDPDF.S.items.length === 2 &&
        window.ADDPDF.S.items.every((it) => it.tl && it.tl.children.length > 40),
      null,
      { timeout: 30000 },
    );
    for (let i = 0; i < 3; i++) await page.click('#btnOut');
    await page.waitForTimeout(1500);
    const lines = (a, b) =>
      Array.from(
        { length: b - a + 1 },
        (_, k) => 'Left line ' + (a + k) + ' of the column text tail' + (a + k),
      ).join('\n');
    for (const n of [0, 1]) {
      const kind = n ? 'drawn row by row' : 'drawn column by column';
      /* scrolled until the page's first line stays put near the top */
      for (let k = 0; k < 3; k++) {
        await page.evaluate((n) => {
          const it = window.ADDPDF.S.items[n],
            st = document.getElementById('stage');
          const sp = Array.from(it.tl.children).find((s) => s.textContent.startsWith('Left line 1 '));
          st.scrollTop += sp.getBoundingClientRect().top - st.getBoundingClientRect().top - 60;
        }, n);
        await page.waitForTimeout(300);
      }
      const at = await page.evaluate((n) => {
        const out = {};
        for (const s of window.ADDPDF.S.items[n].tl.querySelectorAll('span')) {
          const r = s.getBoundingClientRect();
          /* both columns have a "tail6": the left one comes first */
          if (!(s.textContent in out)) out[s.textContent] = { x: r.left, y: r.top, w: r.width, h: r.height };
        }
        return out;
      }, n);
      const from = at['Left line 2 of the column text'],
        to = at['tail6'],
        l6 = at['Left line 6 of the column text'],
        l7 = at['Left line 7 of the column text'];
      const drag = async (x2, y2) => {
        await page.evaluate(() => getSelection().removeAllRanges());
        await page.mouse.move(from.x + 1, from.y + from.h / 2);
        await page.mouse.down();
        for (let k = 1; k <= 10; k++)
          await page.mouse.move(
            from.x + 1 + ((x2 - from.x - 1) * k) / 10,
            from.y + from.h / 2 + ((y2 - from.y - from.h / 2) * k) / 10,
          );
        await page.mouse.up();
        return page.evaluate(() => {
          let copied = null;
          const grab = (e) => (copied = e.clipboardData.getData('text/plain'));
          document.addEventListener('copy', grab);
          document.execCommand('copy');
          document.removeEventListener('copy', grab);
          return copied;
        });
      };
      const whole = await drag(to.x + to.w - 1, to.y + to.h / 2);
      check(
        'copied text keeps its spaces and line breaks, one column (' + kind + ')',
        whole === lines(2, 6),
        whole,
      );
      /* off the words, the selection ends where the drag last crossed one
         (which, on a diagonal drag, depends on the browser): it must not
         jump back to the page's first word, nor on into the other column */
      const held = (t) =>
        typeof t === 'string' &&
        t.startsWith(lines(2, 4) + '\n') &&
        !t.includes('Right') &&
        !t.includes('line 1 ') &&
        !t.includes('line 7 ');
      const gap = await drag(l6.x + l6.w / 2, (l6.y + l6.h + l7.y) / 2);
      check('a drag ending between two lines keeps its selection (' + kind + ')', held(gap), gap);
      const gutter = await drag(to.x + to.w + 40, to.y + to.h / 2);
      check('a drag ending in the gutter keeps its selection (' + kind + ')', held(gutter), gutter);
    }
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- a jump made before the pages have loaded lands on its page ---- */
  for (const how of ['goTo', 'the page number box']) {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const loaded = await page.evaluate(() => window.ADDPDF.S.items.filter((i) => i.page).length);
    if (how === 'goTo') await page.evaluate(() => window.ADDPDF.goTo(55));
    else {
      await page.fill('#pageIn', '55');
      await page.press('#pageIn', 'Enter');
    }
    await allLoaded(page);
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => {
      const st = document.getElementById('stage'),
        it = window.ADDPDF.S.items[54];
      const top = it.box.offsetTop - st.scrollTop;
      return {
        current: window.ADDPDF.S.current,
        onScreen: top < st.clientHeight && top + it.box.offsetHeight > 0,
        top,
      };
    });
    check(
      'a jump by ' + how + ' made while pages load lands on page 55 (mixed sizes)',
      r.current === 55 && r.onScreen,
      {
        ...r,
        loadedWhenJumped: loaded,
      },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- pages far from the screen leave the document, and come back whole ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await allLoaded(page);
    await page.waitForTimeout(800);
    /* draw a box on page 1 with the mouse */
    await page.evaluate(() => window.ADDPDF.setTool('rect'));
    const r = await page.evaluate(() => {
      const b = window.ADDPDF.S.items[0].box.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width };
    });
    await page.mouse.move(r.x + 80, r.y + 120);
    await page.mouse.down();
    await page.mouse.move(r.x + 260, r.y + 260, { steps: 6 });
    await page.mouse.up();
    await page.evaluate(() => window.ADDPDF.setTool('select'));
    const marks = await page.evaluate(() => window.ADDPDF.S.items[0].shapes.length);
    check('a box drawn with the mouse lands on page 1', marks === 1, { marks });
    const nodes = await page.evaluate(
      () => document.getElementById('stage').getElementsByTagName('*').length,
    );
    check('only the pages near the screen are in the document', nodes < 1500, { stageNodes: nodes });
    /* far away and back */
    await page.evaluate(() => window.ADDPDF.goTo(200));
    await page.waitForTimeout(1500);
    const away = await page.evaluate(() => window.ADDPDF.S.items[0].mounted);
    check('page 1 leaves the document when far away', away === false);
    await page.evaluate(() => window.ADDPDF.goTo(1));
    await page
      .waitForFunction(() => window.ADDPDF.S.items[0].rendered, null, { timeout: 10000 })
      .catch(() => {});
    await page.waitForTimeout(800);
    const back = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      const spans = Array.from(it.tl.children);
      return {
        mounted: it.mounted,
        drawn: it.rendered,
        marksShown: it.anno.querySelectorAll('rect, path, polygon, line').length,
        spans: spans.length,
        fitted: spans.filter((sp) => /scaleX/.test(sp.style.transform)).length,
      };
    });
    check(
      'back on screen, page 1 is whole: drawn, its box shown',
      back.mounted && back.drawn && back.marksShown > 0,
      back,
    );
    check('its words are fitted for selecting', back.spans > 0 && back.fitted > back.spans * 0.8, back);

    /* turn, remove, undo: sizes and order hold */
    await page.evaluate(() => window.ADDPDF.rotateItem(2, 90));
    await page.waitForTimeout(600);
    await page.evaluate(() => window.ADDPDF.removeItem(4));
    await page.waitForTimeout(600);
    check(
      'after turning and removing, every page is at its size',
      (await misSized(page)).length === 0,
      await misSized(page),
    );
    await page.click('#btnUndo');
    await page.waitForTimeout(800);
    await page.click('#btnUndo');
    await page.waitForTimeout(800);
    const n = await page.evaluate(() => window.ADDPDF.S.items.length);
    check('undo brings the page back', n === 300, { pages: n });
    check('after undo, every page is at its size', (await misSized(page)).length === 0, await misSized(page));
    const order = await page.evaluate(() =>
      window.ADDPDF.S.items.every(
        (it, i, a) => i === 0 || it.box.offsetTop >= a[i - 1].box.offsetTop + a[i - 1].box.offsetHeight - 1,
      ),
    );
    check('and in order', order);

    /* the organizer shows the pages */
    await page.evaluate(() => window.ADDPDF.organize.open());
    await page.waitForTimeout(500);
    const cells = await page.evaluate(() => document.getElementById('orgGrid').children.length);
    check('the organizer opens with every page', cells === 300, { cells });
    /* its pictures arrive by themselves, not only those the rail had drawn */
    const drawn = () => page.evaluate(() => document.querySelectorAll('#orgGrid canvas').length);
    await page
      .waitForFunction(() => document.querySelectorAll('#orgGrid canvas').length >= 20, null, {
        timeout: 30000,
      })
      .catch(() => {});
    check('the organizer draws its pages', (await drawn()) >= 20, { drawn: await drawn() });
    /* and far along, where the rail has drawn nothing */
    await page.evaluate(() => {
      document.getElementById('orgGrid').scrollTop = 1e6;
    });
    const last = '#orgGrid figure:last-child canvas';
    await page.waitForSelector(last, { timeout: 30000 }).catch(() => {});
    check('and the last ones too', (await page.$(last)) !== null);
    await page.evaluate(() => window.ADDPDF.organize.close());

    /* the quick bar's last button follows the last tool used, and goes home */
    await page.evaluate(() => window.ADDPDF.setTool('crop'));
    await page
      .waitForFunction(() => document.getElementById('qLast').dataset.toolBtn === 'crop', null, {
        timeout: 2000,
      })
      .catch(() => {});
    check(
      'the last quick button is the last tool used',
      (await page.$eval('#qLast', (b) => b.dataset.toolBtn)) === 'crop',
    );
    await page.evaluate(() => window.ADDPDF.setTool('select'));
    /* the box in the strip finds tools */
    await page.fill('#abFind', 'rotate');
    check(
      'the find box lists tools',
      await page.$$eval('.abfindpop .ablbl', (l) => l.some((e) => /rotate/i.test(e.textContent))),
    );
    await page.fill('#abFind', '');

    /* a press on the words near the edge does not run away down the document */
    await page.evaluate(() => window.ADDPDF.goTo(2));
    await page.waitForTimeout(900);
    const sb = await (await page.$('#stage')).boundingBox();
    const topAt = () => page.evaluate(() => document.getElementById('stage').scrollTop);
    await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height - 120);
    const onWords = await page.evaluate(
      ([x, y]) => !!document.elementFromPoint(x, y).closest('.textLayer'),
      [sb.x + sb.width / 2, sb.y + sb.height - 120],
    );
    const top0 = await topAt();
    await page.mouse.down();
    await page.mouse.move(sb.x + sb.width / 2 + 4, sb.y + sb.height - 3, { steps: 3 });
    await page.waitForTimeout(700);
    const top1 = await topAt();
    await page.mouse.up();
    check('a slipped click near the edge leaves the view alone', onWords && top1 === top0, {
      onWords,
      top0,
      top1,
    });

    /* a pan begun as a zoom settles stays on its page */
    await page.evaluate(() => window.ADDPDF.goTo(40));
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.ADDPDF.setTool('pan'));
    const cx = sb.x + sb.width / 2;
    await page.mouse.move(cx, sb.y + 400);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(30);
    await page.mouse.wheel(0, -120);
    await page.keyboard.up('Control');
    await page.waitForTimeout(40);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(cx, sb.y + 400 - i * 10);
      await page.waitForTimeout(70);
    }
    await page.mouse.up();
    const panned = await page.evaluate(() => window.ADDPDF.S.current);
    await page.evaluate(() => window.ADDPDF.setTool('select'));
    check('a pan straight after a zoom stays on its page', Math.abs(panned - 40) <= 1, { panned });
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- operations on every page, before they are all loaded ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'large-text-2000p.pdf'));
    const loaded = await page.evaluate(() => window.ADDPDF.S.items.filter((i) => i.page).length);
    await page.evaluate(() => window.ADDPDF.setTool('crop'));
    const box = await page.evaluate(() => {
      const r = window.ADDPDF.S.items[0].box.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });
    await page.keyboard.down('Shift');
    await page.mouse.move(box.x + 40, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + box.w - 40, box.y + box.h / 2, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page
      .waitForFunction(() => window.ADDPDF.S.items[1999].crop, null, { timeout: 60000 })
      .catch(() => {});
    const cropped = await page.evaluate(() => window.ADDPDF.S.items.filter((i) => i.crop).length);
    check('cropping every page reaches pages not loaded yet', cropped === 2000, {
      loadedWhenCropped: loaded,
      cropped,
    });

    await open(page, PREFILLED);
    await page.click('#btnSaveAs');
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.click('#saveGo'),
    ]);
    const out = await PDFDocument.load(readFileSync(await dl.path()));
    const last = out.getPage(399);
    const c = last.node.Contents();
    const refs = c instanceof PDFArray ? c.asArray() : [c];
    const text = refs
      .map((r) => Buffer.from(decodePDFRawStream(out.context.lookup(r)).decode()).toString('latin1'))
      .join('');
    const want = Buffer.from('Prefilled on page 400').toString('hex').toUpperCase();
    check('a value the file already held is saved, even saving at once', text.includes(want));
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- a heavy drawing is drawn off the main thread, and looks the same ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await page
      .waitForFunction(() => window.ADDPDF.renderWorker() === 'on', null, { timeout: 10000 })
      .catch(() => {});
    check('the render worker starts', (await page.evaluate(() => window.ADDPDF.renderWorker())) === 'on');
    await page.evaluate(() => {
      window.__long = [];
      new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(e.duration))).observe({
        type: 'longtask',
      });
    });
    /* 8 A1 sheets of 40,000 lines each: over a second a sheet to draw */
    await open(page, join(CORPUS_DIR, 'cad-a1-8sheets.pdf'));
    await page.evaluate(() => window.ADDPDF.goTo(2));
    await page.waitForFunction(() => window.ADDPDF.S.items[1].rendered, null, { timeout: 30000 });
    await page.waitForTimeout(300);
    const longest = await page.evaluate(() => Math.round(Math.max(0, ...window.__long)));
    check('drawing two CAD sheets never freezes the page for more than 250 ms', longest < 250, {
      longestTaskMs: longest,
    });
    /* the same page drawn here by pdf.js, against the worker's bitmap */
    const diff = await page.evaluate(async () => {
      const it = window.ADDPDF.S.items[1];
      const a = it.canvas;
      const b = document.createElement('canvas');
      b.width = a.width;
      b.height = a.height;
      const rs = a.width / Math.floor(it.vp.width);
      await it.page.render({
        canvasContext: b.getContext('2d', { alpha: false }),
        viewport: it.vp,
        transform: Math.abs(rs - 1) > 0.01 ? [rs, 0, 0, rs, 0, 0] : null,
      }).promise;
      const pa = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
      const pb = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
      let off = 0;
      for (let i = 0; i < pa.length; i += 4) {
        if (Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]) > 48)
          off++;
      }
      /* PDFium draws a hairline at least a pixel wide where pdf.js draws it
         fainter: what has to hold is that every line is where pdf.js puts
         it. Of the pixels pdf.js inks, the share PDFium inks within a pixel */
      const W = a.width,
        H = a.height,
        ink = (p, i) => p[i] + p[i + 1] + p[i + 2] < 600;
      let inked = 0,
        near = 0;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = (y * W + x) * 4;
          if (!ink(pb, i)) continue;
          inked++;
          let hit = false;
          for (let dy = -1; dy <= 1 && !hit; dy++)
            for (let dx = -1; dx <= 1 && !hit; dx++) hit = ink(pa, ((y + dy) * W + x + dx) * 4);
          if (hit) near++;
        }
      }
      return {
        engine: it.engine,
        w: W,
        h: H,
        percentOff: +((100 * off) / (pa.length / 4)).toFixed(3),
        linesInPlace: +((100 * near) / Math.max(1, inked)).toFixed(2),
      };
    });
    /* a page of many lines is PDFium's (bench/README.md, Stage H) */
    check(
      "the worker's picture of a CAD sheet is PDFium's, every line where pdf.js draws it",
      diff.engine === 'pdfium' && diff.linesInPlace > 99,
      diff,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- zoomed right in, the part on screen is sharp (Stage D2) ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await page
      .waitForFunction(() => window.ADDPDF.renderWorker() === 'on', null, { timeout: 10000 })
      .catch(() => {});
    await open(page, join(CORPUS_DIR, 'cad-a1-8sheets.pdf'));
    await page.waitForTimeout(2500); /* the sheet proves heavy; PDFium loads */
    await page.evaluate(() => {
      window.__long = [];
      new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(e.duration))).observe({
        type: 'longtask',
      });
    });
    const sharp = detailSharp;
    for (let i = 0; i < 20; i++) {
      if ((await page.evaluate(() => window.ADDPDF.S.scale)) >= 5.99) break;
      await page.click('#btnIn');
    }
    const ok = await page
      .waitForFunction(sharp, null, { timeout: 15000, polling: 20 })
      .then(() => true)
      .catch(() => false);
    const at600 = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      return {
        scale: window.ADDPDF.S.scale,
        bitmap: it.canvas.width,
        pageWidth: Math.round(it.vp.width),
        engine: it.detailEngine,
        detailPx: it.detail ? it.detail.width : 0,
        detailCss: it.detail ? parseFloat(it.detail.style.width) : 0,
      };
    });
    check(
      'at 600% the capped page gets a sharp detail of the part on screen, drawn by PDFium',
      ok && at600.bitmap < at600.pageWidth && at600.detailPx >= at600.detailCss && at600.engine === 'pdfium',
      at600,
    );
    const longestZoom = await page.evaluate(() => Math.round(Math.max(0, ...window.__long)));
    /* PDFium's picture against pdf.js drawing the same part here (on this
       thread, so left out of the freeze measured below): they differ only
       in how edges are smoothed */
    const diff = await page.evaluate(detailDiff);
    check('the detail lines up with what pdf.js draws there', diff.percentOff < 3, diff);
    await page.evaluate(() => {
      window.__long = [];
    });

    /* one step back out, still past the cap: the page's bitmap is kept, only
       the detail is drawn again */
    await page.evaluate(() => {
      window.__base = window.ADDPDF.S.items[0].canvas;
    });
    await page.click('#btnOut');
    await page
      .waitForFunction(() => document.body.classList.contains('zooming'), null, { timeout: 5000 })
      .catch(() => {});
    const stepOk = await page
      .waitForFunction(sharp, null, { timeout: 15000, polling: 20 })
      .then(() => true)
      .catch(() => false);
    check(
      'a zoom step past the cap keeps the page bitmap and redraws only the detail',
      stepOk && (await page.evaluate(() => window.ADDPDF.S.items[0].canvas === window.__base)),
    );

    /* the detail follows the reader across the sheet */
    await page.evaluate(() => {
      const st = document.getElementById('stage');
      st.scrollLeft += st.clientWidth;
      st.scrollTop += st.clientHeight;
    });
    await page.waitForTimeout(200);
    const covers = await page
      .waitForFunction(
        () => {
          const d = window.ADDPDF.S.items[0].detail;
          if (!d || !d.isConnected) return false;
          const a = d.getBoundingClientRect(),
            s = document.getElementById('stage').getBoundingClientRect();
          return (
            a.left <= s.left + 1 && a.top <= s.top + 1 && a.right >= s.right - 20 && a.bottom >= s.bottom - 20
          );
        },
        null,
        { timeout: 15000, polling: 50 },
      )
      .then(() => true)
      .catch(() => false);
    check('after scrolling, the detail covers the new part on screen', covers);
    const longest = Math.max(
      longestZoom,
      await page.evaluate(() => Math.round(Math.max(0, ...window.__long))),
    );
    check('zooming in and scrolling the sheet never freezes the page for more than 250 ms', longest < 250, {
      longestTaskMs: longest,
    });
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the detail lines up on a page turned by the file and by the reader ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await page
      .waitForFunction(() => window.ADDPDF.renderWorker() === 'on', null, { timeout: 10000 })
      .catch(() => {});
    await open(page, TURNED);
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.ADDPDF.rotateItem(0, 90));
    await page.waitForFunction(() => window.ADDPDF.S.items[0].rendered, null, { timeout: 30000 });
    for (let i = 0; i < 20; i++) {
      if ((await page.evaluate(() => window.ADDPDF.S.scale)) >= 5.99) break;
      await page.click('#btnIn');
    }
    const ok = await page
      .waitForFunction(detailSharp, null, { timeout: 15000, polling: 20 })
      .then(() => true)
      .catch(() => false);
    const diff = ok ? await page.evaluate(detailDiff) : null;
    check(
      'on a page turned 90° by the file and 90° more by the reader, the detail lines up',
      ok && diff.engine === 'pdfium' && diff.percentOff < 3,
      diff,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- encrypted files: drawn in the worker with their password, and
     saving says why it cannot, rather than writing blank pages ---- */
  {
    const FIX = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'packages',
      'engine',
      'test',
      'fixtures',
    );
    const { ctx, page, errors } = await fresh(browser);
    await page
      .waitForFunction(() => window.ADDPDF.renderWorker() === 'on', null, { timeout: 10000 })
      .catch(() => {});
    /* the one that needs a password: typed in, the page is drawn by the worker */
    await page.setInputFiles('#fileIn', join(FIX, 'encrypted-password.pdf'));
    await page.waitForSelector('#pwRow.show', { timeout: 10000 });
    await page.fill('#pwIn', 'secret');
    await page.click('#pwBtn');
    const drawn = await page
      .waitForFunction(() => window.ADDPDF.S.items[0] && window.ADDPDF.S.items[0].rendered, null, {
        timeout: 15000,
      })
      .then(() => true)
      .catch(() => false);
    /* the worker's picture has the page's text in it, not a blank page */
    const ink = drawn
      ? await page.evaluate(() => {
          const c = window.ADDPDF.S.items[0].canvas;
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] < 128) n++;
          return n;
        })
      : 0;
    check(
      'a password-protected file opens with its password and is drawn by the worker',
      drawn && ink > 200,
      {
        darkPixels: ink,
        worker: await page.evaluate(() => window.ADDPDF.renderWorker()),
      },
    );
    await page.click('#btnSaveAs');
    let dl = null;
    page.once('download', (d) => (dl = d));
    await page.click('#saveGo');
    await page
      .waitForFunction(
        () => /password-protected/.test(document.getElementById('saveNote').textContent),
        null,
        {
          timeout: 15000,
        },
      )
      .catch(() => {});
    check(
      'saving it says the original is password-protected, and saves nothing',
      /password-protected/.test(await page.textContent('#saveNote')) && !dl,
      await page.textContent('#saveNote'),
    );
    await page.keyboard.press('Escape');
    /* the one that opens without a password but is still encrypted */
    await open(page, join(FIX, 'encrypted-open.pdf'));
    await page.click('#btnSaveAs');
    await page.click('#saveGo');
    await page
      .waitForFunction(
        () => /password-protected/.test(document.getElementById('saveNote').textContent),
        null,
        {
          timeout: 15000,
        },
      )
      .catch(() => {});
    check(
      'an encrypted file that opens without a password is not saved blank either',
      /password-protected/.test(await page.textContent('#saveNote')) && !dl,
      await page.textContent('#saveNote'),
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- a page pdf.js cannot load must not stop search or saving ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    /* page 150 of the file fails to load, as a damaged page would */
    await page.evaluate(() => {
      const watch = () => {
        const src = window.ADDPDF.S.sources[0];
        if (src && src.doc && !src.doc.__bad) {
          const get = src.doc.getPage.bind(src.doc);
          src.doc.getPage = (n) => (n === 150 ? Promise.reject(new Error('damaged page')) : get(n));
          src.doc.__bad = true;
        } else if (!src) setTimeout(watch, 0);
      };
      watch();
    });
    await open(page, PREFILLED);
    check(
      'a file with an unloadable page opens',
      await page.evaluate(() => window.ADDPDF.S.items.length === 400),
    );
    await page.waitForTimeout(4000);
    await page.click('#btnFind');
    await page.fill('#findIn', 'nothing here');
    const done = await page
      .waitForFunction(
        () => /matches|No matches/.test(document.getElementById('hitCount').textContent),
        null,
        {
          timeout: 30000,
        },
      )
      .then(() => true)
      .catch(() => false);
    check('search over it completes', done, await page.textContent('#hitCount'));
    await page.click('#btnSaveAs');
    const dl = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.click('#saveGo')])
      .then((r) => r[0])
      .catch(() => null);
    check('it still saves', !!dl, await page.textContent('#saveNote'));
    if (dl) {
      const out = await PDFDocument.load(readFileSync(await dl.path()));
      const c = out.getPage(399).node.Contents();
      const refs = c instanceof PDFArray ? c.asArray() : [c];
      const text = refs
        .map((r) => Buffer.from(decodePDFRawStream(out.context.lookup(r)).decode()).toString('latin1'))
        .join('');
      check(
        'fields after the bad page are still read: page 400 is saved filled in',
        text.includes(Buffer.from('Prefilled on page 400').toString('hex').toUpperCase()),
      );
    }
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- as in Acrobat and WPS: signature, text, Space, pages ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const stage = () =>
      page.evaluate(() => {
        const s = document.getElementById('stage');
        s.style.scrollBehavior = 'auto';
        return s;
      });
    /* the element scrolled to the middle of the stage, and its box */
    const onScreen = (sel) =>
      page.evaluate((sel) => {
        const s = document.getElementById('stage');
        s.style.scrollBehavior = 'auto';
        s.scrollTop += document.querySelector(sel).getBoundingClientRect().top - 300;
        const r = document.querySelector(sel).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      }, sel);
    await stage();

    check('the Leader tool is gone', (await page.$('#tLeader')) === null);

    /* signature: placed, then moved, scaled in proportion and turned */
    await page.evaluate(() => document.getElementById('btnSign').click());
    await page.click('#sigModal [data-m="type"]');
    await page.fill('#sigName', 'Smoke Signer');
    await page.click('#sigApply');
    await page.waitForTimeout(200);
    check(
      'Place puts nothing on the page until you click where it goes',
      await page.evaluate(
        () =>
          window.ADDPDF.S.tool === 'sigplace' && !window.ADDPDF.S.items[0].shapes.some((s) => s.t === 'sig'),
      ),
    );
    {
      const r = await page.evaluate(() => {
        const c = window.ADDPDF.S.items[0].capture;
        c.scrollIntoView({ block: 'start' });
        const b = c.getBoundingClientRect();
        return { x: b.left + b.width * 0.6, y: Math.max(b.top, 0) + 200 };
      });
      await page.mouse.click(r.x, r.y);
    }
    await page.waitForFunction(() => window.ADDPDF.S.items[0].shapes.some((s) => s.t === 'sig'));
    const sig = () =>
      page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((x) => x.t === 'sig');
        return { a: s.a, b: s.b, r: s.r || 0, o: s.o, w: s.b[0] - s.a[0], h: s.b[1] - s.a[1] };
      });
    const s0 = await sig();
    let at = await onScreen('.sig-mk image');
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x - 120, at.y - 60, { steps: 6 });
    await page.mouse.up();
    const s1 = await sig();
    check('a placed signature drags to a new place', Math.abs(s1.a[0] - s0.a[0]) > 20, { s0, s1 });
    at = await onScreen('.sig-mk image');
    await page.mouse.click(at.x, at.y);
    const knobs = await page.evaluate(() =>
      [...document.querySelectorAll('.hnd .kn:not(.turn):not(.pill)')].map((k) => {
        const r = k.getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2];
      }),
    );
    check('a selected signature has corner handles and its own panel', knobs.length === 4, {
      knobs: knobs.length,
      panel: await page.textContent('#mpTitle'),
    });
    if (knobs.length === 4) {
      const br = knobs.reduce((m, k) => (k[0] + k[1] > m[0] + m[1] ? k : m));
      await page.mouse.move(br[0], br[1]);
      await page.mouse.down();
      await page.mouse.move(br[0] + 90, br[1] + 5, { steps: 6 });
      await page.mouse.up();
    }
    const s2 = await sig();
    check(
      'a corner scales it freely, without holding its proportions',
      s2.w > s1.w * 1.2 && Math.abs(s2.w / s2.h - s1.w / s1.h) > 0.05,
      { before: [s1.w, s1.h], after: [s2.w, s2.h] },
    );
    /* the pill on its right side, as in Acrobat: across only, with the
       left-right cursor */
    const sidePill = await page.evaluate(() => {
      const ps = [...document.querySelectorAll('.hnd .kn.pill')].map((k) => {
        const r = k.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, cur: k.dataset.cur };
      });
      return ps.sort((a, b) => b.x - a.x)[0] || null;
    });
    if (sidePill) {
      await page.mouse.move(sidePill.x, sidePill.y);
      await page.mouse.down();
      await page.mouse.move(sidePill.x + 50, sidePill.y + 20, { steps: 6 });
      await page.mouse.up();
    }
    const sStretched = await sig();
    check(
      'a side grip stretches it one way only, and wears the left-right cursor',
      !!sidePill && sidePill.cur === 'ew' && sStretched.w > s2.w + 10 && Math.abs(sStretched.h - s2.h) < 0.5,
      { sidePill, before: [s2.w, s2.h], after: [sStretched.w, sStretched.h] },
    );
    /* its properties are in the Properties panel on the right, opened from its icon */
    await page.click('#sTabProps');
    await page.fill('#mpAngle', '20');
    await page.press('#mpAngle', 'Enter');
    await page.fill('#mpOpacity', '70');
    await page.press('#mpOpacity', 'Enter');
    const s3 = await sig();
    check('its angle and opacity change from the panel', s3.r === 20 && s3.o === 0.7, s3);
    await page.click('#mpSigAll');
    check(
      'All pages puts it on every page',
      await page.evaluate(() => window.ADDPDF.S.items.every((it) => it.shapes.some((s) => s.t === 'sig'))),
    );
    await page.keyboard.press('Escape');

    /* text: placed, then a double-click from Select opens it again */
    /* the tool itself (its button can sit in an overflow on a narrow ribbon) */
    await page.evaluate(() => {
      window.ADDPDF.goTo(1);
      window.ADDPDF.setTool('text');
    });
    at = await onScreen('.pagebox');
    await page.mouse.click(at.x - at.w / 4, at.y - at.h / 2 + 200); /* clear of the toasts at the bottom */
    await page.waitForFunction(() => window.ADDPDF.S.editing);
    await page.keyboard.type('Double click me');
    /* no Apply button: picking another tool keeps it, as in Acrobat (Escape would throw it away) */
    const noButtons = await page.evaluate(() => !document.querySelector('.texted button'));
    await page.evaluate(() => document.getElementById('tSelect').click());
    await page.waitForFunction(() => !window.ADDPDF.S.editing);
    check('typing text has no Apply or Cancel buttons; another tool keeps it', noButtons, { noButtons });
    await page.keyboard.press('v');
    const tx = await page.evaluate(() => {
      const it = window.ADDPDF.S.items.find((i) =>
        i.shapes.some((s) => s.t === 'text' && s.text === 'Double click me'),
      );
      const el = it && it.anno.querySelector('text');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (tx) await page.mouse.dblclick(tx.x, tx.y);
    const opened = await page
      .waitForFunction(() => !!window.ADDPDF.S.editing, null, { timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    check('a double-click on placed text, with Select, opens it to edit', !!tx && opened, {
      tx,
      under:
        tx &&
        (await page.evaluate((t) => {
          const e = document.elementFromPoint(t.x, t.y);
          return e && e.tagName + '.' + e.getAttribute('class');
        }, tx)),
      tool: await page.evaluate(() => window.ADDPDF.S.tool),
    });
    /* as in Word: Bold on a selected word makes that word bold, not the box;
       and the box, area text (the Type tool makes no other), wraps long text
       inside its frame and grows down to hold it (Auto Size), with no shadow */
    if (opened) {
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowLeft', { delay: 10 });
      for (let k = 0; k < 2; k++) await page.keyboard.press('ArrowLeft');
      for (let k = 0; k < 5; k++) await page.keyboard.press('Shift+ArrowLeft');
      await page.keyboard.press('Control+b');
      await page.keyboard.press('End');
      await page.keyboard.type(' and this goes on a good long way past the box, so it wraps');
      const look = await page.evaluate(() => {
        const el = document.querySelector('.texted .txed');
        const cs = getComputedStyle(el);
        /* any redraw leaves the placed copy out from under the open box,
           or the see-through box reads doubled */
        window.ADDPDF.S.items.forEach((it) => window.ADDPDF.drawShapes(it));
        return {
          under: [...document.querySelectorAll('.anno text.tx')].filter((e) => /^Double/.test(e.textContent))
            .length,
          shadow: cs.boxShadow,
          ws: cs.whiteSpace,
          h: el.offsetHeight,
          lh: parseFloat(cs.fontSize) * 1.2,
        };
      });
      await page.keyboard.press('Control+Enter');
      await page.waitForFunction(() => !window.ADDPDF.S.editing);
      const got = await page.evaluate(() => {
        for (const it of window.ADDPDF.S.items) {
          const s = it.shapes.find((m) => m.t === 'text' && /^Double click me and/.test(m.text));
          if (s)
            return {
              runs: s.runs,
              fit: !!s.fit,
              bold: [...it.anno.querySelectorAll('text.tx')].map(
                (e) => e.textContent + ':' + (e.getAttribute('font-weight') || ''),
              ),
            };
        }
        return null;
      });
      check(
        'Bold on a selection bolds only those words; area text wraps in its frame and grows, no shadow, not doubled',
        !!got &&
          JSON.stringify(got.runs) === JSON.stringify([{ n: 7 }, { n: 5, b: true }, { n: 62 }]) &&
          got.bold.includes('click:bold') &&
          got.fit &&
          look.shadow === 'none' &&
          look.ws === 'pre-wrap' &&
          look.h >= look.lh * 2 &&
          look.under === 0,
        { got, look },
      );
    } else await page.keyboard.press('Escape');

    /* as in Word and Illustrator: the text's properties show the words
       selected in the box, and a font or size set there goes on them only;
       opened again from Select, the Character panel shows them too */
    {
      await page.evaluate(() => {
        window.ADDPDF.goTo(1);
        window.ADDPDF.setTool('text');
      });
      const at2 = await onScreen('.pagebox');
      await page.mouse.click(at2.x - at2.w / 4, at2.y - at2.h / 2 + 320);
      await page.waitForFunction(() => window.ADDPDF.S.editing);
      await page.keyboard.type('Plain then Big');
      for (let k = 0; k < 3; k++) await page.keyboard.press('Shift+ArrowLeft');
      await page.fill('#txSize', '30');
      await page.press('#txSize', 'Enter');
      await page.selectOption('#txFont', 'times');
      const bar = async () => {
        await page.waitForTimeout(150);
        return page.evaluate(() => [
          document.getElementById('txFont').value,
          document.getElementById('txSize').value,
        ]);
      };
      const onBig = await bar();
      await page.keyboard.press('Home');
      await page.keyboard.press('Shift+ArrowRight');
      const onPlain = await bar();
      await page.keyboard.press('Control+a');
      const onAll = await bar();
      await page.keyboard.press('End');
      await page.keyboard.press('Control+Enter');
      await page.waitForFunction(() => !window.ADDPDF.S.editing);
      const mk = await page.evaluate(() => {
        for (const it of window.ADDPDF.S.items) {
          const s = it.shapes.find((m) => m.t === 'text' && m.text === 'Plain then Big');
          if (s) return { f: s.f, runs: s.runs };
        }
        return null;
      });
      /* opened again with Select, the end of the text selected */
      await page.keyboard.press('v');
      const tx2 = await page.evaluate(() => {
        const it = window.ADDPDF.S.items.find((i) => i.shapes.some((s) => s.text === 'Plain then Big'));
        const el =
          it && [...it.anno.querySelectorAll('text.tx')].find((e) => e.textContent.startsWith('Plain'));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      let panel = null;
      if (tx2) {
        await page.mouse.dblclick(tx2.x, tx2.y);
        await page.waitForFunction(() => !!window.ADDPDF.S.editing, null, { timeout: 3000 }).catch(() => {});
        await page.keyboard.press('End');
        for (let k = 0; k < 2; k++) await page.keyboard.press('Shift+ArrowLeft');
        await page.waitForTimeout(150);
        panel = await page.evaluate(() => ({
          font: document.getElementById('tpFont') && document.getElementById('tpFont').value,
          size: document.querySelector('#mpType [data-k=size] input')?.value,
        }));
        await page.keyboard.press('Escape');
      }
      check(
        "a text box's properties show the words selected, and font and size go on them only",
        onBig[0] === 'times' &&
          onBig[1] === '30' &&
          onPlain[0] !== 'times' &&
          onPlain[1] !== '30' &&
          onAll[0] === '' &&
          onAll[1] === '' &&
          !!mk &&
          mk.f === onPlain[0] &&
          JSON.stringify(mk.runs) === JSON.stringify([{ n: 11 }, { n: 3, f: 'times', size: 30 }]) &&
          !!panel &&
          panel.font === 'Times' &&
          panel.size === '30 pt',
        { onBig, onPlain, onAll, mk, panel },
      );
    }

    /* Space held: dragging moves the view and draws nothing */
    await page.evaluate(() => window.ADDPDF.setTool('rect'));
    const marks = () => page.evaluate(() => window.ADDPDF.S.items.reduce((n, i) => n + i.shapes.length, 0));
    const m0 = await marks();
    const top0 = await page.evaluate(() => document.getElementById('stage').scrollTop);
    await page.mouse.move(720, 500);
    await page.keyboard.down(' ');
    await page.mouse.down();
    await page.mouse.move(720, 250, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up(' ');
    const top1 = await page.evaluate(() => document.getElementById('stage').scrollTop);
    check('Space and a drag pan the page, with no mark drawn', top1 - top0 > 150 && (await marks()) === m0, {
      scrolled: top1 - top0,
      tool: await page.evaluate(() => window.ADDPDF.S.tool),
    });
    await page.keyboard.press('Escape');

    /* Drag zoom: a box dragged round a spot zooms it to fill the window, centred */
    await page.evaluate(() => window.ADDPDF.setTool('zoombox'));
    const z0 = await page.evaluate(() => window.ADDPDF.S.scale);
    await page.mouse.move(660, 420);
    await page.mouse.down();
    await page.mouse.move(780, 500, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(1500);
    const zb = await page.evaluate(() => ({ scale: window.ADDPDF.S.scale, tool: window.ADDPDF.S.tool }));
    /* about 8.7 times for a 120 × 80 box, or as far as zoom goes */
    const zmax = await page.evaluate(() => window.ADDPDF.ZOOM_MAX);
    check(
      'Drag zoom: a dragged box zooms in on it, with no mark drawn',
      zb.scale > Math.min(z0 * 2.5, zmax * 0.98) && (await marks()) === m0,
      { z0, ...zb },
    );
    await page.evaluate(() => {
      window.ADDPDF.setTool('select');
      document.getElementById('btnFitW').click();
    });
    await page.waitForTimeout(600);

    /* more than 50 blank pages at once: every one of them */
    const n0 = await page.evaluate(() => window.ADDPDF.S.items.length);
    await page.evaluate(() => window.ADDPDF.openBlankPageDialog());
    await page.fill('#blankQty', '75');
    await page.click('#blankGo');
    await page
      .waitForFunction((n) => window.ADDPDF.S.items.length >= n + 75, n0, { timeout: 30000 })
      .catch(() => {});
    check(
      '75 blank pages in one go are all added',
      (await page.evaluate(() => window.ADDPDF.S.items.length)) === n0 + 75,
      {
        before: n0,
        after: await page.evaluate(() => window.ADDPDF.S.items.length),
      },
    );

    /* the page list selects as Acrobat's does */
    await page.evaluate(() => window.ADDPDF.setRail(true));
    /* the Pages panel, whichever panel was showing last */
    await page.evaluate(() => document.getElementById('tabPages').click());
    const thumb = async (i) => {
      await page.evaluate((i) => window.ADDPDF.S.items[i].thumb.scrollIntoView({ block: 'center' }), i);
      return page.locator('#railPages .thumb').nth(i).locator('.hitbox');
    };
    const picks = () =>
      page.evaluate(() => window.ADDPDF.S.items.map((it, i) => (it.pick ? i + 1 : 0)).filter(Boolean));
    await (await thumb(1)).click();
    await (await thumb(3)).click({ modifiers: ['Control'] });
    check('Ctrl+click picks a second page', JSON.stringify(await picks()) === '[2,4]', await picks());
    await (await thumb(6)).click({ modifiers: ['Shift'] });
    check('Shift+click picks the run', JSON.stringify(await picks()) === '[4,5,6,7]', await picks());
    check('the selection bar shows', await page.evaluate(() => !document.getElementById('pickBar').hidden));
    await page.keyboard.press('Control+a');
    const all = await page.evaluate(() => window.ADDPDF.S.items.length);
    check('Ctrl+A in the page list picks every page', (await picks()).length === all);
    await page.keyboard.press('Escape');
    await (await thumb(0)).click();
    await (await thumb(2)).click({ modifiers: ['Shift'] });
    await page.click('#pickBar [data-a="del"]');
    await page
      .waitForFunction((n) => window.ADDPDF.S.items.length === n - 3, all, { timeout: 10000 })
      .catch(() => {});
    check(
      'the bar removes the picked pages',
      (await page.evaluate(() => window.ADDPDF.S.items.length)) === all - 3,
    );

    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- WPS round: blank-page dialog, area highlight, tables, OCR, tabs, look ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const n = () => page.evaluate(() => window.ADDPDF.S.items.length);

    check(
      'accounts are off: no Sign in anywhere',
      await page.evaluate(() => {
        const vis = (id) => {
          const e = document.getElementById(id);
          return !!e && e.offsetParent !== null;
        };
        return !vis('btnAccount') && !vis('hAcctBtn');
      }),
    );
    /* the status bar shows once the document's page is in view: give it a moment */
    await page
      .waitForFunction(
        () =>
          document.body.dataset.skin === 'wps' &&
          getComputedStyle(document.getElementById('statusBar')).display !== 'none',
        null,
        { timeout: 3000 },
      )
      .catch(() => {});
    check(
      'the WPS look is on, with its status bar',
      await page.evaluate(
        () =>
          document.body.dataset.skin === 'wps' &&
          getComputedStyle(document.getElementById('statusBar')).display !== 'none',
      ),
    );

    /* blank pages added to the open PDF: the very New Blank PDF dialog (its
       title, no "Insert to", Create), the pages after the page on screen */
    const n0 = await n();
    await page.evaluate(() => window.ADDPDF.goTo(3));
    await page.waitForFunction(() => window.ADDPDF.S.current === 3, null, { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => window.ADDPDF.openBlankPageDialog());
    const same = await page.evaluate(() => ({
      title: document.getElementById('blankTitle').textContent,
      whereHidden: document.getElementById('blankWhereBox').hidden,
      go: document.getElementById('blankGo').textContent,
      size: document.getElementById('blankSize').value,
    }));
    await page.selectOption('#blankSize', 'a3');
    await page.selectOption('#blankOrient', 'l');
    const wh = await page.evaluate(() => [
      document.getElementById('blankW').value,
      document.getElementById('blankH').value,
    ]);
    await page.fill('#blankQty', '2');
    await page.click('#blankGo');
    await page
      .waitForFunction((k) => window.ADDPDF.S.items.length === k + 2, n0, { timeout: 15000 })
      .catch(() => {});
    const at = await page.evaluate(() =>
      window.ADDPDF.S.items.map((it, i) => (it.src.synthetic ? i + 1 : 0)).filter(Boolean),
    );
    check(
      'Blank pages in an open PDF: the New Blank PDF dialog, A3 landscape pages after the page on screen',
      same.title === 'New Blank PDF' &&
        same.whereHidden &&
        same.go === 'Create' &&
        same.size === 'a4' &&
        wh.join('x') === '420x297' &&
        JSON.stringify(at) === '[4,5]',
      { same, wh, at },
    );

    /* area highlight: a box dragged over the page */
    await page.evaluate(() => window.ADDPDF.goTo(1));
    await page.evaluate(() => window.ADDPDF.setTool('hlarea'));
    const box = await page.evaluate(() => {
      const s = document.getElementById('stage');
      s.style.scrollBehavior = 'auto';
      const b = window.ADDPDF.S.items[0].box;
      s.scrollTop += b.getBoundingClientRect().top - 120;
      const r = b.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    await page.waitForTimeout(400);
    await page.mouse.move(box.x + 80, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 260, box.y + 160, { steps: 6 });
    await page.mouse.up();
    check(
      'Area highlight marks a dragged box',
      await page.evaluate(() =>
        window.ADDPDF.S.items[0].shapes.some((s) => s.t === 'markup' && s.k === 'highlight' && s.area),
      ),
    );

    /* a table: click a cell and type, Tab to the next */
    await page.evaluate(() => {
      const X = window.ADDPDF,
        it = X.S.items[0];
      it.shapes.push({
        t: 'table',
        id: 'smk',
        rows: 2,
        cols: 2,
        cells: [
          ['', ''],
          ['', ''],
        ],
        a: [100, 300],
        b: [300, 360],
        c: '#8A8F98',
        w: 1,
      });
      X.drawShapes(it);
      X.setTool('select');
    });
    await page.waitForTimeout(400);
    const cell = await page.evaluate(() => {
      const s = document.getElementById('stage');
      const g = [...document.querySelectorAll('.ins-mk')].pop();
      s.scrollTop += g.getBoundingClientRect().top - 300;
      const r = g.getBoundingClientRect();
      return { x: r.left + r.width * 0.25, y: r.top + r.height * 0.75 };
    });
    await page.waitForTimeout(400);
    await page.mouse.click(cell.x, cell.y);
    await page.waitForSelector('.tabled td:focus', { timeout: 5000 }).catch(() => {});
    await page.keyboard.type('Door');
    await page.keyboard.press('Tab');
    await page.keyboard.type('D1');
    await page.mouse.click(1380, 140);
    const cells = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.find((s) => s.id === 'smk').cells,
    );
    check(
      'typing straight into a table cell, Tab to the next',
      JSON.stringify(cells) === '[["",""],["Door","D1"]]',
      cells,
    );

    /* OCR a page that is only a picture of text */
    {
      const shot = await ctx.newPage();
      await shot.setViewportSize({ width: 1240, height: 1754 });
      await shot.setContent(
        '<body style="margin:120px;font:48px Arial;background:#fff;color:#111"><h1 style="font-size:76px">Site Inspection Report</h1><p>Christmas tree cover for the mall atrium.</p></body>',
      );
      const png = await shot.screenshot();
      await shot.close();
      const d = await PDFDocument.create();
      const img = await d.embedPng(png);
      d.addPage([595, 842]).drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
      const SCAN = join(CORPUS_DIR, 'smoke-scan.pdf');
      writeFileSync(SCAN, await d.save());
      await open(page, SCAN);
      await page.evaluate(() => window.ADDPDF.openOcr());
      /* the invisible layer first: "Make text editable" off */
      await page.evaluate(() => (document.getElementById('ocrEdit').checked = false));
      await page.click('#ocrGo');
      await page
        .waitForFunction(
          () => /read on|could not/.test(document.getElementById('ocrNote').textContent),
          null,
          { timeout: 120000 },
        )
        .catch(() => {});
      const note = await page.textContent('#ocrNote');
      const words = await page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((x) => x.t === 'ocr');
        return s ? s.words.map((w) => w[5]).join(' ') : '';
      });
      check('OCR reads the text on a scanned page', /Inspection/.test(words) && /atrium/.test(words), {
        note,
        words,
      });
      await page.click('#ocrCancel');
      const bytes = await page.evaluate(async () => {
        const X = window.ADDPDF;
        return Array.from(await X.buildPdf(X.S.items, new Map(), {}));
      });
      const saved = await page.evaluate(async (b) => {
        const doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(b) }).promise;
        const tc = await (await doc.getPage(1)).getTextContent();
        return tc.items.map((i) => i.str).join(' ');
      }, bytes);
      check('and the saved PDF can be searched for it', /atrium/.test(saved), saved.slice(0, 120));

      /* "Make text editable": each line a text box where the scan's words
         were. The picture is 1240 px across a 595 pt page (0.48 pt a px):
         the heading, 76 px Arial, is about 36 pt; the line under it, 48 px,
         about 23 pt; both start 120 px (about 58 pt) in, in ink near #111
         on white paper */
      await page.evaluate(() => window.ADDPDF.openOcr());
      await page.evaluate(() => {
        document.getElementById('ocrNote').textContent = '';
        document.getElementById('ocrEdit').checked = true;
      });
      await page.click('#ocrGo');
      await page
        .waitForFunction(
          () => /read on|could not/.test(document.getElementById('ocrNote').textContent),
          null,
          { timeout: 120000 },
        )
        .catch(() => {});
      await page.click('#ocrCancel');
      const ed = await page.evaluate(() => {
        const sh = window.ADDPDF.S.items[0].shapes;
        const boxes = sh.filter((s) => s.t === 'text' && s.ocr);
        const lum = (h) => {
          const n = parseInt(String(h).slice(1), 16);
          return 0.3 * (n >> 16) + 0.59 * ((n >> 8) & 255) + 0.11 * (n & 255);
        };
        const pick = (re) => {
          const b = boxes.find((s) => re.test(s.text));
          return (
            b && { text: b.text, x: b.a[0], size: b.size, ink: lum(b.c), paper: lum(b.patch.c), r: b.r || 0 }
          );
        };
        return {
          boxes: boxes.length,
          invisible: sh.filter((s) => s.t === 'ocr').length,
          head: pick(/Inspection/),
          body: pick(/atrium/),
        };
      });
      const near = (v, want, tol) => v && Math.abs(v - want) <= tol;
      check(
        'OCR, "Make text editable": each line a text box where it was, in its size and the ink and paper colours',
        ed.boxes >= 2 &&
          ed.invisible === 0 &&
          !!ed.head &&
          !!ed.body &&
          near(ed.head.size, 36.5, 6) &&
          near(ed.body.size, 23, 4) &&
          near(ed.head.x, 57.6, 6) &&
          near(ed.body.x, 57.6, 6) &&
          ed.head.ink < 90 &&
          ed.head.paper > 235 &&
          ed.head.r === 0,
        ed,
      );
      const bytes2 = await page.evaluate(async () => {
        const X = window.ADDPDF;
        return Array.from(await X.buildPdf(X.S.items, new Map(), {}));
      });
      const saved2 = await page.evaluate(async (b) => {
        const doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(b) }).promise;
        const tc = await (await doc.getPage(1)).getTextContent();
        return tc.items.map((i) => i.str).join(' ');
      }, bytes2);
      check(
        "and saved, it is the page's own text",
        /atrium/.test(saved2) && /Inspection/.test(saved2),
        saved2.slice(0, 120),
      );
    }
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the top bar's Create: New blank PDF; What is new; a mark nudged
     by the arrow keys ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    /* nothing open: Create, New blank PDF, A3 landscape, 2 pages, a colour */
    await page.click('#abCreate');
    await page.locator('.abpop .abitem', { hasText: 'New blank PDF' }).click();
    await page.waitForSelector('#blankPop:not([hidden])', { timeout: 5000 }).catch(() => {});
    const dlg = await page.evaluate(() => ({
      title: document.getElementById('blankTitle').textContent,
      whereHidden: document.getElementById('blankWhereBox').hidden,
    }));
    await page.selectOption('#blankSize', 'a3');
    await page.selectOption('#blankOrient', 'l');
    await page.fill('#blankQty', '2');
    await page.$eval('#blankColors .swpick', (el) => {
      el.value = '#fff4d6';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('#blankGo');
    await page
      .waitForFunction(() => window.ADDPDF.S.items.length === 2 && window.ADDPDF.S.items[0].rendered, null, {
        timeout: 20000,
      })
      .catch(() => {});
    const made = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      const v = it.page ? it.page.view : [0, 0, 0, 0];
      return {
        name: window.ADDPDF.docName(),
        pages: window.ADDPDF.S.items.length,
        w: v[2] - v[0],
        h: v[3] - v[1],
      };
    });
    check(
      'Create, New blank PDF: a document of the size, turn and number of pages chosen',
      dlg.title === 'New Blank PDF' &&
        dlg.whereHidden &&
        made.pages === 2 &&
        Math.abs(made.w - 1190.55) < 1 &&
        Math.abs(made.h - 841.89) < 1,
      { dlg, made },
    );

    /* What is new: the version in use, and this build */
    await page.click('#abNews');
    const news = await page.evaluate(() => {
      const b = document.getElementById('abVer');
      return {
        ver: b && b.textContent,
        build: (document.querySelector('.abver small') || {}).textContent || '',
      };
    });
    await page.click('#abNews');
    check('What is new shows the version in use and the build', /version/i.test(news.ver || ''), news);

    /* a mark selected: 5 x Right and Shift+Down move it 5 pt and 10 pt; one undo takes the run back */
    await page.evaluate(() => {
      const X = window.ADDPDF;
      const it = X.S.items[0];
      X.snapshot();
      it.shapes.push({ t: 'rect', a: [100, 300], b: [200, 400], c: '#E2483D', w: 1 });
      X.S.sel = { it: it, i: it.shapes.length - 1 };
      X.drawShapes(it);
      document.getElementById('stage').focus();
    });
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    const nudged = await page.evaluate(() => {
      const X = window.ADDPDF;
      return { a: X.S.items[0].shapes.at(-1).a, page: X.S.current };
    });
    await page.waitForTimeout(900);
    await page.keyboard.press('Control+z');
    const undone = await page.evaluate(() => window.ADDPDF.S.items[0].shapes.at(-1).a);
    check(
      'a selected mark moves by the arrow keys (Shift: 10 pt), and one undo takes the run back',
      nudged.a[0] === 105 &&
        nudged.a[1] === 290 &&
        nudged.page === 1 &&
        undone[0] === 100 &&
        undone[1] === 300,
      { nudged, undone },
    );

    /* a dimension is part of the drawing: its reading, plate, bars and
       arrowheads keep their size and place on the page at every zoom */
    await page.evaluate(() => {
      const X = window.ADDPDF;
      const it = X.S.items[0];
      it.shapes.push({ t: 'dim', id: 'zdim', a: [100, 500], b: [600, 500], c: '#E2483D', w: 0.5 });
      X.S.sel = null;
      X.drawShapes(it);
    });
    const dimAt = async (z) => {
      await page.evaluate((z) => window.ADDPDF.zoomTo(z), z);
      await page.waitForTimeout(800);
      return page.evaluate(() => {
        const it = window.ADDPDF.S.items[0];
        const pr = it.inner.getBoundingClientRect();
        const g = [...it.anno.querySelectorAll('text')].find((t) => /\d/.test(t.textContent));
        const grp = g.closest('g');
        const t = g.getBoundingClientRect(),
          r = grp.getBoundingClientRect();
        const f = (n) => +n.toFixed(4);
        return {
          textX: f((t.left - pr.left) / pr.width),
          textY: f((t.top - pr.top) / pr.height),
          textH: f(t.height / pr.height),
          groupH: f(r.height / pr.height),
        };
      });
    };
    const zLow = await dimAt(0.5),
      zHigh = await dimAt(3);
    const same = (a, b) => Math.abs(a - b) <= 0.002;
    check(
      'a dimension keeps its size and place on the page when zooming (50% and 300%)',
      same(zLow.textX, zHigh.textX) &&
        same(zLow.textY, zHigh.textY) &&
        same(zLow.textH, zHigh.textH) &&
        same(zLow.groupH, zHigh.groupH),
      { zLow, zHigh },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Print: the app's own dialog (js/printdlg.js) — which pages, how
     they go on the paper, a preview — then, on a website, the sheets made
     into a PDF and printed from a frame by the browser's own dialog, which
     asks for the printer (the desktop app prints them itself, checked in
     apps/electron) ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await page.evaluate(() => {
      /* the browser's print dialog cannot be answered here: print() is
         swapped for a stand-in on the frame as it loads */
      window.__printed = { called: false, pdf: null, viewer: navigator.pdfViewerEnabled };
      new MutationObserver((ms, mo) => {
        const f = document.getElementById('printFrame');
        if (!f) return;
        mo.disconnect();
        f.addEventListener('load', () => {
          const w = f.contentWindow;
          w.print = () => {
            const d = w.document;
            window.__printed.called = true;
            window.__printed.pdf =
              [...d.querySelectorAll('embed')].map((e) => e.type).join() || 'no viewer: ' + d.contentType;
          };
        });
      }).observe(document.body, { childList: true });
      window.ADDPDF.print();
    });
    /* the file is still loading its pages: the dialog plans again as they come */
    await page
      .waitForFunction(() => document.getElementById('prCount').textContent === 'Page 1 of 300', null, {
        timeout: 60000,
      })
      .catch(() => {});
    const dlg = await page.evaluate(() => ({
      open: !document.querySelector('.prwrap').hidden,
      count: document.getElementById('prCount').textContent,
      preview: document.getElementById('prCanvas').width > 0,
    }));
    await page.click('.prmode[data-mode="multiple"]');
    await page.selectOption('#prPer', '4');
    await page.waitForFunction(
      () => document.getElementById('prCount').textContent === 'Page 1 of 75',
      null,
      {
        timeout: 30000,
      },
    );
    await page.click('#prGo');
    for (let i = 0; i < 300; i++) {
      if (await page.evaluate(() => window.__printed.called || !window.__printed.viewer)) break;
      await page.waitForTimeout(200);
    }
    const printed = await page.evaluate(() => window.__printed);
    check(
      "Print opens the app's dialog with a preview; 4 a sheet makes 300 pages 75 sheets, and those go to the browser's print dialog",
      /* a browser with no PDF viewer (Playwright's headless shell, run here
         without BENCH_CHANNEL) never loads the frame: the dialog is checked there */
      dlg.open &&
        dlg.count === 'Page 1 of 300' &&
        dlg.preview &&
        (!printed.viewer || (printed.called && /application\/pdf/.test(printed.pdf))),
      { dlg, printed },
    );
    /* the frame's PDF is shown by Chrome's own built-in viewer, not our
       scripts; it probes navigator.serviceWorker, and Playwright's
       service-worker block (set in fresh()) denies that, the same quirk
       filtered near line 3800 */
    const realErrors = errors.filter(
      (e) => !/Access to service workers is denied in this document origin/.test(e),
    );
    check('no errors on the page', realErrors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Print preview zoom/pan (Windows app only, js/printdlg.js) is a
     closer look at the sheet and nothing more: it must never change what
     is actually sent to the printer. Stubs the desktop bridge (printers/
     printPages) so desk() is true in this browser, prints once at the
     preview's default 100% and once zoomed to 300%, and checks the two
     print jobs are byte-identical. ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'small-text-12p.pdf'));
    await page.evaluate(() => {
      window.__printCalls = [];
      window.ADDPDF.printers = async () => [
        { name: 'Test Printer', displayName: 'Test Printer', isDefault: true },
      ];
      window.ADDPDF.printPages = async (args) => {
        window.__printCalls.push({ w: args.w, h: args.h, pages: args.pages });
        return {};
      };
    });
    await page.evaluate(() => window.ADDPDF.openPrintDialog());
    await page.waitForFunction(() => document.getElementById('prCanvas').width > 0);
    const zoomShown = await page.evaluate(() => !document.querySelector('.przoom').hidden);
    await page.click('#prGo');
    await page.waitForFunction(() => window.__printCalls.length === 1);

    await page.evaluate(() => window.ADDPDF.openPrintDialog());
    await page.waitForFunction(() => document.getElementById('prCanvas').width > 0);
    await page.click('#prZoomIn');
    await page.click('#prZoomIn');
    await page.click('#prZoomIn');
    await page.click('#prZoomIn');
    await page.waitForFunction(() => document.getElementById('prZoomLv').textContent === '300%');
    await page.click('#prGo');
    await page.waitForFunction(() => window.__printCalls.length === 2);

    const result = await page.evaluate(() => {
      const [a, b] = window.__printCalls;
      const same =
        a.w === b.w &&
        a.h === b.h &&
        a.pages.length === b.pages.length &&
        a.pages.every((p, i) => p.length === b.pages[i].length && p.every((v, j) => v === b.pages[i][j]));
      return { same, w1: a.w, w2: b.w, n1: a.pages.length, n2: b.pages.length };
    });
    check(
      "the preview's zoom button shows on the desktop app and is purely a closer look: zoomed to 300% prints byte-identical sheets to 100%",
      zoomShown && result.same,
      { zoomShown, result },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- marks on the thumbnails ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await page.evaluate(() => {
      if (document.getElementById('rail').hidden) document.getElementById('btnRail').click();
    });
    /* red pixels in page 1's thumbnail, once nothing is waiting to be drawn */
    const red = () =>
      page.evaluate(async () => {
        const it = window.ADDPDF.S.items[0];
        for (let i = 0; i < 100 && !(it.thumbDone && it.thumbCanvas.width > 1); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 300));
        const c = it.thumbCanvas,
          d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 1] < 110 && d[i + 2] < 100) n++;
        return n;
      });
    const before = await red();
    await page.evaluate(() => {
      const X = window.ADDPDF,
        it = X.S.items[0];
      it.shapes.push({ t: 'rect', a: [60, 500], b: [400, 700], c: '#E2483D', w: 3, fill: '#E2483D' });
      X.drawShapes(it);
      X.drawThumb(it);
    });
    const marked = await red();
    await page.click('#thumbMarks');
    const hidden = await red();
    await page.click('#thumbMarks');
    const again = await red();
    check(
      'a mark shows on its thumbnail at once, and not with "Marks on thumbnails" off',
      before === 0 && marked > 200 && hidden === 0 && again > 200,
      { before, marked, hidden, again },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- two pages side by side ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, join(CORPUS_DIR, 'medium-report-300p.pdf'));
    await allLoaded(page);
    const layout = () =>
      page.evaluate(() => {
        const X = window.ADDPDF,
          S = X.S,
          st = document.getElementById('stage').getBoundingClientRect();
        const r = (i) => S.items[i].box.getBoundingClientRect();
        const [a, b, c] = [r(0), r(1), r(2)];
        return {
          on: document.body.classList.contains('spread'),
          pairRow: Math.abs(a.top - b.top) < 1,
          leftRight: a.right <= b.left,
          nextBelow: c.top >= Math.max(a.bottom, b.bottom) - 1 && Math.abs(c.left - a.left) < 2,
          fits: a.left >= st.left - 1 && b.right <= st.right + 1,
          drawn: S.items[1].rendered,
          bar: document.querySelector('#statusBar [data-a="two"]').classList.contains('on'),
          pressed: document.getElementById('btnSpread').getAttribute('aria-pressed'),
        };
      });
    await page.click('#btnSpread');
    await page
      .waitForFunction(() => window.ADDPDF.S.items[1].rendered, null, { timeout: 20000 })
      .catch(() => {});
    await page.waitForTimeout(400);
    const on = await layout();
    check(
      'Two pages: 1 and 2 side by side, 3 below, the pair fitting the width, the buttons lit',
      on.on &&
        on.pairRow &&
        on.leftRight &&
        on.nextBelow &&
        on.fits &&
        on.drawn &&
        on.bar &&
        on.pressed === 'true',
      on,
    );
    await page.focus('#stage');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(600);
    const next = await page.evaluate(() => window.ADDPDF.S.current);
    await page.evaluate(() => window.ADDPDF.goTo(10));
    await page.waitForTimeout(600);
    const even = await page.evaluate(() => window.ADDPDF.S.current);
    await page.click('#statusBar [data-a="prev"]');
    await page.waitForTimeout(600);
    const back = await page.evaluate(() => window.ADDPDF.S.current);
    check(
      'Next goes a pair at a time, a page jumped to is shown with its pair',
      next === 3 && even === 9 && back === 7,
      {
        next,
        even,
        back,
      },
    );
    await page.keyboard.press('Control+0');
    await page.waitForTimeout(900);
    const fitPage = await page.evaluate(() => {
      const S = window.ADDPDF.S,
        st = document.getElementById('stage'),
        sr = st.getBoundingClientRect();
      const a = S.items[S.current - 1].box.getBoundingClientRect(),
        b = S.items[S.current].box.getBoundingClientRect();
      return {
        h: Math.round(a.height),
        avail: st.clientHeight,
        inside: a.left >= sr.left - 1 && b.right <= sr.right + 1,
      };
    });
    check('Fit page shows the whole pair', fitPage.h <= fitPage.avail && fitPage.inside, fitPage);
    const labels = await page.evaluate(() => {
      const S = window.ADDPDF.S;
      return [S.current - 1, S.current].map((i) => {
        const t = S.items[i].tick.getBoundingClientRect(),
          b = S.items[i].box.getBoundingClientRect();
        return {
          over: t.left >= b.left - 1 && t.right <= b.right + 1 && t.bottom <= b.top + 1,
          n: S.items[i].tick.textContent,
        };
      });
    });
    check(
      'each page number stands above its own page, not in the gutter',
      labels.every((l) => l.over),
      labels,
    );

    /* the cover: page 1 alone on the right, then 2 and 3, 4 and 5… */
    await page.click('#btnCover');
    await page.waitForTimeout(600);
    const cover = await page.evaluate(() => {
      /* the middle of where the pages go: inside the stage's padding (wider
         on the left, beside the floating quick tools) */
      const S = window.ADDPDF.S,
        stEl = document.getElementById('stage'),
        st = stEl.getBoundingClientRect(),
        cs = getComputedStyle(stEl),
        mid = (st.left + parseFloat(cs.paddingLeft) + st.right - parseFloat(cs.paddingRight)) / 2;
      const r = (i) => S.items[i].box.getBoundingClientRect();
      const [a, b, c, d] = [r(0), r(1), r(2), r(3)];
      return {
        on: document.body.classList.contains('cover'),
        alone: a.left >= mid - 12 && b.top >= a.bottom - 1,
        pairRow: Math.abs(b.top - c.top) < 1 && b.right <= c.left && b.right <= mid + 12,
        nextBelow: d.top >= Math.max(b.bottom, c.bottom) - 1 && Math.abs(d.left - b.left) < 2,
        pressed: document.getElementById('btnCover').getAttribute('aria-pressed'),
      };
    });
    await page.evaluate(() => window.ADDPDF.goTo(1));
    await page.waitForTimeout(600);
    await page.focus('#stage');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(600);
    const afterCover = await page.evaluate(() => window.ADDPDF.S.current);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(600);
    const pairAfter = await page.evaluate(() => window.ADDPDF.S.current);
    await page.evaluate(() => window.ADDPDF.goTo(9));
    await page.waitForTimeout(600);
    const odd = await page.evaluate(() => window.ADDPDF.S.current);
    check(
      'Cover page: page 1 alone on the right, then 2 and 3 side by side; Next goes 1, 2, 4; page 9 shows with 8',
      cover.on &&
        cover.alone &&
        cover.pairRow &&
        cover.nextBelow &&
        cover.pressed === 'true' &&
        afterCover === 2 &&
        pairAfter === 4 &&
        odd === 8,
      { cover, afterCover, pairAfter, odd },
    );
    await page.click('#btnCover');
    await page.waitForTimeout(600);

    /* the ribbon's icons are 24px in both interfaces: drawn on a 24-unit grid
       and snapped to whole pixels (toolbar.js), crisp only at one unit a pixel */
    const iconSizes = async () =>
      page.evaluate(() => {
        const sizes = {};
        document.querySelectorAll('#ribbon .rpan:not([hidden]) .btn > svg').forEach((s) => {
          const r = s.getBoundingClientRect();
          if (r.width) sizes[Math.round(r.width) + 'x' + Math.round(r.height)] = 1;
        });
        return Object.keys(sizes);
      });
    const lightIcons = await iconSizes();
    await page.evaluate(() => document.getElementById('btnUi').click());
    const darkIcons = await iconSizes();
    await page.evaluate(() => document.getElementById('btnUi').click());
    check(
      "the ribbon's icons are 24px in the light and the dark interface, one grid unit to a pixel",
      lightIcons.join() === '24x24' && darkIcons.join() === '24x24',
      { light: lightIcons, dark: darkIcons },
    );

    /* the dark interface has the status bar too, in its own colours */
    await page.evaluate(() => {
      if (document.body.dataset.ui !== 'dark') document.getElementById('btnUi').click();
    });
    const darkBar = await page.evaluate(() => {
      const b = document.getElementById('statusBar'),
        cs = getComputedStyle(b);
      return { shown: cs.display !== 'none' && b.offsetHeight > 0, bg: cs.backgroundColor, color: cs.color };
    });
    await page.evaluate(() => document.getElementById('btnUi').click());
    check(
      'the dark interface has the status bar, in dark colours',
      darkBar.shown && darkBar.bg !== 'rgb(255, 255, 255)',
      darkBar,
    );

    /* pages of every size (A4 beside A1 sheets): still in pairs, and every
       one reachable, none pushed past the left edge */
    await open(page, MIXED);
    await allLoaded(page);
    await page.waitForTimeout(400);
    const mixed = await page.evaluate(() => {
      const S = window.ADDPDF.S;
      const bad = [];
      for (let i = 0; i + 1 < S.items.length; i += 2) {
        if (S.items[i].box.offsetTop !== S.items[i + 1].box.offsetTop) bad.push('row ' + (i + 1));
      }
      const left = S.items.map((it, i) => (it.box.offsetLeft < 0 ? i + 1 : 0)).filter(Boolean);
      return { bad, left };
    });
    check(
      'with pages of every size, still in pairs and none past the left edge',
      !mixed.bad.length && !mixed.left.length,
      mixed,
    );

    /* kept for next time */
    await page.reload();
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await open(page, MIXED);
    const kept = await layout();
    await page.click('#btnSpread');
    await page.waitForTimeout(500);
    const off = await layout();
    const coverOff = await page.evaluate(() => document.getElementById('btnCover').disabled);
    check(
      'it is kept for the next start, and off again one page under the other (Cover greyed)',
      kept.on && kept.pairRow && !off.on && !off.pairRow && off.pressed === 'false' && coverOff,
      { kept: kept.on, off: { on: off.on, pairRow: off.pairRow }, coverOff },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the page menu: a right-click on a page opens the app's own menu ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const box = async (n) =>
      page.evaluate((i) => {
        const r = window.ADDPDF.S.items[i].box.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      }, n - 1);
    const menuState = () =>
      page.evaluate(() => {
        const m = document.getElementById('pageMenu');
        return {
          open: !!m && !m.hidden,
          head: m && m.querySelector('.hd') ? m.querySelector('.hd').textContent : null,
          items: m ? [...m.querySelectorAll('button')].map((b) => (b.disabled ? '-' : '') + b.dataset.a) : [],
          focus:
            document.activeElement === m
              ? 'menu'
              : document.activeElement && document.activeElement.dataset
                ? document.activeElement.dataset.a
                : null,
          bar: (() => {
            return ['markPop', 'toolChip'].some((id) => {
              const b = document.getElementById(id);
              return !!b && !b.hidden && getComputedStyle(b).display !== 'none';
            });
          })(),
        };
      });
    const pick = async (a) => {
      await page.click('#pageMenu button[data-a="' + a + '"]');
      await page.waitForTimeout(300);
    };
    let b1 = await box(1);
    const spot = { x: b1.x + b1.w * 0.6, y: Math.min(b1.y + b1.h * 0.5, 600) };
    await page.mouse.click(spot.x, spot.y, { button: 'right' });
    const first = await menuState();
    check(
      "a right-click on a page opens the app's menu there, with the page's actions, keyboard ready",
      first.open &&
        first.head === 'Page 1' &&
        first.items.includes('-copy') &&
        ['rot', 'blank', 'extract', 'delpage', 'zin', 'fit', 'print', 'note', 'text'].every((a) =>
          first.items.includes(a),
        ) &&
        first.focus === 'menu',
      first,
    );
    await page.keyboard.press('ArrowDown');
    const moved = await menuState();
    await page.keyboard.press('Escape');
    const closed = await menuState();
    check('the arrows move through it, Escape closes it', moved.focus === 'selall' && !closed.open, {
      moved: moved.focus,
      closed: closed.open,
    });

    await page.mouse.click(spot.x, spot.y, { button: 'right' });
    await pick('rot');
    await page.mouse.click(spot.x, spot.y, { button: 'right' });
    await pick('blank');
    const pages = await page.evaluate(() => {
      const S = window.ADDPDF.S;
      return { rot: S.items[0].rot, n: S.items.length, blank: !!S.items[1].src.synthetic };
    });
    check(
      'Rotate page turns that page; Insert blank page adds one after it',
      pages.rot === 90 && pages.n === 61 && pages.blank,
      pages,
    );
    await page.evaluate(() => window.ADDPDF.undo());
    await page.evaluate(() => window.ADDPDF.undo());
    /* Insert went on to the new page: back to page 1 */
    await page.evaluate(() => window.ADDPDF.goTo(1));
    await page.waitForTimeout(700);

    /* Add text here: the text tool's click, where the menu was opened */
    b1 = await box(1);
    const tspot = { x: b1.x + b1.w * 0.3, y: b1.y + b1.h * 0.3 };
    await page.mouse.click(tspot.x, tspot.y, { button: 'right' });
    await pick('text');
    await page.keyboard.type('From the menu');
    await page.keyboard.press('Control+Enter');
    await page.evaluate(() => window.ADDPDF.setTool('select'));
    await page.waitForTimeout(300);
    const placed = await page.evaluate(({ x, y }) => {
      const X = window.ADDPDF,
        it = X.S.items[0];
      const s = it.shapes.find((m) => m.t === 'text');
      if (!s) return null;
      const r = it.box.getBoundingClientRect();
      const v = it.vp.convertToViewportPoint(s.a[0], s.a[1]);
      return {
        text: s.txt || s.text || s.s,
        dx: Math.round(r.left + v[0] - x),
        dy: Math.round(r.top + v[1] - y),
      };
    }, tspot);
    check(
      'Add text here puts a text mark where the menu was opened',
      !!placed &&
        /From the menu/.test(JSON.stringify(placed)) &&
        Math.abs(placed.dx) < 40 &&
        Math.abs(placed.dy) < 40,
      placed,
    );

    /* on a mark: the mark's menu */
    const mk = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      const el = [...it.anno.querySelectorAll('text, tspan, g, rect, path')].find((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.click(mk.x, mk.y, { button: 'right' });
    const onMark = await menuState();
    await pick('mkdup');
    const dup = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'text').length,
    );
    await page.mouse.click(mk.x, mk.y, { button: 'right' });
    await pick('mkdel');
    const left = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'text').length,
    );
    check(
      "a right-click on a mark selects it and opens the mark's menu over its bar: Duplicate, Delete",
      onMark.open &&
        !onMark.bar &&
        onMark.head === 'Mark' &&
        onMark.items.includes('mkedit') &&
        dup === 2 &&
        left === 1,
      { onMark, dup, left },
    );

    /* selected words: Copy text and Highlight */
    await page.evaluate(() => window.ADDPDF.setTool('select'));
    await page.mouse.click(5, 5);
    await page.evaluate(() => {
      const tl = window.ADDPDF.S.items[0].tl;
      const span = tl.querySelector(':scope > span');
      const r = document.createRange();
      r.selectNodeContents(span);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    });
    const w = await page.evaluate(() => {
      const r = window.getSelection().getRangeAt(0).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.click(w.x, w.y, { button: 'right' });
    const withWords = await menuState();
    await pick('hl');
    const hl = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'markup' && m.k === 'highlight').length,
    );
    check(
      'with words selected, Copy text is offered and Highlight marks them',
      withWords.items.includes('copy') && withWords.items.includes('hl') && hl === 1,
      { items: withWords.items, hl },
    );

    /* Shift+F10, as the menu key does: the menu at the page in view */
    await page.mouse.click(5, 5);
    await page.focus('#stage').catch(() => {});
    await page.keyboard.press('Shift+F10');
    const keyed = await menuState();
    await page.keyboard.press('Escape');
    check(
      'Shift+F10 opens it at the page in view, on its first item',
      keyed.open && /^Page /.test(keyed.head || '') && keyed.focus === 'selall',
      keyed,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- tools as Acrobat lays them out (toolpanel.js) ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const state = () =>
      page.evaluate(() => ({
        /* in the order they are seen, left to right */
        tabs: [...document.querySelectorAll('#ribTabs .tab')]
          .filter((t) => t.offsetParent)
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
          .map((t) => t.textContent),
        lit: (document.querySelector('#ribTabs .tab.acro-on') || {}).id,
        panels: [...document.querySelectorAll('#ribbon > .rpan:not([hidden])')].map((p) => p.id).sort(),
        /* the tool's options are in the Properties panel on the right, the
           left panel keeps its tools (js/toolprops.js) */
        strip: document.querySelector('#railProps #modeBar.show') ? 'shown' : 'none',
        left: !!document.querySelector('#ribbon > #panTool:not([hidden])'),
        /* picking up a tool leaves the rail as it was */
        rail: !document.getElementById('rail').hidden,
        tool: window.ADDPDF.S.tool,
      }));
    const first = await state();
    await page.click('#ribEdit');
    const edit = await state();
    await page.click('#qg-measure');
    const measuring = await state();
    await page.click('#ribEdit');
    const picked = await state();
    await page.click('#qtSelect');
    const down = await state();
    check(
      'tabs All tools, View, Edit, Draw, Photo, Tools, Convert, Sign; Edit shows the Page, Insert, Edit and Document tools together',
      JSON.stringify(first.tabs) ===
        JSON.stringify(['All tools', 'View', 'Edit', 'Draw', 'Photo', 'Tools', 'Convert', 'Sign']) &&
        first.lit === 'ribView' &&
        JSON.stringify(edit.panels) === JSON.stringify(['panDoc', 'panEdit', 'panInsert', 'panPage']),
      { first, edit },
    );
    check(
      'a tool from the rail opens its tab with its options in the Properties panel on the right, without opening that panel; another tab keeps them; Select puts it down',
      measuring.tool === 'dim' &&
        measuring.lit === 'ribDraw' &&
        measuring.strip === 'shown' &&
        !measuring.left &&
        measuring.rail === first.rail &&
        picked.lit === 'ribEdit' &&
        picked.strip === 'shown' &&
        down.tool === 'select' &&
        down.strip === 'none' &&
        down.lit === 'ribEdit',
      { measuring, picked, down },
    );
    /* the quick tools float over the page, just inside its left edge */
    const floating = await page.evaluate(() => {
      const q = document.getElementById('quickRail').getBoundingClientRect();
      const s = document.getElementById('stage').getBoundingClientRect();
      return {
        position: getComputedStyle(document.getElementById('quickRail')).position,
        inside: q.left >= s.left && q.right <= s.right,
      };
    });
    check(
      'the quick tools float over the page area',
      floating.position === 'absolute' && floating.inside,
      floating,
    );

    /* Ctrl + wheel near the left of a page that fits the width: the spot
       under the pointer stays under it, rather than sliding to the middle */
    const spotAt = (x, y) =>
      page.evaluate(
        ([x, y]) => {
          const it = window.ADDPDF.S.items.find((i) => {
            const r = i.box.getBoundingClientRect();
            return y >= r.top && y <= r.bottom;
          });
          const r = it.box.getBoundingClientRect();
          return { u: (x - r.left) / r.width, v: (y - r.top) / r.height, scale: window.ADDPDF.S.scale };
        },
        [x, y],
      );
    await page.evaluate(() => document.getElementById('btnFitW').click());
    await page.waitForTimeout(400);
    const aim = await page.evaluate(() => {
      const r = window.ADDPDF.S.items[0].box.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.2), y: Math.round(r.top + Math.min(r.height * 0.3, 200)) };
    });
    await page.mouse.move(aim.x, aim.y);
    const zb = await spotAt(aim.x, aim.y);
    await page.keyboard.down('Control');
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, -100);
      await page.waitForTimeout(60);
    }
    await page.keyboard.up('Control');
    await page.waitForTimeout(900);
    const za = await spotAt(aim.x, aim.y);
    check(
      'Ctrl + wheel zooms at the pointer: the spot under it stays there',
      za.scale > zb.scale * 1.5 && Math.abs(za.u - zb.u) < 0.02 && Math.abs(za.v - zb.v) < 0.02,
      { before: zb, after: za },
    );

    /* Ctrl+R shows the rulers beside the page, not over it; a guide drags
       out of each, a guide dragged back onto a ruler goes, Ctrl+R hides them */
    await page.keyboard.press('Control+r');
    await page.waitForTimeout(500);
    const rul = await page.evaluate(() => {
      const box = (s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      };
      const st = document.getElementById('stage');
      const sr = st.getBoundingClientRect();
      return {
        on: window.ADDPDF.rulers.on(),
        /* the quick tools beside the page have a Rulers button, lit with them */
        quick: !!document.querySelector('#quickRail #qbtnRulers.on'),
        top: box('.ruler.rtop'),
        left: box('.ruler.rleft'),
        /* the page area's own content starts below and right of the rulers */
        clear:
          sr.top + st.clientTop >= box('.ruler.rtop').y + 18 &&
          sr.left + st.clientLeft >= box('.ruler.rleft').x + 18,
        page: (() => {
          const it = window.ADDPDF.S.items[window.ADDPDF.S.current - 1];
          const r = it.wrap.getBoundingClientRect();
          /* the part of it in view: zoomed in, it runs on under the panels */
          const x = Math.max(r.x, sr.left + st.clientLeft + 40);
          return {
            n: window.ADDPDF.S.current,
            x,
            y: Math.max(r.y, sr.top + 40),
            w: Math.min(r.right, sr.right - 40) - x,
          };
        })(),
      };
    });
    const pg = rul.page;
    await page.mouse.move(pg.x + pg.w / 2, rul.top.y + 9);
    await page.mouse.down();
    await page.mouse.move(pg.x + pg.w / 2, pg.y + 120, { steps: 6 });
    await page.mouse.up();
    await page.mouse.move(rul.left.x + 9, pg.y + 200);
    await page.mouse.down();
    await page.mouse.move(pg.x + 100, pg.y + 200, { steps: 6 });
    await page.mouse.up();
    const guidesOn = (n) =>
      page.evaluate((n) => (window.ADDPDF.S.items[n - 1].guides || []).map((g) => g.v), n);
    const made = await guidesOn(pg.n);
    /* the Line tool catches the guides: a line begun a few pixels off the
       horizontal guide and ended a few off the vertical one lands on both
       (\ is the Line tool, as Illustrator's Line Segment; L is the Ellipse) */
    await page.keyboard.press('\\');
    await page.mouse.move(pg.x + 300, pg.y + 124);
    await page.mouse.down();
    await page.mouse.move(pg.x + 200, pg.y + 260, { steps: 6 });
    await page.mouse.move(pg.x + 104, pg.y + 400, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const snapped = await page.evaluate((n) => {
      const it = window.ADDPDF.S.items[n - 1];
      const s = it.shapes[it.shapes.length - 1];
      const r = it.wrap.getBoundingClientRect(),
        off = it.off || { left: 0, top: 0 };
      const at = (q) => {
        const v = it.vp.convertToViewportPoint(q[0], q[1]);
        return [r.left + v[0] - off.left, r.top + v[1] - off.top];
      };
      const g = (v) => it.guides.find((x) => x.v === v).at;
      return {
        t: s && s.t,
        a: s && at(s.a),
        b: s && at(s.b),
        gy: r.top + g(false) * r.height,
        gx: r.left + g(true) * r.width,
      };
    }, pg.n);
    await page.keyboard.press('v');
    await page.mouse.move(pg.x + 100, pg.y + 300);
    await page.mouse.down();
    await page.mouse.move(rul.left.x + 9, pg.y + 300, { steps: 6 });
    await page.mouse.up();
    const left = await guidesOn(pg.n);
    await page.keyboard.press('Control+r');
    await page.waitForTimeout(300);
    const off = await page.evaluate(() => ({
      on: window.ADDPDF.rulers.on(),
      hidden: document.querySelector('.ruler.rtop').hidden,
      quick: document.getElementById('qbtnRulers').classList.contains('on'),
    }));
    check(
      'Ctrl+R shows rulers beside the page; guides drag out of them, drawing snaps to them, back onto a ruler they go',
      rul.on &&
        rul.quick &&
        rul.clear &&
        rul.top.w > 200 &&
        rul.left.h > 200 &&
        made.join() === 'false,true' &&
        snapped.t === 'line' &&
        Math.abs(snapped.a[1] - snapped.gy) < 1 &&
        Math.abs(snapped.b[0] - snapped.gx) < 1 &&
        left.join() === 'false' &&
        !off.on &&
        off.hidden &&
        !off.quick,
      { rul, made, snapped, left, off },
    );

    /* narrow, the ribbon is the ribbon again */
    await page.setViewportSize({ width: 860, height: 900 });
    await page.waitForTimeout(300);
    const narrow = await page.evaluate(() => ({
      acro: document.body.classList.contains('acro'),
      under: document.getElementById('ribbon').previousElementSibling.id,
      shown: document.querySelectorAll('#ribbon > .rpan:not([hidden])').length,
    }));
    check(
      'on a narrow screen the ribbon is back under the bar, one panel at a time',
      !narrow.acro && narrow.under === 'bar' && narrow.shown === 1,
      narrow,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the ribbon's groups read by job ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    /* Edit shows the Page and Document panels together, down the left */
    const row = (pan) =>
      page.click('#ribEdit').then(() =>
        page.evaluate((id) => {
          const pan = document.getElementById(id);
          return [...pan.querySelectorAll(':scope > .grp')]
            .filter((g) => g.offsetParent)
            .map((g) =>
              [...g.children]
                .filter((x) => x.offsetParent)
                .map((x) => (x.classList.contains('tsep') ? '|' : x.dataset.label))
                .join(','),
            );
        }, pan),
      );
    const pageTab = await row('panPage');
    const docTab = await row('panDoc');
    check(
      'Page: turn and add or remove | Organize | other PDFs in | this one in parts | to JPG; Document: Print and Text, Compress and Properties',
      JSON.stringify(pageTab) ===
        JSON.stringify([
          'Rotate left,Rotate right,|,Add pages,Duplicate,Remove page',
          'Organize',
          'Merge,Insert',
          'Split,Extract pages',
          'Pages to JPG',
        ]) &&
        docTab.includes('Print,Text') &&
        docTab.includes('Compress,Properties'),
      { pageTab, docTab },
    );
    /* on a phone the Page tab's groups ride in the more-sheet: Duplicate and
       Split too now, and back in their order on the desktop */
    await page.setViewportSize({ width: 700, height: 900 });
    await page.waitForTimeout(400);
    const sheet = await page.evaluate(() =>
      [...document.querySelectorAll('#moreBody .btn')].map((x) => x.dataset.label),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(400);
    const back = await row('panPage');
    check(
      'on a phone Duplicate and Split are in the more-sheet; back on the desktop the groups are in their order',
      sheet.includes('Duplicate') &&
        sheet.includes('Split') &&
        JSON.stringify(back) === JSON.stringify(pageTab),
      {
        sheet: sheet.filter((l) => /Duplicate|Split/.test(l)),
        same: JSON.stringify(back) === JSON.stringify(pageTab),
      },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();

    /* started on a phone (as the Android app is): Extract is in the
       more-sheet before organize.js adds its groups */
    const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const phone = await pctx.newPage();
    const perr = [];
    phone.on('pageerror', (e) => perr.push(e.message));
    phone.on('console', (m) => m.type() === 'error' && perr.push(m.text()));
    await phone.goto(URL);
    await phone.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await phone.waitForTimeout(400);
    const psheet = await phone.evaluate(() =>
      [...document.querySelectorAll('#moreBody .btn')].map((x) => x.dataset.label),
    );
    await phone.setViewportSize({ width: 1440, height: 900 });
    await phone.waitForTimeout(400);
    const pback = await phone.evaluate(() =>
      [...document.querySelectorAll('#panPage > .grp')].map((g) => g.id),
    );
    check(
      'started on a phone: the Page groups are added without an error, and in their order on the desktop',
      !perr.length &&
        psheet.includes('Duplicate') &&
        psheet.includes('Split') &&
        JSON.stringify(pback) ===
          JSON.stringify(['navPage', 'grpPage', 'grpOrganize', 'grpCombine', 'grpExtract', 'grpImages']),
      { errors: perr, sheet: psheet.filter((l) => /Duplicate|Split/.test(l)), back: pback },
    );
    await pctx.close();
  }

  /* ---- High-DPI: a screen at 300% gets pages drawn at 3x, and a move to a
     screen of another density draws them again at its own ---- */
  {
    const dctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 3,
      serviceWorkers: 'block',
    });
    const page = await dctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await open(page, MIXED);
    /* how many bitmap pixels page 1 has for each pixel of its box */
    const ratio = () =>
      page.evaluate(() => {
        const X = window.ADDPDF,
          it = X.S.items[0];
        return {
          dpr: X.drawDpr(),
          screen: window.devicePixelRatio,
          ratio: +(it.canvas.width / it.box.offsetWidth).toFixed(2),
        };
      });
    const at3 = await ratio();
    /* the window moved to a screen at 150%: its density changes, and its
       size in CSS pixels with it */
    const cdp = await dctx.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1439,
      height: 900,
      deviceScaleFactor: 1.5,
      mobile: false,
    });
    await page
      .waitForFunction(
        () => {
          const X = window.ADDPDF,
            it = X.S.items[0];
          return X.drawDpr() === 1.5 && it.rendered && it.canvas.width / it.box.offsetWidth < 1.6;
        },
        null,
        { timeout: 20000 },
      )
      .catch(() => {});
    const at15 = await ratio();
    check(
      'a screen at 300% gets pages sharper than 2x, and a change of density draws them again at it',
      at3.dpr === 3 && at3.ratio > 2.05 && at15.dpr === 1.5 && Math.abs(at15.ratio - 1.5) < 0.1,
      { at3, at15 },
    );
    check('no errors on the page', errors.length === 0, errors);
    await dctx.close();
  }

  /* ---- tabs: a second PDF opens in a tab of its own ---- */
  {
    const tctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    await tctx.addInitScript(() => {
      window.ADDDOTS_NO_TABS = false;
      /* the tabs are the Windows app's: here, standing in for it */
      window.ADDDOTS_TABS = true;
    });
    const page = await tctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    await open(page, MIXED);
    await page.setInputFiles('#fileIn', COLUMNS);
    await page
      .waitForFunction(() => window.ADDPDF.tabs.list().length === 2, null, { timeout: 20000 })
      .catch(() => {});
    const frame = await tabFrame(page);
    let inTab = 0;
    if (frame) {
      await frame
        .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length > 0, null, { timeout: 30000 })
        .catch(() => {});
      inTab = await frame.evaluate(() => window.ADDPDF.S.items.length);
    }
    const tabs = await page.evaluate(() => window.ADDPDF.tabs.list());
    check(
      'a second PDF opens in its own tab, the first stays open',
      tabs.length === 2 &&
        inTab > 0 &&
        (await page.evaluate(() => window.ADDPDF.S.items.length)) === 60 &&
        !(await page.evaluate(() => document.getElementById('docTabs').hidden)),
      { tabs, inTab },
    );
    /* side by side (View > Windows): the pane clicked is the active tab, so
       Print and the rest of the top bar act on the document being worked on */
    {
      const activeId = () => page.evaluate(() => (window.ADDPDF.tabs.list().find((t) => t.active) || {}).id);
      const mid = (sel) =>
        page.evaluate((sel) => {
          const r = (
            sel ? document.querySelector('.app') : window.ADDPDF.tabs.frame(1)
          ).getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, sel);
      await page.evaluate(() => document.querySelector('.winopt[data-layout="2v"]').click());
      await page.waitForTimeout(800);
      let p = await mid(true);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(300);
      const left = await activeId();
      p = await mid(false);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(300);
      const right = await activeId();
      p = await mid(true);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(300);
      const back = await activeId();
      /* the second tab in view again afterwards, as the checks below expect */
      p = await mid(false);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(300);
      await page.evaluate(() => document.querySelector('.winopt[data-layout="1"]').click());
      await page.waitForTimeout(500);
      check(
        'side by side, the pane clicked is the active tab (Print acts on it)',
        left === 0 && right === 1 && back === 0,
        {
          left,
          right,
          back,
        },
      );
    }
    /* light or dark, switched in the second tab, changes the bar and the first too */
    const uiOf = async () => ({
      app: await page.evaluate(() => document.body.dataset.ui),
      tab: frame && (await frame.evaluate(() => document.body.dataset.ui)),
    });
    const ui0 = await uiOf();
    if (frame) await frame.evaluate(() => document.getElementById('btnUi').click());
    await page.waitForTimeout(300);
    const ui1 = await uiOf();
    check(
      'light or dark switched in a second tab changes every tab',
      ui1.tab !== ui0.tab && ui1.app === ui1.tab,
      { ui0, ui1 },
    );
    if (frame) await frame.evaluate(() => document.getElementById('btnUi').click());
    /* and the reading theme (Paper, Sepia, Night) the same way */
    if (frame) await frame.evaluate(() => document.getElementById('btnTheme').click());
    await page.waitForTimeout(300);
    const rt = {
      app: await page.evaluate(() => document.body.dataset.theme),
      tab: frame && (await frame.evaluate(() => document.body.dataset.theme)),
    };
    check(
      'the reading theme switched in a second tab changes every tab',
      rt.tab === 'sepia' && rt.app === 'sepia',
      rt,
    );
    if (frame) await frame.evaluate(() => [0, 1].forEach(() => document.getElementById('btnTheme').click()));
    await page.click('.dtab[data-id="0"]');
    check(
      'clicking a tab shows its document',
      await page.evaluate(() => document.getElementById('docFrames').hidden),
    );
    check('no errors on the page', errors.length === 0, errors);
    await tctx.close();
  }

  /* ---- the Bookmarks panel: the PDF's own outline as a tree, as Acrobat shows it ---- */
  {
    const d = await PDFDocument.create();
    for (let i = 0; i < 4; i++) d.addPage([400, 300]);
    const c = d.context;
    const root = c.nextRef();
    const sheets = c.nextRef();
    const entry = (title, parent, page, extra = {}) =>
      c.obj({
        Title: PDFLib.PDFHexString.fromText(title),
        Parent: parent,
        Dest: [d.getPage(page).ref, 'Fit'],
        ...extra,
      });
    const layout = c.register(entry('LAYOUT', sheets, 1));
    const sections = c.register(entry('SECTIONS', sheets, 2));
    c.lookup(layout).set(PDFName.of('Next'), sections);
    c.lookup(sections).set(PDFName.of('Prev'), layout);
    const notes = c.register(entry('Notes', root, 3, { Prev: sheets }));
    c.assign(
      sheets,
      entry('Sheets and Views', root, 0, { First: layout, Last: sections, Count: 2, Next: notes }),
    );
    c.assign(root, c.obj({ Type: 'Outlines', First: sheets, Last: notes, Count: 4 }));
    d.catalog.set(PDFName.of('Outlines'), root);
    const path = join(CORPUS_DIR, 'smoke-bookmarks.pdf');
    writeFileSync(path, await d.save());

    const { ctx, page, errors } = await fresh(browser);
    await open(page, path);
    await page.click('#sTabBookmarks');
    await page.waitForSelector('#bksTree .bks-go', { timeout: 10000 });
    const shown = await page.evaluate(() => ({
      open: !document.getElementById('rail').hidden && !document.getElementById('railBookmarks').hidden,
      others: Array.from(document.querySelectorAll('#rail > .rail-body'))
        .filter((b) => b.id !== 'railBookmarks' && !b.hidden)
        .map((b) => b.id),
      /* the entries that show: the first level opens, so its children do too */
      visible: Array.from(document.querySelectorAll('#bksTree .bks-go'))
        .filter((b) => b.offsetParent !== null)
        .map((b) => b.textContent),
    }));
    await page.click('#bksTree .bks-go >> text=SECTIONS');
    await page.waitForTimeout(600);
    const went = await page.evaluate(() => window.ADDPDF.S.current);
    /* folding the parent hides its children */
    await page.click('#bksTree li[aria-level="1"] .bks-tw');
    const folded = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#bksTree .bks-go'))
        .filter((b) => b.offsetParent !== null)
        .map((b) => b.textContent),
    );
    check(
      'Bookmarks opens a sidebar panel with the PDF bookmarks as a tree; a click goes to the page',
      shown.open &&
        shown.others.length === 0 &&
        shown.visible.join() === 'Sheets and Views,LAYOUT,SECTIONS,Notes' &&
        went === 3 &&
        folded.join() === 'Sheets and Views,Notes',
      { shown, went, folded },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- every mark stays editable once placed: select, move, scale ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    const drag = async (x1, y1, x2, y2) => {
      await page.mouse.move(x1, y1);
      await page.mouse.down();
      await page.mouse.move(x2, y2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(250);
    };
    const r = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      it.box.scrollIntoView({ block: 'start' });
      const b = it.anno.getBoundingClientRect();
      return { x: b.left, y: Math.max(b.top, 160) };
    });
    await page.waitForTimeout(300);
    const results = {};
    for (const [t, place] of [
      ['hlarea', () => drag(r.x + 80, r.y + 60, r.x + 220, r.y + 110)],
      ['ink', () => drag(r.x + 260, r.y + 60, r.x + 360, r.y + 130)],
      ['stamp', () => page.mouse.click(r.x + 150, r.y + 220)],
    ]) {
      await page.evaluate((t) => window.ADDPDF.setTool(t), t);
      await place();
      await page.waitForTimeout(250);
      const i = await page.evaluate(() => window.ADDPDF.S.items[0].shapes.length - 1);
      await page.evaluate(() => window.ADDPDF.setTool('select'));
      /* pick it up where it is drawn, and drag it */
      const box = () =>
        page.evaluate((i) => {
          const s = window.ADDPDF.S.items[0].shapes[i];
          let P = [];
          if (s.quads) s.quads.forEach((q) => P.push([q[0], q[1]], [q[2], q[3]]));
          else if (s.pts) P = s.pts;
          else P = [s.a, s.b];
          const xs = P.map((q) => q[0]),
            ys = P.map((q) => q[1]);
          return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        }, i);
      const at = await page.evaluate((i) => {
        const X = window.ADDPDF,
          it = X.S.items[0],
          s = it.shapes[i];
        const p = s.pts
          ? s.pts[Math.floor(s.pts.length / 2)]
          : s.quads
            ? [s.quads[0][0] + 4, s.quads[0][1] + 4]
            : [(s.a[0] + s.b[0]) / 2, s.a[1] + 2];
        const v = it.vp.convertToViewportPoint(p[0], p[1]);
        const b = it.anno.getBoundingClientRect();
        return [b.left + v[0] - it.off.left, b.top + v[1] - it.off.top];
      }, i);
      const b0 = await box();
      await drag(at[0], at[1], at[0] + 30, at[1] + 20);
      const b1 = await box();
      const selected = await page.evaluate((i) => !!window.ADDPDF.S.sel && window.ADDPDF.S.sel.i === i, i);
      /* the corner furthest down and right scales it */
      const k = await page.evaluate(() => {
        const ks = [...document.querySelectorAll('.anno .hnd .kn')].map((e) => e.getBoundingClientRect());
        const r = ks.sort((a, b) => b.x + b.y - (a.x + a.y))[0];
        return r ? [r.x + r.width / 2, r.y + r.height / 2] : null;
      });
      if (k) await drag(k[0], k[1], k[0] + 40, k[1] + 30);
      const b2 = await box();
      results[t] = {
        selected,
        moved: b1[0] !== b0[0],
        scaled: b2[2] - b2[0] > b1[2] - b1[0] + 1,
      };
      await page.keyboard.press('Escape');
    }
    check(
      'area highlight, pen and stamp: selected, moved and scaled after placing',
      Object.values(results).every((x) => x.selected && x.moved && x.scaled),
      results,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Save: the Save dialog, then the system's Save dialog for where ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    await page.evaluate(() => {
      window.__saved = null;
      /* the browser's own Save dialog, answered: a file in the folder picked */
      window.showSaveFilePicker = async (o) => {
        window.__asked = o.suggestedName;
        return {
          name: o.suggestedName,
          createWritable: async () => ({
            write: async (b) => (window.__saved = b.size || b.byteLength),
            close: async () => {},
          }),
        };
      };
    });
    await page.click('#btnQSave');
    const popover = await page.waitForSelector('#savePop:not([hidden])', { timeout: 10000 }).then(
      () => true,
      () => false,
    );
    await page.click('#saveGo');
    await page.waitForFunction(() => window.__saved, null, { timeout: 30000 }).catch(() => {});
    const q = await page.evaluate(() => ({
      asked: window.__asked,
      bytes: window.__saved,
      popover: !document.getElementById('savePop').hidden,
    }));
    check(
      'Save asks in the Save dialog, then the system Save dialog writes the PDF there, the dialog closed',
      popover && q.asked === 'smoke-mixed-60p-edited.pdf' && q.bytes > 1000 && !q.popover,
      Object.assign({ popoverFirst: popover }, q),
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- updates: what is new after one, and the apps hear of a newer build ---- */
  {
    const uctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    await uctx.addInitScript(() => {
      /* the Windows app, its desktop side answered here */
      window.ADDDOTS_HOST = {
        core: {
          invoke: async (cmd) => {
            if (cmd === 'open_store') window.__store = true;
            return cmd === 'launch_files' ? [] : null;
          },
        },
        event: { listen: async () => () => {} },
      };
    });
    await uctx.route('https://pdf.adddots.com/latest.js*', (r) =>
      r.fulfill({
        contentType: 'text/javascript',
        body:
          'window.ADDDOTS_LATEST = ' +
          JSON.stringify({ id: 'newer', time: Date.now() + 86400000, notes: ['A new tool'] }) +
          ';',
      }),
    );
    const page = await uctx.newPage();
    const errors = [];
    /* the update check's sandboxed frame (latest-frame.html) runs none of the
       app's scripts, but this test's start-up script and Playwright's
       service-worker block are put into it too, and fail there */
    page.on('pageerror', (e) => {
      if (!/sandboxed and lacks the 'allow-same-origin' flag/.test(e.message)) errors.push(e.message);
    });
    await page.goto(URL);
    /* the bell's own dot: unread build notes, lit without a click */
    await page
      .waitForFunction(
        () => {
          const d = document.querySelector('#abNews .abdot');
          return !!d && !d.hidden;
        },
        null,
        { timeout: 10000 },
      )
      .catch(() => {});
    const litForNotes = await page.evaluate(() => {
      const d = document.querySelector('#abNews .abdot');
      return !!d && !d.hidden;
    });
    /* its panel asks fresh, finds the newer build, and offers to take it */
    await page.click('#abNews');
    await page
      .waitForFunction(
        () => /available/.test((document.getElementById('abVerState') || {}).textContent || ''),
        null,
        { timeout: 15000 },
      )
      .catch(() => {});
    const panel = await page.evaluate(() => ({
      state: (document.getElementById('abVerState') || {}).textContent || '',
      goShown: !document.getElementById('abVerGo').hidden,
    }));
    await page.click('#abVerGo').catch(() => {});
    const store = await page.evaluate(() => window.__store === true);
    check(
      'the bell lights up for unread build notes and a newer build; its Update button opens the Store',
      litForNotes && /available/.test(panel.state) && panel.goShown && store,
      { litForNotes, panel, store },
    );
    check('no errors on the page', errors.length === 0, errors);
    await uctx.close();
  }

  /* ---- Merge PDFs joins every file picked into one document, never a tab each ---- */
  {
    const mctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    await mctx.addInitScript(() => {
      window.ADDDOTS_NO_TABS = false;
      /* the tabs are the Windows app's: here, standing in for it */
      window.ADDDOTS_TABS = true;
    });
    const page = await mctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
    let [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.click('.tcard[data-tool="merge"]'),
    ]);
    await chooser.setFiles([MIXED, COLUMNS]);
    await page
      .waitForFunction(() => window.ADDPDF.S.items.length > 60, null, { timeout: 30000 })
      .catch(() => {});
    await page.waitForTimeout(500);
    const one = await page.evaluate(() => ({
      pages: window.ADDPDF.S.items.length,
      tabs: window.ADDPDF.tabs.list().length,
      current: window.ADDPDF.S.current,
      fresh: window.ADDPDF.S.items.filter((it) => it.added).length,
    }));
    check(
      'Merge PDFs, nothing open: the files picked become one document, opened at page 1',
      one.pages > 60 && one.tabs === 1 && one.current === 1 && one.fresh === 0,
      one,
    );
    /* with a document open, the merged files open together in one new tab */
    await page.click('#btnHome');
    [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.click('.tcard[data-tool="merge"]'),
    ]);
    await chooser.setFiles([MIXED, COLUMNS]);
    await page
      .waitForFunction(() => window.ADDPDF.tabs.list().length === 2, null, { timeout: 20000 })
      .catch(() => {});
    const frame = await tabFrame(page);
    let inTab = 0;
    if (frame) {
      await frame
        .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length > 60, null, { timeout: 30000 })
        .catch(() => {});
      inTab = await frame.evaluate(() => window.ADDPDF.S.items.length);
    }
    const tabs = await page.evaluate(() => window.ADDPDF.tabs.list().length);
    check('Merge PDFs, a document open: one new tab holds them all', tabs === 2 && inTab === one.pages, {
      tabs,
      inTab,
    });
    check('no errors on the page', errors.length === 0, errors);
    await mctx.close();
  }

  /* ---- the Windows app's tabs, with the desktop side stood in for ----
     A PDF handed over with one open gets a tab; a tab moved to a window of
     its own takes its marks along, still editable; a tab saves through the
     window's connection, as bytes. (apps/electron/e2e.mjs drives the real
     app; this runs where it cannot.) */
  {
    const two = await (async () => {
      const out = [];
      for (const n of [3, 5]) {
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        for (let i = 0; i < n; i++) {
          d.addPage([595, 842]).drawText('Page ' + (i + 1) + ' engineer', {
            x: 40,
            y: 780,
            size: 20,
            font: f,
          });
        }
        out.push(Array.from(await d.save()));
      }
      return out;
    })();
    const dctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
    await dctx.addInitScript(([A, B]) => {
      window.ADDDOTS_NO_TABS = false;
      /* the tabs are the Windows app's: here, standing in for it */
      window.ADDDOTS_TABS = true;
      if (window.top !== window) return;
      /* pending: what the desktop side has been handed and no page has
         taken yet; launch_files takes it, each path once, as apps/electron does */
      const st = (window.__STUB = {
        calls: [],
        listeners: {},
        pending: /handoff=/.test(location.search) ? [] : ['C:/docs/a.pdf'],
      });
      const files = { 'C:/docs/a.pdf': A, 'C:/docs/b.pdf': B };
      window.ADDDOTS_HOST = {
        core: {
          invoke: async (cmd, args, opts) => {
            st.calls.push({ cmd, bytes: args instanceof Uint8Array, len: args && args.length });
            if (cmd === 'launch_files') return st.pending.splice(0);
            if (cmd === 'combine_files') return (st.combine = st.combine || []).splice(0);
            if (cmd === 'read_file') return new Uint8Array(files[args.path]).buffer;
            /* b.pdf stands for a big file: read a part at a time (core.js RANGED) */
            if (cmd === 'open_plan') {
              const big = /b\.pdf$/.test(args.path) || !!args.keep;
              if (!big) return { size: files[args.path].length, ranges: false, id: null };
              const id = (st.nextRange = (st.nextRange || 0) + 1);
              (st.ranged = st.ranged || {})[id] = args.path;
              return { size: files[args.path].length, ranges: true, id };
            }
            if (cmd === 'read_range') {
              st.reads = (st.reads || 0) + 1;
              const f = files[st.ranged[args.id]];
              return new Uint8Array(f.slice(args.offset, args.offset + args.len)).buffer;
            }
            if (cmd === 'range_close') return void (st.closed = (st.closed || 0) + 1);
            if (cmd === 'new_window') return void window.open('/?handoff=' + args.handoff, '_blank');
            if (cmd === 'save_file') {
              if (!(args instanceof Uint8Array)) throw new Error("expected the file's bytes");
              return 'C:/out/' + decodeURIComponent(opts.headers['x-name']);
            }
            return null;
          },
        },
        webviewWindow: {
          getCurrentWebviewWindow: () => ({ listen: (ev, fn) => void (st.listeners[ev] = fn) }),
        },
      };
    }, two);
    const errors = [];
    const page = await dctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page
      .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length === 3, null, { timeout: 20000 })
      .catch(() => {});
    await page.evaluate(() => {
      /* a second start of the app hands b.pdf over, as apps/electron does: kept, then announced */
      window.__STUB.pending.push('C:/docs/b.pdf');
      window.__STUB.listeners['open-files']({ payload: ['C:/docs/b.pdf'] });
    });
    const frameOf = () => page.frames().filter((f) => /[?&]tab=/.test(f.url()))[0];
    await page
      .waitForFunction(() => document.querySelector('.dtframe'), null, { timeout: 10000 })
      .catch(() => {});
    let inTab = 0;
    if (frameOf()) {
      await frameOf()
        .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length === 5, null, { timeout: 20000 })
        .catch(() => {});
      inTab = await frameOf().evaluate(() => window.ADDPDF.S.items.length);
    }
    const lazy = frameOf()
      ? await frameOf().evaluate(() => {
          const s = window.ADDPDF.S.sources[0];
          return { lazy: !!s.lazy, bytes: !!s.bytes, reads: window.parent.__STUB.reads || 0 };
        })
      : null;
    check(
      'Windows app: a big file handed over is read a part at a time, with no copy of it on the page',
      !!lazy && lazy.lazy && !lazy.bytes && lazy.reads > 0,
      lazy,
    );
    /* its text is not read in the background (pdf.js would keep every part
       read), and a search still reads it */
    let index = null;
    if (frameOf()) {
      const fr = frameOf();
      await fr.waitForTimeout(1500);
      const cached = await fr.evaluate(() => window.ADDPDF.S.textCache.size);
      await fr.evaluate(() => {
        if (document.getElementById('findIn').offsetParent === null)
          document.getElementById('btnFind').click();
      });
      await fr.fill('#findIn', 'engineer');
      await fr
        .waitForFunction(() => /match/.test(document.getElementById('hitCount').textContent), null, {
          timeout: 20000,
        })
        .catch(() => {});
      index = { cached, found: await fr.textContent('#hitCount') };
      await fr.fill('#findIn', '');
    }
    check(
      'Windows app: a big file read a part at a time is not indexed in the background, and Find still reads it',
      !!index && index.cached === 0 && /^5 matches/.test(index.found),
      index,
    );
    const host = await page.evaluate(() => window.ADDPDF.S.items.length);
    check('Windows app: a PDF handed over with one open gets a tab of its own', inTab === 5 && host === 3, {
      inTab,
      host,
    });

    await frameOf().evaluate(() => {
      window.ADDDOTS_CONFIG.requireSignIn = false;
      const A = window.ADDPDF;
      A.S.items[0].shapes.push({ t: 'rect', a: [60, 60], b: [200, 140], c: '#E2483D', w: 2 });
      A.drawShapes(A.S.items[0]);
    });
    /* something drawn and never saved: Save asks which kind of PDF first */
    await frameOf().click('#btnQSave');
    await frameOf().waitForSelector('#savePop:not([hidden])', { timeout: 10000 });
    await frameOf().click('#saveGo');
    await page
      .waitForFunction(() => window.__STUB.calls.some((c) => c.cmd === 'save_file'), null, { timeout: 20000 })
      .catch(() => {});
    const saved = await page.evaluate(() => window.__STUB.calls.filter((c) => c.cmd === 'save_file'));
    const after = await frameOf().evaluate(() => !!window.ADDPDF.S.sources[0].bytes);
    check(
      'Windows app: Save in a tab hands the app the file as bytes (a big one read whole, and let go of after)',
      saved.length === 1 && saved[0].bytes && saved[0].len > 1000 && !after,
      { saved, bytesKept: after },
    );

    const opened = dctx.waitForEvent('page', { timeout: 20000 });
    await page.locator('.dtab').nth(1).click({ button: 'right' });
    await page.locator('.dtmenu [data-a="win"]').click();
    const win = await opened.catch(() => null);
    let moved = null;
    if (win) {
      win.on('pageerror', (e) => errors.push(e.message));
      await win
        .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length === 5, null, { timeout: 20000 })
        .catch(() => {});
      moved = await win.evaluate(() => ({
        pages: window.ADDPDF.S.items.length,
        marks: window.ADDPDF.S.items[0] ? window.ADDPDF.S.items[0].shapes.length : 0,
        lazy: !!(window.ADDPDF.S.sources[0] && window.ADDPDF.S.sources[0].lazy),
      }));
    }
    const left = await page.evaluate(() => ({
      tabs: window.ADDPDF.tabs.list().length,
      frames: document.querySelectorAll('.dtframe').length,
      closed: window.__STUB.closed || 0,
    }));
    check(
      'Windows app: a tab moved to a new window takes its marks along, and leaves this one',
      !!moved &&
        moved.pages === 5 &&
        moved.marks === 1 &&
        moved.lazy &&
        left.tabs === 1 &&
        left.frames === 0 &&
        left.closed >= 1,
      { moved, left },
    );

    /* Explorer's "Combine files in Add Dots PDF" on b.pdf and a.pdf: two
       starts of the app, a moment apart, gathered into one list (sorted by
       name), b moved first, combined: one new tab with both, b's pages first */
    await page.evaluate(async () => {
      const st = window.__STUB;
      st.combine = ['C:/docs/b.pdf'];
      st.listeners['combine-files']({ payload: ['C:/docs/b.pdf'] });
      await new Promise((r) => setTimeout(r, 300));
      st.combine.push('C:/docs/a.pdf');
      st.listeners['combine-files']({ payload: ['C:/docs/a.pdf'] });
    });
    await page.waitForSelector('#cmbModal:not([hidden])', { timeout: 10000 }).catch(() => {});
    const listed = await page.evaluate(() =>
      [...document.querySelectorAll('#cmbList .cmbname')].map((e) => e.textContent),
    );
    await page.click('#cmbList button[data-a="up"][data-i="1"]');
    const reordered = await page.evaluate(() =>
      [...document.querySelectorAll('#cmbList .cmbname')].map((e) => e.textContent),
    );
    const tabsBefore = await page.evaluate(() => window.ADDPDF.tabs.list().length);
    await page.click('#cmbGo');
    await page
      .waitForFunction((n) => window.ADDPDF.tabs.list().length === n + 1, tabsBefore, { timeout: 20000 })
      .catch(() => {});
    const combinedFrame = await tabFrame(page, true);
    let combined = null;
    if (combinedFrame) {
      await combinedFrame
        .waitForFunction(() => window.ADDPDF && window.ADDPDF.S.items.length === 8, null, { timeout: 20000 })
        .catch(() => {});
      combined = await combinedFrame.evaluate(() => ({
        pages: window.ADDPDF.S.items.length,
        firstFrom: window.ADDPDF.S.items[0].src && window.ADDPDF.S.items[0].src.name,
      }));
    }
    check(
      "Windows app: Explorer's Combine gathers the PDFs picked, in order, and joins them in a tab of their own",
      listed.join() === 'a.pdf,b.pdf' &&
        reordered.join() === 'b.pdf,a.pdf' &&
        !!combined &&
        combined.pages === 8 &&
        /b\.pdf/.test(combined.firstFrom || ''),
      {
        listed,
        reordered,
        tabsBefore,
        combined,
        after: await page.evaluate(() => ({
          tabs: window.ADDPDF.tabs.list(),
          note: document.getElementById('cmbNote').textContent,
          modal: !document.getElementById('cmbModal').hidden,
          trace: window.ADDDOTS_DESKTOP,
        })),
      },
    );
    check('no errors on the page', errors.length === 0, errors);
    await dctx.close();
  }

  /* ---- Edit Object: a shape the PDF draws, lifted off the page, moved and saved ---- */
  {
    const d = await PDFDocument.create();
    const pg = d.addPage([595, 842]);
    pg.drawLine({
      start: { x: 320, y: 520 },
      end: { x: 520, y: 700 },
      thickness: 3,
      color: PDFLib.rgb(0, 0.5, 0),
    });
    pg.drawRectangle({ x: 60, y: 520, width: 200, height: 140, color: PDFLib.rgb(1, 0.85, 0.2) });
    const ectx = await browser.newContext({ viewport: { width: 1300, height: 900 }, acceptDownloads: true });
    const errors = [];
    const page = await ectx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.setInputFiles('#fileIn', {
      name: 'shapes.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await d.save()),
    });
    await page
      .waitForFunction(() => window.ADDPDF.S.items[0] && window.ADDPDF.S.items[0].rendered, null, {
        timeout: 20000,
      })
      .catch(() => {});
    await page.evaluate(() => window.ADDPDF.setTool('editobj'));
    const at = (x, y) =>
      page.evaluate(
        ([x, y]) => {
          const it = window.ADDPDF.S.items[0];
          const v = it.vp.convertToViewportPoint(x, y);
          const r = it.anno.getBoundingClientRect();
          return [r.left + v[0], r.top + v[1]];
        },
        [x, y],
      );
    const [lx, ly] = await at(420, 610);
    await page.mouse.move(lx, ly);
    await page.waitForSelector('.anno .eohl', { timeout: 5000 }).catch(() => {});
    const lit = await page.evaluate(() => !!document.querySelector('.anno .eohl'));
    await page.mouse.click(lx, ly);
    await page
      .waitForFunction(() => window.ADDPDF.S.items[0].shapes.length === 1 && window.ADDPDF.S.sel, null, {
        timeout: 10000,
      })
      .catch(() => {});
    const lifted = await page.evaluate(() => {
      const A = window.ADDPDF,
        it = A.S.items[0];
      return {
        marks: it.shapes.map((s) => s.t + ' ' + s.c),
        selected: !!A.S.sel,
        num: it.num,
        by: A.editedBy,
      };
    });
    check(
      'Edit Object: a line the PDF draws lights up and lifts off as an editable shape, read and cut in the save worker',
      lit && lifted.marks.join() === 'vpath #008000' && lifted.selected && lifted.by === 'worker',
      { lit, lifted },
    );
    await page.mouse.move(lx, ly);
    await page.mouse.down();
    await page.mouse.move(lx - 200, ly, { steps: 6 });
    await page.mouse.up();
    await page.evaluate(() => document.getElementById('btnSaveAs').click());
    await page.waitForTimeout(400);
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.click('#saveGo'),
    ]);
    const saved = await PDFDocument.load(readFileSync(await dl.path()));
    const E = await page.evaluate(() => !!window.ADDPDFEngine.pageShapes);
    /* the saved page's own shapes: the box, and the line once only, moved left */
    const shapes = await page.evaluate(
      async (b) => {
        const doc = await window.ADDPDF.PDFLib.PDFDocument.load(new Uint8Array(b));
        return window.ADDPDFEngine.pageShapes(doc, 0).map((s) => [s.stroke, Math.round(s.box[0])]);
      },
      Array.from(await saved.save()),
    );
    const lines = shapes.filter((s) => s[0] === '#008000');
    check(
      'Edit Object: the shape saves once, where it was moved to',
      E && lines.length === 1 && lines[0][1] < 300,
      {
        shapes,
      },
    );
    await page.evaluate(() => window.ADDPDF.undo());
    await page.evaluate(() => window.ADDPDF.undo());
    const back = await page.evaluate(() => ({
      marks: window.ADDPDF.S.items[0].shapes.length,
      src: window.ADDPDF.S.items[0].src.id,
    }));
    check('Edit Object: undo puts the page back as it was', back.marks === 0 && back.src === 1, back);
    check('no errors on the page', errors.length === 0, errors);
    await ectx.close();
  }

  /* ---- Edit Object, Text: a line the PDF writes, retyped; Esc puts one back ---- */
  {
    const d = await PDFDocument.create();
    const pg = d.addPage([595, 842]);
    const tr = await d.embedFont(StandardFonts.TimesRoman);
    pg.drawText('Total due: 1,200 USD', { x: 60, y: 700, size: 14, font: tr });
    pg.drawText('This line stays as it is.', { x: 60, y: 670, size: 14, font: tr });
    const tctx = await browser.newContext({ viewport: { width: 1300, height: 900 }, acceptDownloads: true });
    const errors = [];
    const page = await tctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    /* the thumbnail is checked below: the Pages panel open before the file,
       as it was when every file opened it (now shut until pressed) */
    await page.waitForSelector('#sTabPages', { state: 'attached' });
    await page.evaluate(() => window.ADDPDF.setRail(true));
    await page.setInputFiles('#fileIn', {
      name: 'text.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await d.save()),
    });
    await page
      .waitForFunction(() => window.ADDPDF.S.items[0] && window.ADDPDF.S.items[0].rendered, null, {
        timeout: 20000,
      })
      .catch(() => {});
    const at = (x, y) =>
      page.evaluate(
        ([x, y]) => {
          const it = window.ADDPDF.S.items[0];
          const v = it.vp.convertToViewportPoint(x, y);
          const r = it.anno.getBoundingClientRect();
          return [r.left + v[0], r.top + v[1]];
        },
        [x, y],
      );
    const pick = async (x, y) => {
      await page.evaluate(() => window.ADDPDF.setTool('editobj'));
      const [px, py] = await at(x, y);
      await page.mouse.move(px, py);
      await page.waitForSelector('.anno .eohl', { timeout: 5000 }).catch(() => {});
      await page.mouse.click(px, py);
      await page.waitForSelector('.texted .txed', { timeout: 10000 }).catch(() => {});
      return page.evaluate(() => {
        const ta = document.querySelector('.texted .txed');
        return ta ? ta.innerText.replace(/\n$/, '') : null;
      });
    };
    const first = await pick(120, 704);
    /* the retyped line as a page kept as a picture draws it (a thumbnail,
       Pages to JPG): at their size, in the page's own font as on screen */
    await page.evaluate(() => {
      const X = window.ADDPDF,
        draw = X.textArt;
      window.__kept = [];
      X.textArt = (it, s, vp) => {
        const got = draw(it, s, vp);
        if (vp !== it.vp) window.__kept.push({ scale: vp.scale, pageFont: !!got, text: s.text });
        return got;
      };
    });
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Total due: 950 USD');
    /* finish the edit. (A click at the page's (400, 300) used to do it, but
       only because that point lay below the window; on the page it is a
       click on blank paper, which lets go of the line, as it should.) */
    await page.keyboard.press('Control+Enter');
    /* on screen in the PDF's own font: the line as pdf.js draws it (editobj textArt) */
    const shown = await page
      .waitForFunction(
        () => {
          const im = document.querySelector('.anno image.pfart');
          return im && im.getBoundingClientRect().width > 50 ? true : null;
        },
        null,
        { timeout: 10000 },
      )
      .then(
        () => true,
        () => false,
      );
    /* no Done / Delete bar beside it; a click outside the pages' space (the
       status bar) lets go of it, as in Acrobat */
    const kept = await page.evaluate(() => ({
      bar: !!document.getElementById('toolChip'),
      selected: !!window.ADDPDF.S.sel,
    }));
    await page.click('#sbTotal');
    const letGo = await page.evaluate(() => !window.ADDPDF.S.sel);
    check(
      'Edit Object: no Done or Delete bar after editing; a click outside the pages lets go of the mark',
      !kept.bar && kept.selected && letGo,
      { kept, letGo },
    );
    const thumb = await page
      .waitForFunction(() => window.__kept.find((k) => k.scale < 0.5 && /950/.test(k.text)) || null, null, {
        timeout: 15000,
      })
      .then(
        (h) => h.jsonValue(),
        () => null,
      );
    await page.evaluate(() => {
      document.getElementById('btnJpg').click();
      document.getElementById('jpgRange').value = '1';
      document.getElementById('jpgRange').dispatchEvent(new Event('input', { bubbles: true }));
    });
    const [jpg] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.evaluate(() => document.getElementById('jpgGo').click()),
    ]);
    const exported = await page.evaluate(() =>
      window.__kept.filter((k) => k.scale >= 1 && /950/.test(k.text)),
    );
    await page.evaluate(() => document.getElementById('btnJpg').click());
    check(
      "Edit Object: the retyped line is in the PDF's own font on its thumbnail and in Pages to JPG",
      !!thumb && thumb.pageFont && exported.length > 0 && exported.every((k) => k.pageFont) && !!jpg,
      { thumb, exported },
    );
    /* drawn at many sizes at once, each started as the one before may be
       closing: every one arrives (they once refused each other, and the line
       stayed in the closest font, on the screen or its thumbnail, for good) */
    const artLost = await page.evaluate(async () => {
      const X = window.ADDPDF,
        it = X.S.items[0],
        s = it.shapes[0],
        vps = [],
        draws = [];
      for (let i = 0; i < 12; i++) {
        vps.push(it.page.getViewport({ scale: 0.31 + i * 0.07 }));
        draws.push(X.textArtReady(it, s, vps[i]));
        await new Promise((r) => setTimeout(r, 4 + (i % 4) * 5));
      }
      await Promise.all(draws);
      return vps.filter((vp) => !X.textArt(it, s, vp)).length;
    });
    check(
      'Edit Object: the retyped line drawn at many sizes at once is in its own font at all of them',
      artLost === 0,
      {
        artLost,
      },
    );
    const second = await pick(120, 674);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    const marks = await page.evaluate(() => window.ADDPDF.S.items[0].shapes.map((s) => s.text));
    await page.evaluate(() => {
      document.getElementById('saveFlat').checked = false;
      document.getElementById('btnSaveAs').click();
    });
    await page.waitForTimeout(400);
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.click('#saveGo'),
    ]);
    const saved = await page.evaluate(
      async (b) => {
        const L = window.ADDPDF.PDFLib;
        const doc = await L.PDFDocument.load(new Uint8Array(b));
        /* the page's own text, and the retyped line, saved as an editable text comment */
        const annots = doc.getPage(0).node.Annots();
        const notes = (annots ? annots.asArray() : [])
          .map((r) => doc.context.lookup(r))
          .map((a) => a && a.lookup && a.lookup(L.PDFName.of('Contents')))
          .filter(Boolean)
          .map((c) => c.decodeText());
        const lines = await window.ADDPDFEngine.pageTextLines(doc, 0);
        const re = lines.find((l) => /950/.test(l.text));
        return { texts: lines.map((l) => l.text).concat(notes), notes: notes.length, font: re && re.font };
      },
      Array.from(readFileSync(await dl.path())),
    );
    check(
      "Edit Object: the retyped line is shown, and saved as page text, in the PDF's own font (Times)",
      shown && saved.notes === 0 && /Times/.test(saved.font || ''),
      { shown, notes: saved.notes, font: saved.font },
    );
    const texts = saved.texts;
    check(
      'Edit Object: a line the PDF writes opens to retype, saves retyped, and Esc puts one back',
      first === 'Total due: 1,200 USD' &&
        second === 'This line stays as it is.' &&
        marks.join('|') === 'Total due: 950 USD' &&
        texts.includes('Total due: 950 USD') &&
        texts.includes('This line stays as it is.') &&
        !texts.some((t) => /1,200/.test(t)),
      { first, second, marks, texts },
    );
    check('no errors on the page', errors.length === 0, errors);
    await tctx.close();
  }

  /* ---- on the website (and the phone app), every tool is there: Edit
     Object, Convert and OCR open as in the Windows app, with no badge ---- */
  {
    const wctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    const errors = [];
    const page = await wctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(URL);
    await page.setInputFiles('#fileIn', join(CORPUS_DIR, 'small-text-12p.pdf'));
    await page
      .waitForFunction(() => window.ADDPDF.S.items.length > 0, null, { timeout: 20000 })
      .catch(() => {});
    const seen = await page.evaluate(() => {
      const X = window.ADDPDF;
      const out = { desktop: !!window.ADDDOTS_HOST };
      out.badges = ['tEditObj', 'tEditText', 'tEditShape', 'btnToWord', 'btnToCad', 'btnOcr'].filter((id) => {
        const b = document.getElementById(id);
        return !b || /winonly|Windows app/.test(b.className + ' ' + b.title);
      });
      document.getElementById('btnToWord').click();
      out.convert = !document.getElementById('cvModal').hidden;
      document.getElementById('cvModal').hidden = true;
      X.closePops();
      X.openOcr();
      out.ocr = !document.getElementById('ocrPop').hidden;
      X.closePops();
      document.getElementById('tEditObj').click();
      out.storeCard = !!document.getElementById('winOnly');
      return out;
    });
    await page.waitForTimeout(100);
    const tool = await page.evaluate(() => window.ADDPDF.S.tool);
    check(
      'website: Edit Object, Convert and OCR open here, with no Windows badge or Store card',
      !seen.desktop &&
        seen.badges.length === 0 &&
        seen.convert &&
        seen.ocr &&
        !seen.storeCard &&
        tool === 'editobj',
      { seen, tool },
    );
    check('no errors on the page', errors.length === 0, errors);
    await wctx.close();
  }

  /* ---- Photo: a picture selected shows Photo in Properties; its edits are
     settings beside the picture placed, live while a slider moves, one undo
     step each, saved in the PDF and kept editable in the editable PDF ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 1200;
      c.height = 800;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, 1200, 800);
      g.fillStyle = '#2f9e44';
      g.fillRect(0, 560, 1200, 240);
      g.fillStyle = '#e2483d';
      g.beginPath();
      g.arc(600, 380, 160, 0, 7);
      g.fill();
      const it = window.ADDPDF.S.items[0];
      it.shapes.push({
        t: 'image',
        id: 'ph1',
        url: c.toDataURL('image/jpeg', 0.92),
        a: [100, 450],
        b: [400, 650],
        c: '#1C1F24',
        w: 0,
      });
      window.ADDPDF.goTo(1);
      window.ADDPDF.drawShapes(it);
    });
    const ib = await page.locator('.ins-mk image').first().boundingBox();
    await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
    /* the Properties panel out on the right (open() showed the Pages) */
    await page.evaluate(() => document.getElementById('tabProps').click());
    await page.waitForTimeout(300);
    const shown = await page.evaluate(() => ({
      photo: !document.getElementById('mpPhoto').hidden,
      head: document.querySelector('#ppPhoto .pphd') && document.querySelector('#ppPhoto .pphd').textContent,
    }));
    const img = () =>
      page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'image');
        return {
          ph: s.ph || null,
          made: !!s.rend && s.rk === JSON.stringify(s.ph),
          a: s.a,
          b: s.b,
          url: s.url.length,
        };
      });
    const settle = () => page.evaluate(() => Promise.all(window.ADDPDF.beforeSave.map((f) => f())));
    const url0 = (await img()).url;
    const undo0 = await page.evaluate(() => window.ADDPDF.S.undo.length);
    /* a slider: live as it moves, then one undo step */
    for (const v of [10, 30, 45])
      await page.evaluate((v) => {
        const r = document.getElementById('ph_sat');
        r.value = v;
        r.dispatchEvent(new Event('input', { bubbles: true }));
      }, v);
    await page.waitForTimeout(300);
    const liveHref = await page.evaluate(
      () => document.querySelector('.ins-mk image').getAttribute('href').length,
    );
    await page.evaluate(() =>
      document.getElementById('ph_sat').dispatchEvent(new Event('change', { bubbles: true })),
    );
    await page.click('.phf[data-f="sepia"]');
    await page.click('#phRotR');
    await settle();
    const ed = await img();
    const undo1 = await page.evaluate(() => window.ADDPDF.S.undo.length);
    const w0 = 300,
      h0 = 200;
    check(
      'Photo: a picture selected shows Photo in Properties; a slider is live, then kept as a setting; filter and turn too',
      shown.photo &&
        shown.head === 'Photo' &&
        liveHref > 100 &&
        ed.ph &&
        ed.ph.adj.sat === 45 &&
        ed.ph.filter === 'sepia' &&
        ed.ph.rot === 90 &&
        ed.made &&
        ed.url === url0 &&
        Math.abs(ed.b[0] - ed.a[0] - h0) < 1 &&
        Math.abs(ed.b[1] - ed.a[1] - w0) < 1 &&
        undo1 === undo0 + 3,
      { shown, ed: { ph: ed.ph, made: ed.made }, undo0, undo1 },
    );
    /* undo and redo bring the settings back, and the picture made from them */
    await page.evaluate(() => document.getElementById('btnUndo').click());
    await page.waitForTimeout(300);
    await settle();
    const un = await img();
    await page.evaluate(() => document.getElementById('btnRedo').click());
    await page.waitForTimeout(300);
    await settle();
    const re = await img();
    check(
      'Photo: Undo takes the turn back, Redo brings it again, each with its picture',
      un.ph && !un.ph.rot && un.made && re.ph && re.ph.rot === 90 && re.made,
      { un: un.ph, re: re.ph },
    );
    /* the editable PDF, opened again: the same settings, still editable */
    const dl = page.waitForEvent('download');
    await page.evaluate(() =>
      window.ADDPDF.saveDoc('project', { download: true, name: 'photo-editable.pdf' }),
    );
    const file = await (await dl).path();
    await page.evaluate(() => (window.ADDPDF.isDirty = () => false));
    await page.setInputFiles('#fileIn', {
      name: 'photo-editable.pdf',
      mimeType: 'application/pdf',
      buffer: readFileSync(file),
    });
    await page
      .waitForFunction(
        () => window.ADDPDF.S.items[0] && window.ADDPDF.S.items[0].shapes.some((m) => m.t === 'image'),
        null,
        { timeout: 30000 },
      )
      .catch(() => {});
    await page.waitForTimeout(500);
    const back = await img().catch(() => null);
    check(
      'Photo: the editable PDF opens again with the picture placed and its settings, still editable',
      !!back && JSON.stringify(back.ph) === JSON.stringify(re.ph) && back.made && back.url === url0,
      { back: back && back.ph },
    );
    /* Original image: every edit taken away, the picture as placed */
    const ib2 = await page.locator('.ins-mk image').first().boundingBox();
    await page.mouse.click(ib2.x + ib2.width / 2, ib2.y + ib2.height / 2);
    await page.waitForTimeout(300);
    await page.click('#phOriginal');
    await settle();
    const orig = await img();
    check(
      'Photo: Original gives the picture back as it was placed',
      !orig.ph && !orig.made && orig.url === url0,
      orig.ph,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Image Trace (js/trace.js, js/tracecore.js): a picture traced in
     a worker, live as a setting changes, saved as vector paths (no picture
     in the file); Expand makes a group of editable paths, one undo step ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 600;
      c.height = 400;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, 600, 400);
      g.fillStyle = '#e2483d';
      g.beginPath();
      g.arc(160, 200, 110, 0, 7);
      g.fill();
      g.fillStyle = '#ffffff';
      g.beginPath();
      g.arc(160, 200, 50, 0, 7);
      g.fill();
      g.fillStyle = '#1f4ae0';
      g.fillRect(330, 90, 220, 220);
      const it = window.ADDPDF.S.items[0];
      it.shapes.push({
        t: 'image',
        id: 'tr1',
        url: c.toDataURL('image/png'),
        a: [100, 450],
        b: [400, 650],
        c: '#1C1F24',
        w: 0,
      });
      window.ADDPDF.goTo(1);
      window.ADDPDF.drawShapes(it);
    });
    const ib = await page.locator('.ins-mk image').first().boundingBox();
    await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
    await page.evaluate(() => document.getElementById('tabProps').click());
    await page.waitForTimeout(300);
    const shown = await page.evaluate(() => ({
      sec: !document.getElementById('mpTrace').hidden,
      head: document.querySelector('#ppTrace .pphd') && document.querySelector('#ppTrace .pphd').textContent,
      presets: [...document.querySelectorAll('#itrStartPreset option')].map((o) => o.textContent),
    }));
    const img = () =>
      page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'image');
        return s ? { p: s.trace && s.trace.p, stats: s.trace && s.trace.v && s.trace.v.stats } : null;
      });
    /* the trace that comes back for the settings asked, not the one shown till then */
    const lastV = () =>
      page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'image');
        window.__trV = s && s.trace ? s.trace.v : null;
      });
    const traced = (want) =>
      page
        .waitForFunction(
          (w) => {
            const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'image');
            return (
              s &&
              s.trace &&
              s.trace.v &&
              s.trace.v !== window.__trV &&
              s.trace.p.preset === w.preset &&
              s.trace.p.mode === w.mode
            );
          },
          want,
          { timeout: 30000 },
        )
        .catch(() => {});
    const undo0 = await page.evaluate(() => window.ADDPDF.S.undo.length);
    await lastV();
    await page.selectOption('#itrStartPreset', 'colors3');
    /* traced from the button on the bar beside the page */
    await page.click('#qtTrace');
    await traced({ preset: 'colors3', mode: 'color' });
    const t1 = await img();
    const drawn = await page.evaluate(() => document.querySelectorAll('.trace-mk path').length);
    /* a preset picked again: traced again, live */
    await lastV();
    await page.selectOption('#itrPreset', 'bwLogo');
    await traced({ preset: 'bwLogo', mode: 'bw' });
    const t2 = await img();
    const undo1 = await page.evaluate(() => window.ADDPDF.S.undo.length);
    check(
      'Image Trace: a picture selected shows Image Trace with every preset; it traces in Color, and again in Black and White',
      shown.sec &&
        shown.head === 'Image Trace' &&
        [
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
        ].every((n) => shown.presets.includes(n)) &&
        t1 &&
        t1.stats &&
        t1.stats.colors === 3 &&
        t1.stats.paths >= 3 &&
        drawn === t1.stats.paths &&
        t2 &&
        t2.stats &&
        t2.stats.colors <= 2 &&
        undo1 === undo0 + 2,
      {
        shown: { sec: shown.sec, head: shown.head, n: shown.presets.length },
        t1: t1 && t1.stats,
        t2: t2 && t2.stats,
        drawn,
        undo0,
        undo1,
      },
    );
    /* saved: paths, not pixels */
    const saved = async () => {
      const b = Uint8Array.from(
        await page.evaluate(async () =>
          Array.from(await window.ADDPDF.buildPdf(window.ADDPDF.S.items, new Map(), {})),
        ),
      );
      const doc = await PDFDocument.load(b);
      let images = 0;
      doc.context.enumerateIndirectObjects().forEach(([, o]) => {
        if (o instanceof PDFLib.PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
          images++;
      });
      const pg = doc.getPage(0);
      const cs = pg.node.Contents();
      const refs = cs instanceof PDFArray ? cs.asArray() : [pg.node.get(PDFName.of('Contents'))];
      let ops = '';
      for (const r of refs) {
        const st = doc.context.lookup(r);
        if (st instanceof PDFLib.PDFRawStream)
          ops += Buffer.from(decodePDFRawStream(st).decode()).toString('latin1');
      }
      return { images, curves: (ops.match(/ c\n/g) || []).length };
    };
    const pdf1 = await saved();
    check(
      'Image Trace: the saved PDF has the trace as vector paths, and no picture',
      pdf1.images === 0 && pdf1.curves > 10,
      pdf1,
    );
    /* Expand: a group of paths in the picture's place, selected, one undo step */
    await page.click('#itrExpand');
    await page.waitForTimeout(400);
    const ex = await page.evaluate(() => {
      const X = window.ADDPDF,
        it = X.S.items[0];
      const m = it.shapes.filter((s) => s.t === 'pen' || s.t === 'vpath');
      return {
        image: it.shapes.some((s) => s.t === 'image'),
        n: m.length,
        groups: new Set(m.map((s) => s.grp)).size,
        allGrouped: m.every((s) => s.grp != null),
        sel: X.selList().length,
        undo: X.S.undo.length,
      };
    });
    const pdf2 = await saved();
    await page.evaluate(() => document.getElementById('btnUndo').click());
    await page.waitForTimeout(300);
    const back = await img();
    check(
      "Image Trace: Expand makes a selected group of editable paths in the picture's place, saved the same; Undo brings the traced picture back",
      !ex.image &&
        ex.n === t2.stats.paths &&
        ex.groups === 1 &&
        ex.allGrouped &&
        ex.sel === ex.n &&
        ex.undo === undo1 + 1 &&
        pdf2.images === 0 &&
        pdf2.curves === pdf1.curves &&
        back &&
        back.p &&
        back.p.preset === 'bwLogo',
      { ex, pdf2, back: back && back.p && back.p.preset },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Menu > Insert (js/appbar.js): a submenu out to the right; Image
     puts any picture file (js/imgread.js: BMP and TIFF here) on the page on
     screen, as a PNG the saved PDF holds; PDF puts its pages after the page
     on screen ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, MIXED);
    await page.evaluate(() => window.ADDPDF.goTo(2));
    await page.waitForTimeout(400);
    const n0 = await page.evaluate(() => window.ADDPDF.S.items.length);
    /* a 4 x 2 BMP and the same as a TIFF: red left, blue right */
    const W = 4,
      H = 2,
      pix = (x) => (x < 2 ? [220, 40, 30] : [30, 70, 220]);
    const rowLen = Math.ceil((W * 3) / 4) * 4;
    const bmp = Buffer.alloc(54 + rowLen * H);
    bmp.write('BM', 0);
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(W, 18);
    bmp.writeInt32LE(H, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const [r, g, b] = pix(x);
        bmp.set([b, g, r], 54 + y * rowLen + x * 3);
      }
    const data = Buffer.from(Array.from({ length: W * H }, (_, i) => pix(i % W)).flat());
    const tags = [
      [256, 3, W],
      [257, 3, H],
      [258, 3, 8],
      [259, 3, 1],
      [262, 3, 2],
      [273, 4, 0],
      [277, 3, 3],
      [278, 3, H],
      [279, 4, data.length],
    ];
    const tif = Buffer.alloc(8 + 2 + tags.length * 12 + 4 + data.length);
    tif.write('II', 0);
    tif.writeUInt16LE(42, 2);
    tif.writeUInt32LE(8, 4);
    tif.writeUInt16LE(tags.length, 8);
    const dataAt = 8 + 2 + tags.length * 12 + 4;
    tags.forEach(([t, ty, v], i) => {
      const e = 10 + i * 12;
      tif.writeUInt16LE(t, e);
      tif.writeUInt16LE(ty, e + 2);
      tif.writeUInt32LE(1, e + 4);
      if (ty === 3) tif.writeUInt16LE(v, e + 8);
      else tif.writeUInt32LE(t === 273 ? dataAt : v, e + 8);
    });
    data.copy(tif, dataAt);
    const menuTo = async (which) => {
      await page.click('#abMenu');
      await page.waitForTimeout(150);
      await page.hover('.abpop .abitem.absubt');
      await page.waitForTimeout(200);
      const sub = await page.evaluate(() => {
        const a = document.querySelector('.abpop .abitem.absubt').getBoundingClientRect();
        const p = document.querySelector('.abpop.absub');
        const r = p && p.getBoundingClientRect();
        return p
          ? {
              items: [...p.querySelectorAll('.abitem')].map((b) => b.textContent),
              right: r.left >= a.right - 4,
            }
          : null;
      });
      const [fc] = await Promise.all([
        page.waitForEvent('filechooser'),
        page
          .locator('.abpop.absub .abitem')
          .filter({ hasText: new RegExp('^' + which.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') })
          .click(),
      ]);
      return { sub, fc };
    };
    const { sub, fc } = await menuTo('Image…');
    await fc.setFiles([
      { name: 'a.bmp', mimeType: 'image/bmp', buffer: bmp },
      { name: 'b.tif', mimeType: 'image/tiff', buffer: tif },
    ]);
    await page
      .waitForFunction(
        () => window.ADDPDF.S.items[1].shapes.filter((m) => m.t === 'image').length === 2,
        null,
        { timeout: 10000 },
      )
      .catch(() => {});
    const placed = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[1];
      return it.shapes
        .filter((m) => m.t === 'image')
        .map((m) => ({ png: m.url.startsWith('data:image/png'), iw: m.iw, ih: m.ih }));
    });
    const b = Uint8Array.from(
      await page.evaluate(async () =>
        Array.from(await window.ADDPDF.buildPdf([window.ADDPDF.S.items[1]], new Map(), {})),
      ),
    );
    const doc = await PDFDocument.load(b);
    let images = 0;
    doc.context.enumerateIndirectObjects().forEach(([, o]) => {
      if (o instanceof PDFLib.PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
        images++;
    });
    check(
      'Menu > Insert: a submenu out to the right with Image, PDF and PDF as new pages; Image puts BMP and TIFF on the page on screen, saved in the PDF',
      sub &&
        sub.right &&
        JSON.stringify(sub.items) === JSON.stringify(['Image…', 'PDF…', 'PDF as new pages…']) &&
        placed.length === 2 &&
        placed.every((p) => p.png && p.iw === W && p.ih === H) &&
        images >= 1,
      { sub, placed, images },
    );
    /* Insert > PDF: a one-page PDF, after page 2 */
    const one = await PDFDocument.create();
    one.addPage([300, 200]);
    const { fc: fc2 } = await menuTo('PDF as new pages…');
    await fc2.setFiles({
      name: 'one.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await one.save()),
    });
    await page
      .waitForFunction((n) => window.ADDPDF.S.items.length === n + 1, n0, { timeout: 15000 })
      .catch(() => {});
    const after = await page.evaluate(() => window.ADDPDF.S.items.map((it) => it.src && it.src.name));
    check(
      'Menu > Insert > PDF as new pages: its pages go in after the page on screen',
      after.length === n0 + 1 && after[2] === 'one.pdf',
      {
        n0,
        at: after.indexOf('one.pdf'),
      },
    );
    /* a PDF of several pages: which pages, picked first (js/pagepick.js) */
    const four = await PDFDocument.create();
    for (let i = 0; i < 4; i++) four.addPage([300, 400]);
    const { fc: fc3 } = await menuTo('PDF as new pages…');
    await fc3.setFiles({
      name: 'four.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await four.save()),
    });
    await page.waitForSelector('#pagePickDlg:not([hidden])', { timeout: 10000 }).catch(() => {});
    const asked = await page.evaluate(() => document.querySelectorAll('#pagePickDlg .ppkpg.on').length);
    await page.fill('#pagePickDlg .ppkrange', '1, 3-4');
    await page.click('#pagePickDlg .ppkpg[data-n="4"]');
    const btn = await page.textContent('#ppkGo');
    await page.click('#ppkGo');
    await page
      .waitForFunction((n) => window.ADDPDF.S.items.length === n + 3, n0, { timeout: 15000 })
      .catch(() => {});
    const got = await page.evaluate(() =>
      window.ADDPDF.S.items.filter((it) => it.src && it.src.name === 'four.pdf').map((it) => it.num),
    );
    check(
      'Menu > Insert > PDF as new pages, of several: its pages to pick, all to start; typed and clicked, only those go in',
      asked === 4 && btn === 'Insert 2 pages' && JSON.stringify(got) === JSON.stringify([1, 3]),
      { asked, btn, got },
    );
    /* Insert > PDF: two of its pages placed on the page on screen, as
       pictures are, selected together; saved as those pages in vector */
    const n1 = await page.evaluate(() => window.ADDPDF.S.items.length);
    const cur = await page.evaluate(() => window.ADDPDF.S.current);
    const twoText = await PDFDocument.create();
    const hf = await twoText.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 3; i++)
      twoText.addPage([300, 200]).drawText('Placed ' + i, { x: 20, y: 90, size: 28, font: hf });
    const { fc: fc4 } = await menuTo('PDF…');
    await fc4.setFiles({
      name: 'three.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await twoText.save()),
    });
    await page.waitForSelector('#pagePickDlg:not([hidden])', { timeout: 10000 }).catch(() => {});
    await page.fill('#pagePickDlg .ppkrange', '1, 3');
    await page.click('#ppkGo');
    await page
      .waitForFunction(
        (c) => window.ADDPDF.S.items[c - 1].shapes.filter((m) => m.t === 'image' && m.pdf).length === 2,
        cur,
        {
          timeout: 15000,
        },
      )
      .catch(() => {});
    const placedPdf = await page.evaluate((c) => {
      const X = window.ADDPDF,
        it = X.S.items[c - 1];
      const m = it.shapes.filter((s) => s.t === 'image' && s.pdf);
      return {
        n: m.length,
        pages: X.S.items.length,
        sel: X.selList().length,
        wide: m.map((s) => Math.round((Math.abs(s.b[0] - s.a[0]) / Math.abs(s.b[1] - s.a[1])) * 100) / 100),
      };
    }, cur);
    const pb = Uint8Array.from(
      await page.evaluate(
        async (c) => Array.from(await window.ADDPDF.buildPdf([window.ADDPDF.S.items[c - 1]], new Map(), {})),
        cur,
      ),
    );
    const pdoc = await PDFDocument.load(pb);
    let forms = 0,
      words = 0;
    pdoc.context.enumerateIndirectObjects().forEach(([, o]) => {
      if (o instanceof PDFLib.PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Form')) {
        forms++;
        if (/Tj|TJ/.test(Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'))) words++;
      }
    });
    check(
      'Menu > Insert > PDF: the pages picked are placed on the page on screen as objects, selected, saved in vector with their text',
      placedPdf.n === 2 &&
        placedPdf.pages === n1 &&
        placedPdf.sel === 2 &&
        placedPdf.wide.every((r) => r === 1.5) &&
        words >= 2,
      { placedPdf, forms, words },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- pixel selection (js/pxsel.js): Marquee, Lasso and Selection
     flyouts; the Magic Wand and Rectangular Marquee select a photo's
     pixels; Delete takes them away (a setting, undone), Ctrl+J makes a new
     photo of them in place ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 400;
      c.height = 300;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, 400, 300);
      g.fillStyle = '#e2483d';
      g.beginPath();
      g.arc(200, 150, 70, 0, 7);
      g.fill();
      const it = window.ADDPDF.S.items[0];
      it.shapes.push({
        t: 'image',
        id: 'px1',
        url: c.toDataURL('image/png'),
        a: [100, 400],
        b: [400, 625],
        c: '#000',
        w: 0,
      });
      window.ADDPDF.goTo(1);
      window.ADDPDF.drawShapes(it);
    });
    const spot = (fx, fy) =>
      page.evaluate(
        ([fx, fy]) => {
          const r = window.ADDPDF.S.items[0].anno.querySelector('.ins-mk image').getBoundingClientRect();
          return [r.left + fx * r.width, r.top + fy * r.height];
        },
        [fx, fy],
      );
    const info = () => page.evaluate(() => window.ADDPDF.pxSel && window.ADDPDF.pxSel.get());
    const settle = () => page.evaluate(() => Promise.all(window.ADDPDF.beforeSave.map((f) => f())));
    const groups = await page.evaluate(() =>
      ['pxmarquee', 'pxlasso', 'pxselect'].every((g) => !!document.getElementById('qg-' + g)),
    );
    /* the Photo tab, after Draw: its panel holds them all */
    await page.click('#ribPhoto');
    await page.waitForTimeout(300);
    const tab = await page.evaluate(() => ({
      order: [...document.querySelectorAll('#ribTabs .tab')]
        .filter((t) => t.offsetParent)
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
        .map((t) => t.textContent),
      heads: [...document.querySelectorAll('#panPhoto .grp')].map((g) => g.dataset.head),
      tools: document.querySelectorAll('#grpPixSel .btn').length,
      shown: !document.getElementById('panPhoto').hidden,
    }));
    check(
      'the Photo tab sits after Draw; its panel lists the photo actions and the pixel tools',
      tab.order.indexOf('Photo') === tab.order.indexOf('Draw') + 1 &&
        tab.heads.join() === 'Add photo,Selected photos,Select pixels,Selected pixels,Paths' &&
        tab.tools === 7 &&
        tab.shown,
      tab,
    );
    /* the bar beside the page is the photo toolbar while the Photo tab is open */
    const railOf = () =>
      page.evaluate(() =>
        [...document.getElementById('quickRail').children]
          .filter((c) => c.offsetParent && c.id)
          .map((c) => c.id),
      );
    const photoBar = await railOf();
    await page.click('#qtMode');
    await page.waitForTimeout(300);
    const drawBar = await railOf();
    await page.click('#qtMode');
    await page.waitForTimeout(300);
    check(
      'two toolbars: the photo tools while the Photo tab is open, the drawing tools anywhere else, switched from the top of the bar',
      photoBar.includes('qg-pxmarquee') &&
        photoBar.includes('qtPhotoAdd') &&
        photoBar.includes('qg-pen') &&
        photoBar.includes('qg-pxpath') &&
        !photoBar.includes('qg-shapes') &&
        drawBar.includes('qg-pen') &&
        !drawBar.includes('qg-pxmarquee') &&
        !drawBar.includes('qg-pxpath') &&
        (await page.evaluate(() => document.body.classList.contains('photo-ws'))),
      { photoBar, drawBar },
    );
    await page.click('#tPx_pxwand');
    let p = await spot(0.5, 0.5);
    await page.mouse.click(p[0], p[1]);
    await page.waitForTimeout(500);
    const wand = await info();
    const ants = await page.evaluate(() => document.querySelectorAll('image.pxants').length);
    await page.keyboard.press('Delete');
    await settle();
    const gone = await page.evaluate(() => {
      const s = window.ADDPDF.S.items[0].shapes.find((m) => m.id === 'px1');
      return !!(s.ph && s.ph.ops && s.ph.ops.length === 1 && s.ph.ops[0].k === 'erase' && s.rend);
    });
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(500);
    const back = await page.evaluate(() => !window.ADDPDF.S.items[0].shapes.find((m) => m.id === 'px1').ph);
    check(
      'pixel selection: Marquee, Lasso and Selection flyouts; the Magic Wand takes the disc, in marching ants; Delete takes it away; Undo brings it back',
      groups && wand && wand.count > 14500 && wand.count < 16300 && ants === 1 && gone && back,
      { groups, wand, ants, gone, back },
    );
    /* the Rectangular Marquee, then Ctrl+J: a new photo of those pixels in place */
    await page.evaluate(() => window.ADDPDF.setTool('pxrect'));
    const a = await spot(0, 0),
      b = await spot(0.5, 1);
    await page.mouse.move(a[0], a[1]);
    await page.mouse.down();
    await page.mouse.move(b[0], b[1], { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const half = await info();
    await page.keyboard.press('Control+j');
    await page.waitForTimeout(800);
    const made = await page.evaluate(() => {
      const sh = window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'image');
      return sh.length === 2 ? { iw: sh[1].iw, w: sh[1].b[0] - sh[1].a[0], x: sh[1].a[0] } : null;
    });
    check(
      'pixel selection: the Rectangular Marquee takes the left half; Ctrl+J makes a new photo of it in place',
      !!half &&
        Math.abs(half.count - 60000) < 1500 &&
        !!made &&
        Math.abs(made.w - 150) < 2 &&
        Math.abs(made.x - 100) < 1.5,
      { half, made },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- the Pen on the Photo tab (js/pen.js, js/photopath.js): a work
     path of curves, closed on its first point, made a selection with
     Ctrl+Enter exactly along its Béziers, in marching ants; the path kept
     and never painted; Add, Subtract, Delete, Undo, Ctrl+drag moves the
     pixels; Path Selection moves the whole path ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 400;
      c.height = 300;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, 400, 300);
      g.fillStyle = '#e2483d';
      g.beginPath();
      g.arc(200, 150, 70, 0, 7);
      g.fill();
      const it = window.ADDPDF.S.items[0];
      it.shapes.push({
        t: 'image',
        id: 'pp1',
        url: c.toDataURL('image/png'),
        a: [100, 400],
        b: [400, 625],
        c: '#000',
        w: 0,
      });
      window.ADDPDF.goTo(1);
      window.ADDPDF.drawShapes(it);
    });
    await page.click('#ribPhoto');
    await page.waitForTimeout(300);
    const spot = (fx, fy) =>
      page.evaluate(
        ([fx, fy]) => {
          const r = window.ADDPDF.S.items[0].anno.querySelector('.ins-mk image').getBoundingClientRect();
          return [r.left + fx * r.width, r.top + fy * r.height];
        },
        [fx, fy],
      );
    const info = () => page.evaluate(() => window.ADDPDF.pxSel.get());
    await page.keyboard.press('p');
    /* four points round the disc: two dragged (smooth), two clicked (corners) */
    const pts = [
      [0.5, 0.15],
      [0.8, 0.5],
      [0.5, 0.85],
      [0.2, 0.5],
    ];
    for (let k = 0; k < pts.length; k++) {
      const p = await spot(pts[k][0], pts[k][1]);
      await page.mouse.move(p[0], p[1]);
      await page.mouse.down();
      if (k % 2 === 0) await page.mouse.move(p[0] + (k ? -60 : 60), p[1], { steps: 5 });
      await page.mouse.up();
    }
    /* the Hand borrowed with Space mid-path: the path carries on */
    await page.keyboard.down(' ');
    await page.keyboard.up(' ');
    const carried = await page.evaluate(
      () => window.ADDPDF.penEdit.drawing() && window.ADDPDF.S.tool === 'pen',
    );
    const first = await spot(0.5, 0.15);
    await page.mouse.click(first[0], first[1]);
    await page.waitForTimeout(200);
    const path = await page.evaluate(() => {
      const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'pen');
      return (
        s && {
          wp: s.wp,
          n: (s.pts.length - 1) / 3,
          closed: window.ADDPDF.penClosed(s),
          ws: document.body.classList.contains('photo-ws'),
        }
      );
    });
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(800);
    const made = await info();
    const ants = await page.evaluate(() => document.querySelectorAll('image.pxants').length);
    /* the same path filled independently, in the photo's own pixels */
    const exact = await page.evaluate(() => {
      const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'pen');
      const c = document.createElement('canvas');
      c.width = 400;
      c.height = 300;
      const g = c.getContext('2d');
      const P = s.pts.map((q) => [((q[0] - 100) / 300) * 400, ((625 - q[1]) / 225) * 300]);
      g.beginPath();
      g.moveTo(P[0][0], P[0][1]);
      for (let i = 1; i + 2 < P.length; i += 3)
        g.bezierCurveTo(P[i][0], P[i][1], P[i + 1][0], P[i + 1][1], P[i + 2][0], P[i + 2][1]);
      g.closePath();
      g.fill();
      const a = g.getImageData(0, 0, 400, 300).data;
      let n = 0;
      for (let i = 3; i < a.length; i += 4) if (a[i] >= 128) n++;
      return n;
    });
    check(
      'Photo Pen: a closed curved work path, made a selection with Ctrl+Enter along its exact Béziers, in marching ants',
      carried &&
        !!path &&
        path.wp === 1 &&
        path.n === 4 &&
        path.closed &&
        path.ws &&
        !!made &&
        Math.abs(made.count - exact) <= 2 &&
        made.soft &&
        ants === 1,
      { carried, path, made, exact, ants },
    );
    await page.keyboard.press('Delete');
    await page.waitForTimeout(600);
    const erased = await page.evaluate(
      () => !!window.ADDPDF.S.items[0].shapes.find((m) => m.id === 'pp1').ph,
    );
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(500);
    const back = await page.evaluate(() => {
      const sh = window.ADDPDF.S.items[0].shapes;
      return !sh.find((m) => m.id === 'pp1').ph && sh.filter((m) => m.t === 'pen' && m.wp).length === 1;
    });
    await page.keyboard.press('Control+Shift+I');
    await page.waitForTimeout(300);
    const inv = await info();
    await page.keyboard.press('Control+d');
    const none = await info();
    check(
      'Photo Pen: Delete takes the selected pixels away, Undo brings them back with the path; Inverse; Deselect',
      erased && back && !!inv && Math.abs(inv.count + made.count - 120000) < 300 && none === null,
      { erased, back, inv, none },
    );
    /* a second path over the left half: subtracted, then added */
    for (const q of [
      [0.02, 0.02],
      [0.5, 0.02],
      [0.5, 0.98],
      [0.02, 0.98],
      [0.02, 0.02],
    ]) {
      const p = await spot(q[0], q[1]);
      await page.mouse.click(p[0], p[1]);
    }
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      window.ADDPDF.penEdit.selectPaths(it, [it.shapes.findIndex((m) => m.t === 'pen')]);
    });
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      window.ADDPDF.penEdit.selectPaths(it, [it.shapes.length - 1]);
    });
    await page.keyboard.press('Control+Alt+Enter');
    await page.waitForTimeout(400);
    const sub = await info();
    check(
      'Photo Pen: Ctrl+Alt+Enter takes a second path away from the selection',
      !!sub && Math.abs(sub.count - made.count / 2) < 300,
      { sub, whole: made.count },
    );
    /* Ctrl+drag inside the selection moves the pixels; one undo puts them back */
    const a = await spot(0.65, 0.5),
      b = await spot(0.4, 0.8);
    await page.keyboard.down('Control');
    await page.mouse.move(a[0], a[1]);
    await page.mouse.down();
    await page.mouse.move(b[0], b[1], { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Control');
    await page.waitForTimeout(1000);
    const moved = await page.evaluate(() => {
      const sh = window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'image');
      return { n: sh.length, holed: !!sh[0].ph, below: sh.length === 2 && sh[1].a[1] < 400 };
    });
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(500);
    const unmoved = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.filter((m) => m.t === 'image').length,
    );
    /* Path Selection (A) drags the whole path; Select never picks it; the saved page draws none of it */
    await page.keyboard.press('a');
    const p0 = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'pen').pts[0][0],
    );
    const on = await spot(0.8, 0.5);
    await page.mouse.move(on[0], on[1]);
    await page.mouse.down();
    await page.mouse.move(on[0] + 30, on[1], { steps: 5 });
    await page.mouse.up();
    const p1 = await page.evaluate(
      () => window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'pen').pts[0][0],
    );
    const picked = await page.evaluate(() => {
      const X = window.ADDPDF,
        it = X.S.items[0];
      X.setTool('select');
      X.setGroup(
        it,
        it.shapes.map((_, i) => i),
      );
      return X.selList().some((i) => it.shapes[i].t === 'pen');
    });
    check(
      'Photo Pen: Ctrl+drag moves the selected pixels, undone in one step; Path Selection moves the whole path; Select never picks a work path',
      moved.n === 2 && moved.holed && moved.below && unmoved === 1 && p1 - p0 > 5 && !picked,
      { moved, unmoved, p0, p1, picked },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- Save as Image (js/imgexport.js): JPG, PNG, WebP, TIFF, BMP from the Save dialog ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    const saveAs = async (type, pages) => {
      await page.evaluate(() => window.ADDPDF.openSaveDialog(document.getElementById('btnSaveAs')));
      await page.check('input[name="saveFmt"][value="image"]');
      await page.click('input[name="saveImgType"][value="' + type + '"] + span');
      await page.selectOption('#saveImgPages', pages);
      await page.selectOption('#saveImgDpi', '96');
      const dl = page.waitForEvent('download', { timeout: 30000 });
      await page.click('#saveGo');
      const d = await dl;
      return { file: d.suggestedFilename(), bytes: readFileSync(await d.path()) };
    };
    const png = await saveAs('png', 'cur');
    const bmp = await saveAs('bmp', 'cur');
    const tif = await saveAs('tiff', 'all');
    let ifds = 0;
    for (
      let off = tif.bytes.readUInt32LE(4);
      off;
      off = tif.bytes.readUInt32LE(off + 2 + tif.bytes.readUInt16LE(off) * 12)
    )
      ifds++;
    check(
      'Save as Image: PNG and BMP of this page, and every page in one multi-page TIFF',
      png.file.endsWith('.png') &&
        png.bytes.subarray(0, 4).toString('hex') === '89504e47' &&
        bmp.file.endsWith('.bmp') &&
        bmp.bytes.subarray(0, 2).toString() === 'BM' &&
        tif.file.endsWith('.tif') &&
        tif.bytes.subarray(0, 4).toString('hex') === '49492a00' &&
        ifds === 2,
      { png: png.file, bmp: bmp.file, tif: tif.file, ifds },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }
  /* ---- EXIF orientation baking (js/imgread.js uprightJpeg): a JPEG with
     Orientation 1 (normal, or none at all) is never recompressed — its own
     bytes come back untouched — while one actually carrying Orientation 3
     (a plain 180, needing no left/right-vs-top/bottom bookkeeping to tell
     apart from a flip) comes back decoded — the browser's own EXIF-aware
     decode is what turns it, uprightJpeg itself does no turning of its own
     — and redrawn once, at its own size, with no EXIF of its own left to
     turn it again. uprightJpeg's orientation argument only says whether a
     turn is worth re-encoding for at all, so the turn here has to be a real
     tag on the file, the same as a phone or camera would write, not just
     the argument on its own. The two orientations this exercises are as
     different from each other as the eight get: one that changes nothing
     and one that changes everything but the dimensions, between them worth
     more than testing the same "decode normally" path eight times over —
     the real end-to-end check, with a turn that does swap the dimensions
     (Orientation 6), follows next. ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    const dataUrl = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 60;
      c.height = 40;
      const g = c.getContext('2d');
      g.fillStyle = '#2f9e44';
      g.fillRect(0, 0, 60, 40);
      g.fillStyle = '#e2483d';
      g.fillRect(0, 0, 30, 40);
      return c.toDataURL('image/jpeg', 0.95);
    });
    const rawJpeg = Buffer.from(dataUrl.split(',')[1], 'base64');
    /* a minimal EXIF APP1 segment (big-endian TIFF), one tag: Orientation */
    function exifApp1(orientation) {
      const tiff = [
        0x4d,
        0x4d,
        0x00,
        0x2a,
        0x00,
        0x00,
        0x00,
        0x08,
        0x00,
        0x01,
        0x01,
        0x12,
        0x00,
        0x03,
        0x00,
        0x00,
        0x00,
        0x01,
        0x00,
        orientation & 0xff,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
      ];
      const body = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
      const len = body.length + 2;
      return Buffer.from([0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...body]);
    }
    const turnedJpeg = Buffer.concat([rawJpeg.subarray(0, 2), exifApp1(3), rawJpeg.subarray(2)]);
    const results = await page.evaluate(
      async ({ rawB64, turnedB64 }) => {
        const R = window.ADDPDF_IMGREAD;
        const toFile = (b64, name) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          return new File([bytes], name, { type: 'image/jpeg' });
        };
        const rawFile = toFile(rawB64, 'o.jpg');
        const turnedFile = toFile(turnedB64, 't.jpg');
        const untouched = await R._.uprightJpeg(rawFile, 1);
        const turned = await R._.uprightJpeg(turnedFile, 3);
        const pixel = (url, fx, fy) =>
          new Promise((res, rej) => {
            const im = new Image();
            im.onload = () => {
              const c = document.createElement('canvas');
              c.width = im.naturalWidth;
              c.height = im.naturalHeight;
              const d = c.getContext('2d');
              d.drawImage(im, 0, 0);
              res(
                Array.from(
                  d.getImageData(Math.round(fx * (c.width - 1)), Math.round(fy * (c.height - 1)), 1, 1).data,
                ),
              );
            };
            im.onerror = rej;
            im.src = url;
          });
        return {
          untouched,
          turnedDims: turned && { w: turned.w, h: turned.h },
          beforeLeft: await pixel(URL.createObjectURL(rawFile), 0.1, 0.5),
          afterLeft: turned && (await pixel(turned.url, 0.1, 0.5)),
        };
      },
      { rawB64: rawJpeg.toString('base64'), turnedB64: turnedJpeg.toString('base64') },
    );
    const redish = (p) => p && p[0] > 150 && p[1] < 130;
    const greenish = (p) => p && p[1] > 120 && p[0] < 150;
    check(
      'EXIF orientation 1 (or none) is never recompressed; a real Orientation 3 (180) comes back the same size, redrawn the other way round',
      results.untouched === null &&
        results.turnedDims &&
        results.turnedDims.w === 60 &&
        results.turnedDims.h === 40 &&
        redish(results.beforeLeft) &&
        greenish(results.afterLeft),
      results,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- a real JPEG carrying an EXIF Orientation tag (js/imgread.js read):
     baked upright before it is ever placed, so pdf-lib's embedJpg — which
     does not read EXIF, and embeds a JPEG's raw bytes and raw pixel size
     exactly as they are (packages/engine painters/insert.ts) — ends up
     showing the picture the same way it already looks on screen, instead of
     turned and (since the box is sized from the corrected, width/height-
     swapped dimensions) stretched too ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    /* a landscape JPEG, green on the left two thirds, red on the right third */
    const dataUrl = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 300;
      c.height = 200;
      const g = c.getContext('2d');
      g.fillStyle = '#2f9e44';
      g.fillRect(0, 0, 200, 200);
      g.fillStyle = '#e2483d';
      g.fillRect(200, 0, 100, 200);
      return c.toDataURL('image/jpeg', 0.95);
    });
    const rawJpeg = Buffer.from(dataUrl.split(',')[1], 'base64');
    /* a minimal EXIF APP1 segment (big-endian TIFF), one tag: Orientation */
    function exifApp1(orientation) {
      const tiff = [
        0x4d,
        0x4d,
        0x00,
        0x2a,
        0x00,
        0x00,
        0x00,
        0x08,
        0x00,
        0x01,
        0x01,
        0x12,
        0x00,
        0x03,
        0x00,
        0x00,
        0x00,
        0x01,
        0x00,
        orientation & 0xff,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
      ];
      const body = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
      const len = body.length + 2;
      return Buffer.from([0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...body]);
    }
    /* Orientation 6: the stored picture needs turning 90deg clockwise to
       read the right way up — exactly what a phone held on its side writes */
    const jpegBuf = Buffer.concat([rawJpeg.subarray(0, 2), exifApp1(6), rawJpeg.subarray(2)]);
    const spot = await page.evaluate(() => {
      const it = window.ADDPDF.S.items[0];
      const r = it.box.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.setInputFiles('#insImgIn', { name: 'exif6.jpg', mimeType: 'image/jpeg', buffer: jpegBuf });
    await page.waitForFunction(() => window.ADDPDF.S.tool === 'insimg', null, { timeout: 15000 });
    await page.mouse.click(spot.x, spot.y);
    await page.waitForTimeout(300);
    const placed = await page.evaluate(() => {
      const s = window.ADDPDF.S.items[0].shapes.find((m) => m.t === 'image');
      return s && { iw: s.iw, ih: s.ih, w: s.b[0] - s.a[0], h: s.b[1] - s.a[1], url: s.url };
    });
    /* sampled from the baked picture itself: green on top, red on the
       bottom — the left/right split turned a quarter, clockwise */
    const sampled =
      placed &&
      (await page.evaluate((url) => {
        return new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = function () {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const g = c.getContext('2d');
            g.drawImage(img, 0, 0);
            const px = function (fx, fy) {
              const d = g.getImageData(
                Math.round(fx * (c.width - 1)),
                Math.round(fy * (c.height - 1)),
                1,
                1,
              ).data;
              return [d[0], d[1], d[2]];
            };
            resolve({ top: px(0.5, 0.1), bottom: px(0.5, 0.9) });
          };
          img.onerror = reject;
          img.src = url;
        });
      }, placed.url));
    const greenish = (p) => p && p[1] > 120 && p[0] < 150;
    const reddish = (p) => p && p[0] > 150 && p[1] < 120;
    check(
      'a JPEG with EXIF Orientation 6 is baked upright before it is placed: its box is portrait (turned, not stretched), and what was on the left is now on top',
      !!placed &&
        placed.iw === 200 &&
        placed.ih === 300 &&
        Math.abs(placed.w / placed.h - placed.iw / placed.ih) < 0.01 &&
        greenish(sampled.top) &&
        reddish(sampled.bottom),
      { placed: placed && { iw: placed.iw, ih: placed.ih, w: placed.w, h: placed.h }, sampled },
    );
    /* saved, the embedded JPEG XObject itself must carry the baked (already
       upright) pixel size, not the camera's raw sensor size — otherwise a
       PDF viewer, which knows nothing of EXIF, stretches it into the box */
    const dl = page.waitForEvent('download');
    await page.evaluate(() => window.ADDPDF.saveDoc('project', { download: true, name: 'exif6.pdf' }));
    const savedBytes = readFileSync(await (await dl).path());
    const doc = await PDFLib.PDFDocument.load(savedBytes);
    let imgDims = null;
    doc.context.enumerateIndirectObjects().forEach(([, o]) => {
      if (imgDims || !(o instanceof PDFLib.PDFRawStream)) return;
      if (o.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) return;
      imgDims = {
        w: o.dict.get(PDFName.of('Width')).numberValue,
        h: o.dict.get(PDFName.of('Height')).numberValue,
      };
    });
    check(
      'the saved PDF embeds that JPEG at its baked, upright pixel size',
      !!imgDims && imgDims.w === 200 && imgDims.h === 300,
      imgDims,
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }

  /* ---- an image resized by a corner keeps its own proportions by default
     (js/insert.js X.keepRatio.image, js/core.js resizeBox): never stretched
     by accident, the way Acrobat's own image handles behave. Shift frees it,
     the same key that frees any other box's proportions. ---- */
  {
    const { ctx, page, errors } = await fresh(browser);
    await open(page, COLUMNS);
    const PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    await page.evaluate((url) => {
      const it = window.ADDPDF.S.items[0];
      it.shapes.push({
        t: 'image',
        id: 'kr1',
        url,
        iw: 200,
        ih: 100,
        a: [100, 500],
        b: [300, 600],
        c: '#1C1F24',
        w: 0,
      });
      window.ADDPDF.goTo(1);
      window.ADDPDF.drawShapes(it);
    }, PNG);
    const ib = await page.locator('.ins-mk image').first().boundingBox();
    await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
    await page.waitForTimeout(200);
    const corner = async () => {
      const pts = await page.evaluate(() =>
        [...document.querySelectorAll('.kn[data-mode="corner"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }),
      );
      return pts.reduce((a, b) => (a.x + a.y > b.x + b.y ? a : b)); /* the bottom-right-most one */
    };
    const shapeBox = () =>
      page.evaluate(() => {
        const s = window.ADDPDF.S.items[0].shapes.find((m) => m.id === 'kr1');
        return { w: s.b[0] - s.a[0], h: s.b[1] - s.a[1] };
      });
    const before = await shapeBox();
    let p = await corner();
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 80, p.y - 20, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    const afterPlain = await shapeBox();
    p = await corner();
    await page.keyboard.down('Shift');
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 80, p.y - 5, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page.waitForTimeout(150);
    const afterShift = await shapeBox();
    const ratio0 = before.w / before.h;
    check(
      'an image dragged from a corner keeps its own proportions by default; Shift frees it',
      Math.abs(afterPlain.w / afterPlain.h - ratio0) < 0.02 &&
        Math.abs(afterShift.w / afterShift.h - ratio0) > 0.05,
      { before, afterPlain, afterShift, ratio0 },
    );
    check('no errors on the page', errors.length === 0, errors);
    await ctx.close();
  }
} finally {
  await browser.close();
  server.kill();
}

console.log(failed ? '\n' + failed + ' check(s) failed' : '\nall checks passed');
process.exit(failed ? 1 : 0);
