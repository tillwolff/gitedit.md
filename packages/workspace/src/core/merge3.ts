/**
 * A small line-based three-way merge (diff3) for draft recovery (NFR-05, IMPLEMENTATION 3.4 "Recovery drafts"): the
 * draft was made against `base`, the disk now has `theirs`. Non-overlapping changes merge; overlapping or touching
 * changes that differ are a conflict (the UI then offers compare / keep draft / discard). Conservative on purpose.
 */

export type Merge3Result = { readonly clean: true; readonly text: string } | { readonly clean: false; readonly conflicts: number };

interface Hunk {
  /** Base range [start, end). */
  readonly start: number;
  readonly end: number;
  /** Replacement lines from the side. */
  readonly lines: readonly string[];
}

export function merge3(base: string, ours: string, theirs: string): Merge3Result {
  if (ours === theirs) return { clean: true, text: ours };
  if (base === ours) return { clean: true, text: theirs };
  if (base === theirs) return { clean: true, text: ours };
  const b = splitLines(base);
  const a = diffHunks(b, splitLines(ours));
  const t = diffHunks(b, splitLines(theirs));
  const out: string[] = [];
  let conflicts = 0;
  let cur = 0;
  let i = 0;
  let j = 0;
  while (i < a.length || j < t.length) {
    // Start a group with the earliest hunk, then absorb every hunk that overlaps or touches it.
    const takeA = j >= t.length || (i < a.length && a[i]!.start <= t[j]!.start);
    const first = takeA ? a[i++]! : t[j++]!;
    const groupA: Hunk[] = takeA ? [first] : [];
    const groupT: Hunk[] = takeA ? [] : [first];
    let gs = first.start;
    let ge = first.end;
    for (;;) {
      if (i < a.length && a[i]!.start <= ge) {
        const h = a[i++]!;
        groupA.push(h);
        gs = Math.min(gs, h.start);
        ge = Math.max(ge, h.end);
      } else if (j < t.length && t[j]!.start <= ge) {
        const h = t[j++]!;
        groupT.push(h);
        gs = Math.min(gs, h.start);
        ge = Math.max(ge, h.end);
      } else break;
    }
    for (let k = cur; k < gs; k++) out.push(b[k]!);
    const va = groupA.length ? render(b, gs, ge, groupA) : null;
    const vt = groupT.length ? render(b, gs, ge, groupT) : null;
    if (va && vt) {
      if (va.join('') === vt.join('')) out.push(...va);
      else conflicts++;
    } else out.push(...(va ?? vt ?? []));
    cur = ge;
  }
  if (conflicts) return { clean: false, conflicts };
  for (let k = cur; k < b.length; k++) out.push(b[k]!);
  return { clean: true, text: out.join('') };
}

function render(base: readonly string[], gs: number, ge: number, hunks: readonly Hunk[]): string[] {
  const out: string[] = [];
  let cur = gs;
  for (const h of hunks) {
    for (let k = cur; k < h.start; k++) out.push(base[k]!);
    out.push(...h.lines);
    cur = h.end;
  }
  for (let k = cur; k < ge; k++) out.push(base[k]!);
  return out;
}

/** Lines including their terminator, so joining restores the text exactly. */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) {
      out.push(text.slice(pos));
      break;
    }
    out.push(text.slice(pos, nl + 1));
    pos = nl + 1;
  }
  return out;
}

/** Myers diff over lines (after trimming the common prefix and suffix), as hunks in base coordinates. */
export function diffHunks(a: readonly string[], b: readonly string[], maxD = 1000): Hunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  if (!A.length && !B.length) return [];
  if (!A.length || !B.length) return [{ start: pre, end: pre + A.length, lines: B }];
  const n = A.length;
  const m = B.length;
  const max = Math.min(n + m, maxD);
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        found = true;
        break outer;
      }
    }
    v = next;
  }
  if (!found) return [{ start: pre, end: pre + n, lines: B }];
  // Backtrack into edit operations.
  const ops: ('=' | '-' | '+')[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[offset + k - 1]! < vv[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = vv[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push('=');
      x--;
      y--;
    }
    if (d === 0) break;
    if (x === prevX) {
      ops.push('+');
      y--;
    } else {
      ops.push('-');
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push('=');
    x--;
    y--;
  }
  while (x > 0) {
    ops.push('-');
    x--;
  }
  while (y > 0) {
    ops.push('+');
    y--;
  }
  ops.reverse();
  const hunks: Hunk[] = [];
  let ai = 0;
  let bi = 0;
  let k = 0;
  while (k < ops.length) {
    if (ops[k] === '=') {
      ai++;
      bi++;
      k++;
      continue;
    }
    const start = ai;
    const lines: string[] = [];
    while (k < ops.length && ops[k] !== '=') {
      if (ops[k] === '-') ai++;
      else lines.push(B[bi++]!);
      k++;
    }
    hunks.push({ start: pre + start, end: pre + ai, lines });
  }
  return hunks;
}
