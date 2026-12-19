import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { type RepoChange } from '../src/index';
import type { ProcessRunner } from '@gitedit/platform';
import { createTestRunner, git, gitTry, initRepo, isWindows, tempDir, writeFiles } from './helpers/node';
import { open, waitFor, useRepoCleanup } from './helpers/repo';

useRepoCleanup();

describe('branches (FR-GIT-04)', () => {
  it('creates, lists, switches and deletes branches; validates names', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    await repo.createBranch('docs/new-page');
    await expect(repo.createBranch('docs/new-page')).rejects.toMatchObject({ code: 'BRANCH_EXISTS' });
    await expect(repo.createBranch('bad..name')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.createBranch('-f')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.createBranch('@{-1}')).rejects.toMatchObject({ code: 'INVALID_REF' });
    const bs = await repo.branches();
    expect(bs.map((b) => [b.name, b.isCurrent, b.kind])).toEqual([
      ['docs/new-page', false, 'local'],
      ['main', true, 'local'],
    ]);
    expect(bs[1]!.lastCommit).toMatchObject({ authorName: 'Test User', subject: 'initial' });
    const r = await repo.checkout('docs/new-page', { localChanges: 'fail' });
    expect(r).toMatchObject({ branch: 'docs/new-page' });
    await expect(repo.deleteBranch('docs/new-page')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await repo.checkout('main', { localChanges: 'carry' });
    writeFiles(dir, { 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'unmerged']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'b']);
    git(dir, ['checkout', '-q', 'main']);
    await expect(repo.deleteBranch('unmerged')).rejects.toMatchObject({ code: 'CONFLICT', details: expect.objectContaining({ reason: 'unmerged' }) });
    await repo.deleteBranch('unmerged', { force: true });
    await repo.deleteBranch('docs/new-page');
    expect((await repo.branches()).map((b) => b.name)).toEqual(['main']);
  });

  it('reports branches checked out in other worktrees, refuses them typed, and prunes deleted worktrees', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const parent = tempDir();
    const notes = nodePath.join(parent, 'wt-notes');
    const gone = nodePath.join(parent, 'wt-gone');
    git(dir, ['worktree', 'add', '-q', '-b', 'docs/notes', notes]);
    git(dir, ['worktree', 'add', '-q', '-b', 'docs/gone', gone]);
    rmSync(gone, { recursive: true, force: true });
    const { repo } = await open(dir);
    const bs = await repo.branches();
    expect(bs.find((b) => b.name === 'main')?.worktreePath).toBeUndefined();
    expect(bs.find((b) => b.name === 'docs/notes')?.worktreePath).toMatch(/[\\/]wt-notes$/);
    expect(bs.find((b) => b.name === 'docs/gone')?.worktreePath).toMatch(/[\\/]wt-gone$/);

    // Local changes set aside for the switch come back when git refuses it.
    writeFiles(dir, { 'a.md': 'changed\n' });
    const err = await repo.checkout('docs/notes', { localChanges: 'stash' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BRANCH_IN_WORKTREE', details: expect.objectContaining({ branch: 'docs/notes' }) });
    expect((err as { details: { worktreePath: string } }).details.worktreePath).toMatch(/[\\/]wt-notes$/);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('changed\n');
    expect((await repo.snapshot()).head.branch).toBe('main');
    await expect(repo.deleteBranch('docs/notes', { force: true })).rejects.toMatchObject({ code: 'BRANCH_IN_WORKTREE' });

    // prune forgets only the deleted folder; its branch opens here afterwards.
    await repo.pruneWorktrees();
    const after = await repo.branches();
    expect(after.find((b) => b.name === 'docs/gone')?.worktreePath).toBeUndefined();
    expect(after.find((b) => b.name === 'docs/notes')?.worktreePath).toMatch(/[\\/]wt-notes$/);
    await repo.checkout('docs/gone', { localChanges: 'carry' });
    expect((await repo.snapshot()).head.branch).toBe('docs/gone');

    // Another worktree switching branches changes no ref here, but its branch is free now: a `worktree` change.
    await repo.refresh();
    git(notes, ['switch', '-q', '-c', 'docs/elsewhere']);
    expect((await repo.refresh())?.kinds).toContain('worktree');
    expect((await repo.branches()).find((b) => b.name === 'docs/notes')?.worktreePath).toBeUndefined();
  });

  it('deletes branches open in other worktrees with their folder, checking everything first (FR-GIT-04)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const parent = tempDir();
    const folder = (name: string) => nodePath.join(parent, name);
    for (const b of ['keep', 'dirty', 'gone', 'gone-too', 'locked', 'unmerged']) git(dir, ['worktree', 'add', '-q', '-b', `docs/${b}`, folder(`wt-${b}`)]);
    git(dir, ['worktree', 'lock', folder('wt-locked')]);
    rmSync(folder('wt-gone'), { recursive: true, force: true });
    rmSync(folder('wt-gone-too'), { recursive: true, force: true });
    writeFiles(folder('wt-dirty'), { 'new.md': 'not committed\n' });
    writeFiles(folder('wt-unmerged'), { 'u.md': 'u\n' });
    git(folder('wt-unmerged'), ['add', '-A']);
    git(folder('wt-unmerged'), ['commit', '-q', '-m', 'only here']);
    writeFiles(folder('wt-unmerged'), { 'draft.md': 'not committed\n' });
    const { repo } = await open(dir);
    const ws = await repo.worktrees();
    expect(ws.map((w) => [nodePath.basename(w.path), w.branch, w.isMain, w.locked, w.missing])).toEqual([
      [nodePath.basename(dir), 'main', true, false, false],
      ['wt-dirty', 'docs/dirty', false, false, false],
      ['wt-gone', 'docs/gone', false, false, true],
      ['wt-gone-too', 'docs/gone-too', false, false, true],
      ['wt-keep', 'docs/keep', false, false, false],
      ['wt-locked', 'docs/locked', false, true, false],
      ['wt-unmerged', 'docs/unmerged', false, false, false],
    ]);
    const branches = await repo.branches();
    expect(branches.find((b) => b.name === 'docs/gone')).toMatchObject({ worktreeMissing: true });
    expect(branches.find((b) => b.name === 'docs/keep')?.worktreeMissing).toBeUndefined();

    // A gone folder no longer blocks deleting its branch, and only that folder is forgotten.
    await repo.deleteBranch('docs/gone');
    expect((await repo.worktrees()).map((w) => nodePath.basename(w.path))).toContain('wt-gone-too');
    // An existing folder goes only when asked.
    await expect(repo.deleteBranch('docs/keep')).rejects.toMatchObject({ code: 'BRANCH_IN_WORKTREE' });
    expect(existsSync(folder('wt-keep'))).toBe(true);
    await repo.deleteBranch('docs/keep', { removeWorktree: true });
    expect(existsSync(folder('wt-keep'))).toBe(false);
    await expect(repo.deleteBranch('docs/dirty', { removeWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'dirty' }),
    });
    expect(existsSync(nodePath.join(folder('wt-dirty'), 'new.md'))).toBe(true);
    await repo.deleteBranch('docs/dirty', { removeWorktree: true, forceWorktree: true });
    expect(existsSync(folder('wt-dirty'))).toBe(false);
    await expect(repo.deleteBranch('docs/locked', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'locked' }),
    });
    expect(existsSync(folder('wt-locked'))).toBe(true);
    // Unmerged commits are found before the folder (and its uncommitted file) is touched.
    await expect(repo.deleteBranch('docs/unmerged', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'unmerged' }),
    });
    expect(existsSync(nodePath.join(folder('wt-unmerged'), 'draft.md'))).toBe(true);
    await repo.deleteBranch('docs/unmerged', { force: true, removeWorktree: true, forceWorktree: true });
    expect(existsSync(folder('wt-unmerged'))).toBe(false);

    // From a linked worktree, the main folder's branch is marked and never removed.
    git(dir, ['worktree', 'unlock', folder('wt-locked')]);
    const { repo: linked } = await open(folder('wt-locked'));
    expect((await linked.branches()).find((b) => b.name === 'main')).toMatchObject({ worktreeMain: true });
    await expect(linked.deleteBranch('main', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'BRANCH_IN_WORKTREE',
      details: expect.objectContaining({ main: true }),
    });
    expect(existsSync(nodePath.join(dir, 'a.md'))).toBe(true);
    expect((await repo.branches()).map((b) => b.name)).toEqual(['docs/gone-too', 'docs/locked', 'main']);
  });

  it('with its upstream deleted too, only another branch counts as a merge (FR-GIT-04)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const bare = nodePath.join(tempDir(), 'origin.git');
    git(dir, ['init', '-q', '--bare', bare]);
    git(dir, ['remote', 'add', 'origin', bare]);
    git(dir, ['push', '-q', 'origin', 'main']);
    git(dir, ['checkout', '-q', '-b', 'docs/x']);
    writeFiles(dir, { 'x.md': 'x\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'x']);
    git(dir, ['push', '-q', '-u', 'origin', 'docs/x']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    // Merged into its upstream, but the upstream goes too: its commits must be on another branch.
    await expect(repo.deleteBranch('docs/x', { withUpstream: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'unmerged' }),
    });
    git(dir, ['branch', 'docs/copy', 'docs/x']);
    await repo.deleteBranch('docs/x', { withUpstream: true });
    expect(git(dir, ['branch', '--list', 'docs/x']).trim()).toBe('');
  });

  it('carries, stashes or refuses local changes on checkout', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['branch', 'other']);
    git(dir, ['checkout', '-q', 'other']);
    writeFiles(dir, { 'b.md': 'b on other\n' });
    git(dir, ['commit', '-q', '-am', 'b on other']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a edited\n' });
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    const carried = await repo.checkout('other', { localChanges: 'carry' });
    expect(carried.stash).toBeUndefined();
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('a edited\n');
    await repo.checkout('main', { localChanges: 'carry' });
    // carry fails when the change would be overwritten
    writeFiles(dir, { 'b.md': 'b edited on main\n' });
    await expect(repo.checkout('other', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    // stash: changes set aside by sha with a tagged message
    writeFiles(dir, { 'new.md': 'new\n' });
    const stashed = await repo.checkout('other', { localChanges: 'stash' });
    expect(stashed.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(stashed.stash?.message).toMatch(/^GitEdit: Changes set aside on main before switching to other \[[0-9a-f]{8}\]$/);
    expect(await repo.status()).toEqual([]);
    expect(git(dir, ['rev-parse', 'refs/stash'])).toBe(stashed.stash!.oid);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(stashed.stash!.oid);
    expect(readFileSync(nodePath.join(dir, 'b.md'), 'utf8')).toBe('b edited on main\n');
    expect(readFileSync(nodePath.join(dir, 'new.md'), 'utf8')).toBe('new\n');
    expect(await repo.stashes()).toEqual([]);
  });

  it('checkout with stash sets aside a working tree whose only change is a new file', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'new.md': 'only new\n' });
    const stashed = await repo.checkout('other', { localChanges: 'stash' });
    expect(stashed.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.status()).toEqual([]);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(stashed.stash!.oid);
    expect(readFileSync(nodePath.join(dir, 'new.md'), 'utf8')).toBe('only new\n');
    // carry and fail leave new files alone (git carries them).
    writeFiles(dir, { 'other-new.md': 'x\n' });
    expect((await repo.checkout('other', { localChanges: 'fail' })).stash).toBeUndefined();
  });

  it('applies and drops stashes by sha even when other stashes are pushed on top', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'mine\n' });
    const mine = await repo.stashPush('my work');
    expect(mine).toMatchObject({ branch: 'main', gitEdit: true });
    writeFiles(dir, { 'b.md': 'other tool\n' });
    git(dir, ['stash', 'push', '-q', '-m', 'someone else']);
    expect(git(dir, ['stash', 'list']).split('\n')).toHaveLength(2);
    await repo.stashApply!(mine!.oid);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('mine\n');
    await repo.stashDrop!(mine!.oid);
    const left = await repo.stashes();
    expect(left.map((s) => s.message)).toEqual(['someone else']);
    expect(await repo.stashPush('nothing to stash here', { includeUntracked: true }).then(() => 'x')).toBe('x');
  });

  it('tags', async () => {
    const dir = initRepo();
    git(dir, ['tag', 'v1']);
    git(dir, ['tag', '-a', 'v2', '-m', 'release 2']);
    const { repo } = await open(dir);
    const tags = await repo.tags();
    const head = git(dir, ['rev-parse', 'HEAD']);
    expect(tags.map((t) => [t.name, t.annotated, t.target === head])).toEqual([
      ['v1', false, true],
      ['v2', true, true],
    ]);
    expect(tags[1]!.oid).not.toBe(head);
  });
});

describe('change detection (FR-GIT-13)', () => {
  it('detects external commits, checkouts and stashes from git-dir events and buffers own operations', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    const changes: RepoChange[] = [];
    const sub = repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    expect(changes).toEqual([]);
    // an external commit
    writeFiles(dir, { 'a.md': 'b\n' });
    git(dir, ['commit', '-q', '-am', 'external']);
    repo.ingestGitDirEvents!([
      { type: 'update', path: '.git/refs/heads/main' },
      { type: 'update', path: nodePath.join(dir, '.git', 'index') },
      { type: 'create', path: '.git/objects/ab/cdef' },
    ]);
    await waitFor(() => changes.length === 1);
    expect(changes[0]!.kinds).toEqual(expect.arrayContaining(['head', 'index', 'refs']));
    expect(changes[0]!.ownOperation).toBe(false);
    expect(changes[0]!.snapshot.head.oid).toBe(git(dir, ['rev-parse', 'HEAD']));
    // only a new lock file: ignored
    repo.ingestGitDirEvents!([{ type: 'create', path: 'index.lock' }]);
    await new Promise((r) => setTimeout(r, 300));
    expect(changes).toHaveLength(1);
    // own operation: one change flagged ownOperation
    git(dir, ['branch', 'x']);
    await repo.checkout('x', { localChanges: 'fail' });
    await waitFor(() => changes.length === 2);
    expect(changes[1]!.ownOperation).toBe(true);
    expect(changes[1]!.snapshot.head.branch).toBe('x');
    // external stash, detected by polling (no events)
    writeFiles(dir, { 'a.md': 'c\n' });
    git(dir, ['stash', '-q']);
    const c = await repo.refresh!();
    expect(c?.kinds).toEqual(expect.arrayContaining(['refs', 'index']));
    sub.dispose();
  });

  it('a CliRepo that replaces another reports what changed since the other one last reported (continueChangesFrom)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo: first } = await open(dir);
    first.onDidChange(() => {});
    expect(await first.refresh()).toBeNull(); // baseline
    // Another tool switches the branch; the first CliRepo has not reported it (its debounce would run later).
    git(dir, ['checkout', '-q', '-b', 'topic']);

    const { repo: replacement } = await open(dir);
    replacement.continueChangesFrom(first);
    const changes: RepoChange[] = [];
    replacement.onDidChange((e) => changes.push(e));
    const change = await replacement.refresh();
    expect(change?.kinds).toEqual(expect.arrayContaining(['head']));
    expect(change?.snapshot.head.branch).toBe('topic');
    expect(changes).toHaveLength(1);

    // Without it, a new CliRepo starts from the current state: the switch would go unreported.
    git(dir, ['checkout', '-q', 'main']);
    const { repo: fresh } = await open(dir);
    fresh.onDidChange(() => {});
    expect(await fresh.refresh()).toBeNull();
    // A CliRepo that never checked passes nothing on.
    const { repo: unchecked } = await open(dir);
    const { repo: next } = await open(dir);
    next.continueChangesFrom(unchecked);
    next.onDidChange(() => {});
    expect(await next.refresh()).toBeNull();
  });
});

describe('locks (FR-GIT-12)', () => {
  it('retries a held index.lock with backoff, then fails LOCKED (retryable)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir, { lockRetryDelaysMs: [20, 40] });
    writeFiles(dir, { 'a.md': 'b\n' });
    writeFileSync(nodePath.join(dir, '.git', 'index.lock'), '');
    expect((await repo.snapshot()).locks).toEqual(['index']);
    const started = Date.now();
    const err = await repo.stage(['a.md']).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', retryable: true, details: expect.objectContaining({ attempts: 3 }) });
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    // never deletes another tool's lock
    expect(existsSync(nodePath.join(dir, '.git', 'index.lock'))).toBe(true);
    rmSync(nodePath.join(dir, '.git', 'index.lock'));
  });

  it('succeeds when the other process releases the lock during the backoff (default delays)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    setTimeout(() => rmSync(lock), 300);
    await repo.stage(['a.md']);
    expect((await repo.status())[0]).toMatchObject({ index: 'modified' });
  });

  it('retries immediately when the watcher reports the lock was released', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir, { lockRetryDelaysMs: [5000, 5000] });
    writeFiles(dir, { 'a.md': 'b\n' });
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    setTimeout(() => {
      rmSync(lock);
      repo.ingestGitDirEvents!([{ type: 'delete', path: lock }]);
    }, 200);
    const started = Date.now();
    await repo.stage(['a.md']);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('retries at once when the lock was released while git still ran, before the retry began to wait', async () => {
    // On a slow machine git can take longer than the other tool holds the lock: the release is reported while the failed
    // attempt still runs, before the retry waits for one (seen on Windows: the retry waited out its 5 s backoff).
    const dir = initRepo({ 'a.md': 'a\n' });
    const lock = nodePath.join(dir, '.git', 'index.lock');
    const inner = createTestRunner();
    let repo: Awaited<ReturnType<typeof open>>['repo'] | null = null;
    let adds = 0;
    const runner = {
      ...inner,
      async run(command: string, args: readonly string[], o: Parameters<ProcessRunner['run']>[2]) {
        const r = await inner.run(command, args, o);
        if (args.includes('add') && adds++ === 0) {
          rmSync(lock);
          repo!.ingestGitDirEvents!([{ type: 'delete', path: lock }]);
        }
        return r;
      },
    };
    ({ repo } = await open(dir, { lockRetryDelaysMs: [5000, 5000], runner }));
    writeFiles(dir, { 'a.md': 'b\n' });
    writeFileSync(lock, '');
    const started = Date.now();
    await repo.stage(['a.md']);
    expect(adds).toBe(2);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('a.md');
  });
});

describe('safety', () => {
  it('never passes user strings as options', async () => {
    const dir = initRepo({ '-rf.md': 'x\n' });
    const { repo, runner } = await open(dir);
    writeFiles(dir, { '-rf.md': 'y\n', '--force': 'z\n' });
    await repo.stage(['-rf.md', '--force']);
    expect((await repo.status()).map((e) => [e.path, e.index])).toEqual([
      ['--force', 'added'],
      ['-rf.md', 'modified'],
    ]);
    await expect(repo.checkout('--orphan', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.log({ rev: '--all' })[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'INVALID_REF' });
    // every call carries the stable flags
    const gitCalls = runner.calls.filter((c) => !c.args.includes('--version') && c.command !== 'xcode-select');
    expect(gitCalls.length).toBeGreaterThan(2);
    expect(
      gitCalls.every(
        (c) =>
          c.args.slice(0, 14).join(' ') ===
          '-c color.ui=never -c core.quotePath=false -c log.showSignature=false -c core.fsmonitor=false -c protocol.ext.allow=never -c protocol.fd.allow=never -c core.longpaths=true',
      ),
    ).toBe(true);
  });

  it('never runs a core.fsmonitor program from the repository config', async () => {
    // A folder someone else prepared can name any command here; plain `git status` would run it.
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['config', 'core.fsmonitor', 'touch fsmonitor-ran']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'changed\n' });
    expect((await repo.status()).map((e) => e.path)).toEqual(['a.md']);
    expect(existsSync(nodePath.join(dir, 'fsmonitor-ran'))).toBe(false);
  });

  it('works on Windows-style CRLF repos and paths with spaces in the repo root', async () => {
    const dir = initRepo({ 'a.md': 'a\r\nb\r\n' });
    const { repo } = await open(dir);
    expect(await repo.status()).toEqual([]);
    expect(gitTry(dir, ['status', '--porcelain']).stdout).toBe('');
    expect(!isWindows || /^[A-Za-z]:\//.test(repo.location.root)).toBe(true);
  });
});

describe('other operations in progress (FR-GIT-14)', () => {
  it('detects a cherry-pick started elsewhere, resolves and continues it', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-qam', 'topic change']);
    const pick = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main change']);
    expect(gitTry(dir, ['cherry-pick', pick]).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({
      kind: 'cherry-pick',
      incoming: pick,
      oursLabel: 'main',
      theirsLabel: pick.slice(0, 7),
      startedByGitEdit: false,
    });
    await expect(repo.checkout('topic', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.resolve('a.md', { take: 'theirs' });
    const r = await repo.continueOperation();
    expect(r).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('topic change');
  });

  it('detects a revert and aborts it', async () => {
    const dir = initRepo({ 'a.md': 'one\n' });
    writeFiles(dir, { 'a.md': 'two\n' });
    git(dir, ['commit', '-qam', 'two']);
    const two = git(dir, ['rev-parse', 'HEAD']);
    writeFiles(dir, { 'a.md': 'three\n' });
    git(dir, ['commit', '-qam', 'three']);
    expect(gitTry(dir, ['revert', '--no-edit', two]).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'revert', incoming: two });
    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('three\n');
  });

  it('keeps a stash whose apply conflicts and labels the sides', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'stashed\n' });
    const s = await repo.stashPush('mine');
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'committed']);
    await expect(repo.stashApply!(s!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    const c = await repo.conflicts();
    expect(c).toEqual([expect.objectContaining({ path: 'a.md', kind: 'both-modified', oursLabel: 'main', theirsLabel: 'Set-aside changes' })]);
    // The labels git wrote on its marker lines, which tell them from a page's own examples.
    expect(c[0]?.markerLabels).toEqual({ ours: 'Updated upstream', theirs: 'Stashed changes' });
    const lines = readFileSync(nodePath.join(dir, 'a.md'), 'utf8').split('\n');
    expect([lines[0], lines.find((l) => l.startsWith('>>>>>>>'))]).toEqual(['<<<<<<< Updated upstream', '>>>>>>> Stashed changes']);
    await repo.resolve('a.md', { take: 'ours' });
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('committed\n');
  });
});

describe('rebase continue and the watcher option', () => {
  it('continues an externally started rebase step by step', async () => {
    const dir = initRepo({ 'a.md': 'base\n', 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-qam', 'topic 1']);
    writeFiles(dir, { 'b.md': 'topic b\n' });
    git(dir, ['commit', '-qam', 'topic 2']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main 1']);
    git(dir, ['checkout', '-q', 'topic']);
    expect(gitTry(dir, ['rebase', 'main']).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'rebase', oursLabel: 'main', theirsLabel: 'topic', step: { current: 1, total: 2 } });
    await repo.resolve('a.md', { take: 'theirs' });
    const r = await repo.continueOperation();
    expect(r).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['log', '--format=%s', '-3']).split('\n')).toEqual(['topic 2', 'topic 1', 'main 1']);
    expect((await repo.snapshot()).head.branch).toBe('topic');
  });

  it('subscribes to a PAL watcher for .git/ events when one is passed', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    let emit: ((batch: { type: 'create' | 'update' | 'delete'; path: string }[]) => void) | null = null;
    let disposed = false;
    const watcher = {
      watch: async (o: { gitDir: boolean }, cb: typeof emit) => {
        expect(o.gitDir).toBe(true);
        emit = cb;
        return { dispose: () => (disposed = true) };
      },
    };
    const { repo } = await open(dir, { watcher: watcher as never });
    const changes: RepoChange[] = [];
    repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    await new Promise((r) => setTimeout(r, 50));
    git(dir, ['branch', 'b2']);
    emit!([
      { type: 'create', path: '.git/refs/heads/b2' },
      { type: 'update', path: 'docs/a.md' },
    ]);
    await waitFor(() => changes.length === 1);
    expect(changes[0]!.kinds).toEqual(['refs']);
    repo.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(disposed).toBe(true);
  });
});
