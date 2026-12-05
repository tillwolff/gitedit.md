import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import type { GitProgramState, HostEvents } from '@gitedit/platform-electron';
import { createJsonAppDataStore, createNodeProcessRunner } from '@gitedit/platform-node';
import type { HostCore } from '../src/host/host-api';
import { GIT_PROGRAM_KEY, readChosenGit } from '../src/host/git-program';
import { connect, connectMain, enc, git, isolateGit, makeCore, tempDir, waitFor, type Client, type MainClient } from './helpers';

/**
 * Settings > Git end to end in the host core (IMPLEMENTATION 3.7 "Finding git"): the git program comes from discovery
 * or from a file main's dialog picked (`setGitProgram`, main-only, checked before it is kept in the host's private
 * store); the renderer's `settings.gitPath` is never run; a change applies without a restart (new engines at once,
 * open repositories at their first call after their running calls). The real git on PATH does the work; a recording
 * runner tells which executable each call started, maps an "alias" path to the real git (a second git program) and
 * fakes the version of an old one.
 */
const isWin = process.platform === 'win32';
const exe = isWin ? 'git.exe' : 'git';

interface Run {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

const norm = (p: string) => {
  const s = resolve(p).replace(/\\/g, '/');
  return isWin ? s.toLowerCase() : s;
};

let cleanup: () => Promise<void>;
let tmp: string;
let ud: string;
let repoDir: string;
let realGit: string;
/** A second git program: runs the real git under another path. */
let alias: string;
/** A git program that reports 2.30.1. */
let oldGit: string;
const runs: Run[] = [];
/** Holds the next `git status` of a repository until released (a call that is still running). */
let holdStatus: Promise<void> | null = null;
let core: HostCore;
let main: MainClient;
let ui: Client;
let worker: Client;
const events: GitProgramState[] = [];
const workerEvents: GitProgramState[] = [];
let repoId: string;

function recordingRunner(): ProcessRunner {
  const base = createNodeProcessRunner({ loginShellPath: true });
  const target = (cmd: string) => (norm(cmd) === norm(alias) ? realGit : cmd);
  return {
    which: (c) => base.which(c),
    async run(cmd, args, o) {
      runs.push({ cmd, args, cwd: o.cwd });
      if (norm(cmd) === norm(oldGit) && args[0] === '--version') {
        return { exitCode: 0, signal: null, stdout: enc('git version 2.30.1\n'), stderr: '', durationMs: 1 };
      }
      if (holdStatus && args.includes('status') && norm(o.cwd) === norm(repoDir)) {
        const hold = holdStatus;
        holdStatus = null;
        await hold;
      }
      return base.run(target(cmd), args, o);
    },
    spawn(cmd, args, o) {
      runs.push({ cmd, args, cwd: o.cwd });
      return base.spawn(target(cmd), args, o);
    },
  };
}

/** Executables of the git calls made in the repository since `mark` (probes and version checks run elsewhere). */
const repoCmds = (mark: number) =>
  runs
    .slice(mark)
    .filter((r) => norm(r.cwd) === norm(repoDir))
    .map((r) => norm(r.cmd));
const everStarted = (path: string) => runs.some((r) => norm(r.cmd) === norm(path));

async function start(): Promise<void> {
  core = makeCore(ud, { runner: recordingRunner() });
  main = connectMain(core, { async trashItem() {} });
  ui = connect(core, { purpose: 'host', windowId: 1 });
  worker = connect(core, { purpose: 'host:workspace-worker', windowId: 1 });
  ui.on('git-program', (s) => void events.push(s));
  worker.on('git-program', (s) => void workerEvents.push(s));
  await core.ready;
}

async function stop(): Promise<void> {
  ui?.close();
  worker?.close();
  main?.close();
  await core?.dispose();
}

async function openRepo(): Promise<void> {
  await main.remote.allowRepositoryFolders([repoDir]);
  repoId = (await ui.remote.openRepository(repoDir)).repoId;
}

beforeAll(async () => {
  const t = await tempDir('gdg-');
  cleanup = t.cleanup;
  tmp = t.dir;
  await isolateGit(tmp);
  repoDir = join(tmp, 'repo');
  await mkdir(repoDir);
  git(repoDir, ['init', '-q', '-b', 'main']);
  await writeFile(join(repoDir, 'README.md'), '# Docs\n');
  await mkdir(join(repoDir, 'docs'));
  await writeFile(join(repoDir, 'docs', 'a.md'), '# A\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'initial']);
  const onPath = await createNodeProcessRunner({ loginShellPath: true }).which('git');
  if (!onPath) throw new Error('These tests need git on PATH.');
  realGit = onPath;
  alias = resolve(tmp, 'other-git', 'bin', exe);
  oldGit = resolve(tmp, 'old-git', exe);
  ud = join(tmp, 'ud');
  // An older build kept the renderer's `settings.gitPath` in app data, and the host ran it at start-up.
  await createJsonAppDataStore(join(ud, 'app-data')).set('settings', { theme: 'dark', gitPath: alias });
  await start();
}, 120_000);

afterAll(async () => {
  await stop();
  await cleanup?.();
});

describe('the git program (Settings > Git)', () => {
  it('starts with the git found automatically and never runs the renderer’s settings.gitPath', async () => {
    const state = await ui.remote.gitProgram();
    expect(state.chosenPath).toBeNull();
    expect(state.inUse).toMatchObject({ source: 'found', supported: true });
    expect(norm(state.inUse!.path)).toBe(norm(realGit));
    expect(state.inUse!.version).toMatch(/^\d+\.\d+\.\d+$/);
    await openRepo();
    expect(await ui.remote.gitSnapshot(repoId)).toMatchObject({ head: { branch: 'main' } });
    expect(everStarted(alias)).toBe(false);
    expect(core.repositoryGit(repoId)).toEqual({ current: true, calls: 0, retired: 0 });
  });

  it('accepts a git program only from main: renderers can neither set it nor reach the host’s store', async () => {
    // `setGitProgram` is not in a renderer's HostApi type; a compromised renderer could still send it.
    const send = (c: Client) => (c.remote as unknown as { setGitProgram(p: string): Promise<unknown> }).setGitProgram(alias);
    await expect(send(ui)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(send(worker)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // The app-data calls write the renderer's store, not the host's.
    await ui.remote.appDataSet(GIT_PROGRAM_KEY, { path: alias, version: '2.99.0' });
    await ui.remote.appDataSet('host-data/kv/git-program', { path: alias, version: '2.99.0' });
    await ui.remote.appDataSet('../host-data/kv/git-program', { path: alias, version: '2.99.0' });
    expect((await ui.remote.gitProgram()).chosenPath).toBeNull();
    expect(await readChosenGit(createJsonAppDataStore(join(ud, 'host-data')), isWin ? 'win' : 'linux')).toBeNull();
    expect(everStarted(alias)).toBe(false);
    expect(events).toEqual([]);
  });

  it('refuses a file that is not named git without starting it, one that does not run as git, and an old git', async () => {
    const before = await ui.remote.gitProgram();
    const notGit = resolve(tmp, isWin ? 'tools\\notepad.exe' : 'tools/vim');
    await expect(main.remote.setGitProgram(notGit)).rejects.toMatchObject({ code: 'GIT_NOT_FOUND', details: { reason: 'name' } });
    expect(everStarted(notGit)).toBe(false);

    const textFile = resolve(tmp, 'fake', exe);
    await mkdir(resolve(tmp, 'fake'), { recursive: true });
    await writeFile(textFile, 'not a program\n');
    await expect(main.remote.setGitProgram(textFile)).rejects.toMatchObject({ code: 'GIT_NOT_FOUND', details: { reason: 'not-git' } });
    await expect(main.remote.setGitProgram(resolve(tmp, 'missing', exe))).rejects.toMatchObject({ code: 'GIT_NOT_FOUND' });

    await expect(main.remote.setGitProgram(oldGit)).rejects.toMatchObject({
      code: 'GIT_TOO_OLD',
      message: 'This is git 2.30.1. GitEdit needs git 2.39 or newer.',
    });

    expect(await ui.remote.gitProgram()).toEqual(before);
    expect(events).toEqual([]);
    expect(await readFile(join(ud, 'host-data', 'kv', `${GIT_PROGRAM_KEY}.json`), 'utf8').catch(() => null)).toBeNull();
  });

  it('rejects malformed arguments before anything runs', async () => {
    await expect(main.remote.setGitProgram('relative/git')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect((main.remote.setGitProgram as (...a: unknown[]) => Promise<unknown>)(alias, 'extra')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect((ui.remote.useAutomaticGit as (...a: unknown[]) => Promise<unknown>)('x')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect((ui.remote.gitProgram as (...a: unknown[]) => Promise<unknown>)(1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('switches to a chosen git without a restart: new engines at once, the open repository at its next call; every window hears of it', async () => {
    const mark = runs.length;
    const state = await main.remote.setGitProgram(alias);
    expect(state).toMatchObject({ chosenPath: alias, inUse: { path: alias, source: 'chosen', supported: true } });
    await waitFor(() => events.length === 1);
    expect(events[0]).toEqual(state);
    expect(workerEvents).toEqual([]);
    expect(await ui.remote.gitProgram()).toEqual(state);
    expect(norm((await ui.remote.probeGit()).path)).toBe(norm(alias));
    // Kept in the host's store with its version.
    expect(JSON.parse(await readFile(join(ud, 'host-data', 'kv', `${GIT_PROGRAM_KEY}.json`), 'utf8'))).toEqual({
      path: alias,
      version: state.inUse!.version,
    });

    expect(core.repositoryGit(repoId)).toMatchObject({ current: false, calls: 0 });
    expect(repoCmds(mark)).toEqual([]);
    expect(await ui.remote.gitSnapshot(repoId)).toMatchObject({ head: { branch: 'main' } });
    expect(core.repositoryGit(repoId)).toEqual({ current: true, calls: 0, retired: 0 });
    const cmds = repoCmds(mark);
    expect(cmds.length).toBeGreaterThan(0);
    expect(cmds.every((c) => c === norm(alias))).toBe(true);
    // Git keeps working on the new program: stage, status, commit.
    await writeFile(join(repoDir, 'docs', 'b.md'), '# B\n');
    await ui.remote.gitStage(repoId, ['docs/b.md']);
    expect((await ui.remote.gitStatus(repoId)).map((e) => e.path)).toContain('docs/b.md');
    const commit = await ui.remote.gitCommit(repoId, 'commit-1', { message: 'docs: add b' });
    expect(commit.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(repoCmds(mark).every((c) => c === norm(alias))).toBe(true);
  });

  it('keeps the choice across restarts, and goes back to the git found automatically', async () => {
    await stop();
    events.length = 0;
    await start();
    expect(await ui.remote.gitProgram()).toMatchObject({ chosenPath: alias, inUse: { path: alias, source: 'chosen' } });
    await openRepo();
    const mark = runs.length;
    await ui.remote.gitSnapshot(repoId);
    expect(repoCmds(mark).every((c) => c === norm(alias))).toBe(true);

    const state = await ui.remote.useAutomaticGit();
    expect(state.chosenPath).toBeNull();
    expect(state.inUse).toMatchObject({ source: 'found', supported: true });
    expect(norm(state.inUse!.path)).toBe(norm(realGit));
    await waitFor(() => events.length === 1);
    expect(events[0]).toEqual(state);
    expect(await readFile(join(ud, 'host-data', 'kv', `${GIT_PROGRAM_KEY}.json`), 'utf8').catch(() => null)).toBeNull();
    const after = runs.length;
    await ui.remote.gitSnapshot(repoId);
    expect(repoCmds(after).every((c) => c === norm(realGit))).toBe(true);

    // Already automatic: nothing to switch, no event.
    expect(await ui.remote.useAutomaticGit()).toEqual(state);
    expect(events).toHaveLength(1);
    expect(core.repositoryGit(repoId)).toMatchObject({ current: true });
  });

  it('lets a running call finish on the git it started with and switches at the first call after it', async () => {
    let release!: () => void;
    holdStatus = new Promise<void>((r) => (release = r));
    const running = ui.remote.gitStatus(repoId);
    await waitFor(() => core.repositoryGit(repoId)?.calls === 1);
    await waitFor(() => holdStatus === null); // the status reached git and waits there

    await main.remote.setGitProgram(alias);
    const mark = runs.length;
    // While the status runs, other calls stay on the old git (two CliRepos would not share the write queue).
    expect(await ui.remote.gitResolve(repoId, 'HEAD')).toMatch(/^[0-9a-f]{40}$/);
    expect(core.repositoryGit(repoId)).toMatchObject({ current: false, calls: 1 });
    expect(repoCmds(mark).length).toBeGreaterThan(0);
    expect(repoCmds(mark).every((c) => c === norm(realGit))).toBe(true);

    release();
    expect(Array.isArray(await running)).toBe(true);
    expect(core.repositoryGit(repoId)).toMatchObject({ current: false, calls: 0 });
    const next = runs.length;
    expect(await ui.remote.gitResolve(repoId, 'HEAD')).toMatch(/^[0-9a-f]{40}$/);
    expect(core.repositoryGit(repoId)).toEqual({ current: true, calls: 0, retired: 0 });
    expect(repoCmds(next).at(-1)).toBe(norm(alias));
  });

  it('lets a paged listing finish on the CliRepo it started on, while calls switch at once', async () => {
    await ui.remote.useAutomaticGit();
    const first = await worker.remote.gitIndexEntries(repoId, { cursor: null, limit: 1 });
    expect(first.cursor).not.toBeNull();
    await main.remote.setGitProgram(alias);
    // A listing is a read: it does not hold the switch back.
    await ui.remote.gitResolve(repoId, 'HEAD');
    expect(core.repositoryGit(repoId)).toEqual({ current: true, calls: 0, retired: 1 });
    const paths = first.entries.map((e) => e.path);
    let cursor = first.cursor;
    while (cursor !== null) {
      const page: { entries: { path: string }[]; cursor: string | null } = await worker.remote.gitIndexEntries(repoId, { cursor, limit: 1 });
      paths.push(...page.entries.map((e) => e.path));
      cursor = page.cursor;
    }
    expect(paths.sort()).toEqual(['README.md', 'docs/a.md', 'docs/b.md']);
    // The replaced CliRepo is gone once its listing ended.
    expect(core.repositoryGit(repoId)).toEqual({ current: true, calls: 0, retired: 0 });
  });

  it('loses no change another tool makes while the repository switches to the new git', async () => {
    await ui.remote.useAutomaticGit();
    await ui.remote.gitResolve(repoId, 'HEAD');
    expect(core.repositoryGit(repoId)).toMatchObject({ current: true });
    const changes: HostEvents['repo-change'][] = [];
    const off = ui.on('repo-change', (e) => void changes.push(e));
    await main.remote.setGitProgram(alias);
    // Another tool switches the branch; the first call right after reopens the repository with the new git, likely
    // before the old CliRepo's debounce reports the switch: the new one reports it.
    git(repoDir, ['checkout', '-q', '-b', 'during-switch']);
    await ui.remote.gitResolve(repoId, 'HEAD');
    expect(core.repositoryGit(repoId)).toMatchObject({ current: true });
    const hit = await waitFor(() => changes.find((c) => c.repoId === repoId && c.change.snapshot.head.branch === 'during-switch'), 10_000);
    expect(hit.change.kinds).toContain('head');
    off();
    git(repoDir, ['checkout', '-q', 'main']);
  });

  it('falls back to the git found automatically when the chosen one cannot be used any more, and says so', async () => {
    await stop();
    events.length = 0;
    const gone = resolve(tmp, 'uninstalled', exe);
    await createJsonAppDataStore(join(ud, 'host-data')).set(GIT_PROGRAM_KEY, { path: gone, version: '2.45.0' });
    await start();
    const state = await ui.remote.gitProgram();
    expect(state.chosenPath).toBe(gone);
    expect(state.inUse).toMatchObject({ source: 'found', supported: true });
    expect(norm(state.inUse!.path)).toBe(norm(realGit));
    await openRepo();
    expect(await ui.remote.gitSnapshot(repoId)).toMatchObject({ head: { branch: 'main' } });
    expect((await ui.remote.useAutomaticGit()).chosenPath).toBeNull();
  });

  it('ignores a damaged or foreign value in the host store', async () => {
    const store = createJsonAppDataStore(join(ud, 'host-data'));
    const read = () => readChosenGit(store, isWin ? 'win' : 'linux');
    for (const value of [
      'C:/x/git.exe',
      [alias],
      { path: 42 },
      { path: 'relative/git' },
      { path: resolve(tmp, isWin ? 'cmd.exe' : 'sh') },
      { path: `${alias}\0` },
    ]) {
      await store.set(GIT_PROGRAM_KEY, value);
      expect(await read()).toBeNull();
    }
    await store.set(GIT_PROGRAM_KEY, { path: alias });
    expect(await read()).toEqual({ path: alias, version: '' });
    await store.delete(GIT_PROGRAM_KEY);
    expect(await read()).toBeNull();
  });
});
