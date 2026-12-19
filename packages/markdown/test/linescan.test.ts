import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { closesFence, trimEndBlank } from '../src/linescan';

/**
 * The loops of `src/linescan.ts` against the regular expressions they stand for (R3-14): the same result for every
 * line. The expressions are kept here as the measure; they took the square of a run of spaces.
 */

/** Short lines over the characters the scanners tell apart, with runs of them. */
const line = (chars: readonly string[], maxLength = 12) => fc.array(fc.constantFrom(...chars), { maxLength }).map((cs) => cs.join(''));

describe('trimEndBlank', () => {
  const old = (s: string): string => s.replace(/[ \t]+$/, '');

  it('gives what /[ \\t]+$/ took away, for every line (property)', () => {
    fc.assert(
      fc.property(line([' ', ' ', '\t', '#', ':', '"', "'", ',', ']', 'a', 'b', '\n', '\r', '\u00a0', '\u2028']), (s) => {
        expect(trimEndBlank(s)).toBe(old(s));
      }),
      { numRuns: 5000 },
    );
  });

  it('leaves white space that is no space or tab, which trimEnd() would take', () => {
    expect(['a \t', ' \t ', '', 'a', 'a b', 'a\u00a0 ', 'a\n ', 'a \u2028', 'a\r\t'].map(trimEndBlank)).toEqual([
      'a',
      '',
      '',
      'a',
      'a b',
      'a\u00a0',
      'a\n',
      'a \u2028',
      'a\r',
    ]);
  });
});

describe('closesFence', () => {
  const old = (l: string, char: string, size: number): boolean => new RegExp(`^ {0,3}${char}{${size},}[ \\t]*$`).test(l);

  it('gives what the expression built for each fence tested, for every line (property)', () => {
    fc.assert(
      fc.property(
        line([' ', ' ', '\t', '`', '`', '`', '~', '~', '~', 'a', '\n'], 14),
        fc.constantFrom('`', '~'),
        fc.integer({ min: 3, max: 6 }),
        (l, char, size) => {
          expect(closesFence(l, char, size)).toBe(old(l, char, size));
        },
      ),
      { numRuns: 5000 },
    );
  });

  it('wants the fence at most three spaces in, long enough, and nothing but spaces and tabs after it', () => {
    const closes = (l: string, size = 3) => closesFence(l, '`', size);
    expect(['```', '   ````  \t', '````', '    ```', '``', '``` a', '~~~', '\t```', '```\n'].map((l) => closes(l))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect([closes('````', 4), closes('```', 4), closesFence('~~~~', '~', 4)]).toEqual([true, false, true]);
  });
});
