import { describe, expect, it } from 'vitest';
import { extractTitle, readFrontMatter, scanFrontMatter } from '../src/index';

/**
 * What the start of a page can cost its readers (R3-14). The page tree, quick open and the folder listings read the
 * front matter and the first heading of every page of a repository, and a page is text somebody else may have
 * written. Each shape here took time that grew with the square of its length.
 *
 * The time limits are far above what was measured (in the comments) and far below what the old code took, which
 * still ended after seconds: these tests fail without the fix, they do not hang.
 */

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const fm = (yaml: string, body = '# Body\n'): string => `---\n${yaml}\n---\n${body}`;
const SPACES = ' '.repeat(64_000);

describe('a front matter value with a long run of spaces or tabs (R3-14)', () => {
  // Before: `/[ \t]+$/` walked from every space of the run to its end. 0.8 to 3.4 s for each of these, in each reader.
  it.each([
    ['plain', `a${SPACES}b`, `a${SPACES}b`],
    ['plain, tabs', `a${'\t'.repeat(64_000)}b`, `a${'\t'.repeat(64_000)}b`],
    ['plain, a run before its comment and one inside it', `a${SPACES}#c${SPACES}d`, 'a'],
    ['double-quoted', `"a${SPACES}b"`, `a${SPACES}b`],
    ['single-quoted', `'a${SPACES}b'`, `a${SPACES}b`],
    ['starting with -', `-${SPACES}x`, undefined],
    ['starting with ?', `?x${SPACES}y`, `?x${SPACES}y`],
    ['a list, spaces around its entry', `[${SPACES}a${SPACES}]`, ['a']],
    ['a list, spaces inside its entry', `[a${SPACES}b]`, [`a${SPACES}b`]],
    ['ending in a line separator', `${SPACES}a${SPACES}\u2028`, `a${SPACES}\u2028`],
  ])('scans, reads and titles it at once: %s', (_name, value, expected) => {
    const text = fm(`title: ${value}\norder: 3`);
    let scan = scanFrontMatter('');
    // Measured: 1 ms or less for each of the three.
    expect(time(() => (scan = scanFrontMatter(text)))).toBeLessThan(500);
    expect([scan.values['title'], scan.values['order']]).toEqual([expected, 3]);
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(500);
    // `title: -   x` is a list inside the value for YAML: the scanner leaves it to the parser, which refuses it.
    const refused = expected === undefined;
    expect([scan.needsFullParse, read.data?.['title'], typeof read.error]).toEqual(refused ? [true, undefined, 'string'] : [false, expected, 'undefined']);
    let title = '';
    expect(time(() => (title = extractTitle(text, 'docs/page.md')))).toBeLessThan(500);
    const shown = typeof expected === 'string' ? expected.trim() : 'Body';
    expect(title).toBe(shown);
  });
});

describe('a code fence before the first heading (R3-14)', () => {
  it('is closed by a fence as long, for a fence of 60,000 characters and thousands of lines inside it', () => {
    // An expression with the fence's length in it was built for every line inside a fence.
    const fence = '`'.repeat(60_000);
    const inside = `${'# not a heading\n```\n'.repeat(4000)}${'`'.repeat(59_999)}\n`;
    const text = `${fence}\n${inside}${fence}  \n# Shown\n`;
    let title = '';
    // Measured: 0.1 s, nearly all of it the Markdown parser on the text up to the heading.
    expect(time(() => (title = extractTitle(text, 'docs/page.md')))).toBeLessThan(5000);
    expect(title).toBe('Shown');
    expect(extractTitle(`${'~'.repeat(60_000)}\n# Inside\n${'~'.repeat(59_999)}\n`, 'docs/page.md')).toBe('page');
  });
});
