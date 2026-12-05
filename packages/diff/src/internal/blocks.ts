/**
 * Step 2 of the rendered diff (IMPLEMENTATION 3.6): the block tree of one side. Leaves are headings, paragraphs,
 * image paragraphs, code, math, Mermaid, tables, HTML, thematic breaks, definitions and unknown nodes; lists, list
 * items, blockquotes/alerts and footnote definitions are containers whose children are diffed recursively.
 *
 * `hash` covers kind, attributes and exact source (containers: their children's hashes, so renumbering an ordered
 * list or changing bullet characters does not change items). `normHash` is whitespace-normalized content, so a
 * reflowed paragraph is unchanged with ignore-whitespace on.
 */
import { alertTypeOf, type ParsedDocument } from '@gitedit/markdown';
import { LineIndex } from '@gitedit/text';
import type { BlockAttrs, BlockRef, DiffBlockKind } from '../types';
import { hashString } from './hash';
import { collectDefinitions, offsets, plainText, type MdNode } from './md';
import type { Profile } from './similarity';

export interface SideCtx {
  readonly text: string;
  readonly lines: LineIndex;
  readonly defs: ReadonlyMap<string, string>;
}

export interface BNode {
  readonly kind: DiffBlockKind;
  readonly container: boolean;
  readonly node: MdNode;
  readonly ref: BlockRef;
  /** Plain text (similarity). */
  readonly text: string;
  readonly children: readonly BNode[];
  readonly attrs: BlockAttrs;
  /** First paragraph of an alert (its `[!TYPE]` marker is not content). */
  readonly alertLead: boolean;
  readonly side: SideCtx;
  /** Exact source slice. */
  readonly src: string;
  profile?: Profile;
}

export function sideContext(doc: ParsedDocument): SideCtx {
  return { text: doc.text, lines: new LineIndex(doc.text), defs: collectDefinitions(doc.mdast as unknown as MdNode) };
}

/** Top-level blocks of a document (front matter excluded; it is diffed as a property table). */
export function buildBlocks(doc: ParsedDocument, side: SideCtx = sideContext(doc)): BNode[] {
  const out: BNode[] = [];
  (doc.mdast.children as unknown as MdNode[]).forEach((n, i) => {
    if (n.type === 'yaml') return;
    const b = build(n, `b${i}`, side, false);
    if (b) out.push(b);
  });
  return out;
}

function attrsKey(a: BlockAttrs): string {
  return JSON.stringify([a.depth, a.ordered, a.start, a.checked, a.lang, a.alertType, a.label]);
}

function isImageParagraph(n: MdNode): MdNode | null {
  const kids = (n.children ?? []).filter((c) => !(c.type === 'text' && !(c.value ?? '').trim()));
  const only = kids[0];
  return kids.length === 1 && only && (only.type === 'image' || only.type === 'imageReference') ? only : null;
}

function build(n: MdNode, blockId: string, side: SideCtx, alertLead: boolean): BNode | null {
  const r = offsets(n);
  if (!r) return null;
  const src = side.text.slice(r.from, r.to);
  const ref = (hash: string, normHash: string): BlockRef => ({
    blockId,
    range: r,
    lines: { start: side.lines.lineAt(r.from).number, end: side.lines.lineAt(r.to > r.from ? r.to - 1 : r.from).number },
    hash,
    normHash,
  });
  const leaf = (kind: DiffBlockKind, attrs: BlockAttrs, canon: string, text: string): BNode => {
    const ak = attrsKey(attrs);
    return {
      kind,
      container: false,
      node: n,
      ref: ref(hashString(`${kind}\u0001${ak}\u0001${src}`), hashString(`${kind}\u0001${ak}\u0001${canon}`)),
      text,
      children: [],
      attrs,
      alertLead,
      side,
      src,
    };
  };
  const container = (kind: DiffBlockKind, attrs: BlockAttrs, childNodes: readonly MdNode[]): BNode => {
    const children: BNode[] = [];
    childNodes.forEach((c, i) => {
      const b = build(c, `${blockId}.${i}`, side, kind === 'alert' && i === 0 && c.type === 'paragraph');
      if (b) children.push(b);
    });
    const ak = attrsKey(attrs);
    return {
      kind,
      container: true,
      node: n,
      ref: ref(
        hashString(`${kind}\u0001${ak}\u0001${children.map((c) => c.ref.hash).join(',')}`),
        hashString(`${kind}\u0001${ak}\u0001${children.map((c) => c.ref.normHash).join(',')}`),
      ),
      text: children.map((c) => c.text).join('\n'),
      children,
      attrs,
      alertLead: false,
      side,
      src,
    };
  };
  switch (n.type) {
    case 'heading':
      return leaf('heading', { depth: n.depth ?? 1 }, inlineCanon(n.children ?? []), plainText(n));
    case 'paragraph': {
      const img = isImageParagraph(n);
      if (img) {
        const src2 = img.type === 'image' ? (img.url ?? '') : (side.defs.get(img.identifier ?? '') ?? '');
        return leaf('image', { src: src2, alt: img.alt ?? '' }, `${src2}\u0000${img.alt ?? ''}`, img.alt ?? '');
      }
      const text = plainText(n);
      return leaf('paragraph', {}, inlineCanon(n.children ?? []), alertLead ? text.replace(/^\s*\[![A-Za-z]+\]\s*/, '') : text);
    }
    case 'list':
      return container('list', { ordered: n.ordered === true, start: n.ordered ? (n.start ?? 1) : null }, n.children ?? []);
    case 'listItem':
      return container('listItem', { checked: n.checked ?? null }, n.children ?? []);
    case 'blockquote': {
      const alertType = alertTypeOf(n as never);
      return alertType ? container('alert', { alertType }, n.children ?? []) : container('blockquote', {}, n.children ?? []);
    }
    case 'footnoteDefinition':
      return container('footnoteDefinition', { label: n.label ?? n.identifier ?? '' }, n.children ?? []);
    case 'code': {
      const lang = n.lang ? n.lang.toLowerCase() : null;
      const kind: DiffBlockKind = lang === 'mermaid' ? 'mermaid' : lang === 'math' ? 'math' : 'code';
      return leaf(kind, { lang: n.lang ?? null }, collapse(n.value ?? ''), n.value ?? '');
    }
    case 'math':
      return leaf('math', {}, collapse(n.value ?? ''), n.value ?? '');
    case 'table':
      return leaf('table', {}, tableCanon(n), (n.children ?? []).map((row) => (row.children ?? []).map(plainText).join(' ')).join('\n'));
    case 'thematicBreak':
      return leaf('thematicBreak', {}, '', '');
    case 'html':
      return leaf('html', {}, collapse(n.value ?? ''), n.value ?? '');
    case 'definition':
      return leaf('definition', { label: n.identifier ?? '' }, `${n.identifier ?? ''} ${n.url ?? ''} ${n.title ?? ''}`, `${n.label ?? ''} ${n.url ?? ''}`);
    default:
      return leaf('raw', {}, collapse(src), src);
  }
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Canonical inline content: marks and atoms explicit, whitespace collapsed. */
export function inlineCanon(children: readonly MdNode[]): string {
  let s = '';
  const walk = (nodes: readonly MdNode[]) => {
    for (const c of nodes) {
      switch (c.type) {
        case 'text':
          s += c.value ?? '';
          break;
        case 'emphasis':
        case 'strong':
        case 'delete':
          s += `\u0002${c.type}(`;
          walk(c.children ?? []);
          s += ')';
          break;
        case 'link':
          s += '\u0002link(';
          walk(c.children ?? []);
          s += `)[${c.url ?? ''}|${c.title ?? ''}]`;
          break;
        case 'linkReference':
          s += '\u0002lref(';
          walk(c.children ?? []);
          s += `)[${c.identifier ?? ''}]`;
          break;
        case 'inlineCode':
          s += `\u0002code[${c.value ?? ''}]`;
          break;
        case 'inlineMath':
          s += `\u0002math[${c.value ?? ''}]`;
          break;
        case 'image':
          s += `\u0002img[${c.url ?? ''}|${c.alt ?? ''}]`;
          break;
        case 'imageReference':
          s += `\u0002iref[${c.identifier ?? ''}|${c.alt ?? ''}]`;
          break;
        case 'break':
          s += ' ';
          break;
        case 'footnoteReference':
          s += `\u0002fn[${c.identifier ?? ''}]`;
          break;
        default:
          if (c.children) walk(c.children);
          else s += c.value ?? '';
      }
    }
  };
  walk(children);
  return collapse(s);
}

function tableCanon(n: MdNode): string {
  const rows = (n.children ?? []).map((row) => (row.children ?? []).map((cell) => inlineCanon(cell.children ?? [])).join('\u0001'));
  return `${JSON.stringify(n.align ?? [])}\n${rows.join('\n')}`;
}
