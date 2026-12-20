import { describe, expect, it } from 'vitest';
import type { GitCapabilities, RepoChange, RepoLocation } from '@gitedit/git';
import type { WatchEvent } from '@gitedit/platform';
import type { HostApi, HostEvents } from '../src/host-api';
import { createHostAppDataStore, createHostFileSystem, createHostRepo, createHostWatcher, type HostConnection } from '../src/renderer/proxies';

/**
 * The renderer-side PAL proxies over a fake host connection: what they send, how they page, cancel, filter events and
 * recover after a host restart (B3). `apps/desktop/test/proxies.test.ts` runs them over the real host core.
 */

type Handler = (...args: never[]) => unknown;

/** A host connection whose methods answer from `handlers` (else `undefined`) and whose events the test emits. */
function fakeHost(handlers: Partial<Record<keyof HostApi, Handler>> = {}, o: { reconnect?: boolean } = {}) {
  const calls: [string, unknown[]][] = [];
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const reconnects = new Set<() => void>();
  const remote = new Proxy(
    {},
    {
      get:
        (_t, method: string) =>
        (...args: unknown[]) => {
          calls.push([method, args]);
          const h = handlers[method as keyof HostApi] as ((...a: unknown[]) => unknown) | undefined;
          return Promise.resolve().then(() => h?.(...args));
        },
    },
  );
  const host: HostConnection = {
    remote: remote as HostConnection['remote'],
    on: ((event: string, cb: (e: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(cb);
      return () => void set.delete(cb);
    }) as HostConnection['on'],
    ...(o.reconnect === false
      ? {}
      : {
          onReconnect: (cb: () => void) => {
            reconnects.add(cb);
            return () => void reconnects.delete(cb);
          },
        }),
  };
  return {
    host,
    handlers,
    calls,
    called: (method: keyof HostApi) => calls.filter(([m]) => m === method).map(([, a]) => a),
    emit: <K extends keyof HostEvents & string>(event: K, payload: HostEvents[K]) => {
      for (const cb of listeners.get(event) ?? []) cb(payload);
    },
    listening: (event: keyof HostEvents & string) => listeners.get(event)?.size ?? 0,
    reconnect: () => {
      for (const cb of reconnects) cb();
    },
    reconnectListeners: () => reconnects.size,
  };
}

/** Lets the proxies' promise chains settle (no timers: the fake host answers in microtasks). */
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A promise the test resolves or rejects. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const REPO = 'repo-1';
const INIT = { location: { worktree: '/r', gitDir: '/r/.git' } as unknown as RepoLocation, caps: {} as GitCapabilities };

describe('host FileSystem proxy', () => {
  it('walks every page and hides everything below a folder the predicate ignores', async () => {
    const pages = [
      { paths: ['docs/a.md', 'node_modules/x/y.md', 'docs/adr/1.md', 'docs/tool.js'], cursor: 'c1' },
      { paths: ['docs/adr/sub/2.md', 'docs/b.md', 'node_modules/z.md'], cursor: null },
    ];
    const f = fakeHost({ fsWalk: (() => pages.shift()) as Handler });
    const fs = createHostFileSystem(f.host, REPO);
    const asked: string[] = [];
    const ignore = (p: string, kind: string) => {
      asked.push(`${kind} ${p}`);
      return (kind === 'dir' && (p === 'node_modules' || p === 'docs/adr')) || p.endsWith('.js');
    };
    const walked: string[] = [];
    for await (const p of fs.walk('', { ignore })) walked.push(p);
    expect(walked).toEqual(['docs/a.md', 'docs/b.md']);
    // The host pages with its cursor; each folder is asked about once (the predicate runs here, it cannot cross RPC).
    expect(f.called('fsWalk')).toEqual([
      [REPO, '', { cursor: null, limit: 2000 }],
      [REPO, '', { cursor: 'c1', limit: 2000 }],
    ]);
    expect(asked.filter((a) => a === 'dir docs/adr')).toHaveLength(1);
    expect(asked.filter((a) => a === 'dir docs')).toHaveLength(1);
  });

  it('lists folders with includeDirs, never ignoring the folder it walks', async () => {
    const f = fakeHost({
      fsWalk: (() => ({
        paths: ['docs/drafts', 'docs/drafts/a.md', 'docs/guides', 'docs/guides/b.md', 'docs/c.md'],
        kinds: ['dir', 'file', 'dir', 'file'],
        cursor: null,
      })) as Handler,
    });
    const fs = createHostFileSystem(f.host, REPO);
    const walked: string[] = [];
    for await (const p of fs.walk('docs', { includeDirs: true, ignore: (q, kind) => kind === 'dir' && (q === 'docs' || q === 'docs/drafts') })) walked.push(p);
    // An entry without a kind is a file.
    expect(walked).toEqual(['docs/guides', 'docs/guides/b.md', 'docs/c.md']);
    expect(f.called('fsWalk')[0]![2]).toEqual({ cursor: null, limit: 2000, includeDirs: true });
  });

  it('stops walking between pages once cancelled', async () => {
    const f = fakeHost({ fsWalk: (() => ({ paths: ['a.md', 'b.md'], cursor: 'more' })) as Handler });
    const fs = createHostFileSystem(f.host, REPO);
    const ac = new AbortController();
    const walked: string[] = [];
    const walking = (async () => {
      for await (const p of fs.walk('', { signal: ac.signal })) {
        walked.push(p);
        ac.abort();
      }
    })();
    await expect(walking).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(walked).toEqual(['a.md', 'b.md']);
    expect(f.called('fsWalk')).toHaveLength(1);
  });

  it('writes nothing once cancelled, and sends only the options given', async () => {
    const f = fakeHost({ fsReadMany: (() => [['a.md', new Uint8Array([1])]]) as Handler });
    const fs = createHostFileSystem(f.host, REPO);
    const data = new Uint8Array([65]);
    const ac = new AbortController();
    ac.abort();
    await expect(fs.writeFile('a.md', data, { mkdirp: true, signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.called('fsWriteFile')).toEqual([]);
    await fs.writeFile('a.md', data, { mkdirp: true });
    await fs.writeFile('b.md', data, { ifMtime: 5 });
    await fs.readFile('a.md');
    const read = new AbortController();
    await fs.readFile('a.md', { signal: read.signal });
    expect(await fs.readMany(['a.md'], { maxBytes: 10 })).toEqual(new Map([['a.md', new Uint8Array([1])]]));
    // Exact option objects: the host's schema rejects unknown keys (`apps/desktop/src/host/validate.ts`).
    expect(f.calls).toEqual([
      ['fsWriteFile', [REPO, 'a.md', data, { mkdirp: true }]],
      ['fsWriteFile', [REPO, 'b.md', data, { ifMtime: 5 }]],
      ['fsReadFile', [REPO, 'a.md', undefined]],
      ['fsReadFile', [REPO, 'a.md', { signal: read.signal }]],
      ['fsReadMany', [REPO, ['a.md'], { maxBytes: 10 }]],
    ]);
  });
});

const batch = (watchId: string, path: string, repoId = REPO): HostEvents['fs-events'] => ({
  watchId,
  repoId,
  events: [{ type: 'change', path } as unknown as WatchEvent],
});
const paths = (got: WatchEvent[][]) => got.map((b) => b.map((e) => ('path' in e ? (e as { path: string }).path : e.type)).join(','));

describe('host Watcher proxy', () => {
  it('keeps batches that overtake the watchStart answer, and delivers only its own watch’s', async () => {
    const started = deferred<{ watchId: string }>();
    const f = fakeHost({ watchStart: (() => started.promise) as Handler });
    const got: WatchEvent[][] = [];
    const watching = createHostWatcher(f.host, REPO).watch({ ignore: ['**/node_modules/**'], gitDir: true }, (e) => got.push(e));
    await settle();
    f.emit('fs-events', batch('w1', 'early.md'));
    f.emit('fs-events', batch('w0', 'other-watch.md'));
    f.emit('fs-events', batch('w1', 'other-repo.md', 'repo-2'));
    started.resolve({ watchId: 'w1' });
    const sub = await watching;
    f.emit('fs-events', batch('w1', 'later.md'));
    f.emit('fs-events', batch('w9', 'stale.md'));
    expect(paths(got)).toEqual(['early.md', 'later.md']);
    expect(f.called('watchStart')).toEqual([[REPO, { ignore: ['**/node_modules/**'], gitDir: true }]]);
    sub.dispose();
  });

  it('stops listening when the watch cannot start', async () => {
    const f = fakeHost({ watchStart: (() => Promise.reject(Object.assign(new Error('closed'), { code: 'NO_REPOSITORY' }))) as Handler });
    await expect(createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, () => {})).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect(f.listening('fs-events')).toBe(0);
    expect(f.reconnectListeners()).toBe(0);
  });

  it('stops the watch once on dispose, then delivers nothing (a failing watchStop is ignored)', async () => {
    const f = fakeHost({ watchStart: (() => ({ watchId: 'w1' })) as Handler, watchStop: (() => Promise.reject(new Error('host gone'))) as Handler });
    const got: WatchEvent[][] = [];
    const sub = await createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, (e) => got.push(e));
    sub.dispose();
    sub.dispose();
    await settle();
    f.emit('fs-events', batch('w1', 'after.md'));
    f.reconnect();
    expect(got).toEqual([]);
    expect(f.called('watchStop')).toEqual([['w1']]);
    expect(f.called('watchStart')).toHaveLength(1);
    expect(f.listening('fs-events')).toBe(0);
  });

  it('watches again after the host restarted and reports an overflow, so the workspace rescans (B3)', async () => {
    let n = 0;
    const f = fakeHost({ watchStart: (() => ({ watchId: `w${++n}` })) as Handler });
    const got: WatchEvent[][] = [];
    const sub = await createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, (e) => got.push(e));
    f.reconnect();
    // A batch of the new watch can overtake its answer here too.
    f.emit('fs-events', batch('w2', 'early.md'));
    await settle();
    f.emit('fs-events', batch('w1', 'old-watch.md'));
    f.emit('fs-events', batch('w2', 'new-watch.md'));
    expect(paths(got)).toEqual(['early.md', 'overflow', 'new-watch.md']);
    sub.dispose();
    expect(f.called('watchStop')).toEqual([['w2']]);
  });

  it('still reports an overflow when the repository did not open again in the new host', async () => {
    const f = fakeHost({ watchStart: (() => ({ watchId: 'w1' })) as Handler });
    const got: WatchEvent[][] = [];
    const sub = await createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, (e) => got.push(e));
    f.handlers.watchStart = (() => Promise.reject(new Error('NO_REPOSITORY'))) as Handler;
    f.reconnect();
    await settle();
    expect(paths(got)).toEqual(['overflow']);
    sub.dispose();
    // No watch to stop.
    expect(f.called('watchStop')).toEqual([]);
  });

  it('stops a watch that started for a restart overtaken by another, or by dispose', async () => {
    const answers: ReturnType<typeof deferred<{ watchId: string }>>[] = [];
    const f = fakeHost({ watchStart: (() => ({ watchId: 'w1' })) as Handler });
    const got: WatchEvent[][] = [];
    const sub = await createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, (e) => got.push(e));
    f.handlers.watchStart = (() => {
      const d = deferred<{ watchId: string }>();
      answers.push(d);
      return d.promise;
    }) as Handler;
    f.reconnect();
    f.reconnect();
    await settle();
    answers[1]!.resolve({ watchId: 'w3' });
    await settle();
    answers[0]!.resolve({ watchId: 'w2' });
    await settle();
    // One rescan, on the newest watch; the stale one is stopped.
    expect(paths(got)).toEqual(['overflow']);
    expect(f.called('watchStop')).toEqual([['w2']]);
    f.reconnect();
    await settle();
    sub.dispose();
    answers[2]!.resolve({ watchId: 'w4' });
    await settle();
    expect(f.called('watchStop')).toEqual([['w2'], ['w4']]);
    expect(paths(got)).toEqual(['overflow']);
  });

  it('works over a connection that cannot reconnect', async () => {
    const f = fakeHost({ watchStart: (() => ({ watchId: 'w1' })) as Handler }, { reconnect: false });
    const got: WatchEvent[][] = [];
    const sub = await createHostWatcher(f.host, REPO).watch({ ignore: [], gitDir: false }, (e) => got.push(e));
    f.emit('fs-events', batch('w1', 'a.md'));
    sub.dispose();
    expect(paths(got)).toEqual(['a.md']);
  });
});

describe('host Repo proxy', () => {
  it('forwards progress and output of its own task only, and stops listening when the task ends', async () => {
    const f = fakeHost();
    const repo = createHostRepo(f.host, REPO, INIT);
    f.handlers.gitFetch = ((_repo: string, taskId: string) => {
      f.emit('task-progress', { taskId, phase: 'Receiving objects', message: '45%', fraction: 0.456 });
      f.emit('task-progress', { taskId: 'someone-else', phase: 'Other', message: 'x' });
      f.emit('task-progress', { taskId, line: 'remote: Counting objects' });
      f.emit('task-progress', { taskId, message: 'Done' });
    }) as Handler;
    const progress: unknown[] = [];
    await repo.fetch({ remote: 'origin', prune: true, onProgress: (p) => progress.push(p) });
    expect(progress).toEqual([
      { phase: 'Receiving objects', message: '45%', percent: 46 },
      { phase: '', message: 'Done' },
    ]);
    expect(f.listening('task-progress')).toBe(0);
    const fetchTask = f.called('gitFetch')[0]![1] as string;
    expect(fetchTask.startsWith(`${REPO}:`)).toBe(true);
    expect(f.called('gitFetch')[0]![2]).toEqual({ remote: 'origin', prune: true });

    f.handlers.gitCommit = ((_repo: string, taskId: string) => {
      f.emit('task-progress', { taskId, line: 'hook: checking' });
      f.emit('task-progress', { taskId, phase: 'Committing' });
      throw Object.assign(new Error('hook failed'), { code: 'GIT_FAILED' });
    }) as Handler;
    const output: string[] = [];
    await expect(repo.commit({ message: 'Update', only: ['docs/a.md'], onOutput: (l) => output.push(l) })).rejects.toMatchObject({ code: 'GIT_FAILED' });
    expect(output).toEqual(['hook: checking']);
    expect(f.listening('task-progress')).toBe(0);
    // Each task gets its own id; a task nobody follows adds no listener.
    f.handlers.gitCheckout = (() => {
      expect(f.listening('task-progress')).toBe(0);
    }) as Handler;
    await repo.checkout('main', { localChanges: 'carry' });
    const ids = [fetchTask, f.called('gitCommit')[0]![1], f.called('gitCheckout')[0]![1]];
    expect(new Set(ids).size).toBe(3);
    expect(f.called('gitCommit')[0]![2]).toEqual({ message: 'Update', only: ['docs/a.md'] });
  });

  it('pages through the log up to the limit, and stops at the last page or once cancelled', async () => {
    const f = fakeHost();
    const repo = createHostRepo(f.host, REPO, INIT);
    let made = 0;
    f.handlers.gitLog = ((_r: string, o: { limit: number }) => ({
      items: Array.from({ length: o.limit }, () => ({ oid: String(++made) })),
      cursor: `after-${made}`,
    })) as Handler;
    const oids: string[] = [];
    for await (const c of repo.log({ limit: 450, rev: 'HEAD' })) oids.push(c.oid);
    expect(oids).toHaveLength(450);
    expect(f.called('gitLog').map(([, o]) => o)).toEqual([
      { rev: 'HEAD', limit: 200 },
      { rev: 'HEAD', cursor: 'after-200', limit: 200 },
      { rev: 'HEAD', cursor: 'after-400', limit: 50 },
    ]);

    const pages = [
      { items: [{ oid: 'a' }], cursor: 'c1' },
      { items: [{ oid: 'b' }], cursor: null },
    ];
    f.handlers.gitLog = (() => pages.shift()) as Handler;
    const all: string[] = [];
    for await (const c of repo.log({})) all.push(c.oid);
    expect(all).toEqual(['a', 'b']);
    f.handlers.gitLog = (() => ({ items: [], cursor: 'never-ending' })) as Handler;
    for await (const c of repo.log({})) all.push(c.oid);
    expect(all).toEqual(['a', 'b']);

    const ac = new AbortController();
    f.handlers.gitLog = (() => ({ items: [{ oid: 'x' }], cursor: 'more' })) as Handler;
    const before = f.called('gitLog').length;
    const reading = (async () => {
      for await (const _ of repo.log({ signal: ac.signal })) ac.abort();
    })();
    await expect(reading).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.called('gitLog')).toHaveLength(before + 1);
    expect(f.called('gitLog').at(-1)![1]).toEqual({ limit: 200, signal: ac.signal });
  });

  it('reads blobs in batches of 500 and stops between batches once cancelled', async () => {
    const f = fakeHost({ gitReadBlobs: ((_r: string, oids: string[]) => oids.map((o) => [o, new Uint8Array()])) as Handler });
    const repo = createHostRepo(f.host, REPO, INIT);
    const oids = Array.from({ length: 1200 }, (_, i) => i.toString(16).padStart(40, '0'));
    let n = 0;
    for await (const _ of repo.readBlobs(oids)) n++;
    expect(n).toBe(1200);
    expect(f.called('gitReadBlobs').map(([, list]) => (list as string[]).length)).toEqual([500, 500, 200]);
    const ac = new AbortController();
    const reading = (async () => {
      for await (const _ of repo.readBlobs(oids, { signal: ac.signal })) ac.abort();
    })();
    await expect(reading).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.called('gitReadBlobs')).toHaveLength(4);
  });

  it('pages through the index and trees by the host’s cursor', async () => {
    const index = [
      { entries: [{ path: 'docs/a.md' }], cursor: 'i1' },
      { entries: [{ path: 'docs/b.md' }], cursor: null },
    ];
    const tree = [{ entries: [{ path: 'README.md' }], cursor: null }];
    const f = fakeHost({ gitIndexEntries: (() => index.shift()) as Handler, gitListTree: (() => tree.shift()) as Handler });
    const repo = createHostRepo(f.host, REPO, INIT);
    const got: string[] = [];
    for await (const e of repo.indexEntries('docs')) got.push(e.path);
    for await (const e of repo.listTree('HEAD')) got.push(e.path);
    expect(got).toEqual(['docs/a.md', 'docs/b.md', 'README.md']);
    expect(f.called('gitIndexEntries').map(([, o]) => o)).toEqual([
      { prefix: 'docs', cursor: null, limit: 5000 },
      { prefix: 'docs', cursor: 'i1', limit: 5000 },
    ]);
    expect(f.called('gitListTree')).toEqual([[REPO, 'HEAD', { cursor: null, limit: 5000 }]]);
  });

  it('tells a revision from a conflict resolution, and asks for filtered blobs only when wanted', async () => {
    const f = fakeHost({ gitConflictMarkerSizes: (() => [['a.md', 7]]) as Handler });
    const repo = createHostRepo(f.host, REPO, INIT);
    await repo.resolve('HEAD');
    await repo.resolve('docs/a.md', { take: 'ours' });
    await repo.readBlob('HEAD', 'a.md');
    await repo.readBlob('HEAD', 'a.md', { filters: true });
    expect(await repo.conflictMarkerSizes!(['a.md'])).toEqual(new Map([['a.md', 7]]));
    expect(f.calls).toEqual([
      ['gitResolve', [REPO, 'HEAD']],
      ['gitResolve3', [REPO, 'docs/a.md', { take: 'ours' }]],
      ['gitReadBlob', [REPO, 'HEAD', 'a.md']],
      ['gitReadBlob', [REPO, 'HEAD', 'a.md', { filters: true }]],
      ['gitConflictMarkerSizes', [REPO, ['a.md'], {}]],
    ]);
  });

  it('hands on the changes of its own repository, until disposed', () => {
    const f = fakeHost();
    const repo = createHostRepo(f.host, REPO, INIT);
    const a: RepoChange[] = [];
    const b: RepoChange[] = [];
    const subA = repo.onDidChange((c) => a.push(c));
    repo.onDidChange((c) => b.push(c));
    const change = { kind: 'head' } as unknown as RepoChange;
    f.emit('repo-change', { repoId: REPO, change });
    f.emit('repo-change', { repoId: 'repo-2', change });
    subA.dispose();
    f.emit('repo-change', { repoId: REPO, change });
    expect([a.length, b.length]).toEqual([1, 2]);
    repo.dispose();
    f.emit('repo-change', { repoId: REPO, change });
    expect(b).toHaveLength(2);
    expect(f.listening('repo-change')).toBe(0);
  });
});

describe('host AppDataStore proxy', () => {
  it('keeps settings and drafts in the host, never in the repository', async () => {
    const f = fakeHost({ appDataGet: (() => ({ theme: 'dark' })) as Handler });
    const store = createHostAppDataStore(f.host);
    expect(await store.get('settings')).toEqual({ theme: 'dark' });
    await store.set('settings', { theme: 'light' });
    await store.keys('ai.');
    await store.delete('settings');
    const draft = { repoId: REPO, path: 'docs/a.md', baseBlobOid: null, text: 'x', savedAt: 1 };
    await store.drafts.put(draft as never);
    await store.drafts.get(REPO as never, 'docs/a.md');
    await store.drafts.list(REPO as never);
    await store.drafts.delete(REPO as never, 'docs/a.md');
    expect(f.calls.map(([m]) => m)).toEqual(['appDataGet', 'appDataSet', 'appDataKeys', 'appDataDelete', 'draftPut', 'draftGet', 'draftList', 'draftDelete']);
  });
});
