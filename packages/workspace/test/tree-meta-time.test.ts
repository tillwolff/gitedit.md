import { describe, expect, it } from 'vitest';
import { extractPageMeta, type MetaProfile } from '../src/index';
import { MAX_FULL_PARSED_FRONT_MATTER, MAX_TITLE_SOURCE } from '../src/tree/meta';

/**
 * What the start of one page can cost the page tree (R3-14). The tree reads the first 64 KB of every page of a
 * repository when the repository opens, and a page is text somebody else may have written. Each shape here took
 * time that grew with the square of its length (or faster): seconds for one page.
 *
 * The time limits are far above what was measured (in the comments) and far below what the old code took, which
 * still ended after seconds: these tests fail without the fix, they do not hang.
 */

const P: MetaProfile = { titleSource: 'frontmatter-h1-filename', orderKey: 'order' };

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** The page's metadata, read within `limit` milliseconds. */
function metaWithin(limit: number, text: string, profile: MetaProfile = P): ReturnType<typeof extractPageMeta> {
  let meta = extractPageMeta('', profile);
  expect(time(() => (meta = extractPageMeta(text, profile)))).toBeLessThan(limit);
  return meta;
}

const SPACES = ' '.repeat(64_000);

describe('a line with a long run of spaces at the start of a page (R3-14)', () => {
  // Before: 1.7 to 3.4 s for each heading (two expressions that tried the rest of the line from every space of the
  // run), 0.8 to 3.4 s for each front matter value. Measured now: 1 ms or less.
  it.each([
    // A heading of more than 256 characters shows its start and `…` (below).
    ['a heading, the run inside its text', `# a${SPACES}b\n`, 'a…'],
    ['a heading, tabs', `#\ta${'\t'.repeat(64_000)}b\n`, 'a…'],
    ['a heading, the run before its closing #', `# a${SPACES}#\n`, 'a'],
    ['a heading, runs around a # inside its text', `# a${SPACES.slice(32_000)}#${SPACES.slice(32_000)}b\n`, 'a…'],
    ['a heading of level 2 before the title', `## a${SPACES}b\n# Title\n`, 'Title'],
    ['a heading that ends in a line separator, which makes it none', `# a${SPACES}\u2028\n# Title\n`, 'Title'],
    ['a front matter title, plain', `---\ntitle: a${SPACES}b\n---\n# H\n`, 'a b'],
    ['a front matter title, quoted', `---\ntitle: "a${SPACES}b"\n---\n# H\n`, 'a b'],
    ['a front matter title in [ ]', `---\ntitle: [a${SPACES}b]\n---\n# H\n`, 'H'],
  ])('reads %s at once', (_name, text, title) => {
    expect(metaWithin(500, text).title).toBe(title);
  });

  it('reads a heading between two runs before a line separator at once', () => {
    // Before: the cube of the runs, 18 s for 3,000 spaces each and about 2 s for these.
    const run = ' '.repeat(1500);
    expect(metaWithin(500, `#${run}a${run}\u2028\n# Title\n`).title).toBe('Title');
  });

  it('reads a line that looks like the start of a code fence and ends in a line separator at once', () => {
    // Before: `(.*)$` gave the fence back character by character, 1.2 to 1.6 s for each of these.
    expect(metaWithin(500, `${'`'.repeat(32_000)}${'a'.repeat(32_000)}\u2028\n# Title\n`).title).toBe('Title');
    expect(metaWithin(500, `${'~'.repeat(64_000)}\u2028\n# Title\n`).title).toBe('Title');
  });
});

describe('a long heading at the start of a page (R3-14)', () => {
  // The heading's text went to the Markdown parser whole, to lose its inline markup, and the parser takes the square
  // of the length of one run of inline text for these shapes: half a minute for some at 64,000 characters. Now the
  // tree hands it the first 256 characters. Each shape is read first at the length at which the old code took 1 to
  // 3 s (so that the test fails without the cut instead of running for minutes), then at 257 and at 64,000.
  // Measured now: 5 ms or less for each.
  it.each([
    ['*_', 16_000, (n: number) => '*_'.repeat(n / 2)],
    ['<!--', 16_000, (n: number) => '<!--'.repeat(n / 4)],
    ['](', 32_000, (n: number) => `[a${']('.repeat(n / 2)}`],
    ['a*', 24_000, (n: number) => 'a*'.repeat(n / 2)],
    ['[a][b]', 64_000, (n: number) => '[a][b]'.repeat(n / 6)],
    [']', 16_000, (n: number) => ']'.repeat(n)],
    ['http://a.b/&a;&a;…&a', 10_000, (n: number) => `http://a.b/${'&a;'.repeat(n / 3)}&a`],
    ['www._', 8000, (n: number) => 'www._'.repeat(n / 5)],
    ['[a](b (', 24_000, (n: number) => '[a](b ('.repeat(n / 7)],
    // One comment for the parser, so the tree's own expressions strip it: they took the square of its length.
    ['<!--[[[…-->', 64_000, (n: number) => `<!--${'['.repeat(n)}-->`],
  ])('reads a heading of %s at once, and shows its first 256 characters', (_name, slow, make) => {
    metaWithin(500, `# ${make(slow)}\n\nText.\n`);
    for (const length of [257, 1000, 64_000]) {
      const source = make(length + 8).slice(0, length);
      const start = extractPageMeta(`# ${source.slice(0, MAX_TITLE_SOURCE)}\n`, P).title;
      expect(start).not.toBeNull();
      expect(metaWithin(500, `# ${source}\n\nText.\n`)).toMatchObject({ title: `${start}…`, titleSource: 'h1' });
      // The same for a setext heading (after a word: a line that starts with `<!--` is a comment for the scanner).
      const setext = `Title ${source}`;
      const setextStart = extractPageMeta(`# ${setext.slice(0, MAX_TITLE_SOURCE)}\n`, P).title;
      expect(metaWithin(500, `${setext}\n===\n\nText.\n`).title).toBe(`${setextStart}…`);
    }
  });

  // A heading of more than 256 characters is shortened before the cut (an address counts as `#`, tags as `<b>`),
  // which looks for the end of every address, tag and code span. Each search that fails could run to the end of the line:
  // these are the shapes with the most of them, four times the size of what the tree reads of a page. Measured: 30 ms
  // or less for each.
  it.each([
    ['[ and ]( without any )', (n: number) => `${'['.repeat(n / 3)}${']('.repeat(n / 3)}`],
    ['31 [ and ](, then text without a )', (n: number) => `${'['.repeat(31)}${']('.repeat(31)}${'a'.repeat(n)}`],
    ['[](( that a ) at the end closes', (n: number) => `${'[]('.repeat(n / 3)})`],
    [
      'runs of backticks, each of another length',
      (n: number) => Array.from({ length: Math.floor(Math.sqrt(2 * n)) }, (_, i) => `${'`'.repeat(i + 1)}a`).join(''),
    ],
    ['tags that open a quote', (n: number) => `<a ' <b " `.repeat(n / 10)],
    ['tags without their >', (n: number) => '<a '.repeat(n / 3)],
    ['comments without their end', (n: number) => '<!-- '.repeat(n / 5)],
    ['tags alone', (n: number) => '<a>'.repeat(n / 3)],
    ['one run of backticks', (n: number) => '`'.repeat(n)],
    [
      'runs of backticks that count down',
      (n: number) => {
        const runs = Math.floor(Math.sqrt(2 * n));
        return Array.from({ length: runs }, (_, i) => `${'`'.repeat(runs - i)}a`).join('');
      },
    ],
    ['links whose title has no end', (n: number) => '[a](b "c '.repeat(n / 9)],
    ['links whose title in ( ) has no end', (n: number) => '[a](b (c '.repeat(n / 9)],
    ['links with a title and no )', (n: number) => '[a](b "c" '.repeat(n / 10)],
    ['links in < without a >', (n: number) => '[a](<b '.repeat(n / 7)],
    ['links in < with a > at the end', (n: number) => `${'[a](<b '.repeat(n / 7)}>`],
    ['links with a blank in the address', (n: number) => '[a](b c)'.repeat(n / 8)],
    ['< before a name and a comma', (n: number) => `${'<a,'.repeat(n / 3)}>`],
    ['< and one long name', (n: number) => `${'<'.repeat(n / 2)}${'a'.repeat(n / 2)}>`],
    ['< before an address without its >', (n: number) => '<a@b '.repeat(n / 5)],
    ['< before a web address without its >', (n: number) => '<a:b'.repeat(n / 4)],
    ['mail addresses whose host does not end', (n: number) => `<a@${'b'.repeat(63)}.`.repeat(n / 67)],
    ['tags with a value in quotes that the next tag ends', (n: number) => '<a b="'.repeat(n / 6)],
    ['tags with values in both kinds of quotes', (n: number) => `<a b='<c d="`.repeat(n / 12)],
    ['one tag with a value in quotes and tags inside it', (n: number) => `<a b="${'<c d=e '.repeat(n / 7)}`],
    ['tags with attributes without end', (n: number) => `<a ${'b '.repeat(1000)}`.repeat(n / 2003)],
    ['declarations without their >', (n: number) => '<!a '.repeat(n / 4)],
    ['instructions without their end', (n: number) => '<?a '.repeat(n / 4)],
    ['CDATA without its end', (n: number) => '<![CDATA['.repeat(n / 9)],
    ['[ and then links', (n: number) => `${'['.repeat(n / 2)}${'](a)'.repeat(n / 8)}`],
    ['![ and then links', (n: number) => `${'!['.repeat(n / 4)}${'](a)'.repeat(n / 8)}`],
    ['links whose title in ( ) has ( inside and no end', (n: number) => '[a](b (c ( '.repeat(n / 11)],
    ['one $ and then tags', (n: number) => `$${'<a>'.repeat(n / 3)}`],
    ['tags with a $ in a value, then one $', (n: number) => `${'<a b="$">'.repeat(n / 9)}$`],
  ])('shortens a heading of %s in time that grows with it', (_name, make) => {
    const heading = make(256_000);
    expect(heading.length).toBeGreaterThan(200_000);
    expect(metaWithin(1000, `# ${heading}\n\n# Next\n`).titleSource).toBe('h1');
  });

  it('shows the text of the parser for the start of two of them', () => {
    expect(extractPageMeta(`# ${']'.repeat(4000)}\n`, P).title).toBe(`${']'.repeat(256)}…`);
    expect(extractPageMeta(`# ${'<!--'.repeat(1000)}\n`, P).title).toBe(`${'<!--'.repeat(64)}…`);
  });
});

describe('a page of headings without any text (R3-14)', () => {
  it('finds the title after 40,000 of them at once', () => {
    // Before: every one of them went to the Markdown parser, about 40 µs each: 0.5 s for the 10,000 that fit into the
    // first 64 KB of a page, 1.8 s for these (four times the head, so that the old code is far over the limit).
    // Measured now: 50 ms.
    expect(metaWithin(500, `${'# <a>\n'.repeat(40_000)}# The *title*\n`).title).toBe('The title');
    expect(metaWithin(500, `${'<a>\n===\n\n'.repeat(24_000)}The *title*\n===\n`).title).toBe('The title');
  });
});

describe('front matter of many keys at the start of a page (R3-14)', () => {
  // 12,000 keys of three letters fit into the 64 KB the tree reads of a page. A mapping inside the front matter sends
  // the tree past its own scanner of `key: value` lines to the YAML parser, whose check for a key written twice held
  // every key against all keys before it: about a second for one such page (7 to 9 s for the eight here). The YAML
  // reader makes that check in one walk now (`packages/markdown/test/yaml.test.ts` holds its time), and the tree does
  // not hand it more than 8 KB: such a page is listed by its heading. Measured now: 20 ms for the eight.
  const letters = (i: number): string => String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26), 97 + (Math.floor(i / 676) % 26));
  const keys = (n: number, write: (key: string) => string): string => Array.from({ length: n }, (_, i) => write(letters(i))).join('');
  const page = (yaml: string): string => `---\nnested:\n  inside: 1\n${yaml}order: 7\n---\n# Heading\n`;

  it.each([
    ['one key a line', page(keys(12_000, (key) => `${key}:\n`))],
    ['in { }', page(`flow: {${keys(10_000, (key) => `${key}: ,`)}}\n`)],
    ['written with ?', page(keys(9000, (key) => `? ${key}\n`))],
  ])('reads eight pages of some 10,000 keys at once, without the YAML reader: %s', (_name, text) => {
    expect(text.length).toBeLessThan(64_000);
    let meta = extractPageMeta('', P);
    const spent = time(() => {
      for (let i = 0; i < 8; i++) meta = extractPageMeta(text, P);
    });
    expect(spent).toBeLessThan(1000);
    expect(meta).toMatchObject({ title: 'Heading', titleSource: 'h1', order: null });
  });

  it.each([
    ['one key a line', page(keys(1500, (key) => `${key}:\n`))],
    ['in { }', page(`flow: {${keys(1200, (key) => `${key}: ,`)}}\n`)],
    ['written with ?', page(keys(1100, (key) => `? ${key}\n`))],
  ])('reads the keys that fit into the 8 KB with the YAML reader: %s', (_name, text) => {
    expect(text.length).toBeLessThan(MAX_FULL_PARSED_FRONT_MATTER);
    expect(text.length).toBeGreaterThan(MAX_FULL_PARSED_FRONT_MATTER - 2048);
    expect(metaWithin(400, text)).toMatchObject({ title: 'Heading', titleSource: 'h1', order: 7 });
  });

  it('gives a page with a key written twice, or with more than 100 aliases, no values from the YAML parser', () => {
    // As before for the doubled key: the parser refuses the front matter, and the page is listed by its heading.
    expect(extractPageMeta('---\nnested:\n  inside: 1\ntitle: A\ntitle: B\n---\n# Heading\n', P)).toMatchObject({ title: 'Heading', titleSource: 'h1' });
    const aliases = (n: number): string => Array.from({ length: n }, (_, i) => `a${i}: &a${i} 1\nk${i}: *a${i}\n`).join('');
    const withAliases = (n: number): string => `---\n${aliases(n)}nested:\n  title: no\ntitle: &t From the front matter\nother: *t\n---\n# Heading\n`;
    // `other` is an alias too: 100 of them, then 101.
    expect(extractPageMeta(withAliases(99), P)).toMatchObject({ title: 'From the front matter', titleSource: 'frontmatter' });
    expect(extractPageMeta(withAliases(100), P)).toMatchObject({ title: 'Heading', titleSource: 'h1' });
  });
});

describe('front matter that costs the YAML reader more than its length (R3-14, review of pull request 160)', () => {
  it('reads 100 aliases at once when half of them stand inside 50 anchored values, one in the other', () => {
    // Inside the limit of 100 aliases, and 5.7 s for this one page before: the YAML library's guard against aliases
    // that multiply walked the front matter for every alias inside every anchored value. Under the 8 KB the tree
    // hands to the YAML reader, so it is read: 1.4 s for these 8 KB before. Measured now: 10 ms.
    const inner = Array.from({ length: 50 }, (_, i) => `*x${i}`).join(', ');
    let nest = `[${inner}]`;
    for (let i = 0; i < 50; i++) nest = `&n${i} [${nest}]`;
    const lines = [
      `x: [${Array.from({ length: 50 }, (_, i) => `&x${i} 1`).join(', ')}]`,
      `n: ${nest}`,
      `o: [${Array.from({ length: 50 }, (_, i) => `*n${i}`).join(', ')}]`,
    ];
    for (let i = 0, size = lines.join('\n').length; size < MAX_FULL_PARSED_FRONT_MATTER - 64; i++)
      size += lines.push(`_${i.toString(36)}: 1`) && lines.at(-1)!.length + 1;
    const text = `---\n${lines.join('\n')}\norder: &o 7\n---\n# Heading\n`;
    expect(text.length).toBeLessThan(MAX_FULL_PARSED_FRONT_MATTER);
    let order: number | null | undefined;
    const spent = time(() => {
      for (let i = 0; i < 4; i++) order = extractPageMeta(text, P).order;
    });
    expect(spent).toBeLessThan(1500);
    expect(order).toBe(7);
  });

  // A mistake in every line: the library made an error object for each, 0.4 to 1.1 s for one page of 64 KB (0.1 s
  // since the reader ends at the hundred and first, R3-16). The tree does not hand the YAML reader more than 8 KB.
  // Four pages each, so that the code before R3-14 is far over the limit (1.6 to 4.4 s). Measured now: 3 ms for the four.
  const lines = (line: string): string => `---\n? x\n${`${line}\n`.repeat(Math.floor(63_000 / (line.length + 1)))}---\n# Heading\n`;
  it.each([
    ['a comma', lines(',')],
    ['a percent sign', lines('%')],
    ['a quote', lines('"')],
    ['closing brackets', lines(']]]]')],
    ['an empty key', lines(':')],
  ])('reads four pages of 64 KB at once whose front matter is a mistake in every line: %s', (_name, text) => {
    let title: string | null | undefined;
    const spent = time(() => {
      for (let i = 0; i < 4; i++) title = extractPageMeta(text, P).title;
    });
    expect(spent).toBeLessThan(1000);
    expect(title).toBe('Heading');
  });

  // Keys that are mappings or sequences, inside one another, in the five ways of the second review of pull request
  // 160: the library printed every such key with all that is in it, at every level. 600 characters took 2 s for one
  // page, 1 KB 17 s, 2 KB did not end. Measured now: 2 ms for the four pages.
  const keysInKeys: readonly (readonly [string, (n: number) => string])[] = [
    ['? ? ? a', (n) => `${'? '.repeat(n)}a`],
    ['? {{{a}}}', (n) => `? ${'{'.repeat(n)}a${'}'.repeat(n)}`],
    ['{{{a: 1}: 1}: 1}', (n) => `${'{'.repeat(n)}a: 1${'}: 1'.repeat(n - 1)}}`],
    ['? - ? - ? - a', (n) => `${'? - '.repeat(Math.ceil(n / 2))}a`],
    ['[[[a]: 1]: 1]: 1', (n) => `${'['.repeat(n)}a${']: 1'.repeat(n)}`],
  ];
  it.each(keysInKeys)('reads four pages at once whose front matter has keys inside keys: %s', (_name, make) => {
    // On one line 300 and 1,000 deep, and 60 deep (which a text may be) on every line of the 8 KB.
    const line = `${make(60)}\n`;
    for (const yaml of [make(300), make(1000), line.repeat(Math.floor((MAX_FULL_PARSED_FRONT_MATTER - 64) / line.length))]) {
      const text = `---\n${yaml}\n---\n# Heading\n`;
      expect(text.length).toBeLessThan(MAX_FULL_PARSED_FRONT_MATTER);
      let title: string | null | undefined;
      const spent = time(() => {
        for (let i = 0; i < 4; i++) title = extractPageMeta(text, P).title;
      });
      expect(spent).toBeLessThan(1000);
      expect(title).toBe('Heading');
    }
  });

  it('reads the keys that have four levels, and gives a page with deeper ones no values from the YAML parser', () => {
    expect(extractPageMeta('---\n? [[[[a]]]]\n: 1\ntitle: [T]\norder: 3\n---\n# Heading\n', P)).toMatchObject({ title: 'Heading', order: 3 });
    expect(extractPageMeta('---\n? [[[[[a]]]]]\n: 1\ntitle: [T]\norder: 3\n---\n# Heading\n', P)).toMatchObject({ title: 'Heading', order: null });
  });

  it('reads two pages whose front matter is nested hundreds of levels, one after the other', () => {
    // The two pages of the review: the library calls itself for every level, and in Node the second page ended the
    // process inside it. A text of more than 64 levels is not handed to that part of the library.
    const page = (n: number): string => `---\n? ${'['.repeat(n)}a${']'.repeat(n)}\n---\n# T\n`;
    for (const n of [800, 1600, 850, 3900]) expect([n, metaWithin(500, page(n)).title]).toEqual([n, 'T']);
    expect(metaWithin(500, `---\nx: ${'['.repeat(7000)}\n---\n# T\n`).title).toBe('T');
  });

  it.each([
    // A mistake in every line. The library made an error object for each of the 4,000 lines (60 to 80 ms); the
    // reader ends at the hundred and first now (R3-16). Measured: 14 ms.
    ['a mistake in every line', (n: number) => `? x\n${',\n'.repeat(n / 2)}`],
    // A mistake every two characters of one line (third review of pull request 160): 130 to 140 ms then, 17 ms per
    // KB. Measured: 18 ms.
    ['a mistake every two characters', (n: number) => `k: [${'-,'.repeat(n / 2)}\n`],
    // The worst text found now, which has no mistake but its end. Measured: 28 ms, 3.5 ms per KB, which is what the
    // 8 KB are there for (0.2 s at 64 KB).
    ['pairs without a key or a value', (n: number) => `k: [${':,'.repeat(n / 2)}\n`],
  ] as const)('reads the most front matter that the YAML reader does get in a fraction of a second: %s', (_name, make) => {
    const yaml = make(MAX_FULL_PARSED_FRONT_MATTER - 16);
    expect(yaml.length).toBeLessThanOrEqual(MAX_FULL_PARSED_FRONT_MATTER);
    const text = `---\n${yaml}---\n# Heading\n`;
    extractPageMeta(text, P);
    expect(metaWithin(1000, text).title).toBe('Heading');
  });
});
