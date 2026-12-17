/**
 * The repo worker's git (the web plan's phase 2, "read-only web app"; D-12, D-60): a public repository opened into
 * the browser's storage by a sparse partial clone, then read offline, old versions fetched when online. The git host is
 * `git http-backend` in-process (`git-server.ts`), the browser's storage the in-memory stand-ins of
 * `@gitedit/platform-web/testing`.
 */
import { createHash } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { openIdbAppDataStore, openTabChannel, type LockManagerLike } from '@gitedit/platform-web';
import { MemDir, memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createLoopbackPair, createRpc } from '@gitedit/rpc';
import type { AppHostEvents } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { createRepoHost, type RepoHost } from '../src/repo/host';
import { cloneProgressText, cloneUrlOf, inWebCheckout, remoteUrlForPage, repositoryNameOf, WEB_GIT_CAPS, WEB_GIT_CAPS_READ_ONLY } from '../src/repo/git';
import { createTestGitHost, git, type TestGitHost } from './git-server';

const rel = (p: string) => p as RelPath;
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

let server: TestGitHost;
const hosts: RepoHost[] = [];
beforeEach(() => {
  server = createTestGitHost();
});
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose();
  server.dispose();
});

async function tab(
  o: {
    online?: () => boolean;
    readOnly?: boolean;
    root?: MemDir;
    locks?: LockManagerLike;
    maxPackBytes?: number;
    auth?: (url: string) => Promise<Readonly<Record<string, string>> | null>;
  } = {},
) {
  const { root = new MemDir(), locks = memoryLocks(), ...rest } = o;
  const appData = await openIdbAppDataStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  const host = createRepoHost({ root, appData, tabs: openTabChannel(memoryBroadcast()), locks, http: async () => server, ...rest });
  hosts.push(host);
  const [a, b] = createLoopbackPair();
  host.connect(b);
  const rpc = createRpc<AppGitHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' });
  const progress: AppHostEvents['task-progress'][] = [];
  rpc.on('task-progress', (p) => progress.push(p));
  return { root, remote: rpc.remote, progress, appData };
}

const PAGES: Record<string, string>[] = [
  { 'docs/guides/deploy.md': '# Deploy\n\nFirst version.\n', 'docs/img/logo.png': 'PNG', 'src/app.ts': 'export {};\n', 'README.md': '# Platform\n' },
  { 'docs/guides/deploy.md': '# Deploy\n\nSecond version.\n', 'package.json': '{}\n' },
];

describe('web clone settings', () => {
  it('downloads pages, assets and settings, not the code', () => {
    const pages = [
      'docs/a.md',
      'README.md',
      'docs/img/a.png',
      'diagrams/flow.drawio.svg',
      'files/spec.pdf',
      '.gitedit/config.yml',
      '.gitignore',
      'docs/.gitignore',
    ];
    expect(pages.filter((p) => !inWebCheckout(rel(p)))).toEqual([]);
    expect(['src/app.ts', 'package.json', 'Dockerfile', 'go.mod'].filter((p) => inWebCheckout(rel(p)))).toEqual([]);
  });

  it('leaves out a path that is not canonical: to the file system it is another file (round 3 review, R3-11)', () => {
    // The clone and every later write ask this one rule. `docs//x.md` comes from a tree entry with an empty name; the
    // writer once asked a rule that let it in, and wrote and deleted `docs/x.md` for it.
    const odd = ['docs//x.md', '/x.md', 'docs/x.md/', 'docs/./x.md', 'docs/../x.md', 'docs\\x.md', 'docs/cafe\u0301.md'];
    expect(odd.filter((p) => inWebCheckout(rel(p)))).toEqual([]);
    expect(inWebCheckout(rel('docs/x.md'))).toBe(true);
  });

  it('takes HTTPS addresses only, without credentials', () => {
    expect(cloneUrlOf(' https://github.com/acme/platform/?tab=readme#top ')).toBe('https://github.com/acme/platform');
    expect(() => cloneUrlOf('git@github.com:acme/platform.git')).toThrow(/not a repository address/);
    expect(() => cloneUrlOf('http://github.com/acme/platform')).toThrow(/HTTPS/);
    expect(() => cloneUrlOf('https://me:secret@github.com/acme/platform')).toThrow(/password/);
    expect(repositoryNameOf('https://github.com/acme/platform.git')).toBe('acme/platform');
  });

  it('shows the page a remote address without the user name and password in it (round 3 review, R3-6)', () => {
    expect(remoteUrlForPage('https://maria:glpat-secret@gitlab.com/acme/handbook.git')).toBe('https://gitlab.com/acme/handbook.git');
    expect(remoteUrlForPage('https://ghp_secret@github.com/acme/handbook')).toBe('https://github.com/acme/handbook');
    expect(remoteUrlForPage('HTTP://u:p@git.example:8080/a/b.git?x=1#y')).toBe('HTTP://git.example:8080/a/b.git?x=1#y');
    // The last @ before the path ends the user part.
    expect(remoteUrlForPage('https://a@b:secret@host.example/r.git')).toBe('https://host.example/r.git');
    // git ends it at the first `/` only, so a password may hold a `?` or `#`.
    expect(remoteUrlForPage('https://maria:se?cr#et@host.example/r.git')).toBe('https://host.example/r.git');
    // An SSH user name is no secret; a password after it is.
    expect(remoteUrlForPage('ssh://git@github.com/acme/handbook.git')).toBe('ssh://git@github.com/acme/handbook.git');
    expect(remoteUrlForPage('ssh://git:secret@github.com/acme/handbook.git')).toBe('ssh://git@github.com/acme/handbook.git');
    // Nothing to remove.
    for (const plain of ['https://github.com/acme/handbook.git', 'git@github.com:acme/handbook.git', '../other.git', 'https://github.com/acme/a@b.git'])
      expect(remoteUrlForPage(plain)).toBe(plain);
  });

  it('reports progress as the board words it', () => {
    expect(cloneProgressText({ phase: 'files', completed: 412, total: 690 })).toMatchObject({ message: 'Downloading files · 412 of 690' });
    expect(cloneProgressText({ phase: 'writing', completed: 690, total: 690 }).fraction).toBe(1);
    expect(WEB_GIT_CAPS.readOnlyReason).toBeUndefined();
    expect(WEB_GIT_CAPS_READ_ONLY.readOnlyReason).toMatch(/read-only/);
  });
});

describe('repo worker git with a sign-in (F56, D-60)', () => {
  const AUTH = 'Basic bWFyaWE6Z2hvX3NlY3JldA==';

  it('clones a private repository with the sign-in, and sends it for the versions fetched later', async () => {
    server.addRepo('acme/private.git', PAGES);
    server.privateRepos.set('acme/private.git', AUTH);
    const asked: string[] = [];
    const { remote } = await tab({ auth: async (url) => (asked.push(url), { Authorization: AUTH }) });
    await remote.cloneRepository('c', server.url('acme/private.git'), '/repos/git.test+acme+private');
    expect(asked).toEqual([server.url('acme/private.git')]);
    expect(server.authLog.every((a) => a === AUTH)).toBe(true);
    const { repoId } = await remote.openRepository('/repos/git.test+acme+private');
    const log = await remote.gitLog(repoId, { rev: 'HEAD', limit: 10 });
    const before = server.authLog.length;
    expect(dec((await remote.gitReadBlob(repoId, log.items[1]!.oid, rel('docs/guides/deploy.md'))).bytes)).toBe('# Deploy\n\nFirst version.\n');
    expect(server.authLog.length).toBeGreaterThan(before);
    expect(server.authLog.slice(before).every((a) => a === AUTH)).toBe(true);
    expect(asked.slice(1).every((u) => u === server.url('acme/private.git'))).toBe(true);
  });

  it('asks for a sign-in without one, and says the host refused one it did not take', async () => {
    server.addRepo('acme/private.git', PAGES);
    server.privateRepos.set('acme/private.git', AUTH);
    const anonymous = await tab({ auth: async () => null });
    await expect(anonymous.remote.cloneRepository('a', server.url('acme/private.git'), '/repos/x')).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      details: { host: 'git.test' },
    });
    expect(server.authLog.every((a) => a === null)).toBe(true);
    const wrong = await tab({ auth: async () => ({ Authorization: 'Basic d3Jvbmc=' }) });
    await expect(wrong.remote.cloneRepository('b', server.url('acme/private.git'), '/repos/x')).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      details: { host: 'git.test' },
    });
  });
});

describe('repo worker git (phase 2: open a public repository, then read it offline)', () => {
  it('clones a public repository into the browser, then reads it like the desktop host', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const { remote, root, progress } = await tab();
    const loc = await remote.cloneRepository('clone-1', server.url('acme/platform.git'), '/repos/github.com+acme+platform');
    expect(loc).toMatchObject({ root: '/repos/github.com+acme+platform', gitDir: '/repos/github.com+acme+platform/.git' });
    expect(new Set(progress.map((p) => p.phase))).toEqual(new Set(['connecting', 'history', 'files', 'writing']));
    expect(progress.every((p) => p.taskId === 'clone-1')).toBe(true);
    // Only pages and assets are in the browser's storage.
    const repo = await (await root.getDirectoryHandle('repos')).getDirectoryHandle('github.com+acme+platform');
    const names: string[] = [];
    for await (const [name] of repo.entries()) names.push(name);
    expect(names.sort()).toEqual(['.git', 'README.md', 'docs']);

    expect(await remote.inspectFolder('/repos/github.com+acme+platform')).toMatchObject({
      displayName: 'acme/platform',
      originUrl: server.url('acme/platform.git'),
    });
    const { repoId, caps } = await remote.openRepository('/repos/github.com+acme+platform');
    expect(caps.readOnlyReason).toBeUndefined();
    const snap = await remote.gitSnapshot(repoId);
    expect(snap.head).toMatchObject({ branch: 'main', detached: false });
    expect(snap.upstream).toMatchObject({ name: 'origin/main', ahead: 0, behind: 0 });
    expect(await remote.gitStatus(repoId)).toEqual([]);
    expect(dec(await remote.fsReadFile(repoId, rel('docs/guides/deploy.md')))).toBe('# Deploy\n\nSecond version.\n');
    const log = await remote.gitLog(repoId, { rev: 'HEAD', paths: [rel('docs/guides/deploy.md')], limit: 10 });
    expect(log.items.map((c) => c.subject)).toEqual(['Change 2', 'Change 1']);
    expect((await remote.gitBranches(repoId, { includeRemote: true })).map((b) => b.name)).toEqual(['main', 'origin/main']);

    // An old version is not in the browser yet: it comes from the git host on first read.
    const before = server.log.length;
    const old = await remote.gitReadBlob(repoId, log.items[1]!.oid, rel('docs/guides/deploy.md'));
    expect(dec(old.bytes)).toBe('# Deploy\n\nFirst version.\n');
    expect(server.log.length).toBeGreaterThan(before);
    // ...and stays: read again with the host down.
    server.failWith = 503;
    expect(dec((await remote.gitReadBlob(repoId, log.items[1]!.oid, rel('docs/guides/deploy.md'))).bytes)).toBe('# Deploy\n\nFirst version.\n');
  });

  it('reads offline: the files, the history, and a clear error for a version never downloaded', async () => {
    server.addRepo('acme/platform.git', PAGES);
    let online = true;
    const { remote } = await tab({ online: () => online });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    online = false;
    server.failWith = 503;
    const { repoId } = await remote.openRepository('/repos/p');
    expect(dec(await remote.fsReadFile(repoId, rel('README.md')))).toBe('# Platform\n');
    const log = await remote.gitLog(repoId, { rev: 'HEAD', limit: 10 });
    expect(log.items).toHaveLength(2);
    await expect(remote.gitReadBlob(repoId, log.items[1]!.oid, rel('docs/guides/deploy.md'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
      details: { reason: 'not-downloaded' },
    });
  });

  it('keeps nothing of a clone that failed or was stopped, and refuses one that is already there', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const { remote, root } = await tab();
    server.failWith = 401;
    await expect(remote.cloneRepository('a', server.url('acme/private.git'), '/repos/x')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    server.failWith = 404;
    await expect(remote.cloneRepository('b', server.url('acme/none.git'), '/repos/x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    server.failWith = null;
    const ac = new AbortController();
    const stopped = remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/x', { signal: ac.signal });
    ac.abort();
    await expect(stopped).rejects.toMatchObject({ code: 'CANCELLED' });
    const repos = await root.getDirectoryHandle('repos');
    await expect(repos.getDirectoryHandle('x')).rejects.toBeDefined();

    await remote.cloneRepository('d', server.url('acme/platform.git'), '/repos/x');
    await expect(remote.cloneRepository('e', server.url('acme/platform.git'), '/repos/x')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(remote.cloneRepository('f', 'git@github.com:acme/platform.git', '/repos/y')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(remote.cloneRepository('g', server.url('acme/platform.git'), '/elsewhere')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    expect(git(server.root, ['--git-dir', 'acme/platform.git', 'rev-list', '--count', 'main'])).toBe('2');
  });

  it('starts over after a clone that never finished, and clones into a folder in one tab at a time', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const root = new MemDir();
    const locks = memoryLocks();
    const { remote } = await tab({ root, locks });
    // The tab closed during the download: part of the repository and the marker are left.
    const half = await (await root.getDirectoryHandle('repos', { create: true })).getDirectoryHandle('p', { create: true });
    await half.getDirectoryHandle('.git', { create: true });
    await (await root.getDirectoryHandle('.incomplete-clones', { create: true })).getFileHandle('p', { create: true });
    expect(await remote.inspectFolder('/repos/p')).toMatchObject({ exists: false, repository: null });
    await expect(remote.openRepository('/repos/p')).rejects.toMatchObject({ code: 'NOT_A_REPOSITORY' });

    // Another tab is cloning into the folder.
    let release!: () => void;
    const otherTab = new Promise<void>((r) => (release = r));
    void locks.request('gitedit:repo-clone:p', { mode: 'exclusive' }, () => otherTab);
    await expect(remote.cloneRepository('a', server.url('acme/platform.git'), '/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    release();
    await otherTab;

    await remote.cloneRepository('b', server.url('acme/platform.git'), '/repos/p');
    expect(await remote.inspectFolder('/repos/p')).toMatchObject({ exists: true, repository: { root: '/repos/p' } });
    const { repoId } = await remote.openRepository('/repos/p');
    expect(dec(await remote.fsReadFile(repoId, rel('README.md')))).toBe('# Platform\n');
    const marks: string[] = [];
    for await (const [name] of (await root.getDirectoryHandle('.incomplete-clones')).entries()) marks.push(name);
    expect(marks).toEqual([]);
  });

  it('checks out a page named in NFC, and leaves out its twin named in NFD (F58 security review, S6)', async () => {
    server.addRepo('acme/names.git', [{ 'docs/caf\u00e9.md': 'NFC\n', 'docs/cafe\u0301.md': 'NFD\n', 'docs/only-nfd-\u0065\u0301.md': 'alone\n' }]);
    const { remote } = await tab();
    await remote.cloneRepository('a', server.url('acme/names.git'), '/repos/names');
    const { repoId } = await remote.openRepository('/repos/names');
    expect(dec(await remote.fsReadFile(repoId, rel('docs/caf\u00e9.md')))).toBe('NFC\n');
    expect((await remote.fsReadDir(repoId, rel('docs'))).map((e) => e.name)).toEqual(['caf\u00e9.md']);
    expect(await (remote as unknown as AppGitHostApi).gitStatus(repoId)).toEqual([]);
  });

  it('removes a repository from the browser with its drafts and data, only while nothing has it open (F58 security review, S1)', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const locks = memoryLocks();
    const { remote, root, appData } = await tab({ locks });
    const web = remote as unknown as Required<Pick<AppGitHostApi, 'repoLocalOnly' | 'repoRemove' | 'repoExportZipAt'>>;
    await remote.cloneRepository('a', server.url('acme/platform.git'), '/repos/p');
    expect(await web.repoLocalOnly('/repos/p')).toEqual({ commits: 0, branches: 0, files: 0, stashes: 0 });
    const { repoId } = await remote.openRepository('/repos/p');
    await remote.fsWriteFile(repoId, rel('docs/mine.md'), new TextEncoder().encode('# Mine\n'), { ifMtime: null });
    await appData.drafts.put({ repoId, path: rel('docs/new.md'), baseBlobOid: null, text: 'draft', savedAt: 1 });
    await appData.set(`repo/${repoId}/recent-branches`, ['main']);
    await appData.set('repo/other/recent-branches', ['main']);
    // Open in this tab: it stays.
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    await remote.closeRepository(repoId);
    expect(await web.repoLocalOnly('/repos/p')).toEqual({ commits: 0, branches: 0, files: 1, stashes: 0 });
    // Another tab writes it (holds its writer lock): it stays.
    let release!: () => void;
    const otherTab = new Promise<void>((r) => (release = r));
    let taken!: () => void;
    const lockTaken = new Promise<void>((r) => (taken = r));
    void locks.request(`gitedit:repo-writer:${repoId}`, { mode: 'exclusive' }, () => {
      taken();
      return otherTab;
    });
    await lockTaken;
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    release();
    await otherTab;
    // Another tab has it open, only reading: it stays until that tab closes it.
    const other = await tab({ root, locks });
    const seen = await other.remote.openRepository('/repos/p');
    expect(dec(await other.remote.fsReadFile(seen.repoId, rel('README.md')))).toBe('# Platform\n');
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    await other.remote.closeRepository(seen.repoId);
    // Two tabs read it at once (the shared open lock), and a count and a copy overlap: it stays until the last ends.
    const [one, two] = await Promise.all([other.remote.openRepository('/repos/p'), remote.openRepository('/repos/p')]);
    await other.remote.closeRepository(one.repoId);
    await remote.closeRepository(two.repoId);
    // A copy and a count overlap (the count waits for the copy): the repository stays until the last of them ends.
    // A copy alone reads the same files every time, so the count's first read is the one after the copy's last.
    let reads = 0;
    root.opts.hooks = { read: () => void reads++ };
    await web.repoExportZipAt('/repos/p');
    const copyReads = reads;
    const hold = () => {
      let go!: () => void;
      let reached!: () => void;
      return { gate: new Promise<void>((r) => (go = r)), reached: new Promise<void>((r) => (reached = r)), go: () => go(), reach: () => reached() };
    };
    const copyHeld = hold();
    const countHeld = hold();
    reads = 0;
    root.opts.hooks = {
      read: () => {
        reads++;
        const at = reads === 1 ? copyHeld : reads === copyReads + 1 ? countHeld : null;
        if (!at) return;
        at.reach();
        return at.gate;
      },
    };
    const copying = web.repoExportZipAt('/repos/p');
    await copyHeld.reached;
    const counting = web.repoLocalOnly('/repos/p');
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    copyHeld.go();
    expect((await copying).bytes.length).toBeGreaterThan(0);
    await countHeld.reached;
    // The copy ended, the count still runs.
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    countHeld.go();
    expect(await counting).toEqual({ commits: 0, branches: 0, files: 1, stashes: 0 });
    root.opts.hooks = undefined;
    // Another tab downloads into its folder: it stays.
    let cloned!: () => void;
    const cloning = new Promise<void>((r) => (cloned = r));
    void locks.request('gitedit:repo-clone:p', { mode: 'exclusive' }, () => cloning);
    await expect(web.repoRemove('/repos/p')).rejects.toMatchObject({ code: 'LOCKED' });
    cloned();
    await cloning;

    const zip = await web.repoExportZipAt('/repos/p');
    expect(zip.bytes.length).toBeGreaterThan(0);
    await web.repoRemove('/repos/p');
    await expect((await root.getDirectoryHandle('repos')).getDirectoryHandle('p')).rejects.toBeDefined();
    expect(await remote.inspectFolder('/repos/p')).toMatchObject({ exists: false });
    expect(await appData.drafts.list(repoId)).toEqual([]);
    expect(await appData.keys(`repo/${repoId}/`)).toEqual([]);
    expect(await appData.keys('repo/other/')).toEqual(['repo/other/recent-branches']);
    await expect(web.repoRemove('/elsewhere')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    // It can be downloaded again.
    await remote.cloneRepository('b', server.url('acme/platform.git'), '/repos/p');
  });

  it('keeps the unfinished mark of a failed clone whose folder could not be removed (F58 security review, S4)', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const root = new MemDir();
    const { remote } = await tab({ root });
    const repos = await root.getDirectoryHandle('repos', { create: true });
    const removeEntry = repos.removeEntry.bind(repos);
    let failRemovals = 1;
    repos.removeEntry = async (name, o) => {
      if (failRemovals-- > 0) throw new DOMException('busy', 'NoModificationAllowedError');
      return removeEntry(name, o);
    };
    server.failWith = 404;
    await expect(remote.cloneRepository('a', server.url('acme/none.git'), '/repos/q')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    server.failWith = null;
    // The half clone is still there, but it is no repository, and the next clone starts over.
    await repos.getDirectoryHandle('q');
    expect(await remote.inspectFolder('/repos/q')).toMatchObject({ exists: false, repository: null });
    // A removal that fails again: the clone says so, rather than "already in this browser".
    failRemovals = 1;
    await expect(remote.cloneRepository('b', server.url('acme/platform.git'), '/repos/q')).rejects.toMatchObject({ code: 'IO_ERROR' });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/q');
    expect(await remote.inspectFolder('/repos/q')).toMatchObject({ exists: true, repository: { root: '/repos/q' } });
  });

  it('leaves out a file too large for the browser, keeps the repository clean, and reports it when opened (WebLeftOut)', async () => {
    // 48 KB that hardly compress (SHA-256 digests, the same on every run), with packs capped at 16 KB.
    const big = Array.from({ length: 1100 }, (_, i) => createHash('sha256').update(`huge ${i}`).digest('base64')).join('');
    server.addRepo('acme/platform.git', [{ ...PAGES[0], 'docs/img/huge.png': big }, PAGES[1]!]);
    const { remote, root } = await tab({ maxPackBytes: 16 * 1024 });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const opened = await remote.openRepository('/repos/p');
    expect(opened.leftOut).toEqual(['docs/img/huge.png']);
    await expect(remote.fsStat(opened.repoId, rel('docs/img/huge.png'))).resolves.toBeNull();
    expect(dec(await remote.fsReadFile(opened.repoId, rel('docs/img/logo.png')))).toBe('PNG');
    // In git (skip-worktree), so nothing shows as deleted.
    expect(await remote.gitStatus(opened.repoId)).toEqual([]);
    // Another tab opens the repository and is told the same (the list is kept with the repository).
    const other = await tab({ root });
    expect((await other.remote.openRepository('/repos/p')).leftOut).toEqual(['docs/img/huge.png']);
  });

  it('reports nothing left out when every file fit', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const { remote } = await tab();
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    expect((await remote.openRepository('/repos/p')).leftOut).toEqual([]);
  });

  it('refuses every write of the working tree in a read-only host, as git writes, and still reads', async () => {
    server.addRepo('acme/platform.git', PAGES);
    const { remote } = await tab({ readOnly: true });
    await remote.cloneRepository('c', server.url('acme/platform.git'), '/repos/p');
    const { repoId } = await remote.openRepository('/repos/p');
    const refused = { code: 'READ_ONLY', details: { reason: 'web-read-only' } };
    await expect(remote.fsWriteFile(repoId, rel('docs/new.md'), new TextEncoder().encode('# New\n'))).rejects.toMatchObject(refused);
    await expect(remote.fsMkdir(repoId, rel('docs/new'))).rejects.toMatchObject(refused);
    await expect(remote.fsRename(repoId, rel('README.md'), rel('README2.md'))).rejects.toMatchObject(refused);
    await expect(remote.fsRemove(repoId, rel('README.md'))).rejects.toMatchObject(refused);
    await expect(remote.gitStage(repoId, [rel('README.md')])).rejects.toMatchObject(refused);
    await expect(remote.gitCommit(repoId, 't', { message: 'x' })).rejects.toMatchObject(refused);
    expect(dec(await remote.fsReadFile(repoId, rel('README.md')))).toBe('# Platform\n');
    expect(await remote.gitStatus(repoId)).toEqual([]);
  });
});
