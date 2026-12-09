/**
 * A cheap upper bound for the candidate checks of the suggestion phases (NFR-03, FR-CHECK-12, D-33): how long can a
 * dictionary form be that starts like a given string? Every form the checks accept (`plain`, and the parts the
 * compound filter looks up) is an optional prefix's append, then a stretch of a dictionary entry (after the prefix's
 * strip), then at most two suffix appends: the outer one, and an inner one whose continuation class allows the outer
 * (Hunspell's twofold suffixes). So for a form that is a prefix of `s`:
 *
 *     length ≤ |prefix append| + LCP(rest of s, entries without the prefix's strip) + |outer append| + |inner append|
 *
 * where LCP is the longest common prefix with any entry: in a sorted list it is found next to the binary-search
 * position. For `s` itself as a form, the outer append is one that `s` ends with. A misspelled 30-letter compound runs thousands of candidate checks, and almost all of them ask for strings
 * no entry starts like (`Lebensversicherungsgesellscha…` as one word); {@link PartIndex.span} rules them out with one
 * binary search instead of a store lookup per affix rule. The bound only ever rejects strings that no check accepts,
 * so suggestions are unchanged (a fast-check property in `test/suggest-real.test.ts`).
 */
import type { AffData } from './aff';
import type { WordStore } from './dic';

/**
 * Strings shorter than this (UTF-16 code units) are not bounded ({@link PartIndex.possible} is `true`, {@link PartIndex.span} their
 * length): nearly every short string starts like some dictionary form, so the binary search would cost more than the
 * lookups it saves (measured on the suggestion corpora, en-US and de-DE).
 */
const BOUND_MIN = 10;

/** Longest common prefix of `a` (from `from`) and `b`, in UTF-16 code units. */
function lcp(a: string, from: number, b: string): number {
  const n = Math.min(a.length - from, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(from + i) === b.charCodeAt(i)) i++;
  return i;
}

/** A prefix rule's shape: what it appends and how many leading code units of the entry it strips. */
interface PrefixShape {
  readonly append: string;
  readonly strip: number;
}

export class PartIndex {
  /** Entries without their first `k` code units, sorted by code unit, per strip length `k` (built when first used). */
  private readonly sorted = new Map<number, string[]>();
  private readonly keys: string[];
  /** Prefix shapes with a non-empty append, by the append's first code unit (most strings match none). */
  private readonly prefixesByFirst = new Map<number, PrefixShape[]>();
  /** Prefix shapes that only strip (empty append): they apply to every string. */
  private readonly stripOnly: readonly PrefixShape[];
  /** Suffix appends (non-empty) and the longest one. */
  private readonly appends: ReadonlySet<string>;
  private readonly maxAppend: number;
  /** The longest append of a suffix that another suffix can follow (0 without twofold suffixes). */
  private readonly maxInner: number;

  constructor(aff: AffData, store: WordStore) {
    const suffixFlags = new Set(aff.suffixes.map((e) => e.flag));
    const appends = new Set<string>();
    let maxAppend = 0;
    let maxInner = 0;
    for (const e of aff.suffixes) {
      if (e.append !== '') appends.add(e.append);
      maxAppend = Math.max(maxAppend, e.append.length);
      for (const f of e.cont) if (suffixFlags.has(f)) maxInner = Math.max(maxInner, e.append.length);
    }
    this.appends = appends;
    this.maxAppend = maxAppend;
    this.maxInner = maxInner;
    const shapes = new Map<string, PrefixShape>();
    for (const p of aff.prefixes) {
      if (p.append === '' && p.strip === '') continue; // the same as no prefix
      shapes.set(`${p.strip.length}\u0000${p.append}`, { append: p.append, strip: p.strip.length });
    }
    const stripOnly: PrefixShape[] = [];
    for (const p of shapes.values()) {
      if (p.append === '') {
        stripOnly.push(p);
        continue;
      }
      const c = p.append.charCodeAt(0);
      const list = this.prefixesByFirst.get(c);
      if (list) list.push(p);
      else this.prefixesByFirst.set(c, [p]);
    }
    this.stripOnly = stripOnly;
    this.keys = [...store.words.keys()];
    this.sortedFor(0);
  }

  /** The entries without their first `k` code units, sorted. */
  private sortedFor(k: number): readonly string[] {
    let list = this.sorted.get(k);
    if (!list) {
      // (the entries themselves for k = 0: their order does not matter elsewhere)
      list = k === 0 ? this.keys : this.keys.filter((w) => w.length > k).map((w) => w.slice(k));
      // default sort compares UTF-16 code units, like `<` and charCodeAt (the dictionary order makes it mostly sorted)
      list.sort();
      this.sorted.set(k, list);
    }
    return list;
  }

  /** The longest common prefix of `s` (from `from`) with any entry without its first `strip` code units. */
  private reach(s: string, from: number, strip: number): number {
    const list = this.sortedFor(strip);
    const key = from === 0 ? s : s.slice(from);
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]! < key) lo = mid + 1;
      else hi = mid;
    }
    let best = 0;
    if (lo < list.length) best = lcp(s, from, list[lo]!);
    if (lo > 0) best = Math.max(best, lcp(s, from, list[lo - 1]!));
    return best;
  }

  /**
   * An upper bound of the length (UTF-16 code units) of every dictionary form, affixed or not, that is a prefix of `s`
   * (`s` itself included). A compound part or a word longer than this cannot start where `s` starts.
   */
  span(s: string): number {
    if (s.length < BOUND_MIN) return s.length;
    return this.stem(s) + this.maxAppend + this.maxInner;
  }

  /**
   * `false` when no check can accept `s` as a whole (a form of a dictionary entry). The outer suffix's append is one
   * that `s` ends with, except after a prefix that strips letters: its strip may have taken the start of the append.
   */
  possible(s: string): boolean {
    if (s.length < BOUND_MIN || s.length <= this.maxInner) return true;
    const direct = this.reach(s, 0, 0);
    if (direct >= s.length - this.maxInner) return true;
    let outer = 0;
    for (let k = Math.min(this.maxAppend, s.length); k > 0; k--) {
      if (this.appends.has(s.slice(s.length - k))) {
        outer = k;
        break;
      }
    }
    const need = s.length - outer - this.maxInner;
    if (need <= 0 || direct >= need) return true;
    const needStripped = s.length - this.maxAppend - this.maxInner;
    for (const p of this.stripOnly) if (this.reach(s, 0, p.strip) >= needStripped) return true;
    const byFirst = this.prefixesByFirst.get(s.charCodeAt(0));
    if (byFirst) {
      for (const p of byFirst) {
        if (!s.startsWith(p.append)) continue;
        if (p.append.length + this.reach(s, p.append.length, p.strip) >= (p.strip > 0 ? needStripped : need)) return true;
      }
    }
    return false;
  }

  /** The longest start of `s` that can be an optional prefix append followed by the start of an entry. */
  private stem(s: string): number {
    let best = this.reach(s, 0, 0);
    for (const p of this.stripOnly) best = Math.max(best, this.reach(s, 0, p.strip));
    const byFirst = this.prefixesByFirst.get(s.charCodeAt(0));
    if (byFirst) {
      for (const p of byFirst) {
        if (!s.startsWith(p.append)) continue;
        best = Math.max(best, p.append.length + this.reach(s, p.append.length, p.strip));
      }
    }
    return best;
  }
}
