import { tokenize, type WordToken } from '@gitedit/spell';
import type { SpellingDictionary, SpellingEngine } from '../context';
import { normalizeLangTag, type ChecksConfig } from '../config';
import { isVerbatim, runSourceRange, type ProseRun } from '../prose';
import type { Fix, ProblemAction } from '../types';
import type { Finding, PageContext } from './page';
import { capitalize, DEFAULT_ACTIONS, languageName, rangeSet } from './util';

/**
 * Spelling-category rules (FR-CHECK-12..15): `spelling/misspelled`, `spelling/repeated-word`,
 * `spelling/dictionary-missing` and `terms/glossary`. Only prose is checked (`extractProse`), so code, URLs, HTML,
 * math and raw syntax never produce findings. Without a spelling engine (Settings → "Check spelling" off) only
 * the repeated-word and glossary rules run.
 *
 * Words come from `@gitedit/spell`'s `tokenize` with the page dictionaries' WORDCHARS, so German abbreviations and
 * truncated compounds reach the dictionary whole (`usw.`, `z.B.`, `Dr.`, `Haus-` in "Haus- und Gartenarbeit",
 * `-laken`), exactly as Hunspell sees them.
 */

const SPELLING_ACTIONS: readonly ProblemAction[] = ['add-word-project', 'add-word-personal', 'ignore-once'];
/** Distinct misspelled words per page that get quick suggestions (more via "More suggestions…" on demand). */
export const MAX_SUGGESTED_WORDS = 100;
const MAX_FIXES = 3;

/**
 * A page's languages (FR-CHECK-14): front matter `lang` / `language` (a tag or a list), else `checks.json`
 * `language`, else the user's Settings languages. Tags are normalized (`de_de` → `de-DE`), duplicates dropped.
 */
export function resolvePageLanguages(
  frontMatter: Readonly<Record<string, unknown>> | null | undefined,
  config: ChecksConfig,
  defaults: readonly string[],
): string[] {
  const raw = frontMatter?.['lang'] ?? frontMatter?.['language'];
  const list = (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === 'string');
  const tags = list.map(normalizeLangTag).filter((t): t is string => t !== null);
  if (tags.length > 0) return [...new Set(tags)];
  if (config.language) return [config.language];
  return [...new Set(defaults.map((l) => normalizeLangTag(l) ?? l))];
}

function pageLanguages(pc: PageContext): string[] {
  return resolvePageLanguages(pc.frontMatter, pc.config, pc.ctx.spelling?.defaultLanguages ?? []);
}

// ---------------------------------------------------------------------------------------------------------------
// Which tokens are words to check (CONTRACTS 3.3)

/** Characters that make a whitespace-delimited chunk code, a path, an address, a key combination or markup
 *  (`foo_bar`, `a/b`, `@x`, `#1`, `%APPDATA%`, `Ctrl+K`). */
const CODE_CHARS = /[/\\@#_=$<>{}|^~*`%+]|:\/\//;
/** A colon between letters: script and scheme names (`dev:web`, `std::vector`), except the German gender colon
 *  (`Mitarbeiter:innen`, `Nutzer:in`), which is prose. */
const INNER_COLON = /\p{L}:+\p{L}/u;
const GENDER_COLON = /^[\p{L}\p{M}-]+:in(?:nen)?$/u;
/** Dotted names: `file.md`, `example.com`, `node.js`, `a.b.c` (not `z.B.` or `d.h.`, which are abbreviations). */
const DOTTED = /\p{L}{2,}\.\p{L}|\p{L}\.\p{L}{2,}/u;
/** Chunks that are identifiers as a whole: a file extension (`.md`), a language tag (`de-DE`, `pt-BR`, `zh-Hant-TW`),
 *  a command-line option (`--force`), a lower-case package or command name of three or more parts (`vite-plugin-pwa`). */
const IDENTIFIER_CHUNKS: readonly RegExp[] = [
  /^\.[\p{L}\p{Nd}]+$/u,
  /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?-(?:[A-Z]{2}|\d{3})$/,
  /^--\p{L}/u,
  /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/,
];
/** Units after a number (`20 µs`, `24 px`, `5 kWh`) longer than three letters; shorter ones are skipped anyway. */
const UNITS = new Set(['kbps', 'Kbps', 'Mbps', 'Gbps', 'msec', 'usec', 'nsec', 'µsec']);
const AFTER_NUMBER = /\p{Nd}[ \u00A0\u202F]?$/u;

/** The whitespace-delimited chunk of `text` around `[from, to)`, trimmed of surrounding punctuation. */
function chunkAround(text: string, from: number, to: number): string {
  let a = from;
  let b = to;
  while (a > 0 && !/\s/.test(text[a - 1]!)) a--;
  while (b < text.length && !/\s/.test(text[b]!)) b++;
  return text
    .slice(a, b)
    .replace(/^[([{"'“‘«„‚»›]+/, '')
    .replace(/[)\]}"'”’»«›.,;:!?…]+$/, '');
}

interface TokenOptions {
  readonly ignoreAllCaps: boolean;
  readonly ignoreIdentifiers: boolean;
}

/** A word, with UTF-16 offsets into the run text. */
interface Span {
  readonly word: string;
  readonly from: number;
  readonly to: number;
}

/** A token split into the word and the punctuation the tokenizer kept around it. */
interface TokenParts {
  /** Without a leading hyphen and a trailing dot or hyphen: `-laken` → `laken`, `usw.` → `usw`, `Haus-` → `Haus`. */
  readonly core: Span;
  /** The core without a clitic after its last apostrophe (`geht’s` → `geht`, `Electron's` → `Electron`), else the core. */
  readonly base: Span;
  readonly lead: boolean;
  readonly trail: '' | '.' | '-';
}

/** Clitics after an apostrophe that are not part of the word: the possessive / `it's` everywhere, German contractions
 *  (`geht’s`, `gibt’s`, `so’n`, `auf’m`, `so’ne`). Dictionaries know some (`it's`); for the others the stem is checked. */
const CLITICS: Readonly<Record<string, readonly string[]>> = { '*': ['s'], de: ['s', 'n', 'm', 'ne', 'nen', 'nem', 'ner'] };
const CLITIC_RE = /^(.*\p{L})['’](\p{Ll}{1,3})$/u;

/** English prefixes written with a hyphen that are not words on their own (`pre-commit`, `re-run`, `multi-language`). */
const HYPHEN_PREFIXES: Readonly<Record<string, ReadonlySet<string>>> = {
  en: new Set([
    'anti',
    'auto',
    'bi',
    'co',
    'counter',
    'cross',
    'de',
    'extra',
    'hyper',
    'infra',
    'inter',
    'intra',
    'macro',
    'meta',
    'micro',
    'mid',
    'mini',
    'multi',
    'neo',
    'non',
    'over',
    'post',
    'pre',
    'pro',
    'proto',
    'pseudo',
    'quasi',
    're',
    'self',
    'semi',
    'sub',
    'super',
    'trans',
    'tri',
    'ultra',
    'un',
    'under',
  ]),
};

function partsOf(t: WordToken, clitics: ReadonlySet<string>): TokenParts {
  let { word, from, to } = t;
  const lead = word.length > 1 && word.startsWith('-');
  if (lead) {
    word = word.slice(1);
    from++;
  }
  let trail: '' | '.' | '-' = '';
  const last = word[word.length - 1];
  if (word.length > 1 && (last === '.' || last === '-')) {
    trail = last;
    word = word.slice(0, -1);
    to--;
  }
  const core: Span = { word, from, to };
  const m = CLITIC_RE.exec(word);
  const base: Span = m && clitics.has(m[2]!) ? { word: m[1]!, from, to: from + m[1]!.length } : core;
  return { core, base, lead, trail };
}

/** `true` unless the word is too short, has digits, is an acronym or (with `ignoreIdentifiers`) camelCase. */
function plainWord(w: string, o: TokenOptions): boolean {
  if ([...w].length < 2 || /\p{Nd}/u.test(w)) return false;
  if (o.ignoreAllCaps && /^\p{Lu}{2,6}s?$/u.test(w)) return false; // acronyms, also in the plural (APIs)
  if (o.ignoreIdentifiers && /\p{Ll}\p{Lu}/u.test(w)) return false; // camelCase, iPhone, macOS
  return true;
}

function checkable(runText: string, t: WordToken, p: TokenParts, o: TokenOptions): boolean {
  if (/\p{Nd}/u.test(t.word) || !plainWord(p.base.word, o)) return false;
  const chunk = chunkAround(runText, t.from, t.to);
  if (CODE_CHARS.test(chunk) || (INNER_COLON.test(chunk) && !GENDER_COLON.test(chunk))) return false;
  if (o.ignoreIdentifiers) {
    if (DOTTED.test(chunk)) return false; // dotted.path, file.md, example.com
    if (/-/.test(chunk) && /\p{Nd}/u.test(chunk)) return false; // kebab-case-2
    if (IDENTIFIER_CHUNKS.some((re) => re.test(chunk))) return false;
  }
  // Units after a number: `20 µs`, `24 px`, `300 ms`.
  if (AFTER_NUMBER.test(runText.slice(Math.max(0, t.from - 2), t.from)) && ([...p.base.word].length <= 3 || UNITS.has(p.base.word))) return false;
  return true;
}

/**
 * `true` when a token should be spell-checked: not a single letter, number, acronym, identifier (camelCase,
 * `snake_case`, `kebab-case-2`, `dotted.name`, `dev:web`, a language tag, `--option`), path, address, file name or
 * unit after a number. Identifiers are recognised on the whole whitespace-delimited text around the token, since the
 * tokenizer splits `foo_bar`, `user@example.com`, `src/app.ts`, `#123` and `@mention` into words.
 */
export function isCheckableWord(runText: string, t: WordToken, o: TokenOptions): boolean {
  return checkable(runText, t, partsOf(t, new Set(CLITICS['*'])), o);
}

// ---------------------------------------------------------------------------------------------------------------
// spelling/misspelled and spelling/dictionary-missing

function projectWordSet(pc: PageContext, langs: readonly string[]): Set<string> {
  const out = new Set<string>();
  const add = (list: readonly string[] | undefined) => {
    for (const w of list ?? []) out.add(w);
  };
  add(pc.ctx.projectWords.get('*'));
  for (const l of new Set(langs)) {
    add(pc.ctx.projectWords.get(l));
    // A `[de]` section applies to de-DE, de-AT, …
    add(pc.ctx.projectWords.get(l.split('-')[0]!));
  }
  // Glossary terms are project vocabulary too.
  for (const t of pc.config.terminology) for (const part of t.use.split(/\s+/)) out.add(part);
  return out;
}

/** Hunspell-like acceptance of project words: exact, capitalized at a sentence start (`gitedit` → `Gitedit`), or in
 *  capitals (`GITEDIT`). A capitalized word is not accepted in lower case (`Kubernetes` rejects `kubernetes`). */
function projectMatcher(words: ReadonlySet<string>): (w: string) => boolean {
  const upper = new Set([...words].map((p) => p.toUpperCase()));
  return (w) => {
    if (w === '') return false;
    if (words.has(w)) return true;
    const lower = w[0]!.toLowerCase() + w.slice(1);
    if (lower !== w && words.has(lower)) return true;
    return w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase() && upper.has(w);
  };
}

/**
 * A case-only fix is safe for Autofix (CONTRACTS 3.2 ¹) when the dictionary spelling has mixed case (`github` →
 * `GitHub`, `javascript` → `JavaScript`, `macos` → `macOS`) and the word stands on its own. Plain capitalisation
 * (`grey` → `Grey`, `dir` → `Dir`: names and abbreviations) and capitals (`uk` → `UK`) are offered, not applied:
 * the lower-case word is often a different word the dictionary lacks. Inside `github-slugger` or `github.io` the word
 * is part of a name.
 */
function safeCaseFix(runText: string, s: Span, fixed: string): boolean {
  return /\p{Ll}\p{Lu}/u.test(fixed) && chunkAround(runText, s.from, s.to) === s.word;
}

/**
 * The Unicode scripts (ISO 15924 codes, as `\p{Script=…}` accepts them) a language is written in: the likely script of
 * `Intl.Locale#maximize` (`en` → Latn, `ru` → Cyrl, `el` → Grek, `ja` → Han + kana). Latin when it cannot be told.
 */
function scriptsOf(lang: string): readonly string[] {
  let script: string | undefined;
  try {
    script = new Intl.Locale(lang).maximize().script;
  } catch {
    script = undefined;
  }
  switch (script) {
    case undefined:
      return ['Latn'];
    case 'Jpan':
      return ['Hani', 'Hira', 'Kana'];
    case 'Kore':
      return ['Hang', 'Hani'];
    case 'Hans':
    case 'Hant':
      return ['Hani', 'Bopo'];
    default:
      return [script];
  }
}

const foreignCache = new Map<string, RegExp>();

/**
 * A letter in none of the scripts of `langs` (letters of no particular script, like `µ`, never count). Words with
 * such a letter are not checked: the page's dictionaries cannot spell them (a Chinese or Japanese clause has no spaces
 * and would be one "word", Cyrillic or Arabic words on an English page would all be "misspelled").
 */
function foreignLetter(langs: readonly string[]): RegExp {
  const key = langs.join(',');
  let re = foreignCache.get(key);
  if (!re) {
    const scripts = [...new Set(langs.flatMap(scriptsOf))];
    const known = (list: readonly string[]) => `(?![${[...list, 'Zyyy', 'Zinh'].map((s) => `\\p{Script=${s}}`).join('')}])\\p{L}`;
    try {
      re = new RegExp(known(scripts), 'u');
    } catch {
      re = new RegExp(known(['Latn']), 'u'); // a script code this engine does not know
    }
    if (foreignCache.size > 64) foreignCache.clear();
    foreignCache.set(key, re);
  }
  return re;
}

/** The parts of a word joined by `-` or `.` (German WORDCHARS), with offsets. */
function joinedParts(s: Span): Span[] {
  const out: Span[] = [];
  const re = /[^-.]+/g;
  for (let m = re.exec(s.word); m; m = re.exec(s.word)) out.push({ word: m[0], from: s.from + m.index, to: s.from + m.index + m[0].length });
  return out;
}

export function checkSpelling(pc: PageContext, glossaryRanges: readonly { from: number; to: number }[]): Finding[] {
  const engine = pc.ctx.spelling;
  const wantMissing = pc.enabled('spelling/dictionary-missing');
  const wantWords = pc.enabled('spelling/misspelled');
  if (!engine || (!wantMissing && !wantWords)) return [];
  const out: Finding[] = [];
  const langs = pageLanguages(pc);
  const dicts: SpellingDictionary[] = [];
  for (const lang of langs) {
    const d = engine.forLanguage(lang);
    if (d) {
      if (!dicts.includes(d)) dicts.push(d);
    } else if (wantMissing)
      out.push({
        rule: 'spelling/dictionary-missing',
        from: 0,
        to: 0,
        message: `Spelling is not checked: the ${languageName(lang)} dictionary (${lang}) is not installed.`,
        actions: ['install-dictionary', 'disable-rule'],
        data: { lang },
      });
  }
  if (!wantWords || dicts.length === 0) return out;

  const opts: TokenOptions = pc.config.spelling;
  const budget = { suggested: 0 };
  const page = spellingSet(pc, langs, dicts, budget);
  // F33: other installed languages a paragraph may be written in (the user's languages, the repository's language)
  const alternates = alternateDictionaries(pc, engine, langs, dicts);
  const alone = new Map<SpellingDictionary, SpellingSet>();
  const unions = new Map<SpellingDictionary, SpellingSet>();
  const setOf = (cache: Map<SpellingDictionary, SpellingSet>, d: SpellingDictionary, ls: readonly string[], ds: readonly SpellingDictionary[]): SpellingSet => {
    let set = cache.get(d);
    if (!set) cache.set(d, (set = spellingSet(pc, ls, ds, budget)));
    return set;
  };
  const overlapsGlossary = rangeSet(glossaryRanges);

  for (const block of pc.prose) {
    const words: { run: ProseRun; t: WordToken; p: TokenParts }[] = [];
    const misses: typeof words = [];
    for (const run of block.runs) {
      for (const t of tokenize(run.text, { wordChars: page.wordChars })) {
        if (page.foreign.test(t.word)) continue;
        const p = page.partsOf(t);
        if (!checkable(run.text, t, p, opts)) continue;
        words.push({ run, t, p });
        if (!page.correct(run, t, p)) misses.push({ run, t, p });
      }
    }
    if (misses.length === 0) continue;
    // A paragraph in another language: when an alternate language alone accepts more of its words than the page's
    // languages do, the paragraph is checked with both (it may still quote words of the page's language).
    let set = page;
    if (misses.length >= MIN_DETECTED && alternates.length > 0) {
      let best = words.length - misses.length;
      for (const d of alternates) {
        const own = d.lang.split(',');
        const a = setOf(alone, d, own, [d]);
        let accepted = 0;
        for (const w of words) if (a.correct(w.run, w.t, a.partsOf(w.t))) accepted++;
        if (accepted > best) {
          best = accepted;
          set = setOf(unions, d, [...langs, ...own], [...dicts, d]);
        }
      }
    }
    for (const { run, t, p: pageParts } of misses) {
      const p = set === page ? pageParts : set.partsOf(t);
      if (set !== page && set.correct(run, t, p)) continue;
      for (const s of set.rejected(p)) {
        const range = runSourceRange(run, s.from, s.to);
        if (overlapsGlossary(range.from, range.to)) continue;
        const fixes: Fix[] = [];
        if (isVerbatim(pc.text, run, s.from, s.to)) {
          const edit = (insert: string) => [{ from: range.from, to: range.to, insert }];
          const forced = [...new Set(set.dicts.map((d) => d.forcedCase(s.word)).filter((f): f is string => f !== null && f !== s.word))];
          if (forced.length === 1) fixes.push({ label: forced[0]!, edits: edit(forced[0]!), autofix: safeCaseFix(run.text, s, forced[0]!) });
          // An abbreviation's dictionary entry carries its dot (`usw.`): ask with the dot, insert without it.
          const dotted = s === p.base && p.base === p.core && p.trail === '.';
          for (const raw of set.suggest(dotted ? `${s.word}.` : s.word)) {
            if (fixes.length >= MAX_FIXES) break;
            const sug = dotted && raw.endsWith('.') ? raw.slice(0, -1) : raw;
            if (sug !== s.word && sug.trim() !== '' && !fixes.some((f) => f.label === sug)) fixes.push({ label: sug, edits: edit(sug), autofix: false });
          }
        }
        out.push({
          rule: 'spelling/misspelled',
          ...range,
          message: `Possible misspelling: “${s.word}” (${set.names})`,
          fixes,
          actions: SPELLING_ACTIONS,
          data: { word: s.word, lang: set.langData },
        });
      }
    }
  }
  return out;
}

/** Words of a paragraph the page's languages must reject before another language is considered for it (F33). */
const MIN_DETECTED = 2;

/**
 * Languages a paragraph of a page may be written in besides the page's own (F33, Q-46): the user's Settings languages
 * and the repository's `language`, when the page's languages do not include them. Only installed dictionaries are
 * used, and a missing one is never reported; the worker loads them with the page's (`prepare`).
 */
export function alternatePageLanguages(
  frontMatter: Readonly<Record<string, unknown>> | null | undefined,
  config: ChecksConfig,
  defaults: readonly string[],
): string[] {
  const own = new Set(resolvePageLanguages(frontMatter, config, defaults));
  const out: string[] = [];
  for (const l of [...defaults, ...(config.language ? [config.language] : [])]) {
    const tag = normalizeLangTag(l);
    if (tag !== null && !own.has(tag) && !out.includes(tag)) out.push(tag);
  }
  return out;
}

function alternateDictionaries(pc: PageContext, engine: SpellingEngine, langs: readonly string[], dicts: readonly SpellingDictionary[]): SpellingDictionary[] {
  if (!engine.installed) return [];
  const own = new Set(dicts.flatMap((d) => d.lang.split(',')));
  const out: SpellingDictionary[] = [];
  for (const tag of alternatePageLanguages(pc.frontMatter, pc.config, engine.defaultLanguages)) {
    if (langs.includes(tag)) continue;
    const d = engine.installed(tag);
    if (d && !dicts.includes(d) && !out.includes(d) && !d.lang.split(',').every((l) => own.has(l))) out.push(d);
  }
  return out;
}

/** The spelling of one set of dictionaries on a page: verdicts, rejected parts and suggestions, cached per word. */
interface SpellingSet {
  readonly dicts: readonly SpellingDictionary[];
  readonly wordChars: string;
  /** A letter of a script none of the languages is written in. */
  readonly foreign: RegExp;
  /** Message text (`German, English`) and `Problem.data.lang` (`de-DE,en-US`). */
  readonly names: string;
  readonly langData: string;
  partsOf(t: WordToken): TokenParts;
  correct(run: ProseRun, t: WordToken, p: TokenParts): boolean;
  /** The words to report for a rejected token: the rejected parts of a hyphenated compound, else the word itself. */
  rejected(p: TokenParts): Span[];
  suggest(word: string): readonly string[];
}

function spellingSet(pc: PageContext, langs: readonly string[], dicts: readonly SpellingDictionary[], budget: { suggested: number }): SpellingSet {
  const dictLangs = dicts.flatMap((d) => d.lang.split(','));
  const foreign = foreignLetter(dictLangs);
  const primaries = new Set([...langs, ...dictLangs].map((l) => l.split('-')[0]!.toLowerCase()));
  const wordChars = [...new Set(dicts.flatMap((d) => [...d.wordChars]))].join('');
  const clitics = new Set([...primaries].flatMap((l) => CLITICS[l] ?? []).concat(CLITICS['*']!));
  const prefixes = new Set([...primaries].flatMap((l) => [...(HYPHEN_PREFIXES[l] ?? [])]));
  const inProject = projectMatcher(projectWordSet(pc, [...langs, ...dictLangs]));
  const verdicts = new Map<string, boolean>();
  const suggestions = new Map<string, readonly string[]>();
  const opts: TokenOptions = pc.config.spelling;
  const accepts = (w: string): boolean => w !== '' && (inProject(w) || dicts.some((d) => d.check(w)));
  /** A part of a joined word: not a plain word (a letter, an acronym, a number), a correct word, or an English prefix
   *  before a hyphen (`pre-`). */
  const partOk = (w: string, beforeHyphen: boolean): boolean => !plainWord(w, opts) || accepts(w) || (beforeHyphen && prefixes.has(w.toLowerCase()));
  const hyphenAfter = (s: Span, part: Span): boolean => s.word[part.to - s.from] === '-';

  return {
    dicts,
    wordChars,
    foreign,
    names: [...new Set(dicts.map((d) => languageName(d.lang)))].join(', '),
    langData: dicts.map((d) => d.lang).join(','),
    partsOf: (t) => partsOf(t, clitics),
    correct(run, t, p) {
      const next = run.text[t.to] ?? '';
      const hyphenWord = next === '-' && /\p{L}/u.test(run.text[t.to + 1] ?? '');
      const key = `${t.word}\u0000${next === '.' ? '.' : ''}${hyphenWord ? '-' : ''}`;
      let ok = verdicts.get(key);
      if (ok !== undefined) return ok;
      ok =
        accepts(t.word) ||
        // A dot or hyphen the dictionary does not know (sentence end, `Haus-` in "Haus- und Gartenarbeit").
        (p.core.word !== t.word && accepts(p.core.word)) ||
        // A compound tail (`-laken` in "Bettdecken und -laken") is the noun in lower case.
        (p.lead && accepts(capitalize(p.core.word))) ||
        // Abbreviations when `.` is not a word character (English `etc.`); truncated words before a hyphen.
        (p.trail === '' && (next === '.' || next === '-') && accepts(p.core.word + next)) ||
        // Clitics: `geht’s`, `Electron's`.
        (p.base !== p.core && accepts(p.base.word)) ||
        // English prefixes: `pre-commit`, `re-run`.
        (hyphenWord && p.trail === '' && prefixes.has(p.core.word.toLowerCase()));
      // BREAK: words joined by `-` or `.` are correct when every part is.
      if (!ok && /[-.]/.test(p.base.word)) {
        const parts = joinedParts(p.base);
        ok = parts.length > 1 && parts.every((part) => partOk(part.word, hyphenAfter(p.base, part)));
      }
      verdicts.set(key, ok);
      return ok;
    },
    rejected(p) {
      if (p.base.word.includes('-')) {
        const parts = joinedParts(p.base);
        const bad = parts.filter((part) => !partOk(part.word, hyphenAfter(p.base, part)));
        if (parts.length > 1 && bad.length > 0) return bad;
      }
      return [p.base];
    },
    suggest(word) {
      let list = suggestions.get(word);
      if (list === undefined) {
        if (budget.suggested >= MAX_SUGGESTED_WORDS) return [];
        budget.suggested++;
        const merged: string[] = [];
        for (const d of dicts) for (const s of d.suggest(word, MAX_FIXES)) if (!merged.includes(s)) merged.push(s);
        list = merged;
        suggestions.set(word, list);
      }
      return list;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// spelling/repeated-word

/**
 * Words that are never correct twice in a row, per primary language (lower case): only their doubles are removed by
 * Autofix. Others are reported with the fix offered, since they can be correct ("had had", "that that", "what it is
 * is", "log in in the menu", German "ein ein Jahr altes Kind", "Der der Frau gehörende Hund", separable particles like
 * "kommst du mit mit dem Auto"). Pages without a language use the English list; other languages have none.
 */
const NEVER_TWICE: Readonly<Record<string, ReadonlySet<string>>> = {
  en: new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'with', 'for', 'from']),
  de: new Set(['und', 'oder', 'für', 'von', 'im', 'am', 'ins', 'zum', 'zur', 'vom', 'beim']),
};
/** German personal pronouns that are correct twice in most places they occur ("ob sie sie mag", "Haben Sie sie
 *  gesehen?", "weil ihr ihr helft", "hat es es geschafft"): not reported. */
const GERMAN_PRONOUNS = new Set(['sie', 'ihr', 'es']);
/** German articles: correct twice as relative pronoun or pronoun + article ("…, die die Tür öffnet", "dass das das
 *  Problem ist", "mit der der Mann spricht"). */
const GERMAN_ARTICLES = new Set(['der', 'die', 'das', 'den', 'dem', 'des']);
/** Words after which a German article pair is correct: subordinating conjunctions and relative words (verb-final
 *  clauses: "dass das das Problem ist") and prepositions ("…, mit der der Mann spricht"). A comma counts too. */
const GERMAN_BEFORE_PAIR: ReadonlySet<string> = new Set([
  'dass',
  'daß',
  'ob',
  'weil',
  'wenn',
  'als',
  'da',
  'damit',
  'obwohl',
  'obgleich',
  'falls',
  'sodass',
  'sodaß',
  'nachdem',
  'bevor',
  'ehe',
  'während',
  'seit',
  'seitdem',
  'bis',
  'indem',
  'sobald',
  'solange',
  'sofern',
  'soweit',
  'wie',
  'wo',
  'wohin',
  'woher',
  'womit',
  'wobei',
  'wodurch',
  'worauf',
  'worüber',
  'was',
  'wer',
  'wen',
  'wem',
  'warum',
  'weshalb',
  'wieso',
  'weswegen',
  'mit',
  'von',
  'zu',
  'bei',
  'nach',
  'aus',
  'in',
  'an',
  'auf',
  'für',
  'über',
  'unter',
  'vor',
  'hinter',
  'neben',
  'zwischen',
  'durch',
  'gegen',
  'ohne',
  'um',
  'wegen',
  'trotz',
]);
const SOURCE_GAP = /^[ \t]*(?:\n[ \t>]*)?$/;

export function checkRepeatedWords(pc: PageContext): Finding[] {
  if (!pc.enabled('spelling/repeated-word')) return [];
  const langs = pageLanguages(pc);
  const primaries = langs.length > 0 ? [...new Set(langs.map((l) => l.split('-')[0]!.toLowerCase()))] : ['en'];
  const german = primaries.includes('de');
  const neverTwice = new Set(primaries.flatMap((l) => [...(NEVER_TWICE[l] ?? [])]));
  const out: Finding[] = [];
  for (const block of pc.prose) {
    for (const run of block.runs) {
      const tokens = tokenize(run.text, { wordChars: '' });
      for (let i = 1; i < tokens.length; i++) {
        const a = tokens[i - 1]!;
        const b = tokens[i]!;
        const lower = a.word.toLowerCase();
        if (lower !== b.word.toLowerCase() || /\p{Nd}/u.test(a.word)) continue;
        if (!/^[ \t]+$/.test(run.text.slice(a.to, b.from))) continue;
        // Part of a hyphenated compound: "ein Ein-Euro-Stück" is no repeated word.
        if (/^-[\p{L}\p{N}]/u.test(run.text.slice(b.to, b.to + 2)) || /[\p{L}\p{N}]-$/u.test(run.text.slice(Math.max(0, a.from - 2), a.from))) continue;
        if (!isVerbatim(pc.text, run, a.from, a.to) || !isVerbatim(pc.text, run, b.from, b.to)) continue;
        const ra = runSourceRange(run, a.from, a.to);
        const rb = runSourceRange(run, b.from, b.to);
        if (!SOURCE_GAP.test(pc.text.slice(ra.to, rb.from))) continue; // markup or a line-ending hyphen in between
        if (german && GERMAN_PRONOUNS.has(lower)) continue;
        if (german && GERMAN_ARTICLES.has(lower)) {
          const prev = tokens[i - 2];
          const gap = run.text.slice(prev ? prev.to : 0, a.from);
          if (gap.includes(',') || (prev && /^\s+$/.test(gap) && GERMAN_BEFORE_PAIR.has(prev.word.toLowerCase()))) continue;
        }
        out.push({
          rule: 'spelling/repeated-word',
          from: ra.from,
          to: rb.to,
          message: `Repeated word: “${a.word} ${b.word}”`,
          // Autofix removes only words that are never correct twice. In a heading the fix changes the anchor (links to
          // it would break): offered, but not applied by Autofix.
          fixes: [
            {
              label: `Remove the second “${b.word}”`,
              edits: [{ from: ra.to, to: rb.to, insert: '' }],
              autofix: block.kind !== 'heading' && neverTwice.has(lower),
            },
          ],
          actions: DEFAULT_ACTIONS,
          data: { word: b.word },
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// terms/glossary

/** Heading anchors are lower-cased slugs: a change of letter case only keeps the anchor (and links to it). */
const sameAnchor = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Where the spellings to avoid stand in a text (review round 3, P3 of the review of its fixes).
 *
 * `terminology` is the repository's text. Each spelling used to become a regular expression of its own (about a
 * millisecond to compile, and each ran over every page), so a file of 36,000 spellings stopped the checks for 43 s in
 * one piece. Now the spellings of a config are sorted once, and a text is walked once: at every place a spelling may
 * begin, the spellings that go on like the text are narrowed down character by character with a binary search. The
 * time for a text does not grow with the number of spellings (only with its logarithm).
 *
 * What matches is what the regular expressions matched: a spelling in lower case in any letter case (the letters a
 * case-insensitive regular expression with the `u` flag takes as the same, {@link foldCase}), another one exactly;
 * any white space where the spelling has some; and no letter, mark, digit or `_` right before or after it.
 */

/** A spelling to avoid, as it is looked for: its words joined by one space, folded when it matches in any letter case. */
interface Term {
  readonly text: string;
  readonly use: string;
  /** Its place among all spellings of the config: for two hits at the same place the earlier entry counts. */
  readonly order: number;
}

interface TermIndex {
  /** Sorted by `text` (UTF-16 units). */
  readonly exact: readonly Term[];
  readonly folded: readonly Term[];
}

/** A spelling found in a text. */
export interface TermHit {
  readonly at: number;
  readonly len: number;
  /** The text as written. */
  readonly text: string;
  readonly use: string;
  readonly order: number;
}

/**
 * The letters a case-insensitive regular expression (`iu`) takes as the same although their lower-case forms differ:
 * each with the letter it is folded to. `test/terminology.test.ts` holds this table against the regular expressions
 * of the engine for every character that has an upper or lower case.
 */
const FOLD_VARIANTS: Readonly<Record<string, string>> = {
  '\u017f': 's',
  '\u00b5': '\u03bc',
  '\u0345': '\u03b9',
  '\u1fbe': '\u03b9',
  '\u1fd3': '\u0390',
  '\u1fe3': '\u03b0',
  '\u03d0': '\u03b2',
  '\u03f5': '\u03b5',
  '\u03d1': '\u03b8',
  '\u03f0': '\u03ba',
  '\u03d6': '\u03c0',
  '\u03f1': '\u03c1',
  '\u03c2': '\u03c3',
  '\u03d5': '\u03c6',
  '\u1c80': '\u0432',
  '\u1c81': '\u0434',
  '\u1c82': '\u043e',
  '\u1c83': '\u0441',
  '\u1c84': '\u0442',
  '\u1c85': '\u0442',
  '\u1c86': '\u044a',
  '\u1c87': '\u0463',
  '\u1c88': '\ua64b',
  '\u1e9b': '\u1e61',
  '\ufb05': '\ufb06',
};
const FOLD_VARIANT = new RegExp(`[${Object.keys(FOLD_VARIANTS).join('')}]`, 'g');

/**
 * `text` with every letter in the form that stands for all its cases: two texts match in any letter case exactly when
 * their folded forms are equal. The result has the length of `text`, so an offset into one is an offset into the other.
 */
export function foldCase(text: string): string {
  let lower = text.toLowerCase();
  if (lower.length !== text.length) {
    // A capital I with a dot becomes two characters in lower case: it stays as it is (no other letter matches it).
    lower = '';
    for (const ch of text) {
      const l = ch.toLowerCase();
      lower += l.length === ch.length ? l : ch;
    }
  }
  return lower.replace(FOLD_VARIANT, (c) => FOLD_VARIANTS[c]!);
}

const termIndexCache = new WeakMap<object, TermIndex>();

function termIndex(terminology: readonly { readonly use: string; readonly avoid: readonly string[] }[]): TermIndex {
  let index = termIndexCache.get(terminology);
  if (index) return index;
  const exact: Term[] = [];
  const folded: Term[] = [];
  let order = 0;
  for (const t of terminology) {
    for (const avoid of t.avoid) {
      const text = avoid.trim().split(/\s+/).join(' ');
      const term = order++;
      if (text === '') continue;
      // All-lowercase entries match in any letter case, others exactly.
      if (avoid === avoid.toLowerCase()) folded.push({ text: foldCase(text), use: t.use, order: term });
      else exact.push({ text, use: t.use, order: term });
    }
  }
  const byText = (a: Term, b: Term) => (a.text < b.text ? -1 : a.text > b.text ? 1 : a.order - b.order);
  index = { exact: exact.sort(byText), folded: folded.sort(byText) };
  termIndexCache.set(terminology, index);
  return index;
}

/** What `\s` of a regular expression matches. */
function isSpaceUnit(c: number): boolean {
  if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) return true;
  if (c < 0xa0) return false;
  return (
    c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

const WORD_RUNS = /[\p{L}\p{M}\p{N}_]+/gu;

/** The first term of `terms[lo..hi)` whose character at `depth` is `unit` or more (`more`: more than `unit`). */
function boundOf(terms: readonly Term[], lo: number, hi: number, depth: number, unit: number, more: boolean): number {
  let low = lo;
  let high = hi;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const c = terms[mid]!.text.charCodeAt(depth);
    if (more ? c <= unit : c < unit) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Every place in `text` where a spelling to avoid stands, for all spellings of `terminology`: sorted by place, the
 * longer one first, then the earlier entry. One spelling is not found again inside its own hit (as a regular
 * expression goes on after its match); hits of different spellings may overlap, and the caller takes the first.
 */
export function findTerms(text: string, terminology: readonly { readonly use: string; readonly avoid: readonly string[] }[]): TermHit[] {
  const index = termIndex(terminology);
  const hits: TermHit[] = [];
  const length = text.length;
  if (length === 0 || (index.exact.length === 0 && index.folded.length === 0)) return hits;
  // 1 for every UTF-16 unit of a letter, mark, digit or `_`: a spelling begins after and ends before a unit without.
  const word = new Uint8Array(length + 1);
  for (const run of text.matchAll(WORD_RUNS)) word.fill(1, run.index, run.index + run[0].length);
  /** Whether a spelling may begin or end between the units `at - 1` and `at`: not inside a pair of surrogates. */
  const between = (at: number) => at <= 0 || at >= length || (text.charCodeAt(at) & 0xfc00) !== 0xdc00 || (text.charCodeAt(at - 1) & 0xfc00) !== 0xd800;

  const walk = (terms: readonly Term[], inText: string, free: Int32Array, start: number) => {
    let lo = 0;
    let hi = terms.length;
    let depth = 0;
    let at = start;
    for (;;) {
      // The terms that end here are the first of the range: every other one is longer.
      while (lo < hi && terms[lo]!.text.length === depth) {
        if (depth > 0 && word[at] === 0 && between(at) && start >= free[lo]!) {
          free[lo] = at;
          hits.push({ at: start, len: at - start, text: text.slice(start, at), use: terms[lo]!.use, order: terms[lo]!.order });
        }
        lo++;
      }
      if (lo >= hi || at >= length) return;
      let unit = inText.charCodeAt(at++);
      if (isSpaceUnit(unit)) {
        // Any white space stands for the one space between two words of a spelling.
        unit = 0x20;
        while (at < length && isSpaceUnit(inText.charCodeAt(at))) at++;
      }
      lo = boundOf(terms, lo, hi, depth, unit, false);
      hi = boundOf(terms, lo, hi, depth, unit, true);
      depth++;
    }
  };

  const folded = index.folded.length > 0 ? foldCase(text) : '';
  const freeExact = new Int32Array(index.exact.length);
  const freeFolded = new Int32Array(index.folded.length);
  for (let i = 0; i < length; i++) {
    if ((i > 0 && word[i - 1] === 1) || !between(i) || isSpaceUnit(text.charCodeAt(i))) continue;
    if (index.exact.length > 0) walk(index.exact, text, freeExact, i);
    if (index.folded.length > 0) walk(index.folded, folded, freeFolded, i);
  }
  return hits.sort((a, b) => a.at - b.at || b.len - a.len || a.order - b.order);
}

export function checkGlossary(pc: PageContext): Finding[] {
  if (!pc.enabled('terms/glossary') || pc.config.terminology.length === 0) return [];
  const found: { from: number; to: number; finding: Finding; use: string }[] = [];
  for (const block of pc.prose) {
    for (const run of block.runs) {
      let end = -1;
      for (const h of findTerms(run.text, pc.config.terminology)) {
        if (h.at < end) continue;
        // Not inside a domain, path, email or identifier written as text (`github.com`, `docs/github/x`).
        const chunk = chunkAround(run.text, h.at, h.at + h.len);
        if (CODE_CHARS.test(chunk) || DOTTED.test(chunk)) continue;
        const replacement = /^\p{Lu}/u.test(h.text) && /^\p{Ll}/u.test(h.use) ? capitalize(h.use) : h.use;
        if (h.text === h.use || h.text === replacement) continue;
        end = h.at + h.len;
        const range = runSourceRange(run, h.at, h.at + h.len);
        const fixes: Fix[] = isVerbatim(pc.text, run, h.at, h.at + h.len)
          ? [
              {
                label: `Change to ${replacement}`,
                edits: [{ from: range.from, to: range.to, insert: replacement }],
                autofix: block.kind !== 'heading' || sameAnchor(h.text, replacement),
              },
            ]
          : [];
        found.push({
          ...range,
          use: h.use,
          finding: {
            rule: 'terms/glossary',
            ...range,
            message: `Write “${h.use}”, as set in the project glossary.`,
            fixes,
            actions: DEFAULT_ACTIONS,
            data: { word: h.text },
          },
        });
      }
    }
  }
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.use, (counts.get(f.use) ?? 0) + 1);
  return found.map((f) => {
    const count = counts.get(f.use)!;
    const actions: readonly ProblemAction[] = count > 1 ? ['apply-all-on-page', ...DEFAULT_ACTIONS] : DEFAULT_ACTIONS;
    return { ...f.finding, actions, data: { ...f.finding.data, count } };
  });
}
