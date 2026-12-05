import { Mark, type Node as PMNode, type Schema } from 'prosemirror-model';
import type { Nodes, PhrasingContent } from 'mdast';
import { definitionsSuffix, type Defs } from './defs';
import { framesMarks, inlineContent, projectInline } from './inline';
import { printInline, type PrintMode } from './inline-print';
import { inlineKey } from './keys';
import {
  hasLazyLine,
  renderChain,
  type Atom,
  type CellSrc,
  type ContainerSrc,
  type Frame,
  type LeafSrc,
  type PrefixPart,
  type SrcNode,
  type TextSrc,
} from './model';
import { fragmentNodes, parseFragment, startOf } from './parser';
import { isPlainChar, joinRuns, runAtom, runBoundary, runnable, runSlice } from './runs';
import { stripBytes } from './block-print';
import type { Style } from './style';

/**
 * The typing fast path: exactly one textblock of a top-level block changed its inline content (same node types
 * and attributes everywhere else). It is printed in place and validated by parsing only that textblock (with its
 * wrapper syntax and the referenced definitions) instead of the whole top-level block, which keeps the per-keystroke
 * cost at "patch + block re-parse + verify" (IMPLEMENTATION 3.4: < 1 ms on a 1,000-line page).
 */

interface PathStep {
  readonly pm: PMNode;
  readonly src: SrcNode;
  /** Index of the changed child in this node (for containers). */
  readonly index: number;
}

export interface FastPathHit {
  /** Edit relative to the original text. */
  readonly from: number;
  readonly to: number;
  readonly insert: string;
  /** The new source tree of the top-level block. */
  readonly root: SrcNode;
  readonly delta: number;
  readonly mode: PrintMode;
  readonly special: boolean;
}

function attrsEqual(a: PMNode, b: PMNode): boolean {
  if (a.type !== b.type) return false;
  for (const k of Object.keys(a.attrs)) {
    if (k === 'blockId') continue;
    if (a.attrs[k] !== b.attrs[k]) return false;
  }
  return true;
}

function childrenOf(src: SrcNode): readonly SrcNode[] | null {
  switch (src.kind) {
    case 'container':
    case 'list':
      return src.children;
    case 'table':
      return src.rows;
    case 'row':
      return src.cells;
    default:
      return null;
  }
}

/** Finds the single changed textblock (or `null` when the change is structural). */
function findPath(pm: PMNode, src: SrcNode): PathStep[] | null {
  const path: PathStep[] = [];
  let curPm = pm;
  let curSrc = src;
  for (let depth = 0; depth < 64; depth++) {
    if (!attrsEqual(curPm, curSrc.pm)) return null;
    if (curSrc.kind === 'text') {
      if (curSrc.phantom) return null;
      path.push({ pm: curPm, src: curSrc, index: -1 });
      return path;
    }
    const kids = childrenOf(curSrc);
    if (!kids || kids.length !== curPm.childCount) return null;
    let changed = -1;
    for (let i = 0; i < kids.length; i++) {
      if (curPm.child(i) !== kids[i]!.pm) {
        if (changed >= 0) return null;
        changed = i;
      }
    }
    if (changed < 0) return null;
    path.push({ pm: curPm, src: curSrc, index: changed });
    curPm = curPm.child(changed);
    curSrc = kids[changed]!;
  }
  return null;
}

/** Chain of the textblock's continuation lines along the path. */
function chainOf(path: readonly PathStep[]): readonly PrefixPart[] {
  for (let i = path.length - 2; i >= 0; i--) {
    const s = path[i]!.src;
    if (s.kind === 'container') return s.chain;
    if (s.kind === 'list' || s.kind === 'table') return s.chain;
  }
  return [];
}

const ALERT_LINE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const TASK_START = /^\[[ xX]\](?:[ \t]|$)/;

/** Maps std offsets to real offsets: real line k carries a container prefix that std lacks. */
function lineMapper(out: string, std: string): (x: number) => number {
  if (out === std) return (x) => x;
  const outLines = out.split('\n');
  const stdLines = std.split('\n');
  const starts: number[] = [0];
  const cum: number[] = [0];
  let pos = 0;
  let c = 0;
  for (let k = 0; k < stdLines.length; k++) {
    if (k > 0) {
      c += (outLines[k]?.length ?? 0) - stdLines[k]!.length;
      starts.push(pos);
      cum.push(c);
    }
    pos += stdLines[k]!.length + 1;
  }
  return (x) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= x) lo = mid;
      else hi = mid - 1;
    }
    return x + cum[lo]!;
  };
}

function remapAtoms(atoms: readonly Atom[], map: (x: number) => number, shift: number): Atom[] {
  const frames = new Map<Frame, Frame>();
  const marksCache = new Map<readonly Frame[], Frame[]>();
  const f2 = (f: Frame): Frame => {
    let g = frames.get(f);
    if (!g) {
      g = {
        ...f,
        open: { from: map(f.open.from) + shift, to: map(f.open.to) + shift },
        close: { from: map(f.close.from) + shift, to: map(f.close.to) + shift },
      };
      frames.set(f, g);
    }
    return g;
  };
  return atoms.map((a) => {
    let marks = marksCache.get(a.marks);
    if (!marks) {
      marks = a.marks.map(f2);
      marksCache.set(a.marks, marks);
    }
    const r: Atom = {
      ...a,
      marks,
      src: { from: map(a.src.from) + shift, to: map(a.src.to) + shift },
      ...(a.brk !== undefined ? { brk: map(a.brk - 1) + 1 + shift } : {}),
    };
    return r;
  });
}

export interface FastCtx {
  readonly text: string;
  readonly schema: Schema;
  readonly defs: Defs;
  readonly style: Style;
}

/** Tries the fast path for a dirty top-level node with an unchanged structure. */
export function fastPath(pm: PMNode, root: SrcNode, recFrom: number, ctx: FastCtx): FastPathHit | null {
  if (root.kind === 'leaf') return codeSplice(pm, root, recFrom, ctx.text);
  const path = findPath(pm, root);
  if (!path) return null;
  const leaf = path[path.length - 1]!;
  const tsrc = leaf.src as TextSrc;
  const node = leaf.pm;
  // Absolute start of the textblock.
  let abs = recFrom;
  for (let i = 1; i < path.length; i++) abs += path[i]!.src.from;
  const chain = chainOf(path);
  const parent = path.length >= 2 ? path[path.length - 2]! : null;
  const type = node.type.name;
  const cell = type === 'table_header' || type === 'table_cell';
  const heading = type === 'heading';
  const atx = heading && !tsrc.setext;
  // `lineWrap: <n>` rewraps the whole paragraph: the general path prints and validates it.
  if (type === 'paragraph' && typeof ctx.style.lineWrap === 'number') return null;
  // An empty ATX heading may lack the space after its `#` run (`#`): the first content needs the general path.
  if (atx && tsrc.cFrom === tsrc.cTo && !/[ \t]/.test(ctx.text[abs + tsrc.cFrom - 1] ?? '')) return null;
  // An empty ATX heading with a closing sequence (`# #`): the first content needs a space before the closer.
  if (atx && /^[^ \t\n]/.test(ctx.text.slice(abs + tsrc.cTo, abs + tsrc.cTo + 1))) return null;
  const firstInItem = parent && parent.src.kind === 'container' && parent.src.pm.type.name === 'list_item' && parent.index === 0;
  const firstInQuote = parent && parent.src.kind === 'container' && parent.src.pm.type.name === 'blockquote' && parent.index === 0 && path.length === 2;
  // Plain text typed into or deleted from a paragraph: spliced without printing the paragraph.
  if (type === 'paragraph' && !tsrc.afterMarker) {
    const hit = localSplice(path, tsrc, node, abs, ctx, { chain, firstInItem: !!firstInItem, quoteChildren: firstInQuote ? parent!.pm.childCount : -1 });
    if (hit) return hit;
  }
  for (const mode of ['raw', 'escaped', 'fresh'] as const) {
    const ictx = {
      text: ctx.text,
      base: abs,
      prefix: renderChain(chain),
      reprefix: null,
      strip: (b: string) => stripBytes(b, chain),
      table: cell,
      atx,
      singleLine: atx || cell,
      style: ctx.style,
      mode,
    };
    const tail = type === 'paragraph' ? { from: tsrc.cTo, to: tsrc.to - tsrc.from } : null;
    const inl = printInline(node, tsrc, tail, ictx);
    // Wrapper for validation.
    let wrapper = '';
    let after = '';
    if (heading) {
      const level = node.attrs['level'] as number;
      if (atx) wrapper = '#'.repeat(level) + ' ';
      else after = '\n' + (level === 1 ? '===' : '---');
    } else if (cell) {
      wrapper = '| ';
      after = ' |\n| --- |';
    } else if (tsrc.afterMarker) wrapper = tsrc.afterMarker + '\n';
    let std = inl.std;
    let pad = 0;
    if (cell) {
      const c = tsrc as CellSrc;
      const oldLen = c.cTo - c.cFrom;
      // A padded cell keeps its width when the new content fits (Q-06: other rows stay as they are).
      pad = c.padRight > 1 ? Math.max(1, c.padRight + oldLen - inl.out.length) : c.padRight;
      if (inl.out === '' && c.padRight === 0) pad = 0;
      // A trailing backslash right before the next pipe would escape it.
      if (pad === 0 && inl.out.endsWith('\\')) pad = 1;
      // Validate with the cell's real padding.
      after = ' '.repeat(pad) + '|\n| --- |';
      // A row without pipes (a continuation line of the table) whose content goes would leave a blank line.
      const row = path[path.length - 2]!.src;
      const rowAbs = abs - tsrc.from;
      const rowText = ctx.text.slice(rowAbs, rowAbs + (row.to - row.from));
      if (!rowText.includes('|')) return null;
      // An empty first (last) cell of a row without a leading (trailing) pipe leaves a pipe that reads as the edge of
      // the row: the row loses a cell (a header row stops being a table).
      if (inl.out === '') {
        const step = path[path.length - 2]!;
        if (step.index === 0 && !/^[ \t]*\|/.test(rowText)) return null;
        if (step.index === step.pm.childCount - 1 && !/(?<!\\)\|[ \t]*$/.test(rowText)) return null;
      }
    }
    if (std === '' && !heading && !cell && !tsrc.afterMarker) {
      // The paragraph became empty: no Markdown encoding; handled by the general path (prints nothing).
      return null;
    }
    // The content must stay one block: no line break at its edges (the record range is computed, not parsed).
    if (/^[ \t]*\n|\n[ \t]*$/.test(std)) return null;
    // `[ ]` at the start of an item's first paragraph makes it a task item (GFM); only a paragraph can be a task's text,
    // so a setext heading that starts an item keeps its `[ ]` as written (FR-EDIT-02).
    if (firstInItem && type === 'paragraph' && TASK_START.test(std)) continue;
    // A marker line followed by content would turn the quote into a GitHub alert.
    if (firstInQuote && ALERT_LINE.test(std.split('\n')[0] ?? '') && (std.includes('\n') || parent!.pm.childCount > 1)) continue;
    // Lazy continuation lines change meaning out of context (`> foo\n===`): validate the whole block instead.
    if (hasLazyLine(inl.out, chain)) return null;
    // Provably safe keystrokes (inert characters between safe neighbours) need no re-parse. Only when the output
    // encodes the content faithfully: no new inline nodes, code or special characters (a hard break prints as a
    // space in a single-line context, which only a parse can tell apart).
    if (mode === 'raw' && !inl.special) {
      const regionEnd = type === 'paragraph' ? tsrc.to - tsrc.from : tsrc.cTo;
      const region = ctx.text.slice(abs + tsrc.cFrom, abs + regionEnd);
      // Unchanged bytes mean the same only when the content means the same (a mark change the inline printer could
      // not encode prints the original bytes).
      const q = inl.out === region && inlineKey(node) !== inlineKey(tsrc.pm) ? null : quickSplice(tsrc, region, inl.out, ctx.defs, atx || cell);
      if (q) return finish(path, tsrc, node, abs, inl.out, pad, q.atoms, q.cTo - tsrc.cFrom, type, mode, inl.special);
    }
    const body = wrapper + std + after;
    const frag = parseFragment(body, definitionsSuffix(ctx.defs, std));
    const nodes = fragmentNodes(frag);
    if (nodes.length !== 1) continue;
    // The textblock turned into (or touches) block-level raw syntax: only the whole-block path can model that.
    if (frag.raw.some((r) => r.scope === 'block' && r.range.from < frag.end)) continue;
    const n0 = nodes[0]!;
    let inlineParent: { children: PhrasingContent[] } | null = null;
    if (heading) {
      if (n0.type === 'heading' && n0.depth === node.attrs['level']) inlineParent = n0;
    } else if (cell) {
      if (n0.type === 'table' && n0.children.length === 1 && n0.children[0]!.children.length === 1) inlineParent = n0.children[0]!.children[0]!;
    } else if (n0.type === 'paragraph') inlineParent = n0;
    if (!inlineParent) continue;
    const contentStart = frag.start + wrapper.length;
    // Content must start where the wrapper ends (e.g. no leading spaces swallowed differently).
    const kids = inlineParent.children;
    if (kids.length && !tsrc.afterMarker && startOf(kids[0] as Nodes) < contentStart) continue;
    const inl2 = projectInline({ text: frag.text, schema: ctx.schema, defs: ctx.defs, raw: frag.raw }, kids, contentStart, contentStart);
    if (inl2.rawConflict) continue;
    const atoms = tsrc.afterMarker ? inl2.atoms.filter((a) => a.src.from >= 0) : inl2.atoms;
    const probe = ctx.schema.nodes['paragraph']!.create(null, inlineContent(ctx.schema, atoms));
    if (inlineKey(probe) !== inlineKey(node)) continue;
    // Accepted: build the new edit and source nodes.
    const map = lineMapper(inl.out, inl.std);
    const newAtoms = remapAtoms(atoms, map, tsrc.cFrom);
    // The content region ends after the last inline node, closing delimiters included (not at the last atom).
    let contentLen = atoms.length ? map(Math.max(inl2.cTo, atoms[atoms.length - 1]!.src.to)) : 0;
    if (type === 'paragraph') contentLen += keepTrailingSpace(node, newAtoms, inl.out, contentLen, tsrc.cFrom);
    return finish(path, tsrc, node, abs, inl.out, pad, newAtoms, contentLen, type, mode, inl.special);
  }
  return null;
}

/**
 * Spaces and tabs that ProseMirror keeps at the end of a paragraph and the print wrote right after the content: a parse
 * leaves them after the content, so the atoms would not stand for those positions and the next keystroke there could
 * not be spliced ({@link localSplice}). They join the content as a character run, as a splice at the end keeps them
 * (NFR-03). Appends the atom to `atoms` and returns the content's growth.
 */
function keepTrailingSpace(node: PMNode, atoms: Atom[], out: string, contentLen: number, cFrom: number): number {
  const last = node.lastChild;
  const ws = last?.isText ? /[ \t]+$/.exec(last.text!)?.[0] : undefined;
  if (!ws) return 0;
  let units = 0;
  for (const a of atoms) units += a.units;
  if (node.content.size - units !== ws.length || out.slice(contentLen, contentLen + ws.length) !== ws) return 0;
  const prev = atoms[atoms.length - 1];
  const space = runAtom(ws, prev && prev.marks.length === 0 ? prev.marks : [], cFrom + contentLen);
  const joined = prev ? joinRuns(prev, space) : null;
  if (joined) atoms[atoms.length - 1] = joined;
  else atoms.push(space);
  return ws.length;
}

/** A line that could close a fenced code block (or open one): up to 3 spaces, then 3 or more backticks or tildes. */
const FENCE_LIKE = /^ {0,3}(?:`{3,}|~{3,})/m;

/**
 * The typing fast path of a fenced code block (NFR-03): its text changed, its attributes (info string, fence) did not.
 * At the top level and without fence indentation the body's bytes are the value, line for line, so the change is
 * spliced into them without a parse, also in a block of thousands of lines. The block keeps its meaning as long as no
 * line the change touches looks like a fence (it could close the block); such a line, an emptied block (its body
 * would be ambiguous), an unclosed fence, indentation and container prefixes take the general path.
 */
function codeSplice(pm: PMNode, src: LeafSrc, recFrom: number, text: string): FastPathHit | null {
  const c = src.code;
  const type = pm.type.name;
  if (!c || (type !== 'code_block' && type !== 'mermaid') || !attrsEqual(pm, src.pm)) return null;
  if (c.fence === null || !c.open || !c.close || c.indent !== 0 || src.chain.length > 0 || c.lines.length === 0) return null;
  const before = c.value;
  const after = pm.textContent;
  if (after === '' || after === before) return null;
  // Ranges inside the node are relative to its start, the record's (as in `fastPath`).
  const abs = recFrom;
  const bodyFrom = c.lines[0]!.from;
  const bodyTo = c.lines[c.lines.length - 1]!.to;
  if (bodyTo - bodyFrom !== before.length || !text.startsWith(before, abs + bodyFrom)) return null;
  const L = before.length;
  const M = after.length;
  let p = 0;
  while (p < L && p < M && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let s = 0;
  while (s < L - p && s < M - p && before.charCodeAt(L - 1 - s) === after.charCodeAt(M - 1 - s)) s++;
  // Never split a surrogate pair.
  while (p > 0 && before.charCodeAt(p - 1) >= 0xd800 && before.charCodeAt(p - 1) <= 0xdbff) p--;
  const removed = L - s - p;
  const inserted = after.slice(p, M - s);
  // Canonical text has `\n` line endings only; the parser reads NUL as U+FFFD.
  if (/[\r\0]/.test(inserted)) return null;
  const lineFrom = p === 0 ? 0 : after.lastIndexOf('\n', p - 1) + 1;
  const nl = after.indexOf('\n', p + inserted.length);
  if (FENCE_LIKE.test(after.slice(lineFrom, nl < 0 ? M : nl))) return null;
  const delta = inserted.length - removed;
  const lines: { from: number; to: number }[] = [];
  for (let i = 0; ;) {
    const e = after.indexOf('\n', i);
    lines.push({ from: bodyFrom + i, to: bodyFrom + (e < 0 ? M : e) });
    if (e < 0) break;
    i = e + 1;
  }
  const root: LeafSrc = {
    ...src,
    pm,
    to: src.to + delta,
    code: { ...c, lines, value: after, close: { from: c.close.from + delta, to: c.close.to + delta } },
  };
  const from = abs + bodyFrom + p;
  return { from, to: from + removed, insert: inserted, root, delta, mode: 'raw', special: false };
}

function finish(
  path: readonly PathStep[],
  tsrc: TextSrc,
  node: PMNode,
  abs: number,
  out: string,
  pad: number,
  newAtoms: readonly Atom[],
  contentLen: number,
  type: string,
  mode: PrintMode,
  special: boolean,
): FastPathHit {
  let from: number;
  let to: number;
  let insert: string;
  let newTo: number;
  let extra: Partial<CellSrc> = {};
  if (type === 'paragraph') {
    from = abs + tsrc.cFrom;
    to = abs + (tsrc.to - tsrc.from);
    insert = out;
    newTo = tsrc.cFrom + out.length;
  } else if (type === 'heading') {
    from = abs + tsrc.cFrom;
    to = abs + tsrc.cTo;
    insert = out;
    newTo = tsrc.to - tsrc.from + (out.length - (tsrc.cTo - tsrc.cFrom));
  } else {
    const c = tsrc as CellSrc;
    from = abs + c.cFrom;
    to = abs + c.cTo + c.padRight;
    insert = out + ' '.repeat(pad);
    newTo = c.to - c.from + (insert.length - (c.cTo - c.cFrom + c.padRight));
    extra = { padRight: pad };
  }
  const newLeaf: TextSrc = {
    ...tsrc,
    ...extra,
    pm: node,
    atoms: newAtoms,
    cTo: tsrc.cFrom + contentLen,
    to: tsrc.from + newTo,
  };
  const delta = newTo - (tsrc.to - tsrc.from);
  return { from, to, insert, root: rebuildPath(path, newLeaf, delta), delta, mode, special };
}

/** Characters that never take part in Markdown syntax in running text. */
const INERT = /^[\p{L}\p{N} ,'"?!.;:()-]*$/u;
const WORD = /[\p{L}\p{N}]/u;
/** Punctuation that may sit next to a splice besides words and spaces (no delimiter, bracket, escape or tag char). */
const NEIGHBOUR = /^[ ,'"?!.;:()-]$/;
/**
 * In the running text of a paragraph (not a heading, whose `#` closes it, or a table cell) also characters that are
 * syntax only at a line start (`#`, `+`, `=`, which the line start rules keep from there), only in literal autolinks
 * (`/`, `@`, which the projection ignores until the next re-projection) or nowhere (`%`, `^`), and the delimiters of
 * {@link PAIRED} where they cannot pair.
 */
const PARA_INERT = /^[\p{L}\p{N} ,'"?!.;:()\-/@%#+=^_*~`$[\]]*$/u;
const PARA_NEIGHBOUR = /^[ ,'"?!.;:()\-/@%#+=^]$/;
/**
 * Characters that mean something in running text only together with another of their kind in the same paragraph
 * (emphasis, strikethrough, code spans, math, links; `[` and `]` are one kind): one with no other of its kind there is
 * itself, also next to a splice. `_` between two letters or digits is itself too (it opens and closes nothing).
 */
const PAIRED = '*_~`$[]';

/** What a literal autolink starts with or holds (a `www.` domain, a protocol, an email address). */
const AUTOLINK_HINT = /www\.|:\/\/|@/i;
/** Characters that mean the same inside a literal autolink and outside it. */
const AUTOLINK_SAFE = /^[\p{L}\p{N} ,'"?!.;:()\-/@%#+=^]*$/u;

/** `text[from, to)` widened to the ASCII whitespace (or the ends) around it. */
function wordAround(text: string, from: number, to: number): string {
  let a = from;
  while (a > 0 && text.charCodeAt(a - 1) > 32) a--;
  let b = to;
  while (b < text.length && text.charCodeAt(b) > 32) b++;
  return text.slice(a, b);
}

/** How many characters of `c`'s kind `text` holds, counting up to 2 (`[` and `]` are one kind). */
function countKind(text: string, c: string): number {
  let n = 0;
  for (const k of c === '[' || c === ']' ? '[]' : c) for (let i = text.indexOf(k); i >= 0 && n < 2; i = text.indexOf(k, i + 1)) n++;
  return n;
}

/**
 * Validation without a parse for the common keystroke: the printed content equals the original bytes with one
 * splice of inert characters (letters, digits, spaces, some punctuation) between word characters. Such a splice
 * cannot open or close any construct: delimiter flanking only looks at the delimiter's immediate neighbours,
 * line starts (lists, headings, ordered markers) and brackets (references), entities and code spans are
 * excluded. Returns the new atoms (shifted, plus the inserted characters) or `null`.
 */
function quickSplice(tsrc: TextSrc, orig: string, out: string, defs: Defs, singleLine: boolean): { atoms: Atom[]; cTo: number } | null {
  if (orig === out) return { atoms: tsrc.atoms.slice(), cTo: tsrc.cTo };
  const L = orig.length;
  const M = out.length;
  let p = 0;
  while (p < L && p < M && orig.charCodeAt(p) === out.charCodeAt(p)) p++;
  let s = 0;
  while (s < L - p && s < M - p && orig.charCodeAt(L - 1 - s) === out.charCodeAt(M - 1 - s)) s++;
  // Never split a surrogate pair.
  while (p > 0 && isHighSurrogate(orig.charCodeAt(p - 1))) p--;
  return checkedSplice(tsrc, orig, out, p, s, defs, singleLine, false);
}

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;

/**
 * The rules of {@link quickSplice} for the splice that keeps the first `p` and the last `s` characters of `orig` (`out`
 * is `orig` with the splice applied). Only the bytes around the splice are read, plus a scan for brackets when
 * parentheses are typed, so the cost does not grow with the textblock. Also returns the frames around the splice:
 * they give the inserted characters their marks. `para`: the running text of a paragraph, which takes the characters
 * of {@link PARA_INERT}.
 */
function checkedSplice(
  tsrc: TextSrc,
  orig: string,
  out: string,
  p: number,
  s: number,
  defs: Defs,
  singleLine: boolean,
  para: boolean,
): { atoms: Atom[]; cTo: number; enclosing: readonly Frame[] } | null {
  const L = orig.length;
  const M = out.length;
  const removed = orig.slice(p, L - s);
  const inserted = out.slice(p, M - s);
  const inert = para ? PARA_INERT : INERT;
  if (!inert.test(removed) || !inert.test(inserted) || !runnable(inserted)) return null;
  const left = p > 0 ? out[p - 1]! : '';
  const right = M - s < M ? out[M - s]! : '';
  const isWord = (c: string): boolean => c !== '' && WORD.test(c);
  // Neighbours: words and harmless punctuation, never a delimiter (`*`, `_`, `~` flanking), bracket, backslash,
  // `&`, `<`, `>` or a line break (two trailing spaces before it would be a hard break).
  const neighbour = para ? PARA_NEIGHBOUR : NEIGHBOUR;
  // How many of a kind the paragraph holds after the splice (up to 2), each kind counted once.
  const kinds = new Map<string, number>();
  const count = (c: string): number => {
    const k = c === ']' ? '[' : c;
    let n = kinds.get(k);
    if (n === undefined) kinds.set(k, (n = countKind(out, k)));
    return n;
  };
  const lonely = (c: string): boolean => para && c !== '' && PAIRED.includes(c) && count(c) === 1;
  const safe = (c: string): boolean => isWord(c) || neighbour.test(c) || lonely(c);
  if (para) {
    // `_` between two letters or digits (`snake_case`) is flanking on both sides: it opens and closes nothing.
    const intraword = (t: string, i: number): boolean => t.charCodeAt(i) === 95 && isWord(t[i - 1] ?? '') && isWord(t[i + 1] ?? '');
    // An inserted delimiter only alone of its kind in the paragraph; a removed one only when none of its kind is left.
    for (let i = p; i < M - s; i++) if (PAIRED.includes(out[i]!) && !intraword(out, i) && count(out[i]!) !== 1) return null;
    for (let i = p; i < L - s; i++) if (PAIRED.includes(orig[i]!) && !intraword(orig, i) && count(orig[i]!) !== 0) return null;
    // micromark resolves emphasis and strikethrough in the order the first delimiter of each appears in the paragraph,
    // so a `*`, `_` or `~` typed or deleted where both kinds appear can change how far-away delimiters pair
    // (`w_ord ~~**%**one~~**b**`, also for a `_` inside a word).
    const both = (t: string): boolean => (t.includes('*') || t.includes('_')) && t.includes('~');
    if ((/[*_~]/.test(inserted) && both(out)) || (/[*_~]/.test(removed) && both(orig))) return null;
  }
  if (/ /.test(removed + inserted)) {
    // Spaces: never first in the content (leading whitespace); at the very end of the content they mean nothing, and
    // where the content still ends in another character they are not trailing whitespace (a phrase typed, pasted or
    // deleted at the end). At the end of a paragraph's content whitespace means nothing whatever goes in with it (a
    // phrase and a space after it): the content keeps it as ProseMirror does.
    const last = inserted !== '' ? inserted[inserted.length - 1]! : left;
    const atEnd = right === '' && (para || (/^ *$/.test(inserted) && /^ *$/.test(removed)) || (last !== '' && last !== ' '));
    if (!safe(left) || !(safe(right) || atEnd)) return null;
  } else {
    if (!(safe(left) || left === '')) return null;
    if (!(safe(right) || right === '')) return null;
  }
  // A splice on a line that has no letter before it yet could complete a block opener (`- x`, `1) x`, `# x`,
  // `> x`, `:::x`, `---`): only a parse can tell.
  if (!singleLine) {
    const ls = out.lastIndexOf('\n', p - 1) + 1;
    if (p > ls && !letterAfterPrefix(out, ls, p)) return null;
  }
  // Parentheses next to brackets could complete an inline link (`[x](y)`).
  if (/[()]/.test(inserted + removed) && /[[\]]/.test(out)) return null;
  // At a line start only a letter may end up first on the line, whether inserted or exposed by a deletion: a
  // digit could become an ordered list marker, a space indentation (indented code), and an emptied first line of
  // a setext heading would leave its underline alone (a thematic break).
  const lineStart = p === 0 ? !singleLine : /\n[ \t>]*$/.test(out.slice(Math.max(0, p - 64), p));
  if (lineStart && !/^\p{L}/u.test(inserted !== '' ? inserted : out.slice(M - s, M - s + 2))) return null;
  // MDX ESM (`import x from "y"`, `export const`) is raw syntax made of inert characters (the detector reads the
  // block start, across line breaks).
  if (/^(?:import|export)\b/.test(out.slice(0, 7))) return null;
  // A `.` after digits at a line start completes an ordered list marker (`1.`).
  if (inserted.includes('.') && /(?:^|\n)[ \t>]*\d{1,9}\.*$/.test(out.slice(Math.max(0, p - 16), p + inserted.indexOf('.')))) return null;
  // Inside brackets a word could become a reference label.
  if (defs.links.size + defs.footnotes.size > 0 && p > 0 && orig.lastIndexOf('[', p - 1) > orig.lastIndexOf(']', p - 1)) return null;
  // Characters next to `&name` could complete an entity; next to `<tag` an HTML tag.
  const win = out.slice(Math.max(0, p - 48), Math.min(M, p + inserted.length + 48));
  const at = Math.min(p, 48);
  for (const m of win.matchAll(/&[#A-Za-z0-9]*;?/g)) if (m.index <= at + inserted.length && m.index + m[0].length >= at) return null;
  const lineBefore = out.slice(Math.max(0, p - 64), p);
  const lineAfter = out.slice(p, Math.min(M, p + inserted.length + 64));
  // In a paragraph `/` is a safe neighbour: any open `<` before the splice on its line (`</x`, `<a b/`), as a tag may
  // end on a later line.
  if (/<[^\n>]*$/.test(lineBefore) && (para || /^[^\n<]*>/.test(lineAfter))) return null;
  // Past those windows: a tag's attributes and an autolink's address may run on for any length (`<a b c … x!>`), a tag
  // also over lines; whatever ends in a `>` after the splice and starts with a `<` before it.
  if (p > 0 && out.lastIndexOf('<', p - 1) >= 0 && out.indexOf('>', p + inserted.length) >= 0) return null;
  // Right after `<!` or `<!-`, or right before `->`: a comment opener (`<!--`), a declaration (`<!x`) or a comment closer
  // (`-->`) whose other end may be far away or on another line, past the window above.
  if (/<!-?$/.test(out.slice(Math.max(0, p - 3), p)) || /^-?>/.test(out.slice(M - s, M - s + 2))) return null;
  // A literal autolink (`www.x.y`, `https://x.y`, `a@b.c`) is its characters as written, up to whitespace: a splice that
  // makes or breaks one (the `h` of `https://x.y/\#` deleted) changes what escapes, entities and delimiters there mean.
  const runA = wordAround(orig, p, L - s);
  const runB = wordAround(out, p, M - s);
  if ((AUTOLINK_HINT.test(runA) || AUTOLINK_HINT.test(runB)) && !(AUTOLINK_SAFE.test(runA) && AUTOLINK_SAFE.test(runB))) return null;
  const P = tsrc.cFrom + p;
  const Q = P + removed.length;
  const delta = inserted.length - removed.length;
  // Atoms: before P keep, after Q shift, inside [P, Q) must be plain characters (removed); a run of characters that
  // reaches over P or Q keeps its part outside. One pass over the atoms (thousands in a long paragraph with links, NFR-03)
  // also collects their frames.
  const keepBefore: Atom[] = [];
  const after: Atom[] = [];
  const all = new Set<Frame>();
  let lastMarks: readonly Frame[] | null = null;
  for (const a of tsrc.atoms) {
    // Raw spans (HTML, shortcodes, Liquid, wiki links): a top-level paragraph left with nothing but raw spans becomes
    // a raw block (the detectors promote it), so such textblocks always take the parse path.
    if (a.k === 'node' && a.pm?.type.name === 'raw_inline') return null;
    // A frame context keeps one marks array for its atoms.
    if (a.marks !== lastMarks) {
      for (const f of a.marks) all.add(f);
      lastMarks = a.marks;
    }
    if (a.src.to <= P) keepBefore.push(a);
    else if (a.src.from >= Q && a.src.from >= P) after.push(a);
    else if (isPlainChar(a) && (a.src.from >= P || runBoundary(a, P)) && (a.src.to <= Q || runBoundary(a, Q))) {
      if (a.src.from < P) keepBefore.push(runSlice(a, a.src.from, P));
      if (a.src.to > Q) after.push(runSlice(a, Q, a.src.to));
    } else return null;
  }
  // A splice touching a non-character atom (code span, break, math) is not plain text.
  const lastBefore = keepBefore[keepBefore.length - 1];
  if (lastBefore && lastBefore.src.to === P && lastBefore.k !== 'char') return null;
  if (after[0] && after[0].src.from === Q && after[0].k !== 'char') return null;
  const mapStart = (x: number): number => (x >= Q ? x + delta : x >= P ? P + inserted.length : x);
  const mapEnd = (x: number): number => (x > Q ? x + delta : x > P ? P : x);
  const frames = new Map<Frame, Frame>();
  const remapFrame = (f: Frame): Frame => {
    let g = frames.get(f);
    if (!g) {
      const r = (rg: { from: number; to: number }): { from: number; to: number } =>
        rg.from === rg.to ? { from: mapStart(rg.from), to: mapStart(rg.to) } : { from: mapStart(rg.from), to: mapEnd(rg.to) };
      g = { ...f, open: r(f.open), close: r(f.close) };
      frames.set(f, g);
    }
    return g;
  };
  // One new array per frames array (a frame context keeps one array, so its characters stay one run); no frames, the
  // same array.
  const marksCache = new Map<readonly Frame[], readonly Frame[]>();
  const remapMarks = (ms: readonly Frame[]): readonly Frame[] => {
    if (ms.length === 0) return ms;
    let m = marksCache.get(ms);
    if (!m) {
      m = ms.map(remapFrame);
      marksCache.set(ms, m);
    }
    return m;
  };
  // Frames enclosing the splice give the inserted characters their marks.
  const enclosing: Frame[] = [];
  const order = (lastBefore ?? after[0])?.marks ?? [];
  for (const f of order) if (!f.transparent && f.open.to <= P && f.close.from >= Q) enclosing.push(f);
  for (const f of all) if (!enclosing.includes(f) && !f.transparent && f.open.to <= P && f.close.from >= Q) return null;
  // All of the neighbour's frames: the inserted characters share its frames array (and its run).
  const insMarks = remapMarks(enclosing.length === order.length ? order : enclosing);
  const out2: Atom[] = keepBefore.map((a) => (a.marks.length ? { ...a, marks: remapMarks(a.marks) } : a));
  const join = (a: Atom): void => {
    const prev = out2[out2.length - 1];
    const j = prev ? joinRuns(prev, a) : null;
    if (j) out2[out2.length - 1] = j;
    else out2.push(a);
  };
  if (inserted !== '') join(runAtom(inserted, insMarks, P));
  for (let i = 0; i < after.length; i++) {
    const a = after[i]!;
    const r: Atom = { ...a, marks: remapMarks(a.marks), src: { from: mapStart(a.src.from), to: mapEnd(a.src.to) } };
    const shifted = a.brk !== undefined ? { ...r, brk: mapStart(a.brk) } : r;
    if (i === 0) join(shifted);
    else out2.push(shifted);
  }
  const cTo = P >= tsrc.cTo ? Math.max(tsrc.cTo, P + inserted.length) : tsrc.cTo + delta;
  return { atoms: out2, cTo, enclosing };
}

/** Some letter follows the line's container prefix (spaces, tabs, `>`) in `out[ls, p)`. */
function letterAfterPrefix(out: string, ls: number, p: number): boolean {
  let i = ls;
  while (i < p && (out.charCodeAt(i) === 32 || out.charCodeAt(i) === 9 || out.charCodeAt(i) === 62)) i++;
  return /\p{L}/u.test(out.slice(i, p));
}

/**
 * The byte offset (relative to the textblock) of unit boundary `x` of a textblock's atoms: inside a plain character
 * atom the character's offset, between two atoms the start of the next (`side` 1) or the end of the previous one
 * (`-1`), at the end the end of the last; `null` inside any other atom.
 */
function byteOfUnit(atoms: readonly Atom[], x: number, side: -1 | 1, cFrom: number): number | null {
  let u = 0;
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]!;
    if (x < u + a.units) {
      if (x > u) return isPlainChar(a) ? a.src.from + (x - u) : null;
      return side < 0 && i > 0 ? atoms[i - 1]!.src.to : a.src.from;
    }
    u += a.units;
  }
  return atoms.length ? atoms[atoms.length - 1]!.src.to : cFrom;
}

/** The content ends with a line break followed by nothing but whitespace or container prefix characters. */
function endsWithBreak(out: string): boolean {
  let k = out.length;
  while (k > 0 && (out.charCodeAt(k - 1) === 32 || out.charCodeAt(k - 1) === 9 || out.charCodeAt(k - 1) === 62)) k--;
  return k > 0 && out.charCodeAt(k - 1) === 10;
}

interface LocalCtx {
  readonly chain: readonly PrefixPart[];
  readonly firstInItem: boolean;
  /** The paragraph is the first child of a top-level blockquote with this many children (else -1). */
  readonly quoteChildren: number;
}

/**
 * The common keystroke without printing the paragraph (NFR-03): its change is one splice of plain text (letters typed,
 * a word deleted). The change is read off the two ProseMirror nodes, placed in the bytes through the atoms and checked
 * with the rules of the raw splice ({@link checkedSplice}) on the bytes around it, so a keystroke costs about the same
 * in a paragraph of 200 KB as in one of a line, and the edit is exactly the splice (FR-EDIT-02). It takes what the
 * inline printer would print as a raw splice of characters that mean nothing in the running text of a paragraph
 * ({@link PARA_INERT}: also `-`, `!`, `/`, `#` and a few more, which the inline printer validates by a parse), in the
 * marks of the frames around them and outside links whose text means more than text; anything else (`null`) goes to
 * the inline printer.
 */
function localSplice(path: readonly PathStep[], tsrc: TextSrc, node: PMNode, abs: number, ctx: FastCtx, lc: LocalCtx): FastPathHit | null {
  const old = tsrc.pm;
  const start = old.content.findDiffStart(node.content);
  const end = old.content.findDiffEnd(node.content);
  if (start === null || !end) return null;
  let endA = end.a;
  let endB = end.b;
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) {
    endA += overlap;
    endB += overlap;
  }
  // Text on both sides; the inserted text in one set of marks, without code.
  let ok = true;
  if (start < endA)
    old.content.nodesBetween(start, endA, (n) => {
      if (!n.isText) ok = false;
      return false;
    });
  let insMarks: readonly Mark[] = Mark.none;
  if (start < endB) {
    let first = true;
    node.content.nodesBetween(start, endB, (n) => {
      if (!n.isText || n.marks.some((m) => m.type.name === 'code')) ok = false;
      // Literal autolinks are what the bytes make of the text (keys ignore them).
      const ms = n.marks.filter((m) => !(m.type.name === 'link' && m.attrs['kind'] === 'literal'));
      if (first) insMarks = ms;
      else if (!Mark.sameSet(insMarks, ms)) ok = false;
      first = false;
      return false;
    });
  }
  if (!ok) return null;
  const removedText = start < endA ? old.textBetween(start, endA) : '';
  const ins = start < endB ? node.textBetween(start, endB) : '';
  // The atoms must stand for the old node position by position (no gaps, `selection.ts`).
  const atoms = tsrc.atoms;
  let units = 0;
  for (const a of atoms) units += a.units;
  if (units !== old.content.size) return null;
  const P0 = byteOfUnit(atoms, start, 1, tsrc.cFrom);
  const Q0 = endA === start ? P0 : byteOfUnit(atoms, endA, -1, tsrc.cFrom);
  if (P0 === null || Q0 === null || Q0 < P0) return null;
  const region = ctx.text.slice(abs + tsrc.cFrom, abs + (tsrc.to - tsrc.from));
  const p0 = P0 - tsrc.cFrom;
  const q0 = Q0 - tsrc.cFrom;
  if (p0 < 0 || q0 > region.length || region.slice(p0, q0) !== removedText) return null;
  const out = region.slice(0, p0) + ins + region.slice(q0);
  // What `fastPath` checks before a raw splice.
  if (out === '' || out === region || /^[ \t]*\n/.test(out) || endsWithBreak(out)) return null;
  if (lc.firstInItem && TASK_START.test(out)) return null;
  if (lc.quoteChildren >= 0) {
    const nl = out.indexOf('\n');
    if (ALERT_LINE.test(nl < 0 ? out : out.slice(0, nl)) && (nl >= 0 || lc.quoteChildren > 1)) return null;
  }
  if (hasLazyLine(out, lc.chain)) return null;
  // The splice where ProseMirror made it, not shifted over equal characters as `quickSplice` finds it (the longest
  // common prefix): that could step over whitespace after the content that no atom stands for, and the next splice
  // there would land on the wrong side of it.
  const L = region.length;
  const M = out.length;
  const p = p0;
  const s = L - q0;
  const q = checkedSplice(tsrc, region, out, p, s, ctx.defs, false, true);
  if (!q) return null;
  // An autolink's target is its text (`<https://x.y>`), a shortcut or collapsed reference's label is its text (also with
  // an escaped bracket in it, which the bracket rule misses): the inline printer decides how the edited link is written.
  if (q.enclosing.some((f) => f.kind === 'autolink' || f.kind === 'shortcut' || f.kind === 'collapsed')) return null;
  // The bytes give the inserted characters the marks of the frames around them: ProseMirror must show those.
  if (ins !== '' && !Mark.sameSet(insMarks, framesMarks(q.enclosing))) return null;
  const removedLen = L - s - p;
  const inserted = out.slice(p, M - s);
  const delta = inserted.length - removedLen;
  const newLeaf: TextSrc = { ...tsrc, pm: node, atoms: q.atoms, cTo: q.cTo, to: tsrc.to + delta };
  const from = abs + tsrc.cFrom + p;
  return { from, to: from + removedLen, insert: inserted, root: rebuildPath(path, newLeaf, delta), delta, mode: 'raw', special: false };
}

/** Rebuilds the source nodes along `path` with the new leaf, shifting following siblings by `delta`. */
function rebuildPath(path: readonly PathStep[], leaf: SrcNode, delta: number): SrcNode {
  let child: SrcNode = leaf;
  for (let i = path.length - 2; i >= 0; i--) {
    const step = path[i]!;
    const s = step.src;
    const kids = childrenOf(s)!;
    const next = kids.map((k, j) => (j === step.index ? child : j > step.index && delta !== 0 ? { ...k, from: k.from + delta, to: k.to + delta } : k));
    const to = s.to + delta;
    switch (s.kind) {
      case 'container': {
        const c = s as ContainerSrc;
        child = { ...c, pm: step.pm, to, children: next, tailFrom: c.tailFrom + delta } as SrcNode;
        break;
      }
      case 'list':
        child = { ...s, pm: step.pm, to, children: next as ContainerSrc[], tailFrom: s.tailFrom + delta } as SrcNode;
        break;
      case 'table':
        child = {
          ...s,
          pm: step.pm,
          to,
          rows: next as never,
          delim:
            s.delim.from >= kids[step.index]!.to
              ? {
                  ...s.delim,
                  from: s.delim.from + delta,
                  to: s.delim.to + delta,
                  cells: s.delim.cells.map((c) => ({ from: c.from + delta, to: c.to + delta })),
                }
              : s.delim,
        } as SrcNode;
        break;
      case 'row':
        child = { ...s, pm: step.pm, to, cells: next as never, restFrom: s.restFrom + delta } as SrcNode;
        break;
      default:
        return child;
    }
  }
  return child;
}
