import type { Node as PMNode, Schema } from 'prosemirror-model';
import type {
  Blockquote,
  Code,
  FootnoteDefinition,
  Heading,
  Html,
  List,
  ListItem,
  Nodes,
  Paragraph,
  PhrasingContent,
  RootContent,
  Table,
  TableRow,
} from 'mdast';
import type { Range, RawRange } from '@gitedit/markdown';
import type { BlockStyle } from '../types';
import type { Defs } from './defs';
import { inlineContent, projectInline, textStart, type InlineCtx } from './inline';
import {
  endOfLine,
  listInterruptsParagraph,
  newBlockId,
  prefixLength,
  renderChain,
  startOfLine,
  type Atom,
  type CellSrc,
  type ContainerSrc,
  type LeafSrc,
  type ListSrc,
  type PrefixPart,
  type RowSrc,
  type SrcNode,
  type TableSrc,
  type TextSrc,
} from './model';
import { CONFLICT_DETECTOR, endOf, startOf } from './parser';

/**
 * Block projection: mdast → ProseMirror nodes plus the {@link SrcNode} source tree (IMPLEMENTATION 3.4 "Open",
 * step 5). Works on any parse (whole documents, block windows, standalone verification fragments): positions are
 * offsets into `ctx.text`.
 */

export interface ProjectCtx extends InlineCtx {
  /** Style facts collected for the current top-level block. */
  style: MutableStyle;
}

export type MutableStyle = { -readonly [K in keyof BlockStyle]: BlockStyle[K] };

export interface Projected {
  readonly src: SrcNode;
  readonly pm: PMNode;
  /** mdast nodes the projection covers (more than one for groups such as `<details>` or raw ranges). */
  readonly nodes: readonly RootContent[];
  /** Raw (verbatim) block. */
  readonly raw: boolean;
  /** Record kind. */
  readonly kind: import('@gitedit/markdown').BlockKind;
  /** Top-level groups: the style facts of the block. */
  readonly style?: BlockStyle;
}

const DETAILS_OPEN = /^<details(?:\s[^>]*)?>/i;
const DETAILS_OPEN_FULL = /^<details(?:\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>\s*)?$/i;
const DETAILS_CLOSE = /^<\/details>\s*$/i;
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;

/** Projects a sequence of sibling block nodes. `parentFrom` is the absolute start of the parent's source node. */
export function projectChildren(ctx: ProjectCtx, nodes: readonly RootContent[], parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected[] {
  const out: Projected[] = [];
  const emit = (p: Projected, style: MutableStyle | null): void => {
    out.push(style ? { ...p, style: freezeStyle(style) } : p);
  };
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const style = top ? (ctx.style = {}) : null;
    const raw = blockRawAt(ctx.raw, n);
    if (raw) {
      let j = i;
      while (j + 1 < nodes.length && startOf(nodes[j + 1] as Nodes) < raw.range.to) j++;
      const group = nodes.slice(i, j + 1);
      emit(
        raw.detector === CONFLICT_DETECTOR
          ? projectConflict(ctx, group, raw.range, parentFrom, chain)
          : projectRaw(ctx, group, parentFrom, chain, 'raw', raw.label, top),
        style,
      );
      i = j;
      continue;
    }
    if (n.type === 'html' && DETAILS_OPEN.test(n.value)) {
      const k = findDetailsClose(nodes, i);
      if (k > i) {
        emit(projectDetails(ctx, nodes.slice(i, k + 1), parentFrom, chain, top), style);
        i = k;
        continue;
      }
    }
    emit(projectNode(ctx, n, parentFrom, chain, top), style);
  }
  return out;
}

function blockRawAt(raw: readonly RawRange[], n: RootContent): RawRange | null {
  if (raw.length === 0) return null;
  const s = startOf(n as Nodes);
  const e = endOf(n as Nodes);
  for (const r of raw) {
    if (r.scope !== 'block') continue;
    if (r.range.from <= s && r.range.to > s) return r;
    if (r.range.from > s && r.range.from < e && n.type !== 'list' && n.type !== 'blockquote') return r;
  }
  return null;
}

function findDetailsClose(nodes: readonly RootContent[], i: number): number {
  let depth = 0;
  for (let k = i; k < nodes.length; k++) {
    const n = nodes[k]!;
    if (n.type !== 'html') continue;
    if (DETAILS_OPEN.test(n.value)) {
      if (!DETAILS_OPEN_FULL.test(n.value)) return -1;
      depth++;
    } else if (DETAILS_CLOSE.test(n.value)) {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** Absolute start used for a node's source node: top-level nodes start at their line start. */
function nodeStart(ctx: ProjectCtx, n: Nodes, top: boolean): number {
  const s = startOf(n);
  if (!top) return s;
  const ls = startOfLine(ctx.text, s);
  for (let i = ls; i < s; i++) {
    const c = ctx.text.charCodeAt(i);
    if (c !== 32 && c !== 9) return s;
  }
  return ls;
}

export function projectNode(ctx: ProjectCtx, n: RootContent, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  switch (n.type) {
    case 'paragraph':
      return projectParagraph(ctx, n, parentFrom, chain, top);
    case 'heading':
      return projectHeading(ctx, n, parentFrom, chain, top);
    case 'blockquote':
      return projectBlockquote(ctx, n, parentFrom, chain, top);
    case 'list':
      return projectList(ctx, n, parentFrom, chain, top);
    case 'code':
      return projectCode(ctx, n, parentFrom, chain, top);
    case 'math':
      return projectMath(ctx, n, parentFrom, chain, top);
    case 'thematicBreak': {
      const from = nodeStart(ctx, n, top);
      const markup = ctx.text.slice(startOf(n), endOf(n));
      const id = newBlockId();
      const pm = ctx.schema.nodes['horizontal_rule']!.create({ blockId: id, markup });
      const src: LeafSrc = { kind: 'leaf', id, pm, from: from - parentFrom, to: endOf(n) - parentFrom, chain };
      return { src, pm, nodes: [n], raw: false, kind: 'thematicBreak' };
    }
    case 'html':
      return projectRaw(ctx, [n], parentFrom, chain, 'html', 'HTML', top);
    case 'definition':
      return projectRaw(ctx, [n], parentFrom, chain, 'definition', 'Link definition', top);
    case 'footnoteDefinition':
      return projectFootnote(ctx, n, parentFrom, chain, top);
    case 'table':
      return projectTable(ctx, n, parentFrom, chain, top);
    case 'yaml': {
      const from = nodeStart(ctx, n, top);
      const id = newBlockId();
      const pm = ctx.schema.nodes['front_matter']!.create({ blockId: id, source: ctx.text.slice(startOf(n), endOf(n)) });
      const src: LeafSrc = { kind: 'leaf', id, pm, from: from - parentFrom, to: endOf(n) - parentFrom, chain };
      return { src, pm, nodes: [n], raw: true, kind: 'frontmatter' };
    }
    default:
      return projectRaw(ctx, [n], parentFrom, chain, 'unknown', (n as Nodes).type, top);
  }
}

/** Source of `[from, to)` with the container prefixes of continuation lines removed. */
export function strippedSource(text: string, from: number, to: number, chain: readonly PrefixPart[]): string {
  if (chain.length === 0) return text.slice(from, to);
  let out = '';
  let pos = from;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0 || nl >= to) return out + text.slice(pos, to);
    out += text.slice(pos, nl + 1);
    const le = Math.min(to, endOfLine(text, nl + 1));
    pos = nl + 1 + prefixLength(text, nl + 1, le, chain);
  }
}

function projectRaw(
  ctx: ProjectCtx,
  nodes: readonly RootContent[],
  parentFrom: number,
  chain: readonly PrefixPart[],
  kind: 'html' | 'definition' | 'raw' | 'unknown',
  label: string,
  top: boolean,
): Projected {
  const first = nodes[0]!;
  const lastNode = nodes[nodes.length - 1]!;
  const from = nodeStart(ctx, first as Nodes, top);
  const s = startOf(first as Nodes);
  const e = endOf(lastNode as Nodes);
  const source = strippedSource(ctx.text, s, e, chain);
  const id = newBlockId();
  const pm = ctx.schema.nodes['raw_block']!.create({ blockId: id, source, label, kind });
  const src: LeafSrc = { kind: 'leaf', id, pm, from: from - parentFrom, to: e - parentFrom, chain };
  const recKind = kind === 'html' ? 'html' : kind === 'definition' ? 'definition' : 'raw';
  return { src, pm, nodes, raw: true, kind: recKind };
}

/**
 * git's conflict region (FR-GIT-03, FR-GIT-07): one atomic raw block of kind `conflict` with the region's exact text,
 * from its first marker line's start to its last one's end (the parse around it holds only a thematic break there).
 */
function projectConflict(ctx: ProjectCtx, nodes: readonly RootContent[], range: Range, parentFrom: number, chain: readonly PrefixPart[]): Projected {
  const id = newBlockId();
  const pm = ctx.schema.nodes['raw_block']!.create({ blockId: id, source: ctx.text.slice(range.from, range.to), label: 'Conflict', kind: 'conflict' });
  const src: LeafSrc = { kind: 'leaf', id, pm, from: range.from - parentFrom, to: range.to - parentFrom, chain };
  return { src, pm, nodes, raw: true, kind: 'raw' };
}

function textblockFromInline(
  ctx: ProjectCtx,
  type: string,
  attrs: Record<string, unknown>,
  children: readonly PhrasingContent[],
  from: number,
  emptyAt: number,
): { atoms: Atom[]; cFrom: number; cTo: number; pm: PMNode; id: string } | null {
  const inl = projectInline(ctx, children, from, emptyAt);
  if (inl.rawConflict) return null;
  collectInlineStyle(ctx, inl.atoms, from);
  const id = newBlockId();
  const pm = ctx.schema.nodes[type]!.create({ ...attrs, blockId: id }, inlineContent(ctx.schema, inl.atoms));
  return { atoms: inl.atoms, cFrom: inl.cFrom, cTo: inl.cTo, pm, id };
}

function collectInlineStyle(ctx: ProjectCtx, atoms: readonly Atom[], base: number): void {
  const st = ctx.style;
  if (st.emphasis && st.strong && st.hardBreak) return;
  for (const a of atoms) {
    if (a.k === 'hard' && !st.hardBreak) st.hardBreak = ctx.text.charCodeAt(base + a.src.from) === 92 ? 'backslash' : 'spaces';
    for (const f of a.marks) {
      if (f.type === 'em' && !st.emphasis) {
        const c = ctx.text[base + f.open.from];
        if (c === '_' || c === '*') st.emphasis = c;
      } else if (f.type === 'strong' && !st.strong) {
        const c = ctx.text.slice(base + f.open.from, base + f.open.to);
        if (c === '**' || c === '__') st.strong = c;
      }
    }
  }
}

function projectParagraph(ctx: ProjectCtx, n: Paragraph, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const from = top ? nodeStart(ctx, n, top) : textStart(ctx.text, startOf(n));
  const tb = textblockFromInline(ctx, 'paragraph', {}, n.children, from, startOf(n));
  if (!tb) return projectRaw(ctx, [n], parentFrom, chain, 'raw', 'Raw Markdown', top);
  const src: TextSrc = {
    kind: 'text',
    id: tb.id,
    pm: tb.pm,
    from: from - parentFrom,
    to: endOf(n) - parentFrom,
    cFrom: tb.cFrom,
    cTo: tb.cTo,
    atoms: tb.atoms,
  };
  return { src, pm: tb.pm, nodes: [n], raw: false, kind: 'paragraph' };
}

function projectHeading(ctx: ProjectCtx, n: Heading, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const from = nodeStart(ctx, n, top);
  const s = startOf(n);
  let p = s;
  while (ctx.text.charCodeAt(p) === 32) p++;
  const atx = ctx.text.charCodeAt(p) === 35;
  let emptyAt = s;
  if (atx) {
    let q = p;
    while (ctx.text.charCodeAt(q) === 35) q++;
    while (ctx.text.charCodeAt(q) === 32 || ctx.text.charCodeAt(q) === 9) q++;
    emptyAt = Math.min(q, endOf(n));
  }
  if (!ctx.style.heading) ctx.style.heading = atx ? 'atx' : 'setext';
  const tb = textblockFromInline(ctx, 'heading', { level: n.depth, style: atx ? 'atx' : 'setext' }, n.children, from, emptyAt);
  if (!tb) return projectRaw(ctx, [n], parentFrom, chain, 'raw', 'Raw Markdown', top);
  const src: TextSrc = {
    kind: 'text',
    id: tb.id,
    pm: tb.pm,
    from: from - parentFrom,
    to: endOf(n) - parentFrom,
    cFrom: tb.cFrom,
    cTo: tb.cTo,
    atoms: tb.atoms,
    setext: !atx,
  };
  return { src, pm: tb.pm, nodes: [n], raw: false, kind: 'heading' };
}

function phantomParagraph(ctx: ProjectCtx, at: number): { src: TextSrc; pm: PMNode } {
  const id = newBlockId();
  const pm = ctx.schema.nodes['paragraph']!.create({ blockId: id });
  return { src: { kind: 'text', id, pm, from: at, to: at, cFrom: 0, cTo: 0, atoms: [], phantom: true }, pm };
}

function bqMarker(text: string, s: number): string {
  let p = s;
  while (text.charCodeAt(p) === 32) p++;
  if (text.charCodeAt(p) !== 62) return '> ';
  const n = text.charCodeAt(p + 1);
  return n === 32 || n === 9 ? '> ' : '>';
}

function projectBlockquote(ctx: ProjectCtx, n: Blockquote, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const from = nodeStart(ctx, n, top);
  const s = startOf(n);
  const childChain: PrefixPart[] = [...chain, { k: 'bq', text: bqMarker(ctx.text, s) }];
  if (top) {
    const alert = projectAlert(ctx, n, from, parentFrom, childChain);
    if (alert) return alert;
  }
  const kids = projectChildren(ctx, n.children, from, childChain, false);
  const id = newBlockId();
  return finishContainer(
    ctx,
    'blockquote',
    { blockId: id },
    id,
    kids,
    from,
    parentFrom,
    endOf(n),
    childChain,
    n,
    'blockquote',
    afterMarkerFallback(ctx.text, s) - from,
  );
}

/** Head end of an empty blockquote: after `>` and one space. */
function afterMarkerFallback(text: string, s: number): number {
  let p = s;
  while (text.charCodeAt(p) === 32) p++;
  if (text.charCodeAt(p) === 62) p++;
  if (text.charCodeAt(p) === 32) p++;
  return p;
}

function finishContainer(
  ctx: ProjectCtx,
  type: string,
  attrs: Record<string, unknown>,
  id: string,
  kids: Projected[],
  from: number,
  parentFrom: number,
  end: number,
  childChain: readonly PrefixPart[],
  node: RootContent,
  kind: Projected['kind'],
  emptyHeadTo: number,
  extra: Partial<ContainerSrc> = {},
): Projected {
  const children: SrcNode[] = [];
  const pms: PMNode[] = [];
  for (const k of kids) {
    children.push(k.src);
    pms.push(k.pm);
  }
  let headTo: number;
  let tailFrom: number;
  if (children.length === 0) {
    const ph = phantomParagraph(ctx, emptyHeadTo);
    children.push(ph.src);
    pms.push(ph.pm);
    headTo = emptyHeadTo;
    tailFrom = emptyHeadTo;
  } else {
    headTo = extra.headTo ?? children[0]!.from;
    tailFrom = extra.tailFrom ?? children[children.length - 1]!.to;
  }
  const pm = ctx.schema.nodes[type]!.create(attrs, pms);
  const src: ContainerSrc = {
    kind: 'container',
    id,
    pm,
    from: from - parentFrom,
    to: end - parentFrom,
    children,
    chain: childChain,
    ...extra,
    headTo,
    tailFrom,
  };
  return { src, pm, nodes: [node], raw: false, kind };
}

/** A top-level blockquote that is a GitHub alert (marker alone on the first line, content after it). */
function projectAlert(ctx: ProjectCtx, n: Blockquote, from: number, parentFrom: number, childChain: readonly PrefixPart[]): Projected | null {
  const first = n.children[0];
  if (!first || first.type !== 'paragraph') return null;
  const head = first.children[0];
  if (!head || head.type !== 'text') return null;
  const hs = startOf(head);
  if (!ctx.text.startsWith('[!', hs)) return null;
  const nl = head.value.indexOf('\n');
  const line = nl < 0 ? head.value : head.value.slice(0, nl);
  const m = ALERT_MARKER.exec(line);
  if (!m) return null;
  const type = m[1]!.toUpperCase();
  const markerLen = `[!${m[1]!}]`.length;
  // The marker must be the whole first line (GitHub): `[!NOTE]` followed by a link or code span on the same line is
  // a plain quote (the text node ends at the marker, the line does not).
  if (!/^[ \t]*(?:\n|$)/.test(ctx.text.slice(hs + markerLen, hs + markerLen + 64))) return null;
  // Find where the body starts inside the first paragraph: after the first line break atom.
  const probe = projectInline(ctx, first.children, startOf(first), startOf(first));
  const brIdx = probe.atoms.findIndex((a) => a.k === 'soft' || a.k === 'hard');
  const hasBody = brIdx >= 0 && brIdx < probe.atoms.length - 1;
  if (!hasBody && n.children.length < 2) return null;
  const kids: Projected[] = [];
  let headTo: number;
  if (hasBody) {
    const bodyFrom = startOf(first) + probe.atoms[brIdx]!.src.to;
    const inl = projectInline(ctx, first.children, bodyFrom, bodyFrom);
    const atoms = inl.atoms.filter((a) => a.src.from >= 0);
    if (inl.rawConflict) return null;
    collectInlineStyle(ctx, atoms, bodyFrom);
    const id = newBlockId();
    const pm = ctx.schema.nodes['paragraph']!.create({ blockId: id }, inlineContent(ctx.schema, atoms));
    const last = atoms[atoms.length - 1];
    const src: TextSrc = {
      kind: 'text',
      id,
      pm,
      from: bodyFrom - from,
      to: endOf(first) - from,
      cFrom: 0,
      cTo: last ? last.src.to : 0,
      atoms,
      afterMarker: ctx.text.slice(hs, hs + markerLen),
    };
    kids.push({ src, pm, nodes: [first], raw: false, kind: 'paragraph' });
    headTo = bodyFrom - from;
  } else {
    headTo = startOf(n.children[1] as Nodes) - from;
  }
  kids.push(...projectChildren(ctx, n.children.slice(1), from, childChain, false));
  const id = newBlockId();
  return finishContainer(ctx, 'alert', { blockId: id, alertType: type }, id, kids, from, parentFrom, endOf(n), childChain, n, 'alert', headTo, {
    headTo,
    alertMarker: { from: hs - from, to: hs + markerLen - from },
  });
}

const MARKER_RE = /^(?:[-+*]|(\d{1,9})[.)])/;

/** Visual column of `pos` in its line (tabs advance to the next multiple of 4). */
function columnOf(text: string, pos: number): number {
  let col = 0;
  for (let i = startOfLine(text, pos); i < pos; i++) col = text.charCodeAt(i) === 9 ? col + 4 - (col % 4) : col + 1;
  return col;
}

function projectList(ctx: ProjectCtx, n: List, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const from = nodeStart(ctx, n, top);
  const items: ContainerSrc[] = [];
  const pms: PMNode[] = [];
  let bullet: string | null = null;
  let delimiter: string | null = null;
  for (const item of n.children) {
    const p = projectItem(ctx, item, from, chain);
    items.push(p.src as ContainerSrc);
    pms.push(p.pm);
    const m = MARKER_RE.exec(ctx.text.slice(startOf(item), startOf(item) + 11));
    if (m && bullet === null && delimiter === null) {
      if (m[1] === undefined) bullet = m[0];
      else delimiter = m[0].slice(-1);
    }
  }
  // Loose: a blank line between two items, or between the blocks of an item (`spread` of the item). micromark's
  // `spread` of the list also counts a blank line that ends the list in a block quote (`> - a\n> - b\n>\n> 1. q`),
  // which CommonMark does not, so the gaps between the items are looked at instead.
  let gaps = false;
  for (let k = 1; k < n.children.length && !gaps; k++) gaps = hasBlankLine(ctx.text, endOf(n.children[k - 1]!), startOf(n.children[k]!), chain);
  const tight = !(gaps || n.children.some((c) => c.spread));
  // Loose only by blank lines the printer writes in a tight list (in front of a sub-list that cannot follow its item's
  // paragraph, or of a paragraph after a sub-list): `forcedLoose`, as the edit that wrote them left it, so the list
  // gets tight again once they can go also after undo, redo or reopening the page (FR-EDIT-02).
  const forcedLoose = !tight && !gaps && n.children.every((c) => !c.spread || onlyForcedBlankLines(ctx.text, c, chain));
  const id = newBlockId();
  let pm: PMNode;
  if (n.ordered) {
    if (!ctx.style.orderedDelimiter && (delimiter === '.' || delimiter === ')')) ctx.style.orderedDelimiter = delimiter;
    pm = ctx.schema.nodes['ordered_list']!.create({ blockId: id, tight, start: n.start ?? 1, delimiter, forcedLoose }, pms);
  } else {
    if (!ctx.style.bullet && (bullet === '-' || bullet === '*' || bullet === '+')) ctx.style.bullet = bullet;
    pm = ctx.schema.nodes['bullet_list']!.create({ blockId: id, tight, bullet, forcedLoose }, pms);
  }
  const headTo = items.length ? items[0]!.from : 0;
  const tailFrom = items.length ? items[items.length - 1]!.to : endOf(n) - from;
  const src: ListSrc = { kind: 'list', id, pm, from: from - parentFrom, to: endOf(n) - parentFrom, children: items, chain, headTo, tailFrom };
  return { src, pm, nodes: [n], raw: false, kind: 'list' };
}

/**
 * Are the blank lines between the blocks of `item` (one at least) all ones the printer writes in a tight item? In
 * front of a sub-list after a paragraph that it cannot interrupt (an empty first item, also one that starts the first
 * item, `- - `, a number other than 1), and in front of a paragraph after a sub-list (it would be more text of the
 * sub-list's last item).
 */
function onlyForcedBlankLines(text: string, item: ListItem, chain: readonly PrefixPart[]): boolean {
  let any = false;
  for (let k = 1; k < item.children.length; k++) {
    const a = item.children[k - 1]!;
    const b = item.children[k]!;
    if (!hasBlankLine(text, endOf(a), startOf(b), chain)) continue;
    any = true;
    const listAfterText = a.type === 'paragraph' && b.type === 'list' && !listInterruptsParagraph(text.slice(startOf(b), endOfLine(text, startOf(b))));
    if (!listAfterText && !(a.type === 'list' && b.type === 'paragraph')) return false;
  }
  return any;
}

/** Is a line that ends before `to` and starts after `from` blank (nothing but the container prefixes of `chain`)? */
function hasBlankLine(text: string, from: number, to: number, chain: readonly PrefixPart[]): boolean {
  for (let nl = text.indexOf('\n', from); nl >= 0 && nl < to; nl = text.indexOf('\n', nl + 1)) {
    const le = endOfLine(text, nl + 1);
    if (le >= to) return false;
    if (text.slice(nl + 1 + prefixLength(text, nl + 1, le, chain), le).trim() === '') return true;
  }
  return false;
}

function projectItem(ctx: ProjectCtx, item: ListItem, parentFrom: number, chain: readonly PrefixPart[]): Projected {
  const text = ctx.text;
  const s = startOf(item);
  const e = endOf(item);
  const m = MARKER_RE.exec(text.slice(s, s + 11));
  const markerTo = s + (m ? m[0].length : 1);
  const number = m && m[1] !== undefined ? Number(m[1]) : null;
  let checkbox: { from: number; to: number } | undefined;
  if (item.checked !== null && item.checked !== undefined) {
    let q = markerTo;
    while (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9) q++;
    if (text.charCodeAt(q) === 91) checkbox = { from: q - s, to: q + 3 - s };
  }
  // Content column of the item, measured from the end of the outer container prefixes on the content's line.
  // On the line of an item nested in containers that start on that same line (`1. > - two`), the line begins with
  // the outer markers, which the chain's indentation parts do not match: the parent's content starts at the
  // chain's width there (never right of the item's marker).
  const width = renderChain(chain).length;
  const markerCol = columnOf(text, s);
  const contentCol = (pos: number): number => {
    const ls = startOfLine(text, pos);
    const le = endOfLine(text, ls);
    let base = columnOf(text, ls + prefixLength(text, ls, le, chain));
    if (base < width && ls === startOfLine(text, s)) base = Math.max(base, Math.min(markerCol, width));
    return columnOf(text, pos) - base;
  };
  const markerEndCol = contentCol(markerTo);
  let indent: number;
  const firstChild = item.children[0];
  if (checkbox) indent = contentCol(s + checkbox.from);
  else if (firstChild) indent = contentCol(startOf(firstChild as Nodes));
  else indent = markerEndCol + 1;
  if (indent <= markerEndCol) indent = markerEndCol + 1;
  if (!ctx.style.indent) ctx.style.indent = indent;
  const childChain: PrefixPart[] = [...chain, { k: 'ind', n: indent }];
  const kids = projectChildren(ctx, item.children, s, childChain, false);
  const id = newBlockId();
  const type = checkbox ? 'task_item' : 'list_item';
  const attrs: Record<string, unknown> = checkbox ? { blockId: id, checked: item.checked === true } : { blockId: id };
  const emptyHead = (checkbox ? checkbox.to : markerTo - s) + (text.charCodeAt(s + (checkbox ? checkbox.to : markerTo - s)) === 32 ? 1 : 0);
  const extra: Partial<ContainerSrc> = { marker: { from: 0, to: markerTo - s, number } };
  if (checkbox) (extra as { checkbox?: { from: number; to: number } }).checkbox = checkbox;
  const p = finishContainer(
    ctx,
    type,
    attrs,
    id,
    kids,
    s,
    parentFrom,
    e,
    childChain,
    item as unknown as RootContent,
    'list',
    Math.min(emptyHead, e - s),
    extra,
  );
  return p;
}

function projectFootnote(ctx: ProjectCtx, n: FootnoteDefinition, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const from = nodeStart(ctx, n, top);
  const s = startOf(n);
  const close = ctx.text.indexOf(']:', s);
  const label = close > s ? { from: s + 2 - from, to: close - from } : undefined;
  let indent = 4;
  const second = n.children[1];
  if (second) {
    const sp = startOf(second as Nodes);
    const ls = startOfLine(ctx.text, sp);
    const c = columnOf(ctx.text, sp) - columnOf(ctx.text, ls + prefixLength(ctx.text, ls, endOfLine(ctx.text, ls), chain));
    if (c >= 1) indent = c;
  }
  const childChain: PrefixPart[] = [...chain, { k: 'ind', n: indent }];
  const kids = projectChildren(ctx, n.children, from, childChain, false);
  const id = newBlockId();
  const headEnd = close > s ? close + 2 + (ctx.text.charCodeAt(close + 2) === 32 ? 1 : 0) : s;
  const extra: Partial<ContainerSrc> = {};
  if (label) (extra as { label?: { from: number; to: number } }).label = label;
  return finishContainer(
    ctx,
    'footnote_definition',
    { blockId: id, label: n.label ?? n.identifier },
    id,
    kids,
    from,
    parentFrom,
    endOf(n),
    childChain,
    n,
    'footnoteDefinition',
    headEnd - from,
    extra,
  );
}

function projectDetails(ctx: ProjectCtx, group: readonly RootContent[], parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const open = group[0] as Html;
  const close = group[group.length - 1] as Html;
  const from = nodeStart(ctx, open, top);
  const openSource = strippedSource(ctx.text, startOf(open), endOf(open), chain);
  const closeSource = strippedSource(ctx.text, startOf(close), endOf(close), chain);
  const m = DETAILS_OPEN_FULL.exec(openSource);
  const summary = m && m[1] !== undefined ? m[1] : null;
  const body = group.slice(1, -1);
  const kids = projectChildren(ctx, body, from, chain, false);
  const id = newBlockId();
  const headTo = endOf(open) - from;
  const tailFrom = startOf(close) - from;
  const p = finishContainer(
    ctx,
    'details',
    { blockId: id, summary, open: openSource, close: closeSource },
    id,
    kids,
    from,
    parentFrom,
    endOf(close),
    chain,
    open,
    'html',
    headTo,
    {
      headTo,
      tailFrom,
    },
  );
  return { ...p, nodes: group };
}

/** Value lines aligned to the ends of their source lines (selection mapping when tabs make the exact map fail). */
function approxLines(lines: readonly { from: number; to: number }[], value: string): { from: number; to: number }[] {
  const vs = value.split('\n');
  if (vs.length > lines.length) return [];
  return lines.slice(0, vs.length).map((l, i) => ({ from: Math.max(l.from, l.to - vs[i]!.length), to: l.to }));
}

function codeLines(text: string, bodyFrom: number, bodyTo: number, chain: readonly PrefixPart[], strip: number, base: number): { from: number; to: number }[] {
  const lines: { from: number; to: number }[] = [];
  if (bodyFrom > bodyTo) return lines;
  let pos = bodyFrom;
  for (;;) {
    const le = Math.min(endOfLine(text, pos), bodyTo);
    let c = pos + prefixLength(text, pos, le, chain);
    let col = 0;
    while (c < le && col < strip && (text.charCodeAt(c) === 32 || text.charCodeAt(c) === 9)) {
      col += text.charCodeAt(c) === 9 ? 4 - (col % 4) : 1;
      c++;
    }
    lines.push({ from: c - base, to: le - base });
    if (le >= bodyTo) break;
    pos = le + 1;
  }
  return lines;
}

function projectCode(ctx: ProjectCtx, n: Code, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const text = ctx.text;
  const from = nodeStart(ctx, n, top);
  const s = startOf(n);
  const e = endOf(n);
  const fc = text.charCodeAt(s);
  const fenced = fc === 96 || fc === 126;
  const lang = n.lang ?? null;
  const info = [n.lang, n.meta].filter((x) => x !== null && x !== undefined && x !== '').join(' ');
  let code: LeafSrc['code'];
  if (fenced) {
    let q = s;
    while (text.charCodeAt(q) === fc) q++;
    const fence = text.slice(s, q);
    const openEnd = endOfLine(text, s);
    const lastLineStart = startOfLine(text, e);
    let close: { from: number; to: number } | null = null;
    if (lastLineStart > s) {
      const lineFrom = lastLineStart + prefixLength(text, lastLineStart, e, chain);
      const lineText = text.slice(lineFrom, e);
      const re = new RegExp(`^ {0,3}${fc === 96 ? '`' : '~'}{${fence.length},}[ \\t]*$`);
      if (re.test(lineText)) close = { from: lastLineStart - 1 - from, to: e - from };
    }
    const bodyFrom = openEnd + 1;
    const bodyTo = close ? close.from + from : e;
    const indent = columnOf(text, s) - columnOf(text, startOfLine(text, s) + prefixLength(text, startOfLine(text, s), s, chain));
    const lines = bodyFrom <= bodyTo && bodyTo > openEnd ? codeLines(text, bodyFrom, bodyTo, chain, Math.max(0, indent), from) : [];
    const joined = lines.map((l) => text.slice(l.from + from, l.to + from)).join('\n');
    code = {
      open: { from: 0, to: openEnd - from },
      close,
      lines: joined === n.value ? lines : [],
      ...(joined === n.value ? {} : { selLines: approxLines(lines, n.value) }),
      value: n.value,
      fence,
      indent: Math.max(0, indent),
    };
    if (!ctx.style.fence) ctx.style.fence = { char: fc === 96 ? '`' : '~', length: fence.length };
  } else {
    const lines = codeLines(text, s, e, chain, 4, from);
    const joined = lines.map((l) => text.slice(l.from + from, l.to + from)).join('\n');
    code = {
      open: null,
      close: null,
      lines: joined === n.value ? lines : [],
      ...(joined === n.value ? {} : { selLines: approxLines(lines, n.value) }),
      value: n.value,
      fence: null,
      indent: 0,
    };
  }
  const id = newBlockId();
  const lower = lang?.toLowerCase() ?? null;
  const content = n.value === '' ? [] : [ctx.schema.text(n.value)];
  let pm: PMNode;
  let kind: Projected['kind'] = 'code';
  if (lower === 'mermaid') {
    pm = ctx.schema.nodes['mermaid']!.create({ blockId: id, info, fence: code.fence }, content);
    kind = 'mermaid';
  } else if (lower === 'math') {
    pm = ctx.schema.nodes['math_block']!.create({ blockId: id, syntax: 'fence', fence: code.fence }, content);
    kind = 'math';
  } else pm = ctx.schema.nodes['code_block']!.create({ blockId: id, info, fence: code.fence }, content);
  const src: LeafSrc = { kind: 'leaf', id, pm, from: from - parentFrom, to: e - parentFrom, code, chain };
  return { src, pm, nodes: [n], raw: false, kind };
}

function projectMath(ctx: ProjectCtx, n: Extract<RootContent, { type: 'math' }>, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const text = ctx.text;
  const from = nodeStart(ctx, n, top);
  const s = startOf(n);
  const e = endOf(n);
  const value = (n as { value: string }).value;
  const id = newBlockId();
  const content = value === '' ? [] : [ctx.schema.text(value)];
  const pm = ctx.schema.nodes['math_block']!.create({ blockId: id, syntax: 'dollar', fence: '$$' }, content);
  const openEnd = endOfLine(text, s);
  let code: LeafSrc['code'];
  if (openEnd >= e) {
    // Single-line display math (`$$x$$`): reprinted whole when the formula changes.
    const at = text.indexOf(value, s + 2);
    code = {
      open: null,
      close: null,
      lines: [],
      ...(at >= 0 && at < e ? { selLines: [{ from: at - from, to: at + value.length - from }] } : {}),
      value,
      fence: '$$',
      indent: 0,
    };
  } else {
    const lastLineStart = startOfLine(text, e);
    const lineFrom = lastLineStart + prefixLength(text, lastLineStart, e, chain);
    const closeOk = /^ {0,3}\$\$[ \t]*$/.test(text.slice(lineFrom, e));
    const close = closeOk ? { from: lastLineStart - 1 - from, to: e - from } : null;
    const bodyTo = close ? close.from + from : e;
    const lines = codeLines(text, openEnd + 1, bodyTo, chain, 0, from);
    const joined = lines.map((l) => text.slice(l.from + from, l.to + from)).join('\n');
    code = {
      open: { from: 0, to: openEnd - from },
      close,
      lines: joined === value ? lines : [],
      ...(joined === value ? {} : { selLines: approxLines(lines, value) }),
      value,
      fence: '$$',
      indent: 0,
    };
  }
  const src: LeafSrc = { kind: 'leaf', id, pm, from: from - parentFrom, to: e - parentFrom, code, chain };
  return { src, pm, nodes: [n], raw: false, kind: 'math' };
}

function projectTable(ctx: ProjectCtx, n: Table, parentFrom: number, chain: readonly PrefixPart[], top: boolean): Projected {
  const text = ctx.text;
  const from = nodeStart(ctx, n, top);
  const align = n.align ?? [];
  const header = n.children[0];
  const cols = header ? header.children.length : 0;
  const rows: RowSrc[] = [];
  const rowPms: PMNode[] = [];
  n.children.forEach((row, r) => {
    const p = projectRow(ctx, row, r === 0, cols, align, from);
    if (!p) return;
    rows.push(p.src);
    rowPms.push(p.pm);
  });
  // The delimiter row: the line after the header row.
  const headerEnd = header ? endOf(header) + 0 : startOf(n);
  const dLine = endOfLine(text, headerEnd) + 1;
  const dLineEnd = endOfLine(text, dLine);
  const dFrom = dLine + prefixLength(text, dLine, dLineEnd, chain);
  const cells: { from: number; to: number }[] = [];
  {
    let i = dFrom;
    while (i < dLineEnd && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
    if (text.charCodeAt(i) === 124) i++;
    let start = i;
    for (; i <= dLineEnd; i++) {
      if (i === dLineEnd || text.charCodeAt(i) === 124) {
        let a = start;
        let b = i;
        while (a < b && (text.charCodeAt(a) === 32 || text.charCodeAt(a) === 9)) a++;
        while (b > a && (text.charCodeAt(b - 1) === 32 || text.charCodeAt(b - 1) === 9)) b--;
        if (a < b || i < dLineEnd) cells.push({ from: a - from, to: b - from });
        start = i + 1;
      }
    }
    while (cells.length > 0 && cells[cells.length - 1]!.from === cells[cells.length - 1]!.to) cells.pop();
  }
  const id = newBlockId();
  const pm = ctx.schema.nodes['table']!.create({ blockId: id }, rowPms);
  if (!ctx.style.tablePadding) ctx.style.tablePadding = isAligned(text, n) ? 'aligned' : 'compact';
  const src: TableSrc = {
    kind: 'table',
    id,
    pm,
    from: from - parentFrom,
    to: endOf(n) - parentFrom,
    headTo: rows.length ? rows[0]!.from : 0,
    rows,
    delim: { from: dFrom - from, to: dLineEnd - from, cells },
    chain,
  };
  return { src, pm, nodes: [n], raw: false, kind: 'table' };
}

/** A table is "aligned" when all its rows have the same length and at least one cell is padded. */
function isAligned(text: string, n: Table): boolean {
  const lens = new Set<number>();
  let padded = false;
  for (const row of n.children) {
    lens.add(endOf(row) - startOf(row));
    for (const c of row.children) {
      const kid = c.children[c.children.length - 1];
      if (kid && endOf(c) - endOf(kid as Nodes) > 2) padded = true;
    }
  }
  void text;
  return lens.size === 1 && padded;
}

function projectRow(
  ctx: ProjectCtx,
  row: TableRow,
  isHeader: boolean,
  cols: number,
  align: readonly (string | null | undefined)[],
  tableFrom: number,
): { src: RowSrc; pm: PMNode } | null {
  const text = ctx.text;
  const rs = startOf(row);
  const re = endOf(row);
  const cells: CellSrc[] = [];
  const pms: PMNode[] = [];
  const type = isHeader ? 'table_header' : 'table_cell';
  for (let c = 0; c < cols; c++) {
    const cell = row.children[c];
    const a = align[c] ?? null;
    if (!cell) {
      // Phantom cell (missing in the source): empty, positioned at the end of the row's modeled cells.
      const at = cells.length ? cells[cells.length - 1]!.to : 0;
      const id = newBlockId();
      const pm = ctx.schema.nodes[type]!.create({ align: a });
      cells.push({ kind: 'text', id, pm, from: at, to: at, cFrom: 0, cTo: 0, atoms: [], phantom: true, padLeft: 0, padRight: 0 });
      pms.push(pm);
      continue;
    }
    const cs = startOf(cell);
    const ce = endOf(cell);
    // Content insertion point of an empty cell: after the leading pipe and one space.
    let ins = cs;
    if (text.charCodeAt(ins) === 124) ins++;
    if (text.charCodeAt(ins) === 32) ins++;
    const inl = projectInline(ctx, cell.children, cs, Math.min(ins, ce));
    if (inl.rawConflict) return null;
    collectInlineStyle(ctx, inl.atoms, cs);
    const id = newBlockId();
    const pm = ctx.schema.nodes[type]!.create({ align: a }, inlineContent(ctx.schema, inl.atoms));
    // Padding: whitespace between the leading pipe and the content, and between the content and the next pipe.
    let lp = 0;
    {
      let i = cs + inl.cFrom - 1;
      while (i >= cs && text.charCodeAt(i) === 32) {
        lp++;
        i--;
      }
    }
    let rp = 0;
    {
      let i = cs + inl.cTo;
      while (i < ce && text.charCodeAt(i) === 32) {
        rp++;
        i++;
      }
    }
    cells.push({ kind: 'text', id, pm, from: cs - rs, to: ce - rs, cFrom: inl.cFrom, cTo: inl.cTo, atoms: inl.atoms, padLeft: lp, padRight: rp });
    pms.push(pm);
  }
  const extraCell = row.children[cols];
  const restFrom = extraCell ? startOf(extraCell) - rs : cells.length && !cells[cells.length - 1]!.phantom ? cells[cells.length - 1]!.to : re - rs;
  const id = newBlockId();
  const pm = ctx.schema.nodes['table_row']!.create({ blockId: id }, pms);
  return { src: { kind: 'row', id, pm, from: rs - tableFrom, to: re - tableFrom, cells, restFrom }, pm };
}

/** Converts a projected node's style accumulator into a frozen style. */
export function freezeStyle(st: MutableStyle): BlockStyle {
  return { ...st };
}

/** Context for projecting a parse. */
export function makeProjectCtx(text: string, schema: Schema, defs: Defs, raw: readonly RawRange[]): ProjectCtx {
  return { text, schema, defs, raw, style: {} };
}
