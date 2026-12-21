import type { Nodes } from 'mdast';
import type { Point } from 'unist';

// mdast position helpers shared by the incremental parses (`reparse` and `reparseRegions`).

/** The end point of `text` (line, column and offset after its last character). */
export function endPoint(text: string): Point {
  let lines = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
  const lastStart = text.lastIndexOf('\n') + 1;
  return { line: lines + 1, column: text.length - lastStart + 1, offset: text.length };
}

function shiftPoint(p: Point, offset: number, lines: number): Point {
  return { line: p.line + lines, column: p.column, offset: (p.offset ?? 0) + offset };
}

/** Moves a freshly parsed window subtree (positions relative to the slice) to absolute positions, in place. */
export function shiftInPlace(node: Nodes, offset: number, lines: number): void {
  if (node.position) node.position = { start: shiftPoint(node.position.start, offset, lines), end: shiftPoint(node.position.end, offset, lines) };
  if ('children' in node) for (const c of node.children as Nodes[]) shiftInPlace(c, offset, lines);
}

/** Copy of a subtree with shifted positions (`data` objects are shared: they hold no absolute offsets). */
export function shiftClone(node: Nodes, offset: number, lines: number): Nodes {
  const copy = { ...node } as Nodes;
  if (node.position) copy.position = { start: shiftPoint(node.position.start, offset, lines), end: shiftPoint(node.position.end, offset, lines) };
  if ('children' in node) (copy as { children: Nodes[] }).children = (node.children as Nodes[]).map((c) => shiftClone(c, offset, lines));
  return copy;
}
