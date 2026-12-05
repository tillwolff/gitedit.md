/**
 * A port of git's xdiff Myers diff (xprepare.c, xdiffi.c): the same record cleanup (`xdl_trim_ends`,
 * `xdl_cleanup_records`), the same divide-and-conquer middle-snake search with git's heuristics (`xdl_split`,
 * `xdl_recs_cmp`), the same change compaction (`xdl_change_compact` without the indent heuristic, which neither
 * `git merge-file` nor the merge machinery enable) and the same edit script (`xdl_build_script`).
 *
 * Inputs are sequences of integer class ids (equal ids = equal records), so the same code diffs lines, blocks and
 * tokens. Equal inputs give git's hunks; that is what makes conflict regions match `git merge-file` (FR-GIT-07,
 * FR-GIT-11) and source hunks match `git diff` (FR-DIFF-04).
 */

/** One change: `chg1` records at `i1` in file 1 replaced by `chg2` records at `i2` in file 2 (xdiff `xdchange_t`). */
export interface XdChange {
  readonly i1: number;
  readonly i2: number;
  readonly chg1: number;
  readonly chg2: number;
}

const XDL_MAX_COST_MIN = 256;
const XDL_HEUR_MIN_COST = 256;
const XDL_SNAKE_CNT = 20;
const XDL_K_HEUR = 4;
const XDL_MAX_EQLIMIT = 1024;
const XDL_SIMSCAN_WINDOW = 100;
const XDL_KPDIS_RUN = 4;
const LINE_MAX = 0x7fffffff;

function bogosqrt(n: number): number {
  let i = 1;
  for (let v = n; v > 0; v = Math.floor(v / 4)) i *= 2;
  return i;
}

/** Per-file state (xdiff `xdfile_t`). `rchg` is offset by one so that index -1 and `nrec` are zero sentinels. */
class XdFile {
  readonly nrec: number;
  readonly ha: ArrayLike<number>;
  readonly rchg: Uint8Array;
  dstart = 0;
  dend = -1;
  rindex: Int32Array = new Int32Array(0);
  rha: Int32Array = new Int32Array(0);
  nreff = 0;

  constructor(ha: ArrayLike<number>) {
    this.ha = ha;
    this.nrec = ha.length;
    this.rchg = new Uint8Array(ha.length + 2);
  }

  changed(i: number): number {
    return this.rchg[i + 1]!;
  }

  mark(i: number, v: number): void {
    this.rchg[i + 1] = v;
  }
}

function trimEnds(x1: XdFile, x2: XdFile): void {
  let lim = Math.min(x1.nrec, x2.nrec);
  let i = 0;
  for (; i < lim; i++) if (x1.ha[i] !== x2.ha[i]) break;
  x1.dstart = x2.dstart = i;
  lim -= i;
  let j = 0;
  for (; j < lim; j++) if (x1.ha[x1.nrec - 1 - j] !== x2.ha[x2.nrec - 1 - j]) break;
  x1.dend = x1.nrec - j - 1;
  x2.dend = x2.nrec - j - 1;
}

function cleanMmatch(dis: Uint8Array, i: number, s0: number, e0: number): boolean {
  let s = s0;
  let e = e0;
  if (i - s > XDL_SIMSCAN_WINDOW) s = i - XDL_SIMSCAN_WINDOW;
  if (e - i > XDL_SIMSCAN_WINDOW) e = i + XDL_SIMSCAN_WINDOW;
  let rdis0 = 0;
  let rpdis0 = 1;
  for (let r = 1; i - r >= s; r++) {
    const v = dis[i - r]!;
    if (v === 0) rdis0++;
    else if (v === 2) rpdis0++;
    else break;
  }
  if (rdis0 === 0) return false;
  let rdis1 = 0;
  let rpdis1 = 1;
  for (let r = 1; i + r <= e; r++) {
    const v = dis[i + r]!;
    if (v === 0) rdis1++;
    else if (v === 2) rpdis1++;
    else break;
  }
  if (rdis1 === 0) return false;
  rdis1 += rdis0;
  rpdis1 += rpdis0;
  return rpdis1 * XDL_KPDIS_RUN < rpdis1 + rdis1;
}

function countClasses(ha: ArrayLike<number>): Map<number, number> {
  const m = new Map<number, number>();
  for (let i = 0; i < ha.length; i++) m.set(ha[i]!, (m.get(ha[i]!) ?? 0) + 1);
  return m;
}

function cleanupRecords(x1: XdFile, x2: XdFile, needMin: boolean): void {
  const len1 = countClasses(x1.ha);
  const len2 = countClasses(x2.ha);
  const dis1 = new Uint8Array(x1.nrec + 1);
  const dis2 = new Uint8Array(x2.nrec + 1);
  let mlim = Math.min(bogosqrt(x1.nrec), XDL_MAX_EQLIMIT);
  for (let i = x1.dstart; i <= x1.dend; i++) {
    const nm = len2.get(x1.ha[i]!) ?? 0;
    dis1[i] = nm === 0 ? 0 : nm >= mlim && !needMin ? 2 : 1;
  }
  mlim = Math.min(bogosqrt(x2.nrec), XDL_MAX_EQLIMIT);
  for (let i = x2.dstart; i <= x2.dend; i++) {
    const nm = len1.get(x2.ha[i]!) ?? 0;
    dis2[i] = nm === 0 ? 0 : nm >= mlim && !needMin ? 2 : 1;
  }
  reduce(x1, dis1);
  reduce(x2, dis2);
}

function reduce(x: XdFile, dis: Uint8Array): void {
  const n = Math.max(0, x.dend - x.dstart + 1);
  x.rindex = new Int32Array(n);
  x.rha = new Int32Array(n);
  let nreff = 0;
  for (let i = x.dstart; i <= x.dend; i++) {
    if (dis[i] === 1 || (dis[i] === 2 && !cleanMmatch(dis, i, x.dstart, x.dend))) {
      x.rindex[nreff] = i;
      x.rha[nreff] = x.ha[i]!;
      nreff++;
    } else x.mark(i, 1);
  }
  x.nreff = nreff;
}

interface Split {
  i1: number;
  i2: number;
  minLo: boolean;
  minHi: boolean;
}

interface AlgoEnv {
  mxcost: number;
  snakeCnt: number;
  heurMin: number;
}

function split(
  ha1: Int32Array,
  off1: number,
  lim1: number,
  ha2: Int32Array,
  off2: number,
  lim2: number,
  kvd: Int32Array,
  fo: number,
  bo: number,
  needMin: boolean,
  env: AlgoEnv,
): Split {
  const dmin = off1 - lim2;
  const dmax = lim1 - off2;
  const fmid = off1 - off2;
  const bmid = lim1 - lim2;
  const odd = (fmid - bmid) & 1;
  let fmin = fmid;
  let fmax = fmid;
  let bmin = bmid;
  let bmax = bmid;
  kvd[fo + fmid] = off1;
  kvd[bo + bmid] = lim1;
  for (let ec = 1; ; ec++) {
    let gotSnake = false;
    if (fmin > dmin) kvd[fo + --fmin - 1] = -1;
    else ++fmin;
    if (fmax < dmax) kvd[fo + ++fmax + 1] = -1;
    else --fmax;
    for (let d = fmax; d >= fmin; d -= 2) {
      let i1 = kvd[fo + d - 1]! >= kvd[fo + d + 1]! ? kvd[fo + d - 1]! + 1 : kvd[fo + d + 1]!;
      const prev1 = i1;
      let i2 = i1 - d;
      for (; i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]; i1++, i2++);
      if (i1 - prev1 > env.snakeCnt) gotSnake = true;
      kvd[fo + d] = i1;
      if (odd && bmin <= d && d <= bmax && kvd[bo + d]! <= i1) return { i1, i2, minLo: true, minHi: true };
    }
    if (bmin > dmin) kvd[bo + --bmin - 1] = LINE_MAX;
    else ++bmin;
    if (bmax < dmax) kvd[bo + ++bmax + 1] = LINE_MAX;
    else --bmax;
    for (let d = bmax; d >= bmin; d -= 2) {
      let i1 = kvd[bo + d - 1]! < kvd[bo + d + 1]! ? kvd[bo + d - 1]! : kvd[bo + d + 1]! - 1;
      const prev1 = i1;
      let i2 = i1 - d;
      for (; i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]; i1--, i2--);
      if (prev1 - i1 > env.snakeCnt) gotSnake = true;
      kvd[bo + d] = i1;
      if (!odd && fmin <= d && d <= fmax && i1 <= kvd[fo + d]!) return { i1, i2, minLo: true, minHi: true };
    }
    if (needMin) continue;
    if (gotSnake && ec > env.heurMin) {
      let best = 0;
      let s1 = 0;
      let s2 = 0;
      for (let d = fmax; d >= fmin; d -= 2) {
        const dd = d > fmid ? d - fmid : fmid - d;
        const i1 = kvd[fo + d]!;
        const i2 = i1 - d;
        const v = i1 - off1 + (i2 - off2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 + env.snakeCnt <= i1 && i1 < lim1 && off2 + env.snakeCnt <= i2 && i2 < lim2) {
          for (let k = 1; ha1[i1 - k] === ha2[i2 - k]; k++)
            if (k === env.snakeCnt) {
              best = v;
              s1 = i1;
              s2 = i2;
              break;
            }
        }
      }
      if (best > 0) return { i1: s1, i2: s2, minLo: true, minHi: false };
      best = 0;
      for (let d = bmax; d >= bmin; d -= 2) {
        const dd = d > bmid ? d - bmid : bmid - d;
        const i1 = kvd[bo + d]!;
        const i2 = i1 - d;
        const v = lim1 - i1 + (lim2 - i2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 < i1 && i1 <= lim1 - env.snakeCnt && off2 < i2 && i2 <= lim2 - env.snakeCnt) {
          for (let k = 0; ha1[i1 + k] === ha2[i2 + k]; k++)
            if (k === env.snakeCnt - 1) {
              best = v;
              s1 = i1;
              s2 = i2;
              break;
            }
        }
      }
      if (best > 0) return { i1: s1, i2: s2, minLo: false, minHi: true };
    }
    if (ec >= env.mxcost) {
      let fbest = -1;
      let fbest1 = -1;
      for (let d = fmax; d >= fmin; d -= 2) {
        let i1 = Math.min(kvd[fo + d]!, lim1);
        let i2 = i1 - d;
        if (lim2 < i2) {
          i1 = lim2 + d;
          i2 = lim2;
        }
        if (fbest < i1 + i2) {
          fbest = i1 + i2;
          fbest1 = i1;
        }
      }
      let bbest = LINE_MAX;
      let bbest1 = LINE_MAX;
      for (let d = bmax; d >= bmin; d -= 2) {
        let i1 = Math.max(off1, kvd[bo + d]!);
        let i2 = i1 - d;
        if (i2 < off2) {
          i1 = off2 + d;
          i2 = off2;
        }
        if (i1 + i2 < bbest) {
          bbest = i1 + i2;
          bbest1 = i1;
        }
      }
      if (lim1 + lim2 - bbest < fbest - (off1 + off2)) return { i1: fbest1, i2: fbest - fbest1, minLo: true, minHi: false };
      return { i1: bbest1, i2: bbest - bbest1, minLo: false, minHi: true };
    }
  }
}

function recsCmp(x1: XdFile, x2: XdFile, needMin: boolean): void {
  const ha1 = x1.rha;
  const ha2 = x2.rha;
  const ndiags = x1.nreff + x2.nreff + 3;
  const kvd = new Int32Array(2 * ndiags + 2);
  const fo = x2.nreff + 1;
  const bo = ndiags + x2.nreff + 1;
  const env: AlgoEnv = { mxcost: Math.max(bogosqrt(ndiags), XDL_MAX_COST_MIN), snakeCnt: XDL_SNAKE_CNT, heurMin: XDL_HEUR_MIN_COST };
  // Explicit stack instead of recursion (deep recursion on very different inputs).
  const stack: [number, number, number, number, boolean][] = [[0, x1.nreff, 0, x2.nreff, needMin]];
  while (stack.length > 0) {
    let [off1, lim1, off2, lim2, min] = stack.pop()!;
    for (; off1 < lim1 && off2 < lim2 && ha1[off1] === ha2[off2]; off1++, off2++);
    for (; off1 < lim1 && off2 < lim2 && ha1[lim1 - 1] === ha2[lim2 - 1]; lim1--, lim2--);
    if (off1 === lim1) {
      for (; off2 < lim2; off2++) x2.mark(x2.rindex[off2]!, 1);
    } else if (off2 === lim2) {
      for (; off1 < lim1; off1++) x1.mark(x1.rindex[off1]!, 1);
    } else {
      const spl = split(ha1, off1, lim1, ha2, off2, lim2, kvd, fo, bo, min, env);
      stack.push([spl.i1, lim1, spl.i2, lim2, spl.minHi]);
      stack.push([off1, spl.i1, off2, spl.i2, spl.minLo]);
    }
  }
}

interface Group {
  start: number;
  end: number;
}

function groupInit(x: XdFile): Group {
  const g = { start: 0, end: 0 };
  while (x.changed(g.end)) g.end++;
  return g;
}

function groupNext(x: XdFile, g: Group): boolean {
  if (g.end === x.nrec) return false;
  g.start = g.end + 1;
  for (g.end = g.start; x.changed(g.end); g.end++);
  return true;
}

function groupPrevious(x: XdFile, g: Group): boolean {
  if (g.start === 0) return false;
  g.end = g.start - 1;
  for (g.start = g.end; x.changed(g.start - 1); g.start--);
  return true;
}

function groupSlideDown(x: XdFile, g: Group): boolean {
  if (g.end < x.nrec && x.ha[g.start] === x.ha[g.end]) {
    x.mark(g.start++, 0);
    x.mark(g.end++, 1);
    while (x.changed(g.end)) g.end++;
    return true;
  }
  return false;
}

function groupSlideUp(x: XdFile, g: Group): boolean {
  if (g.start > 0 && x.ha[g.start - 1] === x.ha[g.end - 1]) {
    x.mark(--g.start, 1);
    x.mark(--g.end, 0);
    while (x.changed(g.start - 1)) g.start--;
    return true;
  }
  return false;
}

/** `xdl_change_compact` without `XDF_INDENT_HEURISTIC`. */
function changeCompact(x: XdFile, xo: XdFile): void {
  const g = groupInit(x);
  const go = groupInit(xo);
  for (;;) {
    if (g.end !== g.start) {
      let groupsize: number;
      let earliestEnd: number;
      let endMatchingOther: number;
      do {
        groupsize = g.end - g.start;
        endMatchingOther = -1;
        while (groupSlideUp(x, g)) groupPrevious(xo, go);
        earliestEnd = g.end;
        if (go.end > go.start) endMatchingOther = g.end;
        for (;;) {
          if (!groupSlideDown(x, g)) break;
          groupNext(xo, go);
          if (go.end > go.start) endMatchingOther = g.end;
        }
      } while (groupsize !== g.end - g.start);
      if (g.end !== earliestEnd && endMatchingOther !== -1) {
        while (go.end === go.start) {
          groupSlideUp(x, g);
          groupPrevious(xo, go);
        }
      }
    }
    if (!groupNext(x, g)) break;
    groupNext(xo, go);
  }
}

function buildScript(x1: XdFile, x2: XdFile): XdChange[] {
  const out: XdChange[] = [];
  for (let i1 = x1.nrec, i2 = x2.nrec; i1 >= 0 || i2 >= 0; i1--, i2--) {
    if (x1.changed(i1 - 1) || x2.changed(i2 - 1)) {
      const l1 = i1;
      const l2 = i2;
      for (; x1.changed(i1 - 1); i1--);
      for (; x2.changed(i2 - 1); i2--);
      out.push({ i1, i2, chg1: l1 - i1, chg2: l2 - i2 });
    }
  }
  return out.toReversed();
}

export interface XdiffOptions {
  /** `XDF_NEED_MINIMAL` (`--minimal`): no cost heuristics. */
  readonly minimal?: boolean;
}

/**
 * Diffs two sequences of class ids exactly like `xdl_do_diff` + `xdl_change_compact` + `xdl_build_script` (Myers).
 * Returns the changes in order.
 */
export function xdiff(a: ArrayLike<number>, b: ArrayLike<number>, o: XdiffOptions = {}): XdChange[] {
  const x1 = new XdFile(a);
  const x2 = new XdFile(b);
  const needMin = o.minimal === true;
  trimEnds(x1, x2);
  cleanupRecords(x1, x2, needMin);
  recsCmp(x1, x2, needMin);
  changeCompact(x1, x2);
  changeCompact(x2, x1);
  return buildScript(x1, x2);
}

/** Operations of an alignment, expanded from {@link xdiff} changes. */
export type AlignStep =
  | { readonly op: 'equal'; readonly a: number; readonly b: number }
  | { readonly op: 'change'; readonly a: number; readonly b: number; readonly chg1: number; readonly chg2: number };

/** Walks equal runs and changes in order: equal steps one by one, changes as groups. */
export function alignSteps(changes: readonly XdChange[], n1: number, n2: number): AlignStep[] {
  const out: AlignStep[] = [];
  let i = 0;
  let j = 0;
  for (const c of changes) {
    while (i < c.i1 && j < c.i2) out.push({ op: 'equal', a: i++, b: j++ });
    out.push({ op: 'change', a: c.i1, b: c.i2, chg1: c.chg1, chg2: c.chg2 });
    i = c.i1 + c.chg1;
    j = c.i2 + c.chg2;
  }
  while (i < n1 && j < n2) out.push({ op: 'equal', a: i++, b: j++ });
  return out;
}
