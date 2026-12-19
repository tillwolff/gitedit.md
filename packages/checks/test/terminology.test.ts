import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { findTerms, foldCase } from '../src/rules/spelling';

/**
 * Finding the spellings to avoid without a regular expression per spelling (P3 of the review of the round 3 fixes):
 * `findTerms` has to find what the regular expressions found. `reference` is the code it replaced.
 */

type Terminology = readonly { readonly use: string; readonly avoid: readonly string[] }[];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function reference(text: string, terminology: Terminology): { at: number; len: number; text: string; use: string }[] {
  const hits: { at: number; len: number; text: string; use: string }[] = [];
  for (const t of terminology) {
    for (const avoid of t.avoid) {
      const insensitive = avoid === avoid.toLowerCase();
      const body = avoid.trim().split(/\s+/).map(escapeRe).join('\\s+');
      const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${body}(?![\\p{L}\\p{M}\\p{N}_])`, insensitive ? 'giu' : 'gu');
      for (let x = re.exec(text); x; x = re.exec(text)) {
        if (x[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        hits.push({ at: x.index, len: x[0].length, text: x[0], use: t.use });
      }
    }
  }
  return hits.sort((a, b) => a.at - b.at || b.len - a.len);
}

const found = (text: string, terminology: Terminology) =>
  findTerms(text, terminology).map(({ at, len, text: written, use }) => ({ at, len, text: written, use }));

describe('findTerms', () => {
  it('finds a spelling as a whole word, in any letter case when it is written in lower case', () => {
    const terminology = [
      { use: 'GitHub', avoid: ['Github', 'github'] },
      { use: 'e-mail', avoid: ['email'] },
    ];
    const text = 'Github, GITHUB and github.com; mygithub is no hit, EMail is. Github';
    expect(found(text, terminology)).toEqual(reference(text, terminology));
    // `Github` is found for both spellings of the entry; the caller takes the first.
    expect(found(text, terminology).map((h) => [h.text, h.use])).toEqual([
      ['Github', 'GitHub'],
      ['Github', 'GitHub'],
      ['GITHUB', 'GitHub'],
      ['github', 'GitHub'],
      ['EMail', 'e-mail'],
      ['Github', 'GitHub'],
      ['Github', 'GitHub'],
    ]);
    expect(found(text, terminology).map((h) => text.slice(h.at, h.at + h.len))).toEqual(found(text, terminology).map((h) => h.text));
  });

  it('takes any white space between the words of a spelling, and none inside a word', () => {
    const terminology = [{ use: 'pull request', avoid: ['merge  request', 'Merge\tRequests'] }];
    const text = 'A merge request, a Merge\n  request, a merge\u00a0request, Merge Requests and a mergerequest.';
    expect(found(text, terminology)).toEqual(reference(text, terminology));
    expect(found(text, terminology).map((h) => h.text)).toEqual(['merge request', 'Merge\n  request', 'merge\u00a0request', 'Merge Requests']);
  });

  it('finds spellings that begin or end with punctuation, and looks at the letter before and after', () => {
    const terminology = [{ use: 'C++', avoid: ['c++', 'cpp', '.net', 'x'] }];
    const text = 'c++ C++, (cpp) cppx xcpp cpp_ _cpp .net a.net .NET5 x-x é\u0301x x\u0301 𝒜x x𝒜 😀x x😀 1x x';
    expect(found(text, terminology)).toEqual(reference(text, terminology));
    // Not after or before a letter, a mark, a digit or `_`; an emoji is none of them.
    expect(found(text, terminology).map((h) => text.slice(Math.max(0, h.at - 1), h.at + h.len + 1))).toEqual([
      'c++ ',
      ' C++,',
      '(cpp)',
      ' .net ',
      ' x-',
      '-x ',
      '\ude00x ',
      ' x\ud83d',
      ' x',
    ]);
  });

  it('answers as the regular expressions did for generated spellings and texts', { timeout: 60_000 }, () => {
    const words = ['git', 'Git', 'GIT', 'hub', 'GitHub', 'github', 'a', 'A', 'é', 'É', 'straße', 'STRASSE', 'σ', 'ς', 'Σ', 'ος', 'ΟΣ', 'ſ', 's', 'S', 'k'];
    const more = [
      'K',
      '\u212a',
      'ı',
      'İ',
      'i',
      'I',
      'c++',
      '.net',
      'e-mail',
      'x_y',
      '日本',
      '𝒜',
      '😀',
      '1',
      'ß',
      'ẞ',
      'µ',
      'μ',
      'ϑ',
      'θ',
      'д',
      '\u1c81',
      'ǆ',
      'ǅ',
      'Ǆ',
    ];
    const gap = fc.constantFrom(' ', ' ', ' ', '  ', '\n', '\t', '\u00a0', '\u2003', '-', '.', ',', '', '', '_', '/', '(', ')', '\u0301');
    // A few words for the spellings and the text of one case, so that the spellings stand in the text.
    const one = fc.shuffledSubarray([...words, ...more], { minLength: 2, maxLength: 5 }).chain((pool) => {
      const word = fc.constantFrom(...pool);
      const avoid = fc.tuple(fc.array(word, { minLength: 1, maxLength: 3 }), fc.constantFrom(' ', ' ', '  ', '\t', '')).map(([parts, by]) => parts.join(by));
      const terminology = fc.array(fc.record({ use: fc.constantFrom('U', 'V', 'git'), avoid: fc.array(avoid, { minLength: 1, maxLength: 3 }) }), {
        minLength: 1,
        maxLength: 5,
      });
      const text = fc.array(fc.tuple(word, gap), { minLength: 0, maxLength: 30 }).map((parts) => parts.map(([w, g]) => w + g).join(''));
      return fc.tuple(terminology, text);
    });
    let hits = 0;
    fc.assert(
      fc.property(one, ([terms, written]) => {
        const ours = found(written, terms);
        hits += ours.length;
        expect(ours).toEqual(reference(written, terms));
      }),
      { numRuns: 1000 },
    );
    // Measured: 2,458 hits in the 1,000 texts.
    expect(hits).toBeGreaterThan(1000);
  });

  it('folds every letter as a case-insensitive regular expression with the u flag does', { timeout: 60_000 }, () => {
    // Every character with an upper or a lower case, and what those are made of.
    const cased = new Set<number>();
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const s = String.fromCodePoint(c);
      const forms = [s.toLowerCase(), s.toUpperCase()];
      if (forms.every((form) => form === s)) continue;
      cased.add(c);
      for (const form of forms) for (const ch of form) cased.add(ch.codePointAt(0)!);
    }
    const all = [...cased].sort((a, b) => a - b);
    expect(all.length).toBeGreaterThan(2800);
    const line = all.map((c) => String.fromCodePoint(c)).join('');
    const wrong: string[] = [];
    for (const c of all) {
      const same = new Set([...line.matchAll(new RegExp(`\\u{${c.toString(16)}}`, 'giu'))].map((m) => m[0]));
      const fold = foldCase(String.fromCodePoint(c));
      for (const other of all) {
        const ch = String.fromCodePoint(other);
        if ((foldCase(ch) === fold) !== same.has(ch)) wrong.push(`U+${c.toString(16)} and U+${other.toString(16)}`);
      }
      if (wrong.length > 20) break;
    }
    expect(wrong).toEqual([]);
  });

  it('keeps the length of a text when it folds it', () => {
    for (const text of ['İstanbul İ', 'ΟΔΟΣ', 'Straße ẞ', '𝒜𝒜', 'ǅ', '']) expect([text, foldCase(text).length]).toEqual([text, text.length]);
    expect(foldCase('ΟΔΟΣ ſ K')).toBe('οδοσ s k');
  });
});

describe('findTerms: time', () => {
  const para = 'The quick brown fox jumps over the lazy dog and keeps running through the documentation of the product.\n\n';
  const pageOf = (kb: number) => para.repeat(Math.ceil((kb * 1024) / para.length));
  /** Milliseconds `run` takes. */
  function time(run: () => void): number {
    const started = performance.now();
    run();
    return performance.now() - started;
  }

  it('does not take longer with 36,201 spellings than with one, but for sorting them once', () => {
    // The file of the review: `{"use":"u","avoid":["a<n>"]}` up to a megabyte. 43 s for the first page before.
    const terminology = Array.from({ length: 36_201 }, (_, i) => ({ use: 'u', avoid: [`a${i.toString(36)}`] }));
    const text = pageOf(50);
    // Measured: 13 ms for the first text (sorting the spellings), 2 ms for the second.
    expect(time(() => findTerms(text, terminology))).toBeLessThan(3000);
    expect(time(() => findTerms(text, terminology))).toBeLessThan(1000);
    expect(findTerms('a1 or A2 but not a1-x or xa1', terminology).map((h) => h.text)).toEqual(['a1', 'A2', 'a1']);
  });

  it('takes time in proportion to the text for spellings and a text made to be slow', () => {
    // A hundred spellings that are each the beginning of the next, in a text where each of them fits everywhere.
    const terminology = [{ use: 'u', avoid: Array.from({ length: 100 }, (_, i) => 'a '.repeat(i + 1).trim()) }];
    const text = 'a '.repeat(10_000);
    // Measured: 77 ms.
    expect(time(() => findTerms(text, terminology))).toBeLessThan(5000);
    // One spelling is not found again inside its own hit, as a regular expression goes on after its match.
    expect(findTerms('a a a', terminology).map((h) => [h.at, h.text])).toEqual([
      [0, 'a a a'],
      [0, 'a a'],
      [0, 'a'],
      [2, 'a'],
      [4, 'a'],
    ]);
  });
});
