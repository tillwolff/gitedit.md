import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { WatchEvent } from '@gitedit/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ignoreMatcher } from '../src/fs-watch-backend';
import {
  createFsWatchBackend,
  createNodeFileSystem,
  createNodeWatcher,
  resolveGitDirs,
  type NodeWatchHandle,
  type NodeWatcherOptions,
  type WatchBackend,
} from '../src/index';
import { enc, linkDir, tempDir, waitFor } from './helpers';

let dir: string;
let cleanup: () => Promise<void>;
const handles: NodeWatchHandle[] = [];

beforeEach(async () => {
  ({ dir, cleanup } = await tempDir('gepw-'));
});

afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  await cleanup();
});

/** Collects batches; `paths()` lists the `type:path` strings seen so far. */
function collector() {
  const batches: WatchEvent[][] = [];
  return {
    cb: (b: WatchEvent[]) => batches.push(b),
    batches,
    events: () => batches.flat(),
    has: (type: WatchEvent['type'], path?: string) => batches.flat().some((e) => e.type === type && (path === undefined || ('path' in e && e.path === path))),
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nodePath.join(cwd, '..', 'no-global') },
  });

/**
 * The real backends: the platform default (Node's `fs.watch` on Windows, D-49, else `@parcel/watcher`) and, on macOS,
 * the `fs.watch` backend too. Not on Linux: Node emulates recursive watching there in JavaScript and misses events
 * (a file deleted in a folder created after the watch started), and GitEdit uses that backend only on Windows.
 */
const BACKENDS: [string, NodeWatcherOptions][] = [
  ['platform default', {}],
  ...(process.platform === 'darwin'
    ? [['fs.watch', { backend: createFsWatchBackend(), readyProbe: true, scanNewFolders: 'list' }] as [string, NodeWatcherOptions]]
    : []),
];

describe.each(BACKENDS)('createNodeWatcher (%s)', (_name, base) => {
  it('reports working-tree changes as RelPaths, honours ignore globs and skips temp files', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const c = collector();
    const h = await createNodeWatcher(root, base).watch({ ignore: ['**/node_modules/**', 'drafts/**'], gitDir: false }, c.cb);
    handles.push(h);
    const fs = await createNodeFileSystem({ root });
    await fs.writeFile('docs/guide.md', enc('hello'), { mkdirp: true });
    await fs.writeFile('node_modules/pkg/index.js', enc('x'), { mkdirp: true });
    await fs.writeFile('drafts/x.md', enc('x'), { mkdirp: true });
    await waitFor(() => c.has('create', 'docs/guide.md') || c.has('update', 'docs/guide.md'));
    await fs.writeFile('docs/guide.md', enc('hello again'));
    await waitFor(() => c.events().filter((e) => 'path' in e && e.path === 'docs/guide.md').length >= 2);
    await fs.remove('docs/guide.md');
    await waitFor(() => c.has('delete', 'docs/guide.md'));
    await new Promise((r) => setTimeout(r, 150));
    const paths = c.events().flatMap((e) => ('path' in e ? [e.path] : []));
    expect(paths.some((p) => p.startsWith('node_modules/'))).toBe(false);
    expect(paths.some((p) => p.startsWith('drafts/') && p !== 'drafts')).toBe(false);
    expect(paths.some((p) => p.includes('.~gitedit-'))).toBe(false);
    expect(paths.every((p) => !p.includes('\\') && !nodePath.isAbsolute(p))).toBe(true);
  });

  it('normalizes event paths to NFC', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb));
    // Written with an NFD name (as macOS tools do); reported under the NFC RelPath.
    await fsp.writeFile(nodePath.join(root, 'Cafe\u0301.md'), 'x');
    await waitFor(() => c.has('create', 'Caf\u00e9.md') || c.has('update', 'Caf\u00e9.md'));
    const paths = c.events().flatMap((e) => ('path' in e ? [e.path] : []));
    expect(paths).toContain('Caf\u00e9.md');
    expect(paths).not.toContain('Cafe\u0301.md');
  });

  it('maps git dir events to .git/… paths and ignores objects/', async () => {
    const root = nodePath.join(dir, 'repo');
    await fsp.mkdir(root);
    git(root, 'init', '-q', '-b', 'main');
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: true }, c.cb));
    await fsp.writeFile(nodePath.join(root, 'a.md'), 'a');
    git(root, 'add', 'a.md');
    git(root, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
    await waitFor(() => c.has('create', '.git/refs/heads/main') || c.has('update', '.git/refs/heads/main'));
    await waitFor(() => c.events().some((e) => 'path' in e && e.path === '.git/index'));
    const paths = c.events().flatMap((e) => ('path' in e ? [e.path] : []));
    expect(paths).toContain('a.md');
    expect(paths.some((p) => p.startsWith('.git/objects'))).toBe(false);
    expect(paths.some((p) => p.startsWith('.git/logs'))).toBe(false);
  });

  it('without gitDir it reports no .git events', async () => {
    const root = nodePath.join(dir, 'repo');
    await fsp.mkdir(root);
    git(root, 'init', '-q', '-b', 'main');
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb));
    await fsp.writeFile(nodePath.join(root, 'a.md'), 'a');
    git(root, 'add', 'a.md');
    await waitFor(() => c.has('create', 'a.md') || c.has('update', 'a.md'));
    await new Promise((r) => setTimeout(r, 200));
    expect(c.events().some((e) => 'path' in e && e.path.startsWith('.git'))).toBe(false);
  });

  it('resolves linked worktrees: per-worktree dir and common dir', async () => {
    const main = nodePath.join(dir, 'main');
    await fsp.mkdir(main);
    git(main, 'init', '-q', '-b', 'main');
    await fsp.writeFile(nodePath.join(main, 'a.md'), 'a');
    git(main, 'add', 'a.md');
    git(main, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
    const wt = nodePath.join(dir, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'side', wt);
    const dirs = await resolveGitDirs(wt);
    expect(dirs).toHaveLength(2);
    const common = await fsp.realpath(nodePath.join(main, '.git'));
    expect(dirs[1]!.dir.toLowerCase()).toBe(common.toLowerCase());
    expect(dirs[0]!.dir.toLowerCase()).toBe(nodePath.join(common, 'worktrees', 'wt').toLowerCase());
    expect(dirs[1]!.ignore).toContain('worktrees/wt');
    const c = collector();
    handles.push(await createNodeWatcher(wt, base).watch({ ignore: [], gitDir: true }, c.cb));
    git(wt, 'branch', 'feature');
    await waitFor(() => c.has('create', '.git/refs/heads/feature'));
    git(wt, 'checkout', '-q', 'feature');
    await waitFor(() => c.events().some((e) => 'path' in e && e.path === '.git/HEAD'));
    expect(await resolveGitDirs(nodePath.join(dir, 'nothing-here'))).toEqual([]);
  });

  it('watch() resolves only once the OS watch is armed (regression: Windows arms it asynchronously)', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    for (let i = 0; i < 8; i++) {
      const c = collector();
      const h = await createNodeWatcher(root, { ...base, batchMs: 5 }).watch({ ignore: [], gitDir: false }, c.cb);
      await fsp.writeFile(nodePath.join(root, `n${i}.md`), String(i));
      await waitFor(() => c.has('create', `n${i}.md`) || c.has('update', `n${i}.md`), 3000);
      await h.close();
      expect(c.events().some((e) => 'path' in e && e.path.includes('.gitedit-watch-'))).toBe(false);
    }
    expect((await fsp.readdir(root)).filter((n) => n.startsWith('.gitedit-watch-'))).toEqual([]);
  });

  it('dispose stops delivery', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const c = collector();
    const h = await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb);
    await fsp.writeFile(nodePath.join(root, 'one.md'), '1');
    await waitFor(() => c.has('create', 'one.md') || c.has('update', 'one.md'));
    h.dispose();
    await h.close();
    const n = c.events().length;
    await fsp.writeFile(nodePath.join(root, 'two.md'), '2');
    await new Promise((r) => setTimeout(r, 300));
    expect(c.events().length).toBe(n);
  });

  it('a real burst arrives in a few batches with every path', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, { ...base, batchMs: 50 }).watch({ ignore: [], gitDir: false }, c.cb));
    await Promise.all(Array.from({ length: 200 }, (_, i) => fsp.writeFile(nodePath.join(root, `f${i}.md`), String(i))));
    await waitFor(() => new Set(c.events().flatMap((e) => ('path' in e ? [e.path] : []))).size >= 200 || c.has('overflow'), 10_000);
    expect(c.batches.length).toBeLessThan(50);
  });

  it('reports a deleted and a renamed folder', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(nodePath.join(root, 'old', 'sub'), { recursive: true });
    await fsp.mkdir(nodePath.join(root, 'gone'));
    await fsp.writeFile(nodePath.join(root, 'old', 'sub', 'a.md'), 'a');
    await fsp.writeFile(nodePath.join(root, 'gone', 'b.md'), 'b');
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb));
    await fsp.rename(nodePath.join(root, 'old'), nodePath.join(root, 'new'));
    await fsp.rm(nodePath.join(root, 'gone'), { recursive: true });
    await waitFor(() => c.has('delete', 'old') && c.has('create', 'new') && c.has('delete', 'gone'));
    expect(c.has('overflow')).toBe(false);
  });

  it('reports what is in a folder moved in, and later changes in the folders inside it (inotify watched none)', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    // Written outside, then moved in: to the watcher this is a folder that holds files and folders the moment it
    // appears, as when an AI tool or a copy writes a new section faster than the watcher arms each new folder.
    const staging = nodePath.join(dir, 'staging', 'docs');
    await fsp.mkdir(nodePath.join(staging, 'guide', 'images'), { recursive: true });
    await fsp.writeFile(nodePath.join(staging, 'README.md'), '# Docs');
    await fsp.writeFile(nodePath.join(staging, 'guide', 'README.md'), '# Guide');
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb));
    await fsp.rename(staging, nodePath.join(root, 'docs'));
    const reported = (p: string) => c.has('create', p) || c.has('update', p);
    // Regression: only `docs` was reported, so the new pages never reached the tree, search or links.
    await waitFor(() => reported('docs/README.md') && reported('docs/guide/README.md'), 3000);
    // Regression: `docs/guide` and `docs/guide/images` were never watched, so nothing in them was reported later.
    await fsp.writeFile(nodePath.join(root, 'docs', 'guide', 'images', 'logo.svg'), '<svg/>');
    await fsp.writeFile(nodePath.join(root, 'docs', 'guide', 'README.md'), '# Guide, changed');
    await waitFor(() => reported('docs/guide/images/logo.svg') && c.has('update', 'docs/guide/README.md'), 3000);
    expect(c.has('overflow')).toBe(false);
  });

  it('keeps reporting a folder that is deleted and created again at once (review: inotify merged it into one update)', async () => {
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const staging = nodePath.join(dir, 'staging', 'api');
    await fsp.mkdir(nodePath.join(staging, 'v1'), { recursive: true });
    const c = collector();
    handles.push(await createNodeWatcher(root, base).watch({ ignore: [], gitDir: false }, c.cb));
    await fsp.rename(staging, nodePath.join(root, 'api'));
    await waitFor(() => c.has('create', 'api/v1'), 3000);
    // Long enough for a Linux cover on `api` to take over from the tree subscription. Only inotify watches new folders
    // with covers (`scanNewFolders: 'cover'`); elsewhere there is nothing to wait for (#188).
    if (process.platform === 'linux') await new Promise((r) => setTimeout(r, 1200));
    await fsp.rm(nodePath.join(root, 'api'), { recursive: true });
    await fsp.mkdir(nodePath.join(root, 'api', 'v2'), { recursive: true });
    await fsp.writeFile(nodePath.join(root, 'api', 'README.md'), '# API');
    const reported = (p: string) => c.has('create', p) || c.has('update', p);
    await waitFor(() => reported('api/README.md'), 3000);
    await fsp.writeFile(nodePath.join(root, 'api', 'v2', 'later.md'), 'later');
    await waitFor(() => reported('api/v2/later.md'), 3000);
    expect(c.has('overflow')).toBe(false);
  });
});

describe('createNodeWatcher (fake backend)', () => {
  it('reports overflow when the backend drops events and when a batch is too large', async () => {
    // A fake backend: the OS buffer overflow surfaces as an error in the callback (ERROR_NOTIFY_ENUM_DIR, FSEvents).
    let deliver: ((err: Error | null, events: { path: string; type: 'create' | 'update' | 'delete' }[]) => unknown) | null = null;
    const backend: WatchBackend = {
      subscribe: async (_dir, fn) => {
        deliver = fn;
        return { unsubscribe: async () => {} };
      },
    };
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const real = await fsp.realpath(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, maxBatchPaths: 3 }).watch({ ignore: [], gitDir: false }, c.cb));
    deliver!(new Error('Buffer overflow. Some events may have been lost.'), []);
    await waitFor(() => c.has('overflow'));
    expect(c.batches[0]).toEqual([{ type: 'overflow' }]);
    deliver!(null, [
      { path: nodePath.join(real, 'a.md'), type: 'create' },
      { path: nodePath.join(real, 'a.md'), type: 'update' },
      { path: nodePath.join(real, 'a.md'), type: 'update' },
      { path: nodePath.join(real, 'b.md'), type: 'delete' },
      { path: nodePath.join(real, '.git', 'index'), type: 'update' },
    ]);
    await waitFor(() => c.batches.length === 2);
    // Repeated identical events collapse; .git is never part of the working-tree stream.
    expect(c.batches[1]).toEqual([
      { type: 'create', path: 'a.md' },
      { type: 'update', path: 'a.md' },
      { type: 'delete', path: 'b.md' },
    ]);
    deliver!(
      null,
      ['1', '2', '3', '4'].map((n) => ({ path: nodePath.join(real, `${n}.md`), type: 'create' as const })),
    );
    await waitFor(() => c.batches.length === 3);
    expect(c.batches[2]).toEqual([{ type: 'overflow' }]);
  });

  it('a new folder (inotify): reports what was written into it and watches the folders in it with a cover subscription', async () => {
    type Fn = Parameters<WatchBackend['subscribe']>[1];
    const subs: { dir: string; fn: Fn; ignore: string[]; closed: boolean }[] = [];
    const backend: WatchBackend = {
      subscribe: async (d, fn, opts) => {
        const sub = { dir: d, fn, ignore: opts?.ignore ?? [], closed: false };
        subs.push(sub);
        return { unsubscribe: async () => void (sub.closed = true) };
      },
    };
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(root);
    const real = await fsp.realpath(root);
    const at = (...p: string[]) => nodePath.join(real, ...p);
    const c = collector();
    const ignore = ['**/node_modules/**', 'drafts/**', 'docs/private'];
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore, gitDir: false }, c.cb));
    const tree = subs[0]!;
    const paths = () => c.events().flatMap((e) => ('path' in e ? [`${e.type} ${e.path}`] : []));

    // A folder without folders in it: its files are reported, no extra subscription (its own watch is armed).
    await fsp.mkdir(at('notes'));
    await fsp.writeFile(at('notes', 'a.md'), 'a');
    await fsp.writeFile(at('notes', '.~gitedit-1234.tmp'), 'temp');
    tree.fn(null, [{ path: at('notes'), type: 'create' }]);
    await waitFor(() => c.has('create', 'notes/a.md'));
    expect(subs).toHaveLength(1);

    // What inotify reports for `mkdir -p docs/guide/images` plus files written at once: only `docs`.
    await fsp.mkdir(at('docs', 'guide', 'images'), { recursive: true });
    await fsp.mkdir(at('docs', 'node_modules', 'pkg'), { recursive: true });
    await fsp.mkdir(at('docs', 'private'));
    await fsp.writeFile(at('docs', 'README.md'), '# Docs');
    await fsp.writeFile(at('docs', 'guide', 'README.md'), '# Guide');
    await fsp.writeFile(at('docs', 'node_modules', 'pkg', 'index.js'), 'x');
    await fsp.writeFile(at('docs', 'private', 'secret.md'), 'x');
    tree.fn(null, [{ path: at('docs'), type: 'create' }]);
    await waitFor(() => c.has('create', 'docs/guide/README.md'));
    expect(
      paths()
        .filter((p) => p.startsWith('create docs'))
        .sort(),
    ).toEqual(['create docs', 'create docs/README.md', 'create docs/guide', 'create docs/guide/README.md', 'create docs/guide/images']);
    // The cover watches all of `docs`, with the ignore entries that also hold below it.
    expect(subs).toHaveLength(2);
    const cover = subs[1]!;
    expect(cover.dir).toBe(at('docs'));
    expect(cover.ignore).toEqual(['**/node_modules/**', 'private', '**/.~gitedit-*.tmp']);

    // The cover reports what happens in `docs`; for a while the tree's own report of it is taken too (both collapse).
    cover.fn(null, [{ path: at('docs', 'guide', 'images', 'logo.svg'), type: 'create' }]);
    tree.fn(null, [{ path: at('docs', 'README.md'), type: 'update' }]);
    await waitFor(() => c.has('create', 'docs/guide/images/logo.svg') && c.has('update', 'docs/README.md'));
    // Once the cover took over, the tree's events below `docs` are dropped: no change arrives twice.
    const later = performance.now() + 2000;
    const now = vi.spyOn(performance, 'now').mockReturnValue(later);
    try {
      const before = c.events().length;
      tree.fn(null, [
        { path: at('docs', 'guide', 'README.md'), type: 'update' },
        { path: at('top.md'), type: 'create' },
      ]);
      cover.fn(null, [{ path: at('docs', 'guide', 'README.md'), type: 'update' }]);
      // Ignored below the cover although its native ignore does not hold `drafts/**` (relative to the root).
      cover.fn(null, [{ path: at('docs', 'node_modules', 'pkg', 'b.js'), type: 'create' }]);
      await waitFor(() => c.has('create', 'top.md'));
      await new Promise((r) => setTimeout(r, 30));
      expect(c.events().slice(before)).toEqual([
        { type: 'create', path: 'top.md' },
        { type: 'update', path: 'docs/guide/README.md' },
      ]);

      // Renamed away: the cover ends, and what it still reports under the old name is dropped.
      tree.fn(null, [
        { path: at('docs'), type: 'delete' },
        { path: at('manual'), type: 'create' },
      ]);
      await waitFor(() => cover.closed);
      cover.fn(null, [{ path: at('docs', 'guide', 'README.md'), type: 'delete' }]);
      await new Promise((r) => setTimeout(r, 30));
      expect(c.has('delete', 'docs/guide/README.md')).toBe(false);
      expect(c.has('delete', 'docs')).toBe(true);
    } finally {
      now.mockRestore();
    }
    expect(c.has('overflow')).toBe(false);
  });

  it('a new folder (recursive OS watch): reports what is in it, without a cover', async () => {
    const subscribed: string[] = [];
    let treeFn: Parameters<WatchBackend['subscribe']>[1] | null = null;
    const backend: WatchBackend = {
      subscribe: async (d, fn) => {
        subscribed.push(d);
        treeFn ??= fn;
        return { unsubscribe: async () => {} };
      },
    };
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(nodePath.join(root, 'docs', 'guide', 'drafts'), { recursive: true });
    await fsp.writeFile(nodePath.join(root, 'docs', 'guide', 'README.md'), '# Guide');
    await fsp.writeFile(nodePath.join(root, 'docs', 'guide', 'drafts', 'x.md'), 'x');
    const real = await fsp.realpath(root);
    const c = collector();
    const watcher = createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'list' });
    handles.push(await watcher.watch({ ignore: ['docs/guide/drafts'], gitDir: false }, c.cb));
    // A folder moved in arrives as one event (Windows, macOS).
    treeFn!(null, [{ path: nodePath.join(real, 'docs'), type: 'create' }]);
    await waitFor(() => c.has('create', 'docs/guide/README.md'));
    await new Promise((r) => setTimeout(r, 30));
    expect(c.events()).toEqual([
      { type: 'create', path: 'docs' },
      { type: 'create', path: 'docs/guide' },
      { type: 'create', path: 'docs/guide/README.md' },
    ]);
    expect(subscribed).toEqual([real]);
  });

  /** A fake backend that keeps every subscription, for the cover tests. */
  function coverBackend() {
    type Fn = Parameters<WatchBackend['subscribe']>[1];
    const subs: { dir: string; fn: Fn; closed: boolean }[] = [];
    const backend: WatchBackend = {
      subscribe: async (d, fn) => {
        const sub = { dir: d, fn, closed: false };
        subs.push(sub);
        return { unsubscribe: async () => void (sub.closed = true) };
      },
    };
    return { backend, subs, open: (d: string) => subs.filter((x) => x.dir === d && !x.closed) };
  }

  it('a new folder (inotify): a folder deleted and created again (one update) gets a new cover', async () => {
    const { backend, subs, open } = coverBackend();
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(nodePath.join(root, 'api', 'v1'), { recursive: true });
    const real = await fsp.realpath(root);
    const at = (...p: string[]) => nodePath.join(real, ...p);
    const c = collector();
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore: [], gitDir: false }, c.cb));
    const tree = subs[0]!;
    tree.fn(null, [{ path: at('api'), type: 'create' }]);
    await waitFor(() => c.has('create', 'api/v1'));
    const first = open(at('api'))[0]!;
    // Deleted and created again within one debounce window: `@parcel/watcher` reports an update of the folder.
    await fsp.rm(at('api'), { recursive: true });
    await fsp.mkdir(at('api', 'v2'), { recursive: true });
    await fsp.writeFile(at('api', 'README.md'), '# API');
    tree.fn(null, [{ path: at('api'), type: 'update' }]);
    await waitFor(() => c.has('create', 'api/README.md') && c.has('create', 'api/v2'));
    expect(first.closed).toBe(true);
    expect(open(at('api'))).toHaveLength(1);
    // The old cover's own delete ends nothing new and reports nothing (the tree reports the folder itself).
    first.fn(null, [
      { path: at('api'), type: 'delete' },
      { path: at('api', 'v1'), type: 'delete' },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.has('delete', 'api')).toBe(false);
    expect(c.has('delete', 'api/v1')).toBe(false);
    expect(open(at('api'))).toHaveLength(1);
  });

  it('a new folder (inotify): a cover whose own folder is deleted ends, also when only the cover saw it', async () => {
    const { backend, subs, open } = coverBackend();
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(nodePath.join(root, 'api', 'v1'), { recursive: true });
    const real = await fsp.realpath(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore: [], gitDir: false }, c.cb));
    subs[0]!.fn(null, [{ path: nodePath.join(real, 'api'), type: 'create' }]);
    await waitFor(() => c.has('create', 'api/v1'));
    const cover = open(nodePath.join(real, 'api'))[0]!;
    cover.fn(null, [{ path: nodePath.join(real, 'api'), type: 'delete' }]);
    await waitFor(() => cover.closed);
    // The tree reports the folder itself, the cover does not.
    expect(c.has('delete', 'api')).toBe(false);
  });

  it('a new folder: a link to a folder is not listed or covered', async () => {
    const { backend, subs } = coverBackend();
    const root = nodePath.join(dir, 'ws');
    const outside = nodePath.join(dir, 'outside');
    await fsp.mkdir(nodePath.join(outside, 'sub'), { recursive: true });
    await fsp.writeFile(nodePath.join(outside, 'a.md'), 'a');
    await fsp.mkdir(root);
    await linkDir(outside, nodePath.join(root, 'link'));
    const real = await fsp.realpath(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore: [], gitDir: false }, c.cb));
    subs[0]!.fn(null, [{ path: nodePath.join(real, 'link'), type: 'create' }]);
    await waitFor(() => c.has('create', 'link'));
    await new Promise((r) => setTimeout(r, 50));
    expect(c.events()).toEqual([{ type: 'create', path: 'link' }]);
    expect(subs).toHaveLength(1);
  });

  it('a new folder (inotify): past the cover limit the tree is subscribed again and rescanned', async () => {
    const { backend, subs, open } = coverBackend();
    const root = nodePath.join(dir, 'ws');
    for (let i = 0; i < 33; i++) await fsp.mkdir(nodePath.join(root, `s${i}`, 'sub'), { recursive: true });
    const real = await fsp.realpath(root);
    const c = collector();
    handles.push(await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore: [], gitDir: false }, c.cb));
    const tree = subs[0]!;
    for (let i = 0; i < 32; i++) tree.fn(null, [{ path: nodePath.join(real, `s${i}`), type: 'create' }]);
    await waitFor(() => c.has('create', 's31/sub'));
    expect(subs).toHaveLength(33);
    tree.fn(null, [{ path: nodePath.join(real, 's32'), type: 'create' }]);
    await waitFor(() => c.has('overflow') && open(real).length === 1 && open(real)[0] !== tree);
    expect(tree.closed).toBe(true);
    // Every cover ended; the new tree subscription watches all folders.
    expect(subs.filter((x) => !x.closed).map((x) => x.dir)).toEqual([real]);
  });

  it('a new folder (inotify): a cover ends with the watch', async () => {
    const closed: string[] = [];
    let treeFn: Parameters<WatchBackend['subscribe']>[1] | null = null;
    const backend: WatchBackend = {
      subscribe: async (d, fn) => {
        treeFn ??= fn;
        return { unsubscribe: async () => void closed.push(d) };
      },
    };
    const root = nodePath.join(dir, 'ws');
    await fsp.mkdir(nodePath.join(root, 'a', 'b'), { recursive: true });
    const real = await fsp.realpath(root);
    const c = collector();
    const h = await createNodeWatcher(root, { backend, batchMs: 5, scanNewFolders: 'cover' }).watch({ ignore: [], gitDir: false }, c.cb);
    treeFn!(null, [{ path: nodePath.join(real, 'a'), type: 'create' }]);
    await waitFor(() => c.has('create', 'a/b'));
    await h.close();
    expect(closed.sort()).toEqual([real, nodePath.join(real, 'a')].sort());
  });

  it('names the OS backend, so @parcel/watcher never probes for Watchman (a console window on Windows)', async () => {
    const seen: (string | undefined)[] = [];
    const backend: WatchBackend = {
      subscribe: async (_dir, _fn, opts) => {
        seen.push(opts?.backend);
        return { unsubscribe: async () => {} };
      },
    };
    const root = nodePath.join(dir, 'ws-backend');
    await fsp.mkdir(root);
    handles.push(await createNodeWatcher(root, { backend }).watch({ ignore: [], gitDir: false }, collector().cb));
    const expected = { win32: 'windows', darwin: 'fs-events', linux: 'inotify' }[process.platform as string];
    expect(seen).toEqual([expected]);
  });
});

describe('ignoreMatcher (fs.watch backend)', () => {
  it('matches a path by a glob on it or on one of its folders, and plain paths with everything below them', () => {
    const m = ignoreMatcher(['**/node_modules/**', 'drafts/**', '**/.~gitedit-*.tmp', '.git', 'worktrees/wt', 'objects/']);
    const ignored = ['node_modules', 'node_modules/x/y.js', 'a/node_modules/b.js', 'drafts', 'drafts/x.md', 'docs/.~gitedit-1.tmp', '.~gitedit-2.tmp'];
    ignored.push('.git', '.git/index', 'worktrees/wt', 'worktrees/wt/HEAD', 'objects', 'objects/ab/cd');
    const kept = ['docs/guide.md', 'node_modules2/x', 'draftsy.md', '.github/x.yml', 'worktrees/wt2/HEAD', 'worktrees', 'objectsx'];
    expect(ignored.filter((p) => !m(p))).toEqual([]);
    expect(kept.filter((p) => m(p))).toEqual([]);
    expect(ignoreMatcher([])('a.md')).toBe(false);
  });
});
