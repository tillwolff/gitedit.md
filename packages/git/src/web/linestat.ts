const dec = new TextDecoder();

/** Lines added and removed between two texts (Myers' diff on lines; git's `--numstat`). */
export function lineStat(a: Uint8Array, b: Uint8Array): { additions: number; deletions: number } {
  // Lines with their line breaks: a last line without one differs from the same line with one.
  const split = (x: Uint8Array) => dec.decode(x).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const x = split(a);
  const y = split(b);
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let ex = x.length;
  let ey = y.length;
  while (ex > start && ey > start && x[ex - 1] === y[ey - 1]) {
    ex--;
    ey--;
  }
  const n = ex - start;
  const m = ey - start;
  const max = n + m;
  const v = new Int32Array(2 * max + 2);
  let d = 0;
  outer: for (; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let px = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!) ? v[max + k + 1]! : v[max + k - 1]! + 1;
      let py = px - k;
      while (px < n && py < m && x[start + px] === y[start + py]) {
        px++;
        py++;
      }
      v[max + k] = px;
      if (px >= n && py >= m) break outer;
    }
  }
  const common = (n + m - d) / 2;
  return { additions: m - common, deletions: n - common };
}
