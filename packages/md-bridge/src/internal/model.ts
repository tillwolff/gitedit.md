import type { Mark, Node as PMNode } from 'prosemirror-model';
import type { BlockId, BlockStyle, InlineAtom, MarkFrame } from '../types';
import type { LinkKind } from '../schema';

/**
 * Internal source model of the projection ("source tree"). Every projected block node has a {@link SrcNode} that
 * records where its bytes are and how its syntax is written, so the printer can re-emit untouched parts byte for
 * byte and print only what changed.
 *
 * Offsets: a node's `from`/`to` are relative to its **parent's** `from` (a top-level node is relative to its
 * record, so its `from` is 0); all ranges *inside* a node (head, content, atoms, markers) are relative to the
 * node's own `from`. Shifting a subtree therefore only touches the shifted node itself.
 */

/** A continuation-line prefix contributed by a container: a blockquote marker or list/footnote indentation. */
export type PrefixPart = { readonly k: 'bq'; readonly text: string } | { readonly k: 'ind'; readonly n: number };

/** An inline mark frame (delimiters relative to the textblock's `from`). */
export interface Frame extends MarkFrame {
  readonly type: 'strong' | 'em' | 'strike' | 'link';
  /** The ProseMirror mark this frame projects to. */
  readonly mark: Mark;
  /** Literal autolinks (`www.x.com`, `https://x.y`) have no delimiter bytes. */
  readonly transparent: boolean;
  readonly kind?: LinkKind;
  /** Reference links: the reference label as written (`[text][label]`, or the text for collapsed/shortcut). */
  readonly ref?: string | null;
}

export type AtomKind = 'char' | 'soft' | 'hard' | 'code' | 'node';

/** One inline atom (see {@link InlineAtom}); `src` is relative to the textblock's `from`. */
export interface Atom extends InlineAtom {
  readonly k: AtomKind;
  readonly marks: readonly Frame[];
  /** ProseMirror positions the atom covers (text length for chars and code, 1 otherwise). */
  readonly units: number;
  /** Diff key of the whole atom (chars: the text; code: `\u0001` + value; nodes: type and attributes). */
  readonly key: string;
  /** Soft and hard breaks: relative offset right after the line ending (the rest of `src` is the next line's prefix). */
  readonly brk?: number;
  /** Node atoms: the projected inline node. */
  readonly pm?: PMNode;
}

interface SrcBase {
  readonly id: BlockId;
  /** The ProseMirror node this source belongs to (identity = unchanged). */
  readonly pm: PMNode;
  readonly from: number;
  readonly to: number;
}

/** Paragraph, heading, table cell. */
export interface TextSrc extends SrcBase {
  readonly kind: 'text';
  /** Inline content region (relative to `from`); `cFrom === cTo` for empty content (the insertion point). */
  readonly cFrom: number;
  readonly cTo: number;
  readonly atoms: readonly Atom[];
  /** Headings. */
  readonly setext?: boolean;
  /** Alert body paragraph: `cFrom` is after the marker line; verification re-adds the marker line. */
  readonly afterMarker?: string;
  /** Projected for an empty container; has no bytes of its own. */
  readonly phantom?: boolean;
}

/** Blockquote, alert, list item, task item, footnote definition, details. */
export interface ContainerSrc extends SrcBase {
  readonly kind: 'container';
  /** Children (relative to `from`); a phantom paragraph for empty containers. */
  readonly children: readonly SrcNode[];
  /** Prefix chain of the content lines (absolute, i.e. including the parents' parts). */
  readonly chain: readonly PrefixPart[];
  /** End of the head bytes (marker, checkbox, label, opening HTML) relative to `from`. */
  readonly headTo: number;
  /** Start of the tail bytes (closing HTML) relative to `from`; equals the last child's end otherwise. */
  readonly tailFrom: number;
  /** List items: the marker (`-`, `1.`) range and the item number. */
  readonly marker?: { readonly from: number; readonly to: number; readonly number: number | null };
  /** Task items: the `[ ]` range. */
  readonly checkbox?: { readonly from: number; readonly to: number };
  /** Alerts: the `[!TYPE]` range. */
  readonly alertMarker?: { readonly from: number; readonly to: number };
  /** Footnote definitions: the label range inside `[^` `]`. */
  readonly label?: { readonly from: number; readonly to: number };
}

export interface ListSrc extends SrcBase {
  readonly kind: 'list';
  readonly children: readonly ContainerSrc[];
  /** Prefix chain of the lines the items start on. */
  readonly chain: readonly PrefixPart[];
  /** Bytes before the first item (indentation of a top-level list), relative to `from`. */
  readonly headTo: number;
  /** Bytes after the last item that still belong to the list (blank prefixed lines), relative to `from`. */
  readonly tailFrom: number;
}

export interface CellSrc extends TextSrc {
  /** The cell's bytes `[from, to)` include its leading pipe; `cFrom..cTo` is the trimmed content. */
  readonly padLeft: number;
  readonly padRight: number;
}

export interface RowSrc extends SrcBase {
  readonly kind: 'row';
  /** Cells inside the header's column count (phantoms for missing cells have `from === to`). */
  readonly cells: readonly CellSrc[];
  /** Bytes after the modeled cells (excess cells, trailing pipe), relative to `from`. */
  readonly restFrom: number;
}

export interface TableSrc extends SrcBase {
  readonly kind: 'table';
  /** Bytes before the header row (indentation of a top-level table), relative to `from`. */
  readonly headTo: number;
  readonly rows: readonly RowSrc[];
  /** The delimiter row (relative to `from`) and its cells. */
  readonly delim: { readonly from: number; readonly to: number; readonly cells: readonly { readonly from: number; readonly to: number }[] };
  readonly chain: readonly PrefixPart[];
}

/** Code blocks, math blocks, thematic breaks, raw blocks, front matter, definitions. */
export interface LeafSrc extends SrcBase {
  readonly kind: 'leaf';
  /** Code-like blocks: the value lines' source ranges (relative to `from`) and the fence lines. */
  readonly code?: {
    readonly open: { readonly from: number; readonly to: number } | null;
    readonly close: { readonly from: number; readonly to: number } | null;
    /** One entry per value line: content range (prefix and fence indentation excluded). */
    readonly lines: readonly { readonly from: number; readonly to: number }[];
    /** Selection only, when `lines` is empty (tabs expanded differently): each value line aligned to its source line end. */
    readonly selLines?: readonly { readonly from: number; readonly to: number }[];
    readonly value: string;
    /** Fence string as written (null for indented code). */
    readonly fence: string | null;
    /** Spaces before the opening fence. */
    readonly indent: number;
  };
  readonly chain: readonly PrefixPart[];
}

export type SrcNode = TextSrc | ContainerSrc | ListSrc | TableSrc | RowSrc | LeafSrc;

/** Record-level metadata beyond the public {@link BlockRecord} fields. */
export interface RecordExtra {
  readonly src: SrcNode;
  readonly style: BlockStyle;
}

/** The prefix string for new content lines. */
export function renderChain(chain: readonly PrefixPart[]): string {
  let s = '';
  for (const p of chain) s += p.k === 'bq' ? p.text : ' '.repeat(p.n);
  return s;
}

/** The prefix of a blank line inside the chain (trailing whitespace removed). */
export function blankPrefix(chain: readonly PrefixPart[]): string {
  return renderChain(chain).replace(/[ \t]+$/, '');
}

/**
 * Can a list printed as `text` (its first line from its first marker on) start on the line right after a paragraph?
 * CommonMark 5.2: a list item that interrupts a paragraph must not start with a blank line and, numbered, must start at
 * 1 (`- ` there is a setext underline or more text of the paragraph, `2. b` is text). micromark checks every list that
 * starts on that line against the paragraph, also one that starts the first item (`- - ` is an item with the text "-"
 * there, `- 2. b` one with "2. b", `- 01. b` too) or a block quote in it (`- > - `), which is what the spec's wording
 * says. A first item that starts with indented code (five spaces after its marker) or a block quote can.
 */
export function listInterruptsParagraph(text: string): boolean {
  const nl = text.indexOf('\n');
  let rest = nl < 0 ? text : text.slice(0, nl);
  let list = false;
  for (;;) {
    const m = /^(?:[-*+]|(\d{1,9})[.)])(?=[ \t]|$)([ \t]*)/.exec(rest);
    if (m) {
      if (m[1] !== undefined && m[1] !== '1') return false;
      rest = rest.slice(m[0].length);
      if (rest === '') return false;
      if (/^ {5}/.test(m[2]!)) return true;
      list = true;
      continue;
    }
    if (!list || !rest.startsWith('>')) return list;
    rest = rest.slice(1).replace(/^[ \t]/, '');
    if (!/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(rest)) return true;
    rest = rest.trimStart();
  }
}

/**
 * Number of characters of `line` (starting at `start` in `text`) that belong to the container prefixes of
 * `chain`. Lazy-tolerant: stops at the first part that does not match (lazy continuation lines).
 */
export function prefixLength(text: string, start: number, end: number, chain: readonly PrefixPart[]): number {
  let i = start;
  let col = 0;
  for (const part of chain) {
    if (part.k === 'bq') {
      let j = i;
      let c = col;
      let spaces = 0;
      while (j < end && text.charCodeAt(j) === 32 && spaces < 3) {
        j++;
        c++;
        spaces++;
      }
      if (j < end && text.charCodeAt(j) === 62 /* > */) {
        j++;
        c++;
        if (j < end && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) {
          c = text.charCodeAt(j) === 9 ? c + 4 - (c % 4) : c + 1;
          j++;
        }
        i = j;
        col = c;
      } else return i - start;
    } else {
      let need = part.n;
      while (i < end && need > 0) {
        const ch = text.charCodeAt(i);
        if (ch === 32) {
          i++;
          col++;
          need--;
        } else if (ch === 9) {
          const w = 4 - (col % 4);
          if (w > need) break;
          i++;
          col += w;
          need -= w;
        } else break;
      }
      if (need > 0 && !isBlankRange(text, i, end)) return i - start;
    }
  }
  return i - start;
}

/** `true` when some line after the first of `text` is a lazy continuation (lacks a blockquote marker of `chain`). */
export function hasLazyLine(text: string, chain: readonly PrefixPart[]): boolean {
  if (!chain.some((p) => p.k === 'bq')) return false;
  for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', nl + 1)) {
    const ls = nl + 1;
    const le = endOfLine(text, ls);
    let i = ls;
    for (const part of chain) {
      if (part.k === 'bq') {
        let j = i;
        let spaces = 0;
        while (j < le && text.charCodeAt(j) === 32 && spaces < 3) {
          j++;
          spaces++;
        }
        if (text.charCodeAt(j) !== 62) return true;
        j++;
        if (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9) j++;
        i = j;
      } else {
        let need = part.n;
        while (i < le && need > 0 && text.charCodeAt(i) === 32) {
          i++;
          need--;
        }
      }
    }
  }
  return false;
}

function isBlankRange(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

/** A text with container prefixes removed from every line after the first, plus a map back to the source. */
export interface Stripped {
  readonly text: string;
  /** For each line: offset in the source where the kept part starts, and the offset in `text`. */
  readonly lines: readonly { readonly src: number; readonly out: number }[];
}

/** Removes the prefixes of `chain` from the lines of `text[from, to)` (the first line is taken as is). */
export function stripPrefixes(text: string, from: number, to: number, chain: readonly PrefixPart[]): Stripped {
  const lines: { src: number; out: number }[] = [{ src: from, out: 0 }];
  if (chain.length === 0) {
    const out = text.slice(from, to);
    for (let i = out.indexOf('\n'); i >= 0; i = out.indexOf('\n', i + 1)) lines.push({ src: from + i + 1, out: i + 1 });
    return { text: out, lines };
  }
  let out = '';
  let pos = from;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0 || nl >= to) {
      out += text.slice(pos, to);
      break;
    }
    out += text.slice(pos, nl + 1);
    const lineEnd = Math.min(to, endOfLine(text, nl + 1));
    const cut = prefixLength(text, nl + 1, lineEnd, chain);
    pos = nl + 1 + cut;
    lines.push({ src: pos, out: out.length });
  }
  return { text: out, lines };
}

/** Maps an offset in a {@link Stripped} text back to the source. */
export function strippedToSource(s: Stripped, offset: number): number {
  let lo = 0;
  let hi = s.lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.lines[mid]!.out <= offset) lo = mid;
    else hi = mid - 1;
  }
  const line = s.lines[lo]!;
  return line.src + (offset - line.out);
}

export function endOfLine(text: string, pos: number): number {
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl;
}

export function startOfLine(text: string, pos: number): number {
  return text.lastIndexOf('\n', pos - 1) + 1;
}

let idCounter = 0;
/** A new unique block id (monotonic per realm, so re-projected nodes never collide with live ones). */
export function newBlockId(): BlockId {
  idCounter++;
  return `n${idCounter.toString(36)}`;
}

/** Shallow-copies a source node with a new `from`/`to` (relative to its parent). */
export function shiftSrc<T extends SrcNode>(node: T, delta: number): T {
  if (delta === 0) return node;
  return { ...node, from: node.from + delta, to: node.to + delta };
}

/** Children of a source node (containers, lists, tables, rows). */
export function srcChildren(node: SrcNode): readonly SrcNode[] {
  switch (node.kind) {
    case 'container':
    case 'list':
      return node.children;
    case 'table':
      return node.rows;
    case 'row':
      return node.cells;
    default:
      return [];
  }
}
