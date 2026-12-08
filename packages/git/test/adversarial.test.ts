/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { GitEditError, ProcessRunner, RelPath } from '@gitedit/platform';
import { INDEX_REV, WORKTREE_REV, type CommitInfo, type OperationMarker } from '../src/index';
import { cleanupTempDirs, createTestRunner, git, gitTry, initRepo, isWindows, makeEngine, openRepo, tempDir, writeFiles } from './helpers/node';

const repos: { dispose(): void }[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

async function open(dir: string, o: Parameters<typeof openRepo>[1] = {}) {
  const r = await openRepo(dir, o);
  repos.push(r.repo);
  return r;
}

const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const read = (dir: string, p: string) => readFileSync(nodePath.join(dir, ...p.split('/')), 'utf8');

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of items) out.push(x);
  return out;
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Holds `<dir>/.git/index.lock` like another tool would and releases it after `ms`. */
function holdIndexLock(dir: string, ms: number): string {
  const lock = nodePath.join(dir, '.git', 'index.lock');
  writeFileSync(lock, '');
  setTimeout(() => rmSync(lock, { force: true }), ms);
  return lock;
}

/** A runner that runs `before(args)` right before forwarding matching git calls (simulates a concurrent tool). */
function interposingRunner(match: (args: readonly string[]) => boolean, before: () => void): ProcessRunner & { hits: number } {
  const inner = createTestRunner();
  const r = {
    ...inner,
    hits: 0,
    run(command: string, args: readonly string[], o: Parameters<ProcessRunner['run']>[2]) {
      if (match(args)) {
        r.hits++;
        before();
      }
      return inner.run(command, args, o);
    },
    spawn(command: string, args: readonly string[], o: Parameters<ProcessRunner['spawn']>[2]) {
      if (match(args)) {
        r.hits++;
        before();
      }
      return inner.spawn(command, args, o);
    },
  };
  return r;
}

describe('locks on every write (FR-GIT-12)', () => {
  it('retries commit, merge, git mv and stash apply while another tool holds index.lock', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['branch', 'topic']);
    git(dir, ['checkout', '-q', 'topic']);
    writeFiles(dir, { 'b.md': 'b on topic\n' });
    git(dir, ['commit', '-qam', 'topic']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);

    writeFiles(dir, { 'a.md': 'a2\n' });
    await repo.stage(['a.md']);
    holdIndexLock(dir, 300);
    const c = await repo.commit({ message: 'while locked' });
    expect(c.oid).toBe(git(dir, ['rev-parse', 'HEAD']));

    holdIndexLock(dir, 300);
    await repo.move('a.md', 'moved.md');
    expect(existsSync(nodePath.join(dir, 'moved.md'))).toBe(true);
    git(dir, ['commit', '-qm', 'move']);

    writeFiles(dir, { 'moved.md': 'set aside\n' });
    const st = await repo.stashPush('aside');
    // `stash apply` works on a copy of the index (B13): it does not wait, and only its write of the index would.
    const lock = holdIndexLock(dir, 300);
    await repo.stashApply!(st!.oid);
    expect(read(dir, 'moved.md')).toBe('set aside\n');
    await waitFor(() => !existsSync(lock));
    git(dir, ['checkout', '--', 'moved.md']);

    holdIndexLock(dir, 300);
    const m = await repo.merge('topic');
    expect(m.outcome).toBe('merged');
    expect((await repo.operation())?.kind).toBe('merge');
    // The merge really ran (before git 2.46 the locked attempt left MERGE_HEAD with nothing merged).
    expect(read(dir, 'b.md')).toBe('b on topic\n');
    await repo.abortOperation();
  });

  it('runs git again while a released lock file is still being deleted (Permission denied on Windows), then returns the failure git printed', async () => {
    const { GitExecutor, classifyGitFailure, isLockReleasing } = await import('../src/index');
    const denied = "fatal: Unable to create 'C:/r/.git/index.lock': Permission denied";
    const scripted = (failures: number) => {
      let calls = 0;
      const runner: ProcessRunner = {
        run: async () => ({
          exitCode: calls++ < failures ? 128 : 0,
          signal: null,
          stdout: new Uint8Array(),
          stderr: calls <= failures ? denied : '',
          durationMs: 1,
        }),
        spawn: () => {
          throw new Error('not used');
        },
        which: async () => 'git',
      };
      return { exec: new GitExecutor({ runner, gitPath: 'git', lockRetryDelaysMs: [1, 1, 1, 1] }), calls: () => calls };
    };
    const once = scripted(1);
    expect((await once.exec.raw(['commit'], { cwd: '.' })).exitCode).toBe(0);
    expect(once.calls()).toBe(2);
    // A real permission problem stays: two more tries, then git's own message, never LOCKED.
    const stays = scripted(Number.POSITIVE_INFINITY);
    const r = await stays.exec.raw(['commit'], { cwd: '.' });
    expect([r.exitCode, r.stderr, stays.calls()]).toEqual([128, denied, 3]);
    expect(classifyGitFailure(denied, 128, ['commit'])).not.toBe('LOCKED');
    expect(isLockReleasing("fatal: Unable to create 'C:/r/.git/index.lock': File exists.")).toBe(false);
  });

  it('never runs stash push again once it stored its entry: a lock that fails its reset leaves one entry with the edits and the new pages', async () => {
    // Regression: `stash push` stores its entry, removes the new files (`git clean`) and only then resets the working
    // tree, which takes index.lock. When that lock was held or still being deleted (Permission denied on Windows),
    // GitEdit ran the same `stash push` again: it set what was left (the edits, not the new page) aside as a second
    // entry with the same message, the switch reported that one, and switching back put back the edits without the page.
    for (const kind of isWindows ? (['held', 'delete-pending'] as const) : (['held'] as const)) {
      const dir = initRepo({ 'a.md': 'a\n' });
      git(dir, ['branch', 'other']);
      const release = lockAfterStashStored(dir, kind);
      const inner = createTestRunner();
      const pushes: number[] = [];
      const runner: ProcessRunner = {
        ...inner,
        run: async (c, a, o) => {
          const res = await inner.run(c, a, o);
          if (a.includes('stash') && a.includes('push')) {
            pushes.push(res.exitCode);
            await release(); // the lock goes once `stash push` gave up on it: GitEdit's own reset finds none
          }
          return res;
        },
      };
      const { repo } = await open(dir, { runner });
      writeFiles(dir, { 'a.md': 'edited\n', 'new-page.md': 'new page\n' });
      const r = await repo.checkout('other', { localChanges: 'stash' });
      // One `stash push`, which failed (git 2.43 exits 1 there, 2.56 exits 128).
      expect([kind, pushes.map((code) => code !== 0)]).toEqual([kind, [true]]);
      expect(git(dir, ['stash', 'list', '--format=%H'])).toBe(r.stash!.oid);
      expect(git(dir, ['status', '--porcelain'])).toBe('');
      expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('other');

      await repo.checkout('main', { localChanges: 'fail' });
      await repo.stashPop(r.stash!.oid);
      expect([read(dir, 'a.md'), read(dir, 'new-page.md')]).toEqual(['edited\n', 'new page\n']);
      expect(git(dir, ['stash', 'list'])).toBe('');
    }
  });

  it('keeps a new file created while GitEdit finishes a stash push that stored its entry', async () => {
    // Regression: after a lock failed the reset `stash push` runs once its entry is stored, GitEdit's own `clean` removed
    // every new file there was, so one saved after git's clean (an editor's or Office's owner file, a page saved at that
    // moment) was deleted for good: it is in no entry.
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const release = lockAfterStashStored(dir, 'held');
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: async (c, a, o) => {
        const res = await inner.run(c, a, o);
        if (a.includes('stash') && a.includes('push')) {
          await release();
          writeFiles(dir, { 'late.md': 'late\n' });
        }
        return res;
      },
    };
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'edited\n', 'new-page.md': 'new page\n' });
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(existsSync(nodePath.join(dir, 'late.md')) && read(dir, 'late.md')).toBe('late\n');
    expect(git(dir, ['ls-tree', '-r', '--name-only', `${r.stash!.oid}^3`])).toBe('new-page.md');
    expect(git(dir, ['status', '--porcelain'])).toBe('?? late.md');
  });

  it('keeps every new file when the entry that stored its tracked edits saved no new files', async () => {
    // Regression: with no new files in the entry (only tracked edits, or a stash push without --include-untracked) the
    // finishing clean ran with no pathspec at all and removed every untracked file in the working tree, none of which
    // is in the entry.
    const dir = initRepo({ 'a.md': 'a\n', 'docs/guide.md': 'g\n' });
    git(dir, ['branch', 'other']);
    const release = lockAfterStashStored(dir, 'held');
    const inner = createTestRunner();
    const cleans: string[][] = [];
    const runner: ProcessRunner = {
      ...inner,
      run: async (c, a, o) => {
        if (a.includes('clean')) cleans.push([...a]);
        const res = await inner.run(c, a, o);
        if (a.includes('stash') && a.includes('push')) {
          await release();
          writeFiles(dir, { 'late.md': 'late\n', 'docs/~$late.docx': 'owner\n' });
        }
        return res;
      },
    };
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'edited\n' });
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect([read(dir, 'late.md'), read(dir, 'docs/~$late.docx'), cleans]).toEqual(['late\n', 'owner\n', []]);
    expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('other');
    expect(git(dir, ['diff', '--name-only', `${r.stash!.oid}^1`, r.stash!.oid])).toBe('a.md');

    // The package API's default sets only tracked changes aside: the new files it never saved stay.
    const second = initRepo({ 'a.md': 'a\n' });
    const releaseSecond = lockAfterStashStored(second, 'held');
    const { repo: other } = await open(second, { runner: releasingAfterPush(createTestRunner(), releaseSecond) });
    writeFiles(second, { 'a.md': 'edited\n', 'notes.md': 'my notes, never committed\n' });
    const st = await other.stashPush('aside');
    expect([read(second, 'notes.md'), git(second, ['ls-tree', '-r', '--name-only', st!.oid]), git(second, ['status', '--porcelain'])]).toEqual([
      'my notes, never committed\n',
      'a.md',
      '?? notes.md',
    ]);
  });

  it('a lock that outlasts the retries after stash push stored its entry stops the switch with every change where it was and no entry left', async () => {
    // Regression: GitEdit finished the reset `stash push` could not do; when that failed too (LOCKED, or "Permission
    // denied" on Windows after its retries), the switch failed with the new page removed by git's clean, only in an
    // entry nothing reported. Trying again set the edits aside as a second entry, which left the page behind.
    for (const kind of isWindows ? (['held', 'delete-pending'] as const) : (['held'] as const)) {
      const dir = initRepo({ 'a.md': 'a\n' });
      git(dir, ['branch', 'other']);
      const release = lockAfterStashStored(dir, kind);
      try {
        const { repo } = await open(dir, { lockRetryDelaysMs: [20, 40] });
        writeFiles(dir, { 'a.md': 'edited\n', 'new-page.md': 'new page\n' });
        // A lock whose delete is pending: Git for Windows reports "Permission denied" (GIT_FAILED after the retries) or, as
        // on GitHub's windows-2025 runner, a held lock (LOCKED). Either way the switch stops with every change where it was.
        const failed = await repo.checkout('other', { localChanges: 'stash' }).then(
          () => null,
          (e: unknown) => (e as { code?: string }).code,
        );
        const codes = kind === 'held' ? /^LOCKED$/ : /^(GIT_FAILED|LOCKED)$/;
        expect([kind, failed]).toEqual([kind, expect.stringMatching(codes)]);
        expect([kind, read(dir, 'a.md'), existsSync(nodePath.join(dir, 'new-page.md')) && read(dir, 'new-page.md')]).toEqual([kind, 'edited\n', 'new page\n']);
        expect([kind, git(dir, ['stash', 'list'])]).toEqual([kind, '']);
        expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');

        await release(); // the lock is gone: trying again sets everything aside once
        const r = await repo.checkout('other', { localChanges: 'stash' });
        expect(git(dir, ['stash', 'list', '--format=%H'])).toBe(r.stash!.oid);
        await repo.checkout('main', { localChanges: 'fail' });
        await repo.stashPop(r.stash!.oid);
        expect([read(dir, 'a.md'), read(dir, 'new-page.md')]).toEqual(['edited\n', 'new page\n']);
      } finally {
        await release(); // also when an expectation failed: no holder left running
      }
    }
  });

  it('drops the entry of an undone stash push although a submodule has changes of its own', async () => {
    // Regression: the undo's check that the working tree matches the entry counted the submodule's own changes, which
    // `stash push --no-recurse-submodules` never saves. The entry was kept and the error said the changes were "kept
    // there" although all of them were back; switching back to the branch later applied that stale entry.
    const dir = initRepo({ 'a.md': 'a\n' });
    addDirtySubmodule(dir);
    git(dir, ['branch', 'other']);
    const release = lockAfterStashStored(dir, 'held');
    const { repo } = await open(dir, { lockRetryDelaysMs: [20, 40] });
    writeFiles(dir, { 'a.md': 'edited\n', 'new-page.md': 'new page\n' });
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
    await release();
    expect([read(dir, 'a.md'), read(dir, 'new-page.md'), read(dir, 'theme/layout.html')]).toEqual(['edited\n', 'new page\n', '<html>local tweak</html>\n']);
    expect([e.code, e.message.includes('kept there'), e.details?.stash, git(dir, ['stash', 'list'])]).toEqual(['LOCKED', false, undefined, '']);
  });

  it.skipIf(!isWindows)('drops the entry of a set-aside stopped by a new file open in another app although a submodule has changes of its own', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    addDirtySubmodule(dir);
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    const files = { 'a.md': 'edited\n', 'new-page.md': 'new page\n', 'assets/budget.xlsx': 'cells\n' };
    writeFiles(dir, files);
    const release = await holdOpen(nodePath.join(dir, 'assets/budget.xlsx'), 'file');
    try {
      const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
      expect(Object.keys(files).map((p) => read(dir, p))).toEqual(Object.values(files));
      expect([e.code, e.message.includes('kept there'), git(dir, ['stash', 'list'])]).toEqual(['GIT_FAILED', false, '']);
    } finally {
      await release();
    }
  });

  it('says where the changes are when a stash push that could not finish cannot be undone either', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const release = lockAfterStashStored(dir, 'held');
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) =>
        a.includes('checkout-index')
          ? Promise.resolve({ exitCode: 1, signal: null, stdout: new Uint8Array(), stderr: 'error: simulated failure\n', durationMs: 1 })
          : inner.run(c, a, o),
    };
    const { repo } = await open(dir, { runner, lockRetryDelaysMs: [20, 40] });
    writeFiles(dir, { 'a.md': 'edited\n', 'new-page.md': 'new page\n' });
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
    await release();
    expect(e.code).toBe('LOCKED');
    expect(e.message).toMatch(
      /Your local changes were set aside as "GitEdit: Changes set aside on main before switching to other \[[0-9a-f]+\]" and are kept there\.$/,
    );
    const kept = (e.details?.stash as { oid: string } | undefined)?.oid;
    expect((await repo.stashes()).map((s) => s.oid)).toEqual([kept]);
    expect(git(dir, ['ls-tree', '-r', '--name-only', `${kept}^3`])).toBe('new-page.md');
  });

  it.skipIf(!isWindows)('a new file open in another app stops the switch and the merge set-aside with nothing moved', async () => {
    // Regression: git's `clean` cannot remove a file Excel or Word holds open (no FILE_SHARE_DELETE), after it removed the
    // other new files and stored the entry. The switch failed with the bare clean error, the new pages gone from the
    // working tree and the entry never mentioned (the merge flow never put it back either); trying again after closing
    // the app set the edits aside as a second entry.
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    const files = { 'a.md': 'edited\n', 'top-new.md': 'top\n', 'guide/new-page.md': 'new page\n', 'assets/budget.xlsx': 'cells\n' };
    writeFiles(dir, files);
    const state = () => Object.keys(files).map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>'));
    const release = await holdOpen(nodePath.join(dir, 'assets/budget.xlsx'), 'file');
    try {
      await expect(repo.checkout('other', { localChanges: 'stash' })).rejects.toMatchObject({ code: 'GIT_FAILED' });
      expect([state(), git(dir, ['stash', 'list'])]).toEqual([Object.values(files), '']);
      expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      await expect(repo.stashPush('merge feature into main', { includeUntracked: true })).rejects.toMatchObject({ code: 'GIT_FAILED' });
      expect([state(), git(dir, ['stash', 'list'])]).toEqual([Object.values(files), '']);
    } finally {
      await release();
    }
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(git(dir, ['stash', 'list', '--format=%H'])).toBe(r.stash!.oid);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(r.stash!.oid);
    expect(state()).toEqual(Object.values(files));
  });

  it.skipIf(!isWindows)('a terminal in a new folder does not stop the switch: everything is set aside once, only the emptied folder stays', async () => {
    // Regression: git's `clean` cannot remove a folder that is a process's working directory; it removed the new files
    // in it and stopped before its reset. The switch failed with those pages gone and the entry never mentioned, and
    // trying again set the edits aside as a second entry. Only the files the entry saved are removed now, so finishing
    // the set-aside succeeds: the empty folder holds nothing to keep.
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    const files = { 'a.md': 'edited\n', 'top-new.md': 'top\n', 'guide/new-page.md': 'new page\n' };
    writeFiles(dir, files);
    const state = () => Object.keys(files).map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>'));
    const release = await holdOpen(nodePath.join(dir, 'guide'), 'cwd');
    let stash: string;
    try {
      const r = await repo.checkout('other', { localChanges: 'stash' });
      stash = r.stash!.oid;
      expect([readdirSync(nodePath.join(dir, 'guide')), git(dir, ['status', '--porcelain']), git(dir, ['stash', 'list', '--format=%H'])]).toEqual([
        [],
        '',
        stash,
      ]);
    } finally {
      await release();
    }
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(stash);
    expect(state()).toEqual(Object.values(files));
  });

  it.skipIf(!isWindows)('a changed file open in another app stops the switch with the other edits where they were', async () => {
    // Regression: `reset --hard` stops at a file Excel or Word holds open only after it put the other tracked files back
    // to HEAD (a staged new page deleted, a deleted page back); the switch failed with those edits only in the entry.
    const dir = initRepo({ 'a.md': 'a\n', 'assets/budget.xlsx': 'cells\n', 'gone.md': 'gone\n', 'z.md': 'z\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'edited\n', 'assets/budget.xlsx': 'new cells\n', 'staged.md': 'staged\n', 'z.md': 'edited z\n', 'new-page.md': 'new page\n' });
    git(dir, ['add', 'staged.md']);
    rmSync(nodePath.join(dir, 'gone.md'));
    const paths = ['a.md', 'assets/budget.xlsx', 'gone.md', 'staged.md', 'z.md', 'new-page.md'];
    const state = () => [...paths.map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>')), git(dir, ['status', '--porcelain'])];
    const before = state();
    const release = await holdOpen(nodePath.join(dir, 'assets/budget.xlsx'), 'file');
    try {
      await expect(repo.checkout('other', { localChanges: 'stash' })).rejects.toMatchObject({ code: 'GIT_FAILED' });
      expect([state(), git(dir, ['stash', 'list'])]).toEqual([before, '']);
      expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    } finally {
      await release();
    }
    const r = await repo.checkout('other', { localChanges: 'stash' });
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(r.stash!.oid);
    expect(state()).toEqual(before);
  });

  it.skipIf(!isWindows)('a changed file open in another app does not bring back the old name of a page renamed in GitEdit', async () => {
    // Regression: GitEdit's rename stages the old path's deletion. A `reset --hard` that stopped at a file Excel holds
    // open had already written the old path back from HEAD; it has no index entry, so the undo neither saw nor removed
    // it, dropped the entry, and the page came back next to the renamed one as a new page. The same for a page whose
    // deletion is staged.
    const dir = initRepo({ 'guide.md': '# Guide\n', 'assets/budget.xlsx': 'cells\n', 'old.md': 'old\n', 'z.md': 'z\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('guide.md', 'handbook.md');
    git(dir, ['rm', '-q', 'old.md']);
    writeFiles(dir, { 'assets/budget.xlsx': 'new cells\n', 'z.md': 'edited z\n' });
    const paths = ['guide.md', 'handbook.md', 'assets/budget.xlsx', 'old.md', 'z.md'];
    const state = () => [...paths.map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>')), git(dir, ['status', '--porcelain'])];
    const before = state();
    const release = await holdOpen(nodePath.join(dir, 'assets/budget.xlsx'), 'file');
    try {
      await expect(repo.checkout('other', { localChanges: 'stash' })).rejects.toMatchObject({ code: 'GIT_FAILED' });
      expect([state(), git(dir, ['stash', 'list'])]).toEqual([before, '']);
    } finally {
      await release();
    }
  });

  /** A page renamed in GitEdit, a new page saved under its old name and an edit (`file` too when given). */
  /** A page renamed in GitEdit (`oldName`, default guide.md), a new page saved as guide.md and an edit (`file` too when given). */
  async function renamedWithNewPageUnderOldName(o: { lockRetryDelaysMs?: number[]; file?: string; oldName?: string; runner?: ProcessRunner } = {}) {
    const oldName = o.oldName ?? 'guide.md';
    const dir = initRepo({ [oldName]: '# Guide\n', 'a.md': 'a\n', ...(o.file ? { [o.file]: 'cells\n' } : {}) });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir, { ...(o.lockRetryDelaysMs ? { lockRetryDelaysMs: o.lockRetryDelaysMs } : {}), ...(o.runner ? { runner: o.runner } : {}) });
    await repo.move(oldName, 'handbook.md');
    writeFiles(dir, { 'guide.md': '# A new guide page\n', 'a.md': 'edited\n', ...(o.file ? { [o.file]: 'new cells\n' } : {}) });
    const paths = ['guide.md', 'handbook.md', 'a.md', ...(o.file ? [o.file] : [])];
    const state = () => [
      readdirSync(dir).filter((n) => n !== '.git'),
      ...paths.map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>')),
      git(dir, ['status', '--porcelain']),
    ];
    return { dir, repo, state };
  }

  it('drops the entry of an undone set-aside that holds a new page saved under the old name of a renamed page', async () => {
    // Regression: git saves that page both as a tracked change and as a new file. The undo's check that the working
    // tree matches the entry saw it as deleted (it is in the entry's tree and has no index entry), so the entry was
    // kept and the error said the changes were "kept there" although every one was back.
    const { dir, repo, state } = await renamedWithNewPageUnderOldName({ lockRetryDelaysMs: [20, 40] });
    const before = state();
    const release = lockAfterStashStored(dir, 'held');
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
    await release();
    expect(state()).toEqual(before);
    expect([e.code, e.message.includes('kept there'), e.details?.stash, git(dir, ['stash', 'list'])]).toEqual(['LOCKED', false, undefined, '']);
  });

  it('a lock let go before GitEdit finishes the set-aside of a renamed page: the switch completes and switching back puts every change back', async () => {
    // B13: on a loaded Windows PC the test above once found the working tree clean. Its lock was then let go after a
    // fixed time (before PR 60), which could pass before GitEdit's own reset: the switch completed with every change in
    // the entry. Nothing was lost; this checks that the entry really holds all of them.
    let release: () => Promise<void> = async () => {};
    const { dir, repo, state } = await renamedWithNewPageUnderOldName({
      lockRetryDelaysMs: [20, 40],
      runner: releasingAfterPush(createTestRunner(), () => release()),
    });
    const before = state();
    release = lockAfterStashStored(dir, 'held');
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect([git(dir, ['status', '--porcelain']), git(dir, ['symbolic-ref', '--short', 'HEAD']), git(dir, ['stash', 'list', '--format=%H'])]).toEqual([
      '',
      'other',
      r.stash!.oid,
    ]);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(r.stash!.oid);
    expect(state()).toEqual(before);
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it.skipIf(!isWindows)('drops the entry of an undone set-aside whose new page has the old name in another letter case', async () => {
    // Regression: on a case-insensitive volume git saves the new page (guide.md) under HEAD's spelling (Guide.md) in the
    // entry's working-tree commit; the undo compared the two by exact path and kept the entry.
    const { dir, repo, state } = await renamedWithNewPageUnderOldName({ lockRetryDelaysMs: [20, 40], oldName: 'Guide.md' });
    const before = state();
    const release = lockAfterStashStored(dir, 'held');
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
    await release();
    expect(state()).toEqual(before);
    expect([e.code, e.message.includes('kept there'), e.details?.stash, git(dir, ['stash', 'list'])]).toEqual(['LOCKED', false, undefined, '']);
  });

  for (const oldName of isWindows ? ['guide.md', 'Guide.md'] : []) {
    it(`a changed file open in another app keeps the new page saved under the old name of a renamed page (${oldName})`, async () => {
      // Regression: the reset that stopped at the open file had written HEAD's page over the new page; the undo wrote
      // back only the new files that were missing, so the new page's text was lost and the entry kept. The same when the
      // old name has capitals and the new page none (compared by exact path on a case-insensitive volume).
      const { dir, repo, state } = await renamedWithNewPageUnderOldName({ file: 'assets/budget.xlsx', oldName });
      const before = state();
      const release = await holdOpen(nodePath.join(dir, 'assets/budget.xlsx'), 'file');
      try {
        const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as GitEditError;
        expect(state()).toEqual(before);
        expect([e.code, e.message.includes('kept there'), git(dir, ['stash', 'list'])]).toEqual(['GIT_FAILED', false, '']);
      } finally {
        await release();
      }
    });
  }

  it('fails a commit with LOCKED (retryable) after the backoff when the lock stays', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir, { lockRetryDelaysMs: [20, 40] });
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    const err = await repo.commit({ message: 'x' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', retryable: true, details: expect.objectContaining({ attempts: 3 }) });
    expect(existsSync(lock)).toBe(true);
    rmSync(lock);
  });

  it('never runs stash apply again after it failed, also while index.lock exists', async () => {
    // `stash apply` runs on a copy of the index (B13): no lock of the repository's index can stop it, so its failure is
    // its own (a full disk, missing permissions) and running it again could take a half-applied entry for the user's.
    const dir = initRepo({ 'a.md': 'a\n' });
    let applies = 0;
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) => {
        if (!(a.includes('stash') && a.includes('apply'))) return inner.run(c, a, o);
        applies++;
        return Promise.resolve({ exitCode: 1, signal: null, stdout: new Uint8Array(), stderr: 'error: could not write index\n', durationMs: 1 });
      },
    };
    const { repo } = await open(dir, { runner, lockRetryDelaysMs: [5, 10] });
    writeFiles(dir, { 'a.md': 'b\n' });
    const st = await repo.stashPush('aside');

    const failed = await repo.stashApply!(st!.oid).catch((e: unknown) => e);
    expect([failed, applies]).toEqual([expect.objectContaining({ code: 'GIT_FAILED', message: expect.stringContaining('could not write index') }), 1]);

    applies = 0;
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    const locked = await repo.stashApply!(st!.oid).catch((e: unknown) => e);
    rmSync(lock);
    expect([locked, applies]).toEqual([expect.objectContaining({ code: 'GIT_FAILED', message: expect.stringContaining('could not write index') }), 1]);
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  /**
   * A stash entry of `a.md` (edited), `new.md` (new, untracked) and `staged` (staged changes) put back with
   * `stashApply` on top of a commit that changed `a.md` too, while index.lock is taken once from git's
   * `post-index-change` hook when `when` (a shell test run in the repository) holds. `release` says when the other tool
   * lets go: after that `stash apply` process, or never during the call ("held"). `meanwhile` runs in the hook too (an
   * app writing a file then).
   */
  async function stashApplyLocked(o: {
    staged?: (dir: string) => void;
    when: string;
    meanwhile?: string;
    release?: 'after-apply' | 'held';
  }): Promise<{ dir: string; oid: string; applies: number; result: unknown }> {
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\nfour\nfive\n', 's.md': 's\n' });
    writeFiles(dir, { 'a.md': 'one\ntwo\nthree\nfour\nFIVE\n' });
    git(dir, ['commit', '-qam', 'later']);
    git(dir, ['checkout', '-q', 'HEAD~1']);
    writeFiles(dir, { 'a.md': 'ONE STASHED\ntwo\nthree\nfour\nfive\n', 'new.md': 'new page\n' });
    o.staged?.(dir);
    git(dir, ['stash', 'push', '-q', '--include-untracked', '-m', 'aside']);
    const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
    git(dir, ['checkout', '-q', 'main']);
    const gitDir = nodePath.join(dir, '.git');
    const [arm, lock] = [nodePath.join(gitDir, 'lock-armed'), nodePath.join(gitDir, 'index.lock')];
    const sh = (p: string) => p.replace(/\\/g, '/');
    mkdirSync(nodePath.join(gitDir, 'hooks'), { recursive: true });
    writeFileSync(
      nodePath.join(gitDir, 'hooks', 'post-index-change'),
      `#!/bin/sh\nif [ -f "${sh(arm)}" ] && ${o.when}; then rm -f "${sh(arm)}"; : > "${sh(lock)}"; ${o.meanwhile ?? ':'}; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    let applies = 0;
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: async (c, a, opts) => {
        if (!(a.includes('stash') && a.includes('apply'))) return inner.run(c, a, opts);
        if (applies++ === 0) writeFileSync(arm, '');
        const res = await inner.run(c, a, opts);
        if (o.release !== 'held') rmSync(lock, { force: true }); // the other tool is done
        return res;
      },
    };
    const { repo } = await open(dir, { runner, lockRetryDelaysMs: [5, 10] });
    const result = await repo.stashApply!(oid).catch((e: unknown) => e);
    rmSync(lock, { force: true });
    expect(existsSync(arm)).toBe(false); // the lock was taken
    return { dir, oid, applies, result };
  }
  const porcelain = (dir: string) => git(dir, ['status', '--porcelain', '--untracked-files=all']);
  const afterMerge = 'grep -q STASHED a.md';
  const stageS = (dir: string) => {
    writeFiles(dir, { 's.md': 's staged\n' });
    git(dir, ['add', 's.md']);
  };

  for (const staged of [false, true]) {
    it(`puts set-aside changes back as they were when another tool takes index.lock after stash apply's merge${staged ? ' (with staged changes)' : ''}`, async () => {
      // Regression (B13; flows-merge e2e on a loaded Windows PC): another tool's `git status` held index.lock right after
      // git's merge, when `stash apply` puts the staging back. git died with the changes applied but all staged; run
      // again, it took that staging as the user's and kept it, so an unstaged edit came back staged.
      const { dir, applies, result } = await stashApplyLocked({ when: afterMerge, ...(staged ? { staged: stageS } : {}) });
      expect(result).toBeUndefined();
      expect(porcelain(dir)).toBe(` M a.md\n${staged ? 'M  s.md\n' : ''}?? new.md`);
      expect([read(dir, 'a.md'), read(dir, 'new.md'), read(dir, 's.md')]).toEqual([
        'ONE STASHED\ntwo\nthree\nfour\nFIVE\n',
        'new page\n',
        staged ? 's staged\n' : 's\n',
      ]);
      expect(applies).toBe(1);
    });
  }

  it('puts a staged new file and a staged rename back as staged when another tool takes index.lock during stash apply', async () => {
    const { dir, result } = await stashApplyLocked({
      when: afterMerge,
      staged: (d) => {
        writeFiles(d, { 'n2.md': 'staged new\n' });
        git(d, ['add', 'n2.md']);
        git(d, ['mv', 's.md', 'r.md']);
      },
    });
    expect(result).toBeUndefined();
    expect(porcelain(dir)).toBe(' M a.md\nA  n2.md\nR  s.md -> r.md\n?? new.md');
  });

  it('is not stopped by a lock another tool holds when stash apply starts, also while that tool writes a file', async () => {
    // Before B13 git failed its first index refresh then and GitEdit ran it again.
    const { dir, applies, result } = await stashApplyLocked({ when: 'true', meanwhile: ': > ".~lock.a.md#"', staged: stageS });
    expect(result).toBeUndefined();
    expect(porcelain(dir)).toBe(' M a.md\nM  s.md\n?? .~lock.a.md#\n?? new.md');
    expect(applies).toBe(1);
  });

  it('puts conflicts back as conflicts when another tool takes index.lock during stash apply', async () => {
    const dir = initRepo({ 'a.md': 'one\n' });
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'later']);
    git(dir, ['checkout', '-q', 'HEAD~1']);
    writeFiles(dir, { 'a.md': 'mine\n' });
    git(dir, ['stash', 'push', '-q', '-m', 'aside']);
    const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
    git(dir, ['checkout', '-q', 'main']);
    const runner = lockWhileFirstRuns(dir);
    const { repo } = await open(dir, { runner });
    runner.arm((a) => a.includes('stash') && a.includes('apply'));
    await expect(repo.stashApply!(oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect([runner.hits, runner.failed, porcelain(dir)]).toEqual([1, 1, 'UU a.md']);
    expect(read(dir, 'a.md')).toMatch(/^<<<<<<< Updated upstream\ncommitted\n=======\nmine\n>>>>>>> Stashed changes\n$/);
    expect(git(dir, ['stash', 'list', '--format=%H'])).toBe(oid);
  });

  const copyName = /^GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]$/;

  it('says the changes are back but the staging is not, keeping the entry as a copy, when a lock outlasts the retries after stash apply', async () => {
    const { dir, oid, applies, result } = await stashApplyLocked({ when: afterMerge, release: 'held', staged: stageS });
    expect(result).toMatchObject({
      code: 'LOCKED',
      retryable: false,
      message: expect.stringMatching(
        /^The set-aside changes are back in your files, but another app kept git busy, so git could not record which of them were staged\. A copy stays in the stash "GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]"\.$/,
      ),
      details: { reason: 'staging-not-recorded', conflicts: [], oid },
    });
    expect(applies).toBe(1);
    // Nothing is staged that was not: the index is as before, the files hold every change.
    expect(porcelain(dir)).toBe(' M a.md\n M s.md\n?? new.md');
    expect([read(dir, 'a.md'), read(dir, 'new.md'), read(dir, 's.md')]).toEqual(['ONE STASHED\ntwo\nthree\nfour\nFIVE\n', 'new page\n', 's staged\n']);
    // One entry, renamed: a branch's set-aside changes are found by name, and these must not be put back again. The
    // copy has the same trees and parents.
    const copy = (result as GitEditError).details!['copy'] as { oid: string; message: string };
    expect(git(dir, ['stash', 'list', '--format=%H %gs'])).toBe(`${copy.oid} ${copy.message}`);
    expect(copy.message).toMatch(copyName);
    expect(git(dir, ['rev-parse', `${copy.oid}^{tree}`, `${copy.oid}^1`, `${copy.oid}^2`, `${copy.oid}^3`])).toBe(
      git(dir, ['rev-parse', `${oid}^{tree}`, `${oid}^1`, `${oid}^2`, `${oid}^3`]),
    );
  });

  it('names the files with both versions when a lock outlasts the retries after stash apply left conflicts', async () => {
    const dir = initRepo({ 'a.md': 'one\n', 'b.md': 'b\n' });
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'later']);
    git(dir, ['checkout', '-q', 'HEAD~1']);
    writeFiles(dir, { 'a.md': 'mine\n', 'b.md': 'b staged\n' });
    git(dir, ['add', 'b.md']);
    git(dir, ['stash', 'push', '-q', '-m', 'aside']);
    const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
    git(dir, ['checkout', '-q', 'main']);
    const lock = nodePath.join(dir, '.git', 'index.lock');
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: async (c, a, o) => {
        const res = await inner.run(c, a, o);
        if (a.includes('stash') && a.includes('apply')) writeFileSync(lock, ''); // taken as git exits, kept
        return res;
      },
    };
    const { repo } = await open(dir, { runner, lockRetryDelaysMs: [5, 10] });
    const e = await repo.stashApply!(oid).catch((x: unknown) => x);
    rmSync(lock, { force: true });
    expect(e).toMatchObject({
      code: 'LOCKED',
      message: expect.stringContaining('a.md has both versions in it, marked with <<<<<<<: keep what you want.'),
      details: { reason: 'staging-not-recorded', conflicts: ['a.md'] },
    });
    expect(read(dir, 'a.md')).toMatch(/^<<<<<<< Updated upstream\ncommitted\n=======\nmine\n>>>>>>> Stashed changes\n$/);
    expect(git(dir, ['stash', 'list', '--format=%gs'])).toMatch(copyName);
  });

  it('refuses to put set-aside changes back over an edit the file times hide', async () => {
    // B13 review: `stash apply` runs on a copy of the index, which is newer than the real one, so git would trust the
    // file times of a file saved in the same moment as the last index write and its merge would overwrite that edit.
    // The files the entry changes are compared by content on the copy. Simulated with core.checkStat=minimal and the
    // old file time (which even the real index misses).
    const dir = initRepo({ 'a.md': 'one\ntwo\n' });
    writeFiles(dir, { 'a.md': 'one\nTWO\n' });
    git(dir, ['stash', 'push', '-q', '-m', 'aside']);
    const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
    git(dir, ['config', 'core.checkStat', 'minimal']);
    const file = nodePath.join(dir, 'a.md');
    const past = new Date(statSync(file).mtimeMs - 60_000);
    utimesSync(file, past, past);
    git(dir, ['update-index', '--refresh']);
    writeFileSync(file, 'ONE\ntwo\n'); // the same size, and the time the index has
    utimesSync(file, past, past);
    expect(git(dir, ['status', '--porcelain'])).toBe(''); // git takes it for unchanged
    const { repo } = await open(dir);
    await expect(repo.stashApply!(oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['a.md'] } });
    expect([read(dir, 'a.md'), git(dir, ['stash', 'list', '--format=%H'])]).toEqual(['ONE\ntwo\n', oid]);
  });

  for (const how of ['core.autocrlf', '.gitattributes'] as const) {
    it(`puts set-aside changes back into a file committed with Windows line endings (${how})`, async () => {
      // B13 review: a content check by `hash-object`, which knows nothing of the index, took such a file (which git
      // leaves as it is) for edited and refused every put-back.
      const dir = initRepo({ 'a.md': 'one\r\ntwo\r\n' });
      if (how === 'core.autocrlf') git(dir, ['config', 'core.autocrlf', 'true']);
      else {
        writeFiles(dir, { '.gitattributes': '* text=auto\n' });
        git(dir, ['add', '.gitattributes']);
        git(dir, ['commit', '-qm', 'attributes']);
      }
      writeFiles(dir, { 'a.md': 'one\r\nTWO\r\n' });
      git(dir, ['stash', 'push', '-q', '-m', 'aside']);
      const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
      expect(git(dir, ['status', '--porcelain'])).toBe('');
      const { repo } = await open(dir);
      await repo.stashApply!(oid);
      expect([read(dir, 'a.md'), git(dir, ['status', '--porcelain'])]).toEqual(['one\r\nTWO\r\n', ' M a.md']);
    });
  }

  it.skipIf(isWindows || process.platform === 'darwin')('puts back a staged new file whose name is not UTF-8 under its own name', async () => {
    // B13 review: the entries written back were read as UTF-8, so such a name became one with U+FFFD in the index.
    const dir = initRepo({ 'a.md': 'a\n' });
    const name = Buffer.from('caf\xe9.md', 'latin1');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), name]), 'latin 1 name\n');
    git(dir, ['add', '-A']);
    git(dir, ['stash', 'push', '-q', '-m', 'aside']);
    const oid = git(dir, ['rev-parse', 'stash@{0}']).trim();
    const { repo } = await open(dir);
    await repo.stashApply!(oid);
    expect(git(dir, ['-c', 'core.quotePath=true', 'status', '--porcelain'])).toBe('A  "caf\\351.md"');
  });

  it('recognizes a held index.lock in the forms git before 2.44 and 2.46 report it for stash and merge', async () => {
    // Regression (git 2.43, which GitEdit supports): `stash push` exited 1 printing nothing when
    // index.lock was held as they started, so they failed for good; `merge` printed "error: Unable to write index." and
    // wrote MERGE_HEAD with nothing merged, which GitEdit reported as a clean merge. Scripted, so newer gits test it too.
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['branch', 'topic']);
    git(dir, ['checkout', '-q', 'topic']);
    writeFiles(dir, { 'b.md': 'b on topic\n' });
    git(dir, ['commit', '-qam', 'topic']);
    git(dir, ['checkout', '-q', 'main']);
    const gitDir = nodePath.join(dir, '.git');
    const lock = nodePath.join(gitDir, 'index.lock');
    const topic = git(dir, ['rev-parse', 'topic']);
    let failures = 0;
    const calls: string[] = [];
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) => {
        const stash = a.includes('stash') && a.includes('push');
        const merge = a.includes('merge') && a.includes('--no-ff');
        if (stash || merge || a.includes('--quit')) calls.push(a.slice(a.indexOf(stash ? 'stash' : 'merge')).join(' '));
        if (!(stash || merge) || failures === 0) return inner.run(c, a, o);
        failures--;
        if (stash) return Promise.resolve({ exitCode: 1, signal: null, stdout: new Uint8Array(), stderr: '', durationMs: 1 });
        writeFileSync(nodePath.join(gitDir, 'MERGE_HEAD'), `${topic}\n`);
        writeFileSync(nodePath.join(gitDir, 'MERGE_MSG'), "Merge branch 'topic'\n");
        writeFileSync(nodePath.join(gitDir, 'MERGE_MODE'), 'no-ff');
        const stdout = new TextEncoder().encode('Automatic merge failed; fix conflicts and then commit the result.\n');
        return Promise.resolve({ exitCode: 1, signal: null, stdout, stderr: 'error: Unable to write index.\n', durationMs: 1 });
      },
    };
    const { repo } = await open(dir, { runner, lockRetryDelaysMs: [5, 10] });

    // A lock released before it could be seen: run again.
    writeFiles(dir, { 'a.md': 'set aside\n' });
    failures = 1;
    const st = await repo.stashPush('aside');
    expect([st !== null, calls.length, read(dir, 'a.md')]).toEqual([true, 2, 'a\n']);
    failures = 1;
    calls.length = 0;
    const m = await repo.merge('topic');
    expect([m.outcome, read(dir, 'b.md'), calls]).toEqual([
      'merged',
      'b on topic\n',
      // `--no-autostash`: with the user's merge.autoStash, `merge --quit` would keep set-aside changes in the stash list.
      [
        expect.stringMatching(/^merge --no-ff --no-commit --no-autostash /),
        'merge --quit',
        expect.stringMatching(/^merge --no-ff --no-commit --no-autostash /),
      ],
    ]);
    await repo.abortOperation();

    // A lock that stays: LOCKED after the backoff, and no merge left behind.
    writeFileSync(lock, '');
    failures = 3;
    expect(await repo.merge('topic').catch((e: unknown) => e)).toMatchObject({ code: 'LOCKED', details: expect.objectContaining({ attempts: 3 }) });
    expect(await repo.operation()).toBeNull();
    rmSync(lock);

    // No lock at all: git's own failure, never a merge that did not happen.
    failures = 3;
    expect(await repo.merge('topic').catch((e: unknown) => e)).toMatchObject({ code: 'GIT_FAILED' });
    expect([await repo.operation(), existsSync(nodePath.join(gitDir, 'MERGE_HEAD'))]).toEqual([null, false]);
  });

  it('runs stash push and merge again after a lock that was released before it could be seen, and stash apply once', async () => {
    // Regression (flows-merge / flows-git e2e: "work put back" failed now and then): another tool's `git status` holds
    // index.lock for a few milliseconds. git found it held when it started and failed with only "could not write index"
    // / "Unable to write index."; by the time the lock was looked for it was gone, so the failure was final and the
    // set-aside work stayed in the stash ("could not be put back automatically").
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['branch', 'topic']);
    git(dir, ['checkout', '-q', 'topic']);
    writeFiles(dir, { 'b.md': 'b on topic\n' });
    git(dir, ['commit', '-qam', 'topic']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'c.md': 'c\n' });
    git(dir, ['add', 'c.md']);
    git(dir, ['commit', '-qm', 'main']);
    const runner = lockWhileFirstRuns(dir);
    const { repo } = await open(dir, { runner });

    writeFiles(dir, { 'a.md': 'set aside\n', 'new.md': 'new page\n' });
    runner.arm((a) => a.includes('stash') && a.includes('push'));
    const st = await repo.stashPush('aside', { includeUntracked: true });
    expect([runner.hits, runner.failed]).toEqual([2, 1]);
    expect(st).not.toBeNull();
    expect(git(dir, ['status', '--porcelain'])).toBe('');

    runner.arm((a) => a.includes('merge') && a.includes('--no-ff'));
    const m = await repo.merge('topic');
    expect([runner.hits, runner.failed]).toEqual([2, 1]);
    expect(m.outcome).toBe('merged');
    await repo.continueOperation({ message: 'Merge topic' });
    expect(git(dir, ['show', 'HEAD:b.md'])).toBe('b on topic');

    // `stash apply` runs on a copy of the index (B13): the lock never stops it, and it runs once.
    runner.arm((a) => a.includes('stash') && a.includes('apply'));
    await repo.stashApply!(st!.oid);
    expect([runner.hits, runner.failed]).toEqual([1, 0]);
    expect(read(dir, 'a.md')).toBe('set aside\n');
    expect(read(dir, 'new.md')).toBe('new page\n');
    expect(git(dir, ['status', '--porcelain'])).toBe(' M a.md\n?? new.md');
  });
});

/**
 * Holds `<dir>/.git/index.lock` while the first git call `arm`ed for runs and releases it as that git exits, before
 * GitEdit can look (another tool's `git status`). `failed` counts the held calls that git refused.
 */
function lockWhileFirstRuns(dir: string): ProcessRunner & { hits: number; failed: number; arm(match: (args: readonly string[]) => boolean): void } {
  const inner = createTestRunner();
  const lock = nodePath.join(dir, '.git', 'index.lock');
  let match: ((args: readonly string[]) => boolean) | null = null;
  const r = {
    ...inner,
    hits: 0,
    failed: 0,
    arm(m: (args: readonly string[]) => boolean) {
      match = m;
      r.hits = 0;
      r.failed = 0;
    },
    run(command: string, args: readonly string[], o: Parameters<ProcessRunner['run']>[2]) {
      if (!match?.(args)) return inner.run(command, args, o);
      r.hits++;
      if (r.hits > 1) return inner.run(command, args, o);
      writeFileSync(lock, '');
      return inner.run(command, args, o).then(
        (res) => {
          rmSync(lock, { force: true });
          if (res.exitCode !== 0) r.failed++;
          return res;
        },
        (err: unknown) => {
          rmSync(lock, { force: true });
          throw err;
        },
      );
    },
  };
  return r;
}

/** Commits a submodule `theme` (a nested repository, as a docs theme often is) and gives its checkout a local edit. */
function addDirtySubmodule(dir: string): void {
  const sub = nodePath.join(dir, 'theme');
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeFiles(sub, { 'layout.html': '<html></html>\n' });
  git(sub, ['add', '-A']);
  git(sub, ['commit', '-q', '-m', 'theme']);
  git(dir, ['update-index', '--add', '--cacheinfo', `160000,${git(sub, ['rev-parse', 'HEAD']).trim()},theme`]);
  git(dir, ['commit', '-q', '-m', 'add theme']);
  writeFiles(sub, { 'layout.html': '<html>local tweak</html>\n', 'scratch.txt': 'build output\n' });
}

/**
 * Makes `<dir>/.git/index.lock` unavailable right after the first `stash push` stored its entry (a
 * reference-transaction hook on the `refs/stash` update), so its working-tree reset fails: `held` creates the lock like
 * another tool's git ("File exists"); `delete-pending` (Windows) leaves a released lock that a scanner's open handle
 * keeps from being deleted ("Permission denied"). It stays until the returned function is called, never for a fixed
 * time: on a loaded machine git's own reset can start later than any fixed time, so a timed lock may already be gone,
 * and a lock that must outlast GitEdit's retries may be gone too early. The returned function lets go and waits until
 * the lock is gone; a test that wants only `stash push` to fail calls it once that returned ({@link releasingAfterPush}).
 */
function lockAfterStashStored(dir: string, kind: 'held' | 'delete-pending'): () => Promise<void> {
  const gitDir = nodePath.join(dir, '.git');
  const sh = (...p: string[]) => nodePath.join(gitDir, ...p).replace(/\\/g, '/');
  const [lock, fired, ready, released, gone] = [sh('index.lock'), sh('lock-fired'), sh('lock-ready'), sh('lock-released'), sh('lock-gone')];
  // At most two minutes either way, so a test that fails before it lets go leaves no process behind.
  const hold = `i=0; while [ ! -f "${released}" ] && [ $i -lt 2400 ]; do sleep 0.05; i=$((i+1)); done`;
  let body = `: > "${lock}"\n(${hold}; rm -f "${lock}"; : > "${gone}") </dev/null >/dev/null 2>&1 &\n`;
  if (kind === 'delete-pending') {
    writeFileSync(
      nodePath.join(gitDir, 'pending-lock.ps1'),
      [
        `$share = [System.IO.FileShare]'ReadWrite, Delete'`,
        `$a = New-Object System.IO.FileStream('${lock}', [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, $share, 4096, [System.IO.FileOptions]::DeleteOnClose)`,
        `$b = New-Object System.IO.FileStream('${lock}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)`,
        `$a.Dispose()`,
        `[System.IO.File]::WriteAllText('${ready}', '')`,
        `$i = 0; while (-not (Test-Path -LiteralPath '${released}') -and $i -lt 2400) { Start-Sleep -Milliseconds 50; $i++ }`,
        `$b.Dispose()`,
        `[System.IO.File]::WriteAllText('${gone}', '')`,
        '',
      ].join('\r\n'),
    );
    body = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${sh('pending-lock.ps1')}" </dev/null >/dev/null 2>&1 &\nwhile [ ! -f "${ready}" ]; do sleep 0.05; done\n`;
  }
  mkdirSync(nodePath.join(gitDir, 'hooks'), { recursive: true });
  writeFileSync(
    nodePath.join(gitDir, 'hooks', 'reference-transaction'),
    `#!/bin/sh\ninput=$(cat)\n[ "$1" = committed ] || exit 0\nprintf '%s\\n' "$input" | grep -Eq '^[0-9a-f]+ [0-9a-f]*[1-9a-f][0-9a-f]* refs/stash$' || exit 0\n[ -f "${fired}" ] && exit 0\n: > "${fired}"\n${body}exit 0\n`,
    { mode: 0o755 },
  );
  // The holder says when the lock is gone: a lock whose delete is pending may already be invisible to `existsSync` on
  // Windows while its last handle is still open. Nothing to wait for when the hook never fired (the test stopped first).
  return async () => {
    writeFileSync(released, '');
    if (!existsSync(fired)) return;
    for (let i = 0; i < 200 && !existsSync(gone); i++) await new Promise((r) => setTimeout(r, 50));
  };
}

/** A runner that lets go of {@link lockAfterStashStored}'s lock once a `stash push` returned. */
function releasingAfterPush(inner: ProcessRunner, release: () => Promise<void>): ProcessRunner {
  return {
    ...inner,
    run: async (c, a, o) => {
      const res = await inner.run(c, a, o);
      if (a.includes('stash') && a.includes('push')) await release();
      return res;
    },
  };
}

/**
 * Windows: keeps the file `abs` open the way Excel or Word do (no FILE_SHARE_DELETE, so it cannot be deleted), or with
 * `cwd` runs a process (a terminal) whose working directory is the folder `abs` (so it cannot be removed). Resolves
 * once it holds; the returned function lets go and waits for the process to end.
 */
async function holdOpen(abs: string, as: 'file' | 'cwd'): Promise<() => Promise<void>> {
  const wait = `[Console]::Out.WriteLine('ready'); [void][Console]::In.ReadLine()`;
  const script = as === 'file' ? `$f = [System.IO.File]::Open('${abs}', 'Open', 'Read', 'ReadWrite'); ${wait}; $f.Dispose()` : wait;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...(as === 'cwd' ? { cwd: abs } : {}),
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve());
    void exited.then(() => reject(new Error(`holding ${abs} failed`)));
  });
  return async () => {
    child.stdin.end('\n');
    await exited;
  };
}

describe('paths that are not canonical RelPaths are refused (FR-GIT-11 safety)', () => {
  const bad = [
    '..\\outside.md',
    'docs\\..\\..\\outside.md',
    'C:/Windows/win.ini',
    'C:\\x.md',
    '\\\\server\\share\\x.md',
    '.git/hooks/pre-commit',
    '.GIT/config',
    'sub/.git/config',
    './a.md',
    'a.md/',
    'docs//a.md',
  ];

  it.each(bad)('refuses %s in every path-taking call', async (p) => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    for (const call of [
      () => repo.stage([p]),
      () => repo.unstage([p]),
      () => repo.discard([p]),
      () => repo.status({ pathspec: [p] }),
      () => repo.readBlob('HEAD', p),
      () => repo.move('a.md', p),
      () => repo.move(p, 'b.md'),
      () => repo.resolve(p, { content: new TextEncoder().encode('#!/bin/sh\nexit 0\n') }),
      () => repo.restore!([p], { source: 'HEAD' }),
      () => repo.diffTrees('HEAD', WORKTREE_REV, { pathspec: [p] }),
      () => collect(repo.log({ paths: [p] })),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'INVALID_PATH' });
    }
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('a\n');
    expect(existsSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
  });
});

describe('Unicode normalization (RelPaths are NFC, names on disk may be NFD)', () => {
  it('stages, discards, reads and follows a file whose name git stores in NFD', async () => {
    const nfd = 'docs/cafe\u0301 notes.md';
    const nfc = nfd.normalize('NFC');
    expect(nfc).not.toBe(nfd);
    const dir = initRepo({ [nfd]: 'v1\n' });
    expect(git(dir, ['-c', 'core.quotePath=false', 'ls-files']).split('\n')).toContain(nfd);
    const { repo } = await open(dir);
    writeFiles(dir, { [nfd]: 'v2\n' });
    const st = await repo.status();
    expect(st.map((e) => e.path)).toEqual([nfc]);

    await repo.stage([nfc]);
    expect((await repo.status())[0]).toMatchObject({ path: nfc, index: 'modified', worktree: 'unmodified' });
    expect(dec((await repo.readBlob(INDEX_REV, nfc)).bytes)).toBe('v2\n');
    expect(dec((await repo.readBlob('HEAD', nfc)).bytes)).toBe('v1\n');
    expect((await repo.status({ pathspec: [nfc] })).map((e) => e.path)).toEqual([nfc]);
    expect((await repo.diffTrees('HEAD', INDEX_REV, { pathspec: [nfc] })).map((c) => c.path)).toEqual([nfc]);
    expect((await collect(repo.log({ paths: [nfc] }))).length).toBe(1);

    await repo.unstage([nfc]);
    expect((await repo.status())[0]).toMatchObject({ index: 'unmodified', worktree: 'modified' });
    await repo.discard([nfc]);
    expect(await repo.status()).toEqual([]);
    expect(readFileSync(nodePath.join(dir, ...nfd.split('/')), 'utf8')).toBe('v1\n');
    expect((await collect(repo.log({ paths: [nfc], follow: true }))).map((c) => c.pathAtCommit)).toEqual([nfc]);
    expect((await repo.blame!('HEAD', nfc))[0]).toMatchObject({ startLine: 1, lineCount: 1 });
    writeFiles(dir, { [nfd]: 'scratch\n' });
    await repo.restore!([nfc], { source: 'HEAD' });
    expect(readFileSync(nodePath.join(dir, ...nfd.split('/')), 'utf8')).toBe('v1\n');
    writeFiles(dir, { [nfd]: 'v3\n' });
    await repo.commit({ message: 'only this page', only: [nfc] });
    expect(git(dir, ['-c', 'core.quotePath=false', 'show', '--format=', '--name-only', 'HEAD'])).toBe(nfd);
  });

  it('finds mixed spellings (NFD folder, NFC file) and folder prefixes', async () => {
    const folder = 'docs/Grü̈̈n'.normalize('NFD'); // decomposed folder name
    const file = `${folder}/séance.md`; // NFC file name inside it
    const rel = file.normalize('NFC');
    const dir = initRepo({ [file]: 'one\n' });
    const { repo } = await open(dir);
    expect((await collect(repo.listTree('HEAD', folder.normalize('NFC')))).map((e) => e.path)).toEqual([rel]);
    expect((await collect(repo.indexEntries(folder.normalize('NFC')))).map((e) => e.path)).toEqual([rel]);
    writeFiles(dir, { [file]: 'two\n' });
    await repo.stage([rel]);
    expect(await repo.status()).toEqual([expect.objectContaining({ path: rel, index: 'modified' })]);
    expect(dec((await repo.readBlob('HEAD', rel)).bytes)).toBe('one\n');
    await repo.commit({ message: 'mixed', only: [rel] });
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('mixed');
  });
});

describe('porcelain v2 against real git', () => {
  it('reports AA, UU, DU, UD conflicts and their stages', async () => {
    const dir = initRepo({ 'both-mod.md': 'base\n', 'del-us.md': 'base\n', 'del-them.md': 'base\n', 'keep.md': 'k\n' });
    git(dir, ['checkout', '-q', '-b', 'theirs']);
    writeFiles(dir, { 'both-mod.md': 'theirs\n', 'both-add.md': 'theirs add\n', 'del-us.md': 'theirs edit\n' });
    rmSync(nodePath.join(dir, 'del-them.md'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'theirs']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'both-mod.md': 'ours\n', 'both-add.md': 'ours add\n', 'del-them.md': 'ours edit\n' });
    rmSync(nodePath.join(dir, 'del-us.md'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'ours']);
    expect(gitTry(dir, ['merge', 'theirs']).status).not.toBe(0);
    const { repo } = await open(dir);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e]));
    expect(st['both-mod.md']).toMatchObject({ kind: 'unmerged', conflict: 'both-modified' });
    expect(st['both-add.md']).toMatchObject({ kind: 'unmerged', conflict: 'both-added' });
    expect(st['del-us.md']).toMatchObject({ kind: 'unmerged', conflict: 'deleted-by-us' });
    expect(st['del-them.md']).toMatchObject({ kind: 'unmerged', conflict: 'deleted-by-them' });
    const cs = Object.fromEntries((await repo.conflicts()).map((c) => [c.path, c]));
    expect(Object.keys(cs).sort()).toEqual(['both-add.md', 'both-mod.md', 'del-them.md', 'del-us.md']);
    expect(cs['both-add.md']).toMatchObject({ kind: 'both-added', oursLabel: 'main', theirsLabel: 'theirs' });
    expect(cs['both-add.md']!.base).toBeUndefined();
    expect(cs['del-us.md']!.ours).toBeUndefined();
    expect(cs['del-them.md']!.theirs).toBeUndefined();
    // the working-tree diff lists every conflicted file once
    const d = await repo.diffTrees(INDEX_REV, WORKTREE_REV);
    const paths = d.map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    // resolving keeps the right content
    await repo.resolve('both-mod.md', { take: 'theirs' });
    await repo.resolve('del-them.md', { take: 'ours' });
    await repo.resolve('del-us.md', { take: 'ours' });
    await repo.resolve('both-add.md', { content: new TextEncoder().encode('merged add\n') });
    expect(read(dir, 'both-mod.md')).toBe('theirs\n');
    expect(read(dir, 'del-them.md')).toBe('ours edit\n');
    expect(existsSync(nodePath.join(dir, 'del-us.md'))).toBe(false);
    expect(await repo.conflicts()).toEqual([]);
    const r = await repo.continueOperation();
    expect(r?.oid).toBe(git(dir, ['rev-parse', 'HEAD']));
  });

  it('parses staged renames with spaces, submodules and type changes', async () => {
    const sub = initRepo({ 's.md': 's\n' });
    const dir = initRepo({ 'old name with  spaces.md': 'one\ntwo\nthree\nfour\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.replace(/\\/g, '/'), 'vendor/sub']);
    git(dir, ['commit', '-qm', 'add submodule']);
    git(dir, ['mv', 'old name with  spaces.md', 'new  name - x.md']);
    writeFiles(nodePath.join(dir, 'vendor', 'sub'), { 's.md': 'changed in submodule\n' });
    const { repo } = await open(dir);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e]));
    expect(st['new  name - x.md']).toMatchObject({ index: 'renamed', origPath: 'old name with  spaces.md', score: 100 });
    expect(st['vendor/sub']).toMatchObject({ kind: 'tracked', submodule: true, worktree: 'modified' });
    expect(st['vendor/sub']?.submoduleChanges).toEqual({ commit: false, modified: true, untracked: false });
    // A commit inside the submodule: status names the commit it has checked out now (git status does not).
    const subDir = nodePath.join(dir, 'vendor', 'sub');
    git(subDir, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'in submodule']);
    const moved = (await repo.status({ pathspec: ['vendor/sub'] }))[0];
    expect(moved?.submoduleChanges).toEqual({ commit: true, modified: false, untracked: false, worktreeOid: git(subDir, ['rev-parse', 'HEAD']) });
  });
});

describe('log parsing with hostile messages (FR-GIT-08)', () => {
  it('keeps multi-line bodies, record separators and leading dashes in messages intact', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const messages = [
      'subject one\n\nbody line 1\n\nbody line 3\n',
      'record \x1e separator\n\nbody with \x1e and \x1f bytes\n\x1e' + 'f'.repeat(40) + '\n',
      '--all\n\n-n 1\n',
      'multi\nline\nsubject\n\nbody\n',
    ];
    messages.forEach((m, i) => {
      writeFiles(dir, { 'a.md': `v${i}\n` });
      git(dir, ['commit', '-q', '-a', '--cleanup=verbatim', '-F', '-'], { input: m });
    });
    const { repo } = await open(dir);
    const log: CommitInfo[] = await collect(repo.log({ nameStatus: true }));
    expect(log).toHaveLength(5);
    expect(log.map((c) => c.oid)).toEqual(git(dir, ['rev-list', 'HEAD']).split('\n'));
    expect(log[0]!.subject).toBe('multi line subject');
    expect(log[0]!.body).toBe('body');
    expect(log[1]!.subject).toBe('--all');
    expect(log[2]!.subject).toBe('record \x1e separator');
    expect(log[2]!.body).toBe('body with \x1e and \x1f bytes\n\x1e' + 'f'.repeat(40));
    expect(log[2]!.changes).toEqual([{ status: 'M', path: 'a.md' }]);
    expect(log[3]!.body).toBe('body line 1\n\nbody line 3');
    const page = await repo.logPage!({ limit: 2 });
    expect(page.items.map((c) => c.oid)).toEqual(log.slice(0, 2).map((c) => c.oid));
  });
});

describe('operations started outside GitEdit (FR-GIT-14)', () => {
  it('detects a bisect, blocks switching branches and resets it on abort', async () => {
    const dir = initRepo({ 'a.md': '0\n' });
    for (let i = 1; i <= 4; i++) {
      writeFiles(dir, { 'a.md': `${i}\n` });
      git(dir, ['commit', '-qam', `c${i}`]);
    }
    git(dir, ['branch', 'other']);
    git(dir, ['bisect', 'start']);
    git(dir, ['bisect', 'bad']);
    git(dir, ['bisect', 'good', 'HEAD~4']);
    const { repo } = await open(dir);
    expect((await repo.operation())?.kind).toBe('bisect');
    expect((await repo.snapshot()).operation?.kind).toBe('bisect');
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.merge('other')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.continueOperation()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect((await repo.snapshot()).head.branch).toBe('main');
  });

  it('detects an interactive rebase stopped at "edit", labels the sides and continues it', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'b.md': 'b1\n' });
    git(dir, ['commit', '-qam', 't1']);
    writeFiles(dir, { 'b.md': 'b2\n' });
    git(dir, ['commit', '-qam', 't2']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'a on main\n' });
    git(dir, ['commit', '-qam', 'm1']);
    git(dir, ['checkout', '-q', 'topic']);
    git(dir, ['rebase', '-q', '-i', 'main'], { env: { GIT_SEQUENCE_EDITOR: 'sed -i -e "1s/^pick/edit/"' } });
    const { repo } = await open(dir);
    const op = await repo.operation();
    expect(op).toMatchObject({ kind: 'rebase', oursLabel: 'main', theirsLabel: 'topic', step: { current: 1, total: 2 }, startedByGitEdit: false });
    for (const blocked of [
      () => repo.checkout('main', { localChanges: 'carry' }),
      () => repo.merge('main'),
      () => repo.stashPush('x'),
      () => repo.pull({ strategy: 'merge' }),
    ]) {
      await expect(blocked()).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    }
    expect(await repo.continueOperation()).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect((await repo.snapshot()).head.branch).toBe('topic');
    expect(git(dir, ['log', '--format=%s', 'main..topic']).split('\n')).toEqual(['t2', 't1']);
  });

  it('labels a merge started in a linked worktree only there', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const wt = nodePath.join(tempDir(), 'wt');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature', wt]);
    writeFiles(wt, { 'a.md': 'feature\n' });
    git(wt, ['commit', '-qam', 'feature']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main']);
    expect(gitTry(wt, ['merge', 'main']).status).not.toBe(0);
    const { repo } = await open(wt);
    const { repo: main } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'merge', oursLabel: 'feature', theirsLabel: 'main' });
    expect(await main.operation()).toBeNull();
    await expect(repo.checkout('main', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.resolve('a.md', { take: 'ours' });
    const r = await repo.continueOperation();
    expect(r?.branch).toBe('feature');
    expect(git(wt, ['rev-parse', 'HEAD^2'])).toBe(git(dir, ['rev-parse', 'main']));
  });
});

describe('stashes by sha (never someone else’s)', () => {
  it('puts back another tool’s stash pushed between listing and dropping, with its message and content', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    let pushed = false;
    const runner = interposingRunner(
      (args) => args.includes('stash') && args.includes('drop'),
      () => {
        if (pushed) return;
        pushed = true;
        writeFiles(dir, { 'b.md': 'other tool\n' });
        git(dir, ['stash', 'push', '-q', '-m', 'someone else', '--', 'b.md']);
      },
    );
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'mine\n' });
    const mine = await repo.stashPush('my work');
    await repo.stashPop(mine!.oid);
    expect(read(dir, 'a.md')).toBe('mine\n');
    const left = await repo.stashes();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ message: 'someone else', branch: 'main' });
    expect(left.some((s) => s.oid === mine!.oid)).toBe(false);
    git(dir, ['checkout', '--', '.']);
    git(dir, ['stash', 'pop', '-q']);
    expect(read(dir, 'b.md')).toBe('other tool\n');
  });
});

describe('checkout with local changes (FR-GIT-04)', () => {
  it('carry refuses conflicting changes without touching them; stash sets them aside and keeps them on conflict', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFiles(dir, { 'a.md': 'other\n' });
    git(dir, ['commit', '-qam', 'other']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'local\n', 'new.md': 'untracked\n' });
    await expect(repo.checkout('other', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    expect(read(dir, 'a.md')).toBe('local\n');
    expect((await repo.snapshot()).head.branch).toBe('main');
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(r.branch).toBe('other');
    expect(read(dir, 'a.md')).toBe('other\n');
    expect(r.stash?.message).toMatch(/^GitEdit: Changes set aside on main before switching to other \[[0-9a-f]+\]$/);
    await expect(repo.stashPop(r.stash!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect((await repo.stashes()).map((s) => s.oid)).toContain(r.stash!.oid);
  });

  it('puts back a page renamed in GitEdit, a new page saved under its old name and the other edits', async () => {
    // Regression: git saves the new page under the old name both as a tracked change (it is in HEAD and has no index
    // entry) and as a new file; the set-aside's reset writes HEAD's page back. The check that no set-aside new file
    // exists again then always refused to put the changes back (DIRTY_WORKTREE), on every return to the branch.
    const dir = initRepo({ 'guide.md': '# Guide\n', 'a.md': 'a\n', 'docs/old.md': 'old\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('guide.md', 'handbook.md');
    await repo.move('docs/old.md', 'docs/new.md');
    writeFiles(dir, { 'guide.md': '# A new guide page\n', 'docs/old.md': 'another new page\n', 'a.md': 'edited\n', 'notes.md': 'notes\n' });
    const paths = ['guide.md', 'handbook.md', 'docs/old.md', 'docs/new.md', 'a.md', 'notes.md'];
    const state = () => [...paths.map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>')), git(dir, ['status', '--porcelain'])];
    const before = state();
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(git(dir, ['status', '--porcelain'])).toBe('');
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashApply(r.stash!.oid);
    expect(state()).toEqual(before);
    await repo.stashDrop(r.stash!.oid);
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it.skipIf(!isWindows)('puts back a renamed page and a new page saved under its old name in another letter case', async () => {
    // Regression: GitEdit names a new page from its title in lower case (faq.md). On a case-insensitive volume git saves
    // it in the entry's working-tree commit under HEAD's spelling (FAQ.md) and as a new file under its own; the two were
    // compared by exact path, so the apply was refused (DIRTY_WORKTREE) on every return to the branch.
    const dir = initRepo({ 'FAQ.md': '# FAQ\n', 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('FAQ.md', 'questions.md');
    writeFiles(dir, { 'faq.md': '# A new FAQ page\n', 'a.md': 'edited\n' });
    const state = () => [
      readdirSync(dir).filter((n) => n !== '.git'),
      ...['faq.md', 'questions.md', 'a.md'].map((p) => read(dir, p)),
      git(dir, ['status', '--porcelain']),
    ];
    const before = state();
    const r = await repo.checkout('other', { localChanges: 'stash' });
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashApply(r.stash!.oid);
    expect(state()).toEqual(before);
  });

  it('still refuses to put back new files over a changed or new file of the same name', async () => {
    const dir = initRepo({ 'guide.md': '# Guide\n', 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('guide.md', 'handbook.md');
    writeFiles(dir, { 'guide.md': '# A new guide page\n', 'notes.md': 'notes\n' });
    const r = await repo.checkout('other', { localChanges: 'stash' });
    await repo.checkout('main', { localChanges: 'fail' });
    writeFiles(dir, { 'guide.md': '# Edited since\n' });
    await expect(repo.stashApply(r.stash!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['guide.md'] } });
    git(dir, ['checkout', '--', 'guide.md']);
    writeFiles(dir, { 'notes.md': 'other notes\n' });
    await expect(repo.stashApply(r.stash!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['notes.md'] } });
    expect([read(dir, 'guide.md'), read(dir, 'notes.md'), git(dir, ['status', '--porcelain'])]).toEqual(['# Guide\n', 'other notes\n', '?? notes.md']);
  });
});

describe('pull and push mapping (FR-GIT-03)', () => {
  function remoteSetup() {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'b.md': 'remote\n' });
    git(other, ['add', '-A']);
    git(other, ['commit', '-qm', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'c.md': 'local\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'local']);
    return { origin, dir, other };
  }

  it('pull --ff-only on diverged branches fails NON_FAST_FORWARD and changes nothing', async () => {
    const { dir } = remoteSetup();
    const { repo } = await open(dir);
    const before = git(dir, ['rev-parse', 'HEAD']);
    await expect(repo.pull({ strategy: 'ff-only' })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(before);
    expect(await repo.operation()).toBeNull();
  });

  it('maps a pre-receive rejection to REMOTE_REJECTED and a failing pre-push hook to HOOK_FAILED', async () => {
    const { origin, dir } = remoteSetup();
    git(dir, ['pull', '-q', '--no-rebase', '--no-edit']);
    writeFileSync(nodePath.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "policy: docs need review"\nexit 1\n', { mode: 0o755 });
    const { repo } = await open(dir);
    const e1 = await repo.push({}).catch((e: unknown) => e);
    expect(e1).toMatchObject({ code: 'REMOTE_REJECTED' });
    expect((e1 as { details: { remoteMessages: string[] } }).details.remoteMessages).toContain('policy: docs need review');
    rmSync(nodePath.join(origin, 'hooks', 'pre-receive'));
    writeFileSync(nodePath.join(dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "lint failed: broken link" >&2\nexit 1\n', { mode: 0o755 });
    const e2 = await repo.push({}).catch((e: unknown) => e);
    expect(e2).toMatchObject({
      code: 'HOOK_FAILED',
      details: expect.objectContaining({ hook: 'pre-push', output: expect.stringContaining('lint failed: broken link') }),
    });
  });
});

describe('cancellation of local writes', () => {
  it('cancels a commit stuck in a slow pre-commit hook and leaves the repository usable', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho started >&2\nsleep 30\n', { mode: 0o755 });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    const ac = new AbortController();
    const lines: string[] = [];
    const p = repo.commit({ message: 'slow', signal: ac.signal, onOutput: (l) => lines.push(l) });
    await waitFor(() => lines.includes('started'), 10_000);
    const t = Date.now();
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - t).toBeLessThan(5000);
    // nothing was committed; our own killed git does not leave a stale index.lock behind
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['initial']);
    expect(existsSync(nodePath.join(dir, '.git', 'index.lock'))).toBe(false);
    rmSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'));
    await expect(repo.commit({ message: 'after cancel' })).resolves.toMatchObject({ branch: 'main' });
  });
});

describe('line endings (.gitattributes eol and autocrlf)', () => {
  it('discards, restores and resolves with git filters applied', async () => {
    const dir = initRepo({ '.gitattributes': '*.md text eol=crlf\n', 'a.md': 'one\ntwo\n' });
    rmSync(nodePath.join(dir, 'a.md'));
    git(dir, ['checkout', '--', 'a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    const { repo } = await open(dir);
    expect(await repo.status()).toEqual([]);
    expect(dec((await repo.readBlob('HEAD', 'a.md')).bytes)).toBe('one\ntwo\n');
    expect(dec((await repo.readBlob('HEAD', 'a.md', { filters: true } as never)).bytes)).toBe('one\r\ntwo\r\n');
    writeFiles(dir, { 'a.md': 'changed\r\n' });
    await repo.discard(['a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    // moves recorded on disk keep a 100 % rename although the working tree has CRLF
    rmSync(nodePath.join(dir, 'a.md'));
    git(dir, ['checkout', '--', 'a.md']);
    mkdirSync(nodePath.join(dir, 'docs'));
    writeFileSync(nodePath.join(dir, 'docs', 'b.md'), readFileSync(nodePath.join(dir, 'a.md')));
    rmSync(nodePath.join(dir, 'a.md'));
    await repo.recordMoves([{ from: 'a.md', to: 'docs/b.md' }]);
    expect(await repo.status()).toEqual([expect.objectContaining({ path: 'docs/b.md', index: 'renamed', worktree: 'unmodified', score: 100 })]);
  });
});

describe('signing failures (FR-GIT-02)', () => {
  it('maps a failing gpg program and a failing ssh signer to SIGNING_FAILED', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const fake = nodePath.join(tempDir(), 'fake-signer.sh');
    writeFileSync(fake, '#!/bin/sh\necho "fake signer: no pinentry available" >&2\nexit 2\n', { mode: 0o755 });
    const fakePath = fake.replace(/\\/g, '/');
    git(dir, ['config', 'gpg.program', fakePath]);
    git(dir, ['config', 'user.signingkey', 'ABCDEF']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    await expect(repo.commit({ message: 'gpg', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', 'commit.gpgsign', 'true']);
    await expect(repo.commit({ message: 'gpg via config', sign: 'config' })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', 'gpg.format', 'ssh']);
    git(dir, ['config', 'gpg.ssh.program', fakePath]);
    git(dir, ['config', 'user.signingkey', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOJ2 test']);
    await expect(repo.commit({ message: 'ssh', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', '--unset', 'user.signingkey']);
    await expect(repo.commit({ message: 'ssh without key', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['initial']);
  });
});

describe('argument injection through names', () => {
  it('handles branch names with quotes and Unicode, rejects option-like and malformed ones', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    for (const name of [...(isWindows ? [] : ['docs/"quoted"']), "it's", 'käse/über', 'a+b=c,d']) {
      await repo.createBranch(name);
      expect((await repo.checkout(name, { localChanges: 'fail' })).branch).toBe(name);
      expect((await repo.snapshot()).head.branch).toBe(name);
    }
    await repo.checkout('main', { localChanges: 'fail' });
    // a branch "plain" blocks "plain/sub" (folder/file clash in refs/)
    await repo.createBranch('plain');
    await expect(repo.createBranch('plain/sub')).rejects.toMatchObject({ code: 'INVALID_REF', details: expect.objectContaining({ conflictsWith: 'plain' }) });
    for (const name of ['-D', '--force', 'a b', 'a\nb', 'a..b', 'x.lock', '@', 'HEAD', 'a\\b', '']) {
      await expect(repo.createBranch(name)).rejects.toMatchObject({ code: 'INVALID_REF' });
    }
    await expect(repo.createBranch('ok', '--orphan')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.deleteBranch('--all')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.merge('--abort')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.push({ branch: '--mirror' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.fetch({ remote: '--upload-pack=touch pwned' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(repo.mergeTree('HEAD', '--output=x')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.countCommits('HEAD', '--all')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.blame!('--reverse', 'a.md')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.restore!(['a.md'], { source: '--staged' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    expect(existsSync(nodePath.join(dir, 'pwned'))).toBe(false);
    // paths that look like options, contain quotes, spaces or brackets reach git literally
    const quoted = isWindows ? "q 'x' (y) $HOME `id`.md" : 'q "x" \'y\' $HOME `id`.md'; // Windows file names cannot contain `"`
    writeFiles(dir, { '-n.md': 'x\n', [quoted]: 'q\n', '[abc].md': 'b\n', 'a.md': 'changed\n' });
    await repo.stage(['-n.md', quoted, '[abc].md']);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e.index]));
    expect(st).toEqual({ '-n.md': 'added', [quoted]: 'added', '[abc].md': 'added', 'a.md': 'unmodified' });
    await repo.commit({ message: 'odd names' });
    expect(dec((await repo.readBlob('HEAD', quoted)).bytes)).toBe('q\n');
    expect(dec((await repo.readBlob('HEAD', '-n.md')).bytes)).toBe('x\n');
    expect((await repo.blame!('HEAD', '-n.md'))[0]).toMatchObject({ startLine: 1, lineCount: 1 });
  });
});

describe('branch names the file system cannot store', () => {
  it.runIf(isWindows)('fails fast with INVALID_REF instead of retrying a "lock" (Windows: `"` in a loose ref)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    const t = Date.now();
    await expect(repo.createBranch('docs/"quoted"')).rejects.toMatchObject({ code: 'INVALID_REF', message: expect.stringContaining('file system') });
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('moves never overwrite', () => {
  it('refuses to move an untracked file onto an existing file', async () => {
    const dir = initRepo({ 'kept.md': 'tracked, must survive\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'draft.md': 'untracked draft\n', 'other.md': 'untracked other\n' });
    await expect(repo.move('draft.md', 'kept.md')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(repo.move('draft.md', 'other.md')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(read(dir, 'kept.md')).toBe('tracked, must survive\n');
    expect(read(dir, 'other.md')).toBe('untracked other\n');
    expect(read(dir, 'draft.md')).toBe('untracked draft\n');
    // tracked sources: git mv refuses as well
    await expect(repo.move('kept.md', 'other.md')).rejects.toBeTruthy();
    expect(read(dir, 'other.md')).toBe('untracked other\n');
  });
});

describe('Windows host paths', () => {
  it.runIf(isWindows)('discovers with backslashes, trailing separators and any drive-letter case; maps watcher paths', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { engine } = makeEngine();
    const back = dir.replace(/\//g, '\\');
    const lowerDrive = back[0]!.toLowerCase() + back.slice(1);
    for (const p of [back, `${back}\\`, lowerDrive, dir.replace(/\\/g, '/')]) {
      const loc = await engine.discover(p);
      expect(loc && nodePath.resolve(loc.root).toLowerCase()).toBe(nodePath.resolve(dir).toLowerCase());
    }
    const { repo } = await open(lowerDrive);
    const changes: unknown[] = [];
    repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    writeFiles(dir, { 'a.md': 'b\n' });
    git(dir, ['commit', '-qam', 'external']);
    const upper = nodePath.join(dir, '.git', 'refs', 'heads', 'main');
    repo.ingestGitDirEvents!([{ type: 'update', path: upper[0]!.toUpperCase() + upper.slice(1) }]);
    await waitFor(() => changes.length === 1);
  });
});

describe('many paths at once (Windows command lines are limited to 32,767 characters)', () => {
  it('discards, records moves and filters status and diffs for 1,500 new pages', async () => {
    const dir = initRepo({ 'README.md': 'r\n' });
    const names = Array.from({ length: 1500 }, (_, i) => `docs/a-rather-long-folder-name/new-page-number-${String(i).padStart(4, '0')}.md`);
    writeFiles(dir, Object.fromEntries(names.map((n) => [n, `${n}\n`])));
    const { repo } = await open(dir);
    expect((await repo.status({ pathspec: names })).length).toBe(1500);
    expect((await repo.diffTrees('HEAD', WORKTREE_REV, { pathspec: names })).length).toBe(1500);
    await repo.discard(names);
    expect(await repo.status()).toEqual([]);
    writeFiles(dir, Object.fromEntries(names.map((n) => [n, `${n}\n`])));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'pages']);
    const moves = names.map((from) => ({ from, to: from.replace('a-rather-long-folder-name', 'renamed-folder') }));
    mkdirSync(nodePath.join(dir, 'docs', 'renamed-folder'));
    for (const m of moves) writeFileSync(nodePath.join(dir, ...m.to.split('/')), readFileSync(nodePath.join(dir, ...m.from.split('/'))));
    rmSync(nodePath.join(dir, 'docs', 'a-rather-long-folder-name'), { recursive: true });
    await repo.recordMoves(moves);
    const st = await repo.status();
    expect(st.length).toBe(1500);
    expect(st.every((e) => e.index === 'renamed' && e.worktree === 'unmodified')).toBe(true);
    await repo.commit({ message: 'move', only: moves.flatMap((m) => [m.from, m.to]) });
    expect(await repo.status()).toEqual([]);
  });
});

describe('the long-lived cat-file child', () => {
  it('recovers when the child dies and keeps answers in order under concurrent reads', async () => {
    const dir = initRepo(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}.md`, `page ${i}\n`.repeat(i + 1)])));
    const handles: { kill(): void; args: readonly string[] }[] = [];
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) => inner.run(c, a, o),
      spawn: (c, a, o) => {
        const h = inner.spawn(c, a, o);
        handles.push({ kill: () => h.kill(), args: a });
        return h;
      },
    };
    const { repo } = await open(dir, { runner });
    const expected = (i: number) => `page ${i}\n`.repeat(i + 1);
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => repo.readBlob('HEAD', `p${i}.md`)));
    expect(all.map((b) => dec(b.bytes))).toEqual(Array.from({ length: 30 }, (_, i) => expected(i)));
    const cat = handles.filter((h) => h.args.includes('cat-file'));
    expect(cat).toHaveLength(1);
    cat[0]!.kill();
    await new Promise((r) => setTimeout(r, 500));
    expect(dec((await repo.readBlob('HEAD', 'p7.md')).bytes)).toBe(expected(7));
    const oids = all.map((b) => b.oid);
    const [batch, single] = await Promise.all([collect(repo.readBlobs(oids)), repo.readBlob('HEAD', 'p3.md')]);
    expect(batch.map(([o]) => o)).toEqual(oids);
    expect(dec(single.bytes)).toBe(expected(3));
  });
});

describe('pull --rebase conflicts', () => {
  it('reports the rebase with branch labels (ours = upstream, theirs = the local branch)', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const { repo } = await open(dir);
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ strategy: 'rebase', outcome: 'conflicts' });
    expect(r.conflicts).toEqual([expect.objectContaining({ path: 'a.md', kind: 'both-modified', oursLabel: 'origin/main', theirsLabel: 'main' })]);
    // GitEdit's own pull left it behind (FR-GIT-14): not "started outside GitEdit.md".
    expect(await repo.operation()).toMatchObject({ kind: 'rebase', oursLabel: 'origin/main', theirsLabel: 'main', startedByGitEdit: true });
    await repo.abortOperation();
    expect(read(dir, 'a.md')).toBe('local\n');
    expect((await repo.snapshot()).head.branch).toBe('main');
  });

  it('keeps the upstream of the branch being rebased while the pull is stopped, though HEAD is detached (FR-GIT-14)', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const { repo } = await open(dir);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    // The user is still on main (the status bar names it): it is on the remote, one commit ahead and one behind until
    // the pull is finished. Without this, the app took the branch for one that was never published.
    const stopped = await repo.snapshot();
    expect(stopped.head).toMatchObject({ branch: null, detached: true });
    expect(stopped.operation).toMatchObject({ kind: 'rebase', branch: 'main' });
    expect(stopped.upstream).toEqual({ name: 'origin/main', remote: 'origin', ahead: 1, behind: 1, gone: false });
    await repo.abortOperation();
    expect((await repo.snapshot()).upstream).toEqual(stopped.upstream);

    // A rebase started on a detached HEAD is on no branch: nothing to name, no upstream.
    git(dir, ['checkout', '-q', '--detach', 'main']);
    expect(gitTry(dir, ['rebase', 'origin/main']).status).not.toBe(0);
    const detached = await repo.snapshot();
    expect(detached.operation).toMatchObject({ kind: 'rebase' });
    expect(detached.operation?.branch).toBeUndefined();
    expect(detached.upstream).toBeNull();
    await repo.abortOperation();
  });

  it('names the commit being replayed (REBASE_HEAD) and continues the rebase once it is resolved', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const local = git(dir, ['rev-parse', 'HEAD']).trim();
    const { repo } = await open(dir);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    expect(await repo.operation()).toMatchObject({
      kind: 'rebase',
      incoming: local,
      step: { current: 1, total: 1 },
      message: expect.stringMatching(/^local\n/),
    });
    await repo.resolve('a.md', { content: new TextEncoder().encode('both\n') });
    const done = await repo.continueOperation();
    expect(done).toMatchObject({ branch: 'main' });
    expect(await repo.operation()).toBeNull();
    expect(read(dir, 'a.md')).toBe('both\n');
    expect(git(dir, ['log', '--format=%s', '-2']).trim().split(/\r?\n/)).toEqual(['local', 'remote']);
  });

  /** A pull --rebase stopped at a conflict in a.md (c.md is tracked and untouched). */
  async function rebaseStopped(o: Parameters<typeof openRepo>[1] = {}) {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n', 'c.md': 'c\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const { repo } = await open(dir, o);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    await repo.resolve('a.md', { content: new TextEncoder().encode('both\n') });
    return { dir, repo };
  }

  it('refuses to continue while a tracked file has unstaged changes, names it and stays at the commit that stopped', async () => {
    const { dir, repo } = await rebaseStopped();
    const stopped = await repo.operation();
    // HEAD is detached while it is stopped; the branch being rebased is still named.
    expect(stopped).toMatchObject({ kind: 'rebase', branch: 'main' });
    // Edited while the rebase was stopped: git would not go on ("You must edit all merge conflicts ...").
    writeFiles(dir, { 'c.md': 'edited meanwhile\n' });
    const refused = await repo.continueOperation().catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['c.md'] }, message: expect.stringContaining('c.md') });
    // GitEdit's own pull leaves this rebase too, and the user knows it as a pull: the message names neither.
    expect((refused as Error).message).not.toMatch(/rebase/i);
    expect(await repo.operation()).toMatchObject({ kind: 'rebase', incoming: stopped?.incoming, step: stopped?.step });
    expect(read(dir, 'c.md')).toBe('edited meanwhile\n');
    // Staged, the edit goes into the commit being replayed.
    git(dir, ['add', 'c.md']);
    expect(await repo.continueOperation()).toMatchObject({ branch: 'main' });
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['show', '--format=%s', '--name-only', 'HEAD']).trim().split(/\r?\n/)).toEqual(['local', '', 'a.md', 'c.md']);
  });

  it('goes on past a submodule whose checkout the pull left behind, and keeps the teammate’s submodule commit', async () => {
    // git ignores submodules when it checks for unstaged changes before `rebase --continue`; so does GitEdit.
    const sub = initRepo({ 's.md': 's1\n' });
    const s1 = git(sub, ['rev-parse', 'HEAD']);
    writeFiles(sub, { 's.md': 's2\n' });
    git(sub, ['commit', '-qam', 's2']);
    const s2 = git(sub, ['rev-parse', 'HEAD']);
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['submodule', 'add', '-q', sub.replace(/\\/g, '/'), 'theme']);
    git(nodePath.join(dir, 'theme'), ['checkout', '-q', s1]);
    git(dir, ['add', 'theme']);
    git(dir, ['commit', '-qm', 'add theme']);
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    // A teammate changes the page and moves the submodule to s2.
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['update-index', '--cacheinfo', `160000,${s2},theme`]);
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const { repo } = await open(dir);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    // The stopped rebase recorded s2 while the submodule checkout stays at s1.
    expect((await repo.status()).find((e) => e.path === 'theme')).toMatchObject({ submodule: true, worktree: 'modified' });
    await repo.resolve('a.md', { content: new TextEncoder().encode('both\n') });
    expect(await repo.continueOperation()).toMatchObject({ branch: 'main' });
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['rev-parse', 'HEAD:theme'])).toBe(s2);
    expect(git(dir, ['show', '--format=%s', '--name-only', 'HEAD']).trim().split(/\r?\n/)).toEqual(['local', '', 'a.md']);
  });

  it('reports a continue git refused without moving as a failure, not as a stop at the next commit', async () => {
    // git refuses `rebase --continue` (here: an argument it does not know) and leaves the rebase where it was.
    const inner = createTestRunner();
    const refuse = (args: readonly string[]) => (args.includes('rebase') ? args.map((a) => (a === '--continue' ? '--no-such-option' : a)) : args);
    const runner: ProcessRunner = { ...inner, run: (c, args, o) => inner.run(c, refuse(args), o), spawn: (c, args, o) => inner.spawn(c, refuse(args), o) };
    const { repo } = await rebaseStopped({ runner });
    const stopped = await repo.operation();
    await expect(repo.continueOperation()).rejects.toMatchObject({ code: 'GIT_FAILED' });
    expect(await repo.operation()).toMatchObject({ kind: 'rebase', incoming: stopped?.incoming, step: stopped?.step });
    await repo.abortOperation();
  });

  it('marks a merge stopped by its own pull as GitEdit’s, and forgets the mark once the merge ended in another tool', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    git(dir, ['branch', 'feature', 'HEAD~1']);
    git(dir, ['checkout', '-q', 'feature']);
    writeFiles(dir, { 'a.md': 'feature\n' });
    git(dir, ['commit', '-qam', 'feature']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    expect(await repo.pull({ strategy: 'merge' })).toMatchObject({ strategy: 'merge', outcome: 'conflicts' });
    // Through snapshots only, as the app reads the operation (the watcher and the merge service).
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', startedByGitEdit: true });
    // Aborted in a terminal, then a merge started there: that one is not GitEdit's, and its labels are its own.
    git(dir, ['merge', '--abort']);
    expect((await repo.snapshot()).operation).toBeNull();
    gitTry(dir, ['merge', 'feature']);
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', theirsLabel: 'feature', startedByGitEdit: false });
    await repo.abortOperation();
  });

  it('forgets the mark of its own pull’s rebase once it ended in another tool (snapshots only)', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    const { repo } = await open(dir);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'rebase', startedByGitEdit: true });
    git(dir, ['rebase', '--abort']);
    expect((await repo.snapshot()).operation).toBeNull();
    gitTry(dir, ['rebase', 'origin/main']);
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'rebase', startedByGitEdit: false });
    await repo.abortOperation();
  });

  it('forgets the mark of its own merge once it was aborted in another tool (snapshots only)', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    for (const b of ['one', 'two']) {
      git(dir, ['checkout', '-q', '-b', b, 'main']);
      writeFiles(dir, { 'a.md': `${b}\n` });
      git(dir, ['commit', '-qam', b]);
    }
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main']);
    const { repo } = await open(dir);
    expect(await repo.merge('one')).toMatchObject({ outcome: 'conflicts' });
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', theirsLabel: 'one', startedByGitEdit: true });
    git(dir, ['merge', '--abort']);
    expect((await repo.snapshot()).operation).toBeNull();
    gitTry(dir, ['merge', 'two']);
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', theirsLabel: 'two', startedByGitEdit: false });
    await repo.abortOperation();
  });

  it('does not take a merge another tool started in place of its own for its own when no snapshot saw the first one end', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    for (const b of ['one', 'two']) {
      git(dir, ['checkout', '-q', '-b', b, 'main']);
      writeFiles(dir, { 'a.md': `${b}\n` });
      git(dir, ['commit', '-qam', b]);
    }
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main']);
    const { repo } = await open(dir);
    expect(await repo.merge('one')).toMatchObject({ outcome: 'conflicts' });
    // Aborted and replaced in a terminal within one watcher batch: no snapshot in between.
    git(dir, ['merge', '--abort']);
    gitTry(dir, ['merge', 'two']);
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', theirsLabel: 'two', startedByGitEdit: false });
    await repo.abortOperation();
  });

  it('forgets the mark of its own pull’s merge that another tool replaced while the repository was closed (FR-GIT-14)', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'local\n' });
    git(dir, ['commit', '-qam', 'local']);
    git(dir, ['branch', 'feature', 'HEAD~1']);
    git(dir, ['checkout', '-q', 'feature']);
    writeFiles(dir, { 'a.md': 'feature\n' });
    git(dir, ['commit', '-qam', 'feature']);
    git(dir, ['checkout', '-q', 'main']);
    // The host keeps the markers of every repository for as long as it runs (shared by its engines).
    const markers = new Map<string, OperationMarker>();
    const first = await open(dir, { markers });
    expect(await first.repo.pull({ strategy: 'merge' })).toMatchObject({ outcome: 'conflicts' });
    expect((await first.repo.snapshot()).operation).toMatchObject({ kind: 'merge', startedByGitEdit: true });
    // The repository is closed (the app keeps running), and a terminal aborts the merge and merges "feature" instead.
    first.repo.dispose();
    git(dir, ['merge', '--abort']);
    gitTry(dir, ['merge', 'feature']);
    // Opened again: that merge is not GitEdit's, and its labels are its own.
    const { repo } = await open(dir, { markers });
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'merge', theirsLabel: 'feature', startedByGitEdit: false });
    expect(markers.size).toBe(0);
    await repo.abortOperation();
  });

  it('keeps the mark of its own pull’s rebase from commit to commit, and forgets it once another tool replaced the rebase while the repository was closed', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    // Two commits of the user's, both conflicting with the teammate's, and a branch "topic" that conflicts with them too.
    for (const t of ['local', 'local again']) {
      writeFiles(dir, { 'a.md': `${t}\n` });
      git(dir, ['commit', '-qam', t]);
    }
    git(dir, ['checkout', '-q', '-b', 'topic', 'HEAD~2']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-qam', 'topic']);
    git(dir, ['checkout', '-q', 'main']);
    const markers = new Map<string, OperationMarker>();
    const first = await open(dir, { markers });
    expect(await first.repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    first.repo.dispose();
    // Opened again (same host): the same rebase is GitEdit's, also at its next commit.
    const second = await open(dir, { markers });
    expect((await second.repo.snapshot()).operation).toMatchObject({ kind: 'rebase', step: { current: 1, total: 2 }, startedByGitEdit: true });
    await second.repo.resolve('a.md', { content: new TextEncoder().encode('both\n') });
    expect(await second.repo.continueOperation()).toBeNull();
    expect((await second.repo.snapshot()).operation).toMatchObject({ kind: 'rebase', step: { current: 2, total: 2 }, startedByGitEdit: true });
    second.repo.dispose();
    // Closed again; a terminal aborts it and rebases onto "topic" instead (it stops at a conflict too).
    git(dir, ['rebase', '--abort']);
    gitTry(dir, ['rebase', 'topic']);
    const { repo } = await open(dir, { markers });
    expect((await repo.snapshot()).operation).toMatchObject({ kind: 'rebase', oursLabel: 'topic', theirsLabel: 'main', startedByGitEdit: false });
    expect(markers.size).toBe(0);
    await repo.abortOperation();
  });
});

describe('a clone of an empty repository (unborn branch with an upstream)', () => {
  it('sees the upstream once it has commits, and Pull brings in the first commit', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = tempDir();
    gitTry(dir, ['clone', '-q', origin, '.']);
    const { repo } = await open(dir);
    // Nothing on the remote yet: the configured upstream is not there.
    expect((await repo.snapshot()).upstream).toMatchObject({ name: 'origin/main', gone: true });
    const other = tempDir();
    gitTry(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'first.md': '# First\n' });
    git(other, ['add', 'first.md']);
    git(other, ['commit', '-qm', 'first page']);
    git(other, ['push', '-q', 'origin', 'main']);
    await repo.fetch();
    const snap = await repo.snapshot();
    expect(snap.head).toMatchObject({ branch: 'main', oid: null });
    expect(snap.upstream).toEqual({ name: 'origin/main', remote: 'origin', ahead: 0, behind: 1, gone: false });
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'fast-forward' });
    expect(read(dir, 'first.md')).toBe('# First\n');
    expect((await repo.snapshot()).upstream).toMatchObject({ name: 'origin/main', ahead: 0, behind: 0, gone: false });
  });
});

describe('pull --rebase with uncommitted changes', () => {
  it('rebases and keeps the uncommitted edit (autostash), and is up to date when nothing came in', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'base\n', 'b.md': 'b\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'b.md': 'my edit\n' });
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ strategy: 'rebase', outcome: 'up-to-date' });
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'remote\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'c.md': 'local\n' });
    git(dir, ['add', 'c.md']);
    git(dir, ['commit', '-qm', 'local']);
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ strategy: 'rebase', outcome: 'rebased' });
    expect(read(dir, 'a.md')).toBe('remote\n');
    expect(read(dir, 'b.md')).toBe('my edit\n');
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it('reports the edit that overlaps an incoming change (autostash conflicts), not a clean pull', async () => {
    // git exits 0 when putting the set-aside edit back conflicts ("Applying autostash resulted in conflicts").
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ strategy: 'rebase', outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'a.md' })] });
    // The edit is kept: in the page between the markers, and in the stash entry git left.
    expect(read(dir, 'a.md')).toMatch(/^<<<<<<< [^\n]*\n[\s\S]*mine[\s\S]*>>>>>>> /m);
    expect(r.autostash?.oid).toBe(git(dir, ['rev-parse', 'refs/stash']));
    expect(r.autostash?.message).toBe('autostash');
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('remote');
  });

  it('names the entry git kept the overlapping edit in, not one another tool stashed right after the pull (FR-GIT-03)', async () => {
    // Regression: the first new entry in the stash list was taken for git's, so another tool's entry stored between
    // the pull and that look was reported as the pull's (the app drops the pull's once the overlap is sorted out).
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    // Another tool's stash commit, stored into the list while the pull ends.
    writeFiles(dir, { 'b.md': 'theirs to keep\n' });
    const foreign = git(dir, ['stash', 'create', 'another tool']);
    git(dir, ['checkout', '-q', '--', 'b.md']);
    let pulled = false;
    const runner = interposingRunner(
      (args) => {
        if (args.includes('pull')) pulled = true;
        return pulled && args.includes('stash') && args.includes('list');
      },
      () => {
        if (!pulled) return;
        pulled = false;
        git(dir, ['stash', 'store', '-q', '-m', 'another tool', foreign]);
      },
    );
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r.outcome).toBe('autostash-conflicts');
    const list = (await repo.stashes()).map((s) => [s.oid === foreign, s.message]);
    expect(list).toEqual([
      [true, 'another tool'],
      [false, 'autostash'],
    ]);
    expect(r.autostash).toEqual({ oid: git(dir, ['rev-parse', 'refs/stash@{1}']), message: 'autostash' });
  });

  it('gives the labels git starts the marker lines of an overlap with, also when the page was moved on one side (FR-GIT-03)', async () => {
    // git adds `:<path>` to each label when the paths of base, ours and theirs differ; the app takes those lines as git's.
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    git(other, ['mv', 'a.md', 'b.md']);
    writeFiles(other, { 'b.md': 'one\ntheirs\nthree\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r.outcome).toBe('autostash-conflicts');
    const [c] = await repo.conflicts();
    expect(c?.markerLabels).toEqual({ ours: 'Updated upstream', theirs: 'Stashed changes' });
    const markerLines = read(dir, 'b.md')
      .split('\n')
      .filter((l) => /^(<{7}|>{7}) /.test(l));
    expect(markerLines).toEqual([`<<<<<<< ${c!.markerLabels!.ours}:b.md`, `>>>>>>> ${c!.markerLabels!.theirs}:a.md`]);
  });

  it('gives git’s stash labels only to the conflicts its own stash apply left, not to one another tool left (FR-GIT-03, FR-GIT-04)', async () => {
    // Regression: every conflict with no operation in progress got the stash labels, so the markers of a squash merge
    // made in a terminal (`<<<<<<< HEAD`) were taken for the page's own text and committed.
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n' });
    const { repo } = await open(dir);
    git(dir, ['checkout', '-q', '-b', 'feature']);
    writeFiles(dir, { 'a.md': 'one\nfeature\nthree\n' });
    git(dir, ['commit', '-qam', 'feature']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'one\nmain\nthree\n' });
    git(dir, ['commit', '-qam', 'main']);
    expect(gitTry(dir, ['merge', '--squash', 'feature']).status).not.toBe(0);
    expect(await repo.operation()).toBeNull();
    expect(read(dir, 'a.md')).toMatch(/^<<<<<<< HEAD$/m);
    expect((await repo.conflicts()).map((c) => [c.path, c.markerLabels])).toEqual([['a.md', undefined]]);
    git(dir, ['reset', '-q', '--hard']);
    // Its own stash apply: labelled while that conflict is there.
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
    const stash = await repo.stashPush('mine');
    writeFiles(dir, { 'a.md': 'one\ncommitted\nthree\n' });
    git(dir, ['commit', '-qam', 'committed']);
    await expect(repo.stashApply(stash!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect((await repo.conflicts()).map((c) => c.markerLabels)).toEqual([{ ours: 'Updated upstream', theirs: 'Stashed changes' }]);
    // Sorted out, then another squash merge in a terminal conflicts in the same page: not labelled as the stash's.
    git(dir, ['reset', '-q', '--hard']);
    expect(gitTry(dir, ['merge', '--squash', 'feature']).status).not.toBe(0);
    expect((await repo.conflicts()).map((c) => [c.path, c.markerLabels])).toEqual([['a.md', undefined]]);
  });

  it('leaves the other set-aside changes staged or unstaged as they were when one overlaps (autostash conflicts)', async () => {
    // git skips the unstage step of `stash apply` when it conflicts: the changes that went back cleanly were left staged.
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b\n', 'c.md': 'c\n', 'd.md': 'd\n', 'e.md': 'e\n', 'f.md': 'f\n', 'g.md': 'g\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    // Unstaged edits (b.md), a deletion (e.md), a staged edit (c.md) and a staged deletion (d.md); a.md overlaps.
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n', 'b.md': 'b edited\n', 'c.md': 'c staged\n' });
    git(dir, ['add', 'c.md']);
    git(dir, ['rm', '-q', 'd.md']);
    rmSync(nodePath.join(dir, 'e.md'));
    // Regression: staged and then typed on (f.md), staged and then changed back on disk (g.md). The failed apply staged
    // the files as on disk, so the commit form committed text the user never staged, or lost the staged change.
    writeFiles(dir, { 'f.md': 'f staged\n', 'g.md': 'g staged\n' });
    git(dir, ['add', 'f.md', 'g.md']);
    writeFiles(dir, { 'f.md': 'f staged\nand typed on\n', 'g.md': 'g\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'a.md' })] });
    expect(git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort()).toEqual(
      [' D e.md', ' M b.md', 'D  d.md', 'M  c.md', 'MM f.md', 'MM g.md', 'UU a.md'].sort(),
    );
    expect([read(dir, 'b.md'), git(dir, ['show', ':f.md']), read(dir, 'f.md'), git(dir, ['show', ':g.md']), read(dir, 'g.md')]).toEqual([
      'b edited\n',
      'f staged',
      'f staged\nand typed on\n',
      'g staged',
      'g\n',
    ]);
  });

  it('leaves the set-aside changes staged or unstaged as they were when they go back cleanly (autostash)', async () => {
    // Regression: `stash apply` without --index unstages every change but new files when it goes back cleanly, so any
    // Sync that pulled a colleague's commit unstaged what the user had staged ("Commit 1 file" became "Commit all").
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b\n', 'c.md': 'c\n', 'd.md': 'd\n', 'f.md': 'f\n', 'g.md': 'g\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    // An unstaged edit (b.md), a staged edit (c.md), a staged deletion (d.md), staged and then typed on (f.md), staged
    // and then changed back on disk (g.md), a new page staged and then typed on (n.md).
    writeFiles(dir, { 'b.md': 'b edited\n', 'c.md': 'c staged\n', 'f.md': 'f staged\n', 'g.md': 'g staged\n', 'n.md': 'n staged\n' });
    git(dir, ['add', 'c.md', 'f.md', 'g.md', 'n.md']);
    git(dir, ['rm', '-q', 'd.md']);
    writeFiles(dir, { 'f.md': 'f staged\nand typed on\n', 'g.md': 'g\n', 'n.md': 'n staged\nand typed on\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'fast-forward' });
    expect(read(dir, 'a.md')).toBe('one\ntheirs\nthree\n');
    expect(git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort()).toEqual(
      [' M b.md', 'M  c.md', 'D  d.md', 'MM f.md', 'MM g.md', 'AM n.md'].sort(),
    );
    expect([git(dir, ['show', ':f.md']), git(dir, ['show', ':g.md']), git(dir, ['show', ':n.md'])]).toEqual(['f staged', 'g staged', 'n staged']);
    expect([read(dir, 'f.md'), read(dir, 'g.md'), read(dir, 'n.md')]).toEqual(['f staged\nand typed on\n', 'g\n', 'n staged\nand typed on\n']);
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it('stages only the staged change of a staged page the pull changed too, with or without an overlap elsewhere (autostash)', async () => {
    // Regression: with another page overlapping, the failed apply left such a page staged as on disk, so "Commit 1 file"
    // committed the text typed after staging; when everything went back cleanly, it was unstaged.
    const c = (n: number, line: string) => ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'].map((l, i) => (i === n ? line : l)).join('\n') + '\n';
    for (const overlap of [true, false]) {
      const origin = tempDir();
      git(origin, ['init', '-q', '--bare', '-b', 'main']);
      const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'c.md': c(-1, ''), 'h.md': 'h\n' });
      git(dir, ['remote', 'add', 'origin', origin]);
      git(dir, ['push', '-q', '-u', 'origin', 'main']);
      const { repo } = await open(dir);
      const other = tempDir();
      git(other, ['clone', '-q', origin, '.']);
      writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n', 'c.md': c(7, 'c8 colleague'), 'h.md': 'h colleague\n' });
      git(other, ['commit', '-qam', 'remote']);
      git(other, ['push', '-q']);
      if (overlap) writeFiles(dir, { 'a.md': 'one\nmine\nthree\n' });
      // h.md: staged, then changed back on disk; its staged change does not apply to the colleague's line.
      writeFiles(dir, { 'c.md': c(0, 'c1 staged'), 'h.md': 'h staged\n' });
      git(dir, ['add', 'c.md', 'h.md']);
      writeFiles(dir, { 'c.md': c(0, 'c1 staged').replace('c4\n', 'c4 typed after staging\n'), 'h.md': 'h\n' });
      const r = await repo.pull({ strategy: 'rebase' });
      expect(r.outcome).toBe(overlap ? 'autostash-conflicts' : 'fast-forward');
      expect(git(dir, ['status', '--porcelain', '--', 'c.md', 'h.md'])).toBe('MM c.md');
      expect(git(dir, ['show', ':c.md'])).toBe(c(0, 'c1 staged').replace('c8\n', 'c8 colleague').trim());
      expect(read(dir, 'c.md')).toBe(c(0, 'c1 staged').replace('c4\n', 'c4 typed after staging\n').replace('c8\n', 'c8 colleague\n'));
      expect([git(dir, ['show', ':h.md']), read(dir, 'h.md')]).toEqual(['h colleague', 'h colleague\n']);
    }
  });

  it('leaves a new page staged and then deleted deleted, with or without an overlap elsewhere (autostash)', async () => {
    // Regression: `stash` keeps a file that is only in the index in its working-tree commit, so putting the changes back
    // wrote the page the user had deleted (GitEdit leaves the index alone when it deletes a page) back to disk.
    for (const overlap of [false, true]) {
      const origin = tempDir();
      git(origin, ['init', '-q', '--bare', '-b', 'main']);
      const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'c.md': 'c\n', 'z.md': 'z\n' });
      git(dir, ['remote', 'add', 'origin', origin]);
      git(dir, ['push', '-q', '-u', 'origin', 'main']);
      const { repo } = await open(dir);
      const other = tempDir();
      git(other, ['clone', '-q', origin, '.']);
      writeFiles(other, { 'z.md': 'z colleague\n', 'a.md': 'one\ntheirs\nthree\n' });
      git(other, ['commit', '-qam', 'remote']);
      git(other, ['push', '-q']);
      // Staged, then deleted: a page in the last commit (c.md, 'MD') and a new one (n.md, 'AD'); a new page staged and
      // then written again (m.md) comes back as it was on disk.
      writeFiles(dir, { 'c.md': 'c staged\n', 'n.md': 'new\n', 'm.md': 'm staged\n' });
      git(dir, ['add', 'c.md', 'n.md', 'm.md']);
      rmSync(nodePath.join(dir, 'c.md'));
      rmSync(nodePath.join(dir, 'n.md'));
      writeFiles(dir, { 'm.md': 'm staged\ntyped on\n', ...(overlap ? { 'a.md': 'one\nmine\nthree\n' } : {}) });
      const before = git(dir, ['status', '--porcelain', '--', 'c.md', 'n.md', 'm.md']);
      expect(before.split('\n').sort()).toEqual(['AD n.md', 'AM m.md', 'MD c.md']);
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe(overlap ? 'autostash-conflicts' : 'fast-forward');
      expect(git(dir, ['status', '--porcelain', '--', 'c.md', 'n.md', 'm.md'])).toBe(before);
      expect([existsSync(nodePath.join(dir, 'n.md')), git(dir, ['show', ':n.md']), read(dir, 'z.md')]).toEqual([false, 'new', 'z colleague\n']);
    }
  });

  it('keeps a page moved in GitEdit a staged move when the pull changed the page, with or without an overlap elsewhere (FR-TREE-05)', async () => {
    // Regression: the two halves of the move were put back one by one, so the old page came back into the index with
    // the colleague's change ("Commit" left a copy there) and the moved one was staged without it.
    const page = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
    const colleague = page.replace('l9\n', 'l9 colleague\n');
    // The move as it was, the move with a staged edit, and one whose staged edit the user typed back on disk (its
    // patch does not apply to the colleague's line: staged as on disk, still a move).
    const variants = [
      { staged: page, disk: page, index: colleague, status: 'R ' },
      { staged: page.replace('l1\n', 'l1 staged\n'), disk: page.replace('l1\n', 'l1 staged\n'), index: colleague.replace('l1\n', 'l1 staged\n'), status: 'R ' },
      { staged: page.replace('l9\n', 'l9 staged\n'), disk: page, index: colleague, status: 'R ' },
    ];
    for (const overlap of [false, true])
      for (const v of variants) {
        const origin = tempDir();
        git(origin, ['init', '-q', '--bare', '-b', 'main']);
        const dir = initRepo({ 'a.md': page, 'o.md': 'one\ntwo\nthree\n' });
        git(dir, ['remote', 'add', 'origin', origin]);
        git(dir, ['push', '-q', '-u', 'origin', 'main']);
        const { repo } = await open(dir);
        const other = tempDir();
        git(other, ['clone', '-q', origin, '.']);
        writeFiles(other, { 'a.md': colleague, 'o.md': 'one\ntheirs\nthree\n' });
        git(other, ['commit', '-qam', 'remote']);
        git(other, ['push', '-q']);
        // GitEdit moves the page: renamed on disk, the move recorded in the index.
        git(dir, ['mv', 'a.md', 'b.md']);
        git(dir, ['reset', '-q', '--', 'a.md', 'b.md']);
        await repo.recordMoves([{ from: 'a.md' as RelPath, to: 'b.md' as RelPath }]);
        writeFiles(dir, { 'b.md': v.staged });
        git(dir, ['add', 'b.md']);
        writeFiles(dir, { 'b.md': v.disk, ...(overlap ? { 'o.md': 'one\nmine\nthree\n' } : {}) });
        const r = await repo.pull({ strategy: 'rebase' });
        expect(r.outcome).toBe(overlap ? 'autostash-conflicts' : 'fast-forward');
        const status = git(dir, ['status', '--porcelain', '--', 'a.md', 'b.md']);
        expect({ status, index: git(dir, ['show', ':b.md']), disk: read(dir, 'b.md') }).toEqual({
          status: `${v.status} a.md -> b.md`,
          index: v.index.trimEnd(),
          disk: v.disk.replace('l9\n', 'l9 colleague\n'),
        });
        expect(git(dir, ['ls-files', '--', 'a.md'])).toBe('');
      }
  });

  it('writes the set-aside version of a binary file both sides changed next to it, as "name (mine).ext" (FR-GIT-03)', async () => {
    // git writes no markers into a file it cannot merge as text: it keeps the pulled version, and the user's is only in
    // the stash entry.
    const bytes = (seed: number) =>
      Uint8Array.from({ length: 64 }, (_, i) => (i < 4 ? [0x89, 0x50, 0x4e, 0x47][i]! : i % 7 === 0 ? 0 : (seed * 31 + i) & 0xff));
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'a\n' });
    mkdirSync(nodePath.join(dir, 'img'));
    writeFileSync(nodePath.join(dir, 'img/diagram.png'), bytes(1));
    writeFileSync(nodePath.join(dir, 'img/logo.png'), bytes(1));
    // A name the copy must not take.
    writeFileSync(nodePath.join(dir, 'img/logo (mine).png'), bytes(9));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'images']);
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFileSync(nodePath.join(other, 'img/diagram.png'), bytes(2));
    writeFileSync(nodePath.join(other, 'img/logo.png'), bytes(2));
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFileSync(nodePath.join(dir, 'img/diagram.png'), bytes(3));
    writeFileSync(nodePath.join(dir, 'img/logo.png'), bytes(4));
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r.outcome).toBe('autostash-conflicts');
    expect(r.copies).toEqual([
      { path: 'img/diagram.png', copy: 'img/diagram (mine).png' },
      { path: 'img/logo.png', copy: 'img/logo (mine 2).png' },
    ]);
    expect(new Uint8Array(readFileSync(nodePath.join(dir, 'img/diagram.png')))).toEqual(bytes(2));
    expect(new Uint8Array(readFileSync(nodePath.join(dir, 'img/diagram (mine).png')))).toEqual(bytes(3));
    expect(new Uint8Array(readFileSync(nodePath.join(dir, 'img/logo (mine).png')))).toEqual(bytes(9));
    expect(new Uint8Array(readFileSync(nodePath.join(dir, 'img/logo (mine 2).png')))).toEqual(bytes(4));
  });

  it('writes no copy for a text file it left markers in, or a file one side deleted (FR-GIT-03)', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const { repo } = await open(dir);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
    git(other, ['rm', '-q', 'b.md']);
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n', 'b.md': 'b edited\n' });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r.outcome).toBe('autostash-conflicts');
    expect(r.conflicts?.map((c) => [c.path, c.kind])).toEqual([
      ['a.md', 'both-modified'],
      ['b.md', 'deleted-by-us'],
    ]);
    expect(r.copies).toBeUndefined();
    expect(read(dir, 'b.md')).toBe('b edited\n');
    expect(readdirSync(dir).filter((n) => n.includes('(mine)'))).toEqual([]);
  });
});

describe('a pull that stops at conflicting commits with changes staged (FR-GIT-03, FR-GIT-14, D-36)', () => {
  const porcelain = (dir: string) => git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort();
  /** A local commit that conflicts with the colleague's, a staged page, a page staged and then typed on, an unstaged one. */
  const setup = (colleague: Record<string, string> = {}) => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'one\ntwo\nthree\n', 'b.md': 'b1\nb2\nb3\n', 'c.md': 'c\n', 'f.md': 'f\n', 'u.md': 'u\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n', ...colleague });
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'a.md': 'one\nmine committed\nthree\n' });
    git(dir, ['commit', '-qam', 'local']);
    writeFiles(dir, { 'c.md': 'c staged\n', 'f.md': 'f staged\n' });
    git(dir, ['add', 'c.md', 'f.md']);
    writeFiles(dir, { 'f.md': 'f staged\ntyped after staging\n', 'u.md': 'u unstaged\n' });
    return dir;
  };

  for (const strategy of ['rebase', 'merge'] as const)
    for (const how of ['continue', 'abort'] as const)
      it(`leaves the staging as it was once the ${strategy} it stopped at is ${how === 'continue' ? 'finished' : 'cancelled'}`, async () => {
        // Regression: git puts the set-aside changes back without their staging (`stash apply` without --index) when the
        // stopped rebase or merge ends, so every staged page came back unstaged and a partly staged one lost its staged version.
        const dir = setup();
        const { repo } = await open(dir);
        const before = porcelain(dir);
        expect(before).toEqual([' M u.md', 'M  c.md', 'MM f.md']);
        const head = git(dir, ['rev-parse', 'HEAD']);
        expect(await repo.pull({ strategy })).toMatchObject({ strategy, outcome: 'conflicts' });
        if (how === 'continue') {
          await repo.resolveConflict('a.md' as RelPath, { take: 'theirs' });
          await repo.continueOperation();
        } else await repo.abortOperation();
        expect([await repo.operation(), git(dir, ['rev-parse', 'HEAD']) === head]).toEqual([null, how === 'abort']);
        expect(porcelain(dir)).toEqual(before);
        expect([git(dir, ['show', ':f.md']), read(dir, 'f.md')]).toEqual(['f staged', 'f staged\ntyped after staging\n']);
        expect(git(dir, ['stash', 'list'])).toBe('');
      });

  it('gives the overlap of the set-aside changes git’s stash labels once the rebase is finished', async () => {
    const dir = setup({ 'b.md': 'b1\nb2 colleague\nb3\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'b.md': 'b1\nb2 mine\nb3\n' });
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'conflicts' });
    await repo.resolveConflict('a.md' as RelPath, { take: 'theirs' });
    await repo.continueOperation();
    expect(await repo.operation()).toBeNull();
    expect((await repo.conflicts()).map((c) => [c.path, c.markerLabels])).toEqual([['b.md', { ours: 'Updated upstream', theirs: 'Stashed changes' }]]);
    expect(porcelain(dir)).toEqual([' M u.md', 'M  c.md', 'MM f.md', 'UU b.md']);
    expect(git(dir, ['show', ':f.md'])).toBe('f staged');
  });
});

describe('pull with merges and uncommitted changes (FR-GIT-03, Q-18)', () => {
  /** A clone pushed to a bare remote, and a colleague's commit there. */
  const setup = (files: Record<string, string>, colleague: Record<string, string>) => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo(files);
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, colleague);
    git(other, ['commit', '-qam', 'remote']);
    git(other, ['push', '-q']);
    return dir;
  };
  const porcelain = (dir: string) => git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort();
  const pullRebaseFalse = { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pull.rebase', GIT_CONFIG_VALUE_0: 'false' } };

  it('merges a branch that diverged with a page staged when the user pulls with merges (pull.rebase=false)', async () => {
    // Regression: only rebase pulls set the changes aside, so git refused ("Your local changes to the following files
    // would be overwritten by merge: c.md"), although the merge does not touch c.md.
    const dir = setup({ 'a.md': 'a\n', 'c.md': 'c\n', 'z.md': 'z\n' }, { 'z.md': 'z colleague\n' });
    const { repo } = await open(dir, pullRebaseFalse);
    writeFiles(dir, { 'a.md': 'a mine\n' });
    git(dir, ['commit', '-qam', 'local']);
    writeFiles(dir, { 'c.md': 'c staged\n' });
    git(dir, ['add', 'c.md']);
    writeFiles(dir, { 'c.md': 'c staged\ntyped on\n' });
    expect(await repo.pull({ strategy: 'rebase' })).toMatchObject({ strategy: 'merge', outcome: 'merged' });
    expect(porcelain(dir)).toEqual(['MM c.md']);
    expect([git(dir, ['show', ':c.md']), read(dir, 'c.md'), read(dir, 'z.md')]).toEqual(['c staged', 'c staged\ntyped on\n', 'z colleague\n']);
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it('merges with an unstaged edit of a page the colleague changed elsewhere (strategy merge)', async () => {
    const page = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
    const dir = setup({ 'a.md': 'a\n', 'c.md': page }, { 'c.md': page.replace('l10\n', 'l10 colleague\n') });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a mine\n' });
    git(dir, ['commit', '-qam', 'local']);
    writeFiles(dir, { 'c.md': page.replace('l1\n', 'l1 mine\n') });
    expect(await repo.pull({ strategy: 'merge' })).toMatchObject({ strategy: 'merge', outcome: 'merged' });
    expect(porcelain(dir)).toEqual([' M c.md']);
    expect(read(dir, 'c.md')).toBe(page.replace('l1\n', 'l1 mine\n').replace('l10\n', 'l10 colleague\n'));
  });

  it('fast-forwards with a page staged and one overlapping when only fast-forwards are asked for (strategy ff-only)', async () => {
    const dir = setup({ 'a.md': 'one\ntwo\nthree\n', 'c.md': 'c\n' }, { 'a.md': 'one\ntheirs\nthree\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'one\nmine\nthree\n', 'c.md': 'c staged\n' });
    git(dir, ['add', 'c.md']);
    const r = await repo.pull({ strategy: 'ff-only' });
    expect(r).toMatchObject({ strategy: 'ff-only', outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'a.md' })] });
    expect(porcelain(dir)).toEqual(['M  c.md', 'UU a.md']);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('remote');
  });
});

describe('pull with the user setting pull.ff=only on a branch that diverged (Q-18)', () => {
  it('fails NON_FAST_FORWARD with reason ff-only, and a one-off rebase or merge overrides the setting', async () => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    const theirs = (file: string) => {
      writeFiles(other, { [file]: `${file}\n` });
      git(other, ['add', file]);
      git(other, ['commit', '-qm', `theirs ${file}`]);
      git(other, ['push', '-q']);
    };
    const mine = (file: string) => {
      writeFiles(dir, { [file]: `${file}\n` });
      git(dir, ['add', file]);
      git(dir, ['commit', '-qm', `mine ${file}`]);
    };
    theirs('b.md');
    mine('c.md');
    // The user's own git config (here through git's environment: no config file is written).
    const saved = { count: process.env.GIT_CONFIG_COUNT, key: process.env.GIT_CONFIG_KEY_0, value: process.env.GIT_CONFIG_VALUE_0 };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pull.ff', GIT_CONFIG_VALUE_0: 'only' });
    try {
      const { repo } = await open(dir);
      expect((await repo.identity()).pullStrategy).toBe('ff-only');
      await expect(repo.pull({ strategy: 'rebase' })).rejects.toMatchObject({
        code: 'NON_FAST_FORWARD',
        details: expect.objectContaining({ reason: 'ff-only' }),
      });
      expect(await repo.pull({ strategy: 'rebase', override: true })).toMatchObject({ strategy: 'rebase', outcome: 'rebased' });
      expect(git(dir, ['log', '-2', '--format=%s']).split('\n')).toEqual(['mine c.md', 'theirs b.md']);
      theirs('d.md');
      mine('e.md');
      expect(await repo.pull({ strategy: 'merge', override: true })).toMatchObject({ strategy: 'merge', outcome: 'merged' });
      expect(read(dir, 'd.md')).toBe('d.md\n');
    } finally {
      for (const [k, v] of [
        ['GIT_CONFIG_COUNT', saved.count],
        ['GIT_CONFIG_KEY_0', saved.key],
        ['GIT_CONFIG_VALUE_0', saved.value],
      ] as const)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });
});

describe('a pull whose commits moved what the user had staged (FR-GIT-01, FR-GIT-03, FR-TREE-05)', () => {
  // git puts the set-aside changes back with rename detection, so the edit of a page the colleague moved lands at its
  // new path; the staging has to follow it there.
  /** A ten-line page whose lines name it (`a1` to `a10`), so that git pairs each page with its own move. */
  const pageOf = (name: string) => Array.from({ length: 10 }, (_, i) => `${name}${i + 1}`).join('\n') + '\n';
  const page = pageOf('l');
  /** `text` with line `n` (from 1) replaced, for each pair. */
  const edit = (text: string, ...lines: [number, string][]) => {
    const out = text.split('\n');
    for (const [n, to] of lines) out[n - 1] = to;
    return out.join('\n');
  };
  const porcelain = (dir: string) => git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort();
  const indexed = (dir: string, ...paths: string[]) => git(dir, ['ls-files', '--', ...paths]);
  /** Similar enough for git's rename detection, and binary. */
  const image = (seed: number) =>
    Uint8Array.from({ length: 2000 }, (_, i) => (i < 4 ? [0x89, 0x50, 0x4e, 0x47][i]! : i % 7 === 0 ? 0 : i === 100 + seed ? 0x41 : (i * 13) & 0x7f));
  /** `git mv` into a folder that may not exist yet. */
  const move = (dir: string, from: string, to: string) => {
    mkdirSync(nodePath.dirname(nodePath.join(dir, to)), { recursive: true });
    git(dir, ['mv', from, to]);
  };
  /** A clone pushed to a bare remote, and the colleague's commit there (`colleague` changes their clone). */
  const setup = (files: Record<string, string | Uint8Array>, colleague: (other: string) => void, o: { local?: boolean } = {}) => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'o.md': 'one\ntwo\nthree\n' });
    writeFiles(dir, files);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'pages']);
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    colleague(other);
    git(other, ['add', '-A']);
    git(other, ['commit', '-qm', 'remote']);
    git(other, ['push', '-q']);
    // The user's own commit, so a merge or rebase pull has to merge or rebase.
    if (o.local) {
      writeFiles(dir, { 'mine.md': 'mine\n' });
      git(dir, ['add', 'mine.md']);
      git(dir, ['commit', '-qm', 'local']);
    }
    return dir;
  };

  for (const [strategy, outcome] of [
    ['rebase', 'rebased'],
    ['merge', 'merged'],
    ['ff-only', 'fast-forward'],
  ] as const)
    it(`keeps a staged edit of a page the colleague moved staged at its new path (${strategy})`, async () => {
      // Regression: the page came back unstaged at its new path, so "Commit 1 file" became "Commit all".
      const [a, b, c] = [pageOf('a'), pageOf('b'), pageOf('c')];
      const dir = setup(
        { 'docs/a.md': a, 'docs/b.md': b, 'docs/c.md': c },
        (other) => {
          move(other, 'docs/a.md', 'guide/a.md');
          // Moved and changed elsewhere in the page: the staged change is applied to the colleague's version.
          writeFiles(other, { 'guide/a.md': edit(a, [9, 'a9 colleague']) });
          git(other, ['mv', 'docs/b.md', 'guide/b.md']);
          git(other, ['mv', 'docs/c.md', 'guide/c.md']);
        },
        { local: strategy !== 'ff-only' },
      );
      const { repo } = await open(dir);
      // a.md staged and then typed on, b.md staged, c.md edited and not staged.
      writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged']), 'docs/b.md': edit(b, [2, 'b2 staged']) });
      git(dir, ['add', 'docs/a.md', 'docs/b.md']);
      writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged'], [5, 'a5 typed']), 'docs/c.md': edit(c, [3, 'c3 mine']) });
      expect(await repo.pull({ strategy })).toMatchObject({ strategy, outcome });
      expect(porcelain(dir)).toEqual([' M guide/c.md', 'M  guide/b.md', 'MM guide/a.md']);
      expect([git(dir, ['show', ':guide/a.md']), read(dir, 'guide/a.md')]).toEqual([
        edit(a, [1, 'a1 staged'], [9, 'a9 colleague']).trimEnd(),
        edit(a, [1, 'a1 staged'], [5, 'a5 typed'], [9, 'a9 colleague']),
      ]);
      expect([git(dir, ['show', ':guide/b.md']), git(dir, ['show', ':guide/c.md'])]).toEqual([edit(b, [2, 'b2 staged']).trimEnd(), c.trimEnd()]);
      expect(read(dir, 'guide/c.md')).toBe(edit(c, [3, 'c3 mine']));
      expect([indexed(dir, 'docs'), existsSync(nodePath.join(dir, 'docs')), git(dir, ['stash', 'list'])]).toEqual(['', false, '']);
    });

  it('follows a moved folder of pages, with Windows line endings and an image', async () => {
    const crlf = (t: string) => t.replace(/\n/g, '\r\n');
    for (const autocrlf of [false, true]) {
      // Pages committed with CRLF, or with LF and checked out with CRLF (core.autocrlf=true, the Windows default).
      const [a, b] = [pageOf('a'), pageOf('b')];
      const stored = (t: string) => (autocrlf ? t : crlf(t));
      const dir = setup({ 'docs/a.md': stored(a), 'docs/sub/b.md': stored(b), 'docs/img.png': image(1) }, (other) => git(other, ['mv', 'docs', 'guide']));
      if (autocrlf) {
        git(dir, ['config', 'core.autocrlf', 'true']);
        for (const p of ['docs/a.md', 'docs/sub/b.md']) rmSync(nodePath.join(dir, p));
        git(dir, ['checkout', '--', 'docs']);
      }
      expect(read(dir, 'docs/a.md')).toBe(crlf(a));
      const { repo } = await open(dir);
      writeFiles(dir, { 'docs/a.md': crlf(edit(a, [1, 'a1 staged'])), 'docs/sub/b.md': crlf(edit(b, [2, 'b2 staged'])), 'docs/img.png': image(2) });
      git(dir, ['add', 'docs']);
      writeFiles(dir, { 'docs/a.md': crlf(edit(a, [1, 'a1 staged'], [5, 'a5 typed'])) });
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
      expect(porcelain(dir)).toEqual(['M  guide/img.png', 'M  guide/sub/b.md', 'MM guide/a.md']);
      // As `git show` prints the blob (the helper drops the last "\n").
      const blob = (t: string) => stored(t).replace(/\n$/, '');
      expect([git(dir, ['show', ':guide/a.md']), git(dir, ['show', ':guide/sub/b.md'])]).toEqual([
        blob(edit(a, [1, 'a1 staged'])),
        blob(edit(b, [2, 'b2 staged'])),
      ]);
      expect(read(dir, 'guide/a.md')).toBe(crlf(edit(a, [1, 'a1 staged'], [5, 'a5 typed'])));
      expect(git(dir, ['rev-parse', ':guide/img.png'])).toBe(git(dir, ['hash-object', '--stdin'], { input: image(2) }));
      expect(indexed(dir, 'docs')).toBe('');
    }
  });

  // git's own setting decides: by default ("conflict") the new pages go to the new folder as conflicts, which stay as
  // git left them; with "true" they go there staged.
  for (const [directoryRenames, want] of [
    ['conflict', { outcome: 'autostash-conflicts', status: ['M  guide/a.md', 'UA guide/d.md', 'UA guide/n.md'], staged: [null, null], deleted: false }],
    ['true', { outcome: 'fast-forward', status: ['AD guide/d.md', 'AM guide/n.md', 'M  guide/a.md'], staged: ['new', 'deleted'], deleted: true }],
  ] as const)
    it(`keeps a new page staged in a folder the colleague moved where git put it, never at the old path (merge.directoryRenames=${directoryRenames})`, async () => {
      // Regression: the new pages were staged again at the old path, where they were no longer on disk.
      const dir = setup({ 'docs/a.md': page, 'docs/b.md': pageOf('b') }, (other) => git(other, ['mv', 'docs', 'guide']));
      git(dir, ['config', 'merge.directoryRenames', directoryRenames]);
      const { repo } = await open(dir);
      // A staged edit, a new page staged and then typed on, and one staged and then deleted (GitEdit deletes to the
      // trash and leaves the index alone).
      writeFiles(dir, { 'docs/a.md': edit(page, [1, 'l1 staged']), 'docs/n.md': 'new\n', 'docs/d.md': 'deleted\n' });
      git(dir, ['add', 'docs']);
      writeFiles(dir, { 'docs/n.md': 'new\ntyped on\n' });
      rmSync(nodePath.join(dir, 'docs/d.md'));
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe(want.outcome);
      expect(porcelain(dir)).toEqual(want.status);
      expect([indexed(dir, 'docs'), git(dir, ['show', ':guide/a.md']), read(dir, 'guide/n.md')]).toEqual([
        '',
        edit(page, [1, 'l1 staged']).trimEnd(),
        'new\ntyped on\n',
      ]);
      const stage0 = (p: string) => (gitTry(dir, ['show', `:0:${p}`]).status === 0 ? git(dir, ['show', `:0:${p}`]) : null);
      expect([stage0('guide/n.md'), stage0('guide/d.md'), existsSync(nodePath.join(dir, 'guide/d.md'))]).toEqual([...want.staged, !want.deleted]);
    });

  it('a staged deletion or move of a page the colleague moved too', async () => {
    // A deletion of a page the colleague moved is a conflict at the new path (git's apply); it is left as git left it.
    {
      const dir = setup({ 'docs/a.md': page, 'c.md': 'c\n' }, (other) => move(other, 'docs/a.md', 'guide/a.md'));
      const { repo } = await open(dir);
      git(dir, ['rm', '-q', 'docs/a.md']);
      writeFiles(dir, { 'c.md': 'c staged\n' });
      git(dir, ['add', 'c.md']);
      const r = await repo.pull({ strategy: 'rebase' });
      expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'guide/a.md' })] });
      expect(porcelain(dir)).toEqual(['M  c.md', 'UD guide/a.md']);
      expect(indexed(dir, 'docs')).toBe('');
    }
    // Moved in GitEdit to where the colleague moved it too: the staged edit of the moved page stays staged there.
    {
      const dir = setup({ 'docs/a.md': page }, (other) => {
        git(other, ['mv', 'docs/a.md', 'docs/c.md']);
        writeFiles(other, { 'docs/c.md': edit(page, [9, 'l9 colleague']) });
      });
      const { repo } = await open(dir);
      git(dir, ['mv', 'docs/a.md', 'docs/c.md']);
      git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/c.md']);
      await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/c.md' as RelPath }]);
      writeFiles(dir, { 'docs/c.md': edit(page, [1, 'l1 staged']) });
      git(dir, ['add', 'docs/c.md']);
      writeFiles(dir, { 'docs/c.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
      expect(porcelain(dir)).toEqual(['MM docs/c.md']);
      expect(git(dir, ['show', ':docs/c.md'])).toBe(edit(page, [1, 'l1 staged'], [9, 'l9 colleague']).trimEnd());
      expect(read(dir, 'docs/c.md')).toBe(edit(page, [1, 'l1 staged'], [5, 'l5 typed'], [9, 'l9 colleague']));
    }
    // Renamed differently on each side: git's conflicts, nothing else staged.
    {
      const dir = setup({ 'docs/a.md': page }, (other) => git(other, ['mv', 'docs/a.md', 'docs/theirs.md']));
      const { repo } = await open(dir);
      git(dir, ['mv', 'docs/a.md', 'docs/mine.md']);
      git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/mine.md']);
      await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/mine.md' as RelPath }]);
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('autostash-conflicts');
      expect(porcelain(dir)).toEqual(['AU docs/theirs.md', 'DD docs/a.md', 'UA docs/mine.md']);
    }
  });

  it('a page the colleague moved and changed where the user changed it too (an overlap): the other staged pages stay staged', async () => {
    // Regression: the staged edit of b.md, which the colleague moved too, came back unstaged.
    const [a, b] = [pageOf('a'), pageOf('b')];
    const dir = setup({ 'docs/a.md': a, 'docs/b.md': b }, (other) => {
      git(other, ['mv', 'docs/a.md', 'moved.md']);
      git(other, ['mv', 'docs/b.md', 'bmoved.md']);
      writeFiles(other, { 'moved.md': edit(a, [1, 'a1 colleague']), 'bmoved.md': edit(b, [9, 'b9 colleague']) });
    });
    const { repo } = await open(dir);
    writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged']), 'docs/b.md': edit(b, [1, 'b1 staged']), 'o.md': 'one\nstaged\nthree\n' });
    git(dir, ['add', '-A']);
    writeFiles(dir, { 'docs/b.md': edit(b, [1, 'b1 staged'], [5, 'b5 typed']) });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'moved.md' })] });
    expect(porcelain(dir)).toEqual(['M  o.md', 'MM bmoved.md', 'UU moved.md']);
    expect([git(dir, ['show', ':bmoved.md']), read(dir, 'bmoved.md')]).toEqual([
      edit(b, [1, 'b1 staged'], [9, 'b9 colleague']).trimEnd(),
      edit(b, [1, 'b1 staged'], [5, 'b5 typed'], [9, 'b9 colleague']),
    ]);
    expect(indexed(dir, 'docs')).toBe('');
  });

  it('writes the user’s version of an image the colleague moved and changed next to it at its new path (an overlap, FR-GIT-03)', async () => {
    // Regression: Sync failed with "img2.png does not exist at …": the user's version was looked up at the new path in
    // the set-aside changes, where the image still has its old path.
    const dir = setup({ 'docs/img.png': image(1), 'docs/a.md': page }, (other) => {
      git(other, ['mv', 'docs/img.png', 'img2.png']);
      move(other, 'docs/a.md', 'guide/a.md');
      writeFiles(other, { 'img2.png': image(2) });
    });
    const { repo } = await open(dir);
    writeFiles(dir, { 'docs/img.png': image(3), 'docs/a.md': edit(page, [1, 'l1 staged']) });
    git(dir, ['add', 'docs']);
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'img2.png' })] });
    expect(r.copies).toEqual([{ path: 'img2.png', copy: 'img2 (mine).png' }]);
    expect([readFileSync(nodePath.join(dir, 'img2.png')), readFileSync(nodePath.join(dir, 'img2 (mine).png'))].map((b) => new Uint8Array(b))).toEqual([
      image(2),
      image(3),
    ]);
    expect(porcelain(dir).filter((l) => !l.startsWith('??'))).toEqual(['M  guide/a.md', 'UU img2.png']);
  });

  for (const strategy of ['rebase', 'merge'] as const)
    for (const how of ['continue', 'abort'] as const)
      it(`keeps a staged edit of a page the colleague moved staged once the ${strategy} it stopped at is ${how === 'continue' ? 'finished' : 'cancelled'}`, async () => {
        const dir = setup({ 'a.md': 'one\ntwo\nthree\n', 'docs/p.md': page }, (other) => {
          writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
          move(other, 'docs/p.md', 'guide/p.md');
        });
        writeFiles(dir, { 'a.md': 'one\nmine committed\nthree\n' });
        git(dir, ['commit', '-qam', 'local']);
        const { repo } = await open(dir);
        writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged']) });
        git(dir, ['add', 'docs/p.md']);
        writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
        expect(await repo.pull({ strategy })).toMatchObject({ outcome: 'conflicts' });
        if (how === 'continue') {
          await repo.resolveConflict('a.md' as RelPath, { take: 'theirs' });
          await repo.continueOperation();
        } else await repo.abortOperation();
        expect(await repo.operation()).toBeNull();
        const at = how === 'continue' ? 'guide/p.md' : 'docs/p.md';
        expect(porcelain(dir)).toEqual([`MM ${at}`]);
        expect([git(dir, ['show', `:${at}`]), read(dir, at)]).toEqual([edit(page, [1, 'l1 staged']).trimEnd(), edit(page, [1, 'l1 staged'], [5, 'l5 typed'])]);
        expect(git(dir, ['stash', 'list'])).toBe('');
      });

  it('keeps a staged edit of a page the colleague moved staged after a one-off merge or rebase over pull.ff=only (Q-18)', async () => {
    for (const strategy of ['merge', 'rebase'] as const) {
      const dir = setup({ 'docs/p.md': page }, (other) => move(other, 'docs/p.md', 'guide/p.md'), { local: true });
      // The user's own git config (through git's environment, as git reads it).
      const { repo } = await open(dir, { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pull.ff', GIT_CONFIG_VALUE_0: 'only' } });
      await expect(repo.pull({ strategy })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
      writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged']) });
      git(dir, ['add', 'docs/p.md']);
      expect(await repo.pull({ strategy, override: true })).toMatchObject({ strategy, outcome: strategy === 'merge' ? 'merged' : 'rebased' });
      expect(porcelain(dir)).toEqual(['M  guide/p.md']);
      expect(git(dir, ['show', ':guide/p.md'])).toBe(edit(page, [1, 'l1 staged']).trimEnd());
    }
  });

  /** A page moved in GitEdit into `docs/sub` (the move recorded in the index), with a staged edit, then typed on. */
  const moveIntoSub = async (repo: Awaited<ReturnType<typeof open>>['repo'], dir: string) => {
    move(dir, 'docs/a.md', 'docs/sub/a.md');
    git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/sub/a.md']);
    await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/sub/a.md' as RelPath }]);
    writeFiles(dir, { 'docs/sub/a.md': edit(page, [1, 'l1 staged']) });
    git(dir, ['add', 'docs/sub/a.md']);
    writeFiles(dir, { 'docs/sub/a.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
    expect(porcelain(dir)).toEqual(['RM docs/a.md -> docs/sub/a.md']);
  };
  /** Where git's apply put the moved page, and that nothing is staged in the folder the colleague renamed. */
  const expectInTutorials = (dir: string, directoryRenames: 'conflict' | 'true') => {
    expect([existsSync(nodePath.join(dir, 'docs/sub/a.md')), read(dir, 'docs/tutorials/a.md')]).toEqual([false, edit(page, [1, 'l1 staged'], [5, 'l5 typed'])]);
    expect(indexed(dir, 'docs/sub')).toBe('');
    // By default the move into the renamed folder is git's conflict there, left as git left it.
    if (directoryRenames === 'conflict') expect(porcelain(dir)).toEqual(['D  docs/a.md', 'UA docs/tutorials/a.md']);
    else {
      expect(porcelain(dir)).toEqual(['RM docs/a.md -> docs/tutorials/a.md']);
      expect(git(dir, ['show', ':docs/tutorials/a.md'])).toBe(edit(page, [1, 'l1 staged']).trimEnd());
    }
  };

  for (const [directoryRenames, strategy] of [
    ['conflict', 'rebase'],
    ['true', 'rebase'],
    ['true', 'merge'],
  ] as const)
    it(`keeps a page moved in GitEdit into a folder the colleague renamed staged where git put it (merge.directoryRenames=${directoryRenames}, ${strategy})`, async () => {
      // Regression: the move was staged again into the old folder, where the page no longer was, so "Commit 1 file"
      // recreated the folder the colleague renamed with a copy of the page, and the page itself stayed untracked.
      const dir = setup(
        { 'docs/a.md': page, 'docs/sub/b.md': pageOf('b'), 'docs/sub/c.md': pageOf('c') },
        (other) => git(other, ['mv', 'docs/sub', 'docs/tutorials']),
        { local: strategy === 'merge' },
      );
      git(dir, ['config', 'merge.directoryRenames', directoryRenames]);
      const { repo } = await open(dir);
      await moveIntoSub(repo, dir);
      const outcome = directoryRenames === 'conflict' ? 'autostash-conflicts' : strategy === 'merge' ? 'merged' : 'fast-forward';
      expect((await repo.pull({ strategy })).outcome).toBe(outcome);
      expectInTutorials(dir, directoryRenames);
    });

  for (const strategy of ['rebase', 'merge'] as const)
    it(`keeps a page moved in GitEdit into a folder the colleague renamed staged where git put it once the ${strategy} it stopped at is finished`, async () => {
      const dir = setup({ 'o.md': 'one\ntheirs\nthree\n', 'docs/a.md': page, 'docs/sub/b.md': pageOf('b'), 'docs/sub/c.md': pageOf('c') }, (other) => {
        writeFiles(other, { 'o.md': 'one\ncolleague\nthree\n' });
        git(other, ['mv', 'docs/sub', 'docs/tutorials']);
      });
      git(dir, ['config', 'merge.directoryRenames', 'true']);
      writeFiles(dir, { 'o.md': 'one\nmine committed\nthree\n' });
      git(dir, ['commit', '-qam', 'local']);
      const { repo } = await open(dir);
      await moveIntoSub(repo, dir);
      expect(await repo.pull({ strategy })).toMatchObject({ outcome: 'conflicts' });
      await repo.resolveConflict('o.md' as RelPath, { take: 'theirs' });
      await repo.continueOperation();
      expect(await repo.operation()).toBeNull();
      expectInTutorials(dir, 'true');
    });

  it('stages the edit of a page the colleague moved and changed where git put it, when two moved pages look alike', async () => {
    // Regression: the moves over the whole pull pair y.md -> z.md (97 %) and x.md -> w.md (52 %), but git's apply looks
    // only at the pages the user changed and put the edit of x.md in z.md; the edit was staged into w.md, a page the user
    // never changed, so "Commit 1 file" committed it into the wrong page.
    const T = Array.from({ length: 20 }, (_, i) => `Template line ${i + 1} with the same words in every page`);
    const lines = (...l: string[]) => l.join('\n') + '\n';
    const X = lines(...T, 'x-specific line one of this page', 'x-specific line two of this page');
    const Y = lines(...T, 'y-specific line one of this page', 'y-specific line two of this page');
    const Z = lines(...T, 'y-specific line one of this page', 'y-specific line two of this page', 'one more line at the end of z');
    const W = lines(
      ...T.slice(0, 10),
      ...T.slice(10).map((_, i) => `Rewritten line ${i + 11} of the w page, all new`),
      'x-specific line one of this page',
      'x-specific line two of this page',
    );
    const dir = setup({ 'docs/x.md': X, 'docs/y.md': Y }, (other) => {
      git(other, ['rm', '-q', 'docs/x.md', 'docs/y.md']);
      writeFiles(other, { 'guide/z.md': Z, 'guide/w.md': W });
    });
    const { repo } = await open(dir);
    const staged = (t: string) => t.replace('Template line 2 with', 'Template line 2 STAGED with');
    writeFiles(dir, { 'docs/x.md': staged(X) });
    git(dir, ['add', 'docs/x.md']);
    expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
    expect(git(dir, ['diff-tree', '-r', '-M', '--name-status', 'HEAD~1', 'HEAD']).split('\n')).toEqual([
      'R052\tdocs/x.md\tguide/w.md',
      'R097\tdocs/y.md\tguide/z.md',
    ]);
    expect([read(dir, 'guide/z.md'), read(dir, 'guide/w.md')]).toEqual([staged(Z), W]);
    expect(porcelain(dir)).toEqual(['M  guide/z.md']);
    expect([git(dir, ['show', ':guide/z.md']), git(dir, ['show', ':guide/w.md'])]).toEqual([staged(Z).trimEnd(), W.trimEnd()]);
  });
});

describe('staging ignored files', () => {
  it('stages the other paths and reports the ignored one with a typed error', async () => {
    const dir = initRepo({ '.gitignore': '*.local.md\n', 'a.md': 'a\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n', 'x.local.md': 'ignored\n' });
    const e = await repo.stage(['a.md', 'x.local.md']).catch((err: unknown) => err);
    expect(e).toMatchObject({ code: 'INVALID_PATH', details: expect.objectContaining({ ignored: ['x.local.md'] }) });
  });
});

describe('environment of the host process', () => {
  it('ignores GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE inherited from the host (never writes another repository)', async () => {
    const a = initRepo({ 'a.md': 'a\n' });
    const b = initRepo({ 'b.md': 'b\n' });
    const bHead = git(b, ['rev-parse', 'HEAD']);
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    try {
      process.env.GIT_DIR = nodePath.join(b, '.git');
      process.env.GIT_WORK_TREE = b;
      process.env.GIT_INDEX_FILE = nodePath.join(b, '.git', 'index');
      const { engine } = makeEngine();
      const loc = await engine.discover(a);
      expect(loc && nodePath.resolve(loc.root)).toBe(nodePath.resolve(a));
      const repo = await engine.open(loc!);
      repos.push(repo);
      writeFiles(a, { 'a.md': 'changed\n' });
      await repo.stage(['a.md']);
      const c = await repo.commit({ message: 'in a' });
      expect((await repo.status()).length).toBe(0);
      expect((await repo.snapshot()).head.oid).toBe(c.oid);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(git(b, ['rev-parse', 'HEAD'])).toBe(bHead);
    expect(git(a, ['log', '-1', '--format=%s'])).toBe('in a');
    expect(git(b, ['status', '--porcelain'])).toBe('');
  });
});

describe('stash apply never half-applies', () => {
  it('refuses before touching anything when an untracked file of the stash already exists', async () => {
    const dir = initRepo({ 'a.md': 'a\nb\nc\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a\nB\nc\n', 'u.md': 'stashed untracked\n' });
    const s = await repo.stashPush('with untracked', { includeUntracked: true });
    expect(read(dir, 'a.md')).toBe('a\nb\nc\n');
    writeFiles(dir, { 'u.md': 'recreated by the user\n' });
    await expect(repo.stashPop(s!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: expect.objectContaining({ paths: ['u.md'] }) });
    expect(read(dir, 'a.md')).toBe('a\nb\nc\n');
    expect(read(dir, 'u.md')).toBe('recreated by the user\n');
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    rmSync(nodePath.join(dir, 'u.md'));
    await repo.stashPop(s!.oid);
    expect(read(dir, 'a.md')).toBe('a\nB\nc\n');
    expect(read(dir, 'u.md')).toBe('stashed untracked\n');
  });

  it('refuses before touching anything when a file the stash changes has uncommitted edits again (FR-GIT-04)', async () => {
    // Regression: git merged nothing ("Your local changes … would be overwritten by merge"), but with the staging put
    // back (`--index`) it had already reset the index (a staged page came back unstaged) and restored the stash's new
    // files: half applied, and putting the changes back again then failed on those new files.
    const dir = initRepo({ 'a.md': 'a\nb\nc\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a\nB\nc\n', 'u.md': 'stashed untracked\n' });
    git(dir, ['add', 'a.md']);
    const s = await repo.stashPush('staged edit and a new file', { includeUntracked: true });
    writeFiles(dir, { 'a.md': 'a\nb\nmine now\n', 'b.md': 'b staged\n' });
    git(dir, ['add', 'b.md']);
    const before = git(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
    const e = (await repo.stashApply(s!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['paths'], e.message]).toEqual([
      'DIRTY_WORKTREE',
      ['a.md'],
      'a.md has changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.',
    ]);
    expect([git(dir, ['status', '--porcelain=v1', '--untracked-files=all']), read(dir, 'a.md'), existsSync(nodePath.join(dir, 'u.md'))]).toEqual([
      before,
      'a\nb\nmine now\n',
      false,
    ]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    // A new file in the way of one the stash adds (staged as new when it was set aside) counts too.
    git(dir, ['checkout', '-q', '--', 'a.md']);
    writeFiles(dir, { 'n.md': 'mine\n' });
    git(dir, ['add', 'n.md']);
    const s2 = await repo.stashPush('a new page');
    writeFiles(dir, { 'n.md': 'made again\n' });
    await expect(repo.stashApply(s2!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: expect.objectContaining({ paths: ['n.md'] }) });
    expect(read(dir, 'n.md')).toBe('made again\n');
    // Staged edits of a file the stash changes are no obstacle: they are merged (or conflict, an overlap).
    rmSync(nodePath.join(dir, 'n.md'));
    await repo.stashPop(s2!.oid);
    expect(git(dir, ['status', '--porcelain=v1'])).toBe('M  b.md\nA  n.md');
    git(dir, ['commit', '-qm', 'b and n']);
    await repo.stashPop(s!.oid);
    expect([read(dir, 'a.md'), read(dir, 'u.md'), git(dir, ['status', '--porcelain=v1'])]).toEqual(['a\nB\nc\n', 'stashed untracked\n', 'M  a.md\n?? u.md']);
  });

  it('puts the changes back without their staging when a file they change is staged again, never half (FR-GIT-04)', async () => {
    // Regression: with the staging put back (`--index`) git reset the index to HEAD before its merge, which then refused
    // the staged file ("would be overwritten"): the staged edit came back unstaged, the stash's new page was restored and
    // its other changes were not, and putting them back again failed on that page.
    const lines = (o: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => o[i + 1] ?? String(i + 1)).join('\n') + '\n';
    const dir = initRepo({ 'a.md': lines(), 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': lines({ 2: 'set aside' }), 'u.md': 'new page\n' });
    git(dir, ['add', 'a.md']);
    const s = await repo.stashPush('staged edit and a new page', { includeUntracked: true });
    writeFiles(dir, { 'a.md': lines({ 11: 'staged since' }) });
    git(dir, ['add', 'a.md']);
    await repo.stashApply(s!.oid);
    expect([read(dir, 'a.md'), read(dir, 'u.md')]).toEqual([lines({ 2: 'set aside', 11: 'staged since' }), 'new page\n']);
    // The staging made since stays as it was; the set-aside edit is back unstaged.
    expect([git(dir, ['status', '--porcelain=v1', '--untracked-files=all']), git(dir, ['show', ':a.md'])]).toEqual([
      'MM a.md\n?? u.md',
      lines({ 11: 'staged since' }).trimEnd(),
    ]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
  });

  it('refuses while files still have conflicts, naming them (FR-GIT-03, FR-GIT-04)', async () => {
    // Regression: git said only "cannot apply a stash in the middle of a merge" (GIT_FAILED), with no merge in progress.
    const dir = initRepo({ 'a.md': 'base\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'stashed\n' });
    const first = await repo.stashPush('overlaps');
    writeFiles(dir, { 'b.md': 'second\n' });
    const second = await repo.stashPush('another');
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'committed']);
    await expect(repo.stashApply(first!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    const e = (await repo.stashApply(second!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['reason'], e.details?.['paths'], e.message]).toEqual([
      'MERGE_CONFLICT',
      'overlap',
      ['a.md'],
      'a.md still has conflicts. Sort them out and mark them resolved first; the set-aside changes are kept.',
    ]);
    expect([read(dir, 'b.md'), (await repo.stashes()).map((x) => x.oid)]).toEqual(['b\n', [second!.oid, first!.oid]]);
  });

  it('writes the set-aside version of a file both sides changed that git cannot combine next to it (FR-GIT-03, FR-GIT-04)', async () => {
    // As after a pull's overlap: an image keeps the version there now, and the user's is only in the stash entry, which
    // the app drops once the overlap is sorted out.
    const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, n, 0, 1, 2, 3]);
    const dir = initRepo({ 'a.md': 'base\n' });
    writeFiles(dir, { 'img/logo.png': png(1) });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'logo']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'img/logo.png': png(2) });
    const s = await repo.stashPush('my logo');
    writeFiles(dir, { 'img/logo.png': png(3) });
    git(dir, ['commit', '-qam', 'their logo']);
    const e = (await repo.stashApply(s!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['copies']]).toEqual(['MERGE_CONFLICT', [{ path: 'img/logo.png', copy: 'img/logo (mine).png' }]]);
    expect([...readFileSync(nodePath.join(dir, 'img/logo.png'))]).toEqual([...png(3)]);
    expect([...readFileSync(nodePath.join(dir, 'img/logo (mine).png'))]).toEqual([...png(2)]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
  });
});

describe('checkout --stash when the switch fails', () => {
  it('puts the changes back, or says where they are when that fails too', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const wt = nodePath.join(tempDir(), 'wt');
    git(dir, ['worktree', 'add', '-q', wt, 'other']); // "other" is in use there: git switch refuses
    let failApply = false;
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) =>
        failApply && a.includes('stash') && a.includes('apply')
          ? Promise.resolve({ exitCode: 1, signal: null, stdout: new Uint8Array(), stderr: 'error: simulated failure\n', durationMs: 1 })
          : inner.run(c, a, o),
    };
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'local\n' });
    await expect(repo.checkout('other', { localChanges: 'stash' })).rejects.toBeTruthy();
    expect(read(dir, 'a.md')).toBe('local\n');
    expect(await repo.stashes()).toEqual([]);
    failApply = true;
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as { message: string; details: { stash?: { oid: string } } };
    expect(e.details.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(e.message).toContain('set aside');
    expect((await repo.stashes()).map((s) => s.oid)).toEqual([e.details.stash!.oid]);
  });
});

describe('pure parsing edge cases found in review', () => {
  it('classifies only held locks as LOCKED; unstorable ref names and ssh signing failures get their own codes', async () => {
    const { classifyGitFailure, isLockHeld } = await import('../src/index');
    const held = "fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running";
    const invalid = 'fatal: cannot lock ref \'refs/heads/docs/"q"\': Unable to create \'C:/r/.git/refs/heads/docs/"q".lock\': Invalid argument';
    const clash = "fatal: cannot lock ref 'refs/heads/a/b': 'refs/heads/a' exists; cannot create 'refs/heads/a/b'";
    expect([isLockHeld(held), isLockHeld(invalid), isLockHeld(clash)]).toEqual([true, false, false]);
    expect(classifyGitFailure(held, 128, ['add'])).toBe('LOCKED');
    expect(classifyGitFailure(invalid, 128, ['branch'])).toBe('INVALID_REF');
    expect(classifyGitFailure(clash, 128, ['branch'])).toBe('INVALID_REF');
    // Without the lock file there is no way to tell a held index.lock from a full disk (see the FR-GIT-12 stash test).
    expect([isLockHeld('error: could not write index'), classifyGitFailure('error: could not write index', 1, ['stash'])]).toEqual([false, 'GIT_FAILED']);
    expect([isLockHeld('fatal: Unable to write index.'), classifyGitFailure('fatal: Unable to write index.', 128, ['merge'])]).toEqual([false, 'GIT_FAILED']);
    expect(classifyGitFailure('fatal: either user.signingkey or gpg.ssh.defaultKeyCommand needs to be configured', 128, ['commit'])).toBe('SIGNING_FAILED');
  });

  it('splits log output into records at any chunk boundary, ignoring \x1e inside messages', async () => {
    const { LogRecordSplitter, parseLogRecord } = await import('../src/index');
    const oid = (c: string) => c.repeat(40);
    const rec = (o: string, body: string) => `\x1e${o}\0\0A\0a@x\0${'2026-01-01T00:00:00+00:00'}\0C\0c@x\0${'2026-01-01T00:00:00+00:00'}\0subj\0${body}\0`;
    const text = rec(oid('a'), `x\x1e${oid('f')}\nmore`) + '\nM\0a.md\0' + rec(oid('b'), `\x1e${oid('e')}`) + rec(oid('c'), '');
    for (const size of [1, 2, 7, 41, 1000]) {
      const s = new LogRecordSplitter();
      const out: string[] = [];
      for (let i = 0; i < text.length; i += size) out.push(...s.push(text.slice(i, i + size)));
      out.push(...s.end());
      const commits = out.map((r) => parseLogRecord(r)!);
      expect(commits.map((c) => c.oid)).toEqual([oid('a'), oid('b'), oid('c')]);
      expect(commits[0]!.body).toBe(`x\x1e${oid('f')}\nmore`);
      expect(commits[0]!.changes).toEqual([{ status: 'M', path: 'a.md' }]);
    }
  });

  it('merges the two diff-files records of an unmerged path', async () => {
    const { parseRawDiff } = await import('../src/index');
    const z = '0'.repeat(40);
    const s2 = '1'.repeat(40);
    const out = `:000000 100644 ${z} ${z} U\0a.md\0:100644 100644 ${s2} ${z} M\0a.md\0:100644 100644 ${s2} ${z} M\0b.md\0`;
    expect(parseRawDiff(out)).toEqual([
      { status: 'U', path: 'a.md', oldOid: s2, oldMode: '100644', newMode: '100644' },
      { status: 'M', path: 'b.md', oldOid: s2, oldMode: '100644', newMode: '100644' },
    ]);
  });
});
