/**
 * Candidate checks of the suggestion phases (Hunspell `SuggestMgr::checkword`, FR-CHECK-12, D-33): case-sensitive,
 * no BREAK, no case fallbacks. `plain` accepts dictionary words and affixed forms whose root may be suggested (not
 * FORBIDDENWORD, NOSUGGEST, SUBSTANDARD, ONLYINCOMPOUND, NEEDAFFIX pseudo-roots or hidden all-caps homonyms);
 * `compound` accepts compounds only.
 *
 * Unlike Hunspell (which limits compound suggestions to two parts), compounds of any length are accepted, so typos in
 * long German compounds are corrected. Checking thousands of candidates with the full compound algorithm would be
 * slow, so {@link CompoundFilter} first rules out candidates that cannot be compounds: a superset of the compound
 * check (every split needs a possible first part and a possible rest), memoised by string and, for the parts that a
 * candidate shares with the word it was derived from, by position — an edit changes one place, so most parts are known.
 * Only candidates that pass run the real compound check.
 *
 * Both checks first ask {@link PartIndex} whether any dictionary form can be that long where the string starts: most
 * candidates derived from a long misspelled compound fail that one binary search, and the compound filter only tries
 * first parts up to that length (B11, NFR-03).
 */
import { IN_CPD_BEGIN, IN_CPD_END, IN_CPD_NOT, type Hit } from './affix';
import type { Entry } from './dic';
import { hasFlag, ONLYUPCASE } from './flags';
import type { SuggestContext } from './suggest';
import type { PartIndex } from './suggest-span';

/**
 * Whether the dictionary joins words freely (COMPOUNDFLAG or COMPOUNDBEGIN, such as German): only there do candidates
 * of long misspelled compounds come up, which is what the {@link PartIndex} bound is for. Elsewhere (no compounds, or
 * COMPOUNDRULE alone, such as English ordinals) it costs more than it saves.
 */
export function joinsFreely(ctx: SuggestContext): boolean {
  const f = ctx.aff.flags;
  return ctx.checker.compounder.enabled && (f.compoundFlag !== undefined || f.compoundBegin !== undefined);
}

/** UTF-16 offsets of the code point boundaries of `s` (`[0, …, s.length]`). */
function boundaries(s: string): number[] {
  const out: number[] = [0];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) i++;
    }
    out.push(i + 1);
  }
  return out;
}

/**
 * A necessary condition for the compound check (`Compounder.check` with `isSug`): it accepts every word the compound
 * check accepts, and rejects most others cheaply. Rejections of the real check (forbidden parts, CHECKCOMPOUND*,
 * patterns, COMPOUNDWORDMAX, FORCEUCASE, …) are ignored here; the caller runs the real check afterwards.
 */
export class CompoundFilter {
  private readonly firstMemo = new Map<string, boolean>();
  private readonly middleMemo = new Map<string, boolean>();
  private readonly tailMemo = new Map<string, boolean>();
  private readonly ruleFlags: ReadonlySet<number>;
  private base = '';
  /** `tail(base[i..])` by UTF-16 offset: 0 unknown, 1 false, 2 true. */
  private baseTail = new Uint8Array(0);
  /** {@link baseStarts} of the base word, once computed. */
  private starts: number[] | null = null;

  /** The length bound ({@link joinsFreely} dictionaries only). */
  private readonly parts: PartIndex | null;

  constructor(private readonly ctx: SuggestContext) {
    this.parts = joinsFreely(ctx) ? ctx.suggestData.partIndex() : null;
    const rf = new Set<number>();
    for (const r of ctx.aff.compoundRules) for (const it of r) rf.add(it.flag);
    this.ruleFlags = rf;
  }

  /** The word the next candidates are derived from (its prefixes and suffixes are shared with the candidates). */
  setBase(word: string): void {
    if (word === this.base) return;
    this.base = word;
    this.baseTail = new Uint8Array(word.length + 1);
    this.starts = null;
  }

  /** {@link PartIndex.span}, or the length of `s` without the bound. */
  private span(s: string): number {
    return this.parts === null ? s.length : this.parts.span(s);
  }

  private hasRuleFlag(e: Entry): boolean {
    if (this.ruleFlags.size === 0) return false;
    for (const fl of e.flags) if (this.ruleFlags.has(fl)) return true;
    return false;
  }

  /** Could `st` be the first part of a compound (`mid`: a middle part, after another part)? */
  begin(st: string, mid: boolean): boolean {
    const memo = mid ? this.middleMemo : this.firstMemo;
    let r = memo.get(st);
    if (r === undefined) {
      r = this.computeBegin(st, mid);
      memo.set(st, r);
    }
    return r;
  }

  private computeBegin(st: string, mid: boolean): boolean {
    if (this.parts !== null && !this.parts.possible(st)) return false;
    const f = this.ctx.aff.flags;
    for (let e = this.ctx.store.lookup(st); e; e = e.next) {
      if (hasFlag(e.flags, f.needAffix)) continue;
      if (hasFlag(e.flags, f.compoundFlag) || hasFlag(e.flags, mid ? f.compoundMiddle : f.compoundBegin) || this.hasRuleFlag(e)) return true;
    }
    const a = this.ctx.checker.affixes;
    const more = this.ctx.aff.compoundMoreSuffixes;
    if (f.compoundFlag !== undefined) {
      if (a.prefixCheck(st, IN_CPD_BEGIN, f.compoundFlag)) return true;
      if (a.suffixCheck(st, 0, null, undefined, f.compoundFlag, IN_CPD_BEGIN)) return true;
      if (more && a.suffixCheckTwoSfx(st, 0, null, f.compoundFlag)) return true;
    }
    const flag = mid ? f.compoundMiddle : f.compoundBegin;
    if (flag !== undefined) {
      if (a.suffixCheck(st, 0, null, undefined, flag, IN_CPD_BEGIN)) return true;
      if (more && a.suffixCheckTwoSfx(st, 0, null, flag)) return true;
      if (a.prefixCheck(st, IN_CPD_BEGIN, flag)) return true;
    }
    return false;
  }

  /** Could `s` be the last part of a compound? */
  private end(s: string): boolean {
    if (this.parts !== null && !this.parts.possible(s)) return false;
    const f = this.ctx.aff.flags;
    for (let e = this.ctx.store.lookup(s); e; e = e.next) {
      if (hasFlag(e.flags, f.needAffix)) continue;
      if (hasFlag(e.flags, f.compoundFlag) || hasFlag(e.flags, f.compoundEnd) || this.hasRuleFlag(e)) return true;
    }
    const a = this.ctx.checker.affixes;
    if (f.compoundFlag !== undefined && a.affixCheck(s, f.compoundFlag, IN_CPD_END)) return true;
    if (f.compoundEnd !== undefined && a.affixCheck(s, f.compoundEnd, IN_CPD_END)) return true;
    if (this.ruleFlags.size > 0) {
      const h = a.affixCheck(s, undefined, IN_CPD_END);
      if (h && this.hasRuleFlag(h.entry)) return true;
    }
    return false;
  }

  /** Could `s` be the rest of a compound after a part: a last part, or a middle part followed by such a rest? */
  tail(s: string): boolean {
    let r = this.tailMemo.get(s);
    if (r !== undefined) return r;
    this.tailMemo.set(s, false); // cycle guard (cannot happen: parts are never empty)
    r = this.end(s) || this.splits(s, true);
    this.tailMemo.set(s, r);
    return r;
  }

  /** Some split of `s` into a (first or middle) part and a possible rest. */
  private splits(s: string, mid: boolean): boolean {
    const b = boundaries(s);
    const n = b.length - 1;
    const min = this.ctx.aff.compoundMin;
    const triple = this.ctx.aff.simplifiedTriple;
    // no first part is longer than the span of `s`
    const span = this.span(s);
    for (let k = min; k <= n - min; k++) {
      const i = b[k]!;
      if (i > span) break;
      const rest = s.slice(i);
      const known = this.tailMemo.get(rest);
      if (known === false && !(triple && k > 2)) continue;
      if (!this.begin(s.slice(0, i), mid)) continue;
      if (known ?? this.tail(rest)) return true;
      // SIMPLIFIEDTRIPLE: "Schiffahrt" = "Schiff" + "fahrt" (the rest starts one letter earlier)
      if (triple && k > 2 && s.codePointAt(b[k - 1]!) === s.codePointAt(b[k - 2]!) && this.tail(s.slice(b[k - 1]!))) return true;
    }
    return false;
  }

  private baseTailAt(i: number): boolean {
    const v = this.baseTail[i]!;
    if (v !== 0) return v === 2;
    const r = this.tail(this.base.slice(i));
    this.baseTail[i] = r ? 2 : 1;
    return r;
  }

  /**
   * Where a part can start in the base word (UTF-16 offsets, ascending): 0, and every end of a chain of a first part
   * and middle parts (`Lebens|versicherungs|…`), plus the position one letter earlier after a part that ends in a
   * doubled letter (SIMPLIFIEDTRIPLE). Computed once per base word.
   */
  private baseStarts(): readonly number[] {
    if (this.starts !== null) return this.starts;
    const w = this.base;
    const b = boundaries(w);
    const at = cpIndex(w, b);
    const min = this.ctx.aff.compoundMin;
    const triple = this.ctx.aff.simplifiedTriple;
    const found = new Set<number>([0]);
    const queue = [0];
    for (let q = 0; q < queue.length; q++) {
      const y = queue[q]!;
      const ky = at[y]!;
      const limit = y + this.span(w.slice(y));
      for (let k = ky + min; k < b.length; k++) {
        const x = b[k]!;
        if (x > limit) break;
        if (!this.begin(w.slice(y, x), y > 0)) continue;
        const next = [x];
        if (triple && k - ky > 2 && w.codePointAt(b[k - 1]!) === w.codePointAt(b[k - 2]!)) next.push(b[k - 1]!);
        for (const n of next) {
          if (found.has(n)) continue;
          found.add(n);
          queue.push(n);
        }
      }
    }
    this.starts = [...found].sort((a, b2) => a - b2);
    return this.starts;
  }

  /**
   * `false` when `c` (derived from the base word by an edit) cannot be a compound: no chain of a first part, middle
   * parts and a last part (each of at least COMPOUNDMIN letters) covers it. The parts before the edit are the base
   * word's ({@link baseStarts}), the rest after the edit is a rest of the base word ({@link baseTailAt}); only parts
   * that overlap the edit are looked up, and only as long as {@link PartIndex.span} allows (B11).
   */
  possible(c: string): boolean {
    const w = this.base;
    const lim = Math.min(w.length, c.length);
    let pre = 0;
    while (pre < lim && w.charCodeAt(pre) === c.charCodeAt(pre)) pre++;
    let suf = 0;
    while (suf < lim - pre && w.charCodeAt(w.length - 1 - suf) === c.charCodeAt(c.length - 1 - suf)) suf++;
    const b = boundaries(c);
    const n = b.length - 1;
    const min = this.ctx.aff.compoundMin;
    if (n < 2 * min) return false;
    const at = cpIndex(c, b);
    // the edited region [lo, hi) of c, widened to code point boundaries
    let lo = pre;
    while (at[lo] === -1) lo--;
    let hi = c.length - suf;
    while (at[hi] === -1) hi++;
    // a deletion at the very start leaves no base part before the edit: check without shortcuts
    if (hi === 0) return this.splitsFrom(c, b, at, 0);
    const shift = w.length - c.length;
    const starts: number[] = [];
    for (const y of this.baseStarts()) {
      if (y > lo) break;
      starts.push(y);
    }
    const seen = new Set(starts);
    const push = (x: number) => {
      if (seen.has(x)) return;
      seen.add(x);
      starts.push(x);
    };
    // behind the edit, c's rest is the base word's rest
    const tailAt = (x: number) => this.baseTailAt(x + shift);
    for (let q = 0; q < starts.length; q++) {
      const y = starts[q]!;
      // a base start at the end of a deletion: the base word's rest follows
      if (y >= hi) {
        if (y > 0 && tailAt(y)) return true;
        continue;
      }
      if (this.partsFrom(c, b, at, y, lo, hi, tailAt, push)) return true;
    }
    return false;
  }

  /**
   * Parts of `c` from `y` that end after `after` (or at the end of `c`). `true` when one is a last part, or a part that
   * ends at `hi` or later (behind the edit) is followed by a rest of the base word that can end a compound (`tailAt`,
   * looked up before the part, since it is memoised by position). Other part ends (and the SIMPLIFIEDTRIPLE start one
   * letter earlier) before `hi` go to `next`.
   */
  private partsFrom(
    c: string,
    b: readonly number[],
    at: Int32Array,
    y: number,
    after: number,
    hi: number,
    tailAt: (x: number) => boolean,
    next: (x: number) => void,
  ): boolean {
    const n = b.length - 1;
    const min = this.ctx.aff.compoundMin;
    const triple = this.ctx.aff.simplifiedTriple;
    const ky = at[y]!;
    const limit = y + this.span(y === 0 ? c : c.slice(y));
    for (let k = ky + min; k <= n; k++) {
      const x = b[k]!;
      if (x > limit) break;
      // a part that ends before the edit is the base word's (its end is a base start), unless it is the last part
      if (x <= after && k !== n) continue;
      if (k === n) {
        if (y > 0 && this.end(c.slice(y, x))) return true;
        break;
      }
      if (n - k < min) continue;
      // SIMPLIFIEDTRIPLE: after a part that ends in a doubled letter, the next part may start one letter earlier
      const earlier = triple && k - ky > 2 && c.codePointAt(b[k - 1]!) === c.codePointAt(b[k - 2]!) ? b[k - 1]! : -1;
      const behind = x >= hi && tailAt(x);
      if (x >= hi && !behind && earlier < 0) continue;
      if (!this.begin(c.slice(y, x), y > 0)) continue;
      if (behind) return true;
      if (x < hi) next(x);
      if (earlier >= 0) {
        if (earlier < hi) next(earlier);
        else if (tailAt(earlier)) return true;
      }
    }
    return false;
  }

  /** A compound check of `c` from `y` without the base word's shortcuts (chains of parts, worklist). */
  private splitsFrom(c: string, b: readonly number[], at: Int32Array, y0: number): boolean {
    const starts = [y0];
    const seen = new Set(starts);
    const push = (x: number) => {
      if (seen.has(x)) return;
      seen.add(x);
      starts.push(x);
    };
    for (let q = 0; q < starts.length; q++) if (this.partsFrom(c, b, at, starts[q]!, -1, Infinity, () => false, push)) return true;
    return false;
  }

  /**
   * Candidates with two letters forgotten at a part boundary of the base word (F35): `head + a + b + rest`, where the
   * part boundary of the candidate is before `a` (a base start: `Autobahnrast|stätte`), between `a` and `b` (the head
   * part takes `a`, typically a linking `s`: `Geburts|tag`) or after `b`. Only candidates whose parts around the
   * boundary pass the filter reach `emit`, which runs the real check; `false` from `emit` stops.
   */
  forgottenPairs(letters: readonly string[], emit: (candidate: string) => boolean): boolean {
    const w = this.base;
    const b = boundaries(w);
    const at = cpIndex(w, b);
    const n = b.length - 1;
    const min = this.ctx.aff.compoundMin;
    const starts = this.baseStarts();
    const isStart = new Set(starts);
    const tried = new Set<string>();
    const offer = (c: string): boolean => {
      if (tried.has(c)) return true;
      tried.add(c);
      return emit(c);
    };
    for (let k = 1; k < n; k++) {
      const y = b[k]!;
      const head = w.slice(0, y);
      const rest = w.slice(y);
      // the boundary before the pair: the rest after it is a new tail
      if (isStart.has(y) && k >= min) {
        for (const a of letters) {
          for (const c of letters) {
            if (this.tail(a + c + rest) && !offer(head + a + c + rest)) return false;
          }
        }
      }
      // the boundary after one or two of the letters: the head's last part takes them
      const restTail = n - k >= min && this.baseTailAt(y);
      for (const s of starts) {
        if (s >= y) break;
        if (k - at[s]! + 1 < min) continue;
        const part = w.slice(s, y);
        for (const a of letters) {
          if (n - k + 1 >= min && this.begin(part + a, s > 0)) {
            for (const c of letters) if (this.tail(c + rest) && !offer(head + a + c + rest)) return false;
          }
          if (!restTail) continue;
          for (const c of letters) if (this.begin(part + a + c, s > 0) && !offer(head + a + c + rest)) return false;
        }
      }
    }
    return true;
  }
}

/** Code point index of each UTF-16 offset of `s` that is a code point boundary, -1 inside a surrogate pair. */
function cpIndex(s: string, b: readonly number[]): Int32Array {
  const out = new Int32Array(s.length + 1).fill(-1);
  for (let k = 0; k < b.length; k++) out[b[k]!] = k;
  return out;
}

/** Candidate checks with memos for one suggestion run. */
export class CandidateChecker {
  private readonly plainMemo = new Map<string, boolean>();
  private readonly compoundMemo = new Map<string, boolean>();
  readonly filter: CompoundFilter | null;
  /** The length bound ({@link joinsFreely} dictionaries only). */
  private readonly parts: PartIndex | null;
  /** Number of candidates that ran the full compound check (diagnostics and tests). */
  compoundChecks = 0;

  constructor(private readonly ctx: SuggestContext) {
    this.filter = ctx.checker.compounder.enabled ? new CompoundFilter(ctx) : null;
    this.parts = joinsFreely(ctx) ? ctx.suggestData.partIndex() : null;
  }

  /** `checkword(word, 0)`: a dictionary word or an affixed form, not a compound. */
  plain(word: string): boolean {
    let r = this.plainMemo.get(word);
    if (r === undefined) {
      r = this.computePlain(word);
      this.plainMemo.set(word, r);
    }
    return r;
  }

  private computePlain(word: string): boolean {
    if (word === '' || (this.parts !== null && !this.parts.possible(word))) return false;
    const f = this.ctx.aff.flags;
    const a = this.ctx.checker.affixes;
    let rv: Hit | null = null;
    let he = this.ctx.store.lookup(word);
    if (he) {
      if (hasFlag(he.flags, f.forbidden) || hasFlag(he.flags, f.noSuggest) || hasFlag(he.flags, f.substandard)) return false;
      while (he && (hasFlag(he.flags, f.needAffix) || he.flags.has(ONLYUPCASE) || hasFlag(he.flags, f.onlyInCompound))) he = he.next;
      if (he) rv = { entry: he, root: word };
    } else rv = a.prefixCheck(word, IN_CPD_NOT, undefined);
    rv ??= a.suffixCheck(word, 0, null, undefined, undefined, IN_CPD_NOT);
    if (!rv && a.haveContClass) rv = a.suffixCheckTwoSfx(word, 0, null, undefined) ?? a.prefixCheckTwoSfx(word, IN_CPD_NOT, undefined);
    if (!rv) return false;
    const fl = rv.entry.flags;
    return !(hasFlag(fl, f.forbidden) || fl.has(ONLYUPCASE) || hasFlag(fl, f.noSuggest) || hasFlag(fl, f.onlyInCompound));
  }

  /** `checkword(word, 1)`: a compound (any number of parts) whose parts may be suggested. */
  compound(word: string): boolean {
    let r = this.compoundMemo.get(word);
    if (r === undefined) {
      r = this.computeCompound(word);
      this.compoundMemo.set(word, r);
    }
    return r;
  }

  private computeCompound(word: string): boolean {
    const filter = this.filter;
    if (filter === null || word === '' || !filter.possible(word)) return false;
    this.compoundChecks++;
    const rv = this.ctx.checker.compounder.check(word, { v: 0 }, true);
    if (!rv) return false;
    const f = this.ctx.aff.flags;
    const he = this.ctx.store.lookup(word);
    return !(he && (hasFlag(he.flags, f.forbidden) || hasFlag(he.flags, f.noSuggest)));
  }

  /** Hunspell `checkword(word, cpdsuggest)`. */
  check(word: string, cpd: number): boolean {
    return cpd === 0 ? this.plain(word) : this.compound(word);
  }
}
