/**
 * The demo on the real services (F48, `src/repo/demo.ts`): the sample repository unpacked into memory for every load,
 * with a database of its own, and no remote ever reached.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { openIdbAppDataStore, openTabChannel, type OpfsDirectoryHandle } from '@gitedit/platform-web';
import { MemDir, memoryBroadcast, memoryLocks } from '@gitedit/platform-web/testing';
import { createLoopbackPair, createRpc } from '@gitedit/rpc';
import type { AppHostEvents } from '@gitedit/app/workers/core';
import type { AppGitHostApi } from '@gitedit/app/services/real';
import { DEMO_REPO_ROOT, demoConfigOf, demoDatabaseName, demoLocks, demoWorkerName, prepareDemo, removeGoneDemos } from '../src/repo/demo';
import { createRepoHost, type RepoHost } from '../src/repo/host';
import { git } from './git-server';

const temps: string[] = [];
const hosts: RepoHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.dispose();
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

/** A small repository made with git, zipped as the build zips the demo's (`platform/` with its `.git`). */
function demoZip(): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'ge-web-demo-'));
  temps.push(dir);
  const repo = join(dir, 'platform');
  git(dir, ['init', '-q', '-b', 'main', 'platform']);
  git(repo, ['config', 'user.name', 'Maria Keller']);
  git(repo, ['config', 'user.email', 'maria@example.com']);
  git(repo, ['config', 'core.filemode', 'false']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/platform.git']);
  const write = (p: string, text: string) => {
    const full = join(repo, ...p.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  };
  write('docs/guides/deploy.md', '# Deploy to production\n');
  write('.gitedit/config.yml', 'version: 1\nspaces:\n  - name: Platform docs\n    root: docs\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'First']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  write('docs/guides/deploy.md', '# Deploy to production\n\nChanged.\n');
  git(repo, ['gc', '-q']);
  const files: Zippable = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const p = relative(dir, full).split('\\').join('/');
      if (statSync(full).isDirectory()) {
        files[`${p}/`] = new Uint8Array();
        walk(full);
      } else files[p] = readFileSync(full);
    }
  };
  walk(repo);
  return zipSync(files);
}

const has = async (dir: OpfsDirectoryHandle, name: string) => {
  for await (const [n] of dir.entries()) if (n === name) return true;
  return false;
};

describe('the demo (F48)', () => {
  it('carries its settings in the repo worker name, and nothing else is taken for them', () => {
    const name = demoWorkerName({ tab: 'a1b2-c3', zipUrl: 'https://app.gitedit.md/assets/demo-platform-1.zip' });
    expect(demoConfigOf(name)).toEqual({ tab: 'a1b2-c3', zipUrl: 'https://app.gitedit.md/assets/demo-platform-1.zip' });
    expect(demoConfigOf('repo')).toBeNull();
    expect(demoConfigOf('repo-demo {"tab":"../x","zipUrl":"u"}')).toBeNull();
    expect(demoConfigOf('repo-demo {nope')).toBeNull();
  });

  it('unpacks a fresh copy in memory per load, and deletes the databases of loads that are gone', async () => {
    const locks = memoryLocks();
    const deleted: string[] = [];
    const databases = [demoDatabaseName('gone'), 'gitedit', demoDatabaseName('../x'), 'other-db'];
    const zip = demoZip();
    const deps = {
      locks,
      load: async () => zip,
      listDatabases: async () => [...databases, ...['one', 'two'].map(demoDatabaseName)],
      deleteDatabase: (n: string) => void deleted.push(n),
    };
    const first = await prepareDemo({ tab: 'one', zipUrl: 'z' }, deps);
    const fs = (await (await first.getDirectoryHandle('repos')).getDirectoryHandle('github.com+acme+platform')) as OpfsDirectoryHandle;
    expect(await has(fs, '.git')).toBe(true);
    expect(first).toBeInstanceOf(MemDir);
    // A load that is gone left its database (its lock is free); the app's, other names and this load's stay.
    expect(deleted).toEqual([demoDatabaseName('gone'), demoDatabaseName('two')]);
    const second = await prepareDemo({ tab: 'two', zipUrl: 'z' }, deps);
    expect(second).not.toBe(first);
    // `one` is open (its lock is held): its database stays.
    expect(deleted.filter((n) => n === demoDatabaseName('one'))).toEqual([]);

    // The app's worker cleans up too: only loads whose locks are free (here both are still open).
    deleted.length = 0;
    await removeGoneDemos(deps);
    expect(deleted).toEqual([demoDatabaseName('gone')]);
    // A browser that cannot list its databases: nothing to do.
    await removeGoneDemos({ ...deps, listDatabases: () => Promise.reject(new Error('not here')) });
  });

  it('opens as a repository that commits, and refuses every remote operation', async () => {
    const zip = demoZip();
    const locks = memoryLocks();
    const root = await prepareDemo({ tab: 't', zipUrl: 'z' }, { locks, load: async () => zip, listDatabases: async () => [], deleteDatabase: () => {} });
    const host = createRepoHost({
      root,
      appData: await openIdbAppDataStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange, name: demoDatabaseName('t') }),
      tabs: openTabChannel(memoryBroadcast()),
      locks: demoLocks(locks, 't'),
      demo: true,
      http: async () => {
        throw new Error('the demo reached for the network');
      },
    });
    hosts.push(host);
    const [a, b] = createLoopbackPair();
    host.connect(b);
    const remote = createRpc<AppGitHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'page' }).remote;
    const { repoId } = await remote.openRepository(DEMO_REPO_ROOT);
    expect((await remote.gitStatus(repoId)).map((e) => [e.path, e.worktree])).toEqual([['docs/guides/deploy.md', 'modified']]);
    expect((await remote.gitIdentity(repoId)).name).toBe('Maria Keller');
    await remote.gitStage(repoId, ['docs/guides/deploy.md' as RelPath]);
    await remote.gitCommit(repoId, 'c', { message: 'In the demo' });
    expect((await remote.gitLog(repoId, { limit: 5 })).items.map((c) => c.subject)).toEqual(['In the demo', 'First']);
    for (const op of [
      () => remote.gitFetch(repoId, 'f', {}),
      () => remote.gitPull(repoId, 'p', { strategy: 'merge' } as never),
      () => remote.gitPush(repoId, 'u', {}),
      () => remote.cloneRepository('k', 'https://github.com/acme/other.git', '/repos/other'),
    ])
      await expect(op()).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'demo' } });
  });
});
