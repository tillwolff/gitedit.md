/**
 * The repo worker's writes (the web plan's phase 3, "edit, commit and push in the browser"; D-36, D-60): pages written
 * in the browser's storage, the status from the host's journal of what it wrote, commits made offline and pushed once
 * online, pulls and branch switches that tell the app's watches which files changed, and other tabs that hear of every
 * git change. The git host is `git http-backend` in-process (`git-server.ts`), the browser's storage the in-memory
 * stand-ins of `@gitedit/platform-web/testing`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelPath, WatchEvent } from '@gitedit/platform';
import { openIdbAppDataStore, openTabChannel, type BroadcastChannelLike, type LockManagerLike } from '@gitedit/platform-web';
import { MemDir, memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createLoopbackPair, createRpc } from '@gitedit/rpc';
import type { AppHostEvents } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { createRepoHost, exportNameOf, WEB_IDENTITY_KEY, type RepoHost, type RepoHostOptions } from '../src/repo/host';
import { createTestGitHost, git, type TestGitHost } from './git-server';

const rel = (p: string) => p as RelPath;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const ME = { name: 'Maria Keller', email: 'maria@example.com' };

let server: TestGitHost;
let bare: string;
const hosts: RepoHost[] = [];
const temps: string[] = [];
beforeEach(() => {
  server = createTestGitHost();
  bare = server.addRepo('acme/platform.git', [
    {
      'docs/guides/deploy.md': '# Deploy\n\nRun the pipeline.\n',
      'docs/guides/setup.md': '# Setup\n',
      'src/app.ts': 'export {};\n',
      'README.md': '# Platform\n',
    },
  ]);
  // Anonymous pushes, as the local git host of the Playwright suite allows them.
  git(bare, ['config', 'http.receivepack', 'true']);
});
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose();
  server.dispose();
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

interface Origin {
  readonly root: MemDir;
  readonly locks: LockManagerLike;
  readonly broadcast: (name: string) => BroadcastChannelLike;
  readonly idb: IDBFactory;
}

const newOrigin = (): Origin => ({ root: new MemDir(), locks: memoryLocks(), broadcast: memoryBroadcast(), idb: new IDBFactory() });

async function tab(origin: Origin, o: Partial<RepoHostOptions> = {}) {
  const appData = await openIdbAppDataStore({ indexedDB: origin.idb, keyRange: IDBKeyRange });
  const host = createRepoHost({
    root: origin.root,
    appData,
    tabs: openTabChannel(origin.broadcast),
    locks: origin.locks,
    http: async () => server,
    identity: async () => ME,
    ...o,
  });
  hosts.push(host);
  const [a, b] = createLoopbackPair();
  host.connect(b);
  const rpc = createRpc<AppGitHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' });
  const changes: AppHostEvents['repo-change'][] = [];
  const fsEvents: WatchEvent[] = [];
  rpc.on('repo-change', (e) => changes.push(e));
  rpc.on('fs-events', (e) => fsEvents.push(...e.events));
  return { remote: rpc.remote, changes, fsEvents, appData };
}

/** Someone else's clone of the served repository, to push from. */
function otherClone(): string {
  const d = mkdtempSync(join(tmpdir(), 'ge-web-other-'));
  temps.push(d);
  git(d, ['clone', '-q', bare, 'w']);
  return join(d, 'w');
}

const settle = () => new Promise((r) => setTimeout(r, 0));

// Real git and a git server in every test: slow machines (Windows under load) need more than the default 5 s.
describe('repo worker writes (phase 3: edit, commit and push, offline first)', { timeout: 30_000 }, () => {
  it('edits a page, commits it offline, and pushes it once online', async () => {
    let online = true;
    const origin = newOrigin();
    const { remote, changes } = await tab(origin, { online: () => online });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId, caps } = await remote.openRepository('/repos/p');
    expect(caps.readOnlyReason).toBeUndefined();
    expect(await remote.gitStatus(repoId)).toEqual([]);

    // Offline from here: the edit, the status and the commit need no network.
    online = false;
    server.failWith = 503;
    await remote.fsWriteFile(repoId, rel('docs/guides/deploy.md'), enc('# Deploy\n\nRun the pipeline, then check.\n'));
    await remote.fsWriteFile(repoId, rel('docs/guides/new.md'), enc('# New\n'), { mkdirp: true });
    expect((await remote.gitStatus(repoId)).map((e) => [e.path, e.kind, e.worktree])).toEqual([
      ['docs/guides/deploy.md', 'tracked', 'modified'],
      ['docs/guides/new.md', 'untracked', 'added'],
    ]);
    await remote.gitStage(repoId, [rel('docs/guides/deploy.md'), rel('docs/guides/new.md')]);
    const commit = await remote.gitCommit(repoId, 'commit-1', { message: 'Explain the check' });
    expect(commit).toMatchObject({ branch: 'main', summary: { files: 2, additions: 2, deletions: 1 } });
    expect(await remote.gitStatus(repoId)).toEqual([]);
    expect((await remote.gitSnapshot(repoId)).upstream).toMatchObject({ ahead: 1, behind: 0 });
    expect(changes.some((c) => c.change.kinds.includes('head') && c.change.ownOperation && c.change.snapshot.head.oid === commit.oid)).toBe(true);
    await expect(remote.gitPush(repoId, 'push-offline')).rejects.toMatchObject({ code: 'NETWORK' });

    online = true;
    server.failWith = null;
    expect(await remote.gitPush(repoId, 'push-1')).toMatchObject({ remote: 'origin', ref: 'refs/heads/main', outcome: 'pushed' });
    expect(git(bare, ['rev-parse', 'main'])).toBe(commit.oid);
    expect(git(bare, ['show', 'main:docs/guides/new.md'])).toBe('# New');
    expect((await remote.gitSnapshot(repoId)).upstream).toMatchObject({ ahead: 0, behind: 0 });
    // The code the browser never downloaded is still in the pushed commit.
    expect(git(bare, ['show', 'main:src/app.ts'])).toBe('export {};');
  });

  it('keeps a journal of what it wrote, so status looks only there', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    expect(await remote.gitStatus(repoId)).toEqual([]);
    // Written behind the host's back (no app does that on OPFS): not in the journal, so not looked at.
    const docs = await (await (await origin.root.getDirectoryHandle('repos')).getDirectoryHandle('p')).getDirectoryHandle('docs');
    const w = await (await docs.getFileHandle('sneaky.md', { create: true })).createWritable();
    await w.write(enc('x'));
    await w.close();
    await remote.fsWriteFile(repoId, rel('docs/guides/setup.md'), enc('# Setup, changed\n'));
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['docs/guides/setup.md']);
    // A folder moved: its files are not known one by one, so the next status looks at everything.
    await remote.fsRename(repoId, rel('docs/guides'), rel('docs/howto'));
    expect((await remote.gitStatus(repoId)).map((e) => `${e.kind} ${e.path}`)).toEqual([
      'tracked docs/guides/deploy.md',
      'tracked docs/guides/setup.md',
      'untracked docs/howto/deploy.md',
      'untracked docs/howto/setup.md',
      'untracked docs/sneaky.md',
    ]);
  });

  it('commits with the name and email the web app keeps, and needs one', async () => {
    const origin = newOrigin();
    const { remote, changes } = await tab(origin, { identity: async () => null });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('a\n'));
    await remote.gitStage(repoId, [rel('docs/a.md')]);
    await expect(remote.gitCommit(repoId, 'a', { message: 'A' })).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { reason: 'web-identity' } });
    expect(await remote.gitIdentity(repoId)).toMatchObject({ name: null, email: null });
    // The commit form's fields (GitService.saveIdentity): checked, then kept for every repository in this browser.
    const saveIdentity = (who: { name: string; email: string }) => (remote as unknown as Required<Pick<AppGitHostApi, 'gitSaveIdentity'>>).gitSaveIdentity(who);
    await expect(saveIdentity({ name: 'Jonas <x>', email: 'jonas@example.com' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(saveIdentity({ name: 'Jonas Weber', email: 'jonas' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    changes.length = 0;
    await saveIdentity({ name: ' Jonas Weber ', email: 'jonas@example.com' });
    await vi.waitFor(() => expect(changes.map((e) => e.change.kinds)).toContainEqual(['config']));
    expect(await remote.appDataGet(WEB_IDENTITY_KEY)).toEqual({ name: 'Jonas Weber', email: 'jonas@example.com' });
    expect(await remote.gitIdentity(repoId)).toMatchObject({ name: 'Jonas Weber', email: 'jonas@example.com' });
    const c = await remote.gitCommit(repoId, 'b', { message: 'A', signoff: true });
    const log = await remote.gitLog(repoId, { limit: 1 });
    expect(log.items[0]).toMatchObject({
      oid: c.oid,
      author: { name: 'Jonas Weber', email: 'jonas@example.com' },
      body: 'Signed-off-by: Jonas Weber <jonas@example.com>\n',
    });
    await expect(remote.gitCommit(repoId, 'c', { message: 'Signed', sign: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('sends the credentials the sign-in gives for the git host', async () => {
    const origin = newOrigin();
    const seen: (string | undefined)[] = [];
    const request = server.request.bind(server);
    server.request = (req) => {
      seen.push(Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1]);
      return request(req);
    };
    const asked: string[] = [];
    const { remote } = await tab(origin, {
      auth: async (url) => {
        asked.push(url);
        return { Authorization: 'Basic dG9rZW4=' };
      },
    });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    seen.length = 0;
    await remote.gitFetch(repoId, 'f');
    await remote.gitPush(repoId, 'p');
    expect(asked.every((u) => u === server.url('acme/platform.git'))).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h === 'Basic dG9rZW4=')).toBe(true);
    // A host that refuses them: AUTH_FAILED, with the host for "Sign in".
    server.failWith = 401;
    await expect(remote.gitFetch(repoId, 'g')).rejects.toMatchObject({ code: 'AUTH_FAILED', details: { host: 'git.test' } });
  });

  it('pulls and switches branches, telling the watches which files changed', async () => {
    const origin = newOrigin();
    const { remote, fsEvents } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    await remote.watchStart(repoId, { ignore: [] });
    const other = otherClone();
    writeFileSync(join(other, 'docs', 'guides', 'setup.md'), '# Setup\n\nFrom someone else.\n');
    git(other, ['commit', '-qam', 'Theirs']);
    git(other, ['push', '-q']);
    // An uncommitted edit of another page comes along.
    await remote.fsWriteFile(repoId, rel('docs/guides/deploy.md'), enc('# Deploy\n\nMine, not committed.\n'));
    fsEvents.length = 0;
    const pulled = await remote.gitPull(repoId, 'pull', { strategy: 'rebase' });
    expect(pulled).toMatchObject({ outcome: 'fast-forward', head: git(other, ['rev-parse', 'HEAD']) });
    await settle();
    expect(fsEvents).toEqual([{ type: 'update', path: 'docs/guides/setup.md' }]);
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/setup.md')))).toBe('# Setup\n\nFrom someone else.\n');
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['docs/guides/deploy.md']);

    await remote.gitCreateBranch(repoId, 'docs/try');
    expect(await remote.gitCheckout(repoId, 'switch', 'docs/try', { localChanges: 'carry' })).toMatchObject({ branch: 'docs/try' });
    await remote.gitStage(repoId, [rel('docs/guides/deploy.md')]);
    await remote.gitCommit(repoId, 'cm', { message: 'Try' });
    fsEvents.length = 0;
    await remote.gitCheckout(repoId, 'back', 'main', { localChanges: 'fail' });
    await settle();
    expect(fsEvents).toEqual([{ type: 'update', path: 'docs/guides/deploy.md' }]);
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/deploy.md')))).toBe('# Deploy\n\nRun the pipeline.\n');
    expect(await remote.gitPush(repoId, 'pub', { branch: 'docs/try', setUpstream: true })).toMatchObject({ outcome: 'created' });
    expect(git(bare, ['log', '-1', '--format=%s', 'docs/try'])).toBe('Try');
    // Nothing to set aside (F57).
    expect(await remote.gitStashPush(repoId, 'x')).toBeNull();
  });

  it('a page written while a pull runs lands after it, so the pull never overwrites it (review)', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const other = otherClone();
    writeFileSync(join(other, 'docs', 'guides', 'setup.md'), '# Setup\n\nFrom someone else.\n');
    git(other, ['commit', '-qam', 'Theirs']);
    git(other, ['push', '-q']);
    const before = await remote.fsStat(repoId, rel('docs/guides/setup.md'));
    // The pull's fetch waits until the test lets it go.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let fetching!: () => void;
    const started = new Promise<void>((resolve) => (fetching = resolve));
    const request = server.request.bind(server);
    server.request = async (req) => {
      if (req.method === 'POST') {
        fetching();
        await gate;
      }
      return request(req);
    };
    const pull = remote.gitPull(repoId, 'pull', { strategy: 'rebase' });
    await started;
    // The editor writes the page it last read (ifMtime) and another one while the pull runs: both wait for it.
    let landed = 0;
    const onPage = remote.fsWriteFile(repoId, rel('docs/guides/setup.md'), enc('# Setup\n\nTyped during the pull.\n'), { ifMtime: before!.mtimeMs });
    const onOther = remote.fsWriteFile(repoId, rel('docs/guides/deploy.md'), enc('# Deploy\n\nAlso typed.\n')).then(() => landed++);
    void onPage.catch(() => {});
    for (let i = 0; i < 5; i++) await settle();
    expect(landed).toBe(0);
    release();
    expect(await pull).toMatchObject({ outcome: 'fast-forward' });
    // The pull changed the page under the editor: its write is refused (the editor merges, D-37), nothing is lost.
    await expect(onPage).rejects.toMatchObject({ code: 'CONFLICT' });
    await onOther;
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/setup.md')))).toBe('# Setup\n\nFrom someone else.\n');
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['docs/guides/deploy.md']);
  });

  it('a page written during the first full status still shows in the next one (review)', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const status = remote.gitStatus(repoId);
    await remote.fsWriteFile(repoId, rel('README.md'), enc('# Platform\n\nEdited during the walk.\n'));
    await status;
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['README.md']);
    // Twice more, from the journal only.
    await remote.fsWriteFile(repoId, rel('docs/guides/setup.md'), enc('# Setup\n\nAnd here.\n'));
    expect((await remote.gitStatus(repoId)).map((e) => e.path)).toEqual(['README.md', 'docs/guides/setup.md']);
  });

  it('counts the commits only in this browser, and downloads a copy git opens as it is (NFR-05)', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const web = remote as unknown as Required<Pick<AppGitHostApi, 'gitUnpushed' | 'repoExportZip'>>;
    expect(await web.gitUnpushed(repoId)).toBe(0);
    await remote.fsWriteFile(repoId, rel('docs/a.md'), enc('a\n'));
    await remote.gitStage(repoId, [rel('docs/a.md')]);
    await remote.gitCommit(repoId, 'a', { message: 'A' });
    await remote.gitCreateBranch(repoId, 'docs/b');
    await remote.gitCheckout(repoId, 'b', 'docs/b', { localChanges: 'carry' });
    await remote.fsWriteFile(repoId, rel('docs/b.md'), enc('b\n'));
    await remote.gitStage(repoId, [rel('docs/b.md')]);
    await remote.gitCommit(repoId, 'b', { message: 'B' });
    // The new branch is on no remote: both commits are only here.
    expect(await web.gitUnpushed(repoId)).toBe(2);

    const { fileName, bytes } = await web.repoExportZip(repoId);
    expect(fileName).toBe('p.zip');
    const files = unzipSync(bytes);
    expect(Object.keys(files)).toContain('p/docs/b.md');
    const dir = mkdtempSync(join(tmpdir(), 'ge-web-zip-'));
    temps.push(dir);
    // Folders as entries of their own (git needs `.git/refs` and `.git/objects` even when empty).
    expect(Object.keys(files)).toContain('p/.git/refs/');
    for (const [name, data] of Object.entries(files)) {
      if (name.endsWith('/')) {
        mkdirSync(join(dir, name), { recursive: true });
        continue;
      }
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), data);
    }
    const copy = join(dir, 'p');
    expect(git(copy, ['log', '--format=%s', '-3'])).toBe('B\nA\nChange 1');
    expect(git(copy, ['fsck', '--connectivity-only', '--no-dangling'])).toBe('');
    expect(git(copy, ['branch', '--show-current'])).toBe('docs/b');
    expect(git(copy, ['status', '--porcelain'])).toBe('');

    expect(await remote.gitPush(repoId, 'pub', { branch: 'docs/b', setUpstream: true })).toMatchObject({ outcome: 'created' });
    expect(await web.gitUnpushed(repoId)).toBe(0);

    // A copy asked for while a commit runs waits for it: its branch names a commit that is in the copy.
    await remote.fsWriteFile(repoId, rel('docs/c.md'), enc('c\n'));
    await remote.gitStage(repoId, [rel('docs/c.md')]);
    const [committed, during] = await Promise.all([remote.gitCommit(repoId, 'c', { message: 'C' }), web.repoExportZip(repoId)]);
    const zipped = unzipSync(during.bytes);
    const head = new TextDecoder().decode(zipped['p/.git/refs/heads/docs/b']).trim();
    expect([committed.oid, git(copy, ['rev-parse', 'HEAD'])]).toContain(head);
    expect(Object.keys(zipped)).toContain(`p/.git/objects/${head.slice(0, 2)}/${head.slice(2)}`);
    // Cancelled: nothing is made.
    const ac = new AbortController();
    ac.abort();
    await expect(web.repoExportZip(repoId, ac.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('names the copy after the repository, never . or .. (which would unpack beside the folder)', () => {
    expect(exportNameOf('/repos/github.com+acme+handbook')).toBe('handbook');
    expect(exportNameOf('/repos/github.com+acme+my%20docs.git')).toBe('my-docs');
    expect(exportNameOf('/repos/host+a+..')).toBe('repository');
    expect(exportNameOf('/repos/host+a+.')).toBe('repository');
    expect(exportNameOf('/repos/host+a+..hidden')).toBe('hidden');
    expect(exportNameOf('/repos/host+a+%E0%A4')).toBe('E0-A4');
  });

  it('lets one tab write; the other hears of its commits and is refused until it closes the repository', async () => {
    const origin = newOrigin();
    const a = await tab(origin);
    await a.remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await a.remote.openRepository('/repos/p');
    const b = await tab(origin);
    await b.remote.openRepository('/repos/p');
    await b.remote.gitSnapshot(repoId);
    await a.remote.fsWriteFile(repoId, rel('docs/a.md'), enc('a\n'));
    await a.remote.gitStage(repoId, [rel('docs/a.md')]);
    const c = await a.remote.gitCommit(repoId, 't', { message: 'From tab A' });
    // Tab B reads the new snapshot when it hears of the commit: wait for it, however long its read takes.
    const heard = () => b.changes.some((e) => e.repoId === repoId && !e.change.ownOperation && e.change.snapshot.head.oid === c.oid);
    for (let i = 0; i < 200 && !heard(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(heard()).toBe(true);
    // Tab B reads what tab A wrote...
    expect(dec(await b.remote.fsReadFile(repoId, rel('docs/a.md')))).toBe('a\n');
    expect(await b.remote.gitStatus(repoId)).toEqual([]);
    // ...but cannot write while tab A has the repository open.
    await expect(b.remote.gitStage(repoId, [rel('docs/a.md')])).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(b.remote.gitPush(repoId, 'p')).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('stops a pull that would combine overlapping changes, with nothing changed', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const other = otherClone();
    writeFileSync(join(other, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nTheirs.\n');
    git(other, ['commit', '-qam', 'Theirs']);
    git(other, ['push', '-q']);
    await remote.fsWriteFile(repoId, rel('docs/guides/deploy.md'), enc('# Deploy\n\nMine.\n'));
    await remote.gitStage(repoId, [rel('docs/guides/deploy.md')]);
    const mine = await remote.gitCommit(repoId, 'm', { message: 'Mine' });
    await expect(remote.gitPush(repoId, 'p')).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    await expect(remote.gitPull(repoId, 'pull', { strategy: 'rebase' })).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'web-conflict' } });
    expect((await remote.gitSnapshot(repoId)).head.oid).toBe(mine.oid);
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/deploy.md')))).toBe('# Deploy\n\nMine.\n');
    // The remote's commit is known now: Sync can say the branch is behind.
    expect((await remote.gitSnapshot(repoId)).upstream).toMatchObject({ ahead: 1, behind: 1 });
  });

  it('merges a branch as the Merge screen does: set aside, preview, conflicts, resolve, finish, put back (F57)', async () => {
    const origin = newOrigin();
    const { remote, changes } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const deploy = rel('docs/guides/deploy.md');
    const commitPage = async (text: string, message: string) => {
      await remote.fsWriteFile(repoId, deploy, enc(text));
      await remote.gitStage(repoId, [deploy]);
      return remote.gitCommit(repoId, `c-${message}`, { message });
    };
    await remote.gitCreateBranch(repoId, 'feature');
    await remote.gitCheckout(repoId, 'co-1', 'feature', { localChanges: 'fail' });
    await commitPage('# Deploy\n\nRun the pipeline twice.\n', 'Feature');
    await remote.gitCheckout(repoId, 'co-2', 'main', { localChanges: 'fail' });
    const mine = await commitPage('# Deploy\n\nRun the pipeline once.\n', 'Main');
    // Work in progress elsewhere, set aside first (FR-GIT-04).
    await remote.fsWriteFile(repoId, rel('docs/guides/setup.md'), enc('# Setup\n\nWork in progress.\n'));
    await remote.fsWriteFile(repoId, rel('docs/guides/draft.md'), enc('# Draft\n'));

    const preview = await remote.gitMergeTree(repoId, 'main', 'feature');
    expect(preview).toMatchObject({ clean: false, incomingCommits: 1, conflicts: [{ path: deploy, kind: 'both-modified', hunks: 1 }] });
    const stash = await remote.gitStashPush(repoId, 'merge feature into main', { includeUntracked: true });
    expect(stash).toMatchObject({ gitEdit: true, branch: 'main' });
    expect(await remote.gitStatus(repoId)).toEqual([]);
    expect(await remote.gitStashes(repoId)).toMatchObject([{ oid: stash!.oid }]);

    const started = await remote.gitMerge(repoId, 'merge-1', 'feature', { message: 'Merge branch feature into main' });
    expect(started).toMatchObject({ outcome: 'conflicts', head: mine.oid, conflicts: [{ path: deploy, kind: 'both-modified', theirsLabel: 'feature' }] });
    expect((await remote.gitSnapshot(repoId)).operation).toMatchObject({ kind: 'merge', oursLabel: 'main', theirsLabel: 'feature', startedByGitEdit: true });
    expect(changes.some((c) => c.change.kinds.includes('operation'))).toBe(true);
    expect(dec(await remote.fsReadFile(repoId, deploy))).toBe(
      '# Deploy\n\n<<<<<<< HEAD\nRun the pipeline once.\n=======\nRun the pipeline twice.\n>>>>>>> feature\n',
    );
    expect((await remote.gitStatus(repoId)).map((e) => [e.path, e.kind])).toEqual([[deploy, 'unmerged']]);
    // Assets of both sides are readable by revision while the merge runs.
    expect(await remote.gitResolve(repoId, 'MERGE_HEAD')).toBe(await remote.gitResolve(repoId, 'feature'));

    await remote.gitResolve3(repoId, deploy, { content: enc('# Deploy\n\nRun the pipeline once, then twice.\n') });
    expect(await remote.gitConflicts(repoId)).toEqual([]);
    const done = await remote.gitContinueOperation(repoId, 'finish', { message: 'Merge branch feature into main' });
    expect(done).toMatchObject({ branch: 'main' });
    expect((await remote.gitSnapshot(repoId)).operation).toBeNull();
    expect((await remote.gitLog(repoId, { rev: 'HEAD', limit: 1 })).items[0]!.parents).toEqual([mine.oid, await remote.gitResolve(repoId, 'feature')]);

    await remote.gitStashApply(repoId, stash!.oid);
    await remote.gitStashDrop(repoId, stash!.oid);
    expect(await remote.gitStashes(repoId)).toEqual([]);
    expect((await remote.gitStatus(repoId)).map((e) => [e.path, e.kind])).toEqual([
      [rel('docs/guides/setup.md'), 'tracked'],
      [rel('docs/guides/draft.md'), 'untracked'],
    ]);
  });

  it('refuses a merge whose conflict is on a name in another Unicode form, keeping its NFC twin (F58 review part 2)', async () => {
    // Regression: the browser names files in NFC, so a conflicted `docs/e\u0301.md` (NFD, left out of the checkout) was
    // written over `docs/\u00e9.md`, the user's page, unsaved edits and all.
    const nfc = 'docs/\u00e9.md';
    const nfd = 'docs/e\u0301.md';
    const twins = server.addRepo('acme/twins.git', [{ [nfc]: '# Mine\n', [nfd]: 'base\n', 'README.md': '# Twins\n' }]);
    git(twins, ['config', 'http.receivepack', 'true']);
    const d = mkdtempSync(join(tmpdir(), 'ge-web-twins-'));
    temps.push(d);
    git(d, ['clone', '-q', twins, 'w']);
    const w = join(d, 'w');
    git(w, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(w, nfd), 'theirs\n');
    git(w, ['commit', '-qam', 'Theirs']);
    git(w, ['push', '-q', 'origin', 'other']);
    git(w, ['checkout', '-q', 'main']);
    writeFileSync(join(w, nfd), 'ours\n');
    git(w, ['commit', '-qam', 'Ours']);
    git(w, ['push', '-q', 'origin', 'main']);

    const { remote } = await tab(newOrigin());
    await remote.cloneRepository('c', server.url('acme/twins.git'), '/repos/t');
    const { repoId } = await remote.openRepository('/repos/t');
    await remote.fsWriteFile(repoId, rel(nfc), enc('UNSAVED WORK\n'));
    await remote.gitFetch(repoId, 'f');
    await expect(remote.gitMerge(repoId, 'm', 'origin/other', { message: 'Merge' })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'web-nfd-name', paths: [nfd] },
    });
    expect(dec(await remote.fsReadFile(repoId, rel(nfc)))).toBe('UNSAVED WORK\n');
    expect((await remote.gitSnapshot(repoId)).operation).toBeNull();
  });

  it('a merge that deletes a name in another Unicode form leaves its NFC twin alone (F58 review part 2)', async () => {
    const nfc = 'docs/\u00e9.md';
    const nfd = 'docs/e\u0301.md';
    const twins = server.addRepo('acme/twins2.git', [{ [nfc]: '# Mine\n', [nfd]: 'base\n', 'README.md': '# Twins\n' }]);
    git(twins, ['config', 'http.receivepack', 'true']);
    const d = mkdtempSync(join(tmpdir(), 'ge-web-twins-'));
    temps.push(d);
    git(d, ['clone', '-q', twins, 'w']);
    const w = join(d, 'w');
    git(w, ['checkout', '-q', '-b', 'other']);
    git(w, ['rm', '-q', nfd]);
    git(w, ['commit', '-qm', 'Remove the twin']);
    git(w, ['push', '-q', 'origin', 'other']);

    const { remote } = await tab(newOrigin());
    await remote.cloneRepository('c', server.url('acme/twins2.git'), '/repos/t');
    const { repoId } = await remote.openRepository('/repos/t');
    await remote.gitFetch(repoId, 'f');
    await expect(remote.gitMerge(repoId, 'm', 'origin/other', { message: 'Merge' })).resolves.toMatchObject({ outcome: 'merged' });
    expect(dec(await remote.fsReadFile(repoId, rel(nfc)))).toBe('# Mine\n');
  });

  it('a pull that merges stops at its conflicts, and the merge can be cancelled (F57)', async () => {
    const origin = newOrigin();
    const { remote } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const other = otherClone();
    writeFileSync(join(other, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nTheirs.\n');
    git(other, ['commit', '-qam', 'Theirs']);
    git(other, ['push', '-q']);
    await remote.fsWriteFile(repoId, rel('docs/guides/deploy.md'), enc('# Deploy\n\nMine.\n'));
    await remote.gitStage(repoId, [rel('docs/guides/deploy.md')]);
    const mine = await remote.gitCommit(repoId, 'm', { message: 'Mine' });
    const r = await remote.gitPull(repoId, 'pull', { strategy: 'merge' });
    expect(r).toMatchObject({ outcome: 'conflicts', head: mine.oid });
    expect((await remote.gitSnapshot(repoId)).operation).toMatchObject({ kind: 'merge', theirsLabel: 'origin/main' });
    await remote.gitAbortOperation(repoId);
    expect((await remote.gitSnapshot(repoId)).operation).toBeNull();
    expect(await remote.gitStatus(repoId)).toEqual([]);
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/deploy.md')))).toBe('# Deploy\n\nMine.\n');
  });
});

describe('repo worker moves and folders (git mv in the browser, #188)', { timeout: 30_000 }, () => {
  it('moves a page as git mv does: never over another file, into a new folder, telling the watches', async () => {
    const origin = newOrigin();
    const { remote, fsEvents } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    await remote.watchStart(repoId, { ignore: [] });
    await expect(remote.gitMove(repoId, rel('docs/missing.md'), rel('docs/x.md'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(remote.gitMove(repoId, rel('docs/guides/setup.md'), rel('docs/guides/deploy.md'))).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/deploy.md')))).toBe('# Deploy\n\nRun the pipeline.\n');
    expect(fsEvents).toEqual([]);

    await remote.gitMove(repoId, rel('docs/guides/deploy.md'), rel('docs/ops/deploy.md'));
    expect(dec(await remote.fsReadFile(repoId, rel('docs/ops/deploy.md')))).toBe('# Deploy\n\nRun the pipeline.\n');
    expect(await remote.fsStat(repoId, rel('docs/guides/deploy.md'))).toBeNull();
    await vi.waitFor(() =>
      expect(fsEvents).toEqual([
        { type: 'delete', path: 'docs/guides/deploy.md' },
        { type: 'create', path: 'docs/ops/deploy.md' },
      ]),
    );
    // Recorded in the index as git mv records it: a rename, nothing left untracked.
    expect((await remote.gitStatus(repoId)).map((e) => `${e.kind} ${e.origPath} -> ${e.path} ${e.index}`)).toEqual([
      'tracked docs/guides/deploy.md -> docs/ops/deploy.md renamed',
    ]);

    // A file git does not know moves on disk only; a change of case only is the same file.
    await remote.fsWriteFile(repoId, rel('notes.md'), enc('n\n'));
    await remote.gitMove(repoId, rel('notes.md'), rel('Notes.md'));
    expect(dec(await remote.fsReadFile(repoId, rel('Notes.md')))).toBe('n\n');
    expect((await remote.gitStatus(repoId)).filter((e) => e.kind === 'untracked').map((e) => e.path)).toEqual(['Notes.md']);

    // A whole folder: its files are not known one by one.
    fsEvents.length = 0;
    await remote.gitMove(repoId, rel('docs/ops'), rel('ops'));
    await vi.waitFor(() => expect(fsEvents).toEqual([{ type: 'overflow' }]));
  });

  it('records moves made on disk, and tells the watches about new folders only', async () => {
    const origin = newOrigin();
    const { remote, fsEvents } = await tab(origin);
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    await remote.watchStart(repoId, { ignore: [] });
    await remote.fsMkdir(repoId, rel('docs/new'), { recursive: true });
    await remote.fsMkdir(repoId, rel('docs/new'), { recursive: true });
    await vi.waitFor(() => expect(fsEvents).toEqual([{ type: 'create', path: 'docs/new' }]));

    await remote.fsRename(repoId, rel('README.md'), rel('docs/new/README.md'));
    await remote.gitRecordMoves(repoId, [{ from: rel('README.md'), to: rel('docs/new/README.md') }]);
    expect((await remote.gitStatus(repoId)).map((e) => `${e.kind} ${e.origPath} -> ${e.path} ${e.index}`)).toEqual([
      'tracked README.md -> docs/new/README.md renamed',
    ]);
    // Put back from HEAD, index and files, as the desktop's `git restore --worktree --staged` does: the move is undone.
    await remote.gitRestore(repoId, [rel('README.md'), rel('docs/new/README.md')], { source: 'HEAD', staged: true });
    expect(dec(await remote.fsReadFile(repoId, rel('README.md')))).toBe('# Platform\n');
    expect(await remote.fsStat(repoId, rel('docs/new/README.md'))).toBeNull();
    expect(await remote.gitStatus(repoId)).toEqual([]);
  });
});
