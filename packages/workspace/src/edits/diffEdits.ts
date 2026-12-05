import { diffToEdit, type TextEdit } from '@gitedit/text';

/**
 * Text edits between two versions of a text where only the texts are known (a file changed by another program, a
 * reload, a whole-file write, a merge): a batch with one edit per changed region. `diffToEdit` (`@gitedit/text`) gives
 * one hunk from the first to the last difference, so a change at the top and one at the bottom replace the whole page
 * in between, and everything there (checks problems, editor selections) loses its place. Here the text between two
 * changes stays: a line diff (Myers) finds the changed runs of lines, and each run is narrowed to the characters that
 * differ. Texts that differ in very many places fall back to fewer, larger hunks (in the end `diffToEdit`).
 */

/** Line diffs give up beyond this many inserted plus deleted lines (memory grows with its square). */
const MAX_LINE_CHANGES = 1000;
/** ... or beyond this much work (comparisons): keeps a diff of two large, very different texts cheap. */
const MAX_WORK = 4_000_000;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * The edits that turn `oldText` into `newText` (sorted, non-overlapping, relative to `oldText`, never splitting a
 * surrogate pair): `applyEdits(oldText, diffTextEdits(oldText, newText)) === newText`. Unchanged text between two
 * changes is never inside an edit, unless the texts differ in too many lines to diff them line by line.
 */
export function diffTextEdits(oldText: string, newText: string): TextEdit[] {
  if (oldText === newText) return [];
  const max = Math.min(oldText.length, newText.length);
  let start = 0;
  while (start < max && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
  let endOld = oldText.length;
  let endNew = newText.length;
  while (endOld > start && endNew > start && oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)) {
    endOld--;
    endNew--;
  }
  // One insertion or one deletion: that is the whole change.
  if (endOld === start || endNew === start) return diffToEdit(oldText, newText);
  // The whole lines around the changed middle (the same in both texts: the prefix and the suffix are equal).
  // (`lastIndexOf` from -1 still looks at index 0.)
  const lineStart = start === 0 ? 0 : oldText.lastIndexOf('\n', start - 1) + 1;
  const nl = oldText.charCodeAt(endOld - 1) === 10 ? endOld - 1 : oldText.indexOf('\n', endOld);
  const tail = nl < 0 ? oldText.length - endOld : nl + 1 - endOld;
  const a = lineStarts(oldText, lineStart, endOld + tail);
  const b = lineStarts(newText, lineStart, endNew + tail);
  const ids = new Map<string, number>();
  const idsOf = (text: string, starts: readonly number[]) => {
    const out = new Int32Array(starts.length - 1);
    for (let i = 0; i < out.length; i++) {
      const line = text.slice(starts[i], starts[i + 1]);
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size));
      out[i] = id;
    }
    return out;
  };
  const matches = myersMatches(idsOf(oldText, a), idsOf(newText, b));
  if (!matches) return diffToEdit(oldText, newText);
  const edits: TextEdit[] = [];
  let ai = 0;
  let bi = 0;
  const hunk = (aj: number, bj: number) => {
    if (aj > ai || bj > bi) {
      const e = narrowed(oldText, a[ai]!, a[aj]!, newText, b[bi]!, b[bj]!);
      if (e) edits.push(e);
    }
  };
  for (const [x, y] of matches) {
    hunk(x, y);
    ai = x + 1;
    bi = y + 1;
  }
  hunk(a.length - 1, b.length - 1);
  return edits;
}

/** Offsets where the lines of `text[from, to)` start, plus `to` (lines keep their `\n`). */
function lineStarts(text: string, from: number, to: number): number[] {
  const out = [from];
  for (let i = text.indexOf('\n', from); i >= 0 && i < to - 1; i = text.indexOf('\n', i + 1)) out.push(i + 1);
  out.push(to);
  return out;
}

/** `oldText[from, to)` → `newText[nFrom, nTo)` without the characters both ends share (`null`: nothing differs). */
function narrowed(oldText: string, from: number, to: number, newText: string, nFrom: number, nTo: number): TextEdit | null {
  const len = Math.min(to - from, nTo - nFrom);
  let p = 0;
  while (p < len && oldText.charCodeAt(from + p) === newText.charCodeAt(nFrom + p)) p++;
  let s = 0;
  while (s < len - p && oldText.charCodeAt(to - 1 - s) === newText.charCodeAt(nTo - 1 - s)) s++;
  // Never split a surrogate pair.
  if (p > 0 && isHigh(oldText.charCodeAt(from + p - 1))) p--;
  if (s > 0 && isLow(oldText.charCodeAt(to - s))) s--;
  if (from + p === to - s && nFrom + p === nTo - s) return null;
  return { from: from + p, to: to - s, insert: newText.slice(nFrom + p, nTo - s) };
}

/**
 * Myers' O(ND) diff of two sequences of line ids: the matched pairs `[i, j]` (`a[i] === b[j]`) of a shortest edit
 * script, in order; `null` beyond {@link MAX_LINE_CHANGES} or {@link MAX_WORK}.
 */
function myersMatches(a: Int32Array, b: Int32Array): (readonly [number, number])[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_LINE_CHANGES);
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  /** `trace[d]`: the furthest x on each diagonal k ∈ [-d, d] after step d (index `k + d`). */
  const trace: Int32Array[] = [];
  let work = 0;
  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      const x0 = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let x = x0;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      work += 1 + x - x0;
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        return backtrack(trace, n, m);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (work > MAX_WORK) return null;
  }
  return null;
}

function backtrack(trace: readonly Int32Array[], n: number, m: number): (readonly [number, number])[] {
  const out: (readonly [number, number])[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1]!;
    const at = (k: number) => prev[k + d - 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      out.push([x, y]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    out.push([x, y]);
  }
  return out.toReversed();
}
