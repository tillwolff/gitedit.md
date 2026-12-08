/**
 * A selection in Read mode as a range of the page's Markdown (FR-AI-21, FR-AI-44), so the chat, "Add to chat" and the
 * AI tools' app context treat Read like Edit and Source. Rendered elements carry the source offsets of their blocks
 * (`data-src-from` / `data-src-to`, in the text the page was rendered from); the range starts and ends in the innermost
 * such elements around the selection's ends, then narrows to the selected words where the Markdown has them as they
 * are shown (formatting in between keeps the whole block). Words that occur more than once in a block are placed by
 * where the selection is: the same-numbered occurrence in the Markdown as in the shown text. Formulas carry their own
 * offsets and show other text than their TeX: a selection that starts or ends in one takes the whole formula.
 */

/** A rendered element with the source offsets of what it shows. */
interface SourceElement {
  readonly el: Element;
  readonly from: number;
  readonly to: number;
}

/** The innermost element with source offsets around `node`, with its offsets. */
function sourceElement(node: Node | null): SourceElement | null {
  let el: Element | null = node instanceof Element ? node : (node?.parentElement ?? null);
  for (el = el?.closest('[data-src-from][data-src-to]') ?? null; el; el = el.parentElement?.closest('[data-src-from][data-src-to]') ?? null) {
    const from = Number((el as HTMLElement).dataset['srcFrom']);
    const to = Number((el as HTMLElement).dataset['srcTo']);
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) return { el, from, to };
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every match of `needle` (whitespace runs match any whitespace) in `hay`, overlapping ones too, in order. */
function findAllLoose(hay: string, needle: string): { readonly start: number; readonly end: number }[] {
  const words = needle.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const re = new RegExp(words.map(escapeRegExp).join('\\s+'), 'g');
  const hits: { start: number; end: number }[] = [];
  for (let m = re.exec(hay); m; m = re.exec(hay)) {
    hits.push({ start: m.index, end: m.index + m[0].length });
    re.lastIndex = m.index + 1;
  }
  return hits;
}

/**
 * Where the selection starts (or ends) in `hay`, the Markdown of a block whose page text is `shown`; `at` is where it
 * starts (ends) in `shown`. The words of `shown` from `at` on (up to `at`), from 48 characters down to 1, are looked
 * up in the Markdown, and the occurrence there with the same number as the selected one in `shown` is taken, so a word
 * that repeats in the block is placed where it was selected. Where the Markdown has the words a different number of
 * times (formatting inside them, a link destination with the same word), shorter words are tried; `null` when none fit.
 * Every length up to 16 is tried, down to the first character: the words beside `at` run on past the selection, and a
 * short selected word next to formatting (`**Save** or **Cancel**`) is only found on its own.
 */
function edge(hay: string, shown: string, at: number, side: 'start' | 'end'): number | null {
  const words = side === 'start' ? shown.slice(at) : shown.slice(0, at);
  for (let n = Math.min(48, words.length); n > 0; n = n > 16 ? n - 8 : n - 1) {
    const part = side === 'start' ? words.slice(0, n) : words.slice(-n);
    const inMarkdown = findAllLoose(hay, part);
    if (!inMarkdown.length) continue;
    const inShown = findAllLoose(shown, part);
    const nth = inShown.findIndex((m) => (side === 'start' ? m.start === at : m.end === at));
    const hit = nth >= 0 && inShown.length === inMarkdown.length ? inMarkdown[nth] : undefined;
    if (hit) return side === 'start' ? hit.start : hit.end;
  }
  return null;
}

/** A boundary point: a node and an offset in it (a character in a text node, a child of an element). */
type Point = readonly [node: Node, offset: number];

/** Text, CDATA, processing instructions and comments: a boundary point in one counts characters, not children. */
function isCharacterData(node: Node): boolean {
  return node.nodeType === 3 || node.nodeType === 4 || node.nodeType === 7 || node.nodeType === 8;
}

/** How many characters of text `node` has: a text node's own, all of an element's (comments have none). */
function textLength(node: Node): number {
  if (node.nodeType === 1) return node.textContent?.length ?? 0;
  return node.nodeType === 3 || node.nodeType === 4 ? (node as CharacterData).data.length : 0;
}

/** How many characters of `el`'s text (its `textContent`) come before `node`, a node inside it. */
function textBefore(el: Element, node: Node): number {
  let count = 0;
  for (let n = node, parent = n.parentNode; n !== el && parent; n = parent, parent = n.parentNode) {
    const siblings = parent.childNodes;
    for (let i = 0; i < siblings.length && siblings[i] !== n; i++) count += textLength(siblings[i]!);
  }
  return count;
}

/** How many characters of `el`'s text come before the boundary point `[node, offset]` inside it. */
function textBeforePoint(el: Element, [node, offset]: Point): number {
  if (isCharacterData(node)) return textBefore(el, node) + (node.nodeType === 3 || node.nodeType === 4 ? offset : 0);
  const child = node.childNodes[offset];
  return child ? textBefore(el, child) : textBefore(el, node) + textLength(node);
}

/**
 * The page text of `el` (its text without the app's own labels: a diagram's zoom readout, a code block's header) and
 * where each of `points` (inside `el`) lies in it. Its text is taken whole and the labels' text cut out of it, and a
 * point is placed by the text of the nodes before it and its ancestors, so a long highlighted code block (a span per
 * token) is not walked node by node on every selection change (FR-AI-44).
 */
function pageTextAt(el: Element, points: readonly Point[]): { readonly shown: string; readonly at: readonly number[] } {
  // Inside one of the labels, nothing is page text.
  if (el.closest(NOT_TEXT)) return { shown: '', at: points.map(() => 0) };
  const all = el.textContent ?? '';
  // Where the labels' text is in `all`, in order. A label inside a label (the Copy button in a code block's header)
  // goes with the outer one.
  const cuts: (readonly [from: number, to: number])[] = [];
  let outer: Element | null = null;
  for (const label of el.querySelectorAll(NOT_TEXT)) {
    if (outer?.contains(label)) continue;
    outer = label;
    const from = textBefore(el, label);
    cuts.push([from, from + textLength(label)]);
  }
  let shown = '';
  let kept = 0;
  for (const [from, to] of cuts) {
    shown += all.slice(kept, from);
    kept = to;
  }
  shown += all.slice(kept);
  // A point in a label is where the label's text would have been.
  const at = points.map((p) => {
    const i = textBeforePoint(el, p);
    return cuts.reduce((n, [from, to]) => n - Math.max(0, Math.min(i, to) - from), i);
  });
  return { shown, at };
}

/**
 * Where the selection's end lies in the Markdown (`text`), within its source element `source` whose page text is
 * `shown` (the end is at `at` in it), or `null` when its words can not be placed there.
 */
function placeEdge(source: SourceElement, shown: string, at: number, text: string, side: 'start' | 'end'): number | null {
  // A formula shows other text than its Markdown (TeX): an end in it takes the whole formula.
  if (source.el.matches(FORMULA)) return side === 'start' ? source.from : source.to;
  const hit = edge(text.slice(source.from, source.to), shown, at, side);
  return hit === null ? null : source.from + hit;
}

/** What follows `node` and everything inside it, in document order. */
function after(node: Node): Node | null {
  for (let n: Node | null = node; n; n = n.parentNode) if (n.nextSibling) return n.nextSibling;
  return null;
}

/** What precedes `node` in document order: the last node inside its previous sibling, or its parent. */
function before(node: Node): Node | null {
  let n = node.previousSibling;
  if (!n) return node.parentNode;
  while (n.lastChild) n = n.lastChild;
  return n;
}

/** The first node at or after the boundary point `[node, offset]` (the text node it is in). */
function firstAt([node, offset]: Point): Node | null {
  return isCharacterData(node) ? node : (node.childNodes[offset] ?? after(node));
}

/** The last node before the boundary point `[node, offset]` (the text node it is in). */
function lastBefore([node, offset]: Point): Node | null {
  if (isCharacterData(node) || offset === 0) return node;
  let n = node.childNodes[offset - 1]!;
  while (n.lastChild) n = n.lastChild;
  return n;
}

/** The part of `node` that `range` holds when it is page text (not one of the app's own labels), else `null`. */
function pageTextOf(node: Node, range: Range): { readonly from: number; readonly text: string } | null {
  if (node.nodeType !== 3 || node.parentElement?.closest(NOT_TEXT)) return null;
  const data = (node as Text).data;
  const from = node === range.startContainer ? range.startOffset : 0;
  return { from, text: data.slice(from, node === range.endContainer ? range.endOffset : data.length) };
}

/**
 * `range` from its first to its last selected character that is not white space. A triple-click selects a paragraph up
 * to the start of the next block, which has nothing selected and must not count. The nodes are read from each end only
 * up to the first such character, so a long selection (or one in a long code block) costs what is at its ends.
 */
function tightRange(range: Range): Range {
  const start = firstAt([range.startContainer, range.startOffset]);
  const end = isCharacterData(range.endContainer) ? after(range.endContainer) : firstAt([range.endContainer, range.endOffset]);
  let first: Point | null = null;
  for (let n = start; n && n !== end && !first; n = n.firstChild ?? after(n)) {
    const part = pageTextOf(n, range);
    const lead = part ? part.text.search(/\S/) : -1;
    if (part && lead >= 0) first = [n, part.from + lead];
  }
  if (!first) return range;
  let last: Point | null = null;
  for (let n = lastBefore([range.endContainer, range.endOffset]); n && !last; n = n === start ? null : before(n)) {
    const part = pageTextOf(n, range);
    if (part && /\S/.test(part.text)) last = [n, part.from + part.text.trimEnd().length];
  }
  if (!last) return range;
  const out = range.cloneRange();
  out.setStart(...first);
  out.setEnd(...last);
  return out;
}

/**
 * The Markdown range of `selection` (a selection inside rendered page content), or `null` when an end lies outside the
 * rendered blocks (the properties row) or the page text no longer matches the offsets.
 */
export function sourceRangeOf(selection: Range, text: string): { readonly from: number; readonly to: number } | null {
  if (selection.collapsed) return null;
  const range = tightRange(selection);
  const start = sourceElement(range.startContainer);
  const end = sourceElement(range.endContainer);
  if (!start || !end) return null;
  const blocks = { from: Math.min(start.from, end.from), to: Math.max(start.to, end.to) };
  if (blocks.to > text.length || blocks.from >= blocks.to) return null;
  // The selected words inside the blocks: from the start block's text to the end block's. Both ends in one block (a
  // paragraph, a code block) read its page text once.
  const startAt: Point = [range.startContainer, range.startOffset];
  const endAt: Point = [range.endContainer, range.endOffset];
  const one = start.el === end.el;
  const head = pageTextAt(start.el, one ? [startAt, endAt] : [startAt]);
  const tail = one ? { shown: head.shown, at: head.at.slice(1) } : pageTextAt(end.el, [endAt]);
  const from = placeEdge(start, head.shown, head.at[0]!, text, 'start') ?? blocks.from;
  const to = placeEdge(end, tail.shown, tail.at[0]!, text, 'end') ?? blocks.to;
  return to > from ? { from, to } : blocks;
}

/**
 * The page's selection in Read mode: the document selection when it lies in `article`, as the text shown and a copy
 * of its DOM range (for {@link sourceRangeOf} once the page text is there); `null` when nothing in it is selected.
 */
export function readSelectionIn(article: Element): { readonly shown: string; readonly range: Range } | null {
  const sel = article.ownerDocument.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!article.contains(range.commonAncestorContainer)) return null;
  const shown = shownText(range);
  if (!shown) return null;
  return { shown, range: range.cloneRange() };
}

/**
 * Elements that are not page text (code block headers and buttons, Mermaid captions, KaTeX's MathML copy, icons, the
 * note of a region between git's conflict markers and its "No lines in this version").
 * KaTeX hides its visible formula (`.katex-html`) from screen readers, which read the MathML: that one is page text.
 * A MathJax formula (F26) is a picture (`svg`): its MathML without the TeX annotation stands in for that text.
 */
const NOT_TEXT =
  'button, svg, [aria-hidden="true"]:not(.katex-html), [role="toolbar"], .ge-code__header, .ge-mermaid__caption, .katex-mathml, .ge-mathjax__mathml annotation, .ge-conflict__label, script, style';
/** A rendered formula (with its source offsets: `$...$`, `$$...$$`, an invalid one too). */
const FORMULA = '.ge-math, .ge-math-error';
/** Zero-width spaces: KaTeX lays out sub- and superscripts with them; nobody sees them. */
const ZERO_WIDTH = /\u200b/g;
/**
 * Elements whose text ends a line. A `div` is a block too: every block's wrapper, and a display formula (its text is
 * KaTeX's spans, with no paragraph of its own to end the line before the next block).
 */
const BLOCKS = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TR', 'BLOCKQUOTE', 'DT', 'DD', 'FIGCAPTION', 'BR']);

/** The page text of a selection as the user sees it: one line per block, without the app's own labels and buttons. */
export function shownText(range: Range): string {
  const frag = range.cloneContents();
  for (const el of frag.querySelectorAll(NOT_TEXT)) el.remove();
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === 3) out += (node as Text).data;
    for (const c of node.childNodes) walk(c);
    if (node instanceof Element && BLOCKS.has(node.tagName) && !out.endsWith('\n')) out += '\n';
  };
  walk(frag);
  return out
    .replace(ZERO_WIDTH, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The Read mode article of the page screen (where its selection counts). */
export function readArticle(): Element | null {
  return typeof document === 'undefined' ? null : document.querySelector('[data-testid="screen-page-read"] .ge-read__article');
}
