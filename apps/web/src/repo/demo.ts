import { unzipSync } from 'fflate';
import { GitEditError, toRelPath } from '@gitedit/platform';
import { checkOpfsKeepsFiles, type LockManagerLike, type OpfsDirectoryHandle, type OpfsFileHandle } from '@gitedit/platform-web';
import { REPOS_DIR, repoRootPath } from './paths';

/**
 * The demo (`/demo`, F48) on the real services: the sample repository (`apps/web/demo-repo.ts`, made with git at build
 * time) unpacked into this browser's storage, one copy per tab, so the demo edits, commits and branches as the app does.
 *
 * - Its own place: OPFS `demo/<tab>/` instead of the root, an IndexedDB of its own (`demoDatabaseName`, so its settings
 *   and unwritten edits go with it), a tab channel that reaches no other tab, and Web Lock names with the tab in them.
 *   The user's own repositories, settings and sign-ins are never touched, and two demo tabs never meet.
 * - Every load of `/demo` starts with a fresh copy (a reload and "Start over" too: "The demo starts over when it
 *   reloads"). The copies of loads that are gone (their lock is free) are removed when a demo or the app starts.
 * - Nothing leaves the browser: the repo worker refuses every remote operation in the demo (`DEMO_NO_REMOTE_REASON`).
 */

/** The demo repository's folder, `/repos/<name>` in the tab's `demo/<tab>/` root. */
export const DEMO_REPO_NAME = 'github.com+acme+platform';
export const DEMO_REPO_ROOT = repoRootPath(DEMO_REPO_NAME);
/** Why the demo does not fetch, pull or push (`UNSUPPORTED`, reason `demo`). */
export const DEMO_NO_REMOTE_REASON = 'The demo repository lives only in this browser and has nowhere to sync. Open your own repository to sync.';

const DEMO_DIR = 'demo';

/** What the page tells the demo's repo worker (in the worker's name: `repo-demo {json}`). */
export interface DemoConfig {
  /** This load's id (a random UUID): letters, digits and `-`. */
  readonly tab: string;
  /** Where the zip of the sample repository is (an asset of the app). */
  readonly zipUrl: string;
}

const PREFIX = 'repo-demo ';

export const demoWorkerName = (c: DemoConfig): string => `${PREFIX}${JSON.stringify(c)}`;

/** The demo's settings from the repo worker's name, or `null` when the worker runs the app. */
export function demoConfigOf(name: string): DemoConfig | null {
  if (!name.startsWith(PREFIX)) return null;
  try {
    const c = JSON.parse(name.slice(PREFIX.length)) as Partial<DemoConfig>;
    if (typeof c.tab !== 'string' || !/^[\w-]{1,64}$/.test(c.tab) || typeof c.zipUrl !== 'string') return null;
    return { tab: c.tab, zipUrl: c.zipUrl };
  } catch {
    return null;
  }
}

/** Lock names with the tab in them: each demo tab has its own writer lock, apart from the app's. */
export function demoLocks(locks: LockManagerLike, tab: string): LockManagerLike {
  return { request: (name, options, callback) => locks.request(`gitedit-demo:${tab}:${name}`, options, callback) };
}

const tabLock = (tab: string) => `gitedit-demo-tab:${tab}`;
/** The IndexedDB of a demo load (its settings and drafts). */
export const demoDatabaseName = (tab: string): string => `gitedit-demo-${tab}`;

export interface DemoDeps {
  readonly opfs: OpfsDirectoryHandle;
  readonly locks: LockManagerLike;
  /** The zip of the sample repository (`fetch(zipUrl)`). */
  readonly load: (url: string) => Promise<Uint8Array>;
  /** Deletes an IndexedDB (`indexedDB.deleteDatabase`): a gone load's. */
  readonly deleteDatabase: (name: string) => void;
}

/**
 * Makes this load's demo root (`demo/<tab>/` with the sample repository in it), holds its lock for as long as the
 * worker runs, and removes the copies (folders and databases) of loads that are gone.
 */
export async function prepareDemo(c: DemoConfig, d: DemoDeps): Promise<OpfsDirectoryHandle> {
  // Held until the worker ends (the tab closes or reloads): other demo tabs leave this copy alone meanwhile.
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  void d.locks.request(tabLock(c.tab), {}, async () => {
    held();
    await new Promise<never>(() => {});
  });
  await holding;
  const demo = await d.opfs.getDirectoryHandle(DEMO_DIR, { create: true });
  await removeGoneTabs(demo, c.tab, d);
  const root = await demo.getDirectoryHandle(c.tab, { create: true });
  // A browser that keeps no files (a private window in some browsers) gets the demo without storage (the page's mock).
  await checkOpfsKeepsFiles(root);
  await unpack(root, await d.load(c.zipUrl));
  return root;
}

/**
 * Removes the copies of demo loads that are gone, from the app's repo worker: a demo that was closed and never opened
 * again leaves nothing behind for long.
 */
export async function removeGoneDemos(d: Pick<DemoDeps, 'opfs' | 'locks' | 'deleteDatabase'>): Promise<void> {
  const demo = await d.opfs.getDirectoryHandle(DEMO_DIR).catch(() => null);
  if (demo) await removeGoneTabs(demo, null, d);
}

/** Removes the copies of demo tabs whose lock is free (closed tabs); a tab that is open keeps its own. */
async function removeGoneTabs(demo: OpfsDirectoryHandle, own: string | null, d: Pick<DemoDeps, 'locks' | 'deleteDatabase'>): Promise<void> {
  const names: string[] = [];
  for await (const [name, handle] of demo.entries()) if (name !== own && handle.kind === 'directory') names.push(name);
  for (const name of names)
    await d.locks
      .request(tabLock(name), { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        // The database first: the folder is what the next cleanup finds a gone load by.
        if (/^[\w-]{1,64}$/.test(name)) d.deleteDatabase(demoDatabaseName(name));
        await demo.removeEntry(name, { recursive: true });
      })
      .catch(() => {});
}

/** A file handle in a worker, where every browser has synchronous access handles (Chromium 102+, Firefox 111+, Safari 15.2+). */
interface SyncWritableFileHandle extends OpfsFileHandle {
  createSyncAccessHandle(): Promise<{ write(data: Uint8Array, o: { at: number }): number; close(): void }>;
}
const hasSyncAccess = (h: OpfsFileHandle): h is SyncWritableFileHandle => typeof (h as Partial<SyncWritableFileHandle>).createSyncAccessHandle === 'function';

/**
 * Writes a file that was just created (empty). A synchronous access handle where there is one: Firefox's
 * `createWritable()` copies and swaps a file per call, which made unpacking the demo take about 15 s there instead of
 * well under one.
 */
export async function writeNewFile(handle: OpfsFileHandle, bytes: Uint8Array): Promise<void> {
  if (hasSyncAccess(handle)) {
    const access = await handle.createSyncAccessHandle();
    try {
      for (let at = 0; at < bytes.length;) {
        const n = access.write(bytes.subarray(at), { at });
        if (n <= 0) throw new GitEditError('IO_ERROR', 'The demo repository could not be written to this browser’s storage.');
        at += n;
      }
    } finally {
      access.close();
    }
    return;
  }
  const w = await handle.createWritable();
  await w.write(bytes);
  await w.close();
}

/**
 * Writes the zip's `platform/…` entries as `repos/<DEMO_REPO_NAME>/…`, straight into OPFS handles, several files at a
 * time: nothing else uses the folder yet, so the file system's one-at-a-time atomic writes are not needed.
 */
async function unpack(root: OpfsDirectoryHandle, zip: Uint8Array): Promise<void> {
  const repos = await root.getDirectoryHandle(REPOS_DIR, { create: true });
  const top = await repos.getDirectoryHandle(DEMO_REPO_NAME, { create: true });
  const entries = Object.entries(unzipSync(zip));
  if (entries.length === 0) throw new GitEditError('IO_ERROR', 'The demo repository is empty.');
  const dirs = new Map<string, Promise<OpfsDirectoryHandle>>([['', Promise.resolve(top)]]);
  const dirOf = (path: string): Promise<OpfsDirectoryHandle> => {
    let d = dirs.get(path);
    if (!d) {
      const at = path.lastIndexOf('/');
      d = dirOf(at < 0 ? '' : path.slice(0, at)).then((parent) => parent.getDirectoryHandle(path.slice(at + 1), { create: true }));
      dirs.set(path, d);
    }
    return d;
  };
  const files: [string, Uint8Array][] = [];
  for (const [name, bytes] of entries) {
    // `platform/<path>`; names are checked as repository paths (no `..`, no absolute paths).
    const inner = name.slice(name.indexOf('/') + 1).replace(/\/$/, '');
    if (inner === '') continue;
    const path = toRelPath(inner);
    if (path === '') continue;
    if (name.endsWith('/')) await dirOf(path);
    else files.push([path, bytes]);
  }
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const [path, bytes] = files[next++]!;
      const at = path.lastIndexOf('/');
      const dir = await dirOf(at < 0 ? '' : path.slice(0, at));
      await writeNewFile(await dir.getFileHandle(path.slice(at + 1), { create: true }), bytes);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}
