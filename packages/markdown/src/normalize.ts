import type { Nodes, Parent, Root } from 'mdast';
import type { Point, Position } from 'unist';
import { LineIndex } from '@gitedit/text';

/**
 * Position quirk normalization (IMPLEMENTATION 3.4 "Open" step 3). After this pass every node has a position,
 * every child lies inside its parent, and siblings are ordered and do not overlap:
 *
 * - **Overlapping definitions.** A setext heading (or paragraph) whose content started with link reference
 *   definitions starts at the first definition (`[foo]: /url\nbar\n===` → heading from offset 0, overlapping the
 *   definition). The node is moved to start at its first child (or right after the previous sibling).
 * - **Position-less nodes.** `mdast-util-gfm-autolink-literal`'s find-and-replace transform creates literal
 *   autolinks (and split text) without positions (`_foo@bar.com_`, `<foo\+@bar.example.com>`). They are recovered
 *   by scanning the source between the positioned siblings (backslash escapes allowed); anything that cannot be
 *   located gets an empty range at the scan cursor.
 *
 * Returns the number of nodes changed. Mutates the tree (called by `parse()` on its own fresh tree).
 */
export function normalizePositions(tree: Root, text: string): number {
  const ctx: Ctx = { text, lines: undefined, fixes: 0 };
  if (!tree.position) {
    tree.position = { start: { line: 1, column: 1, offset: 0 }, end: pointAt(ctx, text.length) };
    ctx.fixes++;
  }
  walk(tree, ctx);
  return ctx.fixes;
}

interface Ctx {
  readonly text: string;
  lines: LineIndex | undefined;
  fixes: number;
}

function pointAt(ctx: Ctx, offset: number): Point {
  ctx.lines ??= new LineIndex(ctx.text);
  const p = ctx.lines.positionAt(offset);
  return { line: p.line, column: p.column, offset };
}

const startOf = (n: Nodes): number | undefined => n.position?.start.offset;
const endOf = (n: Nodes): number | undefined => n.position?.end.offset;

function walk(parent: Parent, ctx: Ctx): void {
  const children = parent.children as Nodes[];
  if (children.length === 0) return;
  const pFrom = parent.position!.start.offset!;
  const pTo = parent.position!.end.offset!;
  if (children.some((c) => !c.position || c.position.start.offset === undefined || c.position.end.offset === undefined)) recover(children, pFrom, pTo, ctx);
  let prevEnd = pFrom;
  for (const child of children) {
    const pos = child.position!;
    let from = pos.start.offset!;
    let to = pos.end.offset!;
    if (from < prevEnd) {
      // Overlap (definitions before a setext heading): start at the first positioned child, never before prevEnd.
      const first = 'children' in child ? (child.children as Nodes[]).find((c) => startOf(c) !== undefined) : undefined;
      from = Math.max(prevEnd, first ? startOf(first)! : prevEnd);
      pos.start = pointAt(ctx, from);
      ctx.fixes++;
    }
    if (to < from || to > pTo) {
      to = Math.min(Math.max(to, from), pTo);
      pos.end = pointAt(ctx, to);
      ctx.fixes++;
    }
    prevEnd = to;
    if ('children' in child) walk(child as Parent, ctx);
  }
}

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;

function escapePattern(value: string): RegExp {
  let src = '';
  for (const ch of value) {
    const esc = ch.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
    src += ASCII_PUNCT.test(ch) ? `\\\\?${esc}` : esc;
  }
  return new RegExp(src, 'g');
}

/** Text a literal autolink shows (its source, modulo escapes). */
function searchKey(node: Nodes): string | null {
  if (node.type === 'link' && node.children.length === 1 && node.children[0]!.type === 'text') return node.children[0]!.value;
  if (node.type === 'text') return null;
  return null;
}

function setPos(node: Nodes, from: number, to: number, ctx: Ctx): void {
  const position: Position = { start: pointAt(ctx, from), end: pointAt(ctx, to) };
  node.position = position;
  ctx.fixes++;
}

function recover(children: Nodes[], pFrom: number, pTo: number, ctx: Ctx): void {
  const text = ctx.text;
  let i = 0;
  while (i < children.length) {
    if (startOf(children[i]!) !== undefined && endOf(children[i]!) !== undefined) {
      i++;
      continue;
    }
    // A run [i, j) of position-less siblings between lo and hi.
    let j = i;
    while (j < children.length && (startOf(children[j]!) === undefined || endOf(children[j]!) === undefined)) j++;
    const lo = i > 0 ? endOf(children[i - 1]!)! : pFrom;
    const hi = j < children.length ? startOf(children[j]!)! : pTo;
    const located: ([number, number] | null)[] = [];
    let cursor = lo;
    for (let k = i; k < j; k++) {
      const key = searchKey(children[k]!);
      if (key === null || key === '') {
        located.push(null);
        continue;
      }
      const re = escapePattern(key);
      re.lastIndex = cursor;
      const m = re.exec(text);
      if (m && m.index + m[0].length <= hi) {
        located.push([m.index, m.index + m[0].length]);
        cursor = m.index + m[0].length;
      } else located.push(null);
    }
    // Text nodes (and unlocated nodes) fill the gaps between located ones.
    let prevEnd = lo;
    for (let k = i; k < j; k++) {
      const node = children[k]!;
      const loc = located[k - i];
      if (loc) {
        setPos(node, loc[0], loc[1], ctx);
        prevEnd = loc[1];
        continue;
      }
      let nextStart = hi;
      for (let q = k + 1 - i; q < located.length; q++) {
        const l = located[q];
        if (l) {
          nextStart = l[0];
          break;
        }
      }
      if (node.type === 'text') {
        const len = node.value.length;
        if (text.slice(prevEnd, prevEnd + len) === node.value && prevEnd + len <= nextStart) {
          setPos(node, prevEnd, prevEnd + len, ctx);
          prevEnd += len;
        } else if (text.slice(nextStart - len, nextStart) === node.value && nextStart - len >= prevEnd) {
          setPos(node, nextStart - len, nextStart, ctx);
          prevEnd = nextStart;
        } else {
          setPos(node, prevEnd, nextStart, ctx);
          prevEnd = nextStart;
        }
      } else {
        setPos(node, prevEnd, prevEnd, ctx);
      }
    }
    i = j;
  }
}
