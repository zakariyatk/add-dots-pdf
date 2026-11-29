import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/* The interface languages (js/i18n.js) and their dictionaries
   (js/i18n/<code>.js, written by scripts/i18n/translate.mjs from
   scripts/i18n/strings.json). */

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(app, 'public');
const i18n = readFileSync(join(pub, 'js/i18n.js'), 'utf8');
const catalog = JSON.parse(readFileSync(join(app, 'scripts/i18n/strings.json'), 'utf8')) as string[];
const codes = [...i18n.matchAll(/\['([a-zA-Z-]+)', '[^']+', '[^']+'(?:, 'rtl')?\]/g)].map((m) => m[1]!);

function dictionary(code: string): Record<string, string> {
  let got: Record<string, string> = {};
  runInNewContext(readFileSync(join(pub, 'js/i18n', code + '.js'), 'utf8'), {
    ADDDOTS_I18N: { add: (_: string, d: Record<string, string>) => (got = d) },
  });
  return got;
}
const holes = (s: string) => (s.match(/\{\d+\}/g) || []).sort().join();

describe('interface languages', () => {
  it('offers 40 or more, English first', () => {
    expect(codes[0]).toBe('en');
    expect(codes.length).toBeGreaterThanOrEqual(40);
    for (const c of ['ml', 'hi', 'ta', 'ar', 'zh-CN', 'ja', 'ko', 'es', 'fr', 'de', 'pt', 'ru'])
      expect(codes).toContain(c);
  });

  it('has a catalog of the interface strings', () => {
    expect(catalog.length).toBeGreaterThan(1500);
    for (const s of ['Preferences', 'Save as…', 'Open…', 'Language', 'Appearance'])
      expect(catalog).toContain(s);
  });

  it.each(codes.filter((c) => c !== 'en'))('%s: a dictionary covering most of the catalog', (code) => {
    expect(existsSync(join(pub, 'js/i18n', code + '.js'))).toBe(true);
    const d = dictionary(code);
    const keys = Object.keys(d);
    expect(keys.length / catalog.length).toBeGreaterThan(0.8);
    for (const k of keys) {
      expect(catalog, k).toContain(k);
      expect(holes(d[k]!), k).toBe(holes(k));
    }
    expect(d['Preferences']).toBeTruthy();
  });

  it('every language is cached when first used, not installed with the app', () => {
    const sw = readFileSync(join(pub, 'sw.js'), 'utf8');
    expect(sw).toContain("'js/i18n.js'");
    expect(sw).not.toMatch(/'js\/i18n\/[a-z-]+\.js'/i);
  });
});
