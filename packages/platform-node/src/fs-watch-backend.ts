import { watch as fsWatch, type FSWatcher } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import picomatch from 'picomatch';
import type { WatchBackend } from './watcher';

type BackendEvent = { path: string; type: 'create' | 'update' | 'delete'; isDir?: boolean };

/**
 * A {@link WatchBackend} over Node's recursive `fs.watch`, used on Windows instead of `@parcel/watcher` (D-49).
 *
 * `@parcel/watcher`'s Windows backend frees a subscription in `unsubscribe()` while a `ReadDirectoryChangesW` completion
 * can still be pending, and the completion then writes to freed memory: the process dies with an access violation
 * (0xC0000005) when a watch ends while files change (parcel-bundler/watcher#262, unfixed in 2.6.0). For GitEdit that is
 * the host process whenever a repository closes, the window reloads or a worktree watch ends during a build or a sync.
 * libuv, which `fs.watch` uses, cancels the pending read and keeps its buffer until the cancellation completes.
 *
 * It reports what `@parcel/watcher` reports, as far as the subscriber needs it:
 * - `change` is an `update` (a folder's own `change` is dropped: it only says that its entries changed); `rename` is a
 *   `create` when the path exists afterwards, else a `delete` (git's lock-file renames, atomic writes and deletes all arrive as
 *   `rename`). The check runs per event, in order. A deleted or renamed folder is one event for the folder, not one
 *   per entry below it; the workspace rescans on any structure change.
 * - A report without a file name (the OS buffer overflowed: `ERROR_NOTIFY_ENUM_DIR`) and a watcher error (the folder
 *   was deleted) are reported as an error, which the watcher turns into `overflow` (the consumer rescans).
 * - `ignore` takes the same entries: a glob (picomatch, relative to `dir`) matching the path or one of its folders, or a
 *   plain relative path, which ignores that file or folder and everything below it.
 */
export function createFsWatchBackend(): WatchBackend {
  return {
    async subscribe(dir, fn, opts) {
      const ignored = ignoreMatcher(opts?.ignore ?? []);
      let closed = false;
      let queue = Promise.resolve();
      const deliver = (err: Error | null, events: BackendEvent[]) => {
        if (!closed) fn(err, events);
      };
      const watcher: FSWatcher = fsWatch(dir, { recursive: true, persistent: false }, (eventType, filename) => {
        if (closed) return;
        if (filename === null || filename === undefined) {
          deliver(new Error('The watch buffer overflowed; some events may have been lost.'), []);
          return;
        }
        const rel = String(filename).split(nodePath.sep).join('/');
        if (rel === '' || ignored(rel)) return;
        const path = nodePath.join(dir, String(filename));
        // Chained, so the events keep their order although each waits for its own lstat.
        queue = queue.then(async () => {
          if (closed) return;
          const st = await fsp.lstat(path).catch(() => null);
          // A folder's own "change" only says that its entries changed, and those arrive as events of their own.
          if (eventType === 'change' && st?.isDirectory()) return;
          deliver(null, [{ path, type: eventType === 'change' ? 'update' : st ? 'create' : 'delete', ...(st ? { isDir: st.isDirectory() } : {}) }]);
        });
      });
      watcher.on('error', (e) => deliver(e instanceof Error ? e : new Error(String(e)), []));
      return {
        async unsubscribe() {
          closed = true;
          watcher.close();
          await queue.catch(() => {});
        },
      };
    },
  };
}

/** An `ignore` entry with `/` separators, without a leading `./` or trailing slashes (no regex: entries are input). */
export function normalizeIgnoreEntry(entry: string): string {
  let p = entry.split('\\').join('/');
  if (p.startsWith('./')) p = p.slice(2);
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end--;
  return p.slice(0, end);
}

/** Whether a path relative to the watched folder (with `/`) is ignored by one of `ignore` (see {@link createFsWatchBackend}). */
export function ignoreMatcher(ignore: readonly string[]): (rel: string) => boolean {
  const globs: ((p: string) => boolean)[] = [];
  const plain: string[] = [];
  for (const entry of ignore) {
    const p = normalizeIgnoreEntry(entry);
    if (picomatch.scan(p).isGlob) globs.push(picomatch(p, { dot: true }));
    else if (p !== '') plain.push(p);
  }
  return (rel) => {
    if (plain.some((p) => rel === p || rel.startsWith(`${p}/`))) return true;
    if (globs.length === 0) return false;
    // The path or one of its folders: `drafts/**` ignores `drafts/a/b.md`, `**/node_modules/**` everything below one.
    for (let at = rel; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) if (globs.some((g) => g(at))) return true;
    return false;
  };
}
