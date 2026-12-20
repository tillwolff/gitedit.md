/// <reference types="node" />
/**
 * Real-git harness for the git / compare / merge services: the desktop host core (`apps/desktop/src/host`, the same
 * code the host utilityProcess runs: platform-node file system and watcher, the git CLI engine, call validation) on
 * a design fixture repository (`tools/fixture-repo`), the two worker cores in-process, every connection over a
 * structured-cloning loopback RPC. Imported from source by URL because `@gitedit/app` does not depend on the desktop
 * app (layering); tests may.
 *
 * git runs with an isolated global config and no system config, in short temp folders (Windows path limits).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll } from 'vitest';
import { createLoopbackPair, createRpc, type Rpc, type RpcEndpoint } from '@gitedit/rpc';
import type { AppHostApi, AppHostClient, AppHostEvents } from '../../src/workers/host';
import type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from '../../src/workers/api';
import { createWorkspaceWorkerApi } from '../../src/workers/workspaceCore';
import { createMarkdownWorkerApi } from '../../src/workers/markdownCore';
import { createChecksWorkerApi } from '../../src/workers/checksCore';
import { bundledEnglish } from './dictionaries';
import { composeRealServices, type RealServicesComposition, type RealServicesDeps } from '../../src/services/real/index';
import type { OpenResult } from '../../src/services/types';

export interface FixtureManifest {
  readonly layout: { readonly repo: string; readonly remote: string };
  readonly repository: { readonly branch: string; readonly docsRoot: string };
  readonly commits: readonly { readonly sha: string; readonly designSha?: string; readonly subject: string }[];
  readonly pageHistory: Record<string, unknown>;
  readonly workingTree: {
    readonly editsToType: readonly { readonly path: string; readonly find: string; readonly replace: string; readonly plus: number; readonly minus: number }[];
  };
  readonly merge: { readonly fromSha: string; readonly mergeBase: string; readonly commitsToMerge: number } & Record<string, unknown>;
}

interface HostCoreLike {
  connect(endpoint: RpcEndpoint, info: { purpose: 'host' | 'host:workspace-worker' | 'host:checks-worker' | 'electron-main'; windowId: number }): unknown;
  readonly ready: Promise<void>;
  dispose(): Promise<void>;
}
interface HostModule {
  createHostCore(o: {
    userDataDir: string;
    askpass: false;
    log: (m: string, e?: unknown) => void;
    catFileIdleMs: number;
    trash: (absPath: string) => Promise<void>;
  }): HostCoreLike;
}

const root = resolve(import.meta.dirname, '../../../..');

export async function tempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gs-')));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

/** No system config, an empty global config: no credential manager, signing or hooks path from the machine. */
export async function isolateGit(dir: string): Promise<void> {
  const cfg = join(dir, 'gitconfig');
  await writeFile(cfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  process.env['GIT_CONFIG_GLOBAL'] = cfg;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  process.env['GIT_TERMINAL_PROMPT'] = '0';
}

/** git as another tool would run it (outside the host). */
export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', env: { ...process.env, LANGUAGE: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * The branch checked out in `repo`, from git itself. Tests read it here rather than from `services.git.state`, which
 * loads after the repository opens and can still be `null` when a test starts (seen on the Windows runner).
 */
export function currentBranch(repo: string): string {
  return git(repo, ['branch', '--show-current']).trim();
}

type FixtureState = 'changes' | 'clean' | 'merge-ready' | 'merging';

export async function createFixture(dest: string, state: FixtureState): Promise<FixtureManifest> {
  const url = pathToFileURL(join(root, 'tools/fixture-repo/create.mjs')).href;
  const mod = (await import(/* @vite-ignore */ url)) as { createFixture(dest: string, o: object): Promise<FixtureManifest> };
  return mod.createFixture(dest, { quiet: true, force: true, state });
}

/**
 * One fixture per state and test file, which every harness of that file copies (#188): creating a fixture runs about
 * a hundred git commands, 1–2 s per test on Windows; a copy takes a fraction of that. Template paths in the copy (the
 * remote's URL, reflog and FETCH_HEAD lines, the manifest) are rewritten to the copy, and git refreshes the copied
 * index, so each test still starts from a fixture of its own as `createFixture` makes it.
 */
const templates = new Map<FixtureState, Promise<{ readonly root: string; readonly manifest: FixtureManifest }>>();
const templateCleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  templates.clear();
  for (const cleanup of templateCleanups.splice(0)) await cleanup();
});

/** Copies the folder `from` to `to`, many files at a time (the fixture has no links). */
async function copyTree(from: string, to: string): Promise<void> {
  const entries = (await readdir(from, { recursive: true, withFileTypes: true })).map((e) => ({ e, rel: relative(from, join(e.parentPath, e.name)) }));
  await mkdir(to, { recursive: true });
  for (const { e, rel } of entries) if (e.isDirectory()) await mkdir(join(to, rel), { recursive: true });
  const files = entries.filter(({ e }) => e.isFile());
  if (files.length + entries.filter(({ e }) => e.isDirectory()).length !== entries.length) throw new Error(`${from} holds more than files and folders`);
  for (let i = 0; i < files.length; i += 32) await Promise.all(files.slice(i, i + 32).map(({ rel }) => copyFile(join(from, rel), join(to, rel))));
}

async function copyFixture(dest: string, state: FixtureState): Promise<FixtureManifest> {
  let template = templates.get(state);
  if (!template) {
    template = (async () => {
      const { dir, cleanup } = await tempDir();
      templateCleanups.push(cleanup);
      const at = join(dir, 'f');
      return { root: at, manifest: await createFixture(at, state) };
    })();
    templates.set(state, template);
  }
  const { root: from, manifest } = await template;
  await copyTree(from, dest);
  // The template's path as git and the fixture script wrote it (forward slashes on Windows) and as Node joins it. Only
  // git's own files (the remote's URL, reflogs, FETCH_HEAD) and the manifest hold it; objects never name it.
  const forms = [...new Set([from, from.replaceAll('\\', '/')])].map((f) => [f, f === from ? dest : dest.replaceAll('\\', '/')] as const);
  const rewrite = (text: string) => forms.reduce((t, [a, b]) => t.replaceAll(a, b), text);
  const inGit = (rel: string) => {
    const parts = rel.split(sep);
    const gitDir = parts.findIndex((p) => p === '.git' || p.endsWith('.git'));
    return gitDir >= 0 && parts[gitDir + 1] !== 'objects';
  };
  for (const entry of await readdir(dest, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(dest, file);
    if (!entry.isFile() || (rel !== 'manifest.json' && !inGit(rel))) continue;
    const bytes = await readFile(file);
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8');
    const next = rewrite(text);
    if (next !== text) await writeFile(file, next);
  }
  const copied = JSON.parse(
    rewrite(JSON.stringify(manifest)).replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(dest).slice(1, -1)),
  ) as FixtureManifest;
  // The copied files are new to the index (other inode and change time): refresh it as `git status` would, so the
  // copy starts as clean as the template (exit status 1 only says that some files are modified, as fixtures have).
  const refreshed = spawnSync('git', ['update-index', '-q', '--refresh'], { cwd: copied.layout.repo, env: process.env, windowsHide: true, stdio: 'ignore' });
  if (refreshed.error || (refreshed.status !== 0 && refreshed.status !== 1))
    throw refreshed.error ?? new Error(`git update-index --refresh failed (${refreshed.status})`);
  return copied;
}

export interface GitHarness extends RealServicesComposition {
  readonly dir: string;
  readonly repo: string;
  readonly manifest: FixtureManifest;
  /** Files the host moved to the "trash" (absolute original paths). */
  readonly trashed: string[];
  readonly errors: unknown[];
  readonly opened: OpenResult;
  /**
   * The first window's workspace worker events (watcher reports, tree patches, `open-file`) wait until the returned
   * function is called, which sends them in order: the window has not heard of a change on disk yet, while git (the
   * host) already sees it.
   */
  holdWorkspaceEvents(): () => void;
  /**
   * How many working-tree watcher events the host has reported for `path` to the first window's workspace worker so far
   * (echoes of GitEdit's own writes too, which the workspace drops).
   */
  watcherReports(path: string): number;
  /** A second window on the same host (re-entry tests). */
  newWindow(): Promise<RealServicesComposition & { readonly opened: OpenResult; dispose(): Promise<void> }>;
  /**
   * The app quits and starts again: every window closes, the host stops (its in-memory state, such as the markers of
   * operations GitEdit started, goes with it) and a new host over the same user data opens a new window. `meanwhile`
   * runs while the app is closed (another tool at work).
   */
  restart(meanwhile?: () => void | Promise<void>): Promise<RealServicesComposition & { readonly opened: OpenResult; dispose(): Promise<void> }>;
  dispose(): Promise<void>;
}

export interface GitHarnessOptions {
  /**
   * Host calls the windows' services make (not the workers') that the test answers itself, given the real ones: for
   * what a test cannot put on the disk, such as a file too large for a string. The others go to the host.
   */
  readonly hostCalls?: (real: AppHostApi) => Partial<AppHostApi>;
}

/** `client` with the calls of `calls` answered by them. */
function withHostCalls(client: AppHostClient, calls: Partial<AppHostApi>): AppHostClient {
  const remote = new Proxy(client.remote, {
    get: (target, key, receiver) =>
      typeof key === 'string' && Object.hasOwn(calls, key) ? calls[key as keyof AppHostApi] : Reflect.get(target, key, receiver),
  });
  return new Proxy(client, { get: (target, key, receiver) => (key === 'remote' ? remote : Reflect.get(target, key, receiver)) });
}

export async function createGitHarness(state: 'changes' | 'clean' | 'merge-ready' | 'merging', options: GitHarnessOptions = {}): Promise<GitHarness> {
  const { dir, cleanup } = await tempDir();
  await isolateGit(dir);
  const manifest = await copyFixture(join(dir, 'f'), state);
  const repo = manifest.layout.repo;
  const trashDir = join(dir, 'trash');
  await mkdir(trashDir, { recursive: true });
  const trashed: string[] = [];
  const errors: unknown[] = [];
  const hostUrl = pathToFileURL(join(root, 'apps/desktop/src/host/host-api.ts')).href;
  const { createHostCore } = (await import(/* @vite-ignore */ hostUrl)) as HostModule;
  const startHost = async () => {
    const core = createHostCore({
      userDataDir: join(dir, 'ud'),
      askpass: false,
      log: () => {},
      catFileIdleMs: 500,
      trash: async (abs) => {
        trashed.push(abs);
        await rename(abs, join(trashDir, `${trashed.length}-${basename(abs)}`));
      },
    });
    await core.ready;
    // Electron main's own connection: it grants the repository folders the host may open (NFR-07).
    const [mainA, mainB] = createLoopbackPair();
    core.connect(mainB, { purpose: 'electron-main', windowId: -1 });
    const mainHost = createRpc<{ allowRepositoryFolders(absPaths: readonly string[]): Promise<string[]> }>(mainA, {}, { name: 'test-main' });
    return { core, mainHost };
  };
  let host = await startHost();
  const connect = (purpose: 'host' | 'host:workspace-worker' | 'host:checks-worker', windowId: number): AppHostClient => {
    const [a, b] = createLoopbackPair();
    host.core.connect(b, { purpose, windowId });
    return createRpc<AppHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: `test-${purpose}` }) as unknown as AppHostClient;
  };

  let windows = 0;
  const openWindow = async () => {
    const windowId = ++windows;
    const [wa, wb] = createLoopbackPair();
    let wsServer: Rpc<Record<string, never>, Record<string, never>, WorkspaceWorkerEvents> | null = null;
    let held: (() => void)[] | null = null;
    const wsHost = connect('host:workspace-worker', windowId);
    const reports = new Map<string, number>();
    wsHost.on('fs-events', (e) => {
      for (const ev of e.events) if (ev.type !== 'overflow') reports.set(ev.path, (reports.get(ev.path) ?? 0) + 1);
    });
    const wsApi = createWorkspaceWorkerApi({
      emit: (event, payload) => {
        const send = () => wsServer?.emit(event, payload as never);
        if (held) held.push(send);
        else send();
      },
      host: wsHost,
      watch: { debounceMs: 30, maxWaitMs: 150 },
      onError: (err) => void errors.push(err),
    });
    wsServer = createRpc<Record<string, never>, typeof wsApi, Record<string, never>, WorkspaceWorkerEvents>(wb, wsApi, { name: 'workspace-worker' });
    const workspace = createRpc<WorkspaceWorkerApi, Record<string, never>, WorkspaceWorkerEvents>(wa, {}, { name: 'renderer->workspace-worker' });
    const [ma, mb] = createLoopbackPair();
    createRpc(mb, createMarkdownWorkerApi({ code: null }), { name: 'markdown-worker' });
    const markdown = createRpc<MarkdownWorkerApi>(ma, {}, { name: 'renderer->markdown-worker' });
    const [ca, cb] = createLoopbackPair();
    let ckServer: Rpc<Record<string, never>, Record<string, never>, ChecksWorkerEvents> | null = null;
    const ckApi = createChecksWorkerApi({
      emit: (event, payload) => ckServer?.emit(event, payload as never),
      host: connect('host:checks-worker', windowId),
      loadBundledDictionary: bundledEnglish,
      onError: (err) => void errors.push(err),
    });
    ckServer = createRpc<Record<string, never>, typeof ckApi, Record<string, never>, ChecksWorkerEvents>(cb, ckApi, { name: 'checks-worker' });
    const checks = createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(ca, {}, { name: 'renderer->checks-worker' });
    const hostClient = connect('host', windowId);
    const deps: RealServicesDeps = {
      os: process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux',
      capabilities: { nativeFolderDialog: true, clone: true, revealInFileManager: true, multipleWindows: true, gitHooks: true, hostPaths: true, trash: true },
      version: '0.1.0-test',
      shell: 'desktop',
      homeDir: dir,
      dialogs: { pickFolder: async () => repo, pickFiles: async () => [] },
      external: { open: async () => {}, revealInFileManager: async () => {} },
      host: options.hostCalls ? withHostCalls(hostClient, options.hostCalls(hostClient.remote)) : hostClient,
      workers: { workspace, markdown, checks },
      // Main as if the user allowed every folder (the confirmation itself is tested in apps/desktop).
      window: { confirmRepositoryFolder: async (absPath) => (await host.mainHost.remote.allowRepositoryFolders([absPath]), true) },
      writeDelayMs: 30,
      onError: (err) => void errors.push(err),
    };
    const comp = composeRealServices(deps);
    const opened = await comp.services.repositories.open(repo);
    return {
      ...comp,
      opened,
      holdWorkspaceEvents() {
        const list: (() => void)[] = [];
        held = list;
        return () => {
          if (held === list) held = null;
          for (const send of list.splice(0)) send();
        };
      },
      watcherReports: (path: string) => reports.get(path) ?? 0,
      async dispose() {
        await comp.services.repositories.close().catch(() => {});
        wsApi.dispose();
        ckApi.dispose();
      },
    };
  };

  const first = await openWindow();
  const extra: { dispose(): Promise<void> }[] = [];
  return {
    ...first,
    dir,
    repo,
    manifest,
    trashed,
    errors,
    async newWindow() {
      const w = await openWindow();
      extra.push(w);
      return w;
    },
    async restart(meanwhile) {
      for (const w of extra.splice(0)) await w.dispose().catch(() => {});
      await first.dispose().catch(() => {});
      await host.core.dispose();
      await meanwhile?.();
      host = await startHost();
      const w = await openWindow();
      extra.push(w);
      return w;
    },
    async dispose() {
      for (const w of extra) await w.dispose().catch(() => {});
      await first.dispose().catch(() => {});
      await host.core.dispose().catch(() => {});
      await cleanup().catch(() => {});
    },
  };
}

/** Waits until `check` passes (the host's change detection and the status refresh are asynchronous). */
export async function until<T>(check: () => T | Promise<T>, timeoutMs = 20_000): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      return await check();
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) throw last;
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** The real sha of a design short sha (`manifest.commits[].designSha`). */
export function shaOf(m: FixtureManifest, designSha: string): string {
  const c = m.commits.find((x) => x.designSha === designSha);
  if (!c) throw new Error(`No commit with design sha ${designSha} in the fixture.`);
  return c.sha;
}
