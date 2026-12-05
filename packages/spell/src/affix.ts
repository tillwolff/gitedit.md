/**
 * Affix stripping at lookup time (Hunspell 1.7 `affixmgr.cxx` / `affentry.cxx`), never by pre-expanding word forms
 * (FR-CHECK-12, D-33). Covers prefix + suffix cross products, strip/append, conditions, zero affixes, FULLSTRIP,
 * continuation classes (NEEDAFFIX, ONLYINCOMPOUND, COMPOUNDPERMITFLAG, CIRCUMFIX, compound flags carried by affixes),
 * suffixes on suffixes (`suffix_check_twosfx`) and suffixes enabling prefixes.
 *
 * Search order follows Hunspell: zero-length affixes first (last defined first), then by append length (shortest
 * first; equal appends last defined first). Like Hunspell, the affixes of the latest successful match are kept in
 * {@link Affixes.pfx} / {@link Affixes.sfx}; the compound checker reads them.
 */
import type { AffData, AffixEntry } from './aff';
import { testPrefixCondition, testSuffixCondition } from './condition';
import type { Entry, WordStore } from './dic';
import { hasFlag, type Flag } from './flags';

/** Where the word part sits (Hunspell IN_CPD_*). */
export const IN_CPD_NOT = 0;
export const IN_CPD_BEGIN = 1;
export const IN_CPD_END = 2;
export const IN_CPD_OTHER = 3;
export type InCompound = typeof IN_CPD_NOT | typeof IN_CPD_BEGIN | typeof IN_CPD_END | typeof IN_CPD_OTHER;

/** Cross-product option (Hunspell aeXPRODUCT). */
export const XPRODUCT = 1;

/** A dictionary entry reached by a check, with the dictionary word it belongs to. */
export interface Hit {
  readonly entry: Entry;
  readonly root: string;
}

function index(entries: readonly AffixEntry[]): { zero: AffixEntry[]; byAppend: Map<string, AffixEntry[]>; maxLen: number; byFlag: Map<Flag, AffixEntry[]> } {
  const zero: AffixEntry[] = [];
  const byAppend = new Map<string, AffixEntry[]>();
  const byFlag = new Map<Flag, AffixEntry[]>();
  let maxLen = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.append === '') zero.push(e);
    else {
      let list = byAppend.get(e.append);
      if (!list) byAppend.set(e.append, (list = []));
      list.push(e);
      maxLen = Math.max(maxLen, e.append.length);
    }
  }
  for (const e of entries) {
    let list = byFlag.get(e.flag);
    if (!list) byFlag.set(e.flag, (list = []));
    list.push(e);
  }
  return { zero, byAppend, maxLen, byFlag };
}

export class Affixes {
  /** Prefix and suffix of the latest successful check (Hunspell's `pfx` / `sfx` state). */
  pfx: AffixEntry | null = null;
  sfx: AffixEntry | null = null;

  /** Hunspell's `pfx` after the latest check (a method, so callers never keep a stale narrowed type). */
  lastPrefix(): AffixEntry | null {
    return this.pfx;
  }

  /** Hunspell's `sfx` after the latest check. */
  lastSuffix(): AffixEntry | null {
    return this.sfx;
  }

  readonly prefixesByFlag: ReadonlyMap<Flag, readonly AffixEntry[]>;
  readonly suffixesByFlag: ReadonlyMap<Flag, readonly AffixEntry[]>;
  /** Flags that occur in some continuation class (Hunspell `contclasses`). */
  readonly contClasses: ReadonlySet<Flag>;
  readonly haveContClass: boolean;

  private readonly zeroPfx: readonly AffixEntry[];
  private readonly pfxByAppend: ReadonlyMap<string, readonly AffixEntry[]>;
  private readonly maxPfx: number;
  private readonly zeroSfx: readonly AffixEntry[];
  private readonly sfxByAppend: ReadonlyMap<string, readonly AffixEntry[]>;
  private readonly maxSfx: number;
  private readonly fullStrip: boolean;
  private readonly needAffix: Flag | undefined;
  private readonly onlyInCompound: Flag | undefined;
  private readonly compoundPermit: Flag | undefined;
  private readonly circumfix: Flag | undefined;

  constructor(
    aff: AffData,
    private readonly store: WordStore,
  ) {
    const p = index(aff.prefixes);
    const s = index(aff.suffixes);
    this.zeroPfx = p.zero;
    this.pfxByAppend = p.byAppend;
    this.maxPfx = p.maxLen;
    this.prefixesByFlag = p.byFlag;
    this.zeroSfx = s.zero;
    this.sfxByAppend = s.byAppend;
    this.maxSfx = s.maxLen;
    this.suffixesByFlag = s.byFlag;
    const cont = new Set<Flag>();
    for (const e of [...aff.prefixes, ...aff.suffixes]) for (const f of e.cont) cont.add(f);
    this.contClasses = cont;
    this.haveContClass = cont.size > 0;
    this.fullStrip = aff.fullStrip;
    this.needAffix = aff.flags.needAffix;
    this.onlyInCompound = aff.flags.onlyInCompound;
    this.compoundPermit = aff.flags.compoundPermit;
    this.circumfix = aff.flags.circumfix;
  }

  /** Hunspell `affix_check`: prefixes (with cross products), suffixes, then twofold suffixes. */
  affixCheck(word: string, needflag: Flag | undefined, inCompound: InCompound): Hit | null {
    let rv = this.prefixCheck(word, inCompound, needflag);
    if (rv) return rv;
    rv = this.suffixCheck(word, 0, null, undefined, needflag, inCompound);
    if (this.haveContClass) {
      if (rv) return rv;
      rv = this.suffixCheckTwoSfx(word, 0, null, needflag);
      if (rv) return rv;
      rv = this.prefixCheckTwoSfx(word, IN_CPD_NOT, needflag);
    }
    return rv;
  }

  private prefixAllowed(pe: AffixEntry, inCompound: InCompound): boolean {
    // fogemorpheme (ONLYINCOMPOUND prefixes only inside compounds); prefixes at a compound end need COMPOUNDPERMITFLAG
    return (inCompound !== IN_CPD_NOT || !hasFlag(pe.cont, this.onlyInCompound)) && (inCompound !== IN_CPD_END || hasFlag(pe.cont, this.compoundPermit));
  }

  /** Hunspell `prefix_check`. */
  prefixCheck(word: string, inCompound: InCompound, needflag: Flag | undefined): Hit | null {
    this.pfx = null;
    for (const pe of this.zeroPfx) {
      if (!this.prefixAllowed(pe, inCompound)) continue;
      const rv = this.prefixCheckword(pe, word, inCompound, needflag);
      if (rv) {
        this.pfx = pe;
        return rv;
      }
    }
    const max = Math.min(this.maxPfx, word.length);
    for (let len = 1; len <= max; len++) {
      const list = this.pfxByAppend.get(word.slice(0, len));
      if (!list) continue;
      for (const pe of list) {
        if (!this.prefixAllowed(pe, inCompound)) continue;
        const rv = this.prefixCheckword(pe, word, inCompound, needflag);
        if (rv) {
          this.pfx = pe;
          return rv;
        }
      }
    }
    return null;
  }

  /** Hunspell `PfxEntry::checkword`. */
  private prefixCheckword(pe: AffixEntry, word: string, inCompound: InCompound, needflag: Flag | undefined): Hit | null {
    const rest = word.length - pe.append.length;
    if (!(rest > 0 || (rest === 0 && this.fullStrip))) return null;
    const tmp = pe.strip + word.slice(pe.append.length);
    if (!testPrefixCondition(pe.condition, tmp)) return null;
    if (!hasFlag(pe.cont, this.needAffix)) {
      for (let he = this.store.lookup(tmp); he; he = he.next) {
        if (he.flags.has(pe.flag) && (needflag === undefined || he.flags.has(needflag) || pe.cont.has(needflag))) return { entry: he, root: tmp };
      }
    }
    if (pe.cross) {
      const rv = this.suffixCheck(tmp, XPRODUCT, pe, undefined, needflag, inCompound);
      if (rv) return rv;
    }
    return null;
  }

  private suffixAllowed(se: AffixEntry, ppfx: AffixEntry | null, cclass: Flag | undefined, inCompound: InCompound): boolean {
    // suffixes are not allowed at the beginning of compounds, except with COMPOUNDPERMITFLAG
    if (inCompound === IN_CPD_BEGIN && !hasFlag(se.cont, this.compoundPermit)) return false;
    const circ = this.circumfix;
    if (circ !== undefined) {
      const p = ppfx !== null && ppfx.cont.has(circ);
      if (p !== se.cont.has(circ)) return false;
    }
    // fogemorpheme
    if (inCompound === IN_CPD_NOT && hasFlag(se.cont, this.onlyInCompound)) return false;
    // needaffix on prefix or first suffix
    if (cclass === undefined && hasFlag(se.cont, this.needAffix) && !(ppfx !== null && !hasFlag(ppfx.cont, this.needAffix))) return false;
    return true;
  }

  /** Hunspell `suffix_check`. */
  suffixCheck(
    word: string,
    sfxopts: number,
    ppfx: AffixEntry | null,
    cclass: Flag | undefined,
    needflag: Flag | undefined,
    inCompound: InCompound,
  ): Hit | null {
    const badflag = inCompound !== IN_CPD_NOT ? undefined : this.onlyInCompound;
    for (const se of this.zeroSfx) {
      if (cclass !== undefined && se.cont.size === 0) continue;
      if (!this.suffixAllowed(se, ppfx, cclass, inCompound)) continue;
      const rv = this.suffixCheckword(se, word, sfxopts, ppfx, cclass, needflag, badflag);
      if (rv) {
        this.sfx = se;
        return rv;
      }
    }
    if (word.length === 0) return null;
    const max = Math.min(this.maxSfx, word.length);
    for (let len = 1; len <= max; len++) {
      const list = this.sfxByAppend.get(word.slice(word.length - len));
      if (!list) continue;
      for (const se of list) {
        if (!this.suffixAllowed(se, ppfx, cclass, inCompound)) continue;
        if (inCompound === IN_CPD_END && ppfx === null && hasFlag(se.cont, this.onlyInCompound)) continue;
        const rv = this.suffixCheckword(se, word, sfxopts, ppfx, cclass, needflag, badflag);
        if (rv) {
          this.sfx = se;
          return rv;
        }
      }
    }
    return null;
  }

  /** Hunspell `SfxEntry::checkword`. */
  private suffixCheckword(
    se: AffixEntry,
    word: string,
    sfxopts: number,
    ppfx: AffixEntry | null,
    cclass: Flag | undefined,
    needflag: Flag | undefined,
    badflag: Flag | undefined,
  ): Hit | null {
    if (sfxopts & XPRODUCT && !se.cross) return null;
    const rest = word.length - se.append.length;
    if (!(rest > 0 || (rest === 0 && this.fullStrip))) return null;
    const tmp = word.slice(0, rest) + se.strip;
    if (!testSuffixCondition(se.condition, tmp)) return null;
    if (cclass !== undefined && !se.cont.has(cclass)) return null;
    for (let he = this.store.lookup(tmp); he; he = he.next) {
      const f = he.flags;
      if (
        (f.has(se.flag) || (ppfx !== null && ppfx.cont.has(se.flag))) &&
        (!(sfxopts & XPRODUCT) || (ppfx !== null && (f.has(ppfx.flag) || se.cont.has(ppfx.flag)))) &&
        (badflag === undefined || !f.has(badflag)) &&
        (needflag === undefined || f.has(needflag) || se.cont.has(needflag))
      )
        return { entry: he, root: tmp };
    }
    return null;
  }

  /** Hunspell `suffix_check_twosfx`: a suffix whose stem is itself a suffixed form (`cclass` = outer flag). */
  suffixCheckTwoSfx(word: string, sfxopts: number, ppfx: AffixEntry | null, needflag: Flag | undefined): Hit | null {
    for (const se of this.zeroSfx) {
      if (!this.contClasses.has(se.flag)) continue;
      const rv = this.checkTwoSfx(se, word, sfxopts, ppfx, needflag);
      if (rv) return rv;
    }
    if (word.length === 0) return null;
    const max = Math.min(this.maxSfx, word.length);
    for (let len = 1; len <= max; len++) {
      const list = this.sfxByAppend.get(word.slice(word.length - len));
      if (!list) continue;
      for (const se of list) {
        if (!this.contClasses.has(se.flag)) continue;
        const rv = this.checkTwoSfx(se, word, sfxopts, ppfx, needflag);
        if (rv) return rv;
      }
    }
    return null;
  }

  /** Hunspell `SfxEntry::check_twosfx`. */
  private checkTwoSfx(se: AffixEntry, word: string, sfxopts: number, ppfx: AffixEntry | null, needflag: Flag | undefined): Hit | null {
    if (sfxopts & XPRODUCT && !se.cross) return null;
    const rest = word.length - se.append.length;
    if (!(rest > 0 || (rest === 0 && this.fullStrip))) return null;
    const tmp = word.slice(0, rest) + se.strip;
    if (!testSuffixCondition(se.condition, tmp)) return null;
    if (ppfx !== null && !se.cont.has(ppfx.flag)) return this.suffixCheck(tmp, sfxopts, ppfx, se.flag, needflag, IN_CPD_NOT);
    return this.suffixCheck(tmp, 0, null, se.flag, needflag, IN_CPD_NOT);
  }

  /** Hunspell `prefix_check_twosfx`. */
  prefixCheckTwoSfx(word: string, inCompound: InCompound, needflag: Flag | undefined): Hit | null {
    this.pfx = null;
    for (const pe of this.zeroPfx) {
      const rv = this.prefixCheckTwoSfxEntry(pe, word, inCompound, needflag);
      if (rv) return rv;
    }
    const max = Math.min(this.maxPfx, word.length);
    for (let len = 1; len <= max; len++) {
      const list = this.pfxByAppend.get(word.slice(0, len));
      if (!list) continue;
      for (const pe of list) {
        const rv = this.prefixCheckTwoSfxEntry(pe, word, inCompound, needflag);
        if (rv) {
          this.pfx = pe;
          return rv;
        }
      }
    }
    return null;
  }

  /** Hunspell `PfxEntry::check_twosfx`. */
  private prefixCheckTwoSfxEntry(pe: AffixEntry, word: string, inCompound: InCompound, needflag: Flag | undefined): Hit | null {
    const rest = word.length - pe.append.length;
    if (!(rest > 0 || (rest === 0 && this.fullStrip))) return null;
    const tmp = pe.strip + word.slice(pe.append.length);
    if (!testPrefixCondition(pe.condition, tmp)) return null;
    if (pe.cross && inCompound !== IN_CPD_BEGIN) return this.suffixCheckTwoSfx(tmp, XPRODUCT, pe, needflag);
    return null;
  }
}
