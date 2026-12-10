import { trimTrailing } from '@gitedit/text';
import type { Node as PMNode } from 'prosemirror-model';
import { printInline, type InlinePrintCtx, type PrintMode } from './inline-print';
import { isEmptyParagraph } from './keys';
import {
  blankPrefix,
  endOfLine,
  listInterruptsParagraph,
  prefixLength,
  renderChain,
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
import { diffKeys } from './myers';
import type { Style } from './style';

/**
 * The block part of the format-preserving printer (IMPLEMENTATION 3.4 step 2.2 "Containers"): containers align
 * their children by block id (then by position), reuse the original gaps and line prefixes, and infer them for
 * new children. Unchanged children are emitted byte for byte; children whose container prefix changed (wrap,
 * unwrap, indent) are re-prefixed line by line. Raw atoms are always emitted verbatim (FR-EDIT-14, FR-MD-11).
 */

export interface BlockPrintCtx {
  /** The canonical text before the transaction. */
  readonly text: string;
  readonly style: Style;
  readonly mode: PrintMode;
  /** `format` mode with `lineWrap: preserve`: the original source of each paragraph (its line breaks are kept). */
  readonly breaks?: ReadonlyMap<PMNode, { readonly src: TextSrc; readonly abs: number }>;
  /**
   * The container printed (a block quote, alert, details group or footnote) did not validate: its children that changed
   * are printed fresh, with the gaps next to them; the others keep their bytes (the fallback before a fresh print of the
   * whole container, FR-EDIT-02). Applies to that container only, not to its children.
   */
  readonly partial?: boolean;
}

/** Container types {@link BlockPrintCtx.partial} applies to. */
export const PARTIAL_CONTAINERS: ReadonlySet<string> = new Set(['blockquote', 'alert', 'details', 'footnote_definition']);

export function sameChain(a: readonly PrefixPart[], b: readonly PrefixPart[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.k !== y.k) return false;
    if (x.k === 'bq' ? x.text !== (y as { text: string }).text : x.n !== (y as { n: number }).n) return false;
  }
  return true;
}

/** Replaces the container prefixes of `oldChain` on every line after the first by the prefix of `newChain`. */
export function reprefixBytes(bytes: string, oldChain: readonly PrefixPart[], newChain: readonly PrefixPart[]): string {
  if (bytes.indexOf('\n') < 0) return bytes;
  const pre = renderChain(newChain);
  const blank = blankPrefix(newChain);
  let out = '';
  let pos = 0;
  for (;;) {
    const nl = bytes.indexOf('\n', pos);
    if (nl < 0) return out + bytes.slice(pos);
    out += bytes.slice(pos, nl + 1);
    const le = endOfLine(bytes, nl + 1);
    const cut = prefixLength(bytes, nl + 1, le, oldChain);
    const rest = bytes.slice(nl + 1 + cut, le);
    out += rest.trim() === '' ? blank : pre;
    pos = nl + 1 + cut;
  }
}

/** Removes the container prefixes of `chain` from every line after the first. */
export function stripBytes(bytes: string, chain: readonly PrefixPart[]): string {
  if (bytes.indexOf('\n') < 0 || chain.length === 0) return bytes;
  let out = '';
  let pos = 0;
  for (;;) {
    const nl = bytes.indexOf('\n', pos);
    if (nl < 0) return out + bytes.slice(pos);
    out += bytes.slice(pos, nl + 1);
    const le = endOfLine(bytes, nl + 1);
    pos = nl + 1 + prefixLength(bytes, nl + 1, le, chain);
  }
}

/** Indents every line after the first of fresh text with the chain prefix. */
function withPrefix(s: string, chain: readonly PrefixPart[]): string {
  if (s.indexOf('\n') < 0 || chain.length === 0) return s;
  const pre = renderChain(chain);
  const blank = blankPrefix(chain);
  return s
    .split('\n')
    .map((l, i) => (i === 0 ? l : (l === '' ? blank : pre) + l))
    .join('\n');
}

interface Pair {
  readonly pm: PMNode;
  idx: number;
}

/** Node families that can replace each other while keeping source alignment (setBlockType, wrap toggles). */
export function familyOf(type: string): string {
  switch (type) {
    case 'paragraph':
    case 'heading':
      return 'text';
    case 'bullet_list':
    case 'ordered_list':
      return 'list';
    case 'list_item':
    case 'task_item':
      return 'item';
    case 'blockquote':
    case 'alert':
      return 'quote';
    case 'code_block':
    case 'mermaid':
    case 'math_block':
      return 'code';
    default:
      return type;
  }
}

/** Aligns new children with original source children: identity, then block id, then position (same family). */
export function alignChildren(node: PMNode, srcs: readonly SrcNode[]): Pair[] {
  const byPm = new Map<PMNode, number>();
  const byId = new Map<string, number>();
  srcs.forEach((s, i) => {
    byPm.set(s.pm, i);
    if (!byId.has(s.id)) byId.set(s.id, i);
  });
  const used = new Uint8Array(srcs.length);
  const res: Pair[] = [];
  node.forEach((c) => {
    let idx = byPm.get(c) ?? -1;
    if (idx >= 0 && used[idx]) idx = -1;
    if (idx < 0) {
      const id = c.attrs['blockId'] as string | null | undefined;
      if (id !== null && id !== undefined) {
        const k = byId.get(id);
        if (k !== undefined && !used[k] && familyOf(srcs[k]!.pm.type.name) === familyOf(c.type.name)) idx = k;
      }
    }
    if (idx >= 0) used[idx] = 1;
    res.push({ pm: c, idx });
  });
  let lastAnchor = -1;
  for (let i = 0; i < res.length; i++) {
    if (res[i]!.idx >= 0) {
      lastAnchor = res[i]!.idx;
      continue;
    }
    let j = i;
    while (j < res.length && res[j]!.idx < 0) j++;
    const nextAnchor = j < res.length ? res[j]!.idx : srcs.length;
    let k = lastAnchor + 1;
    for (let q = i; q < j; q++) {
      while (k < nextAnchor && used[k]) k++;
      if (k < nextAnchor && familyOf(srcs[k]!.pm.type.name) === familyOf(res[q]!.pm.type.name)) {
        res[q]!.idx = k;
        used[k] = 1;
        k++;
      }
    }
    i = j - 1;
  }
  return res;
}

const orig = (ctx: BlockPrintCtx, abs: number, from: number, to: number): string => ctx.text.slice(abs + from, abs + to);

/** A style attribute (`bullet`, `fence`, `style`, ...) of a node: ignored by Format page, where the repo style wins. */
const styleAttr = (node: PMNode, name: string, ctx: BlockPrintCtx): string | null =>
  ctx.mode === 'format' ? null : ((node.attrs[name] as string | null | undefined) ?? null);

/**
 * Prints `node` whose lines continue with the prefix of `chain`. `src` is the original source node (or `null`
 * for new nodes) at absolute offset `abs`, originally printed in `srcChain`.
 */
export function printBlock(
  node: PMNode,
  src: SrcNode | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
): string {
  if (ctx.mode === 'fresh' || ctx.mode === 'format') src = null;
  if (src && node === src.pm) {
    const bytes = orig(ctx, abs, 0, src.to - src.from);
    return sameChain(chain, srcChain) ? bytes : reprefixBytes(bytes, srcChain, chain);
  }
  const partial = ctx.partial === true && PARTIAL_CONTAINERS.has(node.type.name);
  if (ctx.partial) ctx = { ...ctx, partial: false };
  const type = node.type.name;
  switch (type) {
    case 'paragraph':
    case 'heading':
      return printTextblock(node, src && src.kind === 'text' ? src : null, abs, chain, srcChain, ctx);
    case 'blockquote':
    case 'alert':
    case 'list_item':
    case 'task_item':
    case 'footnote_definition':
    case 'details':
      return printContainer(node, src && src.kind === 'container' ? src : null, abs, chain, srcChain, ctx, null, false, partial);
    case 'bullet_list':
    case 'ordered_list':
      return printList(node, src && src.kind === 'list' ? src : null, abs, chain, srcChain, ctx);
    case 'code_block':
    case 'mermaid':
    case 'math_block':
      return printCode(node, src && src.kind === 'leaf' && src.code ? src : null, abs, chain, srcChain, ctx);
    case 'table':
      return printTable(node, src && src.kind === 'table' ? src : null, abs, chain, srcChain, ctx);
    case 'horizontal_rule': {
      if (src && src.kind === 'leaf' && src.pm.type.name === 'horizontal_rule') return orig(ctx, abs, 0, src.to - src.from);
      return styleAttr(node, 'markup', ctx) ?? ctx.style.rule;
    }
    case 'raw_block':
    case 'front_matter': {
      const source = String(node.attrs['source'] ?? '');
      if (src && src.kind === 'leaf' && src.pm.type.name === type && String(src.pm.attrs['source']) === source) {
        const bytes = orig(ctx, abs, 0, src.to - src.from);
        return sameChain(chain, srcChain) ? bytes : reprefixBytes(bytes, srcChain, chain);
      }
      return withPrefix(source, chain);
    }
    default:
      return withPrefix(node.textContent, chain);
  }
}

function inlineCtx(
  ctx: BlockPrintCtx,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  kind: 'block' | 'atx' | 'cell',
): InlinePrintCtx {
  const changed = !sameChain(chain, srcChain);
  return {
    text: ctx.text,
    base: abs,
    prefix: renderChain(chain),
    reprefix: changed ? (b: string) => reprefixBytes(b, srcChain, chain) : null,
    strip: (b: string) => stripBytes(b, srcChain),
    table: kind === 'cell',
    atx: kind === 'atx',
    singleLine: kind !== 'block',
    style: ctx.style,
    mode: ctx.mode,
  };
}

function printTextblock(
  node: PMNode,
  src: TextSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
): string {
  const reuse = src && !src.phantom ? src : null;
  const origType = reuse ? reuse.pm.type.name : null;
  if (node.type.name === 'paragraph') {
    if (isEmptyParagraph(node)) return '';
    const head = reuse && origType === 'paragraph' ? orig(ctx, abs, 0, reuse.cFrom) : '';
    const tail = reuse && origType === 'paragraph' ? { from: reuse.cTo, to: reuse.to - reuse.from } : null;
    // `lineWrap: <n>`: the whole paragraph is rewrapped (Q-07); its first line starts after the container prefix.
    const lineWrap = ctx.style.lineWrap;
    const wrap = typeof lineWrap === 'number' && lineWrap > 0 ? { width: lineWrap, firstColumn: renderChain(chain).length + head.length } : null;
    if (ctx.mode === 'format') {
      // Format page: repo style for everything; the original line breaks stay with `lineWrap: preserve`.
      const kept = ctx.style.lineWrap === 'preserve' ? (ctx.breaks?.get(node) ?? null) : null;
      const ictx = inlineCtx(ctx, kept?.abs ?? abs, chain, chain, 'block');
      return printInline(node, kept?.src ?? null, null, { ...ictx, wrap }).out;
    }
    const inl = printInline(node, reuse, tail, { ...inlineCtx(ctx, abs, chain, srcChain, 'block'), wrap });
    return head + inl.out;
  }
  // Heading.
  const level = node.attrs['level'] as number;
  const prefix = renderChain(chain);
  let hasBreak = false;
  node.forEach((c) => {
    if (c.type.name === 'hard_break') hasBreak = true;
  });
  // A hard break only has an encoding in a setext heading.
  const forceSetext = hasBreak && level <= 2;
  if (reuse && origType === 'heading') {
    const oldLevel = reuse.pm.attrs['level'] as number;
    if (!reuse.setext && !forceSetext) {
      let head = orig(ctx, abs, 0, reuse.cFrom);
      if (level !== oldLevel) head = head.replace(/#+/, '#'.repeat(level));
      let tail = orig(ctx, abs, reuse.cTo, reuse.to - reuse.from);
      const inl = printInline(node, reuse, null, inlineCtx(ctx, abs, chain, srcChain, 'atx'));
      // An empty heading written as `#` needs the space before its first content, and the closing sequence of an
      // empty `# #` the space after it.
      if (inl.out !== '' && head.endsWith('#')) head += ' ';
      if (inl.out !== '' && tail.startsWith('#') && !/[ \t]$/.test(inl.out)) tail = ' ' + tail;
      return head + inl.out + tail;
    }
    if (reuse.setext && level <= 2 && node.childCount > 0) {
      const inl = printInline(node, reuse, null, inlineCtx(ctx, abs, chain, srcChain, 'block'));
      let tail = orig(ctx, abs, reuse.cTo, reuse.to - reuse.from);
      if (!sameChain(chain, srcChain)) tail = reprefixBytes(tail, srcChain, chain);
      if (level !== oldLevel) tail = tail.replace(/[=-]+(?=[ \t]*$)/, (m) => (level === 1 ? '=' : '-').repeat(m.length));
      return inl.out + tail;
    }
  }
  const wantSetext =
    forceSetext || (styleAttr(node, 'style', ctx) ?? (reuse && origType === 'heading' && reuse.setext ? 'setext' : ctx.style.headingStyle)) === 'setext';
  if (wantSetext && level <= 2 && node.childCount > 0) {
    const inl = printInline(node, reuse, null, inlineCtx(ctx, abs, chain, srcChain, 'block'));
    const lines = inl.out.split('\n');
    const underline = Math.max(3, Math.min(80, lines[lines.length - 1]!.length - (lines.length > 1 ? prefix.length : 0)));
    return inl.out + '\n' + prefix + (level === 1 ? '=' : '-').repeat(underline);
  }
  const inl = printInline(node, reuse, null, inlineCtx(ctx, abs, chain, srcChain, 'atx'));
  return '#'.repeat(level) + (inl.out === '' ? '' : ' ' + inl.out);
}

function childChainOf(node: PMNode, src: ContainerSrc | null, chain: readonly PrefixPart[], markerWidth: number): PrefixPart[] {
  const own = src && src.chain.length > 0 ? src.chain[src.chain.length - 1]! : null;
  const sameType = src ? src.pm.type.name === node.type.name || familyOf(src.pm.type.name) === familyOf(node.type.name) : false;
  switch (node.type.name) {
    case 'blockquote':
    case 'alert':
      return [...chain, sameType && own && own.k === 'bq' ? own : { k: 'bq', text: '> ' }];
    case 'list_item':
    case 'task_item': {
      const n = sameType && own && own.k === 'ind' ? Math.max(own.n, markerWidth + 1) : markerWidth + 1;
      return [...chain, { k: 'ind', n }];
    }
    case 'footnote_definition':
      return [...chain, sameType && own && own.k === 'ind' ? own : { k: 'ind', n: 4 }];
    default:
      return [...chain];
  }
}

/**
 * Where the text of the first `<summary …>…</summary>` in a details block's opening HTML starts and ends. Scanned with
 * `indexOf` rather than one regex with a lazy body, which backtracks polynomially on many unclosed `<summary>` tags.
 */
export function summaryText(html: string): { from: number; to: number } | null {
  const open = /<summary(?=[\s>])/i.exec(html);
  if (!open) return null;
  const gt = html.indexOf('>', open.index + '<summary'.length);
  if (gt < 0) return null;
  const close = /<\/summary>/gi;
  close.lastIndex = gt + 1;
  const end = close.exec(html);
  return end ? { from: gt + 1, to: end.index } : null;
}

/** Whether a line break is part of the whitespace at the start or the end of `value` (`/^\s*\n|\n\s*$/` in linear time). */
export function blankLineAtEdge(value: string): boolean {
  return value.slice(0, value.length - value.trimStart().length).includes('\n') || value.slice(value.trimEnd().length).includes('\n');
}

function containerHead(
  node: PMNode,
  src: ContainerSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  childChain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
  marker: string | null,
): string {
  const type = node.type.name;
  const childPrefix = renderChain(childChain);
  const fresh = (): string => {
    switch (type) {
      case 'blockquote':
        return '> ';
      case 'alert':
        return `> [!${String(node.attrs['alertType']).toUpperCase()}]\n${childPrefix}`;
      case 'list_item':
        return `${marker ?? ctx.style.bullet} `;
      case 'task_item':
        return `${marker ?? ctx.style.bullet} [${node.attrs['checked'] ? 'x' : ' '}] `;
      case 'footnote_definition':
        return `[^${String(node.attrs['label'])}]: `;
      case 'details': {
        const open = node.attrs['open'] as string | null;
        const summary = node.attrs['summary'] as string | null;
        if (open) {
          const text = summaryText(open);
          if (text) return withPrefix(open.slice(0, text.from) + (summary ?? '') + open.slice(text.to), chain);
          return withPrefix(summary !== null ? `${open}\n<summary>${summary}</summary>` : open, chain);
        }
        return withPrefix(summary !== null ? `<details>\n<summary>${summary}</summary>` : '<details>', chain);
      }
      default:
        return '';
    }
  };
  if (!src) return fresh();
  const srcType = src.pm.type.name;
  let head = orig(ctx, abs, 0, src.headTo);
  const reprefix = (s: string): string => (sameChain(chain, srcChain) ? s : reprefixBytes(s, srcChain, chain));
  switch (type) {
    case 'blockquote':
      if (srcType === 'alert' && src.alertMarker) return reprefix(orig(ctx, abs, 0, src.alertMarker.from));
      if (srcType !== 'blockquote') return fresh();
      return reprefix(head);
    case 'alert': {
      const t = String(node.attrs['alertType']).toUpperCase();
      if (srcType === 'blockquote') return reprefix(head) + `[!${t}]\n${childPrefix}`;
      if (srcType !== 'alert' || !src.alertMarker) return fresh();
      const before = orig(ctx, abs, 0, src.alertMarker.from);
      const markerText = orig(ctx, abs, src.alertMarker.from, src.alertMarker.to);
      const after = orig(ctx, abs, src.alertMarker.to, src.headTo);
      const want = `[!${t}]`;
      return reprefix(before + (markerText.toUpperCase() === want ? markerText : want) + after);
    }
    case 'list_item':
    case 'task_item': {
      if (srcType !== 'list_item' && srcType !== 'task_item') return fresh();
      if (src.marker && marker !== null) {
        const old = head.slice(src.marker.from, src.marker.to);
        if (old !== marker) head = head.slice(0, src.marker.from) + marker + head.slice(src.marker.to);
      }
      const shift = src.marker && marker !== null ? marker.length - (src.marker.to - src.marker.from) : 0;
      if (type === 'task_item') {
        const want = node.attrs['checked'] ? 'x' : ' ';
        if (src.checkbox) {
          const cf = src.checkbox.from + shift;
          const box = head.slice(cf, cf + 3);
          const ok = want === 'x' ? box === '[x]' || box === '[X]' : box === '[ ]';
          if (!ok) head = head.slice(0, cf) + `[${want}]` + head.slice(cf + 3);
        } else {
          if (!/[ \t]$/.test(head)) head += ' ';
          head += `[${want}] `;
        }
      } else if (src.checkbox) {
        const cf = src.checkbox.from + shift;
        let end = cf + 3;
        if (head[end] === ' ' || head[end] === '\t') end++;
        head = head.slice(0, cf) + head.slice(end);
      }
      return reprefix(head);
    }
    case 'footnote_definition': {
      if (srcType !== 'footnote_definition') return fresh();
      const label = String(node.attrs['label']);
      if (src.label && head.slice(src.label.from, src.label.to) !== label) head = head.slice(0, src.label.from) + label + head.slice(src.label.to);
      return reprefix(head);
    }
    case 'details': {
      if (srcType !== 'details') return fresh();
      const sameOpen = node.attrs['open'] === src.pm.attrs['open'] && node.attrs['summary'] === src.pm.attrs['summary'];
      return sameOpen ? reprefix(head) : fresh();
    }
    default:
      return fresh();
  }
}

function containerTail(
  node: PMNode,
  src: ContainerSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
): string {
  if (node.type.name === 'details') {
    const close = (node.attrs['close'] as string | null) ?? '</details>';
    if (src && src.pm.type.name === 'details' && src.pm.attrs['close'] === close) {
      const t = orig(ctx, abs, src.tailFrom, src.to - src.from);
      return sameChain(chain, srcChain) ? t : reprefixBytes(t, srcChain, chain);
    }
    return withPrefix(close, chain);
  }
  if (!src || familyOf(src.pm.type.name) !== familyOf(node.type.name)) return '';
  const t = orig(ctx, abs, src.tailFrom, src.to - src.from);
  return sameChain(chain, srcChain) ? t : reprefixBytes(t, srcChain, chain);
}

function printContainer(
  node: PMNode,
  src: ContainerSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
  marker: string | null,
  tight: boolean,
  partial = false,
): string {
  const type = node.type.name;
  const markerWidth = marker?.length ?? (type === 'list_item' || type === 'task_item' ? 1 : 0);
  const childChain = childChainOf(node, src, chain, markerWidth);
  const srcChildChain = src ? src.chain : childChain;
  let head = containerHead(node, src, abs, chain, childChain, srcChain, ctx, marker);
  const tail = containerTail(node, src, abs, chain, srcChain, ctx);
  const srcs = src ? src.children : [];
  const pairs = alignChildren(node, srcs);
  // The fallback for a container that did not validate (`partial`): a child that changed is printed fresh as a new one;
  // the other children keep their bytes and the gaps between them. The gaps next to a changed child keep their bytes
  // when they are blank lines only (`wasIdx`: the index of its source), else they are written anew.
  const wasIdx: (number | undefined)[] = [];
  if (partial)
    pairs.forEach((p, k) => {
      if (p.idx >= 0 && srcs[p.idx]!.pm !== p.pm) {
        wasIdx[k] = p.idx;
        p.idx = -1;
      }
    });
  const newCtx: BlockPrintCtx = partial ? { ...ctx, mode: 'fresh' } : ctx;
  /** The end of child `i`'s source, without the blank lines a list printed fresh no longer ends with (`fresh`). */
  const srcEnd = (i: number, fresh: boolean): number => {
    const sp = srcs[i]!;
    const run = fresh && sp.kind === 'list' ? /(?:\n[ \t>]*)+$/.exec(orig(ctx, abs, sp.from, sp.to)) : null;
    return run ? sp.to - run[0].length : sp.to;
  };
  const details = type === 'details';
  const prefix = renderChain(childChain);
  const blank = blankPrefix(childChain);
  const synthGap = (next: PMNode, nextText: string, prevText: string, afterParagraph = prevChild?.type.name === 'paragraph'): string => {
    // In a tight list a blank line between the blocks of an item would make the list loose: blocks that can
    // interrupt the previous one follow it directly (validation catches the rest). A list right after a paragraph
    // only can when its first item has content and, numbered, starts at 1 (CommonMark); any other list would be read
    // as more lines of the paragraph, so it gets the blank line (the list becomes loose: a correction, Q-09).
    const list = next.type.name === 'bullet_list' || next.type.name === 'ordered_list';
    if (
      (type === 'list_item' || type === 'task_item') &&
      tight &&
      ((list && (!afterParagraph || listInterruptsParagraph(nextText))) || interrupts(nextText, prevText))
    )
      return '\n' + prefix;
    // Two lists with different markers need no blank line (in a block quote, the parser would make the first one
    // loose).
    if (prevChild && prevChild.type === next.type && (next.type.name === 'bullet_list' || next.type.name === 'ordered_list')) return '\n' + prefix;
    if (
      (type === 'blockquote' || type === 'alert') &&
      prevChild &&
      (prevChild.type.name === 'bullet_list' || prevChild.type.name === 'ordered_list') &&
      interrupts(nextText, prevText)
    )
      return '\n' + prefix;
    // The previous block's bytes may already end with a blank line (a list in a block quote owns the `>` line after
    // it): one blank line is enough.
    const nl = prevText.lastIndexOf('\n');
    if (nl >= 0 && /^[ \t>]*$/.test(prevText.slice(nl + 1))) return '\n' + prefix;
    return '\n' + blank + '\n' + prefix;
  };
  let out = '';
  let prevIdx = -2;
  let prevK = -1;
  let first = true;
  let lastIdx = -2;
  let prevText = '';
  let prevChild: PMNode | null = null;
  let lastTail = '';
  // The previous child is a list whose bytes run on to the line of the block after it in the source (`> - a\n>\n> `
  // before `> * b`): the start of that line (`\n> `).
  let runOn = '';
  const reprefix = (t: string): string =>
    sameChain(childChain, srcChildChain) && sameChain(chain, srcChain) ? t : reprefixBytes(t, srcChildChain, childChain);
  // The child before the previous one, when it is a list of the previous one's type (it touches it).
  let prevPrevText: string | null = null;
  // Each child's print before its marker is chosen (a list's marker is chosen against the next child's).
  const prints: (string | undefined)[] = [];
  const printChild = (k: number): string => {
    const { pm: child, idx } = pairs[k]!;
    const cs = idx >= 0 ? srcs[idx]! : null;
    return (prints[k] ??= cs
      ? printBlock(child, cs, abs + cs.from, childChain, srcChildChain, ctx)
      : printBlock(child, null, 0, childChain, childChain, newCtx));
  };
  /**
   * The next child that prints something when it is a list of the type of `child` (they touch): its print, and whether
   * it is the user's untouched list (its bytes as they are).
   */
  const listNext = (k: number, child: PMNode): { text: string; untouched: boolean } | null => {
    for (let j = k + 1; j < pairs.length; j++) {
      const { pm, idx } = pairs[j]!;
      if (isEmptyParagraph(pm)) continue;
      return pm.type === child.type ? { text: printChild(j), untouched: idx >= 0 && srcs[idx]!.pm === pm } : null;
    }
    return null;
  };
  /** `node` printed with the marker of `alt` (an existing list keeps its bytes but the markers). */
  const remarked = (alt: { node: PMNode; ctx: BlockPrintCtx }, cs: SrcNode | null): string =>
    cs
      ? printBlock(alt.node, cs, abs + cs.from, childChain, srcChildChain, alt.ctx)
      : printBlock(alt.node, null, 0, childChain, childChain, { ...alt.ctx, mode: newCtx.mode });
  let prevCs: SrcNode | null = null;
  for (let k = 0; k < pairs.length; k++) {
    const { pm: child, idx } = pairs[k]!;
    const cs = idx >= 0 ? srcs[idx]! : null;
    let s = printChild(k);
    if (s === '' && isEmptyParagraph(child)) continue;
    const list = child.type.name === 'bullet_list' || child.type.name === 'ordered_list';
    // The lists of the same type that touch this one (before it, as printed, and after it): it must not share their
    // marker, or they merge. As at the top level, the later of two such lists takes another marker, avoiding the lists
    // on both sides (the one after it is often the user's untouched list, which keeps its marker); an edited list takes
    // one in front of an untouched list.
    const before = list && prevChild && prevChild.type === child.type ? prevText : null;
    const next = list ? listNext(k, child) : null;
    const after = next?.text ?? null;
    const around = [before, after].filter((t): t is string => t !== null);
    const untouched = !!cs && cs.pm === child;
    if (
      list &&
      ((before !== null && sharesListMarker(child, s, [before])) || (after !== null && next!.untouched && !untouched && sharesListMarker(child, s, [after])))
    ) {
      // A new list, or the rest of a split list (its paragraph emptied again), gets another marker.
      const alt = listWithOtherMarker(child, s, around, ctx);
      if (alt) s = remarked(alt, cs);
      else if (before !== null && prevChild) {
        // Every marker is taken (ordered lists have two): the list before it takes another one, as at the top level.
        const pAlt = listWithOtherMarker(prevChild, before, prevPrevText === null ? [s] : [prevPrevText, s], ctx);
        if (pAlt) {
          const t = remarked(pAlt, prevCs);
          out = out.slice(0, out.length - before.length) + t;
          prevText = t;
        }
      }
    } else if (list && cs && listMarkerMoved(child, s)) {
      // A list written with another marker to stay apart from a neighbour list (the rest of a split list) gets its own
      // back once it no longer shares it with a list that touches it (text typed between them), as the printer's pass
      // 3d does at the top level: its untouched lines read as they did before the split (FR-EDIT-02). A copy prints
      // from its source.
      const own = printBlock(child.type.create(child.attrs, child.content, child.marks), cs, abs + cs.from, childChain, srcChildChain, ctx);
      if (!around.length || !sharesListMarker(child, own, around)) s = own;
    }
    // A new `---` rule right under a paragraph of a tight item would be a setext underline.
    if (!cs && tight && child.type.name === 'horizontal_rule' && s.startsWith('-') && (type === 'list_item' || type === 'task_item')) s = '***';
    if (first) {
      // `partial`: the bytes between the container's head and its changed first child.
      const headGap =
        wasIdx[k] === 0 && src && !isPhantom(srcs[0]!) ? gapBytes(ctx, abs, src.headTo, srcs[0]!.from, chain, srcChain, childChain, srcChildChain) : null;
      if (type === 'task_item' && child.type.name !== 'paragraph') {
        // A task item without text (its paragraph emptied in front of a sub-task): on the marker line the next block
        // would be its text (`- [ ] - [x] b` is a task "- [x] b"). Its head goes on a line of its own, where it reads as
        // the text "[ ]" as an empty task item does (no GFM encoding), and the block follows as after a paragraph,
        // with the line break the emptied text had in front of it.
        head = trimTrailing(head, ' \t');
        const text = cs && idx > 0 ? srcs[idx - 1]! : null;
        // Its bytes as they are: the "[ ]" line is the head of a task item read from such bytes (its checkbox ends it).
        const boxed = !!cs && !!src?.checkbox && src.checkbox.to === src.headTo && srcs.slice(0, idx).every(isPhantom);
        let gap =
          text && text.kind === 'text' && !isPhantom(text)
            ? gapBytes(ctx, abs, text.to, cs!.from, chain, srcChain, childChain, srcChildChain)
            : boxed
              ? gapBytes(ctx, abs, src!.headTo, cs!.from, chain, srcChain, childChain, srcChildChain)
              : null;
        // That line is a paragraph to the parser (CommonMark 5.2): a list that cannot interrupt it (its first item
        // emptied, Enter at its start; `- [ ]\n  - ` makes "[ ]" a setext heading) gets the blank line it gets after
        // text, and in an item printed tight that blank line goes again once the list can follow the line.
        const cannot = list && !listInterruptsParagraph(s);
        if (gap !== null && (/\n[^\n]*\n/.test(gap) ? tight && !/\n[^\n]*\n/.test(synthGap(child, s, '[ ]', true)) : cannot)) gap = null;
        if (cannot && (gap === null || forcedBlank.has(cs!.pm))) forcedBlank.add(child);
        out += gap ?? synthGap(child, s, '[ ]', true);
      } else if (cs && idx === 0 && !isPhantom(cs) && src) out += gapBytes(ctx, abs, src.headTo, cs.from, chain, srcChain, childChain, srcChildChain);
      else if (headGap !== null && BLANK_ONLY.test(headGap)) out += headGap;
      else if (details) out += '\n' + blankPrefix(chain) + '\n' + renderChain(chain);
      if (type === 'list_item' && list && !out.includes('\n') && THEMATIC_BREAK.test(head + out + firstLine(s))) {
        // An item whose first block is a list whose first item has no text (`- - ` with an empty innermost item): on
        // the marker line the markers would be a thematic break (`- - - `, `* * * `), which wins over a list item, and
        // the lines after it an indented code block. The list starts on the next line instead (`-\n  - - `).
        head = trimTrailing(head, ' \t');
        out = '\n' + prefix;
      }
      // An item that starts with a blank line (its first block was moved to the next line, as above, when its text was
      // deleted in front of it) and gets text again: the text goes on the marker line (`- x\n  - - `), where it was. On
      // the next line it would leave the item a blank first line, and in a sub-list such an item cannot follow its
      // parent's text (the blank line in front of the sub-list would stay, and the parent list loose).
      if (type === 'list_item' && child.type.name === 'paragraph' && (!cs || isPhantom(cs)) && out === '' && head.includes('\n'))
        head = head.slice(0, head.indexOf('\n')).replace(/[ \t]+$/, '');
      // An alert's `[!NOTE]` line is a paragraph to the parser: a block right under it that would make it a setext
      // heading (a list that cannot interrupt a paragraph: an empty first item, Enter at the start of its first item; a
      // `---` rule, a `===` line) gets the blank line a list gets after a paragraph. It goes again once the block can
      // follow the line (the item has text), unless the user wrote it.
      if (type === 'alert') {
        const needsBlank = (list && !listInterruptsParagraph(s)) || SETEXT_UNDERLINE.test(s);
        if (needsBlank && !/\n[^\n]*\n/.test(head + out)) {
          const nl = head.lastIndexOf('\n');
          if (nl >= 0) head = head.slice(0, nl + 1) + blank + '\n' + head.slice(nl + 1);
          forcedBlank.add(child);
        } else if (cs && idx === 0 && out === '' && forcedBlank.has(cs.pm)) {
          if (needsBlank) forcedBlank.add(child);
          else head = head.replace(/\n[ \t>]*\n([^\n]*)$/, '\n$1');
        }
      }
      first = false;
    } else {
      const prev = prevIdx >= 0 ? srcs[prevIdx]! : null;
      // Empty lines between them in the source have no bytes (phantoms): the two blocks are next to each other there,
      // also once such a line is deleted (else a list's tail, which runs on to the next block's line, got another line).
      let gap =
        prev && cs && idx > prevIdx && srcs.slice(prevIdx + 1, idx).every(isPhantom) && !isPhantom(prev) && !isPhantom(cs)
          ? gapBytes(ctx, abs, prev.to, cs.from, chain, srcChain, childChain, srcChildChain)
          : null;
      // A task item read from its "[ ]" line (the checkbox ends its head) that gets its text again: the text goes on that
      // line, and the block after it keeps the line break that followed the line.
      if (
        gap === null &&
        cs &&
        !isPhantom(cs) &&
        type === 'task_item' &&
        !!src?.checkbox &&
        src.checkbox.to === src.headTo &&
        prevK === 0 &&
        prevChild?.type.name === 'paragraph' &&
        srcs.slice(0, idx).every(isPhantom)
      )
        gap = gapBytes(ctx, abs, src.headTo, cs.from, chain, srcChain, childChain, srcChildChain);
      // A list whose bytes end with the blank `>` line in front of this block (the innermost list of its last item owns
      // it in a block quote) and no longer do (its items printed anew: the list turned into the other kind): that line
      // stays in between.
      if (gap !== null && prev && prev.kind === 'list' && !/\n[ \t>]*$/.test(prevText)) {
        const blankRun = /(?:\n[ \t>]*)+$/.exec(orig(ctx, abs, prev.from, prev.to));
        if (blankRun) gap = gapBytes(ctx, abs, prev.to - blankRun[0].length, cs!.from, chain, srcChain, childChain, srcChildChain);
      }
      // A list that followed a paragraph on the next line and no longer can (an empty first item, Enter at the start of
      // its first item) would be read as more lines of the paragraph, or its `-` as a setext underline: it gets the
      // blank line a new list gets there, which goes again once the list can follow the paragraph (the item has text).
      if (gap !== null && list && prevChild?.type.name === 'paragraph') {
        const blankGap = /\n[^\n]*\n/.test(gap);
        if (!listInterruptsParagraph(s)) {
          if (!blankGap) gap = null;
          if (!blankGap || forcedBlank.has(cs!.pm)) forcedBlank.add(child);
        } else if (blankGap && forcedBlank.has(cs!.pm)) gap = '\n' + prefix;
      }
      // In an item printed tight a blank line between two blocks is one the printer had to write (the list became
      // loose by it, `forcedLoose`): it goes once the block can follow on the next line (the sub-item has text again).
      if (gap !== null && tight && (type === 'list_item' || type === 'task_item') && /\n[^\n]*\n/.test(gap)) {
        const g = synthGap(child, s, prevText);
        if (!/\n[^\n]*\n/.test(g)) gap = g;
      }
      // `partial`: the blank lines between a changed child and its neighbour stay (they belong to neither), unless the
      // printer wrote them.
      if (gap === null && (wasIdx[k] !== undefined || (prevK >= 0 && wasIdx[prevK] !== undefined))) {
        const pi = prevIdx >= 0 ? prevIdx : wasIdx[prevK];
        const ci = idx >= 0 ? idx : wasIdx[k];
        if (pi !== undefined && ci !== undefined && ci > pi && srcs.slice(pi + 1, ci).every(isPhantom) && !isPhantom(srcs[pi]!) && !isPhantom(srcs[ci]!)) {
          const g = gapBytes(ctx, abs, srcEnd(pi, prevIdx < 0), srcs[ci]!.from, chain, srcChain, childChain, srcChildChain);
          if (BLANK_ONLY.test(g) && /\n[^\n]*\n/.test(g) && !forcedBlank.has(srcs[ci]!.pm)) gap = g;
        }
      }
      // A list after a new list of its type (the rest of a list split by Enter twice, in front of the user's next list)
      // keeps the blank line it had in front of it in the source, as at the top level. In a container that line is in
      // the tail of the list before it (`> - b\n>\n> ` before `> * c`).
      if (
        gap === null &&
        list &&
        cs &&
        prevChild?.type === child.type &&
        !/\n[ \t>]*$/.test(prevText) &&
        !(tight && (type === 'list_item' || type === 'task_item'))
      ) {
        let j = idx - 1;
        while (j >= 0 && isPhantom(srcs[j]!)) j--;
        const sp = j >= 0 && j !== prevIdx ? srcs[j]! : null;
        if (sp) {
          const from = sp.kind === 'list' && sp.to - sp.from > sp.tailFrom ? sp.from + sp.tailFrom : sp.to;
          const g = gapBytes(ctx, abs, from, cs.from, chain, srcChain, childChain, srcChildChain);
          if (/^\n[^\n]*\n[^\n]*$/.test(g) && /^[ \t>]*$/.test(g.slice(1, g.indexOf('\n', 1)))) gap = g;
        }
      }
      // Another block follows such a list now (the list after it was joined into it, Backspace after Enter twice): it
      // starts on a line of its own, and the list ends where its own lines do (else that line stayed as an empty `> `).
      if (gap === null && runOn && out.endsWith(runOn)) {
        out = out.slice(0, out.length - runOn.length);
        prevText = prevText.slice(0, prevText.length - runOn.length);
      }
      let g = gap ?? synthGap(child, s, prevText);
      // A paragraph right after a list whose last item has text now (an empty item typed into, an item that lost the
      // blank line its sub-list had after it) would be a lazy continuation line of that item: it gets the blank line
      // that separates them. Not after an empty item, which ends the list where it is.
      if (
        child.type.name === 'paragraph' &&
        (prevChild?.type.name === 'bullet_list' || prevChild?.type.name === 'ordered_list') &&
        !(prevCs && prevCs.pm === prevChild) &&
        !/\n[^\n]*\n/.test(g) &&
        !/(?:^|\n)[ \t>]*$/.test(prevText) &&
        !/^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]*$/.test(prevText.slice(prevText.lastIndexOf('\n') + 1))
      )
        g = '\n' + blank + g;
      out += g;
    }
    out += s;
    prevIdx = idx;
    prevK = k;
    lastIdx = idx;
    prevPrevText = before !== null ? prevText : null;
    prevText = s;
    prevChild = child;
    prevCs = cs;
    // In a container a list's bytes run on to the next block's line (`> - a\n> ` before `> * b`): that tail. The bytes
    // can also be the tail of the innermost list of its last item (`> - a\n>   - b\n> ` before `> > q`).
    lastTail = cs && cs.kind === 'list' && cs.to - cs.from > cs.tailFrom ? reprefix(orig(ctx, abs + cs.from, cs.tailFrom, cs.to - cs.from)) : '';
    const run = cs && cs.kind === 'list' && abs + cs.to < ctx.text.length && ctx.text.charCodeAt(abs + cs.to) !== 10 ? /\n[ \t>]*$/.exec(s) : null;
    runOn = run ? run[0] : '';
  }
  // The list was followed by a block that is gone (a list joined into it, a deleted paragraph): it is the last block
  // now, and its tail would leave the line of that block behind as an empty one (`> - c\n> `).
  if (lastTail && lastIdx >= 0 && srcs.slice(lastIdx + 1).some((c) => !isPhantom(c)) && out.endsWith(lastTail))
    out = out.slice(0, out.length - lastTail.length);
  if (!first) {
    const lastSrc = lastIdx >= 0 ? srcs[lastIdx] : undefined;
    // `partial`: the bytes between a changed last child and the container's tail.
    const lastWas = prevK >= 0 ? wasIdx[prevK] : undefined;
    const tailGap =
      src && lastWas === srcs.length - 1 && !isPhantom(srcs[lastWas]!)
        ? gapBytes(ctx, abs, srcEnd(lastWas, true), src.tailFrom, chain, srcChain, childChain, srcChildChain)
        : null;
    if (src && lastSrc && lastIdx === srcs.length - 1 && !isPhantom(lastSrc))
      out += gapBytes(ctx, abs, lastSrc.to, src.tailFrom, chain, srcChain, childChain, srcChildChain);
    else if (tailGap !== null && BLANK_ONLY.test(tailGap)) out += tailGap;
    else if (details) out += '\n' + blankPrefix(chain) + '\n' + renderChain(chain);
    if (out !== '' && /\S$/.test(head) && !details && type !== 'blockquote' && type !== 'alert' && !out.startsWith('\n')) head += ' ';
  } else if (details) {
    // An empty body: the opening and closing tags still need a blank line between them, or they are one HTML
    // block (a raw block, not a details group).
    out = '\n' + blankPrefix(chain) + '\n' + renderChain(chain);
  } else if (type === 'task_item') {
    // An empty task item has no GFM encoding (`- [ ]` is a list item showing "[ ]"). Without the trailing space the
    // text typed into it later replaces "[ ]" and the head gets its own `[ ] `, so no stray space trails the text.
    head = trimTrailing(head, ' \t');
  } else if (type === 'list_item' && head.includes('\n')) {
    // An item that has nothing left of the block that started on the line after its marker (`-\n  foo` with its text
    // deleted, Enter in the empty text in front of a sub-list that starts there): it ends on its marker line. The line
    // break and indent in front of that block would be a blank line of the item, and the list would be loose by it.
    head = head.slice(0, head.indexOf('\n'));
  }
  return head + out + tail;
}

/** A first line that turns the paragraph line above it into a setext heading (`---`, `===`). */
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*(?:\n|$)/;

/** A line that is a thematic break (CommonMark: it wins over a list item, `- - -`). */
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** Bytes between two blocks that are line breaks and container prefixes only. */
const BLANK_ONLY = /^[ \t>]*(?:\n[ \t>]*)*$/;

function firstLine(s: string): string {
  const nl = s.indexOf('\n');
  return nl < 0 ? s : s.slice(0, nl);
}

/**
 * Blocks in front of which the printer wrote a blank line that the user did not (a list whose first item is empty
 * cannot follow a paragraph or an alert's `[!NOTE]` line on the next line). Edit-time state by node identity, as
 * `forcedTight` is: the bytes keep no trace, so after undo and redo or reopening such a line is the user's. The line
 * goes again once the block can follow on the next line (the item has text); while it cannot, the node printed in its
 * place keeps the note.
 */
const forcedBlank = new WeakSet<PMNode>();

/** Notes that the printer wrote the blank line in front of `node` ({@link forcedBlank}). */
export function noteForcedBlankLine(node: PMNode): void {
  forcedBlank.add(node);
}

/** Did the printer write the blank line in front of `node` ({@link forcedBlank})? */
export function forcedBlankLine(node: PMNode): boolean {
  return forcedBlank.has(node);
}

/**
 * The number an item of an ordered list had in the source of a list it left (the rest of a list split by Enter twice,
 * an item indented into a sub-list). Edit-time state by node identity, as {@link forcedBlank} is: the item keeps that
 * number in the list it joins (Backspace joins the rest of the split list again), so the numbers the user wrote (all
 * `1.`, or not counting up) come back instead of being counted anew (FR-EDIT-02).
 */
const itemNumbers = new WeakMap<PMNode, number>();

function isPhantom(s: SrcNode): boolean {
  return s.kind === 'text' && s.phantom === true;
}

/**
 * Can a block printed as `next` follow the block printed as `prev` on the next line, without a blank line between
 * them (a tight list item holding several blocks)? ATX headings, fences, `***`/`___` rules and block quotes interrupt
 * a paragraph; a quote right after a quote would continue it. A wrong guess is caught by validation.
 */
function interrupts(next: string, prev: string): boolean {
  const nl = next.indexOf('\n');
  const line = nl < 0 ? next : next.slice(0, nl);
  if (/^#{1,6}(?:[ \t]|$)/.test(line) || /^(?:`{3,}(?!.*`)|~{3,})/.test(line) || /^([*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return true;
  if (line.startsWith('>')) return !prev.startsWith('>');
  // After a one-line ATX heading or rule, or a closed fence, any block starts on the next line.
  if (!/^[ \t]/.test(line)) {
    if (prev.indexOf('\n') < 0 && (/^#{1,6}(?:[ \t]|$)/.test(prev) || /^([*_-])(?:[ \t]*\1){2,}[ \t]*$/.test(prev))) return true;
    const f = /^(`{3,}|~{3,})/.exec(prev);
    if (f && prev.indexOf('\n') > 0) {
      const last = prev.slice(prev.lastIndexOf('\n') + 1).trim();
      if (last.startsWith(f[1]!) && /^(`+|~+)$/.test(last) && last[0] === f[1]![0]) return true;
    }
  }
  return false;
}

/**
 * Does `node`, a list printed as `text`, start with the same marker (`-`/`*`/`+`, `.`/`)`) as one of `neighbours` (the
 * texts of the lists of the same type that touch it)? Then it would merge with that list.
 */
export function sharesListMarker(node: PMNode, text: string, neighbours: readonly string[]): boolean {
  const re = listMarkerRe(node);
  const a = re?.exec(text)?.[1];
  return !!re && !!a && neighbours.some((n) => re.exec(n)?.[1] === a);
}

/**
 * Is `node`, a list printed as `text`, written with another marker than its own (its `bullet` / `delimiter`
 * attribute)? It got one from {@link listWithOtherMarker} to stay apart from a neighbour list (the rest of a list
 * split by an empty paragraph).
 */
export function listMarkerMoved(node: PMNode, text: string): boolean {
  const own = node.attrs[node.type.name === 'bullet_list' ? 'bullet' : 'delimiter'] as string | null | undefined;
  const written = own ? listMarkerRe(node)?.exec(text)?.[1] : undefined;
  return !!written && written !== own;
}

/** The first marker of a printed list (`-`/`*`/`+` or `.`/`)`) is group 1; `null` for other nodes. */
function listMarkerRe(node: PMNode): RegExp | null {
  const type = node.type.name;
  return type === 'bullet_list' ? /^[ \t]*([-*+])/ : type === 'ordered_list' ? /^[ \t]*\d{1,9}([.)])/ : null;
}

/**
 * `node`, a list printed as `text`, with another marker (`-`/`*`/`+`, `.`/`)`) when its first marker equals the first
 * marker of one of its `neighbours` (lists of the same type and marker that touch merge into one list), else `null`
 * (also when every marker is taken).
 */
export function listWithOtherMarker(
  node: PMNode,
  text: string,
  neighbours: readonly string[],
  ctx: BlockPrintCtx,
): { node: PMNode; ctx: BlockPrintCtx } | null {
  const type = node.type.name;
  const re = listMarkerRe(node);
  if (!re || !sharesListMarker(node, text, neighbours)) return null;
  const a = re.exec(text)?.[1];
  const taken = new Set(neighbours.map((n) => re.exec(n)?.[1]));
  const free = (type === 'bullet_list' ? ['-', '*', '+'] : ['.', ')']).filter((m) => m !== a && !taken.has(m));
  if (!free.length) return null;
  if (type === 'bullet_list') {
    const bullet = free[0] as '-' | '*' | '+';
    return { node: node.type.create({ ...node.attrs, bullet }, node.content, node.marks), ctx: { ...ctx, style: { ...ctx.style, bullet } } };
  }
  const delimiter = free[0] as '.' | ')';
  return {
    node: node.type.create({ ...node.attrs, delimiter }, node.content, node.marks),
    ctx: { ...ctx, style: { ...ctx.style, orderedDelimiter: delimiter } },
  };
}

function gapBytes(
  ctx: BlockPrintCtx,
  abs: number,
  from: number,
  to: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  childChain: readonly PrefixPart[],
  srcChildChain: readonly PrefixPart[],
): string {
  const g = orig(ctx, abs, from, to);
  if (sameChain(childChain, srcChildChain) && sameChain(chain, srcChain)) return g;
  return reprefixBytes(g, srcChildChain, childChain);
}

function printList(node: PMNode, src: ListSrc | null, abs: number, chain: readonly PrefixPart[], srcChain: readonly PrefixPart[], ctx: BlockPrintCtx): string {
  const ordered = node.type.name === 'ordered_list';
  const srcs = src ? src.children : [];
  const pairs = alignChildren(node, srcs);
  const origList = src && src.pm.type.name === node.type.name ? src : null;
  const firstMarker =
    origList && srcs[0] ? ctx.text.slice(abs + srcs[0].from + (srcs[0].marker?.from ?? 0), abs + srcs[0].from + (srcs[0].marker?.to ?? 1)) : null;
  let bullet = styleAttr(node, 'bullet', ctx) ?? (firstMarker && !ordered ? firstMarker : null) ?? ctx.style.bullet;
  if (!ordered && !['-', '*', '+'].includes(bullet)) bullet = ctx.style.bullet;
  const delim = styleAttr(node, 'delimiter', ctx) ?? (firstMarker && ordered ? firstMarker.slice(-1) : null) ?? ctx.style.orderedDelimiter;
  const start = (node.attrs['start'] as number) ?? 1;
  const numbers = origList ? srcs.map((s) => s.marker?.number ?? null) : [];
  const sameNumbers = numbers.length > 1 && numbers.every((n) => n === numbers[0]);
  // Items that leave this list (the rest of a list split by Enter twice, an item indented) take their number along,
  // unless the list counts up (then the list they join numbers them on, `5. c` after `3. a` becomes `4. c`).
  if (ordered && origList && ctx.mode !== 'format') {
    const counting = numbers.every((n, k) => k === 0 || (n !== null && numbers[k - 1] !== null && n === numbers[k - 1]! + 1));
    const kept = new Set<PMNode>();
    node.forEach((c) => void kept.add(c));
    for (const s of srcs) {
      if (kept.has(s.pm)) continue;
      const n = s.marker?.number;
      if (counting || n === null || n === undefined) itemNumbers.delete(s.pm);
      else itemNumbers.set(s.pm, n);
    }
  }
  const tight = node.attrs['tight'] !== false;
  const tightChanged = origList ? (origList.pm.attrs['tight'] !== false) !== tight : false;
  // A list that is loose only by the blank lines the printer had to write in it (a correction) prints its items tight
  // wherever their blocks allow: those blank lines go once nothing needs them, and no new item gets one (FR-EDIT-02).
  // A loose list printed tight because none of its blank lines could be written (`forcedTight`) writes one again
  // wherever it can: the blank line in front of a block of an emptied paragraph's item once the paragraph has text.
  const tightGaps = (tight && node.attrs['forcedTight'] !== true) || node.attrs['forcedLoose'] === true;
  // A list loose only by a blank line inside an item (`- a\n\n  more\n- b`) has none between its items: an item that
  // joins it (a new one, the rest of the list after Backspace) gets none either, as the user wrote them.
  const itemsTight =
    !tightChanged && origList !== null && srcs.length > 1 && srcs.every((s, k) => k === 0 || !/\n[^\n]*\n/.test(orig(ctx, abs, srcs[k - 1]!.to, s.from)));
  const prefix = renderChain(chain);
  const looseGap = '\n' + blankPrefix(chain) + '\n' + prefix;
  const synthGap = tightGaps || itemsTight ? '\n' + prefix : looseGap;
  // Splitting an item of such a list (Enter at the start of its second paragraph) moves its blank line in between the
  // two items: the new item that takes the item's later blocks keeps the gap those blocks had to its earlier ones, and
  // the list stays loose as written (FR-EDIT-02). The split leaves an empty paragraph in the item, which prints nothing.
  const splitGap = (prev: ContainerSrc | null, prevItem: PMNode | null): boolean => {
    if (tightGaps || !itemsTight || !prev || !prevItem) return false;
    let m = 0;
    prevItem.forEach((c) => {
      if (!isEmptyParagraph(c)) m++;
    });
    const a = prev.children[m - 1];
    const b = prev.children[m];
    return m > 0 && !!a && !!b && /\n[^\n]*\n/.test(orig(ctx, abs + prev.from, a.to, b.from));
  };
  let out = src && src.headTo > 0 ? orig(ctx, abs, 0, src.headTo) : '';
  let prevIdx = -2;
  let prevItem: PMNode | null = null;
  let prevNumber = start - 1;
  let carry = '';
  pairs.forEach(({ pm: item, idx }, i) => {
    const cs = idx >= 0 && origList ? srcs[idx]! : null;
    let marker: string;
    if (ordered) {
      // Only the first number means something (the start); existing items keep theirs, also those that come from
      // another list (the rest of a split list, joined again by Backspace: `1. a\n1. b` stays as written), new ones
      // continue the list's numbering pattern (all equal, or counting up).
      let num: number;
      const moved = cs || ctx.mode === 'format' ? undefined : itemNumbers.get(item);
      if (i === 0) num = start;
      else if (cs && cs.marker?.number !== null && cs.marker?.number !== undefined) num = cs.marker.number;
      else if (moved !== undefined) num = moved;
      else num = sameNumbers ? prevNumber : prevNumber + 1;
      prevNumber = num;
      marker = `${num}${delim}`;
    } else marker = bullet;
    const s = printContainerItem(item, cs, cs ? abs + cs.from : 0, chain, srcChain, ctx, marker, tightGaps);
    if (i > 0) {
      const prev = prevIdx >= 0 ? srcs[prevIdx]! : null;
      if (!tightChanged && prev && cs && idx === prevIdx + 1) out += gapBytes(ctx, abs, prev.to, cs.from, chain, srcChain, chain, srcChain);
      else {
        // In a block quote the blank `>` line after a list belongs to its innermost last list (`> * c\n>   - d\n>`
        // before `> p`): an item added after that one leaves it at the end of the list, where it separates the list from
        // the next block. In front of the new item it would make the list loose, and the next block would follow the
        // list without one.
        const run = prev && prevIdx === srcs.length - 1 ? /(?:\n[ \t]*>[ \t>]*)+$/.exec(out) : null;
        if (run && !carry) {
          carry = run[0];
          out = out.slice(0, out.length - carry.length);
        }
        out += !cs && splitGap(prev, prevItem) ? looseGap : synthGap;
      }
    }
    out += s;
    prevIdx = cs ? idx : -2;
    prevItem = item;
  });
  if (src && src.to - src.from > src.tailFrom) {
    const t = orig(ctx, abs, src.tailFrom, src.to - src.from);
    out += sameChain(chain, srcChain) ? t : reprefixBytes(t, srcChain, chain);
  } else if (carry && !/\n[ \t>]*$/.test(out)) out += carry;
  return out;
}

function printContainerItem(
  item: PMNode,
  src: ContainerSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
  marker: string,
  tight: boolean,
): string {
  if (ctx.mode === 'fresh' || ctx.mode === 'format') src = null;
  if (src && item === src.pm && sameChain(chain, srcChain)) {
    const old = src.marker ? ctx.text.slice(abs + src.marker.from, abs + src.marker.to) : marker;
    if (old === marker) return orig(ctx, abs, 0, src.to - src.from);
  }
  return printContainer(item, src, abs, chain, srcChain, ctx, marker, tight);
}

// --- code -------------------------------------------------------------------------------------------------------

function fenceFor(value: string, wanted: string): string {
  const ch = wanted[0] === '~' ? '~' : '`';
  let longest = 0;
  // Only a line that is nothing but a fence (no info string) can close the block.
  const re = ch === '`' ? /^ {0,3}(`{3,})[ \t]*$/gm : /^ {0,3}(~{3,})[ \t]*$/gm;
  for (const m of value.matchAll(re)) longest = Math.max(longest, m[1]!.length);
  return ch.repeat(Math.max(wanted.length, 3, longest + 1));
}

function infoOf(node: PMNode): string {
  switch (node.type.name) {
    case 'mermaid':
      return String(node.attrs['info'] || 'mermaid');
    case 'math_block':
      return 'math';
    default:
      return String(node.attrs['info'] ?? '');
  }
}

function printCode(node: PMNode, src: LeafSrc | null, abs: number, chain: readonly PrefixPart[], srcChain: readonly PrefixPart[], ctx: BlockPrintCtx): string {
  const value = node.textContent;
  const prefix = renderChain(chain);
  const blank = blankPrefix(chain);
  const dollar = node.type.name === 'math_block' && node.attrs['syntax'] === 'dollar';
  const code = src?.code ?? null;
  const sameKind = src ? src.pm.type.name === node.type.name && (node.type.name !== 'math_block' || src.pm.attrs['syntax'] === node.attrs['syntax']) : false;
  const chainSame = sameChain(chain, srcChain);
  const lineOut = (l: string, indent: string): string => (l === '' ? blank : prefix + indent + l);
  // Unchanged content and info (new node identity only): the original bytes.
  if (
    src &&
    code &&
    sameKind &&
    chainSame &&
    value === code.value &&
    infoOf(node) === infoOf(src.pm) &&
    (node.attrs['fence'] ?? null) === (src.pm.attrs['fence'] ?? null)
  ) {
    return orig(ctx, abs, 0, src.to - src.from);
  }
  if (dollar) {
    if (code && sameKind && code.open === null && value.indexOf('\n') < 0 && !value.includes('$$')) return '$$' + value + '$$';
    if (code && sameKind && code.open && code.close && chainSame && !/^\s*\$\$\s*$/m.test(value)) {
      const open = orig(ctx, abs, code.open.from, code.open.to);
      const close = orig(ctx, abs, code.close.from, code.close.to);
      return open + printLines(ctx, abs, code, value, prefix, blank, '', chainSame) + close;
    }
    // `$$` display math is paragraph syntax: lines that start a block (or blank lines) break it; the whole-block
    // reprint then uses a ```` ```math ```` fence, which means the same.
    const unsafe = value.includes('$$') || value.split('\n').some((l) => /^\s*$/.test(l) || /^ {0,3}(?:[>#*+\-=|`~<]|\d{1,9}[.)])/.test(l));
    if (!((ctx.mode === 'fresh' || ctx.mode === 'format') && unsafe))
      return (
        '$$\n' +
        (value === ''
          ? ''
          : value
              .split('\n')
              .map((l) => lineOut(l, ''))
              .join('\n') + '\n') +
        prefix +
        '$$'
      );
    const f = fenceFor(value, '```');
    return (
      f +
      'math' +
      (value === ''
        ? ''
        : '\n' +
          value
            .split('\n')
            .map((l) => lineOut(l, ''))
            .join('\n')) +
      '\n' +
      prefix +
      f
    );
  }
  const info = infoOf(node);
  const origInfo = src ? infoOf(src.pm) : null;
  if (code && sameKind && code.fence === null && chainSame && value !== '' && !blankLineAtEdge(value) && value.trim() !== '' && origInfo === info) {
    // Indented code stays indented.
    return printLines(ctx, abs, code, value, prefix, blank, '    ', chainSame, true);
  }
  let wanted = styleAttr(node, 'fence', ctx) ?? code?.fence ?? ctx.style.fence ?? '```';
  // A backtick fence cannot have a backtick in its info string.
  if (info.includes('`') && wanted[0] !== '~') wanted = '~~~';
  const fence = fenceFor(value, wanted);
  const canReuse = code && sameKind && code.fence === fence && code.open && chainSame;
  const open = canReuse && origInfo === info ? orig(ctx, abs, code.open!.from, code.open!.to) : ' '.repeat(canReuse ? code.indent : 0) + fence + info;
  const close = canReuse && code.close ? orig(ctx, abs, code.close.from, code.close.to) : '\n' + prefix + fence;
  if (canReuse) return open + printLines(ctx, abs, code, value, prefix, blank, '', chainSame) + close;
  return (
    open +
    (value === ''
      ? ''
      : '\n' +
        value
          .split('\n')
          .map((l) => lineOut(l, ''))
          .join('\n')) +
    close
  );
}

/** Content lines: unchanged lines keep their bytes (prefix included), changed lines are printed. */
function printLines(
  ctx: BlockPrintCtx,
  abs: number,
  code: NonNullable<LeafSrc['code']>,
  value: string,
  prefix: string,
  blank: string,
  indent: string,
  chainSame: boolean,
  noLeadingNewline = false,
): string {
  const oldLines = code.lines.length || code.value === '' ? code.value.split('\n') : null;
  const newLines = value === '' ? [] : value.split('\n');
  const oldSrc = code.lines;
  const parts: string[] = [];
  if (oldLines && oldSrc.length === oldLines.length && chainSame) {
    const match = diffKeys(oldLines, newLines);
    for (let j = 0; j < newLines.length; j++) {
      const k = match[j]!;
      if (k >= 0) {
        const l = oldSrc[k]!;
        const lineStart = ctx.text.lastIndexOf('\n', abs + l.from - 1) + 1;
        parts.push(ctx.text.slice(lineStart, abs + l.to));
      } else parts.push(newLines[j] === '' ? blank : prefix + indent + newLines[j]);
    }
  } else for (const l of newLines) parts.push(l === '' ? blank : prefix + indent + l);
  if (noLeadingNewline) {
    const s = parts.join('\n');
    // The first line of an indented code block starts at the block start (no prefix of its own).
    return s.startsWith(prefix) ? s.slice(prefix.length) : s;
  }
  return parts.length ? '\n' + parts.join('\n') : '';
}

// --- tables -----------------------------------------------------------------------------------------------------

function cellText(cell: PMNode, src: CellSrc | null, abs: number, ctx: BlockPrintCtx, chain: readonly PrefixPart[], srcChain: readonly PrefixPart[]): string {
  const inl = printInline(cell, src && !src.phantom ? src : null, null, inlineCtx(ctx, abs, chain, srcChain, 'cell'));
  return inl.out;
}

function delimCell(align: string | null, cellWidth: number): string {
  const w = Math.max(3, cellWidth);
  switch (align) {
    case 'left':
      return ':' + '-'.repeat(w - 1);
    case 'right':
      return '-'.repeat(w - 1) + ':';
    case 'center':
      return ':' + '-'.repeat(Math.max(1, w - 2)) + ':';
    default:
      return '-'.repeat(w);
  }
}

function alignOfDelim(s: string): string | null {
  const l = s.startsWith(':');
  const r = s.endsWith(':');
  return l && r ? 'center' : l ? 'left' : r ? 'right' : null;
}

/** Visible width of a cell's text (code points). */
function width(s: string): number {
  return [...s].length;
}

function printTable(
  node: PMNode,
  src: TableSrc | null,
  abs: number,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  ctx: BlockPrintCtx,
): string {
  const cols = node.firstChild ? node.firstChild.childCount : 0;
  const prefix = renderChain(chain);
  const aligns: (string | null)[] = [];
  node.firstChild?.forEach((c) => aligns.push((c.attrs['align'] as string | null) ?? null));
  const srcCols = src && src.rows[0] ? src.rows[0].cells.length : -1;
  if (!src || srcCols !== cols || !sameChain(chain, srcChain)) return freshTable(node, cols, aligns, prefix, ctx);
  const pairs = alignChildren(node, src.rows);
  // Delimiter row: kept unless an alignment changed.
  const dcells = src.delim.cells;
  let delim = orig(ctx, abs, src.delim.from, src.delim.to);
  const origAligns = dcells.map((c) => alignOfDelim(orig(ctx, abs, c.from, c.to)));
  if (aligns.some((a, i) => a !== (origAligns[i] ?? null))) {
    let rebuilt = '';
    let pos = src.delim.from;
    dcells.forEach((c, i) => {
      rebuilt += orig(ctx, abs, pos, c.from);
      const old = orig(ctx, abs, c.from, c.to);
      rebuilt += aligns[i] === origAligns[i] ? old : delimCell(aligns[i] ?? null, old.length);
      pos = c.to;
    });
    rebuilt += orig(ctx, abs, pos, src.delim.to);
    delim = rebuilt;
  }
  const widths = dcells.map((c) => c.to - c.from);
  const aligned = ctx.style.tableAligned && isTableAligned(src);
  let out = src.headTo > 0 ? orig(ctx, abs, 0, src.headTo) : '';
  let prevIdx = -2;
  pairs.forEach(({ pm: row, idx }, r) => {
    const rs = idx >= 0 ? src.rows[idx]! : null;
    const header = r === 0;
    let s: string;
    if (rs && row === rs.pm) s = orig(ctx, abs, rs.from, rs.to);
    else if (rs) s = printRow(row, rs, abs + rs.from, ctx, chain, srcChain, aligned);
    else s = freshRow(row, cols, aligned ? widths : null, ctx, chain);
    if (r === 0) {
      out += s;
      // Header row is followed by the delimiter row.
      if (rs && idx === 0) out += orig(ctx, abs, rs.to, src.delim.from) + delim;
      else out += '\n' + prefix + delim;
    } else {
      const prev = prevIdx >= 0 ? src.rows[prevIdx]! : null;
      if (prev && rs && idx === prevIdx + 1 && prevIdx > 0) out += orig(ctx, abs, prev.to, rs.from);
      else if (rs && idx === 1 && prevIdx === 0) out += orig(ctx, abs, src.delim.to, rs.from);
      else out += '\n' + prefix;
      out += s;
    }
    void header;
    prevIdx = idx;
  });
  return out;
}

function isTableAligned(src: TableSrc): boolean {
  const lens = new Set(src.rows.map((r) => r.to - r.from));
  return lens.size === 1 && src.rows.length > 1;
}

function printRow(
  row: PMNode,
  src: RowSrc,
  abs: number,
  ctx: BlockPrintCtx,
  chain: readonly PrefixPart[],
  srcChain: readonly PrefixPart[],
  aligned: boolean,
): string {
  let out = '';
  let pos = 0;
  let fresh = false;
  let firstEmpty = false;
  let lastEmpty = false;
  row.forEach((cell, _o, c) => {
    const cs = src.cells[c];
    if (!cs) {
      fresh = true;
      return;
    }
    if (cs.phantom) {
      if (cell.childCount > 0) fresh = true;
      return;
    }
    out += orig(ctx, abs, pos, cs.from);
    if (cell === cs.pm) {
      out += orig(ctx, abs, cs.from, cs.to);
    } else {
      const content = cellText(cell, cs, abs + cs.from, ctx, chain, srcChain);
      if (c === 0) firstEmpty = content === '';
      if (c === row.childCount - 1) lastEmpty = content === '';
      const oldLen = cs.cTo - cs.cFrom;
      let pad = cs.padRight;
      if (aligned || cs.padRight > 1) pad = Math.max(1, cs.padRight + oldLen - content.length);
      if (content === '' && cs.padRight === 0) pad = 0;
      // A trailing backslash right before the next pipe would escape it.
      if (pad === 0 && content.endsWith('\\')) pad = 1;
      const restFrom = cs.cTo + cs.padRight;
      const lead = cs.cFrom > 0 ? orig(ctx, abs, cs.from, cs.from + cs.cFrom) : '';
      out += lead + content + ' '.repeat(pad) + orig(ctx, abs, cs.from + restFrom, cs.to);
    }
    pos = cs.to;
  });
  if (fresh) return freshRow(row, row.childCount, null, ctx, chain);
  // Cells the row lost go with their bytes (a short row has no encoding of its own: GFM fills it with empty
  // cells); excess cells and the trailing pipe stay.
  let restFrom = pos;
  for (let c = row.childCount; c < src.cells.length; c++) {
    const cs = src.cells[c]!;
    if (!cs.phantom) restFrom = cs.to;
  }
  const rest = orig(ctx, abs, restFrom, src.to - src.from);
  // The last cell's bytes carry the row's trailing pipe: keep it when that cell goes.
  const trailing = restFrom !== pos && /(?<!\\)\|[ \t]*$/.test(orig(ctx, abs, pos, restFrom)) && rest.trim() === '' ? '|' : '';
  let result = out + trailing + rest;
  // An emptied first (last) cell of a row without a leading (trailing) pipe: its neighbouring pipe would read as the
  // edge of the row, which would lose a cell; a pipe keeps the cell.
  const rowBytes = orig(ctx, abs, 0, src.to - src.from);
  if (firstEmpty && !/^[ \t]*\|/.test(rowBytes)) result = '|' + result;
  if (lastEmpty && row.childCount >= src.cells.length && !/(?<!\\)\|[ \t]*$/.test(rowBytes)) result += '|';
  // A row without pipes (a continuation line) that lost its content would be a blank line, which ends the table.
  return result.trim() === '' ? freshRow(row, row.childCount, null, ctx, chain) : result;
}

function freshRow(row: PMNode, cols: number, widths: readonly number[] | null, ctx: BlockPrintCtx, chain: readonly PrefixPart[]): string {
  const cells: string[] = [];
  row.forEach((cell, _o, c) => {
    if (c >= cols) return;
    const s = cellText(cell, null, 0, ctx, chain, chain);
    const w = widths?.[c];
    cells.push(w !== undefined ? s + ' '.repeat(Math.max(0, w - width(s))) : s);
  });
  return '| ' + cells.join(' | ') + ' |';
}

function freshTable(node: PMNode, cols: number, aligns: readonly (string | null)[], prefix: string, ctx: BlockPrintCtx): string {
  const rows: string[][] = [];
  node.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell, _o, c) => {
      if (c < cols) cells.push(cellText(cell, null, 0, ctx, [], []));
    });
    while (cells.length < cols) cells.push('');
    rows.push(cells);
  });
  const widths: number[] = [];
  for (let c = 0; c < cols; c++) {
    let w = 3;
    for (const r of rows) w = Math.max(w, width(r[c] ?? ''));
    widths.push(ctx.style.tableAligned ? w : 3);
  }
  const line = (cells: readonly string[]): string =>
    '| ' + cells.map((s, c) => (ctx.style.tableAligned ? s + ' '.repeat(Math.max(0, widths[c]! - width(s))) : s)).join(' | ') + ' |';
  const out: string[] = [];
  rows.forEach((r, i) => {
    out.push(line(r));
    if (i === 0) out.push('| ' + widths.map((w, c) => delimCell(aligns[c] ?? null, ctx.style.tableAligned ? w : 3)).join(' | ') + ' |');
  });
  return out.join('\n' + prefix);
}
