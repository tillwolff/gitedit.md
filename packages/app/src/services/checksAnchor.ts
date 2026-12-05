import { reanchor, type Fix, type Problem } from '@gitedit/checks';
import { mapRange, type TextEdit } from '@gitedit/text';

/**
 * Re-anchoring of a listed problem through one change of its page (FR-CHECK-03), shared by the real and the mock
 * ChecksService: `reanchor` of `@gitedit/checks`, and when that loses the quote because the problem's place fell into
 * a replaced range, one more look near where only the edits before it would have put it. A change known only as two
 * texts is a diff (`diffTextEdits`), whose replaced ranges can be larger than what really changed (texts that differ in
 * very many lines); the quote may still be there, just moved by those edits, and searching from the end of the
 * replaced range (where `mapRange` puts it) may not reach it. Returns `null` when the quote is gone.
 */
export function reanchorThrough<P extends Problem>(p: P, batch: readonly TextEdit[], text: string): P | null {
  const found = reanchor(p, batch, text);
  if (found || batch.length === 0) return found;
  let delta = 0;
  for (const e of batch) {
    if (e.to > p.from) break;
    delta += e.insert.length - (e.to - e.from);
  }
  const hint = p.from + delta;
  // Not in a replaced range: the mapped place was the same, and so was the search.
  if (hint === mapRange(batch, { from: p.from, to: p.to }).from) return null;
  const probe: P = { ...p, from: hint, to: hint + (p.to - p.from), fixes: shiftFixes(p.fixes, delta) };
  const moved = reanchor(probe, [], text);
  if (!moved) return null;
  // Related ranges on the page follow the change itself.
  const related = p.related?.map((r) => (r.page === p.page ? { ...r, ...mapRange(batch, { from: r.from, to: r.to }) } : r));
  return related ? { ...moved, related } : moved;
}

function shiftFixes(fixes: readonly Fix[], delta: number): readonly Fix[] {
  return delta === 0 ? fixes : fixes.map((f) => ({ ...f, edits: f.edits.map((e) => ({ from: e.from + delta, to: e.to + delta, insert: e.insert })) }));
}
