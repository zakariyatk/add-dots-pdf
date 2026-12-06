import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/* js/pagepick.js: the pages of a PDF to insert, as numbers typed and back */
const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'pagepick.js'),
  'utf8',
);
type Range = { parse: (t: string, n: number) => number[] | null; text: (l: number[]) => string };
const X: { pageRange?: Range } = {};
runInNewContext(src, { window: { ADDPDF: X }, console });
const R = X.pageRange!;

describe('page numbers', () => {
  it('reads single pages, ranges and open ends, in order, each once', () => {
    expect(R.parse('1-3, 5', 10)).toEqual([1, 2, 3, 5]);
    expect(R.parse('8-', 10)).toEqual([8, 9, 10]);
    expect(R.parse('-2', 10)).toEqual([1, 2]);
    expect(R.parse('3,1,3', 10)).toEqual([3, 1]);
    expect(R.parse('4-2', 10)).toEqual([4, 3, 2]);
    expect(R.parse('1 ; 2', 10)).toEqual([1, 2]);
  });
  it('takes nothing typed, or "all", as every page', () => {
    expect(R.parse('', 4)).toEqual([1, 2, 3, 4]);
    expect(R.parse('All', 3)).toEqual([1, 2, 3]);
  });
  it('refuses what cannot be read, or pages the file does not have', () => {
    expect(R.parse('abc', 5)).toBeNull();
    expect(R.parse('0', 5)).toBeNull();
    expect(R.parse('6', 5)).toBeNull();
    expect(R.parse('2-9', 5)).toBeNull();
  });
  it('writes a list back as ranges', () => {
    expect(R.text([1, 2, 3, 5, 8, 9, 10])).toBe('1-3, 5, 8-10');
    expect(R.text([4])).toBe('4');
    expect(R.text([])).toBe('');
  });
});
