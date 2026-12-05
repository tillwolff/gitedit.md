/**
 * Myers O(ND) sequence diff over string keys, after trimming the common prefix and suffix. Returns, for every
 * element of `b`, the index of the matched element of `a` or `-1` (inserted). Matches are strictly increasing.
 * When the edit distance exceeds `maxD` the middle part is treated as replaced (no matches), which keeps the
 * worst case linear for pathological inputs.
 */
export function diffKeys(a: readonly string[], b: readonly string[], maxD = 256): Int32Array {
  const n = a.length;
  const m = b.length;
  const match = new Int32Array(m).fill(-1);
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) {
    match[pre] = pre;
    pre++;
  }
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) {
    match[m - 1 - suf] = n - 1 - suf;
    suf++;
  }
  const aLen = n - pre - suf;
  const bLen = m - pre - suf;
  if (aLen === 0 || bLen === 0) return match;
  const pairs = myers(a, pre, aLen, b, pre, bLen, maxD);
  for (const [i, j] of pairs) match[j] = i;
  return match;
}

/** Myers forward search with trace; returns matched (aIndex, bIndex) pairs in order. */
function myers(a: readonly string[], ao: number, n: number, b: readonly string[], bo: number, m: number, maxD: number): [number, number][] {
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    // Only the diagonals -d-1 .. d+1 are read when backtracking step d.
    trace.push(v.slice(0, Math.min(v.length, off + d + 2)));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)) x = v[off + k + 1]!;
      else x = v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[ao + x] === b[bo + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return [];
  // Backtrack.
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && vv[off + k - 1]! < vv[off + k + 1]!)) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vv[off + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      pairs.push([ao + x, bo + y]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    pairs.push([ao + x, bo + y]);
  }
  pairs.reverse();
  return pairs;
}
