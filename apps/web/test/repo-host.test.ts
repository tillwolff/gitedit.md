import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Draft, RelPath, WatchEvent } from '@gitedit/platform';
import { openIdbAppDataStore, openTabChannel, type BroadcastChannelLike, type LockManagerLike } from '@gitedit/platform-web';
import { MemDir, memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createLoopbackPair, createRpc, type RpcEndpoint } from '@gitedit/rpc';
import type { AppHostApi, AppHostEvents } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { createRepoHost, type RepoHost } from '../src/repo/host';
import { repoIdOf, repoNameOf } from '../src/repo/paths';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const rel = (p: string) => p as RelPath;

/** One origin: OPFS, IndexedDB, Web Locks and BroadcastChannel shared by every tab made with {@link Origin.tab}. */
interface Origin {
  readonly root: MemDir;
  readonly locks: LockManagerLike;
  readonly broadcast: (name: string) => BroadcastChannelLike;
  readonly idb: IDBFactory;
}

const hosts: RepoHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose();
});

async function origin(files: Record<string, string> = {}, o: { git?: boolean } = {}): Promise<Origin> {
  const root = new MemDir();
  const repo = await (await root.getDirectoryHandle('repos', { create: true })).getDirectoryHandle('handbook', { create: true });
  if (o.git !== false) await repo.getDirectoryHandle('.git', { create: true }).then((g) => g.getFileHandle('HEAD', { create: true }));
  for (const [path, text] of Object.entries(files)) {
    const segs = path.split('/');
    let dir = repo;
    for (const s of segs.slice(0, -1)) dir = await dir.getDirectoryHandle(s, { create: true });
    const w = await (await dir.getFileHandle(segs.at(-1)!, { create: true })).createWritable();
    await w.write(enc(text));
    await w.close();
  }
  return { root, locks: memoryLocks(), broadcast: memoryBroadcast(), idb: new IDBFactory() };
}

/** A tab: its own repo host over the origin's storage, and a connection to it like the page's. */
async function tab(o: Origin) {
  const appData = await openIdbAppDataStore({ indexedDB: o.idb, keyRange: IDBKeyRange });
  const host = createRepoHost({ root: o.root, appData, tabs: openTabChannel(o.broadcast), locks: o.locks });
  hosts.push(host);
  const connect = () => {
    const [a, b] = portPair();
    host.connect(b);
    const rpc = createRpc<AppHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' });
    const events: WatchEvent[][] = [];
    const appDataChanged: string[] = [];
    rpc.on('fs-events', (e) => events.push([...e.events]));
    rpc.on('app-data-changed', (e) => appDataChanged.push(e.key));
    return { rpc, remote: rpc.remote, events, appDataChanged };
  };
  return { host, connect };
}

/** Two connected endpoints that, like `MessagePort`s, tell one side when the other closed. */
function portPair(): [RpcEndpoint, RpcEndpoint] {
  const [a, b] = createLoopbackPair();
  const closers: [(() => void)[], (() => void)[]] = [[], []];
  const wrap = (ep: RpcEndpoint, me: 0 | 1): RpcEndpoint => ({
    ...ep,
    onClose: (l) => void closers[me].push(l),
    close: () => queueMicrotask(() => closers[me === 0 ? 1 : 0].forEach((l) => l())),
  });
  return [wrap(a, 0), wrap(b, 1)];
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('repo paths', () => {
  it('opens only /repos/<name>', async () => {
    expect(repoNameOf('/repos/handbook')).toBe('handbook');
    expect(repoNameOf('/repos/handbook/')).toBe('handbook');
    for (const bad of ['/repos/', '/repos/a/b', '/other/x', 'repos/x', '/repos/..', '/repos/.git', '/repos/a\u0000', '/repos/Café'])
      expect(repoNameOf(bad)).toBeNull();
    expect(await repoIdOf('/repos/handbook')).toMatch(/^[0-9a-f]{20}$/);
    expect(await repoIdOf('/repos/handbook')).toBe(await repoIdOf('/repos/handbook'));
    expect(await repoIdOf('/repos/handbook')).not.toBe(await repoIdOf('/repos/Handbook'));
  });
});

describe('createRepoHost (the repo worker, files)', () => {
  it('lists the spelling dictionaries: English (US) ships with the app, the others are not installed', async () => {
    const { remote } = (await tab(await origin())).connect();
    const list = await remote.dictionaryList();
    expect(list.find((d) => d.lang === 'en-US')).toMatchObject({ installed: true, bundled: true });
    expect(list.filter((d) => d.installed).map((d) => d.lang)).toEqual(['en-US']);
    expect(list.length).toBeGreaterThan(1);
    await expect(remote.dictionaryRead('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('installs a dictionary as a task: progress events, taskCancel stops it, a task id is used once (F57)', async () => {
    const o = await origin();
    const appData = await openIdbAppDataStore({ indexedDB: o.idb, keyRange: IDBKeyRange });
    const calls: string[] = [];
    let release!: () => void;
    const host = createRepoHost({
      root: o.root,
      appData,
      tabs: openTabChannel(o.broadcast),
      locks: o.locks,
      dictionaries: {
        list: async () => [],
        read: async () => ({ aff: new Uint8Array(), dic: new Uint8Array() }),
        remove: async (lang) => void calls.push(`remove ${lang}`),
        install: async (lang, signal, progress) => {
          calls.push(`install ${lang}`);
          progress({ phase: 'download', message: 'Downloading German (Germany)', fraction: 0.5 });
          await new Promise<void>((resolve, reject) => {
            release = resolve;
            signal.addEventListener('abort', () => reject(Object.assign(new Error('stop'), { code: 'CANCELLED' })), { once: true });
          });
        },
      },
    });
    hosts.push(host);
    const [a, b] = portPair();
    host.connect(b);
    const rpc = createRpc<AppHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' });
    const progress: AppHostEvents['task-progress'][] = [];
    rpc.on('task-progress', (p) => progress.push(p));
    const first = rpc.remote.dictionaryInstall('de-DE', 'dict-1');
    await vi.waitFor(() => expect(progress).toEqual([{ taskId: 'dict-1', phase: 'download', message: 'Downloading German (Germany)', fraction: 0.5 }]));
    await expect(rpc.remote.dictionaryInstall('de-DE', 'dict-1')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await (rpc.remote as unknown as AppGitHostApi).taskCancel('dict-1');
    await expect(first).rejects.toBeTruthy();
    const second = rpc.remote.dictionaryInstall('fr', 'dict-2');
    await vi.waitFor(() => expect(calls).toEqual(['install de-DE', 'install fr']));
    release();
    await second;
    await rpc.remote.dictionaryRemove('fr');
    expect(calls.at(-1)).toBe('remove fr');
  });

  it('inspects folders: missing, a plain folder, a repository with a GitEdit config', async () => {
    const o = await origin({ '.gitedit/config.yml': '﻿spaces:\n  - docs\n' });
    await (await o.root.getDirectoryHandle('repos')).getDirectoryHandle('plain', { create: true });
    const { remote } = (await tab(o)).connect();
    expect(await remote.inspectFolder('/repos/missing')).toMatchObject({ exists: false, repository: null });
    expect(await remote.inspectFolder('/elsewhere')).toMatchObject({ exists: false, repository: null });
    expect(await remote.inspectFolder('/repos/plain')).toMatchObject({ exists: true, isDirectory: true, repository: null });
    expect(await remote.inspectFolder('/repos/handbook')).toMatchObject({
      exists: true,
      displayName: 'handbook',
      hasRepoConfig: true,
      repository: { root: '/repos/handbook', gitDir: '/repos/handbook/.git', isBare: false },
    });
  });

  it('does not read a config of more than a megabyte to look for its docs root (P4)', async () => {
    // Such a config is not used (`MAX_CONFIG_FILE_BYTES`): Setup asks for the docs root.
    const o = await origin({ '.gitedit/config.yml': `version: 1\nspaces:\n  - docs\n${'# comment\n'.repeat(110_000)}` });
    const { remote } = (await tab(o)).connect();
    expect(await remote.inspectFolder('/repos/handbook')).toMatchObject({ exists: true, hasRepoConfig: false });
  });

  it('opens a repository, reads and writes its files, and refuses the git folder and other places', async () => {
    const o = await origin({ 'docs/a.md': '# A\n', 'README.md': 'hi' });
    const { remote } = (await tab(o)).connect();
    const opened = await remote.openRepository('/repos/handbook');
    expect(opened.repoId).toBe(await repoIdOf('/repos/handbook'));
    expect(opened.caps.engine).toBe('web-isogit');
    expect(opened.caps.readOnlyReason).toBeUndefined();
    expect(opened.fsCaps).toMatchObject({ caseSensitive: true, trash: false });
    const id = opened.repoId;

    expect(dec(await remote.fsReadFile(id, rel('docs/a.md')))).toBe('# A\n');
    const st = await remote.fsWriteFile(id, rel('docs/b.md'), enc('# B\n'), { ifMtime: null, mkdirp: true });
    expect(st).toMatchObject({ kind: 'file', size: 4 });
    expect((await remote.fsReadDir(id, rel('docs'))).map((e) => e.name)).toEqual(['a.md', 'b.md']);
    expect(await remote.fsReadMany(id, [rel('docs/a.md'), rel('missing.md')])).toHaveLength(1);
    await remote.fsRename(id, rel('docs/b.md'), rel('docs/c.md'));
    expect(await remote.fsStatMany(id, [rel('docs/b.md'), rel('docs/c.md')])).toEqual([null, expect.objectContaining({ kind: 'file' })]);
    await remote.fsRemove(id, rel('docs/c.md'));
    expect(await remote.fsStat(id, rel('docs/c.md'))).toBeNull();

    await expect(remote.fsReadFile(id, rel('.git/HEAD'))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(remote.fsWriteFile(id, rel('docs/.GIT/x'), enc(''))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(remote.fsRename(id, rel('README.md'), rel('.git/README.md'))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    // Git calls name paths too (F58 security review, S3).
    const bad = '.git/config' as RelPath;
    const git = remote as unknown as AppGitHostApi;
    await expect(git.gitMove(id, bad, rel('docs/config'))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitStage(id, [rel('README.md'), bad])).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitDiscard(id, [bad])).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitStatus(id, { pathspec: [bad] })).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitCommit(id, 't', { message: 'x', only: [bad] })).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitRecordMoves(id, [{ from: rel('README.md'), to: bad }])).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(git.gitStage(id, ['./README.md' as RelPath])).rejects.toMatchObject({ code: 'INVALID_PATH' });
    // The git folder's other spellings, and names Windows reads as "..".
    for (const p of ['.git /config', '.GIT./x', 'docs/.git::$INDEX_ALLOCATION/x', '.g\u200Cit/config', 'git~1/config', 'docs/.. /x'])
      await expect(remote.fsWriteFile(id, rel(p), enc(''))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    // History may name a file in NFD (written on a Mac): reading it at a revision is no path error.
    await expect(git.gitReadBlob(id, 'HEAD', 'cafe\u0301.md' as RelPath)).rejects.not.toMatchObject({ code: 'INVALID_PATH' });
    await expect(git.gitStage(id, ['cafe\u0301.md' as RelPath])).rejects.toMatchObject({ code: 'INVALID_PATH' });
    // Config can hold credentials: only the settings the app reads.
    await expect(git.gitConfig(id, 'remote.origin.url')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await git.gitConfig(id, 'merge.conflictStyle')).toBeNull();
    await expect(remote.openRepository('/elsewhere')).rejects.toMatchObject({ code: 'NOT_A_REPOSITORY' });
    await expect(remote.openRepository('/repos/missing')).rejects.toMatchObject({ code: 'NOT_A_REPOSITORY' });
    await expect(remote.fsStat('nope', rel('README.md'))).rejects.toMatchObject({ code: 'NO_REPOSITORY' });

    await remote.closeRepository(id);
    await expect(remote.fsStat(id, rel('README.md'))).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
  });

  it("lets the tab's workers read a repository the page opened, until the page closes it", async () => {
    const o = await origin({ 'README.md': 'hi' });
    const t = await tab(o);
    const page = t.connect().remote;
    const worker = t.connect().remote; // the workspace worker's own port, which never opens the repository itself
    const { repoId } = await page.openRepository('/repos/handbook');
    expect(dec(await worker.fsReadFile(repoId, rel('README.md')))).toBe('hi');
    await page.closeRepository(repoId);
    await expect(worker.fsReadFile(repoId, rel('README.md'))).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
  });

  it('refuses a folder without .git', async () => {
    const o = await origin({ 'a.md': '' }, { git: false });
    const { remote } = (await tab(o)).connect();
    await expect(remote.openRepository('/repos/handbook')).rejects.toMatchObject({ code: 'NOT_A_REPOSITORY' });
  });

  it('walks in pages with a cursor, skips ignored paths and never enters .git', async () => {
    const files: Record<string, string> = { 'node_modules/x/index.md': '', 'build/out.md': '' };
    for (let i = 0; i < 25; i++) files[`docs/p${String(i).padStart(2, '0')}.md`] = '';
    const o = await origin(files);
    const t = await tab(o);
    const { remote } = t.connect();
    const { repoId } = await remote.openRepository('/repos/handbook');
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { paths: RelPath[]; cursor: string | null } = await remote.fsWalk(repoId, rel(''), {
        cursor,
        limit: 10,
        ignore: ['**/node_modules/**', 'build/'],
      });
      seen.push(...page.paths);
      cursor = page.cursor;
      pages++;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(seen.every((p) => p.startsWith('docs/'))).toBe(true);
    // A cursor belongs to its connection.
    const other = t.connect().remote;
    await other.openRepository('/repos/handbook');
    const first = await remote.fsWalk(repoId, rel(''), { cursor: null, limit: 1 });
    await expect(other.fsWalk(repoId, rel(''), { cursor: first.cursor, limit: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('reports its own writes to watches (with their ignore globs) and to the other tabs', async () => {
    const o = await origin({ 'docs/a.md': '', 'docs/sub/b.md': '' });
    const a = (await tab(o)).connect();
    const b = (await tab(o)).connect();
    const { repoId } = await a.remote.openRepository('/repos/handbook');
    await b.remote.openRepository('/repos/handbook');
    await a.remote.watchStart(repoId, { ignore: ['drafts/**'] });
    await b.remote.watchStart(repoId, { ignore: [] });

    await a.remote.fsWriteFile(repoId, rel('docs/a.md'), enc('changed'));
    await a.remote.fsWriteFile(repoId, rel('docs/new.md'), enc('new'));
    await a.remote.fsWriteFile(repoId, rel('drafts/x.md'), enc('x'), { mkdirp: true });
    await a.remote.fsRename(repoId, rel('docs/sub'), rel('docs/moved'));
    await a.remote.fsRemove(repoId, rel('docs/new.md'));
    await settle();
    expect(a.events).toEqual([
      [{ type: 'update', path: 'docs/a.md' }],
      [{ type: 'create', path: 'docs/new.md' }],
      [{ type: 'overflow' }],
      [{ type: 'delete', path: 'docs/new.md' }],
    ]);
    expect(b.events).toEqual([
      [{ type: 'update', path: 'docs/a.md' }],
      [{ type: 'create', path: 'docs/new.md' }],
      [{ type: 'create', path: 'drafts/x.md' }],
      [{ type: 'overflow' }],
      [{ type: 'delete', path: 'docs/new.md' }],
    ]);
  });

  it('lets one tab write a repository: the other gets LOCKED until the first closes it', async () => {
    const o = await origin({ 'a.md': 'a' });
    const first = (await tab(o)).connect();
    const second = (await tab(o)).connect();
    const { repoId } = await first.remote.openRepository('/repos/handbook');
    await second.remote.openRepository('/repos/handbook');
    await first.remote.fsWriteFile(repoId, rel('a.md'), enc('first'));
    await expect(second.remote.fsWriteFile(repoId, rel('a.md'), enc('second'))).rejects.toMatchObject({ code: 'LOCKED', retryable: true });
    await expect(second.remote.fsMkdir(repoId, rel('x'))).rejects.toMatchObject({ code: 'LOCKED' });
    expect(dec(await second.remote.fsReadFile(repoId, rel('a.md')))).toBe('first');
    await first.remote.closeRepository(repoId);
    await settle();
    await second.remote.fsWriteFile(repoId, rel('a.md'), enc('second'));
    expect(dec(await second.remote.fsReadFile(repoId, rel('a.md')))).toBe('second');
  });

  it('keeps app data and drafts, and tells the other tabs which key changed', async () => {
    const o = await origin();
    const a = (await tab(o)).connect();
    const b = (await tab(o)).connect();
    await a.remote.appDataSet('settings', { theme: 'dark' });
    await settle();
    expect(await b.remote.appDataGet('settings')).toEqual({ theme: 'dark' });
    expect(b.appDataChanged).toEqual(['settings']);
    expect(a.appDataChanged).toEqual([]);
    await a.remote.appDataDelete('settings');
    expect(await a.remote.appDataKeys()).toEqual([]);

    const draft: Draft = { repoId: 'r1', path: rel('docs/a.md'), baseBlobOid: null, text: 'hello', savedAt: 1, lastEditBy: 'you' };
    await a.remote.draftPut(draft);
    expect(await b.remote.draftGet('r1', rel('docs/a.md'))).toMatchObject({ text: 'hello' });
    expect(await b.remote.draftList('r1')).toHaveLength(1);
    await b.remote.draftDelete('r1', rel('docs/a.md'));
    expect(await a.remote.draftList()).toEqual([]);
  });

  it('answers what is not built yet with NOT_IMPLEMENTED, and what the web cannot do with UNSUPPORTED', async () => {
    const o = await origin();
    const { remote } = (await tab(o)).connect();
    await remote.openRepository('/repos/handbook');
    await expect(remote.initRepository('/repos/new')).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    await expect(remote.cloneRepository('t', 'https://github.com/a/b', '/repos/b')).rejects.toMatchObject({ code: 'NETWORK' });
    await expect(remote.probeGit()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(remote.downloadImage('https://example.com/a.png')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(await remote.ping()).toMatchObject({ from: 'repo-host' });
  });

  it('checks that the browser keeps files before a download, and again after a failed check (F58)', async () => {
    const o = await origin();
    const real = o.root.getFileHandle.bind(o.root);
    // Like Playwright's WebKit on Windows: writes succeed and keep nothing.
    o.root.getFileHandle = async (name, opts) => {
      const handle = await real(name, opts);
      handle.createWritable = async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} });
      return handle;
    };
    const { remote } = (await tab(o)).connect();
    await expect(remote.cloneRepository('t', 'https://github.com/a/b', '/repos/b')).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'no-storage' },
    });
    // Nothing was started: no repository folder, no check file.
    expect([...(await o.root.getDirectoryHandle('repos')).children.keys()]).toEqual(['handbook']);
    expect([...o.root.children.keys()].filter((n) => n.startsWith('.gitedit-storage-check'))).toEqual([]);
    // Once the storage keeps files, the next download checks again and goes on (to the network, which this test has not).
    o.root.getFileHandle = real;
    await expect(remote.cloneRepository('u', 'https://github.com/a/b', '/repos/b')).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('closes the repositories of a connection that went away', async () => {
    const o = await origin();
    const t = await tab(o);
    const page = t.connect();
    const { repoId } = await page.remote.openRepository('/repos/handbook');
    expect(t.host.openRepositoryIds()).toEqual([repoId]);
    page.rpc.close();
    await settle();
    expect(t.host.openRepositoryIds()).toEqual([]);
  });

  it('lets the other tab write once the writer connection went away, and stops reporting to a stopped watch', async () => {
    const o = await origin({ 'a.md': 'a' });
    const first = (await tab(o)).connect();
    const second = (await tab(o)).connect();
    const { repoId } = await first.remote.openRepository('/repos/handbook');
    await second.remote.openRepository('/repos/handbook');
    const { watchId } = await second.remote.watchStart(repoId, { ignore: [] });
    await first.remote.fsWriteFile(repoId, rel('a.md'), enc('first'));
    await settle();
    expect(second.events).toHaveLength(1);
    await second.remote.watchStop(watchId);
    first.rpc.close();
    await settle();
    await second.remote.fsWriteFile(repoId, rel('a.md'), enc('second'));
    await settle();
    expect(second.events).toHaveLength(1);
  });

  it('does not keep a writer lock for a repository that was closed and opened again while the lock was asked for', async () => {
    const o = await origin({ 'a.md': 'a' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const locks = o.locks;
    // Only the writer lock is slow: the open lock every open takes (S1) is not the one asked for here.
    const slowLocks: LockManagerLike = {
      request: async (name, options, callback) => (name.startsWith('gitedit:repo-writer:') && (await gate), locks.request(name, options, callback)),
    };
    const t = await tab({ ...o, locks: slowLocks });
    const { remote } = t.connect();
    const { repoId } = await remote.openRepository('/repos/handbook');
    const write = remote.fsWriteFile(repoId, rel('a.md'), enc('x'));
    await settle();
    await remote.closeRepository(repoId);
    await remote.openRepository('/repos/handbook');
    release();
    expect(await write.catch((e: { code: string }) => e.code)).toBe('NO_REPOSITORY');
    // The lock the first request got was let go, so this tab (the new entry) can take it.
    await remote.fsWriteFile(repoId, rel('a.md'), enc('y'));
    expect(dec(await remote.fsReadFile(repoId, rel('a.md')))).toBe('y');
  });

  it('refuses malformed options with INVALID_ARGUMENT', async () => {
    const o = await origin();
    const { remote } = (await tab(o)).connect();
    const { repoId } = await remote.openRepository('/repos/handbook');
    const call = remote as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await expect(call['watchStart']!(repoId, undefined)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call['watchStart']!(repoId, { ignore: [1] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call['fsWalk']!(repoId, '', undefined)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call['fsWalk']!(repoId, '', { cursor: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
