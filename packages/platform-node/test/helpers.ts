import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';

export const isWindows = process.platform === 'win32';

/** A fresh temp folder (short path: Windows MAX_PATH) removed by the returned cleanup. */
export async function tempDir(prefix = 'gepn-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fsp.mkdtemp(nodePath.join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b);

export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 5000, stepMs = 20): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** `true` while a process with this pid exists. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Creates a directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
export async function linkDir(target: string, link: string): Promise<void> {
  await fsp.symlink(target, link, isWindows ? 'junction' : 'dir');
}

/** Tries to create a file symlink (Windows needs Developer Mode or admin); `false` if not allowed. */
export async function tryLinkFile(target: string, link: string): Promise<boolean> {
  try {
    await fsp.symlink(target, link, 'file');
    return true;
  } catch {
    return false;
  }
}
