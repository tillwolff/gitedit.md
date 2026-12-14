import {
  ATOMIC_TEMP_PREFIX,
  ATOMIC_TEMP_SUFFIX,
  GitEditError,
  isAtomicTempName,
  isGitEditError,
  throwIfAborted,
  toRelPath,
  type Bytes,
  type DirEntry,
  type FileKind,
  type FileStat,
  type FileSystem,
  type FsCaps,
  type RelPath,
  type WalkOptions,
  type WriteOptions,
} from '@gitedit/platform';

/**
 * The PAL {@link FileSystem} over the browser's Origin Private File System (web plan: "Files"; IMPLEMENTATION 2.6).
 * A repository's working tree is a folder in OPFS; this file system is opened on that folder and never leaves it
 * (every path is a canonical RelPath, OPFS has no links, so nothing can escape).
 *
 * - Byte-exact, like every PAL file system.
 * - Writes go through `createWritable()`, which writes a swap file and replaces the file only on `close()`: a write
 *   that fails or is cancelled leaves the old bytes (the atomic write of the PAL contract). A new file is written under
 *   a temp name and moved in place, so it never shows up empty. `ifMtime` is checked before the write and again right
 *   before the commit. Changes run one at a time.
 * - Errors and edge cases as `platform-node`'s, so the app sees the same codes on the web and the desktop.
 * - OPFS is case-sensitive and does not normalize names; there is no trash (deleted files stay in git history) and no
 *   watcher (the repo worker reports its own writes, other tabs follow through `BroadcastChannel`).
 * - Folder renames copy and delete (OPFS can move files, not folders, in every browser); a file replaced by a rename
 *   is moved aside first and put back when the move fails.
 *
 * Runs in a window or a worker; the repo worker owns it so that only one place writes a repository.
 */

// --- the part of the OPFS API this uses (structural, so tests can run on an in-memory stand-in) ----------------------

export interface OpfsWritable {
  write(data: Bytes): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface OpfsFileData {
  readonly size: number;
  readonly lastModified: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface OpfsFileHandle {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<OpfsFileData>;
  createWritable(o?: { keepExistingData?: boolean }): Promise<OpfsWritable>;
  /** Chromium 110+, Firefox 111+, Safari 26+: renames or moves the file in place. */
  move?(dir: OpfsDirectoryHandle, name: string): Promise<void>;
}

export interface OpfsDirectoryHandle {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, OpfsFileHandle | OpfsDirectoryHandle]>;
}

/** What the file system reports about itself. */
export const OPFS_CAPS: FsCaps = {
  caseSensitive: true,
  unicodeNormalizing: false,
  symlinks: false,
  execBit: false,
  dirRename: 'copy-delete',
  watch: 'internal',
  trash: false,
  localVolume: true,
};

/** The OPFS root of this origin (`navigator.storage.getDirectory()`); `UNSUPPORTED` where the browser has none. */
export async function opfsRoot(storage: { getDirectory?: () => Promise<unknown> } | undefined = globalThis.navigator?.storage): Promise<OpfsDirectoryHandle> {
  if (!storage?.getDirectory) throw new GitEditError('UNSUPPORTED', 'This browser cannot store files for web pages (no Origin Private File System).');
  return (await storage.getDirectory()) as OpfsDirectoryHandle;
}

const domName = (e: unknown): string => (typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '');

const STORAGE_CHECK = new TextEncoder().encode('GitEdit.md checks that this browser keeps the files it saves.\n');

/**
 * Whether the browser keeps what this site saves in `dir` (F58): writes a small file, reads it back and removes it.
 * Some browsers give a page OPFS but keep nothing (writes succeed and the file stays empty; Playwright's WebKit on
 * Windows, possibly private windows), which would otherwise fail a download halfway with a storage error. Throws
 * `UNSUPPORTED` (`details.reason: 'no-storage'`) when the file does not come back the same, or the browser refuses with
 * `SecurityError` or `UnknownError`; other errors (a full quota) as {@link toFsError} maps them.
 */
export async function checkOpfsKeepsFiles(dir: OpfsDirectoryHandle): Promise<void> {
  const name = `.gitedit-storage-check-${[...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const noStorage = (cause?: unknown) =>
    new GitEditError(
      'UNSUPPORTED',
      'This browser does not keep the files GitEdit.md saves for this site, so it cannot download a repository. A private window can do this: open GitEdit.md in a normal window or another browser.',
      {
        details: { reason: 'no-storage', ...(cause === undefined ? {} : { cause: domName(cause) || String(cause) }) },
        ...(cause === undefined ? {} : { cause }),
      },
    );
  let kept: boolean;
  try {
    const handle = await dir.getFileHandle(name, { create: true });
    const w = await handle.createWritable({ keepExistingData: false });
    try {
      await w.write(STORAGE_CHECK);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
    const back = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    kept = back.length === STORAGE_CHECK.length && back.every((b, i) => b === STORAGE_CHECK[i]);
  } catch (e) {
    const kind = domName(e);
    throw kind === 'SecurityError' || kind === 'UnknownError' ? noStorage(e) : toFsError(e, '.gitedit-storage-check', 'write');
  } finally {
    await dir.removeEntry(name).catch(() => {});
  }
  if (!kept) throw noStorage();
}

/** The folder `path` below `root` (`a/b`), created when `create` is set. `NOT_FOUND` when missing. */
export async function opfsDirectory(root: OpfsDirectoryHandle, path: string, o: { create?: boolean } = {}): Promise<OpfsDirectoryHandle> {
  let dir = root;
  for (const seg of path.split('/').filter((s) => s !== '')) dir = await call(() => dir.getDirectoryHandle(seg, { create: o.create === true }), path, 'open');
  return dir;
}

/** Maps an OPFS `DOMException` to the PAL's error codes (`NOT_FOUND`, `LOCKED`, `IO_ERROR`, ...). */
export function toFsError(e: unknown, path: string, what: string): GitEditError {
  if (isGitEditError(e)) return e;
  const name = domName(e);
  const details = { path, cause: name || String(e) };
  switch (name) {
    case 'NotFoundError':
    case 'TypeMismatchError':
      return new GitEditError('NOT_FOUND', `Could not ${what} "${path}": it does not exist.`, { details, cause: e });
    case 'NoModificationAllowedError':
      return new GitEditError('LOCKED', `Could not ${what} "${path}": another tab or worker is writing it.`, { details, cause: e, retryable: true });
    case 'QuotaExceededError':
      return new GitEditError('IO_ERROR', `Could not ${what} "${path}": the browser's storage for this site is full.`, {
        details: { ...details, reason: 'quota' },
        cause: e,
      });
    case 'InvalidModificationError':
      return new GitEditError('CONFLICT', `Could not ${what} "${path}": the folder is not empty.`, { details: { ...details, reason: 'not-empty' }, cause: e });
    case 'TypeError':
      return new GitEditError('INVALID_PATH', `"${path}" is not a name the browser's storage accepts.`, { details, cause: e });
    case 'NotAllowedError':
    case 'SecurityError':
      // A folder of the user's computer (the local folder mode) whose permission was taken back, or a system folder.
      return new GitEditError('PERMISSION_DENIED', `Could not ${what} "${path}": the browser may not use this folder now.`, { details, cause: e });
    case 'AbortError':
      return new GitEditError('CANCELLED', `Cancelled: ${what} "${path}".`, { details, cause: e });
    default:
      return new GitEditError('IO_ERROR', `Could not ${what} "${path}".`, { details, cause: e, retryable: true });
  }
}

async function call<T>(f: () => Promise<T>, path: string, what: string): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw toFsError(e, path, what);
  }
}

/** `p` must already be a canonical RelPath (the PAL contract); anything else is `INVALID_PATH`. */
function check(p: RelPath): RelPath {
  if (typeof p !== 'string' || toRelPath(p) !== p)
    throw new GitEditError('INVALID_PATH', `"${String(p)}" is not a repository-relative path.`, { details: { path: p } });
  return p;
}

const parentOf = (p: RelPath): RelPath => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const nameOf = (p: RelPath): string => p.slice(p.lastIndexOf('/') + 1);
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** A temp name of our own atomic writes (hidden from listings, like the desktop's). */
function tempName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `${ATOMIC_TEMP_PREFIX}${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}${ATOMIC_TEMP_SUFFIX}`;
}

type Entry = { readonly kind: 'file'; readonly handle: OpfsFileHandle } | { readonly kind: 'dir'; readonly handle: OpfsDirectoryHandle };

/**
 * The file system over `root`. `caps`: what it reports, when `root` is not an OPFS folder but a folder of the computer
 * the user picked (`LOCAL_FOLDER_CAPS`, the local folder mode: the same handle type and calls).
 */
export function createOpfsFileSystem(root: OpfsDirectoryHandle, o: { readonly caps?: FsCaps } = {}): FileSystem {
  /**
   * Changes run one at a time, so that two writes of one path in this worker cannot both pass their checks (only one
   * tab writes a repository: the writer lock). Reads do not wait.
   */
  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = tail.then(f, f);
    tail = run.catch(() => {});
    return run;
  }

  async function dirOf(p: RelPath, create = false): Promise<OpfsDirectoryHandle | null> {
    let dir = root;
    for (const seg of p.split('/').filter((s) => s !== '')) {
      try {
        dir = await dir.getDirectoryHandle(seg, { create });
      } catch (e) {
        const name = domName(e);
        if (name === 'NotFoundError' || name === 'TypeMismatchError') return null;
        throw toFsError(e, p, 'open');
      }
    }
    return dir;
  }

  async function entryOf(p: RelPath): Promise<Entry | null> {
    if (p === '') return { kind: 'dir', handle: root };
    const parent = await dirOf(parentOf(p));
    if (!parent) return null;
    const name = nameOf(p);
    for (const kind of ['file', 'dir'] as const) {
      try {
        return kind === 'file' ? { kind, handle: await parent.getFileHandle(name) } : { kind, handle: await parent.getDirectoryHandle(name) };
      } catch (e) {
        const n = domName(e);
        if (n !== 'NotFoundError' && n !== 'TypeMismatchError') throw toFsError(e, p, 'read');
      }
    }
    return null;
  }

  async function statOf(p: RelPath): Promise<FileStat | null> {
    const entry = await entryOf(p);
    if (!entry) return null;
    // OPFS keeps no times for folders.
    if (entry.kind === 'dir') return { path: p, kind: 'dir', size: 0, mtimeMs: 0 };
    const file = await call(() => entry.handle.getFile(), p, 'read');
    return { path: p, kind: 'file', size: file.size, mtimeMs: Math.floor(file.lastModified) };
  }

  async function fileOf(p: RelPath, what: string): Promise<OpfsFileHandle> {
    const entry = await entryOf(p);
    if (!entry) throw new GitEditError('NOT_FOUND', `Could not ${what} "${p}": it does not exist.`, { details: { path: p } });
    if (entry.kind !== 'file') throw new GitEditError('INVALID_ARGUMENT', `Could not ${what} "${p}": it is a folder.`, { details: { path: p } });
    return entry.handle;
  }

  const bytesOf = async (handle: OpfsFileHandle, p: RelPath, what: string): Promise<Uint8Array> =>
    new Uint8Array(await call(async () => (await handle.getFile()).arrayBuffer(), p, what));

  const checkMtime = (p: RelPath, st: FileStat | null, ifMtime: number | null | undefined, reason?: string) => {
    if (ifMtime === undefined) return;
    if (ifMtime === null && st) throw new GitEditError('CONFLICT', `"${p}" already exists.`, { details: { path: p, reason: reason ?? 'exists' } });
    if (ifMtime !== null && (!st || st.mtimeMs !== ifMtime)) {
      throw new GitEditError('CONFLICT', `"${p}" changed on disk.`, {
        details: { path: p, reason: reason ?? (st ? 'mtime' : 'missing'), expected: ifMtime, actual: st?.mtimeMs ?? null },
      });
    }
  };

  async function listDir(dir: OpfsDirectoryHandle, p: RelPath): Promise<DirEntry[]> {
    const out: DirEntry[] = [];
    await call(
      async () => {
        for await (const [name, handle] of dir.entries()) {
          if (isAtomicTempName(name)) continue;
          out.push({ name, kind: (handle.kind === 'directory' ? 'dir' : 'file') as FileKind });
        }
      },
      p,
      'list',
    );
    return out.sort((a, b) => byName(a.name, b.name));
  }

  async function copyDir(from: OpfsDirectoryHandle, to: OpfsDirectoryHandle, p: RelPath): Promise<void> {
    for (const e of await listDir(from, p)) {
      const child = `${p}/${e.name}`;
      if (e.kind === 'dir') {
        const src = await call(() => from.getDirectoryHandle(e.name), child, 'move');
        const dst = await call(() => to.getDirectoryHandle(e.name, { create: true }), child, 'move');
        await copyDir(src, dst, child);
      } else {
        const src = await call(() => from.getFileHandle(e.name), child, 'move');
        const bytes = await bytesOf(src, child, 'move');
        await writeHandle(await call(() => to.getFileHandle(e.name, { create: true }), child, 'move'), bytes, child);
      }
    }
  }

  async function writeHandle(handle: OpfsFileHandle, d: Bytes, p: RelPath, beforeCommit?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    const w = await call(() => handle.createWritable({ keepExistingData: false }), p, 'write');
    try {
      await w.write(d);
      throwIfAborted(signal);
      await beforeCommit?.();
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw toFsError(e, p, 'write');
    }
  }

  /**
   * A new file: its bytes go into a temp file next to it that `move()` then puts in place, so the file never shows up
   * empty or half written (OPFS creates a file the moment its handle is asked for). Browsers without `move()` write it
   * in place and remove it again when the write fails.
   */
  async function writeNew(parent: OpfsDirectoryHandle, p: RelPath, d: Bytes, o: WriteOptions): Promise<void> {
    const tmpName = tempName();
    const tmp = await call(() => parent.getFileHandle(tmpName, { create: true }), p, 'write');
    if (!tmp.move) {
      await parent.removeEntry(tmpName).catch(() => {});
      const handle = await call(() => parent.getFileHandle(nameOf(p), { create: true }), p, 'write');
      try {
        await writeHandle(handle, d, p, undefined, o.signal);
      } catch (e) {
        await parent.removeEntry(nameOf(p)).catch(() => {});
        throw e;
      }
      return;
    }
    try {
      await writeHandle(tmp, d, p, undefined, o.signal);
      // Another tab may have created it meanwhile.
      const now = await statOf(p);
      if (now?.kind === 'dir') throw new GitEditError('INVALID_ARGUMENT', `Could not write "${p}": it is a folder.`, { details: { path: p } });
      checkMtime(p, now, o.ifMtime, 'changed-while-writing');
      await call(() => tmp.move!(parent, nameOf(p)), p, 'write');
    } catch (e) {
      await parent.removeEntry(tmpName).catch(() => {});
      throw e;
    }
  }

  /** Replaces the file `to` (in `toParent`) with `src`, putting `to` back when the move fails. */
  async function moveOver(src: OpfsFileHandle, dst: OpfsFileHandle, toParent: OpfsDirectoryHandle, from: RelPath, to: RelPath): Promise<void> {
    const aside = tempName();
    await call(() => dst.move!(toParent, aside), to, 'replace');
    try {
      await call(() => src.move!(toParent, nameOf(to)), from, 'move');
    } catch (e) {
      await dst.move!(toParent, nameOf(to)).catch(() => {});
      throw e;
    }
    await toParent.removeEntry(aside).catch(() => {});
  }

  const fs: FileSystem = {
    caps: o.caps ?? OPFS_CAPS,

    stat: async (p) => statOf(check(p)),
    statMany: async (ps) => Promise.all(ps.map(async (p) => statOf(check(p)))),

    async readFile(p, o) {
      check(p);
      throwIfAborted(o?.signal);
      return bytesOf(await fileOf(p, 'read'), p, 'read');
    },

    async readMany(ps, o) {
      const out = new Map<RelPath, Bytes>();
      for (const p of ps) {
        throwIfAborted(o?.signal);
        check(p);
        try {
          const entry = await entryOf(p);
          if (entry?.kind !== 'file') continue;
          const file = await call(() => entry.handle.getFile(), p, 'read');
          const data = o?.maxBytes !== undefined && file.size > o.maxBytes ? file.slice(0, o.maxBytes) : file;
          out.set(p, new Uint8Array(await call(() => data.arrayBuffer(), p, 'read')));
        } catch (e) {
          if (isGitEditError(e, 'CANCELLED')) throw e;
          // Missing, a folder or unreadable: left out, as on the desktop (the caller treats it as unreadable).
        }
      }
      return out;
    },

    async writeFile(p, d, o: WriteOptions = {}) {
      check(p);
      if (p === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot write the workspace folder itself.');
      throwIfAborted(o.signal);
      return exclusive(async () => {
        const before = await statOf(p);
        if (before?.kind === 'dir') throw new GitEditError('INVALID_ARGUMENT', `Could not write "${p}": it is a folder.`, { details: { path: p } });
        checkMtime(p, before, o.ifMtime);
        const parent = await dirOf(parentOf(p), o.mkdirp === true);
        if (!parent) throw new GitEditError('NOT_FOUND', `Could not write "${p}": its folder does not exist.`, { details: { path: p } });
        if (before) {
          const handle = await call(() => parent.getFileHandle(nameOf(p)), p, 'write');
          // Another tab may have changed it meanwhile: check again right before the swap file replaces it.
          const beforeCommit = o.ifMtime === undefined ? undefined : async () => checkMtime(p, await statOf(p), o.ifMtime, 'changed-while-writing');
          await writeHandle(handle, d, p, beforeCommit, o.signal);
        } else await writeNew(parent, p, d, o);
        const after = await statOf(p);
        if (!after) throw new GitEditError('IO_ERROR', `"${p}" was not written.`, { details: { path: p }, retryable: true });
        return after;
      });
    },

    async readDir(p) {
      check(p);
      const entry = await entryOf(p);
      if (!entry) throw new GitEditError('NOT_FOUND', `Could not list "${p}": it does not exist.`, { details: { path: p } });
      if (entry.kind !== 'dir') throw new GitEditError('INVALID_ARGUMENT', `Could not list "${p}": it is a file.`, { details: { path: p } });
      return listDir(entry.handle, p);
    },

    async *walk(p, o: WalkOptions = {}) {
      check(p);
      throwIfAborted(o.signal);
      const start = await entryOf(p);
      if (!start) throw new GitEditError('NOT_FOUND', `Could not list "${p}": it does not exist.`, { details: { path: p } });
      if (start.kind === 'file') throw new GitEditError('INVALID_ARGUMENT', `"${p}" is not a folder.`, { details: { path: p } });
      async function* visit(dir: OpfsDirectoryHandle, at: RelPath): AsyncGenerator<RelPath> {
        let entries: DirEntry[];
        try {
          entries = await listDir(dir, at);
        } catch (e) {
          if (at === p) throw e;
          return; // a subfolder that went away or cannot be read is skipped, as on the desktop
        }
        for (const e of entries) {
          throwIfAborted(o.signal);
          const child = at === '' ? e.name : `${at}/${e.name}`;
          if (o.ignore?.(child, e.kind)) continue;
          if (e.kind === 'dir') {
            if (o.includeDirs) yield child;
            let sub: OpfsDirectoryHandle;
            try {
              sub = await dir.getDirectoryHandle(e.name);
            } catch {
              continue;
            }
            yield* visit(sub, child);
          } else yield child;
        }
      }
      yield* visit(start.handle, p);
    },

    async mkdir(p, o) {
      check(p);
      return exclusive(async () => {
        const existing = await entryOf(p);
        if (existing?.kind === 'file')
          throw new GitEditError('ALREADY_EXISTS', `Could not create the folder "${p}": a file has that name.`, { details: { path: p } });
        if (existing) {
          if (o?.recursive) return;
          throw new GitEditError('ALREADY_EXISTS', p === '' ? 'The workspace folder already exists.' : `The folder "${p}" already exists.`, {
            details: { path: p },
          });
        }
        if (!o?.recursive && !(await dirOf(parentOf(p))))
          throw new GitEditError('NOT_FOUND', `Could not create "${p}": its folder does not exist.`, { details: { path: p } });
        await dirOf(p, true);
      });
    },

    async rename(from, to, o = {}) {
      check(from);
      check(to);
      if (from === '' || to === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot move the workspace folder itself.');
      return exclusive(async () => {
        const src = await entryOf(from);
        if (!src) throw new GitEditError('NOT_FOUND', `Could not move "${from}": it does not exist.`, { details: { path: from } });
        if (from === to) return;
        if (to.startsWith(`${from}/`)) throw new GitEditError('INVALID_ARGUMENT', `Cannot move "${from}" into itself.`, { details: { from, to } });
        const dst = await entryOf(to);
        if (dst) {
          if (!o.overwrite) throw new GitEditError('ALREADY_EXISTS', `Could not move "${from}" to "${to}": "${to}" already exists.`, { details: { from, to } });
          if (dst.kind !== src.kind)
            throw new GitEditError('INVALID_ARGUMENT', `Could not move "${from}" to "${to}": a file and a folder cannot replace each other.`, {
              details: { from, to },
            });
          if (dst.kind === 'dir' && (await listDir(dst.handle, to)).length > 0)
            throw new GitEditError('ALREADY_EXISTS', `Could not move "${from}" to "${to}": "${to}" is a folder that is not empty.`, {
              details: { from, to },
            });
        }
        const toParent = await dirOf(parentOf(to), true);
        const fromParent = await dirOf(parentOf(from));
        if (!toParent || !fromParent) throw new GitEditError('NOT_FOUND', `Could not move "${from}".`, { details: { from, to } });
        if (src.kind === 'file') {
          if (src.handle.move) {
            if (dst?.kind === 'file') await moveOver(src.handle, dst.handle, toParent, from, to);
            else await call(() => src.handle.move!(toParent, nameOf(to)), from, 'move');
            return;
          }
          // Without move(): copy (an existing target is replaced atomically by its swap file), then delete.
          const bytes = await bytesOf(src.handle, from, 'move');
          await writeHandle(await call(() => toParent.getFileHandle(nameOf(to), { create: true }), to, 'move'), bytes, to);
          await call(() => fromParent.removeEntry(nameOf(from)), from, 'move');
          return;
        }
        // Folders: copy, then delete. A copy that fails part-way leaves the target as it was (empty or missing).
        const target = await call(() => toParent.getDirectoryHandle(nameOf(to), { create: true }), to, 'move');
        try {
          await copyDir(src.handle, target, from);
        } catch (e) {
          await toParent.removeEntry(nameOf(to), { recursive: true }).catch(() => {});
          if (dst) await toParent.getDirectoryHandle(nameOf(to), { create: true }).catch(() => {});
          throw e;
        }
        await call(() => fromParent.removeEntry(nameOf(from), { recursive: true }), from, 'move');
      });
    },

    async remove(p, o) {
      check(p);
      if (p === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot delete the workspace folder itself.');
      return exclusive(async () => {
        const parent = await dirOf(parentOf(p));
        if (!parent || !(await entryOf(p))) throw new GitEditError('NOT_FOUND', `Could not delete "${p}": it does not exist.`, { details: { path: p } });
        try {
          await parent.removeEntry(nameOf(p), { recursive: o?.recursive === true });
        } catch (e) {
          if (domName(e) === 'InvalidModificationError')
            throw new GitEditError('INVALID_ARGUMENT', `Could not delete "${p}": the folder is not empty.`, { details: { path: p }, cause: e });
          throw toFsError(e, p, 'delete');
        }
      });
    },

    async trueCase(p) {
      check(p);
      return (await entryOf(p)) ? p : null;
    },
  };
  return fs;
}
