/**
 * Highlight helpers for quick open and the link picker (design-specs/QuickOpen.md §2.3 "HighlightedText"). Indices
 * are UTF-16 code unit offsets into the displayed text; ranges are half-open `[from, to)`.
 */

export interface HighlightRange {
  readonly from: number;
  readonly to: number;
}

export interface HighlightSegment {
  readonly text: string;
  /** `true` for matched characters (rendered bold `#0A0A0A`, 700). */
  readonly match: boolean;
}

/**
 * Converts matched character indices into sorted, merged, half-open ranges. Indices outside `[0, length)` are
 * dropped; a highlighted surrogate half is widened to the whole code point so the UI never splits an emoji.
 */
export function highlightRanges(indices: readonly number[], text?: string): HighlightRange[] {
  const len = text?.length ?? Number.POSITIVE_INFINITY;
  const sorted = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < len).sort((a, b) => a - b);
  const out: { from: number; to: number }[] = [];
  for (const i of sorted) {
    let from = i;
    let to = i + 1;
    if (text !== undefined) {
      const c = text.charCodeAt(i);
      if (c >= 0xdc00 && c <= 0xdfff && i > 0 && isHigh(text.charCodeAt(i - 1))) from = i - 1;
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && isLow(text.charCodeAt(i + 1))) to = i + 2;
    }
    const last = out[out.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}

/** Splits `text` into plain and matched segments for rendering (`<span style="font-weight:700">`). */
export function highlightSegments(text: string, indices: readonly number[]): HighlightSegment[] {
  const out: HighlightSegment[] = [];
  let at = 0;
  for (const r of highlightRanges(indices, text)) {
    if (r.from > at) out.push({ text: text.slice(at, r.from), match: false });
    out.push({ text: text.slice(r.from, r.to), match: true });
    at = r.to;
  }
  if (at < text.length || out.length === 0) out.push({ text: text.slice(at), match: false });
  return out;
}

function isHigh(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

function isLow(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}
