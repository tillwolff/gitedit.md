import { quoteHolds, reanchor, type Fix, type Problem } from '@gitedit/checks';
import { mapRange, touchesRange, type TextEdit } from '@gitedit/text';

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

/** Fix edits moved by `delta` (they keep their place relative to the problem's range). */
export function shiftFixes(fixes: readonly Fix[], delta: number): readonly Fix[] {
  return delta === 0 ? fixes : fixes.map((f) => ({ ...f, edits: f.edits.map((e) => ({ from: e.from + delta, to: e.to + delta, insert: e.insert })) }));
}

/**
 * A fixed problem a ChecksService keeps after its fix (FR-CHECK-03), at its place in the text the page's problems
 * are anchored to, so that an undo of the fix brings it back. `lost`: its quote was gone after some change (the fix).
 */
export interface KeptFix<P extends Problem> {
  cur: P;
  lost: boolean;
}

/** Fixed problems kept per page (the oldest are dropped first). */
export const MAX_KEPT_FIXES = 50;

/**
 * Moves kept fixed problems through changes of their page (`steps`: each a batch from the previous text and the text
 * after it). A change that does not touch a kept problem's range (a lost one's: as far around it as its exact text is
 * long) only maps it. One that does (the fix, its undo, typing there) looks for its exact text over the place the change put it, where its quote holds (`quoteHolds`: the word
 * boundaries; other fixes nearby may have changed the wider context); without it the problem is lost. Returns those
 * that were lost and are there again after the last step (the fix was undone, or the same text typed again at that
 * place): they leave `kept`, and the caller lists them again unless a problem of their rule is at their range already.
 * The others stay kept. The same text elsewhere, even next to it, is not the fixed problem; and only changes that
 * touch a kept problem cost more than mapping it.
 */
export function moveKeptFixes<P extends Problem>(kept: KeptFix<P>[], steps: readonly { readonly batch: readonly TextEdit[]; readonly text: string }[]): P[] {
  const back: P[] = [];
  let w = 0;
  for (const k of kept) {
    let lostOnce = k.lost;
    let here = !k.lost;
    for (const s of steps) {
      // A lost one may come back around its (collapsed) range: any occurrence that would cover it.
      const reach = here ? 0 : k.cur.quote.exact.length;
      const touched = touchesRange(s.batch, k.cur.from - reach, k.cur.to + reach);
      const mapped = mapLost(k.cur, s.batch);
      if (!touched) {
        k.cur = mapped;
        continue;
      }
      const at = keptQuoteAt(s.text, k.cur.quote, mapped);
      if (at >= 0) {
        k.cur = moveTo(mapped, at);
        here = true;
      } else {
        k.cur = mapped;
        here = false;
        lostOnce = true;
      }
    }
    k.lost = !here;
    if (here && lostOnce) back.push(k.cur);
    else kept[w++] = k;
  }
  kept.length = w;
  return back;
}

/**
 * Where a kept problem's exact text starts in `text` (see {@link moveKeptFixes}): an occurrence that covers the range
 * the changes put the problem at (a fix collapses it to a point inside or next to the text it wrote) and where its
 * quote holds; else -1. Looks only around that range.
 */
function keptQuoteAt(text: string, quote: Problem['quote'], range: { readonly from: number; readonly to: number }): number {
  const len = quote.exact.length;
  if (len === 0 || range.to - range.from > len) return -1;
  const lo = Math.max(0, range.to - len);
  const hi = Math.min(text.length, range.from + len);
  const around = text.slice(lo, hi);
  for (let i = around.indexOf(quote.exact); i >= 0; i = around.indexOf(quote.exact, i + 1)) {
    const at = lo + i;
    if (at <= range.from && at + len >= range.to && quoteHolds(text, at, at + len, quote)) return at;
  }
  return -1;
}

/** `p` (its range only mapped) at `at`: its fix edits move along (related ranges follow the changes themselves). */
function moveTo<P extends Problem>(p: P, at: number): P {
  const to = at + p.quote.exact.length;
  if (p.from === at && p.to === to) return p;
  return { ...p, from: at, to, fixes: shiftFixes(p.fixes, at - p.from) };
}

/** A problem whose quote is gone, mapped through `batch` (fix edits keep their place relative to the range). */
export function mapLost<P extends Problem>(p: P, batch: readonly TextEdit[]): P {
  if (batch.length === 0) return p;
  const r = mapRange(batch, { from: p.from, to: p.to });
  const related = p.related?.map((x) => (x.page === p.page ? { ...x, ...mapRange(batch, { from: x.from, to: x.to }) } : x));
  return { ...p, from: r.from, to: r.to, fixes: shiftFixes(p.fixes, r.from - p.from), ...(related ? { related } : {}) };
}
