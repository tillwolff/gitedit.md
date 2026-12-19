import type { PhrasingContent, RootContent } from 'mdast';
import { parse } from '@gitedit/markdown';
import type { CommitHandle } from '@gitedit/render/dom';
import type { ProblemSeverity } from '../../../services/types';

/**
 * "Go to problem" in Read mode (FR-CHECK-06, FR-CHECK-07): scrolls the rendered page to a problem's range and
 * highlights its text with the CSS Custom Highlight API (no change to the committed DOM, so keyed block commits and
 * Trusted Types are untouched). Where the text cannot be found (an image, markup only) or the API is missing, the
 * nearest element is outlined briefly instead.
 *
 * Rendered blocks carry source offsets only on block elements and formulas (`data-src-from` / `data-src-to`), so the range is found
 * inside the block at `from` by its text: the problem's quote without its Markdown syntax (`[hotfix process](x.md)`
 * → "hotfix process"), whitespace-insensitive; several matches are told apart by the quote's context, then by where
 * the offset lies in the block.
 */

export interface ReadReveal {
  /** A new value reveals again (the same problem pressed twice). */
  readonly nonce: number;
  /** UTF-16 offsets into the page text the page was rendered from. */
  readonly from: number;
  readonly to: number;
  readonly severity: ProblemSeverity;
  /** The problem's text quote, when known (finds the exact words; without it the block is outlined). */
  readonly quote?: { readonly prefix: string; readonly exact: string; readonly suffix: string } | null;
  /** The problem's message, announced to screen readers with its severity. */
  readonly message?: string;
}

export interface RevealResult {
  /** `highlight`: the words are highlighted; `outline`: an element is outlined for a moment; `top`: scrolled to the top. */
  readonly kind: 'highlight' | 'outline' | 'top';
  /** Removes the highlight or outline now. */
  clear(): void;
}

/** Highlight names (`::highlight(ge-problem-error)` in read.css). */
export const PROBLEM_HIGHLIGHTS: Readonly<Record<ProblemSeverity, string>> = {
  error: 'ge-problem-error',
  warning: 'ge-problem-warning',
  info: 'ge-problem-info',
};

/** How long an outline stays. */
export const OUTLINE_MS = 2400;

interface HighlightLike {
  readonly size?: number;
}
interface Registry {
  get(name: string): unknown;
  set(name: string, highlight: HighlightLike): unknown;
  delete(name: string): boolean;
}

function registry(): Registry | null {
  const css = (globalThis as { CSS?: { highlights?: Registry } }).CSS;
  const ctor = (globalThis as { Highlight?: unknown }).Highlight;
  return css?.highlights && typeof ctor === 'function' ? css.highlights : null;
}

/** Whether the CSS Custom Highlight API is there (Chromium/Electron yes; happy-dom no). */
export function supportsHighlights(): boolean {
  return registry() !== null;
}

/** The text a Markdown snippet shows (its syntax removed), and the images and link destinations it holds. */
export function visibleParts(markdown: string): { readonly text: string; readonly images: readonly string[]; readonly links: readonly string[] } {
  const images: string[] = [];
  const links: string[] = [];
  let text = '';
  const walk = (nodes: readonly (RootContent | PhrasingContent)[]) => {
    for (const n of nodes) {
      if (n.type === 'image') images.push(n.url);
      else if (n.type === 'link') links.push(n.url);
      if (n.type === 'text' || n.type === 'inlineCode' || n.type === 'code') text += n.value;
      else if (n.type === 'break') text += ' ';
      if ('children' in n) {
        walk(n.children as (RootContent | PhrasingContent)[]);
        if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'listItem' || n.type === 'tableCell') text += ' ';
      }
    }
  };
  try {
    walk(parse(markdown).mdast.children);
  } catch {
    text = markdown;
  }
  return { text: collapse(text), images, links };
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Text nodes that are not page text (code block headers, buttons, Mermaid captions, KaTeX's MathML copy, icons). A
 * MathJax formula (F26) is a picture: its MathML without the TeX annotation stands in for the text KaTeX would show.
 */
const NOT_TEXT = 'button, svg, [aria-hidden="true"], .ge-code__header, .ge-mermaid__caption, .katex-mathml, .ge-mathjax__mathml annotation, script, style';

/** The visible text under `root` with whitespace runs collapsed to one space, and where each character came from. */
function flatten(root: Element): { readonly text: string; readonly at: readonly { readonly node: Text; readonly offset: number }[] } {
  const at: { node: Text; offset: number }[] = [];
  let text = '';
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (node.parentElement?.closest(NOT_TEXT)) continue;
    const value = node.data;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (/\s/.test(ch)) {
        if (text === '' || text.endsWith(' ')) continue;
        text += ' ';
      } else text += ch;
      at.push({ node, offset: i });
    }
  }
  return { text, at };
}

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function offsetsOf(el: Element): { readonly from: number; readonly to: number } | null {
  const from = Number((el as HTMLElement).dataset?.['srcFrom']);
  const to = Number((el as HTMLElement).dataset?.['srcTo']);
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? { from, to } : null;
}

/**
 * The DOM range of `target`'s words inside `scope`, or `null`. Exported for tests.
 */
export function findTextRange(scope: Element, target: ReadReveal): Range | null {
  const quote = target.quote;
  if (!quote || quote.exact === '') return null;
  const needle = visibleParts(quote.exact).text;
  if (needle === '') return null;
  const flat = flatten(scope);
  const hits: number[] = [];
  for (let i = flat.text.indexOf(needle); i >= 0; i = flat.text.indexOf(needle, i + 1)) hits.push(i);
  if (hits.length === 0) return null;
  let best = hits[0]!;
  if (hits.length > 1) {
    const before = collapse(visibleParts(quote.prefix).text);
    const after = collapse(visibleParts(quote.suffix).text);
    const span = offsetsOf(scope);
    const expected = span && span.to > span.from ? ((target.from - span.from) / (span.to - span.from)) * flat.text.length : 0;
    let bestScore = -1;
    let bestDistance = Infinity;
    for (const i of hits) {
      const score = commonSuffix(flat.text.slice(0, i).trimEnd(), before) + commonPrefix(flat.text.slice(i + needle.length).trimStart(), after);
      const distance = Math.abs(i - expected);
      if (score > bestScore || (score === bestScore && distance < bestDistance)) {
        best = i;
        bestScore = score;
        bestDistance = distance;
      }
    }
  }
  const start = flat.at[best]!;
  const end = flat.at[best + needle.length - 1]!;
  const range = scope.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + 1);
  return range;
}

function sameAsset(attr: string | null, url: string): boolean {
  if (!attr) return false;
  let a = attr;
  let u = url.replace(/^\.\//, '');
  try {
    a = decodeURIComponent(a);
    u = decodeURIComponent(u);
  } catch {
    /* keep as written */
  }
  return u !== '' && (a === u || a.endsWith(`/${u}`));
}

/** An image or link the quote names (an image without alt text has no words to highlight). */
function findElement(scope: Element, target: ReadReveal): Element | null {
  if (!target.quote) return null;
  const parts = visibleParts(target.quote.exact);
  for (const url of parts.images) {
    for (const img of scope.querySelectorAll('img'))
      if (sameAsset(img.getAttribute('data-asset-path'), url) || sameAsset(img.getAttribute('src'), url)) return img;
  }
  for (const url of parts.links) {
    for (const a of scope.querySelectorAll('a')) if (sameAsset(a.getAttribute('href'), url)) return a;
  }
  return null;
}

function scrollToRect(scroller: HTMLElement | null, rect: DOMRect | null, fallback: Element): void {
  const box = scroller?.getBoundingClientRect();
  if (scroller && box && rect && box.height > 0 && (rect.width > 0 || rect.height > 0)) {
    const margin = 48;
    if (rect.top < box.top + margin || rect.bottom > box.bottom - margin) scroller.scrollTop += rect.top - box.top - (box.height - rect.height) / 2;
    return;
  }
  (fallback as HTMLElement).scrollIntoView?.({ block: 'center' });
}

function rangeRect(range: Range): DOMRect | null {
  try {
    return typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  } catch {
    return null;
  }
}

function outline(el: Element, severity: ProblemSeverity): () => void {
  const classes = ['ge-read-reveal', `ge-read-reveal--${severity}`];
  el.classList.add(...classes);
  let done = false;
  const timer = setTimeout(() => clear(), OUTLINE_MS);
  function clear() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    el.classList.remove(...classes);
  }
  return clear;
}

/** Scrolls to the page top (a problem before the first block, or a page without blocks). */
export function revealTop(scroller: HTMLElement | null): RevealResult {
  if (scroller) scroller.scrollTop = 0;
  return { kind: 'top', clear: () => {} };
}

/**
 * Reveals `target` in a committed page (`handle` and its `container`, scrolled by `scroller`). Every block must be
 * filled (await `handle.settled` first). The previous reveal must be cleared by the caller.
 */
export function revealInRendered(handle: CommitHandle, container: HTMLElement, scroller: HTMLElement | null, target: ReadReveal): RevealResult {
  const top = () => revealTop(scroller);
  // Before the first block (front matter): the page top, where the properties are.
  let first = Infinity;
  for (const b of container.querySelectorAll(':scope > [data-src-from]')) first = Math.min(first, offsetsOf(b)?.from ?? Infinity);
  if (!Number.isFinite(first) || target.to <= first) return top();
  const el = handle.elementAtOffset(Math.max(target.from, first));
  if (!el) return top();
  const block = el.closest('.ge-block') ?? el;
  const range = findTextRange(el, target) ?? (block !== el ? findTextRange(block, target) : null);
  const reg = registry();
  if (range && reg) {
    const name = PROBLEM_HIGHLIGHTS[target.severity];
    for (const other of Object.values(PROBLEM_HIGHLIGHTS)) reg.delete(other);
    const Ctor = (globalThis as unknown as { Highlight: new (...ranges: Range[]) => HighlightLike }).Highlight;
    const highlight = new Ctor(range);
    reg.set(name, highlight);
    scrollToRect(scroller, rangeRect(range), range.startContainer.parentElement ?? el);
    return {
      kind: 'highlight',
      clear: () => {
        if (reg.get(name) === highlight) reg.delete(name);
      },
    };
  }
  const element = (range ? range.startContainer.parentElement : null) ?? findElement(el, target) ?? (block !== el ? findElement(block, target) : null) ?? el;
  scrollToRect(scroller, element.getBoundingClientRect?.() ?? null, element);
  return { kind: 'outline', clear: outline(element, target.severity) };
}
