import type { TextEdit } from '@gitedit/text';
import { quoteHolds } from './anchor';
import type { Problem } from './types';

/**
 * Fix planning (FR-CHECK-08, FR-CHECK-09). A fix is applied only when every character it touches is unchanged and
 * the problem still holds: the problem's quote must hold at its current range (the exact text and the characters
 * next to it up to the nearest whitespace, `quoteHolds`), and edits that reach into the context before or after the
 * range must find the quote's prefix / suffix there. Problems are expected to be current (re-anchored with
 * `reanchor`, which moves their fix edits along).
 */

type FixableProblem = Pick<Problem, 'id' | 'from' | 'to' | 'quote' | 'fixes'>;

/** The edits of `problem.fixes[fixIndex]` if they still apply cleanly to `text`, else `null` (stale). Sorted. */
export function planFix(text: string, problem: FixableProblem, fixIndex: number): readonly TextEdit[] | null {
  const fix = problem.fixes[fixIndex];
  if (!fix || fix.edits.length === 0) return null;
  const { from, to, quote } = problem;
  if (!quoteHolds(text, from, to, quote)) return null;
  const edits = [...fix.edits].sort((a, b) => a.from - b.from || a.to - b.to);
  let prevTo = -1;
  for (const e of edits) {
    if (e.from < 0 || e.to < e.from || e.to > text.length) return null;
    if (e.from < prevTo) return null;
    prevTo = e.to;
  }
  const lo = edits[0]!.from;
  const hi = Math.max(...edits.map((e) => e.to));
  if (lo < from) {
    const need = from - lo;
    if (need > quote.prefix.length || text.slice(lo, from) !== quote.prefix.slice(quote.prefix.length - need)) return null;
  }
  if (hi > to) {
    const need = hi - to;
    if (need > quote.suffix.length || text.slice(to, hi) !== quote.suffix.slice(0, need)) return null;
  }
  return edits;
}

/** `true` when edit `e` overlaps or is ambiguous next to an accepted edit (same insertion point). */
function conflicts(accepted: readonly TextEdit[], e: TextEdit): boolean {
  for (const a of accepted) {
    if (e.from < a.to && a.from < e.to) return true; // proper overlap
    const eEmpty = e.from === e.to;
    const aEmpty = a.from === a.to;
    if (eEmpty && aEmpty && e.from === a.from) return true; // two insertions at one point: order is ambiguous
    if (eEmpty && e.from > a.from && e.from < a.to) return true; // insertion inside a replaced range
    if (aEmpty && a.from > e.from && a.from < e.to) return true;
  }
  return false;
}

/**
 * The autofix of every given problem that has one (FR-CHECK-09 "Autofix {count}"), verified against `text`.
 * Problems are taken in document order (from, then id); a fix whose quote is stale, or whose edits overlap an
 * earlier accepted fix, is skipped. Problems without an autofix are ignored (neither fixed nor skipped).
 * Returns one normalized, non-overlapping batch for `applyEdits(text, edits)`.
 */
export function planAutofix(
  text: string,
  problems: readonly Problem[],
): { readonly edits: readonly TextEdit[]; readonly fixed: readonly string[]; readonly skipped: readonly string[] } {
  const ordered = [...problems].sort((a, b) => a.from - b.from || a.to - b.to || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const accepted: TextEdit[] = [];
  const fixed: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const p of ordered) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const index = p.fixes.findIndex((f) => f.autofix);
    if (index < 0) continue;
    const edits = planFix(text, p, index);
    if (!edits || edits.some((e) => conflicts(accepted, e))) {
      skipped.push(p.id);
      continue;
    }
    accepted.push(...edits);
    fixed.push(p.id);
  }
  accepted.sort((a, b) => a.from - b.from || a.to - b.to);
  return { edits: accepted.filter((e) => !(e.from === e.to && e.insert === '')), fixed, skipped };
}
