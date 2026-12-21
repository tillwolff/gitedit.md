import { findInPage, type PdfPageText } from '@gitedit/preview';

/**
 * Find in page for Read mode (FR-EDIT-17): the text of the rendered page as a browser's find sees it, searched
 * with the same rules as find in PDFs (`findInText`: upper and lower case alike, any run of whitespace matches any
 * other), and each match turned back into a DOM `Range` for the CSS Custom Highlight API. Nothing in the committed DOM
 * changes, so keyed block commits and Trusted Types are untouched.
 *
 * What is searched: the visible text under the root. Left out: formulas and diagrams (SVG, MathML, KaTeX and MathJax
 * markup, whose text is glyphs or a screen-reader copy), the app's own words around blocks (buttons such as copy code,
 * a code block's language, a diagram's caption; like `readReveal.ts` and the export leave them out), screen-reader only
 * text and anything hidden. A match never runs from one block (paragraph, list item, table cell, heading, property
 * pill) into the next: blocks are joined by a character a query cannot hold.
 */

/** More matches than this are not counted on (the count says "1000+"). */
export const READ_MATCH_LIMIT = 1000;

/** Highlight names (`::highlight(...)` in read.css). */
export const FIND_HIGHLIGHT_MATCH = 'ge-read-find-match';
export const FIND_HIGHLIGHT_CURRENT = 'ge-read-find-current';

/** Between blocks: never in a query (search folds whitespace, not this). */
const BLOCK_BREAK = '\u0000';

/** Subtrees whose text is not searched. */
const SKIP = [
  'svg, math, .katex, .ge-mathjax',
  'button, .ge-anchor, .ge-code__header, .ge-mermaid__toolbar, .ge-mermaid__caption',
  'script, style, template, textarea, [hidden], [aria-hidden="true"], .sr-only, .ge-visually-hidden',
].join(', ');

/** Inline elements that still read as words of their own (a property pill's name and value). */
const SEPARATE = '.ge-property-pill, .ge-property-pill__key, .ge-property-pill__key + span';

/** Elements that flow inside a block: text across them joins up ("**bold** word" is one run). */
const INLINE = new Set([
  'A',
  'ABBR',
  'B',
  'BDI',
  'BDO',
  'CITE',
  'CODE',
  'DATA',
  'DEL',
  'DFN',
  'EM',
  'I',
  'INS',
  'KBD',
  'LABEL',
  'MARK',
  'Q',
  'S',
  'SAMP',
  'SMALL',
  'SPAN',
  'STRONG',
  'SUB',
  'SUP',
  'TIME',
  'U',
  'VAR',
]);

interface Segment {
  readonly node: Text;
  /** Offset of the node's first code unit in {@link PageText.text}. */
  readonly start: number;
}

/**
 * The searchable text under a root and where each piece came from. It is a {@link PdfPageText} (one run per text
 * node), so search folds it once and keeps that with it (`findInPage`) while the page stays the same.
 */
export interface PageText extends PdfPageText {
  readonly segments: readonly Segment[];
}

/** The block a text node flows in: its nearest ancestor that is not an inline element. */
function blockOf(node: Text, root: Element): Element {
  let el = node.parentElement;
  while (el && el !== root && INLINE.has(el.tagName) && !el.matches(SEPARATE)) el = el.parentElement;
  return el ?? root;
}

/** Whether CSS shows the element (`checkVisibility` where there is one; happy-dom has none: shown). */
function shown(el: Element, cache: Map<Element, boolean>): boolean {
  let v = cache.get(el);
  if (v === undefined) {
    const check = (el as Element & { checkVisibility?: () => boolean }).checkVisibility;
    v = typeof check === 'function' ? check.call(el) : true;
    cache.set(el, v);
  }
  return v;
}

/** Collects the searchable text under `root` (see the module comment for what is left out). */
export function collectText(root: Element): PageText {
  const doc = root.ownerDocument;
  const segments: Segment[] = [];
  let text = '';
  let block: Element | null = null;
  const visible = new Map<Element, boolean>();
  const walker = doc.createTreeWalker(root, 0x1 /* NodeFilter.SHOW_ELEMENT */ | 0x4 /* SHOW_TEXT */, {
    // 2: FILTER_REJECT (the subtree is not entered), 1: FILTER_ACCEPT.
    acceptNode: (n) => (n.nodeType === 1 && (n as Element).matches(SKIP) ? 2 : 1),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 1) {
      // A line break inside a paragraph reads as a space.
      if ((n as Element).tagName === 'BR') text += ' ';
      continue;
    }
    const node = n as Text;
    const parent = node.parentElement;
    if (!parent || node.data === '' || !shown(parent, visible)) continue;
    // Text right inside a closed <details> (not in its summary) is not shown, though its parent is.
    if (parent.tagName === 'DETAILS' && !(parent as HTMLDetailsElement).open) continue;
    const b = blockOf(node, root);
    if (block !== null && b !== block) text += BLOCK_BREAK;
    block = b;
    segments.push({ node, start: text.length });
    text += node.data;
  }
  return { text, segments, starts: segments.map((s) => s.start), lengths: segments.map((s) => s.node.data.length) };
}

/** A match: UTF-16 offsets into {@link PageText.text}. */
export interface TextMatch {
  readonly from: number;
  readonly to: number;
}

/** Every match of `query` (at most `limit`), with the rules of find in PDFs. */
export function findMatches(page: PageText, query: string, limit = READ_MATCH_LIMIT): TextMatch[] {
  return findInPage(page, query, limit);
}

/** The index of the last segment that starts at or before `offset`, or -1. */
function segmentAt(segs: readonly Segment[], offset: number): number {
  let lo = 0;
  let hi = segs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid]!.start <= offset) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * Where an offset of the page text is in the DOM: `start` side for a match's start (an offset between two nodes, on a
 * block break or a line break, is the start of the next), `end` side for its end (the end of the previous). `null`
 * when no node is there.
 */
function pointAt(page: PageText, offset: number, side: 'start' | 'end'): { node: Text; offset: number } | null {
  const segs = page.segments;
  if (side === 'start') {
    const i = segmentAt(segs, offset);
    const seg = segs[i];
    if (seg && offset < seg.start + seg.node.data.length) return { node: seg.node, offset: offset - seg.start };
    const next = segs[i + 1];
    return next ? { node: next.node, offset: 0 } : null;
  }
  const seg = segs[segmentAt(segs, offset - 1)];
  return seg ? { node: seg.node, offset: Math.min(seg.node.data.length, offset - seg.start) } : null;
}

/** The DOM range of a match, or `null` when its text is gone. */
export function matchRange(page: PageText, m: TextMatch): Range | null {
  const a = pointAt(page, m.from, 'start');
  const b = pointAt(page, m.to, 'end');
  if (!a || !b || !a.node.isConnected || !b.node.isConnected) return null;
  const range = a.node.ownerDocument.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
  } catch {
    return null;
  }
  return range.collapsed ? null : range;
}

/**
 * Scrolls `scroller` (and any sideways scrolling box in between, a wide code block or table) so the range is in view;
 * vertically centred when it was out of view, left alone when it is already shown (as a browser's find does).
 */
export function scrollRangeIntoView(range: Range, scroller: HTMLElement | null): void {
  const rect = range.getBoundingClientRect();
  // Sideways first: the box that clips the match horizontally.
  for (let el = range.startContainer.parentElement; el && el !== scroller; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    const box = el.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) el.scrollLeft += rect.left - box.left - box.width / 2 + rect.width / 2;
  }
  if (!scroller) return;
  const view = scroller.getBoundingClientRect();
  const margin = Math.min(48, view.height / 4);
  if (rect.top >= view.top + margin && rect.bottom <= view.bottom - margin) return;
  scroller.scrollTop += rect.top - view.top - view.height / 2 + rect.height / 2;
}

interface HighlightRegistry {
  get(name: string): unknown;
  set(name: string, highlight: unknown): unknown;
  delete(name: string): boolean;
}

/**
 * The CSS Custom Highlight API's registry (Chromium/Electron), or `null` where it is missing (happy-dom): then nothing
 * is highlighted. Shared by Read's find bar, its reveal outlines and the PDF viewer.
 */
export function highlightRegistry(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights && typeof (globalThis as { Highlight?: unknown }).Highlight === 'function' ? css.highlights : null;
}

/** Highlights the matches (the current one stronger); returns a function that removes them. */
export function highlightMatches(ranges: readonly (Range | null)[], current: number): () => void {
  const registry = highlightRegistry();
  if (!registry) return () => {};
  const HighlightCtor = (globalThis as unknown as { Highlight: new (...r: Range[]) => { add(r: Range): void } }).Highlight;
  const all = new HighlightCtor();
  const now = new HighlightCtor();
  for (const [i, r] of ranges.entries()) if (r) (i === current ? now : all).add(r);
  registry.set(FIND_HIGHLIGHT_MATCH, all);
  registry.set(FIND_HIGHLIGHT_CURRENT, now);
  return () => {
    registry.delete(FIND_HIGHLIGHT_MATCH);
    registry.delete(FIND_HIGHLIGHT_CURRENT);
  };
}
