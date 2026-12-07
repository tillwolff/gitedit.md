import { QUOTE_CONTEXT, quoteHolds, reanchor, type Fix, type Problem } from '@gitedit/checks';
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

/**
 * A fixed problem a ChecksService keeps after its fix (B8, FR-CHECK-03), at its place in the text the page's problems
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
 * after it). A kept problem is there where its whole quote is (context, exact text and context, nearest to where the
 * changes put it), or where its exact text is right at that place with its word boundaries (`quoteHolds`; other fixes
 * nearby may have changed the wider context): a fix changes that text, an undo of it brings it back. Returns those
 * whose quote was gone and is back after the last step (the fix was undone, or the same text typed again at that
 * place): they leave `kept`, and the caller lists them again unless a problem of their rule is at their range
 * already. The others stay kept, lost ones only mapped. (No wider search for the exact text alone, as `reanchor`
 * does: the same word elsewhere is not the fixed problem.)
 */
export function moveKeptFixes<P extends Problem>(kept: KeptFix<P>[], steps: readonly { readonly batch: readonly TextEdit[]; readonly text: string }[]): P[] {
  const back: P[] = [];
  let w = 0;
  for (const k of kept) {
    let found = false;
    for (const s of steps) {
      const mapped = mapLost(k.cur, s.batch);
      const at = findKeptQuote(s.text, k.cur.quote, mapped.from);
      if (at >= 0) {
        k.cur = moveTo(mapped, at);
        found = true;
      } else {
        k.cur = mapped;
        k.lost = true;
        found = false;
      }
    }
    if (found && k.lost && steps.length > 0) back.push(k.cur);
    else kept[w++] = k;
  }
  kept.length = w;
  return back;
}

/** How far from where the changes put it a kept problem's whole quote is looked for (UTF-16 units on each side). */
const KEPT_WINDOW = 2000;

/**
 * Where a kept problem's exact text starts in `text` (see {@link moveKeptFixes}): the whole quote nearest to `hint`,
 * else the exact text where its quote holds, starting within the exact text's length plus the quote context of `hint`
 * (nearest); else -1.
 */
function findKeptQuote(text: string, quote: Problem['quote'], hint: number): number {
  const len = quote.exact.length;
  if (len === 0) return -1;
  const whole = quote.prefix + quote.exact + quote.suffix;
  let best = -1;
  const nearer = (at: number) => best < 0 || Math.abs(at - hint) < Math.abs(best - hint);
  const lo = Math.max(0, hint - quote.prefix.length - KEPT_WINDOW);
  for (let i = text.indexOf(whole, lo); i >= 0 && i <= hint + KEPT_WINDOW; i = text.indexOf(whole, i + 1)) {
    const at = i + quote.prefix.length;
    if (nearer(at)) best = at;
  }
  if (best >= 0) return best;
  const near = len + QUOTE_CONTEXT;
  for (let at = text.indexOf(quote.exact, Math.max(0, hint - near)); at >= 0 && at <= hint + near; at = text.indexOf(quote.exact, at + 1))
    if (nearer(at) && quoteHolds(text, at, at + len, quote)) best = at;
  return best;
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
