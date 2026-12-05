/**
 * Hunspell casing (FR-CHECK-12, D-33): one-to-one, per-character case mappings like Hunspell's own tables, so `ß` is
 * case-neutral (never `SS`), `İ` lowercases to `i`, and Turkic languages (tr, az, crh) map `i` <-> `İ` and `ı` <-> `I`.
 * JavaScript's whole-string `toUpperCase()` is never used on words.
 */

/** Capitalisation classes of Hunspell's `get_captype`. */
export const NOCAP = 0;
export const INITCAP = 1;
export const ALLCAP = 2;
export const HUHCAP = 3;
export const HUHINITCAP = 4;
export type CapType = typeof NOCAP | typeof INITCAP | typeof ALLCAP | typeof HUHCAP | typeof HUHINITCAP;

const DOTTED_I = 0x130; // İ
const DOTLESS_I = 0x131; // ı

const lowerCache = new Map<number, number>();
const upperCache = new Map<number, number>();

function simpleLower(cp: number): number {
  let r = lowerCache.get(cp);
  if (r === undefined) {
    const s = String.fromCodePoint(cp).toLowerCase();
    const first = s.codePointAt(0)!;
    r = s.length === String.fromCodePoint(first).length ? first : cp;
    lowerCache.set(cp, r);
  }
  return r;
}

function simpleUpper(cp: number): number {
  let r = upperCache.get(cp);
  if (r === undefined) {
    const s = String.fromCodePoint(cp).toUpperCase();
    const first = s.codePointAt(0)!;
    r = s.length === String.fromCodePoint(first).length ? first : cp;
    upperCache.set(cp, r);
  }
  return r;
}

/** `true` for the languages whose dotted and dotless i need Turkic casing (Hunspell LANG_tr, LANG_az, LANG_crh). */
export function isTurkic(lang: string | undefined): boolean {
  if (!lang) return false;
  const l = lang.toLowerCase().split(/[-_]/)[0];
  return l === 'tr' || l === 'az' || l === 'crh';
}

/** Per-language casing helpers. */
export class Casing {
  constructor(readonly turkic: boolean) {}

  lowerChar(cp: number): number {
    if (cp < 0x80) {
      if (cp >= 0x41 && cp <= 0x5a) return this.turkic && cp === 0x49 ? DOTLESS_I : cp + 32;
      return cp;
    }
    if (cp === DOTTED_I) return 0x69;
    return simpleLower(cp);
  }

  upperChar(cp: number): number {
    if (cp < 0x80) {
      if (cp >= 0x61 && cp <= 0x7a) return this.turkic && cp === 0x69 ? DOTTED_I : cp - 32;
      return cp;
    }
    if (cp === DOTLESS_I) return 0x49;
    return simpleUpper(cp);
  }

  /** All lowercase (Hunspell mkallsmall). */
  lower(s: string): string {
    if (!this.turkic && isAscii(s)) return s.toLowerCase();
    let out = '';
    for (const ch of s) out += String.fromCodePoint(this.lowerChar(ch.codePointAt(0)!));
    return out;
  }

  /** All uppercase, character by character (Hunspell mkallcap): `ß` stays `ß`. */
  upper(s: string): string {
    if (!this.turkic && isAscii(s)) return s.toUpperCase();
    let out = '';
    for (const ch of s) out += String.fromCodePoint(this.upperChar(ch.codePointAt(0)!));
    return out;
  }

  /** First character uppercase, the rest unchanged (Hunspell mkinitcap). */
  initCap(s: string): string {
    if (s === '') return s;
    const cp = s.codePointAt(0)!;
    const len = cp > 0xffff ? 2 : 1;
    return String.fromCodePoint(this.upperChar(cp)) + s.slice(len);
  }

  /** First character lowercase, the rest unchanged (Hunspell mkinitsmall). */
  initSmall(s: string): string {
    if (s === '') return s;
    const cp = s.codePointAt(0)!;
    const len = cp > 0xffff ? 2 : 1;
    return String.fromCodePoint(this.lowerChar(cp)) + s.slice(len);
  }

  /** Hunspell `get_captype_utf8`. */
  capType(s: string): CapType {
    if (!this.turkic && isAscii(s)) return asciiCapType(s);
    let ncap = 0;
    let nneutral = 0;
    let n = 0;
    let firstcap = false;
    for (let i = 0; i < s.length; i++) {
      let cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = (cp - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000;
          i++;
        }
      }
      const lower = this.lowerChar(cp);
      if (lower !== cp) {
        ncap++;
        if (n === 0) firstcap = true;
      }
      if (this.upperChar(cp) === lower) nneutral++;
      n++;
    }
    if (ncap === 0) return NOCAP;
    if (ncap === 1 && firstcap) return INITCAP;
    if (ncap === n || ncap + nneutral === n) return ALLCAP;
    if (ncap > 1 && firstcap) return HUHINITCAP;
    return HUHCAP;
  }
}

function asciiCapType(s: string): CapType {
  let ncap = 0;
  let nneutral = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) ncap++;
    else if (c < 0x61 || c > 0x7a) nneutral++;
  }
  if (ncap === 0) return NOCAP;
  const first = s.charCodeAt(0);
  const firstcap = first >= 0x41 && first <= 0x5a;
  if (ncap === 1 && firstcap) return INITCAP;
  if (ncap === s.length || ncap + nneutral === s.length) return ALLCAP;
  if (ncap > 1 && firstcap) return HUHINITCAP;
  return HUHCAP;
}

export function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0x80) return false;
  return true;
}
