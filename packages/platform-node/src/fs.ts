import type { Dirent, Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import {
  GitEditError,
  isGitEditError,
  throwIfAborted,
  type Bytes,
  type DirEntry,
  type FileKind,
  type FileStat,
  type FileSystem,
  type FsCaps,
  type ReadOptions,
  type RelPath,
  type WalkOptions,
  type WriteOptions,
} from '@gitedit/platform';
import { atomicTempName, atomicWriteFile, isAtomicTempName, sleep, withWindowsRetry } from './atomic';
import { defaultFsCaps, probeFsCaps, probeLocalVolume } from './caps';
import { errnoCode, fsError, lockedError, TRANSIENT_WINDOWS_CODES } from './errors';
import { checkRelPath, hasNonAscii, hostKey, isInsideHost, isWindows, joinHost, longPath, stripLongPrefix } from './paths';
import { resolveGitDirs } from './watcher';

export interface NodeFileSystemOptions {
  /** Absolute workspace root; every RelPath resolves inside it (symlinks resolved and checked, `OUTSIDE_WORKSPACE`). */
  readonly root: string;
  /**
   * Probe case sensitivity, Unicode normalization, symlinks and the exec bit on open (creates and removes temp files
   * in `probeDir`), and whether the root is on a local volume (`probeLocalVolume`). Default `false`: the capabilities
   * are then guessed from the OS (`defaultFsCaps`), and the volume is not known to be local.
   */
  readonly probe?: boolean;
  /** Folder to probe in. Default: the git dir (`<root>/.git`, or a linked worktree's git dir), else the root. */
  readonly probeDir?: string;
  /**
   * Moves a file or folder to the OS trash (`remove(p, { toTrash: true })`). The host utilityProcess has no
   * `shell.trashItem`, so the desktop host passes a port that asks the main process. Without it `caps.trash` is
   * `false` and `toTrash` fails with `UNSUPPORTED`.
   */
  readonly trash?: (absPath: string) => Promise<void>;
  /**
   * Test only: the desktop host's slow-disk hook for end-to-end tests (`GITEDIT_TEST_FS_DELAY_MS`, never in packaged
   * builds). Every write takes this many milliseconds longer: `writeFile` waits where the temp file's `fsync` is, so
   * the file changes only at the end, as on a busy disk; `rename`, `remove` and `mkdir` wait before they start.
   */
  readonly writeDelayMs?: number;
}

/** The Node `FileSystem` plus host-path helpers for the desktop host. */
export interface NodeFileSystem extends FileSystem {
  /** The resolved workspace root as given. */
  readonly root: string;
  /** The root's real path (symlinks, `8.3` short names and case resolved); containment is checked against it. */
  readonly realRoot: string;
  /** Absolute host path of a RelPath ("Reveal in file manager", drag and drop). Validates the path only. */
  absolutePath(p: RelPath): string;
}

/** Parallel reads/stats per batch call (enough to hide latency, few enough to stay clear of `EMFILE`). */
const IO_CONCURRENCY = 16;
const DIR_CACHE_TTL_MS = 1000;
const DIR_CACHE_MAX = 4096;

/**
 * `fs/promises` implementation of the PAL `FileSystem` (IMPLEMENTATION 2.6, desktop column; NFR-05, NFR-10):
 *
 * - Byte-exact: no decoding, no newline conversion.
 * - Writes are atomic: temp file in the same folder, `fsync`, rename over the target (Windows sharing violations are
 *   retried for about a second, then fail as retryable `IO_ERROR`). `ifMtime` compares integer ms (`null` = the
 *   file must not exist) before the write and again right before the rename, so a change another program makes
 *   during a slow `fsync` fails the write with `CONFLICT` instead of being replaced (slow-disk audit, D-36).
 *   `mkdirp` creates missing folders. Writing through a symlink inside the workspace replaces the link's target and
 *   keeps the link; the old file's mode is kept on POSIX.
 * - Containment: every path is a canonical RelPath; `..`, absolute paths and symlinks that resolve outside the root
 *   fail with `OUTSIDE_WORKSPACE`.
 * - Long Windows paths get the `\\?\` prefix. NFD-named entries on disk are found under their NFC RelPath.
 * - `stat` describes the entry itself (`kind: 'symlink'` for links) but reports a link's target size and mtime when
 *   the target is inside the workspace (what `readFile`/`writeFile` see).
 * - `rename` creates missing parent folders of the target; case-only renames go through a temporary name.
 */
export async function createNodeFileSystem(options: NodeFileSystemOptions): Promise<NodeFileSystem> {
  const root = nodePath.resolve(options.root);
  let st: Stats;
  try {
    st = await fsp.stat(longPath(root));
  } catch (e) {
    throw new GitEditError('NOT_FOUND', 'The workspace folder does not exist.', { details: { errno: errnoCode(e) ?? 'unknown' }, cause: e });
  }
  if (!st.isDirectory()) throw new GitEditError('INVALID_ARGUMENT', 'The workspace path is not a folder.');
  const realRoot = stripLongPrefix(await fsp.realpath(longPath(root)));
  const trash = options.trash ? { trash: true } : {};
  let caps: FsCaps = defaultFsCaps(trash);
  if (options.probe) {
    // Probe in the git dir (also for linked worktrees), so the working tree never sees the probe files.
    const dir = options.probeDir ?? (await resolveGitDirs(root).catch(() => []))[0]?.dir ?? root;
    const [probed, localVolume] = await Promise.all([probeFsCaps(dir, trash), probeLocalVolume(realRoot)]);
    caps = localVolume === undefined ? probed : { ...probed, localVolume };
  }
  return new NodeFs(root, realRoot, caps, options.trash, options.writeDelayMs ?? 0);
}

class NodeFs implements NodeFileSystem {
  readonly caps: FsCaps;
  readonly root: string;
  readonly realRoot: string;
  readonly #trash: ((absPath: string) => Promise<void>) | undefined;
  /** Host-path comparisons ignore case unless the volume is known to be case-sensitive. */
  readonly #ci: boolean;
  /** {@link NodeFileSystemOptions.writeDelayMs} (tests only). */
  readonly #writeDelayMs: number;
  #dirCache = new Map<string, { real: string; at: number }>();

  constructor(root: string, realRoot: string, caps: FsCaps, trash: ((absPath: string) => Promise<void>) | undefined, writeDelayMs: number) {
    this.root = root;
    this.realRoot = realRoot;
    this.caps = caps;
    this.#trash = trash;
    this.#ci = caps.caseSensitive !== true;
    this.#writeDelayMs = writeDelayMs;
  }

  /** The slow-disk hook's wait ({@link NodeFileSystemOptions.writeDelayMs}); nothing when it is off. */
  async #slowDisk(): Promise<void> {
    if (this.#writeDelayMs > 0) await sleep(this.#writeDelayMs);
  }

  absolutePath(p: RelPath): string {
    return joinHost(this.root, checkRelPath(p));
  }

  // --- reading ----------------------------------------------------------------------------------------------------

  async stat(p: RelPath): Promise<FileStat | null> {
    const rel = checkRelPath(p);
    const host = await this.#resolve(rel, false);
    return this.#statHost(rel, host);
  }

  async statMany(ps: readonly RelPath[]): Promise<(FileStat | null)[]> {
    return mapLimit(ps, IO_CONCURRENCY, (p) => this.stat(p));
  }

  async readFile(p: RelPath, o: ReadOptions = {}): Promise<Bytes> {
    const rel = checkRelPath(p);
    throwIfAborted(o.signal);
    const host = await this.#resolve(rel, true);
    try {
      return ownedBytes(await fsp.readFile(longPath(host), o.signal ? { signal: o.signal } : {}));
    } catch (e) {
      if (o.signal?.aborted) throwIfAborted(o.signal);
      throw fsError(e, rel, 'read');
    }
  }

  async readMany(ps: readonly RelPath[], o: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Map<RelPath, Bytes>> {
    throwIfAborted(o.signal);
    const max = o.maxBytes;
    const read = await mapLimit(ps, IO_CONCURRENCY, async (p): Promise<Bytes | null> => {
      throwIfAborted(o.signal);
      try {
        const rel = checkRelPath(p);
        const host = await this.#resolve(rel, true);
        if (max === undefined) return ownedBytes(await fsp.readFile(longPath(host)));
        return await readHead(longPath(host), max);
      } catch (e) {
        if (isGitEditError(e, 'CANCELLED')) throw e;
        return null; // missing, a folder, unreadable or outside: omitted (the caller treats it as unreadable)
      }
    });
    throwIfAborted(o.signal);
    const out = new Map<RelPath, Bytes>();
    ps.forEach((p, i) => {
      const b = read[i];
      if (b) out.set(p, b);
    });
    return out;
  }

  async readDir(p: RelPath): Promise<DirEntry[]> {
    const rel = checkRelPath(p);
    const host = await this.#resolve(rel, true);
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(longPath(host), { withFileTypes: true });
    } catch (e) {
      if (errnoCode(e) === 'ENOTDIR') throw new GitEditError('INVALID_ARGUMENT', `"${rel}" is not a folder.`, { details: { path: rel }, cause: e });
      throw fsError(e, rel, 'list');
    }
    return entries
      .filter((e) => !isAtomicTempName(e.name))
      .map((e) => ({ name: e.name.normalize('NFC'), kind: direntKind(e) }))
      .sort((a, b) => compareCodeUnits(a.name, b.name));
  }

  async *walk(p: RelPath, o: WalkOptions = {}): AsyncIterable<RelPath> {
    const start = checkRelPath(p);
    throwIfAborted(o.signal);
    const startHost = await this.#resolve(start, true);
    const isContainedFileLink = (host: string) => this.#isContainedFileLink(host);
    const visit = async function* (dirRel: RelPath, dirHost: string): AsyncGenerator<RelPath> {
      throwIfAborted(o.signal);
      let entries: Dirent[];
      try {
        entries = await fsp.readdir(longPath(dirHost), { withFileTypes: true });
      } catch (e) {
        if (dirRel !== start) return; // unreadable subfolders are skipped
        if (errnoCode(e) === 'ENOTDIR') throw new GitEditError('INVALID_ARGUMENT', `"${dirRel}" is not a folder.`, { details: { path: dirRel }, cause: e });
        throw fsError(e, dirRel, 'list');
      }
      const named = entries.filter((e) => !isAtomicTempName(e.name)).map((e) => ({ e, name: e.name.normalize('NFC') }));
      named.sort((a, b) => compareCodeUnits(a.name, b.name));
      for (const { e, name } of named) {
        const childRel = dirRel === '' ? name : `${dirRel}/${name}`;
        const childHost = nodePath.join(dirHost, e.name);
        const kind = direntKind(e);
        if (o.ignore?.(childRel, kind)) continue;
        if (kind === 'dir') {
          if (o.includeDirs) yield childRel;
          yield* visit(childRel, childHost);
        } else if (kind === 'file') yield childRel;
        else if (kind === 'symlink' && (await isContainedFileLink(childHost))) yield childRel; // never descend into links
      }
    };
    yield* visit(start, startHost);
  }

  async trueCase(p: RelPath): Promise<RelPath | null> {
    const rel = checkRelPath(p);
    if (rel === '') return '';
    await this.#resolve(rel, false); // containment of the parent chain
    let host = this.realRoot;
    const out: string[] = [];
    for (const seg of rel.split('/')) {
      let names: string[];
      try {
        names = await fsp.readdir(longPath(host));
      } catch {
        return null;
      }
      const exact = names.find((n) => n.normalize('NFC') === seg);
      const lower = seg.toLowerCase();
      const found = exact ?? (this.caps.caseSensitive === true ? undefined : names.find((n) => n.normalize('NFC').toLowerCase() === lower));
      if (found === undefined) return null;
      out.push(found.normalize('NFC'));
      host = nodePath.join(host, found);
    }
    return out.join('/');
  }

  // --- writing ----------------------------------------------------------------------------------------------------

  async writeFile(p: RelPath, d: Bytes, o: WriteOptions = {}): Promise<FileStat> {
    const rel = checkRelPath(p);
    if (rel === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot write to the workspace folder itself.');
    throwIfAborted(o.signal);
    const target = await this.#resolve(rel, true);
    const st = await lstatOrNull(target, rel, 'write');
    if (st?.isDirectory()) throw new GitEditError('INVALID_ARGUMENT', `Could not write "${rel}": it is a folder.`, { details: { path: rel } });
    if (o.ifMtime !== undefined) {
      if (o.ifMtime === null && st) throw new GitEditError('CONFLICT', `"${rel}" already exists.`, { details: { path: rel, reason: 'exists' } });
      if (o.ifMtime !== null && (!st || Math.floor(st.mtimeMs) !== o.ifMtime)) {
        throw new GitEditError('CONFLICT', `"${rel}" changed on disk.`, {
          details: { path: rel, reason: st ? 'mtime' : 'missing', expected: o.ifMtime, actual: st ? Math.floor(st.mtimeMs) : null },
        });
      }
    }
    if (isWindows && st && st.isFile() && (st.mode & 0o200) === 0)
      throw new GitEditError('PERMISSION_DENIED', `Could not write "${rel}": the file is read-only.`, { details: { path: rel } });
    // An existing file has its folder: no folder calls on the path an editor writes every 0.5-2 s (D-36).
    const dir = nodePath.dirname(target);
    if (!st && o.mkdirp) {
      try {
        await fsp.mkdir(longPath(dir), { recursive: true });
      } catch (e) {
        throw fsError(e, rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '', 'create');
      }
    } else if (!st && !(await lstatOrNull(dir, rel, 'write'))?.isDirectory()) {
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      throw new GitEditError('NOT_FOUND', `Could not write "${rel}": the folder "${parent}" does not exist.`, { details: { path: rel, parent } });
    }
    // The `fsync` can take seconds on a busy disk: a checked write looks at the target again right before the rename,
    // so another program's write that landed meanwhile is not replaced (it fails as CONFLICT; the editor takes that
    // version and merges). The window left is the rename call itself.
    const beforeRename = async () => {
      await this.#slowDisk();
      if (o.ifMtime !== undefined && !sameFile(st, await lstatOrNull(target, rel, 'write'))) {
        throw new GitEditError('CONFLICT', `"${rel}" changed on disk while it was being written.`, { details: { path: rel, reason: 'changed-while-writing' } });
      }
    };
    try {
      await atomicWriteFile(target, d, { ...(st && !isWindows ? { mode: st.mode & 0o7777 } : {}), ...(o.signal ? { signal: o.signal } : {}), beforeRename });
    } catch (e) {
      if (isGitEditError(e)) throw e;
      if (o.signal?.aborted) throwIfAborted(o.signal);
      const code = errnoCode(e);
      if (isWindows && code !== undefined && TRANSIENT_WINDOWS_CODES.has(code)) throw lockedError(e, rel, 'save');
      throw fsError(e, rel, 'write');
    }
    const ns = await fsp.lstat(longPath(target));
    return toStat(rel, ns);
  }

  async mkdir(p: RelPath, o: { recursive?: boolean } = {}): Promise<void> {
    const rel = checkRelPath(p);
    if (rel === '') {
      if (o.recursive) return;
      throw new GitEditError('ALREADY_EXISTS', 'The workspace folder already exists.');
    }
    await this.#slowDisk();
    const host = await this.#resolve(rel, false);
    try {
      await fsp.mkdir(longPath(host), { recursive: o.recursive === true });
    } catch (e) {
      throw fsError(e, rel, 'create');
    }
  }

  async rename(from: RelPath, to: RelPath, o: { overwrite?: boolean } = {}): Promise<void> {
    const src = checkRelPath(from);
    const dst = checkRelPath(to);
    if (src === '' || dst === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot move the workspace folder itself.');
    if (src === dst) {
      if (!(await this.stat(src))) throw new GitEditError('NOT_FOUND', `Could not move "${src}": it does not exist.`, { details: { path: src } });
      return;
    }
    if (dst.startsWith(`${src}/`)) throw new GitEditError('INVALID_ARGUMENT', `Cannot move "${src}" into itself.`, { details: { from: src, to: dst } });
    await this.#slowDisk();
    const srcHost = await this.#resolve(src, false);
    const srcStat = await lstatOrNull(srcHost, src, 'move');
    if (!srcStat) throw new GitEditError('NOT_FOUND', `Could not move "${src}": it does not exist.`, { details: { path: src } });
    const sameEntry = this.#sameKey(src, dst);
    const dstHost = sameEntry ? nodePath.join(nodePath.dirname(srcHost), nodePath.basename(joinHost(this.root, dst))) : await this.#resolve(dst, false);
    this.#dirCache.clear();
    try {
      if (sameEntry) {
        // Case-only (or NFC/NFD-only) rename on a case-insensitive volume: go through a temporary name.
        const tmp = nodePath.join(nodePath.dirname(srcHost), atomicTempName());
        await withWindowsRetry(() => fsp.rename(longPath(srcHost), longPath(tmp)));
        try {
          await withWindowsRetry(() => fsp.rename(longPath(tmp), longPath(dstHost)));
        } catch (e) {
          await fsp.rename(longPath(tmp), longPath(srcHost)).catch(() => {});
          throw e;
        }
        return;
      }
      const dstStat = await lstatOrNull(dstHost, dst, 'move');
      if (dstStat) {
        if (!o.overwrite)
          throw new GitEditError('ALREADY_EXISTS', `Could not move "${src}" to "${dst}": "${dst}" already exists.`, { details: { from: src, to: dst } });
        if (dstStat.isDirectory() !== srcStat.isDirectory()) {
          throw new GitEditError('INVALID_ARGUMENT', `Could not move "${src}" to "${dst}": a file and a folder cannot replace each other.`, {
            details: { from: src, to: dst },
          });
        }
        if (dstStat.isDirectory()) await fsp.rmdir(longPath(dstHost)); // only an empty folder can be replaced
      }
      await fsp.mkdir(longPath(nodePath.dirname(dstHost)), { recursive: true });
      await withWindowsRetry(() => fsp.rename(longPath(srcHost), longPath(dstHost)));
    } catch (e) {
      if (isGitEditError(e)) throw e;
      const code = errnoCode(e);
      if (code === 'ENOTEMPTY' || code === 'EEXIST')
        throw new GitEditError('ALREADY_EXISTS', `Could not move "${src}" to "${dst}": "${dst}" is a folder that is not empty.`, {
          details: { from: src, to: dst },
          cause: e,
        });
      if (isWindows && code !== undefined && TRANSIENT_WINDOWS_CODES.has(code)) throw lockedError(e, src, 'move');
      throw fsError(e, src, 'move');
    } finally {
      this.#dirCache.clear();
    }
  }

  async remove(p: RelPath, o: { recursive?: boolean; toTrash?: boolean } = {}): Promise<void> {
    const rel = checkRelPath(p);
    if (rel === '') throw new GitEditError('INVALID_ARGUMENT', 'Cannot delete the workspace folder itself.');
    await this.#slowDisk();
    const host = await this.#resolve(rel, false);
    const st = await lstatOrNull(host, rel, 'delete');
    if (!st) throw new GitEditError('NOT_FOUND', `Could not delete "${rel}": it does not exist.`, { details: { path: rel } });
    this.#dirCache.clear();
    if (o.toTrash) {
      if (!this.#trash) throw new GitEditError('UNSUPPORTED', 'Moving files to the trash is not available here.', { details: { path: rel } });
      try {
        await this.#trash(stripLongPrefix(host));
      } catch (e) {
        if (isGitEditError(e)) throw e;
        throw new GitEditError('IO_ERROR', `Could not move "${rel}" to the trash.`, { details: { path: rel }, cause: e });
      }
      return;
    }
    try {
      if (st.isDirectory()) {
        if (o.recursive) await fsp.rm(longPath(host), { recursive: true, force: false, maxRetries: isWindows ? 5 : 0, retryDelay: 100 });
        else await withWindowsRetry(() => fsp.rmdir(longPath(host)));
      } else {
        await withWindowsRetry(() => fsp.unlink(longPath(host)));
      }
    } catch (e) {
      const code = errnoCode(e);
      if (code === 'ENOTEMPTY' || code === 'EEXIST')
        throw new GitEditError('INVALID_ARGUMENT', `Could not delete "${rel}": the folder is not empty.`, { details: { path: rel }, cause: e });
      if (isWindows && code !== undefined && TRANSIENT_WINDOWS_CODES.has(code)) throw lockedError(e, rel, 'delete');
      throw fsError(e, rel, 'delete');
    } finally {
      this.#dirCache.clear();
    }
  }

  // --- resolution and containment ------------------------------------------------------------------------------

  /**
   * The host path to operate on for `rel`, after checking that it stays inside the root. `follow` resolves the final
   * segment too (content reads and writes); otherwise only the parent chain is resolved (stat, rename, delete act on
   * the entry itself, including symlinks).
   */
  async #resolve(rel: RelPath, follow: boolean): Promise<string> {
    if (rel === '') return this.realRoot;
    const abs = joinHost(this.root, rel);
    if (follow) {
      try {
        const real = stripLongPrefix(await fsp.realpath(longPath(abs)));
        this.#contain(real, rel);
        return real;
      } catch (e) {
        if (isGitEditError(e)) throw e;
        const code = errnoCode(e);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw fsError(e, rel, 'open');
        // Missing (or a dangling link): resolve the parent; an atomic write then replaces the entry, never a target.
      }
    }
    const parent = await this.#realDir(nodePath.dirname(abs), rel);
    const name = nodePath.basename(abs);
    let host = nodePath.join(parent.path, name);
    if (!parent.exists) return host;
    if (hasNonAscii(name) && !(await fsp.lstat(longPath(host)).catch(() => null))) {
      // The entry may exist under another Unicode normalization (NFD name on disk, NFC RelPath).
      const alt = await findNormalizationVariant(parent.path, name);
      if (alt !== null) host = nodePath.join(parent.path, alt);
    }
    if (!follow) return host;
    // `abs` did not resolve, but its folder may have been found under another spelling (an NFD name): an entry there
    // that is a link must stay inside too (NFR-07). Still missing or dangling: the entry itself, as above.
    const real = await this.#realOrNull(host, rel);
    if (real === null) return host;
    this.#contain(real, rel);
    return real;
  }

  /**
   * Real path of a folder, or of its nearest existing ancestor plus the missing segments. The nearest ancestor that
   * resolves is looked up by the path as given (cached for a second); the segments below it are then resolved one by one
   * from there, each by its own name or else by its other Unicode normalization (an NFD name on disk, NFR-10), and each
   * must stay inside: a folder found under another spelling (directly or through the cache, whose keys are NFC) is not
   * the folder the path names, so a link below it is checked like any other (NFR-07).
   */
  async #realDir(absDir: string, rel: RelPath): Promise<{ path: string; exists: boolean }> {
    const missing: string[] = [];
    let cur = absDir;
    const rootKey = hostKey(this.root, this.#ci);
    let real: string;
    for (;;) {
      const key = hostKey(cur, this.#ci);
      const cached = this.#dirCache.get(key);
      if (cached && Date.now() - cached.at < DIR_CACHE_TTL_MS) {
        real = cached.real;
        break;
      }
      try {
        real = stripLongPrefix(await fsp.realpath(longPath(cur)));
        this.#cacheDir(key, real);
        break;
      } catch (e) {
        const code = errnoCode(e);
        if ((code !== 'ENOENT' && code !== 'ENOTDIR') || key === rootKey) throw fsError(e, key === rootKey ? '' : rel, 'open');
        const up = nodePath.dirname(cur);
        if (up === cur) throw fsError(e, rel, 'open');
        missing.push(nodePath.basename(cur));
        cur = up;
      }
    }
    this.#contain(real, rel);
    for (let i = missing.length - 1; i >= 0; i--) {
      const name = missing[i]!;
      cur = nodePath.join(cur, name);
      let next = await this.#realOrNull(nodePath.join(real, name), rel);
      if (next === null && hasNonAscii(name)) {
        const alt = await findNormalizationVariant(real, name);
        if (alt !== null) next = await this.#realOrNull(nodePath.join(real, alt), rel);
      }
      if (next === null) return { path: nodePath.join(real, ...missing.slice(0, i + 1).toReversed()), exists: false };
      this.#contain(next, rel);
      this.#cacheDir(hostKey(cur, this.#ci), next);
      real = next;
    }
    return { path: real, exists: true };
  }

  #cacheDir(key: string, real: string): void {
    if (this.#dirCache.size >= DIR_CACHE_MAX) this.#dirCache.clear();
    this.#dirCache.set(key, { real, at: Date.now() });
  }

  /** The real path of `host`; `null` when it is missing or a dangling link. */
  async #realOrNull(host: string, rel: RelPath): Promise<string | null> {
    try {
      return stripLongPrefix(await fsp.realpath(longPath(host)));
    } catch (e) {
      const code = errnoCode(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw fsError(e, rel, 'open');
    }
  }

  async #statHost(rel: RelPath, host: string): Promise<FileStat | null> {
    const l = await lstatOrNull(host, rel, 'read');
    if (!l) return null;
    if (l.isSymbolicLink()) {
      try {
        const real = stripLongPrefix(await fsp.realpath(longPath(host)));
        if (this.#inside(real)) {
          const s = await fsp.stat(longPath(real));
          return { path: rel, kind: 'symlink', size: s.size, mtimeMs: Math.floor(s.mtimeMs), ino: s.ino };
        }
      } catch {
        // dangling: describe the link itself
      }
    }
    return toStat(rel, l);
  }

  async #isContainedFileLink(host: string): Promise<boolean> {
    try {
      const real = stripLongPrefix(await fsp.realpath(longPath(host)));
      return this.#inside(real) && (await fsp.stat(longPath(real))).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Inside the root and not inside a git directory below it: a symbolic link or junction in the working tree must not
   * reach `.git` (hooks, config), which only git may change.
   */
  #inside(real: string): boolean {
    return isInsideHost(real, this.realRoot, this.#ci) && !this.#inGitDir(real);
  }

  #inGitDir(real: string): boolean {
    return nodePath
      .relative(this.realRoot, real)
      .split(nodePath.sep)
      .some((s) => /^\.git$/i.test(s));
  }

  /** Throws unless `real` (what `rel` resolves to) is {@link #inside}. */
  #contain(real: string, rel: RelPath): void {
    if (this.#inGitDir(real) && isInsideHost(real, this.realRoot, this.#ci))
      throw new GitEditError('OUTSIDE_WORKSPACE', `"${rel}" leads into the git directory, which only git may change.`, { details: { path: rel } });
    if (!this.#inside(real)) throw this.#outside(rel);
  }

  #outside(rel: RelPath): GitEditError {
    return new GitEditError('OUTSIDE_WORKSPACE', `"${rel}" points outside the workspace folder (symbolic link).`, { details: { path: rel } });
  }

  /** `true` when two RelPaths name the same entry on this volume (case-only or normalization-only difference). */
  #sameKey(a: RelPath, b: RelPath): boolean {
    if (this.caps.caseSensitive === true) return false;
    return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
  }
}

// --- helpers -----------------------------------------------------------------------------------------------------

function direntKind(e: Dirent): FileKind {
  if (e.isFile()) return 'file';
  if (e.isDirectory()) return 'dir';
  if (e.isSymbolicLink()) return 'symlink';
  return 'other';
}

function toStat(rel: RelPath, s: Stats): FileStat {
  const kind: FileKind = s.isFile() ? 'file' : s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'other';
  return { path: rel, kind, size: kind === 'dir' ? 0 : s.size, mtimeMs: Math.floor(s.mtimeMs), ino: s.ino };
}

/** Whether two `lstat`s show the same file content: both missing, or the same inode, size and modification time. */
function sameFile(a: Stats | null, b: Stats | null): boolean {
  if (!a || !b) return a === b;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function lstatOrNull(host: string, rel: RelPath, action: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(longPath(host));
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw fsError(e, rel, action);
  }
}

/** An entry of `dir` whose name equals `name` after NFC normalization (NFD names written by macOS tools). */
async function findNormalizationVariant(dir: string, name: string): Promise<string | null> {
  const want = name.normalize('NFC');
  try {
    for (const n of await fsp.readdir(longPath(dir))) if (n !== name && n.normalize('NFC') === want) return n;
  } catch {
    // missing parent
  }
  return null;
}

/** Reads at most `max` bytes from the start of a file. */
async function readHead(host: string, max: number): Promise<Bytes> {
  const h = await fsp.open(host, 'r');
  try {
    const size = (await h.stat()).size;
    const len = Math.max(0, Math.min(size, max));
    const buf = new Uint8Array(new ArrayBuffer(len));
    let off = 0;
    while (off < len) {
      const { bytesRead } = await h.read(buf, off, len - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return off === len ? buf : buf.slice(0, off);
  } finally {
    await h.close();
  }
}

/**
 * A Uint8Array that owns its ArrayBuffer, so the RPC layer can transfer it. Node may hand out views into a shared
 * pool for small reads; those are copied.
 */
function ownedBytes(b: Uint8Array): Bytes {
  if (b.byteOffset === 0 && b.buffer.byteLength === b.byteLength && b.buffer instanceof ArrayBuffer) return new Uint8Array(b.buffer, 0, b.byteLength);
  return new Uint8Array(b);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
