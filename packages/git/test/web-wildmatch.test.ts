/**
 * The patterns of `.gitattributes` in the web engine (`wildmatch.ts`, review round 3, R3-8): the same answers as
 * `git check-attr` gives, for patterns a repository may hold to slow the browser down or to be read another way than
 * git reads them, and a time a pattern cannot stretch.
 */
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAttributeReader, needsFilter, parseAttributes } from '../src/web/attributes';
import { matchesPathPattern } from '../src/web/path-pattern';
import { compileWildmatch } from '../src/web/wildmatch';
import { cleanupTempDirs, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';
import { anyPath, anyPattern, dependsOnGitVersion } from './helpers/patterns';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

const utf8 = new TextEncoder();
const matches = (pattern: string, path: string, o: { pathname?: boolean; ignoreCase?: boolean } = {}) =>
  compileWildmatch(utf8.encode(pattern), { pathname: o.pathname ?? pattern.includes('/'), ignoreCase: o.ignoreCase ?? false })(utf8.encode(path));

/** For each path the attributes (`p0`, `p1`, …: one per line of `attributes`) this engine gives it. */
function ours(attributes: string, paths: readonly string[], ignoreCase: boolean): Map<string, string[]> {
  const { rules } = parseAttributes(attributes, { ignoreCase });
  const out = new Map<string, string[]>();
  for (const path of paths) {
    const bytes = utf8.encode(path);
    const nameAt = bytes.lastIndexOf(0x2f) + 1;
    out.set(
      path,
      rules
        .filter((r) => matchesPathPattern(r.pattern, bytes, 0, nameAt))
        .map((r) => r.attrs[0]![0])
        .sort(),
    );
  }
  return out;
}

/** The same from `git check-attr` in a repository whose `.gitattributes` is `attributes`. */
function gits(attributes: string, paths: readonly string[], ignoreCase: boolean): Map<string, string[]> {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', 'main']);
  writeFiles(dir, { '.gitattributes': attributes });
  const fields = git(dir, ['-c', `core.ignorecase=${ignoreCase}`, 'check-attr', '-a', '-z', '--stdin'], { input: `${paths.join('\0')}\0` }).split('\0');
  const out = new Map<string, string[]>(paths.map((p) => [p, []]));
  for (let i = 0; i + 2 < fields.length; i += 3) out.get(fields[i]!)!.push(fields[i + 1]!);
  for (const names of out.values()) names.sort();
  return out;
}

const numbered = (patterns: readonly string[]) => patterns.map((p, i) => `${p} p${i}\n`).join('');

/** The pairs of pattern and path where the two answers differ, as text a failure can show. */
function differences(patterns: readonly string[], paths: readonly string[], ignoreCase: boolean): string[] {
  const attributes = numbered(patterns);
  const a = ours(attributes, paths, ignoreCase);
  const b = gits(attributes, paths, ignoreCase);
  const out: string[] = [];
  for (const path of paths) {
    const mine = new Set(a.get(path));
    const theirs = new Set(b.get(path));
    for (const [i, pattern] of patterns.entries()) {
      if (mine.has(`p${i}`) !== theirs.has(`p${i}`)) out.push(`${JSON.stringify(pattern)} on ${JSON.stringify(path)}: git says ${theirs.has(`p${i}`)}`);
    }
  }
  return out;
}

describe('attribute patterns as git matches them', () => {
  // What git 2.43 answers, asked by hand for each line; the comparison below asks the git that runs the tests.
  it.each([
    // [pattern, path, ignoreCase, matches]
    ['?.txt', 'ä.txt', false, false],
    ['??.txt', 'ä.txt', false, true],
    ['[A]', 'A', false, true],
    ['[A]', 'A', true, false],
    ['[A]', 'a', true, false],
    ['[A-Z]', 'a', true, true],
    ['\\A', 'A', false, true],
    ['\\A', 'A', true, false],
    ['A.TXT', 'a.txt', true, true],
    ['A.TXT', 'a.txt', false, false],
    ['x/**/y', 'x/y', false, true],
    ['x/**/y', 'x/1/2/y', false, true],
    ['**/z', 'z', false, true],
    ['**/z', 'd/z', false, true],
    ['q/**', 'q', false, false],
    ['q/**', 'q/1/2', false, true],
    ['//w', 'w', false, false],
    ['/w', 'w', false, true],
    ['/w', 'd/w', false, false],
    ['w', 'd/w', false, true],
    ['sec(1)/*', 'sec(1)/f', false, true],
    ['sec(1)/*', 'sec1/f', false, false],
    ['[ab]+.key', 'a+.key', false, true],
    ['[ab]+.key', 'aab.key', false, false],
    ['[[:digit:]].n', '5.n', false, true],
    ['k**l/m', 'kxl/m', false, true],
    ['k**l/m', 'k/l/m', false, false],
    ['*/**n', 'x/yn', false, true],
    ['*/**n', 'x/y/zn', false, false],
    ['[]x]', ']', false, true],
    ['[!a]', 'b', false, true],
    ['[!a]', 'a', false, false],
    ['f/*', 'f/a', false, true],
    ['f/*', 'f/a/b', false, false],
    ['{a,b}.md', 'a.md', false, false],
    ['{a,b}.md', '{a,b}.md', false, true],
    ['a\\', 'a', false, false],
    ['[a', 'a', false, false],
    ['[[:nope:]]', 'n', false, false],
  ] as const)('%s on %s (ignore case: %s): %s', (pattern, path, ignoreCase, expected) => {
    expect(ours(`${pattern} p0\n`, [path], ignoreCase).get(path)).toEqual(expected ? ['p0'] : []);
  });

  it('reads `**` after a plain start as git does since its fix: a `*`, not folders', () => {
    expect(matches('a**/b', 'ax/b')).toBe(true);
    expect(matches('a**/b', 'a/b')).toBe(true);
    expect(matches('a**/b', 'a/c/b')).toBe(false);
    expect(dependsOnGitVersion('a**/b')).toBe(true);
    expect(dependsOnGitVersion('a/**/b')).toBe(false);
    expect(dependsOnGitVersion('*a**/b')).toBe(false);
  });

  it('takes a run of `**` parts for one, which matches what git matches with the run (P5)', () => {
    const patterns = [
      '**/**/x',
      '**/**/**/x',
      'a/**/**/b',
      'a/**/***/**/b',
      '**/**/a/**/**/b/**/**',
      'a/**/**',
      '**/**',
      '**/**/*',
      'a/**/**/*/b',
      '/**/**/x',
      '**/**x',
      '**/**/\\x',
    ];
    const paths = ['x', 'a/x', 'a/b/x', 'a/b', 'a/c/b', 'a/c/d/b', 'a/b/c', 'a/b/c/d', 'a', 'xa/b', 'a/xb', 'q/a/c/b/d/e', 'ax', 'q/ax'];
    expect(differences(patterns, paths, false)).toEqual([]);
    const matching = [...ours(numbered(patterns), paths, false).values()].reduce((sum, names) => sum + names.length, 0);
    expect(matching).toBeGreaterThan(50);
  });

  it('ignores a line of 2,048 bytes or more, as git does', () => {
    const long = (bytes: number) => `${'a'.repeat(bytes - ' p0'.length)} p0\n`;
    const name = (bytes: number) => 'a'.repeat(bytes - ' p0'.length);
    for (const [bytes, read] of [
      [2047, true],
      [2048, false],
    ] as const) {
      expect(ours(long(bytes), [name(bytes)], false).get(name(bytes)), `${bytes} bytes`).toEqual(read ? ['p0'] : []);
      expect(gits(long(bytes), [name(bytes)], false).get(name(bytes)), `${bytes} bytes, git`).toEqual(read ? ['p0'] : []);
    }
    // Bytes, not characters: 1,023 times `ä` and the attribute are 2,049 bytes in 1,026 characters.
    for (const [count, read] of [
      [1022, true],
      [1023, false],
    ] as const) {
      const umlauts = 'ä'.repeat(count);
      expect(ours(`${umlauts} p0\n`, [umlauts], false).get(umlauts), `${count} times ä`).toEqual(read ? ['p0'] : []);
      expect(gits(`${umlauts} p0\n`, [umlauts], false).get(umlauts), `${count} times ä, git`).toEqual(read ? ['p0'] : []);
    }
  });

  it.each([false, true])('answers as `git check-attr` does for some 900 patterns on some 400 paths (ignore case: %s)', (ignoreCase) => {
    const patterns = [...new Set(fc.sample(anyPattern, 1200))];
    const paths = [...new Set(fc.sample(anyPath, 500))];
    expect(patterns.length).toBeGreaterThan(700);
    expect(paths.length).toBeGreaterThan(300);
    expect(differences(patterns, paths, ignoreCase)).toEqual([]);
    // The comparison is of little worth where hardly anything matches.
    const matching = [...ours(numbered(patterns), paths, ignoreCase).values()].reduce((sum, names) => sum + names.length, 0);
    expect(matching).toBeGreaterThan(5000);
  });

  it('gives the files git filters their filter, where a regular expression read the pattern another way', async () => {
    const attributes = [
      'secret(s)/* filter=git-crypt',
      '[ab]+.key filter=git-crypt',
      '???.pem filter=git-crypt',
      '[[:digit:]].p12 filter=lfs',
      'docs/{a,b}.bin filter=lfs',
      '',
    ].join('\n');
    const dir = tempDir();
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { '.gitattributes': attributes });
    const paths = ['secret(s)/key', 'secrets/key', 'a+.key', 'ab.key', 'ä1.pem', 'abcd.pem', '7.p12', 'd.p12', 'docs/{a,b}.bin', 'docs/a.bin'];
    const read = createAttributeReader(async (p) => (p === '.gitattributes' ? attributes : null));
    const filtered: string[] = [];
    for (const p of paths) if (needsFilter(await read(p))) filtered.push(p);
    const gitFiltered = git(dir, ['check-attr', 'filter', '--', ...paths])
      .split('\n')
      .filter((line) => !line.endsWith(': filter: unspecified'))
      .map((line) => line.slice(0, line.indexOf(': filter: ')).replace(/^"(.*)"$/, '$1'));
    expect(filtered).toEqual(['secret(s)/key', 'a+.key', 'ä1.pem', '7.p12', 'docs/{a,b}.bin']);
    // git writes `ä` as an octal escape in this output; the names are compared without that one.
    expect(gitFiltered.filter((p) => !p.includes('\\'))).toEqual(filtered.filter((p) => p !== 'ä1.pem'));
    expect(gitFiltered).toHaveLength(filtered.length);
  });
});

describe('the time a pattern can take (R3-8)', () => {
  // Each of these took a regular expression a minute or far longer. They take milliseconds here; the sizes are such
  // that a matcher which tries every way again would end after minutes, as a failed test, and not never.
  it('stays short for many `*` in one name', { timeout: 20_000 }, () => {
    const name = 'a'.repeat(255);
    const stars = `${'*a'.repeat(5)}*b`;
    expect(matches(stars, name)).toBe(false);
    expect(matches(stars, `${name.slice(1)}b`)).toBe(true);
    expect(matches(`docs/${stars}`, `docs/${name}`)).toBe(false);
    expect(matches(`docs/${stars}`, `docs/${name.slice(1)}b`)).toBe(true);
  });

  it('stays short for many `**` over many folders', { timeout: 20_000 }, () => {
    const folders = 'a/'.repeat(400);
    const pattern = `${'**/a/'.repeat(4)}b`;
    expect(matches(pattern, `${folders}a`)).toBe(false);
    expect(matches(pattern, `${folders}b`)).toBe(true);
  });

  it('takes a group with a repeat as the plain characters git takes it for', () => {
    expect(matches('(a|aa)+b', 'a'.repeat(60))).toBe(false);
    expect(matches('(a*)*b', 'a'.repeat(60))).toBe(false);
    expect(matches('(a|aa)+b', '(a|aa)+b')).toBe(true);
    expect(matches('(a*)*b', '(aaa)b')).toBe(true);
  });

  it('stays short for the longest line git reads on a long path', { timeout: 20_000 }, () => {
    const pattern = `${'?a'.repeat(1010)}*/x`;
    expect(utf8.encode(`${pattern} p0`).length).toBeLessThan(2048);
    const path = `${'a'.repeat(4000)}/x`;
    expect(ours(`${pattern} p0\n`, [path, `${path}y`, `${'a'.repeat(2019)}/x`], false)).toEqual(
      new Map([
        [path, ['p0']],
        [`${path}y`, []],
        [`${'a'.repeat(2019)}/x`, []],
      ]),
    );
    // Every step of this pattern stays open for every byte: the most work this matcher has, some eight million steps.
    expect(matches(`${'*a'.repeat(1010)}*/x`, path)).toBe(true);
  });
});
