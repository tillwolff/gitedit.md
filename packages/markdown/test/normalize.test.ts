import fc from 'fast-check';
import type { Link, Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { describe, expect, it } from 'vitest';
import { fragmentExtensions } from '../src/extensions';
import { normalizePositions, parse } from '../src/index';
import { SEARCH_BUDGET_BASE, SEARCH_BUDGET_FACTOR, findEscaped } from '../src/normalize';
import { allNodes, positionProblems } from './helpers';

/**
 * Where the literal autolinks of the GFM transform are in the source (R3-14). The transform makes them from the text
 * of a paragraph and gives them no position; `normalizePositions` finds each one's text in the source again. It did
 * so with a regular expression built from that text, which the engine refuses to compile for a long text: `parse()`
 * threw on a page with one long address.
 */

const unlimited = (): { left: number } => ({ left: Infinity });
const find = (text: string, key: string, from = 0, to = text.length): [number, number] | null => findEscaped(text, key, from, to, unlimited());

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** The links of a page that the transform made, as their text and the source at their position. */
function literalLinks(src: string): [string, string][] {
  const doc = parse(src);
  expect(positionProblems(doc.mdast, src.length)).toEqual([]);
  return allNodes(doc.mdast)
    .filter((n): n is Link => n.type === 'link')
    .map((n) => [(n.children[0] as { value: string }).value, src.slice(n.position!.start.offset, n.position!.end.offset)]);
}

describe('the text of a literal autolink in the source', () => {
  it('is found where the source reads like it', () => {
    expect(find('see foo@bar.com now', 'foo@bar.com')).toEqual([4, 15]);
    expect(find('abcabcabd', 'abcabd')).toEqual([3, 9]);
    expect(find('aaaaab', 'aab')).toEqual([3, 6]);
    expect(find('abc', 'abcd')).toBeNull();
    expect(find('abc', '')).toBeNull();
    expect(find('', 'a')).toBeNull();
  });

  it('is found behind backslash escapes, which belong to the character they escape', () => {
    // `\+` is a plus sign for Markdown: the text of the link has no backslash.
    expect(find('<foo\\+@bar.example.com>', 'foo+@bar.example.com')).toEqual([1, 22]);
    // The backslash of a first escaped character is inside the range.
    expect(find('x \\_a@b.c', '_a@b.c')).toEqual([2, 9]);
    // An escaped backslash is one backslash, and it does not escape what follows it.
    expect(find('x \\\\_a@b.c', '_a@b.c')).toEqual([4, 10]);
    expect(find('x \\\\_a@b.c', '\\_a@b.c')).toEqual([2, 10]);
    // A backslash before a letter is a backslash.
    expect(find('a\\b', 'a\\b')).toEqual([0, 3]);
    // The source `\.` is a dot: it is not the text `\.`.
    expect(find('a\\.b', 'a.b')).toEqual([0, 4]);
    expect(find('a\\.b', 'a\\.b')).toBeNull();
  });

  it('is looked for between the two offsets only', () => {
    expect(find('ab ab ab', 'ab', 1)).toEqual([3, 5]);
    expect(find('ab ab ab', 'ab', 1, 4)).toBeNull();
    expect(find('ab ab ab', 'ab', 1, 5)).toEqual([3, 5]);
    // A backslash at the end of the stretch escapes nothing inside it.
    expect(find('a\\.', 'a\\', 0, 2)).toEqual([0, 2]);
  });

  it('is given up when the budget of its run is used up', () => {
    const budget = { left: 10 };
    expect(findEscaped(`${'x'.repeat(20)}ab`, 'ab', 0, 22, budget)).toBeNull();
    expect(budget.left).toBeLessThanOrEqual(0);
    expect(findEscaped(`${'x'.repeat(5)}ab`, 'ab', 0, 7, { left: 10 })).toEqual([5, 7]);
  });

  // The characters that matter: letters that repeat, punctuation of addresses, the backslash.
  const SOURCE = fc.string({ unit: fc.constantFrom('a', 'a', 'b', 'w', '.', '_', '+', '@', '\\', ' ', '&'), maxLength: 24 });

  /** The stretch without its backslash escapes, and where each character of that begins and ends in the source. */
  function unescaped(source: string, from: number, to: number): { value: string; starts: number[]; ends: number[] } {
    let value = '';
    const starts: number[] = [];
    const ends: number[] = [];
    for (let p = from; p < to;) {
      starts.push(p);
      let ch = source[p++]!;
      if (ch === '\\' && p < to && /[!-/:-@[-`{-~]/.test(source[p]!)) ch = source[p++]!;
      value += ch;
      ends.push(p);
    }
    return { value, starts, ends };
  }

  const CASE = fc
    .tuple(
      SOURCE,
      fc.nat(24),
      fc.nat(24),
      fc.nat(24),
      fc.integer({ min: 1, max: 8 }),
      fc.string({ unit: fc.constantFrom('a', 'b', '.', '_', '\\', '@'), minLength: 1, maxLength: 3 }),
    )
    .map(([source, a, b, at, length, other]) => {
      const from = Math.min(a, b, source.length);
      const to = Math.min(Math.max(a, b), source.length);
      const { value } = unescaped(source, from, to);
      // Mostly a text that is there, sometimes one that may not be.
      const key = value.length > 0 && at % 4 !== 0 ? value.slice(at % value.length, (at % value.length) + length) : other;
      return { source, from, to, key };
    });

  it('is found where a search of the source without its escapes finds it', () => {
    fc.assert(
      fc.property(CASE, ({ source, from, to, key }) => {
        const { value, starts, ends } = unescaped(source, from, to);
        const at = value.indexOf(key);
        expect(find(source, key, from, to)).toEqual(at < 0 ? null : [starts[at], ends[at + key.length - 1]]);
      }),
      { numRuns: 5000 },
    );
  });

  it('is found where the regular expression found it, for a text and a source without a backslash of their own', () => {
    // What `normalizePositions` built before: every character, with a backslash allowed before ASCII punctuation.
    const before = (source: string, key: string, from: number, to: number): [number, number] | null => {
      let pattern = '';
      for (const ch of key) {
        const escaped = ch.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
        pattern += /[!-/:-@[-`{-~]/.test(ch) ? `\\\\?${escaped}` : escaped;
      }
      const re = new RegExp(pattern, 'g');
      re.lastIndex = from;
      const m = re.exec(source);
      return m && m.index + m[0].length <= to ? [m.index, m.index + m[0].length] : null;
    };
    let compared = 0;
    fc.assert(
      fc.property(CASE, ({ source, from, to, key }) => {
        // Two backslashes are one for Markdown: the expression read the second one as an escape of what follows. And
        // it found a backslash of the text in the backslash of an escape (`\\.` is a dot).
        if (source.includes('\\\\') || key.includes('\\')) return;
        compared++;
        expect(find(source, key, from, to)).toEqual(before(source, key, from, to));
      }),
      { numRuns: 5000 },
    );
    expect(compared).toBeGreaterThan(2000);
  });
});

describe('a page with one long address (R3-14)', () => {
  // Before: `SyntaxError: Invalid regular expression: … Stack overflow` (or `Regular expression too large`) out of
  // `parse()`, for each of these.
  it.each([
    ['www.a< again and again', `x <${'www.a<'.repeat(6000)}`, 35_000],
    ['dots', `x <www.a/${'.b'.repeat(16_000)}c`, 32_000],
    ['64,000 letters', `x <www.${'a'.repeat(64_000)}`, 64_000],
    ['escapes', `x <www.a/${'\\_b'.repeat(12_000)}`, 24_000],
  ])('is parsed, and the address has its place: %s', (_name, src, least) => {
    const links = literalLinks(src);
    expect(links).toHaveLength(1);
    const [shown, source] = links[0]!;
    expect(shown.length).toBeGreaterThan(least);
    expect(source.startsWith('www.')).toBe(true);
    // The source at the link's place is its text, with the backslashes of its escapes (compared as a whole: a
    // difference would print both).
    expect(source.replace(/\\_/g, '_') === shown).toBe(true);
  });
});

describe('a run of addresses that are not in the source as they are shown (R3-14)', () => {
  // `&amp;` in the source is `&` in the text of the link: such a link is not found and gets an empty place. The
  // expression was run to the end of the page for each of them, and the next located link was looked for from each
  // one in turn.
  const tree = (src: string): Root => {
    const ext = fragmentExtensions();
    return fromMarkdown(src, { extensions: ext.micromark, mdastExtensions: ext.fromMarkdown }) as Root;
  };

  it('is placed at once in one paragraph of 16,000 of them', () => {
    // Before: 3 s for the positions alone. Measured now: 0.1 s.
    const src = 'x <www.a/&amp;b '.repeat(16_000);
    const mdast = tree(src);
    expect(time(() => normalizePositions(mdast, src))).toBeLessThan(1000);
    expect(positionProblems(mdast, src.length)).toEqual([]);
  });

  it('is placed at once in 15,000 paragraphs of one each', () => {
    // Before: 1.2 s for the positions alone. Measured now: 25 ms.
    const src = 'x <www.a/&amp;b\n\n'.repeat(15_000);
    const mdast = tree(src);
    expect(time(() => normalizePositions(mdast, src))).toBeLessThan(400);
    expect(positionProblems(mdast, src.length)).toEqual([]);
  });

  it('does not hide the addresses behind them that are', () => {
    // Addresses that are not found (2,000 times the same one, 60 different ones), then one that is.
    for (const [count, hidden] of [
      [2000, (_: number) => 'x <www.a/&amp;b '],
      [60, (i: number) => `x <www.a${i}/&amp;b `],
    ] as const) {
      const src = `${Array.from({ length: count }, (_, i) => hidden(i)).join('')}x <www.found.example/c d`;
      const links = literalLinks(src);
      expect(links).toHaveLength(count + 1);
      expect(links.at(-1)).toEqual(['www.found.example/c', 'www.found.example/c']);
      expect(links.slice(0, count).every(([, source]) => source === '')).toBe(true);
    }
  });

  it('gives every node a place when a run uses its budget up', () => {
    // More different addresses that are not found than the budget pays for, in one long run: the ones behind them
    // get the place of an address that is not found.
    const count = 4 * SEARCH_BUDGET_FACTOR;
    const src = `${Array.from({ length: count }, (_, i) => `x <www.a${i}/&amp;b ${'y'.repeat(SEARCH_BUDGET_BASE / 64)} `).join('')}x <www.found.example/c d`;
    const links = literalLinks(src);
    expect(links).toHaveLength(count + 1);
    expect(links.at(-1)![0]).toBe('www.found.example/c');
    expect(links.at(-1)![1]).toBe('');
    const nodes: Nodes[] = allNodes(parse(src).mdast);
    expect(nodes.every((n) => n.position?.start.offset !== undefined && n.position.end.offset !== undefined)).toBe(true);
  });
});
