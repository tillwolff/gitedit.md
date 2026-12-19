/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProcessRunner, RelPath } from '@gitedit/platform';
import { type OperationMarker } from '../src/index';
import { createTestRunner, git, gitTry, initRepo, openRepo, tempDir, writeFiles } from './helpers/node';
import { open, read, interposingRunner, useRepoCleanup } from './helpers/adversarial';

useRepoCleanup();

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

  // P10.1 of the review of the follow-up commits: the settings of a branch can name an address in place of a remote
  // (`git push -u <address> main` writes that). For a branch with commits git names no upstream then; for one without
  // a commit the engine read the settings itself and handed the address on, with the token in it.
  it('names no upstream when the configured remote is an address and not one of the remotes', async () => {
    const address = 'https://maria:SECRET-token@gitlab.example/acme/handbook.git';
    const dir = tempDir();
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'branch.main.remote', address]);
    git(dir, ['config', 'branch.main.merge', 'refs/heads/main']);
    const { repo } = await open(dir);
    const unborn = await repo.snapshot();
    expect(unborn.head).toMatchObject({ branch: 'main', oid: null });
    expect(unborn.upstream).toBeNull();
    expect(JSON.stringify(unborn)).not.toContain('SECRET');
    // With a commit, git is asked, and it names none either.
    writeFiles(dir, { 'first.md': '# First\n' });
    git(dir, ['add', 'first.md']);
    git(dir, ['commit', '-qm', 'first page']);
    expect(gitTry(dir, ['rev-parse', '--abbrev-ref', 'main@{upstream}']).status).not.toBe(0);
    expect((await repo.snapshot()).upstream).toBeNull();
    // A branch of this repository as the upstream (`.`) still counts.
    const local = tempDir();
    git(local, ['init', '-q', '-b', 'main']);
    git(local, ['config', 'branch.main.remote', '.']);
    git(local, ['config', 'branch.main.merge', 'refs/heads/other']);
    expect((await (await open(local)).repo.snapshot()).upstream).toEqual({ name: 'other', remote: '', ahead: 0, behind: 0, gone: true });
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
