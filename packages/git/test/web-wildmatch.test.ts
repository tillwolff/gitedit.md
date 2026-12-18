/**
 * The patterns of `.gitattributes` in the web engine (`wildmatch.ts`, review round 3, R3-8): the same answers as
 * `git check-attr` gives, for patterns a repository may hold to slow the browser down or to be read another way than
 * git reads them, and a time a pattern cannot stretch.
 */
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAttributeReader, needsFilter, parseAttributes } from '../src/web/attributes';
import { matchedBeforeGitFix, matchesPathPattern } from '../src/web/path-pattern';
import { compileWildmatch } from '../src/web/wildmatch';
import { cleanupTempDirs, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';
import { anyPath, anyPatternOfAnyGit, dependsOnGitVersion, versionPattern } from './helpers/patterns';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

const utf8 = new TextEncoder();
const matches = (pattern: string, path: string, o: { pathname?: boolean; ignoreCase?: boolean } = {}) =>
  compileWildmatch(utf8.encode(pattern), { pathname: o.pathname ?? pattern.includes('/'), ignoreCase: o.ignoreCase ?? false })(utf8.encode(path));

/** How git reads `**` right after a plain start: as git since its fix of late 2025, or as git before it (2.43 among them). */
type Reading = 'since' | 'before';

/** For each path the attributes (`p0`, `p1`, …: one per line of `attributes`) this engine gives it, in one reading of git. */
function ours(attributes: string, paths: readonly string[], ignoreCase: boolean, reading: Reading = 'since'): Map<string, string[]> {
  const matchesIn = reading === 'since' ? matchesPathPattern : matchedBeforeGitFix;
  const { rules } = parseAttributes(attributes, { ignoreCase });
  const out = new Map<string, string[]>();
  for (const path of paths) {
    const bytes = utf8.encode(path);
    const nameAt = bytes.lastIndexOf(0x2f) + 1;
    out.set(
      path,
      rules
        .filter((r) => matchesIn(r.pattern, bytes, 0, nameAt))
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

/**
 * The same as a file may be written (P6): every seventh pattern in double quotes with C escapes, and after every
 * eleventh a line for the same pattern that git drops, because one of its attribute names is not one.
 */
const numberedAsWritten = (patterns: readonly string[]) =>
  patterns.map((p, i) => `${i % 7 === 3 ? `"${p.replace(/[\\"]/g, '\\$&')}"` : p} p${i}\n${i % 11 === 5 ? `${p} dropped${i} bad$name\n` : ''}`).join('');

/** The reading of the git that runs the tests: before its fix `a**` and then `/b` matches `a/c/b`. */
let localGit: Reading | undefined;
const readingOfLocalGit = (): Reading => (localGit ??= gits('a**/b p0\n', ['a/c/b'], false).get('a/c/b')!.length === 1 ? 'before' : 'since');

/** The pairs of pattern and path where this engine, in the reading of the git that runs the tests, and that git differ, as text a failure can show. */
function differences(patterns: readonly string[], paths: readonly string[], ignoreCase: boolean, attributes = numbered(patterns)): string[] {
  const a = ours(attributes, paths, ignoreCase, readingOfLocalGit());
  const b = gits(attributes, paths, ignoreCase);
  const out: string[] = [];
  for (const path of paths) {
    const mine = new Set(a.get(path));
    const theirs = new Set(b.get(path));
    for (const name of new Set([...mine, ...theirs])) {
      if (mine.has(name) === theirs.has(name)) continue;
      out.push(`${JSON.stringify(patterns[Number(name.replace(/\D/g, ''))])} (${name}) on ${JSON.stringify(path)}: git says ${theirs.has(name)}`);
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

  it('reads `**` after a plain start as git does since its fix where it is given the whole pattern: a `*`, not folders', () => {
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

  // The patterns git versions read differently are among them (P1): the engine has both readings, and the one of the
  // git that runs the tests is compared with that git.
  it.each([false, true])('answers as `git check-attr` does for some 1,000 patterns on some 400 paths (ignore case: %s)', (ignoreCase) => {
    const patterns = [...new Set([...fc.sample(anyPatternOfAnyGit, 1200), ...fc.sample(versionPattern, 200)])];
    const paths = [...new Set(fc.sample(anyPath, 500))];
    expect(patterns.length).toBeGreaterThan(800);
    expect(paths.length).toBeGreaterThan(300);
    // Some of the patterns in double quotes, and some lines git drops among them (P6).
    const attributes = numberedAsWritten(patterns);
    expect(attributes).toContain('" p3\n');
    expect(attributes).toContain(' dropped5 bad$name\n');
    expect(differences(patterns, paths, ignoreCase, attributes)).toEqual([]);
    // The comparison is of little worth where hardly anything matches.
    const since = ours(attributes, paths, ignoreCase, 'since');
    const matching = [...since.values()].reduce((sum, names) => sum + names.length, 0);
    expect(matching).toBeGreaterThan(5000);
    expect([...since.values()].flat().filter((name) => !name.startsWith('p'))).toEqual([]);
    const quoted = [...since.values()].flat().filter((name) => Number(name.slice(1)) % 7 === 3).length;
    expect(quoted).toBeGreaterThan(500);

    // The two readings: they differ for patterns of the one shape only, and there git before its fix matches more
    // paths, never fewer.
    const before = ours(attributes, paths, ignoreCase, 'before');
    const differing = new Set<string>();
    for (const path of paths) {
      const newer = new Set(since.get(path));
      for (const name of newer) expect(before.get(path), `${patterns[Number(name.slice(1))]} on ${path}`).toContain(name);
      for (const name of before.get(path)!) if (!newer.has(name)) differing.add(patterns[Number(name.slice(1))]!);
    }
    expect(differing.size).toBeGreaterThan(20);
    const { rules } = parseAttributes(numbered([...differing]), { ignoreCase });
    expect(rules.map((r) => r.pattern.dependsOnGitVersion)).toEqual([...differing].map(() => true));
    expect([...differing].filter((p) => !dependsOnGitVersion(p))).toEqual([]);
  });

  describe('a pattern git versions read differently (P1)', () => {
    // The table of the review. git before its fix cut the plain start off and read the `**` after it as "any
    // folders"; git since reads it as a `*` that stops at a slash.
    const attributes = '/secrets** filter=git-crypt\nconfig/prod** filter=git-crypt\nassets** filter=lfs\n';
    // [path, the filter in git before its fix (2.43 among them), in git since, what this engine answers]
    const table = [
      ['secrets/api.key', 'git-crypt', null, 'unknown'],
      ['secrets-old/api.key', 'git-crypt', null, 'unknown'],
      ['secrets.txt', 'git-crypt', 'git-crypt', 'filter'],
      ['config/prod/db.yml', 'git-crypt', null, 'unknown'],
      ['config/prod.yml', 'git-crypt', 'git-crypt', 'filter'],
      ['assets/big.psd', null, null, null],
      ['x/assets.bin', 'lfs', 'lfs', 'lfs'],
    ] as const;
    const filterIn = (reading: Reading, path: string) => {
      const lines = ours(numbered(['/secrets**', 'config/prod**', 'assets**']), [path], false, reading).get(path)!;
      return lines.length === 0 ? null : lines[0] === 'p2' ? 'lfs' : 'git-crypt';
    };

    it.each(table)('%s: %s before the fix, %s since, here %s', async (path, before, since, here) => {
      expect(filterIn('before', path)).toBe(before);
      expect(filterIn('since', path)).toBe(since);
      const read = createAttributeReader(async (p) => (p === '.gitattributes' ? attributes : null));
      expect(needsFilter(await read(path))).toBe(here);
    });

    it('has the reading of the git that runs the tests among its two', () => {
      const dir = tempDir();
      git(dir, ['init', '-q', '-b', 'main']);
      writeFiles(dir, { '.gitattributes': attributes });
      const fields = git(dir, ['check-attr', '-z', 'filter', '--', ...table.map(([path]) => path)]).split('\0');
      const local = table.map((_, i) => (fields[i * 3 + 2] === 'unspecified' ? null : fields[i * 3 + 2]));
      expect(local).toEqual(table.map(([, before, since]) => (readingOfLocalGit() === 'before' ? before : since)));
    });

    it('answers "not known" only where the line sets or unsets something that is read here', async () => {
      const reader = (text: string) => createAttributeReader(async (p) => (p === '.gitattributes' ? text : null));
      // An attribute nothing here reads: no answer depends on the line.
      expect(await reader('/docs** linguist-documentation\n')('docs/a.md')).toEqual({});
      // Taking a filter off is a difference as well: one git filters `plain/a.bin`, the other does not.
      expect(needsFilter(await reader('*.bin filter=lfs\n/plain** -filter\n')('plain/a.bin'))).toBe('unknown');
      expect(needsFilter(await reader('*.bin filter=lfs\n/plain** -filter\n')('other/a.bin'))).toBe('lfs');
      // A macro may set a filter.
      expect(needsFilter(await reader('[attr]secret filter=git-crypt\n/keys** secret\n')('keys/a'))).toBe('unknown');
      // Line endings are read here too.
      expect((await reader('/src** text eol=crlf\n')('src/a.c')).unknown).toBe(true);
      // Where both readings match, or neither, the answer is known.
      expect(await reader('/src** text\n')('src.c')).toEqual({ text: true });
      expect(await reader('/src** text\n')('lib/src/a.c')).toEqual({});
      // In a folder's own file the pattern is for the path from that folder.
      const nested = createAttributeReader(async (p) => (p === 'pkg/.gitattributes' ? 'secrets** filter=git-crypt\n/vault** filter=git-crypt\n' : null));
      expect(needsFilter(await nested('pkg/vault/key'))).toBe('unknown');
      expect(needsFilter(await nested('pkg/vault.key'))).toBe('filter');
      expect(needsFilter(await nested('vault/key'))).toBeNull();
    });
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
