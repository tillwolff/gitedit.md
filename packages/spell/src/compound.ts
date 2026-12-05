/**
 * Compound words (Hunspell 1.7 `compound_check`, FR-CHECK-12, D-33): every split point, recursively, with no limit on
 * the number of parts. The begin/middle/end flag may come from the root or from the continuation flags of an affix
 * (German: `Haus` + `SFX j 0 0/xoc` = compound begin). Supports COMPOUNDFLAG, COMPOUNDBEGIN/MIDDLE/END,
 * COMPOUNDPERMITFLAG, COMPOUNDFORBIDFLAG, ONLYINCOMPOUND, NEEDAFFIX, FORBIDDENWORD (a forbidden part stops the whole
 * check), COMPOUNDRULE (with `*` and `?`), CHECKCOMPOUND{DUP,REP,CASE,TRIPLE,PATTERN}, SIMPLIFIEDTRIPLE, FORCEUCASE,
 * COMPOUNDROOT and COMPOUNDWORDMAX. Not supported: Hungarian syllable rules and the CHECKCOMPOUNDPATTERN replacement
 * ("simplified compound") form.
 *
 * Splits are memoised per (rest of the word, begin/middle position), and a step budget bounds pathological words, so a
 * long unknown word costs O(n²) part checks instead of growing exponentially (Hunspell uses a 50 ms time limit).
 */
import type { AffData, CompoundPattern, CompoundRule } from './aff';
import { IN_CPD_BEGIN, IN_CPD_END, IN_CPD_NOT, type Affixes, type Hit } from './affix';
import type { Casing } from './casing';
import type { Entry, WordStore } from './dic';
import { hasFlag, ONLYUPCASE, type Flag } from './flags';

/** Hunspell `spell()` info bits. */
export const SPELL_COMPOUND = 1 << 0;
export const SPELL_FORBIDDEN = 1 << 1;
export const SPELL_ALLCAP = 1 << 2;
export const SPELL_NOCAP = 1 << 3;
export const SPELL_INITCAP = 1 << 4;
export const SPELL_ORIGCAP = 1 << 5;
export const SPELL_WARN = 1 << 6;
export const SPELL_COMPOUND_2 = 1 << 7;

export interface SpellInfo {
  v: number;
}

/** Maximum number of words in a compound (Hunspell passes 100). */
const MAX_WORDNUM = 100;

/** Upper bound for split attempts in one top-level compound check. */
export const COMPOUND_STEP_BUDGET = 50_000;

interface CompoundRun {
  readonly info: SpellInfo;
  readonly isSug: boolean;
  /** Entries of the current COMPOUNDRULE path (Hunspell `rwords`). */
  readonly rwords: (Entry | null)[];
  readonly memo: Map<string, Hit | null>;
  steps: number;
  exhausted: boolean;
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

export class Compounder {
  /** Set after a check that ran out of its step budget (tests and diagnostics). */
  lastExhausted = false;

  private readonly f: AffData['flags'];
  private readonly rules: readonly CompoundRule[];
  private readonly ruleFlags: ReadonlySet<Flag>;
  private readonly patterns: readonly CompoundPattern[];
  private readonly memoWordnum: boolean;

  constructor(
    private readonly aff: AffData,
    private readonly store: WordStore,
    private readonly affixes: Affixes,
    private readonly casing: Casing,
  ) {
    this.f = aff.flags;
    this.rules = aff.compoundRules;
    this.patterns = aff.compoundPatterns;
    const rf = new Set<Flag>();
    for (const r of this.rules) for (const it of r) rf.add(it.flag);
    this.ruleFlags = rf;
    // Without COMPOUNDWORDMAX / COMPOUNDROOT the result depends on the word number only through "first part or not".
    this.memoWordnum = aff.compoundWordMax >= 0 || aff.flags.compoundRoot !== undefined;
  }

  /** Hunspell `get_compound()`: compounding is on. */
  get enabled(): boolean {
    return this.f.compoundFlag !== undefined || this.f.compoundBegin !== undefined || this.rules.length > 0;
  }

  /** Top-level compound check of a whole word (Hunspell `compound_check(word, 0, …)`). */
  check(word: string, info: SpellInfo, isSug = false): Hit | null {
    const run: CompoundRun = { info, isSug, rwords: [], memo: new Map(), steps: COMPOUND_STEP_BUDGET, exhausted: false };
    const r = this.compound(word, 0, 0, null, run);
    this.lastExhausted = run.exhausted;
    return r;
  }

  private has(e: Entry, flag: Flag | undefined): boolean {
    return flag !== undefined && e.flags.has(flag);
  }

  /** The forbidden / hidden / no-suggest test of Hunspell's "check forbiddenwords". */
  private bad(e: Entry, run: CompoundRun): boolean {
    return this.has(e, this.f.forbidden) || e.flags.has(ONLYUPCASE) || (run.isSug && this.has(e, this.f.noSuggest));
  }

  private compound(word: string, wordnum: number, wnum: number, words0: (Entry | null)[] | null, run: CompoundRun): Hit | null {
    const memoKey = words0 === null ? `${this.memoWordnum ? wordnum : Math.min(wordnum, 1)}\u0000${word}` : null;
    if (memoKey !== null) {
      const m = run.memo.get(memoKey);
      if (m !== undefined) return m;
    }
    const r = this.compoundUncached(word, wordnum, wnum, words0, run);
    if (memoKey !== null && !run.exhausted) run.memo.set(memoKey, r);
    return r;
  }

  private compoundUncached(word: string, wordnum0: number, wnum: number, words0: (Entry | null)[] | null, run: CompoundRun): Hit | null {
    const f = this.f;
    const a = this.affixes;
    const b = boundaries(word);
    const n = b.length - 1;
    const cpdmin = this.aff.compoundMin;
    const info = run.info;

    const firstPass = words0 ? 1 : 0;
    const lastPass = this.rules.length > 0 && wordnum0 === 0 ? 1 : firstPass;

    for (let k = cpdmin; k <= n - cpdmin; k++) {
      if (--run.steps < 0) {
        run.exhausted = true;
        return null;
      }
      const i = b[k]!;
      const st = word.slice(0, i);
      // pass 0: compound flags; pass 1 (top level only): COMPOUNDRULE (Hunspell's `onlycpdrule` loop)
      for (let pass = firstPass; pass <= lastPass; pass++) {
        const ruleMode = pass === 1;
        let words = words0;
        let wordnum = wordnum0;
        const oldwordnum = wordnum;
        let checkedPrefix = false;

        // FIRST WORD
        a.sfx = null;
        a.pfx = null;
        let rv = this.store.lookup(st);
        // dictionary stems with COMPOUNDFORBIDFLAG never start a compound (overrides COMPOUNDPERMITFLAG)
        if (rv && this.has(rv, f.compoundForbid)) continue;
        const firstOk = (e: Entry): boolean => {
          if (this.has(e, f.needAffix)) return false;
          if (!ruleMode)
            return (
              (!words && this.has(e, f.compoundFlag)) || (!wordnum && this.has(e, f.compoundBegin)) || (!!wordnum && !words && this.has(e, f.compoundMiddle))
            );
          if (this.rules.length === 0 || (words === null && wordnum !== 0)) return false;
          if (!this.ruleStep(words ?? run.rwords, wnum, e, false)) return false;
          words ??= run.rwords;
          return true;
        };
        while (rv && !firstOk(rv)) rv = rv.next;

        let first: Hit | null = null;
        if (rv) {
          if (this.has(rv, f.forbidden) || rv.flags.has(ONLYUPCASE) || (run.isSug && this.has(rv, f.noSuggest))) continue;
          first = { entry: rv, root: st };
        } else {
          if (ruleMode) continue;
          if (f.compoundFlag !== undefined) {
            first = a.prefixCheck(st, IN_CPD_BEGIN, f.compoundFlag);
            if (!first) {
              first = a.suffixCheck(st, 0, null, undefined, f.compoundFlag, IN_CPD_BEGIN);
              if (!first && this.aff.compoundMoreSuffixes) first = a.suffixCheckTwoSfx(st, 0, null, f.compoundFlag);
              const sfx = a.lastSuffix();
              if (first && sfx && (hasFlag(sfx.cont, f.compoundForbid) || hasFlag(sfx.cont, f.compoundEnd))) first = null;
            }
          }
          if (!first) {
            const flag = wordnum === 0 ? f.compoundBegin : f.compoundMiddle;
            if (flag !== undefined) {
              first =
                a.suffixCheck(st, 0, null, undefined, flag, IN_CPD_BEGIN) ??
                (this.aff.compoundMoreSuffixes ? a.suffixCheckTwoSfx(st, 0, null, flag) : null) ??
                a.prefixCheck(st, IN_CPD_BEGIN, flag);
            }
          }
          if (first) checkedPrefix = true;
        }

        // affixes with COMPOUNDFORBIDFLAG; compound end / middle flags on the affixes of a dictionary stem
        const pfx1 = a.lastPrefix();
        const sfx1 = a.lastSuffix();
        const affixHas = (flag: Flag | undefined) => (pfx1 !== null && hasFlag(pfx1.cont, flag)) || (sfx1 !== null && hasFlag(sfx1.cont, flag));
        if (first && affixHas(f.compoundForbid)) first = null;
        if (first && !checkedPrefix && affixHas(f.compoundEnd)) first = null;
        if (first && !checkedPrefix && wordnum === 0 && affixHas(f.compoundMiddle)) first = null;

        // a forbidden (or hidden) first part found through an affix stops the whole check
        if (first && this.bad(first.entry, run)) return null;
        if (first && this.has(first.entry, f.compoundRoot)) wordnum++;

        // first word is acceptable in compound words?
        if (!first) continue;
        const fe = first.entry;
        if (
          !(
            checkedPrefix ||
            (words !== null && words[wnum]) ||
            this.has(fe, f.compoundFlag) ||
            (oldwordnum === 0 && this.has(fe, f.compoundBegin)) ||
            (oldwordnum > 0 && this.has(fe, f.compoundMiddle))
          ) ||
          (this.aff.checkCompoundTriple && !words && this.tripleAt(word, b, k)) ||
          (this.aff.checkCompoundCase && !words && i < word.length && this.caseBoundary(word, i))
        )
          continue;

        // NEXT WORD(S)
        const rvFirst = first;
        const secondOk = (e: Entry): boolean => {
          if (this.has(e, f.needAffix)) return false;
          if (words === null) return this.has(e, f.compoundFlag) || this.has(e, f.compoundEnd);
          return this.rules.length > 0 && this.ruleStep(words, wnum + 1, e, true);
        };
        let striple = false;
        let checkedStriple = false;
        let k2 = k;
        do {
          if (this.aff.simplifiedTriple) {
            if (striple) {
              checkedStriple = true;
              k2--; // check "fahrt" instead of "ahrt" in "Schiffahrt"
            } else if (k > 2 && this.cpAt(word, b, k - 1) === this.cpAt(word, b, k - 2)) striple = true;
          }
          const i2 = b[k2]!;
          const rest = word.slice(i2);

          let rv2 = this.store.lookup(rest);
          while (rv2 && !secondOk(rv2)) rv2 = rv2.next;
          if (rv2 && this.has(rv2, f.forceUcase) && !(info.v & SPELL_ORIGCAP)) rv2 = null;
          if (rv2 && words !== null && words[wnum + 1]) return rvFirst;

          const oldwordnum2 = wordnum;
          if (rv2 && this.has(rv2, f.compoundRoot)) wordnum++;
          if (rv2 && this.bad(rv2, run)) return null;

          // second word is acceptable, as a root?
          if (
            rv2 &&
            (this.has(rv2, f.compoundFlag) || this.has(rv2, f.compoundEnd)) &&
            (this.aff.compoundWordMax === -1 || wordnum + 1 < this.aff.compoundWordMax) &&
            (this.patterns.length === 0 || (i2 < word.length && !this.patternAt(word, i2, rvFirst, { entry: rv2, root: rest }))) &&
            (!this.aff.checkCompoundDup || rv2 !== rvFirst.entry)
          ) {
            if ((this.aff.checkCompoundRep && this.repCheck(word)) || this.wordPairCheck(word)) return null;
            return rvFirst;
          }
          wordnum = oldwordnum2;

          // perhaps the second word has a prefix and/or suffix
          a.sfx = null;
          let rv3: Hit | null = f.compoundFlag !== undefined && !ruleMode && i2 < word.length ? a.affixCheck(rest, f.compoundFlag, IN_CPD_END) : null;
          if (!rv3 && f.compoundEnd !== undefined && !ruleMode) {
            a.sfx = null;
            a.pfx = null;
            if (i2 < word.length) rv3 = a.affixCheck(rest, f.compoundEnd, IN_CPD_END);
          }
          if (!rv3 && this.rules.length > 0 && words !== null) {
            if (i2 < word.length) rv3 = a.affixCheck(rest, undefined, IN_CPD_END);
            if (rv3 && this.ruleStep(words, wnum + 1, rv3.entry, true)) return rvFirst;
            rv3 = null;
          }
          if (rv3 && this.patterns.length > 0 && this.patternAt(word, i2, rvFirst, rv3)) rv3 = null;
          const pfx3 = a.lastPrefix();
          const sfx3 = a.lastSuffix();
          if (rv3 && ((pfx3 !== null && hasFlag(pfx3.cont, f.compoundForbid)) || (sfx3 !== null && hasFlag(sfx3.cont, f.compoundForbid)))) rv3 = null;
          if (rv3 && this.has(rv3.entry, f.forceUcase) && !(info.v & SPELL_ORIGCAP)) rv3 = null;
          if (rv3 && this.bad(rv3.entry, run)) return null;
          if (rv3 && this.has(rv3.entry, f.compoundRoot)) wordnum++;
          if (
            rv3 &&
            (this.aff.compoundWordMax === -1 || wordnum + 1 < this.aff.compoundWordMax) &&
            (!this.aff.checkCompoundDup || rv3.entry !== rvFirst.entry)
          ) {
            if ((this.aff.checkCompoundRep && this.repCheck(word)) || this.wordPairCheck(word)) return null;
            return rvFirst;
          }
          wordnum = oldwordnum2;

          // perhaps the second word is a compound word (recursive call)
          let rv4: Hit | null = null;
          if (!(info.v & SPELL_COMPOUND_2) && wordnum + 2 < MAX_WORDNUM) {
            rv4 = this.compound(rest, wordnum + 1, wnum + 1, words, run);
            if (run.exhausted) return null;
            if (rv4 && this.patterns.length > 0 && this.patternAt(word, i2, rvFirst, rv4)) rv4 = null;
          }
          if (rv4) {
            // forbid a compound that is a dictionary word pair or a non-compound word with a typical fault
            if (this.wordPairCheck(word)) return null;
            if (this.aff.checkCompoundRep && this.repCheck(word)) return null;
            if (word.startsWith(rv4.root, i2)) {
              // the first two parts as one word: a typical fault, or (with the whole word) a forbidden word
              const head = word.slice(0, i2 + rv4.root.length);
              if ((this.aff.checkCompoundRep && this.repCheck(head)) || this.wordPairCheck(head)) continue;
              if (f.forbidden !== undefined) {
                const whole = this.store.lookup(word);
                const rv5: Hit | null = whole ? { entry: whole, root: word } : a.affixCheck(word, undefined, IN_CPD_NOT);
                if (rv5 && rv5.entry.flags.has(f.forbidden) && rv5.root.startsWith(head)) return null;
              }
            }
            return rvFirst;
          }
        } while (striple && !checkedStriple);
      }
    }
    return null;
  }

  private cpAt(word: string, b: readonly number[], k: number): number {
    return word.codePointAt(b[k]!) ?? -1;
  }

  /** CHECKCOMPOUNDTRIPLE: three equal letters at the boundary before code point `k`. */
  private tripleAt(word: string, b: readonly number[], k: number): boolean {
    const prev = this.cpAt(word, b, k - 1);
    if (prev !== this.cpAt(word, b, k)) return false;
    return (k > 1 && prev === this.cpAt(word, b, k - 2)) || (k + 1 < b.length - 1 && prev === this.cpAt(word, b, k + 1));
  }

  /** CHECKCOMPOUNDCASE: an uppercase (or caseless) letter on either side of the boundary, unless one side is `-`. */
  private caseBoundary(word: string, i: number): boolean {
    const after = word.codePointAt(i) ?? 0;
    let j = i - 1;
    const lo = word.charCodeAt(j);
    if (lo >= 0xdc00 && lo <= 0xdfff && j > 0) j--;
    const before = word.codePointAt(j) ?? 0;
    const c = this.casing;
    return (c.upperChar(after) === after || c.upperChar(before) === before) && after !== 0x2d && before !== 0x2d;
  }

  /** CHECKCOMPOUNDPATTERN: a forbidden pattern at the boundary `pos` between parts `r1` and `r2`. */
  private patternAt(word: string, pos: number, r1: Hit | null, r2: Hit | null): boolean {
    for (const p of this.patterns) {
      if (!word.startsWith(p.pattern2, pos)) continue;
      if (r1 && p.cond !== undefined && !r1.entry.flags.has(p.cond)) continue;
      if (r2 && p.cond2 !== undefined && !r2.entry.flags.has(p.cond2)) continue;
      if (p.pattern === '') return true;
      if (p.pattern.startsWith('0')) {
        if (r1 && r1.root.length <= pos && word.startsWith(r1.root, pos - r1.root.length)) return true;
      } else if (pos >= p.pattern.length && word.startsWith(p.pattern, pos - p.pattern.length)) return true;
    }
    return false;
  }

  /** Hunspell `candidate_check`: a dictionary word, possibly with affixes. */
  private candidate(word: string): boolean {
    return this.store.lookup(word) !== null || this.affixes.affixCheck(word, undefined, IN_CPD_NOT) !== null;
  }

  /** CHECKCOMPOUNDREP: the word with one REP replacement is a dictionary word (a typical fault, not a compound). */
  private repCheck(word: string): boolean {
    if (word.length < 2) return false;
    for (const r of this.aff.rep) {
      const out = r.out[0];
      if (out === '') continue;
      for (let at = word.indexOf(r.pattern); at >= 0; at = word.indexOf(r.pattern, at + 1)) {
        if (this.candidate(word.slice(0, at) + out + word.slice(at + r.pattern.length))) return true;
      }
    }
    return false;
  }

  /** A compound that exists in the dictionary as two words separated by a space is not accepted as a compound. */
  private wordPairCheck(word: string): boolean {
    if (!this.store.hasSpace) return false;
    const b = boundaries(word);
    if (b.length - 1 <= 2) return false;
    for (let k = 1; k < b.length - 1; k++) {
      const i = b[k]!;
      if (this.candidate(`${word.slice(0, i)} ${word.slice(i)}`)) return true;
    }
    return false;
  }

  /**
   * COMPOUNDRULE step (Hunspell `defcpd_check`): sets `words[wnum] = rv` and tests the parts `words[0..wnum]` against
   * every rule; `all` = a full match, otherwise a prefix of a match. On failure `words[wnum]` is cleared.
   */
  private ruleStep(words: (Entry | null)[], wnum: number, rv: Entry, all: boolean): boolean {
    words[wnum] = rv;
    let any = false;
    for (const fl of rv.flags) if (this.ruleFlags.has(fl)) any = true;
    if (any) {
      for (const rule of this.rules) if (ruleMatches(rule, words, wnum, all)) return true;
    }
    words[wnum] = null;
    return false;
  }
}

/** Does the part sequence `words[0..last]` match `rule` (fully, or as a prefix of a match)? NFA simulation. */
export function ruleMatches(rule: CompoundRule, words: readonly (Entry | null)[], last: number, all: boolean): boolean {
  const closure = (states: Set<number>): Set<number> => {
    const out = new Set<number>();
    const stack = [...states];
    while (stack.length > 0) {
      const s = stack.pop()!;
      if (out.has(s)) continue;
      out.add(s);
      const it = rule[s];
      if (it && it.q !== '') stack.push(s + 1); // `*` and `?` may match nothing
    }
    return out;
  };
  let states = closure(new Set([0]));
  for (let w = 0; w <= last; w++) {
    const e = words[w];
    if (!e) return false;
    const next = new Set<number>();
    for (const s of states) {
      const it = rule[s];
      if (!it || !e.flags.has(it.flag)) continue;
      next.add(it.q === '*' ? s : s + 1);
    }
    if (next.size === 0) return false;
    states = closure(next);
  }
  return all ? states.has(rule.length) : states.size > 0;
}
