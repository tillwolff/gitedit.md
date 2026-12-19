/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitEditError, ProcessRunner } from '@gitedit/platform';
import { createTestRunner, git, initRepo, isWindows, writeFiles } from './helpers/node';
import {
  open,
  read,
  waitFor,
  holdIndexLock,
  addDirtySubmodule,
  lockAfterStashStored,
  releasingAfterPush,
  holdOpen,
  useRepoCleanup,
} from './helpers/adversarial';

useRepoCleanup();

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
});
