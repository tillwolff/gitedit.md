import { GitEditError, ValueStore, runTask, throwIfAborted, type Observable, type Task } from '@gitedit/platform';
import { LineIndex, applyEdits, mapRange, normalizeEdits, type TextEdit } from '@gitedit/text';
import { buildSourceMap, parse } from '@gitedit/markdown';
import { diffTextEdits, hrefOfRaw, isExternalHref, resolveHref } from '@gitedit/workspace';
import {
  CHECKS_CONFIG_PATH,
  PROJECT_DICTIONARY_PATH,
  addRuleOverride,
  addToWordList,
  checkPage,
  compareWords,
  disableRule,
  effectiveSeverity,
  externalUrlsOf,
  parseChecksConfig,
  setCommitBlock,
  parseWordList,
  planAutofix,
  planFix,
  type CheckContext,
  type ChecksConfig,
  type ExternalLinkResult,
  type Fix,
  type Problem,
  type RelatedLocation,
  type SpellingDictionary,
  type SpellingEngine,
} from '@gitedit/checks';
import { BUNDLED_LANG, DICTIONARY_CATALOGUE, createSpeller, dictionaryFor, type HunspellData, type Speller } from '@gitedit/spell';
import type { CheckScope, ChecksFilesView, ChecksRunInfo, ChecksService, ChecksState, DictionaryView, IgnoreScope, ProblemView, UserSettings } from '../types';
import { MAX_KEPT_FIXES, mapLost, moveKeptFixes, reanchorThrough, type KeptFix } from '../checksAnchor';
import type { IgnoredKey } from '../../workers/api';
import { ignoredKeyOf, ignoredPredicate } from '../../workers/checksIgnore';
import { NO_COMMIT_CHECKS, commitChecksView, withSafetyBlock } from '../commitChecks';
import { LIVE_RULE_SET, checksTiming, isLiveRule } from '../checksLive';
import { CHECKS_FILE_PATHS, CHECKS_FILE_STARTERS, checksFilesView, sameChecksFiles, type ChecksFilePath, type ChecksFileRead } from '../checksFiles';
import { mockTitle } from './render';
import { mockGrammarResults } from './data/grammar';
import { dictionaryWords, mockDictionaryData, suggestWords } from './data/spelling';
import { MOCK_EXTERNAL_LINKS } from './data/problems';
import { conflictMarkerSizesFromAttributes } from './attributes';

/**
 * The mock ChecksService (dev:web, tests; FR-CHECK-01..20, D-33). It runs the real `@gitedit/checks` rules in-thread
 * over the mock pages, with the real `@gitedit/spell` engine over the built-in test dictionaries (`data/spelling.ts`):
 * - runs are tasks that check one page per macrotask (`setTimeout`), so progress shows and Cancel works; `latencyMs`
 *   slows them down, `failNext('checks.run', …)` fails the next one;
 * - problems follow every change of a checked page (the open editor buffer, else the file) through `reanchor`; a
 *   page changed by anything but a fix applied here makes the list stale, as does a changed file list;
 * - fixes go through the host: an open page gets one `incoming` change (reason `fix`), closed pages one undoable
 *   workspace edit; `.gitedit/checks.json` and `.gitedit/dictionary.txt` are repository files of the mock
 *   (`files` follows them; "Open file" creates a missing one with its starter text and records the open);
 * - dictionaries: the catalogue of `@gitedit/spell`, English (US) built in; installs simulate a download.
 */
export interface MockChecks {
  readonly service: ChecksService;
  /**
   * Pages may have changed (`paths`, or every checked page and the file list when absent): re-anchors their problems
   * and updates `stale`; with "Check while typing" on, open pages whose text changed are checked again after the pause
   * (`checksTiming.liveDelayMs`). Cheap when nothing changed; the mock services call it after every mutation and setting change.
   */
  sync(paths?: readonly string[]): void;
  /** The open repository changed (or closed): a new repository session starts with status `none`. */
  repositoryChanged(): void;
  /** `seedProblems`: a finished all-pages run, as if checked two minutes ago (now, or when a repository opens). */
  seed(): void;
  /**
   * Checks one page's text without touching the list (validate_page, FR-AI-18): the same rules and repository config,
   * links to other websites left out.
   */
  checkText(path: string, text: string): readonly Problem[];
}

/** What the mock services provide to the checks (all read lazily). */
export interface MockChecksHost {
  /** Latency and `failNext` (method names `checks.<method>`). */
  readonly call: <T>(method: string, fn: () => T | Promise<T>) => Promise<T>;
  /** Adds a task to the task list (failures other than `CANCELLED` become error toasts). */
  readonly track: <T>(task: Task<T>) => Task<T>;
  readonly latencyMs: number;
  readonly now: () => Date;
  /** The open repository's id, `null` when none is open. */
  readonly repoId: () => string | null;
  /** Pages under the docs root. */
  readonly pagePaths: () => readonly string[];
  /** Every file of the repository (pages, assets, `.gitedit/*`). */
  readonly files: () => readonly string[];
  /** The text a page's problems refer to: the open editor buffer, else the file; `undefined` when it is gone. */
  readonly pageText: (path: string) => string | undefined;
  /** Pages changed on this branch (against the default branch, uncommitted ones included). */
  readonly branchPages: () => readonly string[];
  /** A repository file outside the docs root (`.gitedit/checks.json`), `null` when it does not exist. */
  readonly readRepoFile: (path: string) => string | null;
  /** Writes it (a working-tree change of the repository). */
  readonly writeRepoFile: (path: string, text: string) => void;
  /** Settings → Checks "Open file": the file was handed to the app the OS uses for it (the mock records it). */
  readonly openFile: (path: ChecksFilePath) => void;
  /**
   * Applies fix edits, synchronously: an open page gets one undoable editor change (`incoming`, reason `fix`), the
   * closed ones together one undoable workspace edit (toast `message` with Undo).
   */
  readonly applyFixEdits: (changes: readonly { readonly path: string; readonly edits: readonly TextEdit[] }[], message: string) => void;
  readonly spellcheck: () => UserSettings['spellcheck'];
  /** Settings "Check grammar and style" (FR-CHECK-22); the mock lints with a small stand-in (`data/grammar.ts`). */
  readonly grammar?: () => boolean;
  /** Settings › Spelling "Check while typing" (F31, D-57); read at every sync. */
  readonly checksWhileTyping?: () => boolean;
  /** Pages open in an editor (the ones checked while typing). */
  readonly openPages?: () => readonly string[];
  /** Hunspell data replacing the built-in test dictionaries, by catalogue tag (tests with real dictionaries). */
  readonly dictionaries?: Readonly<Record<string, HunspellData>>;
}

interface Tracked {
  /** The text the problems are anchored to (the page's text at the last sync). */
  text: string;
  /** The text the page was checked in (moved along by fixes applied here): `text !== base` means stale. */
  base: string;
  /** The file list the page was checked against (stale when it differs from today's). */
  filesKey: string;
  /** The page was gone (deleted, moved) at the last sync. */
  gone: boolean;
  /** Checked in an all-pages run (with orphan detection). */
  allPages: boolean;
  /** Problems fixed here since the check, anchored to `text` like the list: an undo of the fix brings them back (B8). */
  fixed?: KeptFix<ProblemView>[];
  /** Ids of fixed problems listed again (their fix was undone): edited away again (a redo), they are kept again. */
  revived?: Set<string>;
  /** Only checked while typing (F31, D-57), never by a run: never out of date, not covered by "Run again". */
  liveOnly?: boolean;
}

interface ActiveRun {
  readonly prev: { readonly status: ChecksState['status']; readonly lastRun: ChecksRunInfo | null };
  task: Task<void> | null;
  /**
   * What the user changed while the run went on (it read the settings at its start, and the pages one by one): pages
   * fixed (they keep their list), and whether rules, words or dictionaries changed. Both are checked again when the
   * run's results are in; "Ignore once" is applied to the results as it is then.
   */
  readonly fixed: Set<string>;
  settingsChanged: boolean;
}

interface Change {
  readonly path: string;
  /** The page text the edits apply to (the problems' anchor text). */
  readonly text: string;
  readonly edits: readonly TextEdit[];
  readonly fixed: readonly string[];
}

const NO_PROBLEMS: readonly ProblemView[] = Object.freeze([]);
const NO_LANGUAGES: readonly string[] = Object.freeze([]);
const ALL_PAGES: CheckScope = Object.freeze({ kind: 'all' });
const cancelled = () => new GitEditError('CANCELLED', 'The checks were cancelled.');

/** `setTimeout` as a promise that rejects with `CANCELLED` when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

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

const compareViews = (a: ProblemView, b: ProblemView) =>
  a.from - b.from || a.to - b.to || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The problem without the view fields, for "did it change" comparisons. */
function problemOf(v: ProblemView): Problem {
  const { status: _status, pageTitle: _title, ...p } = v;
  return p;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isPageLevel = (p: Problem) => p.from === 0 && p.to === 0 && p.quote.exact === '';

export function createMockChecks(host: MockChecksHost): MockChecks {
  // --- state ---------------------------------------------------------------------------------------------------------
  let status: ChecksState['status'] = 'none';
  let progress: ChecksState['progress'] = null;
  let lastRun: ChecksRunInfo | null = null;
  /** Problems by page; each list sorted by `from` and frozen (published as is). */
  const byPage = new Map<string, readonly ProblemView[]>();
  /** Pages checked in this repository session (since the last clear). */
  const tracked = new Map<string, Tracked>();
  let listCache = NO_PROBLEMS;
  let missingCache = NO_LANGUAGES;
  let rerunCache = ALL_PAGES;
  let listDirty = false;
  /** Pages the last finished run checked ("Run again" covers them without widening). */
  let lastChecked: ReadonlySet<string> = new Set();
  /** The repository's file list now (refreshed by full syncs, runs and re-checks). */
  let currentFilesKey = '';
  let repo: string | null = host.repoId();
  let seedPending = false;
  let active: ActiveRun | null = null;
  /**
   * "Ignore once", per repository (app data `repo/<id>/checks-ignored` in the real service): keys that match by the
   * hashed quote, not by id, as in the real service (B1).
   */
  const ignoredByRepo = new Map<string, IgnoredKey[]>();
  /** "Check links to other websites", per repository (app data `repo/<id>/checks-network`). */
  const externalByRepo = new Map<string, boolean>();
  const externalLinks = new ValueStore<boolean>(false);
  const installed = new ValueStore<ReadonlySet<string>>(new Set([BUNDLED_LANG]));
  const personal = new ValueStore<readonly string[]>(NO_LANGUAGES, sameList);
  const dictionaries = new ValueStore<readonly DictionaryView[]>([]);
  const state = new ValueStore<ChecksState>(
    { status, progress, lastRun, problems: NO_PROBLEMS, stale: false, rerunScope: ALL_PAGES, languagesMissing: NO_LANGUAGES },
    sameState,
  );
  const pageStores = new Map<string, ValueStore<readonly ProblemView[]>>();

  const ignoredOnce = () => {
    const id = repo ?? '';
    let keys = ignoredByRepo.get(id);
    if (!keys) ignoredByRepo.set(id, (keys = []));
    return keys;
  };
  const requireRepo = () => {
    if (repo === null) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
  };

  // --- the checks files (Settings → Checks) ----------------------------------------------------------------------------
  const checksFiles = new ValueStore<ChecksFilesView | null>(null, sameChecksFiles);
  /** The texts `checksFiles` was built from (`undefined`: not built for this repository). */
  let filesFrom: readonly [string | null, string | null] | undefined;
  const fileRead = (text: string | null): ChecksFileRead => (text === null ? { kind: 'missing' } : { kind: 'text', text });
  /** Rebuilds `checksFiles` when a checks file changed (cheap otherwise; called with every sync). */
  const refreshFiles = () => {
    if (repo === null) {
      filesFrom = undefined;
      checksFiles.set(null);
      return;
    }
    const config = host.readRepoFile(CHECKS_FILE_PATHS.config);
    const dictionary = host.readRepoFile(CHECKS_FILE_PATHS.dictionary);
    if (filesFrom && filesFrom[0] === config && filesFrom[1] === dictionary) return;
    filesFrom = [config, dictionary];
    checksFiles.set(checksFilesView(fileRead(config), fileRead(dictionary)));
  };
  /** Writes a checks file (a working-tree change) and updates `checksFiles`. */
  const writeChecksFile = (path: string, text: string) => {
    host.writeRepoFile(path, text);
    refreshFiles();
  };
  refreshFiles();
  /**
   * Reads the repository's file list and remembers it as today's. `.gitedit/` files do not count: writing the project
   * dictionary or `checks.json` must not make every page stale.
   */
  const refreshFilesKey = () =>
    (currentFilesKey = host
      .files()
      .filter((f) => !f.startsWith('.gitedit/'))
      .sort()
      .join('\n'));

  const pageStale = (t: Tracked) => !t.liveOnly && (t.gone || t.text !== t.base || t.filesKey !== currentFilesKey);

  /**
   * What "Run again" checks (`ChecksState.rerunScope`): the last run's scope, widened to the pages that may be out of
   * date: the one such page it does not cover, else all pages (more than one, or a page that is gone).
   */
  const rerunScopeNow = (): CheckScope => {
    const last = lastRun?.scope ?? ALL_PAGES;
    if (last.kind === 'all') return last;
    let outside: string | null = null;
    for (const [path, t] of tracked) {
      if (!pageStale(t)) continue;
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
    let stale = false;
    for (const t of tracked.values()) if (pageStale(t)) stale = true;
    const rerunScope = rerunScopeNow();
    if (!sameScope(rerunScope, rerunCache)) rerunCache = rerunScope;
    state.set({ status, progress, lastRun, problems: listCache, stale, rerunScope: rerunCache, languagesMissing: missingCache });
    for (const [path, store] of pageStores) store.set(byPage.get(path) ?? NO_PROBLEMS);
  };

  const setPage = (path: string, views: readonly ProblemView[]) => {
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
      if (prev && prev.status === 'open' && prev.pageTitle === title && JSON.stringify(problemOf(prev)) === JSON.stringify(p)) return prev;
      return { ...p, status: 'open', pageTitle: title };
    });
  };

  /**
   * Moves a page's problems through `edits` (relative to their anchor text) into `next` (FR-CHECK-03). A problem
   * whose quote is gone becomes `outdated` (its range only mapped); an outdated one whose quote is back opens again.
   * Two problems of one rule never share a range: one that had to be searched for and lands on a taken range is
   * outdated. Problems fixed here move along (`Tracked.fixed`); one whose quote is back (the fix was undone) is listed
   * again where no problem of its rule is.
   */
  const reanchorPage = (path: string, edits: readonly TextEdit[], next: string) => {
    const list = byPage.get(path) ?? NO_PROBLEMS;
    const t = tracked.get(path);
    const kept = t?.fixed;
    if (list.length === 0 && !kept?.length) return;
    const batch = normalizeEdits(edits);
    const back = kept?.length ? moveKeptFixes(kept, [{ batch, text: next }]) : [];
    const title = mockTitle(path, next);
    const lines = new LineIndex(next);
    const clamp = (n: number) => Math.max(0, Math.min(n, next.length));
    const results = list.map((v) => {
      if (isPageLevel(v)) return { v, r: v as ProblemView | null, m: { from: 0, to: 0 }, exact: true };
      const mapped = batch.length > 0 ? mapRange(batch, { from: v.from, to: v.to }) : { from: v.from, to: v.to };
      const r = reanchorThrough(v, batch, next);
      return { v, r, m: { from: clamp(mapped.from), to: clamp(mapped.to) }, exact: r !== null && r.from === mapped.from && r.to === mapped.to };
    });
    const taken = new Set<string>();
    const key = (rule: string, from: number, to: number) => `${rule}\u0000${from}\u0000${to}`;
    for (const x of results) if (x.r && x.exact) taken.add(key(x.r.rule, x.r.from, x.r.to));
    // Fixed problems whose fix was undone (B8): open again, unless the list has them or a problem of their rule is there.
    const ids = new Set(list.map((v) => v.id));
    // "Ignore once" given meanwhile (to the same text elsewhere) covers it too.
    const isIgnored = ignoredPredicate(back.length ? ignoredOnce() : []);
    for (const r of back) {
      const k = key(r.rule, r.from, r.to);
      if (taken.has(k) || ids.has(r.id) || isIgnored(r)) continue;
      taken.add(k);
      ids.add(r.id);
      (t!.revived ??= new Set()).add(r.id);
      results.push({ v: r, r, m: { from: r.from, to: r.to }, exact: true });
    }
    const out: ProblemView[] = [];
    for (const x of results) {
      let r = x.r;
      if (r && !x.exact) {
        const k = key(r.rule, r.from, r.to);
        if (taken.has(k)) r = null;
        else taken.add(k);
      }
      const v = x.v;
      if (r) {
        const pos = lines.positionAt(r.from);
        const same =
          v.status === 'open' &&
          v.pageTitle === title &&
          r.from === v.from &&
          r.to === v.to &&
          pos.line === v.line &&
          pos.column === v.column &&
          r.fixes === v.fixes &&
          sameRelated(r.related, v.related);
        out.push(same ? v : { ...r, line: pos.line, column: pos.column, status: 'open', pageTitle: title });
      } else if (t?.revived?.delete(v.id)) {
        // A fixed problem listed again by an undo whose fix is redone: kept again, not outdated.
        t.fixed = [...(t.fixed ?? []), { cur: mapLost(v, batch), lost: true }].slice(-MAX_KEPT_FIXES);
      } else {
        const pos = lines.positionAt(x.m.from);
        out.push({ ...v, from: x.m.from, to: x.m.to, line: pos.line, column: pos.column, status: 'outdated', pageTitle: title });
      }
    }
    setPage(path, out);
  };

  /** Brings `path`'s problems to its current text; returns whether anything changed. */
  const syncPage = (path: string): boolean => {
    const t = tracked.get(path);
    if (!t) return false;
    const next = host.pageText(path);
    if (next === undefined) {
      if (t.gone) return false;
      t.gone = true;
      const list = byPage.get(path);
      if (list)
        setPage(
          path,
          list.map((v) => (v.status === 'outdated' ? v : { ...v, status: 'outdated' })),
        );
      return true;
    }
    if (!t.gone && next === t.text) return false;
    t.gone = false;
    reanchorPage(path, diffTextEdits(t.text, next), next);
    t.text = next;
    return true;
  };

  const sync = (paths?: readonly string[]) => {
    if (repo === null) return;
    refreshFiles();
    let changed = false;
    for (const path of paths ?? [...tracked.keys()]) if (syncPage(path)) changed = true;
    if (!paths) {
      const before = currentFilesKey;
      if (refreshFilesKey() !== before) changed = true;
    }
    if (syncLive()) changed = true;
    if (changed) publish();
  };

  // --- checks while typing (F31, FR-CHECK-23, D-57) -------------------------------------------------------------------------------------
  let liveOn = false;
  /** Per open page: the text its next live check is due for, and the timer. */
  const liveDue = new Map<string, { readonly text: string; readonly timer: ReturnType<typeof setTimeout> }>();
  /** Per open page: the text it was last checked in while typing. */
  const liveChecked = new Map<string, string>();

  const stopLive = (path?: string) => {
    for (const p of path === undefined ? [...liveDue.keys()] : [path]) {
      const due = liveDue.get(p);
      if (due) clearTimeout(due.timer);
      liveDue.delete(p);
    }
  };

  /**
   * Follows the setting and the open pages: a page that opened or whose text changed is checked after the pause in
   * typing (at once when it opens or the setting was turned on). Turned off: pages only checked while typing lose their
   * problems. Returns whether the list changed.
   */
  const syncLive = (): boolean => {
    const on = repo !== null && (host.checksWhileTyping?.() ?? false);
    let changed = false;
    if (on !== liveOn) {
      liveOn = on;
      stopLive();
      liveChecked.clear();
      if (!on)
        for (const [path, t] of tracked)
          if (t.liveOnly) {
            tracked.delete(path);
            setPage(path, NO_PROBLEMS);
            changed = true;
          }
    }
    if (!on) return changed;
    const open = new Set(host.openPages?.() ?? []);
    for (const path of liveDue.keys()) if (!open.has(path)) stopLive(path);
    // A page only checked while typing loses its problems when its editor closes (nothing checks it any more).
    for (const [path, t] of tracked)
      if (t.liveOnly && !open.has(path)) {
        tracked.delete(path);
        setPage(path, NO_PROBLEMS);
        changed = true;
      }
    for (const path of liveChecked.keys()) if (!open.has(path)) liveChecked.delete(path);
    for (const path of open) {
      const text = host.pageText(path);
      if (text === undefined || liveChecked.get(path) === text || liveDue.get(path)?.text === text) continue;
      stopLive(path);
      const timer = setTimeout(
        () => {
          liveDue.delete(path);
          if (liveCheck(path)) publish();
        },
        liveChecked.has(path) ? checksTiming.liveDelayMs : 0,
      );
      liveDue.set(path, { text, timer });
    }
    return changed;
  };

  /**
   * Checks an open page with the live rules (`LIVE_RULES`), in-thread: their problems replace the page's earlier ones
   * of those rules, the others stay. A page no run checked becomes a live-only page. Returns whether it was checked.
   */
  const liveCheck = (path: string): boolean => {
    const text = host.pageText(path);
    if (text === undefined || repo === null || !liveOn || !(host.openPages?.() ?? []).includes(path)) return false;
    liveChecked.set(path, text);
    const { external: _external, ...ctx } = contextFor([path], false, { grammar: false });
    const problems = checkPage(pageInput(path, text), { ...ctx, rules: LIVE_RULE_SET });
    const t = tracked.get(path);
    if (!t || t.liveOnly) {
      install(path, text, problems, false);
      tracked.get(path)!.liveOnly = true;
      return true;
    }
    syncPage(path);
    const old = byPage.get(path) ?? NO_PROBLEMS;
    setPage(path, [...old.filter((v) => !isLiveRule(v)), ...toViews(problems, mockTitle(path, text), old)]);
    return true;
  };

  // --- spelling --------------------------------------------------------------------------------------------------------
  const dictionaryCache = new Map<string, { readonly dict: SpellingDictionary; readonly speller: Speller | null }>();

  /** The (built-in test) dictionary of a catalogue language, with the personal words added. */
  const dictionaryOf = (lang: string): SpellingDictionary => {
    const cached = dictionaryCache.get(lang);
    if (cached) return cached.dict;
    const data = host.dictionaries?.[lang] ?? mockDictionaryData(lang);
    let entry: { readonly dict: SpellingDictionary; readonly speller: Speller | null };
    if (!data) {
      // A catalogue language the mock has no words for: everything is correct.
      entry = { speller: null, dict: { lang, wordChars: '', check: () => true, suggest: () => [], forcedCase: () => null } };
    } else {
      const speller = createSpeller(data, { lang });
      for (const w of personal.get()) speller.add(w);
      const words = dictionaryWords(data);
      // Distance-2 suggestions scan the list: only for the small built-in lists.
      const listed = words.length <= 5000 ? words : [];
      entry = {
        speller,
        dict: {
          lang,
          wordChars: speller.wordChars,
          check: (w) => speller.check(w),
          suggest: (w, max) => suggestWords(speller, listed, w, max),
          forcedCase: (w) => speller.forcedCase(w),
        },
      };
    }
    dictionaryCache.set(lang, entry);
    return entry.dict;
  };

  /** The spelling engine of a check (CONTRACTS 3.6): installed dictionaries only; `null` when spelling is off. */
  const spellingEngine = (): SpellingEngine | null => {
    const settings = host.spellcheck();
    if (!settings.enabled) return null;
    return {
      defaultLanguages: settings.languages,
      forLanguage(lang) {
        const info = dictionaryFor(lang);
        return info && installed.get().has(info.lang) ? dictionaryOf(info.lang) : null;
      },
      // the languages a paragraph may be in (F33): the same lookup, nothing is reported here
      installed(lang) {
        return this.forLanguage(lang);
      },
    };
  };

  const refreshDictionaries = () => {
    const old = new Map(dictionaries.get().map((d) => [d.lang, d]));
    const next = DICTIONARY_CATALOGUE.map((d) => {
      const prev = old.get(d.lang);
      const isInstalled = installed.get().has(d.lang);
      if (prev && prev.installed === isInstalled) return prev;
      const view: DictionaryView = {
        lang: d.lang,
        name: d.name,
        installed: isInstalled,
        bundled: d.bundled === true,
        bytes: d.aff.bytes + d.dic.bytes,
        license: d.license,
      };
      return view;
    });
    if (!sameList(next, dictionaries.get())) dictionaries.set(Object.freeze(next));
  };
  refreshDictionaries();

  const setPersonal = (words: readonly string[]): string[] => {
    const next = [...new Set(words.map((w) => w.trim()).filter((w) => w !== '' && !/\s/.test(w)))].sort(compareWords);
    const prev = personal.get();
    const added = next.filter((w) => !prev.includes(w));
    const removed = prev.filter((w) => !next.includes(w));
    for (const { speller } of dictionaryCache.values()) {
      for (const w of removed) speller?.remove(w);
      for (const w of added) speller?.add(w);
    }
    personal.set(Object.freeze(next));
    return added;
  };

  // --- the context of checkPage ----------------------------------------------------------------------------------------
  const headingCache = new Map<string, { readonly text: string; readonly slugs: readonly string[] }>();
  const headings = (page: string): readonly string[] | undefined => {
    const text = host.pageText(page);
    if (text === undefined) return undefined;
    const c = headingCache.get(page);
    if (c && c.text === text) return c.slugs;
    const slugs = buildSourceMap(parse(text)).headings.map((h) => h.slug);
    headingCache.set(page, { text, slugs });
    return slugs;
  };

  /** How many other pages link to each page (all-pages runs: orphan detection). */
  const inboundCounts = (pages: readonly string[], files: readonly string[]): ((page: string) => number) => {
    const fileSet = new Set(files);
    const dirs = new Set<string>();
    for (const f of files) for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
    const exists = (p: string) => (fileSet.has(p) ? true : dirs.has(p) ? ('dir' as const) : false);
    const sources = new Map<string, Set<string>>();
    const add = (target: string, from: string) => {
      if (target === from) return;
      let s = sources.get(target);
      if (!s) sources.set(target, (s = new Set()));
      s.add(from);
    };
    for (const from of pages) {
      const text = host.pageText(from);
      if (text === undefined) continue;
      const map = buildSourceMap(parse(text));
      const hrefs = [
        ...map.links.filter((l) => l.dest !== null && (l.kind === 'inline' || l.kind === 'html')).map((l) => hrefOfRaw(l.dest!, l.kind === 'html')),
        ...map.definitions.map((d) => hrefOfRaw(d.dest, false)),
      ];
      for (const raw of hrefs) {
        const href = raw.trim();
        if (href === '' || href.startsWith('#') || isExternalHref(href)) continue;
        const t = resolveHref(from, href, exists);
        if (t.kind === 'page' && t.exists) add(t.path, from);
        else if (t.kind === 'folder' && t.exists)
          for (const name of ['README.md', 'index.md']) if (fileSet.has(`${t.path}/${name}`)) add(`${t.path}/${name}`, from);
      }
    }
    return (page) => sources.get(page)?.size ?? 0;
  };

  /** Answers of the opt-in external link check (FR-CHECK-11): the fixture's, else `ok`. */
  const externalResults = (pages: readonly string[], config: ChecksConfig): ReadonlyMap<string, ExternalLinkResult> => {
    const out = new Map<string, ExternalLinkResult>();
    const checkedAt = host.now().toISOString();
    for (const path of pages) {
      const text = host.pageText(path);
      if (text === undefined) continue;
      for (const url of externalUrlsOf({ path, text }, config)) {
        const f = MOCK_EXTERNAL_LINKS[url];
        out.set(
          url,
          f ? { url, status: f.status, code: f.code, ...(f.location ? { location: f.location } : {}), checkedAt } : { url, status: 'ok', code: 200, checkedAt },
        );
      }
    }
    return out;
  };

  const contextFor = (pages: readonly string[], allPages: boolean, o: { readonly grammar?: boolean } = {}): CheckContext => {
    const config = parseChecksConfig(host.readRepoFile(CHECKS_CONFIG_PATH)).config;
    const files = host.files();
    const pagePaths = host.pagePaths();
    const isPage = new Set(pagePaths);
    const ignored = ignoredPredicate(ignoredOnce());
    const external = externalLinks.get() ? externalResults(pages, config) : undefined;
    return {
      config,
      files,
      isPage: (p) => isPage.has(p),
      headings,
      spelling: spellingEngine(),
      ...(o.grammar !== false && host.grammar?.() ? { grammar: mockGrammarResults(host.spellcheck().languages) } : {}),
      projectWords: parseWordList(host.readRepoFile(PROJECT_DICTIONARY_PATH)),
      ignored,
      pageTitle: (p) => {
        const text = host.pageText(p);
        return text === undefined ? undefined : mockTitle(p, text);
      },
      ...(external ? { external } : {}),
      ...(allPages ? { inbound: inboundCounts(pagePaths, files) } : {}),
    };
  };

  /** The pages' `conflict-marker-size` from the repository's `.gitattributes` (the real worker asks the host, FR-GIT-07). */
  const markerSizes = (pages: readonly string[]) => conflictMarkerSizesFromAttributes(pages, host.readRepoFile);
  /** `checkPage`'s input for a page, with its marker length when `.gitattributes` sets one. */
  const pageInput = (path: string, text: string, sizes: ReadonlyMap<string, number> = markerSizes([path])) => {
    const markerSize = sizes.get(path);
    return { path, text, ...(markerSize !== undefined ? { markerSize } : {}) };
  };

  /** Records `path` as checked in `text`: `problems` replace its old ones. */
  const install = (path: string, text: string, problems: readonly Problem[], allPages: boolean, filesKey = currentFilesKey) => {
    setPage(path, toViews(problems, mockTitle(path, text), byPage.get(path) ?? NO_PROBLEMS));
    tracked.set(path, { text, base: text, filesKey, gone: false, allPages });
  };

  /**
   * Checks one listed page again, now and in-thread (ignore rules, installed dictionaries). With `only`, just those
   * problems are replaced (spelling after a word was added); the others keep their anchors.
   */
  const recheck = (path: string, only?: (p: Problem) => boolean) => {
    const text = host.pageText(path);
    if (text === undefined) return;
    refreshFilesKey();
    const allPages = tracked.get(path)?.allPages ?? false;
    const problems = checkPage(pageInput(path, text), contextFor([path], allPages));
    if (!only) return install(path, text, problems, allPages);
    syncPage(path);
    const old = byPage.get(path) ?? NO_PROBLEMS;
    setPage(path, [...old.filter((v) => !only(v)), ...toViews(problems.filter(only), mockTitle(path, text), old)]);
  };

  // --- runs ----------------------------------------------------------------------------------------------------------
  const scopePages = (scope: CheckScope): string[] => {
    const pages = [...host.pagePaths()].sort();
    switch (scope.kind) {
      case 'page':
        if (!pages.includes(scope.path)) throw new GitEditError('NOT_FOUND', `There is no page at ${scope.path}.`, { details: { path: scope.path } });
        return [scope.path];
      case 'all':
        return pages;
      case 'branch': {
        const changed = new Set(host.branchPages());
        return pages.filter((p) => changed.has(p));
      }
    }
  };

  const runTitle = (scope: CheckScope) => {
    if (scope.kind === 'all') return 'Checking all pages';
    if (scope.kind === 'branch') return 'Checking pages changed on this branch';
    const text = host.pageText(scope.path);
    return `Checking ${text === undefined ? scope.path : mockTitle(scope.path, text)}`;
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

  const run = (scope: CheckScope): Task<void> => {
    const title = runTitle(scope);
    let pages: string[];
    try {
      requireRepo();
      pages = scopePages(scope);
    } catch (err) {
      return host.track(
        runTask(title, async () => {
          throw err;
        }),
      );
    }
    // The last request wins: a run going on is cancelled; this one goes back to where that one started.
    const previous = active;
    const me: ActiveRun = { prev: previous ? previous.prev : { status, lastRun }, task: null, fixed: new Set(), settingsChanged: false };
    active = me;
    previous?.task?.cancel();
    const startedAt = host.now().toISOString();
    status = 'running';
    progress = { done: 0, total: pages.length };
    lastRun = { scope, startedAt, finishedAt: null, pageCount: pages.length };
    publish();
    const delay = host.latencyMs > 0 ? Math.max(5, Math.round(host.latencyMs / 3)) : 0;
    const allPages = scope.kind === 'all';
    const task = runTask(
      title,
      async (ctx) => {
        await host.call('checks.run', () => undefined);
        if (active !== me) throw cancelled();
        const runFilesKey = refreshFilesKey();
        const context = contextFor(pages, allPages);
        const sizes = markerSizes(pages);
        const results: { readonly path: string; readonly text: string; readonly problems: readonly Problem[] }[] = [];
        for (let i = 0; i < pages.length; i++) {
          // One page per macrotask: progress paints and typing goes on.
          await sleep(delay, ctx.signal);
          if (active !== me) throw cancelled();
          const path = pages[i]!;
          const text = host.pageText(path);
          if (text !== undefined) results.push({ path, text, problems: checkPage(pageInput(path, text, sizes), context, ctx.signal) });
          progress = { done: i + 1, total: pages.length };
          ctx.report({
            phase: 'check',
            message: `Checked ${i + 1} of ${plural(pages.length, 'page')}`,
            completed: i + 1,
            total: pages.length,
            fraction: (i + 1) / pages.length,
          });
          publish();
        }
        if (active !== me) throw cancelled();
        active = null;
        // What the user did meanwhile wins: ignored problems stay out, pages fixed keep their (newer) list.
        const ignored = ignoredPredicate(ignoredOnce());
        for (const r of results) {
          if (me.fixed.has(r.path) && tracked.has(r.path)) continue;
          install(
            r.path,
            r.text,
            r.problems.filter((p) => !ignored(p)),
            allPages,
            runFilesKey,
          );
        }
        lastChecked = new Set(results.map((r) => r.path));
        // Pages the run covered but could not check (gone) have no problems any more; all pages covers every listed one.
        for (const path of allPages ? [...tracked.keys(), ...byPage.keys()] : pages) {
          if (lastChecked.has(path)) continue;
          tracked.delete(path);
          setPage(path, NO_PROBLEMS);
        }
        // Pages or files that changed while the run went on: anchored to the new text, and stale.
        refreshFilesKey();
        for (const r of results) syncPage(r.path);
        // Pages fixed, or settings changed (rules, words, dictionaries), while the run went on: checked again now.
        for (const r of results) if (me.settingsChanged || me.fixed.has(r.path)) recheck(r.path);
        status = 'done';
        progress = null;
        lastRun = { scope, startedAt, finishedAt: host.now().toISOString(), pageCount: pages.length };
        publish();
      },
      { cancellable: true },
    );
    me.task = task;
    task.result.catch(() => restore(me));
    return host.track(task);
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
    byPage.clear();
    tracked.clear();
    lastChecked = new Set();
    listDirty = true;
    // Checks while typing that were due land no more: the next change checks the page again.
    for (const [path, due] of liveDue) liveChecked.set(path, due.text);
    stopLive();
    status = 'cleared';
    progress = null;
    // While running, `lastRun` is the cancelled run: keep the last finished one.
    if (running) lastRun = running.prev.lastRun;
    publish();
  };

  const seedNow = () => {
    seedPending = false;
    const pages = scopePages({ kind: 'all' });
    refreshFilesKey();
    const context = contextFor(pages, true);
    const sizes = markerSizes(pages);
    for (const path of pages) {
      const text = host.pageText(path);
      if (text !== undefined) install(path, text, checkPage(pageInput(path, text, sizes), context), true);
    }
    lastChecked = new Set(pages);
    const finished = new Date(host.now().getTime() - 2 * 60_000);
    status = 'done';
    progress = null;
    lastRun = {
      scope: { kind: 'all' },
      startedAt: new Date(finished.getTime() - 1_000).toISOString(),
      finishedAt: finished.toISOString(),
      pageCount: pages.length,
    };
    publish();
  };

  const repositoryChanged = () => {
    const id = host.repoId();
    if (id === repo) return;
    const running = active;
    active = null;
    running?.task?.cancel();
    repo = id;
    stopLive();
    liveChecked.clear();
    liveOn = false;
    byPage.clear();
    tracked.clear();
    lastChecked = new Set();
    headingCache.clear();
    listDirty = true;
    status = 'none';
    progress = null;
    lastRun = null;
    currentFilesKey = '';
    externalLinks.set(id !== null && (externalByRepo.get(id) ?? false));
    filesFrom = undefined;
    refreshFiles();
    publish();
    if (id !== null && seedPending) seedNow();
  };

  // --- fixes ---------------------------------------------------------------------------------------------------------
  const find = (id: string): ProblemView => {
    for (const list of byPage.values()) {
      const p = list.find((v) => v.id === id);
      if (p) return p;
    }
    throw new GitEditError('NOT_FOUND', 'This problem is no longer in the list. Run checks again.', { details: { problemId: id } });
  };

  /**
   * Applies planned fix edits: the fixed problems leave the list, the others are re-anchored, and the pages stay
   * fresh (a fix applied here is not an outside change). Then the host applies the edits.
   */
  const applyChanges = (changes: readonly Change[], message: string) => {
    for (const c of changes) {
      active?.fixed.add(c.path);
      const next = applyEdits(c.text, c.edits);
      const fixed = new Set(c.fixed);
      // Kept for an undo of the fix (B8), moved through the fix by `reanchorPage` below.
      const t0 = tracked.get(c.path);
      const done = (byPage.get(c.path) ?? NO_PROBLEMS).filter((v) => fixed.has(v.id) && v.status === 'open' && !isPageLevel(v));
      if (t0 && done.length) t0.fixed = [...(t0.fixed ?? []), ...done.map((v) => ({ cur: v, lost: false }))].slice(-MAX_KEPT_FIXES);
      for (const v of done) t0?.revived?.delete(v.id);
      setPage(
        c.path,
        (byPage.get(c.path) ?? NO_PROBLEMS).filter((v) => !fixed.has(v.id)),
      );
      reanchorPage(c.path, c.edits, next);
      const t = tracked.get(c.path);
      if (t) {
        if (t.text === t.base) t.base = next;
        t.text = next;
      }
    }
    publish();
    host.applyFixEdits(
      changes.map((c) => ({ path: c.path, edits: c.edits })),
      message,
    );
  };

  const fixedMessage = (fixed: number, changes: readonly Change[]) =>
    `Fixed ${plural(fixed, 'problem')} in ${changes.length === 1 ? mockTitle(changes[0]!.path, changes[0]!.text) : plural(changes.length, 'page')}`;

  /** Plans and applies the safe fixes of `ids` (Autofix, Change all on this page). */
  const autofixIds = (ids: readonly string[]) => {
    requireRepo();
    sync();
    const wanted = new Set(ids);
    let fixed = 0;
    let skipped = 0;
    const changes: Change[] = [];
    for (const [path, list] of byPage) {
      const mine = list.filter((v) => wanted.has(v.id) && v.fixes.some((f) => f.autofix));
      if (mine.length === 0) continue;
      const open = mine.filter((v) => v.status === 'open');
      skipped += mine.length - open.length;
      const text = host.pageText(path);
      if (text === undefined) {
        skipped += open.length;
        continue;
      }
      const plan = planAutofix(text, open);
      fixed += plan.fixed.length;
      skipped += plan.skipped.length;
      if (plan.fixed.length > 0) changes.push({ path, text, edits: plan.edits, fixed: plan.fixed });
    }
    if (changes.length > 0) applyChanges(changes, fixedMessage(fixed, changes));
    return { fixed, skipped };
  };

  /** Re-checks spelling on the pages listing one of `words` as misspelled (any letter case). */
  /** Forgets kept fixed problems (B8) that an undo must not bring back any more (a word added, a rule turned off). */
  const forgetFixed = (drop: (p: ProblemView) => boolean) => {
    for (const t of tracked.values()) if (t.fixed?.length) t.fixed = t.fixed.filter((k) => !drop(k.cur));
  };

  const recheckWords = (words: readonly string[]) => {
    const lower = new Set(words.map((w) => w.toLowerCase()));
    const isSpelling = (p: Problem) => p.rule === 'spelling/misspelled';
    // A fixed misspelling of a word that is correct now does not come back with an undo.
    forgetFixed((p) => isSpelling(p) && p.data?.word !== undefined && lower.has(p.data.word.toLowerCase()));
    // A snapshot of the pages: re-checking replaces their lists.
    for (const [path, list] of Array.from(byPage)) {
      if (list.some((v) => isSpelling(v) && v.data?.word !== undefined && lower.has(v.data.word.toLowerCase()))) recheck(path, isSpelling);
    }
  };

  // --- service -------------------------------------------------------------------------------------------------------
  const service: ChecksService = {
    state,
    run,
    rerun: () => run(rerunScopeNow()),
    cancel,
    clear,
    applyFix: (problemId, fixIndex) =>
      host.call('checks.applyFix', () => {
        requireRepo();
        sync([find(problemId).page]);
        const p = find(problemId);
        const fix = Number.isInteger(fixIndex) ? p.fixes[fixIndex] : undefined;
        if (!fix) throw new GitEditError('INVALID_ARGUMENT', `This problem has no fix ${fixIndex}.`, { details: { problemId, fixIndex } });
        const text = host.pageText(p.page);
        const edits = p.status === 'open' && text !== undefined ? planFix(text, p, fixIndex) : null;
        if (!edits || text === undefined)
          throw new GitEditError('CONFLICT', 'The text changed since the check, so this fix no longer applies. Run checks again.', {
            details: { problemId, page: p.page },
          });
        const change: Change = { path: p.page, text, edits, fixed: [p.id] };
        applyChanges([change], fixedMessage(1, [change]));
      }),
    autofix: (problemIds) => host.call('checks.autofix', () => autofixIds(problemIds)),
    applyAllOnPage: (problemId) =>
      host.call('checks.applyAllOnPage', () => {
        requireRepo();
        const p = find(problemId);
        return autofixIds((byPage.get(p.page) ?? NO_PROBLEMS).filter((v) => v.rule === p.rule && v.message === p.message).map((v) => v.id));
      }),
    ignore: (problemId, how: IgnoreScope) =>
      host.call('checks.ignore', () => {
        requireRepo();
        const p = find(problemId);
        if (how === 'once') {
          if (!p.actions.includes('ignore-once')) throw new GitEditError('INVALID_ARGUMENT', 'This problem cannot be ignored once.');
          const key = ignoredKeyOf(p);
          const keys = ignoredOnce();
          // The same key once (as the real service keeps it).
          const same = keys.findIndex(
            (k) =>
              k.page === key.page && k.rule === key.rule && k.exactHash === key.exactHash && k.prefixHash === key.prefixHash && k.suffixHash === key.suffixHash,
          );
          if (same >= 0) keys.splice(same, 1);
          keys.push(key);
          setPage(
            p.page,
            (byPage.get(p.page) ?? NO_PROBLEMS).filter((v) => v.id !== p.id),
          );
          return publish();
        }
        const before = host.readRepoFile(CHECKS_CONFIG_PATH);
        const next = how === 'rule-page' ? addRuleOverride(before, p.page, p.rule) : disableRule(before, p.rule);
        if (next !== before) writeChecksFile(CHECKS_CONFIG_PATH, next);
        if (active) active.settingsChanged = true;
        if (how === 'rule-page') recheck(p.page);
        else {
          const config = parseChecksConfig(next).config;
          forgetFixed((v) => v.rule === p.rule);
          for (const [path, list] of Array.from(byPage)) {
            if (!list.some((v) => v.rule === p.rule)) continue;
            const text = host.pageText(path);
            const frontMatter = text === undefined ? undefined : (parse(text).frontMatter?.data ?? undefined);
            if (effectiveSeverity(config, p.rule, path, frontMatter) === 'off')
              setPage(
                path,
                list.filter((v) => v.rule !== p.rule),
              );
          }
        }
        publish();
      }),
    addWord: (problemId, where) =>
      host.call('checks.addWord', () => {
        requireRepo();
        const p = find(problemId);
        const word = p.data?.word;
        if (p.rule !== 'spelling/misspelled' || !word)
          throw new GitEditError('INVALID_ARGUMENT', 'Only spelling problems have a word to add.', { details: { problemId } });
        if (where === 'project') {
          const before = host.readRepoFile(PROJECT_DICTIONARY_PATH);
          const next = addToWordList(before, word);
          if (next !== before) writeChecksFile(PROJECT_DICTIONARY_PATH, next);
        } else setPersonal([...personal.get(), word]);
        if (active) active.settingsChanged = true;
        recheckWords([word]);
        publish();
      }),
    suggestions: (problemId) =>
      host.call('checks.suggestions', () => {
        requireRepo();
        sync([find(problemId).page]);
        const p = find(problemId);
        const word = p.data?.word;
        if (p.rule !== 'spelling/misspelled' || !word || p.status !== 'open') return p.fixes;
        const engine = spellingEngine();
        const dicts = engine
          ? (p.data?.lang ?? '')
              .split(',')
              .filter(Boolean)
              .map((l) => engine.forLanguage(l))
              .filter((d): d is SpellingDictionary => d !== null)
          : [];
        const fixes: Fix[] = [...p.fixes];
        // Only a word written as one piece of text can be replaced (not `**Haus**tür`).
        if (p.quote.exact === word) {
          for (const d of dicts) {
            for (const s of d.suggest(word, 10)) {
              if (fixes.length >= 10) break;
              if (s !== word && !fixes.some((f) => f.label === s)) fixes.push({ label: s, edits: [{ from: p.from, to: p.to, insert: s }], autofix: false });
            }
          }
        }
        if (fixes.length !== p.fixes.length) {
          setPage(
            p.page,
            (byPage.get(p.page) ?? NO_PROBLEMS).map((v) => (v.id === p.id ? { ...v, fixes } : v)),
          );
          publish();
        }
        return fixes;
      }),
    dictionaries,
    installDictionary: (lang) => {
      const info = dictionaryFor(lang);
      return host.track(
        runTask(
          `Downloading the ${info?.name ?? lang} dictionary`,
          async (ctx) => {
            if (!info) throw new GitEditError('NOT_FOUND', `There is no dictionary for “${lang}”.`, { details: { lang } });
            if (installed.get().has(info.lang)) return;
            const total = info.aff.bytes + info.dic.bytes;
            const steps = 5;
            for (let i = 1; i <= steps; i++) {
              await sleep(host.latencyMs * 2, ctx.signal);
              ctx.report({ phase: 'download', message: `Downloading ${info.name}`, completed: Math.round((total * i) / steps), total, fraction: i / steps });
            }
            await host.call('checks.installDictionary', () => undefined);
            if (ctx.signal.aborted) throw cancelled();
            installed.set(new Set([...installed.get(), info.lang]));
            if (active) active.settingsChanged = true;
            refreshDictionaries();
            // The listed pages that had this language missing are checked again: spelling now runs on them.
            for (const [path, list] of Array.from(byPage)) {
              if (list.some((v) => v.rule === 'spelling/dictionary-missing' && dictionaryFor(v.data?.lang ?? '')?.lang === info.lang)) recheck(path);
            }
            publish();
          },
          { cancellable: true },
        ),
      );
    },
    removeDictionary: (lang) =>
      host.call('checks.removeDictionary', () => {
        const info = dictionaryFor(lang);
        if (!info) throw new GitEditError('NOT_FOUND', `There is no dictionary for “${lang}”.`, { details: { lang } });
        if (info.bundled) throw new GitEditError('INVALID_ARGUMENT', `${info.name} is built in and cannot be removed.`, { details: { lang: info.lang } });
        if (!installed.get().has(info.lang)) return;
        const next = new Set(installed.get());
        next.delete(info.lang);
        installed.set(next);
        dictionaryCache.delete(info.lang);
        refreshDictionaries();
      }),
    personalWords: personal,
    setPersonalWords: (words) =>
      host.call('checks.setPersonalWords', () => {
        const added = setPersonal(words);
        if (active && added.length > 0) active.settingsChanged = true;
        if (repo !== null && added.length > 0) {
          recheckWords(added);
          publish();
        }
      }),
    externalLinks,
    setExternalLinks: (on) =>
      host.call('checks.setExternalLinks', () => {
        requireRepo();
        externalByRepo.set(repo!, on);
        externalLinks.set(on);
      }),
    checkCommit: (request, signal) =>
      host.call('checks.checkCommit', () => {
        requireRepo();
        throwIfAborted(signal);
        const known = new Set(host.pagePaths());
        // The mock has no index of its own: the staged version is the working tree's.
        const paths = [...new Set(request.paths)].filter((p) => known.has(p) && host.pageText(p) !== undefined).sort();
        if (paths.length === 0) return NO_COMMIT_CHECKS;
        refreshFilesKey();
        // Like the worker's, the summary before a commit leaves grammar out.
        const { external: _external, ...context } = contextFor(paths, false, { grammar: false });
        const sizes = markerSizes(paths);
        const problems: Problem[] = [];
        for (const path of paths) problems.push(...checkPage(pageInput(path, host.pageText(path)!, sizes), context, signal));
        return commitChecksView(paths.length, problems, context.config.commit.block);
      }),
    setCommitBlock: (on) =>
      host.call('checks.setCommitBlock', () => {
        requireRepo();
        const before = host.readRepoFile(CHECKS_CONFIG_PATH);
        const next = setCommitBlock(before, withSafetyBlock(parseChecksConfig(before).config.commit.block, on));
        if (next !== null && next !== before) writeChecksFile(CHECKS_CONFIG_PATH, next);
      }),
    files: checksFiles,
    openFile: (kind) =>
      host.call('checks.openFile', () => {
        requireRepo();
        if (kind !== 'config' && kind !== 'dictionary')
          throw new GitEditError('INVALID_ARGUMENT', `There is no checks file “${String(kind)}”.`, { details: { kind } });
        const path = CHECKS_FILE_PATHS[kind];
        const created = host.readRepoFile(path) === null;
        if (created) writeChecksFile(path, CHECKS_FILE_STARTERS[kind]);
        host.openFile(path);
        return { created };
      }),
    forPage(path) {
      let store = pageStores.get(path);
      if (!store) pageStores.set(path, (store = new ValueStore<readonly ProblemView[]>(byPage.get(path) ?? NO_PROBLEMS, sameList)));
      return store as Observable<readonly ProblemView[]>;
    },
  };

  const checkText = (path: string, text: string): readonly Problem[] => {
    refreshFilesKey();
    const { external: _external, ...ctx } = contextFor([path], false);
    return checkPage(pageInput(path, text), ctx);
  };

  return {
    checkText,
    service,
    sync,
    repositoryChanged,
    seed() {
      if (repo !== null) seedNow();
      else seedPending = true;
    },
  };
}
