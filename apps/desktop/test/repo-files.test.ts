import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENABLE_REPOSITORY_FILES } from '@gitedit/platform-electron';
import { isOpenableRepositoryFile, openRepositoryFile, resolveRepositoryFile, type RepositoryFileOpenerDeps } from '../src/main/repo-files';
import { tempDir } from './helpers';

/**
 * `MainApi.openRepositoryFile` (Settings > Checks "Open file"; NFR-07): the renderer names one of two files, main
 * builds the path from the window's trusted repository root and opens only a plain file inside the repository.
 * Real folders, links and junctions (Windows junctions need no privileges; file links are skipped where the OS
 * refuses them).
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function repo(files: Readonly<Record<string, string>> = { '.gitedit/checks.json': '{}\n', '.gitedit/dictionary.txt': 'Helm\n' }) {
  const t = await tempDir('gerf-');
  cleanups.push(t.cleanup);
  const root = join(t.dir, 'repo');
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return { tmp: t.dir, root };
}

/** Deps for a window showing `root` (trusted unless said otherwise); records what reached the OS. */
function deps(root: string | null, o: { trusted?: boolean; result?: string } = {}): RepositoryFileOpenerDeps & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    repoRoot: () => root,
    isTrusted: (r) => (o.trusted ?? true) && r === root,
    openPath: async (abs) => {
      opened.push(abs);
      return o.result ?? '';
    },
  };
}

/** A link to a folder: a junction on Windows (no privileges needed), a symbolic link elsewhere. */
const linkFolder = (target: string, path: string) => symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');

/** A link to a file, or `false` where the OS does not let this process create one (Windows without developer mode). */
async function linkFile(target: string, path: string): Promise<boolean> {
  try {
    await symlink(target, path, 'file');
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'EPERM') return false;
    throw err;
  }
}

describe('the files main opens', () => {
  it('are exactly the checks settings and the project dictionary', () => {
    expect([...OPENABLE_REPOSITORY_FILES]).toEqual(['.gitedit/checks.json', '.gitedit/dictionary.txt']);
    expect(Object.isFrozen(OPENABLE_REPOSITORY_FILES)).toBe(true);
    for (const f of OPENABLE_REPOSITORY_FILES) expect(isOpenableRepositoryFile(f)).toBe(true);
    const bad: unknown[] = [
      '.gitedit/config.yml',
      '.GITEDIT/checks.json',
      '.gitedit\\checks.json',
      './.gitedit/checks.json',
      '.gitedit/checks.json ',
      '../.gitedit/checks.json',
      'docs/../.gitedit/checks.json',
      '/etc/passwd',
      'C:\\Windows\\notepad.exe',
      'constructor',
      '__proto__',
      '',
      null,
      undefined,
      1,
      ['.gitedit/checks.json'],
      { toString: () => '.gitedit/checks.json' },
    ];
    expect(bad.filter((b) => isOpenableRepositoryFile(b))).toEqual([]);
  });
});

describe('openRepositoryFile (main)', () => {
  it('opens the file of the window’s repository by its real path', async () => {
    const { root } = await repo();
    const d = deps(root);
    await openRepositoryFile('.gitedit/checks.json', d);
    await openRepositoryFile('.gitedit/dictionary.txt', d);
    expect(d.opened).toEqual([join(root, '.gitedit', 'checks.json'), join(root, '.gitedit', 'dictionary.txt')]);
  });

  it('refuses any other name before touching the disk (INVALID_ARGUMENT)', async () => {
    const { root } = await repo();
    const d = deps(root);
    for (const bad of ['../outside.json', '.gitedit/config.yml', 'C:\\Windows\\System32\\calc.exe', 42, null])
      await expect(openRepositoryFile(bad, d)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(d.opened).toEqual([]);
  });

  it('needs a repository in the window, a root main trusts and an absolute one', async () => {
    const { root } = await repo();
    await expect(openRepositoryFile('.gitedit/checks.json', deps(null))).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    const untrusted = deps(root, { trusted: false });
    await expect(openRepositoryFile('.gitedit/checks.json', untrusted)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const relative = deps('repo');
    await expect(openRepositoryFile('.gitedit/checks.json', relative)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect([...untrusted.opened, ...relative.opened]).toEqual([]);
  });

  it('NOT_FOUND for a missing file or .gitedit folder, or a repository folder that is gone', async () => {
    const { root, tmp } = await repo({ '.gitedit/checks.json': '{}\n' });
    const d = deps(root);
    await expect(openRepositoryFile('.gitedit/dictionary.txt', d)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: '.gitedit/dictionary.txt does not exist.',
    });
    const empty = await repo({});
    await expect(openRepositoryFile('.gitedit/checks.json', deps(empty.root))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(openRepositoryFile('.gitedit/checks.json', deps(join(tmp, 'gone')))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(d.opened).toEqual([]);
  });

  it('refuses a folder in place of the file and a file in place of .gitedit (PERMISSION_DENIED)', async () => {
    const a = await repo({ '.gitedit/checks.json/inner.txt': 'x' });
    await expect(openRepositoryFile('.gitedit/checks.json', deps(a.root))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: '.gitedit/checks.json is not a file.',
    });
    const b = await repo({ '.gitedit': 'not a folder' });
    await expect(openRepositoryFile('.gitedit/checks.json', deps(b.root))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: '.gitedit is not a folder.',
    });
  });

  it('never follows a link: .gitedit linked to a folder outside the repository', async () => {
    const { root, tmp } = await repo({});
    const outside = join(tmp, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'checks.json'), '{}\n');
    await linkFolder(outside, join(root, '.gitedit'));
    const d = deps(root);
    await expect(openRepositoryFile('.gitedit/checks.json', d)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: '.gitedit is a link, so GitEdit does not open it.',
    });
    expect(d.opened).toEqual([]);
  });

  it('never follows a link: the file’s name linked to a folder elsewhere (a junction on Windows)', async () => {
    const { root, tmp } = await repo({ '.gitedit/dictionary.txt': 'Helm\n' });
    const outside = join(tmp, 'outside');
    await mkdir(outside);
    await linkFolder(outside, join(root, '.gitedit', 'checks.json'));
    const d = deps(root);
    await expect(openRepositoryFile('.gitedit/checks.json', d)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: '.gitedit/checks.json is a link, so GitEdit does not open it.',
    });
    await openRepositoryFile('.gitedit/dictionary.txt', d);
    expect(d.opened).toEqual([join(root, '.gitedit', 'dictionary.txt')]);
  });

  it('never follows a link: the file linked to a program or a file elsewhere', async (ctx) => {
    const { root, tmp } = await repo({ '.gitedit/dictionary.txt': 'Helm\n' });
    const target = join(tmp, 'elsewhere.json');
    await writeFile(target, '{}\n');
    if (!(await linkFile(target, join(root, '.gitedit', 'checks.json')))) ctx.skip();
    const d = deps(root);
    await expect(openRepositoryFile('.gitedit/checks.json', d)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: '.gitedit/checks.json is a link, so GitEdit does not open it.',
    });
    expect(d.opened).toEqual([]);
  });

  it('a repository opened through a link to its folder opens the real file', async () => {
    const { root, tmp } = await repo();
    const via = join(tmp, 'via');
    await linkFolder(root, via);
    const d = deps(via);
    await openRepositoryFile('.gitedit/checks.json', d);
    expect(d.opened).toEqual([join(root, '.gitedit', 'checks.json')]);
    expect(await resolveRepositoryFile(via, '.gitedit/dictionary.txt')).toBe(join(root, '.gitedit', 'dictionary.txt'));
  });

  it('UNSUPPORTED with the OS’s reason when no app opened the file', async () => {
    const { root } = await repo();
    const d = deps(root, { result: 'Failed to open path.' });
    await expect(openRepositoryFile('.gitedit/checks.json', d)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      message: 'No app opened .gitedit/checks.json: Failed to open path. Choose an app for .json files, or show the file in its folder.',
    });
    await expect(openRepositoryFile('.gitedit/dictionary.txt', d)).rejects.toMatchObject({
      message: 'No app opened .gitedit/dictionary.txt: Failed to open path. Choose an app for .txt files, or show the file in its folder.',
    });
    expect(d.opened).toHaveLength(2);
  });
});
