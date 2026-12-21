import {
  comparePathKey,
  Emitter,
  GitEditError,
  ValueStore,
  type AppDataStore,
  type FsCaps,
  type Observable,
  type RelPath,
  type RepoId,
  type Task,
} from '@gitedit/platform';
import type { GitCapabilities, RepoLocation } from '@gitedit/git';
import { trimTrailing } from '@gitedit/text';
import { applyTreePatch, type ResolvedConfig, type TreeSnapshot } from '@gitedit/workspace';
import type { RemoteApi } from '@gitedit/rpc';
import { createHostAppData } from '../../workers/hostPorts';
import type { AppHostClient } from '../../workers/host';
import type { AppliedSummary, ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from '../../workers/api';
import { toAppErrorView } from '../errors';
import type { AppErrorView, AppNotification, Invalidation, TaskView, UserSettings } from '../types';
import type { RealServicesDeps } from './deps';
import { guardMarkdownWorker } from './guardedMarkdown';
import { localPageParser, type PageParser } from '../../workers/parseGuard';
import { DEFAULT_AI_SETTINGS } from '../aiDefaults';
import { ChangeMarks } from '../changeMarks';
import { AssetVersionStore } from '../assetVersions';

/**
 * Shared state of the real AppServices (one per window). Every service module and the next stage's git / compare /
 * merge services get this context: the host and worker connections, the open repository, its config and tree, the
 * settings, emitters for notifications and invalidations, and the task list.
 */
export interface OpenRepositoryState {
  readonly repoId: RepoId;
  /** Absolute worktree root (host path). */
  readonly rootPath: string;
  readonly location: RepoLocation;
  readonly gitCaps: GitCapabilities;
  readonly fsCaps: FsCaps;
  /** `acme/platform` (origin owner/name, else the folder name). */
  readonly displayName: string;
  readonly originUrl: string | null;
  /** Files too large for this copy of the repository (the web host's `openRepository`; desktop: none). */
  readonly leftOut: readonly RelPath[];
}

export interface RealContext {
  readonly deps: RealServicesDeps;
  readonly host: AppHostClient;
  readonly appData: AppDataStore;
  readonly workspaceWorker: RemoteApi<WorkspaceWorkerApi>;
  readonly markdownWorker: RemoteApi<MarkdownWorkerApi>;
  /**
   * The main thread's parse guard (R3-15, #186): a page is checked here before this thread parses it (the editor) or
   * hands it to the markdown worker (`markdownWorker` checks every page it is asked to parse).
   */
  readonly pages: PageParser;
  /** The checks worker (D-33): runs, suggestions, `checkText`; wait for {@link RealContext.ready} first. */
  readonly checksWorker: RemoteApi<ChecksWorkerApi>;
  /** Subscribes to a checks worker event (`checks-progress`). */
  onChecksEvent<K extends keyof ChecksWorkerEvents & string>(event: K, listener: (payload: ChecksWorkerEvents[K]) => void): () => void;
  onWorkspaceEvent<K extends keyof WorkspaceWorkerEvents & string>(event: K, listener: (payload: WorkspaceWorkerEvents[K]) => void): () => void;
  readonly notifications: Emitter<AppNotification>;
  readonly invalidations: Emitter<Invalidation>;
  /** The repository open in this window (set once its workspace is open). */
  readonly repo: ValueStore<OpenRepositoryState | null>;
  readonly config: ValueStore<ResolvedConfig | null>;
  readonly tree: ValueStore<TreeSnapshot | null>;
  /**
   * Announces a workspace worker call whose reply carries a new tree snapshot (`open`, `reload`; IMPLEMENTATION 4
   * "Open a repository") and returns what takes that snapshot into {@link RealContext.tree} (`null`: the call failed).
   * The worker posts a call's reply once the call settled but an event at once, so tree patches the worker sent after
   * the snapshot can arrive before it, and patches of the workspace it replaces can arrive after the call was made.
   * Until the snapshot is taken no patch is applied; when one announced a newer version than the snapshot, the tree is
   * fetched in full (`tree()`), so the tree never stays on the older snapshot (file names instead of titles, a page
   * missing; FR-TREE-01, FR-TREE-03).
   */
  expectTree(): (snapshot: TreeSnapshot | null) => void;
  readonly settings: ValueStore<UserSettings>;
  readonly theme: Observable<'light' | 'dark'>;
  readonly taskList: ValueStore<readonly TaskView[]>;
  /** Resolves when the workers have their host ports. */
  ready(): Promise<void>;
  requireRepo(): OpenRepositoryState;
  /** The tree of the open repository (waits for the first snapshot). `NO_REPOSITORY` when none is open. */
  whenTree(): Promise<TreeSnapshot>;
  nextId(prefix: string): string;
  now(): Date;
  /** Adds a task to the task list; failures become error notifications with Retry. */
  track<T>(task: Task<T>): Task<T>;
  cancelTask(id: string): void;
  /** Background failures. */
  onError(err: unknown): void;
  /** `~/src/platform` for `/home/maria/src/platform`. */
  displayPath(absPath: string): string;
  /** Host path of a repository path, `null` without a repository. */
  absolutePath(path: string): string | null;
  /** The change marks of the open repository (FR-AI-27, D-36); cleared when another repository opens. */
  readonly marks: ChangeMarks;
  /**
   * Cache-busting tokens of asset URLs (`pages.assetUrl`, `pages.assetVersions`): files changed on disk, written here
   * or by a git operation, and moves of the index and refs. Another repository counts as every file changed.
   */
  readonly assetVersions: AssetVersionStore;
  /**
   * Writes every pending change of open pages and the diagram editor now ({@link RealContext.hooks}.flush; D-36), then
   * the pages once more: the diagram editor's write may have inserted a new diagram's image into its page. Resolves
   * `false` when the diagram editor could not write (reported through `onError`); open pages tell their own state
   * (`pending`, `state.error`).
   */
  flushWrites(): Promise<boolean>;
  /**
   * Writes what open pages have pending ({@link RealContext.hooks}.flushPages), not the diagram editor: before a
   * workspace edit is planned or undone, whose planner reads the pages' text. A new diagram's first write is itself
   * such an edit, so waiting for the diagram editor here would wait for itself (D-36).
   */
  flushPages(): Promise<void>;
  /**
   * Runs a git operation of GitEdit's own (switch, pull, merge, discard, stash, …): pending changes are written first,
   * and while it runs (and until its file changes reached the open pages; while open pages keep writing, at most
   * {@link OWN_OPERATION_MAX_MS} after it) disk reloads are GitEdit's, not changes made outside GitEdit.md, so they get
   * no marks (D-36).
   */
  ownOperation<T>(run: () => Promise<T>): Promise<T>;
  /** Whether an own operation runs ({@link RealContext.ownOperation}). */
  ownOperationRunning(): boolean;
  /**
   * Runs a workspace edit's apply or undo. While it moves files, a git status read sees their old paths deleted:
   * {@link RealContext.workspaceEditRunning} tells the change marks not to drop theirs then (D-36).
   */
  workspaceEdit<T>(run: () => Promise<T>): Promise<T>;
  /** Whether a workspace edit runs ({@link RealContext.workspaceEdit}). */
  workspaceEditRunning(): boolean;
  /** An open page starts a write (D-36): bounds how long an own operation's bracket waits for the workspace worker. */
  notePageWrite(): void;
  /** Hooks between modules. */
  readonly hooks: {
    /** Before the repository closes, in order (the context's {@link RealContext.flushWrites} first, then sessions closed). */
    readonly beforeClose: Set<() => Promise<void>>;
    /** Writes pending changes of the diagram editor now (with `flushPages`: before git operations, window close, quit). */
    readonly flush: Set<() => Promise<void>>;
    /** Writes what open page sessions have pending now (`flushPages`, and `flushWrites` with `flush`). */
    readonly flushPages: Set<() => Promise<void>>;
    /**
     * After a structural edit was applied or undone (open editors take their text edits); `reason` is the `incoming`
     * reason they get them with (`incomingReason` in workspace.ts: `fix` for `textEdits`); `by`: the AI caller whose change
     * it is (its edits are marked), `null` for the user's.
     */
    readonly afterApply: Set<(applied: AppliedSummary, reason: 'link-rewrite' | 'restore' | 'fix', by: string | null) => void>;
  };
}

export const DEFAULT_SETTINGS: UserSettings = Object.freeze({
  theme: 'system',
  treeLabels: null,
  pageMode: 'read',
  sourceSplit: true,
  diff: { view: 'rendered', layout: 'inline', ignoreWhitespace: false, compareFileView: 'list', changesFileView: 'list', changesLabels: 'title' },
  contentWidth: 680,
  contentWidthCustom: 880,
  treeWidth: 280,
  chatWidth: 380,
  fontScale: 100,
  spellcheck: { enabled: true, languages: ['en-US'] },
  grammar: { enabled: false },
  checksWhileTyping: false,
  remoteImages: 'load',
  diagramImagePage: 'first',
  diagramEditorPreload: true,
  problemsPanel: { open: false, height: 280 },
  ai: DEFAULT_AI_SETTINGS,
}) as UserSettings;

export const SETTINGS_KEY = 'settings';

/** How long after an own git operation's last file change reloads still count as GitEdit's (D-36). */
const OWN_OPERATION_GRACE_MS = 600;
/**
 * The longest an own operation's bracket stays open after it ended while open pages keep writing (D-36). Each write
 * gives the workspace worker new work, so on a slow disk its `idle()` would not come while the user types, and changes
 * made outside GitEdit.md meanwhile would not be marked. Without writes the bracket waits for the worker as long as it
 * takes (a large reload on a slow disk).
 */
export const OWN_OPERATION_MAX_MS = 10_000;

export function createRealContext(deps: RealServicesDeps): RealContext {
  const appData = deps.appData ?? createHostAppData(deps.host);
  const pages = deps.pages ?? localPageParser();
  const onError = deps.onError ?? ((err: unknown) => console.error('[gitedit] services', err));
  const notifications = new Emitter<AppNotification>();
  const invalidations = new Emitter<Invalidation>();
  const repo = new ValueStore<OpenRepositoryState | null>(null);
  const config = new ValueStore<ResolvedConfig | null>(null);
  const tree = new ValueStore<TreeSnapshot | null>(null);
  const settings = new ValueStore<UserSettings>(DEFAULT_SETTINGS);
  let counter = 0;
  const now = deps.now ?? (() => new Date());

  // --- theme (FR-UX-03): the setting, following the OS for `system` ------------------------------------------------
  const media = typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(prefers-color-scheme: dark)') : null;
  const effective = () => {
    const t = settings.get().theme;
    return t === 'system' ? (media?.matches ? 'dark' : 'light') : t;
  };
  const themeStore = new ValueStore<'light' | 'dark'>(effective());
  settings.subscribe(() => themeStore.set(effective()));
  media?.addEventListener?.('change', () => themeStore.set(effective()));

  // --- tree snapshots + patches from the workspace worker ------------------------------------------------------------
  // A reply that carries a snapshot (`open`, `reload`, `tree`) is posted once the worker's call settled, a patch at
  // once: a patch can arrive before a reply whose snapshot it is newer than. Versions count per open workspace (each
  // `open` starts again at 1), so a patch is only applied to the snapshot of the workspace that sent it.
  const ws = deps.workers.workspace;
  /** Replies with a new snapshot on their way ({@link RealContext.expectTree}): patches wait for them. */
  let awaiting = 0;
  /** The newest version a patch announced since the last snapshot was expected. */
  let announced = -1;
  /** Counts the snapshots taken from replies: a fetch started before one does not apply after it. */
  let generation = 0;
  let fetching = false;
  /** Fetches the whole tree when a patch announced a newer version than the tree has (a missed or early patch). */
  const catchUp = () => {
    const t = tree.get();
    if (fetching || awaiting > 0 || !t || announced <= t.version) return;
    fetching = true;
    const gen = generation;
    const wanted = announced;
    void ws.remote.tree().then(
      (full) => {
        fetching = false;
        const cur = tree.get();
        // An older snapshot than the tree has: a patch sent after it arrived first and is applied already.
        if (gen === generation && awaiting === 0 && cur && full.version > cur.version) tree.set(full);
        // A newer snapshot taken meanwhile, or a version announced meanwhile that no patch brought.
        if (gen !== generation || announced > wanted) catchUp();
      },
      (err: unknown) => {
        fetching = false;
        if (gen !== generation) catchUp();
        else if (tree.get()) onError(err);
      },
    );
  };
  ws.on('tree-patch', (patch) => {
    if (patch.toVersion > announced) announced = patch.toVersion;
    const t = tree.get();
    if (awaiting > 0 || !t || !repo.get()) return;
    if (patch.fromVersion === t.version) tree.set(applyTreePatch(t, patch));
    else if (patch.toVersion > t.version) catchUp();
  });
  const expectTree = () => {
    if (awaiting++ === 0) announced = -1;
    let taken = false;
    return (snapshot: TreeSnapshot | null) => {
      if (taken) return;
      taken = true;
      awaiting--;
      if (snapshot) {
        generation++;
        tree.set(snapshot);
      }
      catchUp();
    };
  };
  ws.on('config', (c) => {
    if (repo.get()) config.set(c);
  });

  // --- tasks -----------------------------------------------------------------------------------------------------------
  const taskList = new ValueStore<readonly TaskView[]>([]);
  const running = new Map<string, Task<unknown>>();
  const track = <T>(task: Task<T>): Task<T> => {
    running.set(task.id, task as Task<unknown>);
    void task.result.then(
      () => running.delete(task.id),
      () => running.delete(task.id),
    );
    const startedAt = now().toISOString();
    const upsert = (error: AppErrorView | null = null) => {
      const view: TaskView = {
        id: task.id,
        title: task.title,
        state: task.state.get(),
        progress: task.progress.get(),
        startedAt,
        error,
        cancellable: task.cancellable,
      };
      taskList.update((l) => [...l.filter((t) => t.id !== task.id), view]);
    };
    upsert();
    task.progress.subscribe(() => upsert());
    task.result.then(
      () => {
        upsert();
        setTimeout(() => taskList.update((l) => l.filter((t) => t.id !== task.id || t.state === 'running')), 10_000);
      },
      (e: unknown) => {
        const err = toAppErrorView(e);
        upsert(err);
        if (err.code !== 'CANCELLED') {
          notifications.emit({
            id: `n-${++counter}`,
            kind: 'error',
            message: `${task.title} failed: ${err.message}`,
            error: err,
            action: { label: 'Retry', kind: 'retry-task', targetId: task.id },
          });
        }
      },
    );
    return task;
  };

  const ready = deps.ready ?? Promise.resolve();
  const home = deps.homeDir ?? null;

  // --- writes and own operations (D-36) ---------------------------------------------------------------------------------
  // One file, one set of marks under the file system's case rules (NFR-10).
  const marks = new ChangeMarks((p) => comparePathKey(p, repo.get()?.fsCaps.caseSensitive ?? true));
  repo.subscribe(() => marks.clearAll());
  const assetVersions = new AssetVersionStore();
  // A repository closed or another opened: no URL shown before stands for the files of the one opened next.
  let assetRepo: string | null = null;
  repo.subscribe((r) => {
    const id = r?.repoId ?? null;
    if (id === assetRepo) return;
    if (assetRepo !== null) {
      assetVersions.worktree();
      assetVersions.revs();
    }
    assetRepo = id;
  });
  const hooks = { beforeClose: new Set<() => Promise<void>>(), flush: new Set<() => Promise<void>>(), flushPages: new Set<() => Promise<void>>() };
  const flushPages = async () => {
    await Promise.all([...hooks.flushPages].map((f) => f().catch(onError)));
  };
  const flushWrites = async (): Promise<boolean> => {
    const editors = [...hooks.flush].map((f) =>
      f().then(
        () => true,
        (err: unknown) => {
          onError(err);
          return false;
        },
      ),
    );
    const [, written] = await Promise.all([flushPages(), Promise.all(editors)]);
    // The diagram editor's write can change a page: a new slash-menu diagram's first write inserts its image into its
    // page (D-36). That page is written now, not 500 ms later (after the window closed or the git operation ran).
    await flushPages();
    return written.every(Boolean);
  };
  // Closing the repository: everything is written before the modules' hooks (registered after this one) close the page
  // sessions, which would drop the image a new diagram's first write inserts into its page.
  hooks.beforeClose.add(async () => {
    await flushWrites();
  });
  let editsRunning = 0;
  let ownRunning = 0;
  let pageWrites = 0;
  const onPageWrite = new Set<() => void>();
  const notePageWrite = () => {
    pageWrites++;
    for (const l of onPageWrite) l();
  };
  /**
   * `settled`, or {@link OWN_OPERATION_MAX_MS} after now once an open page wrote since `since` (the writes keep the
   * worker busy).
   */
  const settledOrWriting = (settled: Promise<unknown>, since: number) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (pageWrites !== since) done();
      };
      const timer = setTimeout(() => {
        onPageWrite.add(check);
        check();
      }, OWN_OPERATION_MAX_MS);
      const done = () => {
        clearTimeout(timer);
        onPageWrite.delete(check);
        resolve();
      };
      void settled.then(done);
    });
  const ownOperation = async <T>(run: () => Promise<T>): Promise<T> => {
    await flushWrites();
    ownRunning++;
    const writesBefore = pageWrites;
    try {
      return await run();
    } finally {
      // The operation's file changes reach the open pages through the watcher (the OS reports them a little later, the
      // pipeline debounces them): they belong to the operation until the workspace worker has processed them. The
      // caller does not wait for that.
      // `watcherIdle`, not `idle`: indexing pages written meanwhile is no part of the operation's file changes.
      const settled = ws.remote
        .watcherIdle()
        .catch(() => {})
        .then(() => new Promise((r) => setTimeout(r, OWN_OPERATION_GRACE_MS)))
        .then(() => ws.remote.watcherIdle().catch(() => {}));
      void settledOrWriting(settled, writesBefore).finally(() => ownRunning--);
    }
  };

  return {
    deps,
    host: deps.host,
    appData,
    workspaceWorker: ws.remote,
    markdownWorker: guardMarkdownWorker(deps.workers.markdown.remote, pages),
    pages,
    checksWorker: deps.workers.checks.remote,
    onChecksEvent: (event, listener) => deps.workers.checks.on(event, listener),
    onWorkspaceEvent: (event, listener) => ws.on(event, listener),
    notifications,
    invalidations,
    repo,
    config,
    tree,
    expectTree,
    assetVersions,
    settings,
    theme: themeStore,
    taskList,
    ready: () => ready,
    requireRepo() {
      const r = repo.get();
      if (!r) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
      return r;
    },
    whenTree() {
      const t = tree.get();
      if (t) return Promise.resolve(t);
      if (!repo.get()) return Promise.reject(new GitEditError('NO_REPOSITORY', 'No repository is open.'));
      return new Promise((resolve, reject) => {
        const offTree = tree.subscribe((v) => {
          if (!v) return;
          offTree();
          offRepo();
          resolve(v);
        });
        const offRepo = repo.subscribe((r) => {
          if (r) return;
          offTree();
          offRepo();
          reject(new GitEditError('NO_REPOSITORY', 'The repository was closed.'));
        });
      });
    },
    nextId: (prefix) => `${prefix}-${++counter}`,
    now,
    track,
    cancelTask: (id) => running.get(id)?.cancel(),
    onError,
    displayPath: (absPath) => deps.displayPath?.(absPath) ?? abbreviatePath(absPath, home),
    absolutePath(path) {
      const r = repo.get();
      if (!r) return null;
      if (!path) return r.rootPath;
      const sep = r.rootPath.includes('\\') && !r.rootPath.includes('/') ? '\\' : '/';
      return `${r.rootPath.replace(/[\\/]+$/, '')}${sep}${path.split('/').join(sep)}`;
    },
    marks,
    flushWrites,
    flushPages,
    ownOperation,
    ownOperationRunning: () => ownRunning > 0,
    async workspaceEdit(run) {
      editsRunning++;
      try {
        return await run();
      } finally {
        editsRunning--;
      }
    },
    workspaceEditRunning: () => editsRunning > 0,
    notePageWrite,
    hooks: { ...hooks, afterApply: new Set() },
  };
}

/** Home-abbreviated display path. Without a known home folder, the usual user-folder prefixes are abbreviated. */
export function abbreviatePath(absPath: string, home: string | null): string {
  const norm = (s: string) => trimTrailing(s.replace(/\\/g, '/'), '/');
  const p = norm(absPath);
  let h = home ? norm(home) : null;
  if (!h) {
    const m = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i.exec(p);
    h = m ? m[1]! : null;
  }
  if (!h) return absPath;
  const ci = /^[a-z]:\//i.test(h);
  const starts = ci ? p.toLowerCase() === h.toLowerCase() || p.toLowerCase().startsWith(`${h.toLowerCase()}/`) : p === h || p.startsWith(`${h}/`);
  return starts ? `~${p.slice(h.length)}` : absPath;
}
