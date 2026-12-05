import { ValueStore, type AppDataStore, type Observable, type RepoId } from '@gitedit/platform';
import type { TreeLabelMode, UserRepoOverrides } from '../config';
import { docsRootLabel, normalizeRoot } from '../config/roots';
import type { TreeNodeId, TreeSnapshot } from '../tree';
import { migrateCollapsed } from '../tree/nav';

/**
 * Per-user state in app data (IMPLEMENTATION 3.8 "Drafts and user state"; never in the repo, FR-GIT-11):
 * - `repo/<RepoId>/tree-state`: collapsed flags, "Show assets", label override (FR-TREE-03/11/13),
 * - `repo/<RepoId>/overrides`: docs root ("Only for me"), active space, tree labels (FR-REPO-06/07, §12),
 * - `recent-repositories`: Welcome's list (FR-REPO-04).
 */

export function treeStateKey(repoId: RepoId): string {
  return `repo/${repoId}/tree-state`;
}

export function overridesKey(repoId: RepoId): string {
  return `repo/${repoId}/overrides`;
}

export const RECENT_REPOSITORIES_KEY = 'recent-repositories';

export interface TreeUiStateRecord {
  readonly collapsed: Readonly<Record<TreeNodeId, boolean>>;
  readonly showAssets: boolean;
  /** User override of `pages.treeLabel` (the header toggle); absent = repo default. */
  readonly labels?: TreeLabelMode;
}

export interface TreeStateStore extends Observable<TreeUiStateRecord> {
  load(): Promise<TreeUiStateRecord>;
  setCollapsed(id: TreeNodeId, collapsed: boolean): void;
  setShowAssets(show: boolean): void;
  setLabels(labels: TreeLabelMode | null): void;
  /** Expands the ancestors of a revealed node (FR-TREE-13 "reveal current page"). */
  expand(ids: readonly TreeNodeId[]): void;
  /** Drops flags of removed nodes after a rebuild; leaf ↔ folder page conversions keep theirs. */
  migrate(tree: TreeSnapshot): void;
  /** Writes pending changes now. */
  flush(): Promise<void>;
  dispose(): void;
}

/**
 * Persisted tree UI state. `initial` applies to repositories opened for the first time (the design starts with
 * nothing collapsed except what the caller passes). Writes are debounced (`debounceMs`, default 300 ms).
 */
export function createTreeStateStore(
  appData: Pick<AppDataStore, 'get' | 'set'>,
  repoId: RepoId,
  o: { initial?: Partial<TreeUiStateRecord>; debounceMs?: number } = {},
): TreeStateStore {
  const key = treeStateKey(repoId);
  const store = new ValueStore<TreeUiStateRecord>({
    collapsed: o.initial?.collapsed ?? {},
    showAssets: o.initial?.showAssets ?? false,
    ...(o.initial?.labels ? { labels: o.initial.labels } : {}),
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  const save = () => {
    dirty = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => void flush(), o.debounceMs ?? 300);
  };
  const flush = async () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    dirty = false;
    await appData.set(key, store.get());
  };
  const update = (fn: (s: TreeUiStateRecord) => TreeUiStateRecord) => {
    const before = store.get();
    store.update(fn);
    if (store.get() !== before) save();
  };
  return {
    get: store.get,
    subscribe: store.subscribe,
    async load() {
      try {
        const v = await appData.get<TreeUiStateRecord>(key);
        if (v && typeof v === 'object') {
          store.set({
            collapsed: v.collapsed && typeof v.collapsed === 'object' ? v.collapsed : {},
            showAssets: v.showAssets === true,
            ...(v.labels === 'title' || v.labels === 'filename' ? { labels: v.labels } : {}),
          });
        }
      } catch {
        // keep the initial state
      }
      return store.get();
    },
    setCollapsed(id, collapsed) {
      update((s) => {
        if (!!s.collapsed[id] === collapsed) return s;
        const next = { ...s.collapsed };
        if (collapsed) next[id] = true;
        else delete next[id];
        return { ...s, collapsed: next };
      });
    },
    setShowAssets(show) {
      update((s) => (s.showAssets === show ? s : { ...s, showAssets: show }));
    },
    setLabels(labels) {
      update((s) => {
        if ((s.labels ?? null) === labels) return s;
        const { labels: _old, ...rest } = s;
        return labels ? { ...rest, labels } : rest;
      });
    },
    expand(ids) {
      update((s) => {
        if (!ids.some((id) => s.collapsed[id])) return s;
        const next = { ...s.collapsed };
        for (const id of ids) delete next[id];
        return { ...s, collapsed: next };
      });
    },
    migrate(tree) {
      update((s) => {
        const next = migrateCollapsed(s.collapsed, tree);
        const same =
          Object.keys(next).length === Object.keys(s.collapsed).filter((k) => s.collapsed[k]).length && Object.keys(next).every((k) => s.collapsed[k]);
        return same ? s : { ...s, collapsed: next };
      });
    },
    flush,
    dispose() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (dirty) void flush();
    },
  };
}

/** Loads the user overrides of a repository (docs root "Only for me", active space, tree labels). */
export async function loadUserOverrides(appData: Pick<AppDataStore, 'get'>, repoId: RepoId): Promise<UserRepoOverrides> {
  try {
    const v = await appData.get<UserRepoOverrides>(overridesKey(repoId));
    if (!v || typeof v !== 'object') return {};
    const out: { docsRoot?: string; space?: string; treeLabel?: TreeLabelMode } = {};
    if (typeof v.docsRoot === 'string') {
      const r = normalizeRoot(v.docsRoot);
      if (r !== null) out.docsRoot = r;
    }
    if (typeof v.space === 'string') out.space = v.space;
    if (v.treeLabel === 'title' || v.treeLabel === 'filename') out.treeLabel = v.treeLabel;
    return out;
  } catch {
    return {};
  }
}

/** Merges `patch` into the stored overrides; `null` values remove a key. Returns the new overrides. */
export async function saveUserOverrides(
  appData: Pick<AppDataStore, 'get' | 'set'>,
  repoId: RepoId,
  patch: { readonly [K in keyof UserRepoOverrides]?: UserRepoOverrides[K] | null },
): Promise<UserRepoOverrides> {
  const cur: Record<string, unknown> = { ...(await loadUserOverrides(appData, repoId)) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete cur[k];
    else cur[k] = k === 'docsRoot' ? (normalizeRoot(String(v)) ?? '') : v;
  }
  await appData.set(overridesKey(repoId), cur);
  return cur as UserRepoOverrides;
}

// --- recent repositories (FR-REPO-04; design-specs/Welcome.md) -----------------------------------------------

export interface RecentRepositoryRecord {
  /** Stable key (RepoId: absolute path hash on desktop). */
  readonly id: string;
  readonly absPath: string;
  /** `acme/platform` (owner/name from origin, else the folder name). */
  readonly displayName: string;
  /** `null` = repo root. */
  readonly docsRoot: string | null;
  readonly lastBranch: string | null;
  /** ISO 8601. */
  readonly lastOpenedAt: string;
  /**
   * The repository's shared git dir (`git rev-parse --git-common-dir`, absolute). Every worktree of one repository has
   * the same, so Welcome lists them as one repository. Absent in records written before worktrees were grouped.
   */
  readonly commonDir?: string;
}

export interface RecentRepositoriesStore extends Observable<readonly RecentRepositoryRecord[]> {
  load(): Promise<readonly RecentRepositoryRecord[]>;
  /** Reads the stored list again (another window changed it). */
  reload(): Promise<readonly RecentRepositoryRecord[]>;
  /** Adds or moves to the top (keeps fields not given). */
  touch(entry: Omit<RecentRepositoryRecord, 'lastOpenedAt'> & { lastOpenedAt?: string }): Promise<void>;
  update(id: string, patch: Partial<Omit<RecentRepositoryRecord, 'id'>>): Promise<void>;
  remove(id: string): Promise<void>;
}

/**
 * Recent repositories, newest first, at most `max` (default 20). Several windows share the stored list: every change
 * is applied to the list as stored at that moment (read, change, write; one at a time per store), never to this
 * window's older copy, so repositories another window opened are kept; {@link RecentRepositoriesStore.reload} follows
 * another window's change.
 */
export function createRecentRepositories(appData: Pick<AppDataStore, 'get' | 'set'>, o: { max?: number; now?: () => Date } = {}): RecentRepositoriesStore {
  const max = o.max ?? 20;
  const now = o.now ?? (() => new Date());
  const store = new ValueStore<readonly RecentRepositoryRecord[]>([]);
  /** The stored list; this store's own when it cannot be read. */
  const read = async (): Promise<readonly RecentRepositoryRecord[]> => {
    try {
      const v = await appData.get<RecentRepositoryRecord[]>(RECENT_REPOSITORIES_KEY);
      return Array.isArray(v) ? sortRecent(v.filter(isRecord)).slice(0, max) : [];
    } catch {
      return store.get();
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const reload = () =>
    serial(async () => {
      const list = await read();
      if (!sameList(list, store.get())) store.set(list);
      return store.get();
    });
  let loaded: Promise<unknown> | null = null;
  const load = () => (loaded ??= reload());
  /** Applies `change` to the stored list and writes it; `null` = nothing to change. */
  const mutate = (change: (list: readonly RecentRepositoryRecord[]) => readonly RecentRepositoryRecord[] | null) =>
    serial(async () => {
      const list = await read();
      const changed = change(list);
      const next = changed ? sortRecent(changed).slice(0, max) : list;
      if (!sameList(next, store.get())) store.set(next);
      if (changed) await appData.set(RECENT_REPOSITORIES_KEY, next);
    });
  return {
    get: store.get,
    subscribe: store.subscribe,
    async load() {
      await load();
      return store.get();
    },
    reload,
    async touch(entry) {
      const lastOpenedAt = entry.lastOpenedAt ?? now().toISOString();
      await mutate((list) => {
        const prev = list.find((r) => r.id === entry.id);
        return [{ ...prev, ...entry, lastOpenedAt }, ...list.filter((r) => r.id !== entry.id)];
      });
    },
    async update(id, patch) {
      await mutate((list) => (list.some((r) => r.id === id) ? list.map((r) => (r.id === id ? { ...r, ...patch } : r)) : null));
    },
    async remove(id) {
      await mutate((list) => (list.some((r) => r.id === id) ? list.filter((r) => r.id !== id) : null));
    },
  };
}

function sameList(a: readonly RecentRepositoryRecord[], b: readonly RecentRepositoryRecord[]): boolean {
  return a.length === b.length && JSON.stringify(a) === JSON.stringify(b);
}

function sortRecent(list: readonly RecentRepositoryRecord[]): RecentRepositoryRecord[] {
  return [...list].sort((a, b) => (a.lastOpenedAt < b.lastOpenedAt ? 1 : a.lastOpenedAt > b.lastOpenedAt ? -1 : 0));
}

function isRecord(v: unknown): v is RecentRepositoryRecord {
  const r = v as RecentRepositoryRecord;
  return typeof r === 'object' && r !== null && typeof r.id === 'string' && typeof r.absPath === 'string' && typeof r.lastOpenedAt === 'string';
}

/** Welcome's filter: name and path, case-insensitive substring (design-specs/Welcome.md §4). */
export function filterRecentRepositories<T extends { displayName: string; absPath: string; displayPath?: string }>(list: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  return list.filter((r) => r.displayName.toLowerCase().includes(q) || r.absPath.toLowerCase().includes(q) || (r.displayPath ?? '').toLowerCase().includes(q));
}

/** Chip label of a recent repository's docs root: `docs/`, `docs/adr/`, `repo root`. */
export function recentDocsRootLabel(docsRoot: string | null): string {
  return docsRootLabel(docsRoot ?? '');
}

/**
 * Display name of a repository: `owner/name` from the origin remote URL (HTTPS, SSH or scp-like), else the folder
 * name (design-specs/Welcome.md §5).
 */
export function repositoryDisplayName(originUrl: string | null | undefined, absPath: string): string {
  if (originUrl) {
    const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[:/](.+?)(?:\.git)?\/?$/i.exec(originUrl.trim());
    const parts = m?.[1]?.split('/').filter(Boolean) ?? [];
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  const segs = absPath.replace(/[\\/]+$/, '').split(/[\\/]/);
  return segs[segs.length - 1] || absPath;
}

/** Home-abbreviated display path: `/Users/maria/src/platform` → `~/src/platform`. */
export function abbreviateHome(absPath: string, home: string | null | undefined): string {
  if (!home) return absPath;
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const p = norm(absPath);
  const h = norm(home);
  const ci = /^[a-z]:\//i.test(h); // Windows paths compare case-insensitively
  const starts = ci ? p.toLowerCase().startsWith(`${h.toLowerCase()}/`) || p.toLowerCase() === h.toLowerCase() : p.startsWith(`${h}/`) || p === h;
  return starts ? `~${p.slice(h.length)}` : absPath;
}
