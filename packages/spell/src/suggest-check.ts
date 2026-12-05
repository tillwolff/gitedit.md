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
 */
import { IN_CPD_BEGIN, IN_CPD_END, IN_CPD_NOT, type Hit } from './affix';
import type { Entry } from './dic';
import { hasFlag, ONLYUPCASE } from './flags';
import type { SuggestContext } from './suggest';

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
  /** `begin(base[0..i])` and `tail(base[i..])` by UTF-16 offset: 0 unknown, 1 false, 2 true. */
  private baseBegin = new Uint8Array(0);
  private baseTail = new Uint8Array(0);

  constructor(private readonly ctx: SuggestContext) {
    const rf = new Set<number>();
    for (const r of ctx.aff.compoundRules) for (const it of r) rf.add(it.flag);
    this.ruleFlags = rf;
  }

  /** The word the next candidates are derived from (its prefixes and suffixes are shared with the candidates). */
  setBase(word: string): void {
    if (word === this.base) return;
    this.base = word;
    this.baseBegin = new Uint8Array(word.length + 1);
    this.baseTail = new Uint8Array(word.length + 1);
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
    for (let k = min; k <= n - min; k++) {
      const i = b[k]!;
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

  private baseBeginAt(i: number): boolean {
    const v = this.baseBegin[i]!;
    if (v !== 0) return v === 2;
    const r = this.begin(this.base.slice(0, i), false);
    this.baseBegin[i] = r ? 2 : 1;
    return r;
  }

  private baseTailAt(i: number): boolean {
    const v = this.baseTail[i]!;
    if (v !== 0) return v === 2;
    const r = this.tail(this.base.slice(i));
    this.baseTail[i] = r ? 2 : 1;
    return r;
  }

  /** `false` when `c` (derived from the base word by one edit) cannot be a compound. */
  possible(c: string): boolean {
    const b = boundaries(c);
    const n = b.length - 1;
    const min = this.ctx.aff.compoundMin;
    if (n < 2 * min) return false;
    const w = this.base;
    const lim = Math.min(w.length, c.length);
    let pre = 0;
    while (pre < lim && w.charCodeAt(pre) === c.charCodeAt(pre)) pre++;
    let suf = 0;
    while (suf < lim - pre && w.charCodeAt(w.length - 1 - suf) === c.charCodeAt(c.length - 1 - suf)) suf++;
    const shift = w.length - c.length;
    const triple = this.ctx.aff.simplifiedTriple;
    for (let k = min; k <= n - min; k++) {
      const i = b[k]!;
      if (triple && k > 2 && c.codePointAt(b[k - 1]!) === c.codePointAt(b[k - 2]!)) {
        // the rest may start one letter earlier; check this split without shortcuts
        if (this.begin(c.slice(0, i), false) && (this.tail(c.slice(i)) || this.tail(c.slice(b[k - 1]!)))) return true;
        continue;
      }
      if (i <= pre) {
        if (this.baseBeginAt(i) && this.tail(c.slice(i))) return true;
      } else if (i >= c.length - suf) {
        if (this.baseTailAt(i + shift) && this.begin(c.slice(0, i), false)) return true;
      } else if (this.begin(c.slice(0, i), false) && this.tail(c.slice(i))) return true;
    }
    return false;
  }
}

/** Candidate checks with memos for one suggestion run. */
export class CandidateChecker {
  private readonly plainMemo = new Map<string, boolean>();
  private readonly compoundMemo = new Map<string, boolean>();
  readonly filter: CompoundFilter | null;
  /** Number of candidates that ran the full compound check (diagnostics and tests). */
  compoundChecks = 0;

  constructor(private readonly ctx: SuggestContext) {
    this.filter = ctx.checker.compounder.enabled ? new CompoundFilter(ctx) : null;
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
    if (word === '') return false;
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
