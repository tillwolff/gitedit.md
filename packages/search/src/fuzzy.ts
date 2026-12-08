/**
 * Typo tolerance for the full-text index (F36, FR-SRCH-01): a bounded optimal-string-alignment distance (Levenshtein
 * plus swapped neighbours, `documnet` → `document`), for whole words and for word starts (`documnt` → `documentation`
 * while it is still typed). DOM-free, no dependencies.
 */

/** Typos allowed in a query word of `length` characters: none below 4, one up to 7, two from 8 on. */
export function maxTypos(length: number): number {
  return length < 4 ? 0 : length < 8 ? 1 : 2;
}

export interface TypoMatch {
  /** Edits between the query word and the whole key, or `-1` when more than allowed. */
  readonly word: number;
  /** Edits between the query word and the closest start of the key (`word` or less), or `-1`. */
  readonly start: number;
}

const NONE: TypoMatch = { word: -1, start: -1 };
let rows: Int32Array[] = [new Int32Array(0), new Int32Array(0), new Int32Array(0)];

/**
 * Edit distances (insertions, deletions, substitutions, swaps of neighbours) from `q` to `key` and to the closest
 * prefix of `key`, each only when at most `max`. Gives up as soon as no alignment can stay within `max`.
 */
export function typoDistance(q: string, key: string, max: number): TypoMatch {
  const m = q.length;
  if (m === 0 || max <= 0) return NONE;
  // Only the key's first m + max characters can take part in a prefix match; the whole key needs a similar length.
  const n = Math.min(key.length, m + max);
  if (n < m - max) return NONE;
  if (rows[0]!.length < n + 1) rows = [new Int32Array(n + 1), new Int32Array(n + 1), new Int32Array(n + 1)];
  let prev2 = rows[0]!;
  let prev = rows[1]!;
  let cur = rows[2]!;
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    let rowMin = i;
    const qc = q.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const kc = key.charCodeAt(j - 1);
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (qc === kc ? 0 : 1));
      if (i > 1 && j > 1 && qc === key.charCodeAt(j - 2) && q.charCodeAt(i - 2) === kc) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return NONE;
    const t = prev2;
    prev2 = prev;
    prev = cur;
    cur = t;
  }
  // `prev` holds the last row: distances from the whole query to each prefix of the key.
  let start = -1;
  for (let j = Math.max(0, m - max); j <= n; j++) if (prev[j]! <= max && (start < 0 || prev[j]! < start)) start = prev[j]!;
  const word = key.length === n && prev[n]! <= max ? prev[n]! : -1;
  return { word, start };
}
