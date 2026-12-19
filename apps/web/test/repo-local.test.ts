/**
 * The local folder mode in the repo worker (the web plan's "Local folder mode", experimental, Chromium only; F59,
 * D-61): a folder of the computer that desktop git made, opened as `/local/<id>`, edited and committed in place. The
 * folder is a git repository made with real git on disk and copied into the in-memory stand-in of a
 * `FileSystemDirectoryHandle`; what the browser wrote is copied back to disk and checked with real git.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import type { AppDataStore, RelPath, WatchEvent } from '@gitedit/platform';
import {
  createOpfsFileSystem,
  LOCAL_FOLDER_CAPS,
  openIdbAppDataStore,
  openTabChannel,
  type LocalDirectoryHandle,
  type LocalFolderWatchOptions,
  type watchLocalFolder,
} from '@gitedit/platform-web';
import { MemDir, memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createLoopbackPair, createRpc } from '@gitedit/rpc';
import type { AppHostEvents } from '@gitedit/app/workers/core';
import { createRepoHost, type RepoHost } from '../src/repo/host';
import { LOCAL_GIT_CAPS, LOCAL_GIT_CAPS_READ_ONLY, localFolderIdOf, localRootPath, localWatchIgnored, splitLocalEvents, takeGitLocks } from '../src/repo/local';
import { git } from './git-server';

const rel = (p: string) => p as RelPath;
const enc = (s: string) => new TextEncoder().encode(s);
const ID = '0123456789abcdef';
const ROOT = localRootPath(ID);

const temps: string[] = [];
const hosts: RepoHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ge-local-'));
  temps.push(d);
  return d;
}

/** A repository made by git on disk, with `files` committed. */
function gitRepo(files: Record<string, string>, o: { init?: string[] } = {}): string {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', 'main', ...(o.init ?? [])]);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...p.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...p.split('/')), text);
  }
  if (Object.keys(files).length > 0) {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'Initial']);
  }
  return dir;
}

/** The folder `dir` as the browser would hand it to the page: a directory handle with the same files. */
async function handleOf(dir: string, name = 'handbook'): Promise<MemDir> {
  const root = new MemDir(name);
  const fs = createOpfsFileSystem(root);
  const copy = async (abs: string, prefix: string) => {
    for (const n of readdirSync(abs)) {
      const p = prefix === '' ? n : `${prefix}/${n}`;
      if (statSync(join(abs, n)).isDirectory()) {
        await fs.mkdir(rel(p), { recursive: true });
        await copy(join(abs, n), p);
      } else await fs.writeFile(rel(p), new Uint8Array(readFileSync(join(abs, n))), { mkdirp: true });
    }
  };
  await copy(dir, '');
  return root;
}

interface FakeWatch {
  readonly options: LocalFolderWatchOptions;
  closed: boolean;
  polls: number;
}

/** The folder as the browser left it, copied to a new folder on disk for real git to look at. */
async function onDisk(handle: MemDir): Promise<string> {
  const dir = tempDir();
  const fs = createOpfsFileSystem(handle);
  for await (const p of fs.walk(rel(''), { includeDirs: true })) {
    const abs = join(dir, ...p.split('/'));
    if ((await fs.stat(p))?.kind === 'dir') mkdirSync(abs, { recursive: true });
    else writeFileSync(abs, await fs.readFile(p));
  }
  return dir;
}

/** A handle the browser may read but not edit (the user refused editing). */
const readOnlyHandle = (h: MemDir) =>
  Object.assign(h, { queryPermission: async (d: { mode: string }) => (d.mode === 'read' ? 'granted' : 'prompt') as PermissionState });

async function tab(folders: Record<string, LocalDirectoryHandle>, o: { readonly nativeEol?: 'lf' | 'crlf'; readonly appData?: AppDataStore } = {}) {
  const watches: FakeWatch[] = [];
  const fakeWatch = ((_h: LocalDirectoryHandle, options: LocalFolderWatchOptions) => {
    const w: FakeWatch = { options, closed: false, polls: 0 };
    watches.push(w);
    return {
      mode: () => 'observer' as const,
      pollNow: async () => void w.polls++,
      close: () => void (w.closed = true),
    };
  }) as typeof watchLocalFolder;
  const appData = o.appData ?? (await openIdbAppDataStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange }));
  const host = createRepoHost({
    root: new MemDir(),
    appData,
    tabs: openTabChannel(memoryBroadcast()),
    locks: memoryLocks(),
    nativeEol: o.nativeEol ?? 'lf',
    localFolders: { get: async (id) => (folders[id] ? { name: folders[id].name, handle: folders[id] } : undefined) },
    watchLocalFolder: fakeWatch,
  });
  hosts.push(host);
  const [a, b] = createLoopbackPair();
  host.connect(b);
  const rpc = createRpc<AppGitHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' });
  const fsEvents: WatchEvent[][] = [];
  const repoChanges: AppHostEvents['repo-change'][] = [];
  rpc.on('fs-events', (e) => fsEvents.push([...e.events]));
  rpc.on('repo-change', (e) => repoChanges.push(e));
  return { host, remote: rpc.remote, watches, fsEvents, repoChanges };
}

const until = async (f: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('local folder paths', () => {
  it('are /local/<16 hex digits>', () => {
    expect(localFolderIdOf(ROOT)).toBe(ID);
    expect(localFolderIdOf(`${ROOT}/`)).toBe(ID);
    for (const bad of ['/local/', '/local/0123', '/local/0123456789ABCDEF', `${ROOT}/docs`, '/repos/x', `/local/${ID}0`])
      expect(localFolderIdOf(bad)).toBeNull();
  });

  it('the polling watcher skips git objects and dependency folders, and the git folder becomes repo-change kinds', () => {
    expect(localWatchIgnored(rel('.git/objects'), 'dir')).toBe(true);
    expect(localWatchIgnored(rel('.git/refs'), 'dir')).toBe(false);
    expect(localWatchIgnored(rel('web/node_modules'), 'dir')).toBe(true);
    expect(localWatchIgnored(rel('docs'), 'dir')).toBe(false);
    expect(
      splitLocalEvents([
        { type: 'update', path: rel('docs/a.md') },
        { type: 'update', path: rel('.git/HEAD') },
        { type: 'create', path: rel('.git/refs/heads/x') },
        { type: 'create', path: rel('.git/index.lock') },
        { type: 'create', path: rel('.git/objects/ab/cd') },
      ]),
    ).toEqual({ worktree: [{ type: 'update', path: 'docs/a.md' }], git: ['head', 'refs', 'locks', 'index'] });
    expect(splitLocalEvents([{ type: 'create', path: rel('.git/objects/ab/cd') }])).toEqual({ worktree: [], git: null });
  });
});

/**
 * These tests make git repositories with the git CLI and run it again to check what the browser wrote: about 0.5 to
 * 1 s each, and up to seven times that on a busy Windows runner, where one of them ran out of the default 5 s (Release
 * PR 169). Each has 30 s.
 */
const GIT_CLI = { timeout: 30_000 } as const;

describe('opening a folder of the computer', GIT_CLI, () => {
  it('inspects and opens it, read-only where the browser may only read it: pages, status and history as git sees them', async () => {
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n', 'docs/guides/setup.md': '# Setup\n', 'src/app.ts': 'export {};\n' });
    git(dir, ['remote', 'add', 'origin', 'https://github.com/acme/handbook.git']);
    writeFileSync(join(dir, 'docs', 'index.md'), '# Handbook, edited on the desktop\n');
    const { remote } = await tab({ [ID]: readOnlyHandle(await handleOf(dir)) });
    const insp = await remote.inspectFolder(ROOT);
    expect(insp).toMatchObject({ absPath: ROOT, exists: true, isDirectory: true, displayName: 'handbook', originUrl: 'https://github.com/acme/handbook.git' });
    const opened = await remote.openRepository(ROOT);
    expect(opened.caps).toEqual(LOCAL_GIT_CAPS_READ_ONLY);
    expect(opened.caps.readOnlyReason).toMatch(/may read this folder but not change it/);
    expect(opened.fsCaps).toEqual(LOCAL_FOLDER_CAPS);
    expect(new TextDecoder().decode(await remote.fsReadFile(opened.repoId, rel('docs/guides/setup.md')))).toBe('# Setup\n');
    expect((await remote.gitStatus(opened.repoId)).map((e) => [e.path, e.worktree])).toEqual([['docs/index.md', 'modified']]);
    expect((await remote.gitSnapshot(opened.repoId)).head.branch).toBe('main');
    const log = await remote.gitLog(opened.repoId, { limit: 5 });
    expect(log.items.map((c) => c.subject)).toEqual(['Initial']);
    // Nothing is written: not the files, not git.
    await expect(remote.fsWriteFile(opened.repoId, rel('docs/new.md'), enc('x'))).rejects.toMatchObject({ code: 'READ_ONLY' });
    await expect(remote.gitCommit(opened.repoId, 'task-1', { message: 'x' } as never)).rejects.toMatchObject({ code: 'READ_ONLY' });
    // It is on the computer already: no "Only in this browser." banner and nothing to download (NFR-05).
    const web = remote as unknown as Required<Pick<AppGitHostApi, 'gitUnpushed' | 'repoExportZip'>>;
    expect(await web.gitUnpushed(opened.repoId)).toBe(0);
    await expect(web.repoExportZip(opened.repoId)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('a checkout Git for Windows made with core.autocrlf=true shows no changes, as in git (the plan: 320 against 20)', async () => {
    const pages = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n\nText.\n`]));
    const src = gitRepo(pages);
    const dir = join(tempDir(), 'wt');
    git(src, ['-c', 'core.autocrlf=true', 'clone', '-q', src, dir]);
    expect(git(dir, ['-c', 'core.autocrlf=true', 'status', '--porcelain'])).toBe('');
    expect(readFileSync(join(dir, 'docs', 'page-0.md'), 'utf8')).toContain('\r\n');
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const { repoId } = await remote.openRepository(ROOT);
    // Two statuses at once: both wait for the look at the line endings (review of PR 123).
    expect(await Promise.all([remote.gitStatus(repoId), remote.gitStatus(repoId, { pathspec: [rel('docs')] })])).toEqual([[], []]);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    // A real edit still shows.
    writeFileSync(join(dir, 'docs', 'page-2.md'), '# Page 2\r\n\r\nEdited.\r\n');
    const again = await tab({ [ID]: await handleOf(dir) });
    const reopened = await again.remote.openRepository(ROOT);
    expect((await again.remote.gitStatus(reopened.repoId)).map((e) => e.path)).toEqual(['docs/page-2.md']);
  });

  it('keeps a token in the remote address of the folder away from the page (round 3 review, R3-6)', async () => {
    // Regression: `https://user:token@host/…` in the folder's git settings (a common way to give desktop git a token)
    // reached the page whole, through the folder's inspection and the list of remotes. Tokens stay in the repo worker.
    const secret = 'glpat-NOT-FOR-THE-PAGE';
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n' });
    git(dir, ['remote', 'add', 'origin', `https://maria:${secret}@gitlab.com/acme/handbook.git`]);
    git(dir, ['remote', 'set-url', '--push', 'origin', `https://maria:${secret}@gitlab.com/acme/handbook-push.git`]);
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const inspection = await remote.inspectFolder(ROOT);
    expect(inspection.originUrl).toBe('https://gitlab.com/acme/handbook.git');
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitRemotes(repoId)).toEqual([
      { name: 'origin', fetchUrl: 'https://gitlab.com/acme/handbook.git', pushUrl: 'https://gitlab.com/acme/handbook-push.git' },
    ]);
    expect(await remote.gitRemoteUrl(repoId, 'origin')).toBe('https://gitlab.com/acme/handbook.git');
    expect(await remote.gitRemoteUrl(repoId, 'nothing')).toBeNull();
    expect(JSON.stringify([inspection, await remote.gitSnapshot(repoId)])).not.toContain(secret);
  });

  it('a branch pushed to an address with a token has no upstream, and nothing the page reads holds the token (review of the round 3 fixes)', async () => {
    // Regression: `git push -u https://user:token@host/… main` writes the address itself as the branch's remote, and
    // the branch's upstream carried it to the page. git names no upstream for such a branch either.
    const secret = 'glpat-NOT-FOR-THE-PAGE';
    const address = `https://maria:${secret}@gitlab.com/acme/handbook.git`;
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n' });
    git(dir, ['remote', 'add', 'origin', address]);
    git(dir, ['config', 'branch.main.remote', address]);
    git(dir, ['config', 'branch.main.merge', 'refs/heads/main']);
    git(dir, ['branch', 'named']);
    git(dir, ['config', 'branch.named.remote', 'origin']);
    git(dir, ['config', 'branch.named.merge', 'refs/heads/named']);
    const { remote, repoChanges } = await tab({ [ID]: await handleOf(dir) });
    const inspection = await remote.inspectFolder(ROOT);
    const { repoId } = await remote.openRepository(ROOT);
    const snapshot = await remote.gitSnapshot(repoId);
    expect(snapshot.upstream).toBeNull();
    const branches = await remote.gitBranches(repoId, { includeRemote: true });
    expect(branches.find((b) => b.name === 'main')?.upstream).toBeUndefined();
    // A remote by its name is an upstream as before (its branch is not fetched yet: gone).
    expect(branches.find((b) => b.name === 'named')?.upstream).toMatchObject({ name: 'origin/named', remote: 'origin', gone: true });
    // Everything the page can read of this folder's git.
    const read = [
      inspection,
      snapshot,
      branches,
      await remote.gitRemotes(repoId),
      await remote.gitRemoteUrl(repoId),
      await remote.gitIdentity(repoId),
      await remote.gitStatus(repoId),
      await remote.gitOperation(repoId),
      await remote.gitTags(repoId),
      await remote.gitStashes(repoId),
      await remote.gitConflicts(repoId),
      await remote.gitRefresh(repoId),
      repoChanges,
    ];
    expect(JSON.stringify(read)).not.toContain(secret);
    expect(JSON.stringify(read)).toContain('https://gitlab.com/acme/handbook.git');
  });

  it('lists the branches of a folder with remote.pushDefault set (P7 of the review of the follow-up commits)', async () => {
    // Regression: git keeps `remote.pushDefault` (the setting for working with a fork) in a `[remote]` section without
    // a name. It was listed as a remote without a name, the branch list asked for `refs/remotes/undefined/main` and
    // failed as a whole, and the list of remotes had an empty entry.
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n' });
    git(dir, ['remote', 'add', 'origin', 'https://gitlab.com/acme/handbook.git']);
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(dir, ['config', 'branch.main.remote', 'origin']);
    git(dir, ['config', 'branch.main.merge', 'refs/heads/main']);
    git(dir, ['config', 'remote.pushDefault', 'origin']);
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).toMatch(/^\[remote\]\n\tpushDefault = origin$/m);
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const { repoId } = await remote.openRepository(ROOT);
    const branches = await remote.gitBranches(repoId, { includeRemote: true });
    // As git lists them.
    expect(branches.map((b) => b.name)).toEqual(git(dir, ['branch', '-a', '--format=%(refname:short)']).split('\n'));
    expect(branches.map((b) => b.name)).toEqual(['main', 'origin/main']);
    expect(branches[0]?.upstream).toMatchObject({ name: 'origin/main', remote: 'origin', ahead: 0, behind: 0 });
    expect((await remote.gitSnapshot(repoId)).upstream).toMatchObject({ name: 'origin/main', remote: 'origin' });
    expect(git(dir, ['remote'])).toBe('origin');
    expect(await remote.gitRemotes(repoId)).toEqual([
      { name: 'origin', fetchUrl: 'https://gitlab.com/acme/handbook.git', pushUrl: 'https://gitlab.com/acme/handbook.git' },
    ]);
  });

  it('what the browser cannot read does not open, and says why', async () => {
    const sha256 = await handleOf(gitRepo({}, { init: ['--object-format=sha256'] }));
    const split = gitRepo({ 'docs/a.md': '# A\n' });
    git(split, ['update-index', '--split-index']);
    const { remote } = await tab({ [ID]: sha256, fedcba9876543210: await handleOf(split) });
    await expect(remote.openRepository(ROOT)).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-folder', problem: 'sha256' } });
    await expect(remote.openRepository('/local/fedcba9876543210')).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'local-folder', problem: 'split-index' },
    });
  });

  it('a folder that is no repository, one the browser has to ask for again, and one it forgot', async () => {
    const plain = new MemDir('notes');
    await createOpfsFileSystem(plain).writeFile(rel('a.md'), enc('# A\n'));
    const asking = Object.assign(await handleOf(gitRepo({ 'a.md': '# A\n' })), { queryPermission: async () => 'prompt' as PermissionState });
    const { remote } = await tab({ [ID]: plain, fedcba9876543210: asking });
    await expect(remote.inspectFolder(ROOT)).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-folder' } });
    await expect(remote.inspectFolder('/local/fedcba9876543210')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { reason: 'local-folder-permission' },
    });
    await expect(remote.openRepository('/local/fedcba9876543210')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await remote.inspectFolder('/local/1111111111111111')).toMatchObject({ exists: false });
    await expect(remote.openRepository('/local/1111111111111111')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hears what other programs change: files go to the watches, the git folder as repo-change', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    const handle = await handleOf(dir);
    const t = await tab({ [ID]: handle });
    const { repoId } = await t.remote.openRepository(ROOT);
    expect(t.watches).toHaveLength(1);
    const { watchId } = await t.remote.watchStart(repoId, { ignore: [] });
    await t.remote.gitSnapshot(repoId);
    const emit = t.watches[0]!.options.onEvents;
    emit([{ type: 'update', path: rel('docs/a.md') }]);
    await until(() => t.fsEvents.length > 0);
    expect(t.fsEvents).toEqual([[{ type: 'update', path: 'docs/a.md' }]]);
    // Desktop git makes a branch and switches to it.
    const fs = createOpfsFileSystem(handle);
    const head = new TextDecoder().decode(await fs.readFile(rel('.git/refs/heads/main')));
    await fs.writeFile(rel('.git/refs/heads/feature'), enc(head));
    await fs.writeFile(rel('.git/HEAD'), enc('ref: refs/heads/feature\n'));
    emit([
      { type: 'create', path: rel('.git/refs/heads/feature') },
      { type: 'update', path: rel('.git/HEAD') },
    ]);
    await until(() => t.repoChanges.length > 0);
    expect(t.repoChanges[0]).toMatchObject({ repoId, change: { kinds: ['refs', 'head'], ownOperation: false, snapshot: { head: { branch: 'feature' } } } });
    expect(t.fsEvents).toHaveLength(1);
    // Nothing new in git: no repo-change.
    emit([{ type: 'update', path: rel('.git/HEAD') }]);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.repoChanges).toHaveLength(1);
    // A snapshot the app reads between the change and the event does not swallow it (review of PR 123).
    await fs.writeFile(rel('.git/HEAD'), enc('ref: refs/heads/main\n'));
    emit([{ type: 'update', path: rel('.git/HEAD') }]);
    expect((await t.remote.gitSnapshot(repoId)).head.branch).toBe('main');
    await until(() => t.repoChanges.length > 1);
    expect(t.repoChanges[1]).toMatchObject({ change: { kinds: ['head'], snapshot: { head: { branch: 'main' } } } });
    // A tag or another branch made on the desktop changes no fingerprint, but the refs are new.
    await fs.writeFile(rel('.git/refs/tags/v1'), enc(head));
    emit([{ type: 'create', path: rel('.git/refs/tags/v1') }]);
    await until(() => t.repoChanges.length > 2);
    expect(t.repoChanges[2]).toMatchObject({ change: { kinds: ['refs'] } });
    // A lock another program holds is in the snapshot.
    await fs.writeFile(rel('.git/index.lock'), enc(''));
    expect((await t.remote.gitSnapshot(repoId)).locks).toEqual(['index']);
    await t.remote.gitRefresh(repoId);
    expect(t.watches[0]!.polls).toBe(1);
    await t.remote.watchStop(watchId);
    await t.remote.closeRepository(repoId);
    expect(t.watches[0]!.closed).toBe(true);
  });
});

describe('editing and committing in a folder of the computer (D-61)', GIT_CLI, () => {
  const identity = { name: 'Maria Example', email: 'maria@example.com' };
  const web = (remote: AppGitHostApi) => remote as unknown as Required<Pick<AppGitHostApi, 'gitSaveIdentity' | 'gitUnpushed'>>;

  it('edits, stages and commits in place: git on the computer sees the commit and a clean folder, and no lock is left', async () => {
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n', 'docs/setup.md': '# Setup\n' });
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const opened = await remote.openRepository(ROOT);
    expect(opened.caps).toEqual(LOCAL_GIT_CAPS);
    expect(opened.caps.readOnlyReason).toBeUndefined();
    const { repoId } = opened;
    await remote.fsWriteFile(repoId, rel('docs/index.md'), enc('# Handbook\n\nEdited in the browser.\n'));
    await remote.fsWriteFile(repoId, rel('docs/new.md'), enc('# New\n'));
    // No name in the folder's config: the commit form asks, and the browser keeps it (global config is out of reach).
    await remote.gitStage(repoId, [rel('docs/index.md'), rel('docs/new.md')]);
    await expect(remote.gitCommit(repoId, 'c1', { message: 'Edit the handbook' } as never)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { reason: 'web-identity' },
    });
    await web(remote).gitSaveIdentity(identity);
    expect(await remote.gitIdentity(repoId)).toMatchObject({ ...identity, notRun: { hooks: false, signing: false } });
    const result = await remote.gitCommit(repoId, 'c2', { message: 'Edit the handbook' } as never);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    expect(await web(remote).gitUnpushed(repoId)).toBe(0);
    const back = await onDisk(handle);
    expect(readdirSync(join(back, '.git')).filter((n) => n.endsWith('.lock'))).toEqual([]);
    expect(git(back, ['status', '--porcelain'])).toBe('');
    expect(git(back, ['log', '-1', '--format=%H %an <%ae> %s'])).toBe(`${result.oid} Maria Example <maria@example.com> Edit the handbook`);
    expect(git(back, ['show', 'HEAD:docs/new.md'])).toBe('# New');
    git(back, ['fsck', '--no-progress', '--strict']);
  });

  it('waits for desktop git: a held index.lock refuses git writes and is left alone; editing files still works', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    const fs = createOpfsFileSystem(handle);
    await fs.writeFile(rel('.git/index.lock'), enc('desktop git is writing'));
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await expect(remote.gitStage(repoId, [rel('docs/a.md')])).rejects.toMatchObject({
      code: 'LOCKED',
      retryable: true,
      details: { reason: 'local-git-lock', path: '.git/index.lock' },
    });
    expect(new TextDecoder().decode(await fs.readFile(rel('.git/index.lock')))).toBe('desktop git is writing');
    // Desktop git is done: the browser takes the lock itself and gives it back.
    await fs.remove(rel('.git/index.lock'));
    await remote.gitStage(repoId, [rel('docs/a.md')]);
    expect(await fs.stat(rel('.git/index.lock'))).toBeNull();
    expect((await remote.gitStatus(repoId)).map((e) => [e.path, e.index, e.worktree])).toEqual([['docs/a.md', 'modified', 'unmodified']]);
    expect(git(await onDisk(handle), ['status', '--porcelain'])).toBe('M  docs/a.md');
  });

  it('a Windows checkout made with core.autocrlf=true: a commit and a discard as git would make them', async () => {
    const pages = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n\nText.\n`]));
    const src = gitRepo(pages);
    const dir = join(tempDir(), 'wt');
    git(src, ['-c', 'core.autocrlf=true', 'clone', '-q', src, dir]);
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle }, { nativeEol: 'crlf' });
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    // The editor keeps a page's CRLF line endings.
    await remote.fsWriteFile(repoId, rel('docs/page-1.md'), enc('# Page 1\r\n\r\nEdited.\r\n'));
    await remote.fsWriteFile(repoId, rel('docs/page-2.md'), enc('# Page 2\r\n\r\nThrown away.\r\n'));
    await remote.gitDiscard(repoId, [rel('docs/page-2.md')]);
    const fs = createOpfsFileSystem(handle);
    expect(new TextDecoder().decode(await fs.readFile(rel('docs/page-2.md')))).toBe('# Page 2\r\n\r\nText.\r\n');
    await remote.gitStage(repoId, [rel('docs/page-1.md')]);
    await remote.gitCommit(repoId, 'c1', { message: 'Edit page 1' } as never);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    const back = await onDisk(handle);
    expect(git(back, ['-c', 'core.autocrlf=true', 'status', '--porcelain'])).toBe('');
    expect(git(back, ['show', 'HEAD:docs/page-1.md'])).toBe('# Page 1\n\nEdited.');
    expect(git(back, ['log', '-1', '--format=%an'])).toBe('Desktop User');
    // The setting added for the browser stays out of the folder.
    expect(readFileSync(join(back, '.git', 'config'), 'utf8')).not.toMatch(/autocrlf/);
  });

  it('fetch, pull and push stay with the usual git tools; an index of version 4 keeps git read-only, not the files', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    git(dir, ['remote', 'add', 'origin', 'https://github.com/acme/handbook.git']);
    git(dir, ['update-index', '--index-version', '4']);
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const { repoId } = await remote.openRepository(ROOT);
    await expect(remote.gitFetch(repoId, 'f1', {} as never)).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-folder-remote' } });
    await expect(remote.gitPush(repoId, 'p1', {} as never)).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-folder-remote' } });
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await expect(remote.gitStage(repoId, [rel('docs/a.md')])).rejects.toMatchObject({
      code: 'READ_ONLY',
      details: { reason: 'local-git-read-only', problem: 'index-version' },
    });
  });

  it('a file marked skip-worktree keeps git read-only: a switch does not replace its changes (review of the round 3 fixes)', async () => {
    // Regression: `git update-index --skip-worktree` (a settings file changed on this computer only) hides the file's
    // changes from status, and git refuses a switch that would overwrite them. Here the switch went through and the
    // file held the other branch's text.
    const dir = gitRepo({ 'docs/a.md': '# A\n', 'docs/settings.md': 'shared settings\n' });
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(dir, 'docs', 'settings.md'), 'settings of the other branch\n');
    git(dir, ['commit', '-q', '-am', 'other']);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['update-index', '--skip-worktree', 'docs/settings.md']);
    writeFileSync(join(dir, 'docs', 'settings.md'), 'my own settings, not committed\n');
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    const readOnly = { code: 'READ_ONLY', details: { reason: 'local-git-read-only', problem: 'skip-worktree' } };
    await expect(remote.gitCheckout(repoId, 't1', 'other', { localChanges: 'fail' } as never)).rejects.toMatchObject(readOnly);
    await expect(remote.gitCheckout(repoId, 't2', 'other', { localChanges: 'carry' } as never)).rejects.toMatchObject(readOnly);
    expect(new TextDecoder().decode(await createOpfsFileSystem(handle).readFile(rel('docs/settings.md')))).toBe('my own settings, not committed\n');
    const after = await onDisk(handle);
    expect(git(after, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
    expect(git(after, ['ls-files', '-t', 'docs/settings.md'])).toBe('S docs/settings.md');
    // Editing files is not affected.
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
  });

  it('a file marked assume-unchanged keeps git read-only, and the mark stays (P4 of the review of the follow-up commits)', async () => {
    // Regression: `git update-index --assume-unchanged` (the other mark for a file changed on this computer only) tells
    // git not to look at the file. The browser staged and committed its changes with the others, and its next write of
    // the index (an unstage, a switch) took the mark off every file, so that desktop git showed and committed them too.
    const dir = gitRepo({ 'docs/a.md': '# A\n', 'docs/settings.md': 'shared settings\n' });
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(dir, 'docs', 'settings.md'), 'settings of the other branch\n');
    git(dir, ['commit', '-q', '-am', 'other']);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['update-index', '--assume-unchanged', 'docs/settings.md']);
    writeFileSync(join(dir, 'docs', 'settings.md'), 'my own settings, not committed\n');
    expect(git(dir, ['status', '--porcelain'])).toBe('');
    expect(git(dir, ['ls-files', '-v', 'docs/settings.md'])).toBe('h docs/settings.md');
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    const readOnly = { code: 'READ_ONLY', details: { reason: 'local-git-read-only', problem: 'assume-unchanged' } };
    await expect(remote.gitStage(repoId, [rel('docs/a.md')])).rejects.toMatchObject(readOnly);
    await expect(remote.gitStage(repoId, [rel('docs/a.md')])).rejects.toThrow(/\(assume-unchanged\)/);
    await expect(remote.gitUnstage(repoId, [rel('docs/a.md')])).rejects.toMatchObject(readOnly);
    await expect(remote.gitDiscard(repoId, [rel('docs/a.md')])).rejects.toMatchObject(readOnly);
    await expect(remote.gitCommit(repoId, 'c1', { message: 'All of it' } as never)).rejects.toMatchObject(readOnly);
    await expect(remote.gitCheckout(repoId, 't1', 'other', { localChanges: 'fail' } as never)).rejects.toMatchObject(readOnly);
    await expect(remote.gitCheckout(repoId, 't2', 'other', { localChanges: 'carry' } as never)).rejects.toMatchObject(readOnly);
    expect(new TextDecoder().decode(await createOpfsFileSystem(handle).readFile(rel('docs/settings.md')))).toBe('my own settings, not committed\n');
    // For desktop git nothing changed: the branch, the mark, and what it shows (the page edited here, not the marked file).
    const after = await onDisk(handle);
    expect(git(after, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
    expect(git(after, ['ls-files', '-v', 'docs/settings.md'])).toBe('h docs/settings.md');
    expect(git(after, ['status', '--porcelain'])).toBe('M docs/a.md');
    // With the mark taken off, git works here again.
    git(dir, ['update-index', '--no-assume-unchanged', 'docs/settings.md']);
    const again = await tab({ [ID]: await handleOf(dir) });
    const reopened = await again.remote.openRepository(ROOT);
    await again.remote.gitStage(reopened.repoId, [rel('docs/settings.md')]);
  });

  it('Git LFS files: the large file checked out is no change; an edited one is not staged', async () => {
    const big = 'not really large\n';
    const sha = createHash('sha256').update(big).digest('hex');
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${sha}\nsize ${big.length}\n`;
    const dir = gitRepo({ '.gitattributes': 'images/** filter=lfs diff=lfs merge=lfs -text\n', 'images/logo.png': pointer, 'docs/a.md': '# A\n' });
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    // What git-lfs leaves in the working tree: the large file itself.
    writeFileSync(join(dir, 'images', 'logo.png'), big);
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    await remote.fsWriteFile(repoId, rel('images/logo.png'), enc('another image\n'));
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['images/logo.png']);
    await expect(remote.gitStage(repoId, [rel('images/logo.png')])).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'local-lfs', paths: ['images/logo.png'] },
    });
    await expect(remote.gitDiscard(repoId, [rel('images/logo.png')])).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-lfs' } });
    expect(new TextDecoder().decode(await createOpfsFileSystem(handle).readFile(rel('images/logo.png')))).toBe('another image\n');
  });

  it('files a filter changes (git-crypt, a working-tree encoding) are neither staged nor written back', async () => {
    const dir = gitRepo({
      '.gitattributes': 'secret/** filter=git-crypt diff=git-crypt\n*.utf16 working-tree-encoding=UTF-16LE\n',
      'secret/key.md': 'encrypted\n',
      'docs/a.md': '# A\n',
    });
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    await remote.fsWriteFile(repoId, rel('secret/key.md'), enc('changed\n'));
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await expect(remote.gitStage(repoId, [rel('docs/a.md'), rel('secret/key.md')])).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'local-filter', paths: ['secret/key.md'] },
    });
    await expect(remote.gitDiscard(repoId, [rel('secret/key.md')])).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-filter' } });
    // Nothing was staged, the other file included.
    const back = await onDisk(handle);
    expect(git(back, ['diff', '--cached', '--name-only'])).toBe('');
    expect(git(back, ['diff', '--name-only'])).toBe('docs/a.md\nsecret/key.md');
  });

  it('line endings .gitattributes sets are no change, and do not make the folder look like a CRLF checkout', async () => {
    const files: Record<string, string> = { '.gitattributes': '*.md text eol=crlf\n' };
    for (let i = 0; i < 5; i++) files[`docs/page-${i}.md`] = `# Page ${i}\n`;
    for (let i = 0; i < 3; i++) files[`notes/n-${i}.txt`] = `note ${i}\n`;
    const src = gitRepo(files);
    const dir = join(tempDir(), 'wt');
    git(src, ['clone', '-q', src, dir]);
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    // git wrote the pages with CRLF, as the attribute says, and the notes with LF.
    expect(readFileSync(join(dir, 'docs', 'page-0.md'), 'utf8')).toBe('# Page 0\r\n');
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    // No CRLF checkout: a discarded note comes back with LF, a page with CRLF.
    await remote.fsWriteFile(repoId, rel('notes/n-1.txt'), enc('thrown away\n'));
    await remote.fsWriteFile(repoId, rel('docs/page-1.md'), enc('thrown away\n'));
    await remote.gitDiscard(repoId, [rel('notes/n-1.txt'), rel('docs/page-1.md')]);
    const fs = createOpfsFileSystem(handle);
    expect(new TextDecoder().decode(await fs.readFile(rel('notes/n-1.txt')))).toBe('note 1\n');
    expect(new TextDecoder().decode(await fs.readFile(rel('docs/page-1.md')))).toBe('# Page 1\r\n');
    await remote.fsWriteFile(repoId, rel('docs/page-2.md'), enc('# Page 2\r\n\r\nEdited.\r\n'));
    await remote.gitStage(repoId, [rel('docs/page-2.md')]);
    await remote.gitCommit(repoId, 'c1', { message: 'Edit page 2' } as never);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    const back = await onDisk(handle);
    expect(git(back, ['status', '--porcelain'])).toBe('');
    expect(git(back, ['show', 'HEAD:docs/page-2.md'])).toBe('# Page 2\n\nEdited.');
  });

  it('a branch whose .gitattributes adds Git LFS files is not switched to: its pointers would replace the files', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n', 'images/logo.png': 'an image\n' });
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    git(dir, ['checkout', '-q', '-b', 'lfs']);
    writeFileSync(join(dir, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n');
    writeFileSync(join(dir, 'images', 'logo.png'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 9\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'lfs']);
    git(dir, ['checkout', '-q', 'main']);
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    await expect(remote.gitCheckout(repoId, 't1', 'lfs', { localChanges: 'fail' } as never)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'local-lfs', paths: ['images/logo.png'] },
    });
    expect(new TextDecoder().decode(await createOpfsFileSystem(handle).readFile(rel('images/logo.png')))).toBe('an image\n');
    expect(git(await onDisk(handle), ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });

  it('symlinks and executable files are not written on macOS and Linux, where git keeps their mode', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n', 'run.sh': 'echo hi\n' });
    git(dir, ['update-index', '--chmod=+x', 'run.sh']);
    git(dir, ['commit', '-q', '-m', 'executable']);
    // As git init writes it on macOS and Linux (Git for Windows writes false).
    git(dir, ['config', 'core.filemode', 'true']);
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const { repoId } = await remote.openRepository(ROOT);
    await remote.fsWriteFile(repoId, rel('run.sh'), enc('echo changed\n'));
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await expect(remote.gitDiscard(repoId, [rel('run.sh')])).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'local-file-mode', paths: ['run.sh'] },
    });
    // Other files are discarded as usual.
    await remote.gitDiscard(repoId, [rel('docs/a.md')]);
    // Windows, where git does not keep the executable bit (core.filemode=false): written.
    const win = gitRepo({ 'run.sh': 'echo hi\n' });
    git(win, ['update-index', '--chmod=+x', 'run.sh']);
    git(win, ['commit', '-q', '-m', 'executable']);
    git(win, ['config', 'core.filemode', 'false']);
    const other = await tab({ [ID]: await handleOf(win) }, { nativeEol: 'crlf' });
    const opened = await other.remote.openRepository(ROOT);
    await other.remote.fsWriteFile(opened.repoId, rel('run.sh'), enc('echo changed\n'));
    await other.remote.gitDiscard(opened.repoId, [rel('run.sh')]);
  });

  it('a Windows checkout of a single page is recognised as made with core.autocrlf=true', async () => {
    const src = gitRepo({ 'README.md': '# Notes\n' });
    const dir = join(tempDir(), 'wt');
    git(src, ['-c', 'core.autocrlf=true', 'clone', '-q', src, dir]);
    git(dir, ['config', 'user.name', 'Desktop User']);
    git(dir, ['config', 'user.email', 'desktop@example.com']);
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle }, { nativeEol: 'crlf' });
    const { repoId } = await remote.openRepository(ROOT);
    expect(await remote.gitStatus(repoId)).toEqual([]);
    await remote.fsWriteFile(repoId, rel('README.md'), enc('# Notes\r\n\r\nMore.\r\n'));
    await remote.gitStage(repoId, [rel('README.md')]);
    await remote.gitCommit(repoId, 'c1', { message: 'More notes' } as never);
    expect(git(await onDisk(handle), ['show', 'HEAD:README.md'])).toBe('# Notes\n\nMore.');
  });

  it("git's locks a closed tab left in the middle of a write are removed by the next write, another program's are not", async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    const handle = await handleOf(dir);
    const gitDir = await handle.getDirectoryHandle('.git');
    const fs = createOpfsFileSystem(handle);
    // The tab that closed: it took the locks and recorded them, and never gave them back.
    const appData = await openIdbAppDataStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const left = await takeGitLocks(gitDir, ['index', 'HEAD']);
    await appData.set(`web.local-git-locks.${ID}`, left.records);
    const { remote } = await tab({ [ID]: handle }, { appData });
    const { repoId } = await remote.openRepository(ROOT);
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await remote.gitStage(repoId, [rel('docs/a.md')]);
    expect(await fs.stat(rel('.git/index.lock'))).toBeNull();
    expect(await fs.stat(rel('.git/HEAD.lock'))).toBeNull();
    expect(await appData.get(`web.local-git-locks.${ID}`)).toBeUndefined();
    // A lock another program made (not one the browser recorded) stays, and the write waits for it.
    await fs.writeFile(rel('.git/index.lock'), new Uint8Array());
    await expect(remote.gitUnstage(repoId, [rel('docs/a.md')])).rejects.toMatchObject({ code: 'LOCKED', details: { reason: 'local-git-lock' } });
    expect(await fs.stat(rel('.git/index.lock'))).not.toBeNull();
  });

  it('merging branches and setting changes aside stay with the usual git tools for now', async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    git(dir, ['branch', '-q', 'feature']);
    const handle = await handleOf(dir);
    const { remote } = await tab({ [ID]: handle });
    const { repoId } = await remote.openRepository(ROOT);
    const refused = { code: 'UNSUPPORTED', details: { reason: 'local-folder-merge' } };
    await expect(remote.gitMerge(repoId, 'm1', 'feature', {} as never)).rejects.toMatchObject(refused);
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('# A, edited\n'));
    await expect(remote.gitStashPush(repoId, 'wip', {} as never)).rejects.toMatchObject(refused);
    expect(new TextDecoder().decode(await createOpfsFileSystem(handle).readFile(rel('docs/a.md')))).toBe('# A, edited\n');
  });

  it("says that the repository's hooks and signing do not run in the browser", async () => {
    const dir = gitRepo({ 'docs/a.md': '# A\n' });
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
    git(dir, ['config', 'commit.gpgsign', 'true']);
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const { repoId } = await remote.openRepository(ROOT);
    expect((await remote.gitIdentity(repoId)).notRun).toEqual({ hooks: true, signing: true });
  });
});

describe("git's lock files in a folder of the computer", () => {
  it('are made empty where git makes them, given back, and left alone once another program changed them', async () => {
    const root = new MemDir('handbook');
    const gitDir = await root.getDirectoryHandle('.git', { create: true });
    const fs = createOpfsFileSystem(root);
    const locks = await takeGitLocks(gitDir, ['index', 'HEAD', 'refs/heads/feature/x']);
    expect(locks.records.map((r) => r.file)).toEqual(['index.lock', 'HEAD.lock', 'refs/heads/feature/x.lock']);
    expect(locks.paths).toEqual(['.git/index.lock', '.git/HEAD.lock', '.git/refs/heads/feature/x.lock']);
    for (const p of locks.paths) expect((await fs.stat(rel(p)))?.size).toBe(0);
    expect(await locks.intact()).toBe(true);
    // Another program wrote into one of them (it took the lock in the same moment): no longer the browser's.
    await fs.writeFile(rel('.git/HEAD.lock'), enc('ref: refs/heads/main\n'));
    expect(await locks.intact()).toBe(false);
    await locks.release();
    expect(await fs.stat(rel('.git/index.lock'))).toBeNull();
    expect(await fs.stat(rel('.git/refs/heads/feature/x.lock'))).toBeNull();
    expect(new TextDecoder().decode(await fs.readFile(rel('.git/HEAD.lock')))).toBe('ref: refs/heads/main\n');
  });

  it("an empty lock made again by another program is not the browser's either", async () => {
    const root = new MemDir('handbook');
    const gitDir = await root.getDirectoryHandle('.git', { create: true });
    const fs = createOpfsFileSystem(root);
    const locks = await takeGitLocks(gitDir, ['index']);
    await fs.remove(rel('.git/index.lock'));
    await fs.writeFile(rel('.git/index.lock'), new Uint8Array());
    expect(await locks.intact()).toBe(false);
    await locks.release();
    expect(await fs.stat(rel('.git/index.lock'))).not.toBeNull();
  });

  it('one held already: LOCKED, and the locks taken before it are given back', async () => {
    const root = new MemDir('handbook');
    const gitDir = await root.getDirectoryHandle('.git', { create: true });
    const fs = createOpfsFileSystem(root);
    await fs.writeFile(rel('.git/config.lock'), enc('[core]\n'));
    await expect(takeGitLocks(gitDir, ['index', 'HEAD', 'config'])).rejects.toMatchObject({
      code: 'LOCKED',
      details: { reason: 'local-git-lock', path: '.git/config.lock' },
    });
    expect(await fs.stat(rel('.git/index.lock'))).toBeNull();
    expect(await fs.stat(rel('.git/HEAD.lock'))).toBeNull();
    expect(new TextDecoder().decode(await fs.readFile(rel('.git/config.lock')))).toBe('[core]\n');
  });
});
