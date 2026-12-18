import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { basename, join, posix, resolve as resolvePath, win32 } from 'node:path';
import {
  GitEditError,
  isGitEditError,
  type Disposable,
  type FileKind,
  type FsCaps,
  type OsId,
  type ProcessRunner,
  type RelPath,
  type TaskProgress,
} from '@gitedit/platform';
import { createRpc, createPingHandler, type Rpc, type RpcEndpoint } from '@gitedit/rpc';
import { MAX_CONFIG_FILE_BYTES } from '@gitedit/workspace';
import {
  bundledGitLayout,
  checkChosenGit,
  createCliGitEngine,
  GIT_SCRUBBED_ENV,
  GIT_STABLE_ENV,
  gitEnv,
  isBundledGit,
  parseGitHubRemote,
  type AskpassCallbacks,
  type BundledGit,
  type CliGitEngine,
  type CliRepo,
  type GitCapabilities,
  type OperationMarker,
  type StashConflictMarker,
  type RepoLocation,
} from '@gitedit/git';
import {
  createJsonAppDataStore,
  createNodeFileSystem,
  createNodeProcessRunner,
  createNodeWatcher,
  canonicalHostKey,
  type JsonAppDataStore,
  type NodeFileSystem,
  type NodeWatchHandle,
} from '@gitedit/platform-node';
import type {
  AiKeyProviderWire,
  CredentialAnswer,
  FolderInspection,
  GitProgramState,
  HostEvents,
  HostMainApi,
  MainForHostApi,
  PortPurpose,
} from '@gitedit/platform-electron';
import { startAskpassServer, type AskpassServer } from './askpass';
import { ASKPASS_TOKEN_VAR, createCredentialRunner, REJECT_TIMEOUT_MS, type ChildAskpass, type Forgotten, type RejectPlace } from './credential-runner';
import { AI_KEY_ORIGINS_KEY, createKeyOrigins } from './ai-key-origin';
import { withoutUrlCredentials } from '@gitedit/git/hosts';
import { GITHUB_HANDED_KEY, NO_HANDED, readHandedNote, tokenId, withHanded, withoutHanded, withSettled, type HandedNote } from './github-handed';
import { createChecksHost, createFetchTransport, type ChecksHostOptions, type LinkTransport } from './checks-host';
import { createFetchImageTransport, createImageDownloader, type ImageTransport } from './image-download';
import { GIT_PROGRAM_KEY, readChosenGit, type ChosenGit } from './git-program';
import { readStashConflicts, storedStashConflicts, type StoredStashConflicts } from './stash-conflicts';
import { hasGitSegment, validateHostCall } from './validate';
import { keyHint } from '../shared/constants';
import { gitHubApprovedCredential, gitHubCredential, type GitCredential } from '../shared/github-credentials';
import { aiRuntimesDir, createAccountProviders } from './ai-account-providers';
import { createAiProvider } from './ai-provider';
import { createAiFiles } from './ai-files';
import { createMcpHub, type McpHub } from './mcp-hub';
import type { ModelRequest } from '@gitedit/ai';

export { validateHostCall } from './validate';

/**
 * The host utilityProcess core (IMPLEMENTATION 2.3: fs, @parcel/watcher, git child processes + askpass bridge).
 * It composes `@gitedit/platform-node` (FileSystem, Watcher, ProcessRunner, AppDataStore/DraftStore) and the
 * `@gitedit/git` CLI engine and serves {@link HostMainApi} to every connection (renderer main thread, workspace and
 * markdown workers, and the Electron main process). Thin I/O only: no domain logic.
 *
 * - **Repositories** are opened per absolute root and shared by all connections (`repoId` = hash of the root).
 *   Open, init and clone accept only folders main granted (`allowRepositoryFolders`: dialog results and folders the
 *   user confirmed in main), so a compromised renderer cannot reach the rest of the disk (NFR-07, SEC-02).
 *   Each open repository has a NodeFileSystem scoped to the worktree (containment, no `.git` access), its own CLI
 *   engine (own askpass token, so prompts are attributed to the repository), and a git-dir watcher that feeds
 *   `repo.ingestGitDirEvents` (FR-GIT-13); `RepoChange`s go out as `repo-change` events.
 * - **Working-tree watches** (`watchStart`) send `fs-events` batches to the connection that started them.
 * - **Tasks** (`taskId` chosen by the caller) report `task-progress` to their connection and stop on the call's
 *   AbortSignal or `taskCancel`; git children are killed as a process tree (platform-node runner).
 * - **Credentials:** the askpass server asks the renderer through `credential-request` events; nothing is stored.
 *   While signed in to GitHub it answers github.com with the account's token, and git's credential helpers forget
 *   that token again once the git child it was handed to has ended, on Sign out or another account (also in a later
 *   run: the note of a handed token lasts until then, and until the erase after the git children still running at that
 *   Sign out succeeded), and before the host stops (`credential-runner.ts`; a host that
 *   ended first leaves the next start the token pending, `github-handed.ts`; FR-REPO-03, NFR-07). Only a token the host
 *   handed git, and except right after that child only where the helpers still give it: Git Credential Manager erases
 *   the user's own sign-in for that login whatever the password.
 * - **App data** and **drafts** live under `<userData>/app-data` (never inside a repository; NFR-05, FR-GIT-11).
 * - **The git program** (Settings > Git): found automatically, or the one the user picked in main's file dialog
 *   (`setGitProgram`, checked first) kept in the host's private store `<userData>/host-data`, which no renderer call
 *   reaches; `settings.gitPath` from the renderer's app data is ignored. A change applies without a restart: new
 *   engines at once, each open repository at its next call once its running calls have finished (see `acquire`).
 * - **Conflicts of put-back changes** (the ones GitEdit's own `stash apply` left, with git's stash labels on their
 *   markers) are noted in `<userData>/host-data` too, so they keep those labels after a restart (`stash-conflicts.ts`, B4).
 * - **Checks** (D-33): pinned dictionary downloads into `<userData>/dictionaries` and the opt-in external link check
 *   (`checks-host.ts`); the only HTTP requests the host makes, each started by a user action.
 * - Every call is schema-validated ({@link validateHostCall}); main-only methods are refused on other connections.
 */
export interface HostCoreOptions {
  /** Electron `app.getPath('userData')` (tests: a temp folder). */
  readonly userDataDir: string;
  readonly os?: OsId;
  /** Default: platform-node's runner with the login-shell PATH. */
  readonly runner?: ProcessRunner;
  /**
   * Git executable tried before automatic discovery (tests). The program chosen in Settings (host store) wins over it;
   * the renderer's `settings.gitPath` is never used (it could name any program).
   */
  readonly gitPath?: string;
  /**
   * Folder of the git that ships with the app (dugite-native, Q-02): `<resources>/git` in an installed app,
   * `dist/git/<os>-<arch>` after `stage-native.mjs` in a development build. Used only when no installed git >= 2.39
   * is found; ignored when it holds no git for this OS and architecture.
   */
  readonly bundledGitDir?: string;
  /** Overrides the trash port (default: ask the main connection's `trashItem`). */
  readonly trash?: (absPath: string) => Promise<void>;
  /** Askpass bridge; `false` disables it (missing credentials then fail with `AUTH_REQUIRED`). */
  readonly askpass?: false | { readonly nodePath: string };
  /** Unanswered credential prompts are refused after this long. Default 5 minutes. */
  readonly credentialTimeoutMs?: number;
  readonly catFileIdleMs?: number;
  /** Batch window of the git-dir watcher. Default 50 ms. */
  readonly gitDirBatchMs?: number;
  /** HTTP for dictionary downloads (the utilityProcess passes Electron's `net.fetch`: system proxy). Default: Node `fetch`. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Requests of the external link check (the utilityProcess passes `createNetTransport(net)`). Default: over `fetch`. */
  readonly linkTransport?: LinkTransport;
  /** Requests of "Download into repo" (F15; the utilityProcess passes `createNetImageTransport(net)`). Default: over `fetch`. */
  readonly imageTransport?: ImageTransport;
  /** Checks host tuning (tests: catalogue, spacing, timeouts). */
  readonly checks?: Partial<Omit<ChecksHostOptions, 'dir' | 'fetch' | 'links' | 'appData'>>;
  readonly log?: (message: string, err?: unknown) => void;
  /** The app version (MCP endpoint file, server info). Default `0.0.0`. */
  readonly appVersion?: string;
  /**
   * The MCP hub (FR-AI-35): `false` turns it off (tests); `{ pipe }` listens on that path. Default: on, a random
   * named pipe or private socket, announced in `<userData>/mcp/endpoint.json`.
   */
  readonly mcp?: false | { readonly pipe?: string };
  /**
   * The number of file writes (writes, renames, deletes, new folders) a window's connections have running changed
   * (NFR-05, D-36): main holds a closing window while its renderer still writes, and keeps the host alive on quit while
   * writes run. `windowId` is the one given with the connection.
   */
  readonly onWrites?: (windowId: number, inFlight: number) => void;
  /** How long {@link HostCore.dispose} waits for running file writes before it closes everything. Default 30 s. */
  readonly writeDrainMs?: number;
  /**
   * Test only (the e2e slow-disk hook, `GITEDIT_TEST_FS_DELAY_MS`; main passes it to unpackaged builds only): every file
   * write of the repositories and app data takes this many milliseconds longer. Default 0.
   */
  readonly testFsDelayMs?: number;
}

export interface HostConnectionInfo {
  /** `electron-main`: the Electron main process's own connection (may call main-only methods). */
  readonly purpose: Exclude<PortPurpose, 'main'> | 'electron-main';
  /** webContents id of the window (`-1` for main). */
  readonly windowId: number;
}

export interface HostCore {
  /** Serves the host API on `endpoint`; returns the connection's rpc (its `remote` is the peer). */
  connect(endpoint: RpcEndpoint, info: HostConnectionInfo): Rpc<MainForHostApi>;
  /** Resolves when the askpass server and the git engine are set up. */
  readonly ready: Promise<void>;
  /** Ids of the open repositories (diagnostics, tests). */
  openRepositoryIds(): string[];
  /**
   * The git program state of an open repository (diagnostics, tests): whether it runs the current git program, its
   * running calls, and replaced CliRepos kept for listings that started on them. `null` when it is not open.
   */
  repositoryGit(repoId: string): { readonly current: boolean; readonly calls: number; readonly retired: number } | null;
  /** File writes running now (writes, renames, deletes, new folders), over all connections. */
  writesInFlight(): number;
  /**
   * Waits for the running file writes (also those that start meanwhile, up to `writeDrainMs`), then stops everything:
   * a quit never cuts off a page or diagram write that already reached the host (NFR-05, D-36).
   */
  dispose(): Promise<void>;
}

type Emit = <K extends keyof HostEvents & string>(event: K, payload: HostEvents[K]) => void;

interface Conn {
  readonly id: number;
  readonly purpose: HostConnectionInfo['purpose'];
  readonly windowId: number;
  readonly emit: Emit;
  rpc: Rpc<MainForHostApi, Record<string, never>, HostEvents>;
  /** Repositories this connection opened (reference counted per connection). */
  readonly opened: Set<string>;
  readonly watches: Set<string>;
  readonly cursors: Set<string>;
}

interface RepoEntry {
  readonly id: string;
  readonly location: RepoLocation;
  readonly fs: NodeFileSystem;
  readonly fsCaps: FsCaps;
  /** The repository on the current git program; replaced when the git program changes (see `acquire`). */
  repo: CliRepo;
  caps: GitCapabilities;
  /** Git program generation `repo` was opened with. */
  generation: number;
  /** Reopening with a new git program, while it runs. */
  switching: Promise<void> | null;
  /** Calls running on `repo` (a switch waits until there are none). */
  calls: number;
  /** Running calls and open listings per CliRepo (the current one and replaced ones still listing). */
  readonly uses: Map<CliRepo, number>;
  /** Replaced CliRepos with open listings: disposed when the last one ends. */
  readonly retired: Set<CliRepo>;
  /** The askpass environment of the repository's engines (its own token). */
  readonly env: Readonly<Record<string, string>> | undefined;
  /** `repo-change` forwarding of the current `repo`. */
  changes: Disposable;
  /** Connections that opened it. */
  readonly openers: Set<number>;
  /** Connections that receive `repo-change` (openers + every connection that used the id). */
  readonly subscribers: Set<number>;
  readonly watches: Map<string, { readonly conn: number; readonly handle: NodeWatchHandle }>;
  readonly disposables: Disposable[];
  readonly gitWatches: NodeWatchHandle[];
}

/** Git-dir content that never matters for change detection (objects/logs/…; IMPLEMENTATION 3.7). */
const GIT_DIR_IGNORES = ['objects/**', 'logs/**', 'lfs/**', 'hooks/**', 'modules/**', 'fsmonitor--daemon/**', 'rr-cache/**', 'worktrees/*/logs/**'];
const DEFAULT_PAGE = 1000;
const MAX_PAGE = 20_000;
const CURSOR_IDLE_MS = 120_000;
const MAX_PICKED_FILE_BYTES = 1024 * 1024 * 1024;
const WRITE_DRAIN_MS = 30_000;

/**
 * Pauses before a working-tree file is read again after another program held it: an image editor or a sync client
 * still writing it when the watcher reported the change (on Windows a sharing violation, `EBUSY` or `EPERM`). The
 * asset scheme reads a changed image right after the change (FR-REPO-09), and a failed read shows a broken image.
 */
export const LOCK_RETRY_MS: readonly number[] = [50, 150, 400];

/**
 * `read()`, again after each of `delays` while it fails because another program holds the file: `EBUSY`, and on Windows
 * `EPERM` (a sharing violation). Other failures, `EACCES` (no permission) among them, go through at once.
 */
export async function readWithLockRetry<T>(read: () => Promise<T>, o: { delays?: readonly number[]; windows?: boolean } = {}): Promise<T> {
  const delays = o.delays ?? LOCK_RETRY_MS;
  const windows = o.windows ?? process.platform === 'win32';
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (err) {
      const wait = delays[attempt];
      const errno = isGitEditError(err) ? (err as GitEditError).details?.['errno'] : undefined;
      const locked = errno === 'EBUSY' || (windows && errno === 'EPERM');
      if (wait === undefined || !locked) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Stable id of a repository root (lower-case on case-insensitive hosts). */
export function repoIdFor(root: string): string {
  const norm = resolvePath(root).replace(/\\/g, '/');
  const key = process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
  return createHash('sha256').update(key).digest('hex').slice(0, 20);
}

/** picomatch-style glob (`**`, `*`, `?`) relative to the root → RegExp. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      const atStart = i === 0 || glob[i - 1] === '/';
      i++;
      if (atStart && glob[i + 1] === '/') {
        re += '(?:.*/)?';
        i++;
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}

function globMatcher(globs: readonly string[] | undefined): (p: RelPath, kind: FileKind) => boolean {
  const res = (globs ?? []).map(globToRegExp);
  return (p, kind) => {
    if (p === '.git' || hasGitSegment(p)) return true;
    for (const r of res) if (r.test(p) || (kind === 'dir' && r.test(`${p}/`))) return true;
    return false;
  };
}

/** Async iterators behind paged calls (`cursor`), per connection, expired when idle. */
class Cursors {
  readonly #map = new Map<string, { iter: AsyncIterator<unknown>; conn: number; touched: number; peeked: IteratorResult<unknown> | null }>();
  readonly #timer: ReturnType<typeof setInterval>;
  constructor() {
    this.#timer = setInterval(() => {
      const now = Date.now();
      for (const [id, c] of this.#map) if (now - c.touched > CURSOR_IDLE_MS) this.drop(id);
    }, 30_000);
    (this.#timer as { unref?: () => void }).unref?.();
  }
  async page<T>(conn: Conn, cursor: string | null, start: () => AsyncIterable<T>, limit: number | undefined): Promise<{ items: T[]; cursor: string | null }> {
    const n = Math.min(Math.max(1, limit ?? DEFAULT_PAGE), MAX_PAGE);
    let id = cursor;
    let entry = id === null ? undefined : this.#map.get(id);
    if (id !== null && (!entry || entry.conn !== conn.id))
      throw new GitEditError('INVALID_ARGUMENT', 'This listing expired; start it again.', { details: { cursor: id } });
    if (!entry) {
      id = randomBytes(8).toString('hex');
      entry = { iter: start()[Symbol.asyncIterator](), conn: conn.id, touched: Date.now(), peeked: null };
      this.#map.set(id, entry);
      conn.cursors.add(id);
    }
    entry.touched = Date.now();
    const items: T[] = [];
    try {
      while (items.length < n) {
        const r = entry.peeked ?? (await entry.iter.next());
        entry.peeked = null;
        if (r.done) break;
        items.push(r.value as T);
      }
      if (items.length === n) entry.peeked = await entry.iter.next();
    } catch (err) {
      this.drop(id!);
      throw err;
    }
    if (items.length < n || entry.peeked?.done) {
      this.drop(id!);
      return { items, cursor: null };
    }
    return { items, cursor: id };
  }
  drop(id: string): void {
    const e = this.#map.get(id);
    if (!e) return;
    this.#map.delete(id);
    void e.iter.return?.().catch(() => {});
  }
  dispose(): void {
    clearInterval(this.#timer);
    for (const id of this.#map.keys()) this.drop(id);
  }
}

/**
 * The git that ships with the app in `dir` (Q-02), when there is one for this OS and architecture: `null` without a
 * folder (development builds that did not stage it, tests) or when its executable is missing.
 */
export async function findBundledGit(dir: string | undefined, os: OsId, log: (message: string, err?: unknown) => void): Promise<BundledGit | null> {
  if (!dir) return null;
  const layout = bundledGitLayout(dir, os, process.arch, process.env);
  if (!layout) return null;
  try {
    if ((await stat(layout.path)).isFile()) return layout;
  } catch (err) {
    log(`the git that ships with the app is missing (${layout.path}); only an installed git can be used`, err);
  }
  return null;
}

export function createHostCore(o: HostCoreOptions): HostCore {
  const log = o.log ?? ((m: string, e?: unknown) => console.error(`[host] ${m}`, e ?? ''));
  /** The GitHub account main handed over (FR-REPO-03); `null` while signed out. */
  let githubAccount: { readonly token: string; readonly login: string } | null = null;
  // Every git child with the askpass bridge gets a registration of its own; when git was handed the GitHub token, its
  // credential helpers forget it again once the child has ended (FR-REPO-03, NFR-07, see credential-runner.ts).
  const runner = createCredentialRunner(o.runner ?? createNodeProcessRunner({ loginShellPath: true }), {
    child: (env) => childAskpass(env),
    log,
  });
  const os: OsId = o.os ?? (process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux');
  /** The e2e slow-disk hook (`testFsDelayMs`): `{}` when it is off. */
  const slowDisk = o.testFsDelayMs ? { writeDelayMs: o.testFsDelayMs } : {};
  const appData: JsonAppDataStore = createJsonAppDataStore(join(o.userDataDir, 'app-data'), slowDisk);
  /** The host's private store (the chosen git program): no HostApi call reads or writes it. */
  const hostData: JsonAppDataStore = createJsonAppDataStore(join(o.userDataDir, 'host-data'), slowDisk);
  const httpFetch = o.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const checks = createChecksHost({
    dir: join(o.userDataDir, 'dictionaries'),
    fetch: httpFetch,
    links: o.linkTransport ?? createFetchTransport(httpFetch),
    appData,
    log: (m, e) => log(m, e),
    ...o.checks,
  });
  // "Download into repo" (F15): public websites only, like the link check (whose e2e test origins it may reach too).
  const testOrigins = o.checks?.allowPrivateAddresses;
  const downloadImage = createImageDownloader({
    transport: o.imageTransport ?? createFetchImageTransport(httpFetch),
    ...(Array.isArray(testOrigins) ? { allowPrivateOrigins: testOrigins } : {}),
  });
  const conns = new Map<number, Conn>();
  // AI (FR-AI-29, D-42): the keys main handed over (memory only; GitHub Copilot's is the user's GitHub token), GitHub
  // Copilot and Codex (runtimes downloaded on first sign-in, under `<userData>/ai`), the providers, whole-repository
  // reading and the MCP hub.
  const aiKeys = new Map<AiKeyProviderWire, { readonly value: string; readonly status: 'stored' | 'session' }>();
  const aiAccounts = createAccountProviders({
    dir: join(o.userDataDir, 'ai'),
    runtimesDir: aiRuntimesDir({ platform: process.platform, env: process.env, userDataDir: o.userDataDir }),
    fetch: httpFetch,
    clientVersion: o.appVersion ?? '0.0.0',
    log,
  });
  /** Which server the OpenAI-compatible key is for (`ai-key-origin.ts`): it goes to no other. */
  const keyOrigins = createKeyOrigins({
    read: () => hostData.get(AI_KEY_ORIGINS_KEY),
    write: (value) => hostData.set(AI_KEY_ORIGINS_KEY, value),
    log,
  });
  const aiProvider = createAiProvider({
    fetch: httpFetch,
    key: (provider) => aiKeys.get(provider)?.value ?? null,
    keyFor: (provider, origin) => keyOrigins.keyFor(provider, aiKeys.get(provider)?.value ?? null, origin),
    keyBoundTo: (provider) => keyOrigins.boundTo(provider, aiKeys.get(provider)?.value ?? null),
    accounts: aiAccounts,
    log,
  });
  const aiFiles = createAiFiles({
    git: async (root, args, signal) => {
      const g = await (await engine()).probe();
      const r = await runner.run(g.path, ['-C', root, ...args], {
        cwd: root,
        // No global pathspec settings: `git check-ignore` refuses them (exit 128), and AI reads no file git could not check.
        env: {
          ...bundledEnvFor(g.path),
          GIT_TERMINAL_PROMPT: '0',
          LANGUAGE: 'C',
          LC_ALL: 'C',
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_LITERAL_PATHSPECS: undefined,
          GIT_GLOB_PATHSPECS: undefined,
          GIT_NOGLOB_PATHSPECS: undefined,
          GIT_ICASE_PATHSPECS: undefined,
        },
        timeoutMs: 60_000,
        maxBuffer: 64 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      // stderr says when git could not read an ignore file (`ai-files.ts`), with `LC_ALL=C` in English.
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
    },
  });
  const mcpHub: McpHub | null =
    o.mcp === false
      ? null
      : createMcpHub({
          userDataDir: o.userDataDir,
          appVersion: o.appVersion ?? '0.0.0',
          ...(o.mcp?.pipe ? { pipe: o.mcp.pipe } : {}),
          log: (m, e) => log(m, e),
          toWindow: {
            event: (connId, event) => conns.get(connId)?.emit('mcp-event', event),
            request: (connId, requestId, request) => conns.get(connId)?.emit('mcp-request', { requestId, request }),
            cancel: (connId, requestId) => conns.get(connId)?.emit('mcp-cancel', { requestId }),
          },
        });
  const repos = new Map<string, RepoEntry>();
  const opening = new Map<string, Promise<RepoEntry>>();
  /** Worktree folders a branch delete is removing (by repo id): no window opens them meanwhile. */
  const removing = new Set<string>();
  const cursors = new Cursors();
  const tasks = new Map<string, { controller: AbortController; conn: number; kind: string }>();
  const pickedFiles = new Set<string>();
  /** Repository folders main granted (keys as {@link canonicalHostKey}, the same as main's); host-wide, so every connection may open them. */
  const repositoryFolders = new Set<string>();
  const credentials = new Map<string, { resolve: (a: CredentialAnswer | null) => void; targets: Conn[] }>();
  let connCounter = 0;
  let mainConn: Conn | null = null;
  let askpass: AskpassServer | null = null;
  /** Engine of the calls outside repositories (probe, inspect, discover, init, clone); rebuilt when the git program changes. */
  let baseEngine: CliGitEngine | null = null;
  /** Askpass environment of the base engine (registered once). */
  let baseEnv: Readonly<Record<string, string>> | undefined;
  /** The git program chosen in Settings (host store); `null` = found automatically. */
  let chosen: ChosenGit | null = null;
  /** The git that ships with the app, when this build has one (`bundledGitDir`). */
  let bundledGit: BundledGit | null = null;
  /** The environment the git at `path` needs: the bundled git's own (its exec path, system config, certificates), else none. */
  const bundledEnvFor = (path: string): Readonly<Record<string, string>> | undefined =>
    isBundledGit(path, bundledGit ?? undefined) ? gitEnv(bundledGit ?? undefined, undefined) : undefined;
  /** Bumped when the git program changes; repositories opened with an older one switch at their next call. */
  let generation = 0;
  /** Git program changes run one after the other. */
  let programChange: Promise<unknown> = Promise.resolve();
  /** Markers of operations GitEdit started, shared by every engine: a repository reopened for a new git keeps them. */
  const markers = new Map<string, OperationMarker>();
  /**
   * The conflicts GitEdit's `stash apply` left (their markers' labels), shared the same way and noted in the host store,
   * so they keep their labels after a restart (B4; read at start, before the first engine).
   */
  let stashConflicts: StoredStashConflicts = storedStashConflicts(hostData, new Map(), log);
  let disposed = false;

  // --- file writes in flight (NFR-05, D-36) -------------------------------------------------------------------------
  /** Running file writes, and how many per window (`onWrites`). */
  const writes = new Set<Promise<unknown>>();
  const writesPerWindow = new Map<number, number>();
  const countWrite = (windowId: number, delta: 1 | -1) => {
    const n = (writesPerWindow.get(windowId) ?? 0) + delta;
    if (n > 0) writesPerWindow.set(windowId, n);
    else writesPerWindow.delete(windowId);
    try {
      o.onWrites?.(windowId, n);
    } catch (err) {
      log('reporting file writes failed', err);
    }
  };
  /** Counts a file write of `conn` while it runs (a quit waits for it; main sees the window's renderer still writing). */
  const tracked = <T>(conn: Conn, write: () => Promise<T>): Promise<T> => {
    const p = (async () => write())();
    countWrite(conn.windowId, 1);
    const settled = p.then(
      () => {},
      () => {},
    );
    writes.add(settled);
    void settled.then(() => {
      writes.delete(settled);
      countWrite(conn.windowId, -1);
    });
    return p;
  };
  /** Waits until no file write runs (writes that start meanwhile too), at most `ms`; `false` when some still ran. */
  const drainWrites = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (writes.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(writes), new Promise<void>((r) => (timer = setTimeout(r, left)))]);
      clearTimeout(timer);
    }
    return true;
  };

  const trash = async (absPath: string) => {
    if (o.trash) return o.trash(absPath);
    if (!mainConn) throw new GitEditError('UNSUPPORTED', 'Moving to the trash is not available right now.');
    return mainConn.rpc.remote.trashItem(absPath);
  };

  // --- credentials (askpass) -----------------------------------------------------------------------------------------
  /** Renderer main-thread connections that should see a prompt for `repoId` (or for clones/inits when undefined). */
  const promptTargets = (repoId: string | undefined): Conn[] => {
    const all = [...conns.values()].filter((c) => c.purpose === 'host');
    let windows: Set<number>;
    if (repoId !== undefined) {
      const entry = repos.get(repoId);
      windows = new Set([...(entry?.subscribers ?? [])].map((id) => conns.get(id)?.windowId).filter((w): w is number => w !== undefined));
    } else {
      windows = new Set(
        [...tasks.values()]
          .filter((t) => t.kind === 'clone')
          .map((t) => conns.get(t.conn)?.windowId)
          .filter((w): w is number => w !== undefined),
      );
    }
    const targeted = all.filter((c) => windows.has(c.windowId));
    return targeted.length > 0 ? targeted : all;
  };

  const askUser = async (repoId: string | undefined, req: Omit<HostEvents['credential-request'], 'requestId'>): Promise<CredentialAnswer | null> => {
    const targets = promptTargets(repoId);
    if (targets.length === 0) return null;
    const requestId = randomBytes(12).toString('hex');
    const answer = await new Promise<CredentialAnswer | null>((resolve) => {
      const timer = setTimeout(() => finish(null), o.credentialTimeoutMs ?? 5 * 60_000);
      (timer as { unref?: () => void }).unref?.();
      const finish = (a: CredentialAnswer | null) => {
        if (!credentials.has(requestId)) return;
        clearTimeout(timer);
        credentials.delete(requestId);
        resolve(a);
      };
      credentials.set(requestId, { resolve: finish, targets });
      const payload = { requestId, ...req, ...(repoId !== undefined ? { repoId } : {}) };
      for (const c of targets) c.emit('credential-request', payload);
    });
    for (const c of targets) c.emit('credential-request-closed', { requestId });
    return answer;
  };

  /** The prompts of `repoId`'s git children (`undefined`: clones, inits); `handed` hears of each GitHub token answer. */
  const askpassCallbacks = (repoId: string | undefined, handed?: (c: GitCredential) => void): AskpassCallbacks => ({
    onCredentialRequest: async (r) => {
      // Signed in to GitHub (FR-REPO-03): when git prompts for github.com (its own credential helpers had nothing,
      // IMPLEMENTATION 3.7), it gets the account's login and token without asking the user.
      const account = githubAccount;
      const known = r.protocol === 'https' ? gitHubCredential(account, r) : null;
      if (known !== null) {
        const approved = gitHubApprovedCredential(account, r);
        if (approved && account) {
          handed?.(approved);
          // Noted before git gets it, so a host that ends before it erased git's copy leaves the next start a note.
          await noteHanded(account.token, repoId !== undefined ? repos.get(repoId)?.location.root : undefined);
        }
        return known;
      }
      const a = await askUser(repoId, { kind: r.field, prompt: r.prompt, host: r.host, url: r.url, ...(r.username ? { username: r.username } : {}) });
      return a && 'value' in a ? a.value : null;
    },
    onPassphrase: async (r) => {
      const a = await askUser(repoId, { kind: 'passphrase', prompt: r.prompt, keyPath: r.keyPath });
      return a && 'value' in a ? a.value : null;
    },
    onHostKey: async (r) => {
      const a = await askUser(repoId, {
        kind: 'host-key',
        prompt: r.prompt,
        host: r.host,
        ...(r.keyType ? { keyType: r.keyType } : {}),
        ...(r.fingerprint ? { fingerprint: r.fingerprint } : {}),
      });
      return a !== null && 'accept' in a && a.accept === true;
    },
    onOther: async (r) => {
      const a = await askUser(repoId, { kind: 'other', prompt: r.prompt });
      return a && 'value' in a ? a.value : null;
    },
  });

  /** The engines' askpass registrations: token → the repository whose prompts they carry (`undefined`: clones, inits). */
  const engineAskpass = new Map<string, string | undefined>();
  const askpassFor = (repoId: string | undefined) => {
    const reg = askpass?.register(askpassCallbacks(repoId));
    if (!reg) return null;
    engineAskpass.set(reg.token, repoId);
    return {
      env: reg.env,
      dispose: () => {
        engineAskpass.delete(reg.token);
        reg.dispose();
      },
    };
  };
  // --- the GitHub token in git's credential helpers (FR-REPO-03, NFR-07) ---------------------------------------------
  /** {@link GITHUB_HANDED_KEY} as stored (read at start; every change is written, in order). */
  let handedNote: HandedNote = NO_HANDED;
  /** Tokens pending in the note at start (a host that ended earlier did not erase them): erased when main hands one over. */
  const handedEarlier = new Set<string>();
  /** Tokens handed to git during this run. */
  const handedNow = new Set<string>();
  /** When each token was last handed to git in this run (a count of handings), so an erase that began earlier does not drop its note. */
  const lastHanded = new Map<string, number>();
  let handings = 0;
  const saveHanded = async (next: HandedNote) => {
    if (next === handedNote) return;
    handedNote = next;
    try {
      await hostData.set(GITHUB_HANDED_KEY, next.tokens.length > 0 ? next : undefined);
    } catch (err) {
      log('the note of the GitHub token git was given could not be written', err);
    }
  };
  const noteHanded = async (token: string, folder: string | undefined) => {
    const id = tokenId(token);
    handedNow.add(id);
    lastHanded.set(id, ++handings);
    await saveHanded(withHanded(handedNote, id, folder));
  };
  /**
   * Erases `account`'s token from git's credential helpers (`CredentialRunner.forget`): with the base engine's git and
   * environment in the user-data folder (the user's global and system helpers), in `folders` and in every folder git was
   * or is being handed it in during this run (helpers of that repository). No path, so `store` and `cache` match it on
   * any path. Only where the helpers still give the token for that login, so the user's own sign-in stays. `ok` is
   * `false` also when git could not be found: nothing was erased in the user-data folder, so the note stays.
   */
  const forgetGitHub = async (account: { readonly token: string; readonly login: string }, folders: readonly string[]): Promise<Forgotten> => {
    let base: RejectPlace | null = null;
    try {
      const g = await (await engine()).probe();
      base = { command: g.path, cwd: o.userDataDir, env: { ...GIT_SCRUBBED_ENV, ...bundledEnvFor(g.path), ...baseEnv, ...GIT_STABLE_ENV } };
    } catch (err) {
      log('git is not available; its credential helpers cannot forget the GitHub sign-in in the user-data folder', err);
    }
    const places = base ? [base, ...folders.map((cwd) => ({ ...base, cwd }))] : [];
    const r = await runner.forget(account.token, [{ protocol: 'https', host: 'github.com', username: account.login, password: account.token }], places);
    return { ok: r.ok && base !== null, after: r.after };
  };
  /** Note changes that wait for the erase after the git commands that ran at a Sign out ({@link whenForgotten}). */
  const noting = new Set<Promise<void>>();
  /**
   * Runs `then` (a change of the note) once `forgot`'s erase succeeded, also the one after the git commands running at
   * that time: a command the host handed the token to stores it when it ends, and when that erase does not take (a
   * `store` file still locked, the host ending first), the note has to keep the token. At once when no command was
   * running; else in the background, since Sign out does not wait for a push to end.
   */
  const whenForgotten = async (forgot: Forgotten, then: () => Promise<void>): Promise<void> => {
    if (!forgot.ok) return;
    if (forgot.after === null) return then();
    const p = forgot.after
      .then((ok) => (ok ? then() : undefined))
      .catch((err: unknown) => log('the note of the GitHub token git was given could not be updated', err));
    noting.add(p);
    void p.finally(() => noting.delete(p));
  };
  /** The noted folders that are still there (a reject in a missing folder cannot start). */
  const existingFolders = async (folders: readonly string[]): Promise<string[]> => {
    const found = await Promise.all(folders.map(async (f) => ((await stat(f).catch(() => null))?.isDirectory() ? f : null)));
    return found.filter((f): f is string => f !== null);
  };

  /** One git child's own registration (the runner swaps it in for its engine's), recording the GitHub token answers. */
  const childAskpass = (env: Readonly<Record<string, string | undefined>> | undefined): ChildAskpass | null => {
    const engineToken = env?.[ASKPASS_TOKEN_VAR];
    if (!askpass || engineToken === undefined || !engineAskpass.has(engineToken)) return null;
    const handed: GitCredential[] = [];
    const reg = askpass.register(askpassCallbacks(engineAskpass.get(engineToken), (c) => handed.push(c)));
    return { token: reg.token, handed, dispose: reg.dispose };
  };

  // --- engines --------------------------------------------------------------------------------------------------------
  const openFileSystem = (root: string) => createNodeFileSystem({ root, ...slowDisk });
  const makeEngine = (env: Readonly<Record<string, string>> | undefined, gitPath: string | undefined) =>
    createCliGitEngine({
      runner,
      openFileSystem,
      os,
      cwd: o.userDataDir,
      markers,
      stashConflicts,
      ...(gitPath ? { gitPath } : {}),
      ...(bundledGit ? { bundledGit } : {}),
      ...(env ? { env } : {}),
      ...(o.catFileIdleMs !== undefined ? { catFileIdleMs: o.catFileIdleMs } : {}),
    });
  /** The chosen git program first (never `settings.gitPath` from the renderer's app data), else discovery. */
  const buildBaseEngine = () => {
    baseEngine = makeEngine(baseEnv, chosen?.path ?? o.gitPath);
  };

  const ready = (async () => {
    await mkdir(o.userDataDir, { recursive: true });
    chosen = await readChosenGit(hostData, os).catch((err: unknown) => {
      log('the chosen git program could not be read; using the one found automatically', err);
      return null;
    });
    handedNote = await readHandedNote(hostData).catch((err: unknown) => {
      log('the note of the GitHub token git was given could not be read', err);
      return NO_HANDED;
    });
    for (const id of handedNote.pending) handedEarlier.add(id);
    // Unreadable (a damaged note reads as none): kept in memory only, so this run's writes do not drop the others'.
    const noted = await readStashConflicts(hostData).catch((err: unknown) => {
      log('the noted conflicts of put-back changes could not be read; every marker line in them counts', err);
      return null;
    });
    stashConflicts = storedStashConflicts(noted ? hostData : null, noted ?? new Map<string, StashConflictMarker>(), log);
    bundledGit = await findBundledGit(o.bundledGitDir, os, log);
    if (o.askpass !== false && o.askpass) {
      try {
        askpass = await startAskpassServer({ dir: join(o.userDataDir, 'askpass'), nodePath: o.askpass.nodePath, log: (m) => log(m) });
      } catch (err) {
        log('askpass server could not start; credential prompts are disabled', err);
      }
    }
    baseEnv = askpassFor(undefined)?.env;
    buildBaseEngine();
    if (mcpHub) await mcpHub.start().catch((err: unknown) => log('the MCP server could not start; AI tools cannot connect', err));
  })();
  ready.catch((err: unknown) => log('host setup failed', err));

  /** The base engine, its git program generation and the chosen program, read together. */
  const current = async (): Promise<{ eng: CliGitEngine; gen: number; chosenPath: string | null }> => {
    await ready;
    if (!baseEngine) throw new GitEditError('INTERNAL', 'The git engine is not available.');
    return { eng: baseEngine, gen: generation, chosenPath: chosen?.path ?? null };
  };
  const engine = async (): Promise<CliGitEngine> => (await current()).eng;

  /** The executable for per-repository engines: the base engine's (cached) probe result when supported, so they do not search again. */
  const repoGitPath = async (eng: CliGitEngine): Promise<string | undefined> => {
    const probed = await eng.probe();
    return probed.supported ? probed.path : undefined;
  };

  // --- the git program (Settings > Git) ------------------------------------------------------------------------------
  const programState = async (): Promise<GitProgramState> => {
    const { eng, chosenPath } = await current();
    try {
      const g = await eng.probe();
      // The one chosen in Settings stays "chosen" also when it is the bundled git (which then runs with its environment).
      const source = chosenPath !== null && g.path === chosenPath ? 'chosen' : g.source === 'bundled' ? 'bundled' : 'found';
      return { inUse: { path: g.path, version: g.version, source, supported: g.supported }, chosenPath };
    } catch (err) {
      if (isGitEditError(err, 'GIT_NOT_FOUND')) return { inUse: null, chosenPath };
      throw err;
    }
  };

  /**
   * Keeps the choice (`null` = found automatically) in the host store, then switches: a new base engine at once, open
   * repositories at their next call (`acquire`). Every renderer window gets the new state (`git-program`). Changes run
   * one at a time; nothing changes when storing fails.
   */
  const changeGitProgram = (next: ChosenGit | null): Promise<GitProgramState> => {
    const run = async () => {
      await ready;
      // Already automatic ("Reset all settings…" asks too): nothing to switch.
      if (next === null && chosen === null) return programState();
      if (next) await hostData.set(GIT_PROGRAM_KEY, next);
      else await hostData.delete(GIT_PROGRAM_KEY);
      chosen = next;
      generation++;
      buildBaseEngine();
      const state = await programState();
      for (const c of conns.values()) if (c.purpose === 'host') c.emit('git-program', state);
      return state;
    };
    const p = programChange.then(run, run);
    programChange = p.catch(() => {});
    return p;
  };

  // --- repositories ---------------------------------------------------------------------------------------------------
  const getRepo = (repoId: string, conn: Conn): RepoEntry => {
    const entry = repos.get(repoId);
    if (!entry) throw new GitEditError('NO_REPOSITORY', 'This repository is not open (it was closed or the app restarted).', { details: { repoId } });
    entry.subscribers.add(conn.id);
    return entry;
  };

  /** Forwards the `RepoChange`s of the entry's current CliRepo as `repo-change`. */
  const forwardChanges = (entry: RepoEntry, repo: CliRepo): Disposable =>
    repo.onDidChange((change) => {
      if (entry.repo !== repo) return;
      for (const cid of entry.subscribers) conns.get(cid)?.emit('repo-change', { repoId: entry.id, change });
    });

  /** Reopens a repository with the current git program; the replaced CliRepo lives on until its listings end. */
  const switchGit = async (entry: RepoEntry): Promise<void> => {
    const { eng, gen } = await current();
    const repo = await makeEngine(entry.env, await repoGitPath(eng)).open(entry.location);
    if (disposed || repos.get(entry.id) !== entry) {
      repo.dispose();
      return;
    }
    const old = entry.repo;
    // Change detection goes on from what the old CliRepo last reported: a change it saw but had not reported yet (its
    // debounce runs when it is replaced) is reported by the new one instead of being lost.
    repo.continueChangesFrom(old);
    entry.changes.dispose();
    entry.repo = repo;
    entry.caps = repo.caps;
    entry.generation = gen;
    entry.changes = forwardChanges(entry, repo);
    if (entry.uses.get(old)) entry.retired.add(old);
    else old.dispose();
    void repo.refresh().catch((err: unknown) => log('checking the repository after switching the git program failed', err));
  };

  /**
   * The CliRepo for one call (`listing: false`) or paged listing, counted until {@link releaseRepo}. After the git
   * program changed, the repository is first reopened with the new one (IMPLEMENTATION 3.7), unless calls are still
   * running on it: two CliRepos do not share a write queue, so this call then keeps the current one and the first call
   * after them switches. Listings are reads: they do not hold a switch back and finish on the CliRepo they started on.
   * A failing switch (no usable git any more) rejects the call; the next call tries again.
   */
  const acquire = async (entry: RepoEntry, listing: boolean): Promise<CliRepo> => {
    if (entry.switching) await entry.switching;
    if (entry.generation !== generation && entry.calls === 0 && repos.get(entry.id) === entry) {
      entry.switching ??= switchGit(entry).finally(() => {
        entry.switching = null;
      });
      await entry.switching;
    }
    // Counted in the same turn as it is read, so a switch cannot start or dispose it before the call runs.
    const repo = entry.repo;
    entry.uses.set(repo, (entry.uses.get(repo) ?? 0) + 1);
    if (!listing) entry.calls++;
    return repo;
  };

  const releaseRepo = (entry: RepoEntry, repo: CliRepo, listing: boolean) => {
    // No switch happens while calls run, so a call always ends on the current `repo`.
    if (!listing) entry.calls--;
    const n = (entry.uses.get(repo) ?? 1) - 1;
    if (n > 0) {
      entry.uses.set(repo, n);
      return;
    }
    entry.uses.delete(repo);
    if (entry.retired.delete(repo)) repo.dispose();
  };

  const withRepo = async <T>(entry: RepoEntry, fn: (repo: CliRepo) => T | Promise<T>): Promise<T> => {
    const repo = await acquire(entry, false);
    try {
      return await fn(repo);
    } finally {
      releaseRepo(entry, repo, false);
    }
  };

  /** A paged listing (cursor) keeps its CliRepo until it ends, so a switch never closes it underneath. */
  async function* held<T>(entry: RepoEntry, list: (repo: CliRepo) => AsyncIterable<T>): AsyncGenerator<T> {
    const repo = await acquire(entry, true);
    try {
      yield* list(repo);
    } finally {
      releaseRepo(entry, repo, true);
    }
  }

  const openEntry = async (location: RepoLocation): Promise<RepoEntry> => {
    const id = repoIdFor(location.root);
    if (removing.has(id)) throw new GitEditError('CONFLICT', 'This folder is being removed.', { details: { path: location.root, reason: 'removing' } });
    const existing = repos.get(id);
    if (existing) return existing;
    const pending = opening.get(id);
    if (pending) return pending;
    const p = (async () => {
      const { eng, gen } = await current();
      const gitPath = await repoGitPath(eng);
      // One engine per repository: its own askpass token attributes credential prompts to this repository.
      const reg = askpassFor(id);
      let repo: CliRepo;
      let fs: NodeFileSystem;
      try {
        [repo, fs] = await Promise.all([
          makeEngine(reg?.env, gitPath).open(location),
          createNodeFileSystem({ root: location.root, probe: true, probeDir: location.gitDir, trash, ...slowDisk }),
        ]);
      } catch (err) {
        reg?.dispose();
        throw err;
      }
      const entry: RepoEntry = {
        id,
        location,
        fs,
        fsCaps: fs.caps,
        repo,
        caps: repo.caps,
        generation: gen,
        switching: null,
        calls: 0,
        uses: new Map(),
        retired: new Set(),
        env: reg?.env,
        changes: { dispose() {} },
        openers: new Set(),
        subscribers: new Set(),
        watches: new Map(),
        disposables: reg ? [reg] : [],
        gitWatches: [],
      };
      entry.changes = forwardChanges(entry, repo);
      // The git-dir watcher (FR-GIT-13): HEAD, index, refs, state files, locks → repo.ingestGitDirEvents.
      const dirs = location.commonDir !== location.gitDir ? [location.gitDir, location.commonDir] : [location.gitDir];
      for (const dir of dirs) {
        try {
          const handle = await createNodeWatcher(dir, { readyProbe: false, batchMs: o.gitDirBatchMs ?? 50 }).watch(
            { ignore: GIT_DIR_IGNORES, gitDir: false },
            (batch) => {
              const events: { type: 'create' | 'update' | 'delete'; path: string }[] = [];
              for (const e of batch) {
                if (e.type === 'overflow') void entry.repo.refresh().catch(() => {});
                else events.push({ type: e.type, path: join(dir, e.path) });
              }
              if (events.length) entry.repo.ingestGitDirEvents(events);
            },
          );
          entry.gitWatches.push(handle);
        } catch (err) {
          log(`git-dir watcher for ${dir} failed; changes are detected on refresh only`, err);
        }
      }
      // A note of conflicts put back is dropped once none is left (sorted out in a terminal while the app was closed): ask.
      if (stashConflicts.get(location.gitDir)) void repo.conflicts().catch(() => {});
      repos.set(id, entry);
      return entry;
    })();
    opening.set(id, p);
    try {
      return await p;
    } finally {
      opening.delete(id);
    }
  };

  const disposeEntry = async (entry: RepoEntry) => {
    repos.delete(entry.id);
    for (const w of entry.watches.values()) await w.handle.close().catch(() => {});
    entry.watches.clear();
    for (const w of entry.gitWatches) await w.close().catch(() => {});
    entry.changes.dispose();
    for (const d of entry.disposables) d.dispose();
    entry.repo.dispose();
    for (const r of entry.retired) r.dispose();
    entry.retired.clear();
  };

  const release = async (entry: RepoEntry, conn: Conn) => {
    entry.openers.delete(conn.id);
    conn.opened.delete(entry.id);
    if (entry.openers.size === 0) await disposeEntry(entry);
  };

  const stopWatch = async (watchId: string) => {
    for (const entry of repos.values()) {
      const w = entry.watches.get(watchId);
      if (!w) continue;
      entry.watches.delete(watchId);
      conns.get(w.conn)?.watches.delete(watchId);
      await w.handle.close().catch(() => {});
    }
  };

  // --- tasks ------------------------------------------------------------------------------------------------------------
  const runHostTask = async <T>(
    conn: Conn,
    taskId: string,
    kind: string,
    outer: AbortSignal | undefined,
    fn: (signal: AbortSignal, progress: (p: Omit<HostEvents['task-progress'], 'taskId'>) => void) => Promise<T>,
  ): Promise<T> => {
    if (tasks.has(taskId)) throw new GitEditError('INVALID_ARGUMENT', `A task with id "${taskId}" is already running.`);
    const controller = new AbortController();
    const onAbort = () => controller.abort(new GitEditError('CANCELLED', 'The operation was cancelled.'));
    if (outer?.aborted) onAbort();
    else outer?.addEventListener('abort', onAbort, { once: true });
    tasks.set(taskId, { controller, conn: conn.id, kind });
    try {
      return await fn(controller.signal, (p) => conn.emit('task-progress', { taskId, ...p }));
    } finally {
      outer?.removeEventListener('abort', onAbort);
      tasks.delete(taskId);
    }
  };

  const remoteProgress = (emit: (p: Omit<HostEvents['task-progress'], 'taskId'>) => void) => (p: { phase: string; percent?: number; message: string }) =>
    emit({ phase: p.phase, message: p.message, ...(p.percent !== undefined ? { fraction: Math.max(0, Math.min(1, p.percent / 100)) } : {}) });

  // --- folders ----------------------------------------------------------------------------------------------------------
  const inspectFolder = async (absPath: string): Promise<FolderInspection> => {
    const abs = resolvePath(absPath);
    let isDirectory = false;
    let exists = false;
    try {
      const st = await stat(abs);
      exists = true;
      isDirectory = st.isDirectory();
    } catch {
      // missing
    }
    const base: FolderInspection = {
      absPath: abs,
      exists,
      isDirectory,
      repository: null,
      displayName: basename(abs) || abs,
      originUrl: null,
      hasRepoConfig: false,
    };
    if (!isDirectory) return base;
    const eng = await engine();
    const repository = await eng.discover(abs);
    if (!repository) return base;
    let originUrl: string | null = null;
    try {
      const g = await eng.probe();
      const r = await runner.run(g.path, ['-C', repository.root, 'config', '--get', 'remote.origin.url'], {
        cwd: repository.root,
        env: { ...bundledEnvFor(g.path), GIT_TERMINAL_PROMPT: '0', LANGUAGE: 'C', LC_ALL: 'C', GIT_DIR: undefined, GIT_WORK_TREE: undefined },
        timeoutMs: 10_000,
      });
      originUrl = r.exitCode === 0 ? new TextDecoder().decode(r.stdout).trim() || null : null;
    } catch {
      originUrl = null;
    }
    let hasRepoConfig = false;
    try {
      // A config of more than a megabyte is not used (`MAX_CONFIG_FILE_BYTES`), so it is not read here either.
      const file = join(repository.root, '.gitedit', 'config.yml');
      if ((await stat(file)).size <= MAX_CONFIG_FILE_BYTES) {
        // A byte order mark before the first key is no reason to miss it.
        const text = (await readFile(file, 'utf8')).replace(/^﻿/, '');
        hasRepoConfig = /^spaces\s*:/m.test(text);
      }
    } catch {
      hasRepoConfig = false;
    }
    // Neither the address nor the name made from it leaves the host with a password or token in it (NFR-07).
    const shownUrl = originUrl === null ? null : withoutUrlCredentials(originUrl);
    return {
      ...base,
      repository,
      displayName: displayNameFor(shownUrl, repository.root),
      originUrl: shownUrl,
      hasRepoConfig,
    };
  };

  /** NFR-07 (SEC-02): open, init and clone only in folders main granted (a dialog result or a folder the user confirmed). */
  const requireGrantedFolder = (abs: string, action: 'open' | 'init' | 'clone') => {
    if (repositoryFolders.has(canonicalHostKey(abs))) return;
    const message =
      action === 'open'
        ? 'GitEdit.md opens only folders you chose or confirmed. Choose the folder again.'
        : action === 'init'
          ? 'GitEdit.md creates repositories only in folders you chose or confirmed. Choose the folder again.'
          : 'GitEdit.md clones only into folders you chose or confirmed. Choose the destination again.';
    throw new GitEditError('PERMISSION_DENIED', message, { details: { path: abs } });
  };

  // --- the API per connection ---------------------------------------------------------------------------------------------
  const apiFor = (conn: Conn): HostMainApi => {
    const fsOf = (repoId: string) => getRepo(repoId, conn).fs;
    /** Runs `fn` on the repository's CliRepo (on the current git program; see `acquire`). */
    const onRepo = async <T>(repoId: string, fn: (repo: CliRepo) => T | Promise<T>): Promise<T> => withRepo(getRepo(repoId, conn), fn);
    /** (v9) `app-data-changed` to every other window (renderer main-thread connections). */
    const appDataChanged = (key: string) => {
      for (const c of conns.values()) if (c.purpose === 'host' && c.windowId !== conn.windowId) c.emit('app-data-changed', { key });
    };
    return {
      ...createPingHandler('host'),

      // repositories
      async probeGit() {
        return (await engine()).probe();
      },
      gitProgram: () => programState(),
      useAutomaticGit: () => changeGitProgram(null),
      inspectFolder,
      async initRepository(absPath, opts) {
        const abs = resolvePath(absPath);
        requireGrantedFolder(abs, 'init');
        return (await engine()).init(abs, opts);
      },
      async cloneRepository(taskId, url, absDest, opts) {
        const dest = resolvePath(absDest);
        requireGrantedFolder(dest, 'clone');
        const eng = await engine();
        return runHostTask(conn, taskId, 'clone', opts?.signal, async (signal, emit) => {
          const task = eng.clone(url, dest, { signal });
          let logged = 0;
          const off = task.progress.subscribe((p: TaskProgress) => {
            const lines = p.log ?? [];
            for (const line of lines.slice(Math.min(logged, lines.length))) emit({ line });
            logged = lines.length;
            emit({
              ...(p.phase !== undefined ? { phase: p.phase } : {}),
              ...(p.message !== undefined ? { message: p.message } : {}),
              ...(p.completed !== undefined ? { completed: p.completed } : {}),
              ...(p.total !== undefined ? { total: p.total } : {}),
              ...(p.total ? { fraction: Math.min(1, (p.completed ?? 0) / p.total) } : {}),
            });
          });
          try {
            return await task.result;
          } finally {
            off();
          }
        });
      },
      async openRepository(absRoot) {
        const abs = resolvePath(absRoot);
        requireGrantedFolder(abs, 'open');
        const eng = await engine();
        const location = await eng.discover(abs);
        if (!location) throw new GitEditError('NOT_A_REPOSITORY', 'This folder is not a git repository.', { details: { path: absRoot } });
        if (location.isBare) throw new GitEditError('UNSUPPORTED', 'Bare repositories have no working tree to edit.', { details: { path: location.root } });
        const entry = await openEntry(location);
        if (disposed) throw new GitEditError('RPC_CLOSED', 'The host is shutting down.');
        if (conn.rpc.closed) {
          // The caller went away while the repository opened: do not keep it alive for nobody.
          if (entry.openers.size === 0) await disposeEntry(entry);
          throw new GitEditError('RPC_CLOSED', 'The connection closed while the repository opened.');
        }
        entry.openers.add(conn.id);
        entry.subscribers.add(conn.id);
        conn.opened.add(entry.id);
        return { repoId: entry.id, location: entry.location, caps: entry.caps, fsCaps: entry.fsCaps };
      },
      async closeRepository(repoId) {
        const entry = repos.get(repoId);
        if (entry && conn.opened.has(repoId)) await release(entry, conn);
      },

      // file system
      fsStat: async (repoId, path) => fsOf(repoId).stat(path),
      fsStatMany: async (repoId, paths) => fsOf(repoId).statMany(paths),
      fsReadFile: async (repoId, path, opts) => fsOf(repoId).readFile(path, opts?.signal ? { signal: opts.signal } : undefined),
      fsReadMany: async (repoId, paths, opts) => [...(await fsOf(repoId).readMany(paths, opts)).entries()],
      fsWriteFile: async (repoId, path, bytes, opts) => tracked(conn, () => fsOf(repoId).writeFile(path, bytes, opts)),
      fsReadDir: async (repoId, path) => fsOf(repoId).readDir(path),
      async fsWalk(repoId, path, opts) {
        const fs = fsOf(repoId);
        const ignore = globMatcher(opts.ignore);
        if (!opts.includeDirs) {
          const r = await cursors.page(conn, opts.cursor, () => fs.walk(path, { ignore }), opts.limit);
          return { paths: r.items, cursor: r.cursor };
        }
        // With folders: classify each yielded path (stat is cheap next to the walk itself).
        const r = await cursors.page(
          conn,
          opts.cursor,
          async function* () {
            for await (const p of fs.walk(path, { ignore, includeDirs: true })) {
              const st = await fs.stat(p);
              yield [p, st?.kind === 'dir' ? 'dir' : 'file'] as const;
            }
          },
          opts.limit,
        );
        return { paths: r.items.map((x) => x[0]), kinds: r.items.map((x) => x[1] as FileKind), cursor: r.cursor };
      },
      fsMkdir: async (repoId, path, opts) => tracked(conn, () => fsOf(repoId).mkdir(path, opts)),
      fsRename: async (repoId, from, to, opts) => tracked(conn, () => fsOf(repoId).rename(from, to, opts)),
      fsRemove: async (repoId, path, opts) => tracked(conn, () => fsOf(repoId).remove(path, opts)),
      fsTrueCase: async (repoId, path) => fsOf(repoId).trueCase(path),

      async watchStart(repoId, opts) {
        const entry = getRepo(repoId, conn);
        const watchId = randomBytes(8).toString('hex');
        const watcher = createNodeWatcher(entry.location.root, { gitDir: entry.location.gitDir, commonDir: entry.location.commonDir });
        const handle = await watcher.watch({ ignore: opts.ignore, gitDir: opts.gitDir === true }, (events) => {
          if (entry.watches.has(watchId)) conn.emit('fs-events', { watchId, repoId, events });
        });
        if (!repos.has(repoId) || conn.rpc.closed) {
          await handle.close();
          throw new GitEditError('NO_REPOSITORY', 'The repository was closed while the watch started.');
        }
        entry.watches.set(watchId, { conn: conn.id, handle });
        conn.watches.add(watchId);
        return { watchId };
      },
      async watchStop(watchId) {
        if (conn.watches.has(watchId)) await stopWatch(watchId);
      },

      // git
      gitSnapshot: (repoId) => onRepo(repoId, (r) => r.snapshot()),
      gitIdentity: (repoId) => onRepo(repoId, (r) => r.identity()),
      gitOperation: (repoId) => onRepo(repoId, (r) => r.operation()),
      gitStatus: (repoId, opts) => onRepo(repoId, (r) => r.status(opts)),
      gitStage: (repoId, paths) => onRepo(repoId, (r) => r.stage(paths)),
      gitUnstage: (repoId, paths) => onRepo(repoId, (r) => r.unstage(paths)),
      gitDiscard: (repoId, paths) => onRepo(repoId, (r) => r.discard(paths)),
      gitMove: (repoId, from, to) => onRepo(repoId, (r) => r.move(from, to)),
      gitRecordMoves: (repoId, moves) => onRepo(repoId, (r) => r.recordMoves(moves)),
      async gitIndexEntries(repoId, opts) {
        const entry = getRepo(repoId, conn);
        const r = await cursors.page(conn, opts.cursor, () => held(entry, (repo) => repo.indexEntries(opts.prefix)), opts.limit);
        return { entries: r.items, cursor: r.cursor };
      },
      gitResolve: (repoId, rev) => onRepo(repoId, (r) => r.resolve(rev)),
      gitReadBlob: (repoId, rev, path, o) => onRepo(repoId, (r) => r.readBlob(rev, path, { filters: o?.filters === true })),
      gitReadBlobs: (repoId, oids, opts) =>
        onRepo(repoId, async (repo) => {
          const out: [string, Uint8Array][] = [];
          for await (const pair of repo.readBlobs(oids, opts)) out.push(pair);
          return out;
        }),
      gitLog: (repoId, opts) =>
        onRepo(repoId, async (repo) => {
          const limit = Math.min(opts.limit ?? 100, MAX_PAGE);
          if (repo.logPage) return repo.logPage({ ...opts, limit });
          const items = [];
          for await (const c of repo.log({ ...opts, limit })) items.push(c);
          return { items, cursor: null };
        }),
      gitDiffTrees: (repoId, a, b, opts) => onRepo(repoId, (r) => r.diffTrees(a, b, opts)),
      gitMergeBase: (repoId, a, b) => onRepo(repoId, (r) => r.mergeBase(a, b)),
      gitCountCommits: (repoId, from, to) => onRepo(repoId, (r) => r.countCommits(from, to)),
      gitCommit: (repoId, taskId, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts;
          return runHostTask(conn, taskId, 'commit', outer, (signal, emit) => repo.commit({ ...rest, signal, onOutput: (line) => emit({ line }) }));
        }),
      gitBranches: (repoId, opts) => onRepo(repoId, (r) => r.branches(opts)),
      gitTags: (repoId) => onRepo(repoId, (r) => r.tags()),
      gitCreateBranch: (repoId, name, start) => onRepo(repoId, (r) => r.createBranch(name, start)),
      gitDeleteBranch: (repoId, name, opts) =>
        onRepo(repoId, async (r) => {
          if (!opts?.removeWorktree) return r.deleteBranch(name, opts);
          // The renderer names no folder: the one removed is the worktree git has the branch checked out in. Never one
          // a window shows or is opening, and none opens it while it goes (`removing`, checked by `openEntry`).
          const w = (await r.worktrees()).find((x) => x.branch === name && !x.missing);
          const id = w ? repoIdFor(w.path) : null;
          if (!w || !id) return r.deleteBranch(name, opts);
          if (removing.has(id) || opening.has(id) || repos.get(id)?.openers.size) {
            throw new GitEditError('CONFLICT', `${w.path} is open in a GitEdit.md window. Close that window first.`, {
              details: { path: w.path, reason: 'open' },
            });
          }
          removing.add(id);
          try {
            return await r.deleteBranch(name, opts);
          } finally {
            removing.delete(id);
          }
        }),
      gitCheckout: (repoId, taskId, target, opts) =>
        onRepo(repoId, (repo) =>
          runHostTask(conn, taskId, 'checkout', opts.signal, (signal) => repo.checkout(target, { localChanges: opts.localChanges, signal })),
        ),
      // Remote URLs leave the host without a password or token in them (`withoutUrlCredentials`, `@gitedit/git/hosts`).
      gitRemotes: (repoId) =>
        onRepo(repoId, async (r) =>
          (await r.remotes()).map((x) => ({ ...x, fetchUrl: withoutUrlCredentials(x.fetchUrl), pushUrl: withoutUrlCredentials(x.pushUrl) })),
        ),
      gitFetch: (repoId, taskId, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts ?? {};
          return runHostTask(conn, taskId, 'fetch', outer, (signal, emit) => repo.fetch({ ...rest, signal, onProgress: remoteProgress(emit) }));
        }),
      gitPull: (repoId, taskId, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts;
          return runHostTask(conn, taskId, 'pull', outer, (signal, emit) => repo.pull({ ...rest, signal, onProgress: remoteProgress(emit) }));
        }),
      gitPush: (repoId, taskId, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts ?? {};
          return runHostTask(conn, taskId, 'push', outer, (signal, emit) => repo.push({ ...rest, signal, onProgress: remoteProgress(emit) }));
        }),
      gitDeleteRemoteBranch: (repoId, taskId, name, opts) =>
        onRepo(repoId, (repo) =>
          runHostTask(conn, taskId, 'push', opts?.signal, (signal, emit) => repo.deleteRemoteBranch(name, { signal, onProgress: remoteProgress(emit) })),
        ),
      gitStashPush: (repoId, message, opts) => onRepo(repoId, (r) => r.stashPush(message, opts)),
      gitStashPop: (repoId, oid) => onRepo(repoId, (r) => r.stashPop(oid)),
      gitMergeTree: (repoId, ours, theirs) => onRepo(repoId, (r) => r.mergeTree(ours, theirs)),
      gitMerge: (repoId, taskId, theirs, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts ?? {};
          return runHostTask(conn, taskId, 'merge', outer, (signal) => repo.merge(theirs, { ...rest, signal }));
        }),
      gitConflicts: (repoId) => onRepo(repoId, (r) => r.conflicts()),
      gitConflictMarkerSizes: (repoId, paths, opts) => onRepo(repoId, async (r) => [...(await r.conflictMarkerSizes(paths, opts))]),
      gitResolve3: (repoId, path, resolution) => onRepo(repoId, (r) => r.resolve(path, resolution)),
      gitContinueOperation: (repoId, taskId, opts) =>
        onRepo(repoId, (repo) => {
          const { signal: outer, ...rest } = opts ?? {};
          return runHostTask(conn, taskId, 'continue', outer, (signal, emit) =>
            repo.continueOperation({ ...rest, signal, onOutput: (line) => emit({ line }) }),
          );
        }),
      gitAbortOperation: (repoId) => onRepo(repoId, (r) => r.abortOperation()),
      async gitListTree(repoId, rev, opts) {
        const entry = getRepo(repoId, conn);
        const r = await cursors.page(conn, opts.cursor, () => held(entry, (repo) => repo.listTree(rev, opts.prefix)), opts.limit);
        return { entries: r.items, cursor: r.cursor };
      },
      gitConfig: (repoId, key) => onRepo(repoId, (r) => r.config(key)),
      gitStashes: (repoId) => onRepo(repoId, (r) => r.stashes()),
      gitStashApply: (repoId, oid) => onRepo(repoId, (r) => r.stashApply(oid)),
      gitStashDrop: (repoId, oid) => onRepo(repoId, (r) => r.stashDrop(oid)),
      gitRestore: (repoId, paths, opts) => onRepo(repoId, (r) => r.restore(paths, opts)),
      gitRemoteUrl: (repoId, remote) =>
        onRepo(repoId, async (r) => {
          const url = await r.remoteUrl(remote);
          return url === null ? null : withoutUrlCredentials(url);
        }),
      gitBlame: (repoId, rev, path) => onRepo(repoId, (r) => r.blame(rev, path)),
      gitRefresh: (repoId) => onRepo(repoId, (r) => r.refresh()),
      gitPruneWorktrees: (repoId) => onRepo(repoId, (r) => r.pruneWorktrees()),

      // tasks and credentials
      async taskCancel(taskId) {
        const t = tasks.get(taskId);
        if (t && (t.conn === conn.id || conn.purpose === 'electron-main')) t.controller.abort(new GitEditError('CANCELLED', 'The operation was cancelled.'));
      },
      async answerCredentialRequest(requestId, answer) {
        const pending = credentials.get(requestId);
        if (!pending || !pending.targets.includes(conn)) return;
        pending.resolve('cancel' in answer ? null : answer);
      },

      // app data. (v9) The other windows keep values of their own in memory (settings, the recent repositories): they
      // hear of every write so they read the key again instead of writing their older copy over it.
      async appDataSet(key, value) {
        await appData.set(key, value);
        appDataChanged(key);
      },
      async appDataDelete(key) {
        await appData.delete(key);
        appDataChanged(key);
      },
      appDataGet: async (key) => appData.get(key),
      appDataKeys: async (prefix) => appData.keys(prefix),
      draftGet: async (repoId, path) => appData.drafts.get(repoId, path),
      draftPut: async (draft) => appData.drafts.put(draft),
      draftDelete: async (repoId, path) => appData.drafts.delete(repoId, path),
      draftList: async (repoId) => appData.drafts.list(repoId),

      async readPickedFile(file) {
        const abs = resolvePath(file.path ?? '');
        if (!pickedFiles.has(canonicalHostKey(abs)))
          throw new GitEditError('PERMISSION_DENIED', 'Only files chosen in the file dialog can be read.', { details: { name: file.name } });
        const st = await stat(abs).catch((e: unknown) => {
          throw new GitEditError('NOT_FOUND', 'The chosen file no longer exists.', { cause: e });
        });
        if (st.size > MAX_PICKED_FILE_BYTES) throw new GitEditError('INVALID_ARGUMENT', 'The chosen file is too large.', { details: { size: st.size } });
        const buf = await readFile(abs);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      },

      // checks (D-33)
      dictionaryList: () => checks.dictionaryList(),
      dictionaryInstall: (lang, taskId, signal) => runHostTask(conn, taskId, 'dictionary', signal, (s, emit) => checks.dictionaryInstall(lang, s, emit)),
      dictionaryRemove: (lang) => checks.dictionaryRemove(lang),
      dictionaryRead: (lang) => checks.dictionaryRead(lang),
      checkExternalLinks: (urls, opts, taskId, signal) =>
        runHostTask(conn, taskId, 'links', signal, (s, emit) => checks.checkExternalLinks(urls, opts, s, emit)),

      // assets (F15): the bytes go back to the renderer, which stores them as an asset of the page.
      downloadImage: (url, signal) => downloadImage(url, signal),

      // AI (FR-AI-08 to FR-AI-43): the key stays here; renderers get the stream of events.
      aiStream: (streamId, config, request, signal) =>
        aiProvider.stream(config, request as unknown as ModelRequest, signal ?? new AbortController().signal, (event) =>
          conn.emit('ai-stream', { streamId, event: event as unknown as Record<string, unknown> }),
        ),
      aiModels: async (config) => [...(await aiProvider.models(config))],
      aiTest: (config) => aiProvider.test(config),
      aiKeyState: async (provider) => {
        const k = aiKeys.get(provider);
        return { status: k ? k.status : 'none', hint: keyHint(k?.value ?? null) };
      },
      aiAccount: (provider) => aiAccounts.account(provider),
      aiSignIn: (signInId, provider, signal) =>
        aiAccounts.signIn(provider, {
          signal: signal ?? new AbortController().signal,
          onProgress: (account) => conn.emit('ai-account', { signInId, account }),
        }),
      aiSignOut: (provider) => aiAccounts.signOut(provider),
      aiForgetSession: (session) => aiAccounts.forget(session),
      aiListFiles: async (repoId, folder) => aiFiles.listFiles(getRepo(repoId, conn).location.root, folder),
      aiReadFile: async (repoId, path) => aiFiles.readFile(getRepo(repoId, conn).location.root, path),
      aiCheckPath: async (repoId, path) => aiFiles.checkPath(getRepo(repoId, conn).location.root, path),
      aiSearchFiles: async (repoId, query, opts) => aiFiles.searchFiles(getRepo(repoId, conn).location.root, query, opts),
      async mcpPublish(state) {
        requireWindow(conn);
        mcpHub?.publish(conn.id, state);
      },
      async mcpAnswer(id, allow) {
        requireWindow(conn);
        mcpHub?.answer(conn.id, id, allow);
      },
      async mcpDisconnect(client) {
        requireWindow(conn);
        mcpHub?.disconnect(conn.id, client);
      },
      async mcpRespond(requestId, outcome) {
        requireWindow(conn);
        mcpHub?.respond(conn.id, requestId, outcome as Parameters<McpHub['respond']>[2]);
      },

      // main-only (validate refuses them elsewhere)
      async aiUseKey(provider, key, status, origin) {
        if (origin !== undefined && provider !== 'openai') throw new GitEditError('INVALID_ARGUMENT', 'Only the OpenAI-compatible key is bound to a server.');
        if (key === null) aiKeys.delete(provider);
        else aiKeys.set(provider, { value: key, status });
        // A key the user just saved (with the endpoint it is for); keys main reads at start come without one.
        if (provider === 'openai' && key !== null && origin !== undefined) await keyOrigins.bind('openai', key, origin);
        if (provider === 'openai' && key === null) await keyOrigins.forget('openai');
        // GitHub Copilot signs in with the token instead of its own login (D-42).
        if (provider === 'copilot') await aiAccounts.useToken('copilot', key);
      },
      async githubUseAccount(account) {
        const old = githubAccount;
        githubAccount = account ? { token: account.token, login: account.login } : null;
        if (old && account && old.token === account.token && old.login === account.login) return;
        await ready;
        // Sign out or another account (FR-REPO-03, NFR-07): when git was ever handed the old token (this run, or an
        // earlier one: the note keeps it across clean stops), git's helpers may hold a copy (a git outside GitEdit.md
        // that took it from them while a command the host handed it to ran and kept it again, a helper whose erase did
        // not take although `git credential reject` succeeded); erase it in the user-data folder and the noted folders,
        // so git does not go on sending it. Never a token git was not handed: the helpers can only hold the user's own
        // credential for that login then, and Git Credential Manager erases it whatever the password. Its note goes once
        // that erase succeeded, and the one after the git commands still running (one handed the token stores it when
        // it ends), unless git was handed the token again meanwhile.
        const oldId = old ? tokenId(old.token) : null;
        if (old && oldId !== null && (handedNow.has(oldId) || handedNote.tokens.includes(oldId))) {
          const since = handings;
          const folders = await existingFolders(handedNote.folders);
          await whenForgotten(await forgetGitHub(old, folders), async () => {
            if ((lastHanded.get(oldId) ?? 0) <= since) await saveHanded(withoutHanded(handedNote, [oldId]));
          });
        }
        // A host that ended earlier may not have erased this token after the command (a crash, the kill on quit, an
        // erase that did not take); its note stays until a Sign out or another account.
        const id = account ? tokenId(account.token) : null;
        if (account && id !== null && handedEarlier.delete(id)) {
          const folders = await existingFolders(handedNote.folders);
          // Still pending when git was handed it again meanwhile: that copy is erased when that command has ended.
          await whenForgotten(await forgetGitHub(account, folders), async () => {
            if (!handedNow.has(id)) await saveHanded(withSettled(handedNote, [id]));
          });
        }
      },
      async readAsset(repoId, rev, path) {
        const entry = repos.get(repoId);
        if (!entry) return null;
        try {
          if (rev === 'worktree') return { bytes: await readWithLockRetry(() => entry.fs.readFile(path)), oid: null };
          const blob = await withRepo(entry, (repo) => repo.readBlob(rev, path));
          return { bytes: blob.bytes, oid: blob.oid };
        } catch (err) {
          if (isGitEditError(err, 'NOT_FOUND', 'INVALID_REF', 'INVALID_PATH', 'OUTSIDE_WORKSPACE')) return null;
          throw err;
        }
      },
      async allowPickedFiles(absPaths) {
        for (const p of absPaths) pickedFiles.add(canonicalHostKey(resolvePath(p)));
      },
      async allowRepositoryFolders(absPaths) {
        const roots: string[] = [];
        for (const p of absPaths) {
          const abs = resolvePath(p);
          repositoryFolders.add(canonicalHostKey(abs));
          // Opening a folder inside a repository opens its root (the renderer opens the root it inspected): grant it too.
          const location = await (await engine()).discover(abs).catch(() => null);
          if (!location || location.isBare) continue;
          const root = resolvePath(location.root);
          repositoryFolders.add(canonicalHostKey(root));
          roots.push(root);
        }
        return roots;
      },
      async setGitProgram(absPath) {
        await ready;
        // Checked before anything is kept or switched: named git, runs as git, new enough (GIT_NOT_FOUND / GIT_TOO_OLD).
        const g = await checkChosenGit({ runner, path: resolvePath(absPath), os, cwd: o.userDataDir });
        return changeGitProgram({ path: g.path, version: g.version });
      },
    };
  };

  return {
    ready,
    connect(endpoint, info) {
      const id = ++connCounter;
      const fromMain = info.purpose === 'electron-main';
      const conn: Conn = {
        id,
        purpose: info.purpose,
        windowId: info.windowId,
        rpc: null as unknown as Conn['rpc'],
        emit: (event, payload) => conn.rpc.emit(event, payload),
        opened: new Set(),
        watches: new Set(),
        cursors: new Set(),
      };
      const rpc = createRpc<MainForHostApi, HostMainApi, Record<string, never>, HostEvents>(endpoint, apiFor(conn), {
        name: `host<-${info.purpose}#${id}`,
        validate: (method, args) => validateHostCall(method, args, { fromMain }),
      });
      conn.rpc = rpc;
      conns.set(id, conn);
      if (fromMain) mainConn = conn;
      rpc.onClose(() => {
        const c = conn;
        conns.delete(id);
        if (mainConn === c) mainConn = null;
        for (const w of c.watches) void stopWatch(w);
        for (const cur of c.cursors) cursors.drop(cur);
        for (const t of tasks.values()) if (t.conn === id) t.controller.abort(new GitEditError('CANCELLED', 'The window was closed.'));
        for (const [requestId, p] of credentials) {
          const rest = p.targets.filter((t) => t !== c);
          if (rest.length === 0) p.resolve(null);
          else credentials.set(requestId, { ...p, targets: rest });
        }
        for (const entry of repos.values()) entry.subscribers.delete(id);
        mcpHub?.dropWindow(id);
        for (const repoId of c.opened) {
          const entry = repos.get(repoId);
          if (entry) void release(entry, c).catch((err: unknown) => log('closing a repository failed', err));
        }
      });
      return rpc;
    },
    openRepositoryIds: () => [...repos.keys()],
    repositoryGit(repoId) {
      const entry = repos.get(repoId);
      return entry ? { current: entry.generation === generation, calls: entry.calls, retired: entry.retired.size } : null;
    },
    writesInFlight: () => writes.size,
    async dispose() {
      // First the writes that reached the host (a page's last edits on quit): closing the connections would abort them.
      if (!(await drainWrites(o.writeDrainMs ?? WRITE_DRAIN_MS))) log(`stopping with ${writes.size} file writes still running`);
      disposed = true;
      for (const c of conns.values()) c.rpc.close();
      for (const entry of repos.values()) await disposeEntry(entry).catch(() => {});
      cursors.dispose();
      for (const p of credentials.values()) p.resolve(null);
      // The GitHub token git's helpers were handed (FR-REPO-03, NFR-07): the git children stopped above erase it when they
      // have ended; wait for that before the process exits. Every reject done and checked: nothing is left for the next
      // start. The note itself stays for a Sign out or another account in a later run (a git outside GitEdit.md may keep
      // a copy).
      if (await runner.settle(REJECT_TIMEOUT_MS)) {
        // Every erase after a Sign out has run too: its note changes first.
        await Promise.all(noting);
        await saveHanded(withSettled(handedNote, handedNow));
      } else {
        // The note keeps what is left: pending, the next start with that sign-in erases it; a token Sign out could not
        // erase goes with a sign-in with it and Sign out.
        const next = handedNote.pending.length > 0 ? 'a start with that sign-in erases it' : 'signing in with that token again and out erases it';
        log(`stopping before git’s credential helpers forgot the GitHub sign-in${handedNote.tokens.length > 0 ? `; ${next}` : ''}`);
      }
      await stashConflicts.flush();
      await mcpHub?.dispose().catch(() => {});
      // The GitHub Copilot and Codex runtime processes stop with the host.
      await aiAccounts.dispose().catch(() => {});
      await askpass?.close().catch(() => {});
    },
  };
}

/** Only a window's own renderer connection speaks for its repository over MCP. */
function requireWindow(conn: { readonly purpose: string }): void {
  if (conn.purpose !== 'host') throw new GitEditError('PERMISSION_DENIED', 'Only a window may offer its repository to AI tools.');
}

/**
 * `owner/name` from the origin URL (GitHub, GitLab, any `host/owner/name` URL), else the folder name. A Windows root
 * (a drive letter or a `\\server` share) splits at `\` and `/` whatever system the host runs on; any other root only at
 * `/`, since `\` is a character of a folder name on Linux and macOS.
 *
 * The name is made of host and path only. With one path part the host stands for the owner
 * (`https://git.example.com/handbook.git` is `git.example.com/handbook`), so whatever stands before the host's `@` is
 * taken out first: a password or token must not get into a name that goes to the window, its title and the recent
 * list (NFR-07; the address is read with `withoutUrlCredentials` here as well, whoever calls), and a user name says
 * nothing about the repository (`ssh://maria@git.example.com/handbook.git`).
 */
export function displayNameFor(originUrl: string | null, root: string): string {
  if (originUrl) {
    const address = withoutUrlCredentials(originUrl).replace(/^([^/?#]*?:\/\/)[^/?#]*@/, '$1');
    const gh = parseGitHubRemote(address);
    if (gh) return `${gh.owner}/${gh.name}`;
    const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(address.replace(/\\/g, '/'));
    if (m && !/^[a-zA-Z]$/.test(m[1]!)) return `${m[1]}/${m[2]}`;
  }
  const trimmed = root.replace(/[\\/]+$/, '');
  return (/^(?:[a-zA-Z]:|\\\\)/.test(root) ? win32 : posix).basename(trimmed) || root;
}
