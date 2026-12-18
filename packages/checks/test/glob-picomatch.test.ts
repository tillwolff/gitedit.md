import fc from 'fast-check';
import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { compileGlob, compileGlobs } from '@gitedit/platform';

/**
 * The matcher for the globs of a repository's settings (`@gitedit/platform`, `src/glob.ts`) against picomatch 4 with
 * `{ dot: true, windows: false }`, which read `ignore` and `overrides[].files` of `.gitedit/checks.json` until review
 * round 3 (R3-8; P2 of the review of its fixes). picomatch froze on some globs, so no text of a repository reaches it
 * any more; it is only imported here, to hold that the globs people write still mean what they meant.
 *
 * Compared, pair by pair, for generated globs and paths (the seed is fixed, `scripts/vitest-deterministic.ts`):
 * plain characters, `/`, `?`, `*`, `**`, sets (`[ab]`, `[a-c]`, `[^a]`, a `]` first, a `\` in a set), `{}` groups
 * (nested, empty alternatives, `/`, `*`, `?` and sets in them), braces without a comma, a `\` before a wildcard
 * character, a leading `!` and a leading `./`. The paths are repository paths: names joined by `/`, none of them
 * empty, `.` or `..`.
 *
 * Left out of the comparison, because the two answer differently on purpose (the list at the top of `src/glob.ts`;
 * every item is a row of `packages/platform/test/glob.test.ts`, and the table at the end of this file holds what
 * picomatch answered):
 * - `[!a]`: "not a" here, `!` or `a` in picomatch.
 * - The punctuation picomatch read as part of a regular expression or as an extglob: `+ ( ) | $ ^ "`. Here they are
 *   plain characters. The second test compares them with picomatch's answer for the glob with a `\` before each.
 * - A `\` before anything but a wildcard character, three or more `\` in a row and a `\` at the end: picomatch read
 *   `\d` as a digit, folded backslashes, and never returned from a glob that ends in four of them.
 * - Three or more `*` in a row and POSIX classes (`[[:alpha:]]`): with either, picomatch put plain text of the glob
 *   into its regular expression unescaped.
 * - A `{` that is never closed (picomatch: the whole glob matched nothing), `{a..c}` (a range), a `.` right before a
 *   `*` in a group, and `**` in a group or right next to one (picomatch read it in three different ways).
 * - A range that runs backwards (`[z-a]`), and a `[` without its `]`.
 * - The glob `*.*`, alone or after a `**` and a slash: only for these two picomatch refused a name ending in a dot.
 * - `!**.md`: its `**` matches in every folder as in `**.md`; picomatch read it as a `*` after a `!`.
 * - Globs with an empty name (`a//b`), and paths that are not repository paths or have a line break.
 */

interface Part {
  /** The text in the glob. */
  readonly glob: string;
  /** The text in the glob picomatch gets: the same, or with a `\` before punctuation it would read as syntax. */
  readonly pm: string;
  /** Texts this part can stand for, to make paths that have a chance to match. */
  readonly fills: readonly string[];
}

const part = (glob: string, fills: readonly string[], pm = glob): Part => ({ glob, pm, fills });
const plain = (text: string): Part => part(text, [text]);

const LETTERS = ['a', 'a', 'b', 'c', 'x', '1', 'docs', '.md', '.a', '-', '_', ' ', 'é'].map(plain);
const PUNCTUATION = ['.', '.', '@', '#', '~', '%', '&', ';', ':', "'", '<', '>', '=', ',', ']', '}'].map(plain);
const SLASH = part('/', ['/', '/', '/', '']);
const WILDCARDS = [
  part('*', ['', 'a', 'ab', '.x', 'a.b']),
  part('*', ['a', '', 'x', 'docs']),
  part('**', ['', 'a', 'a/b', '.x/y']),
  part('**', ['a/b', '', 'x']),
  part('?', ['a', '.', 'é']),
];
/** `**` as a whole part of the path, which is what it is written for. */
const FOLDERS = [part('**/', ['', 'a/', 'a/b/', '.x/']), part('/**', ['', '/a', '/a/b']), part('/**/', ['/', '/a/', '/a/b/'])];
const SETS = [
  part('[ab]', ['a', 'b', 'c', '[ab]']),
  part('[a-c]', ['a', 'c', 'd', '-']),
  part('[^a]', ['b', 'a', '^']),
  part('[^a-c]', ['d', 'b']),
  part('[]a]', [']', 'a', 'b']),
  part('[^]a]', ['b', ']']),
  part('[a\\]]', ['a', ']', '\\']),
  part('[.]', ['.', 'a']),
  part('[a-]', ['a', '-', 'b']),
  part('[-a]', ['-', 'a']),
  part('[*]', ['*', 'a']),
  part('[?]', ['?', 'a']),
  part('[a/]', ['a', '/']),
  part('[^/]', ['a', '.']),
  part('[A-Z1]', ['B', '1', 'b']),
];
const ESCAPES = ['*', '?', '[', ']', '{', '}', ',', '!'].map((c) => part(`\\${c}`, [c, 'a']));
/** Braces without a comma are the characters they are. */
const BRACES = [part('{a}', ['{a}', 'a']), part('{}', ['{}', ''])];
/** What a regular expression or an extglob is made of: plain here, so picomatch gets it with a `\` before it. */
const SYNTAX = ['+', '+', '(', ')', '|', '$', '^', '"', '++', '$$', '^^', '||', '(a|b)', '(a)', '@(a|b)', '+(a)', '?(a)', '*(a)', '!(a)', 'c++'].map((text) =>
  part(
    text,
    [text, 'a', ''],
    text.replace(/[+()|$^"]/g, (c) => `\\${c}`),
  ),
);
// In a group: no `**` and no `.` right before a `*` (left out, see above), so a dot comes with the letter after it.
const IN_GROUP = [...['a', 'a', 'b', 'c', 'x', '.md', '.a', '-', '_', ' '].map(plain), SLASH, ...WILDCARDS.filter((w) => w.glob !== '**'), ...SETS, ...ESCAPES];

const join = (parts: readonly Part[]): Part => ({
  glob: parts.map((p) => p.glob).join(''),
  pm: parts.map((p) => p.pm).join(''),
  // The first, the second and the third fill of every part: enough to reach each alternative.
  fills: [0, 1, 2].map((k) => parts.map((p) => p.fills[k % p.fills.length]!).join('')),
});

function groupOf(inner: fc.Arbitrary<Part>): fc.Arbitrary<Part> {
  const alternative = fc.array(inner, { minLength: 0, maxLength: 3 }).map(join);
  return fc.array(alternative, { minLength: 2, maxLength: 4 }).map((alternatives) => ({
    glob: `{${alternatives.map((a) => a.glob).join(',')}}`,
    pm: `{${alternatives.map((a) => a.pm).join(',')}}`,
    fills: alternatives.flatMap((a) => a.fills.slice(0, 2)),
  }));
}

interface Glob {
  readonly glob: string;
  readonly pm: string;
  readonly parts: readonly Part[];
}

function globs(extra: readonly Part[]): fc.Arbitrary<Glob> {
  const simple = [
    ...LETTERS,
    ...LETTERS,
    ...PUNCTUATION,
    SLASH,
    SLASH,
    SLASH,
    SLASH,
    ...WILDCARDS,
    ...WILDCARDS,
    ...FOLDERS,
    ...FOLDERS,
    ...SETS,
    ...ESCAPES,
    ...BRACES,
    ...extra,
  ];
  const inGroup = fc.constantFrom(...IN_GROUP, ...extra);
  const nested = groupOf(fc.oneof({ weight: 8, arbitrary: inGroup }, { weight: 1, arbitrary: groupOf(inGroup) }));
  const one = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...simple) }, { weight: 1, arbitrary: nested });
  const prefix = fc.constantFrom('', '', '', '', '', '', '', '', '', '', '!', '!', './', '!./');
  return fc
    .tuple(prefix, fc.array(one, { minLength: 1, maxLength: 8 }))
    .map(([before, parts]) => ({ glob: before + parts.map((p) => p.glob).join(''), pm: before + parts.map((p) => p.pm).join(''), parts }))
    .filter(({ glob }) => leftOut(glob) === null);
}

/** Why a generated glob is not compared (the list at the top), or `null`. The parts already keep the other shapes out. */
function leftOut(glob: string): string | null {
  if (glob.includes('***')) return 'three stars';
  if (glob.includes('**{') || glob.includes('}**') || glob.includes('/**/{')) return '** next to a group';
  if (glob.includes('//')) return 'an empty name';
  if (/^!?(\.\/)?(\*\*\/)?\*\.\*$/.test(glob)) return '*.* alone';
  if (/^!(\.\/)?\*\*(\.\w+)+$/.test(glob)) return '!**.md';
  return null;
}

const isRepositoryPath = (path: string) =>
  path !== '' && !path.startsWith('/') && !path.endsWith('/') && !path.includes('//') && !path.split('/').some((name) => name === '.' || name === '..');

const PATH_PIECES = [
  'a',
  'a',
  'b',
  'c',
  'x',
  '1',
  '.',
  '-',
  '_',
  ' ',
  '/',
  '/',
  'docs',
  '.md',
  '.a',
  '*',
  '?',
  '[',
  ']',
  '{',
  '}',
  ',',
  '!',
  '^',
  '\\',
  '+',
  '(',
  ')',
  '|',
  '$',
  '"',
  '@',
];
const anyPath = fc.array(fc.constantFrom(...PATH_PIECES), { minLength: 1, maxLength: 6 }).map((pieces) => pieces.join(''));

/** Paths for a glob: what its parts can stand for, picked by `picks`, the same with one character changed, and `others`. */
function pathsFor(glob: Glob, picks: readonly (readonly number[])[], others: readonly string[]): string[] {
  const out = new Set<string>(others);
  for (const row of picks) {
    const made = glob.parts.map((p, i) => p.fills[(row[i % row.length] ?? 0) % p.fills.length]!).join('');
    out.add(made);
    const at = (row[0] ?? 0) % (made.length + 1);
    out.add(made.slice(0, at) + made.slice(at + 1));
    out.add(`${made.slice(0, at)}${PATH_PIECES[(row[1] ?? 0) % PATH_PIECES.length]!}${made.slice(at)}`);
  }
  return [...out].filter(isRepositoryPath);
}

const cases = (extra: readonly Part[], count: number) =>
  fc.sample(
    fc.tuple(
      globs(extra),
      fc.array(fc.array(fc.nat(40), { minLength: 1, maxLength: 8 }), { minLength: 6, maxLength: 6 }),
      fc.array(anyPath, { minLength: 4, maxLength: 4 }),
    ),
    count,
  );

const OPTIONS = { dot: true, windows: false } as const;

/** Compares every case; returns how many pairs were compared and how many of them matched. */
function compare(sample: readonly (readonly [Glob, readonly (readonly number[])[], readonly string[]])[]): { compared: number; matched: number } {
  const differences: string[] = [];
  let compared = 0;
  let matched = 0;
  for (const [glob, picks, others] of sample) {
    const ours = compileGlob(glob.glob);
    const theirs = picomatch(glob.pm, OPTIONS);
    for (const path of pathsFor(glob, picks, others)) {
      // Both match a path written exactly like the glob; the two globs differ where a `\` was added for picomatch.
      if (path === glob.glob || path === glob.pm) continue;
      compared++;
      const answer = ours(path);
      if (answer) matched++;
      if (answer !== theirs(path) && differences.length < 20) {
        differences.push(`${JSON.stringify(glob.glob)} on ${JSON.stringify(path)}: ${answer}, picomatch (${JSON.stringify(glob.pm)}): ${!answer}`);
      }
    }
  }
  expect(differences).toEqual([]);
  return { compared, matched };
}

describe('the globs of a repository, compared with picomatch 4 { dot: true, windows: false }', () => {
  it('answers as picomatch did for plain characters, /, ?, *, **, sets, groups, escapes, ! and ./', { timeout: 60_000 }, () => {
    const sample = cases([], 6000);
    const { compared, matched } = compare(sample);
    // Measured: 89,700 pairs, 29% of them matching (and the same share for eight other seeds).
    expect(compared).toBeGreaterThan(80_000);
    expect(matched / compared).toBeGreaterThan(0.1);
    expect(matched / compared).toBeLessThan(0.5);
    // The shapes the comparison is about are all in the sample.
    const all = sample.map(([glob]) => glob.glob);
    const rare = ['**/', '/**', '*.', '{', ',}', '{,', '[^', '[]', '\\*', '\\{', '!', './', '{a}'].filter(
      (shape) => all.filter((glob) => glob.includes(shape)).length < 100,
    );
    expect(rare).toEqual([]);
  });

  it('reads + ( ) | $ ^ " as plain characters: as picomatch did with a \\ before each of them', { timeout: 60_000 }, () => {
    const sample = cases([...SYNTAX, ...SYNTAX], 4000);
    const withSyntax = sample.filter(([glob]) => glob.glob !== glob.pm);
    expect(withSyntax.length).toBeGreaterThan(2000);
    const { compared, matched } = compare(withSyntax);
    expect(compared).toBeGreaterThan(40_000);
    expect(matched / compared).toBeGreaterThan(0.1);
  });

  it('answers the same for a list of globs as picomatch did for the list', { timeout: 60_000 }, () => {
    const sample = cases([], 3000);
    const differences: string[] = [];
    let compared = 0;
    for (let i = 0; i + 2 < sample.length; i += 3) {
      const three = sample.slice(i, i + 3);
      const list = three.map(([glob]) => glob.glob);
      const ours = compileGlobs(list).matches;
      const theirs = picomatch(list, OPTIONS);
      for (const [glob, picks, others] of three) {
        for (const path of pathsFor(glob, picks, others)) {
          compared++;
          if (ours(path) !== theirs(path) && differences.length < 20) differences.push(`${JSON.stringify(list)} on ${JSON.stringify(path)}: ${ours(path)}`);
        }
      }
    }
    expect(differences).toEqual([]);
    expect(compared).toBeGreaterThan(40_000);
  });

  it('answers as picomatch did for the globs of the default settings and of the documentation', () => {
    const written = [
      '**/*.md',
      '**/*.drawio*',
      '**/node_modules/**',
      'docs/_generated/**',
      'docs/**',
      '**',
      '*.md',
      '**/README.md',
      'docs/**/*.md',
      '**/*.{md,mdx}',
      '{docs,guides}/**/*.{md,mdx}',
      '**/_*/**',
      '**/.*/**',
      'v*.*.*/**',
      '**/[0-9][0-9][0-9][0-9]-[0-9][0-9]-*.md',
      '!docs/**',
      '**.md',
      '[id].md',
      'docs/a\\*b\\?c\\[d\\]\\{e\\}\\!g.md',
    ];
    const paths = [
      'a.md',
      'README.md',
      'docs/a.md',
      'docs/README.md',
      'docs/a/b.md',
      'docs/a/b.mdx',
      'docs/a.drawio',
      'docs/a.drawio.svg',
      'docs',
      'docs/_generated/x.md',
      'docs/_generated',
      'node_modules',
      'node_modules/x/README.md',
      'a/node_modules/b',
      'node_modules2/x.md',
      '.github/a.md',
      'guides/x/y.mdx',
      'v1.2.3/a.md',
      'v1.2/a.md',
      'blog/2024-05-news.md',
      '[id].md',
      'i.md',
      'docs/a*b?c[d]{e}!g.md',
      '.md',
      'a',
    ];
    const differences: string[] = [];
    let matched = 0;
    for (const glob of written) {
      const ours = compileGlob(glob);
      const theirs = picomatch(glob, OPTIONS);
      for (const path of paths) {
        if (ours(path)) matched++;
        if (ours(path) !== theirs(path)) differences.push(`${glob} on ${path}: ${ours(path)}`);
      }
    }
    expect(differences).toEqual([]);
    expect(matched).toBeGreaterThan(100);
  });
});

/**
 * The differences, as picomatch 4.0.7 answers them: `[glob, path, the answer here, picomatch's answer]`. A change of
 * picomatch's answer in a later version only means that this table is out of date; nothing in the app asks picomatch
 * about a repository's glob.
 */
const DIFFERENT: readonly (readonly [glob: string, path: string, here: boolean, picomatch: boolean])[] = [
  // Round brackets and `|`.
  ['docs/Guide (old)/**', 'docs/Guide (old)/a.md', true, false],
  ['docs/Guide (old)/**', 'docs/Guide old/a.md', false, true],
  ['notes (1).md', 'notes 1.md', false, true],
  ['(a|b).md', 'a.md', false, true],
  ['@(a|b)', 'a', false, true],
  ['*(a)', 'aa', false, true],
  ['*(a)', 'x(a)', true, false],
  ['x/a|b', 'b', false, true],
  // `+`, `$`, `^`, `"`.
  ['++?x', '+++ax', false, true],
  ['{a,b}+', 'aa', false, true],
  ['{a,b}+', 'a+', true, false],
  ['[ab]+', 'ab', false, true],
  ['price$$*.md', 'price$$1.md', true, false],
  ['a^^*', 'a^^b', true, false],
  ['"a".md', 'a.md', false, true],
  // A `\`.
  ['\\d.md', '1.md', false, true],
  ['\\d.md', 'd.md', true, false],
  ['a\\\\\\', 'a\\\\', true, false],
  ['**\\/a', 'a', true, false],
  // Sets.
  ['[!a]', 'b', true, false],
  ['[!a]', 'a', false, true],
  ['docs/[!_]*/**', 'docs/guides/a.md', true, false],
  ['docs/[!_]*/**', 'docs/_drafts/a.md', false, true],
  ['[^[:alpha:]]x', '/x', false, true],
  ['{[z-a]x,b}', 'b', true, false],
  ['x.[[:alpha:]]', 'xya', false, true],
  // Braces.
  ['*{', 'a{', true, false],
  ['x{a..c}', 'xa', false, true],
  ['{1..3,x}', '1', false, true],
  ['{1..3,x}', '1..3', true, false],
  ['{**/a,b}', 'a', true, false],
  ['{a/**,b}', 'a', true, false],
  ['**{.md,.txt}', 'd/a.md', false, true],
  ['a/**/{b,}', 'a', false, true],
  ['{a.*,b}', 'a.', true, false],
  // A name that ends in a dot, `!**.md`, three stars, a line break.
  ['*.*', 'a.', true, false],
  ['**/*.*', 'x/a.', true, false],
  ['!**.md', 'd/a.md', false, true],
  ['***..', 'a.x', false, true],
  ['**', 'a\nb', true, false],
  ['!x', 'a\nb', true, false],
];

describe('where the answer differs from picomatch, on purpose', () => {
  it.each(DIFFERENT)('%j on %j: %s here, %s in picomatch', (glob, path, here, theirs) => {
    expect(compileGlob(glob)(path)).toBe(here);
    expect(picomatch(glob, OPTIONS)(path)).toBe(theirs);
  });
});
