import type { Atom } from './model';

/**
 * Character runs (NFR-03). The inline projection keeps an atom of its own for every character that has bytes of its
 * own (an escape, an entity, trivia after it), but plain characters (their bytes are their text) of one frame context
 * that follow each other in the source are one `char` atom, a run: a paragraph of 200 KB of prose is a handful of atoms
 * instead of 200,000, and a keystroke rebuilds only those. A run holds no line break and no lone surrogate, so every
 * offset inside it that does not split a surrogate pair is a character boundary.
 *
 * The inline printer diffs and keeps atoms character by character: {@link expandRuns} gives it one atom per character,
 * exactly the atoms the projection made before it joined them.
 */

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** A plain character atom: its bytes are exactly its text (a single character or a run). */
export function isPlainChar(a: Atom): boolean {
  return a.k === 'char' && a.text.length > 0 && a.src.to - a.src.from === a.text.length;
}

/** A run of more than one character (a surrogate pair alone is one character). */
export function isRun(a: Atom): boolean {
  return isPlainChar(a) && a.text.length > 1 && !(a.text.length === 2 && isHigh(a.text.charCodeAt(0)));
}

/** Text a run may hold: no line break, every surrogate in a pair. */
export function runnable(t: string): boolean {
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 10 || c === 13 || isLow(c)) return false;
    if (isHigh(c)) {
      if (i + 1 >= t.length || !isLow(t.charCodeAt(i + 1))) return false;
      i++;
    }
  }
  return true;
}

/** `at` (an offset in the run's coordinates, inside or at the edges of its `src`) does not split a surrogate pair. */
export function runBoundary(a: Atom, at: number): boolean {
  const k = at - a.src.from;
  if (k <= 0 || k >= a.text.length) return true;
  return !(isHigh(a.text.charCodeAt(k - 1)) && isLow(a.text.charCodeAt(k)));
}

/** The part `[from, to)` (offsets in the run's coordinates) of a plain character atom. */
export function runSlice(a: Atom, from: number, to: number): Atom {
  if (from === a.src.from && to === a.src.to) return a;
  const text = a.text.slice(from - a.src.from, to - a.src.from);
  return { k: 'char', kind: 'char', text, marks: a.marks, src: { from, to }, units: text.length, key: text };
}

/** A plain character atom for `text` at `from` (`text` is runnable). */
export function runAtom(text: string, marks: Atom['marks'], from: number): Atom {
  return { k: 'char', kind: 'char', text, marks, src: { from, to: from + text.length }, units: text.length, key: text };
}

/** A plain character atom that may be part of a run (runs are by construction; a single character is checked). */
function joinable(a: Atom): boolean {
  return isPlainChar(a) && (isRun(a) || runnable(a.text));
}

/** `a` and `b` as one run when `b` follows `a` in the same frame context (the same frames array), else `null`. */
export function joinRuns(a: Atom, b: Atom): Atom | null {
  if (a.marks !== b.marks || a.src.to !== b.src.from || !joinable(a) || !joinable(b)) return null;
  return runAtom(a.text + b.text, a.marks, a.src.from);
}

/**
 * Joins the plain characters of `atoms` into runs: consecutive plain character atoms with the same frames (the same
 * array: one per frame context) and adjacent bytes. A character that cannot be in a run (a line break, a lone
 * surrogate, or a high surrogate paired with something else) stays an atom of its own and ends the run.
 */
export function coalesceRuns<T extends Atom>(atoms: readonly T[]): T[] {
  const out: T[] = [];
  let first: T | null = null;
  let text = '';
  let to = 0;
  let count = 0;
  const flush = (): void => {
    if (first) out.push(count === 1 ? first : (runAtom(text, first.marks, first.src.from) as T));
    first = null;
    count = 0;
  };
  for (const a of atoms) {
    if (!joinable(a)) {
      flush();
      out.push(a);
      continue;
    }
    if (first && first.marks === a.marks && to === a.src.from) {
      text += a.text;
      to = a.src.to;
      count++;
      continue;
    }
    flush();
    first = a;
    text = a.text;
    to = a.src.to;
    count = 1;
  }
  flush();
  return out;
}

/** The atoms with every run split into one atom per character (a surrogate pair is one), as the projection made them. */
export function expandRuns(atoms: readonly Atom[]): readonly Atom[] {
  let i = 0;
  while (i < atoms.length && !isRun(atoms[i]!)) i++;
  if (i === atoms.length) return atoms;
  const out = atoms.slice(0, i);
  for (; i < atoms.length; i++) {
    const a = atoms[i]!;
    if (!isRun(a)) {
      out.push(a);
      continue;
    }
    const t = a.text;
    for (let k = 0; k < t.length;) {
      const n = isHigh(t.charCodeAt(k)) && k + 1 < t.length ? 2 : 1;
      const ch = n === 1 ? t[k]! : t.slice(k, k + 2);
      const from = a.src.from + k;
      out.push({ k: 'char', kind: 'char', text: ch, marks: a.marks, src: { from, to: from + n }, units: n, key: ch });
      k += n;
    }
  }
  return out;
}
