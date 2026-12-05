/**
 * Three-way line merge, ported from git's xdiff `xdl_merge` (xmerge.c): the same overlap rules (changes that touch
 * conflict), the same conflict refinement (`XDL_MERGE_ZEALOUS`: lines equal on both sides are moved out of a
 * conflict) and the same simplification (conflicts at most 3 lines apart are joined; with `zealous-alnum`, also when
 * the lines between have no letters or digits). `git merge` (ll-merge) uses `zealous`, `git merge-file` uses
 * `zealous-alnum`; the `diff3` style caps the level at `eager` like git does.
 */
import { classify } from './lines';
import { xdiff, type XdChange } from './xdiff';

export type MergeStyle = 'merge' | 'diff3';
export type MergeLevel = 'minimal' | 'eager' | 'zealous' | 'zealous-alnum';

const LEVEL: Record<MergeLevel, number> = { minimal: 0, eager: 1, zealous: 2, 'zealous-alnum': 3 };

interface XdMerge {
  mode: number;
  i0: number;
  chg0: number;
  i1: number;
  chg1: number;
  i2: number;
  chg2: number;
  /** Base range is known (not refined). */
  baseKnown: boolean;
}

export interface Diff3Clean {
  readonly kind: 'clean';
  /** Exact text (records joined). */
  readonly text: string;
}

export interface Diff3Conflict {
  readonly kind: 'conflict';
  /** Record ranges `[from, to)` in each file. */
  readonly mine: readonly [number, number];
  readonly theirs: readonly [number, number];
  readonly base: readonly [number, number];
}

export type Diff3Part = Diff3Clean | Diff3Conflict;

export interface Diff3Options {
  readonly style?: MergeStyle;
  readonly level?: MergeLevel;
}

/** Merges record lists (see {@link splitRecords}). Clean parts are coalesced; conflicts keep record ranges. */
export function merge3(base: readonly string[], mine: readonly string[], theirs: readonly string[], o: Diff3Options = {}): Diff3Part[] {
  const style = o.style ?? 'merge';
  let level = LEVEL[o.level ?? 'zealous'];
  if (style === 'diff3' && level > LEVEL.eager) level = LEVEL.eager;
  const [hb, hm, ht] = classify([base, mine, theirs]) as [Int32Array, Int32Array, Int32Array];
  const xscr1 = xdiff(hb, hm);
  const xscr2 = xdiff(hb, ht);
  const merges = doMerge(xscr1, xscr2, hm, ht, base.length, mine.length, theirs.length, level);
  if (level >= LEVEL.zealous) {
    refineConflicts(merges, hm, ht, xscr1, xscr2);
    simplifyNonConflicts(merges, mine, level > LEVEL.zealous);
  }
  return fill(merges, mine, theirs);
}

function doMerge(
  s1: readonly XdChange[],
  s2: readonly XdChange[],
  hm: Int32Array,
  ht: Int32Array,
  nBase: number,
  nMine: number,
  nTheirs: number,
  level: number,
): XdMerge[] {
  const merges: XdMerge[] = [];
  const append = (mode: number, i0: number, chg0: number, i1: number, chg1: number, i2: number, chg2: number): void => {
    const m = merges[merges.length - 1];
    if (m && (i1 <= m.i1 + m.chg1 || i2 <= m.i2 + m.chg2)) {
      if (mode !== m.mode) m.mode = 0;
      m.chg0 = i0 + chg0 - m.i0;
      m.chg1 = i1 + chg1 - m.i1;
      m.chg2 = i2 + chg2 - m.i2;
    } else merges.push({ mode, i0, chg0, i1, chg1, i2, chg2, baseKnown: true });
  };
  let a = 0;
  let b = 0;
  while (a < s1.length && b < s2.length) {
    const x1 = s1[a]!;
    const x2 = s2[b]!;
    if (x1.i1 + x1.chg1 < x2.i1) {
      append(1, x1.i1, x1.chg1, x1.i2, x1.chg2, x2.i2 - x2.i1 + x1.i1, x1.chg1);
      a++;
      continue;
    }
    if (x2.i1 + x2.chg1 < x1.i1) {
      append(2, x2.i1, x2.chg1, x1.i2 - x1.i1 + x2.i1, x2.chg1, x2.i2, x2.chg2);
      b++;
      continue;
    }
    if (level === LEVEL.minimal || x1.i1 !== x2.i1 || x1.chg1 !== x2.chg1 || x1.chg2 !== x2.chg2 || !sameRecords(hm, x1.i2, ht, x2.i2, x1.chg2)) {
      const off = x1.i1 - x2.i1;
      const ffo = off + x1.chg1 - x2.chg1;
      let i0 = x1.i1;
      let i1 = x1.i2;
      let i2 = x2.i2;
      if (off > 0) {
        i0 -= off;
        i1 -= off;
      } else i2 += off;
      let chg0 = x1.i1 + x1.chg1 - i0;
      let chg1 = x1.i2 + x1.chg2 - i1;
      let chg2 = x2.i2 + x2.chg2 - i2;
      if (ffo < 0) {
        chg0 -= ffo;
        chg1 -= ffo;
      } else chg2 += ffo;
      append(0, i0, chg0, i1, chg1, i2, chg2);
    }
    const e1 = x1.i1 + x1.chg1;
    const e2 = x2.i1 + x2.chg1;
    if (e1 >= e2) b++;
    if (e2 >= e1) a++;
  }
  for (; a < s1.length; a++) {
    const x1 = s1[a]!;
    append(1, x1.i1, x1.chg1, x1.i2, x1.chg2, x1.i1 + nTheirs - nBase, x1.chg1);
  }
  for (; b < s2.length; b++) {
    const x2 = s2[b]!;
    append(2, x2.i1, x2.chg1, x2.i1 + nMine - nBase, x2.chg1, x2.i2, x2.chg2);
  }
  return merges;
}

function sameRecords(h1: Int32Array, i1: number, h2: Int32Array, i2: number, n: number): boolean {
  for (let k = 0; k < n; k++) if (h1[i1 + k] !== h2[i2 + k]) return false;
  return true;
}

/** Maps a side record index to a base index through a base→side script (`end` maps into the end of a change). */
function toBase(script: readonly XdChange[], k: number, end: boolean): number {
  let delta = 0;
  for (const c of script) {
    if (k < c.i2) break;
    if (k < c.i2 + c.chg2 || (end && k === c.i2 + c.chg2 && c.chg2 > 0)) return end ? c.i1 + c.chg1 : c.i1;
    delta = c.i1 + c.chg1 - (c.i2 + c.chg2);
  }
  return k + delta;
}

function refineConflicts(merges: XdMerge[], hm: Int32Array, ht: Int32Array, s1: readonly XdChange[], s2: readonly XdChange[]): void {
  for (let idx = 0; idx < merges.length; idx++) {
    const m = merges[idx]!;
    if (m.mode !== 0 || m.chg1 === 0 || m.chg2 === 0) continue;
    const script = xdiff(hm.subarray(m.i1, m.i1 + m.chg1), ht.subarray(m.i2, m.i2 + m.chg2));
    if (script.length === 0) {
      m.mode = 4;
      continue;
    }
    const lo = m.i0;
    const hi = m.i0 + m.chg0;
    const pieces: XdMerge[] = script.map((x) => {
      const i1 = x.i1 + m.i1;
      const i2 = x.i2 + m.i2;
      // Base range of a refined piece: union of the side ranges mapped back to the base, clamped to the conflict.
      const from = Math.max(lo, Math.min(toBase(s1, i1, false), toBase(s2, i2, false)));
      const to = Math.min(hi, Math.max(toBase(s1, i1 + x.chg1, true), toBase(s2, i2 + x.chg2, true)));
      return { mode: 0, i0: from, chg0: Math.max(0, to - from), i1, chg1: x.chg1, i2, chg2: x.chg2, baseKnown: false };
    });
    merges.splice(idx, 1, ...pieces);
    idx += pieces.length - 1;
  }
}

function hasAlnum(records: readonly string[], from: number, n: number): boolean {
  for (let i = from; i < from + n; i++) if (/[A-Za-z0-9]/.test(records[i]!)) return true;
  return false;
}

function simplifyNonConflicts(merges: XdMerge[], mine: readonly string[], ifNoAlnum: boolean): void {
  let idx = 0;
  while (idx + 1 < merges.length) {
    const m = merges[idx]!;
    const next = merges[idx + 1]!;
    const begin = m.i1 + m.chg1;
    const end = next.i1;
    if (m.mode !== 0 || next.mode !== 0 || (end - begin > 3 && (!ifNoAlnum || hasAlnum(mine, begin, end - begin)))) {
      idx++;
      continue;
    }
    m.chg1 = next.i1 + next.chg1 - m.i1;
    m.chg2 = next.i2 + next.chg2 - m.i2;
    m.chg0 = Math.max(m.chg0, next.i0 + next.chg0 - m.i0);
    m.baseKnown = false;
    merges.splice(idx + 1, 1);
  }
}

function fill(merges: readonly XdMerge[], mine: readonly string[], theirs: readonly string[]): Diff3Part[] {
  const parts: Diff3Part[] = [];
  let clean = '';
  const copy = (recs: readonly string[], from: number, to: number): void => {
    for (let k = from; k < to; k++) clean += recs[k]!;
  };
  let i = 0;
  for (const m of merges) {
    if (m.mode === 0) {
      copy(mine, i, m.i1);
      if (clean) parts.push({ kind: 'clean', text: clean });
      clean = '';
      parts.push({ kind: 'conflict', mine: [m.i1, m.i1 + m.chg1], theirs: [m.i2, m.i2 + m.chg2], base: [m.i0, m.i0 + m.chg0] });
    } else if (m.mode & 3) {
      copy(mine, i, m.i1);
      if (m.mode & 1) copy(mine, m.i1, m.i1 + m.chg1);
      if (m.mode & 2) copy(theirs, m.i2, m.i2 + m.chg2);
    } else continue;
    i = m.i1 + m.chg1;
  }
  copy(mine, i, mine.length);
  if (clean) parts.push({ kind: 'clean', text: clean });
  return parts;
}

/** Renders parts with git conflict markers (`fill_conflict_hunk`), for tests and for unresolved results. */
export function renderWithMarkers(
  parts: readonly Diff3Part[],
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  labels: { readonly mine?: string; readonly base?: string; readonly theirs?: string; readonly style?: MergeStyle; readonly markerSize?: number } = {},
): string {
  const size = labels.markerSize ?? 7;
  const label = (s: string | undefined) => (s ? ` ${s}` : '');
  const section = (recs: readonly string[], [from, to]: readonly [number, number]) => {
    let s = '';
    for (let k = from; k < to; k++) s += recs[k]!;
    return s && !s.endsWith('\n') ? `${s}\n` : s;
  };
  let out = '';
  for (const p of parts) {
    if (p.kind === 'clean') {
      out += p.text;
      continue;
    }
    out += `${'<'.repeat(size)}${label(labels.mine)}\n${section(mine, p.mine)}`;
    if (labels.style === 'diff3') out += `${'|'.repeat(size)}${label(labels.base)}\n${section(base, p.base)}`;
    out += `${'='.repeat(size)}\n${section(theirs, p.theirs)}${'>'.repeat(size)}${label(labels.theirs)}\n`;
  }
  return out;
}
