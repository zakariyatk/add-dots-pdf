/* Writes each interface language's dictionary, public/js/i18n/<code>.js,
   from the English catalog (strings.json, by extract.mjs).

     node apps/web/scripts/i18n/translate.mjs            every language
     node apps/web/scripts/i18n/translate.mjs ml hi      just these

   A string already in a dictionary keeps its translation, so a rerun
   translates only what is new. The first translation of each is made by
   machine (the same Google endpoint the app's Translate panel uses), and
   then fixes/<code>.json, written by people, has the last word: an entry
   there replaces the machine's, and an empty one leaves the English. A
   translation that loses a {0} placeholder is left out (the English shows). */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '../../public/js/i18n');
const keys = JSON.parse(readFileSync(join(here, 'strings.json'), 'utf8'));

/* the codes js/i18n.js offers, and Google's name for each where it differs */
const src = readFileSync(join(here, '../../public/js/i18n.js'), 'utf8');
const LANGS = [...src.matchAll(/\['([a-zA-Z-]+)', '[^']+', '[^']+'(?:, 'rtl')?\]/g)]
  .map((m) => m[1])
  .filter((c) => c !== 'en');
const GOOGLE = { fil: 'tl', nb: 'no' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function mt(lines, tl) {
  const body = new URLSearchParams({ q: lines.join('\n') });
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(
        'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=en&tl=' +
          encodeURIComponent(tl),
        {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        },
      );
      if (r.status === 429 || r.status >= 500) throw new Error('HTTP ' + r.status);
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
      const j = await r.json();
      return (j[0] || [])
        .map((seg) => seg[0] || '')
        .join('')
        .split('\n');
    } catch (e) {
      if (i === 4) throw e;
      await sleep(1500 * 2 ** i);
    }
  }
}

const holes = (s) => (s.match(/\{\d+\}/g) || []).sort().join();

/* Names and file formats stay as they are. A machine reads "PDF to JPG"
   as anything but a file format ("Popular Defense Forces" in Arabic), so
   each goes to the translator as a placeholder, {50}, {51}…, and is put
   back after; a translation without one of them is a bad one. */
const TERMS = [
  'Add Dots',
  'AutoCAD',
  'BricsCAD',
  'DraftSight',
  'LibreCAD',
  'PowerPoint',
  'Excel',
  'Illustrator',
  'Acrobat',
  'PDF',
  'JPG',
  'JPEG',
  'PNG',
  'SVG',
  'TXT',
  'DOCX',
  'DXF',
  'CAD',
  'OCR',
  'BOQ',
  'RGB',
  'CMYK',
  'Ctrl',
  'Shift',
];
const TERM_RE = new RegExp('\\b(' + TERMS.map((t) => t.replace(/ /g, '\\s')).join('|') + ')(?=s?\\b)', 'g');
const termsIn = (s) => s.match(TERM_RE) || [];
function shield(s) {
  const got = [];
  const out = s.replace(TERM_RE, (m) => '{' + (50 + got.push(m) - 1) + '}');
  return { out, got };
}
function unshield(t, got) {
  return t.replace(/\{([5-6]\d)\}/g, (m, k) => (got[k - 50] != null ? got[k - 50] : m));
}
function good(en, t) {
  if (typeof t !== 'string' || !t.trim() || holes(en) !== holes(t)) return null;
  /* every name the English has, the translation has too */
  for (const term of termsIn(en)) if (t.indexOf(term) < 0) return null;
  return t.trim();
}

async function translateAll(code, todo) {
  const tl = GOOGLE[code] || code;
  const out = {};
  /* batches of whole lines, a few thousand characters each */
  const batches = [];
  let cur = [],
    len = 0;
  for (const k of todo) {
    if (cur.length && (len + k.length > 3500 || cur.length >= 80)) {
      batches.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(k);
    len += k.length + 1;
  }
  if (cur.length) batches.push(cur);
  for (const b of batches) {
    const sh = b.map(shield);
    const lines = sh.map((x) => x.out);
    let got = await mt(lines, tl);
    if (got.length !== b.length) {
      /* the lines did not come back one for one: one at a time */
      got = [];
      for (const k of lines) {
        got.push((await mt([k], tl)).join(' '));
        await sleep(120);
      }
    }
    b.forEach((k, i) => {
      const t = good(k, unshield(got[i] || '', sh[i].got));
      if (t) out[k] = t;
    });
    await sleep(250);
  }
  return out;
}

function readDict(code) {
  const f = join(OUT, code + '.js');
  if (!existsSync(f)) return {};
  const s = readFileSync(f, 'utf8');
  return JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
}

mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
for (const code of only.length ? only : LANGS) {
  const had = readDict(code);
  const fixes = existsSync(join(here, 'fixes', code + '.json'))
    ? JSON.parse(readFileSync(join(here, 'fixes', code + '.json'), 'utf8'))
    : {};
  /* kept translations that lost a name are made again */
  for (const k of Object.keys(had)) if (!good(k, had[k])) delete had[k];
  const todo = keys.filter((k) => !(k in had) && !(k in fixes));
  const fresh = todo.length ? await translateAll(code, todo) : {};
  const dict = {};
  for (const k of keys) {
    const t = k in fixes ? fixes[k] : (had[k] ?? fresh[k]);
    if (t && t !== k) dict[k] = t;
  }
  writeFileSync(
    join(OUT, code + '.js'),
    '/* The interface in ' +
      code +
      ', by its English (js/i18n.js). Written by\n' +
      '   scripts/i18n/translate.mjs: machine-translated, then corrected by\n' +
      '   scripts/i18n/fixes/' +
      code +
      '.json. Edit the fixes, not this file. */\n' +
      'ADDDOTS_I18N.add(' +
      JSON.stringify(code) +
      ', ' +
      JSON.stringify(dict, null, 0).replace(/","/g, '",\n"') +
      ');\n',
  );
  console.log(
    code +
      ': ' +
      Object.keys(dict).length +
      '/' +
      keys.length +
      (todo.length ? ' (' + todo.length + ' new)' : ''),
  );
}
