/**
 * The n-gram phase of Hunspell 1.7's suggestions (`SuggestMgr::ngsuggest`, FR-CHECK-12, D-33): every dictionary root is
 * scored by 3-gram similarity plus the common prefix; the best 100 roots are expanded with the affixes whose strings
 * fit the misspelling (`expand_rootword`), the best 200 forms are rescored with the longest common subsequence,
 * weighted 2-grams, 4-grams, equal positions and swapped pairs, and the MAXDIFF / ONLYMAXDIFF limits decide how many
 * are kept. `ph:` fields of the `.dic` take part as alternative spellings. The root scan stops at the time budget.
 *
 * One addition: a root that takes a prefix the misspelling starts with is also scored in its prefixed form, so
 * `dissapear` finds `disappear` (`dis` + `appear`); Hunspell scores the bare root only and misses such words.
 */
import type { AffixEntry } from './aff';
import { INITCAP, NOCAP, type Casing } from './casing';
import { testPrefixCondition, testSuffixCondition } from './condition';
import type { Entry } from './dic';
import { hasFlag, ONLYUPCASE, type FlagSet } from './flags';
import type { SuggestContext } from './suggest';

export const NGRAM_LONGER_WORSE = 1;
export const NGRAM_ANY_MISMATCH = 2;
export const NGRAM_WEIGHTED = 8;

/** Hunspell MAX_ROOTS, MAX_WORDS, MAX_GUESS and the default MAXNGRAMSUGS. */
export const MAX_ROOTS = 100;
export const MAX_WORDS = 100;
export const MAX_GUESS = 200;
export const DEFAULT_MAX_NGRAM_SUGS = 4;

/** How many roots are scored between two looks at the clock. */
const CLOCK_EVERY = 2048;

/**
 * Hunspell `ngram(n, s1, s2, opt)` over code points: for j = 1..n, the number of j-grams of `s1` found anywhere in
 * `s2` (the loop stops when fewer than 2 match, unless weighted; weighted: each miss costs 1, a miss at either end 2),
 * minus a length penalty.
 */
export function ngram(n: number, s1: readonly string[], s2: readonly string[], opt: number): number {
  const l1 = s1.length;
  const l2 = s2.length;
  if (l2 === 0) return 0;
  const t2 = s2.join('');
  let nscore = 0;
  for (let j = 1; j <= n; j++) {
    let ns = 0;
    for (let i = 0; i <= l1 - j; i++) {
      const gram = j === 1 ? s1[i]! : s1.slice(i, i + j).join('');
      if (t2.includes(gram)) ns++;
      else if (opt & NGRAM_WEIGHTED) {
        ns--;
        if (i === 0 || i === l1 - j) ns--; // side weight
      }
    }
    nscore += ns;
    if (ns < 2 && !(opt & NGRAM_WEIGHTED)) break;
  }
  return nscore - lengthPenalty(l1, l2, opt);
}

function lengthPenalty(l1: number, l2: number, opt: number): number {
  let ns = 0;
  if (opt & NGRAM_LONGER_WORSE) ns = l2 - l1 - 2;
  if (opt & NGRAM_ANY_MISMATCH) ns = Math.abs(l2 - l1) - 2;
  return ns > 0 ? ns : 0;
}

/** Hunspell `leftcommonsubstring`: length of the common start; the dictionary word's first letter may be uppercase. */
export function leftCommon(word: readonly string[], dict: readonly string[], casing: Casing): number {
  const d0 = dict[0];
  const w0 = word[0];
  if (d0 === undefined || w0 === undefined) return 0;
  if (w0 !== d0 && w0 !== String.fromCodePoint(casing.lowerChar(d0.codePointAt(0)!))) return 0;
  let i = 1;
  while (i < word.length && i < dict.length && word[i] === dict[i]) i++;
  return i;
}

/** Hunspell `lcslen`: length of the longest common subsequence. */
export function lcsLength(a: readonly string[], b: readonly string[]): number {
  const m = b.length;
  let prev: number[] = Array.from({ length: m + 1 }, () => 0);
  let cur: number[] = Array.from({ length: m + 1 }, () => 0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= m; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
  }
  return prev[m]!;
}

/** Hunspell `commoncharacterpositions`: equal characters at equal positions, and whether two differences are a swap. */
export function commonPositions(s1: readonly string[], s2: readonly string[], casing: Casing): { readonly num: number; readonly swap: boolean } {
  if (s1.length === 0 || s2.length === 0) return { num: 0, swap: false };
  const b = [...s2];
  b[0] = String.fromCodePoint(casing.lowerChar(b[0]!.codePointAt(0)!));
  let num = 0;
  const diff: number[] = [];
  for (let i = 0; i < s1.length && i < b.length; i++) {
    if (s1[i] === b[i]) num++;
    else diff.push(i);
  }
  const swap = diff.length === 2 && s1.length === b.length && s1[diff[0]!] === b[diff[1]!] && s1[diff[1]!] === b[diff[0]!];
  return { num, swap };
}

/** Dictionary roots prepared once for the n-gram scan (rebuilt after runtime words change). */
export interface NgramIndex {
  readonly words: readonly string[];
  readonly lowers: readonly string[];
  readonly lens: Int32Array;
  /** The root is capitalised (Hunspell H_OPT_INITCAP). */
  readonly initCap: Uint8Array;
  readonly entries: readonly Entry[];
  /** First `ph:` field of the root (Hunspell H_OPT_PHON), if any. */
  readonly ph: readonly (string | undefined)[];
  /** Prefixes (with a non-empty string) the root takes, if any. */
  readonly prefixes: readonly (readonly AffixEntry[] | undefined)[];
}

function cpLength(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

/** Every suggestable root entry (homonyms separately), as Hunspell's hash table walk sees them. */
export function buildNgramIndex(ctx: SuggestContext): NgramIndex {
  const f = ctx.aff.flags;
  const casing = ctx.checker.casing;
  const phOf = new Map<string, string>();
  for (const p of ctx.phonetic) if (!phOf.has(p.word)) phOf.set(p.word, p.ph);
  const words: string[] = [];
  const lowers: string[] = [];
  const lens: number[] = [];
  const initCap: number[] = [];
  const entries: Entry[] = [];
  const ph: (string | undefined)[] = [];
  const prefixes: (readonly AffixEntry[] | undefined)[] = [];
  const byFlag = ctx.checker.affixes.prefixesByFlag;
  const usable = (pe: AffixEntry) =>
    pe.append !== '' && !(hasFlag(pe.cont, f.needAffix) || hasFlag(pe.cont, f.circumfix) || hasFlag(pe.cont, f.onlyInCompound));
  for (const [word, head] of ctx.store.words) {
    let lower: string | undefined;
    let cap: number | undefined;
    for (let e: Entry | null = head; e; e = e.next) {
      const fl = e.flags;
      if (
        fl.size > 0 &&
        (hasFlag(fl, f.forbidden) || fl.has(ONLYUPCASE) || hasFlag(fl, f.noSuggest) || hasFlag(fl, f.noNgramSuggest) || hasFlag(fl, f.onlyInCompound))
      )
        continue;
      lower ??= casing.lower(word);
      cap ??= casing.capType(word) === INITCAP ? 1 : 0;
      words.push(word);
      lowers.push(lower);
      lens.push(cpLength(word));
      initCap.push(cap);
      entries.push(e);
      ph.push(phOf.get(word));
      let pfx: AffixEntry[] | undefined;
      if (byFlag.size > 0) {
        for (const flag of fl) {
          const list = byFlag.get(flag);
          if (list) for (const pe of list) if (usable(pe)) (pfx ??= []).push(pe);
        }
      }
      prefixes.push(pfx);
    }
  }
  return { words, lowers, lens: Int32Array.from(lens), initCap: Uint8Array.from(initCap), entries, ph, prefixes };
}

/** 3-gram score of the misspelling (pre-split into grams) against one dictionary string (Hunspell NGRAM_LONGER_WORSE). */
function ngram3(grams: readonly (readonly string[])[], l1: number, t2: string, l2: number): number {
  if (l2 === 0) return 0;
  let nscore = 0;
  for (let j = 0; j < 3; j++) {
    const list = grams[j]!;
    let ns = 0;
    for (let i = 0; i < list.length; i++) if (t2.includes(list[i]!)) ns++;
    nscore += ns;
    if (ns < 2) break;
  }
  const pen = l2 - l1 - 2;
  return nscore - (pen > 0 ? pen : 0);
}

interface Form {
  readonly word: string;
  /** For `ph:` forms: the real word the form stands for. */
  readonly orig?: string;
  readonly allow: boolean;
}

/** `SfxEntry::add`: the root with the suffix applied, or `null` when strip or condition do not fit. */
function addSuffix(se: AffixEntry, root: string): string | null {
  if (root.length <= se.strip.length) return null;
  if (!testSuffixCondition(se.condition, root)) return null;
  if (se.strip !== '' && !root.endsWith(se.strip)) return null;
  return root.slice(0, root.length - se.strip.length) + se.append;
}

/** `PfxEntry::add`. */
function addPrefix(pe: AffixEntry, root: string): string | null {
  if (root.length <= pe.strip.length) return null;
  if (!testPrefixCondition(pe.condition, root)) return null;
  if (pe.strip !== '' && !root.startsWith(pe.strip)) return null;
  return pe.append + root.slice(pe.strip.length);
}

/**
 * `AffixMgr::expand_rootword`: the root (unless NEEDAFFIX / ONLYINCOMPOUND) and its affixed forms whose affix string
 * the misspelling `bad` shows (an affix that adds nothing always fits), plus cross products, at most {@link MAX_WORDS}.
 */
function expandRoot(ctx: SuggestContext, root: string, flags: FlagSet, bad: string, ph: string | undefined): Form[] {
  const f = ctx.aff.flags;
  const a = ctx.checker.affixes;
  const out: Form[] = [];
  const push = (form: Form) => {
    if (out.length < MAX_WORDS) out.push(form);
  };
  const blocked = (cont: FlagSet) => hasFlag(cont, f.needAffix) || hasFlag(cont, f.circumfix) || hasFlag(cont, f.onlyInCompound);
  if (!(hasFlag(flags, f.needAffix) || hasFlag(flags, f.onlyInCompound))) {
    push({ word: root, allow: false });
    if (ph !== undefined) push({ word: ph, orig: root, allow: false });
  }
  for (const flag of flags) {
    for (const se of a.suffixesByFlag.get(flag) ?? []) {
      if (se.append !== '' && !(bad.length > se.append.length && bad.endsWith(se.append))) continue;
      if (blocked(se.cont)) continue;
      const w = addSuffix(se, root);
      if (w === null || w === '') continue;
      push({ word: w, allow: se.cross });
      if (ph !== undefined) push({ word: ph + se.append, orig: w, allow: false });
    }
  }
  const n = out.length;
  for (let j = 1; j < n; j++) {
    const base = out[j]!;
    if (!base.allow) continue;
    for (const flag of flags) {
      for (const pe of a.prefixesByFlag.get(flag) ?? []) {
        if (!pe.cross) continue;
        if (pe.append !== '' && !(bad.length > pe.append.length && bad.startsWith(pe.append))) continue;
        const w = addPrefix(pe, base.word);
        if (w !== null && w !== '') push({ word: w, allow: pe.cross });
      }
    }
  }
  for (const flag of flags) {
    for (const pe of a.prefixesByFlag.get(flag) ?? []) {
      if (pe.append !== '' && !(bad.length > pe.append.length && bad.startsWith(pe.append))) continue;
      if (blocked(pe.cont)) continue;
      const w = addPrefix(pe, root);
      if (w !== null && w !== '') push({ word: w, allow: pe.cross });
    }
  }
  return out;
}

/** Keeps the `size` best (score, item) pairs; ties keep the earlier item (Hunspell's replace-the-minimum scheme). */
class Best<T> {
  readonly scores: number[];
  readonly items: (T | null)[];
  private low: number;

  constructor(size: number) {
    this.scores = Array.from({ length: size }, (_, i) => -100 * i);
    this.items = Array.from({ length: size }, () => null);
    this.low = size - 1;
  }

  get min(): number {
    return this.scores[this.low]!;
  }

  offer(score: number, item: T): void {
    if (score <= this.scores[this.low]!) return;
    this.scores[this.low] = score;
    this.items[this.low] = item;
    let lval = score;
    for (let j = 0; j < this.scores.length; j++) {
      if (this.scores[j]! < lval) {
        this.low = j;
        lval = this.scores[j]!;
      }
    }
  }

  /** Items with their scores, best first (stable for equal scores). */
  sorted(): { item: T; score: number }[] {
    const out: { item: T; score: number; i: number }[] = [];
    this.items.forEach((item, i) => {
      if (item !== null) out.push({ item, score: this.scores[i]!, i });
    });
    out.sort((x, y) => y.score - x.score || x.i - y.i);
    return out;
  }
}

export interface NgramOptions {
  /** Capitalisation of the original misspelling (NOCAP skips capitalised roots, except German and `ph:` roots). */
  readonly captype: number;
  /** Clock value (ms) at which the root scan stops. */
  readonly deadline: number;
  readonly now: () => number;
  readonly german: boolean;
  /** How many n-gram suggestions may be added (MAXNGRAMSUGS, default 4). */
  readonly maxSugs: number;
  /** Suggestions found so far (the inclusion test looks at them); n-gram results are appended. */
  readonly list: readonly string[];
  /** Plain dictionary check of a guess (Hunspell `checkword(guess, 0)`). */
  readonly isWord: (w: string) => boolean;
}

/** Result of the n-gram phase. */
export interface NgramResult {
  /** Hunspell's choice, in its order, at most `maxSugs`. */
  readonly suggestions: readonly string[];
  /**
   * The other rescored guesses that are words, best first (at most {@link MAX_EXTRA}); Hunspell drops them (only one
   * weak guess is kept). The caller may still offer those that are close to the misspelling, unless ONLYMAXDIFF.
   */
  readonly extra: readonly string[];
}

/** At most this many extra guesses are returned. */
export const MAX_EXTRA = 12;

/** `ngsuggest` for a lowercase (or, for NOCAP input, original) misspelling `word`. */
export function ngramSuggest(ctx: SuggestContext, index: NgramIndex, word: string, o: NgramOptions): NgramResult {
  const casing = ctx.checker.casing;
  const w = Array.from(word);
  const n = w.length;
  if (n === 0) return { suggestions: [], extra: [] };
  const grams: string[][] = [[], [], []];
  for (let j = 1; j <= 3; j++) for (let i = 0; i <= n - j; i++) grams[j - 1]!.push(w.slice(i, i + j).join(''));

  // 1. the best roots
  const roots = new Best<number>(MAX_ROOTS);
  const total = index.words.length;
  const skipCapitalised = o.captype === NOCAP && !o.german;
  // prefixes the misspelling starts with: roots taking them are also scored in their prefixed form
  const starts = new Set(ctx.aff.prefixes.filter((pe) => pe.append !== '' && word.length > pe.append.length && word.startsWith(pe.append)));
  for (let i = 0; i < total; i++) {
    if (i % CLOCK_EVERY === CLOCK_EVERY - 1 && o.now() > o.deadline) break;
    const ph = index.ph[i];
    if (skipCapitalised && index.initCap[i] && ph === undefined) continue;
    const len = index.lens[i]!;
    let sc = -Infinity;
    if (Math.abs(n - len) <= 4) {
      const dict = index.words[i]!;
      sc = ngram3(grams, n, index.lowers[i]!, len) + leftCommonString(w, dict, casing);
      if (ph !== undefined) {
        const sc2 = ngram3(grams, n, casing.lower(ph), cpLength(ph)) + leftCommonString(w, ph, casing);
        if (sc2 > sc) sc = sc2;
      }
    }
    const pfx = starts.size > 0 ? index.prefixes[i] : undefined;
    if (pfx !== undefined) {
      for (const pe of pfx) {
        if (!starts.has(pe)) continue;
        const form = addPrefix(pe, index.words[i]!);
        if (form === null) continue;
        const fl = cpLength(form);
        if (Math.abs(n - fl) > 4) continue;
        const sc3 = ngram3(grams, n, casing.lower(form), fl) + leftCommonString(w, form, casing);
        if (sc3 > sc) sc = sc3;
      }
    }
    if (sc > roots.min) roots.offer(sc, i);
  }

  // 2. the threshold: the original word with every 4th character mangled, three ways
  let thresh = 0;
  for (let sp = 1; sp < 4; sp++) {
    const mw = [...w];
    for (let k = sp; k < n; k += 4) mw[k] = '*';
    thresh += ngram(n, w, mw, NGRAM_ANY_MISMATCH);
  }
  thresh = Math.trunc(thresh / 3) - 1;

  // 3. affixed forms of the best roots
  const guesses = new Best<Form>(MAX_GUESS);
  for (const { item: i } of roots.sorted()) {
    const forms = expandRoot(ctx, index.words[i]!, index.entries[i]!.flags, word, index.ph[i]);
    for (const form of forms) {
      const fw = Array.from(form.word);
      const lc = leftCommon(w, fw, casing);
      const sc = ngram(n, w, Array.from(casing.lower(form.word)), NGRAM_ANY_MISMATCH) + lc;
      if (sc > thresh) guesses.offer(sc, form);
    }
  }

  // 4. rescoring with the longest common subsequence and weighted n-grams
  const maxDiff = ctx.aff.maxDiff;
  const fact = maxDiff >= 0 ? (10 - maxDiff) / 5 : 1;
  const rescored = guesses.sorted().map(({ item, score }) => {
    const gl = Array.from(casing.lower(item.word));
    const len = gl.length;
    const lcs = lcsLength(w, gl);
    if (n === len && n === lcs) return { item, score: score + 2000 }; // the same letters, other case
    const re = ngram(2, w, gl, NGRAM_ANY_MISMATCH | NGRAM_WEIGHTED) + ngram(2, gl, w, NGRAM_ANY_MISMATCH | NGRAM_WEIGHTED);
    const pos = commonPositions(w, gl, casing);
    const s =
      2 * lcs -
      Math.abs(n - len) +
      leftCommon(w, gl, casing) +
      (pos.num > 0 ? 1 : 0) +
      (pos.swap ? 10 : 0) +
      ngram(4, w, gl, NGRAM_ANY_MISMATCH) +
      re +
      (re < (n + len) * fact ? -1000 : 0);
    return { item, score: s };
  });
  rescored.sort((x, y) => y.score - x.score);

  // 5. copy over: only excellent ones when there are some, the best weak one unless ONLYMAXDIFF
  const out: string[] = [];
  const extra: string[] = [];
  const existing = [...o.list];
  let same = false;
  for (const { item, score } of rescored) {
    const text = item.orig ?? item.word;
    let take = out.length < o.maxSugs && !(same && score <= 1000);
    if (take) {
      if (score > 1000) same = true;
      else if (score < -100) {
        same = true;
        if (out.length > 0 || ctx.aff.onlyMaxDiff) take = false;
      }
    }
    // not a previous suggestion or a previous suggestion with affixes; a word (Hunspell checks the guess itself)
    if (existing.some((s) => text.includes(s)) || !o.isWord(text)) continue;
    if (take) {
      out.push(text);
      existing.push(text);
    } else if (extra.length < MAX_EXTRA && !extra.includes(text)) extra.push(text);
  }
  return { suggestions: out, extra };
}

function leftCommonString(w: readonly string[], dict: string, casing: Casing): number {
  // fast path of leftCommon for BMP strings: compare code units
  const d0 = dict.codePointAt(0);
  const w0 = w[0];
  if (d0 === undefined || w0 === undefined) return 0;
  const first = String.fromCodePoint(d0);
  if (w0 !== first && w0 !== String.fromCodePoint(casing.lowerChar(d0))) return 0;
  let i = 1;
  let pos = first.length;
  while (i < w.length && pos < dict.length) {
    const ch = w[i]!;
    if (!dict.startsWith(ch, pos)) break;
    pos += ch.length;
    i++;
  }
  return i;
}
