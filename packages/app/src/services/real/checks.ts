import { GitEditError, ValueStore, isGitEditError, runTask, throwIfAborted, type Observable, type RelPath, type Task } from '@gitedit/platform';
import { DEFAULT_ENCODING, LineIndex, applyEdits, diffToEdit, encode, mapEncoding, mapRange, normalizeEdits, type TextEdit } from '@gitedit/text';
import { INDEX_REV, WORKTREE_REV } from '@gitedit/git';
import { diffTextEdits, isMarkdownPath } from '@gitedit/workspace';
import {
  CHECKS_CONFIG_PATH,
  MAX_CHECKS_FILE_BYTES,
  PROJECT_DICTIONARY_PATH,
  addRuleOverride,
  addToWordList,
  compareWords,
  disableRule,
  effectiveSeverity,
  parseChecksConfig,
  planAutofix,
  planFix,
  setCommitBlock,
  type ChecksConfig,
  type Fix,
  type Problem,
  type RelatedLocation,
} from '@gitedit/checks';
import { DICTIONARY_CATALOGUE, dictionaryFor } from '@gitedit/spell/catalogue';
import type { CheckScopeResolved, ChecksRunResult, IgnoredKey, PageFile } from '../../workers/api';
import { ignoredKeyOf, ignoredPredicate, storedIgnoredKey } from '../../workers/checksIgnore';
import { MAX_KEPT_FIXES, moveKeptFixes, reanchorThrough, type KeptFix } from '../checksAnchor';
import { NO_COMMIT_CHECKS, commitChecksView, withSafetyBlock } from '../commitChecks';
import { LIVE_DELAY_MS, isLiveRule } from '../checksLive';
import { CHECKS_FILE_PATHS, CHECKS_FILE_STARTERS, checksFilesView, sameChecksFiles, type ChecksFilePath, type ChecksFileRead } from '../checksFiles';
import type {
  CheckScope,
  ChecksFileKind,
  ChecksFilesView,
  ChecksRunInfo,
  ChecksService,
  ChecksState,
  CommitCheckRequest,
  CommitChecksView,
  DictionaryView,
  IgnoreScope,
  ProblemView,
  UserSettings,
  WorkspaceService,
} from '../types';
import type { RealContext } from './context';
import { emptyTreeOid, fileTitle, gitHostOf, hostTaskId, plural, treeTitle } from './gitHost';
import type { PagesModule, SessionChange } from './pages';
import type { RealPageSession } from './session';

/**
 * The real ChecksService (FR-CHECK-01..20, FR-LINK-03/04, D-33) over the checks worker. Same semantics as the mock
 * (`services/mock/checks.ts`); the worker does every check, this module keeps the list:
 *
 * - **Runs** (FR-CHECK-01): a cancellable task; "Pages changed on this branch" is the merge base of the default branch
 *   (or `origin/<name>`) with HEAD, diffed against the working tree (untracked files included), plus open pages whose
 *   last edits are not written yet (D-36). Open editor buffers are checked instead of the files. A run started while another runs cancels it; a
 *   cancelled or failed run goes back to the state it started from.
 * - **Re-anchoring** (FR-CHECK-03): problems follow every change of a checked page through their text quotes: open
 *   editors' edits (batched, at most every {@link FLUSH_MS}), files changed on disk (re-read), workspace edits and
 *   undo. A problem whose text is gone is `outdated` (and opens again when its text comes back); a changed page or file
 *   list makes the list `stale`. Fixes applied here never make a page stale.
 * - **Fixes** (FR-CHECK-08/09): an open page gets one undoable editor change (`incoming`, reason `fix`); closed pages
 *   one undoable workspace edit (`textEdits`, toast with Undo). Every fix is verified against the page's current text.
 * - **Settings**: "ignore once" in app data `repo/<id>/checks-ignored`, rules in `.gitedit/checks.json`, words in
 *   `.gitedit/dictionary.txt` (both through the workspace's checked saves) or the personal dictionary (app data
 *   `spelling/user-words`), dictionaries through the host, the network opt-in in `repo/<id>/checks-network`.
 * - **The checks files** (Settings → Checks, `files`): read through the workspace worker while someone watches, again
 *   after each change (watcher events, git, the writes here, which the watcher does not report). "Open file" asks the
 *   shell (`deps.openRepositoryFile`: main builds the path); "Create file" saves a starter text first. Nothing of the
 *   app is ever written into the repository (FR-GIT-11): only these files, and only when the user asks.
 *
 * The main thread never keeps the text of closed pages: their problems refer to the file the worker read, and when
 * that file changes it is read again and the problems are found by their quotes. Heavy work stays in the worker.
 */
export interface ChecksServiceDeps {
  readonly pages: PagesModule;
  /** Planned, undoable workspace edits (fixes of pages without an open editor; the toast with Undo). */
  readonly workspace: Pick<WorkspaceService, 'plan' | 'apply'>;
  /** Short name of the default branch (git state), for "Pages changed on this branch". */
  readonly defaultBranch: () => string;
}

/** Open editors' changes are re-anchored in batches at most this often (keeps the typing path cheap, NFR-03). */
const FLUSH_MS = 120;
/** "Ignore once" keys kept per repository (oldest dropped first). */
const MAX_IGNORED = 5000;
/** Suggestions offered for a spelling problem ("More suggestions…"). */
const MAX_FIXES = 10;
const PERSONAL_WORDS_KEY = 'spelling/user-words';
const ignoredKey = (repoId: string) => `repo/${repoId}/checks-ignored`;
const networkKey = (repoId: string) => `repo/${repoId}/checks-network`;

/** One change of a page's text: `edits` lead from `prev` (`null`: unknown, find the problems by their quotes) to `text`. */
interface Step {
  readonly prev: string | null;
  readonly edits: readonly TextEdit[];
  readonly text: string;
}

/** What is known about a checked page. */
interface Tracked {
  /** The text the problems are anchored to; `null` while it is the file the worker read (not kept here). */
  text: string | null;
  /** The text the page was checked in, when known (moved along by fixes applied here); `text !== base` is stale. */
  base: string | null;
  /**
   * `base` was not seen by the check: it is the file as read later (for a fix, or when an editor opened the page),
   * taken to be what the worker read. A change of the file reported afterwards may have happened before that read,
   * so it makes the page stale.
   */
  assumed: boolean;
  /** Changed by something else after the check where the texts cannot tell (stale until checked again). */
  changed: boolean;
  /** The page is gone (deleted, moved, not text any more): its problems are outdated. */
  gone: boolean;
  /** Checked in an all-pages run (orphan detection). */
  readonly allPages: boolean;
  /** Key of the file list the page was checked against (links): another list now makes it stale. */
  readonly filesKey: string | null;
  /** Bumped by every re-read from disk, so an older read never wins. */
  version: number;
  /**
   * Problems fixed here since the check, anchored to `text` like the list: an undo of the fix brings them back (B8).
   * A new check of the page (a new entry) forgets them.
   */
  fixed?: KeptFix<ProblemView>[];
  /** Ids of fixed problems listed again (their fix was undone): edited away again (a redo), they are kept again. */
  revived?: Set<string>;
  /**
   * Only checked while typing (F31, D-57), never by a run: its problems are the live rules' only, and it is never out of date
   * ("Run again" does not cover it). A run or a full check of the page replaces the entry.
   */
  liveOnly?: boolean;
}

interface ActiveRun {
  readonly prev: { readonly status: ChecksState['status']; readonly lastRun: ChecksRunInfo | null };
  task: Task<void> | null;
  /** Pages changed by something else (disk, workspace edits) while the run went on. */
  readonly touched: Set<RelPath>;
  readonly journal: RunJournal;
}

/**
 * What the user changed here while a run went on. The run reads the settings once, at its start, and each page once,
 * so its results may not show these changes; they are applied to the results when they arrive (`install`, then
 * `afterRun`). "Ignore once" needs no entry: the results are filtered by the keys as they are then.
 */
interface RunJournal {
  /** Pages fixed, or checked again ("Ignore rule on this page"): their list is newer than the run's; checked again after it. */
  readonly kept: Set<RelPath>;
  /** Rules turned off for the repository, with the settings after the change (a page's front matter may turn one on). */
  readonly rulesOff: Map<Problem['rule'], ChecksConfig>;
  /** Words added to the project or the personal dictionary. */
  readonly words: Set<string>;
  /** Dictionaries installed (catalogue tags). */
  readonly languages: Set<string>;
}

const newJournal = (): RunJournal => ({ kept: new Set(), rulesOff: new Map(), words: new Set(), languages: new Set() });

interface ClosedChange {
  readonly path: RelPath;
  /** The text the edits apply to (the file when it was read) and its blob. */
  readonly text: string;
  readonly oid: string;
  readonly edits: readonly TextEdit[];
  readonly fixed: readonly string[];
}

/** A page's problems while they are moved through some steps (see `reanchorPage`). */
interface Moving {
  readonly v: ProblemView;
  /** Where the problem is now: re-anchored while its quote was found, else only mapped (`lost`). */
  readonly cur: ProblemView;
  readonly lost: boolean;
  /** Found by searching (not where the edits put it): it gives way to a problem of its rule that was not. */
  readonly searched: boolean;
}

const NO_PROBLEMS: readonly ProblemView[] = Object.freeze([]);
const NO_STRINGS: readonly string[] = Object.freeze([]);
const ALL_PAGES: CheckScope = Object.freeze({ kind: 'all' });
const cancelled = () => new GitEditError('CANCELLED', 'The checks were cancelled.');
const noRepository = () => new GitEditError('NO_REPOSITORY', 'No repository is open.');
const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const sameRelated = (a: readonly RelatedLocation[] | undefined, b: readonly RelatedLocation[] | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x.page === b[i]!.page && x.from === b[i]!.from && x.to === b[i]!.to));

const sameState = (a: ChecksState, b: ChecksState) =>
  a.status === b.status &&
  (a.progress === b.progress || (a.progress !== null && b.progress !== null && a.progress.done === b.progress.done && a.progress.total === b.progress.total)) &&
  a.lastRun === b.lastRun &&
  a.problems === b.problems &&
  a.stale === b.stale &&
  a.rerunScope === b.rerunScope &&
  a.languagesMissing === b.languagesMissing;

const sameScope = (a: CheckScope, b: CheckScope) => a.kind === b.kind && (a.kind !== 'page' || (b.kind === 'page' && a.path === b.path));

/** The page may be out of date: changed or gone since it was checked, or checked against another file list. */
const pageStale = (t: Tracked, filesKey: string | null): boolean =>
  !t.liveOnly &&
  (t.gone || t.changed || (t.text !== null && t.base !== null && t.text !== t.base) || (filesKey !== null && t.filesKey !== null && t.filesKey !== filesKey));

const compareViews = (a: ProblemView, b: ProblemView) =>
  a.from - b.from || a.to - b.to || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const isPageLevel = (p: Pick<Problem, 'from' | 'to' | 'quote'>) => p.from === 0 && p.to === 0 && p.quote.exact === '';

/** A listed problem is still what a check reports (cheap fields first; the nested ones as JSON). */
function sameProblem(v: ProblemView, p: Problem): boolean {
  return (
    v.from === p.from &&
    v.to === p.to &&
    v.line === p.line &&
    v.column === p.column &&
    v.rule === p.rule &&
    v.severity === p.severity &&
    v.message === p.message &&
    v.quote.exact === p.quote.exact &&
    v.quote.prefix === p.quote.prefix &&
    v.quote.suffix === p.quote.suffix &&
    JSON.stringify([v.fixes, v.actions, v.data, v.related]) === JSON.stringify([p.fixes, p.actions, p.data, p.related])
  );
}

/**
 * Key of a file list for "the file list changed" (links). `.gitedit/` files do not count: writing `checks.json` or the
 * project dictionary must not make every page stale. A hash, so comparing keys stays cheap for large repositories.
 */
function filesKeyOf(paths: readonly RelPath[]): string {
  const list = paths.filter((p) => !p.startsWith('.gitedit/')).sort();
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c ^ list.length;
  for (const p of list) {
    for (let i = 0; i <= p.length; i++) {
      const c = i < p.length ? p.charCodeAt(i) : 10;
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x5bd1e995);
      h2 ^= h2 >>> 15;
    }
  }
  return `${list.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

/** A batch that leads from `prev` to `text`, or `null` when `edits` do not (lengths and ranges are checked). */
function validStep(prev: string, edits: readonly TextEdit[], text: string): readonly TextEdit[] | null {
  try {
    const batch = normalizeEdits(edits, prev.length);
    let len = prev.length;
    for (const e of batch) len += e.insert.length - (e.to - e.from);
    return len === text.length ? batch : null;
  } catch {
    return null;
  }
}

/** Fix edits moved by `delta` (they keep their place relative to the problem's range). */
function shiftFixes(fixes: readonly Fix[], delta: number): readonly Fix[] {
  return delta === 0 ? fixes : fixes.map((f) => ({ ...f, edits: f.edits.map((e) => ({ from: e.from + delta, to: e.to + delta, insert: e.insert })) }));
}

/**
 * A problem whose quote is lost, moved to `range` by `batch`: its fix edits keep their place relative to the range (so
 * they fit again if the quote comes back), its related ranges on the page follow the batch.
 */
function lostAt(p: ProblemView, range: { readonly from: number; readonly to: number }, batch: readonly TextEdit[]): ProblemView {
  const moveRelated = batch.length > 0 && p.related !== undefined;
  if (range.from === p.from && range.to === p.to && !moveRelated) return p;
  const related = moveRelated ? p.related!.map((r) => (r.page === p.page ? { ...r, ...mapRange(batch, { from: r.from, to: r.to }) } : r)) : p.related;
  return { ...p, from: range.from, to: range.to, fixes: shiftFixes(p.fixes, range.from - p.from), ...(related ? { related } : {}) };
}

export function createChecksService(ctx: RealContext, deps: ChecksServiceDeps): ChecksService {
  const cw = ctx.checksWorker;
  const ws = ctx.workspaceWorker;
  /** The shell's "open in the app the OS uses" for the checks files (desktop main); absent: no `openFile`. */
  const openInShell = ctx.deps.openRepositoryFile;

  // --- state ---------------------------------------------------------------------------------------------------------
  let status: ChecksState['status'] = 'none';
  let progress: ChecksState['progress'] = null;
  let lastRun: ChecksRunInfo | null = null;
  /** Problems by page; each list sorted by `from` and frozen (published as is). */
  const byPage = new Map<RelPath, readonly ProblemView[]>();
  const tracked = new Map<RelPath, Tracked>();
  let listCache = NO_PROBLEMS;
  let missingCache = NO_STRINGS;
  let rerunCache = ALL_PAGES;
  let listDirty = false;
  /** Pages the last finished run checked (what "Run again" covers without widening, see `rerunScopeNow`). */
  let lastChecked: ReadonlySet<RelPath> = new Set();
  /** Key of the repository's file list now (`null`: not known yet), and of the list the worker has. */
  let currentFilesKey: string | null = null;
  let workerFilesKey: string | null = null;
  let filesKnownVersion = -1;
  let filesEventVersion = -1;
  let active: ActiveRun | null = null;
  /** The open repository and a counter that changes with it (async work of an older repository is dropped). */
  let repoId: string | null = null;
  let repoGen = 0;
  let ignored: IgnoredKey[] = [];
  let repoLoaded: Promise<void> = Promise.resolve();
  const externalLinks = new ValueStore<boolean>(false);
  const personal = new ValueStore<readonly string[]>(NO_STRINGS, sameList);
  const dictionaries = new ValueStore<readonly DictionaryView[]>(catalogueViews(new Map()));
  const state = new ValueStore<ChecksState>(
    { status, progress, lastRun, problems: NO_PROBLEMS, stale: false, rerunScope: ALL_PAGES, languagesMissing: NO_STRINGS },
    sameState,
  );
  const pageStores = new Map<string, ValueStore<readonly ProblemView[]>>();
  /** Open-editor changes not re-anchored yet (see {@link FLUSH_MS}). */
  const pending = new Map<RelPath, Step[]>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Checks while typing (F31, D-57): Settings › Spelling "Check while typing". */
  let liveOn = ctx.settings.get().checksWhileTyping;
  /** Per page with an editor: the timer of its next live check, whether one runs, and whether another one is due after it. */
  const live = new Map<RelPath, { timer: ReturnType<typeof setTimeout> | null; running: boolean; again: boolean }>();
  /** Bumped when live results must no longer land (repository changed, "Clear all", the setting turned off). */
  let liveGen = 0;
  /** Pages whose own fix is being applied (their text-change events are handled by the fix). */
  const applyingFix = new Set<RelPath>();
  /** Plans of fixes applied here (their `afterApply` is handled by the fix; an undo is someone else's change). */
  const ownPlans = new Set<string>();

  const requireRepo = (): string => {
    const r = ctx.repo.get();
    if (!r) throw noRepository();
    return r.repoId;
  };
  const sessionOf = (path: RelPath): RealPageSession | null => {
    const s = deps.pages.sessions.get(path);
    return s && !s.closed ? s : null;
  };
  const treePages = (): RelPath[] => {
    const t = ctx.tree.get();
    const out: RelPath[] = [];
    if (t) for (const n of t.nodes.values()) if (n.pagePath) out.push(n.pagePath);
    return out;
  };
  const titleOf = (path: RelPath): string => treeTitle(ctx.tree.get(), path) ?? fileTitle(path);
  const titles = (): Record<RelPath, string> => {
    const out: Record<RelPath, string> = {};
    const t = ctx.tree.get();
    if (t) for (const n of t.nodes.values()) if (n.pagePath && n.title) out[n.pagePath] = n.title;
    return out;
  };

  // --- publishing ------------------------------------------------------------------------------------------------------
  const isStale = (): boolean => {
    for (const t of tracked.values()) if (pageStale(t, currentFilesKey)) return true;
    return false;
  };

  /**
   * What "Run again" checks: the last run's scope, widened to the pages that may be out of date (staleness is per page,
   * also for pages of earlier runs): the one such page it does not cover, else all pages (more than one, or a page
   * that is gone: only "All pages" drops it from the list).
   */
  const rerunScopeNow = (): CheckScope => {
    const last = lastRun?.scope ?? ALL_PAGES;
    if (last.kind === 'all') return last;
    let outside: RelPath | null = null;
    for (const [path, t] of tracked) {
      if (!pageStale(t, currentFilesKey)) continue;
      if (t.gone) return ALL_PAGES;
      if (last.kind === 'page' ? path === last.path : lastChecked.has(path)) continue;
      if (outside !== null) return ALL_PAGES;
      outside = path;
    }
    return outside === null ? last : { kind: 'page', path: outside };
  };

  const publish = () => {
    if (listDirty) {
      listDirty = false;
      listCache = Object.freeze([...byPage.keys()].sort().flatMap((k) => byPage.get(k)!));
      const missing = [
        ...new Set(
          listCache.filter((p) => p.rule === 'spelling/dictionary-missing' && p.data?.lang).map((p) => dictionaryFor(p.data!.lang!)?.lang ?? p.data!.lang!),
        ),
      ].sort();
      if (!sameList(missing, missingCache)) missingCache = Object.freeze(missing);
    }
    const rerunScope = rerunScopeNow();
    if (!sameScope(rerunScope, rerunCache)) rerunCache = rerunScope;
    state.set({ status, progress, lastRun, problems: listCache, stale: isStale(), rerunScope: rerunCache, languagesMissing: missingCache });
    for (const [path, store] of pageStores) store.set(byPage.get(path) ?? NO_PROBLEMS);
  };

  const setPage = (path: RelPath, views: readonly ProblemView[]) => {
    const sorted = [...views].sort(compareViews);
    const old = byPage.get(path);
    if (old ? sameList(old, sorted) : sorted.length === 0) return;
    if (sorted.length === 0) byPage.delete(path);
    else byPage.set(path, Object.freeze(sorted));
    listDirty = true;
  };

  /** Views of freshly checked problems, reusing the view objects of unchanged problems (identity-stable). */
  const toViews = (problems: readonly Problem[], title: string, old: readonly ProblemView[]): ProblemView[] => {
    const byId = new Map(old.map((v) => [v.id, v]));
    return problems.map((p) => {
      const prev = byId.get(p.id);
      if (prev && prev.status === 'open' && prev.pageTitle === title && sameProblem(prev, p)) return prev;
      return { ...p, status: 'open', pageTitle: title };
    });
  };

  const drop = (path: RelPath) => {
    pending.delete(path);
    tracked.delete(path);
    setPage(path, NO_PROBLEMS);
  };

  // --- re-anchoring (FR-CHECK-03) ----------------------------------------------------------------------------------------
  /**
   * Moves a page's problems through `steps` into `steps[last].text` (the page's text now). A problem whose quote is
   * gone becomes `outdated` (its range only mapped) and is looked for again at every later step: an outdated one whose
   * quote is back opens again. Two problems of one rule never share a range: one that had to be searched for and lands
   * on a taken range is outdated. On a page that is gone everything is outdated. Problems fixed here move along
   * (`Tracked.fixed`); one whose quote is back (the fix was undone) is listed again where no problem of its rule is.
   */
  const reanchorPage = (path: RelPath, steps: readonly Step[]) => {
    const t = tracked.get(path);
    const last = steps[steps.length - 1];
    if (!last) return;
    if (t) t.text = last.text;
    const list = byPage.get(path) ?? NO_PROBLEMS;
    const kept = t?.fixed;
    if (list.length === 0 && !kept?.length) return;
    const next = last.text;
    const clamp = (n: number) => Math.max(0, Math.min(n, next.length));
    // Steps whose edits do not lead from the text before (should not happen) fall back to a diff.
    const batches = steps.map((s) => (s.prev === null ? ([] as readonly TextEdit[]) : (validStep(s.prev, s.edits, s.text) ?? diffTextEdits(s.prev, s.text))));
    const title = titleOf(path);
    const gone = t?.gone === true;
    let back = kept?.length
      ? moveKeptFixes(
          kept,
          steps.map((s, i) => ({ batch: batches[i]!, text: s.text })),
        )
      : [];
    // On a page that is gone nothing opens: they stay kept (moved along, so they fit if it comes back).
    if (gone && back.length) {
      kept!.push(...back.map((cur) => ({ cur, lost: true })));
      back = [];
    }
    const results: Moving[] = list.map((v) => {
      if (isPageLevel(v)) return { v, cur: v, lost: false, searched: false };
      let cur = v;
      let lost = v.status === 'outdated';
      let searched = false;
      for (let i = 0; i < steps.length; i++) {
        const batch = batches[i]!;
        const mapped = batch.length > 0 ? mapRange(batch, { from: cur.from, to: cur.to }) : { from: cur.from, to: cur.to };
        const found = reanchorThrough(cur, batch, steps[i]!.text);
        if (found) {
          if (lost || found.from !== mapped.from || found.to !== mapped.to) searched = true;
          cur = found;
          lost = false;
        } else {
          cur = lostAt(cur, mapped, batch);
          lost = true;
        }
      }
      return { v, cur, lost, searched };
    });
    const taken = new Set<string>();
    const key = (rule: string, from: number, to: number) => `${rule}\u0000${from}\u0000${to}`;
    for (const x of results) if (!x.lost && !x.searched && !isPageLevel(x.cur)) taken.add(key(x.cur.rule, x.cur.from, x.cur.to));
    // Fixed problems whose fix was undone (B8): open again, unless the list has them or a problem of their rule is there.
    const ids = back.length ? new Set(list.map((v) => v.id)) : null;
    // "Ignore once" given meanwhile (to the same text elsewhere) covers it too.
    const isIgnored = back.length ? ignoredPredicate(ignored) : null;
    for (const cur of back) {
      const k = key(cur.rule, cur.from, cur.to);
      if (taken.has(k) || ids!.has(cur.id) || isIgnored!(cur)) continue;
      taken.add(k);
      ids!.add(cur.id);
      (t!.revived ??= new Set()).add(cur.id);
      results.push({ v: cur, cur, lost: false, searched: false });
    }
    if (results.length === 0) return;
    const lines = new LineIndex(next);
    const out: ProblemView[] = [];
    for (const x of results) {
      const { v, cur } = x;
      // A fixed problem listed again by an undo whose fix is redone: kept again, not outdated.
      if (x.lost && !gone && t?.revived?.delete(v.id)) {
        t.fixed = [...(t.fixed ?? []), { cur, lost: true }].slice(-MAX_KEPT_FIXES);
        continue;
      }
      let open = !x.lost && !gone;
      if (open && x.searched) {
        const k = key(cur.rule, cur.from, cur.to);
        if (taken.has(k)) open = false;
        else taken.add(k);
      }
      if (isPageLevel(cur)) {
        const pageStatus = gone ? 'outdated' : 'open';
        out.push(v.status === pageStatus && v.pageTitle === title ? v : { ...v, status: pageStatus, pageTitle: title });
        continue;
      }
      const from = clamp(cur.from);
      const to = clamp(Math.max(cur.from, cur.to));
      const pos = lines.positionAt(from);
      const viewStatus = open ? 'open' : 'outdated';
      const same =
        v.status === viewStatus &&
        v.pageTitle === title &&
        v.from === from &&
        v.to === to &&
        v.line === pos.line &&
        v.column === pos.column &&
        cur.fixes === v.fixes &&
        sameRelated(cur.related, v.related);
      out.push(same ? v : { ...cur, from, to, line: pos.line, column: pos.column, status: viewStatus, pageTitle: title });
    }
    setPage(path, out);
  };

  /** Forgets kept fixed problems (B8) that an undo must not bring back any more (a word added, a rule turned off). */
  const forgetFixed = (drop: (p: ProblemView) => boolean) => {
    for (const t of tracked.values()) if (t.fixed?.length) t.fixed = t.fixed.filter((k) => !drop(k.cur));
  };

  /** Re-anchors the queued open-editor changes (all pages, or one). */
  const flushPending = (only?: RelPath) => {
    const paths = only !== undefined ? (pending.has(only) ? [only] : []) : [...pending.keys()];
    for (const path of paths) {
      const steps = pending.get(path)!;
      pending.delete(path);
      if (tracked.has(path)) reanchorPage(path, steps);
    }
    if (pending.size === 0 && flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    return paths.length > 0;
  };

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (flushPending()) publish();
    }, FLUSH_MS);
  };

  /** Queues a change of `path` from its anchor text to `text` (`edits` from `prev` when known). */
  const queueStep = (path: RelPath, t: Tracked, prev: string | null, edits: readonly TextEdit[] | null, text: string) => {
    const steps = pending.get(path) ?? [];
    const anchor = steps.length > 0 ? steps[steps.length - 1]!.text : t.text;
    if (anchor === text) return;
    // A step that does not start at the anchor text (an unknown change in between) is replaced by a diff.
    const step: Step =
      anchor === null
        ? { prev: null, edits: [], text }
        : prev === anchor && edits
          ? { prev, edits, text }
          : { prev: anchor, edits: diffTextEdits(anchor, text), text };
    steps.push(step);
    pending.set(path, steps);
    scheduleFlush();
  };

  /**
   * Anchors the problems of a page that refer to the file the worker read (`t.text === null`) to `text`, a later read
   * of it (the file, or an editor's file text). Unless something says it changed (`changedSince`), `text` is taken to
   * be what the worker read (`assumed`); a problem no longer at its place proves that it changed (an outside change
   * reported later may be masked by a fix written right after it).
   */
  const adoptText = (path: RelPath, t: Tracked, text: string, changedSince: boolean) => {
    const before = byPage.get(path) ?? NO_PROBLEMS;
    reanchorPage(path, [{ prev: null, edits: [], text }]);
    if (changedSince || t.changed || t.base !== null) return;
    const now = new Map((byPage.get(path) ?? NO_PROBLEMS).map((v) => [v.id, v]));
    const moved = before.some((v) => {
      if (isPageLevel(v) || v.status !== 'open') return false;
      const a = now.get(v.id);
      return !a || a.status !== 'open' || a.from !== v.from || a.to !== v.to;
    });
    if (moved) t.changed = true;
    else {
      t.base = text;
      t.assumed = true;
    }
  };

  /**
   * Brings a closed page's problems to its file text `text`, now. `outside`: something else changed the file (an
   * event); otherwise it was read for a fix or a check here.
   */
  const syncToText = (path: RelPath, text: string, outside: boolean) => {
    const t = tracked.get(path);
    if (!t) return;
    flushPending(path);
    const wasGone = t.gone;
    t.gone = false;
    if (t.text === null) adoptText(path, t, text, outside || wasGone);
    else if (t.text !== text || wasGone) reanchorPage(path, [{ prev: t.text, edits: diffTextEdits(t.text, text), text }]);
    if ((outside || wasGone) && (t.base === null || t.assumed)) t.changed = true;
  };

  /** The page is gone (deleted, moved, not text any more): its problems are outdated. */
  const markGone = (path: RelPath) => {
    const t = tracked.get(path);
    if (!t || t.gone) return;
    // Only checked while typing (D-57): nothing would ever bring its problems up to date.
    if (t.liveOnly) {
      drop(path);
      return;
    }
    flushPending(path);
    t.gone = true;
    const list = byPage.get(path);
    if (list)
      setPage(
        path,
        list.map((v) => (v.status === 'outdated' ? v : { ...v, status: 'outdated' })),
      );
  };

  /**
   * Re-reads a closed checked page from disk and re-anchors its problems. `outside`: something else changed it (an
   * event); otherwise the file is only verified (an editor closed).
   */
  const resyncFromDisk = async (path: RelPath, outside: boolean) => {
    const t = tracked.get(path);
    if (!t || sessionOf(path)) return;
    const gen = repoGen;
    const version = ++t.version;
    if (outside && (t.base === null || t.assumed) && !t.changed) {
      t.changed = true;
      publish();
    }
    let file: PageFile | null;
    try {
      file = await ws.readPage(path);
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) {
        // The repository is closing: nothing to follow any more.
        if (gen !== repoGen || isGitEditError(err, 'NO_REPOSITORY') || isGitEditError(err, 'CANCELLED')) return;
        ctx.onError(err);
        // Cannot tell what changed: out of date until checked again.
        if (tracked.get(path) === t && !t.changed) {
          t.changed = true;
          publish();
        }
        return;
      }
      file = null;
    }
    if (gen !== repoGen || tracked.get(path) !== t || t.version !== version || sessionOf(path)) return;
    if (!file || file.undecodable) markGone(path);
    else syncToText(path, file.text, outside);
    publish();
  };

  // --- the file list -----------------------------------------------------------------------------------------------------
  let workerFilesVersion = -1;
  /** Today's file list; pushes it to the worker when newer (in order with the repository, see `enqueue`). */
  const fileList = async () => {
    const f = await ws.fileList();
    const key = filesKeyOf(f.paths);
    await enqueue(async () => {
      if (f.version <= workerFilesVersion || !pushedRepo) return;
      workerFilesVersion = f.version;
      workerFilesKey = key;
      await cw.setFiles(f.version, f.paths);
    });
    if (f.version >= filesKnownVersion) {
      filesKnownVersion = f.version;
      currentFilesKey = key;
    }
    return f;
  };

  /** The file list changed: pages that left or came back, and whether the list differs from the checked pages'. */
  const refreshFiles = async () => {
    const gen = repoGen;
    const f = await fileList();
    if (gen !== repoGen) return;
    const present = new Set(f.paths);
    for (const [path, t] of tracked) {
      // An open page whose file was deleted is still its editor's text (the editor shows the banner).
      if (sessionOf(path)) continue;
      if (!present.has(path)) markGone(path);
      else if (t.gone) void resyncFromDisk(path, true).catch(ctx.onError);
    }
    publish();
  };

  // --- the worker's repository and languages ----------------------------------------------------------------------------
  let pushedRepo: { readonly repoId: string; readonly config: unknown } | null = null;
  let workerQueue: Promise<void> = Promise.resolve();
  /** Runs worker calls in order (repository, languages, file list); runs wait for the queue. */
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    workerQueue = workerQueue.then(fn).catch((err: unknown) => ctx.onError(err));
    return workerQueue;
  };
  const syncRepository = () =>
    enqueue(async () => {
      await ctx.ready();
      const r = ctx.repo.get();
      const c = ctx.config.get();
      if (!r) {
        if (pushedRepo) await cw.setRepository(null);
        pushedRepo = null;
        workerFilesVersion = -1;
        workerFilesKey = null;
        return;
      }
      if (!c || (pushedRepo && pushedRepo.repoId === r.repoId && pushedRepo.config === c)) return;
      if (pushedRepo?.repoId !== r.repoId) {
        // The worker forgets the file list of another repository.
        workerFilesVersion = -1;
        workerFilesKey = null;
      }
      await cw.setRepository({ repoId: r.repoId, docsRoot: c.space.root, config: { repo: c.repo, space: c.space } });
      pushedRepo = { repoId: r.repoId, config: c };
    });
  let pushedLanguages = '';
  const syncLanguages = () =>
    enqueue(async () => {
      await ctx.ready();
      const { spellcheck: sc, grammar } = ctx.settings.get();
      const next = { defaultLanguages: [...sc.languages], personalWords: [...personal.get()], enabled: sc.enabled, grammar: grammar.enabled };
      const key = JSON.stringify(next);
      if (key === pushedLanguages) return;
      await cw.setLanguages(next);
      pushedLanguages = key;
    });

  // --- start-up: personal words and dictionaries ------------------------------------------------------------------------
  const refreshDictionaries = async () => {
    const list = await ctx.host.remote.dictionaryList();
    const next = catalogueViews(new Map(list.map((d) => [d.lang, d])));
    const old = new Map(dictionaries.get().map((d) => [d.lang, d]));
    const merged = next.map((d) => {
      const o = old.get(d.lang);
      return o && o.installed === d.installed && o.bytes === d.bytes ? o : d;
    });
    if (!sameList(merged, dictionaries.get())) dictionaries.set(Object.freeze(merged));
  };
  /** The saved personal words, loaded first: every change of them waits for this (see `setPersonal`). */
  const personalLoaded = (async () => {
    await ctx.ready();
    try {
      const saved = await ctx.appData.get<unknown>(PERSONAL_WORDS_KEY);
      if (Array.isArray(saved)) personal.set(Object.freeze(normalizeWords(saved.filter((w): w is string => typeof w === 'string'))));
    } catch (err) {
      ctx.onError(err);
    }
  })();
  /** Changes of the personal words, one at a time (a failed one does not stop the next). */
  let personalQueue: Promise<unknown> = personalLoaded.catch(() => undefined);
  const started = (async () => {
    await personalLoaded;
    await refreshDictionaries().catch(ctx.onError);
  })();
  // The worker learns the languages (and loads their dictionaries) once a repository is open: nothing is checked before,
  // every use of the worker syncs them first, and the web app starts its workers only when a repository opens (F58).
  let languagesWarmed = false;
  const warmLanguages = () => {
    if (languagesWarmed || !ctx.repo.get()) return;
    languagesWarmed = true;
    void started.then(() => syncLanguages());
  };
  ctx.repo.subscribe(warmLanguages);
  warmLanguages();

  // --- the checks files (Settings → Checks) ---------------------------------------------------------------------------------
  const filesStore = new ValueStore<ChecksFilesView | null>(null, sameChecksFiles);
  /** Subscribers of `files`: the files are read only while someone watches them. */
  let fileWatchers = 0;
  /** The files may differ from `filesStore` (changed, or not read for this repository yet). */
  let filesDirty = true;
  let filesReading: Promise<void> | null = null;
  /** A change arrived while the files were read: read them again before the read settles. */
  let filesAgain = false;

  const isChecksFile = (path: RelPath) => path === CHECKS_FILE_PATHS.config || path === CHECKS_FILE_PATHS.dictionary;

  /** One checks file: missing, its text, or why it cannot be used. Errors of a closing repository are thrown. */
  const readChecksFile = async (path: RelPath): Promise<ChecksFileRead> => {
    try {
      const f = await ws.readPage(path);
      // The size as the file is stored: what the checks worker counts when it leaves a file over a megabyte out.
      return f.undecodable ? { kind: 'unreadable' } : { kind: 'text', text: f.text, bytes: encode(f.text, f.encoding).length };
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return { kind: 'missing' };
      const closing = ['NO_REPOSITORY', 'CANCELLED', 'RPC_CLOSED'];
      if (!isGitEditError(err) || closing.includes(err.code)) throw err;
      // A folder in its place, no permission, …: it exists, but the checks cannot read it either.
      return { kind: 'unreadable', message: err.message };
    }
  };

  /** Reads both files into `filesStore`, again while changes arrive during a read. */
  const readFilesLoop = async () => {
    do {
      filesAgain = false;
      filesDirty = false;
      const gen = repoGen;
      if (!ctx.repo.get()) break;
      let read: [ChecksFileRead, ChecksFileRead];
      try {
        await ctx.ready();
        read = await Promise.all([readChecksFile(CHECKS_FILE_PATHS.config), readChecksFile(CHECKS_FILE_PATHS.dictionary)]);
      } catch (err) {
        // Read again at the next change or subscription; a repository that closed meanwhile is no failure.
        filesDirty = true;
        if (gen === repoGen && !isGitEditError(err, 'NO_REPOSITORY', 'CANCELLED', 'RPC_CLOSED')) ctx.onError(err);
        continue;
      }
      // Another repository opened meanwhile: its own read follows (`repositoryChanged` asked for it: `filesAgain`).
      if (gen === repoGen) filesStore.set(checksFilesView(read[0], read[1]));
    } while (filesAgain);
  };

  /** One read at a time: a request during a read makes that read go round once more. */
  const readFiles = (): Promise<void> => {
    if (filesReading) {
      filesAgain = true;
      return filesReading;
    }
    // Cleared once settled (never synchronously: a read that ends at once must not leave a settled promise behind).
    const reading: Promise<void> = readFilesLoop().finally(() => {
      if (filesReading !== reading) return;
      filesReading = null;
      // Asked for after the loop's last check.
      if (filesAgain) void readFiles().catch(ctx.onError);
    });
    filesReading = reading;
    return reading;
  };

  /** The checks files changed (or may have): read them again now when watched, else at the next subscription. */
  const filesChanged = () => {
    filesDirty = true;
    if (fileWatchers > 0) void readFiles().catch(ctx.onError);
  };

  const checksFiles: Observable<ChecksFilesView | null> = {
    get: () => filesStore.get(),
    subscribe(listener) {
      const off = filesStore.subscribe(listener);
      fileWatchers++;
      if (filesDirty) void readFiles().catch(ctx.onError);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        fileWatchers--;
        off();
      };
    },
  };

  // Changes by other programs and by git (the workspace does not report its own saves: the writes here call `filesChanged`).
  ctx.onWorkspaceEvent('content-changed', (e) => {
    if (e.paths.some(isChecksFile)) filesChanged();
  });
  // Created, deleted or renamed (the file list changed).
  ctx.onWorkspaceEvent('files-changed', () => filesChanged());

  /**
   * "Open file": creates a missing file with its starter text (a checked save that expects no file: one created
   * meanwhile is opened as it is), then the shell opens it. The created file is a working-tree change (Changes).
   */
  const openChecksFile = async (open: (path: ChecksFilePath) => Promise<void>, kind: ChecksFileKind) => {
    if (kind !== 'config' && kind !== 'dictionary')
      throw new GitEditError('INVALID_ARGUMENT', `There is no checks file “${String(kind)}”.`, { details: { kind } });
    const path = CHECKS_FILE_PATHS[kind];
    await ctx.ready();
    requireRepo();
    const gen = repoGen;
    let exists = true;
    try {
      await ws.readPage(path);
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) throw err;
      exists = false;
    }
    let created = false;
    if (!exists) {
      try {
        await ws.savePage(path, CHECKS_FILE_STARTERS[kind], { encoding: DEFAULT_ENCODING, expectOid: null });
        created = true;
        // Changes lists it (the watcher does not report own saves).
        ctx.invalidations.emit({ scope: 'page', path });
      } catch (err) {
        if (!isGitEditError(err, 'CONFLICT')) throw err;
      }
      filesChanged();
    }
    if (gen !== repoGen) throw noRepository();
    await open(path);
    return { created };
  };

  // --- repository sessions -------------------------------------------------------------------------------------------------
  const resetLists = () => {
    liveGen++;
    stopLive();
    byPage.clear();
    tracked.clear();
    pending.clear();
    lastChecked = new Set();
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    listDirty = true;
  };

  const repositoryChanged = () => {
    const id = ctx.repo.get()?.repoId ?? null;
    void syncRepository();
    if (id === repoId) return;
    const running = active;
    active = null;
    running?.task?.cancel();
    repoId = id;
    repoGen++;
    resetLists();
    status = 'none';
    progress = null;
    lastRun = null;
    currentFilesKey = null;
    filesKnownVersion = -1;
    filesEventVersion = -1;
    ignored = [];
    externalLinks.set(false);
    filesStore.set(null);
    filesChanged();
    publish();
    if (id === null) {
      repoLoaded = Promise.resolve();
      return;
    }
    const gen = repoGen;
    repoLoaded = (async () => {
      await ctx.ready();
      const [keys, network] = await Promise.all([
        ctx.appData.get<unknown>(ignoredKey(id)).catch((err: unknown) => (ctx.onError(err), undefined)),
        ctx.appData.get<unknown>(networkKey(id)).catch((err: unknown) => (ctx.onError(err), undefined)),
      ]);
      if (gen !== repoGen) return;
      const stored = (Array.isArray(keys) ? keys : []).map(storedIgnoredKey).filter((k) => k !== null);
      ignored = stored.map((k) => k.key);
      externalLinks.set(network === true);
      // Keys of an earlier version kept the quoted text (a secret, for safety/secret): saved again as hashes only.
      if (stored.some((k) => k.legacy)) await ctx.appData.set(ignoredKey(id), ignored).catch(ctx.onError);
    })();
  };
  ctx.repo.subscribe(repositoryChanged);
  ctx.config.subscribe(() => void syncRepository());
  const languageKey = (s: UserSettings) => JSON.stringify([s.spellcheck, s.grammar]);
  let lastSpellcheck = languageKey(ctx.settings.get());
  ctx.settings.subscribe((s) => {
    const key = languageKey(s);
    if (key === lastSpellcheck) return;
    lastSpellcheck = key;
    // Before a repository opens the worker learns them with the warm-up (saved settings load after start-up, F58).
    if (!languagesWarmed) return;
    void syncLanguages();
  });
  ctx.tree.subscribe(() => {
    // Page titles shown as the group headers follow the tree.
    let changed = false;
    for (const [path, list] of byPage) {
      const title = titleOf(path);
      if (list[0] && list[0].pageTitle !== title) {
        setPage(
          path,
          list.map((v) => ({ ...v, pageTitle: title })),
        );
        changed = true;
      }
    }
    if (changed) publish();
  });

  // --- changes of checked pages ----------------------------------------------------------------------------------------
  deps.pages.sessionChanges.subscribe((ev: SessionChange) => {
    // Checks while typing (F31, D-57): when the page opens, then after each pause in typing.
    if (ev.kind === 'closed') stopLive(ev.path);
    else scheduleLive(ev.path, ev.kind === 'opened' ? 0 : LIVE_DELAY_MS);
    const t = tracked.get(ev.path);
    if (!t) return;
    switch (ev.kind) {
      case 'changed':
        if (applyingFix.has(ev.path)) return;
        queueStep(ev.path, t, ev.prev, ev.edits, ev.text);
        return;
      case 'opened': {
        // The problems refer to the file (unless something changed it since): its text is the session's disk text.
        flushPending(ev.path);
        const disk = ev.session.disk.text;
        const wasGone = t.gone;
        t.gone = false;
        if (t.text === null) adoptText(ev.path, t, disk, wasGone);
        else if (t.text !== disk || wasGone) reanchorPage(ev.path, [{ prev: t.text, edits: diffTextEdits(t.text, disk), text: disk }]);
        if (wasGone && (t.base === null || t.assumed)) t.changed = true;
        // A restored draft: the buffer differs from the file.
        if (ev.session.text !== disk) reanchorPage(ev.path, [{ prev: disk, edits: diffTextEdits(disk, ev.session.text), text: ev.session.text }]);
        publish();
        return;
      }
      case 'closed': {
        // A page only checked while typing (D-57): nothing checks it any more, so its problems go.
        if (t.liveOnly) {
          drop(ev.path);
          publish();
          return;
        }
        // Without a buffer the page is its file again (`disk.oid === null`: the file does not exist).
        flushPending(ev.path);
        const s = ev.session;
        if (s.disk.oid === null) markGone(ev.path);
        else if (!t.gone) {
          if (t.text === null) adoptText(ev.path, t, s.disk.text, false);
          else if (t.text !== s.disk.text) reanchorPage(ev.path, [{ prev: t.text, edits: diffTextEdits(t.text, s.disk.text), text: s.disk.text }]);
          // The file may have changed (or gone) while the editor had it open.
          void resyncFromDisk(ev.path, false).catch(ctx.onError);
        }
        publish();
        return;
      }
    }
  });

  ctx.onWorkspaceEvent('content-changed', (e) => {
    let changed = false;
    for (const path of e.paths) {
      active?.touched.add(path);
      const t = tracked.get(path);
      if (!t) continue;
      if (!sessionOf(path)) void resyncFromDisk(path, true).catch(ctx.onError);
      else if ((t.base === null || t.assumed) && !t.changed) {
        // The editor follows the file (or shows the banner); its text tells only when the check saw it.
        t.changed = true;
        changed = true;
      }
    }
    if (changed) publish();
  });

  ctx.onWorkspaceEvent('files-changed', (e) => {
    filesEventVersion = Math.max(filesEventVersion, e.version);
    if (tracked.size === 0 && !active) return;
    void refreshFiles().catch(ctx.onError);
  });

  ctx.hooks.afterApply.add((applied) => {
    if (ownPlans.has(applied.planId)) return;
    for (const d of applied.openDocumentEdits) active?.touched.add(d.movedFrom ?? d.path);
    for (const p of applied.changedPaths) active?.touched.add(p);
    for (const m of applied.moves) {
      for (const [path] of tracked) if (path === m.from || path.startsWith(`${m.from}/`)) markGone(path);
    }
    const resync = new Set<RelPath>();
    for (const d of applied.openDocumentEdits) {
      // Open pages follow through their session's change event; moved pages are gone.
      if (d.movedFrom === undefined) resync.add(d.path);
    }
    for (const p of applied.changedPaths) resync.add(p);
    for (const p of resync) if (tracked.has(p) && !sessionOf(p)) void resyncFromDisk(p, true).catch(ctx.onError);
    publish();
  });

  // --- runs (FR-CHECK-01) -----------------------------------------------------------------------------------------------
  const isKnownPage = (path: RelPath) => !!sessionOf(path) || treePages().includes(path);

  const runTitle = (scope: CheckScope) => {
    if (scope.kind === 'all') return 'Checking all pages';
    if (scope.kind === 'branch') return 'Checking pages changed on this branch';
    return `Checking ${titleOf(scope.path)}`;
  };

  /** Pages changed on this branch: against the merge base with the default branch, untracked ones included. */
  const branchPages = async (signal: AbortSignal): Promise<RelPath[]> => {
    const r = ctx.requireRepo();
    const git = gitHostOf(ctx);
    // An open page's last edits may not be written yet (D-36). Taken before the diff: a page whose write lands while git
    // runs was pending here, and one written before this is in the diff (taken after it, such a page was in neither).
    const unwritten = [...deps.pages.sessions.values()].filter((s) => !s.closed && s.pending).map((s) => s.path);
    const name = deps.defaultBranch();
    let base: string | null = null;
    for (const rev of [name, `origin/${name}`]) {
      base = await git.gitMergeBase(r.repoId, rev, 'HEAD').catch(() => null);
      if (base) break;
    }
    throwIfAborted(signal);
    // No common history with the default branch: the uncommitted changes, or everything on an unborn branch.
    if (!base) base = (await git.gitResolve(r.repoId, 'HEAD').catch(() => null)) ? 'HEAD' : emptyTreeOid(r.location.objectFormat);
    throwIfAborted(signal);
    const root = ctx.config.get()?.space.root ?? '';
    const changes = await git.gitDiffTrees(r.repoId, base, WORKTREE_REV, { ...(root ? { pathspec: [root] } : {}), renames: true, signal });
    const pages = new Set(treePages());
    const out = new Set<RelPath>();
    for (const c of changes) if (c.status !== 'D' && pages.has(c.path)) out.add(c.path);
    for (const path of unwritten) if (pages.has(path)) out.add(path);
    return [...out].sort();
  };

  /** A cancelled or failed run: back to the status it started from. */
  const restore = (run: ActiveRun) => {
    if (active !== run) return;
    active = null;
    status = run.prev.status;
    lastRun = run.prev.lastRun;
    progress = null;
    publish();
  };

  /**
   * Records the results of a run (pages that changed while it went on are anchored to their text now). What the user
   * changed meanwhile wins over the results (`run.journal`): ignored problems, rules turned off and added words are
   * left out, pages fixed or checked again keep their list. Returns what `afterRun` checks again.
   */
  const install = (
    result: ChecksRunResult,
    scopePages: readonly RelPath[] | null,
    sent: ReadonlyMap<RelPath, string>,
    run: ActiveRun,
    allPages: boolean,
    filesKey: string | null,
  ): { readonly kept: readonly RelPath[]; readonly ruleOff: ReadonlyMap<Problem['rule'], ReadonlySet<RelPath>> } => {
    flushPending();
    const { touched, journal } = run;
    const isIgnored = ignoredPredicate(ignored);
    const checked = new Set(result.checked);
    const problems = new Map<RelPath, Problem[]>();
    /** Pages whose problems of a rule turned off meanwhile were left out, by rule. */
    const ruleOff = new Map<Problem['rule'], Set<RelPath>>();
    for (const p of result.problems) {
      if (isIgnored(p)) continue;
      // An added word's other letter cases are for `afterRun` (the dictionary decides).
      if (p.rule === 'spelling/misspelled' && p.data?.word !== undefined && journal.words.has(p.data.word)) continue;
      if (journal.rulesOff.has(p.rule)) {
        const pages = ruleOff.get(p.rule);
        if (pages) pages.add(p.page);
        else ruleOff.set(p.rule, new Set([p.page]));
        continue;
      }
      const list = problems.get(p.page);
      if (list) list.push(p);
      else problems.set(p.page, [p]);
    }
    // Pages the run covered but could not check (missing, not text) have no problems any more.
    for (const path of scopePages ?? [...tracked.keys(), ...byPage.keys()]) if (!checked.has(path)) drop(path);
    const resync: RelPath[] = [];
    const kept: RelPath[] = [];
    for (const path of result.checked) {
      // Fixed or checked again while the run went on: the page's list is newer than what the run read.
      if (journal.kept.has(path) && tracked.has(path)) {
        kept.push(path);
        continue;
      }
      const known = sent.get(path) ?? null;
      const s = sessionOf(path);
      const t: Tracked = { text: known, base: known, assumed: false, changed: false, gone: false, allPages, filesKey, version: 0 };
      tracked.set(path, t);
      pending.delete(path);
      setPage(path, toViews(problems.get(path) ?? [], titleOf(path), byPage.get(path) ?? NO_PROBLEMS));
      if (known !== null) {
        if (s && s.text !== known) {
          reanchorPage(path, [{ prev: known, edits: diffTextEdits(known, s.text), text: s.text }]);
          // Typed while the run went on: the live rules see the text as it is now (D-57).
          scheduleLive(path, 0);
        }
        // The editor closed while the run went on: the page is its file again.
        else resync.push(path);
        continue;
      }
      if (touched.has(path)) t.changed = true;
      if (s) {
        // Opened while the run went on: the run read the file, the session holds it (and maybe a draft).
        const disk = s.disk.text;
        t.text = disk;
        if (!t.changed) {
          t.base = disk;
          t.assumed = true;
        }
        if (s.text !== disk) reanchorPage(path, [{ prev: disk, edits: diffTextEdits(disk, s.text), text: s.text }]);
      } else if (t.changed) resync.push(path);
    }
    for (const path of resync) void resyncFromDisk(path, false).catch(ctx.onError);
    return { kept, ruleOff };
  };

  /**
   * After `install`, what it could not settle from the results alone: pages fixed or checked again while the run went
   * on are checked again (their text and settings now), a rule turned off comes back where a page's front matter turns
   * it on, other letter cases of added words are looked at again, and pages that missed an installed dictionary are
   * checked again.
   */
  const afterRun = async (journal: RunJournal, done: ReturnType<typeof install>) => {
    const gen = repoGen;
    const again = new Set(done.kept);
    if (done.ruleOff.size > 0) {
      const { readFrontMatter } = await import('@gitedit/markdown');
      for (const [rule, pages] of done.ruleOff) {
        const config = journal.rulesOff.get(rule)!;
        const candidates = [...pages].filter((path) => !again.has(path) && tracked.has(path));
        const texts = await Promise.all(candidates.map((path) => currentText(path).catch(() => null)));
        if (gen !== repoGen) return;
        candidates.forEach((path, i) => {
          const text = texts[i];
          const fm = text === null || text === undefined ? undefined : (readFrontMatter(text).data ?? undefined);
          if (effectiveSeverity(config, rule, path, fm) !== 'off') again.add(path);
        });
      }
    }
    if (journal.languages.size > 0)
      for (const [path, list] of byPage)
        if (list.some((v) => v.rule === 'spelling/dictionary-missing' && journal.languages.has(dictionaryFor(v.data?.lang ?? '')?.lang ?? ''))) again.add(path);
    await recheckPages([...again]);
    if (gen !== repoGen || journal.words.size === 0) return;
    await recheckWords([...journal.words]);
  };

  const reportRun = (result: ChecksRunResult) => {
    const notify = (message: string) => ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'warning', message });
    const failed = result.failed;
    if (failed.length === 1) notify(`${titleOf(failed[0]!.path)} could not be checked: ${failed[0]!.message}`);
    else if (failed.length > 1) notify(`${failed.length} pages could not be checked, for example ${titleOf(failed[0]!.path)}: ${failed[0]!.message}`);
    // Each checks file in its own words: one that is not text was not used at all.
    for (const path of result.unreadableFiles)
      notify(`${path} is not UTF-8 text, so its ${path === PROJECT_DICTIONARY_PATH ? 'words were' : 'settings were'} not used.`);
    for (const path of result.tooLargeFiles)
      notify(`${path} is larger than 1 MB, so its ${path === PROJECT_DICTIONARY_PATH ? 'words were' : 'settings were'} not used.`);
    const errors = result.configDiagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0)
      notify(
        `${CHECKS_CONFIG_PATH} has ${plural(errors.length, 'error')}; those settings were not used. ${errors[0]!.message}${errors[0]!.pointer ? ` (${errors[0]!.pointer})` : ''}`,
      );
    if (result.external?.error) notify(`Links to other websites could not be checked: ${result.external.error}`);
    if (result.grammar?.error) notify(`Grammar could not be checked: ${result.grammar.error}`);
  };

  const run = (scope: CheckScope): Task<void> => {
    const title = runTitle(scope);
    let early: GitEditError | null = null;
    if (!ctx.repo.get()) early = noRepository();
    else if (scope.kind === 'page' && !isKnownPage(scope.path))
      early = new GitEditError('NOT_FOUND', `There is no page at ${scope.path}.`, { details: { path: scope.path } });
    if (early) {
      const err = early;
      return ctx.track(
        runTask(title, async () => {
          throw err;
        }),
      );
    }
    // The last request wins: a run going on is cancelled; this one goes back to where that one started.
    const previous = active;
    const me: ActiveRun = { prev: previous ? previous.prev : { status, lastRun }, task: null, touched: new Set(), journal: newJournal() };
    active = me;
    previous?.task?.cancel();
    const startedAt = ctx.now().toISOString();
    const estimate = scope.kind === 'page' ? 1 : scope.kind === 'all' ? treePages().length : 0;
    status = 'running';
    progress = { done: 0, total: estimate };
    lastRun = { scope, startedAt, finishedAt: null, pageCount: estimate };
    publish();
    const task = runTask(
      title,
      async (t) => {
        const gen = repoGen;
        await ctx.ready();
        await started;
        await repoLoaded;
        if (active !== me || gen !== repoGen) throw cancelled();
        let resolved: CheckScopeResolved;
        let scopePages: RelPath[] | null;
        if (scope.kind === 'page') {
          scopePages = [scope.path];
          resolved = { kind: 'pages', paths: scopePages, label: 'page' };
        } else if (scope.kind === 'branch') {
          scopePages = await branchPages(t.signal);
          resolved = { kind: 'pages', paths: scopePages, label: 'branch' };
        } else {
          scopePages = null;
          resolved = { kind: 'all' };
        }
        if (active !== me) throw cancelled();
        if (scopePages && scopePages.length !== progress?.total) {
          progress = { done: 0, total: scopePages.length };
          lastRun = { scope, startedAt, finishedAt: null, pageCount: scopePages.length };
          publish();
        }
        await syncRepository();
        await syncLanguages();
        await fileList();
        throwIfAborted(t.signal);
        if (active !== me || gen !== repoGen) throw cancelled();
        // The file list the worker checks against (the push above, or a newer one).
        const filesKey = workerFilesKey;
        const runId = ctx.nextId('checks-run');
        flushPending();
        const buffers: { path: RelPath; text: string }[] = [];
        for (const s of deps.pages.sessions.values()) if (!s.closed) buffers.push({ path: s.path, text: s.text });
        const sent = new Map(buffers.map((b) => [b.path, b.text]));
        const off = ctx.onChecksEvent('checks-progress', (p) => {
          if (p.runId !== runId || active !== me) return;
          if (p.phase === 'links') {
            t.report({ phase: 'links', message: `Checking ${plural(p.total, 'link')} to other websites`, completed: p.done, total: p.total });
            return;
          }
          progress = { done: p.done, total: p.total };
          if (lastRun && lastRun.finishedAt === null && lastRun.pageCount !== p.total) lastRun = { ...lastRun, pageCount: p.total };
          t.report({
            phase: 'check',
            message: `Checked ${p.done} of ${plural(p.total, 'page')}`,
            completed: p.done,
            total: p.total,
            ...(p.total > 0 ? { fraction: p.done / p.total } : {}),
          });
          publish();
        });
        let result: ChecksRunResult;
        try {
          result = await cw.run(
            { runId, scope: resolved, buffers, ignored: [...ignored], external: externalLinks.get(), titles: titles() },
            { signal: t.signal },
          );
        } finally {
          off();
        }
        if (active !== me || gen !== repoGen) throw cancelled();
        active = null;
        const installed = install(result, scopePages, sent, me, scope.kind === 'all', filesKey);
        lastChecked = new Set(result.checked);
        status = 'done';
        progress = null;
        lastRun = { scope, startedAt, finishedAt: ctx.now().toISOString(), pageCount: result.checked.length + result.failed.length };
        publish();
        void afterRun(me.journal, installed).catch(ctx.onError);
        // The file list changed while the run went on (links may have changed).
        if (filesEventVersion > filesKnownVersion) void refreshFiles().catch(ctx.onError);
        reportRun(result);
      },
      { cancellable: true },
    );
    me.task = task;
    task.result.catch(() => restore(me));
    return ctx.track(task);
  };

  /**
   * The summary before a commit (F32, D-55): the pages of the request, checked by the worker like a run but offline and
   * outside the list (`state` stays). Staged: the index versions, read here and sent as buffers; otherwise open editors
   * win over the files, as in a run.
   */
  const checkCommit = async (request: CommitCheckRequest, signal?: AbortSignal): Promise<CommitChecksView> => {
    await ctx.ready();
    requireRepo();
    await started;
    await repoLoaded;
    const gen = repoGen;
    throwIfAborted(signal);
    const known = new Set(treePages());
    const root = ctx.config.get()?.space.root ?? '';
    // Staged: a page staged and deleted since is not in the tree any more, but the commit takes it (its staged version is
    // read below; a path the index does not have is dropped there).
    const isPage = (p: RelPath) => known.has(p) || sessionOf(p) !== null || (request.staged && isMarkdownPath(p) && (root === '' || p.startsWith(`${root}/`)));
    const paths = [...new Set(request.paths)].filter(isPage).sort();
    if (paths.length === 0) return NO_COMMIT_CHECKS;
    const buffers: { path: RelPath; text: string }[] = [];
    let scope = paths;
    if (request.staged) {
      // What the commit takes: a page staged and edited since is checked as it was staged; one staged as deleted is not.
      const staged = await Promise.all(paths.map((p) => ws.readRevisionText(INDEX_REV, p).catch(() => null)));
      scope = [];
      paths.forEach((path, i) => {
        const read = staged[i];
        if (!read) return;
        scope.push(path);
        buffers.push({ path, text: read.text });
      });
    } else
      for (const path of paths) {
        const s = sessionOf(path);
        if (s) buffers.push({ path, text: s.text });
      }
    if (scope.length === 0) return NO_COMMIT_CHECKS;
    await syncRepository();
    await syncLanguages();
    await fileList();
    throwIfAborted(signal);
    if (gen !== repoGen) throw cancelled();
    const result = await cw.run(
      {
        runId: ctx.nextId('checks-commit'),
        scope: { kind: 'pages', paths: scope, label: 'branch' },
        buffers,
        ignored: [...ignored],
        external: false,
        titles: titles(),
        grammar: false,
      },
      signal ? { signal } : undefined,
    );
    if (gen !== repoGen) throw cancelled();
    return commitChecksView(result.checked.length, result.problems, result.commitBlock);
  };

  const cancel = () => {
    const running = active;
    if (!running) return;
    restore(running);
    running.task?.cancel();
  };

  const clear = () => {
    const running = active;
    active = null;
    running?.task?.cancel();
    resetLists();
    status = 'cleared';
    progress = null;
    // While running, `lastRun` is the cancelled run: keep the last finished one.
    if (running) lastRun = running.prev.lastRun;
    publish();
  };

  // --- fixes (FR-CHECK-08, FR-CHECK-09) ----------------------------------------------------------------------------------
  const find = (id: string): ProblemView => {
    for (const list of byPage.values()) {
      const p = list.find((v) => v.id === id);
      if (p) return p;
    }
    throw new GitEditError('NOT_FOUND', 'This problem is no longer in the list. Run checks again.', { details: { problemId: id } });
  };
  const staleFix = (problemId: string, page: RelPath) =>
    new GitEditError('CONFLICT', 'The text changed since the check, so this fix no longer applies. Run checks again.', { details: { problemId, page } });

  /** Removes fixed problems and moves the others through the fix (the page stays fresh: a fix here is no outside change). */
  const afterFix = (path: RelPath, before: string, edits: readonly TextEdit[], after: string, fixed: readonly string[]) => {
    const t = tracked.get(path);
    if (!t) return;
    flushPending(path);
    const fresh = t.base !== null && (t.text ?? before) === t.base;
    const ids = new Set(fixed);
    // Kept for an undo of the fix (B8): anchored to the text the list is, and moved through the fix below.
    const done = (byPage.get(path) ?? NO_PROBLEMS).filter((v) => ids.has(v.id) && v.status === 'open' && !isPageLevel(v));
    if (done.length) t.fixed = [...(t.fixed ?? []), ...done.map((v) => ({ cur: v, lost: false }))].slice(-MAX_KEPT_FIXES);
    for (const v of done) t.revived?.delete(v.id);
    setPage(
      path,
      (byPage.get(path) ?? NO_PROBLEMS).filter((v) => !ids.has(v.id)),
    );
    const steps: Step[] = [];
    if (t.text === null) steps.push({ prev: null, edits: [], text: before });
    else if (t.text !== before) steps.push({ prev: t.text, edits: diffTextEdits(t.text, before), text: before });
    steps.push({ prev: before, edits, text: after });
    reanchorPage(path, steps);
    if (fresh) t.base = after;
  };

  /** One undoable editor change of an open page. */
  const applyOpen = (s: RealPageSession, edits: readonly TextEdit[], fixed: readonly string[]) => {
    const path = s.path;
    const before = s.text;
    const batch = normalizeEdits(edits, before.length);
    applyingFix.add(path);
    try {
      s.applyFix(batch);
    } finally {
      applyingFix.delete(path);
    }
    afterFix(path, before, batch, s.text, fixed);
    // A run going on may have read the page before the fix: it keeps this list (see `install`).
    active?.journal.kept.add(path);
  };

  /**
   * One undoable workspace edit for the fixes of closed pages (toast with Undo). `CONFLICT` when a file changed since
   * it was read (nothing is written then; `details.changed` names that file when known).
   */
  const applyClosed = async (changes: readonly ClosedChange[]) => {
    const fixed = changes.reduce((n, c) => n + c.fixed.length, 0);
    const where = changes.length === 1 ? titleOf(changes[0]!.path) : plural(changes.length, 'page');
    const gen = repoGen;
    // A run going on may read the pages before the fix lands: it keeps their lists (see `install`). One that ends
    // while the fix is written replaces them (detected below by the tracked entry).
    const trackedBefore = changes.map((c) => tracked.get(c.path));
    for (const c of changes) active?.journal.kept.add(c.path);
    const changedMeanwhile = (err: unknown) => {
      const path = isGitEditError(err) ? err.details?.['path'] : undefined;
      return new GitEditError('CONFLICT', 'The page changed while the fix was prepared. Try again.', {
        cause: err,
        details: { paths: changes.map((c) => c.path), ...(typeof path === 'string' ? { changed: path } : {}) },
      });
    };
    let planId: string;
    try {
      const plan = await deps.workspace.plan({
        kind: 'textEdits',
        label: `Fix ${plural(fixed, 'problem')} in ${where}`,
        done: `Fixed ${plural(fixed, 'problem')} in ${where}`,
        files: changes.map((c) => ({ path: c.path, edits: c.edits, expectOid: c.oid })),
      });
      planId = plan.id;
    } catch (err) {
      if (isGitEditError(err, 'CONFLICT') || isGitEditError(err, 'NOT_FOUND')) throw changedMeanwhile(err);
      throw err;
    }
    ownPlans.add(planId);
    for (const c of changes) applyingFix.add(c.path);
    try {
      await deps.workspace.apply(planId);
    } catch (err) {
      if (isGitEditError(err, 'STALE_PLAN') || isGitEditError(err, 'CONFLICT')) throw changedMeanwhile(err);
      throw err;
    } finally {
      ownPlans.delete(planId);
      for (const c of changes) applyingFix.delete(c.path);
    }
    if (gen !== repoGen) return;
    flushPending();
    const checkAgain: RelPath[] = [];
    changes.forEach((c, i) => {
      active?.journal.kept.add(c.path);
      if (tracked.get(c.path) !== trackedBefore[i]) {
        // Checked meanwhile (a run's results arrived while the fix was written): whether they saw the fix is unknown,
        // and problem ids count occurrences, so the fixed ones cannot be told apart. The page is checked again.
        if (tracked.has(c.path)) checkAgain.push(c.path);
        return;
      }
      const after = applyEdits(c.text, c.edits);
      afterFix(c.path, c.text, c.edits, after, c.fixed);
      // Opened meanwhile: the session took the fix (merged with its edits).
      const s = sessionOf(c.path);
      const t = tracked.get(c.path);
      if (s && t && s.text !== after) reanchorPage(c.path, [{ prev: after, edits: diffTextEdits(after, s.text), text: s.text }]);
    });
    if (checkAgain.length > 0) void recheckPages(checkAgain).catch(ctx.onError);
  };

  /**
   * The file of a closed page for a fix, with its problems brought to it; `null` when it is gone or not text; `'open'`
   * when an editor opened the page meanwhile (its text is what counts then).
   */
  const readClosed = async (path: RelPath): Promise<PageFile | null | 'open'> => {
    let file: PageFile | null;
    try {
      file = await ws.readPage(path);
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) throw err;
      file = null;
    }
    if (sessionOf(path)) return 'open';
    if (!file || file.undecodable) {
      markGone(path);
      return null;
    }
    syncToText(path, file.text, false);
    return file;
  };

  /** Applies the safe fixes of `ids` (Autofix, Change all on this page). */
  const autofixIds = async (ids: readonly string[]): Promise<{ fixed: number; skipped: number }> => {
    await ctx.ready();
    requireRepo();
    flushPending();
    const wanted = new Set(ids);
    let fixed = 0;
    let skipped = 0;
    const groups: { readonly path: RelPath; readonly ids: ReadonlySet<string> }[] = [];
    for (const [path, list] of byPage) {
      const mine = list.filter((v) => wanted.has(v.id) && v.fixes.some((f) => f.autofix));
      if (mine.length === 0) continue;
      const live = mine.filter((v) => v.status === 'open');
      skipped += mine.length - live.length;
      if (live.length > 0) groups.push({ path, ids: new Set(live.map((v) => v.id)) });
    }
    /** The listed problems of `ids` that can still be fixed (the others count as skipped). */
    const current = (path: RelPath, wantedIds: ReadonlySet<string>): ProblemView[] => {
      const list = (byPage.get(path) ?? NO_PROBLEMS).filter((v) => wantedIds.has(v.id) && v.status === 'open');
      skipped += wantedIds.size - list.length;
      return list;
    };
    /** An open page: one undoable editor change. */
    const fixOpen = (s: RealPageSession, g: (typeof groups)[number]) => {
      const plan = planAutofix(s.text, current(g.path, g.ids));
      fixed += plan.fixed.length;
      skipped += plan.skipped.length;
      if (plan.edits.length > 0) applyOpen(s, plan.edits, plan.fixed);
    };
    const closed: (typeof groups)[number][] = [];
    for (const g of groups) {
      const s = sessionOf(g.path);
      if (s) fixOpen(s, g);
      else closed.push(g);
    }
    if (closed.length > 0) {
      publish();
      const gen = repoGen;
      const files = await Promise.all(closed.map((g) => readClosed(g.path)));
      if (gen !== repoGen) throw noRepository();
      flushPending();
      const changes: ClosedChange[] = [];
      closed.forEach((g, i) => {
        const file = files[i];
        if (file === 'open') {
          const s = sessionOf(g.path);
          if (s) fixOpen(s, g);
          else skipped += g.ids.size;
          return;
        }
        if (!file) {
          skipped += g.ids.size;
          return;
        }
        const plan = planAutofix(file.text, current(g.path, g.ids));
        fixed += plan.fixed.length;
        skipped += plan.skipped.length;
        if (plan.edits.length > 0) changes.push({ path: g.path, text: file.text, oid: file.oid, edits: plan.edits, fixed: plan.fixed });
      });
      // A file that changed while the fixes were prepared: its fixes are skipped (nothing was written), the other
      // pages are fixed without it.
      let left = changes;
      while (left.length > 0) {
        try {
          await applyClosed(left);
          break;
        } catch (err) {
          if (!isGitEditError(err, 'CONFLICT')) throw err;
          const changed = err.details?.['changed'];
          const known = left.some((c) => c.path === changed);
          const bad = known ? left.filter((c) => c.path === changed) : left;
          const n = bad.reduce((sum, c) => sum + c.fixed.length, 0);
          fixed -= n;
          skipped += n;
          left = known ? left.filter((c) => c.path !== changed) : [];
        }
      }
    }
    publish();
    return { fixed, skipped };
  };

  // --- re-checks after settings changed -------------------------------------------------------------------------------
  /** The current text of a checked page (its buffer, else its file); `null` when it is gone or not text. */
  const currentText = async (path: RelPath): Promise<string | null> => {
    const s = sessionOf(path);
    if (s) return s.text;
    try {
      const f = await ws.readPage(path);
      return f.undecodable ? null : f.text;
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return null;
      throw err;
    }
  };

  /**
   * Checks one listed page again now (rules, words and dictionaries as they are). With `only`, just those problems are
   * replaced (spelling after a word was added); the others keep their anchors and the page keeps its check state.
   */
  const recheck = async (path: RelPath, only?: (p: Problem) => boolean) => {
    const gen = repoGen;
    const text = await currentText(path);
    if (gen !== repoGen || !tracked.has(path)) return;
    if (text === null) {
      if (!sessionOf(path)) markGone(path);
      return;
    }
    await syncLanguages();
    const filesKey = workerFilesKey;
    const problems = await cw.checkText({ path, text, ignored: [...ignored], titles: titles() });
    if (gen !== repoGen) return;
    flushPending(path);
    const t = tracked.get(path);
    if (!t) return;
    const old = byPage.get(path) ?? NO_PROBLEMS;
    const fresh = toViews(only ? problems.filter(only) : problems, titleOf(path), old);
    // The page's text now: an open editor may have changed it while it was checked.
    const now = sessionOf(path)?.text ?? text;
    if (!only) {
      tracked.set(path, { text, base: text, assumed: false, changed: false, gone: false, allPages: t.allPages, filesKey, version: t.version + 1 });
      setPage(path, fresh);
    } else {
      // The old problems to the checked text first, so the replaced ones can be swapped in.
      if (t.text === null) adoptText(path, t, text, t.gone);
      else if (t.text !== text) reanchorPage(path, [{ prev: t.text, edits: diffTextEdits(t.text, text), text }]);
      setPage(path, [...(byPage.get(path) ?? NO_PROBLEMS).filter((v) => !only(v)), ...fresh]);
    }
    if (now !== text) reanchorPage(path, [{ prev: text, edits: diffTextEdits(text, now), text: now }]);
  };

  /** Checks listed pages again in full (their links against today's file list). */
  const recheckPages = async (paths: readonly RelPath[]) => {
    refreshLive();
    if (paths.length === 0) return;
    await fileList();
    for (const path of paths) await recheck(path);
    publish();
  };

  /** Re-checks spelling on the pages listing one of `words` as misspelled (any letter case). */
  const recheckWords = async (words: readonly string[]) => {
    refreshLive();
    const lower = new Set(words.map((w) => w.toLowerCase()));
    const isSpelling = (p: Problem) => p.rule === 'spelling/misspelled';
    // A fixed misspelling of a word that is correct now does not come back with an undo.
    forgetFixed((p) => isSpelling(p) && p.data?.word !== undefined && lower.has(p.data.word.toLowerCase()));
    const pages = [...byPage]
      .filter(([, list]) => list.some((v) => isSpelling(v) && v.data?.word !== undefined && lower.has(v.data.word.toLowerCase())))
      .map(([path]) => path);
    for (const path of pages) await recheck(path, isSpelling);
    publish();
  };

  // --- checks while typing (F31, FR-CHECK-23, D-57) -------------------------------------------------------------------------------------

  /**
   * Checks the page `delay` ms from now (each change starts the wait again), when it is open in an editor. At most one
   * live check per page runs at a time; changes meanwhile start the next one.
   */
  const scheduleLive = (path: RelPath, delay = LIVE_DELAY_MS) => {
    if (!liveOn || !sessionOf(path) || !ctx.repo.get()) return;
    let e = live.get(path);
    if (!e) live.set(path, (e = { timer: null, running: false, again: false }));
    if (e.timer) clearTimeout(e.timer);
    const entry = e;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void runLive(path);
    }, delay);
  };

  /** Stops the live checks of a page (its editor closed), or of every page. A check under way lands no more for them. */
  const stopLive = (path?: RelPath) => {
    for (const p of path === undefined ? [...live.keys()] : [path]) {
      const e = live.get(p);
      if (e?.timer) clearTimeout(e.timer);
      live.delete(p);
    }
  };

  /** One live check of a page at a time: one asked for meanwhile follows at once (the pause in typing has been waited for). */
  const runLive = async (path: RelPath) => {
    const e = live.get(path);
    if (!e) return;
    if (e.running) {
      e.again = true;
      return;
    }
    e.running = true;
    try {
      await liveCheck(path);
    } catch (err) {
      // The repository or the editor closed meanwhile: nothing to show any more.
      if (!isGitEditError(err, 'NO_REPOSITORY', 'CANCELLED', 'RPC_CLOSED')) ctx.onError(err);
    } finally {
      e.running = false;
      if (e.again && live.get(path) === e) {
        e.again = false;
        void runLive(path);
      }
    }
  };

  /**
   * Checks the open page's text with the live rules (`LIVE_RULES`: spelling, the glossary, conflict markers, possible
   * secrets) and puts their problems in place of the page's earlier ones of those rules; the other rules' problems
   * (from a run) stay, re-anchored. A page no run checked becomes a live-only page: never out of date, not covered by
   * "Run again". Changes made while it was checked move the fresh problems along, as in `recheck`.
   */
  const liveCheck = async (path: RelPath) => {
    const gen = repoGen;
    const lg = liveGen;
    // The saved personal words and the "ignore once" keys first (a page restored at start-up opens before them).
    await started;
    await repoLoaded;
    // The worker checks links against a file list: it needs one, even if the live rules do not look at it.
    if (workerFilesKey === null) await fileList();
    await syncLanguages();
    const s = sessionOf(path);
    if (!s || gen !== repoGen || lg !== liveGen) return;
    const text = s.text;
    const checked = await cw.checkText({ path, text, ignored: [...ignored], titles: titles(), live: true });
    if (gen !== repoGen || lg !== liveGen || !sessionOf(path)) return;
    // "Ignore once" given while the worker checked (`refreshLive` drops results older than other changes of settings).
    const isIgnored = ignoredPredicate(ignored);
    const problems = checked.filter((p) => !isIgnored(p));
    flushPending(path);
    const t = tracked.get(path);
    const title = titleOf(path);
    if (!t || t.liveOnly) {
      tracked.set(path, {
        text,
        base: text,
        assumed: false,
        changed: false,
        gone: false,
        allPages: false,
        filesKey: null,
        version: (t?.version ?? 0) + 1,
        liveOnly: true,
      });
      setPage(path, toViews(problems, title, byPage.get(path) ?? NO_PROBLEMS));
    } else {
      // The old problems to the checked text first, so the live rules' ones can be swapped in.
      if (t.text === null) adoptText(path, t, text, t.gone);
      else if (t.text !== text) reanchorPage(path, [{ prev: t.text, edits: diffTextEdits(t.text, text), text }]);
      const old = byPage.get(path) ?? NO_PROBLEMS;
      setPage(path, [...old.filter((v) => !isLiveRule(v)), ...toViews(problems, title, old)]);
    }
    // The page's text now: the editor may have changed it while it was checked.
    const now = sessionOf(path)?.text ?? text;
    if (now !== text) reanchorPage(path, [{ prev: text, edits: diffTextEdits(text, now), text: now }]);
    publish();
  };

  /**
   * The settings a live check reads changed (a word added, a rule turned off, something ignored, a dictionary
   * installed): results still on their way are dropped and the open pages are checked again at once.
   */
  const refreshLive = () => {
    if (!liveOn) return;
    liveGen++;
    for (const path of deps.pages.sessions.keys()) scheduleLive(path, 0);
  };

  /** Pages only checked while typing lose their problems (the setting was turned off). */
  const dropLiveOnly = () => {
    for (const [path, t] of tracked) if (t.liveOnly) drop(path);
  };

  ctx.settings.subscribe((st) => {
    if (st.checksWhileTyping === liveOn) return;
    liveOn = st.checksWhileTyping;
    liveGen++;
    stopLive();
    if (liveOn) {
      for (const path of deps.pages.sessions.keys()) scheduleLive(path, 0);
    } else {
      dropLiveOnly();
      publish();
    }
  });

  /**
   * Edits a repository file outside the docs root (`.gitedit/checks.json`, `.gitedit/dictionary.txt`) through the
   * workspace's checked save (the file stays uncommitted; never `writeSharedSpaces`): read, change, save with the oid
   * read, or create it (`CONFLICT` when something else wrote in between: read again once).
   */
  const editRepoFile = async (path: RelPath, change: (text: string | null) => string | null): Promise<string | null> => {
    for (let attempt = 0; ; attempt++) {
      let cur: PageFile | null;
      try {
        cur = await ws.readPage(path);
      } catch (err) {
        if (!isGitEditError(err, 'NOT_FOUND')) throw err;
        cur = null;
      }
      if (cur?.undecodable) throw new GitEditError('CONFIG_INVALID', `${path} is not UTF-8 text, so it cannot be changed safely.`, { details: { path } });
      // The checks do not use a checks file of more than a megabyte (R3-9). A change to one that is over the limit
      // would do nothing the user can see, and a change that takes a file over it would switch all of the file off
      // (the word just added still marked, and every other project word with it). Both are refused with the reason,
      // the first before the change is worked out, which parses the file (P11 of the review of the round 3 fixes).
      const checksFile = isChecksFile(path);
      if (checksFile && cur && encode(cur.text, cur.encoding).length > MAX_CHECKS_FILE_BYTES)
        throw new GitEditError(
          'TOO_LARGE',
          `${path} is larger than 1 MB, so the checks do not use it and it is not changed here. Make the file smaller first.`,
          {
            details: { path, reason: 'checks-file-too-large' },
          },
        );
      const before = cur?.text ?? null;
      const next = change(before);
      // `null`: the file stays missing.
      if (next === before || next === null) return before;
      const encoding = cur ? mapEncoding(cur.encoding, diffToEdit(cur.text, next)) : DEFAULT_ENCODING;
      if (checksFile && encode(next, encoding).length > MAX_CHECKS_FILE_BYTES)
        throw new GitEditError(
          'TOO_LARGE',
          `This would make ${path} larger than 1 MB, and the checks do not use a file of that size. Take out entries that are no longer needed first.`,
          { details: { path, reason: 'checks-file-too-large' } },
        );
      try {
        await ws.savePage(path, next, {
          encoding,
          expectOid: cur?.oid ?? null,
        });
        // The watcher does not report own saves: Changes and Settings → Checks learn about it here.
        ctx.invalidations.emit({ scope: 'page', path });
        if (isChecksFile(path)) filesChanged();
        return next;
      } catch (err) {
        if (attempt === 0 && isGitEditError(err, 'CONFLICT')) continue;
        throw err;
      }
    }
  };

  /**
   * Changes the personal words: `update` gets the list as the changes before this one left it (they run one at a time,
   * after the saved list was loaded, so two quick "Add to my dictionary" both stay), the result is saved in app data,
   * then the worker gets it. Returns the words added.
   */
  const setPersonal = async (update: (current: readonly string[]) => readonly string[]): Promise<string[]> => {
    const change = personalQueue.then(async () => {
      const prev = personal.get();
      const next = normalizeWords(update(prev));
      const added = next.filter((w) => !prev.includes(w));
      if (!sameList(next, prev)) {
        await ctx.appData.set(PERSONAL_WORDS_KEY, next);
        personal.set(Object.freeze(next));
      }
      return added;
    });
    personalQueue = change.catch(() => undefined);
    const added = await change;
    await syncLanguages();
    return added;
  };

  // --- the service ----------------------------------------------------------------------------------------------------
  const service: ChecksService = {
    state,
    run,
    rerun: () => run(rerunScopeNow()),
    cancel,
    clear,
    async applyFix(problemId, fixIndex) {
      await ctx.ready();
      requireRepo();
      flushPending();
      const p = find(problemId);
      const fix: Fix | undefined = Number.isInteger(fixIndex) ? p.fixes[fixIndex] : undefined;
      if (!fix) throw new GitEditError('INVALID_ARGUMENT', `This problem has no fix ${fixIndex}.`, { details: { problemId, fixIndex } });
      if (p.status !== 'open') throw staleFix(problemId, p.page);
      const s = sessionOf(p.page);
      if (s) {
        const edits = planFix(s.text, p, fixIndex);
        if (!edits) throw staleFix(problemId, p.page);
        applyOpen(s, edits, [p.id]);
        publish();
        return;
      }
      const file = await readClosed(p.page);
      if (file === 'open') {
        // An editor opened the page while its file was read: its text counts now.
        publish();
        return service.applyFix(problemId, fixIndex);
      }
      flushPending();
      const cur = byPage.get(p.page)?.find((v) => v.id === problemId);
      const edits = file && cur && cur.status === 'open' ? planFix(file.text, cur, fixIndex) : null;
      if (!file || !edits) {
        publish();
        throw staleFix(problemId, p.page);
      }
      await applyClosed([{ path: p.page, text: file.text, oid: file.oid, edits, fixed: [p.id] }]);
      publish();
    },
    autofix: (problemIds) => autofixIds(problemIds),
    async applyAllOnPage(problemId) {
      await ctx.ready();
      requireRepo();
      flushPending();
      const p = find(problemId);
      return autofixIds((byPage.get(p.page) ?? NO_PROBLEMS).filter((v) => v.rule === p.rule && v.message === p.message).map((v) => v.id));
    },
    async ignore(problemId, how: IgnoreScope) {
      await ctx.ready();
      const id = requireRepo();
      await repoLoaded;
      flushPending();
      const p = find(problemId);
      if (how === 'once') {
        // Secrets offer no "Ignore once" (the key would outlive the text); the service refuses what the problem does not offer.
        if (!p.actions.includes('ignore-once')) throw new GitEditError('INVALID_ARGUMENT', 'This problem cannot be ignored once.');
        const key = ignoredKeyOf(p);
        // Keys match by their quote (not by id, which a new occurrence can take over): replace only the same key.
        const same = (k: IgnoredKey) =>
          k.page === key.page && k.rule === key.rule && k.exactHash === key.exactHash && k.prefixHash === key.prefixHash && k.suffixHash === key.suffixHash;
        ignored = [...ignored.filter((k) => !same(k)), key].slice(-MAX_IGNORED);
        refreshLive();
        setPage(
          p.page,
          (byPage.get(p.page) ?? NO_PROBLEMS).filter((v) => v.id !== p.id),
        );
        publish();
        await ctx.appData.set(ignoredKey(id), ignored);
        return;
      }
      const gen = repoGen;
      const next = await editRepoFile(CHECKS_CONFIG_PATH, (text) => (how === 'rule-page' ? addRuleOverride(text, p.page, p.rule) : disableRule(text, p.rule)));
      if (gen !== repoGen) return;
      refreshLive();
      if (how === 'rule-page') {
        // A run going on may have read the settings before: the page keeps the list checked here (see `install`).
        active?.journal.kept.add(p.page);
        await recheckPages([p.page]);
        return;
      }
      // The rule is off in the repository now, except where a page's front matter turns it on again.
      const config = parseChecksConfig(next).config;
      // A run going on may have read the settings before: its results leave the rule out too (see `install`).
      active?.journal.rulesOff.set(p.rule, config);
      forgetFixed((v) => v.rule === p.rule);
      const { readFrontMatter } = await import('@gitedit/markdown');
      const pages = [...byPage].filter(([, list]) => list.some((v) => v.rule === p.rule)).map(([path]) => path);
      const texts = await Promise.all(pages.map((path) => currentText(path).catch(() => null)));
      if (gen !== repoGen) return;
      pages.forEach((path, i) => {
        const text = texts[i];
        const fm = text === null || text === undefined ? undefined : (readFrontMatter(text).data ?? undefined);
        if (effectiveSeverity(config, p.rule, path, fm) !== 'off') return;
        setPage(
          path,
          (byPage.get(path) ?? NO_PROBLEMS).filter((v) => v.rule !== p.rule),
        );
      });
      publish();
    },
    async addWord(problemId, where) {
      await ctx.ready();
      requireRepo();
      flushPending();
      const p = find(problemId);
      const word = p.data?.word;
      if (p.rule !== 'spelling/misspelled' || !word)
        throw new GitEditError('INVALID_ARGUMENT', 'Only spelling problems have a word to add.', { details: { problemId } });
      if (where === 'project') await editRepoFile(PROJECT_DICTIONARY_PATH, (text) => addToWordList(text, word));
      else await setPersonal((current) => [...current, word]);
      // A run going on may have read the words before: its results leave the word out too (see `install`).
      active?.journal.words.add(word);
      await recheckWords([word]);
    },
    async suggestions(problemId) {
      await ctx.ready();
      requireRepo();
      flushPending();
      const p = find(problemId);
      const word = p.data?.word;
      if (p.rule !== 'spelling/misspelled' || !word || p.status !== 'open') return p.fixes;
      await syncLanguages();
      const words = await cw.suggest({ word, lang: p.data?.lang ?? '', max: MAX_FIXES });
      flushPending();
      const cur = find(problemId);
      // Only a word written as one piece of text can be replaced (not `**Haus**tür`).
      if (cur.status !== 'open' || cur.quote.exact !== word) return cur.fixes;
      const fixes: Fix[] = [...cur.fixes];
      for (const s of words) {
        if (fixes.length >= MAX_FIXES) break;
        if (s !== word && !fixes.some((f) => f.label === s)) fixes.push({ label: s, edits: [{ from: cur.from, to: cur.to, insert: s }], autofix: false });
      }
      if (fixes.length !== cur.fixes.length) {
        setPage(
          cur.page,
          (byPage.get(cur.page) ?? NO_PROBLEMS).map((v) => (v.id === cur.id ? { ...v, fixes } : v)),
        );
        publish();
      }
      return fixes;
    },
    dictionaries,
    installDictionary(lang) {
      const info = dictionaryFor(lang);
      return ctx.track(
        runTask(
          `Downloading the ${info?.name ?? lang} dictionary`,
          async (t) => {
            if (!info) throw new GitEditError('NOT_FOUND', `There is no dictionary for “${lang}”.`, { details: { lang } });
            await ctx.ready();
            await started;
            if (dictionaries.get().find((d) => d.lang === info.lang)?.installed) return;
            const taskId = hostTaskId('dictionary');
            const off = ctx.host.on('task-progress', (p) => {
              if (p.taskId !== taskId) return;
              t.report({
                phase: 'download',
                message: `Downloading ${info.name}`,
                ...(p.completed !== undefined ? { completed: p.completed } : {}),
                ...(p.total !== undefined ? { total: p.total } : {}),
                ...(p.fraction !== undefined ? { fraction: p.fraction } : {}),
              });
            });
            // The RPC forwards the signal; `taskCancel` covers a lost forward.
            const onAbort = () =>
              void gitHostOf(ctx)
                .taskCancel(taskId)
                .catch(() => {});
            t.signal.addEventListener('abort', onAbort, { once: true });
            try {
              await ctx.host.remote.dictionaryInstall(info.lang, taskId, t.signal);
            } finally {
              off();
              t.signal.removeEventListener('abort', onAbort);
            }
            await refreshDictionaries();
            // A run going on may have started without it: pages it lists with this language missing are checked again.
            active?.journal.languages.add(info.lang);
            // Pages listed with this language missing are checked again: spelling runs on them now.
            const pages = [...byPage]
              .filter(([, list]) => list.some((v) => v.rule === 'spelling/dictionary-missing' && dictionaryFor(v.data?.lang ?? '')?.lang === info.lang))
              .map(([path]) => path);
            await recheckPages(pages);
          },
          { cancellable: true },
        ),
      );
    },
    async removeDictionary(lang) {
      const info = dictionaryFor(lang);
      if (!info) throw new GitEditError('NOT_FOUND', `There is no dictionary for “${lang}”.`, { details: { lang } });
      if (info.bundled) throw new GitEditError('INVALID_ARGUMENT', `${info.name} is built in and cannot be removed.`, { details: { lang: info.lang } });
      await ctx.ready();
      await started;
      if (!dictionaries.get().find((d) => d.lang === info.lang)?.installed) return;
      await ctx.host.remote.dictionaryRemove(info.lang);
      await refreshDictionaries();
    },
    personalWords: personal,
    async setPersonalWords(words) {
      await ctx.ready();
      await started;
      const added = await setPersonal(() => words);
      for (const w of added) active?.journal.words.add(w);
      if (ctx.repo.get() && added.length > 0) await recheckWords(added);
    },
    externalLinks,
    async setExternalLinks(on) {
      await ctx.ready();
      const id = requireRepo();
      await repoLoaded;
      externalLinks.set(on);
      await ctx.appData.set(networkKey(id), on);
    },
    checkCommit,
    async setCommitBlock(on) {
      await ctx.ready();
      requireRepo();
      await editRepoFile(CHECKS_CONFIG_PATH, (text) => setCommitBlock(text, withSafetyBlock(parseChecksConfig(text).config.commit.block, on)));
    },
    files: checksFiles,
    ...(openInShell ? { openFile: (kind: ChecksFileKind) => openChecksFile(openInShell, kind) } : {}),
    forPage(path) {
      let store = pageStores.get(path);
      if (!store) pageStores.set(path, (store = new ValueStore<readonly ProblemView[]>(byPage.get(path) ?? NO_PROBLEMS, sameList)));
      return store as Observable<readonly ProblemView[]>;
    },
  };
  // Composed while a repository is open already (tests, a later composition): start its session now.
  if (ctx.repo.get()) repositoryChanged();
  return service;
}

/** The catalogue as dictionary views, with the host's install state (`bundled` ones are always installed). */
function catalogueViews(
  host: ReadonlyMap<string, { readonly installed: boolean; readonly bundled: boolean; readonly bytes: number }>,
): readonly DictionaryView[] {
  return Object.freeze(
    DICTIONARY_CATALOGUE.map((d) => {
      const h = host.get(d.lang);
      const bundled = d.bundled === true;
      return Object.freeze({
        lang: d.lang,
        name: d.name,
        installed: bundled || h?.installed === true,
        bundled,
        bytes: h && h.bytes > 0 ? h.bytes : d.aff.bytes + d.dic.bytes,
        license: d.license,
      });
    }),
  );
}

/** Personal words as stored: trimmed, without empty entries or ones with spaces, unique, sorted. */
function normalizeWords(words: readonly string[]): string[] {
  return [...new Set(words.map((w) => w.trim()).filter((w) => w !== '' && !/\s/.test(w)))].sort(compareWords);
}
