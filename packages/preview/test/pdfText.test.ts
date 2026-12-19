import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { findInPage, findInText, foldQuery, pdfPageText, runAt } from '../src';

describe('pdfPageText (F37)', () => {
  it('joins the runs, a line break after each run that ends a line', () => {
    const page = pdfPageText([
      { str: 'Q3 ', hasEOL: false },
      { str: 'report', hasEOL: true },
      { str: '', hasEOL: false },
      { str: 'Revenue', hasEOL: false },
    ]);
    expect(page.text).toBe('Q3 report\nRevenue');
    expect(page.starts).toEqual([0, 3, 10, 10]);
    expect(page.lengths).toEqual([3, 6, 0, 7]);
  });

  it('runAt maps an offset to its run, skipping empty runs and line breaks', () => {
    const page = pdfPageText([
      { str: 'Q3 ', hasEOL: false },
      { str: 'report', hasEOL: true },
      { str: '', hasEOL: false },
      { str: 'Revenue', hasEOL: false },
    ]);
    expect(runAt(page, 0, 'start')).toEqual({ run: 0, offset: 0 });
    expect(runAt(page, 3, 'start')).toEqual({ run: 1, offset: 0 });
    expect(runAt(page, 3, 'end')).toEqual({ run: 0, offset: 3 });
    expect(runAt(page, 9, 'end')).toEqual({ run: 1, offset: 6 });
    expect(runAt(page, 9, 'start')).toBeNull(); // the line break belongs to no run
    expect(runAt(page, 10, 'start')).toEqual({ run: 3, offset: 0 });
    expect(runAt(page, 17, 'end')).toEqual({ run: 3, offset: 7 });
    expect(runAt(page, 17, 'start')).toBeNull();
    expect(runAt(pdfPageText([]), 0, 'start')).toBeNull();
  });
});

describe('findInText (F37)', () => {
  it('ignores case, and any run of whitespace matches any other', () => {
    const text = 'Revenue grew.\nREVENUE  fell;  revenue\nheld';
    expect(findInText(text, 'revenue').map((m) => text.slice(m.from, m.to))).toEqual(['Revenue', 'REVENUE', 'revenue']);
    expect(findInText(text, 'revenue held').map((m) => text.slice(m.from, m.to))).toEqual(['revenue\nheld']);
    expect(findInText(text, '  grew.   ')).toEqual([{ from: 8, to: 13 }]);
  });

  it('skips soft hyphens and zero-width characters, and keeps offsets into the original text', () => {
    const text = 'docu­ment and doc​ument';
    expect(findInText(text, 'document')).toEqual([
      { from: 0, to: 9 },
      { from: 14, to: 23 },
    ]);
  });

  it('maps characters whose lower case is longer back to the original offsets', () => {
    const text = 'xİstanbul İstanbul';
    const found = findInText(text, 'i̇stanbul');
    expect(found.map((m) => text.slice(m.from, m.to))).toEqual(['İstanbul', 'İstanbul']);
  });

  it('folds the Greek final sigma like the other sigma', () => {
    expect(findInText('ΟΔΟΣ οδος', 'οδος')).toEqual([
      { from: 0, to: 4 },
      { from: 5, to: 9 },
    ]);
  });

  it('findInPage finds the same as findInText, query after query on the same page', () => {
    const page = pdfPageText([
      { str: 'Revenue grew', hasEOL: true },
      { str: 'over Q2.', hasEOL: false },
    ]);
    for (const q of ['grew over', 'q2', 'nothing', 'e']) expect(findInPage(page, q)).toEqual(findInText(page.text, q));
  });

  it('finds nothing for an empty query, and at most `limit` matches', () => {
    expect(findInText('a a a', '')).toEqual([]);
    expect(findInText('a a a', '   ')).toEqual([]);
    expect(findInText('a a a', 'a', 2)).toHaveLength(2);
    expect(findInText('aaaa', 'aa')).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
  });

  it('every match folds to the query, and a slice of the text is always found (property)', () => {
    const chars = fc.constantFrom('a', 'B', 'c', 'Ä', 'ß', ' ', '\n', '­', 'x', 'Y');
    fc.assert(
      fc.property(fc.array(chars, { maxLength: 40 }), fc.nat(), fc.nat(), (cs, i, j) => {
        const text = cs.join('');
        const a = text.length === 0 ? 0 : i % text.length;
        const b = text.length === 0 ? 0 : a + (j % (text.length - a + 1));
        const query = text.slice(a, b);
        const q = foldQuery(query);
        const found = findInText(text, query);
        expect(found.map((m) => foldQuery(text.slice(m.from, m.to)))).toEqual(found.map(() => q));
        expect(found.every((m, k) => m.from < m.to && (k === 0 || m.from >= found[k - 1]!.to))).toBe(true);
        expect(found.length > 0).toBe(q !== '');
      }),
    );
  });
});
