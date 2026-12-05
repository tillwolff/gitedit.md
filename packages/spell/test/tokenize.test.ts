import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { tokenize } from '../src/index';

/** FR-CHECK-12 / D-33: word segmentation for spelling (UTF-16 offsets, WORDCHARS-aware joiners). */

const EN = '0123456789';
const DE = 'ß-.';
const words = (text: string, wordChars: string) => tokenize(text, { wordChars }).map((t) => t.word);

describe('tokenize', () => {
  it('splits prose into words with offsets', () => {
    expect(tokenize('Hello, world!', { wordChars: EN })).toEqual([
      { word: 'Hello', from: 0, to: 5 },
      { word: 'world', from: 7, to: 12 },
    ]);
  });

  it('joins inner apostrophes (straight and typographic) but not quotes', () => {
    expect(words("don't it’s 'quoted' students' rock'n'roll", EN)).toEqual(["don't", 'it’s', 'quoted', 'students', "rock'n'roll"]);
  });

  it('English: hyphens and dots separate words, digits are word characters', () => {
    expect(words('well-known e.g. 3rd COVID-19 v2.0', EN)).toEqual(['well', 'known', 'e', 'g', '3rd', 'COVID', '19', 'v2', '0']);
  });

  it('German: inner and trailing hyphens and dots per WORDCHARS (usw., z.B., Haus-, -laken, US-Wirtschaft)', () => {
    expect(words('Haus- und Gartenarbeit, usw. z.B. die US-Wirtschaft und Bettbezüge und -laken. Ende.', DE)).toEqual([
      'Haus-',
      'und',
      'Gartenarbeit',
      'usw.',
      'z.B.',
      'die',
      'US-Wirtschaft',
      'und',
      'Bettbezüge',
      'und',
      '-laken.',
      'Ende.',
    ]);
    expect(words('a - b -- c', DE)).toEqual(['a', 'b', 'c']);
  });

  it('other WORDCHARS join only between word characters (Catalan middle dot, Swedish colon)', () => {
    expect(words('col·legi ·x', '·-')).toEqual(['col·legi', 'x']);
    expect(words('S:t Eriks: gata', '-.:')).toEqual(['S:t', 'Eriks', 'gata']);
  });

  it('Unicode letters, combining marks, astral characters, soft hyphens', () => {
    expect(words('naïve café Ελληνικά 𝒳yz Haus­tür', '')).toEqual(['naïve', 'café', 'Ελληνικά', '𝒳yz', 'Haus­tür']);
    expect(words('😀 emoji 🙂', '')).toEqual(['emoji']);
  });

  it('never splits surrogate pairs and round-trips the text (property)', () => {
    const text = fc.string({ unit: fc.constantFrom('a', 'Z', 'ß', 'é', '́', '😀', '𝒳', ' ', '-', '.', "'", '’', '­', '\ud83d', ',', '1'), maxLength: 60 });
    fc.assert(
      fc.property(text, fc.constantFrom('', EN, DE, '-.:·'), (t, wc) => {
        const toks = tokenize(t, { wordChars: wc });
        let last = 0;
        for (const tok of toks) {
          expect(tok.from).toBeGreaterThanOrEqual(last);
          expect(tok.to).toBeGreaterThan(tok.from);
          expect(t.slice(tok.from, tok.to)).toBe(tok.word);
          const before = t.charCodeAt(tok.from - 1);
          const first = t.charCodeAt(tok.from);
          const lastUnit = t.charCodeAt(tok.to - 1);
          const after = t.charCodeAt(tok.to);
          expect(first >= 0xdc00 && first <= 0xdfff && before >= 0xd800 && before <= 0xdbff).toBe(false);
          expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff && after >= 0xdc00 && after <= 0xdfff).toBe(false);
          last = tok.to;
        }
        // nothing outside the tokens is a letter
        let rest = t;
        for (const tok of toks.toReversed()) rest = rest.slice(0, tok.from) + ' ' + rest.slice(tok.to);
        expect(/[\p{L}\p{Nd}]/u.test(rest)).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it('is fast on long text', () => {
    const text = 'Der schnelle braune Fuchs springt über den faulen Hund, usw. '.repeat(2000);
    const t0 = performance.now();
    const toks = tokenize(text, { wordChars: DE });
    expect(toks.length).toBe(20_000);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
