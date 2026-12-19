/**
 * isomorphic-git's file system client over the platform {@link FileSystem} port (D-12): the web engine keeps the
 * repository (worktree and `.git`) in a FileSystem that `@gitedit/platform-web` opens on OPFS, and the parity tests
 * open the same adapter on a Node FileSystem. isomorphic-git is called with `dir: '/'`; every path it passes is
 * `/<RelPath>`.
 *
 * What the port cannot give isomorphic-git, and what that means (measured in `test/web-parity.test.ts`):
 * - No file modes: every file is `100644`. {@link FileSystem} has no executable bit and OPFS has none either, so
 *   isomorphic-git's `add`, and its status walk when it refreshes the index, would turn an executable file into a
 *   plain one. `webStage` keeps the index's mode instead, `webStatus` never refreshes the index, and
 *   `restoreIndexModes` repairs the index after isomorphic-git's checkout and stash.
 * - No symlinks: a link checked out becomes a file holding its target, as git does with `core.symlinks=false`; but
 *   isomorphic-git then records it as a plain file in the index, so call `restoreIndexModes` after a checkout.
 * - Times in whole milliseconds and no ctime, uid, gid or dev: an index written by desktop git never matches these
 *   stats, so the first status after opening a folder hashes every file (OPFS repositories are written by
 *   isomorphic-git itself, whose index matches).
 */
import { GitEditError, toRelPath, type FileStat, type FileSystem, type RelPath } from '@gitedit/platform';

/** The subset of Node's `fs.promises` that isomorphic-git calls (its `PromiseFsClient`). */
export interface IsoGitFs {
  promises: {
    /**
     * `maxBytes` is this package's own (isomorphic-git never passes it): the caller needs no more than the first
     * `maxBytes` bytes of the file, and a client that can stop reading there does. A client that cannot returns the
     * whole file, so the caller still has to look at the length it got.
     */
    readFile(path: string, o?: { encoding?: string; maxBytes?: number } | string): Promise<Uint8Array | string>;
    writeFile(path: string, data: Uint8Array | string, o?: { encoding?: string; mode?: number } | string): Promise<void>;
    unlink(path: string): Promise<void>;
    readdir(path: string): Promise<string[]>;
    mkdir(path: string, o?: unknown): Promise<void>;
    rmdir(path: string): Promise<void>;
    stat(path: string): Promise<IsoGitStat>;
    lstat(path: string): Promise<IsoGitStat>;
    readlink(path: string): Promise<string>;
    symlink(target: string, path: string): Promise<void>;
  };
}

/** What isomorphic-git reads from a stat (Node's `fs.Stats` shape). */
export interface IsoGitStat {
  type: 'file' | 'dir';
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Node-style error codes, which isomorphic-git checks (`err.code === 'ENOENT'`). An `EIO` names what went wrong (the
 * file system's message and the browser's error name, such as `QuotaExceededError`), since it is all that reaches the
 * person when isomorphic-git passes it on.
 */
function nodeError(code: 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'EINVAL' | 'EIO', path: string, cause?: unknown): Error {
  const e = new Error(code === 'EIO' ? `${code}: ${path}${why(cause)}` : `${code}: ${path}`, cause === undefined ? undefined : { cause }) as Error & {
    code: string;
  };
  e.code = code;
  return e;
}

/** ` (<message>: <browser error>)` for an error under an `EIO`, or nothing. */
function why(cause: unknown): string {
  if (cause instanceof GitEditError) {
    const name = cause.details?.['cause'];
    const inner = cause.cause instanceof Error && cause.cause.message !== '' ? `: ${cause.cause.message}` : '';
    return ` (${cause.message}${typeof name === 'string' && name !== '' && !cause.message.includes(name) ? ` ${name}${inner}` : ''})`;
  }
  if (cause instanceof Error) return ` (${cause.name}: ${cause.message})`;
  return '';
}

function rethrow(e: unknown, path: string): never {
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string' && /^E[A-Z]+$/.test((e as { code: string }).code)) throw e; // already Node-style
  if (e instanceof GitEditError) {
    if (e.code === 'NOT_FOUND') throw nodeError('ENOENT', path, e);
    if (e.code === 'ALREADY_EXISTS') throw nodeError('EEXIST', path, e);
  }
  throw nodeError('EIO', path, e);
}

function rel(path: string): RelPath {
  const p = path.replace(/^\/+/, '').replace(/\/+$/, '');
  return p === '' || p === '.' ? ('' as RelPath) : toRelPath(p);
}

/**
 * {@link rel} for a call that changes something: a name not in NFC is refused (`EINVAL`) instead of being turned into
 * NFC, where it would write or delete its NFC twin, another file (F58 security review, part 2; S6). The same for a
 * path with an empty or `.` part or a `\`, which {@link rel} would turn into another file's path (`docs//x.md` into
 * `docs/x.md`; round 3 review, R3-11). Slashes at the start and the end are the caller's (`/`, `//x`, `x/`).
 */
function relToChange(path: string): RelPath {
  if (path.normalize('NFC') !== path) throw nodeError('EINVAL', path);
  const r = rel(path);
  const given = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (given !== r && given !== '.') throw nodeError('EINVAL', path);
  return r;
}

function toStat(s: FileStat): IsoGitStat {
  const dir = s.kind === 'dir';
  return {
    type: dir ? 'dir' : 'file',
    mode: dir ? 0o40000 : 0o100644,
    size: s.size,
    ino: s.ino ?? 0,
    mtimeMs: s.mtimeMs,
    ctimeMs: s.mtimeMs,
    uid: 0,
    gid: 0,
    dev: 0,
    isFile: () => !dir,
    isDirectory: () => dir,
    isSymbolicLink: () => false,
  };
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

function wantsText(o?: { encoding?: string; maxBytes?: number } | string): boolean {
  return o === 'utf8' || (typeof o === 'object' && o?.encoding === 'utf8');
}

/**
 * isomorphic-git's file system client over `fs`: pass it as isomorphic-git's `fs` with `dir: '/'`. Errors come out as
 * Node-style errors with the codes isomorphic-git checks; paths are repository-relative (`/docs/a.md` is `docs/a.md`).
 */
export function createIsoGitFs(fs: FileSystem): IsoGitFs {
  const stat = async (path: string) => {
    let s: FileStat | null;
    try {
      s = await fs.stat(rel(path));
    } catch (e) {
      return rethrow(e, path);
    }
    if (!s) throw nodeError('ENOENT', path);
    return toStat(s);
  };
  return {
    promises: {
      async readFile(path, o) {
        try {
          const maxBytes = typeof o === 'object' ? o.maxBytes : undefined;
          let bytes: Uint8Array;
          if (maxBytes === undefined) bytes = await fs.readFile(rel(path));
          else {
            // The port's batch read is its read with a limit; a file it leaves out is missing or not readable.
            const head = (await fs.readMany([rel(path)], { maxBytes })).get(rel(path));
            if (!head) throw nodeError('ENOENT', path);
            bytes = head;
          }
          return wantsText(o) ? fromUtf8.decode(bytes) : bytes;
        } catch (e) {
          // isomorphic-git probes refs that may be folders (`refs/heads/docs` next to `docs/x`) and expects EISDIR.
          if ((await fs.stat(rel(path)).catch(() => null))?.kind === 'dir') throw nodeError('EISDIR', path, e);
          return rethrow(e, path);
        }
      },
      async writeFile(path, data) {
        try {
          await fs.writeFile(relToChange(path), typeof data === 'string' ? utf8.encode(data) : data);
        } catch (e) {
          rethrow(e, path);
        }
      },
      async unlink(path) {
        try {
          await fs.remove(relToChange(path));
        } catch (e) {
          rethrow(e, path);
        }
      },
      async readdir(path) {
        try {
          const s = await fs.stat(rel(path));
          if (!s) throw nodeError('ENOENT', path);
          if (s.kind !== 'dir') throw nodeError('ENOTDIR', path);
          return (await fs.readDir(rel(path))).map((e) => e.name);
        } catch (e) {
          return rethrow(e, path);
        }
      },
      async mkdir(path) {
        let p: RelPath;
        try {
          p = relToChange(path);
        } catch (e) {
          return rethrow(e, path);
        }
        const s = await fs.stat(p).catch(() => null);
        if (s) throw nodeError('EEXIST', path);
        const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
        if (parent !== '' && !(await fs.stat(parent as RelPath).catch(() => null))) throw nodeError('ENOENT', path);
        try {
          await fs.mkdir(p);
        } catch (e) {
          // isomorphic-git's checkout creates folders in parallel: another call may have made it in the meantime.
          if ((await fs.stat(p).catch(() => null))?.kind === 'dir') throw nodeError('EEXIST', path, e);
          rethrow(e, path);
        }
      },
      async rmdir(path) {
        try {
          const p = relToChange(path);
          if ((await fs.readDir(p)).length > 0) throw nodeError('ENOTEMPTY', path);
          // Empty, so `recursive` removes only the folder (a file system may refuse a folder without it, as Node's rm).
          await fs.remove(p, { recursive: true });
        } catch (e) {
          rethrow(e, path);
        }
      },
      stat,
      lstat: stat,
      readlink(path) {
        return Promise.reject(nodeError('EINVAL', path)); // nothing is a link here
      },
      async symlink(target, path) {
        try {
          await fs.writeFile(relToChange(path), utf8.encode(target));
        } catch (e) {
          rethrow(e, path);
        }
      },
    },
  };
}
