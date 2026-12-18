import { describe, expect, it } from 'vitest';
import { extractPageMeta, type MetaProfile } from '../src/index';
import { MAX_TITLE_SOURCE } from '../src/tree/meta';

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
