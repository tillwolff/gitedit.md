import fc from 'fast-check';
import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { slowGlobReason } from '@gitedit/platform';

/**
 * The time a glob of a repository's settings can take once `slowGlobReason` has let it through (review round 3, R3-8).
 * A pattern such as `*a*a*a*a*a*b` took the regular expression picomatch makes of it over a minute for one page with a
 * long name, which froze the worker that matched it. `config-slow-globs.test.ts` has what happens to such a pattern.
 */

const A = (n: number) => 'a'.repeat(n);
/** Paths made to be slow for a pattern of `a`, `*` and `/`: long names, many folders, a near miss at the end. */
const SLOW_PATHS = [
  A(255),
  `${A(254)}b`,
  `${'a/'.repeat(127)}a`,
  `${`${A(60)}/`.repeat(4)}${A(10)}`,
  `${'a/'.repeat(600)}a`,
  `${`${A(255)}/`.repeat(4)}${A(200)}`,
  'a.a'.repeat(80),
];

describe('globs the limit lets through (R3-8)', () => {
  it('matches every pattern it compiles fast, for patterns and paths made to be slow', { timeout: 60_000 }, () => {
    const made = [
      ['*a*b', '**/*a*b', '**/**/*a*b', '**/*a*a/**/x', '**/a/**/a/b', '*a/*a/*a/*a/*b', '*a*a/*a/*a/*b', '*/*/*/*a*b', '**/_*/**/*.md', '**/*/**/*/x'],
      [
        '{a,a}{a,a}{a,a}{a,a}{a,a}b',
        '{a,a,a,a}{a,a,a,a}{a,a}*a*b',
        '*{a,aa}*b',
        '**/{a,a}/**/{a,a}/b',
        '[a]*[a]*b',
        '*[a/]*b',
        '**/[a/]*/**/x/**',
        '**a**',
        '!*a*b',
      ],
    ].flat();
    const parts = [
      ['*', '*', '**', '**', 'a', 'a', 'a', '/', '/', '?', '[a]', '[a/]', '[^b]', '[!b]', '{a,a}', '{a,aa}', '{a,a,a}', '{*a,a}', '{a/,a}'],
      ['{', '}', ',', '!', '\\', '+', '.', '|', '@', '"', '$', '^', 'b', '[', ']', '..'],
    ].flat();
    const part = fc.constantFrom(...parts);
    const sampled = fc.sample(
      fc.array(part, { minLength: 1, maxLength: 12 }).map((chosen) => chosen.join('')),
      1500,
    );
    const compiled = [...new Set([...made, ...sampled])].filter((glob) => slowGlobReason(glob) === null);
    expect(made.filter((glob) => slowGlobReason(glob) !== null)).toEqual([]);
    expect(compiled.length).toBeGreaterThan(1000);
    const started = performance.now();
    for (const glob of compiled) {
      const isMatch = picomatch(glob, { dot: true, windows: false });
      for (const path of SLOW_PATHS) isMatch(path);
    }
    // Some 9,000 matches: under a second on a developer's PC. One pattern of the kind this is about takes longer
    // than the whole limit by itself.
    expect(performance.now() - started).toBeLessThan(30_000);
  });
});
