/**
 * `.gitignore` in the web engine (`ignore.ts`, review round 3, R3-13): the same answers as `git check-ignore` gives,
 * and a status that a line of a repository's `.gitignore` cannot hold up.
 */
import { mkdirSync } from 'node:fs';
import * as nodePath from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIsoGitFs } from '../src/web/fs';
import { createIgnoreReader } from '../src/web/ignore';
import { webStage } from '../src/web/stage';
import { webStatus } from '../src/web/status';
import { cleanupTempDirs, createTestFileSystem, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';
import { anyPath, anyPattern } from './helpers/patterns';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

/** A path every comparison ignores, so that `git check-ignore` never ends with "nothing ignored" (exit code 1). */
const ALWAYS = 'zz-always';

/** The paths of `paths` git ignores, in a repository with these ignore files; `folders` exist there as folders. */
function gitIgnored(files: Record<string, string>, paths: readonly string[], o: { ignoreCase?: boolean; folders?: readonly string[] } = {}): string[] {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', 'main']);
  // As the last line of the top file, which no other line can take back.
  writeFiles(dir, { ...files, '.gitignore': `${files['.gitignore'] ?? ''}${ALWAYS}\n` });
  for (const folder of o.folders ?? []) mkdirSync(nodePath.join(dir, ...folder.split('/')), { recursive: true });
  const out = git(dir, ['-c', `core.ignorecase=${o.ignoreCase === true}`, 'check-ignore', '--no-index', '-z', '--stdin'], {
    input: `${[...paths, ALWAYS].join('\0')}\0`,
  });
  return out
    .split('\0')
    .filter((p) => p !== '' && p !== ALWAYS)
    .sort();
}

/** The same from this engine. */
async function oursIgnored(
  files: Record<string, string>,
  paths: readonly string[],
  o: { ignoreCase?: boolean; folders?: readonly string[] } = {},
): Promise<string[]> {
  const isIgnored = createIgnoreReader(async (p) => files[p] ?? null, { ignoreCase: o.ignoreCase === true });
  const out: string[] = [];
  for (const p of paths) if (await isIgnored(p, o.folders?.includes(p) ? 'dir' : 'file')) out.push(p);
  return out.sort();
}

describe('ignore rules as git reads them', () => {
  it('reads the last matching line, the nearest file first, and folders above the path', async () => {
    const files = {
      '.gitignore': [
        '*.log',
        '!keep.log',
        'build/',
        '/top.md',
        'docs/**/tmp',
        'a  ',
        'b\\ ',
        '\\#x',
        '\\!y',
        '# a comment',
        ' ',
        '!',
        '/',
        'n1/re.md',
        '*.x',
        '',
      ].join('\n'),
      'n1/.gitignore': ['!*.log', 'deep.log', '/only-here.md', '!re.md', 'sub/', '!*.x'].join('\n'),
      '.git/info/exclude': ['*.bak', 'n1/*.log', '!debug.log'].join('\n'),
    };
    const paths = [
      ['debug.log', 'keep.log', 'x/debug.log', 'x/keep.log', 'build', 'x/build', 'build/a.md', 'x/build/a.md', 'top.md', 'x/top.md'],
      ['docs/tmp', 'docs/a/b/tmp', 'docs/tmp/x.md', 'a', 'a  ', 'b', 'b ', '#x', '!y', 'a.bak', 'n1/a.bak'],
      [
        'n1/debug.log',
        'n1/deep.log',
        'n1/x/deep.log',
        'n1/only-here.md',
        'n1/x/only-here.md',
        'only-here.md',
        'n1/re.md',
        'n1/sub',
        'n1/sub/a.md',
        'n1/x/sub/a.md',
      ],
      ['a.x', 'n1/a.x', 'n1/build/a.x'],
    ].flat();
    const expected = [
      ['a', 'a.bak', 'a.x', 'b ', 'build/a.md', 'debug.log', 'docs/a/b/tmp', 'docs/tmp', 'docs/tmp/x.md'],
      ['n1/a.bak', 'n1/build/a.x', 'n1/deep.log', 'n1/only-here.md', 'n1/sub/a.md', 'n1/x/deep.log', 'n1/x/sub/a.md', 'top.md', 'x/build/a.md', 'x/debug.log'],
      ['#x', '!y'],
    ]
      .flat()
      .sort();
    expect(await oursIgnored(files, paths)).toEqual(expected);
    expect(gitIgnored(files, paths)).toEqual(expected);
  });

  it('takes a line with a slash at its end for folders only', async () => {
    const files = { '.gitignore': 'build/\n!keep/\nout\n*.d/\n/top/\nsub/inner/\ndocs/**/tmp/\n' };
    const folders = [
      'build',
      'x/build',
      'keep',
      'out',
      'x/out',
      'a.d',
      'top',
      'x/top',
      'sub/inner',
      'x/sub/inner',
      'docs/a/tmp',
      'docs/tmp',
      'x',
      'sub',
      'docs',
      'docs/a',
    ];
    const paths = [...folders, 'y/build', 'y/out', 'y/a.d', 'build/f', 'x/top/f', 'top/f', 'sub/inner/f', 'x/sub/inner/f', 'docs/a/tmp/f'];
    const expected = [
      'a.d',
      'build',
      'build/f',
      'docs/a/tmp',
      'docs/a/tmp/f',
      'docs/tmp',
      'out',
      'sub/inner',
      'sub/inner/f',
      'top',
      'top/f',
      'x/build',
      'x/out',
      'y/out',
    ].sort();
    expect(await oursIgnored(files, paths, { folders })).toEqual(expected);
    expect(gitIgnored(files, paths, { folders })).toEqual(expected);
  });

  const line = fc.tuple(fc.constantFrom('', '', '', '!'), anyPattern, fc.constantFrom('', '', '', '/')).map(([not, p, slash]) => `${not}${p}${slash}`);
  const lines = (max: number) => fc.array(line, { minLength: 0, maxLength: max }).map((all) => all.map((l) => `${l}\n`).join(''));
  const round = fc.record({ root: lines(6), nested: lines(4), exclude: lines(3), paths: fc.array(anyPath, { minLength: 40, maxLength: 40 }) });

  it.each([false, true])('answers as `git check-ignore` does for 60 sets of ignore files on 80 paths each (ignore case: %s)', async (ignoreCase) => {
    const differing: unknown[] = [];
    let ignored = 0;
    for (const r of fc.sample(round, 60)) {
      const files = { '.gitignore': r.root, 'n1/.gitignore': r.nested, '.git/info/exclude': r.exclude };
      const paths = [...new Set([...r.paths, ...r.paths.map((p) => `n1/${p}`)])];
      const mine = await oursIgnored(files, paths, { ignoreCase });
      const gits = gitIgnored(files, paths, { ignoreCase });
      ignored += mine.length;
      if (JSON.stringify(mine) !== JSON.stringify(gits)) {
        differing.push({ files, onlyHere: mine.filter((p) => !gits.includes(p)), onlyGit: gits.filter((p) => !mine.includes(p)) });
      }
    }
    expect(differing).toEqual([]);
    // The comparison is of little worth where hardly anything is ignored, or nearly everything.
    expect(ignored).toBeGreaterThan(500);
    expect(ignored).toBeLessThan(60 * 80 - 500);
  });
});

describe('a line of .gitignore cannot hold git in the browser up (R3-13)', () => {
  // isomorphic-git's own `isIgnored` took half a minute for this line and this name of 40 characters, on every status.
  const SLOW_LINE = '*?*?*?*?*?*?*?*?*?*?*?*?zz';
  const NEW_PAGE = 'notes-from-the-team-offsite-in-vienna.md';

  it('status lists a new file at once, and an ignored one stays out', { timeout: 10_000 }, async () => {
    const dir = tempDir('geignore-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { '.gitignore': `${SLOW_LINE}\n*.log\n`, 'a.md': 'a\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { [NEW_PAGE]: 'new\n', 'debug.log': 'x\n', 'a-dozen-and-more-zz': 'x\n' });
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const status = await webStatus({ fs, dir: '/' });
    expect(status.map((e) => [e.path, e.kind])).toEqual([[NEW_PAGE, 'untracked']]);

    await webStage({ fs, dir: '/', paths: [NEW_PAGE, 'debug.log'] as never });
    expect(git(dir, ['ls-files'])).toBe(['.gitignore', 'a.md', NEW_PAGE].join('\n'));
  });

  it('stages a file git already tracks whatever the ignore rules say, as git does', async () => {
    const dir = tempDir('geignore-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'kept.log': 'one\n', 'a.md': 'a\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { '.gitignore': '*.log\n', 'kept.log': 'two\n' });
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await webStage({ fs, dir: '/', paths: ['kept.log'] as never });
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('kept.log');
  });
});
