/**
 * Step 3 of the rendered diff (IMPLEMENTATION 3.6): aligning two block sequences.
 *
 * 1. Trim the common prefix and suffix.
 * 2. Anchor on blocks whose key is unique on both sides (patience anchors; longest increasing subsequence).
 * 3. Myers diff between anchors (the xdiff port).
 * 4. Pair the deleted and inserted blocks of each change with an order-preserving alignment scored by Dice
 *    similarity on word bigrams (θ = 0.5 by default, same block kind only).
 *
 * Moves (equal keys deleted in one place and inserted in another) are found afterwards over the whole tree.
 */
import type { BNode } from './blocks';
import { Interner } from './hash';
import { plainText } from './md';
import { dice, multisetDice, pairRuns, profile, symbolDice } from './similarity';
import { alignSteps, xdiff } from './xdiff';

export type GenericPair<T> =
  | { readonly op: 'equal'; readonly a: T; readonly b: T }
  | { readonly op: 'modified'; readonly a: T; readonly b: T; readonly sim: number }
  | { readonly op: 'deleted'; readonly a: T }
  | { readonly op: 'inserted'; readonly b: T };

export type Pair = GenericPair<BNode>;

export interface AlignOptions {
  readonly ignoreWhitespace: boolean;
  readonly theta: number;
}

export function keyOf(n: BNode, ignoreWhitespace: boolean): string {
  return ignoreWhitespace ? n.ref.normHash : n.ref.hash;
}

const SYMBOLIC = new Set<string>(['math', 'mermaid', 'code', 'html', 'raw']);

function cellTexts(t: BNode): string[][] {
  return (t.node.children ?? []).map((row) => (row.children ?? []).map((c) => plainText(c).trim()));
}

/** Tables: Dice on the multiset of cells; two tables with the same header are the same table (at least 0.5). */
function tableSimilarity(a: BNode, b: BNode): number {
  const ca = cellTexts(a);
  const cb = cellTexts(b);
  const d = multisetDice(ca.flat(), cb.flat());
  const sameHead = (ca[0] ?? []).join('\u0000').toLowerCase() === (cb[0] ?? []).join('\u0000').toLowerCase();
  return sameHead ? Math.max(d, 0.5 + d / 2) : d;
}

export function similarity(a: BNode, b: BNode): number {
  if (a.kind !== b.kind) return 0;
  if (a.kind === 'table') return tableSimilarity(a, b);
  if (SYMBOLIC.has(a.kind)) return symbolDice(a.text, b.text);
  a.profile ??= profile(a.text);
  b.profile ??= profile(b.text);
  return dice(a.profile, b.profile);
}

export function alignBlocks(A: readonly BNode[], B: readonly BNode[], o: AlignOptions): Pair[] {
  return alignSequences(A, B, (n) => keyOf(n, o.ignoreWhitespace), similarity, o.theta);
}

/** The alignment for any sequence: blocks, table rows. */
export function alignSequences<T>(A: readonly T[], B: readonly T[], key: (t: T) => string, sim: (a: T, b: T) => number, theta: number): GenericPair<T>[] {
  const interner = new Interner();
  const ka = Int32Array.from(A, (n) => interner.id(key(n)));
  const kb = Int32Array.from(B, (n) => interner.id(key(n)));
  const out: GenericPair<T>[] = [];
  let p = 0;
  while (p < A.length && p < B.length && ka[p] === kb[p]) {
    out.push({ op: 'equal', a: A[p]!, b: B[p]! });
    p++;
  }
  let s = 0;
  while (s < A.length - p && s < B.length - p && ka[A.length - 1 - s] === kb[B.length - 1 - s]) s++;
  const aEnd = A.length - s;
  const bEnd = B.length - s;

  // Patience anchors: keys unique in both middles, then the longest increasing subsequence of their positions.
  const countA = new Map<number, number>();
  const countB = new Map<number, number>();
  for (let i = p; i < aEnd; i++) countA.set(ka[i]!, (countA.get(ka[i]!) ?? 0) + 1);
  for (let j = p; j < bEnd; j++) countB.set(kb[j]!, (countB.get(kb[j]!) ?? 0) + 1);
  const posB = new Map<number, number>();
  for (let j = p; j < bEnd; j++) if (countB.get(kb[j]!) === 1) posB.set(kb[j]!, j);
  const cand: [number, number][] = [];
  for (let i = p; i < aEnd; i++) {
    const k = ka[i]!;
    if (countA.get(k) === 1 && posB.has(k)) cand.push([i, posB.get(k)!]);
  }
  const anchors = lis(cand);

  let ia = p;
  let ib = p;
  const gap = (a1: number, b1: number) => {
    if (a1 === ia && b1 === ib) return;
    const sa = ka.subarray(ia, a1);
    const sb = kb.subarray(ib, b1);
    for (const st of alignSteps(xdiff(sa, sb), a1 - ia, b1 - ib)) {
      if (st.op === 'equal') out.push({ op: 'equal', a: A[ia + st.a]!, b: B[ib + st.b]! });
      else pairGroup(A.slice(ia + st.a, ia + st.a + st.chg1), B.slice(ib + st.b, ib + st.b + st.chg2), sim, theta, out);
    }
  };
  for (const [i, j] of anchors) {
    gap(i, j);
    out.push({ op: 'equal', a: A[i]!, b: B[j]! });
    ia = i + 1;
    ib = j + 1;
  }
  gap(aEnd, bEnd);
  for (let k = 0; k < s; k++) out.push({ op: 'equal', a: A[aEnd + k]!, b: B[bEnd + k]! });
  return out;
}

/** Pairs a run of deleted with a run of inserted blocks; unpaired deletions come before unpaired insertions. */
export function pairGroup<T>(dels: readonly T[], ins: readonly T[], sim: (a: T, b: T) => number, theta: number, out: GenericPair<T>[]): void {
  const pairs = pairRuns(dels.length, ins.length, (i, j) => sim(dels[i]!, ins[j]!), theta);
  let i = 0;
  let j = 0;
  for (const [pi, pj, score] of pairs) {
    for (; i < pi; i++) out.push({ op: 'deleted', a: dels[i]! });
    for (; j < pj; j++) out.push({ op: 'inserted', b: ins[j]! });
    out.push({ op: 'modified', a: dels[pi]!, b: ins[pj]!, sim: score });
    i = pi + 1;
    j = pj + 1;
  }
  for (; i < dels.length; i++) out.push({ op: 'deleted', a: dels[i]! });
  for (; j < ins.length; j++) out.push({ op: 'inserted', b: ins[j]! });
}

/** Longest increasing subsequence by the second component (input sorted by the first). */
function lis(cand: readonly [number, number][]): [number, number][] {
  const tails: number[] = [];
  const prev = new Int32Array(cand.length).fill(-1);
  for (let k = 0; k < cand.length; k++) {
    const v = cand[k]![1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cand[tails[mid]!]![1] < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tails[lo - 1]!;
    tails[lo] = k;
  }
  const out: [number, number][] = [];
  for (let k = tails.length ? tails[tails.length - 1]! : -1; k >= 0; k = prev[k]!) out.push(cand[k]!);
  return out.toReversed();
}
