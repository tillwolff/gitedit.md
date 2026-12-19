import { GitEditError, isGitEditError, throwIfAborted, type RelPath, type RepoId } from '@gitedit/platform';
import { createPingHandler, createRpc, createSwitchableRpc, fromMessagePort, type DomPortLike, type PingResult, type SwitchableRpc } from '@gitedit/rpc';
import { tryDecode } from '@gitedit/text';
import { buildSourceMap, parse, type ParsedDocument, type SourceMap } from '@gitedit/markdown';
import { createFileFilter, hrefOfRaw, isExternalHref, isMarkdownPath, resolveHref, type ExistsAnswer, type ResolvedConfig } from '@gitedit/workspace';
import {
  CHECKS_CONFIG_PATH,
  MAX_CHECKS_FILE_BYTES,
  PROJECT_DICTIONARY_PATH,
  alternatePageLanguages,
  checkPage,
  createSpellingEngine,
  effectiveSeverity,
  externalUrlsOf,
  grammarInputsOf,
  grammarKey,
  grammarResults,
  isIgnoredPage,
  parseChecksConfig,
  parseWordList,
  resolvePageLanguages,
  type CheckContext,
  type ChecksConfig,
  type ConfigDiagnostic,
  type ExternalLinkResult,
  type GrammarChecker,
  type GrammarLint,
  type GrammarResults,
  type Problem,
  type SpellingEngine,
} from '@gitedit/checks';
import { createSpeller, decodeDictionary, dictionaryFor, normalizeLang, type Speller } from '@gitedit/spell';
import type { Nodes } from 'mdast';
import type { ChecksRepository, ChecksRunRequest, ChecksRunResult, ChecksWorkerApi, ChecksWorkerEvents, CheckScopeResolved } from './api';
import type { AppHostApi, AppHostClient, AppHostEvents } from './host';
import { ignoredPredicate } from './checksIgnore';
import { LIVE_RULE_SET } from '../services/checksLive';

/**
 * The checks worker (IMPLEMENTATION 2.3, D-33; FR-CHECK-01..20): runs `@gitedit/checks` over pages read through the
 * worker's own host port and wires the `@gitedit/spell` engine into it as the {@link SpellingEngine}. Kept free of
 * worker globals so tests run it in-process (`test/real/checks-worker.test.ts`).
 *
 * A run (`run`):
 * 1. reads `.gitedit/checks.json` and `.gitedit/dictionary.txt` fresh, refreshes the installed dictionaries and hands
 *    the personal and project words to the spelling engine (`createSpellingEngine` of `@gitedit/checks`, the one
 *    engine of the app: it adds them to every loaded speller and caches verdicts and suggestions per word);
 * 2. reads the pages in chunks (open editor buffers win), parses each page once and passes the parse to the rules;
 *    before a page is checked, its languages' dictionaries are loaded (English (US) from the shell's bundle, others
 *    through `dictionaryRead`) and the heading slugs of the pages it links to with an anchor are read lazily (also
 *    pages outside the run);
 * 3. with the opt-in network check, collects the http(s) links, lets the host check them, then checks the pages that
 *    have such links;
 * 4. "All pages": counts the pages linking to each page (every Markdown file of the repository counts as a source)
 *    and re-checks pages nobody links to with the orphan rule on.
 * Progress goes out as `checks-progress` at most every 100 ms; the worker yields between pages, so cancelling and
 * other calls stay responsive. A page that fails is logged and skipped (`failed`).
 */
export interface ChecksWorkerOptions {
  /** Pushes an event to the renderer (the worker's RPC `emit`). */
  readonly emit: <K extends keyof ChecksWorkerEvents & string>(event: K, payload: ChecksWorkerEvents[K]) => void;
  /** Use this host connection instead of one from `attachHost` (tests). */
  readonly host?: AppHostClient;
  /**
   * The files of a dictionary built into the shell (desktop: English (US) as static assets), `null` when this shell
   * has none for `lang`. Called with catalogue tags of `bundled` entries only; without it (or on `null`) the host's
   * `dictionaryRead` is asked. See {@link bundledDictionaryLoader}.
   */
  readonly loadBundledDictionary?: (lang: string) => Promise<DictionaryBytes | null>;
  /**
   * Loads the grammar checker (FR-CHECK-22, D-56; desktop: Harper from `@gitedit/checks/harper` with the shell's copy
   * of its binary). Called once, on the first page with grammar to check while "Check grammar" is on; without it
   * grammar is never checked.
   */
  readonly loadGrammar?: () => Promise<GrammarChecker>;
  readonly onError?: (err: unknown) => void;
  /** Monotonic clock in ms (duration, progress throttling). Default `performance.now()`. */
  readonly now?: () => number;
  /** Minimum time between two `checks-progress` events. Default 100 ms. */
  readonly progressIntervalMs?: number;
}

export interface DictionaryBytes {
  readonly aff: Uint8Array;
  readonly dic: Uint8Array;
}

/** Pages read per host call. */
const READ_CHUNK = 64;
/** Pages longer than this (UTF-16 units) are skipped: checking them would block the worker for seconds. */
export const MAX_CHECKED_PAGE_CHARS = 4 * 1024 * 1024;
/** Markdown files outside the run that are read to count links for orphan detection ("All pages"). */
const MAX_EXTRA_LINK_SOURCES = 5000;
/** Time budget of the n-gram phase of "More suggestions…". */
const FULL_SUGGEST_BUDGET_MS = 250;
const MAX_SUGGESTIONS = 50;

interface RepoState {
  readonly repoId: RepoId;
  readonly isPage: (p: RelPath) => boolean;
}

interface FileState {
  readonly version: number;
  readonly paths: readonly RelPath[];
  readonly all: ReadonlySet<RelPath>;
  readonly dirs: ReadonlySet<RelPath>;
  readonly lower: ReadonlyMap<string, { readonly path: RelPath; readonly dir: boolean }>;
}

interface RepoSettings {
  readonly config: ChecksConfig;
  /** Of `.gitedit/checks.json` only. */
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly projectWords: ReadonlyMap<string, readonly string[]>;
  /** Checks files that are not text (ignored): `ChecksRunResult.unreadableFiles`. */
  readonly unreadable: readonly RelPath[];
  /** Checks files over {@link MAX_CHECKS_FILE_BYTES} (ignored): `ChecksRunResult.tooLargeFiles`. */
  readonly tooLarge: readonly RelPath[];
}

const sameBytes = (a: Uint8Array | null, b: Uint8Array | null): boolean => {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** Text of a page for a run: `false` = missing, `{ unreadable }` = not text or too large. */
type PageText = string | false | { readonly unreadable: string };

interface TextSource {
  prefetch(paths: Iterable<RelPath>): Promise<RelPath[]>;
  get(p: RelPath): Promise<PageText>;
  release(paths: readonly RelPath[]): void;
}

const EMPTY_FILES: FileState = { version: -1, paths: [], all: new Set(), dirs: new Set(['']), lower: new Map() };

export function createChecksWorkerApi(o: ChecksWorkerOptions): ChecksWorkerApi & { dispose(): void } {
  const onError = o.onError ?? ((err: unknown) => console.error('[gitedit] checks worker', err));
  const clock = o.now ?? (() => performance.now());
  const progressEvery = o.progressIntervalMs ?? 100;
  const yieldNow = createYielder();
  let host: AppHostClient | null = o.host ?? null;
  /** The host connection over every port `attachHost` hands in (B3: a new port after the host process restarted). */
  let hostConn: SwitchableRpc<AppHostApi, AppHostEvents> | null = null;
  let repo: RepoState | null = null;
  let files: FileState = EMPTY_FILES;
  let languages: { readonly defaults: readonly string[]; readonly personal: readonly string[]; readonly enabled: boolean; readonly grammar: boolean } = {
    defaults: ['en-US'],
    personal: [],
    enabled: true,
    grammar: false,
  };
  /** The grammar checker, loaded on first use and kept (building it takes about a second); `null` again after a failure. */
  let grammarChecker: Promise<GrammarChecker> | null = null;
  /** Loaded spellers by catalogue tag (installed dictionaries, read once); the engine asks this map synchronously. */
  const spellers = new Map<string, Speller>();
  const loading = new Map<string, Promise<Speller | null>>();
  /** The spelling engine (FR-CHECK-12..15): languages, project and personal words, cached verdicts and suggestions. */
  const engine = createSpellingEngine({ load: (lang) => spellers.get(lang) ?? null, defaultLanguages: languages.defaults });
  /** Data of the last run kept for `checkText`: external link results and (after "All pages") inbound link counts. */
  let lastExternal: ReadonlyMap<string, ExternalLinkResult> | null = null;
  let lastInbound: ReadonlyMap<RelPath, number> | null = null;
  let taskCounter = 0;

  const requireHost = (): AppHostClient => {
    if (!host) throw new GitEditError('NO_REPOSITORY', 'The checks worker has no host connection yet.');
    return host;
  };
  const requireRepo = (): RepoState => {
    if (!repo) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
    return repo;
  };
  /** Without the repository's file list every internal link would look broken: refuse rather than report that. */
  const requireFiles = (): FileState => {
    if (files.version < 0) throw new GitEditError('INVALID_ARGUMENT', 'The checks worker has no file list yet (call setFiles first).');
    return files;
  };

  // --- reading -----------------------------------------------------------------------------------------------------
  const decodePage = (bytes: Uint8Array): PageText => {
    const text = tryDecode(bytes)?.text;
    if (text === undefined) return { unreadable: 'The page is not valid text, so it was not checked.' };
    if (text.length > MAX_CHECKED_PAGE_CHARS) return { unreadable: 'The page is too large to check.' };
    return text;
  };

  /** Page texts of one run: buffers first, then a prefetch window filled in chunks, then single reads. */
  const textSource = (r: RepoState, buffers: ReadonlyMap<RelPath, string>, signal: AbortSignal | undefined): TextSource => {
    const window = new Map<RelPath, PageText>();
    const readChunkSingly = async (paths: readonly RelPath[]) => {
      for (const p of paths) await readChunk([p]);
    };
    const readChunk = async (paths: readonly RelPath[]): Promise<void> => {
      for (let i = 0; i < paths.length; i += READ_CHUNK) {
        const chunk = paths.slice(i, i + READ_CHUNK);
        throwIfAborted(signal);
        let got: Map<RelPath, Uint8Array>;
        try {
          got = new Map(await requireHost().remote.fsReadMany(r.repoId, chunk, signal ? { signal } : {}));
        } catch (err) {
          if (isCancel(err, signal)) throw err;
          if (chunk.length > 1) {
            // One bad page must not take its neighbours with it: read them one by one.
            await readChunkSingly(chunk);
            continue;
          }
          onError(err);
          window.set(chunk[0]!, { unreadable: messageOf(err) });
          continue;
        }
        for (const p of chunk) {
          const b = got.get(p);
          window.set(p, b ? decodePage(b) : false);
        }
      }
    };
    return {
      /** Reads the pages not read yet; resolves with the ones it read (to `release` them again). */
      async prefetch(paths: Iterable<RelPath>): Promise<RelPath[]> {
        const need = [...new Set(paths)].filter((p) => !buffers.has(p) && !window.has(p));
        await readChunk(need);
        return need;
      },
      async get(p: RelPath): Promise<PageText> {
        const b = buffers.get(p);
        if (b !== undefined) return b.length > MAX_CHECKED_PAGE_CHARS ? { unreadable: 'The page is too large to check.' } : b;
        if (!window.has(p)) await readChunk([p]);
        return window.get(p) ?? false;
      },
      release(paths: readonly RelPath[]) {
        for (const p of paths) window.delete(p);
      },
    };
  };

  /**
   * The length of the conflict markers git writes into each of `paths`, for the pages with a `conflict-marker-size`
   * attribute (FR-GIT-07, FR-CHECK-18): one host call (`git check-attr`, cached by the host) per run. Without an
   * answer (no attribute, a host without git) the checks infer the length from the page.
   */
  const markerSizes = async (r: RepoState, paths: readonly RelPath[], signal?: AbortSignal): Promise<ReadonlyMap<RelPath, number>> => {
    if (paths.length === 0) return new Map();
    try {
      return new Map(await requireHost().remote.gitConflictMarkerSizes(r.repoId, paths, signal ? { signal } : {}));
    } catch (err) {
      if (isCancel(err, signal)) throw err;
      if (!isGitEditError(err, 'UNSUPPORTED')) onError(err);
      return new Map();
    }
  };

  /**
   * The settings read last and the bytes they were made of. Every check reads the two files (they may have changed),
   * but files that did not change are not parsed again (R3-9): a large word list cost every check while typing its
   * whole parse, and the spelling engine a comparison of every word.
   */
  let lastSettings: { readonly repoId: RepoId; readonly config: Uint8Array | null; readonly words: Uint8Array | null; readonly settings: RepoSettings } | null =
    null;
  const readSettings = async (r: RepoState, signal?: AbortSignal): Promise<RepoSettings> => {
    // One byte over the limit tells a larger file from one of exactly that size (the host cuts at `maxBytes`).
    const got = new Map(
      await requireHost().remote.fsReadMany(r.repoId, [CHECKS_CONFIG_PATH, PROJECT_DICTIONARY_PATH], {
        maxBytes: MAX_CHECKS_FILE_BYTES + 1,
        ...(signal ? { signal } : {}),
      }),
    );
    const config = got.get(CHECKS_CONFIG_PATH) ?? null;
    const words = got.get(PROJECT_DICTIONARY_PATH) ?? null;
    if (lastSettings && lastSettings.repoId === r.repoId && sameBytes(lastSettings.config, config) && sameBytes(lastSettings.words, words))
      return lastSettings.settings;
    // A file that is not text or too large is left out (and reported as that file, not as a settings error of checks.json).
    const unreadable: RelPath[] = [];
    const tooLarge: RelPath[] = [];
    const textOf = (p: RelPath, b: Uint8Array | null): string | null => {
      if (!b) return null;
      if (b.length > MAX_CHECKS_FILE_BYTES) {
        tooLarge.push(p);
        return null;
      }
      const t = tryDecode(b)?.text;
      if (t === undefined) {
        unreadable.push(p);
        return null;
      }
      return t;
    };
    const parsed = parseChecksConfig(textOf(CHECKS_CONFIG_PATH, config));
    const settings: RepoSettings = {
      config: parsed.config,
      diagnostics: parsed.diagnostics,
      projectWords: parseWordList(textOf(PROJECT_DICTIONARY_PATH, words)),
      unreadable,
      tooLarge,
    };
    lastSettings = { repoId: r.repoId, config, words, settings };
    return settings;
  };

  // --- dictionaries (FR-CHECK-12..15) ------------------------------------------------------------------------------
  /** Suggestions never break a check: the engine answers none when the suggester throws; the failure is logged once. */
  let suggestFailureLogged = false;
  const guardSuggest = (sp: Speller): Speller => ({
    get lang() {
      return sp.lang;
    },
    get wordChars() {
      return sp.wordChars;
    },
    get breakPatterns() {
      return sp.breakPatterns;
    },
    check: (word) => sp.check(word),
    suggest(word, so) {
      try {
        return sp.suggest(word, so);
      } catch (err) {
        if (!suggestFailureLogged) onError(err);
        suggestFailureLogged = true;
        throw err;
      }
    },
    add: (word, ao) => sp.add(word, ao),
    remove: (word) => sp.remove(word),
    isForbidden: (word) => sp.isForbidden(word),
    forcedCase: (word) => sp.forcedCase(word),
  });

  const dictionaryBytes = async (lang: string): Promise<DictionaryBytes | null> => {
    if (dictionaryFor(lang)?.bundled && o.loadBundledDictionary) {
      try {
        const b = await o.loadBundledDictionary(lang);
        if (b) return b;
      } catch (err) {
        onError(err);
      }
    }
    if (!host) return null;
    try {
      return await host.remote.dictionaryRead(lang);
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) onError(err);
      return null;
    }
  };

  /** The speller of a catalogue language, loading it once (`null`: not installed or not loadable). */
  const load = (lang: string): Promise<Speller | null> => {
    const have = spellers.get(lang);
    if (have) return Promise.resolve(have);
    let p = loading.get(lang);
    if (!p) {
      p = (async () => {
        const bytes = await dictionaryBytes(lang);
        if (!bytes) return null;
        try {
          const sp = guardSuggest(createSpeller(decodeDictionary(bytes.aff, bytes.dic), { lang }));
          spellers.set(lang, sp);
          // The engine may have answered "not installed" for this language before: it asks again.
          engine.forget(lang);
          return sp;
        } catch (err) {
          onError(err);
          return null;
        }
      })().finally(() => loading.delete(lang));
      loading.set(lang, p);
    }
    return p;
  };

  /** Drops spellers whose downloaded dictionary was removed meanwhile (the host is asked once per run). */
  const refreshInstalled = async () => {
    if (!host || spellers.size === 0) return;
    let list: Awaited<ReturnType<AppHostApi['dictionaryList']>>;
    try {
      list = await host.remote.dictionaryList();
    } catch (err) {
      onError(err);
      return;
    }
    const installed = new Map(list.map((d) => [d.lang, d.installed || d.bundled]));
    // Deleting the current entry while iterating a Map is safe.
    for (const lang of spellers.keys()) {
      if (installed.get(lang) !== false) continue;
      spellers.delete(lang);
      engine.forget(lang);
    }
  };

  /** Hands the current languages and word lists to the engine (cheap when nothing changed). */
  const syncEngine = (projectWords?: ReadonlyMap<string, readonly string[]>) =>
    engine.update({ defaultLanguages: languages.defaults, personalWords: languages.personal, ...(projectWords ? { projectWords } : {}) });

  /** Spelling of one run or check: loads dictionaries on demand (async, before `checkPage`), answers synchronously. */
  const spellingSession = (config: ChecksConfig) => {
    const missing = new Set<string>();
    const unavailable = new Set<string>();
    // Languages that were not installed last time are looked up again (a dictionary may have arrived since).
    for (const tag of engine.missing) engine.forget(tag);
    const run: SpellingEngine | null = languages.enabled
      ? {
          get defaultLanguages() {
            return engine.defaultLanguages;
          },
          forLanguage(tag) {
            const d = engine.forLanguage(tag);
            if (!d) missing.add(engine.resolve(tag) ?? (normalizeLang(tag) || tag));
            return d;
          },
          // languages a paragraph may be in (F33): never reported missing
          installed: (tag) => engine.installed(tag),
        }
      : null;
    return {
      engine: run,
      missing,
      /** Loads the dictionaries a page will ask for (only when one of its spelling rules is on). */
      async prepare(path: RelPath, doc: ParsedDocument) {
        if (!run) return;
        const fm = doc.frontMatter?.data ?? undefined;
        if (
          effectiveSeverity(config, 'spelling/misspelled', path, fm) === 'off' &&
          effectiveSeverity(config, 'spelling/dictionary-missing', path, fm) === 'off'
        )
          return;
        const fmData = doc.frontMatter?.data;
        const tags = [...resolvePageLanguages(fmData, config, engine.defaultLanguages), ...alternatePageLanguages(fmData, config, engine.defaultLanguages)];
        for (const tag of tags) {
          const key = dictionaryFor(tag)?.lang;
          if (!key || unavailable.has(key) || spellers.has(key)) continue;
          if ((await load(key)) === null) unavailable.add(key);
        }
      },
    };
  };

  /**
   * Grammar of one run or check (FR-CHECK-22): with "Check grammar" on and a request that wants it, `prepare` lints a
   * page's grammar texts (async, before `checkPage`) and `results` answers `checkPage` synchronously. When the checker
   * cannot be loaded or fails, the rest of the run goes on without grammar and `error` says why.
   */
  const grammarSession = (config: ChecksConfig, wanted: boolean, signal?: AbortSignal) => {
    const loadChecker = o.loadGrammar;
    const on = wanted && languages.grammar && loadChecker !== undefined;
    const lints = new Map<string, readonly GrammarLint[]>();
    const defaults = languages.defaults;
    let error: string | null = null;
    const results: GrammarResults | undefined = on ? grammarResults(defaults, lints) : undefined;
    return {
      results,
      /** `null` when grammar was not checked; else why it failed, or `null` inside. */
      result: (): ChecksRunResult['grammar'] => (on ? { error } : null),
      async prepare(path: RelPath, text: string, doc: ParsedDocument) {
        if (!on || error !== null) return;
        const inputs = grammarInputsOf({ path, text, doc }, config, defaults).filter((i) => !lints.has(grammarKey(i)));
        if (inputs.length === 0) return;
        const pending = (grammarChecker ??= loadChecker!());
        try {
          const checker = await pending;
          for (const [key, list] of await checker.lint(inputs, signal)) lints.set(key, list);
        } catch (err) {
          if (isCancel(err, signal)) throw cancelled(err);
          // A checker that did not load or failed is dropped and loaded again on the next run (a WebAssembly module
          // that trapped is usually unusable).
          if (grammarChecker === pending) {
            grammarChecker = null;
            void pending.then((c) => c.dispose()).catch(() => {});
          }
          onError(err);
          error = messageOf(err);
        }
      },
    };
  };

  // --- links ---------------------------------------------------------------------------------------------------------
  const existsFor = (f: FileState, self: RelPath) => {
    return (p: RelPath): ExistsAnswer => {
      if (p === self || f.all.has(p)) return true;
      if (f.dirs.has(p)) return 'dir';
      if (self.toLowerCase() === p.toLowerCase()) return { caseMismatch: self };
      const twin = f.lower.get(p.toLowerCase());
      if (twin) return twin.dir ? { caseMismatch: twin.path, dir: true } : { caseMismatch: twin.path };
      return false;
    };
  };

  /** Pages a Markdown file links to (existing targets, not itself) and the pages it links to with an anchor. */
  const outgoing = (f: FileState, from: RelPath, sm: SourceMap): { readonly pages: Set<RelPath>; readonly anchored: Set<RelPath> } => {
    const pages = new Set<RelPath>();
    const anchored = new Set<RelPath>();
    const exists = existsFor(f, from);
    const visit = (dest: string | null, html: boolean) => {
      if (dest === null) return;
      const href = hrefOfRaw(dest, html).trim();
      if (href === '' || isExternalHref(href) || /\{\{|\{%/.test(href)) return;
      let t;
      try {
        t = resolveHref(from, href, exists);
      } catch {
        return;
      }
      if (t.kind !== 'page') return;
      const target = t.exists ? t.path : t.caseMismatch;
      if (target === undefined || target === from) return;
      pages.add(target);
      if (t.exists && t.anchor !== null) anchored.add(target);
    };
    for (const l of sm.links) if (l.kind === 'inline' || l.kind === 'html') visit(l.dest, l.kind === 'html');
    for (const d of sm.definitions) visit(d.dest, false);
    return { pages, anchored };
  };

  /** Heading slugs (plus HTML ids and footnote anchors) of pages, read lazily for anchor checks. */
  const slugCache = (texts: TextSource) => {
    const slugs = new Map<RelPath, readonly string[] | undefined>();
    return {
      /** `CheckContext.headings`: `undefined` (unknown, nothing is reported) for pages that could not be read. */
      headings: (p: RelPath) => slugs.get(p),
      remember(p: RelPath, doc: ParsedDocument, sm: SourceMap) {
        slugs.set(p, anchorsOf(doc, sm));
      },
      async ensure(paths: Iterable<RelPath>) {
        const need = [...paths].filter((p) => !slugs.has(p));
        if (need.length === 0) return;
        const read = await texts.prefetch(need);
        for (const p of need) {
          slugs.set(p, undefined);
          const text = await texts.get(p);
          if (typeof text !== 'string') continue;
          const doc = parse(text);
          slugs.set(p, anchorsOf(doc, buildSourceMap(doc)));
        }
        texts.release(read);
      },
    };
  };

  // --- running -------------------------------------------------------------------------------------------------------
  const resolveScope = (scope: CheckScopeResolved, r: RepoState, f: FileState): { readonly pages: readonly RelPath[]; readonly all: boolean } => {
    if (scope.kind === 'all') return { pages: f.paths.filter(r.isPage), all: true };
    const seen = new Set<RelPath>();
    const pages: RelPath[] = [];
    for (const p of scope.paths) {
      if (seen.has(p) || !isMarkdownPath(p)) continue;
      seen.add(p);
      pages.push(p);
    }
    return { pages, all: scope.label === 'all' };
  };

  const run = async (req: ChecksRunRequest, signal: AbortSignal | undefined): Promise<ChecksRunResult> => {
    const started = clock();
    throwIfAborted(signal);
    const r = requireRepo();
    const h = requireHost();
    const f = requireFiles();
    const { pages, all } = resolveScope(req.scope, r, f);
    const total = pages.length;
    let done = 0;
    let lastEmit = Number.NEGATIVE_INFINITY;
    const progress = (phase: 'pages' | 'links', d: number, t: number) => {
      const now = clock();
      if (now - lastEmit < progressEvery) return;
      lastEmit = now;
      o.emit('checks-progress', { runId: req.runId, done: d, total: t, phase });
    };
    progress('pages', 0, total);

    const settings = await readSettings(r, signal);
    const { config } = settings;
    const [sizes] = await Promise.all([
      markerSizes(
        r,
        pages.filter((p) => !isIgnoredPage(config, p)),
        signal,
      ),
      refreshInstalled(),
    ]);
    syncEngine(settings.projectWords);
    throwIfAborted(signal);

    const buffers = new Map(req.buffers.map((b) => [b.path, b.text]));
    const texts = textSource(r, buffers, signal);
    const slugs = slugCache(texts);
    const spelling = spellingSession(config);
    const grammar = grammarSession(config, req.grammar !== false, signal);
    const external = req.external ? new Map<string, ExternalLinkResult>() : undefined;
    const ignored = ignoredPredicate(req.ignored);
    const ctx = (inbound?: (p: RelPath) => number): CheckContext => ({
      config,
      files: f.paths,
      isPage: r.isPage,
      headings: slugs.headings,
      spelling: spelling.engine,
      ...(grammar.results ? { grammar: grammar.results } : {}),
      projectWords: settings.projectWords,
      ignored,
      ...(external ? { external } : {}),
      ...(inbound ? { inbound } : {}),
      ...(req.titles ? { pageTitle: (p: RelPath) => req.titles?.[p] } : {}),
    });

    const problems = new Map<RelPath, readonly Problem[]>();
    const checked = new Set<RelPath>();
    const failed: { path: RelPath; message: string }[] = [];
    /** Pages linking to each page ("All pages": orphans). */
    const inbound = new Map<RelPath, Set<RelPath>>();
    const linkSources = new Set<RelPath>();
    const countLinks = (from: RelPath, sm: SourceMap) => {
      linkSources.add(from);
      for (const to of outgoing(f, from, sm).pages) {
        const s = inbound.get(to);
        if (s) s.add(from);
        else inbound.set(to, new Set([from]));
      }
    };
    const deferred = new Set<RelPath>();
    const urls = new Set<string>();

    /** Parses, prepares (dictionaries, link target headings) and checks one page (missing pages are skipped). */
    const checkOne = async (path: RelPath, mode: 'main' | 'final', inboundOf?: (p: RelPath) => number): Promise<void> => {
      const text = await texts.get(path);
      if (text === false) return;
      if (typeof text !== 'string') {
        failed.push({ path, message: text.unreadable });
        return;
      }
      const doc = parse(text);
      const sm = buildSourceMap(doc);
      slugs.remember(path, doc, sm);
      if (mode === 'main') {
        if (all) countLinks(path, sm);
        if (external) {
          const found = externalUrlsOf({ path, text, doc }, config);
          if (found.length > 0) {
            for (const u of found) urls.add(u);
            deferred.add(path);
            return;
          }
        }
      }
      await slugs.ensure(outgoing(f, path, sm).anchored);
      await spelling.prepare(path, doc);
      await grammar.prepare(path, text, doc);
      throwIfAborted(signal);
      const markerSize = sizes.get(path);
      problems.set(path, checkPage({ path, text, doc, ...(markerSize !== undefined ? { markerSize } : {}) }, ctx(inboundOf), signal));
      checked.add(path);
    };

    /** Runs one page's check; a failure is logged and the page listed in `failed` (an orphan re-check that fails keeps the first result). */
    const guarded = async (path: RelPath, fn: () => Promise<void>) => {
      const before = problems.get(path);
      try {
        await fn();
      } catch (err) {
        if (isCancel(err, signal)) throw cancelled(err);
        onError(err);
        if (before !== undefined && checked.has(path)) {
          problems.set(path, before);
          return;
        }
        problems.delete(path);
        checked.delete(path);
        failed.push({ path, message: messageOf(err) });
      }
    };

    // 1. Every page once: checked now, or deferred until its external links are known.
    for (let i = 0; i < pages.length; i += READ_CHUNK) {
      const chunk = pages.slice(i, i + READ_CHUNK);
      const live = chunk.filter((p) => !isIgnoredPage(config, p));
      await texts.prefetch(live);
      for (const path of chunk) {
        throwIfAborted(signal);
        if (isIgnoredPage(config, path)) {
          // Not checked (checks.json `ignore`), but its links still count for orphans.
          checked.add(path);
          problems.set(path, []);
        } else await guarded(path, () => checkOne(path, 'main'));
        if (!deferred.has(path)) done++;
        progress('pages', done, total);
        await yieldNow();
      }
      texts.release(chunk);
    }

    // 2. "All pages": links from every other Markdown file of the repository count too (SUMMARY.md, a root README).
    let inboundOf: ((p: RelPath) => number) | undefined;
    if (all) {
      const extra = f.paths.filter((p) => isMarkdownPath(p) && !linkSources.has(p)).slice(0, MAX_EXTRA_LINK_SOURCES);
      for (let i = 0; i < extra.length; i += READ_CHUNK) {
        const chunk = extra.slice(i, i + READ_CHUNK);
        await texts.prefetch(chunk);
        for (const p of chunk) {
          throwIfAborted(signal);
          const text = await texts.get(p);
          if (typeof text === 'string') {
            try {
              countLinks(p, buildSourceMap(parse(text)));
            } catch (err) {
              onError(err);
            }
          }
        }
        texts.release(chunk);
        await yieldNow();
      }
      inboundOf = (p) => inbound.get(p)?.size ?? 0;
    }

    // 3. The opt-in network check (FR-CHECK-11): the host checks every collected URL once.
    let externalInfo: ChecksRunResult['external'] = null;
    // The host accepts at most 2000 URLs of at most 2048 characters per call, without spaces or control characters.
    const list = [...urls].filter(isSendableUrl);
    if (external && list.length > 0) {
      const ignoreDomains = config.externalLinks.ignoreDomains.filter((d) => d.length <= 253 && !d.includes('/') && !hasSpaceOrControl(d)).slice(0, 1000);
      try {
        for (let i = 0; i < list.length; i += MAX_LINK_URLS_PER_CALL) {
          const part = list.slice(i, i + MAX_LINK_URLS_PER_CALL);
          const taskId = `checks-links-${req.runId}-${++taskCounter}`;
          const off = h.on('task-progress', (p) => {
            if (p.taskId === taskId && p.completed !== undefined) progress('links', i + p.completed, list.length);
          });
          try {
            const opts = { ignoreDomains, timeoutSeconds: config.externalLinks.timeoutSeconds, cacheHours: config.externalLinks.cacheHours };
            for (const res of await h.remote.checkExternalLinks(part, opts, taskId, signal)) external.set(res.url, res);
          } finally {
            off();
          }
        }
        externalInfo = { urls: list.length, error: null };
      } catch (err) {
        if (isCancel(err, signal)) throw cancelled(err);
        onError(err);
        externalInfo = { urls: list.length, error: messageOf(err) };
      }
    } else if (external) externalInfo = { urls: 0, error: null };

    // 4. Pages waiting for link results, and pages nobody links to (checked again with the orphan rule on).
    const orphans = inboundOf ? pages.filter((p) => checked.has(p) && !isIgnoredPage(config, p) && inboundOf(p) === 0) : [];
    const final = [...new Set([...deferred, ...orphans])];
    for (let i = 0; i < final.length; i += READ_CHUNK) {
      const chunk = final.slice(i, i + READ_CHUNK);
      await texts.prefetch(chunk);
      for (const path of chunk) {
        throwIfAborted(signal);
        await guarded(path, () => checkOne(path, 'final', inboundOf));
        if (deferred.has(path)) {
          done++;
          progress('pages', done, total);
        }
        await yieldNow();
      }
      texts.release(chunk);
    }

    if (external && externalInfo?.error === null) lastExternal = external;
    if (inboundOf) lastInbound = new Map(pages.map((p) => [p, inboundOf(p)]));
    const out: Problem[] = [];
    for (const p of pages) for (const x of problems.get(p) ?? []) out.push(x);
    out.sort(compareProblems);
    return {
      runId: req.runId,
      checked: pages.filter((p) => checked.has(p)),
      problems: out,
      durationMs: Math.max(0, Math.round(clock() - started)),
      languagesMissing: [...spelling.missing].sort(),
      failed,
      configDiagnostics: settings.diagnostics,
      unreadableFiles: settings.unreadable,
      tooLargeFiles: settings.tooLarge,
      external: externalInfo,
      grammar: grammar.result(),
      commitBlock: config.commit.block,
    };
  };

  const api: ChecksWorkerApi & { dispose(): void } = {
    ...createPingHandler('checks-worker'),

    async attachHost(port) {
      const rpc = createRpc<AppHostApi, Record<string, never>, AppHostEvents>(
        fromMessagePort(port as unknown as DomPortLike),
        {},
        { name: 'checks-worker->host' },
      );
      // One connection for good: the ports, watchers and listeners built over it follow a restarted host (B3, NFR-05).
      if (!hostConn) {
        hostConn = createSwitchableRpc<AppHostApi, AppHostEvents>({ name: 'checks-worker->host' });
        host = hostConn as unknown as AppHostClient;
      }
      hostConn.attach(rpc);
    },
    async pingHost(payload): Promise<PingResult> {
      return requireHost().remote.ping(payload);
    },

    async setRepository(next) {
      if (next?.repoId !== repo?.repoId) {
        files = EMPTY_FILES;
        syncEngine(new Map());
      }
      lastExternal = null;
      lastInbound = null;
      repo = next ? { repoId: next.repoId, isPage: pageFilter(next) } : null;
    },
    async setFiles(version, paths) {
      if (version < files.version) return;
      files = fileState(version, paths);
    },
    async setLanguages(next) {
      languages = {
        defaults: [...new Set(next.defaultLanguages.filter((l) => typeof l === 'string' && l.trim() !== '').map((l) => l.trim()))],
        personal: next.personalWords.filter((w) => typeof w === 'string'),
        enabled: next.enabled !== false,
        grammar: next.grammar === true,
      };
      syncEngine();
    },

    run: (req, ro) => run(req, ro?.signal),

    async suggest(req) {
      const max = Math.max(0, Math.min(MAX_SUGGESTIONS, Math.floor(req.max)));
      if (max === 0 || req.word.trim() === '') return [];
      const keys = [
        ...new Set(
          req.lang
            .split(',')
            .map((t) => dictionaryFor(t.trim())?.lang)
            .filter((k): k is string => k !== undefined),
        ),
      ];
      await Promise.all(keys.map(load));
      const present = keys.filter((k) => spellers.has(k));
      const d = present.length > 0 ? engine.forLanguage(present.join(',')) : null;
      return d ? d.suggest(req.word, max, { full: true, timeBudgetMs: FULL_SUGGEST_BUDGET_MS }) : [];
    },

    async checkText(req) {
      const r = requireRepo();
      requireHost();
      requireFiles();
      const settings = await readSettings(r);
      const { config } = settings;
      syncEngine(settings.projectWords);
      const path = req.path;
      const live = req.live === true;
      const markerSize = (await markerSizes(r, [path])).get(path);
      const doc = parse(req.text);
      const texts = textSource(r, new Map([[path, req.text]]), undefined);
      const slugs = slugCache(texts);
      // The checks while typing (F31, D-57) look at no other page: the headings of linked pages are not read.
      if (!live) {
        const sm = buildSourceMap(doc);
        slugs.remember(path, doc, sm);
        await slugs.ensure(outgoing(files, path, sm).anchored);
      }
      const spelling = spellingSession(config);
      await spelling.prepare(path, doc);
      const grammar = grammarSession(config, !live);
      await grammar.prepare(path, req.text, doc);
      const inbound = live ? null : lastInbound;
      const ctx: CheckContext = {
        config,
        files: files.paths,
        isPage: r.isPage,
        headings: slugs.headings,
        spelling: spelling.engine,
        ...(grammar.results ? { grammar: grammar.results } : {}),
        projectWords: settings.projectWords,
        ignored: ignoredPredicate(req.ignored ?? []),
        ...(lastExternal && !live ? { external: lastExternal } : {}),
        ...(inbound?.has(path) ? { inbound: (p: RelPath) => inbound.get(p) ?? 1 } : {}),
        ...(req.titles ? { pageTitle: (p: RelPath) => req.titles?.[p] } : {}),
        ...(live ? { rules: LIVE_RULE_SET } : {}),
      };
      return checkPage({ path, text: req.text, doc, ...(markerSize !== undefined ? { markerSize } : {}) }, ctx);
    },

    dispose() {
      hostConn?.close();
      hostConn = null;
      engine.dispose();
      spellers.clear();
      const checker = grammarChecker;
      grammarChecker = null;
      void checker?.then((c) => c.dispose()).catch(() => {});
    },
  };
  return api;
}

/**
 * The grammar checker of the shells (`ChecksWorkerOptions.loadGrammar`, FR-CHECK-22, D-56): Harper from
 * `@gitedit/checks/harper`, imported on first use, so the worker's own bundle stays small; its WebAssembly binary is a
 * static asset of the build (`new URL(…, import.meta.url)` in `harper.js/slimBinary`).
 */
export function loadHarperGrammar(): Promise<GrammarChecker> {
  return import('@gitedit/checks/harper').then((m) => m.createHarperGrammar());
}

/**
 * A loader for dictionaries that ship with a shell as static assets (`ChecksWorkerOptions.loadBundledDictionary`):
 * `assets` maps a catalogue tag to the URLs of its `.aff` and `.dic` (desktop: Vite `?url` imports of
 * `@gitedit/spell/vendor/en-US/index.{aff,dic}`).
 */
export function bundledDictionaryLoader(
  assets: Readonly<Record<string, { readonly aff: string; readonly dic: string }>>,
  fetchImpl?: (url: string) => Promise<Response>,
): (lang: string) => Promise<DictionaryBytes | null> {
  return async (lang) => {
    const a = assets[lang];
    if (!a) return null;
    const get = fetchImpl ?? ((url: string) => fetch(url));
    const read = async (url: string) => {
      const res = await get(url);
      if (!res.ok) throw new GitEditError('NOT_FOUND', `The built-in dictionary file ${url} could not be loaded (HTTP ${res.status}).`, { details: { url } });
      return new Uint8Array(await res.arrayBuffer());
    };
    const [aff, dic] = await Promise.all([read(a.aff), read(a.dic)]);
    return { aff, dic };
  };
}

/** The "is this a page" filter of a repository: Markdown files the workspace's file filter keeps (FR-TREE, D-33). */
export function pageFilter(r: ChecksRepository): (p: RelPath) => boolean {
  if (r.config) {
    // `createFileFilter` reads only `space` and `repo` (the part `ChecksRepositoryConfig` carries).
    const keep = createFileFilter(r.config as ResolvedConfig);
    return (p) => isMarkdownPath(p) && keep(p);
  }
  const root = r.docsRoot;
  return (p) =>
    isMarkdownPath(p) && (root === '' || p.startsWith(`${root}/`)) && !p.startsWith('.git/') && !p.startsWith('.gitedit/') && !/(^|\/)\.git\//.test(p);
}

function fileState(version: number, paths: readonly RelPath[]): FileState {
  const all = new Set(paths);
  const dirs = new Set<RelPath>(['']);
  const lower = new Map<string, { path: RelPath; dir: boolean }>();
  for (const p of paths) {
    if (!lower.has(p.toLowerCase())) lower.set(p.toLowerCase(), { path: p, dir: false });
    let i = p.lastIndexOf('/');
    while (i > 0) {
      const d = p.slice(0, i);
      if (dirs.has(d)) break;
      dirs.add(d);
      if (!lower.has(d.toLowerCase())) lower.set(d.toLowerCase(), { path: d, dir: true });
      i = d.lastIndexOf('/');
    }
  }
  return { version, paths: [...paths], all, dirs, lower };
}

/** Anchors a page offers: heading slugs, HTML `id`/`name` attributes and footnote anchors (as the link rules use them). */
function anchorsOf(doc: ParsedDocument, sm: SourceMap): string[] {
  const out = sm.headings.map((h) => h.slug);
  const visit = (n: Nodes): void => {
    if (n.type === 'html') {
      const re = /\s(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
      for (let m = re.exec(n.value); m; m = re.exec(n.value)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
      return;
    }
    if (n.type === 'footnoteDefinition' || n.type === 'footnoteReference') {
      const id = n.identifier.toLowerCase();
      out.push(`fn-${id}`, `fnref-${id}`, `fn${id}`, `fnref${id}`);
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  return [...new Set(out.filter(Boolean))];
}

/** Limits of the host's `checkExternalLinks` (validated there; a call breaking them would fail as a whole). */
const MAX_LINK_URLS_PER_CALL = 2000;
const MAX_LINK_URL_LENGTH = 2048;

/** Whitespace (any Unicode space) or a C0/DEL control character. */
function hasSpaceOrControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return /\s/.test(s);
}

/** URLs the host accepts for the external check (`externalUrlsOf` already keeps http(s) without credentials). */
function isSendableUrl(url: string): boolean {
  return url.length <= MAX_LINK_URL_LENGTH && !hasSpaceOrControl(url) && /^https?:\/\//i.test(url);
}

function compareProblems(a: Problem, b: Problem): number {
  if (a.page !== b.page) return a.page < b.page ? -1 : 1;
  if (a.from !== b.from) return a.from - b.from;
  if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
  if (a.to !== b.to) return a.to - b.to;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isCancel(err: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || isGitEditError(err, 'CANCELLED') || (err instanceof Error && err.name === 'AbortError');
}

function cancelled(err: unknown): GitEditError {
  return isGitEditError(err, 'CANCELLED') ? err : new GitEditError('CANCELLED', 'The checks were cancelled.', { cause: err });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Yields to the event loop without timer clamping (incoming RPC calls and `$abort` run in between). */
function createYielder(): () => Promise<void> {
  const immediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
  if (typeof immediate === 'function') return () => new Promise((r) => void immediate(r));
  if (typeof MessageChannel === 'function') {
    let channel: MessageChannel | null = null;
    const queue: (() => void)[] = [];
    return () =>
      new Promise((r) => {
        if (!channel) {
          channel = new MessageChannel();
          channel.port1.addEventListener('message', () => queue.shift()?.());
          channel.port1.start();
        }
        queue.push(r);
        channel.port2.postMessage(0);
      });
  }
  return () => new Promise((r) => setTimeout(r, 0));
}
