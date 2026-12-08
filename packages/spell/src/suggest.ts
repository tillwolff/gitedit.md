/**
 * Suggestions (FR-CHECK-12, D-33): Hunspell 1.7's `suggest()` (`hunspell.cxx` `suggest_internal` and `suggestmgr.cxx`)
 * on top of our checker, followed by a final ranking.
 *
 * 1. Case fixes ({@link caseFixes}: `github` -> `GitHub`, German `haus` -> `Haus`) come first. A case fix that is only
 *    a compound (`wiederrum` -> `Wiederrum`) is ranked like an edit instead, and is never a forced case.
 * 2. Hunspell's case variants of the word (INITCAP: the word and its lowercase form; ALLCAP: lowercase and capitalised;
 *    mixed case: several), each through the edit phases, in Hunspell's order: uppercase, REP (with `^`/`$` anchors and
 *    multi-word replacements such as `alot` -> `a lot`, plus the `ph:` fields of the `.dic`), MAP, swapped neighbours,
 *    long swaps, KEY neighbours and uppercase letters, extra letter, missing letter (TRY), moved letter, wrong letter
 *    (TRY), doubled pair, two words (dictionary word pairs first; NOSPLITSUGS). Candidates are checked like Hunspell's
 *    `checkword` (case-sensitive; never NOSUGGEST, FORBIDDENWORD, SUBSTANDARD, ONLYINCOMPOUND or NEEDAFFIX roots); a
 *    second pass accepts compounds (any number of parts, so typos in long German compounds are fixed) unless REP, MAP
 *    or a case change found something; Hunspell's default limit of three compound suggestions applies only when the
 *    `.aff` sets MAXCPDSUGS. Additions: when one REP replacement finds nothing, two are tried (`Groesse` ->
 *    `Größe`); a lowercase word also tries its capitalised form, keeping the dictionary's capitalisation (German nouns:
 *    `strasse` -> `Straße`, names: `amercia` -> `America`).
 * 3. A word with dashes gets suggestions for its first misspelled part (`US-Wirtschft` -> `US-Wirtschaft`); the same
 *    for the other one-character BREAK patterns (German `.`: `z.b.` -> `z.B.`), and when the first misspelled part has
 *    no suggestion that makes a correct word, the next one is tried. The suggestions for the parts share the time
 *    limits of the whole call (one edit deadline, one n-gram budget).
 * 4. The n-gram phase over dictionary roots and their affixed forms ({@link ngramSuggest}) when fewer than `max`
 *    suggestions were found and `ngram` is not `false`, bounded by `timeBudgetMs`. Guesses Hunspell's MAXDIFF rule
 *    drops are still offered when they are within two edits (not with ONLYMAXDIFF); n-gram suggestions far from the
 *    misspelling are dropped.
 * 5. Hunspell's output case: capitalised for capitalised input, uppercase for all-caps input (`ß` becomes `SS` with
 *    CHECKSHARPS); trailing dots of the input kept; every suggestion verified with `checkExact()` (no diacritic
 *    folding); duplicates removed; forms of truncated compounds (`-laken`, also as a word of a two-word suggestion:
 *    `Lkw -fahrer`) and doubled separators (`Lkw--fahrer`) only for input that has them ({@link strayForm}).
 * 6. Final order: by a frequency-free cost (weighted edit distance with keyboard proximity, `suggest-rank.ts`, minus a
 *    bonus when the suggestion sounds like the misspelling, `suggest-phonetic.ts`), ties in Hunspell's order; OCONV.
 */
import type { AffData, RepEntry } from './aff';
import { ALLCAP, HUHCAP, HUHINITCAP, INITCAP, NOCAP } from './casing';
import type { Checker } from './checker';
import { SPELL_COMPOUND, SPELL_ORIGCAP } from './compound';
import type { PhoneticField, WordStore } from './dic';
import { EMPTY_FLAGS, hasFlag } from './flags';
import { CandidateChecker, joinsFreely } from './suggest-check';
import {
  doubledTwoChars,
  extraChar,
  forgottenChar,
  keyboardChars,
  longSwapChars,
  mapRelated,
  movedChar,
  swapChars,
  wrongChar,
  type Emit,
} from './suggest-edits';
import { buildNgramIndex, DEFAULT_MAX_NGRAM_SUGS, ngramSuggest, type NgramIndex } from './suggest-ngram';
import { phoneticKeyFor } from './suggest-phonetic';
import { PartIndex } from './suggest-span';
import { buildRankModel, QWERTY_KEY, QWERTZ_KEY, suggestionCost, type RankModel } from './suggest-rank';

export interface SuggestOptions {
  /** At most this many suggestions (default {@link DEFAULT_MAX_SUGGESTIONS}). */
  readonly max?: number;
  /**
   * Time budget of the n-gram phase in ms (default {@link DEFAULT_NGRAM_BUDGET_MS}); shared with the suggestions for the
   * parts of a dashed word.
   */
  readonly timeBudgetMs?: number;
  /** `false`: the edit phases only — the quick mode of whole-repository runs ({@link QUICK_SUGGEST_OPTIONS}). */
  readonly ngram?: boolean;
}

export const DEFAULT_MAX_SUGGESTIONS = 8;
export const DEFAULT_NGRAM_BUDGET_MS = 80;
/** Quick suggestions (no n-gram phase): what the checks use for every misspelled word of a run. */
export const QUICK_SUGGEST_OPTIONS: SuggestOptions = Object.freeze({ ngram: false });
/**
 * Safety net for the edit phases of one `suggest()` call, the suggestions for the parts of a dashed word included
 * (Hunspell has time limits too); ordinary words need a few milliseconds.
 */
export const EDIT_TIME_LIMIT_MS = 250;

/**
 * Hunspell MAXSUGGESTION (15): the phases collect at most this many candidates — more than shown, for the ranking; at
 * least twice `max`. For every `max` up to {@link DEFAULT_MAX_SUGGESTIONS} the work is the same, so a smaller `max`
 * returns a prefix of the default list.
 */
const MIN_COLLECT = 2 * DEFAULT_MAX_SUGGESTIONS;
/** Bound of the MAP combinations (Hunspell uses a timer). */
const MAP_LIMIT = 2000;
/** Bound of the two-REP combinations. */
const REP_PAIR_LIMIT = 1500;
/**
 * Extra cost of an edited suggestion that is capitalised although the input is lowercase (a second, small error
 * besides the edit: at equal distance the lowercase word wins), and of one in capitals or mixed case (an acronym is
 * rarely meant for a lowercase typo: `tge` -> `the`, not `GTE`). Pure case fixes are not affected.
 */
const CASE_CHANGE_COST = 0.1;
const CASE_CHANGE_ACRONYM_COST = 0.6;
/** Cost of a case fix that is only a compound (`wiederrum` -> `Wiederrum`): about a typical-fault replacement. */
const COMPOUND_CASE_FIX_COST = 0.6;
/** A word that is correct only as a compound is less likely than a dictionary word at the same distance. */
const COMPOUND_COST = 0.15;
/** Bonus for a suggestion with the same phonetic key as the misspelling (a tie-breaker between equal edits). */
const PHONETIC_BONUS = 0.1;
/** n-gram guesses Hunspell would drop are offered up to this cost (about two edits). */
const NGRAM_EXTRA_MAX_COST = 2;
/**
 * n-gram suggestions further than this from the misspelling are dropped (no suggestion is better than an unrelated
 * word): 2.5, or 0.3 per letter for long words.
 */
function ngramMaxCost(length: number): number {
  return Math.max(2.5, 0.3 * length);
}

export interface SuggestContext {
  readonly lang: string;
  readonly aff: AffData;
  readonly store: WordStore;
  readonly checker: Checker;
  readonly phonetic: readonly PhoneticField[];
  /** Lazily built data of the suggestion phases (n-gram index, ranking model, REP with `ph:` rules). */
  readonly suggestData: SuggestData;
  /**
   * The speller's `check` (with its input normalisation) without diacritic folding: candidates are the dictionary's
   * own spellings (`cafe`, never `café` for an English dictionary that folds).
   */
  checkExact(word: string): boolean;
  /** Dictionary words whose lowercase form is `lower` (only words containing capitals; suggestable entries only). */
  caseVariants(lower: string): readonly string[];
}

const now: () => number = typeof performance !== 'undefined' && typeof performance.now === 'function' ? () => performance.now() : () => Date.now();

/** `true` for German dictionaries (QWERTZ keyboard, capitalised nouns). */
export function isGermanLang(lang: string | undefined): boolean {
  if (!lang) return false;
  const primary = lang.toLowerCase().split(/[-_+]/)[0];
  return primary === 'de' || primary === 'gsw';
}

/** Per-speller data of the suggestion phases, built on first use. */
export class SuggestData {
  private index: NgramIndex | null = null;
  private parts: PartIndex | null = null;
  private repTable: readonly RepEntry[] | null = null;
  private model: RankModel | null = null;
  private keyCps: readonly string[] | null = null;
  private tryCps: readonly string[] | null = null;
  private isGerman: boolean | undefined;
  private phoneticKey: ((word: string) => string) | null | undefined;

  /** Only stores the speller: it may be created while the speller is being constructed. */
  constructor(private readonly ctx: SuggestContext) {}

  /** A German dictionary (by the speller's language or the `.aff` LANG). */
  get german(): boolean {
    return (this.isGerman ??= isGermanLang(this.ctx.lang) || isGermanLang(this.ctx.aff.lang));
  }

  /** Runtime words were added or removed: the n-gram and part indexes are rebuilt on next use. */
  wordsChanged(): void {
    this.index = null;
    this.parts = null;
  }

  /** KEY rows: the `.aff` KEY, else QWERTZ for German and Hunspell's QWERTY default otherwise. */
  get key(): string {
    const aff = this.ctx.aff;
    if (aff.keyGiven) return aff.key;
    return this.german ? QWERTZ_KEY : QWERTY_KEY;
  }

  keyChars(): readonly string[] {
    return (this.keyCps ??= Array.from(this.key));
  }

  tryChars(): readonly string[] {
    return (this.tryCps ??= Array.from(this.ctx.aff.tryChars));
  }

  /** The REP table followed by the rules Hunspell derives from `ph:` fields. */
  reps(): readonly RepEntry[] {
    return (this.repTable ??= [...this.ctx.aff.rep, ...phoneticReps(this.ctx, this.german)]);
  }

  rankModel(): RankModel {
    const casing = this.ctx.checker.casing;
    return (this.model ??= buildRankModel(this.key, !this.ctx.aff.keyGiven, this.reps(), (s) => casing.lower(s), this.german));
  }

  ngramIndex(): NgramIndex {
    return (this.index ??= buildNgramIndex(this.ctx));
  }

  /** The length bound of the candidate checks ({@link PartIndex}). */
  partIndex(): PartIndex {
    return (this.parts ??= new PartIndex(this.ctx.aff, this.ctx.store));
  }

  /** Phonetic key of the language (English Metaphone, German Kölner Phonetik), `null` for other languages. */
  phonetic(): ((word: string) => string) | null {
    if (this.phoneticKey === undefined) this.phoneticKey = phoneticKeyFor(this.ctx.lang) ?? phoneticKeyFor(this.ctx.aff.lang);
    return this.phoneticKey;
  }
}

/**
 * Hunspell's REP rules from `ph:` fields (`hashmgr.cxx`): `ph:pattern` maps the pattern to the word; `ph:pat*` strips
 * the last letter of both (a stem rule); `ph:pattern->replacement` maps to another form. A capitalised word also gets
 * the capitalised pattern (and, in German, the lowercase word).
 */
function phoneticReps(ctx: SuggestContext, german: boolean): RepEntry[] {
  const casing = ctx.checker.casing;
  const out: RepEntry[] = [];
  const add = (pattern: string, replacement: string) => {
    if (pattern !== '' && replacement !== '') out.push({ pattern, out: [replacement, '', '', ''] });
  };
  for (const { word, ph } of ctx.phonetic) {
    let pattern = ph;
    let part = word;
    if (pattern.endsWith('*')) {
      const p = Array.from(pattern.slice(0, -1));
      const w = Array.from(word);
      if (p.length < 2 || w.length < 2) continue;
      pattern = p.slice(0, -1).join('');
      part = w.slice(0, -1).join('');
    } else {
      const arrow = pattern.indexOf('->');
      if (arrow > 0) {
        part = pattern.slice(arrow + 2);
        pattern = pattern.slice(0, arrow);
      }
    }
    if (casing.capType(word) === INITCAP && casing.capType(pattern) === NOCAP) {
      if (german) add(pattern, casing.lower(part));
      add(casing.initCap(pattern), part);
    }
    add(pattern, part);
  }
  return out;
}

/** Ranked suggestions, best first. */
export function suggest(ctx: SuggestContext, word: string, o: SuggestOptions = {}): string[] {
  const max = clampMax(o.max);
  if (max === 0 || word === '' || ctx.checkExact(word)) return [];
  const budget = o.timeBudgetMs ?? DEFAULT_NGRAM_BUDGET_MS;
  const limits: Limits = { deadline: now() + EDIT_TIME_LIMIT_MS, ngramMs: Number.isNaN(budget) ? DEFAULT_NGRAM_BUDGET_MS : Math.max(0, budget) };
  return suggestRanked(ctx, word, o, max, limits, false);
}

/**
 * Time limits of one {@link suggest} call. The suggestions for the parts of a dashed word (nested runs) share them, so
 * a token with many misspelled parts costs no more than one word.
 */
interface Limits {
  /** The edit phases stop at this time ({@link EDIT_TIME_LIMIT_MS} after the call started). */
  readonly deadline: number;
  /** What is left of `timeBudgetMs` for the n-gram root scans. */
  ngramMs: number;
}

function clampMax(max: number | undefined): number {
  const m = Math.floor(max ?? DEFAULT_MAX_SUGGESTIONS);
  return Number.isFinite(m) ? Math.max(0, m) : DEFAULT_MAX_SUGGESTIONS;
}

const TYPOGRAPHIC_APOSTROPHE = '’';

/** Output form of a suggestion: OCONV, and the input's typographic apostrophe when the dictionary uses `'`. */
function output(ctx: SuggestContext, s: string, input: string): string {
  let r = ctx.aff.oconv.convert(s);
  if (input.includes(TYPOGRAPHIC_APOSTROPHE) && !input.includes("'")) r = r.replaceAll("'", TYPOGRAPHIC_APOSTROPHE);
  return r;
}

/** The input split for the phases: ICONV applied, IGNORE characters removed, trailing dots apart. */
function prepare(ctx: SuggestContext, word: string): { readonly base: string; readonly dots: string } {
  const aff = ctx.aff;
  let w = aff.iconv.convert(word);
  // like check(): the typographic apostrophe is `'` for dictionaries without an ICONV rule for it
  if (w.includes(TYPOGRAPHIC_APOSTROPHE) && !aff.iconv.maps(TYPOGRAPHIC_APOSTROPHE)) w = w.replaceAll(TYPOGRAPHIC_APOSTROPHE, "'");
  if (aff.ignore !== '') w = Array.from(w, (c) => (aff.ignore.includes(c) ? '' : c)).join('');
  let end = w.length;
  while (end > 0 && w.charCodeAt(end - 1) === 0x2e) end--;
  let start = 0;
  while (start < end && w.charCodeAt(start) === 0x20) start++;
  return { base: w.slice(start, end), dots: w.slice(end) };
}

interface CaseCandidate {
  /** The fix without the input's trailing dots. */
  readonly text: string;
  /** Accepted only as a compound (or across BREAK points). */
  readonly compound: boolean;
}

/** Case variants of the input that are correct (internal form, without trailing dots). */
function caseCandidates(ctx: SuggestContext, word: string): CaseCandidate[] {
  if (ctx.checkExact(word)) return [];
  const { base, dots } = prepare(ctx, word);
  if (base === '') return [];
  const casing = ctx.checker.casing;
  const lower = casing.lower(base);
  const initCap = casing.initCap(lower);
  // dictionary casing first, then the form closest to the input: capitalised when it starts with a capital
  const startsUpper = base !== casing.initSmall(base);
  const candidates = [...ctx.caseVariants(lower), ...(startsUpper ? [initCap, lower] : [lower, initCap])];
  const out: CaseCandidate[] = [];
  const noSuggest = ctx.aff.flags.noSuggest;
  for (const c of candidates) {
    if (c === base || out.some((x) => x.text === c)) continue;
    // NOSUGGEST roots (vulgar words) are correct but never suggested, also in their affixed and recased forms
    if (!ctx.checkExact(c + dots) || hasFlag(ctx.checker.lastHit?.entry.flags ?? EMPTY_FLAGS, noSuggest)) continue;
    const info = { v: 0 };
    const plain = ctx.checker.spell(c + dots, info) && (info.v & SPELL_COMPOUND) === 0;
    out.push({ text: c, compound: !plain });
  }
  return out;
}

/**
 * The correctly spelled case variants of a misspelled `word`: dictionary entries that differ only by case, then the
 * capitalised and the lowercase form. Trailing dots are kept (`github.` -> `GitHub.`). Empty for correct words.
 * `compounds: false` leaves out variants that are correct only as compounds (`wiederrum` -> `Wiederrum`): the forced
 * case (autofix) must be a dictionary word.
 */
export function caseFixes(ctx: SuggestContext, word: string, o: { readonly compounds?: boolean } = {}): string[] {
  const { dots } = prepare(ctx, word);
  const out: string[] = [];
  for (const c of caseCandidates(ctx, word)) {
    if (o.compounds === false && c.compound) continue;
    const s = output(ctx, c.text + dots, word);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** How a candidate was found; the edit kinds name Hunspell's phases. */
type Source =
  | 'case'
  | 'wordpair'
  | 'dash'
  | 'ngram'
  | 'ngram-extra'
  | 'uppercase'
  | 'rep'
  | 'rep2'
  | 'map'
  | 'swap'
  | 'longswap'
  | 'key'
  | 'extra'
  | 'forgot'
  | 'move'
  | 'wrong'
  | 'doubletwo'
  | 'pair'
  | 'twowords';

/** Upper bounds of the cost of an edit kind that the weighted distance would overrate (a move is not two edits). */
const KIND_COST: Partial<Record<Source, number>> = { longswap: 1, move: 0.95, doubletwo: 0.8 };

interface Found {
  readonly source: Source;
  /** Keeps its capitalisation (found for the capitalised form of a lowercase word). */
  readonly keep: boolean;
  /** Found by the compound pass. */
  readonly compound?: boolean;
}

/** State of one suggestion run (Hunspell's `slst` and its checks). */
class Run {
  readonly list: string[] = [];
  readonly found: Found[] = [];
  readonly checker: CandidateChecker;
  /** The dictionary's one-character separators ({@link separators}). */
  readonly seps: readonly string[];
  stopped: boolean;
  wordPair = false;
  /** Results of the current variant keep their capitalisation (the capitalised form of a lowercase word). */
  keepCase = false;
  /** The phase that is generating candidates. */
  kind: Source = 'uppercase';
  /** The compound pass is running. */
  compoundPass = false;
  private tests = 0;

  constructor(
    readonly ctx: SuggestContext,
    /** How many candidates the phases collect (the forgotten-pair phase may add {@link PAIR_EXTRA} more). */
    public cap: number,
    /** The input as the phases see it (`prepare`): what {@link stray} compares candidates with. */
    readonly base: string,
    /** When the edit phases stop (shared with the enclosing run of a dashed word). */
    readonly deadline: number,
  ) {
    this.checker = new CandidateChecker(ctx);
    this.seps = separators(ctx.aff.breakPatterns);
    this.stopped = now() > deadline;
  }

  /** The deadline has passed (then the run stops). */
  expired(): boolean {
    if (!this.stopped && now() > this.deadline) this.stopped = true;
    return this.stopped;
  }

  /** A truncated-compound part or doubled separator the input does not have ({@link strayForm}). */
  stray(s: string): boolean {
    return strayForm(s, this.base, this.seps);
  }

  has(s: string): boolean {
    return this.list.includes(s);
  }

  get full(): boolean {
    return this.list.length >= this.cap;
  }

  push(s: string, source: Source = this.kind): void {
    this.list.push(s);
    this.found.push({ source, keep: this.keepCase, compound: this.compoundPass });
  }

  insertFront(s: string, source: Source): void {
    const at = this.list.indexOf(s);
    if (at >= 0) this.removeAt(at);
    this.list.unshift(s);
    this.found.unshift({ source, keep: this.keepCase });
  }

  removeAt(i: number): Found {
    this.list.splice(i, 1);
    return this.found.splice(i, 1)[0]!;
  }

  /** Replaces the latest candidate (REP with spaces: the checked last word stands for the whole replacement). */
  replaceLast(s: string): void {
    const last = this.list.length - 1;
    if (last < 0) return;
    if (this.list.includes(s)) this.removeAt(last);
    else this.list[last] = s;
  }

  /** Hunspell `testsug`: adds `cand` when it is a word. Returns `false` when the phase should stop. */
  test(cand: string, cpd: number): boolean {
    if (this.stopped || this.full) return false;
    if ((++this.tests & 63) === 0 && now() > this.deadline) {
      this.stopped = true;
      return false;
    }
    if (!this.has(cand) && !this.stray(cand) && this.checker.check(cand, cpd)) this.push(cand);
    return !this.full;
  }
}

/** One REP replacement that applies to `word` (Hunspell's anchor fallback), in table and position order. */
interface RepHit {
  readonly at: number;
  readonly len: number;
  readonly out: string;
}

function repHits(reps: readonly RepEntry[], word: string): RepHit[] {
  const hits: RepHit[] = [];
  for (const r of reps) {
    const p = r.pattern;
    for (let at = word.indexOf(p); at >= 0; at = word.indexOf(p, at + 1)) {
      let type = at === 0 ? 1 : 0;
      if (at + p.length === word.length) type += 2;
      while (type && r.out[type] === '') type = type === 2 && at !== 0 ? 0 : type - 1;
      const out = r.out[type]!;
      if (out !== '') hits.push({ at, len: p.length, out });
    }
  }
  return hits;
}

function replChars(run: Run, word: string, cpd: number, hits: readonly RepHit[]): void {
  if (word.length < 2) return;
  run.kind = 'rep';
  for (const { at, len, out } of hits) {
    const cand = word.slice(0, at) + out + word.slice(at + len);
    run.test(cand, cpd);
    // a replacement with spaces: earlier words must be words, the last one is tested; it stands for the whole
    let prev = 0;
    for (let sp = cand.indexOf(' '); sp >= 0; sp = cand.indexOf(' ', prev)) {
      if (run.checker.plain(cand.slice(prev, sp))) {
        const before = run.list.length;
        run.test(cand.slice(sp + 1), cpd);
        if (run.list.length > before) run.replaceLast(cand);
      }
      prev = sp + 1;
    }
    if (run.stopped || run.full) return;
  }
}

/** Two REP replacements at different places (`Groesse` -> `Größe`), when one found nothing. */
function replCharPairs(run: Run, word: string, cpd: number, hits: readonly RepHit[]): void {
  run.kind = 'rep2';
  let left = REP_PAIR_LIMIT;
  for (let i = 0; i < hits.length; i++) {
    const a = hits[i]!;
    if (a.out.includes(' ')) continue;
    for (let j = 0; j < hits.length; j++) {
      const b = hits[j]!;
      if (b.at < a.at + a.len || b.out.includes(' ')) continue;
      if (left-- <= 0) return;
      const cand = word.slice(0, a.at) + a.out + word.slice(a.at + a.len, b.at) + b.out + word.slice(b.at + b.len);
      if (!run.test(cand, cpd)) return;
    }
  }
}

/** Hunspell `twowords`: dictionary word pairs (they replace everything else), then two words (and with a dash). */
function twoWords(run: Run, w: readonly string[], cpd: number, good: boolean): boolean {
  const n = w.length;
  if (n < 3) return good;
  const ctx = run.ctx;
  const dash = ctx.aff.tryChars.includes('a') || ctx.aff.tryChars.includes('-');
  run.kind = 'twowords';
  for (let i = 1; i < n && !run.expired(); i++) {
    const first = w.slice(0, i).join('');
    const second = w.slice(i).join('');
    const spaced = `${first} ${second}`;
    if (cpd === 0 && ctx.store.hasSpace && run.checker.plain(spaced)) {
      good = true;
      run.wordPair = true;
      run.insertFront(spaced, 'wordpair');
    }
    if (ctx.aff.noSplitSugs || run.full) continue;
    // not next to a separator: `Lkw -fahrer`, `Lkw--fahrer` and `Lkw- fahrer` are correct (BREAK, truncation
    // affixes) but no suggestions, and they would keep the dash phase from finding `Lkw-Fahrer`
    if (run.seps.includes(w[i]!) || w[i - 1] === '-') continue;
    if (!run.checker.check(first, cpd) || !run.checker.check(second, cpd)) continue;
    if (!run.has(spaced) && !run.stray(spaced)) run.push(spaced);
    if (dash && i > 1 && n - i > 1 && !run.full) {
      const dashed = `${first}-${second}`;
      if (!run.has(dashed) && !run.stray(dashed)) run.push(dashed);
    }
  }
  return good;
}

/** `SuggestMgr::suggest` for one case variant: the edit phases, then (if nothing typical was found) with compounds. */
function suggestWord(run: Run, word: string): boolean {
  const ctx = run.ctx;
  const aff = ctx.aff;
  const data = ctx.suggestData;
  const casing = ctx.checker.casing;
  const w = Array.from(word);
  if (w.length === 0) return false;
  const nsugorig = run.list.length;
  // Hunspell limits compound suggestions to MAXCPDSUGS (default 3); without the directive we let the ranking decide
  const maxCpd = aff.maxCpdSugs >= 0 ? aff.maxCpdSugs : run.cap;
  const upper = (ch: string) => String.fromCodePoint(casing.upperChar(ch.codePointAt(0)!));
  const hits = repHits(data.reps(), word);
  run.checker.filter?.setBase(word);
  let good = false;
  let noCompound = false;
  for (let cpd = 0; cpd < 2 && !noCompound && !good && !run.stopped; cpd++) {
    if (cpd === 1 && run.checker.filter === null) break;
    run.compoundPass = cpd === 1;
    const oldSug = run.list.length;
    const room = () => !run.stopped && !run.full && (cpd === 0 || run.list.length < oldSug + maxCpd);
    const emit: Emit = (c) => run.test(c, cpd) && room();
    const phase = (kind: Source, f: () => unknown) => {
      if (!room()) return;
      run.kind = kind;
      f();
    };

    let before = run.list.length;
    if (!run.stopped && !run.full) {
      run.kind = 'uppercase';
      run.test(casing.upper(word), cpd);
    }
    if (run.list.length > before) good = true;
    before = run.list.length;
    if (room()) replChars(run, word, cpd, hits);
    if (run.list.length === before && room()) replCharPairs(run, word, cpd, hits);
    if (run.list.length > before) good = true;
    phase('map', () => mapRelated(word, aff.map, MAP_LIMIT, emit));
    if (cpd === 0 && run.list.length > nsugorig) noCompound = true;
    phase('swap', () => swapChars(w, emit));
    phase('longswap', () => longSwapChars(w, emit));
    phase('key', () => keyboardChars(w, data.keyChars(), upper, emit));
    phase('extra', () => extraChar(w, emit));
    phase('forgot', () => forgottenChar(w, data.tryChars(), emit));
    phase('move', () => movedChar(w, emit));
    phase('wrong', () => wrongChar(w, data.tryChars(), emit));
    phase('doubletwo', () => doubledTwoChars(w, emit));
    // two letters forgotten at a part boundary (F35), after every one-edit phase; the ranking decides between them
    // and the one-edit candidates, so a few may come on top of a full list. Only where words join freely
    // (COMPOUNDFLAG, COMPOUNDBEGIN): COMPOUNDRULE alone, such as English ordinals (`22nd`), has no joints to forget.
    if (cpd === 1 && joinsFreely(ctx) && run.checker.filter !== null && !run.stopped && run.list.length < oldSug + maxCpd) {
      const cap = run.cap;
      // within MAXCPDSUGS when the dictionary sets it
      const limit = Math.min(run.list.length + PAIR_EXTRA, aff.maxCpdSugs >= 0 ? oldSug + maxCpd : Infinity);
      run.cap = Math.max(cap, limit);
      run.kind = 'pair';
      try {
        const filter = run.checker.filter;
        filter.forgottenPairs(pairLetters(run), (c) => run.test(c, cpd) && run.list.length < limit);
      } finally {
        run.cap = cap;
      }
    }
    // (not for the capitalised form of a lowercase word: `Sp each` is no suggestion for `speach`)
    if (!run.stopped && !run.keepCase && (cpd === 0 || (!aff.noSplitSugs && run.list.length < oldSug + maxCpd))) good = twoWords(run, w, cpd, good);
  }
  run.compoundPass = false;
  return good;
}

/** Candidates the forgotten-pair phase may add to a list that is already full. */
const PAIR_EXTRA = 4;

/** How many of the dictionary's most common letters (the start of TRY) the forgotten-pair phase combines. */
const PAIR_LETTERS = 12;

/** The letters the forgotten-pair phase combines (F35): the most common lowercase letters of TRY. */
function pairLetters(run: Run): readonly string[] {
  const out: string[] = [];
  const casing = run.ctx.checker.casing;
  for (const ch of run.ctx.suggestData.tryChars()) {
    if (out.length >= PAIR_LETTERS) break;
    if (!/\p{L}/u.test(ch) || casing.lower(ch) !== ch || out.includes(ch)) continue;
    out.push(ch);
  }
  return out;
}

/** `-` (Hunspell's dash rule) and the dictionary's other one-character BREAK patterns without anchors. */
function separators(breakPatterns: readonly string[]): string[] {
  const out = ['-'];
  for (const p of breakPatterns) if (Array.from(p).length === 1 && p !== '^' && p !== '$' && !out.includes(p)) out.push(p);
  return out;
}

/**
 * A form that is correct but no suggestion unless the input has it too: a word (of a one- or multi-word suggestion)
 * that starts or ends with a dash, i.e. a truncated compound (`-laken`, `Haus-`, `Lkw -fahrer`), and two separators
 * in a row (`Lkw--fahrer`). BREAK and the truncation affixes of German dictionaries accept them all.
 */
function strayForm(s: string, base: string, seps: readonly string[]): boolean {
  if (s.includes('-')) {
    if ((s.startsWith('-') || s.includes(' -')) && !(base.startsWith('-') || base.includes(' -'))) return true;
    if ((s.endsWith('-') || s.includes('- ')) && !(base.endsWith('-') || base.includes('- '))) return true;
  }
  for (const a of seps) {
    if (!s.includes(a)) continue;
    for (const b of seps) if (s.includes(a + b) && !base.includes(a + b)) return true;
  }
  return false;
}

/**
 * Hunspell's dash suggestions: the parts between separators are checked in order; the first misspelled part whose
 * suggestions make a correct word is replaced by each of them (Hunspell stops at the first misspelled part).
 */
function separatorSuggestions(run: Run, base: string, sep: string, o: SuggestOptions, limits: Limits): void {
  const ctx = run.ctx;
  const parts = base.split(sep);
  for (let i = 0; i < parts.length && !run.expired(); i++) {
    const chunk = parts[i]!;
    if (chunk === '' || ctx.checkExact(chunk)) continue;
    const head = parts
      .slice(0, i)
      .map((p) => p + sep)
      .join('');
    const tail = parts
      .slice(i + 1)
      .map((p) => sep + p)
      .join('');
    let added = false;
    // the time limits of the whole word (each part used to start its own: one long token cost several seconds)
    for (const s of suggestRanked(ctx, chunk, o, run.cap, limits, true).toReversed()) {
      const cand = head + s + tail;
      if (run.stray(cand) || !ctx.checkExact(cand)) continue;
      run.insertFront(cand, 'dash');
      added = true;
    }
    if (added) return;
  }
}

/**
 * Everything after the input checks: phases, dashes, n-gram, output case, verification, ranking, output forms.
 * `nested`: the suggestions for a part of a dashed word (its n-gram phase only runs while time is left).
 */
function suggestRanked(ctx: SuggestContext, word: string, o: SuggestOptions, max: number, limits: Limits, nested: boolean): string[] {
  const aff = ctx.aff;
  const casing = ctx.checker.casing;
  const data = ctx.suggestData;
  const { base, dots } = prepare(ctx, word);
  const cases = caseCandidates(ctx, word);
  if (base === '' || Array.from(base).length > 100) return finish(ctx, word, base, dots, NOCAP, cases, [], [], max);
  const captype = casing.capType(base);
  const run = new Run(ctx, Math.max(MIN_COLLECT, 2 * max), base, limits.deadline);

  // FORCEUCASE: a lowercase word whose capitalised form is required
  if (captype === NOCAP && aff.flags.forceUcase !== undefined && ctx.checker.checkWord(base, { v: SPELL_ORIGCAP })) {
    return finish(ctx, word, base, dots, captype, cases, [casing.initCap(base)], [{ source: 'case', keep: true }], max);
  }

  let good = false;
  let capwords = false;
  switch (captype) {
    case NOCAP: {
      good = suggestWord(run, base) || good;
      if (dots !== '') good = suggestWord(run, `${base}.`) || good;
      // the capitalised form, keeping the dictionary's capitalisation (German nouns, names: `amercia` -> `America`)
      if (!run.stopped && !run.wordPair) {
        run.keepCase = true;
        good = suggestWord(run, casing.initCap(base)) || good;
        run.keepCase = false;
      }
      break;
    }
    case INITCAP: {
      capwords = true;
      good = suggestWord(run, base) || good;
      good = suggestWord(run, casing.lower(base)) || good;
      break;
    }
    case HUHINITCAP:
    case HUHCAP: {
      if (captype === HUHINITCAP) capwords = true;
      good = suggestWord(run, base) || good;
      // something.The -> something. The
      const dot = base.indexOf('.');
      if (dot >= 0) {
        const post = base.slice(dot + 1);
        if (casing.capType(post) === INITCAP && ctx.checkExact(base.slice(0, dot + 1)) && ctx.checkExact(post))
          run.insertFront(`${base.slice(0, dot + 1)} ${post}`, 'case');
      }
      if (captype === HUHINITCAP) good = suggestWord(run, casing.initSmall(base)) || good;
      let ws = casing.lower(base);
      if (ctx.checkExact(ws)) run.insertFront(ws, 'case');
      const prevns = run.list.length;
      good = suggestWord(run, ws) || good;
      if (captype === HUHINITCAP) {
        ws = casing.initCap(ws);
        if (ctx.checkExact(ws)) run.insertFront(ws, 'case');
        good = suggestWord(run, ws) || good;
      }
      // aNew -> "a New" (not "a new")
      for (let j = prevns; j < run.list.length; j++) {
        const s = run.list[j]!;
        const space = s.indexOf(' ');
        if (space < 0) continue;
        const second = s.slice(space + 1);
        if (second.length < base.length && base.slice(base.length - second.length) !== second) {
          const f = run.removeAt(j);
          run.insertFront(s.slice(0, space + 1) + casing.initCap(second), f.source);
        }
      }
      break;
    }
    case ALLCAP: {
      const ws = casing.lower(base);
      good = suggestWord(run, ws) || good;
      if (aff.flags.keepCase !== undefined && ctx.checkExact(ws)) run.insertFront(ws, 'case');
      good = suggestWord(run, casing.initCap(ws)) || good;
      break;
    }
  }

  // dashes (and the other one-character BREAK patterns, German `.`): the first misspelled part that has suggestions
  // (Afo-American -> Afro-American, US-Wirtschft -> US-Wirtschaft, z.b. -> z.B.)
  // (only candidates that finish() keeps count as dashed suggestions: `-mail` must not stop `E-mail` -> `E-Mail`)
  if (!good && !run.wordPair) {
    for (const sep of run.seps) {
      if (run.expired()) break;
      if (base.includes(sep) && !run.list.some((s) => s.includes(sep) && !run.stray(s) && acceptable(ctx, s))) separatorSuggestions(run, base, sep, o, limits);
    }
  }

  // n-gram: when the edit phases found fewer than wanted (at least the default number, see MIN_COLLECT)
  // (for a part of a dashed word only while time is left: the whole word runs its own n-gram phase afterwards)
  const ngramRoom = !nested || (limits.ngramMs > 0 && now() <= limits.deadline);
  if (o.ngram !== false && aff.maxNgramSugs !== 0 && !run.wordPair && run.list.length < Math.max(max, DEFAULT_MAX_SUGGESTIONS) && ngramRoom) {
    // The index is built once (and after runtime word changes) before the clock starts: the budget is for the root
    // scan, so the first call does not get a shorter scan, and other suggestions, than the next ones.
    const index = data.ngramIndex();
    const start = now();
    const r = ngramSuggest(ctx, index, captype === NOCAP ? base : casing.lower(base), {
      captype,
      deadline: start + limits.ngramMs,
      now,
      german: data.german,
      maxSugs: aff.maxNgramSugs > 0 ? aff.maxNgramSugs : DEFAULT_MAX_NGRAM_SUGS,
      list: run.list,
      isWord: (s) => run.checker.plain(s),
    });
    limits.ngramMs = Math.max(0, limits.ngramMs - (now() - start));
    for (const s of r.suggestions) if (!run.has(s) && !run.full) run.push(s, 'ngram');
    if (!aff.onlyMaxDiff) for (const s of r.extra) if (!run.has(s)) run.push(s, 'ngram-extra');
  }

  // output case: capitalised input -> capitalised suggestions, all caps -> uppercase (ß -> SS with CHECKSHARPS)
  const texts = run.list.map((s, i) => {
    const f = run.found[i]!;
    if (f.keep || f.source === 'dash') return s;
    let t = capwords ? casing.initCap(s) : s;
    if (captype === ALLCAP) {
      t = casing.upper(t);
      if (aff.checkSharps) t = t.replaceAll('ß', 'SS');
    }
    return t;
  });
  return finish(ctx, word, base, dots, captype, cases, texts, run.found, max, run.wordPair);
}

/** Verification, ranking, trailing dots and output conversion. */
function finish(
  ctx: SuggestContext,
  input: string,
  base: string,
  dots: string,
  captype: number,
  cases: readonly CaseCandidate[],
  texts: readonly string[],
  found: readonly Found[],
  max: number,
  wordPair = false,
): string[] {
  const casing = ctx.checker.casing;
  const seps = separators(ctx.aff.breakPatterns);
  const model = ctx.suggestData.rankModel();
  const phonetic = ctx.suggestData.phonetic();
  const target = Array.from(casing.lower(base), (c) => c.codePointAt(0)!);
  const targetKey = phonetic?.(base);
  const ranked: { text: string; cost: number; i: number }[] = [];
  const seen = new Set<string>();
  const costOf = (t: string, f: Found): number => {
    const lowerT = casing.lower(t);
    let cost = suggestionCost(
      model,
      target,
      Array.from(lowerT, (c) => c.codePointAt(0)!),
    );
    const kindCost = KIND_COST[f.source];
    if (kindCost !== undefined && kindCost < cost) cost = kindCost;
    if (captype === NOCAP && lowerT !== t) cost += casing.capType(t) === INITCAP ? CASE_CHANGE_COST : CASE_CHANGE_ACRONYM_COST;
    if (f.compound) cost += COMPOUND_COST;
    if (phonetic && targetKey && !/[\s-]/.test(t) && phonetic(t) === targetKey) cost -= PHONETIC_BONUS;
    // equal costs must compare equal (ties keep Hunspell's order)
    return Math.round(cost * 1000) / 1000;
  };
  const add = (t: string, cost: number, i: number) => {
    seen.add(t);
    ranked.push({ text: t, cost, i });
  };
  // case fixes: first, unless they are only compounds
  cases.forEach((c, i) => {
    if (seen.has(c.text)) return;
    add(c.text, c.compound ? COMPOUND_CASE_FIX_COST : -1, i - cases.length);
  });
  texts.forEach((t0, i) => {
    const f = found[i]!;
    const source = f.source;
    if (wordPair && source !== 'wordpair' && source !== 'case') return;
    let t = t0;
    // Hunspell: a capitalised suggestion that is not correct falls back to lowercase, then capitalised lowercase
    if ((captype === INITCAP || captype === ALLCAP) && !t.includes(' ') && !ctx.checkExact(t)) {
      const l = casing.lower(t);
      if (ctx.checkExact(l)) t = l;
      else if (ctx.checkExact(casing.initCap(l))) t = casing.initCap(l);
      else return;
    }
    if (t === base || seen.has(t) || !acceptable(ctx, t)) return;
    const cost = source === 'case' || source === 'wordpair' ? -1 : costOf(t, f);
    if (source === 'ngram-extra' && cost > NGRAM_EXTRA_MAX_COST) return;
    if (source === 'ngram' && cost > ngramMaxCost(target.length)) return;
    // forms for truncated compounds (`-laken`, `Haus-`, `Lkw -fahrer`) and doubled separators only when the input
    // has them too
    if (strayForm(t, base, seps)) return;
    add(t, cost, i);
  });
  ranked.sort((a, b) => a.cost - b.cost || a.i - b.i);
  const out: string[] = [];
  for (const { text } of ranked) {
    if (out.length >= max) break;
    const withDots = text.endsWith('.') && dots !== '' ? text + dots.slice(1) : text + dots;
    const s = output(ctx, withDots, input);
    if (s !== input && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Every word of a suggestion is correct and none has a NOSUGGEST root. */
function acceptable(ctx: SuggestContext, s: string): boolean {
  const noSuggest = ctx.aff.flags.noSuggest;
  for (const part of s.split(' ')) {
    if (part === '' || !ctx.checkExact(part)) return false;
    if (hasFlag(ctx.checker.lastHit?.entry.flags ?? EMPTY_FLAGS, noSuggest)) return false;
  }
  return true;
}
