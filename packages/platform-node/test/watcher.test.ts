import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { WatchEvent } from '@gitedit/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { enc, tempDir, waitFor } from './helpers';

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
  ...(process.platform === 'darwin' ? [['fs.watch', { backend: createFsWatchBackend(), readyProbe: true }] as [string, NodeWatcherOptions]] : []),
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
