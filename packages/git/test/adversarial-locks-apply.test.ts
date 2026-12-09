/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitEditError, ProcessRunner } from '@gitedit/platform';
import { createTestRunner, git, initRepo, isWindows, writeFiles } from './helpers/node';
import { open, read, lockWhileFirstRuns, lockAfterStashStored, releasingAfterPush, holdOpen, useRepoCleanup } from './helpers/adversarial';

useRepoCleanup();

describe('locks on every write (FR-GIT-12)', () => {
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
