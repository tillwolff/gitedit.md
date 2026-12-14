/**
 * The local folder mode in the repo worker (the web plan's "Local folder mode", experimental, Chromium only; F59): a
 * folder of the computer that desktop git made, opened read-only as `/local/<id>`. The folder is a git repository made
 * with real git on disk and copied into the in-memory stand-in of a `FileSystemDirectoryHandle`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import type { RelPath, WatchEvent } from '@gitedit/platform';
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
import { LOCAL_GIT_CAPS, localFolderIdOf, localRootPath, localWatchIgnored, splitLocalEvents } from '../src/repo/local';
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

async function tab(folders: Record<string, LocalDirectoryHandle>) {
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
  const appData = await openIdbAppDataStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  const host = createRepoHost({
    root: new MemDir(),
    appData,
    tabs: openTabChannel(memoryBroadcast()),
    locks: memoryLocks(),
    readOnly: true,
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

describe('opening a folder of the computer (read-only)', () => {
  it('inspects and opens it read-only: pages, status and history as git sees them', async () => {
    const dir = gitRepo({ 'docs/index.md': '# Handbook\n', 'docs/guides/setup.md': '# Setup\n', 'src/app.ts': 'export {};\n' });
    git(dir, ['remote', 'add', 'origin', 'https://github.com/acme/handbook.git']);
    writeFileSync(join(dir, 'docs', 'index.md'), '# Handbook, edited on the desktop\n');
    const { remote } = await tab({ [ID]: await handleOf(dir) });
    const insp = await remote.inspectFolder(ROOT);
    expect(insp).toMatchObject({ absPath: ROOT, exists: true, isDirectory: true, displayName: 'handbook', originUrl: 'https://github.com/acme/handbook.git' });
    const opened = await remote.openRepository(ROOT);
    expect(opened.caps).toEqual(LOCAL_GIT_CAPS);
    expect(opened.caps.readOnlyReason).toMatch(/read-only/);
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
