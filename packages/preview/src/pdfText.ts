/**
 * The text of PDF pages for search (FR-ASSET-12, F37): pdf.js reports a page's text as runs (`TextItem`: a string
 * and whether a line ends after it); the text layer draws one element per run, so a match in the joined text maps
 * back to run offsets ({@link runAt}). DOM-free: the File screen's PDF view (`./dom`) feeds it pdf.js's runs.
 */

/** One run of a page's text as pdf.js reports it. */
export interface PdfTextRun {
  readonly str: string;
  /** A line ends after this run. */
  readonly hasEOL: boolean;
}

/** A page's text: the runs joined in their order, a line break after each run that ends a line. */
export interface PdfPageText {
  readonly text: string;
  /** Where each run starts in {@link text}, one entry per run (non-decreasing). */
  readonly starts: readonly number[];
  /** The length of each run. */
  readonly lengths: readonly number[];
}

/** A match: `[from, to)` in the {@link PdfPageText.text} of page `page` (0-based). */
export interface PdfTextMatch {
  readonly page: number;
  readonly from: number;
  readonly to: number;
}

/** Joins a page's runs into its searchable text. */
export function pdfPageText(runs: readonly PdfTextRun[]): PdfPageText {
  let text = '';
  const starts: number[] = [];
  const lengths: number[] = [];
  for (const r of runs) {
    starts.push(text.length);
    lengths.push(r.str.length);
    text += r.str;
    if (r.hasEOL) text += '\n';
  }
  return { text, starts, lengths };
}

/** The run that holds an offset: `side: 'start'` the character at `offset`, `'end'` the one before it. */
export function runAt(page: PdfPageText, offset: number, side: 'start' | 'end'): { readonly run: number; readonly offset: number } | null {
  // The last run that starts at or before the offset (`'end'`: before it), then check that it reaches it.
  let lo = 0;
  let hi = page.starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = page.starts[mid]!;
    if (side === 'start' ? s <= offset : s < offset) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const start = page.starts[found]!;
  const len = page.lengths[found]!;
  const inside = side === 'start' ? offset < start + len : offset <= start + len;
  return inside ? { run: found, offset: offset - start } : null;
}

/** Characters search ignores: the soft hyphen and zero-width characters PDFs carry between letters. */
const IGNORED = /[­​-‍⁠﻿]/;
const SPACE = /\s/;

interface Folded {
  readonly text: string;
  /** For each code unit of `text`: where its character starts and ends in the original text. */
  readonly from: Int32Array;
  readonly to: Int32Array;
}

/**
 * The text search compares: lower case (locale-independent), every run of whitespace one space, ignored characters
 * dropped; with a map back to the original offsets.
 */
function fold(source: string): Folded {
  let text = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const ch of source) {
    const at = i;
    i += ch.length;
    if (IGNORED.test(ch)) continue;
    if (SPACE.test(ch)) {
      if (text.endsWith(' ')) to[to.length - 1] = i;
      else {
        text += ' ';
        from.push(at);
        to.push(i);
      }
      continue;
    }
    // Greek final sigma folds like the other sigma (upper case "ΟΔΟΣ" lowers to "οδοσ").
    const lower = ch === 'ς' ? 'σ' : ch.toLowerCase();
    text += lower;
    for (let k = 0; k < lower.length; k++) {
      from.push(at);
      to.push(i);
    }
  }
  return { text, from: Int32Array.from(from), to: Int32Array.from(to) };
}

/** The query as search compares it (see {@link findInText}); `''` finds nothing. */
export function foldQuery(query: string): string {
  return fold(query).text.trim();
}

/**
 * Every match of `query` in `text`, in order and not overlapping: upper and lower case alike, any run of whitespace
 * (a line break too) matches any other, soft hyphens and zero-width characters are skipped. Offsets are into `text`.
 * At most `limit` matches.
 */
export function findInText(text: string, query: string, limit = Number.POSITIVE_INFINITY): { from: number; to: number }[] {
  return findFolded(fold(text), query, limit);
}

/** The folded text of each page, made on its first search and kept with the page. */
const foldedPages = new WeakMap<PdfPageText, Folded>();

/** {@link findInText} in a page's text; the page's folded text is kept, so the next query only searches. */
export function findInPage(page: PdfPageText, query: string, limit = Number.POSITIVE_INFINITY): { from: number; to: number }[] {
  let f = foldedPages.get(page);
  if (!f) foldedPages.set(page, (f = fold(page.text)));
  return findFolded(f, query, limit);
}

function findFolded(f: Folded, query: string, limit: number): { from: number; to: number }[] {
  const q = foldQuery(query);
  if (q === '' || limit <= 0) return [];
  const out: { from: number; to: number }[] = [];
  let at = f.text.indexOf(q);
  while (at >= 0 && out.length < limit) {
    out.push({ from: f.from[at]!, to: f.to[at + q.length - 1]! });
    at = f.text.indexOf(q, at + q.length);
  }
  return out;
}
