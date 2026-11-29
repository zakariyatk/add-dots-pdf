/* Collects the interface's English strings into scripts/i18n/strings.json,
   the catalog scripts/i18n/translate.mjs translates (see README.md).

     npm run build -w @adddots/web
     node apps/web/scripts/i18n/extract.mjs

   Two sources, together:
   - the scripts and index.html, read as text: every string literal that
     reads as a label, and the text and labels inside the HTML they build;
   - the built app in a browser: what is on screen at home, in a document,
     on each ribbon tab, with each tool, in the menus and the main dialogs.
   Numbers become {0}, {1}…, as js/i18n.js looks them up. */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { chromium } from 'playwright-core';
import { serve } from '../../bench/serve.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '../..');
const pub = join(app, 'public');
const OUT = join(here, 'strings.json');

/* not interface: vendored code, generated files, font and language data */
const SKIP_FILES = new Set([
  'engine.js',
  'fonts-list.js',
  'i18n.js',
  'render-worker.js',
  'save-worker.js',
  'perf.js',
  'health.js',
]);

const found = new Map(); /* key → how many times seen */
const NUM = /\d+(?:[.,]\d+)?/g;
function template(s) {
  let i = 0;
  return s.replace(NUM, () => '{' + i++ + '}');
}
const ENT = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
  '&hellip;': '…',
  '&times;': '×',
};
const unent = (s) => s.replace(/&[a-z#0-9]+;/gi, (m) => ENT[m] || m);

/* looks like words a person reads, not code, a class name or a colour */
function label(s) {
  s = unent(s).replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 220) return null;
  if (!/[A-Za-z]{2}/.test(s)) return null;
  /* code, though "photos; export" is words */
  if (/;(?!\s[A-Za-z])/.test(s)) return null;
  if (
    /[<>{}=$\\|`]|=>|\bfunction\b|\bvar\(|\bnew [A-Z]\w*\(|\.(js|css|svg|png|pdf|json|ttf|html)\b|^https?:|^#|^\.|^\//.test(
      s,
    )
  )
    return null;
  if (/^[a-z][a-zA-Z0-9]*$/.test(s)) return null; /* an identifier */
  if (/^[a-z0-9_-]+(\s[a-z0-9_-]+)*$/.test(s) && !/\s/.test(s)) return null;
  if (/^[\w-]+(\.[\w-]+)+$/.test(s)) return null; /* a.b.c */
  if (/^(rgba?|hsla?|translate|rotate|scale|matrix|calc|url)\(/.test(s)) return null;
  if (/^[A-Z0-9_]+$/.test(s) && s.length > 4) return null; /* a constant */
  if (/^(Segoe|Inter|Helvetica|Arial)\b/.test(s)) return null;
  if (!/^[A-Z0-9“"'(‘•…+−-]/.test(s) && !/\s/.test(s)) return null;
  /* lower-case phrases: only those that read as words */
  if (/^[a-z]/.test(s) && !/^[a-z]+( [a-z,.'’-]+)+[.…]?$/.test(s)) return null;
  return s;
}
/* names stay names: the fonts, and the app's own */
const NAMES = new Set(['Add Dots', 'Add Dots PDF', 'PDF', 'Helvetica', 'Times', 'Courier']);
{
  const list = readFileSync(join(pub, 'js', 'fonts-list.js'), 'utf8');
  for (const m of list.matchAll(/"name": "([^"]+)"/g)) NAMES.add(m[1]);
}
function add(s) {
  const l = label(s);
  if (!l || NAMES.has(l)) return;
  if (/^\[[\w-]+\]/.test(l)) return; /* a console message: "[skin] …" */
  if (/^"[^"]+",/.test(l)) return; /* a CSS font list */
  if (
    /^[a-z]+(-[a-z]+)*( [a-z]+(-[a-z]+)*)*$/.test(l) &&
    /\b[a-z]{1,3}[A-Z]|\b(?:tx|pf|pp|mp|ab|wd|tp|sb|ctl|btn|anno|ico)\b/.test(l)
  )
    return; /* class names */
  const k = template(l);
  found.set(k, (found.get(k) || 0) + 1);
}

/* the text and labels inside a piece of HTML */
function fromHtml(h) {
  for (const m of h.matchAll(
    /\s(?:title|aria-label|placeholder|data-label|data-head|data-sub|alt)="([^"]*)"/g,
  ))
    add(m[1]);
  for (const m of h.matchAll(/>([^<>]+)</g)) add(m[1]);
}

/* ---------------- the sources ---------------- */

function literals(src) {
  const out = [];
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
  let m;
  while ((m = re.exec(src)))
    out.push(
      (m[1] ?? m[2])
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/\\n/g, ' ')
        .replace(/\\(.)/g, '$1'),
    );
  return out;
}
for (const f of readdirSync(join(pub, 'js'))) {
  if (!f.endsWith('.js') || SKIP_FILES.has(f)) continue;
  const src = readFileSync(join(pub, 'js', f), 'utf8')
    /* comments are not interface */
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  for (const lit of literals(src)) {
    if (/<[a-z]/i.test(lit) || /^[^<]*>/.test(lit)) fromHtml('>' + lit + '<');
    else add(lit);
  }
}
const html = readFileSync(join(app, 'index.html'), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<style[\s\S]*?<\/style>/g, '');
fromHtml(html);
const staticCount = found.size;

/* ---------------- the running app ---------------- */

const doc = await PDFDocument.create();
doc.addPage([595, 842]);
doc.addPage([595, 842]);
const blank = join(here, '.blank.pdf');
writeFileSync(blank, await doc.save());

const PORT = 4191;
const server = await serve(join(app, 'dist'), PORT);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/opt/pw-browsers/chromium',
});
try {
  const page = await (
    await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
  ).newPage();
  const grab = async () => {
    const got = await page.evaluate(() => {
      const skip =
        '#stage,#hitList,#recentList,#recoverList,#tpFontList,#txFont,#mpFont,#prLang,.tpopt,script,style';
      const out = [];
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const el = n.parentElement;
        if (el && !el.closest(skip)) out.push(n.nodeValue);
      }
      document
        .querySelectorAll('[title],[aria-label],[placeholder],[data-label],[data-head],[data-sub]')
        .forEach((e) => {
          if (e.parentElement && e.parentElement.closest(skip)) return;
          for (const a of ['title', 'aria-label', 'placeholder', 'data-label', 'data-head', 'data-sub'])
            if (e.getAttribute(a)) out.push(e.getAttribute(a));
        });
      return out;
    });
    got.forEach(add);
  };
  const tryClick = async (sel) => {
    try {
      await page.click(sel, { timeout: 1500 });
      await page.waitForTimeout(250);
      await grab();
      return true;
    } catch {
      return false;
    }
  };
  await page.goto('http://localhost:' + PORT + '/');
  await page.waitForFunction(() => window.ADDPDF && window.ADDPDF.hasDoc);
  await page.waitForTimeout(800);
  await grab();
  for (const b of ['#abMenu', '#abCreate', '#abHelp']) {
    await tryClick(b);
    await page.keyboard.press('Escape');
  }
  /* Preferences, every section */
  await page.keyboard.press('Control+,');
  for (const s of ['general', 'look', 'pages', 'edit', 'text']) await tryClick('[data-go="' + s + '"]');
  await page.keyboard.press('Escape');

  await page.setInputFiles('#fileIn', blank);
  await page.waitForFunction(() => window.ADDPDF.S.items[0] && window.ADDPDF.S.items[0].rendered, null, {
    timeout: 30000,
  });
  await page.waitForTimeout(800);
  await grab();
  /* each ribbon tab, and each of its buttons that opens a panel or menu */
  const tabs = await page.$$eval('.tab[role="tab"]', (ts) =>
    ts.map((t) => '#' + t.id).filter((x) => x !== '#'),
  );
  for (const t of tabs) await tryClick(t);
  /* each tool on the left */
  const tools = await page.$$eval('[data-tool]', (bs) =>
    bs
      .filter((b) => b.tagName === 'BUTTON' && b.offsetParent)
      .map((b) => '[data-tool="' + b.dataset.tool + '"]'),
  );
  for (const t of [...new Set(tools)]) {
    await tryClick(t);
    await page.keyboard.press('Escape');
  }
  /* the side panels */
  const rails = await page.$$eval('[data-panel], .rail button[id]', (bs) =>
    bs
      .filter((b) => b.offsetParent)
      .map((b) => (b.id ? '#' + b.id : '[data-panel="' + b.dataset.panel + '"]')),
  );
  for (const r of [...new Set(rails)].slice(0, 40)) await tryClick(r);
  for (const d of ['#btnSaveAs', '#btnQPrint']) {
    await tryClick(d);
    await page.keyboard.press('Escape');
  }
  for (const b of ['#abMenu', '#abCreate', '#abHelp']) {
    await tryClick(b);
    await page.keyboard.press('Escape');
  }
} finally {
  await browser.close();
  server.kill();
}

const keys = [...found.keys()].sort((a, b) => a.localeCompare(b));
writeFileSync(OUT, JSON.stringify(keys, null, 1) + '\n');
console.log(staticCount + ' from the sources, ' + keys.length + ' in all → ' + OUT);
