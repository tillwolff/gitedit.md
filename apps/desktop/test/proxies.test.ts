import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RepoChange } from '@gitedit/git';
import type { FileSystem } from '@gitedit/platform';
import { probeLocalVolume } from '@gitedit/platform-node';
import { createHostAppDataStore, createHostFileSystem, createHostRepo, createHostWatcher } from '@gitedit/platform-electron/proxies';
import { createSwitchableRpc } from '@gitedit/rpc';
import type { HostApi, HostEvents } from '@gitedit/platform-electron';
import { openWorkspace } from '@gitedit/workspace';
import type { HostCore } from '../src/host/host-api';
import { connect, connectMain, createFixture, dec, enc, externalCommit, isolateGit, makeCore, tempDir, waitFor, type Client } from './helpers';

/**
 * The renderer-side PAL proxies of `@gitedit/platform-electron` (what the workspace worker uses) over the real host
 * core, and `@gitedit/workspace` running on them against the fixture repository: the desktop wiring of
 * IMPLEMENTATION 4 "Open a repository" without Electron.
 */
let cleanup: () => Promise<void>;
let suiteDir: string;
let repoDir: string;
let core: HostCore;
let worker: Client;
let manifest: Awaited<ReturnType<typeof createFixture>> & { workingTree?: { summary: { changes: number; pages: number } } };

beforeAll(async () => {
  const t = await tempDir('gdp-');
  cleanup = t.cleanup;
  suiteDir = t.dir;
  await isolateGit(t.dir);
  manifest = await createFixture(join(t.dir, 'fx'));
  repoDir = manifest.layout.repo;
  core = makeCore(join(t.dir, 'ud'));
  const main = connectMain(core, { trashItem: async () => {} });
  worker = connect(core, { purpose: 'host:workspace-worker', windowId: 1 });
  // The host opens only folders main granted (NFR-07).
  await main.remote.allowRepositoryFolders([repoDir]);
}, 180_000);

afterAll(async () => {
  worker?.close();
  await core?.dispose();
  await cleanup?.();
});

describe('PAL proxies over the host', () => {
  it('FileSystem: stat, read, write, walk with an ignore predicate, rename, remove', async () => {
    const { repoId, fsCaps } = await worker.remote.openRepository(repoDir);
    const fs = createHostFileSystem(worker, repoId, fsCaps);
    expect(fs.caps.trash).toBe(true);
    expect((await fs.stat('docs/guides/deploy.md'))?.kind).toBe('file');
    await fs.writeFile('docs/p/a.md', enc('A'), { mkdirp: true });
    await fs.rename('docs/p/a.md', 'docs/p/b.md');
    expect(dec(await fs.readFile('docs/p/b.md'))).toBe('A');
    expect([...(await fs.readMany(['docs/p/b.md'])).keys()]).toEqual(['docs/p/b.md']);
    const walked: string[] = [];
    for await (const p of fs.walk('docs', { ignore: (q, kind) => kind === 'dir' && q === 'docs/adr' })) walked.push(p);
    expect(walked).toContain('docs/guides/deploy.md');
    expect(walked.some((p) => p.startsWith('docs/adr/'))).toBe(false);
    await fs.remove('docs/p', { recursive: true });
    expect(await fs.stat('docs/p')).toBeNull();
  });

  it('Repo: iterables page through the host, events arrive through onDidChange', async () => {
    const opened = await worker.remote.openRepository(repoDir);
    const repo = createHostRepo(worker, opened.repoId, opened);
    const commits = [];
    for await (const c of repo.log({ limit: 450 })) commits.push(c);
    expect(commits.length).toBeGreaterThan(5);
    expect(new Set(commits.map((c) => c.oid)).size).toBe(commits.length);
    let entries = 0;
    for await (const e of repo.indexEntries('docs')) if (e.path) entries++;
    expect(entries).toBeGreaterThan(10);
    const blob = await repo.readBlob('HEAD', 'docs/guides/deploy.md');
    const got: string[] = [];
    for await (const [oid] of repo.readBlobs([blob.oid])) got.push(oid);
    expect(got).toEqual([blob.oid]);
    expect(await repo.resolve('HEAD')).toMatch(/^[0-9a-f]{40}$/);

    const changes: RepoChange[] = [];
    const sub = repo.onDidChange((c) => changes.push(c));
    await new Promise((r) => setTimeout(r, 300));
    externalCommit(repoDir, 'proxy external');
    await waitFor(() => changes.length > 0, 15_000);
    sub.dispose();
    repo.dispose();
  });

  it('AppDataStore and drafts', async () => {
    const appData = createHostAppDataStore(worker);
    await appData.set('settings', { theme: 'dark' });
    expect(await appData.get<{ theme: string }>('settings')).toEqual({ theme: 'dark' });
    expect(await appData.keys()).toContain('settings');
    await appData.delete('settings');
    expect(await appData.get('settings')).toBeUndefined();
  });

  it('@gitedit/workspace opens the fixture through the proxies and follows external edits', async () => {
    const opened = await worker.remote.openRepository(repoDir);
    const ports = {
      repoId: opened.repoId,
      fs: createHostFileSystem(worker, opened.repoId, opened.fsCaps),
      git: createHostRepo(worker, opened.repoId, opened),
      watcher: createHostWatcher(worker, opened.repoId),
      appData: createHostAppDataStore(worker),
    };
    const ws = await openWorkspace(ports, { overrides: {}, watch: { debounceMs: 50, maxWaitMs: 300 }, onError: () => {} });
    try {
      await ws.idle();
      const tree = ws.tree.get();
      expect(tree.docsRoot).toBe('docs');
      expect(tree.nodes.get('docs/guides/deploy.md')?.title).toBe('Deploy to production');
      expect(tree.changes?.pageCount).toBe(manifest.workingTree?.summary.pages);

      await writeFile(join(repoDir, 'docs', 'guides', 'from-outside.md'), '# From outside\n');
      await waitFor(() => ws.tree.get().nodes.get('docs/guides/from-outside.md')?.title === 'From outside', 15_000);
    } finally {
      ws.dispose();
    }
  }, 60_000);

  it('B3: after the host restarted, the workspace goes on over a new connection (watching again, rescanning what changed)', async () => {
    // The window's connections live on across the restart; `core` stands for the host that crashes.
    const window = connect(core, { purpose: 'host', windowId: 7 });
    const sw = createSwitchableRpc<HostApi, HostEvents>({ name: 'test-worker' });
    sw.attach(connect(core, { purpose: 'host:workspace-worker', windowId: 7 }));
    const opened = await window.remote.openRepository(repoDir);
    const ports = {
      repoId: opened.repoId,
      fs: createHostFileSystem(sw, opened.repoId, opened.fsCaps),
      git: createHostRepo(sw, opened.repoId, opened),
      watcher: createHostWatcher(sw, opened.repoId),
      appData: createHostAppDataStore(sw),
    };
    const ws = await openWorkspace(ports, { overrides: {}, watch: { debounceMs: 50, maxWaitMs: 300 }, onError: () => {} });
    let next: HostCore | null = null;
    try {
      await ws.idle();
      // The host goes away; a page is added while nothing watches.
      await core.dispose().catch(() => {});
      await writeFile(join(repoDir, 'docs', 'guides', 'while-gone.md'), '# While gone\n');
      // Calls made now wait for the new host.
      const waiting = ports.fs.stat('docs/guides/deploy.md');
      // Main starts a new host and grants the folder again; the window opens its repository there first (same id), then
      // the worker gets its new port.
      next = makeCore(join(suiteDir, 'ud-restarted'));
      await connectMain(next, { trashItem: async () => {} }).remote.allowRepositoryFolders([repoDir]);
      const window2 = connect(next, { purpose: 'host', windowId: 7 });
      expect((await window2.remote.openRepository(repoDir)).repoId).toBe(opened.repoId);
      sw.attach(connect(next, { purpose: 'host:workspace-worker', windowId: 7 }));
      expect((await waiting)?.kind).toBe('file');
      // The rescan after the restart finds the page added meanwhile, and the new watch the next one.
      await waitFor(() => ws.tree.get().nodes.get('docs/guides/while-gone.md')?.title === 'While gone', 15_000);
      await writeFile(join(repoDir, 'docs', 'guides', 'after-restart.md'), '# After restart\n');
      await waitFor(() => ws.tree.get().nodes.get('docs/guides/after-restart.md')?.title === 'After restart', 15_000);
    } finally {
      ws.dispose();
      sw.close();
      // The suite's other tests go on with the new host.
      if (next) {
        core = next;
        worker = connect(core, { purpose: 'host:workspace-worker', windowId: 1 });
        await connectMain(core, { trashItem: async () => {} }).remote.allowRepositoryFolders([repoDir]);
      }
    }
  }, 60_000);

  it('@gitedit/workspace writes a page again without reading it on a local volume, and still finds a change from outside (D-36)', async () => {
    const opened = await worker.remote.openRepository(repoDir);
    // The host's probe reaches the worker over RPC, with an answer (Linux and macOS: from the volume; Windows: the path).
    expect(opened.fsCaps.localVolume).toBe(await probeLocalVolume(await realpath(repoDir)));
    expect(opened.fsCaps.localVolume).toBeTypeOf('boolean');
    const local = opened.fsCaps.localVolume === true;
    const PATH = 'docs/guides/deploy.md';
    const file = join(repoDir, 'docs', 'guides', 'deploy.md');
    const original = await readFile(file);
    const fs = createHostFileSystem(worker, opened.repoId, opened.fsCaps);
    let reads = 0;
    const counting: FileSystem = {
      ...fs,
      readFile: (p, o) => {
        if (p === PATH) reads++;
        return fs.readFile(p, o);
      },
    };
    const ports = {
      repoId: opened.repoId,
      fs: counting,
      git: createHostRepo(worker, opened.repoId, opened),
      watcher: createHostWatcher(worker, opened.repoId),
      appData: createHostAppDataStore(worker),
    };
    // No watcher: the stat alone has to tell another program's write.
    const ws = await openWorkspace(ports, { overrides: {}, watch: false, onError: () => {} });
    try {
      await ws.idle();
      const f = await ws.readFile(PATH);
      let oid = f.oid;
      const written: number[] = [];
      reads = 0;
      for (let i = 1; i <= 4; i++) {
        const r = await ws.saveFile(PATH, `${f.text}\nEdit ${i}.\n`, { encoding: f.encoding, expectOid: oid });
        oid = r.oid;
        written.push(r.stat.mtimeMs);
      }
      // The first write reads the file. On a local volume each next one takes the stat of the write before, unless that
      // write's time is a whole second (always on volumes with whole-second times: ext3, HFS+, FAT).
      const wholeSeconds = written.slice(0, 3).filter((t) => t % 1000 === 0).length;
      expect(reads).toBe(local ? 1 + wholeSeconds : 4);
      // Another program rewrites the file in place with the same size, clearly later than our write (one clock tick
      // of the file system at most 10 ms): a new modification time, so a CONFLICT.
      await new Promise((r) => setTimeout(r, 50));
      const ours = await readFile(file, 'utf8');
      const theirs = `${ours.slice(0, -2)}!\n`;
      expect(theirs.length).toBe(ours.length);
      await writeFile(file, theirs);
      // The time moved, or our write's time is a whole second (then the check reads the file anyway).
      const theirTime = Math.floor((await stat(file)).mtimeMs);
      expect(theirTime !== written[3] || written[3] % 1000 === 0).toBe(true);
      await expect(ws.saveFile(PATH, `${f.text}\nEdit 5.\n`, { encoding: f.encoding, expectOid: oid })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await readFile(file, 'utf8')).toBe(theirs);
    } finally {
      ws.dispose();
      await writeFile(file, original);
    }
  }, 60_000);
});
