import { mapRange, normalizeEdits, type TextEdit } from '@gitedit/text';
import type { Fix, RelatedLocation, TextQuote } from './types';

/**
 * Problem anchoring (FR-CHECK-03): a problem is an offset range plus a text quote (prefix, exact, suffix). After
 * edits, the range is mapped through the edits; if the quote no longer holds there (see {@link quoteHolds}), it is
 * searched for nearby; if it cannot be found the problem is outdated (`null`).
 */

/** Context kept on each side of a quote (UTF-16 units). */
export const QUOTE_CONTEXT = 32;
/** How far `reanchor` searches for a moved quote (UTF-16 units on each side). */
export const REANCHOR_WINDOW = 2000;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The quote of `[from, to)`: the exact text plus at most 32 units of context, never cutting a surrogate pair. */
export function quoteAt(text: string, from: number, to: number): TextQuote {
  const f = Math.max(0, Math.min(from, text.length));
  const t = Math.max(f, Math.min(to, text.length));
  let pStart = Math.max(0, f - QUOTE_CONTEXT);
  if (pStart > 0 && pStart < f && isLow(text.charCodeAt(pStart))) pStart++;
  let sEnd = Math.min(text.length, t + QUOTE_CONTEXT);
  if (sEnd < text.length && sEnd > t && isHigh(text.charCodeAt(sEnd - 1))) sEnd--;
  return { prefix: text.slice(pStart, f), exact: text.slice(f, t), suffix: text.slice(t, sEnd) };
}

const SPACE = /\s/;

/**
 * Whether `quote` still describes `[from, to)` of `text`: the exact text is there, and so is the quote's context up to
 * and including the nearest whitespace on each side (the rest of the whitespace-delimited chunk the problem sits in,
 * within the stored context); when the chunk ends a line, the context runs on to the first character of the next
 * line that is not whitespace (whether the next line is blank decides whether trailing spaces are a line break). That
 * context decides whether a word is still a whole word, a URL still ends where it did, or whitespace still trails a
 * line: text typed right next to a problem (`the the` -> `the theme`, `https://example.com` ->
 * `https://example.com/guide`, a trailing space followed by a new sentence) makes the problem stale, edits further
 * away do not. Context that reached the start (end) of the page must still do so.
 */
export function quoteHolds(text: string, from: number, to: number, quote: TextQuote): boolean {
  if (from < 0 || to < from || to > text.length || to - from !== quote.exact.length || text.slice(from, to) !== quote.exact) return false;
  const { prefix, suffix } = quote;
  let p = prefix.length;
  while (p > 0 && !SPACE.test(prefix[p - 1]!)) p--;
  const before = p > 0 ? prefix.slice(p - 1) : prefix;
  if (from < before.length || text.slice(from - before.length, from) !== before) return false;
  // Less context than `quoteAt` keeps (one unit less when it avoided cutting a surrogate pair): the page started there.
  if (before.length === prefix.length && prefix.length < QUOTE_CONTEXT - 1 && from !== before.length) return false;
  let s = 0;
  while (s < suffix.length && !SPACE.test(suffix[s]!)) s++;
  if (suffix[s] === '\n') {
    s++;
    while (s < suffix.length && SPACE.test(suffix[s]!)) s++;
  }
  const after = suffix.slice(0, s + 1);
  if (text.slice(to, to + after.length) !== after) return false;
  if (after.length === suffix.length && suffix.length < QUOTE_CONTEXT - 1 && to + after.length !== text.length) return false;
  return true;
}

/** Number of matching characters at the end of `a` and `b`. */
function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a.charCodeAt(a.length - 1 - n) === b.charCodeAt(b.length - 1 - n)) n++;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a.charCodeAt(n) === b.charCodeAt(n)) n++;
  return n;
}

/** All indexes of `needle` in `hay[lo, hi)`. */
function occurrences(hay: string, needle: string, lo: number, hi: number): number[] {
  const out: number[] = [];
  if (needle === '') return out;
  for (let i = hay.indexOf(needle, lo); i >= 0 && i + needle.length <= hi; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Where the quote's exact text starts in `text` near `hint`, or `-1`. Only places where the quote holds
 * ({@link quoteHolds}) count. Order: the whole quote (prefix + exact + suffix, nearest to the hint), then the exact
 * text with the most matching context (unique best), then the exact text alone if it occurs once in the window.
 */
function findQuote(text: string, quote: TextQuote, hint: number): number {
  const lo = Math.max(0, hint - REANCHOR_WINDOW);
  const hi = Math.min(text.length, hint + quote.exact.length + REANCHOR_WINDOW);
  const len = quote.exact.length;
  const whole = quote.prefix + quote.exact + quote.suffix;
  const full = occurrences(text, whole, Math.max(0, lo - quote.prefix.length), Math.min(text.length, hi + quote.suffix.length))
    .map((at) => at + quote.prefix.length)
    .filter((at) => quoteHolds(text, at, at + len, quote));
  if (full.length > 0) {
    let best = full[0]!;
    for (const start of full) if (Math.abs(start - hint) < Math.abs(best - hint)) best = start;
    return best;
  }
  const exact = occurrences(text, quote.exact, lo, hi).filter((at) => quoteHolds(text, at, at + len, quote));
  if (exact.length === 0) return -1;
  if (exact.length === 1) return exact[0]!;
  // Several candidates: the one whose surroundings still match the quote context best, if it is unique.
  let bestScore = -1;
  let best = -1;
  let tie = false;
  for (const at of exact) {
    const score =
      commonSuffix(text.slice(Math.max(0, at - quote.prefix.length), at), quote.prefix) +
      commonPrefix(text.slice(at + quote.exact.length, at + quote.exact.length + quote.suffix.length), quote.suffix);
    if (score > bestScore) {
      bestScore = score;
      best = at;
      tie = false;
    } else if (score === bestScore) tie = true;
  }
  return tie || bestScore <= 0 ? -1 : best;
}

interface Anchored {
  from: number;
  to: number;
  quote: TextQuote;
}

/**
 * Maps a problem through `edits` (a batch relative to the text the problem was found in, as from `@gitedit/text`)
 * into `nextText`. If the quote no longer holds at the mapped range ({@link quoteHolds}: the exact text and the
 * characters next to it up to the nearest whitespace), the quote is searched within ±2,000 units: the whole quote
 * first (nearest), then the exact text with the best-matching context, then the exact text alone if it is unique
 * there, always only where the quote holds. Returns `null` when the anchor is lost (the problem is outdated): typing
 * right next to a problem makes it outdated, undoing that typing brings it back.
 *
 * A problem's fix edits (`fixes`) and related ranges on the same page move with it, so a re-anchored problem can be
 * passed to `planFix` / `planAutofix` directly. Page-level problems (`0, 0`) always survive.
 */
export function reanchor<P extends Anchored>(p: P, edits: readonly TextEdit[], nextText: string): P | null {
  let batch: TextEdit[];
  try {
    batch = normalizeEdits(edits);
  } catch {
    batch = [];
  }
  if (p.from === 0 && p.to === 0 && p.quote.exact === '') return p;
  const mapped = batch.length > 0 ? mapRange(batch, { from: p.from, to: p.to }) : { from: p.from, to: p.to };
  let from: number;
  if (quoteHolds(nextText, mapped.from, mapped.to, p.quote)) from = mapped.from;
  else {
    from = findQuote(nextText, p.quote, mapped.from);
    if (from < 0) return null;
  }
  const to = from + p.quote.exact.length;
  if (from === p.from && to === p.to && batch.length === 0) return p;
  const delta = from - p.from;
  const out = { ...p, from, to } as P & { fixes?: readonly Fix[]; related?: readonly RelatedLocation[]; page?: string };
  const fixes: readonly Fix[] | undefined = out.fixes;
  if (fixes && delta !== 0) {
    out.fixes = fixes.map((f: Fix) => ({
      ...f,
      edits: f.edits.map((e: TextEdit) => ({ from: e.from + delta, to: e.to + delta, insert: e.insert })),
    }));
  }
  const related: readonly RelatedLocation[] | undefined = out.related;
  if (related && batch.length > 0) {
    out.related = related.map((r: RelatedLocation) => (r.page === out.page ? { ...r, ...mapRange(batch, { from: r.from, to: r.to }) } : r));
  }
  return out;
}
