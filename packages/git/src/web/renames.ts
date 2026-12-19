/**
 * Rename detection for the web engine (D-12, IMPLEMENTATION 3.7 "History and renames", FR-DIFF-12): isomorphic-git
 * has none, so this is a port of git's own diffcore-rename (git 2.33+, without copies), so that the web engine pairs
 * the same files with the same scores as `git diff -M` and `git status` on desktop. Parity is tested against real git
 * (`test/web-parity.test.ts`).
 *
 * The steps, as in git:
 * 1. Exact renames: the same blob id; among several sources, one with the same file name wins.
 * 2. Same file name: a source and a destination whose file name is unique on both sides pair when their similarity
 *    is at least halfway between the minimum and 100% (75% by default).
 * 3. Everything else, unless there are more than `limit` × `limit` pairs: each destination keeps its 4 best sources,
 *    and all of them are taken best first while both ends are free and the score is at least the minimum (50%).
 */
import type { RelPath } from '@gitedit/platform';
import type { Oid } from '../types';
import { estimateSimilarity, isBinaryContent, MAX_SCORE, similarityPercent, spanHash, type SpanHash } from './similarity';

/** A deleted (source) or added (destination) file. */
export interface RenameCandidate {
  readonly path: RelPath;
  readonly oid: Oid;
  /** git file mode (`100644`, `100755`, `120000`, …). Only regular files are compared by content. */
  readonly mode: string;
  /** Blob size, when known without reading it (the pack index or the tree walk). */
  readonly size?: number;
  /** `true` when `.gitattributes` says binary (`-diff`, `binary`); otherwise git's NUL check decides. */
  readonly binary?: boolean;
  read(): Promise<Uint8Array>;
}

export interface RenamePair {
  readonly from: RelPath;
  readonly to: RelPath;
  /** 0 to {@link MAX_SCORE}. */
  readonly score: number;
  /** What git prints (`R087`): 0 to 100. */
  readonly similarity: number;
}

export interface DetectRenamesOptions {
  /** Minimum similarity in percent (`-M50%`, the default). */
  readonly minSimilarity?: number;
  /**
   * git's `diff.renameLimit` (default 1000; 0 for no limit): inexact detection is skipped when the remaining sources
   * times destinations exceed `limit * limit`. Exact and same-name renames are still found.
   */
  readonly limit?: number;
  /** Score as git before 2.44 did (see {@link spanHash}); the default matches git 2.44 and later. */
  readonly legacyLastChunk?: boolean;
  /** Chunk hashes by blob id, shared between calls (IMPLEMENTATION 3.7: "Cache results by OID"). */
  readonly cache?: Map<string, SpanHash>;
}

export interface DetectRenamesResult {
  readonly pairs: RenamePair[];
  /** Inexact detection was skipped because of {@link DetectRenamesOptions.limit}. */
  readonly limited: boolean;
}

const NUM_CANDIDATE_PER_DST = 4;

/** git compares paths as bytes; UTF-8 byte order is code point order (not UTF-16 code unit order). */
export function comparePathBytes(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

/** `basename_same` in diffcore-rename.c. */
function basenameSame(a: string, b: string): boolean {
  let i = a.length;
  let j = b.length;
  while (i && j) {
    const c1 = a[--i];
    const c2 = b[--j];
    if (c1 !== c2) return false;
    if (c1 === '/') return true;
  }
  return (!i || a[i - 1] === '/') && (!j || b[j - 1] === '/');
}

function basename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

const isRegular = (mode: string) => mode === '100644' || mode === '100755' || mode === '100664';

interface Side {
  readonly c: RenameCandidate;
  used: boolean;
  size?: number;
  data?: Uint8Array;
}

interface Scored {
  score: number;
  nameScore: number;
  dst: number;
  src: number;
}

/** `score_compare`: > 0 when `a` sorts after (is worse than) `b`; empty slots (`dst < 0`) sink. */
function scoreCompare(a: Scored, b: Scored): number {
  if (a.dst < 0) return 0 <= b.dst ? 1 : 0;
  if (b.dst < 0) return -1;
  if (a.score === b.score) return b.nameScore - a.nameScore;
  return b.score - a.score;
}

/**
 * Pairs deleted with added files as `git diff -M<minSimilarity>` does (without copies). Destinations come back in path
 * order; `limited` says inexact detection was skipped (git prints "inexact rename detection was skipped").
 */
export async function detectRenames(
  deleted: readonly RenameCandidate[],
  added: readonly RenameCandidate[],
  o: DetectRenamesOptions = {},
): Promise<DetectRenamesResult> {
  const minScore = Math.floor(((o.minSimilarity ?? 50) * MAX_SCORE) / 100);
  const limit = o.limit ?? 1000;
  const cache = o.cache ?? new Map<string, SpanHash>();
  const byPath = (a: RenameCandidate, b: RenameCandidate) => comparePathBytes(a.path, b.path);
  let srcs: Side[] = [...deleted].sort(byPath).map((c) => ({ c, used: false, ...(c.size !== undefined ? { size: c.size } : {}) }));
  const dsts: (Side & { pair?: RenamePair })[] = [...added].sort(byPath).map((c) => ({ c, used: false, ...(c.size !== undefined ? { size: c.size } : {}) }));
  const pairs: RenamePair[] = [];
  const record = (d: Side & { pair?: RenamePair }, s: Side, score: number) => {
    s.used = true;
    d.used = true;
    d.pair = { from: s.c.path, to: d.c.path, score, similarity: similarityPercent(score) };
  };

  const data = async (x: Side) => (x.data ??= await x.c.read());
  const size = async (x: Side) => (x.size ??= (await data(x)).length);
  const hashOf = async (x: Side): Promise<SpanHash> => {
    const bytes = await data(x);
    const text = !(x.c.binary ?? isBinaryContent(bytes));
    const key = `${x.c.oid}:${text ? 't' : 'b'}${o.legacyLastChunk ? ':legacy' : ''}`;
    let h = cache.get(key);
    if (!h) cache.set(key, (h = spanHash(bytes, text, o.legacyLastChunk)));
    return h;
  };
  const similarity = async (s: Side, d: Side): Promise<number> => {
    if (!isRegular(s.c.mode) || !isRegular(d.c.mode)) return 0;
    return estimateSimilarity({ size: await size(s), hash: () => hashOf(s) }, { size: await size(d), hash: () => hashOf(d) }, minScore);
  };

  // 1. Exact renames (find_exact_renames): sources in path order, an unused one with the same file name first.
  const byOid = new Map<string, Side[]>();
  for (const s of srcs) {
    const list = byOid.get(s.c.oid);
    if (list) list.push(s);
    else byOid.set(s.c.oid, [s]);
  }
  for (const d of dsts) {
    let best: Side | undefined;
    let bestScore = -1;
    let alternatives = 100; // git: "Too many identical alternatives? Pick one"
    for (const s of byOid.get(d.c.oid) ?? []) {
      if ((!isRegular(s.c.mode) || !isRegular(d.c.mode)) && s.c.mode !== d.c.mode) continue;
      if (s.used) continue;
      const score = 1 + (basenameSame(s.c.path, d.c.path) ? 1 : 0);
      if (score > bestScore) {
        best = s;
        bestScore = score;
        if (score === 2) break;
      }
      if (!--alternatives) break;
    }
    if (best) record(d, best, MAX_SCORE);
  }
  srcs = srcs.filter((s) => !s.used);
  // git: with -M100% only exact renames count.
  if (minScore >= MAX_SCORE) return { pairs: dsts.flatMap((d) => (d.pair ? [d.pair] : [])), limited: false };

  // 2. Unique file names (find_basename_matches), at least halfway between the minimum and 100%.
  const minBasenameScore = minScore + Math.floor(0.5 * (MAX_SCORE - minScore));
  const uniqueIndex = <T extends Side>(list: readonly T[], skip: (x: T) => boolean) => {
    const m = new Map<string, number>();
    list.forEach((x, i) => {
      if (skip(x)) return;
      const b = basename(x.c.path);
      m.set(b, m.has(b) ? -1 : i);
    });
    return m;
  };
  if (srcs.length && dsts.some((d) => !d.used)) {
    const srcNames = uniqueIndex(srcs, () => false);
    const dstNames = uniqueIndex(dsts, (d) => d.used);
    for (let i = 0; i < srcs.length; i++) {
      const b = basename(srcs[i]!.c.path);
      if (srcNames.get(b) !== i) continue;
      const j = dstNames.get(b);
      if (j === undefined || j === -1) continue;
      const d = dsts[j]!;
      if (d.used) continue;
      const score = await similarity(srcs[i]!, d);
      if (score < minBasenameScore) continue;
      record(d, srcs[i]!, score);
    }
    srcs = srcs.filter((s) => !s.used);
  }

  // 3. Inexact renames over the rest (the score matrix), unless there are too many pairs.
  const open = dsts.filter((d) => !d.used);
  let limited = false;
  if (open.length && srcs.length) {
    if (limit > 0 && open.length * srcs.length > limit * limit) limited = true;
    else {
      const mx: Scored[] = [];
      for (let i = 0; i < open.length; i++) {
        const d = open[i]!;
        const m: Scored[] = Array.from({ length: NUM_CANDIDATE_PER_DST }, () => ({ score: 0, nameScore: 0, dst: -1, src: -1 }));
        for (let j = 0; j < srcs.length; j++) {
          const s = srcs[j]!;
          const cand: Scored = { score: await similarity(s, d), nameScore: basenameSame(s.c.path, d.c.path) ? 1 : 0, dst: i, src: j };
          let worst = 0;
          for (let k = 1; k < NUM_CANDIDATE_PER_DST; k++) if (scoreCompare(m[k]!, m[worst]!) > 0) worst = k;
          if (scoreCompare(m[worst]!, cand) > 0) m[worst] = cand;
        }
        mx.push(...m);
      }
      // Array.prototype.sort is stable, as git's STABLE_QSORT.
      mx.sort(scoreCompare);
      for (const c of mx) {
        if (c.dst < 0 || c.score < minScore) break;
        const d = open[c.dst]!;
        const s = srcs[c.src]!;
        if (d.used || s.used) continue;
        record(d, s, c.score);
      }
    }
  }
  for (const d of dsts) if (d.pair) pairs.push(d.pair);
  return { pairs, limited };
}
