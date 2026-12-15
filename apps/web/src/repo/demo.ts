import { unzipSync } from 'fflate';
import { GitEditError, toRelPath } from '@gitedit/platform';
import { MemDir, type LockManagerLike, type OpfsDirectoryHandle } from '@gitedit/platform-web';
import { REPOS_DIR, repoRootPath } from './paths';

/**
 * The demo (`/demo`, F48) on the real services: the sample repository (`apps/web/demo-repo.ts`, made with git at build
 * time) unpacked into memory for each load, so the demo edits, commits and branches as the app does.
 *
 * - In memory, not in the browser's storage: every load of `/demo` starts with a fresh copy anyway (a reload and
 *   "Start over" too: "The demo starts over when it reloads"), and writing its few hundred files into OPFS took
 *   about 15 s in Firefox (every new file is a database transaction there). Its settings and unwritten edits are in
 *   memory too (`createMemoryAppData`), so a demo leaves nothing behind, and it also runs where the browser keeps no
 *   files (a private window in some browsers).
 * - Its own tab channel, which reaches no other tab, and Web Lock names with the load in them: the user's own
 *   repositories, settings, sign-ins and folders are never touched, and two demo tabs never meet.
 * - Nothing leaves the browser: the repo worker refuses every remote operation in the demo (`DEMO_NO_REMOTE_REASON`).
 */

/** The demo repository's folder, `/repos/<name>` in the load's in-memory root. */
export const DEMO_REPO_NAME = 'github.com+acme+platform';
export const DEMO_REPO_ROOT = repoRootPath(DEMO_REPO_NAME);
/** Why the demo does not fetch, pull or push (`UNSUPPORTED`, reason `demo`). */
export const DEMO_NO_REMOTE_REASON = 'The demo repository lives only in this browser and has nowhere to sync. Open your own repository to sync.';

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

/** The demo's sample repository in memory, in `repos/` as the app keeps repositories: a fresh copy of `zip`. */
export async function prepareDemo(zip: Uint8Array): Promise<OpfsDirectoryHandle> {
  const root = new MemDir();
  await unpack(root, zip);
  return root;
}

/**
 * Writes the zip's `platform/…` entries as `repos/<DEMO_REPO_NAME>/…`, straight into the handles, several files at a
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
      const w = await (await dir.getFileHandle(path.slice(at + 1), { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}
