/**
 * The web engine's reads (`createWebRepoReader`, D-12, the web plan's phase 2) against the desktop CLI engine on the
 * same repository: the Merge board fixture (branches, a rename in the history, remote branches), cloned with
 * isomorphic-git so both engines read the same `.git`, and a sparse partial clone whose missing blobs are fetched on
 * first read.
 */
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import * as iso from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import type { CliRepo, CommitInfo, RepoLocation } from '../src/index';
import { createIsoGitFs, type IsoGitFs } from '../src/web/fs';
import { createWebRepoReader, isoDate, splitRevision, type WebRepoReader } from '../src/web/reader';
import { fetchBlobs, sparseClone } from '../src/web/sparse-clone';
import { createHttpBackend, type HttpBackend } from './helpers/http-backend';
import { cleanupTempDirs, createTestFileSystem, git, isolatedGitEnv, openRepo, tempDir, writeFiles } from './helpers/node';

interface Manifest {
  layout: { repo: string; remote: string };
}

const fixtureModule = pathToFileURL(nodePath.resolve(__dirname, '../../../tools/fixture-repo/create.mjs')).href;

beforeAll(() => {
  isolatedGitEnv();
});
const repos: CliRepo[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

const location = (root: string): RepoLocation => ({
  root,
  gitDir: `${root}/.git`,
  commonDir: `${root}/.git`,
  isBare: false,
  isLinkedWorktree: false,
  objectFormat: 'sha1',
});

interface Both {
  dir: string;
  fs: IsoGitFs;
  web: WebRepoReader;
  cli: CliRepo;
  http: HttpBackend;
  remote: string;
}

let shared: Promise<Both> | null = null;
/** The merge-ready fixture's remote, cloned by isomorphic-git (all branches), opened by both engines. */
function both(): Promise<Both> {
  shared ??= (async () => {
    const mod = (await import(/* @vite-ignore */ fixtureModule)) as { createFixture(dest: string, o: object): Promise<Manifest> };
    const m = await mod.createFixture(nodePath.join(tempDir('gereader-fx-'), 'f'), { state: 'merge-ready', force: true, quiet: true });
    const http = createHttpBackend(nodePath.resolve(m.layout.remote, '../..'), isolatedGitEnv());
    const dir = tempDir('gereader-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await iso.clone({ fs, http, dir: '/', url: http.url('acme/platform.git') });
    // The other branches as local branches too, like a repository someone worked in.
    for (const b of git(dir, ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin']).split('\n'))
      if (b !== 'HEAD' && b !== 'main' && b !== '') git(dir, ['branch', '-q', '--track', b, `origin/${b}`]);
    const { repo } = await openRepo(dir);
    repos.push(repo);
    return { dir, fs, web: createWebRepoReader({ fs, location: location(dir) }), cli: repo, http, remote: m.layout.remote };
  })();
  return shared;
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of items) out.push(x);
  return out;
}

const commitView = (c: CommitInfo) => ({
  oid: c.oid,
  parents: c.parents,
  subject: c.subject,
  body: c.body.trimEnd(),
  author: c.author,
  committer: c.committer,
});

describe('createWebRepoReader against the CLI engine', () => {
  it('formats dates as git does', () => {
    expect(isoDate(1_790_000_000, -120)).toBe('2026-09-21T16:13:20+02:00');
    expect(isoDate(1_790_000_000, 330)).toBe('2026-09-21T08:43:20-05:30');
  });

  it('agrees on the snapshot: HEAD, branch, upstream', async () => {
    const { web, cli } = await both();
    const [a, b] = await Promise.all([web.snapshot(), cli.snapshot()]);
    expect(a.head).toEqual(b.head);
    expect(a.upstream).toEqual(b.upstream);
    expect(a.operation).toBeNull();
  });

  it('resolves the same revisions', async () => {
    const { web, cli, dir } = await both();
    const short = git(dir, ['rev-parse', '--short', 'HEAD']);
    for (const rev of ['HEAD', 'HEAD~1', 'HEAD^', 'main', 'origin/main', 'refs/heads/main', short]) expect(await web.resolve(rev)).toBe(await cli.resolve(rev));
    for (const rev of ['HEAD^{commit}~1', 'HEAD~1^0', 'HEAD^{}']) expect(await web.resolve(rev)).toBe(await cli.resolve(rev));
    await expect(web.resolve('no-such-branch')).rejects.toMatchObject({ code: 'INVALID_REF' });
  });

  it('lists the same branches, tags and remotes', async () => {
    const { web, cli } = await both();
    const view = (bs: Awaited<ReturnType<WebRepoReader['branches']>>) =>
      bs.map((b) => ({ name: b.name, ref: b.ref, kind: b.kind, isCurrent: b.isCurrent, oid: b.oid, upstream: b.upstream, lastCommit: b.lastCommit }));
    expect(view(await web.branches({ includeRemote: true }))).toEqual(view(await cli.branches({ includeRemote: true })));
    expect(await web.tags()).toEqual(await cli.tags());
    expect(await web.remotes()).toEqual(await cli.remotes());
    expect(await web.config('remote.origin.url')).toBe(await cli.config('remote.origin.url'));
  });

  it('lists them with remote.pushDefault set, which git keeps in a [remote] section without a name (P7 of the review of the follow-up commits)', async () => {
    // Regression: that section was taken for a remote without a name, and the branch list failed on its branches.
    const { web, cli, dir } = await both();
    git(dir, ['config', 'remote.pushDefault', 'origin']);
    try {
      const names = (bs: readonly { name: string }[]) => bs.map((b) => b.name);
      expect(names(await web.branches({ includeRemote: true }))).toEqual(names(await cli.branches({ includeRemote: true })));
      expect(await web.remotes()).toEqual(await cli.remotes());
      expect((await web.snapshot()).upstream).toEqual((await cli.snapshot()).upstream);
    } finally {
      git(dir, ['config', '--unset', 'remote.pushDefault']);
    }
  });

  it('reads the same history: all of it, a page at a time, for one path, a range, with changes', async () => {
    const { web, cli } = await both();
    const all = (await collect(cli.log({ rev: 'HEAD' }))).map(commitView);
    expect(all.length).toBeGreaterThan(3);
    expect((await web.log({ rev: 'HEAD', limit: 1000 })).items.map(commitView)).toEqual(all);
    const first = await web.log({ rev: 'HEAD', limit: 2 });
    const second = await web.log({ rev: 'HEAD', limit: 2, cursor: first.cursor! });
    expect([...first.items, ...second.items].map((c) => c.oid)).toEqual(all.slice(0, 4).map((c) => c.oid));

    const page = 'docs/guides/deploy.md' as RelPath;
    expect((await web.log({ rev: 'HEAD', paths: [page], limit: 100 })).items.map((c) => c.oid)).toEqual(
      (await collect(cli.log({ rev: 'HEAD', paths: [page] }))).map((c) => c.oid),
    );
    const range = 'main..origin/docs/deploy-guide';
    expect((await web.log({ rev: range, limit: 100 })).items.map((c) => c.oid)).toEqual((await collect(cli.log({ rev: range }))).map((c) => c.oid));
    expect(await web.countCommits('main', 'origin/docs/deploy-guide')).toBe(await cli.countCommits('main', 'origin/docs/deploy-guide'));
    expect(await web.mergeBase('main', 'origin/docs/deploy-guide')).toBe(await cli.mergeBase('main', 'origin/docs/deploy-guide'));

    const withChanges = (await web.log({ rev: 'HEAD', limit: 3, nameStatus: true })).items;
    const cliChanges = (await collect(cli.log({ rev: 'HEAD', limit: 3, nameStatus: true }))).map((c) => c.changes?.map((x) => `${x.status} ${x.path}`).sort());
    expect(
      withChanges.map((c) =>
        c.changes
          ?.filter((x) => x.status !== 'R')
          .map((x) => `${x.status} ${x.path}`)
          .sort(),
      ),
    ).toEqual(cliChanges.map((l) => l?.filter((x) => !x.startsWith('R'))));
  });

  it('follows a page across its rename as git log --follow does (FR-GIT-08)', async () => {
    const { web, cli, dir } = await both();
    const page = 'docs/guides/deploy.md' as RelPath;
    const view = (c: CommitInfo) => ({ oid: c.oid, pathAtCommit: c.pathAtCommit, changes: c.changes?.map((x) => `${x.status} ${x.oldPath ?? ''} ${x.path}`) });
    const expected = (await collect(cli.log({ rev: 'HEAD', paths: [page], follow: true, nameStatus: true }))).map(view);
    expect(expected.some((c) => c.pathAtCommit === 'docs/deploy.md')).toBe(true);
    expect((await web.log({ rev: 'HEAD', paths: [page], follow: true, nameStatus: true, limit: 100 })).items.map(view)).toEqual(expected);
    // Page by page, the walk starts over and takes the same turn at the rename.
    const pages: CommitInfo[] = [];
    let cursor: string | null | undefined;
    do {
      const p = await web.log({ rev: 'HEAD', paths: [page], follow: true, limit: 1, ...(cursor ? { cursor } : {}) });
      pages.push(...p.items);
      cursor = p.cursor;
    } while (cursor);
    expect(pages.map((c) => [c.oid, c.pathAtCommit])).toEqual(expected.map((c) => [c.oid, c.pathAtCommit]));
    // A move staged but not committed: followed from the name it has at HEAD.
    git(dir, ['mv', page, 'docs/guides/deploying.md']);
    try {
      const staged = (await collect(cli.log({ rev: 'HEAD', paths: ['docs/guides/deploying.md' as RelPath], follow: true }))).map((c) => [
        c.oid,
        c.pathAtCommit,
      ]);
      expect(staged.length).toBe(expected.length);
      expect(
        (await web.log({ rev: 'HEAD', paths: ['docs/guides/deploying.md' as RelPath], follow: true, limit: 100 })).items.map((c) => [c.oid, c.pathAtCommit]),
      ).toEqual(staged);
    } finally {
      git(dir, ['mv', 'docs/guides/deploying.md', page]);
    }
    await expect(web.log({ rev: 'HEAD', paths: [], follow: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('follows the path it was asked for when two new files could take the same old name, as git does', async () => {
    const dir = tempDir('gereader-follow-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'setup.md': '# Setup\n\nInstall Node and pnpm, then run the install once.\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'Write the setup guide']);
    git(dir, ['rm', '-q', 'setup.md']);
    writeFiles(dir, {
      'a.md': '# Setup\n\nInstall Node and pnpm, then run the install once.\n',
      'b.md': '# Setup\n\nInstall Node and pnpm, then run the install once.\n',
    });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'Split the guide']);
    const { repo } = await openRepo(dir);
    repos.push(repo);
    const web = createWebRepoReader({ fs: createIsoGitFs(await createTestFileSystem(dir)), location: location(dir) });
    for (const page of ['a.md', 'b.md'] as RelPath[]) {
      const view = (c: CommitInfo) => [c.oid, c.pathAtCommit];
      const expected = (await collect(repo.log({ rev: 'HEAD', paths: [page], follow: true }))).map(view);
      expect(expected).toHaveLength(2);
      expect((await web.log({ rev: 'HEAD', paths: [page], follow: true, limit: 10 })).items.map(view)).toEqual(expected);
    }
  });

  it('diffs trees as git does, with renames', async () => {
    const { web, cli } = await both();
    const view = (cs: Awaited<ReturnType<WebRepoReader['diffTrees']>>) =>
      cs.map((c) => ({
        status: c.status,
        path: c.path,
        oldPath: c.oldPath,
        similarity: c.similarity,
        oldOid: c.oldOid,
        newOid: c.newOid,
        oldMode: c.oldMode,
        newMode: c.newMode,
      }));
    for (const [a, b] of [
      ['main', 'origin/docs/deploy-guide'],
      ['HEAD~2', 'HEAD'],
    ] as const) {
      expect(view(await web.diffTrees(a, b, { renames: true }))).toEqual(view(await cli.diffTrees(a, b, { renames: true })));
      expect(view(await web.diffTrees(a, b, { pathspec: ['docs' as RelPath] }))).toEqual(view(await cli.diffTrees(a, b, { pathspec: ['docs' as RelPath] })));
    }
  });

  it('reads the same blobs and index, and diffs the worktree', async () => {
    const { web, cli, dir } = await both();
    const page = 'docs/guides/deploy.md' as RelPath;
    for (const rev of ['HEAD', 'HEAD~1', ':'])
      expect(await web.readBlob(rev, page).catch((e: { code: string }) => e.code)).toEqual(
        await cli.readBlob(rev, page).catch((e: { code: string }) => e.code),
      );
    const entries = await collect(cli.indexEntries());
    const first = await web.indexEntries({ cursor: null, limit: 5 });
    const rest = await web.indexEntries({ cursor: first.cursor, limit: 10_000 });
    expect([...first.entries, ...rest.entries]).toEqual(entries);
    writeFiles(dir, { [page]: '# Deploy\n\nChanged in the worktree.\n', 'docs/new.md': '# New\n' });
    try {
      const view = (cs: Awaited<ReturnType<WebRepoReader['diffTrees']>>) => cs.map((c) => `${c.status} ${c.path} ${c.newOid}`);
      const webChanges = view(await web.diffTrees('HEAD', '@worktree'));
      expect(webChanges).toEqual(['M docs/guides/deploy.md undefined', 'A docs/new.md undefined']);
      // isomorphic-git wrote this index; git for Windows takes its stat data as stale, so `diff-index` would list every
      // file. The desktop runs `git status` (which refreshes the index) before such a diff; so does this test.
      git(dir, ['status', '--porcelain']);
      expect(webChanges).toEqual(view(await cli.diffTrees('HEAD', '@worktree')));
    } finally {
      git(dir, ['checkout', '-q', '--', page]);
      git(dir, ['clean', '-qf', 'docs/new.md']);
    }
  });
});

describe('createWebRepoReader on a sparse partial clone', () => {
  it('fetches a missing old version on first read, and says so when it cannot', async () => {
    const { http } = await both();
    const dir = tempDir('gereader-sparse-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const url = http.url('acme/platform.git');
    const { remote } = await both();
    git(remote, ['config', 'uploadpack.allowFilter', 'true']);
    expect((await sparseClone({ fs: createIsoGitFs(await createTestFileSystem(tempDir('gereader-probe-'))), http, url, include: () => false })).mode).toBe(
      'filter',
    );
    await sparseClone({ fs, http, url, include: (p) => p.endsWith('.md') });
    const offline = createWebRepoReader({ fs, location: location(dir) });
    const page = 'docs/guides/deploy.md' as RelPath;
    const history = (await offline.log({ rev: 'HEAD', paths: [page], limit: 10 })).items;
    expect(history.length).toBeGreaterThan(1);
    const old = history[1]!.oid;
    await expect(offline.readBlob(old, page)).rejects.toMatchObject({ code: 'NOT_FOUND', details: { reason: 'not-downloaded' } });
    const online = createWebRepoReader({ fs, location: location(dir), fetchMissing: (oids) => fetchBlobs({ fs, http, url, oids }).then(() => undefined) });
    const { bytes } = await online.readBlob(old, page);
    expect(new TextDecoder().decode(bytes).trimEnd()).toBe(git(dir, ['show', `${old}:${page}`]));
    expect(await online.status()).toEqual([]);
    // A commit id the repository does not have (a branch that was not downloaded) is unknown, as for git.
    await expect(online.resolve('0123456789abcdef0123456789abcdef01234567')).rejects.toMatchObject({ code: 'INVALID_REF' });
    // readBlobs downloads what is missing once; when that fails it does not try again per blob.
    const older = history[history.length - 1]!.oid;
    const blob = git(dir, ['rev-parse', `${older}:${page}`]);
    let downloads = 0;
    const failing = createWebRepoReader({
      fs,
      location: location(dir),
      fetchMissing: async () => {
        downloads++;
        throw new Error('The relay is down.');
      },
    });
    expect(blob).not.toBe(git(dir, ['rev-parse', `${old}:${page}`]));
    await expect(failing.readBlobs([blob, blob])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(downloads).toBe(1);
  });
});

describe('splitRevision (linear on any input)', () => {
  it("splits a revision into its name and git's suffixes, and refuses anything else after the name", () => {
    expect(splitRevision('main~2^{tree}')).toEqual({ name: 'main', suffixes: ['~2', '^{tree}'] });
    expect(splitRevision('origin/main^^2~')).toEqual({ name: 'origin/main', suffixes: ['^', '^2', '~'] });
    expect(splitRevision('HEAD')).toEqual({ name: 'HEAD', suffixes: [] });
    expect(splitRevision('main~x')).toBeNull();
    expect(splitRevision('main^{tree')).toBeNull();
    // Inputs that made the old regular expressions slow (CodeQL): answered at once.
    expect(splitRevision('^{{}}'.repeat(20_000))).toBeNull();
    expect(splitRevision(`^{{${'}}^{{'.repeat(20_000)}`)).toBeNull();
  });
});
