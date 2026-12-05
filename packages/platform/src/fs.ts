import type { Bytes, RelPath } from './paths';
import type { Disposable } from './events';

/**
 * File system port (IMPLEMENTATION 2.6). All paths are {@link RelPath}s relative to the workspace root the
 * FileSystem was opened on; implementations must reject paths that escape it (`OUTSIDE_WORKSPACE`), including
 * via symlinks. The FS is byte-exact: no decoding, no newline conversion.
 *
 * Error codes: `NOT_FOUND`, `ALREADY_EXISTS`, `PERMISSION_DENIED`, `CONFLICT` (`ifMtime` mismatch),
 * `PATH_TOO_LONG`, `INVALID_PATH`, `OUTSIDE_WORKSPACE`, `IO_ERROR` (retryable, e.g. antivirus locks on Windows),
 * `CANCELLED`.
 */
export interface FsCaps {
  /** `'unknown'` until probed. Windows and default macOS volumes are case-insensitive. */
  readonly caseSensitive: boolean | 'unknown';
  /** macOS (APFS/HFS+) may normalize names to NFD. */
  readonly unicodeNormalizing: boolean;
  readonly symlinks: boolean;
  readonly execBit: boolean;
  readonly dirRename: 'atomic' | 'copy-delete';
  readonly watch: 'native' | 'observer' | 'poll' | 'internal';
  /** Longest supported full path, if limited (Windows without long-path support: 260). */
  readonly maxPath?: number;
  /** `remove(p, { toTrash: true })` moves to the OS trash. */
  readonly trash: boolean;
  /**
   * `true` only when the workspace root is known to be on a local volume, whose `stat` shows what the disk holds. NFS,
   * SMB/CIFS and FUSE clients cache attributes, so there a `stat` can miss another machine's write for seconds.
   * Absent or `false`: unknown or not local. The workspace trusts the stat of its own last write in place of reading
   * the file again only where this is `true` (D-36). How each OS is told: `probeLocalVolume` in
   * `@gitedit/platform-node` (Windows drive letters count as local, also when a user-mode file system serves them).
   */
  readonly localVolume?: boolean;
}

export type FileKind = 'file' | 'dir' | 'symlink' | 'other';

export interface FileStat {
  readonly path: RelPath;
  readonly kind: FileKind;
  readonly size: number;
  /** Modification time in ms since epoch (integer; used for `ifMtime` optimistic locking). */
  readonly mtimeMs: number;
  /** Inode/file id when available; helps detect atomic replacements by other tools. */
  readonly ino?: number;
}

export interface DirEntry {
  readonly name: string;
  readonly kind: FileKind;
}

export interface ReadOptions {
  signal?: AbortSignal;
}

export interface WriteOptions {
  /** Create missing parent folders. */
  mkdirp?: boolean;
  /**
   * Optimistic lock: fail with `CONFLICT` if the file's current `mtimeMs` differs. Use the value from the stat
   * taken when the content was read. `null` means "the file must not exist yet".
   */
  ifMtime?: number | null;
  signal?: AbortSignal;
}

export interface WalkOptions {
  /** Return `true` to skip a path (and, for folders, everything below it). */
  ignore?(p: RelPath, kind: FileKind): boolean;
  /** Also yield folders. Default `false`. */
  includeDirs?: boolean;
  signal?: AbortSignal;
}

/** Name prefix of the temp file of an atomic {@link FileSystem.writeFile}: `.~gitedit-<hex>.tmp`. */
export const ATOMIC_TEMP_PREFIX = '.~gitedit-';
/** Name suffix of the temp file of an atomic {@link FileSystem.writeFile}. */
export const ATOMIC_TEMP_SUFFIX = '.tmp';

/**
 * Whether a file name (not a path) is the temp file of an atomic write in flight. It exists only while the write runs,
 * so it is never one of the repository's files: listings, the watcher and folder reads leave it out.
 */
export function isAtomicTempName(name: string): boolean {
  return name.startsWith(ATOMIC_TEMP_PREFIX) && name.endsWith(ATOMIC_TEMP_SUFFIX);
}

export interface FileSystem {
  readonly caps: FsCaps;
  /** `null` if the path does not exist. */
  stat(p: RelPath): Promise<FileStat | null>;
  statMany(ps: readonly RelPath[]): Promise<(FileStat | null)[]>;
  readFile(p: RelPath, o?: ReadOptions): Promise<Bytes>;
  /** Batch read for title scans and indexing; files larger than `maxBytes` return only their first `maxBytes`. Missing files are omitted. */
  readMany(ps: readonly RelPath[], o?: { maxBytes?: number; signal?: AbortSignal }): Promise<Map<RelPath, Bytes>>;
  /**
   * Atomic: write to a temp file in the same folder ({@link isAtomicTempName}), fsync, rename over the target. Returns
   * the new stat.
   */
  writeFile(p: RelPath, d: Bytes, o?: WriteOptions): Promise<FileStat>;
  /** Sorted by name (code unit order). */
  readDir(p: RelPath): Promise<DirEntry[]>;
  /** Depth-first, files only unless `includeDirs`; order is stable (sorted per folder). */
  walk(p: RelPath, o?: WalkOptions): AsyncIterable<RelPath>;
  mkdir(p: RelPath, o?: { recursive?: boolean }): Promise<void>;
  /** Includes case-only renames on case-insensitive volumes (implemented via a temporary name). */
  rename(from: RelPath, to: RelPath, o?: { overwrite?: boolean }): Promise<void>;
  remove(p: RelPath, o?: { recursive?: boolean; toTrash?: boolean }): Promise<void>;
  /** The on-disk spelling of `p`, or `null` if missing. Used for case-clash detection. */
  trueCase(p: RelPath): Promise<RelPath | null>;
}

export type WatchEvent =
  | { readonly type: 'create' | 'update' | 'delete'; readonly path: RelPath }
  /** The OS dropped events; the consumer must rescan. */
  | { readonly type: 'overflow' };

export interface WatchOptions {
  /** Glob patterns (picomatch syntax, relative to the root) to ignore, e.g. `**\/node_modules/**`. */
  ignore: readonly string[];
  /** Also watch the git dir (HEAD, index, refs, state files). Paths are then reported relative to the root, e.g. `.git/HEAD`. */
  gitDir: boolean;
}

/** Raw watcher. Debouncing, NFC normalization and echo suppression happen in `@gitedit/workspace`. */
export interface Watcher {
  watch(o: WatchOptions, cb: (batch: WatchEvent[]) => void): Promise<Disposable>;
}
