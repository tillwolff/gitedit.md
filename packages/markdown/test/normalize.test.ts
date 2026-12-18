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

  it('is found behind character references, which are the character they stand for (review of pull request 160)', () => {
    // An address written so that no program reads it out of the page: the text of the link has an @.
    expect(find('mail me&#64;x.org now', 'me@x.org')).toEqual([5, 17]);
    expect(find('me&#x40;x.org', 'me@x.org')).toEqual([0, 13]);
    expect(find('me&#X40;x.org', 'me@x.org')).toEqual([0, 13]);
    expect(find('me&commat;x.org', 'me@x.org')).toEqual([0, 15]);
    expect(find('www.a/&amp;b', 'www.a/&b')).toEqual([0, 12]);
    // A first and a last character that are written as a reference are inside the range whole.
    expect(find('x &#119;ww.a.b&#47; y', 'www.a.b/')).toEqual([2, 19]);
    // What is no reference for the parser is text: a name HTML does not know, no semicolon, too many digits, none.
    expect(find('a&bogus;b', 'a&bogus;b')).toEqual([0, 9]);
    expect(find('a&amp b', 'a&amp b')).toEqual([0, 7]);
    expect(find('a&#12345678;b', 'a&#12345678;b')).toEqual([0, 13]);
    expect(find('a&#x1234567;b', 'a&#x1234567;b')).toEqual([0, 13]);
    expect(find('a&#;b &#x;', 'a&#;b &#x;')).toEqual([0, 10]);
    // The source `&amp;` is an ampersand: it is not the text `&amp;`.
    expect(find('a&amp;b', 'a&amp;b')).toBeNull();
    expect(find('a&amp;amp;b', 'a&amp;b')).toEqual([0, 11]);
    // An escaped & starts no reference, and a backslash that is written as a reference escapes nothing.
    expect(find('a\\&amp;b', 'a&amp;b')).toEqual([0, 8]);
    expect(find('a&#92;.b', 'a\\.b')).toEqual([0, 8]);
    // A reference that ends behind the stretch is none inside it.
    expect(find('a&amp;b', 'a&am', 0, 4)).toEqual([0, 4]);
    expect(find('a&amp;b', 'a&', 0, 6)).toEqual([0, 6]);
    // A name that stands for two characters: all of it is in the range, whichever of the two the text starts or ends with.
    expect(find('a&NotEqualTilde;b', 'a\u2242\u0338b')).toEqual([0, 17]);
    expect(find('a&NotEqualTilde;b', '\u0338b')).toEqual([1, 17]);
    expect(find('a&NotEqualTilde;b', 'a\u2242')).toEqual([0, 16]);
    // A number that stands for no character, and a NUL in the source, are U+FFFD for the parser.
    expect(find('a&#0;b', 'a\uFFFDb')).toEqual([0, 6]);
    expect(find('a&#xD800;b', 'a\uFFFDb')).toEqual([0, 10]);
    expect(find('a\u0000b', 'a\uFFFDb')).toEqual([0, 3]);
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
    // The budget counts the characters of the source that were read, an escape and a reference by their length.
    const read = { left: 100 };
    expect(findEscaped('a\\.b&#64;c &amp; d', 'zz', 0, 19, read)).toBeNull();
    expect(read.left).toBe(81);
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

  // The same with character references in the source: ones the parser reads, ones it does not, and their parts.
  const REFERENCES = [
    '&#64;',
    '&#x40;',
    '&commat;',
    '&amp;',
    '&#46;',
    '&period;',
    '&NotEqualTilde;',
    '&Afr;',
    '&#0;',
    '&bogus;',
    '&#12345678;',
    '&#;',
    '&am',
    '&#6',
    ';',
    '#',
    '&',
    '\u0000',
  ];
  const SOURCE_WITH_REFERENCES = fc
    .array(fc.oneof({ weight: 3, arbitrary: fc.constantFrom('a', 'b', '.', '@', '\\', ' ', '_') }, { weight: 2, arbitrary: fc.constantFrom(...REFERENCES) }), {
      maxLength: 14,
    })
    .map((parts) => parts.join(''));

  /** The stretch as the parser reads text, by an expression: what each source character or reference stands for, and where it begins and ends. */
  function read(source: string, from: number, to: number): { value: string; starts: number[]; ends: number[] } {
    const stretch = source.slice(from, to);
    let value = '';
    const starts: number[] = [];
    const ends: number[] = [];
    const TOKEN = /\\([!-/:-@[-`{-~])|&#[xX]([0-9a-fA-F]{1,6});|&#([0-9]{1,7});|&([A-Za-z0-9]{1,31});|[^]/gy;
    for (let m = TOKEN.exec(stretch); m; m = TOKEN.exec(stretch)) {
      let stands = m[0];
      if (m[1] !== undefined) stands = m[1];
      else if (m[2] !== undefined || m[3] !== undefined) {
        const code = m[2] !== undefined ? Number.parseInt(m[2], 16) : Number.parseInt(m[3]!, 10);
        // The numbers the parts above can make (0, 6, 46, 64): no character below 9, else the character.
        stands = code < 9 ? '\uFFFD' : String.fromCodePoint(code);
      } else if (m[4] !== undefined) {
        const named = NAMED[m[4]];
        // A name HTML does not know is text: its & alone here, the rest in the next rounds.
        if (named === undefined) {
          stands = '&';
          TOKEN.lastIndex = m.index + 1;
        } else stands = named;
      } else if (stands === '\u0000') stands = '\uFFFD';
      for (const unit of stands.split('')) {
        value += unit;
        starts.push(from + m.index);
        ends.push(from + TOKEN.lastIndex);
      }
    }
    return { value, starts, ends };
  }
  /** What the names above stand for, written out: the test does not ask the library the code asks. */
  const NAMED: Record<string, string> = { commat: '@', amp: '&', period: '.', NotEqualTilde: '\u2242\u0338', Afr: '\u{1D504}' };

  it('is found where a search of the source as the parser reads it finds it, with character references', () => {
    const CASES = fc.tuple(SOURCE_WITH_REFERENCES, fc.nat(60), fc.nat(60), fc.nat(60), fc.integer({ min: 1, max: 6 })).map(([source, a, b, at, length]) => {
      // Mostly the whole source, sometimes a stretch that begins or ends inside a reference.
      const from = a % 3 === 0 ? a % (source.length + 1) : 0;
      const to = b % 3 === 0 ? from + (b % (source.length - from + 1)) : source.length;
      const { value } = read(source, from, to);
      const key = value.length > 0 && at % 5 !== 0 ? value.slice(at % value.length, (at % value.length) + length) : 'a@b';
      return { source, from, to, key };
    });
    let found = 0;
    fc.assert(
      fc.property(CASES, ({ source, from, to, key }) => {
        const { value, starts, ends } = read(source, from, to);
        const at = value.indexOf(key);
        if (at >= 0) found++;
        expect(find(source, key, from, to)).toEqual(at < 0 ? null : [starts[at], ends[at + key.length - 1]]);
      }),
      { numRuns: 5000 },
    );
    expect(found).toBeGreaterThan(2000);
  });

  it('reads the source as the parser does: the text of a paragraph is found in its source', () => {
    // The parser itself says what a source stands for (the value of the text node of a paragraph of it).
    let compared = 0;
    fc.assert(
      fc.property(SOURCE_WITH_REFERENCES, (body) => {
        const source = `x${body}x`;
        const tree = fromMarkdown(source) as Root;
        const paragraph = tree.children[0];
        if (tree.children.length !== 1 || paragraph?.type !== 'paragraph' || paragraph.children.length !== 1 || paragraph.children[0]!.type !== 'text') return;
        compared++;
        expect(find(source, paragraph.children[0]!.value)).toEqual([0, source.length]);
      }),
      { numRuns: 5000 },
    );
    expect(compared).toBeGreaterThan(3000);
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
  // `&amp;` in the source is `&` in the text of the link. Such a link was not found and got an empty place: the
  // expression was run to the end of the page for each of them, and the next located link was looked for from each
  // one in turn. Now the source is read as the parser reads it, so each is found (review of pull request 160).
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

  it('has every address at its place in the source, and the addresses behind them', () => {
    for (const [count, written] of [
      [2000, (_: number) => 'x <www.a/&amp;b '],
      [300, (i: number) => `x <www.a${i}/&amp;b `],
    ] as const) {
      const src = `${Array.from({ length: count }, (_, i) => written(i)).join('')}x <www.found.example/c d`;
      const links = literalLinks(src);
      expect(links).toHaveLength(count + 1);
      expect(links.at(-1)).toEqual(['www.found.example/c', 'www.found.example/c']);
      expect(links.slice(0, count).every(([shown, source]) => source === shown.replace('&', '&amp;'))).toBe(true);
    }
  });

  it("places 200 addresses written with a character reference, and the two links behind them (the review's paragraph)", () => {
    // More than the search budget paid for when such an address was not found: the two links behind them, which
    // are in the source as they are shown, got an empty place, and so did every address.
    const emails = Array.from({ length: 200 }, (_, i) => `u${i}&#64;x.org`).join(', ');
    const src = `Intro.\n\nContacts: ${emails}, see "www.site.org" and ,www.other.org now.\n\nLast paragraph.\n`;
    const links = literalLinks(src);
    expect(links).toHaveLength(202);
    expect(links.slice(0, 200)).toEqual(Array.from({ length: 200 }, (_, i) => [`u${i}@x.org`, `u${i}&#64;x.org`]));
    expect(links.slice(200)).toEqual([
      ['www.site.org', 'www.site.org'],
      ['www.other.org', 'www.other.org'],
    ]);
    // The text between the links is the source between them: the nodes of the paragraph follow one another without
    // a gap, and each text node's source is its text.
    const paragraph = parse(src).mdast.children[1] as { position: { start: { offset: number }; end: { offset: number } }; children: Nodes[] };
    let end = paragraph.position.start.offset;
    for (const node of paragraph.children) {
      expect(node.position!.start.offset).toBe(end);
      end = node.position!.end.offset!;
      expect(node.type !== 'text' || src.slice(node.position!.start.offset, end) === node.value).toBe(true);
    }
    expect(end).toBe(paragraph.position.end.offset);
  });

  // Addresses written in every way the parser reads as the same text.
  const WRITTEN: Record<string, readonly string[]> = {
    '@': ['@', '\\@', '&#64;', '&#x40;', '&commat;'],
    '.': ['.', '\\.', '&#46;', '&period;'],
    _: ['_', '\\_', '&lowbar;', '&#95;'],
    '+': ['+', '\\+', '&plus;'],
    a: ['a', '&#97;', '&#x61;'],
    w: ['w', '&#119;'],
    '/': ['/', '\\/', '&sol;'],
    '&': ['&amp;', '\\&', '&#38;'],
  };
  const written = (shown: string): fc.Arbitrary<string> =>
    fc.tuple(...shown.split('').map((ch) => (WRITTEN[ch] ? fc.constantFrom(...WRITTEN[ch]) : fc.constant(ch)))).map((parts) => parts.join(''));
  const ADDRESS = fc
    .constantFrom('ab_c+d@example.org', 'www.example.org/a_b/c&d', 'a.b@c.example.com', 'www.a.org', 'me@x.org')
    .chain((shown) => written(shown).map((source) => ({ shown, source })));
  const PARAGRAPH = fc.array(fc.tuple(fc.constantFrom('See ', 'or "', ', ', '(', 'and\n'), ADDRESS, fc.constantFrom(' now', '"', ')', ',', '')), {
    minLength: 1,
    maxLength: 6,
  });

  it('places every link the parser makes of such addresses where it is written, however it is written', () => {
    let seen = 0;
    fc.assert(
      fc.property(PARAGRAPH, (parts) => {
        const src = `${parts.map(([before, address, after]) => `${before}${address.source}${after}`).join(' ')}\n`;
        const doc = parse(src);
        expect(positionProblems(doc.mdast, src.length)).toEqual([]);
        const links = allNodes(doc.mdast).filter((n): n is Link => n.type === 'link');
        for (const link of links) {
          const source = src.slice(link.position!.start.offset, link.position!.end.offset);
          const shown = (link.children[0] as { value: string }).value;
          // The source at the link's place is the link's text as written (a link the parser saw in the source), or
          // the parser reads it as the link's text (a link the transform made of the paragraph's text).
          const reads = (fromMarkdown(`x${source}x`) as Root).children[0] as { children: { value: string }[] };
          expect([source, source === shown || reads.children.map((c) => c.value).join('') === `x${shown}x`]).toEqual([source, true]);
          expect(source).not.toBe('');
          if (source !== shown) seen++;
        }
      }),
      { numRuns: 1500 },
    );
    // Links whose source is not their text: the ones this is about.
    expect(seen).toBeGreaterThan(1000);
  });
});

describe('links without a place whose text is not in the source (R3-14)', () => {
  // The parser's own links are in the source. A tree that other code made or changed may hold a link that is not:
  // it gets an empty place, and what it costs is bounded.
  const paragraphOf = (src: string, texts: readonly string[]): Root => {
    const at = (offset: number) => ({ line: 1, column: offset + 1, offset });
    const position = { start: at(0), end: at(src.length) };
    const children = texts.flatMap((value): Nodes[] => [
      { type: 'link', url: `http://${value}`, title: null, children: [{ type: 'text', value }] },
      { type: 'text', value: ' ' },
    ]);
    return { type: 'root', position, children: [{ type: 'paragraph', position, children: children as never }] };
  };
  const places = (root: Root, src: string): string[] =>
    allNodes(root)
      .filter((n): n is Link => n.type === 'link')
      .map((n) => src.slice(n.position!.start.offset, n.position!.end.offset));

  it('are placed at once: 16,000 of them in one paragraph, the same one and different ones', () => {
    const src = `${'www.here.example '.repeat(16_000)}www.found.example`;
    for (const absent of [(_: number) => 'www.absent.example', (i: number) => `www.absent${i}.example`]) {
      const root = paragraphOf(src, [...Array.from({ length: 16_000 }, (_, i) => absent(i)), 'www.found.example']);
      // Measured: 0.2 s (the same one: it is looked for once) and 0.3 s (different ones: up to the budget).
      expect(time(() => normalizePositions(root, src))).toBeLessThan(2500);
      expect(positionProblems(root, src.length)).toEqual([]);
      expect(
        places(root, src)
          .slice(0, 16_000)
          .every((source) => source === ''),
      ).toBe(true);
    }
  });

  it('do not hide the links behind them that are in the source', () => {
    const src = 'a www.one.example b www.two.example c';
    const root = paragraphOf(src, ['www.absent.example', 'www.one.example', 'www.absent.example', 'www.other.example', 'www.two.example']);
    normalizePositions(root, src);
    expect(places(root, src)).toEqual(['', 'www.one.example', '', '', 'www.two.example']);
    expect(positionProblems(root, src.length)).toEqual([]);
  });

  it('give every node a place when a run uses its budget up', () => {
    // More different texts that are not found than the budget pays for, in one long run: the links behind them get
    // the place of one that is not found.
    const count = 4 * SEARCH_BUDGET_FACTOR;
    const src = `${'y'.repeat(count * (SEARCH_BUDGET_BASE / 64))} www.found.example`;
    const root = paragraphOf(src, [...Array.from({ length: count }, (_, i) => `www.absent${i}.example`), 'www.found.example']);
    normalizePositions(root, src);
    expect(places(root, src).at(-1)).toBe('');
    expect(positionProblems(root, src.length)).toEqual([]);
    // Fewer than the budget pays for: the link behind them is found.
    const few = paragraphOf(src, [...Array.from({ length: 8 }, (_, i) => `www.absent${i}.example`), 'www.found.example']);
    normalizePositions(few, src);
    expect(places(few, src).at(-1)).toBe('www.found.example');
  });
});
