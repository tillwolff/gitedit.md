import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createNetServer, type Socket } from 'node:net';
import * as nodePath from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import {
  ASKPASS_CLIENT_SOURCE,
  askpassEnv,
  askpassLauncherScript,
  checkChosenGit,
  handleAskpassRequest,
  isGitProgramName,
  type AskpassCallbacks,
  type OperationMarker,
} from '../src/index';
import { cleanupTempDirs, createTestRunner, git, gitTry, initRepo, isWindows, makeEngine, openRepo, tempDir, writeFiles } from './helpers/node';

const disposables: { dispose(): void }[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const d of disposables) d.dispose();
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  await cleanupTempDirs();
});

async function open(dir: string, o: Parameters<typeof openRepo>[1] = {}) {
  const r = await openRepo(dir, o);
  disposables.push(r.repo);
  return r;
}

describe('finding git (IMPLEMENTATION 3.7, Q-02)', () => {
  it('finds the system git on the login-shell PATH and reports capabilities', async () => {
    const { engine } = makeEngine();
    const g = await engine.probe();
    expect(g).toMatchObject({ source: 'login-shell-path', supported: true, bundledFallback: 'deferred' });
    expect(g.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(g.display).toBe(`git ${g.version} (system)`);
    const caps = await engine.capabilities();
    expect(caps).toMatchObject({
      engine: 'git-cli',
      version: g.display,
      hooks: true,
      credentialHelpers: true,
      rebase: 'native',
      renames: 'git',
      externalWriters: true,
    });
  });

  it('prefers the settings path and falls back when it is invalid', async () => {
    const real = (await makeEngine().engine.probe()).path;
    expect(await makeEngine({ gitPath: real }).engine.probe()).toMatchObject({ source: 'settings', path: real });
    expect(await makeEngine({ gitPath: nodePath.join(tempDir(), 'git.exe') }).engine.probe()).toMatchObject({ source: 'login-shell-path' });
  });

  it('uses well-known locations when PATH has no git, and fails with GIT_NOT_FOUND when there is none', async () => {
    const base = createTestRunner();
    const real = (await makeEngine().engine.probe()).path;
    const noPath: ProcessRunner = { run: base.run, spawn: base.spawn, which: async () => null };
    expect(await makeEngine({ runner: noPath, wellKnownPaths: ['/nope/git', real] }).engine.probe()).toMatchObject({ source: 'well-known', path: real });
    await expect(makeEngine({ runner: noPath, wellKnownPaths: ['/nope/git'] }).engine.probe()).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      details: expect.objectContaining({ bundledFallback: 'deferred' }),
    });
  });

  it('reports old gits as unsupported and refuses to open repositories with them (GIT_TOO_OLD)', async () => {
    const base = createTestRunner();
    const old: ProcessRunner = {
      ...base,
      which: base.which,
      spawn: base.spawn,
      run: async (cmd, args, o) =>
        args[0] === '--version'
          ? { exitCode: 0, signal: null, stdout: new TextEncoder().encode('git version 2.30.1\n'), stderr: '', durationMs: 1 }
          : base.run(cmd, args, o),
    };
    const { engine } = makeEngine({ runner: old, wellKnownPaths: [] });
    expect(await engine.probe()).toMatchObject({ version: '2.30.1', supported: false });
    await expect(engine.discover(initRepo())).rejects.toMatchObject({ code: 'GIT_TOO_OLD' });
  });

  it('tells the git program by its file name (Settings > Git "Choose…")', () => {
    expect(isGitProgramName('C:\\Program Files\\Git\\cmd\\git.exe', 'win')).toBe(true);
    expect(isGitProgramName('C:/tools/GIT.EXE', 'win')).toBe(true);
    expect(isGitProgramName('C:\\tools\\git', 'win')).toBe(false);
    expect(isGitProgramName('C:\\tools\\gitk.exe', 'win')).toBe(false);
    expect(isGitProgramName('C:\\tools\\git.exe.lnk', 'win')).toBe(false);
    expect(isGitProgramName('C:\\Windows\\System32\\cmd.exe', 'win')).toBe(false);
    expect(isGitProgramName('/usr/bin/git', 'linux')).toBe(true);
    expect(isGitProgramName('/usr/bin/Git', 'linux')).toBe(false);
    expect(isGitProgramName('/usr/bin/git.exe', 'linux')).toBe(false);
    expect(isGitProgramName('/usr/bin/git-upload-pack', 'linux')).toBe(false);
    expect(isGitProgramName('/usr/bin/git/', 'linux')).toBe(false);
    expect(isGitProgramName('/opt/homebrew/bin/Git', 'mac')).toBe(true);
    expect(isGitProgramName('/bin/sh', 'mac')).toBe(false);
    expect(isGitProgramName('/x/git.exe', 'other')).toBe(true);
    expect(isGitProgramName('/x/git', undefined)).toBe(true);
  });

  it('checks a chosen git program: the real git passes; other programs never start; not git, too old and the Xcode stub fail', async () => {
    const base = createTestRunner();
    const os = isWindows ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
    const real = (await makeEngine().engine.probe()).path;
    expect(await checkChosenGit({ runner: base, path: real, os, cwd: tempDir() })).toMatchObject({
      path: real,
      source: 'settings',
      supported: true,
      display: expect.stringMatching(/^git \d+\.\d+/),
    });

    // A runner that records what it starts and answers `--version` as told.
    const started: string[] = [];
    const answering = (answer: { exitCode: number; stdout: string } | null): ProcessRunner => ({
      which: base.which,
      spawn: base.spawn,
      run: async (cmd, args, o) => {
        started.push([cmd, ...args].join(' '));
        if (answer === null) return base.run(cmd, args, o);
        if (cmd === 'xcode-select') return { exitCode: 2, signal: null, stdout: new Uint8Array(), stderr: 'no developer tools', durationMs: 1 };
        return { exitCode: answer.exitCode, signal: null, stdout: new TextEncoder().encode(answer.stdout), stderr: '', durationMs: 1 };
      },
    });
    const gitPath = isWindows ? 'C:\\tools\\git.exe' : '/opt/tools/git';

    // Not named git: never started.
    await expect(checkChosenGit({ runner: answering(null), path: process.execPath, os })).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      message: expect.stringContaining('is not git. Choose the file named git'),
      details: { reason: 'name' },
    });
    expect(started).toEqual([]);

    // Named git, but a text file or missing: it does not run.
    const dir = tempDir();
    const textFile = nodePath.join(dir, isWindows ? 'git.exe' : 'git');
    writeFileSync(textFile, 'not a program\n');
    await expect(checkChosenGit({ runner: base, path: textFile, os, cwd: dir })).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      details: { reason: 'not-git' },
    });
    await expect(checkChosenGit({ runner: base, path: nodePath.join(dir, 'gone', isWindows ? 'git.exe' : 'git'), os, cwd: dir })).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      details: { reason: 'not-git' },
    });

    // Runs, but is not git (another program's version text, a failing exit code).
    await expect(checkChosenGit({ runner: answering({ exitCode: 0, stdout: 'v22.18.0\n' }), path: gitPath, os })).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
      details: { reason: 'not-git' },
    });
    await expect(checkChosenGit({ runner: answering({ exitCode: 1, stdout: 'git version 2.47.1\n' }), path: gitPath, os })).rejects.toMatchObject({
      code: 'GIT_NOT_FOUND',
    });

    // Too old, and exactly the minimum.
    await expect(checkChosenGit({ runner: answering({ exitCode: 0, stdout: 'git version 2.38.5\n' }), path: gitPath, os })).rejects.toMatchObject({
      code: 'GIT_TOO_OLD',
      message: 'This is git 2.38.5. GitEdit needs git 2.39 or newer.',
      details: { path: gitPath, version: '2.38.5' },
    });
    expect(await checkChosenGit({ runner: answering({ exitCode: 0, stdout: 'git version 2.39.0.windows.1\n' }), path: gitPath, os })).toMatchObject({
      version: '2.39.0',
      supported: true,
    });

    // macOS: /usr/bin/git without the Command Line Tools is the stub; it is not started (it would open an install dialog).
    started.length = 0;
    const stub = checkChosenGit({ runner: answering({ exitCode: 0, stdout: 'git version 2.39.5\n' }), path: '/usr/bin/git', os: 'mac' });
    await expect(stub).rejects.toMatchObject({ code: 'GIT_NOT_FOUND', details: { reason: 'xcode' } });
    expect(started).toEqual(['xcode-select -p']);
  });

  it('keeps the markers of operations GitEdit started for engines that share them (the host switching git programs)', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-q', '-am', 'topic']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-q', '-am', 'main']);
    const markers = new Map<string, OperationMarker>();
    const first = await open(dir, { markers });
    expect((await first.repo.merge('topic')).outcome).toBe('conflicts');
    const second = await open(dir, { markers });
    expect(await second.repo.operation()).toMatchObject({ kind: 'merge', startedByGitEdit: true, theirsLabel: 'topic' });
    const unrelated = await open(dir);
    expect(await unrelated.repo.operation()).toMatchObject({ kind: 'merge', startedByGitEdit: false });
  });
});

describe('locating repositories (FR-REPO-01)', () => {
  it('discovers the worktree root from a subfolder, returns null outside repositories', async () => {
    const dir = initRepo({ 'docs/a.md': 'a\n' });
    const { engine } = makeEngine();
    const loc = await engine.discover(nodePath.join(dir, 'docs'));
    expect(loc).toMatchObject({ isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' });
    expect(nodePath.resolve(loc!.root)).toBe(nodePath.resolve(dir));
    expect(nodePath.resolve(loc!.gitDir)).toBe(nodePath.resolve(dir, '.git'));
    expect(await engine.discover(tempDir())).toBeNull();
    expect(await engine.discover(nodePath.join(tempDir(), 'missing'))).toBeNull();
  });

  it('handles bare repositories and the inside of a .git folder', async () => {
    const bare = tempDir();
    git(bare, ['init', '-q', '--bare']);
    const { engine } = makeEngine();
    expect(await engine.discover(bare)).toMatchObject({ isBare: true });
    const dir = initRepo();
    const inside = await engine.discover(nodePath.join(dir, '.git'));
    expect(nodePath.resolve(inside!.root)).toBe(nodePath.resolve(dir));
  });

  it('reports dubious ownership as a typed error (Q-19)', async () => {
    const dir = initRepo();
    const { engine } = makeEngine({ env: { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } });
    await expect(engine.discover(dir)).rejects.toMatchObject({ code: 'DUBIOUS_OWNERSHIP' });
  });

  it('separates per-worktree and common git dirs in linked worktrees', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const wt = nodePath.join(tempDir(), 'wt');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature', wt]);
    const { repo, loc } = await open(wt);
    expect(loc.isLinkedWorktree).toBe(true);
    expect(nodePath.resolve(loc.commonDir)).toBe(nodePath.resolve(dir, '.git'));
    expect(nodePath.resolve(loc.gitDir)).toBe(nodePath.resolve(dir, '.git', 'worktrees', 'wt'));
    const snap = await repo.snapshot();
    expect(snap.head.branch).toBe('feature');
    writeFiles(wt, { 'a.md': 'changed in worktree\n' });
    expect((await repo.status()).map((e) => e.path)).toEqual(['a.md']);
    await repo.stage(['a.md']);
    const c = await repo.commit({ message: 'from worktree' });
    expect(git(dir, ['rev-parse', 'feature'])).toBe(c.oid);
    // the main worktree is unaffected; an operation there is not an operation here
    const { repo: main } = await open(dir);
    expect((await main.snapshot()).head.branch).toBe('main');
    writeFiles(dir, { 'a.md': 'main side\n' });
    git(dir, ['commit', '-qam', 'main side']);
    expect(gitTry(dir, ['merge', 'feature']).status).not.toBe(0);
    expect((await main.operation())?.kind).toBe('merge');
    expect(await repo.operation()).toBeNull();
    expect((await main.snapshot()).fingerprint).not.toBe((await repo.snapshot()).fingerprint);
    await main.abortOperation();
    expect(await main.operation()).toBeNull();
  });

  it('initializes repositories with the default or a chosen branch', async () => {
    const { engine } = makeEngine();
    const a = await engine.init(nodePath.join(tempDir(), 'new repo'));
    expect(a.isBare).toBe(false);
    expect(git(a.root, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main');
    const b = await engine.init(nodePath.join(tempDir(), 'b'), { initialBranch: 'docs' });
    expect(git(b.root, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/docs');
    await expect(engine.init(nodePath.join(tempDir(), 'c'), { initialBranch: 'bad..name' })).rejects.toMatchObject({ code: 'INVALID_REF' });
  });

  it('clones with progress (FR-REPO-02)', async () => {
    const src = initRepo({ 'docs/a.md': 'a\n' });
    const bare = nodePath.join(tempDir(), 'remote.git');
    git(src, ['clone', '-q', '--bare', src, bare]);
    const { engine } = makeEngine();
    const dest = nodePath.join(tempDir(), 'clone');
    const task = engine.clone(bare, dest, { branch: 'main' });
    const loc = await task.result;
    expect(task.title).toBe('Cloning remote');
    expect(task.state.get()).toBe('succeeded');
    expect(readFileSync(nodePath.join(loc.root, 'docs/a.md'), 'utf8')).toBe('a\n');
    await expect(engine.clone('--upload-pack=evil', nodePath.join(tempDir(), 'x')).result).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/** A bare remote plus two clones ("mine" opened in the engine, "theirs" as another user). */
function remoteSetup() {
  const seed = initRepo({ 'docs/a.md': 'one\ntwo\nthree\n', 'docs/b.md': 'b\n' });
  const root = tempDir();
  const bare = nodePath.join(root, 'origin.git');
  git(seed, ['clone', '-q', '--bare', seed, bare]);
  const mine = nodePath.join(root, 'mine');
  const theirs = nodePath.join(root, 'theirs');
  git(root, ['clone', '-q', bare, mine]);
  git(root, ['clone', '-q', bare, theirs]);
  return { bare, mine, theirs };
}

describe('remotes (FR-GIT-03)', () => {
  it('counts a fresh clone as fetched when it was made (clone writes no FETCH_HEAD)', async () => {
    const before = Date.now() - 5000;
    const { mine } = remoteSetup();
    const { repo } = await open(mine);
    const cloned = (await repo.snapshot()).lastFetchedAt;
    expect(cloned).toBeGreaterThan(before);
    expect(cloned).toBeLessThanOrEqual(Date.now() + 1000);
    // A repository with a remote it never read from has not fetched.
    const local = initRepo();
    git(local, ['remote', 'add', 'origin', mine]);
    expect((await (await open(local)).repo.snapshot()).lastFetchedAt).toBeNull();
  });

  it('fetches, shows behind counts and pulls fast-forward', async () => {
    const { mine, theirs } = remoteSetup();
    writeFiles(theirs, { 'docs/b.md': 'b2\n' });
    git(theirs, ['commit', '-qam', 'theirs 1']);
    git(theirs, ['push', '-q']);
    const { repo } = await open(mine);
    const progress: string[] = [];
    const f = await repo.fetch({ onProgress: (p) => progress.push(p.phase) });
    expect(f.remote).toBe('origin');
    expect(f.updatedRefs).toEqual([{ ref: 'refs/remotes/origin/main', from: expect.any(String), to: git(theirs, ['rev-parse', 'HEAD']) }]);
    const snap = await repo.snapshot();
    expect(snap.upstream).toMatchObject({ name: 'origin/main', remote: 'origin', ahead: 0, behind: 1, gone: false });
    expect(snap.lastFetchedAt).toBeGreaterThan(0);
    const p = await repo.pull({ strategy: 'merge' });
    expect(p).toMatchObject({ outcome: 'fast-forward', strategy: 'merge', head: git(theirs, ['rev-parse', 'HEAD']) });
    expect(await repo.pull({ strategy: 'merge' })).toMatchObject({ outcome: 'up-to-date' });
    expect(await repo.remotes()).toEqual([{ name: 'origin', fetchUrl: expect.any(String), pushUrl: expect.any(String) }]);
    expect(await repo.remoteUrl!()).toBe((await repo.remotes())[0]!.fetchUrl);
  });

  it('merges or rebases divergent history; the user git config wins (Q-18)', async () => {
    const { mine, theirs } = remoteSetup();
    writeFiles(theirs, { 'docs/b.md': 'b2\n' });
    git(theirs, ['commit', '-qam', 'theirs 1']);
    git(theirs, ['push', '-q']);
    writeFiles(mine, { 'docs/a.md': 'one\ntwo\nthree\nfour\n' });
    git(mine, ['commit', '-qam', 'mine 1']);
    const { repo } = await open(mine);
    const merged = await repo.pull({ strategy: 'merge' });
    expect(merged.outcome).toBe('merged');
    expect(git(mine, ['rev-list', '--parents', '-n1', 'HEAD']).split(' ')).toHaveLength(3);
    // next round: user config pull.rebase=true wins over the requested merge strategy
    writeFiles(theirs, { 'docs/b.md': 'b3\n' });
    git(theirs, ['commit', '-qam', 'theirs 2']);
    git(theirs, ['push', '-q']);
    writeFiles(mine, { 'docs/a.md': 'one\ntwo\nthree\nfour\nfive\n' });
    git(mine, ['commit', '-qam', 'mine 2']);
    git(mine, ['config', 'pull.rebase', 'true']);
    const rebased = await repo.pull({ strategy: 'merge' });
    expect(rebased).toMatchObject({ outcome: 'rebased', strategy: 'rebase' });
    expect(git(mine, ['log', '-1', '--format=%s'])).toBe('mine 2');
  });

  it('reports pull conflicts as an operation in progress', async () => {
    const { mine, theirs } = remoteSetup();
    writeFiles(theirs, { 'docs/a.md': 'theirs\n' });
    git(theirs, ['commit', '-qam', 'theirs']);
    git(theirs, ['push', '-q']);
    writeFiles(mine, { 'docs/a.md': 'mine\n' });
    git(mine, ['commit', '-qam', 'mine']);
    const { repo } = await open(mine);
    const r = await repo.pull({ strategy: 'merge' });
    expect(r.outcome).toBe('conflicts');
    expect(r.conflicts).toEqual([expect.objectContaining({ path: 'docs/a.md', kind: 'both-modified', oursLabel: 'main', theirsLabel: 'origin/main' })]);
    await expect(repo.pull({ strategy: 'merge' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.abortOperation();
    await expect(repo.pull({ strategy: 'ff-only' })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
  });

  it('never pushes a branch onto a branch of another name it tracks: it is published under its own name', async () => {
    // Regression (critical): `docs/fix` made from `origin/main` (and so tracking it) was pushed onto main.
    const { bare, mine } = remoteSetup();
    const { repo } = await open(mine);
    const mainBefore = git(bare, ['rev-parse', 'main']).trim();
    git(mine, ['checkout', '-q', '-b', 'docs/fix', '--track', 'origin/main']);
    writeFiles(mine, { 'docs/fix.md': 'fix\n' });
    await repo.stage(['docs/fix.md']);
    await repo.commit({ message: 'fix' });
    expect((await repo.snapshot()).upstream).toMatchObject({ name: 'origin/main' });
    const r = await repo.push();
    expect(r).toMatchObject({ remote: 'origin', ref: 'refs/heads/docs/fix', outcome: 'created' });
    expect(git(bare, ['rev-parse', 'main']).trim()).toBe(mainBefore);
    expect(git(bare, ['log', '-1', '--format=%s', 'docs/fix']).trim()).toBe('fix');
    expect((await repo.snapshot()).upstream).toMatchObject({ name: 'origin/docs/fix', ahead: 0 });
  });

  it('pushes new branches with upstream, rejects non-fast-forward and forwards remote messages', async () => {
    const { bare, mine, theirs } = remoteSetup();
    const { repo } = await open(mine);
    await repo.createBranch('docs/new');
    await repo.checkout('docs/new', { localChanges: 'fail' });
    writeFiles(mine, { 'docs/n.md': 'n\n' });
    await repo.stage(['docs/n.md']);
    await repo.commit({ message: 'new page' });
    writeFileSync(
      nodePath.join(bare, 'hooks', 'pre-receive'),
      '#!/bin/sh\necho "Create a pull request for docs/new:"\necho "  https://example.com/pull/new"\nexit 0\n',
      { mode: 0o755 },
    );
    const created = await repo.push({ setUpstream: true });
    expect(created).toMatchObject({ remote: 'origin', ref: 'refs/heads/docs/new', outcome: 'created' });
    expect(created.remoteMessages).toEqual(['Create a pull request for docs/new:', '  https://example.com/pull/new']);
    expect((await repo.snapshot()).upstream).toMatchObject({ name: 'origin/docs/new', ahead: 0, behind: 0 });
    expect(await repo.push()).toMatchObject({ outcome: 'up-to-date' });
    // someone else pushes to the same branch
    git(theirs, ['fetch', '-q']);
    git(theirs, ['checkout', '-q', 'docs/new']);
    writeFiles(theirs, { 'docs/n.md': 'theirs\n' });
    git(theirs, ['commit', '-qam', 'theirs']);
    git(theirs, ['push', '-q']);
    writeFiles(mine, { 'docs/n.md': 'mine\n' });
    await repo.stage(['docs/n.md']);
    await repo.commit({ message: 'mine' });
    await expect(repo.push()).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    await repo.fetch();
    // --force-if-includes: a fetch alone does not authorize overwriting commits this branch never saw.
    await expect(repo.push({ forceWithLease: true })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    expect(git(bare, ['log', '-1', '--format=%s', 'docs/new']).trim()).toBe('theirs');
    // after integrating the remote tip locally (here: reset onto it and rewrite it) the forced push is allowed
    git(mine, ['reset', '-q', '--hard', 'origin/docs/new']);
    writeFiles(mine, { 'docs/n.md': 'rewritten\n' });
    git(mine, ['commit', '-q', '--amend', '-am', 'rewritten']);
    expect(await repo.push({ forceWithLease: true })).toMatchObject({ outcome: 'pushed' });
    expect(git(bare, ['log', '-1', '--format=%s', 'docs/new']).trim()).toBe('rewritten');
    // a server-side rule rejects the push
    writeFileSync(nodePath.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "GH006: Protected branch update failed for refs/heads/docs/new."\nexit 1\n', {
      mode: 0o755,
    });
    writeFiles(mine, { 'docs/n.md': 'mine 2\n' });
    await repo.stage(['docs/n.md']);
    await repo.commit({ message: 'mine 2' });
    await expect(repo.push()).rejects.toMatchObject({
      code: 'PROTECTED_BRANCH',
      details: expect.objectContaining({ remoteMessages: ['GH006: Protected branch update failed for refs/heads/docs/new.'] }),
    });
    writeFileSync(nodePath.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "no"\nexit 1\n', { mode: 0o755 });
    await expect(repo.push()).rejects.toMatchObject({ code: 'REMOTE_REJECTED' });
  });

  it('deletes a branch on the remote, also one someone deleted there already (FR-GIT-04)', async () => {
    const { bare, mine, theirs } = remoteSetup();
    git(theirs, ['push', '-q', 'origin', 'HEAD:refs/heads/docs/old', 'HEAD:refs/heads/docs/gone', 'HEAD:refs/heads/docs/kept']);
    const { repo } = await open(mine);
    await repo.fetch();
    expect(await repo.deleteRemoteBranch('origin/docs/old')).toMatchObject({ remote: 'origin', ref: 'refs/heads/docs/old', outcome: 'deleted' });
    expect(git(bare, ['branch', '--list', 'docs/*']).trim().split(/\s+/)).toEqual(['docs/gone', 'docs/kept']);
    const remoteNames = async () => (await repo.branches({ includeRemote: true })).filter((b) => b.kind === 'remote').map((b) => b.name);
    expect(await remoteNames()).not.toContain('origin/docs/old');
    // Someone else deleted it first: only the stale remote-tracking branch goes.
    git(theirs, ['push', '-q', 'origin', '--delete', 'docs/gone']);
    expect(await repo.deleteRemoteBranch('origin/docs/gone')).toMatchObject({ outcome: 'already-gone' });
    expect(await remoteNames()).not.toContain('origin/docs/gone');
    // The remote's default branch, unknown names and refused deletions fail typed; nothing is deleted.
    await expect(repo.deleteRemoteBranch('origin/main')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: expect.objectContaining({ reason: 'default-branch' }),
    });
    // Also without `origin/HEAD` (a remote that was added and fetched, not cloned): the remote's own HEAD says.
    git(mine, ['remote', 'set-head', 'origin', '-d']);
    await expect(repo.deleteRemoteBranch('origin/main')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: expect.objectContaining({ reason: 'default-branch' }),
    });
    expect(git(bare, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).trim()).toMatch(/^[0-9a-f]{40}$/);
    await expect(repo.deleteRemoteBranch('origin/docs/old')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.deleteRemoteBranch('upstream/docs/kept')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.deleteRemoteBranch('origin/--all')).rejects.toMatchObject({ code: 'INVALID_REF' });
    writeFileSync(nodePath.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "GH006: Protected branch update failed for refs/heads/docs/kept."\nexit 1\n', {
      mode: 0o755,
    });
    await expect(repo.deleteRemoteBranch('origin/docs/kept')).rejects.toMatchObject({ code: 'PROTECTED_BRANCH' });
    expect(git(bare, ['branch', '--list', 'docs/kept']).trim()).toBe('docs/kept');
    expect(await remoteNames()).toContain('origin/docs/kept');
  });

  it('checks out a remote branch as a new tracking branch', async () => {
    const { mine, theirs } = remoteSetup();
    git(theirs, ['checkout', '-q', '-b', 'release/3.2']);
    git(theirs, ['push', '-q', '-u', 'origin', 'release/3.2']);
    const { repo } = await open(mine);
    await repo.fetch();
    const remote = (await repo.branches({ includeRemote: true })).filter((b) => b.kind === 'remote').map((b) => [b.name, b.remote]);
    expect(remote).toEqual([
      ['origin/main', 'origin'],
      ['origin/release/3.2', 'origin'],
    ]);
    const r = await repo.checkout('origin/release/3.2', { localChanges: 'fail' });
    expect(r).toMatchObject({ branch: 'release/3.2', createdFrom: 'origin/release/3.2' });
    const local = (await repo.branches()).find((b) => b.name === 'release/3.2');
    expect(local).toMatchObject({ isCurrent: true, upstream: { name: 'origin/release/3.2', ahead: 0, behind: 0 } });
  });
});

/** An HTTP server that accepts connections and never answers (to test cancellation). */
async function hangingServer(): Promise<{ url: string; sockets: Set<Socket>; requests: IncomingMessage[] }> {
  const sockets = new Set<Socket>();
  const requests: IncomingMessage[] = [];
  const server = createHttpServer((req) => {
    requests.push(req);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/acme/platform.git`, sockets, requests };
}

/** An HTTP server that always asks for Basic credentials. */
async function authServer(): Promise<{ url: string; authHeaders: string[] }> {
  const authHeaders: string[] = [];
  const server = createHttpServer((req, res) => {
    if (req.headers.authorization) authHeaders.push(req.headers.authorization);
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitEdit test"', 'Content-Type': 'text/plain' });
    res.end('Unauthorized');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/acme/platform.git`, authHeaders };
}

/**
 * Waits for a precondition, such as git having connected. Generous on purpose: on a loaded Windows runner starting git
 * and its remote helper took over 5 s once. Timings that matter (how fast a cancel lands) are asserted separately.
 */
async function waitFor(cond: () => boolean, ms = 60_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('cancellation (AbortSignal kills the process tree)', () => {
  it('cancels a hanging fetch and push', async () => {
    const srv = await hangingServer();
    const dir = initRepo();
    git(dir, ['remote', 'add', 'slow', srv.url]);
    const { repo, runner } = await open(dir);
    for (const op of ['fetch', 'push'] as const) {
      const ac = new AbortController();
      const p = op === 'fetch' ? repo.fetch({ remote: 'slow', signal: ac.signal }) : repo.push({ remote: 'slow', signal: ac.signal });
      await waitFor(() => srv.sockets.size > 0);
      const started = Date.now();
      ac.abort();
      await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(Date.now() - started).toBeLessThan(3000);
      // the remote helper child (git-remote-http) died with git: its connection closes
      await waitFor(() => srv.sockets.size === 0);
    }
    expect(runner.killed.length).toBeGreaterThanOrEqual(2);
  });

  it('cancels a clone and removes the partial destination', async () => {
    const srv = await hangingServer();
    const { engine } = makeEngine();
    const dest = nodePath.join(tempDir(), 'partial');
    const task = engine.clone(srv.url, dest);
    await waitFor(() => srv.sockets.size > 0);
    task.cancel();
    await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(task.state.get()).toBe('cancelled');
    await waitFor(() => !existsSync(dest));
  });
});

describe('credentials (FR-REPO-03)', () => {
  it('fails cleanly with AUTH_REQUIRED when no helper or askpass can answer', async () => {
    const srv = await authServer();
    const dir = initRepo();
    git(dir, ['remote', 'add', 'private', srv.url]);
    const { repo } = await open(dir);
    await expect(repo.fetch({ remote: 'private' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('answers git prompts through the askpass bridge and reports rejected credentials as AUTH_FAILED', async () => {
    const srv = await authServer();
    const dir = initRepo();
    git(dir, ['remote', 'add', 'private', srv.url]);
    const bridgeDir = tempDir('ge-ask-');
    const launcher = nodePath.join(bridgeDir, 'askpass.sh');
    const client = nodePath.join(bridgeDir, 'askpass-main.js');
    writeFileSync(launcher, askpassLauncherScript(), { mode: 0o755 });
    writeFileSync(client, ASKPASS_CLIENT_SOURCE);
    const token = 'tok-123';
    const pipe = isWindows ? `\\\\.\\pipe\\gitedit-askpass-${process.pid}-${Date.now()}` : nodePath.join(bridgeDir, 'ask.sock');
    const asked: { field: string; host: string }[] = [];
    const callbacks: AskpassCallbacks = {
      onCredentialRequest: async (r) => {
        asked.push({ field: r.field, host: r.host });
        return r.field === 'username' ? 'alice' : 's3cret';
      },
    };
    const sock = createNetServer((c) => {
      let buf = '';
      c.setEncoding('utf8');
      c.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        void handleAskpassRequest(buf.slice(0, i), token, callbacks).then((line) => c.end(line));
      });
    });
    await new Promise<void>((r) => sock.listen(pipe, r));
    try {
      const env = askpassEnv({ launcherPath: launcher, nodePath: process.execPath, clientPath: client, pipe, token });
      const { repo } = await open(dir, { env });
      await expect(repo.fetch({ remote: 'private' })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
      const host = new URL(srv.url).host;
      expect(asked).toEqual([
        { field: 'username', host },
        { field: 'password', host },
      ]);
      expect(srv.authHeaders).toContain(`Basic ${Buffer.from('alice:s3cret').toString('base64')}`);
      // a wrong token is refused without calling back
      expect(await handleAskpassRequest(JSON.stringify({ token: 'nope', prompt: "Username for 'https://x': " }), token, callbacks)).toBe('{"refused":true}\n');
    } finally {
      await new Promise((r) => sock.close(r));
    }
  });
});

describe('fixture repositories need git only', () => {
  it('runs hooks with the repository PATH (husky-style hooksPath)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    mkdirSync(nodePath.join(dir, '.husky'));
    writeFileSync(nodePath.join(dir, '.husky', 'pre-commit'), '#!/bin/sh\necho "husky ran"\n', { mode: 0o755 });
    git(dir, ['config', 'core.hooksPath', '.husky']);
    const { repo } = await open(dir);
    expect((await repo.identity()).hooks).toEqual(['pre-commit']);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    expect((await repo.commit({ message: 'x' })).hooks).toEqual([{ name: 'pre-commit', output: 'husky ran' }]);
  });
});
