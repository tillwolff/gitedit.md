import {
  basename,
  comparePathKey,
  dirname,
  Emitter,
  GitEditError,
  ValueStore,
  isAtomicTempName,
  isGitEditError,
  type RelPath,
  type RepoId,
} from '@gitedit/platform';
import {
  INDEX_REV,
  WORKTREE_REV,
  operationId,
  type BranchInfo,
  type FileChange,
  type GitIdentity,
  type RepoChange,
  type RepoSnapshot,
  type StatusEntry,
} from '@gitedit/git';
import { isDiagramPath } from '@gitedit/drawio';
import { tryDecode } from '@gitedit/text';
import { isMarkdownPath, type TreeSnapshot } from '@gitedit/workspace';
import type { ChangeEntry, ChangeGroup, ChangesView, GitStateView, PageService, WorkInProgressView } from '../types';
import type { RealContext } from './context';
import { docsRel, emptyTreeOid, fileTitle, gitHostOf, markdownTitle, ownerPageOf, treeTitle, type AppGitHostApi } from './gitHost';
import type { PagesModule } from './pages';

/**
 * Shared git state of one window (FR-GIT-01, FR-GIT-03, FR-GIT-13, FR-GIT-14): the repository snapshot, the status
 * with line counts grouped for the Changes screen and the PageTree card, the identity and the branch list. The git,
 * compare and merge services are built on it.
 *
 * Refresh: the host's `repo-change` events carry a new snapshot (HEAD, index, refs, config, state files, locks); the
 * status is re-read (debounced, one run at a time) after those, after working-tree changes the workspace reports
 * (tree patches, `content-changed`, page invalidations: a page editor's or the diagram editor's write, D-36), and
 * after own operations. Each read drops the change marks of files that have no uncommitted change any more (D-36,
 * {@link RealContext.marks}).
 *
 * An open page is written every 0.5-2 s while the user types, an open diagram 1 s after each change (D-36). Once the
 * file shows as changed, those writes only move its line counts (and, typing a page's title, its tree node's title), so
 * they are read together once the writes pause ({@link OWN_WRITE_STATUS_MS}) instead of running a whole-repository
 * `git status` and numstat diff per write; a read is still at most one running plus one pending. A read whose result
 * equals the last one leaves the Changes view as it is (slow-disk audit).
 */
export interface GitCore {
  readonly ctx: RealContext;
  readonly pages: PagesModule;
  readonly pageService: PageService;
  readonly state: ValueStore<GitStateView | null>;
  readonly changes: ValueStore<ChangesView | null>;
  /** Every repo change of the open repository (after the snapshot was applied). */
  readonly repoChanges: Emitter<RepoChange>;
  host(): AppGitHostApi;
  repoId(): RepoId;
  snapshot(): RepoSnapshot | null;
  /** The last status read (`[]` before the first one). */
  status(): readonly StatusEntry[];
  identity(): Promise<GitIdentity>;
  /**
   * Reads the identity again. The user's global git config is outside the watcher (only the repository's own
   * `.git/config` reports changes), so a name and email set there are read on Refresh, on the window's focus while
   * one is missing, when the commit form asks while one is missing, and after a commit failed for want of them.
   */
  reloadIdentity(): Promise<GitIdentity>;
  /** Re-reads snapshot and status now. */
  refresh(): Promise<void>;
  /** Re-reads the status soon (debounced). */
  scheduleStatus(): void;
  /** Runs a pending status read now and resolves when none is pending or running (the status shows every change so far). */
  settled(): Promise<void>;
  /** Status reads started and Changes views built so far (tests, diagnostics). */
  stats(): { readonly statusReads: number; readonly changesBuilt: number };
  /** Wraps a network operation: `syncing` is true while it runs. */
  syncing<T>(p: Promise<T>): Promise<T>;
  /** After an own write: snapshot + status now, plus invalidations. */
  afterWrite(scopes?: readonly ('all' | 'branches' | 'history' | 'compare')[]): Promise<void>;
  docsRoot(): RelPath;
  rel(path: RelPath): string;
  titleOf(path: RelPath): string;
  protectedBranches(): readonly string[];
  isProtected(name: string | null): boolean;
  defaultBranch(): string;
  /** Local + remote branches (cached until refs, HEAD or the other worktrees change). */
  branches(): Promise<readonly BranchInfo[]>;
  workInProgress(): WorkInProgressView;
  /**
   * Set by the merge service: a merge GitEdit started, or a rebase its pull left behind (the record says so, also after
   * a restart), counts as `startedByGitEdit`. Called again whenever the record changed, which rebuilds the state.
   */
  setMergeOwned(owned: (kind: 'merge' | 'rebase') => boolean): void;
}

const STATUS_DEBOUNCE_MS = 120;
/**
 * The status read after an open page's write when the page already shows as changed: once the writes pause. Longer
 * than the longest gap between writes while the user types (2 s, D-36), so a burst of writes reads the status once.
 */
const OWN_WRITE_STATUS_MS = 2500;
const MAX_UNTRACKED_COUNTED = 200;
const MAX_COUNTED_BYTES = 1024 * 1024;
const MAX_DELETED_TITLE_READS = 200;

export function createGitCore(ctx: RealContext, pages: PagesModule, pageService: PageService): GitCore {
  const state = new ValueStore<GitStateView | null>(null);
  const changes = new ValueStore<ChangesView | null>(null);
  const repoChanges = new Emitter<RepoChange>();
  const host = () => gitHostOf(ctx);
  let snapshot: RepoSnapshot | null = null;
  let identity: GitIdentity | null = null;
  let identityLoad: Promise<GitIdentity> | null = null;
  let statusEntries: readonly StatusEntry[] = [];
  let counts: Counts = { staged: new Map(), unstaged: new Map(), sizes: new Map() };
  let untrackedCache = new Map<string, { key: string; lines: number | null }>();
  /** Titles of deleted pages (no longer in the tree), read from the version being deleted; cached by blob id. */
  let deletedTitles: ReadonlyMap<RelPath, string> = new Map();
  let titleByOid = new Map<string, string>();
  let branchCache: Promise<readonly BranchInfo[]> | null = null;
  let defaultBranch = 'main';
  let syncCount = 0;
  /** The repository's remotes (`git remote`), `null` until read: none means nothing to sync with or publish to. */
  let remoteCount: number | null = null;
  /** The web app: commits of this branch no remote has (`GitStateView.unpushed`); `null` until counted. */
  let unpushed: number | null = null;
  /** The latest count started: an older one that ends later does not overwrite it. */
  let unpushedSeq = 0;
  let generation = 0;
  let mergeOwned: (kind: 'merge' | 'rebase') => boolean = () => false;

  const repoId = (): RepoId => ctx.requireRepo().repoId;
  const docsRoot = (): RelPath => ctx.config.get()?.space.root ?? ctx.tree.get()?.docsRoot ?? '';
  const protectedBranches = (): readonly string[] => ctx.config.get()?.repo.git.protectedBranches ?? ['main'];
  let branchRemotes = new Set<string>(['origin']);
  /** The remotes that have branches, from the last branch list (`null` before the first): whether a `gone` upstream was deleted. */
  let remotesWithBranches: ReadonlySet<string> | null = null;
  /** `origin/main` is protected when `main` is (remote names from the branch list). */
  const isProtected = (name: string | null) => {
    if (!name) return false;
    const slash = name.indexOf('/');
    const short = slash > 0 && branchRemotes.has(name.slice(0, slash)) ? name.slice(slash + 1) : name;
    return protectedBranches().some((p) => p === name || p === short);
  };

  // --- state ---------------------------------------------------------------------------------------------------------
  const rebuildState = () => {
    const r = ctx.repo.get();
    if (!r || !snapshot) {
      if (state.get() !== null) state.set(null);
      return;
    }
    const s = snapshot;
    const op = s.operation;
    const view: GitStateView = {
      branch: s.head.branch,
      headSha: s.head.oid,
      headShortSha: s.head.oid ? s.head.oid.slice(0, 7) : null,
      upstream: s.upstream
        ? {
            name: s.upstream.name,
            ahead: s.upstream.ahead,
            behind: s.upstream.behind,
            gone: s.upstream.gone,
            // Deleted on the remote, rather than never there: its remote has branches of its own.
            ...(s.upstream.gone && remotesWithBranches?.has(s.upstream.remote) ? { deleted: true } : {}),
          }
        : null,
      lastFetchedAt: s.lastFetchedAt !== null ? new Date(s.lastFetchedAt).toISOString() : null,
      operation: op
        ? {
            kind: op.kind,
            id: operationId(op),
            oursLabel: op.oursLabel,
            theirsLabel: op.theirsLabel,
            startedByGitEdit: op.startedByGitEdit || ((op.kind === 'merge' || op.kind === 'rebase') && mergeOwned(op.kind)),
            ...(op.kind === 'rebase' && op.branch ? { branch: op.branch } : {}),
          }
        : null,
      locked: s.locks.length > 0,
      defaultBranch,
      protectedBranches: protectedBranches(),
      currentIsProtected: isProtected(s.head.branch),
      identity: { name: identity?.name ?? null, email: identity?.email ?? null },
      caps: { hooks: r.gitCaps.hooks, signing: r.gitCaps.signing, version: r.gitCaps.version },
      syncing: syncCount > 0,
      ...(remoteCount !== null ? { hasRemote: remoteCount > 0 } : {}),
      ...(unpushed !== null ? { unpushed } : {}),
    };
    const prev = state.get();
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) state.set(view);
  };

  const loadIdentity = (): Promise<GitIdentity> => {
    const gen = generation;
    identityLoad = host()
      .gitIdentity(repoId())
      .then((id) => {
        if (gen === generation) {
          identity = id;
          rebuildState();
        }
        return id;
      })
      .catch((err: unknown) => {
        identityLoad = null;
        throw err;
      });
    return identityLoad;
  };

  /** The web app only (its repo worker counts them): what exists only in this browser. */
  const loadUnpushed = async (): Promise<void> => {
    const h = host();
    if (ctx.deps.shell !== 'web' || !h.gitUnpushed) return;
    const gen = generation;
    // Counts overlap (after a write and on its repo-change): only the latest one may set it.
    const seq = ++unpushedSeq;
    const n = await h.gitUnpushed(repoId());
    if (gen !== generation || seq !== unpushedSeq || n === unpushed) return;
    unpushed = n;
    rebuildState();
  };

  /** Remotes live in the repository's config: read on open and when it changes (`git remote add` in a terminal). */
  const loadRemotes = async (): Promise<void> => {
    const gen = generation;
    const list = await host().gitRemotes(repoId());
    if (gen !== generation || remoteCount === list.length) return;
    remoteCount = list.length;
    rebuildState();
  };

  const loadBranches = (): Promise<readonly BranchInfo[]> => {
    const id = repoId();
    const p = host()
      .gitBranches(id, { includeRemote: true })
      .then((list) => {
        branchRemotes = new Set(list.filter((b) => b.kind === 'remote' && b.remote).map((b) => b.remote!));
        remotesWithBranches = branchRemotes;
        defaultBranch = pickDefaultBranch(list, protectedBranches(), snapshot?.head.branch ?? null);
        rebuildState();
        return list as readonly BranchInfo[];
      });
    p.catch(() => {
      if (branchCache === p) branchCache = null;
    });
    branchCache = p;
    return p;
  };

  // --- status ----------------------------------------------------------------------------------------------------------
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The pending read: `soon` (a change that may change the status) or `idle` (an open page written again, titles). */
  let timerKind: 'soon' | 'idle' | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  const waiters: (() => void)[] = [];
  const notifySettled = () => {
    if (timer || running) return;
    for (const w of waiters.splice(0)) w();
  };
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    timerKind = null;
  };
  /** Paths the last read showed as changed in the working tree (untracked, modified, deleted, unmerged). */
  let worktreeChanged = new Set<string>();
  /** The last tree seen (whether a new one changed more than titles). */
  let lastTree: TreeSnapshot | null = null;
  let changesBuilt = 0;

  // --- change marks follow the status (D-36) -------------------------------------------------------------------------
  /**
   * Status reads started so far, and per path ({@link pathKey}: an open page keeps its spelling, its marks follow git's)
   * or for all paths how many had started when the path was last written, changed on disk or moved: a read that started
   * before that may not show the change yet.
   */
  let reads = 0;
  let touchedAll = 0;
  let touched = new Map<string, number>();
  /**
   * Marks are kept until the file has no uncommitted change any more ("Marked until you commit", D-36): committed here
   * or outside GitEdit.md, discarded, changed back by hand, or deleted (a new file at that path starts unmarked). Not
   * from a read that may predate the file's last change, and never while an open page still has a write pending for
   * it (an AI edit reaches the disk a moment after its mark) or shows it deleted on disk ("Put it back" writes the text
   * with its marks again; the marks go at the first read after the page closes without it). git can see an open page's
   * file gone before the watcher has reported that to the page: `missing` ({@link missingOpenPages}) keeps those too.
   * Marks kept only because their page was open ({@link keptForOpen}) are read again when it closes. Marks follow git's
   * spelling of their file ({@link spellMarksAsListed}).
   */
  const pruneMarks = (started: number, entries: readonly StatusEntry[], missing: ReadonlySet<string>) => {
    spellMarksAsListed(started, entries);
    const kept: string[] = [];
    const unmarked = unmarkedBy(started, entries, kept);
    for (const p of unmarked) if (missing.has(p)) kept.push(p);
    for (const p of kept) {
      if (sessionOf(p)) keptForOpen.add(pathKey(p));
      // `missing` was read while the page was open, and it closed meanwhile: its close found nothing to read again.
      else scheduleStatus();
    }
    ctx.marks.clearPaths(unmarked.filter((p) => !missing.has(p)));
  };

  /**
   * Marked paths ({@link pathKey}) a read kept only because their page was open: it showed the file deleted on disk, or
   * git saw the file gone before the page did (`missing`). Closing such a page reads the status again, which drops the
   * marks if the file has no uncommitted change; closing any other marked page reads nothing (an AI edit of a page that
   * is not open opens and closes it, D-36: its write reads the status).
   */
  let keptForOpen = new Set<string>();

  /**
   * Compares a marked path with git's spelling of it under the file system's case rules: renamed outside GitEdit.md in
   * case only, a file is still the open page's (which keeps its path) on a case-insensitive disk.
   */
  const pathKey = (p: string): string => comparePathKey(p, ctx.repo.get()?.fsCaps.caseSensitive ?? true);
  /** Whether {@link pathKey} folds case. */
  const foldsCase = () => (ctx.repo.get()?.fsCaps.caseSensitive ?? true) !== true;

  /** The open page of a file under the file system's case rules ({@link pathKey}): it keeps the path it opened with. */
  const sessionOf = (p: string) => {
    const s = pages.sessions.get(p);
    if (s || !foldsCase()) return s;
    const key = pathKey(p);
    for (const [q, open] of pages.sessions) if (pathKey(q) === key) return open;
    return undefined;
  };

  /**
   * Marks follow git's spelling of their file: on a case-insensitive disk, a file renamed outside GitEdit.md in case only
   * is listed under its new spelling, which Changes, the page tree and a page opened from the tree look its marks up by.
   * They move there as they are (a page still open under the old spelling keeps showing them), unless the new spelling
   * has marks of its own or a page open with them. Not from a read that a workspace edit may have overtaken (it moves
   * marks).
   */
  const spellMarksAsListed = (started: number, entries: readonly StatusEntry[]) => {
    if (!foldsCase() || started <= touchedAll || ctx.workspaceEditRunning()) return;
    const marked = [...ctx.marks.summary.get().keys()];
    if (!marked.length) return;
    const exact = new Set<string>();
    /** Per {@link pathKey}: git's spelling of the file, `null` when it lists more than one. */
    const spelling = new Map<string, string | null>();
    for (const e of entries) {
      if (e.kind === 'ignored' || isGone(e)) continue;
      exact.add(e.path);
      const key = pathKey(e.path);
      spelling.set(key, spelling.has(key) && spelling.get(key) !== e.path ? null : e.path);
    }
    for (const p of marked) {
      const to = spelling.get(pathKey(p));
      if (!to || exact.has(p)) continue;
      const there = ctx.marks.get(to);
      if (there && (there.value.get().length || pages.sessions.has(to))) continue;
      ctx.marks.move(p, to);
    }
  };

  /**
   * The marked files a read shows without an uncommitted change ({@link pruneMarks}), before `missing`. `deletedOpen`
   * collects the ones kept because their open page shows the file deleted on disk.
   */
  const unmarkedBy = (started: number, entries: readonly StatusEntry[], deletedOpen?: string[]): string[] => {
    // A workspace edit moving files: their old paths read as deleted until the move has carried their marks along.
    if (started <= touchedAll || ctx.workspaceEditRunning()) return [];
    const marked = [...ctx.marks.summary.get().keys()];
    if (!marked.length) return [];
    const changed = new Set<string>();
    for (const e of entries) if (e.kind !== 'ignored' && !isGone(e)) changed.add(pathKey(e.path));
    return marked.filter((p) => {
      if (changed.has(pathKey(p)) || (touched.get(pathKey(p)) ?? 0) >= started) return false;
      const s = sessionOf(p);
      if (s?.state.get().deleted) deletedOpen?.push(p);
      return s === undefined || !(s.pending || s.state.get().deleted);
    });
  };

  /**
   * The open pages a read would unmark whose file is gone on disk: git saw it deleted before the watcher reported that
   * to the page, which then shows it deleted and keeps its marks ({@link pruneMarks}). A tracked file shows as deleted
   * in the status; a new file is just not listed any more, as after a commit, so the disk tells (one stat call, only
   * while an open page is about to lose its marks). Read before the read's result is applied; an open page that only
   * becomes a candidate meanwhile was written or changed on disk after the read started (`touched`).
   */
  const missingOpenPages = async (h: AppGitHostApi, id: RepoId, started: number, entries: readonly StatusEntry[]): Promise<ReadonlySet<string>> => {
    const open = unmarkedBy(started, entries).filter((p) => sessionOf(p) !== undefined);
    if (!open.length) return new Set();
    const gone = new Set(entries.filter(isGone).map((e) => pathKey(e.path)));
    const ask = open.filter((p) => !gone.has(pathKey(p)));
    // A failed stat keeps the marks: the next read asks again.
    const stats = ask.length ? await h.fsStatMany(id, ask).catch(() => ask.map(() => null)) : [];
    return new Set([...open.filter((p) => gone.has(pathKey(p))), ...ask.filter((_, i) => !stats[i])]);
  };

  /**
   * Titles of the pages a status deletes (in the index or the working tree). They are not in the page tree any more,
   * so the title comes from the version being deleted (the index's, else HEAD's), as Compare shows it, not from the
   * file name. Cached by blob id and path; at most {@link MAX_DELETED_TITLE_READS} new blobs per read.
   */
  const readDeletedTitles = async (entries: readonly StatusEntry[]): Promise<ReadonlyMap<RelPath, string>> => {
    const want: { path: RelPath; oid: string; key: string }[] = [];
    for (const e of entries) {
      if (e.kind !== 'tracked' || !isMarkdownPath(e.path) || (e.index !== 'deleted' && e.worktree !== 'deleted')) continue;
      const oid = e.index === 'deleted' ? e.headOid : e.indexOid;
      if (oid && !/^0+$/.test(oid)) want.push({ path: e.path, oid, key: `${oid}\0${e.path}` });
    }
    const next = new Map<string, string>();
    const out = new Map<RelPath, string>();
    const missing = want.filter((w) => !titleByOid.has(w.key)).slice(0, MAX_DELETED_TITLE_READS);
    const blobs = new Map(
      missing.length
        ? await host()
            .gitReadBlobs(repoId(), [...new Set(missing.map((w) => w.oid))])
            .catch(() => [] as [string, Uint8Array][])
        : [],
    );
    for (const w of want) {
      let title = titleByOid.get(w.key);
      const bytes = title === undefined ? blobs.get(w.oid) : undefined;
      if (bytes) title = await markdownTitle(tryDecode(bytes)?.text ?? '', w.path, ctx.pages);
      if (title === undefined) continue;
      next.set(w.key, title);
      out.set(w.path, title);
    }
    titleByOid = next;
    return out;
  };

  const readStatus = async (): Promise<void> => {
    const r = ctx.repo.get();
    // Not loaded yet (a tree or content event during open): without HEAD the staged diff would run against the empty
    // tree and count every line as added. `refresh()` reads the status once the snapshot lands.
    if (!r || !snapshot) return;
    const started = ++reads;
    const gen = generation;
    const h = host();
    const id = r.repoId;
    // The temp files of saves in progress (`.~gitedit-<hex>.tmp`, renamed over the page a moment later) and of saves
    // that never finished (a crash) are GitEdit's own, not changes: never listed, suggested or staged (NFR-05).
    const entries: readonly StatusEntry[] = (await h.gitStatus(id)).filter((e) => !isAtomicTempName(basename(e.path)));
    const head = snapshot?.head.oid ? 'HEAD' : emptyTreeOid(r.location.objectFormat);
    const hasStaged = entries.some((e) => e.kind === 'tracked' && e.index !== 'unmodified');
    const hasUnstaged = entries.some((e) => e.kind === 'tracked' && e.worktree !== 'unmodified');
    const [staged, unstaged] = await Promise.all([
      hasStaged ? h.gitDiffTrees(id, head, INDEX_REV, { numstat: true, renames: true }).catch(() => [] as FileChange[]) : Promise.resolve([] as FileChange[]),
      hasUnstaged
        ? h.gitDiffTrees(id, INDEX_REV, WORKTREE_REV, { numstat: true, renames: false }).catch(() => [] as FileChange[])
        : Promise.resolve([] as FileChange[]),
    ]);
    const next: Counts = { staged: byPath(staged), unstaged: byPath(unstaged), sizes: new Map() };
    // Untracked text files: line counts (cached by size + mtime); binary files and assets: sizes.
    const untracked = entries.filter((e) => e.kind === 'untracked' && !e.nestedRepository).slice(0, MAX_UNTRACKED_COUNTED);
    const binaryStaged = staged.filter((c) => c.binary && c.status !== 'D').map((c) => c.path);
    const statPaths = [...new Set([...untracked.map((e) => e.path), ...binaryStaged, ...unstaged.filter((c) => c.binary).map((c) => c.path)])];
    const stats = statPaths.length ? await h.fsStatMany(id, statPaths).catch(() => statPaths.map(() => null)) : [];
    const toRead: RelPath[] = [];
    const nextCache = new Map<string, { key: string; lines: number | null }>();
    statPaths.forEach((p, i) => {
      const st = stats[i];
      if (!st) return;
      next.sizes.set(p, st.size);
      if (!untracked.some((e) => e.path === p)) return;
      const key = `${st.size}:${st.mtimeMs}`;
      const cached = untrackedCache.get(p);
      if (cached && cached.key === key) nextCache.set(p, cached);
      else if (st.size <= MAX_COUNTED_BYTES) toRead.push(p);
      else nextCache.set(p, { key, lines: null });
    });
    if (toRead.length) {
      const read = await h.fsReadMany(id, toRead, { maxBytes: MAX_COUNTED_BYTES }).catch(() => [] as [RelPath, Uint8Array][]);
      for (const [p, bytes] of read) {
        const st = stats[statPaths.indexOf(p)];
        nextCache.set(p, { key: st ? `${st.size}:${st.mtimeMs}` : '', lines: countLines(bytes) });
      }
    }
    const [titles, missing] = await Promise.all([readDeletedTitles(entries), missingOpenPages(h, id, started, entries)]);
    if (gen !== generation || !ctx.repo.get()) return;
    // The same status as last time (an editor's write that moved nothing the Changes view shows): nothing to rebuild.
    const same =
      sameRecords(statusEntries, entries) &&
      sameCounts(counts, next) &&
      sameMap(untrackedCache, nextCache, sameRecord) &&
      sameMap(deletedTitles, titles, (x, y) => x === y);
    untrackedCache = nextCache;
    counts = next;
    statusEntries = entries;
    deletedTitles = titles;
    worktreeChanged = new Set(
      entries.filter((e) => e.kind === 'untracked' || e.kind === 'unmerged' || (e.kind === 'tracked' && e.worktree !== 'unmodified')).map((e) => e.path),
    );
    if (!same || !changes.get()) rebuildChanges();
    pruneMarks(started, entries, missing);
  };

  const runStatus = () => {
    if (running) {
      again = true;
      return;
    }
    running = readStatus()
      .catch((err: unknown) => {
        if (!isGitEditError(err, 'NO_REPOSITORY', 'RPC_CLOSED')) ctx.onError(err);
      })
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          runStatus();
        } else notifySettled();
      });
  };
  /**
   * Debounced read. `idle`: an open page written again while it already shows as changed, or a tree that changed only
   * titles, read once the writes pause; a `soon` read pending meanwhile covers it (it starts after this write), and a
   * `soon` request replaces it.
   */
  const scheduleStatus = (kind: 'soon' | 'idle' = 'soon') => {
    if (!ctx.repo.get()) return;
    if (kind === 'idle' && timerKind === 'soon') return;
    clearTimer();
    timerKind = kind;
    timer = setTimeout(
      () => {
        clearTimer();
        runStatus();
      },
      kind === 'idle' ? OWN_WRITE_STATUS_MS : STATUS_DEBOUNCE_MS,
    );
  };

  const rebuildChanges = () => {
    if (!ctx.repo.get()) {
      if (changes.get() !== null) changes.set(null);
      return;
    }
    const view = buildChangesView({
      entries: statusEntries,
      counts,
      untrackedLines: untrackedCache,
      tree: ctx.tree.get(),
      docsRoot: docsRoot(),
      deletedTitles,
    });
    changesBuilt++;
    const prev = changes.get();
    if (!prev || !sameChangesView(prev, view)) changes.set(view);
  };

  const refresh = async () => {
    const r = ctx.repo.get();
    if (!r) return;
    const gen = generation;
    const snap = await host().gitSnapshot(r.repoId);
    if (gen !== generation) return;
    snapshot = snap;
    rebuildState();
    void loadUnpushed().catch(() => {});
    clearTimer();
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
      runStatus();
    });
  };

  // --- lifecycle -------------------------------------------------------------------------------------------------------
  ctx.repo.subscribe((r) => {
    generation++;
    snapshot = null;
    identity = null;
    identityLoad = null;
    branchCache = null;
    statusEntries = [];
    counts = { staged: new Map(), unstaged: new Map(), sizes: new Map() };
    untrackedCache = new Map();
    deletedTitles = new Map();
    titleByOid = new Map();
    worktreeChanged = new Set();
    lastTree = null;
    touched = new Map();
    keptForOpen = new Set();
    defaultBranch = 'main';
    remoteCount = null;
    unpushed = null;
    remotesWithBranches = null;
    clearTimer();
    rebuildState();
    rebuildChanges();
    if (!r) return;
    void refresh().catch((err: unknown) => {
      if (!isGitEditError(err, 'NO_REPOSITORY', 'RPC_CLOSED')) ctx.onError(err);
    });
    void loadIdentity().catch(() => {});
    void loadBranches().catch(() => {});
    void loadRemotes().catch(() => {});
  });
  // Back in the window, maybe from a terminal where the user just set their name and email globally.
  globalThis.addEventListener?.('focus', () => {
    if (ctx.repo.get() && identity && (!identity.name || !identity.email)) void loadIdentity().catch(() => {});
  });
  ctx.host.on('repo-change', (e) => {
    const r = ctx.repo.get();
    if (!r || e.repoId !== r.repoId) return;
    snapshot = e.change.snapshot;
    const kinds = new Set(e.change.kinds);
    if (kinds.has('head') || kinds.has('refs') || kinds.has('fetch')) void loadUnpushed().catch(() => {});
    if (kinds.has('config')) {
      void loadIdentity().catch(() => {});
      void loadRemotes().catch(() => {});
    }
    // `worktree`: another worktree was added, removed or switched (the branch list names their folders).
    if (kinds.has('refs') || kinds.has('head') || kinds.has('fetch') || kinds.has('worktree')) {
      branchCache = null;
      void loadBranches().catch(() => {});
      ctx.invalidations.emit({ scope: 'branches' });
    }
    if (kinds.has('head') || kinds.has('refs')) {
      ctx.invalidations.emit({ scope: 'history', path: null });
      ctx.invalidations.emit({ scope: 'compare' });
    }
    rebuildState();
    scheduleStatus();
    repoChanges.emit(e.change);
  });
  ctx.tree.subscribe((tree) => {
    const prev = lastTree;
    lastTree = tree;
    rebuildChanges();
    // Typing a page's title (front matter or H1) changes its tree node with each write, just before the write itself is
    // reported: a tree that changed only titles reads with those writes, once they pause (the view above already shows
    // the new titles). New, removed, moved or newly changed files read soon.
    scheduleStatus(prev && tree && onlyTitlesChanged(prev, tree) ? 'idle' : 'soon');
  });
  ctx.config.subscribe(() => rebuildState());
  ctx.onWorkspaceEvent('content-changed', () => scheduleStatus());
  // An open page reloads (and may be marked) after this; status reads already running may predate the change.
  ctx.onWorkspaceEvent('open-file', (e) => void touched.set(pathKey(e.path), reads));
  // A read that started while a workspace edit moved files may show their old paths deleted (pruneMarks).
  ctx.hooks.afterApply.add(() => void (touchedAll = reads));
  // A marked page closed whose marks reads kept only because it was open (a page deleted on disk and closed without "Put
  // it back", or one whose file git saw gone before the page did): the next read drops them if the file has no
  // uncommitted change (nothing else may read soon). Any other close reads nothing.
  pages.sessionChanges.subscribe((c) => {
    if (c.kind !== 'closed') return;
    const key = pathKey(c.path);
    const kept = keptForOpen.delete(key);
    if ((kept || c.session.state.get().deleted) && [...ctx.marks.summary.get().keys()].some((p) => pathKey(p) === key)) scheduleStatus();
  });
  ctx.invalidations.subscribe((inv) => {
    // A page written (or changed on disk), or a structural edit or git operation done: reads running now may predate it.
    if (inv.scope === 'page') touched.set(pathKey(inv.path), reads);
    else if (inv.scope === 'all') touchedAll = reads;
    // An open page that already shows as changed, written again while the user types, or a diagram that does, written
    // again by its editor 1 s after each change (the diagram service's invalidation; D-36): read once the writes pause.
    // Otherwise soon: the file joins Changes. Changes on disk come with `content-changed` (read soon).
    if (inv.scope === 'page') scheduleStatus(worktreeChanged.has(inv.path) && (pages.sessions.has(inv.path) || isDiagramPath(inv.path)) ? 'idle' : 'soon');
    else if (inv.scope === 'all') scheduleStatus();
  });

  const workInProgress = (): WorkInProgressView => {
    const c = changes.get();
    const paths = new Set<string>();
    if (c) for (const g of ['staged', 'unstaged', 'conflicted'] as const) for (const e of c.groups[g]) paths.add(e.path);
    return { uncommittedChanges: paths.size };
  };

  return {
    ctx,
    pages,
    pageService,
    state,
    changes,
    repoChanges,
    host,
    repoId,
    snapshot: () => snapshot,
    status: () => statusEntries,
    identity: () => (identity ? Promise.resolve(identity) : (identityLoad ?? loadIdentity())),
    reloadIdentity: () => loadIdentity(),
    refresh,
    scheduleStatus,
    settled: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve);
        // Nobody waits for a debounce (opening the commit dialog, Commit all, a merge): a pending read runs now.
        if (timer) {
          clearTimer();
          runStatus();
        }
        notifySettled();
      }),
    stats: () => ({ statusReads: reads, changesBuilt }),
    async syncing(p) {
      syncCount++;
      rebuildState();
      try {
        return await p;
      } finally {
        syncCount--;
        rebuildState();
      }
    },
    async afterWrite(scopes = ['all']) {
      branchCache = null;
      await refresh().catch((err: unknown) => {
        if (!isGitEditError(err, 'NO_REPOSITORY', 'RPC_CLOSED')) ctx.onError(err);
      });
      void loadBranches().catch(() => {});
      for (const s of scopes) ctx.invalidations.emit(s === 'history' ? { scope: 'history', path: null } : { scope: s });
    },
    docsRoot,
    rel: (p) => docsRel(docsRoot(), p),
    titleOf: (p) => treeTitle(ctx.tree.get(), p) ?? deletedTitles.get(p) ?? fileTitle(p),
    protectedBranches,
    isProtected,
    defaultBranch: () => defaultBranch,
    branches: () => branchCache ?? loadBranches(),
    workInProgress,
    setMergeOwned(owned) {
      mergeOwned = owned;
      rebuildState();
    },
  };
}

interface Counts {
  readonly staged: ReadonlyMap<string, FileChange>;
  readonly unstaged: ReadonlyMap<string, FileChange>;
  readonly sizes: Map<string, number>;
}

/** Whether two records of primitive values (status entries, line counts, Changes rows) hold the same values. */
function sameRecord(a: object, b: object): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) return false;
  return true;
}

function sameRecords(a: readonly object[], b: readonly object[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameRecord(a[i]!, b[i]!)) return false;
  return true;
}

function sameMap<V>(a: ReadonlyMap<string, V>, b: ReadonlyMap<string, V>, same: (x: V, y: V) => boolean): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (w === undefined || !same(v, w)) return false;
  }
  return true;
}

function sameCounts(a: Counts, b: Counts): boolean {
  return sameMap(a.staged, b.staged, sameRecord) && sameMap(a.unstaged, b.unstaged, sameRecord) && sameMap(a.sizes, b.sizes, (x, y) => x === y);
}

/** Whether a Changes view shows the same as another (per row, without serializing either). */
function sameChangesView(a: ChangesView, b: ChangesView): boolean {
  if (!sameRecord(a.summary, b.summary)) return false;
  for (const g of ['unstaged', 'staged', 'conflicted'] as const) if (!sameRecords(a.groups[g], b.groups[g])) return false;
  return true;
}

/**
 * Whether a tree differs from the one before only in titles, descriptions and the order they give (typing a page's
 * title): the same docs root and files, in the same folders, with the same status letters and sizes. Counts alone do
 * not tell (a page deleted on disk and written back keeps them but changes its letter). Unchanged nodes are shared
 * (`applyTreePatch`), so only replaced ones are compared field by field.
 */
export function onlyTitlesChanged(a: TreeSnapshot, b: TreeSnapshot): boolean {
  if (a.docsRoot !== b.docsRoot || a.nodes.size !== b.nodes.size) return false;
  if (a.changes?.changeCount !== b.changes?.changeCount || a.changes?.pageCount !== b.changes?.pageCount) return false;
  const fa = a.agentFiles ?? [];
  const fb = b.agentFiles ?? [];
  if (fa !== fb && (fa.length !== fb.length || fa.some((f, i) => f.path !== fb[i]!.path || f.status !== fb[i]!.status))) return false;
  for (const [id, n] of b.nodes) {
    const o = a.nodes.get(id);
    if (o === n) continue;
    if (!o || o.kind !== n.kind || o.path !== n.path || o.pagePath !== n.pagePath || o.parentId !== n.parentId) return false;
    if (o.status !== n.status || o.sizeBytes !== n.sizeBytes) return false;
  }
  return true;
}

function byPath(list: readonly FileChange[]): Map<string, FileChange> {
  const m = new Map<string, FileChange>();
  for (const c of list) m.set(c.path, c);
  return m;
}

/** A tracked file the status shows deleted, in the index or the working tree. */
function isGone(e: StatusEntry): boolean {
  return e.kind === 'tracked' && (e.index === 'deleted' || e.worktree === 'deleted');
}

/** Lines of a text file (`null` for binary content: NUL bytes). */
export function countLines(bytes: Uint8Array): number | null {
  if (bytes.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0) return null;
    if (b === 10) lines++;
  }
  return bytes[bytes.length - 1] === 10 ? lines : lines + 1;
}

/** The default branch ("Compare with main"): main/master/trunk if it exists, else the first protected one. */
export function pickDefaultBranch(list: readonly BranchInfo[], protectedBranches: readonly string[], current: string | null): string {
  const names = new Set<string>();
  for (const b of list) names.add(b.kind === 'remote' && b.remote ? b.name.slice(b.remote.length + 1) : b.name);
  for (const n of ['main', 'master', 'trunk']) if (names.has(n)) return n;
  for (const p of protectedBranches) if (names.has(p)) return p;
  return current ?? protectedBranches[0] ?? 'main';
}

const INDEX_LETTER: Partial<Record<StatusEntry['index'], 'M' | 'A' | 'D' | 'R'>> = {
  modified: 'M',
  'type-changed': 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'R',
};

export interface ChangesInput {
  readonly entries: readonly StatusEntry[];
  readonly counts: Counts;
  readonly untrackedLines: ReadonlyMap<string, { readonly lines: number | null }>;
  readonly tree: TreeSnapshot | null;
  readonly docsRoot: RelPath;
  /** Titles of deleted pages, which the tree no longer has (read from the version being deleted). */
  readonly deletedTitles?: ReadonlyMap<RelPath, string>;
}

/**
 * The Changes groups (Changes.md §5/§8): staged = HEAD vs index, unstaged = index vs working tree (untracked files
 * count as `A`), conflicted = unmerged paths (editors write every edit, D-36, so open pages are here too). A file with staged and
 * unstaged changes appears in both groups. Assets carry their page (`pagePath`) and show their folder as the path.
 * Pages are titled from the tree; deleted pages by the title they had. Submodules are linked-repository rows
 * (`linkedRepository`: new commits, local edits) without line counts, and so is a folder that is a repository of its
 * own (`nested`).
 */
export function buildChangesView(input: ChangesInput): ChangesView {
  const { tree, docsRoot } = input;
  const entry = (
    path: RelPath,
    status: ChangeEntry['status'],
    o: { oldPath?: RelPath; change?: FileChange; lines?: number | null; linked?: ChangeEntry['linkedRepository'] } = {},
  ): ChangeEntry => {
    const isAsset = !isMarkdownPath(path);
    const page = ownerPageOf(tree, path);
    const title = isAsset ? basename(path) : (treeTitle(tree, path) ?? input.deletedTitles?.get(path) ?? fileTitle(path));
    const folder = dirname(path);
    const inFolder = folder ? `${docsRel(docsRoot, folder)}/` : '';
    // A linked repository's line counts are git's "Subproject commit" lines: the row says what changed in it instead.
    if (o.linked) return { path, displayPath: inFolder, title: basename(path), isAsset: true, pagePath: page, status, linkedRepository: o.linked };
    const c = o.change;
    const binary = c?.binary === true || o.lines === null;
    const added = binary ? undefined : (c?.additions ?? o.lines ?? undefined);
    const removed = binary ? undefined : c?.deletions;
    const size = input.counts.sizes.get(path);
    return {
      path,
      displayPath: isAsset ? inFolder : docsRel(docsRoot, path),
      ...(o.oldPath ? { oldPath: o.oldPath } : {}),
      title,
      isAsset,
      pagePath: page,
      status,
      ...(added !== undefined && added > 0 ? { added } : {}),
      ...(removed !== undefined && removed > 0 ? { removed } : {}),
      ...((binary || (isAsset && added === undefined)) && size !== undefined ? { sizeBytes: size } : {}),
    };
  };
  const groups: Record<ChangeGroup, ChangeEntry[]> = { unstaged: [], staged: [], conflicted: [] };
  for (const e of input.entries) {
    if (e.kind === 'ignored') continue;
    if (e.kind === 'unmerged') {
      groups.conflicted.push(entry(e.path, 'U'));
      continue;
    }
    if (e.kind === 'untracked') {
      // A folder that is a repository of its own (not a submodule): a linked-repository row with nothing to commit here.
      if (e.nestedRepository) groups.unstaged.push(entry(e.path, 'A', { linked: { newCommits: false, localEdits: false, nested: true } }));
      else groups.unstaged.push(entry(e.path, 'A', { lines: input.untrackedLines.get(e.path)?.lines ?? undefined }));
      continue;
    }
    // A submodule (gitlink): staged, its commit moved; in the working tree, another commit and/or edits inside it.
    const sub = e.submodule ? e.submoduleChanges : undefined;
    const staged = INDEX_LETTER[e.index];
    if (staged) {
      const c = input.counts.staged.get(e.path);
      const linked = e.submodule ? { linked: { newCommits: true, localEdits: false } } : {};
      groups.staged.push(entry(e.path, staged, { ...(e.origPath ? { oldPath: e.origPath } : {}), ...(c ? { change: c } : {}), ...linked }));
    }
    const unstaged = INDEX_LETTER[e.worktree];
    if (unstaged) {
      const c = input.counts.unstaged.get(e.path);
      const linked = e.submodule ? { linked: { newCommits: sub?.commit ?? true, localEdits: (sub?.modified ?? false) || (sub?.untracked ?? false) } } : {};
      groups.unstaged.push(entry(e.path, unstaged === 'R' ? 'M' : unstaged, { ...(c ? { change: c } : {}), ...linked }));
    }
  }
  const order = (a: ChangeEntry, b: ChangeEntry) => {
    const ka = a.pagePath ?? a.path;
    const kb = b.pagePath ?? b.path;
    if (ka !== kb) return ka < kb ? -1 : 1;
    if (a.isAsset !== b.isAsset) return a.isAsset ? 1 : -1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  };
  for (const g of Object.values(groups)) g.sort(order);
  const changed = new Set<string>();
  const pages = new Set<string>();
  for (const g of ['staged', 'unstaged', 'conflicted'] as const) {
    for (const e of groups[g]) {
      changed.add(e.path);
      // Files outside any page (`.gitedit/config.yml`, scripts) are changes but not pages.
      if (e.pagePath || isMarkdownPath(e.path)) pages.add(e.pagePath ?? e.path);
    }
  }
  return {
    groups,
    summary: { changeCount: changed.size, pageCount: pages.size },
  };
}

export function requireBranch(state: GitStateView | null): string {
  const b = state?.branch;
  if (!b) throw new GitEditError('INVALID_REF', 'You are not on a branch right now (detached HEAD). Switch to a branch first.');
  return b;
}
