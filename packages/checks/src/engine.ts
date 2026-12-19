import { createSpellerSet, DEFAULT_MAX_SUGGESTIONS, dictionaryFor, normalizeLang, type Speller } from '@gitedit/spell';
import type { SpellingDictionary, SpellingEngine } from './context';

/**
 * The spelling engine over `@gitedit/spell` (CONTRACTS 3.6, FR-CHECK-12..15, D-33): the one implementation of
 * {@link SpellingEngine} the checks worker, the mock services and the tests use.
 *
 * - **Languages.** A page language resolves through the dictionary catalogue (`dictionaryFor`): `de` → de-DE,
 *   `en` → en-US, `de_ch` → de-CH; `de-LI` → de-CH too (Liechtenstein writes Swiss German). `forLanguage` also takes a
 *   list (`'en-US,de-DE'`, the `Problem.data.lang` of a page with several languages): a speller set where a word is
 *   correct when any dictionary accepts it. A single language that is not installed gives `null`
 *   (→ `spelling/dictionary-missing`).
 * - **Swiss German.** The de-CH dictionary spells ß (`Straße`, `groß`); Swiss German writes ss. A word is also correct
 *   when one of its spellings with ß for `ss` is (`Strasse`, `gross`, `Schlossstrasse`), and suggestions and forced
 *   case come with ss (`Strase` → `Strasse`).
 * - **Loading.** `load(tag)` is called lazily, at most once per catalogue tag, and its result (also `null`) is kept
 *   until {@link ManagedSpellingEngine.forget} (after a dictionary was installed or removed).
 * - **Runtime words.** Project words (`parseWordList` of `.gitedit/dictionary.txt`: `'*'` for every language,
 *   `de` for every German dictionary, `de-DE` for that one) and personal words are added to every loaded speller with
 *   `Speller.add` (Hunspell casing: `Kubernetes` accepts KUBERNETES, not `kubernetes`). The engine removes exactly the
 *   words it added when the lists change or on {@link ManagedSpellingEngine.dispose}; spellers can be shared.
 * - **Caches.** Verdicts, quick suggestions and forced-case results are cached per (dictionary, word) across pages
 *   and runs, and cleared when the runtime words change.
 */

export interface SpellingEngineOptions {
  /**
   * Loads one installed dictionary by its catalogue tag (`'en-US'`, `'de-DE'`, …; the tag of a `DICTIONARY_CATALOGUE`
   * entry, or the normalized page tag when the catalogue has no entry). `null` when it is not installed. Called at
   * most once per tag until `forget`. Throwing counts as "not installed".
   */
  readonly load: (lang: string) => Speller | null;
  /** Languages used when a page and the repository set none (the user's Settings languages, default `['en-US']`). */
  readonly defaultLanguages?: readonly string[];
  /** Project dictionary: language tag, primary language (`'de'`) or `'*'` → words (see `parseWordList`). */
  readonly projectWords?: ReadonlyMap<string, readonly string[]>;
  /** The user's personal dictionary (every language). */
  readonly personalWords?: readonly string[];
}

/** Suggestion options of the engine's dictionaries (third argument of `suggest`). */
export interface EngineSuggestOptions {
  /** Full suggestions (with the n-gram phase), for "More suggestions…". Default: quick suggestions. */
  readonly full?: boolean;
  /** Time budget of the n-gram phase in ms (full suggestions only). */
  readonly timeBudgetMs?: number;
}

/** A dictionary of the engine: {@link SpellingDictionary} plus full suggestions on demand. */
export interface EngineDictionary extends SpellingDictionary {
  /** Catalogue tags of the dictionaries behind this one (one, or several for a list). */
  readonly langs: readonly string[];
  suggest(word: string, max: number, o?: EngineSuggestOptions): readonly string[];
}

export interface ManagedSpellingEngine extends SpellingEngine {
  forLanguage(lang: string): EngineDictionary | null;
  /** {@link forLanguage} without adding to {@link missing} (language detection, F33). */
  installed(lang: string): EngineDictionary | null;
  /** The catalogue tag a page language resolves to (`de` → `'de-DE'`), `null` for an empty or invalid tag. */
  resolve(lang: string): string | null;
  /** Catalogue tags requested since the last `forget` whose dictionary is not installed (`ChecksRunResult.languagesMissing`). */
  readonly missing: readonly string[];
  /**
   * Replaces the default languages and/or the runtime word lists (omitted fields stay). The caches are cleared only
   * when the words of a loaded dictionary actually change, so passing the same lists at every run is cheap.
   */
  update(o: {
    readonly defaultLanguages?: readonly string[];
    readonly projectWords?: ReadonlyMap<string, readonly string[]>;
    readonly personalWords?: readonly string[];
  }): void;
  /** Forgets loaded dictionaries (all, or the one `lang` resolves to): the next use calls `load` again. */
  forget(lang?: string): void;
  /** Removes the runtime words this engine added to its spellers and forgets them; the engine is unusable afterwards. */
  dispose(): void;
}

/** Cached entries per dictionary before a cache is cleared (bounds memory over long sessions). */
const CACHE_LIMIT = 200_000;

/** The catalogue tag of Swiss German (also used for Liechtenstein): written without ß. */
const SWISS_GERMAN = 'de-CH';
/** `ss` pairs of a word tried as `ß` (2^4 - 1 spellings at most). */
const MAX_SS_PAIRS = 4;

/** The spellings of `word` with some of its `ss` pairs written as `ß` (`Schlossstrasse` → `Schlossstraße`, …). */
function sharpVariants(word: string): string[] {
  const pairs: number[] = [];
  for (let i = word.indexOf('ss'); i >= 0 && pairs.length < MAX_SS_PAIRS; i = word.indexOf('ss', i + 1)) pairs.push(i);
  const out: string[] = [];
  for (let mask = 1; mask < 1 << pairs.length; mask++) {
    let v = '';
    let at = 0;
    let ok = true;
    for (let k = 0; k < pairs.length; k++) {
      if (!(mask & (1 << k))) continue;
      const i = pairs[k]!;
      if (i < at) {
        ok = false; // overlapping pairs (`sss`): only one of them can be a ß
        break;
      }
      v += `${word.slice(at, i)}ß`;
      at = i + 2;
    }
    if (ok) out.push(v + word.slice(at));
  }
  return out;
}

const withoutSharpS = (word: string): string => word.replace(/ß/g, 'ss');

/**
 * Swiss German over a dictionary that spells ß (the pinned de-CH dictionary is igerman98's de_CH, which keeps
 * `Straße`, `groß`): a word is also correct when one of its `ss` spellings with ß is (`Strasse`, `gross`, `Fussball`,
 * `schliessen`, `Grüsse`), and suggestions and forced case are written with ss. Spellings with ß stay correct.
 */
function swissGerman(s: Speller): Speller {
  const withSharp = (word: string): boolean => word.includes('ss') && sharpVariants(word).some((v) => s.check(v));
  const check = (word: string): boolean => {
    if (s.check(word) || withSharp(word)) return true;
    // Capitals (`GROSS`, `STRASSE`): correct when the word in lower case or capitalised is (Hunspell casing).
    if (!word.includes('SS') || word !== word.toUpperCase()) return false;
    const lower = word.toLowerCase();
    return withSharp(lower) || withSharp(lower[0]!.toUpperCase() + lower.slice(1));
  };
  return {
    get lang() {
      return s.lang;
    },
    get wordChars() {
      return s.wordChars;
    },
    get breakPatterns() {
      return s.breakPatterns;
    },
    check,
    suggest(word, o) {
      if (check(word)) return [];
      const max = Math.max(0, Math.floor(o?.max ?? DEFAULT_MAX_SUGGESTIONS));
      // The word as written, then (for a Swiss spelling with a typo, `Strassenbahnn`) its first spellings with ß.
      const asked = [word, ...(word.includes('ss') ? sharpVariants(word).slice(0, 2) : [])];
      const out: string[] = [];
      for (const w of asked) {
        for (const sug of s.suggest(w, o)) {
          const swiss = withoutSharpS(sug);
          if (out.length < max && swiss !== word && !out.includes(swiss)) out.push(swiss);
        }
      }
      return out;
    },
    add: (word, o) => s.add(word, o),
    remove: (word) => s.remove(word),
    isForbidden: (word) => !check(word) && s.isForbidden(word),
    forcedCase(word) {
      if (check(word)) return null;
      const found = new Set<string>();
      for (const v of [word, ...(word.includes('ss') ? sharpVariants(word) : [])]) {
        const f = s.forcedCase(v);
        if (f !== null) found.add(withoutSharpS(f));
      }
      return found.size === 1 ? [...found][0]! : null;
    },
  };
}

const primaryOf = (tag: string): string => tag.split('-')[0]!;

/** Words of a word list entry: trimmed, split at whitespace ("pull request" adds "pull" and "request"). */
function wordsOf(list: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of list ?? []) for (const w of String(entry).trim().split(/\s+/)) if (w !== '') out.push(w);
  return out;
}

interface Loaded {
  readonly tag: string;
  readonly speller: Speller;
  /** Runtime words this engine added to `speller`. */
  readonly added: Set<string>;
}

class CachedDictionary implements EngineDictionary {
  readonly wordChars: string;
  readonly #verdicts = new Map<string, boolean>();
  readonly #suggestions = new Map<string, readonly string[]>();
  readonly #forced = new Map<string, string | null>();

  constructor(
    readonly lang: string,
    readonly langs: readonly string[],
    private readonly speller: Speller,
  ) {
    this.wordChars = speller.wordChars;
  }

  clear(): void {
    this.#verdicts.clear();
    this.#suggestions.clear();
    this.#forced.clear();
  }

  check(word: string): boolean {
    let ok = this.#verdicts.get(word);
    if (ok === undefined) {
      ok = this.speller.check(word);
      if (this.#verdicts.size >= CACHE_LIMIT) this.#verdicts.clear();
      this.#verdicts.set(word, ok);
    }
    return ok;
  }

  /** Suggestions are optional: a failing suggester never breaks a checks run (no suggestions instead). */
  #suggestSafely(word: string, o: { max: number; ngram: boolean; timeBudgetMs?: number }): readonly string[] {
    try {
      return Object.freeze(this.speller.suggest(word, o).filter((s) => typeof s === 'string' && s !== ''));
    } catch {
      return [];
    }
  }

  suggest(word: string, max: number, o: EngineSuggestOptions = {}): readonly string[] {
    const n = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
    if (n === 0 || word === '') return [];
    if (o.full) return this.#suggestSafely(word, { max: n, ngram: true, ...(o.timeBudgetMs !== undefined ? { timeBudgetMs: o.timeBudgetMs } : {}) });
    const key = `${n}\u0000${word}`;
    let list = this.#suggestions.get(key);
    if (list === undefined) {
      list = this.#suggestSafely(word, { max: n, ngram: false });
      if (this.#suggestions.size >= CACHE_LIMIT) this.#suggestions.clear();
      this.#suggestions.set(key, list);
    }
    return list;
  }

  forcedCase(word: string): string | null {
    let f = this.#forced.get(word);
    if (f === undefined) {
      try {
        f = this.speller.forcedCase(word);
      } catch {
        f = null; // like suggestions: optional, never fatal
      }
      if (this.#forced.size >= CACHE_LIMIT) this.#forced.clear();
      this.#forced.set(word, f);
    }
    return f;
  }
}

/**
 * Creates the spelling engine (see the module comment). The returned object implements {@link SpellingEngine} for
 * `CheckContext.spelling`; `defaultLanguages` always reflects the latest {@link ManagedSpellingEngine.update}.
 */
export function createSpellingEngine(o: SpellingEngineOptions): ManagedSpellingEngine {
  let defaults: readonly string[] = Object.freeze([...(o.defaultLanguages ?? ['en-US'])]);
  let projectWords: ReadonlyMap<string, readonly string[]> = o.projectWords ?? new Map();
  let personalWords: readonly string[] = o.personalWords ?? [];
  let disposed = false;
  /** Catalogue tag → loaded speller, or `null` when not installed. */
  const loaded = new Map<string, Loaded | null>();
  /** Sorted tag list → dictionary (single tags and sets). */
  const dictionaries = new Map<string, CachedDictionary>();
  const missing = new Set<string>();

  const resolve = (lang: string): string | null => {
    if (typeof lang !== 'string') return null;
    const tag = normalizeLang(lang);
    if (tag === '' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return null;
    // The catalogue knows the regional fallbacks (`de-LI` → de-CH): the same answer as "Install dictionary" gets.
    return dictionaryFor(tag)?.lang ?? tag;
  };

  /** The runtime words for one dictionary tag: personal words, `'*'`, the primary language and the exact tag. */
  const wordsFor = (tag: string): Set<string> => {
    const out = new Set<string>(wordsOf(personalWords));
    for (const [key, list] of projectWords) {
      let applies = key === '*';
      if (!applies) {
        const k = normalizeLang(key);
        applies = k === tag || (!k.includes('-') && k === primaryOf(tag)) || resolve(key) === tag;
      }
      if (applies) for (const w of wordsOf(list)) out.add(w);
    }
    return out;
  };

  /** Brings a speller's runtime words in line with the lists; `true` when anything changed. */
  const syncWords = (l: Loaded): boolean => {
    const want = wordsFor(l.tag);
    let changed = false;
    // Deleting the current entry while iterating a Set or Map is safe in JavaScript.
    for (const w of l.added) {
      if (want.has(w)) continue;
      l.speller.remove(w);
      l.added.delete(w);
      changed = true;
    }
    for (const w of want) {
      if (l.added.has(w)) continue;
      l.speller.add(w);
      l.added.add(w);
      changed = true;
    }
    return changed;
  };

  const loadTag = (tag: string): Loaded | null => {
    if (loaded.has(tag)) {
      const l = loaded.get(tag)!;
      // (a lookup by `installed` may have cached it without listing it)
      if (l === null) missing.add(tag);
      return l;
    }
    let speller: Speller | null = null;
    try {
      speller = o.load(tag);
    } catch {
      speller = null;
    }
    if (speller && tag === SWISS_GERMAN) speller = swissGerman(speller);
    const l: Loaded | null = speller ? { tag, speller, added: new Set() } : null;
    loaded.set(tag, l);
    if (l) {
      syncWords(l);
      missing.delete(tag);
    } else missing.add(tag);
    return l;
  };

  const forLanguage = (lang: string): EngineDictionary | null => {
    if (disposed) return null;
    const tags = [
      ...new Set(
        String(lang ?? '')
          .split(/[,+]/)
          .map((t) => resolve(t.trim()))
          .filter((t): t is string => t !== null),
      ),
    ];
    if (tags.length === 0) return null;
    const present = tags.map(loadTag).filter((l): l is Loaded => l !== null);
    if (present.length === 0) return null;
    const key = present.map((l) => l.tag).join(',');
    let d = dictionaries.get(key);
    if (!d) {
      const speller = present.length === 1 ? present[0]!.speller : createSpellerSet(present.map((l) => l.speller));
      d = new CachedDictionary(key, Object.freeze(present.map((l) => l.tag)), speller);
      dictionaries.set(key, d);
    }
    return d;
  };

  const clearCaches = () => {
    for (const d of dictionaries.values()) d.clear();
  };

  const removeWords = (l: Loaded) => {
    for (const w of l.added) l.speller.remove(w);
    l.added.clear();
  };

  return {
    get defaultLanguages() {
      return defaults;
    },
    get missing() {
      return [...missing].sort();
    },
    forLanguage,
    installed(lang) {
      // a lookup for language detection (F33): a language that is not installed is not reported missing
      const before = new Set(missing);
      const d = forLanguage(lang);
      for (const t of missing) if (!before.has(t)) missing.delete(t);
      return d;
    },
    resolve,
    update(u) {
      if (disposed) return;
      if (u.defaultLanguages) defaults = Object.freeze([...u.defaultLanguages]);
      // The very same lists as before (the worker keeps them while the files did not change, review R3-9): nothing
      // to compare, however long they are.
      if ((!u.projectWords || u.projectWords === projectWords) && (!u.personalWords || u.personalWords === personalWords)) return;
      if (u.projectWords) projectWords = u.projectWords;
      if (u.personalWords) personalWords = u.personalWords;
      // Other lists with the same words (a file that was read again) keep the caches.
      let changed = false;
      for (const l of loaded.values()) if (l && syncWords(l)) changed = true;
      if (changed) clearCaches();
    },
    forget(lang) {
      const tag = lang === undefined ? null : resolve(lang);
      if (lang !== undefined && tag === null) return;
      for (const [t, l] of loaded) {
        if (tag !== null && t !== tag) continue;
        if (l) removeWords(l);
        loaded.delete(t);
        missing.delete(t);
      }
      for (const key of dictionaries.keys()) if (tag === null || key.split(',').includes(tag)) dictionaries.delete(key);
    },
    dispose() {
      for (const l of loaded.values()) if (l) removeWords(l);
      loaded.clear();
      dictionaries.clear();
      missing.clear();
      disposed = true;
    },
  };
}
