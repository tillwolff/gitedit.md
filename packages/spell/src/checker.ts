/**
 * The Hunspell 1.7 `spell()` algorithm (FR-CHECK-12, D-33): ICONV, trailing dots (abbreviations), numbers, case classes
 * with their fallbacks (INITCAP -> lowercase, ALLCAP -> Initcap -> lowercase, apostrophe forms, CHECKSHARPS `SS` -> `ß`,
 * KEEPCASE, Turkic dotted I), FORBIDDENWORD stopping everything, `checkword` (dictionary, affixes, compounds) and the
 * BREAK recursion with its 10-break-point limit.
 */
import type { AffData } from './aff';
import { Affixes, IN_CPD_NOT, type Hit } from './affix';
import { ALLCAP, Casing, HUHCAP, HUHINITCAP, INITCAP, isTurkic, NOCAP } from './casing';
import { Compounder, SPELL_COMPOUND, SPELL_FORBIDDEN, SPELL_INITCAP, SPELL_ORIGCAP, SPELL_WARN, type SpellInfo } from './compound';
import { WordStore } from './dic';
import { hasFlag, ONLYUPCASE } from './flags';

/** Hunspell MAXSHARPS: at most this many `ss` are tried as `ß`. */
const MAX_SHARPS = 5;

export class Checker {
  readonly casing: Casing;
  readonly affixes: Affixes;
  readonly compounder: Compounder;
  /**
   * Root of the latest accepted word; `null` after a rejection, a number, or when BREAK accepted the word. Suggestions
   * use it to leave out words whose root is NOSUGGEST.
   */
  lastHit: Hit | null = null;
  /** Per top-level `spell()` memo of the BREAK recursion (parts are checked once). */
  private breakMemo: Map<string, boolean> | null = null;

  constructor(
    readonly aff: AffData,
    readonly store: WordStore,
    lang: string | undefined,
  ) {
    this.casing = new Casing(isTurkic(aff.lang) || isTurkic(lang));
    this.affixes = new Affixes(aff, store);
    this.compounder = new Compounder(aff, store, this.affixes, this.casing);
  }

  /** Hunspell `checkword`: dictionary entries, then affixes, then compounds. */
  checkWord(w: string, info: SpellInfo): Hit | null {
    const f = this.aff.flags;
    const word = this.aff.ignore === '' ? w : Array.from(w, (c) => (this.aff.ignore.includes(c) ? '' : c)).join('');
    if (word === '') return null;
    let he = this.store.lookup(word);
    if (he && hasFlag(he.flags, f.forbidden)) {
      info.v |= SPELL_FORBIDDEN;
      return null;
    }
    while (he && (hasFlag(he.flags, f.needAffix) || hasFlag(he.flags, f.onlyInCompound) || (info.v & SPELL_INITCAP && he.flags.has(ONLYUPCASE)))) he = he.next;
    if (he) return { entry: he, root: word };

    let hit = this.affixes.affixCheck(word, undefined, IN_CPD_NOT);
    if (hit && (hasFlag(hit.entry.flags, f.onlyInCompound) || (info.v & SPELL_INITCAP && hit.entry.flags.has(ONLYUPCASE)))) hit = null;
    if (hit) {
      if (hasFlag(hit.entry.flags, f.forbidden)) {
        info.v |= SPELL_FORBIDDEN;
        return null;
      }
      return hit;
    }
    if (this.compounder.enabled) {
      const c = this.compounder.check(word, info);
      if (c) {
        info.v |= SPELL_COMPOUND;
        return c;
      }
    }
    return null;
  }

  /** Hunspell `spell()`; `info` receives the SPELL_* bits of the last attempt (forbidden, compound, warn). */
  spell(word: string, info: SpellInfo = { v: 0 }): boolean {
    const outer = this.breakMemo === null;
    if (outer) this.breakMemo = new Map();
    try {
      return this.spellStack(word, info, []);
    } finally {
      if (outer) this.breakMemo = null;
    }
  }

  private spellStack(word: string, info: SpellInfo, stack: string[]): boolean {
    if (stack.includes(word)) return false;
    stack.push(word);
    try {
      return this.spellInternal(word, info, stack);
    } finally {
      stack.pop();
    }
  }

  /** A BREAK part: a fresh `spell()` (own info), memoised for the current top-level check. */
  private spellPart(part: string, stack: string[]): boolean {
    const memo = this.breakMemo;
    const known = memo?.get(part);
    if (known !== undefined) return known;
    const r = this.spellStack(part, { v: 0 }, stack);
    memo?.set(part, r);
    return r;
  }

  private isKeepcase(hit: Hit): boolean {
    return hasFlag(hit.entry.flags, this.aff.flags.keepCase);
  }

  private spellInternal(input: string, info: SpellInfo, stack: string[]): boolean {
    info.v = 0;
    const aff = this.aff;
    const casing = this.casing;
    const w = aff.iconv.convert(input);
    // cleanword2: leading blanks, trailing dots (abbreviation)
    let start = 0;
    while (start < w.length && w.charCodeAt(start) === 0x20) start++;
    let end = w.length;
    let abbv = 0;
    while (end > start && w.charCodeAt(end - 1) === 0x2e) {
      end--;
      abbv++;
    }
    this.lastHit = null;
    if (end <= start) return false;
    let scw = w.slice(start, end);
    const captype = casing.capType(scw);

    if (isNumber(scw)) return true; // lastHit stays null

    let rv: Hit | null = null;
    switch (captype) {
      case HUHCAP:
      case HUHINITCAP:
      case NOCAP: {
        if (captype !== NOCAP) info.v |= SPELL_ORIGCAP;
        rv = this.checkWord(scw, info);
        if (abbv && !rv) rv = this.checkWord(`${scw}.`, info);
        break;
      }
      case ALLCAP:
      case INITCAP: {
        if (captype === ALLCAP) {
          info.v |= SPELL_ORIGCAP;
          rv = this.checkWord(scw, info);
          if (rv) break;
          if (abbv) {
            rv = this.checkWord(`${scw}.`, info);
            if (rv) break;
          }
          // Catalan, French, Italian: SANT'ELIA -> Sant'Elia
          if (scw.includes("'")) {
            scw = casing.lower(scw);
            const apos = scw.indexOf("'");
            if (apos >= 0 && apos < scw.length - 1) {
              let part1 = scw.slice(0, apos + 1);
              const part2 = casing.initCap(scw.slice(apos + 1));
              scw = part1 + part2;
              rv = this.checkWord(scw, info);
              if (rv) break;
              part1 = casing.initCap(part1);
              scw = part1 + part2;
              rv = this.checkWord(scw, info);
              if (rv) break;
            }
          }
          if (aff.checkSharps && scw.includes('SS')) {
            scw = casing.lower(scw);
            let buf = scw;
            rv = this.spellSharps(buf, 0, 0, 0, info);
            if (!rv) {
              scw = casing.initCap(scw);
              rv = this.spellSharps(scw, 0, 0, 0, info);
            }
            if (abbv && !rv) {
              buf += '.';
              rv = this.spellSharps(buf, 0, 0, 0, info);
              if (!rv) rv = this.spellSharps(`${scw}.`, 0, 0, 0, info);
            }
            if (rv) break;
          }
        }
        // INITCAP (and ALLCAP falling through)
        const idot = scw.charCodeAt(0) === 0x130;
        info.v |= SPELL_ORIGCAP;
        if (captype === ALLCAP) {
          scw = casing.initCap(casing.lower(scw));
          if (idot) scw = `İ${scw.slice(1)}`;
        }
        if (captype === INITCAP) info.v |= SPELL_INITCAP;
        rv = this.checkWord(scw, info);
        if (captype === INITCAP) info.v &= ~SPELL_INITCAP;
        // bad capitalisation is forbidden explicitly (e.g. Dutch `Ijs/F`)
        if (info.v & SPELL_FORBIDDEN) {
          rv = null;
          break;
        }
        if (rv && this.isKeepcase(rv) && captype === ALLCAP) rv = null;
        if (rv || (idot && !casing.turkic)) break;

        let buf = casing.lower(scw);
        scw = casing.initCap(buf);
        rv = this.checkWord(buf, info);
        if (abbv && !rv) {
          buf += '.';
          rv = this.checkWord(buf, info);
          if (!rv) {
            buf = `${scw}.`;
            if (captype === INITCAP) info.v |= SPELL_INITCAP;
            rv = this.checkWord(buf, info);
            if (captype === INITCAP) info.v &= ~SPELL_INITCAP;
            if (rv && this.isKeepcase(rv) && captype === ALLCAP) rv = null;
            break;
          }
        }
        // KEEPCASE words need their own case; with CHECKSHARPS, KEEPCASE words with ß are allowed capitalised
        if (rv && this.isKeepcase(rv) && (captype === ALLCAP || !(aff.checkSharps && buf.includes('ß')))) rv = null;
        break;
      }
    }

    this.lastHit = null;
    if (rv) {
      if (hasFlag(rv.entry.flags, aff.flags.warn)) {
        info.v |= SPELL_WARN;
        if (aff.forbidWarn) return false;
      }
      this.lastHit = rv;
      return true;
    }

    // recursive breaking at break points
    const breaks = aff.breakPatterns;
    if (breaks.length === 0 || info.v & SPELL_FORBIDDEN) return false;
    let nbr = 0;
    for (const p of breaks) {
      if (p === '') continue;
      for (let at = scw.indexOf(p); at >= 0; at = scw.indexOf(p, at + p.length)) nbr++;
    }
    if (nbr >= 10) return false;
    const wl = scw.length;
    // boundary patterns (^begin and end$)
    for (const p of breaks) {
      const plen = p.length;
      if (plen === 1 || plen > wl) continue;
      if (p.startsWith('^') && scw.startsWith(p.slice(1)) && this.spellPart(scw.slice(plen - 1), stack)) {
        info.v |= SPELL_COMPOUND;
        this.lastHit = null;
        return true;
      }
      if (p.endsWith('$') && scw.endsWith(p.slice(0, -1)) && this.spellPart(scw.slice(0, wl - plen + 1), stack)) {
        info.v |= SPELL_COMPOUND;
        this.lastHit = null;
        return true;
      }
    }
    // other patterns: break at the second occurrence (to recognise dictionary words containing the pattern), then the first
    for (const second of [true, false]) {
      for (const p of breaks) {
        if (p === '') continue;
        const plen = p.length;
        let found = scw.indexOf(p);
        if (!(found > 0 && found < wl - plen)) continue;
        if (second) {
          const found2 = scw.indexOf(p, found + 1);
          if (found2 > 0 && found2 < wl - plen) found = found2;
        }
        if (!this.spellPart(scw.slice(found + plen), stack)) continue;
        if (this.spellPart(scw.slice(0, found), stack)) {
          info.v |= SPELL_COMPOUND;
          this.lastHit = null;
          return true;
        }
      }
    }
    this.lastHit = null;
    return false;
  }

  /** Hunspell `spellsharps`: tries `ß` for each `ss` (up to {@link MAX_SHARPS}). */
  private spellSharps(base: string, from: number, n: number, repnum: number, info: SpellInfo): Hit | null {
    const pos = base.indexOf('ss', from);
    if (pos >= 0 && n < MAX_SHARPS) {
      const sharp = `${base.slice(0, pos)}ß${base.slice(pos + 2)}`;
      const h = this.spellSharps(sharp, pos + 1, n + 1, repnum + 1, info);
      if (h) return h;
      return this.spellSharps(base, pos + 2, n + 1, repnum, info);
    }
    if (repnum > 0) return this.checkWord(base, info);
    return null;
  }
}

/** Hunspell's number rule: digits with single `.`, `,` or `-` separators (`1,234.56`, `2024-10-11`). */
export function isNumber(s: string): boolean {
  let state = 0; // 0 begin, 1 number, 2 separator
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x30 && c <= 0x39) state = 1;
    else if (c === 0x2c || c === 0x2e || c === 0x2d) {
      if (state === 2 || i === 0) return false;
      state = 2;
    } else return false;
  }
  return state === 1;
}
