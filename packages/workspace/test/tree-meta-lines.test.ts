import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { matchAtxHeading, matchFenceOpen, matchFlatLine, stripClosingHashes, stripFlatComment } from '../src/tree/meta';

/**
 * The line scans of the tree's metadata reader against the regular expressions they stand for (R3-14): the same
 * result for every line. The expressions are kept here as the measure; each took the square of a line's length, two
 * of them the cube.
 */

/** Short lines over the characters the scanners tell apart, with runs of them. */
const line = (chars: readonly string[], maxLength = 12) => fc.array(fc.constantFrom(...chars), { maxLength }).map((cs) => cs.join(''));
const RUNS = { numRuns: 8000 };

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const SPACES = ' '.repeat(64_000);

describe('matchFlatLine', () => {
  const old = (l: string) => {
    const m = /^([A-Za-z0-9_][\w.-]*)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/.exec(l);
    return m ? { key: m[1]!, value: m[2] ?? '' } : null;
  };

  it('gives the key and the value the expression gave, for every line (property)', () => {
    fc.assert(
      fc.property(line(['k', 'k', '1', '_', '.', '-', ':', ':', ' ', ' ', '\t', '#', '"', "'", 'a', '\u2028', '\r', '\n', 'é']), (l) => {
        expect(matchFlatLine(l)).toEqual(old(l));
      }),
      RUNS,
    );
  });

  it('reads a value between two runs of 64,000 spaces at once', () => {
    // Before: 1.6 s for the first line, and the cube of the runs for the second (4 s for 4,000 and 4,000).
    for (const [l, expected] of [
      [`title: a${SPACES}b`, { key: 'title', value: `a${SPACES}b` }],
      [`title:${SPACES}a${SPACES}\u2028`, null],
      [`title${SPACES}:${SPACES}a b${SPACES}`, { key: 'title', value: 'a b' }],
    ] as const) {
      let m: ReturnType<typeof matchFlatLine> = null;
      // Measured: under 1 ms.
      expect(time(() => (m = matchFlatLine(l)))).toBeLessThan(300);
      expect(m).toEqual(expected);
    }
  });
});

describe('stripFlatComment', () => {
  const old = (v: string): string => v.replace(/[ \t]+#.*$/, '');

  it('cuts where the expression cut, for every value (property)', () => {
    fc.assert(
      fc.property(line(['#', '#', ' ', ' ', '\t', 'a', 'b', ':', '"', '\u2028', '\r', '\n']), (v) => {
        expect(stripFlatComment(v)).toBe(old(v));
      }),
      RUNS,
    );
  });

  it('reads a value with a run of 64,000 spaces, or with 20,000 comments before a line separator, at once', () => {
    // Before: 1.6 s and 0.5 s.
    const comments = `${'a #'.repeat(20_000)}\u2028`;
    for (const [v, expected] of [
      [`a${SPACES}b`, `a${SPACES}b`],
      [`a${SPACES}# c`, 'a'],
      [comments, comments],
      [`${comments} # c`, comments],
    ] as const) {
      let out = '';
      // Measured: under 1 ms.
      expect(time(() => (out = stripFlatComment(v)))).toBeLessThan(300);
      expect(out).toBe(expected);
    }
  });
});

describe('matchAtxHeading', () => {
  const old = (t: string) => {
    const m = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(t);
    return m ? { level: m[1]!.length, content: m[2] ?? '' } : null;
  };

  it('gives the level and the text the expression gave, for every line (property)', () => {
    fc.assert(
      fc.property(line(['#', '#', '#', ' ', ' ', '\t', 'a', 'b', '\u2028', '\r', '\n'], 14), (t) => {
        expect(matchAtxHeading(t)).toEqual(old(t));
      }),
      RUNS,
    );
  });

  it('knows seven # as no heading, and a heading without a text', () => {
    expect(['#', '# ', '###### a', '####### a', '#a', '#\ta \t', '# a #'].map(matchAtxHeading)).toEqual([
      { level: 1, content: '' },
      { level: 1, content: '' },
      { level: 6, content: 'a' },
      null,
      null,
      { level: 1, content: 'a' },
      { level: 1, content: 'a #' },
    ]);
  });
});

describe('stripClosingHashes', () => {
  const old = (content: string): string => content.replace(/(?:^|[ \t]+)#+$/, '');

  it('cuts where the expression cut, for every text (property)', () => {
    fc.assert(
      fc.property(line(['#', '#', '#', ' ', ' ', '\t', 'a', 'b', '\\', '\u2028', '\n']), (content) => {
        expect(stripClosingHashes(content)).toBe(old(content));
      }),
      RUNS,
    );
  });

  it('takes a closing sequence only after a space or as the whole text', () => {
    expect(['Title ##', 'Title#', '###', 'a # b', 'a \t ##', 'C#', 'a #\\#', ''].map(stripClosingHashes)).toEqual([
      'Title',
      'Title#',
      '',
      'a # b',
      'a',
      'C#',
      'a #\\#',
      '',
    ]);
  });
});

describe('matchFenceOpen', () => {
  const old = (t: string) => {
    const m = /^(`{3,}|~{3,})(.*)$/.exec(t);
    return m ? { ch: m[1]![0]!, len: m[1]!.length, info: m[2]! } : null;
  };

  it('gives the fence and the text after it the expression gave, for every line (property)', () => {
    fc.assert(
      fc.property(line(['`', '`', '`', '~', '~', '~', ' ', 'a', '\u2028', '\r', '\n'], 14), (t) => {
        expect(matchFenceOpen(t)).toEqual(old(t));
      }),
      RUNS,
    );
  });
});
