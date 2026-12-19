/**
 * The web engine's merges, conflicts and set-aside changes (F57; packages/git/web-git-parity.md "Merges"), checked
 * against real git on copies of the same repository: `git merge --no-ff --no-commit` in one, the writer's `merge` in
 * the other, then the index (`ls-files -s`), every file, `MERGE_MSG` and `git status` must be the same; likewise for
 * finishing (the same tree and parents), cancelling (`merge --abort`), resolving, and `git stash push` / `apply` /
 * `drop`. The reader's `mergeTree`, `conflicts` and line counts are compared with the CLI engine's.
 */
import * as nodePath from 'node:path';
import { cpSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import type { CliRepo } from '../src/cli/repo';
import type { RepoLocation } from '../src/types';
import { createIsoGitFs } from '../src/web/fs';
import { mergeContent } from '../src/web/merge';
import { createWebRepoReader } from '../src/web/reader';
import { webStatus } from '../src/web/status';
import { createWebRepoWriter } from '../src/web/writer';
import { cleanupTempDirs, createTestFileSystem, git, gitTry, isolatedGitEnv, openRepo, tempDir, writeFiles } from './helpers/node';

const repos: CliRepo[] = [];
beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

const WHO = { name: 'Web User', email: 'web@example.com' };
const location = (root: string): RepoLocation => ({
  root,
  gitDir: `${root}/.git`,
  commonDir: `${root}/.git`,
  isBare: false,
  isLinkedWorktree: false,
  objectFormat: 'sha1',
});

const page = (n = 30, edit: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => edit[i] ?? `line ${i} of the guide`).join('\n') + '\n';

/**
 * A repository with `main` and `feature` from one base commit: `base` files, then each branch's changes (a value of
 * `null` deletes the file, `{ to }` renames it with `git mv`). Returns the folder, on `main`.
 */
function scenario(s: {
  base: Record<string, string | Uint8Array>;
  feature: Record<string, string | Uint8Array | null | { to: string }>;
  main: Record<string, string | Uint8Array | null | { to: string }>;
}): string {
  const dir = tempDir('gewmerge-');
  git(dir, ['init', '-q', '-b', 'main']);
  writeFiles(dir, s.base);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const apply = (changes: Record<string, string | Uint8Array | null | { to: string }>, message: string) => {
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) git(dir, ['rm', '-q', p]);
      else if (typeof c === 'object' && !(c instanceof Uint8Array)) git(dir, ['mv', p, c.to]);
    }
    const writes = Object.fromEntries(Object.entries(changes).filter(([, c]) => typeof c === 'string' || c instanceof Uint8Array)) as Record<
      string,
      string | Uint8Array
    >;
    writeFiles(dir, writes);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
  };
  git(dir, ['switch', '-q', '-c', 'feature']);
  apply(s.feature, 'feature');
  git(dir, ['switch', '-q', 'main']);
  apply(s.main, 'main');
  return dir;
}

/** Two copies of `dir`: one for git, one for the web engine. */
async function twins(dir: string) {
  const gitDir = `${dir}-git`;
  const webDir = `${dir}-web`;
  cpSync(dir, gitDir, { recursive: true });
  cpSync(dir, webDir, { recursive: true });
  // The copies' file times differ from the index: refresh it, as any git command that reads the status would.
  for (const d of [gitDir, webDir]) gitTry(d, ['update-index', '-q', '--refresh']);
  const fs = createIsoGitFs(await createTestFileSystem(webDir));
  let clock = Date.parse('2026-12-14T10:00:00Z');
  const writer = createWebRepoWriter({
    fs,
    include: () => true,
    status: () => webStatus({ fs, dir: '/', execBit: false }),
    identity: async () => WHO,
    now: () => new Date((clock += 60_000)),
    maxPackBytes: 50 * 1024 * 1024,
  });
  const reader = createWebRepoReader({ fs, location: location(webDir) });
  return { gitDir, webDir, fs, writer, reader };
}

/** Every file of the working tree (not `.git`), by path. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(nodePath.join(dir, at))) {
      if (at === '' && name === '.git') continue;
      const rel = at === '' ? name : `${at}/${name}`;
      if (statSync(nodePath.join(dir, rel)).isDirectory()) walk(rel);
      else out[rel] = readFileSync(nodePath.join(dir, rel), 'latin1');
    }
  };
  walk('');
  return out;
}

const state = (dir: string, name: string) => {
  try {
    return readFileSync(nodePath.join(dir, '.git', name), 'utf8');
  } catch {
    return null;
  }
};

/** What `git` sees in a repository: the index with stages, every file, the merge state and `git status`. */
function seen(dir: string) {
  return {
    index: git(dir, ['ls-files', '-s']),
    files: files(dir),
    mergeHead: state(dir, 'MERGE_HEAD'),
    mergeMsg: state(dir, 'MERGE_MSG'),
    mergeMode: state(dir, 'MERGE_MODE'),
    status: git(dir, ['status', '--porcelain=v1', '--untracked-files=all']),
  };
}

const MSG = 'Merge branch feature into main';

/** Merges `feature` into `main` with git and with the web engine and expects the same outcome. */
async function mergeBoth(dir: string, o: { config?: Record<string, string> } = {}) {
  for (const [k, v] of Object.entries(o.config ?? {})) git(dir, ['config', k, v]);
  const t = await twins(dir);
  const g = gitTry(t.gitDir, ['merge', '--no-ff', '--no-commit', '--no-autostash', `--message=${MSG}`, 'feature']);
  const r = await t.writer.merge('feature', { message: MSG });
  expect(seen(t.webDir)).toEqual(seen(t.gitDir));
  expect(r.outcome).toBe(g.status === 0 ? 'merged' : 'conflicts');
  return { ...t, result: r };
}

async function cliRepo(dir: string): Promise<CliRepo> {
  const { repo } = await openRepo(dir);
  repos.push(repo);
  return repo;
}

describe('mergeContent', () => {
  it('writes the conflict markers git merge-file writes', () => {
    const t = (s: string) => new TextEncoder().encode(s);
    const r = mergeContent(t('a\nb\nc\n'), t('a\nB\nc\n'), t('a\nX\nc\n'), { labels: { ours: 'HEAD', theirs: 'feature' } });
    expect(r.kind).toBe('conflict');
    expect(new TextDecoder().decode((r as { bytes: Uint8Array }).bytes)).toBe('a\n<<<<<<< HEAD\nB\n=======\nX\n>>>>>>> feature\nc\n');
    expect(mergeContent(t('a\n'), t('a\0b'), t('a\0c')).kind).toBe('binary');
  });
});

describe('merge (git merge --no-ff --no-commit)', () => {
  it('merges edits of different lines, new and deleted files like git', async () => {
    const dir = scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'b\n', 'docs/gone.md': 'gone\n', 'src/x.ts': 'x\n' },
      feature: { 'docs/a.md': page(30, { 25: 'feature 25' }), 'docs/c.md': 'c\n', 'docs/gone.md': null },
      main: { 'docs/a.md': page(30, { 5: 'main 5' }), 'docs/b.md': 'b2\n' },
    });
    const t = await mergeBoth(dir);
    expect(t.result).toMatchObject({ outcome: 'merged', conflicts: [] });
    expect((await t.reader.operation())?.kind).toBe('merge');
  });

  it('writes git conflict markers and index stages for overlapping edits', async () => {
    const dir = scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'one\ntwo\nthree\n' },
      feature: { 'docs/a.md': page(30, { 10: 'feature ten', 20: 'feature twenty' }), 'docs/b.md': 'one\nTWO\nthree\n' },
      main: { 'docs/a.md': page(30, { 10: 'main ten', 21: 'main twenty-one' }) },
    });
    const t = await mergeBoth(dir);
    expect(t.result.conflicts.map((c) => [c.path, c.kind])).toEqual([['docs/a.md', 'both-modified']]);
    // The reader's view equals the CLI engine's.
    const cli = await cliRepo(t.gitDir);
    const strip = (cs: readonly { path: string; kind: string; base?: unknown; ours?: unknown; theirs?: unknown }[]) =>
      cs.map((c) => ({ path: c.path, kind: c.kind, base: c.base, ours: c.ours, theirs: c.theirs }));
    expect(strip(await t.reader.conflicts())).toEqual(strip(await cli.conflicts()));
    const op = (await t.reader.operation())!;
    const cliOp = (await cli.operation())!;
    expect({ kind: op.kind, incoming: op.incoming, ours: op.oursLabel, message: op.message }).toEqual({
      kind: cliOp.kind,
      incoming: cliOp.incoming,
      ours: cliOp.oursLabel,
      message: cliOp.message,
    });
    expect(op.theirsLabel).toBe('feature');
  });

  it('writes diff3 markers with merge.conflictStyle=diff3', async () => {
    const dir = scenario({
      base: { 'docs/a.md': page() },
      feature: { 'docs/a.md': page(30, { 10: 'feature ten' }) },
      main: { 'docs/a.md': page(30, { 10: 'main ten' }) },
    });
    const { webDir } = await mergeBoth(dir, { config: { 'merge.conflictStyle': 'diff3' } });
    expect(files(webDir)['docs/a.md']).toContain('||||||| ');
  });

  it('merges a page renamed on one side and edited on the other into the new name (rename detection)', async () => {
    const renamedThere = scenario({
      base: { 'guides/setup.md': page() },
      feature: { 'guides/setup.md': { to: 'guides/local-development.md' } },
      main: { 'guides/setup.md': page(30, { 10: 'line ten of the guide' }) },
    });
    const a = await mergeBoth(renamedThere);
    expect(a.result.outcome).toBe('merged');
    expect(Object.keys(files(a.webDir))).toEqual(['guides/local-development.md']);
    const renamedHere = scenario({
      base: { 'guides/setup.md': page() },
      feature: { 'guides/setup.md': page(30, { 3: 'line three of the guide' }) },
      main: { 'guides/setup.md': { to: 'guides/local-development.md' } },
    });
    expect((await mergeBoth(renamedHere)).result.outcome).toBe('merged');
  });

  it('conflicts in a renamed page carry the paths in the marker labels', async () => {
    const dir = scenario({
      base: { 'guides/setup.md': page() },
      feature: { 'guides/setup.md': { to: 'guides/local-development.md' } },
      main: { 'guides/setup.md': page(30, { 10: 'main ten' }) },
    });
    // Rename and edit the same line on feature in a second commit.
    git(dir, ['switch', '-q', 'feature']);
    writeFiles(dir, { 'guides/local-development.md': page(30, { 10: 'feature ten' }) });
    git(dir, ['commit', '-q', '-am', 'edit']);
    git(dir, ['switch', '-q', 'main']);
    const t = await mergeBoth(dir);
    expect(t.result.outcome).toBe('conflicts');
  });

  it('records modify/delete, add/add, rename/delete and binary conflicts as git does', async () => {
    const png = (tag: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, tag, 1, 2]);
    const dir = scenario({
      base: {
        'docs/edited-here.md': page(30, { 0: 'here' }),
        'docs/edited-there.md': page(30, { 0: 'there' }),
        'docs/moved.md': page(30, { 0: 'moved' }),
        'img/logo.png': png(1),
      },
      feature: {
        'docs/edited-here.md': null,
        'docs/edited-there.md': page(30, { 0: 'there', 1: 'feature one' }),
        'docs/new.md': 'feature\nversion\n',
        'docs/moved.md': { to: 'docs/renamed.md' },
        'img/logo.png': png(2),
      },
      main: {
        'docs/edited-here.md': page(30, { 0: 'here', 2: 'main two' }),
        'docs/edited-there.md': null,
        'docs/new.md': 'main\nversion\n',
        'docs/moved.md': null,
        'img/logo.png': png(3),
      },
    });
    const t = await mergeBoth(dir);
    expect(t.result.conflicts.map((c) => [c.path, c.kind])).toEqual([
      ['docs/edited-here.md', 'deleted-by-them'],
      ['docs/edited-there.md', 'deleted-by-us'],
      ['docs/new.md', 'both-added'],
      ['docs/renamed.md', 'deleted-by-us'],
      ['img/logo.png', 'both-modified'],
    ]);
  });

  it('says up to date when the branch has nothing new, and refuses a second merge', async () => {
    const dir = scenario({ base: { 'a.md': 'a\n' }, feature: {}, main: { 'a.md': 'b\n' } });
    git(dir, ['switch', '-q', 'feature']);
    git(dir, ['reset', '-q', '--hard', 'main~1']);
    git(dir, ['switch', '-q', 'main']);
    const t = await twins(dir);
    expect(await t.writer.merge('feature', { message: MSG })).toMatchObject({ outcome: 'up-to-date' });
    const other = scenario({ base: { 'a.md': page() }, feature: { 'a.md': page(30, { 1: 'x' }) }, main: { 'b.md': 'b\n' } });
    const u = await twins(other);
    await u.writer.merge('feature', { message: MSG });
    await expect(u.writer.merge('feature', { message: MSG })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(u.writer.checkout('feature', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
  });

  it('refuses to merge over uncommitted edits of the files it changes, before changing anything', async () => {
    const dir = scenario({ base: { 'a.md': page(), 'b.md': 'b\n' }, feature: { 'a.md': page(30, { 1: 'x' }) }, main: { 'b.md': 'b2\n' } });
    writeFiles(dir, { 'a.md': page(30, { 29: 'mine' }) });
    const t = await twins(dir);
    const before = seen(t.webDir);
    await expect(t.writer.merge('feature', { message: MSG })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['a.md'] } });
    expect(seen(t.webDir)).toEqual(before);
    expect(gitTry(t.gitDir, ['merge', '--no-ff', '--no-commit', 'feature']).status).not.toBe(0);
  });

  it('refuses an untracked folder where an incoming file comes, before changing anything (review of F57)', async () => {
    const dir = scenario({ base: { 'a.md': page() }, feature: { 'a.md': page(30, { 1: 'x' }), 'notes.md': 'n\n' }, main: {} });
    writeFiles(dir, { 'notes.md/draft.md': 'mine\n' });
    const t = await twins(dir);
    const before = seen(t.webDir);
    await expect(t.writer.merge('feature', { message: MSG })).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { reason: 'in-the-way', paths: ['notes.md'] },
    });
    expect(seen(t.webDir)).toEqual(before);
    expect(gitTry(t.gitDir, ['merge', '--no-ff', '--no-commit', 'feature']).status).not.toBe(0);
  });
});

describe('renames that meet another file (merge-ort parity, review of F57)', () => {
  const other = (n = 30) => Array.from({ length: n }, (_, i) => `entry ${i} of the notes`).join('\n') + '\n';

  it("a rename onto a file the other side added keeps the other side's edits of the old name (ours renames)", async () => {
    const t = await mergeBoth(
      scenario({
        base: { 'a.md': page() },
        feature: { 'a.md': page(30, { 3: 'feature edit a' }), 'b.md': 'new b\nfrom feature\n' },
        main: { 'a.md': { to: 'b.md' } },
      }),
    );
    expect(t.result.outcome).toBe('conflicts');
    expect(files(t.webDir)['b.md']).toContain('feature edit a');
  });

  it("a rename onto a file the other side added keeps the other side's edits of the old name (theirs renames)", async () => {
    const t = await mergeBoth(
      scenario({
        base: { 'a.md': page() },
        feature: { 'a.md': { to: 'b.md' } },
        main: { 'a.md': page(30, { 4: 'main four' }), 'b.md': 'new b\nfrom main\n' },
      }),
    );
    expect(files(t.webDir)['b.md']).toContain('main four');
  });

  it("two files renamed to the same name on each side become one add/add with both sides' edits", async () => {
    const t = await mergeBoth(
      scenario({
        base: { 'a.md': page(), 'b.md': other() },
        feature: { 'b.md': { to: 'c.md' }, 'a.md': page(30, { 3: 'feature edit a' }) },
        main: { 'a.md': { to: 'c.md' }, 'b.md': other(30).replace('entry 8 of', 'main edit b of') },
      }),
    );
    expect(git(t.webDir, ['ls-files', '-u']).split('\n')).toHaveLength(2);
    expect(files(t.webDir)['c.md']).toContain('feature edit a');
    expect(files(t.webDir)['c.md']).toContain('main edit b');
  });

  it('a file renamed to two names keeps the old name as the base, as git does', async () => {
    const t = await mergeBoth(scenario({ base: { 'a.md': page() }, feature: { 'a.md': { to: 'c.md' } }, main: { 'a.md': { to: 'b.md' } } }));
    expect(git(t.webDir, ['status', '--porcelain'])).toBe('DD a.md\nAU b.md\nUA c.md');
  });

  it('a rename the other side deleted, with a new file at the new name there, keeps that file (add/add)', async () => {
    const there = await mergeBoth(scenario({ base: { 'a.md': page() }, feature: { 'a.md': null, 'b.md': 'brand new b\n' }, main: { 'a.md': { to: 'b.md' } } }));
    expect(files(there.webDir)['b.md']).toContain('brand new b');
    const here = await mergeBoth(scenario({ base: { 'a.md': page() }, feature: { 'a.md': { to: 'b.md' } }, main: { 'a.md': null, 'b.md': 'brand new b\n' } }));
    expect(files(here.webDir)['b.md']).toContain('brand new b');
  });
});

describe('finishing, cancelling and resolving a merge', () => {
  const conflicted = () =>
    scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'b\n', 'docs/gone.md': page() },
      feature: { 'docs/a.md': page(30, { 10: 'feature ten' }), 'docs/c.md': 'c\n', 'docs/gone.md': page(30, { 4: 'feature four' }) },
      main: { 'docs/a.md': page(30, { 10: 'main ten' }), 'docs/b.md': 'b2\n', 'docs/gone.md': null },
    });

  it('commits the merge with both parents and the tree git commits', async () => {
    const t = await mergeBoth(conflicted());
    // The same resolution on both sides: theirs for a.md (checkout --theirs), the deleted page kept.
    git(t.gitDir, ['checkout', '--theirs', '--', 'docs/a.md']);
    git(t.gitDir, ['add', 'docs/a.md', 'docs/gone.md']);
    await t.writer.resolveConflict('docs/a.md' as RelPath, { take: 'theirs' });
    await t.writer.resolveConflict('docs/gone.md' as RelPath, { take: 'theirs' });
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    await expect(t.writer.continueOperation({ message: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    git(t.gitDir, ['commit', '-q', '-F', '-'], { input: MSG });
    const r = await t.writer.continueOperation({ message: MSG });
    expect(r?.branch).toBe('main');
    for (const d of [t.gitDir, t.webDir]) expect(gitTry(d, ['fsck', '--strict']).status).toBe(0);
    expect(git(t.webDir, ['rev-parse', 'HEAD^{tree}', 'HEAD^1', 'HEAD^2'])).toBe(git(t.gitDir, ['rev-parse', 'HEAD^{tree}', 'HEAD^1', 'HEAD^2']));
    expect(git(t.webDir, ['log', '-1', '--format=%B'])).toBe(git(t.gitDir, ['log', '-1', '--format=%B']));
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    expect(await t.reader.operation()).toBeNull();
  });

  it('refuses to finish while conflicts are left', async () => {
    const t = await mergeBoth(conflicted());
    await expect(t.writer.continueOperation({ message: MSG })).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    await expect(t.writer.commit({ message: MSG })).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
  });

  it('resolves with written content, a deletion or our version as git add / git rm do', async () => {
    const t = await mergeBoth(conflicted());
    writeFiles(t.gitDir, { 'docs/a.md': 'resolved\n' });
    git(t.gitDir, ['add', 'docs/a.md']);
    git(t.gitDir, ['rm', '-q', 'docs/gone.md']);
    await t.writer.resolveConflict('docs/a.md' as RelPath, { content: new TextEncoder().encode('resolved\n') });
    await t.writer.resolveConflict('docs/gone.md' as RelPath, { delete: true });
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    await expect(t.writer.resolveConflict('docs/b.md' as RelPath, { take: 'ours' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // A plain commit also concludes the merge (two parents), as git commit does.
    git(t.gitDir, ['commit', '-q', '--no-edit']);
    await t.writer.commit({ message: MSG });
    expect(git(t.webDir, ['rev-parse', 'HEAD^{tree}', 'HEAD^2'])).toBe(git(t.gitDir, ['rev-parse', 'HEAD^{tree}', 'HEAD^2']));
    expect(state(t.webDir, 'MERGE_HEAD')).toBeNull();
  });

  it('cancels like git merge --abort, keeping edits that were never staged', async () => {
    const dir = conflicted();
    git(dir, ['switch', '-q', 'feature']);
    writeFiles(dir, { 'docs/untouched.md': 'u\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'u']);
    git(dir, ['switch', '-q', 'main']);
    const t = await mergeBoth(dir);
    git(t.gitDir, ['merge', '--abort']);
    await t.writer.abortOperation();
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    expect(await t.reader.operation()).toBeNull();
  });

  it('refuses to cancel over edits made after the merge started, as git merge --abort does (review of F57)', async () => {
    const t = await mergeBoth(conflicted());
    // An auto-merged page edited again, and a resolved page edited again.
    git(t.gitDir, ['checkout', '--theirs', '--', 'docs/a.md']);
    git(t.gitDir, ['add', 'docs/a.md']);
    await t.writer.resolveConflict('docs/a.md' as RelPath, { take: 'theirs' });
    for (const d of [t.gitDir, t.webDir]) writeFiles(d, { 'docs/b.md': 'b2 and more\n', 'docs/a.md': 'kept on editing\n' });
    expect(gitTry(t.gitDir, ['merge', '--abort']).status).not.toBe(0);
    await expect(t.writer.abortOperation()).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['docs/a.md'] } });
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
  });
});

describe('mergeTree (the Merge screen preview)', () => {
  it('lists the same changes, conflicts and conflict counts as the CLI engine', async () => {
    const dir = scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'b\n', 'docs/setup.md': page(40), 'docs/gone.md': 'g\n' },
      feature: {
        'docs/a.md': page(30, { 3: 'f3', 10: 'f10', 20: 'f20' }),
        'docs/c.md': 'c\n',
        'docs/setup.md': { to: 'docs/local-development.md' },
        'docs/gone.md': null,
      },
      main: { 'docs/a.md': page(30, { 3: 'm3', 20: 'm20' }), 'docs/setup.md': page(40, { 30: 'main thirty' }) },
    });
    const t = await twins(dir);
    const cli = await cliRepo(t.gitDir);
    const [web, expected] = await Promise.all([t.reader.mergeTree('main', 'feature'), cli.mergeTree('main', 'feature')]);
    const changes = (cs: typeof web.changes) =>
      cs.map((c) => ({ status: c.status, path: c.path, oldPath: c.oldPath, similarity: c.similarity, oldOid: c.oldOid }));
    expect(changes(web.changes)).toEqual(changes(expected.changes));
    expect(web.conflicts).toEqual(expected.conflicts);
    expect({ clean: web.clean, mergeBase: web.mergeBase, incoming: web.incomingCommits }).toEqual({
      clean: expected.clean,
      mergeBase: expected.mergeBase,
      incoming: expected.incomingCommits,
    });
    // Nothing changed.
    expect(git(t.webDir, ['status', '--porcelain'])).toBe('');
  });
});

describe('set-aside changes (git stash)', () => {
  const dirty = () => {
    const dir = scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'b\n', 'docs/c.md': 'c\n' },
      feature: { 'docs/a.md': page(30, { 2: 'feature two' }) },
      main: {},
    });
    writeFiles(dir, { 'docs/a.md': page(30, { 2: 'staged two' }), 'docs/new.md': 'new staged\n' });
    git(dir, ['add', 'docs/a.md', 'docs/new.md']);
    writeFiles(dir, { 'docs/a.md': page(30, { 2: 'staged two', 25: 'unstaged' }), 'docs/b.md': 'b edited\n', 'docs/untracked.md': 'u\n' });
    git(dir, ['rm', '-q', 'docs/c.md']);
    return dir;
  };

  it('sets changes aside as git stash push --include-untracked does (the same trees)', async () => {
    const t = await twins(dirty());
    git(t.gitDir, ['stash', 'push', '--include-untracked', '-q', '-m', 'x']);
    const entry = (await t.writer.stashPush('x', { includeUntracked: true }))!;
    expect(entry.gitEdit).toBe(true);
    expect(entry.branch).toBe('main');
    const trees = (d: string) => git(d, ['rev-parse', 'stash^{tree}', 'stash^2^{tree}', 'stash^3^{tree}', 'stash^1']);
    expect(trees(t.webDir)).toBe(trees(t.gitDir));
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    expect(git(t.webDir, ['stash', 'list', '--format=%gs'])).toBe(`On main: ${entry.message}`);
    expect(await t.reader.stashes()).toMatchObject([{ oid: entry.oid, message: entry.message, branch: 'main', gitEdit: true }]);
    expect(await t.writer.stashPush('again', { includeUntracked: true })).toBeNull();
  });

  it('puts them back as git stash apply --index does, then drops the entry', async () => {
    const t = await twins(dirty());
    git(t.gitDir, ['stash', 'push', '--include-untracked', '-q', '-m', 'x']);
    git(t.gitDir, ['stash', 'apply', '-q', '--index']);
    git(t.gitDir, ['stash', 'drop', '-q']);
    const entry = (await t.writer.stashPush('x', { includeUntracked: true }))!;
    await t.writer.stashApply(entry.oid);
    await t.writer.stashDrop(entry.oid);
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    expect(git(t.webDir, ['stash', 'list'])).toBe('');
    await expect(t.writer.stashDrop(entry.oid)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('puts them back without their staging when a file they change is staged now, as git stash apply does', async () => {
    const t = await twins(dirty());
    git(t.gitDir, ['stash', 'push', '--include-untracked', '-q', '-m', 'x']);
    const entry = (await t.writer.stashPush('x', { includeUntracked: true }))!;
    for (const d of [t.gitDir, t.webDir]) {
      writeFiles(d, { 'docs/a.md': page(30, { 28: 'staged later' }) });
      git(d, ['add', 'docs/a.md']);
    }
    git(t.gitDir, ['stash', 'apply', '-q']);
    await t.writer.stashApply(entry.oid);
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
  });

  it('puts them back on another branch, and leaves git conflicts where they overlap', async () => {
    const t = await twins(dirty());
    // As the CLI engine: --index first, which git refuses for conflicts in the index, then without it.
    git(t.gitDir, ['stash', 'push', '--include-untracked', '-q', '-m', 'x']);
    git(t.gitDir, ['switch', '-q', 'feature']);
    expect(gitTry(t.gitDir, ['stash', 'apply', '--index']).status).not.toBe(0);
    expect(gitTry(t.gitDir, ['stash', 'apply']).status).not.toBe(0);
    const r = await t.writer.checkout('feature', { localChanges: 'stash' });
    expect(r.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    await expect(t.writer.stashApply(r.stash!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
    const conflicts = t.writer.withStashLabels(await t.reader.conflicts());
    expect(conflicts).toMatchObject([{ path: 'docs/a.md', kind: 'both-modified', markerLabels: { ours: 'Updated upstream', theirs: 'Stashed changes' } }]);
    expect(git(t.webDir, ['stash', 'list', '--format=%gs'])).toContain('before switching to feature');
  });

  it('writes the set-aside version of an image both sides changed next to it, so resolving cannot lose it (review of F57)', async () => {
    const png = (n: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, n, 1, 2, 3]);
    const dir = scenario({ base: { 'img.png': png(1) }, feature: { 'img.png': png(2) }, main: {} });
    writeFiles(dir, { 'img.png': png(3) });
    const t = await twins(dir);
    const r = await t.writer.checkout('feature', { localChanges: 'stash' });
    await expect(t.writer.stashApply(r.stash!.oid)).rejects.toMatchObject({
      code: 'MERGE_CONFLICT',
      details: { oid: r.stash!.oid, copies: [{ path: 'img.png', copy: 'img (mine).png' }] },
    });
    expect([...readFileSync(nodePath.join(t.webDir, 'img (mine).png'))]).toEqual([...png(3)]);
    expect([...readFileSync(nodePath.join(t.webDir, 'img.png'))]).toEqual([...png(2)]);
  });

  it('sets aside a file staged as deleted that is also a new file on disk as git stash push -u does (review of F57)', async () => {
    const dir = scenario({ base: { 'a.md': 'a\n', 'b.md': 'b\n' }, feature: {}, main: {} });
    git(dir, ['rm', '-q', '--cached', 'a.md']);
    writeFiles(dir, { 'a.md': 'a again\n' });
    const t = await twins(dir);
    git(t.gitDir, ['stash', 'push', '--include-untracked', '-q', '-m', 'x']);
    await t.writer.stashPush('x', { includeUntracked: true });
    const trees = (d: string) => git(d, ['rev-parse', 'stash^{tree}', 'stash^2^{tree}', 'stash^3^{tree}']);
    expect(trees(t.webDir)).toBe(trees(t.gitDir));
    expect(seen(t.webDir)).toEqual(seen(t.gitDir));
  });

  it('keeps the entries of git stash list in order when one in the middle is dropped', async () => {
    const t = await twins(dirty());
    const a = (await t.writer.stashPush('one', { includeUntracked: true }))!;
    writeFiles(t.webDir, { 'docs/b.md': 'second\n' });
    const b = (await t.writer.stashPush('two'))!;
    writeFiles(t.webDir, { 'docs/b.md': 'third\n' });
    const c = (await t.writer.stashPush('three'))!;
    expect((await t.reader.stashes()).map((s) => s.oid)).toEqual([c.oid, b.oid, a.oid]);
    await t.writer.stashDrop(b.oid);
    expect(git(t.webDir, ['stash', 'list', '--format=%H'])).toBe(`${c.oid}\n${a.oid}`);
    expect(gitTry(t.webDir, ['reflog', 'exists', 'refs/stash']).status).toBe(0);
    await t.writer.stashDrop(c.oid);
    expect(git(t.webDir, ['rev-parse', 'stash'])).toBe(a.oid);
    await t.writer.stashDrop(a.oid);
    expect(gitTry(t.webDir, ['rev-parse', '--verify', '-q', 'stash']).status).not.toBe(0);
  });
});

describe('line counts (numstat)', () => {
  it('counts added and removed lines as git diff --numstat for commits, the index and the working tree', async () => {
    const dir = scenario({
      base: { 'docs/a.md': page(), 'docs/b.md': 'b\n', 'img/x.png': '\x89PNG\x00\x01' },
      feature: { 'docs/a.md': page(32, { 3: 'x' }), 'docs/c.md': 'c\nd\n', 'img/x.png': '\x89PNG\x00\x02', 'docs/b.md': null },
      main: {},
    });
    writeFiles(dir, { 'docs/a.md': page(30, { 1: 'edited', 2: 'edited' }) });
    const t = await twins(dir);
    const cli = await cliRepo(t.gitDir);
    const pick = (cs: readonly { path: string; additions?: number; deletions?: number; binary?: boolean }[]) =>
      cs.map((c) => ({ path: c.path, additions: c.additions, deletions: c.deletions, binary: c.binary ?? false }));
    for (const [a, b] of [
      ['main', 'feature'],
      [':', '@worktree'],
    ] as const)
      expect(pick(await t.reader.diffTrees(a, b, { numstat: true, renames: true }))).toEqual(pick(await cli.diffTrees(a, b, { numstat: true, renames: true })));
  });
});
