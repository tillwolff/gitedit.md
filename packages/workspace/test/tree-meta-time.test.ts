import { describe, expect, it } from 'vitest';
import { extractPageMeta, type MetaProfile } from '../src/index';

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
    ['a heading, the run inside its text', `# a${SPACES}b\n`, 'a b'],
    ['a heading, tabs', `#\ta${'\t'.repeat(64_000)}b\n`, 'a b'],
    ['a heading, the run before its closing #', `# a${SPACES}#\n`, 'a'],
    ['a heading, runs around a # inside its text', `# a${SPACES.slice(32_000)}#${SPACES.slice(32_000)}b\n`, 'a # b'],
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
