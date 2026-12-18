import { createServer, type Server } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HostEvents, HostMainApi } from '@gitedit/platform-electron';
import type { HostCore } from '../src/host/host-api';
import {
  connect,
  connectMain,
  createFixture,
  dec,
  enc,
  externalCommit,
  git,
  isolateGit,
  makeCore,
  tempDir,
  waitFor,
  type Client,
  type MainClient,
} from './helpers';

/**
 * The host core end to end against the design fixture repository (tools/fixture-repo) with real git, the real
 * platform-node FileSystem/Watcher/ProcessRunner and the RPC layer (in-memory ports instead of MessagePortMain).
 */
let cleanup: () => Promise<void>;
let root: string;
let repoDir: string;
let core: HostCore;
let ui: Client;
let worker: Client;
let main: MainClient;
let repoId: string;
const trashed: string[] = [];

beforeAll(async () => {
  const t = await tempDir('gdh-');
  cleanup = t.cleanup;
  root = t.dir;
  await isolateGit(root);
  const manifest = await createFixture(join(root, 'fx'));
  repoDir = manifest.layout.repo;
  core = makeCore(join(root, 'ud'));
  main = connectMain(core, {
    async trashItem(absPath) {
      trashed.push(absPath);
    },
  });
  ui = connect(core, { purpose: 'host', windowId: 1 });
  worker = connect(core, { purpose: 'host:workspace-worker', windowId: 1 });
  await core.ready;
}, 180_000);

afterAll(async () => {
  ui?.close();
  worker?.close();
  main?.close();
  await core?.dispose();
  await cleanup?.();
});

describe('repositories', () => {
  it('probes git and inspects folders (repository, display name, missing folders, plain folders)', async () => {
    const g = await ui.remote.probeGit();
    expect(g.supported).toBe(true);
    expect(g.display).toMatch(/^git \d+\.\d+/);

    const info = await ui.remote.inspectFolder(repoDir);
    expect(info.exists).toBe(true);
    expect(info.repository?.root.replace(/\\/g, '/').toLowerCase()).toBe(repoDir.replace(/\\/g, '/').toLowerCase());
    expect(info.displayName).toBe('acme/platform');
    expect(info.originUrl).toContain('remotes/acme/platform.git');

    // A token written into the remote URL stays in the host (NFR-07).
    const tokenRepo = join(root, 'token-remote');
    await mkdir(tokenRepo);
    git(tokenRepo, ['init', '-q']);
    git(tokenRepo, ['remote', 'add', 'origin', 'https://user:ghp_secret123@github.com/acme/docs.git']);
    const withToken = await ui.remote.inspectFolder(tokenRepo);
    expect(withToken.originUrl).toBe('https://github.com/acme/docs.git');
    expect(withToken.displayName).toBe('acme/docs');

    // Nor does it get into the folder's name, which is made from the address: with one path part the host stands for
    // the owner, and the user info stood before it (P6 of the review of the follow-up commits). A `\` in the user name
    // is part of it (P1).
    for (const [address, originUrl, displayName] of [
      ['https://maria:SECRET-one@git.example.com/handbook.git', 'https://git.example.com/handbook.git', 'git.example.com/handbook'],
      ['https://SECRET-user@git.example.com/handbook.git', 'https://git.example.com/handbook.git', 'git.example.com/handbook'],
      ['ssh://maria:SECRET-ssh@git.example.com/handbook.git', 'ssh://maria@git.example.com/handbook.git', 'git.example.com/handbook'],
      ['https://CORP\\maria:SECRET-domain@tfs.example/handbook.git', 'https://tfs.example/handbook.git', 'tfs.example/handbook'],
      ['https://maria:SECRET-two@git.example.com/acme/handbook.git', 'https://git.example.com/acme/handbook.git', 'acme/handbook'],
    ] as const) {
      git(tokenRepo, ['remote', 'set-url', 'origin', address]);
      const shown = await ui.remote.inspectFolder(tokenRepo);
      expect({ address, originUrl: shown.originUrl, displayName: shown.displayName }).toEqual({ address, originUrl, displayName });
      expect(JSON.stringify(shown)).not.toContain('SECRET');
    }

    expect(await ui.remote.inspectFolder(join(root, 'nope'))).toMatchObject({ exists: false, repository: null });
    expect(await ui.remote.inspectFolder(join(root, 'ud'))).toMatchObject({ exists: true, isDirectory: true, repository: null, displayName: 'ud' });
  });

  it('finds the docs root of .gitedit/config.yml, but does not read a config of more than a megabyte (P4)', async () => {
    const repo = join(root, 'with-config');
    await mkdir(join(repo, '.gitedit'), { recursive: true });
    git(repo, ['init', '-q']);
    await writeFile(join(repo, '.gitedit', 'config.yml'), '\ufeffversion: 1\nspaces:\n  - docs\n');
    expect((await ui.remote.inspectFolder(repo)).hasRepoConfig).toBe(true);
    // Such a config is not used (`MAX_CONFIG_FILE_BYTES`): Setup asks for the docs root.
    await writeFile(join(repo, '.gitedit', 'config.yml'), `version: 1\nspaces:\n  - docs\n${'# comment\n'.repeat(110_000)}`);
    expect((await ui.remote.inspectFolder(repo)).hasRepoConfig).toBe(false);
  });

  it('opens a repository once for every connection and reports capabilities', async () => {
    await expect(ui.remote.openRepository(repoDir)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // Main grants the folder (a dialog result); grants are host-wide, so the worker may open it too.
    await main.remote.allowRepositoryFolders([repoDir, join(root, 'ud')]);
    const a = await ui.remote.openRepository(repoDir);
    const b = await worker.remote.openRepository(repoDir);
    repoId = a.repoId;
    expect(b.repoId).toBe(a.repoId);
    expect(a.caps.engine).toBe('git-cli');
    expect(a.fsCaps.trash).toBe(true);
    expect(core.openRepositoryIds()).toEqual([repoId]);
    await expect(ui.remote.openRepository(join(root, 'ud'))).rejects.toMatchObject({ code: 'NOT_A_REPOSITORY' });
  });
});

describe('file system', () => {
  it('reads, writes and lists files byte-exact inside the repository', async () => {
    const disk = await readFile(join(repoDir, 'docs/guides/deploy.md'));
    const bytes = await worker.remote.fsReadFile(repoId, 'docs/guides/deploy.md');
    expect(Buffer.from(bytes).equals(disk)).toBe(true);

    const st = await worker.remote.fsWriteFile(repoId, 'docs/new/host-test.md', enc('# Host\r\n'), { mkdirp: true, ifMtime: null });
    expect(st.size).toBe(8);
    expect(await readFile(join(repoDir, 'docs/new/host-test.md'), 'utf8')).toBe('# Host\r\n');
    await expect(worker.remote.fsWriteFile(repoId, 'docs/new/host-test.md', enc('x'), { ifMtime: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });

    const names = (await worker.remote.fsReadDir(repoId, '')).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['docs', 'README.md']));
    const many = await worker.remote.fsReadMany(repoId, ['docs/guides/deploy.md', 'docs/missing.md'], { maxBytes: 4 });
    expect(many.map(([p, b]) => [p, b.byteLength])).toEqual([['docs/guides/deploy.md', 4]]);
  });

  it('walks in pages, never into .git, honouring ignore globs', async () => {
    const all: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { paths: string[]; cursor: string | null } = await worker.remote.fsWalk(repoId, '', { cursor, limit: 25, ignore: ['**/node_modules/**'] });
      all.push(...page.paths);
      cursor = page.cursor;
      pages++;
    } while (cursor !== null);
    expect(pages).toBeGreaterThan(1);
    expect(all).toContain('docs/guides/deploy.md');
    expect(all.some((p) => p === '.git' || p.startsWith('.git/'))).toBe(false);
    expect(new Set(all).size).toBe(all.length);

    const docsOnly = await worker.remote.fsWalk(repoId, '', { cursor: null, limit: 10_000, ignore: ['docs/**'] });
    expect(docsOnly.paths.some((p) => p.startsWith('docs/'))).toBe(false);
    const withDirs = await worker.remote.fsWalk(repoId, 'docs', { cursor: null, limit: 10_000, includeDirs: true });
    expect(withDirs.kinds?.[withDirs.paths.indexOf('docs/guides')]).toBe('dir');
    await expect(worker.remote.fsWalk(repoId, '', { cursor: 'forged', limit: 5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('rejects paths outside the worktree and inside the git dir (containment)', async () => {
    for (const p of [
      '../outside.md',
      '.git/config',
      'docs/../../x',
      'C:/Windows/win.ini',
      '/etc/passwd',
      '.GIT/HEAD',
      'sub/.git/hooks/pre-commit',
      'docs\\..\\x',
    ]) {
      await expect(worker.remote.fsReadFile(repoId, p)).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    }
    await expect(worker.remote.fsWriteFile(repoId, '.git/hooks/pre-commit', enc('#!/bin/sh'))).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    await expect(worker.remote.fsStat('not-open', 'a.md')).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
  });

  it('moves files to the trash through the main process', async () => {
    await worker.remote.fsWriteFile(repoId, 'docs/trash-me.md', enc('x'));
    await worker.remote.fsRemove(repoId, 'docs/trash-me.md', { toTrash: true });
    expect(trashed.map((p) => p.replace(/\\/g, '/').toLowerCase())).toContain(join(repoDir, 'docs/trash-me.md').replace(/\\/g, '/').toLowerCase());
  });
});

describe('AI file reads (FR-AI-11)', () => {
  // Regression guard: git's global pathspec settings make `git check-ignore` exit 128 for every path, and AI does not
  // read a file git could not check, so with one of them exported (a shell, a git hook) AI could read no file at all.
  it('asks git about ignored files whatever pathspec settings the environment has', async () => {
    const disk = await readFile(join(repoDir, 'docs/guides/deploy.md'));
    await writeFile(join(repoDir, 'docs/host-ai.local.md'), '# Local\n'); // `*.local.md` is in the fixture's .gitignore
    for (const name of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
      process.env[name] = '1';
      try {
        expect(Buffer.from(await ui.remote.aiReadFile(repoId, 'docs/guides/deploy.md')).equals(disk)).toBe(true);
        await expect(ui.remote.aiReadFile(repoId, 'docs/host-ai.local.md')).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
          message: 'docs/host-ai.local.md is ignored by git, so AI does not read it.',
        });
      } finally {
        delete process.env[name];
      }
    }
  });
});

describe('git', () => {
  it('reads status, snapshot, history pages, the index and blobs', async () => {
    const snap = await ui.remote.gitSnapshot(repoId);
    expect(snap.head.branch).toBe('docs/deploy-guide');
    const status = await worker.remote.gitStatus(repoId);
    expect(status.length).toBeGreaterThan(0);

    const first = await ui.remote.gitLog(repoId, { limit: 3 });
    expect(first.items).toHaveLength(3);
    expect(first.cursor).not.toBeNull();
    const second = await ui.remote.gitLog(repoId, { limit: 3, cursor: first.cursor! });
    expect(second.items[0]?.oid).not.toBe(first.items[0]?.oid);

    const entries: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { entries: { path: string; oid: string }[]; cursor: string | null } = await worker.remote.gitIndexEntries(repoId, {
        prefix: 'docs',
        cursor,
        limit: 10,
      });
      entries.push(...page.entries.map((e) => e.path));
      cursor = page.cursor;
    } while (cursor !== null);
    expect(entries).toContain('docs/guides/deploy.md');

    const blob = await worker.remote.gitReadBlob(repoId, 'HEAD', 'docs/guides/deploy.md');
    const blobs = await worker.remote.gitReadBlobs(repoId, [blob.oid, '0000000000000000000000000000000000000000']);
    expect(blobs.map(([o]) => o)).toEqual([blob.oid]);
    expect(Buffer.from(blobs[0]![1]).equals(Buffer.from(blob.bytes))).toBe(true);
  });

  it('stages and commits with a task id (progress events go to the caller) and the commit shows up in the log', async () => {
    await worker.remote.fsWriteFile(repoId, 'docs/new/commit-me.md', enc('# Commit me\n'), { mkdirp: true });
    await ui.remote.gitStage(repoId, ['docs/new/commit-me.md']);
    const progress: HostEvents['task-progress'][] = [];
    const off = ui.on('task-progress', (p) => progress.push(p));
    const result = await ui.remote.gitCommit(repoId, 'commit-1', { message: 'docs: add commit-me', only: ['docs/new/commit-me.md'] });
    off();
    expect(result.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(progress.every((p) => p.taskId === 'commit-1')).toBe(true);
    const log = await ui.remote.gitLog(repoId, { limit: 1 });
    expect(log.items[0]?.oid).toBe(result.oid);
    expect(log.items[0]?.subject).toBe('docs: add commit-me');
  });

  it('answers the conflict-marker-size of pages from git, to the workers too (v10, FR-GIT-07)', async () => {
    await worker.remote.fsWriteFile(repoId, 'docs/sized/.gitattributes', enc('*.md conflict-marker-size=32\nshort.md conflict-marker-size=3\n'), {
      mkdirp: true,
    });
    try {
      const checks = connect(core, { purpose: 'host:checks-worker', windowId: 1 });
      try {
        const asked = ['docs/sized/a.md', 'docs/sized/short.md', 'docs/guides/deploy.md'];
        expect(await checks.remote.gitConflictMarkerSizes(repoId, asked)).toEqual([
          ['docs/sized/a.md', 32],
          ['docs/sized/short.md', 3],
        ]);
        expect(await ui.remote.gitConflictMarkerSizes(repoId, [])).toEqual([]);
        await expect(checks.remote.gitConflictMarkerSizes(repoId, ['../outside.md'])).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      } finally {
        checks.close();
      }
    } finally {
      await worker.remote.fsRemove(repoId, 'docs/sized', { recursive: true });
    }
  });

  it('emits repo-change after an external commit (git-dir watcher → ingestGitDirEvents)', async () => {
    const changes: HostEvents['repo-change'][] = [];
    const off = worker.on('repo-change', (e) => changes.push(e));
    await new Promise((r) => setTimeout(r, 300));
    externalCommit(repoDir, 'external commit');
    const hit = await waitFor(() => changes.find((c) => c.repoId === repoId && (c.change.kinds.includes('head') || c.change.kinds.includes('refs'))), 15_000);
    off();
    expect(hit.change.ownOperation).toBe(false);
    expect(hit.change.snapshot.head.oid).toBe(git(repoDir, ['rev-parse', 'HEAD']).trim());
  });

  it('sends working-tree batches to the connection that started the watch', async () => {
    const batches: HostEvents['fs-events'][] = [];
    const off = worker.on('fs-events', (e) => batches.push(e));
    const { watchId } = await worker.remote.watchStart(repoId, { ignore: ['**/node_modules/**'], gitDir: true });
    await writeFile(join(repoDir, 'docs', 'external.md'), '# External\n');
    const hit = await waitFor(
      () => batches.find((b) => b.watchId === watchId && b.events.some((e) => e.type !== 'overflow' && e.path === 'docs/external.md')),
      15_000,
    );
    expect(hit.repoId).toBe(repoId);
    externalCommit(repoDir, 'another');
    await waitFor(() => batches.some((b) => b.events.some((e) => e.type !== 'overflow' && e.path.startsWith('.git/'))), 15_000);
    await worker.remote.watchStop(watchId);
    off();
  });

  it('cancels a hanging fetch: the task rejects CANCELLED and stops (signal and taskCancel)', async () => {
    const hang: Server = createServer(() => {
      // never answers
    });
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', () => r()));
    const port = (hang.address() as { port: number }).port;
    git(repoDir, ['remote', 'add', 'hang', `http://127.0.0.1:${port}/repo.git`]);
    try {
      const ac = new AbortController();
      const p = ui.remote.gitFetch(repoId, 'fetch-hang-1', { remote: 'hang', signal: ac.signal });
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      ac.abort();
      await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(Date.now() - t0).toBeLessThan(8000);

      const q = ui.remote.gitFetch(repoId, 'fetch-hang-2', { remote: 'hang' });
      await new Promise((r) => setTimeout(r, 800));
      await ui.remote.taskCancel('fetch-hang-2');
      await expect(q).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally {
      hang.closeAllConnections();
      hang.close();
      git(repoDir, ['remote', 'remove', 'hang']);
    }
  }, 30_000);
});

describe('askpass bridge', () => {
  it('asks the renderer for HTTPS credentials and hands them to git, never to other connections', async () => {
    const seenAuth: string[] = [];
    const server = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (!auth) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
        res.end();
        return;
      }
      seenAuth.push(auth);
      res.writeHead(403);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    git(repoDir, ['remote', 'add', 'auth', `http://127.0.0.1:${port}/repo.git`]);
    git(repoDir, ['config', 'credential.helper', '']);
    const requests: HostEvents['credential-request'][] = [];
    const workerRequests: HostEvents['credential-request'][] = [];
    const offW = worker.on('credential-request', (r) => workerRequests.push(r));
    const off = ui.on('credential-request', (r) => {
      requests.push(r);
      void ui.remote.answerCredentialRequest(r.requestId, { value: r.kind === 'username' ? 'alice' : 's3cret' });
    });
    try {
      await expect(ui.remote.gitFetch(repoId, 'fetch-auth', { remote: 'auth' })).rejects.toBeDefined();
      expect(requests.map((r) => r.kind)).toEqual(['username', 'password']);
      expect(requests[0]).toMatchObject({ repoId, host: `127.0.0.1:${port}` });
      expect(seenAuth).toContain(`Basic ${Buffer.from('alice:s3cret').toString('base64')}`);
      expect(workerRequests).toEqual([]);
    } finally {
      off();
      offW();
      server.close();
      git(repoDir, ['remote', 'remove', 'auth']);
    }
  }, 60_000);

  it('refuses when the renderer cancels (git fails with an auth error)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    git(repoDir, ['remote', 'add', 'auth2', `http://127.0.0.1:${port}/repo.git`]);
    const off = ui.on('credential-request', (r) => void ui.remote.answerCredentialRequest(r.requestId, { cancel: true }));
    try {
      await expect(ui.remote.gitFetch(repoId, 'fetch-auth2', { remote: 'auth2' })).rejects.toMatchObject({ code: expect.stringMatching(/^AUTH_/) });
    } finally {
      off();
      server.close();
      git(repoDir, ['remote', 'remove', 'auth2']);
    }
  }, 60_000);
});

describe('main-only methods, picked files, app data', () => {
  it('serves assets to main only (working tree and revisions)', async () => {
    await expect((ui.remote as unknown as HostMainApi).readAsset(repoId, 'worktree', 'docs/guides/deploy.md')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    const wt = await main.remote.readAsset(repoId, 'worktree', 'docs/guides/deploy.md');
    expect(wt?.oid).toBeNull();
    const head = await main.remote.readAsset(repoId, 'HEAD', 'docs/guides/deploy.md');
    expect(head?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(await main.remote.readAsset(repoId, 'HEAD', 'docs/nope.png')).toBeNull();
    expect(await main.remote.readAsset(repoId, 'no-such-branch', 'docs/guides/deploy.md')).toBeNull();
    await expect(main.remote.readAsset(repoId, 'worktree', '.git/config')).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
  });

  it('reads picked files only after main granted them', async () => {
    const file = join(root, 'picked.png');
    await writeFile(file, 'PNG');
    await expect(ui.remote.readPickedFile({ name: 'picked.png', path: file, size: 3 })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect((ui.remote as unknown as HostMainApi).allowPickedFiles([file])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await main.remote.allowPickedFiles([file]);
    expect(dec(await ui.remote.readPickedFile({ name: 'picked.png', path: file, size: 3 }))).toBe('PNG');
  });

  it('opens, creates and clones only into folders main granted (NFR-07, SEC-02)', async () => {
    const other = join(root, 'other');
    git(root, ['init', '-q', other]);
    await mkdir(join(other, 'docs'));
    const fresh = join(root, 'granted', 'new-repo');
    // A compromised renderer or worker cannot pick its own folders: not the parent of every repository, not a new one.
    await expect(ui.remote.openRepository(other)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(worker.remote.openRepository(root)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ui.remote.initRepository(fresh)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ui.remote.cloneRepository('clone-denied', 'https://example.invalid/acme/docs.git', join(root, 'cloned'))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    for (const c of [ui, worker]) {
      await expect((c.remote as unknown as HostMainApi).allowRepositoryFolders([root])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }

    // A granted folder inside a repository also grants the root (opening the folder opens the root anyway).
    const [otherRoot] = await main.remote.allowRepositoryFolders([join(other, 'docs')]);
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    expect(norm(otherRoot!)).toBe(norm(other));
    const viaFolder = await ui.remote.openRepository(join(other, 'docs'));
    const viaRoot = await worker.remote.openRepository(otherRoot!);
    expect(viaRoot.repoId).toBe(viaFolder.repoId);
    await ui.remote.closeRepository(viaFolder.repoId);
    await worker.remote.closeRepository(viaRoot.repoId);
    // Only that repository: its parent stays closed.
    await expect(ui.remote.openRepository(root)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    expect(await main.remote.allowRepositoryFolders([fresh])).toEqual([]);
    const created = await ui.remote.initRepository(fresh);
    expect(norm(created.root)).toBe(norm(fresh));
    const opened = await ui.remote.openRepository(fresh);
    await ui.remote.closeRepository(opened.repoId);
    expect(core.openRepositoryIds()).toEqual([repoId]);
  });

  it('stores app data and drafts under userData', async () => {
    await ui.remote.appDataSet('repo/x/tree-state', { collapsed: ['docs/adr'] });
    expect(await ui.remote.appDataGet('repo/x/tree-state')).toEqual({ collapsed: ['docs/adr'] });
    expect(await ui.remote.appDataKeys('repo/x/')).toEqual(['repo/x/tree-state']);
    await worker.remote.draftPut({ repoId, path: 'docs/guides/deploy.md', baseBlobOid: null, text: '# Draft\n', savedAt: Date.now() });
    expect((await worker.remote.draftGet(repoId, 'docs/guides/deploy.md'))?.text).toBe('# Draft\n');
    expect((await worker.remote.draftList(repoId)).map((d) => d.path)).toEqual(['docs/guides/deploy.md']);
    await worker.remote.draftDelete(repoId, 'docs/guides/deploy.md');
    expect(await worker.remote.draftList(repoId)).toEqual([]);
    await expect(ui.remote.appDataSet('', 1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('tells the other windows about an app data write, not the writing window (v9, several windows)', async () => {
    const other = connect(core, { purpose: 'host', windowId: 2 });
    const heard: { window: number; key: string }[] = [];
    ui.on('app-data-changed', (e) => void heard.push({ window: 1, key: e.key }));
    other.on('app-data-changed', (e) => void heard.push({ window: 2, key: e.key }));
    try {
      await ui.remote.appDataSet('settings', { theme: 'dark' });
      // A window's own workspace worker writing (tree state) is not news to that window either.
      await worker.remote.appDataSet('repo/x/tree-state', { collapsed: [] });
      await other.remote.appDataDelete('recent-repositories');
      await waitFor(() => heard.length >= 3, 5000);
      expect(heard).toEqual([
        { window: 2, key: 'settings' },
        { window: 2, key: 'repo/x/tree-state' },
        { window: 1, key: 'recent-repositories' },
      ]);
    } finally {
      other.close();
    }
  });

  it('closes the repository when the last connection that opened it goes away', async () => {
    const extra = connect(core, { purpose: 'host', windowId: 2 });
    const { repoId: id } = await extra.remote.openRepository(repoDir);
    expect(id).toBe(repoId);
    await ui.remote.closeRepository(repoId);
    await worker.remote.closeRepository(repoId);
    expect(core.openRepositoryIds()).toEqual([repoId]);
    extra.close();
    await waitFor(() => core.openRepositoryIds().length === 0, 5000);
    await expect(worker.remote.gitSnapshot(repoId)).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
  });
});
