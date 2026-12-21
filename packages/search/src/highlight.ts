import { isHighSurrogate, isLowSurrogate } from '@gitedit/text';

/**
 * Highlight helpers for quick open and the link picker. Indices
 * are UTF-16 code unit offsets into the displayed text; ranges are half-open `[from, to)`.
 */

export interface HighlightRange {
  readonly from: number;
  readonly to: number;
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
      if (isLowSurrogate(c) && i > 0 && isHighSurrogate(text.charCodeAt(i - 1))) from = i - 1;
      if (isHighSurrogate(c) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) to = i + 2;
    }
    const last = out[out.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}
