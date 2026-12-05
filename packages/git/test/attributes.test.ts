import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { conflictMarkerSize, countConflictMarkers, parseCheckAttr } from '../src/index';
import { cleanupTempDirs, git, gitTry, initRepo, openRepo, tempDir, writeFiles } from './helpers/node';

/** The `conflict-marker-size` attribute (FR-GIT-07, FR-CHECK-18): how git reads it, and `CliRepo.conflictMarkerSizes`. */

const repos: { dispose(): void }[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

async function open(dir: string) {
  const r = await openRepo(dir);
  repos.push(r.repo);
  return r;
}

const enc = (s: string) => new TextEncoder().encode(s);
const checkAttrCalls = (calls: readonly { args: readonly string[] }[]) => calls.filter((c) => c.args.includes('check-attr')).length;

/** The lengths of the marker lines git wrote into `a.md` for a conflict of both sides with `attribute` on `*.md`, diff3 style. */
function markersGitWrites(attribute: string): { checkAttr: string; lengths: number[] } {
  const dir = initRepo({ 'a.md': 'one\nbase\nthree\n', '.gitattributes': `*.md ${attribute}\n` });
  const checkAttr = git(dir, ['check-attr', '-z', 'conflict-marker-size', '--', 'a.md']).split('\0')[2]!;
  git(dir, ['switch', '-q', '-c', 'side']);
  writeFiles(dir, { 'a.md': 'one\ntheirs\nthree\n' });
  git(dir, ['commit', '-qam', 'side']);
  git(dir, ['switch', '-q', 'main']);
  writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
  git(dir, ['commit', '-qam', 'main']);
  expect(gitTry(dir, ['-c', 'merge.conflictStyle=diff3', 'merge', 'side']).status).toBe(1);
  const lengths = readFileSync(nodePath.join(dir, 'a.md'), 'utf8')
    .split('\n')
    .flatMap((l) => (/^([<|=>])\1*(?: |$)/.test(l) ? [/^([<|=>])\1*/.exec(l)![0].length] : []));
  return { checkAttr, lengths };
}

describe('conflictMarkerSize: gitâ€™s length for a conflict-marker-size value', () => {
  it('takes whole numbers from 1 up and gives seven for every other value, as git 2.49 does', () => {
    const cases: [string, number | null][] = [
      ['unspecified', null],
      ['32', 32],
      ['12', 12],
      ['3', 3],
      ['1', 1],
      ['+9', 9],
      ['00012', 12],
      ['2147483647', 2147483647],
      ['set', 7],
      ['unset', 7],
      ['', 7],
      ['0', 7],
      ['-2', 7],
      ['-0', 7],
      ['abc', 7],
      ['12abc', 7],
      ['1e3', 7],
      ['0x10', 7],
      ['2147483648', 7],
      ['99999999999999999999', 7],
    ];
    expect(cases.map(([v]) => [v, conflictMarkerSize(v)])).toEqual(cases);
  });

  it('matches the markers the installed git writes for each form of the attribute', () => {
    // `12abc` and numbers too large for an `int` are left out: git versions before 2.49 read them differently.
    for (const attribute of [
      'conflict-marker-size=3',
      'conflict-marker-size=12',
      'conflict-marker-size=+9',
      'conflict-marker-size=00012',
      'conflict-marker-size=0',
      'conflict-marker-size=-2',
      'conflict-marker-size=abc',
      'conflict-marker-size',
      '-conflict-marker-size',
      '!conflict-marker-size',
    ]) {
      const { checkAttr, lengths } = markersGitWrites(attribute);
      const size = conflictMarkerSize(checkAttr) ?? 7;
      expect([attribute, lengths]).toEqual([attribute, [size, size, size, size]]);
    }
  }, 120_000);

  it('parses git check-attr -z output', () => {
    expect(parseCheckAttr(enc('a.md\u0000conflict-marker-size\u0000012\u0000docs/b c.md\u0000conflict-marker-size\u0000unspecified\u0000'))).toEqual([
      { path: 'a.md', attr: 'conflict-marker-size', value: '012' },
      { path: 'docs/b c.md', attr: 'conflict-marker-size', value: 'unspecified' },
    ]);
    expect(parseCheckAttr('')).toEqual([]);
  });
});

describe('CliRepo.conflictMarkerSizes', () => {
  it('reads the attribute from every folderâ€™s .gitattributes, info/attributes and macros, as git check-attr does', async () => {
    const dir = initRepo({
      '.gitattributes': '[attr]long-markers conflict-marker-size=40\n*.md conflict-marker-size=32\nlegacy/** long-markers\nplain.md !conflict-marker-size\n',
      'docs/.gitattributes': 'short.md conflict-marker-size=3\nodd.md conflict-marker-size=abc\n',
      'docs/a.md': 'a\n',
      'README.txt': 'x\n',
    });
    writeFiles(dir, { '.git/info/attributes': 'docs/info.md conflict-marker-size=9\n' });
    const { repo } = await open(dir);
    const sizes = await repo.conflictMarkerSizes([
      'docs/a.md',
      'docs/short.md',
      'docs/odd.md',
      'docs/info.md',
      'legacy/old/page.md',
      'plain.md',
      'README.txt',
      'docs/a.md',
      'docs/new page.md',
    ]);
    expect(Object.fromEntries(sizes)).toEqual({
      'docs/a.md': 32,
      'docs/short.md': 3,
      'docs/odd.md': 7,
      'docs/info.md': 9,
      'legacy/old/page.md': 40,
      'docs/new page.md': 32,
    });
    expect(await repo.conflictMarkerSizes([])).toEqual(new Map());
  });

  it('asks git once per batch and again only after an attributes file or the config changed, or after refresh', async () => {
    const dir = initRepo({ '.gitattributes': '*.md conflict-marker-size=32\n', 'docs/a.md': 'a\n', 'docs/guides/b.md': 'b\n' });
    const { repo, runner } = await open(dir);
    const ask = async (paths: string[]) => Object.fromEntries(await repo.conflictMarkerSizes(paths));
    expect(await ask(['docs/a.md', 'docs/guides/b.md'])).toEqual({ 'docs/a.md': 32, 'docs/guides/b.md': 32 });
    expect(checkAttrCalls(runner.calls)).toBe(1);
    // Known: no git.
    expect(await ask(['docs/guides/b.md'])).toEqual({ 'docs/guides/b.md': 32 });
    expect(checkAttrCalls(runner.calls)).toBe(1);
    // Only the path not asked before.
    expect(await ask(['docs/a.md', 'docs/c.md'])).toEqual({ 'docs/a.md': 32, 'docs/c.md': 32 });
    expect(checkAttrCalls(runner.calls)).toBe(2);
    // A new .gitattributes in a folder of the path.
    writeFiles(dir, { 'docs/guides/.gitattributes': 'b.md conflict-marker-size=12\n' });
    expect(await ask(['docs/guides/b.md'])).toEqual({ 'docs/guides/b.md': 12 });
    // Changed (to another size of the file: two writes within a millisecond keep the time), then removed.
    writeFiles(dir, { 'docs/guides/.gitattributes': 'b.md conflict-marker-size=160\n' });
    expect(await ask(['docs/guides/b.md'])).toEqual({ 'docs/guides/b.md': 160 });
    rmSync(nodePath.join(dir, 'docs', 'guides', '.gitattributes'));
    expect(await ask(['docs/guides/b.md'])).toEqual({ 'docs/guides/b.md': 32 });
    // info/attributes.
    writeFiles(dir, { '.git/info/attributes': 'docs/a.md -conflict-marker-size\n' });
    expect(await ask(['docs/a.md'])).toEqual({ 'docs/a.md': 7 });
    // The top .gitattributes, for every path.
    writeFileSync(nodePath.join(dir, '.gitattributes'), '*.md !conflict-marker-size\n');
    expect(await ask(['docs/guides/b.md', 'docs/c.md'])).toEqual({});
    writeFileSync(nodePath.join(dir, '.gitattributes'), '*.txt text\n');
    expect(await ask(['docs/guides/b.md', 'docs/c.md'])).toEqual({});
    // The repository's config pointing at another attributes file (below every .gitattributes in precedence).
    const global = nodePath.join(tempDir('ge-attr-'), 'attributes');
    writeFileSync(global, 'docs/c.md conflict-marker-size=20\n');
    git(dir, ['config', 'core.attributesFile', global]);
    expect(await ask(['docs/c.md'])).toEqual({ 'docs/c.md': 20 });
    // That file changing is not seen until a refresh (window focus).
    writeFileSync(global, 'docs/c.md conflict-marker-size=24\n');
    const before = checkAttrCalls(runner.calls);
    expect(await ask(['docs/c.md'])).toEqual({ 'docs/c.md': 20 });
    expect(checkAttrCalls(runner.calls)).toBe(before);
    await repo.refresh();
    expect(await ask(['docs/c.md'])).toEqual({ 'docs/c.md': 24 });
  });

  it('refuses unsafe paths', async () => {
    const { repo } = await open(initRepo());
    await expect(repo.conflictMarkerSizes(['../x.md'])).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(repo.conflictMarkerSizes(['.git/config'])).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
});

describe('conflict regions git writes with the conflict-marker-size attribute (FR-GIT-07)', () => {
  it('counts lines of exactly the known length, and of seven or more without one', () => {
    const three = enc('a\n<<< HEAD\nmine\n===\ntheirs\n>>> side\n<<<\n<<<< not one\n');
    expect(countConflictMarkers(three, 3)).toBe(2);
    // Regression: only lines of seven or more counted, so a page with shorter markers had no conflicts to show.
    expect(countConflictMarkers(three)).toBe(0);
    const diff3 = enc(
      '<<<<<<< HEAD\nB\n||||||| base\n<<<<<<<<< Temporary merge branch 1\nA\n=========\nB\n>>>>>>>>> Temporary merge branch 2\n=======\nA\n>>>>>>> X\n',
    );
    expect(countConflictMarkers(diff3, 7)).toBe(1);
    expect(countConflictMarkers(diff3)).toBe(2);
    expect(countConflictMarkers(enc('<<<<<<<<<<<< HEAD\r\nx\r\n'), 12)).toBe(1);
    expect(countConflictMarkers(enc('<<'), 2147483647)).toBe(0);
  });

  it('gives the merge preview the conflicts of a page with markers shorter than seven', async () => {
    const dir = initRepo({ '.gitattributes': '*.md conflict-marker-size=3\n', 'a.md': 'one\nbase\nthree\n' });
    git(dir, ['switch', '-q', '-c', 'side']);
    writeFiles(dir, { 'a.md': 'one\ntheirs\nthree\n' });
    git(dir, ['commit', '-qam', 'side']);
    git(dir, ['switch', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
    git(dir, ['commit', '-qam', 'main']);
    const { repo } = await open(dir);
    const preview = await repo.mergeTree('main', 'side');
    expect(preview.conflicts).toEqual([{ path: 'a.md', kind: 'both-modified', hunks: 1 }]);
  });
});
