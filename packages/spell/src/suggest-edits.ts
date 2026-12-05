/**
 * Candidate generators of Hunspell 1.7's edit-based suggestion phases (`suggestmgr.cxx`, the `_utf` variants), for
 * FR-CHECK-12 / D-33. Each generator works on code points and hands every candidate to `emit`, in Hunspell's order;
 * `emit` returns `false` to stop (time limit). Whether a candidate is a word is decided by the caller.
 */

/** Hunspell MAX_CHAR_DISTANCE: the farthest a character is swapped or moved. */
export const MAX_CHAR_DISTANCE = 4;

/** Receives a candidate; returns `false` to stop generating. */
export type Emit = (candidate: string) => boolean;

/** `swapchar_utf`: adjacent characters swapped; for words of 4 or 5 characters also two swaps at once (`ahev` -> `have`). */
export function swapChars(w: readonly string[], emit: Emit): boolean {
  const n = w.length;
  if (n < 2) return true;
  const c = [...w];
  for (let i = 0; i < n - 1; i++) {
    const t = c[i]!;
    c[i] = c[i + 1]!;
    c[i + 1] = t;
    if (!emit(c.join(''))) return false;
    c[i + 1] = c[i]!;
    c[i] = t;
  }
  if (n === 4 || n === 5) {
    c[0] = w[1]!;
    c[1] = w[0]!;
    c[2] = w[2]!;
    c[n - 2] = w[n - 1]!;
    c[n - 1] = w[n - 2]!;
    if (!emit(c.join(''))) return false;
    if (n === 5) {
      c[0] = w[0]!;
      c[1] = w[2]!;
      c[2] = w[1]!;
      if (!emit(c.join(''))) return false;
    }
  }
  return true;
}

/** `longswapchar_utf`: two characters 2 to {@link MAX_CHAR_DISTANCE} apart swapped. */
export function longSwapChars(w: readonly string[], emit: Emit): boolean {
  const n = w.length;
  const c = [...w];
  for (let p = 0; p < n; p++) {
    for (let q = 0; q < n; q++) {
      const d = Math.abs(p - q);
      if (d <= 1 || d > MAX_CHAR_DISTANCE) continue;
      c[p] = w[q]!;
      c[q] = w[p]!;
      const ok = emit(c.join(''));
      c[p] = w[p]!;
      c[q] = w[q]!;
      if (!ok) return false;
    }
  }
  return true;
}

/**
 * `badcharkey_utf`: each character uppercased, then replaced by its left and right neighbours in the KEY rows (`|`
 * separates rows; a character listed several times has the neighbours of every occurrence).
 */
export function keyboardChars(w: readonly string[], key: readonly string[], upper: (ch: string) => string, emit: Emit): boolean {
  const n = w.length;
  const c = [...w];
  for (let i = 0; i < n; i++) {
    const tmp = w[i]!;
    const up = upper(tmp);
    if (up !== tmp) {
      c[i] = up;
      const ok = emit(c.join(''));
      c[i] = tmp;
      if (!ok) return false;
    }
    for (let loc = key.indexOf(tmp); loc >= 0; loc = key.indexOf(tmp, loc + 1)) {
      const left = key[loc - 1];
      if (left !== undefined && left !== '|') {
        c[i] = left;
        if (!emit(c.join(''))) return false;
      }
      const right = key[loc + 1];
      if (right !== undefined && right !== '|') {
        c[i] = right;
        if (!emit(c.join(''))) return false;
      }
      c[i] = tmp;
    }
  }
  return true;
}

/** `extrachar_utf`: one character removed, from the end to the start. */
export function extraChar(w: readonly string[], emit: Emit): boolean {
  const n = w.length;
  if (n < 2) return true;
  for (let i = n - 1; i >= 0; i--) {
    if (!emit(w.slice(0, i).join('') + w.slice(i + 1).join(''))) return false;
  }
  return true;
}

/** `forgotchar_utf`: each TRY character inserted at every position, from the end to the start. */
export function forgottenChar(w: readonly string[], tryChars: readonly string[], emit: Emit): boolean {
  const n = w.length;
  const heads: string[] = [];
  const tails: string[] = [];
  for (let i = 0; i <= n; i++) {
    heads.push(w.slice(0, i).join(''));
    tails.push(w.slice(i).join(''));
  }
  for (const t of tryChars) {
    for (let i = n; i >= 0; i--) if (!emit(heads[i]! + t + tails[i]!)) return false;
  }
  return true;
}

/** `movechar_utf`: one character moved 2 to {@link MAX_CHAR_DISTANCE} places to the right, then to the left. */
export function movedChar(w: readonly string[], emit: Emit): boolean {
  const n = w.length;
  if (n < 2) return true;
  for (let p = 0; p < n; p++) {
    const c = [...w];
    for (let q = p + 1; q < n && q - p <= MAX_CHAR_DISTANCE; q++) {
      const t = c[q]!;
      c[q] = c[q - 1]!;
      c[q - 1] = t;
      if (q - p < 2) continue; // a plain swap
      if (!emit(c.join(''))) return false;
    }
  }
  for (let p = n - 1; p >= 0; p--) {
    const c = [...w];
    for (let q = p - 1; q >= 0 && p - q <= MAX_CHAR_DISTANCE; q--) {
      const t = c[q]!;
      c[q] = c[q + 1]!;
      c[q + 1] = t;
      if (p - q < 2) continue;
      if (!emit(c.join(''))) return false;
    }
  }
  return true;
}

/** `badchar_utf`: each character replaced by each TRY character, positions from the end to the start. */
export function wrongChar(w: readonly string[], tryChars: readonly string[], emit: Emit): boolean {
  const n = w.length;
  const c = [...w];
  for (const t of tryChars) {
    for (let i = n - 1; i >= 0; i--) {
      if (w[i] === t) continue;
      c[i] = t;
      const ok = emit(c.join(''));
      c[i] = w[i]!;
      if (!ok) return false;
    }
  }
  return true;
}

/** `doubletwochars_utf`: a doubled pair of characters (`vacacation` -> `vacation`). */
export function doubledTwoChars(w: readonly string[], emit: Emit): boolean {
  const n = w.length;
  if (n < 5) return true;
  let state = 0;
  for (let i = 2; i < n; i++) {
    if (w[i] === w[i - 2]) {
      state++;
      if (state === 3 || (state === 2 && i >= 4)) {
        if (!emit(w.slice(0, i - 1).join('') + w.slice(i + 1).join(''))) return false;
        state = 0;
      }
    } else state = 0;
  }
  return true;
}

/**
 * `map_related`: every combination of related characters from the MAP groups (`aáâ`, `(ss)ß`). Several groups may
 * match at one position; all are explored. `limit` bounds the number of complete candidates (Hunspell uses a timer).
 */
export function mapRelated(word: string, groups: readonly (readonly string[])[], limit: number, emit: Emit): boolean {
  let left = limit;
  let stopped = false;
  const rec = (wn: number, cand: string): void => {
    if (stopped) return;
    if (wn >= word.length) {
      if (left-- <= 0 || !emit(cand)) stopped = true;
      return;
    }
    let inMap = false;
    for (const group of groups) {
      for (const k of group) {
        if (k === '' || !word.startsWith(k, wn)) continue;
        inMap = true;
        for (const l of group) {
          rec(wn + k.length, cand + l);
          if (stopped) return;
        }
      }
    }
    if (!inMap) {
      const cp = word.codePointAt(wn)!;
      const len = cp > 0xffff ? 2 : 1;
      rec(wn + len, cand + word.slice(wn, wn + len));
    }
  };
  if (word.length >= 2 && groups.length > 0) rec(0, '');
  return !stopped || left < 0;
}
