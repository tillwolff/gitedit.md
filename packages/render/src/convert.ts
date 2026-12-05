import { defaultHandlers, toHast, type Handlers, type State } from 'mdast-util-to-hast';
import { raw } from 'hast-util-raw';
import type { Element, Root as HastRoot } from 'hast';
import type { Code, FootnoteReference, Html, Root, RootContent } from 'mdast';
import { normalizeUri } from './links';
import { sanitizeTree, tagfilter, tagfilterTree } from './sanitize';

/**
 * mdast → hast for one render unit (IMPLEMENTATION 3.5): `mdast-util-to-hast` with
 * - an empty clobber prefix (the sanitize pass adds `user-content-` exactly once),
 * - code fences, `$…$` / `$$…$$` math and Mermaid replaced by **placeholders** that survive sanitizing (a `div`/`span`
 *   holding one private-use marker text with a per-render nonce). After sanitize, the trusted transforms swap them
 *   for Shiki, KaTeX and the Mermaid figure. Document content cannot forge a placeholder (it does not know the nonce),
 *   and a forged one would only produce our own rendering of the author's own text.
 * - footnote references numbered by the document-wide pre-walk (block-level caching needs stable numbers),
 * - raw HTML through the GFM tagfilter, then `hast-util-raw` only when the unit has HTML nodes,
 * then `hast-util-sanitize` with the GitHub schema.
 */
export type PlaceholderKind = 'code' | 'mermaid' | 'math-inline' | 'math-display' | 'fence';

export interface Placeholder {
  readonly kind: PlaceholderKind;
  /** Lower-case first word of the info string. */
  readonly lang: string | null;
  readonly value: string;
  /** Info string as written (`bash`, `js title="x"`). */
  readonly info: string | null;
  readonly node: { position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } } };
}

export interface ConvertContext {
  readonly nonce: string;
  readonly placeholders: Placeholder[];
  readonly footnoteNumbers: ReadonlyMap<FootnoteReference, { readonly counter: number; readonly reuse: number }>;
  /** Languages handled by renderer extensions. */
  readonly fenceLangs: ReadonlySet<string>;
}

export const PLACEHOLDER_CHAR = '\uE000';

export function placeholderText(nonce: string, index: number): string {
  return `${PLACEHOLDER_CHAR}${nonce}:${index}${PLACEHOLDER_CHAR}`;
}

export function firstWord(lang: string | null | undefined): string | null {
  const w = lang?.trim().split(/\s+/)[0]?.toLowerCase();
  return w ? w : null;
}

function placeholder(state: State, ctx: ConvertContext, ph: Placeholder, tagName: 'div' | 'span', node: RootContent): Element {
  const index = ctx.placeholders.push(ph) - 1;
  const el: Element = { type: 'element', tagName, properties: {}, children: [{ type: 'text', value: placeholderText(ctx.nonce, index) }] };
  state.patch(node, el);
  return el;
}

function handlers(ctx: ConvertContext, numberFootnotes: boolean): Handlers {
  const h: Handlers = {
    code(state, node: Code) {
      const lang = firstWord(node.lang);
      const info = node.lang ? (node.meta ? `${node.lang} ${node.meta}` : node.lang) : null;
      const kind: PlaceholderKind = lang === 'mermaid' ? 'mermaid' : lang === 'math' ? 'math-display' : lang && ctx.fenceLangs.has(lang) ? 'fence' : 'code';
      return placeholder(state, ctx, { kind, lang, info, value: node.value, node }, 'div', node);
    },
    math(state, node: RootContent & { value: string }) {
      return placeholder(state, ctx, { kind: 'math-display', lang: null, info: null, value: node.value, node }, 'div', node);
    },
    inlineMath(state, node: RootContent & { value: string }) {
      return placeholder(state, ctx, { kind: 'math-inline', lang: null, info: null, value: node.value, node }, 'span', node);
    },
    html(state, node: Html) {
      const result = { type: 'raw' as const, value: tagfilter(node.value) };
      state.patch(node, result);
      return result;
    },
  };
  if (numberFootnotes) {
    h['footnoteReference'] = (state: State, node: FootnoteReference) => {
      const num = ctx.footnoteNumbers.get(node);
      if (!num) return defaultHandlers.footnoteReference(state, node);
      const safeId = normalizeUri(String(node.identifier).toUpperCase().toLowerCase());
      const link: Element = {
        type: 'element',
        tagName: 'a',
        properties: {
          href: `#fn-${safeId}`,
          id: `fnref-${safeId}${num.reuse > 1 ? `-${num.reuse}` : ''}`,
          dataFootnoteRef: true,
          ariaDescribedBy: ['footnote-label'],
        },
        children: [{ type: 'text', value: String(num.counter) }],
      };
      state.patch(node, link);
      const sup: Element = { type: 'element', tagName: 'sup', properties: {}, children: [link] };
      state.patch(node, sup);
      return sup;
    };
  }
  return h;
}

/**
 * Converts `nodes` (plus all link definitions of the document, so references resolve) to sanitized hast.
 * `footnotes` mode converts a synthetic root and returns only the `<section data-footnotes>` that
 * `mdast-util-to-hast` generates.
 */
export function convertUnit(
  nodes: readonly RootContent[],
  definitions: readonly RootContent[],
  ctx: ConvertContext,
  o: { hasHtml: boolean; footnotes?: boolean },
): HastRoot {
  const root: Root = { type: 'root', children: [...nodes, ...definitions] };
  let tree = toHast(root, { allowDangerousHtml: true, clobberPrefix: '', handlers: handlers(ctx, !o.footnotes) }) as HastRoot;
  if (o.footnotes) {
    const section = tree.children.find((c): c is Element => c.type === 'element' && c.tagName === 'section');
    tree = { type: 'root', children: section ? [section] : [] };
  }
  if (o.hasHtml) {
    // `hast-util-raw` re-parses the tree and drops positions; carry them through as a nonce-tagged attribute.
    stashPositions(tree, ctx.nonce);
    tree = raw(tree) as HastRoot;
    restorePositions(tree, ctx.nonce);
  }
  tagfilterTree(tree);
  return sanitizeTree(tree);
}

const POS_PROP = 'dataGePos';

function stashPositions(node: HastRoot | Element, nonce: string): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    const p = child.position;
    if (p?.start.offset !== undefined && p.end.offset !== undefined) {
      child.properties[POS_PROP] = `${nonce}:${p.start.offset}:${p.end.offset}:${p.start.line}:${p.end.line}`;
    }
    stashPositions(child, nonce);
  }
}

function restorePositions(node: HastRoot | Element, nonce: string): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    const v = child.properties[POS_PROP];
    if (typeof v === 'string') {
      delete child.properties[POS_PROP];
      const [n, from, to, startLine, endLine] = v.split(':');
      if (n === nonce) {
        child.position = {
          start: { offset: Number(from), line: Number(startLine), column: 1 },
          end: { offset: Number(to), line: Number(endLine), column: 1 },
        };
      }
    }
    restorePositions(child, nonce);
  }
}
