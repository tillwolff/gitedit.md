/**
 * The demo on the real services (F48, `src/repo/demo.ts`): the sample repository unpacked into storage of its own,
 * apart for every load, with no remote ever reached.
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
import { DEMO_REPO_ROOT, demoConfigOf, demoDatabaseName, demoLocks, demoWorkerName, prepareDemo, removeGoneDemos, writeNewFile } from '../src/repo/demo';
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

  it('unpacks a copy per load, keeps the copies of open loads and removes the ones that are gone', async () => {
    const opfs = new MemDir();
    const locks = memoryLocks();
    const deleted: string[] = [];
    const zip = demoZip();
    const deps = { opfs, locks, load: async () => zip, deleteDatabase: (n: string) => void deleted.push(n) };
    const first = await prepareDemo({ tab: 'one', zipUrl: 'z' }, deps);
    const fs = (await (await first.getDirectoryHandle('repos')).getDirectoryHandle('github.com+acme+platform')) as OpfsDirectoryHandle;
    expect(await has(fs, '.git')).toBe(true);
    // A load that is gone left its copy (its lock is free).
    const demo = await opfs.getDirectoryHandle('demo');
    await demo.getDirectoryHandle('gone', { create: true });
    await prepareDemo({ tab: 'two', zipUrl: 'z' }, deps);
    expect(await has(demo, 'one')).toBe(true);
    expect(await has(demo, 'two')).toBe(true);
    expect(await has(demo, 'gone')).toBe(false);
    expect(deleted).toEqual([demoDatabaseName('gone')]);

    // The app's worker cleans up too: the demo loads are gone once their locks are free (here: one is still open).
    await demo.getDirectoryHandle('later', { create: true });
    await removeGoneDemos({ opfs, locks, deleteDatabase: deps.deleteDatabase });
    expect(await has(demo, 'later')).toBe(false);
    expect(await has(demo, 'one')).toBe(true);
    expect(deleted).toEqual([demoDatabaseName('gone'), demoDatabaseName('later')]);
    // Without any demo, nothing to do.
    await removeGoneDemos({ opfs: new MemDir(), locks, deleteDatabase: deps.deleteDatabase });
  });

  it('writes files through a synchronous access handle where there is one (Firefox: createWritable is slow)', async () => {
    const written: number[] = [];
    let closed = 0;
    // A handle that writes at most 3 bytes a call, as a write may.
    const handle = {
      kind: 'file' as const,
      name: 'f',
      getFile: () => Promise.reject(new Error('not read')),
      createWritable: () => Promise.reject(new Error('createWritable is not used where a sync handle exists')),
      createSyncAccessHandle: async () => ({
        write: (data: Uint8Array, o: { at: number }) => {
          expect(o.at).toBe(written.length);
          written.push(...data.subarray(0, 3));
          return Math.min(3, data.length);
        },
        close: () => void closed++,
      }),
    };
    await writeNewFile(handle, new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    expect(written).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(closed).toBe(1);
    // A handle that writes nothing fails instead of looping, and is closed.
    const stuck = { ...handle, createSyncAccessHandle: async () => ({ write: () => 0, close: () => void closed++ }) };
    await expect(writeNewFile(stuck, new Uint8Array([1]))).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(closed).toBe(2);
  });

  it('opens as a repository that commits, and refuses every remote operation', async () => {
    const opfs = new MemDir();
    const zip = demoZip();
    const locks = memoryLocks();
    const root = await prepareDemo({ tab: 't', zipUrl: 'z' }, { opfs, locks, load: async () => zip, deleteDatabase: () => {} });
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
