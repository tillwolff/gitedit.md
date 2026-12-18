/**
 * `.gitignore` in the web engine (`ignore.ts`, review round 3, R3-13): the same answers as `git check-ignore` gives,
 * and a status that a line of a repository's `.gitignore` cannot hold up.
 */
import { mkdirSync } from 'node:fs';
import * as nodePath from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIsoGitFs } from '../src/web/fs';
import { createIgnoreReader, ignoreReaderOf } from '../src/web/ignore';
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
  // `crlf` and `bom`: the files as an editor on Windows saves them (P9). git skips a byte order mark at the start of a
  // file and takes a carriage return before the line feed for part of the line end.
  const round = fc.record({
    root: lines(6),
    nested: lines(4),
    exclude: lines(3),
    paths: fc.array(anyPath, { minLength: 40, maxLength: 40 }),
    crlf: fc.boolean(),
    bom: fc.boolean(),
  });

  it.each([false, true])('answers as `git check-ignore` does for 60 sets of ignore files on 80 paths each (ignore case: %s)', async (ignoreCase) => {
    const differing: unknown[] = [];
    let ignored = 0;
    const saved = { crlf: 0, bom: 0, plain: 0 };
    for (const r of fc.sample(round, 60)) {
      const asSaved = (text: string) => `${r.bom ? '\ufeff' : ''}${r.crlf ? text.replaceAll('\n', '\r\n') : text}`;
      const files = { '.gitignore': asSaved(r.root), 'n1/.gitignore': asSaved(r.nested), '.git/info/exclude': asSaved(r.exclude) };
      if (r.crlf) saved.crlf++;
      if (r.bom) saved.bom++;
      if (!r.crlf && !r.bom) saved.plain++;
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
    for (const count of Object.values(saved)) expect(count).toBeGreaterThan(5);
  });

  it('skips a byte order mark and takes a carriage return for part of the line end, as git does (P9)', async () => {
    const files = { '.gitignore': '\ufeff*.log\r\n!keep.log\r\nbuild/\r\n', 'n1/.gitignore': '\ufeff/only-here.md\r\n\ufeff*.tmp\r\nlone\rcr\n' };
    const paths = ['a.log', 'keep.log', 'build/a.md', 'n1/only-here.md', 'n1/a.tmp', 'n1/\ufeffa.tmp', 'n1/lone', 'n1/lone\rcr', 'new.md'];
    const expected = ['a.log', 'build/a.md', 'n1/only-here.md', 'n1/\ufeffa.tmp', 'n1/lone\rcr'].sort();
    expect(await oursIgnored(files, paths)).toEqual(expected);
    expect(gitIgnored(files, paths)).toEqual(expected);
  });
});

describe('status and stage with the ignore rules of a real repository (P9)', () => {
  /** A repository with one commit, these ignore rules and new files, and `core.ignorecase` set as given. */
  function repository(ignoreCase: boolean): string {
    const dir = tempDir('geignore-');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'core.ignorecase', String(ignoreCase)]);
    writeFiles(dir, { '.gitignore': '*.LOG\nOut/\n', 'a.md': 'a\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, {
      'a.log': 'x\n',
      'b.LOG': 'x\n',
      'out/page.md': 'x\n',
      'new.md': 'x\n',
      'c.bak': 'x\n',
      'sub/d.bak': 'x\n',
      '.git/info/exclude': '*.bak\n',
    });
    return dir;
  }
  const NEW_FILES = ['a.log', 'b.LOG', 'out/page.md', 'new.md', 'c.bak', 'sub/d.bak'];

  // With `false`, a rule matches in its own case only: `a.log` and `out/` are new files. With `true` (what git writes
  // on Windows and macOS, and isomorphic-git into every repository it makes) the case does not count.
  it.each([
    [false, ['a.log', 'new.md', 'out/page.md']],
    [true, ['new.md']],
  ] as const)('reads core.ignorecase = %s and .git/info/exclude as git does', async (ignoreCase, expected) => {
    const dir = repository(ignoreCase);
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const untracked = (await webStatus({ fs, dir: '/' })).filter((e) => e.kind === 'untracked').map((e) => e.path);
    expect(untracked).toEqual(expected);
    const gitUntracked = git(dir, ['status', '--porcelain', '-uall'])
      .split('\n')
      .map((line) => line.slice(3));
    expect(gitUntracked).toEqual(expected);

    // Staging every new file takes the ones git's `add -A` takes: an ignored one is left out without an error.
    await webStage({ fs, dir: '/', paths: NEW_FILES as never });
    expect(git(dir, ['ls-files']).split('\n')).toEqual(['.gitignore', 'a.md', ...expected].sort());
    const other = repository(ignoreCase);
    git(other, ['add', '-A']);
    expect(git(other, ['ls-files'])).toBe(git(dir, ['ls-files']));
  });

  it('reads info/exclude from the git folder it is given', async () => {
    const dir = repository(false);
    // The same repository with its git folder elsewhere, and an `info/exclude` of its own there.
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await fs.promises.mkdir('/elsewhere');
    for (const name of ['HEAD', 'config', 'index']) await fs.promises.writeFile(`/elsewhere/${name}`, await fs.promises.readFile(`/.git/${name}`));
    await fs.promises.mkdir('/elsewhere/info');
    await fs.promises.writeFile('/elsewhere/info/exclude', 'new.md\n');
    const isIgnored = await ignoreReaderOf({ fs, dir: '/', gitdir: '/elsewhere' });
    expect(await isIgnored('new.md', 'file')).toBe(true);
    expect(await isIgnored('c.bak', 'file')).toBe(false);
    const inPlace = await ignoreReaderOf({ fs, dir: '/', gitdir: '/.git' });
    expect(await inPlace('new.md', 'file')).toBe(false);
    expect(await inPlace('c.bak', 'file')).toBe(true);
  });

  // isomorphic-git's own reader left a path out whose last part is `.git`, and `.git/config` it staged all along.
  it('refuses a path in a git folder itself, and stages nothing then', async () => {
    const dir = repository(false);
    writeFiles(dir, { 'sub/.git': 'gitdir: ../elsewhere\n', 'docs/.git/config': '[core]\n', 'docs/.GIT /x': 'x\n' });
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const before = git(dir, ['ls-files', '--stage']);
    for (const path of ['.git/config', 'sub/.git', 'docs/.git/config', 'docs/.GIT /x', '.git/info/exclude']) {
      await expect(webStage({ fs, dir: '/', paths: ['new.md', path] as never })).rejects.toMatchObject({ code: 'INVALID_PATH', details: { path } });
    }
    expect(git(dir, ['ls-files', '--stage'])).toBe(before);
    await webStage({ fs, dir: '/', paths: ['new.md'] as never });
    expect(git(dir, ['ls-files'])).toBe(['.gitignore', 'a.md', 'new.md'].join('\n'));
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

  // True of isomorphic-git's `add` by itself too, with or without `force`: it never asked the rules for such a file.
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
