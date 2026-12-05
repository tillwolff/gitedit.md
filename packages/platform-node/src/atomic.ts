import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { ATOMIC_TEMP_PREFIX, ATOMIC_TEMP_SUFFIX } from '@gitedit/platform';
import { errnoCode, TRANSIENT_WINDOWS_CODES } from './errors';
import { isWindows, longPath } from './paths';

/**
 * Atomic file replacement (NFR-05, IMPLEMENTATION 2.6): write a temp file in the target's folder, `fsync` it, rename
 * it over the target, then `fsync` the folder (POSIX). Readers see the old or the new bytes, never a torn file.
 * Temp files are named `.~gitedit-<hex>.tmp`; the watcher ignores them ({@link ATOMIC_TEMP_GLOB}).
 */

// The name rule lives in @gitedit/platform, so domain packages (the repository listing) can leave temp files out too.
export { ATOMIC_TEMP_PREFIX, ATOMIC_TEMP_SUFFIX, isAtomicTempName } from '@gitedit/platform';
/** Watcher ignore glob for our own temp files. */
export const ATOMIC_TEMP_GLOB = '**/.~gitedit-*.tmp';

/** Backoff for Windows sharing violations (antivirus, indexers): about one second in total. */
export const WINDOWS_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200, 300, 400];

export function atomicTempName(): string {
  return `${ATOMIC_TEMP_PREFIX}${randomBytes(6).toString('hex')}${ATOMIC_TEMP_SUFFIX}`;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs `op`, retrying Windows sharing violations (`EPERM`/`EACCES`/`EBUSY`) with backoff. Other errors and other
 * platforms fail at once. The last error is rethrown unchanged (callers map it, see `lockedError`).
 */
export async function withWindowsRetry<T>(op: () => Promise<T>, delays: readonly number[] = WINDOWS_RETRY_DELAYS_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (e) {
      const code = errnoCode(e);
      if (!isWindows || code === undefined || !TRANSIENT_WINDOWS_CODES.has(code) || attempt >= delays.length) throw e;
      await sleep(delays[attempt]!);
    }
  }
}

export interface AtomicWriteOptions {
  /** File mode for the new file (POSIX); pass the old file's mode to keep it (exec bit, group permissions). */
  readonly mode?: number;
  readonly signal?: AbortSignal;
  /** `fsync` the folder after the rename (POSIX). Default `true`. */
  readonly syncDir?: boolean;
  /**
   * Runs once the temp file is written, synced and closed, right before the rename. A check that throws abandons the
   * write: the temp file is removed and the target stays as it is. `NodeFileSystem.writeFile` checks here that nobody
   * changed the target during a slow `fsync` (slow-disk audit, D-36).
   */
  readonly beforeRename?: () => Promise<void>;
}

/** Atomically replaces (or creates) `target` with `data`. The parent folder must exist. */
export async function atomicWriteFile(target: string, data: Uint8Array | string, o: AtomicWriteOptions = {}): Promise<void> {
  const dir = nodePath.dirname(target);
  const tmp = nodePath.join(dir, atomicTempName());
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(longPath(tmp), 'wx', o.mode ?? 0o666);
    if (o.mode !== undefined && !isWindows) await handle.chmod(o.mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (o.signal?.aborted) throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError', code: 'ABORT_ERR' });
    await o.beforeRename?.();
    await withWindowsRetry(() => fsp.rename(longPath(tmp), longPath(target)));
  } catch (e) {
    await handle?.close().catch(() => {});
    await fsp.rm(longPath(tmp), { force: true }).catch(() => {});
    throw e;
  }
  if (!isWindows && o.syncDir !== false) await syncDir(dir);
}

/** Best-effort `fsync` of a folder so a rename survives a power loss (POSIX only). */
export async function syncDir(dir: string): Promise<void> {
  let h: fsp.FileHandle | undefined;
  try {
    h = await fsp.open(dir, 'r');
    await h.sync();
  } catch {
    // Some file systems do not support fsync on folders.
  } finally {
    await h?.close().catch(() => {});
  }
}
