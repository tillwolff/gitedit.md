import type { Nodes, Root, RootContent } from 'mdast';
import type { Point } from 'unist';
import { normalizeEdits, type TextEdit } from '@gitedit/text';
import { PARSER_VERSION } from './extensions';
import { reparse, reparseWindow, type BlockWindow } from './incremental';
import { buildFrontMatter, classify, rangeOf, withRawSyntax } from './parse';
import type { BlockEntry, FrontMatter, ParseDiagnostic, ParseOptions, ParsedDocument } from './types';

/**
 * The parse of a text that differs from an already parsed one in several separate places: the blocks around each
 * change are parsed again, every other block is reused (NFR-04: the page diff of a long page whose two versions differ
 * at the top and at the bottom, or by a moved section). {@link reparse} parses one window from the first change to the
 * last, which for changes far apart is the whole page a second time.
 *
 * - `edits` are relative to `previous.text`; `nextText === applyEdits(previous.text, edits)`. The result is identical
 *   to `parse(nextText)` (property-tested), and `previous` is never mutated.
 * - Each group of nearby edits gets its window from `reparseWindow` (enclosing blocks plus a neighbour on each side,
 *   grown until its boundary blocks read as before, definitions known), computed on `previous.text` with only that
 *   group applied. Windows must be separated by at least one block that is in none of them: the parse up to and from
 *   such a block is the same whatever happens on its other side, so the windows do not affect each other. Groups whose
 *   windows meet are joined (a few rounds).
 * - Falls back to {@link reparse} (one window, or a full parse) for a single group, for more than
 *   {@link MAX_REGIONS} groups, and whenever a window cannot be exact.
 */
export function reparseRegions(previous: ParsedDocument, edits: readonly TextEdit[], nextText: string, options: ParseOptions = {}): ParsedDocument {
  const single = (): ParsedDocument => reparse(previous, edits, nextText, options).doc;
  let sorted: TextEdit[];
  try {
    sorted = normalizeEdits(edits, previous.text.length);
  } catch {
    return single();
  }
  const blocks = previous.blocks;
  if (sorted.length < 2 || blocks.length < 2) return single();
  let groups = groupEdits(blocks, sorted);
  if (groups.length < 2 || groups.length > MAX_REGIONS) return single();

  const old = previous.text;
  const windows = new Map<readonly TextEdit[], BlockWindow | null>();
  const windowOf = (g: readonly TextEdit[]) => {
    let w = windows.get(g);
    if (w === undefined) {
      w = reparseWindow(previous, g, applyGroup(old, g));
      windows.set(g, w);
    }
    return w;
  };
  for (let round = 0; ; round++) {
    const ws = groups.map(windowOf);
    if (ws.some((w) => w === null)) return single();
    // Join groups whose windows overlap, touch, or leave no block between them.
    const joined: TextEdit[][] = [];
    let end = -1;
    for (let k = 0; k < groups.length; k++) {
      const w = ws[k]!;
      if (k > 0 && w.start <= end) joined[joined.length - 1]!.push(...groups[k]!);
      else joined.push([...groups[k]!]);
      end = Math.max(end, w.end);
    }
    if (joined.length === groups.length) return compose(previous, groups.map(windowOf) as BlockWindow[], nextText, options);
    if (joined.length < 2 || round >= 2) return single();
    // Keep the computed windows of groups that did not change.
    const same = new Map(groups.map((g) => [g.map(editKey).join(';'), g] as const));
    groups = joined.map((g) => same.get(g.map(editKey).join(';')) ?? g);
  }
}

/** More groups than this: one window (each group copies the page once to compute its window). */
export const MAX_REGIONS = 64;

/** Edits closer than this many blocks share a window anyway (a neighbour on each side plus a block between). */
const NEAR_BLOCKS = 3;

const editKey = (e: TextEdit) => `${e.from},${e.to},${e.insert.length}`;

/** Sorted edits grouped by the blocks they touch: an edit within {@link NEAR_BLOCKS} blocks of the group joins it. */
function groupEdits(blocks: readonly BlockEntry[], edits: readonly TextEdit[]): TextEdit[][] {
  const groups: TextEdit[][] = [];
  let hi = -Infinity;
  for (const e of edits) {
    const [lo, h] = touchedBlocks(blocks, e);
    const g = groups[groups.length - 1];
    if (g && lo - hi <= NEAR_BLOCKS) g.push(e);
    else groups.push([e]);
    hi = Math.max(hi, h);
  }
  return groups;
}

/** Indices of the first and last block an edit touches, as `reparseWindow` counts them (a gap edit touches both neighbours). */
function touchedBlocks(blocks: readonly BlockEntry[], e: TextEdit): [number, number] {
  const n = blocks.length;
  // i0: the first block that ends at or after `from`; i1: the last block that starts at or before `to`.
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]!.range.to < e.from) lo = mid + 1;
    else hi = mid;
  }
  const i0 = lo;
  lo = -1;
  hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (blocks[mid]!.range.from <= e.to) lo = mid;
    else hi = mid - 1;
  }
  const i1 = lo;
  const first = Math.min(i0, i1 < 0 ? 0 : i1);
  return [first, Math.max(first, Math.min(n - 1, Math.max(i1, Math.min(i0, n - 1))))];
}

function applyGroup(text: string, group: readonly TextEdit[]): string {
  const parts: string[] = [];
  let pos = 0;
  for (const e of group) {
    parts.push(text.slice(pos, e.from), e.insert);
    pos = e.to;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/** The document from separated windows (each computed with only its own edits applied). */
function compose(previous: ParsedDocument, windows: readonly BlockWindow[], nextText: string, options: ParseOptions): ParsedDocument {
  const blocks: BlockEntry[] = [];
  const children: RootContent[] = [];
  let delta = 0;
  let lineDelta = 0;
  const reuse = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const old = previous.blocks[i]!;
      const id = `b${blocks.length}`;
      if (delta === 0 && lineDelta === 0) {
        const entry = id === old.id ? old : { ...old, id };
        blocks.push(entry);
        children.push(entry.node);
        continue;
      }
      const node = shiftClone(old.node as Nodes, delta, lineDelta) as RootContent;
      blocks.push({ ...old, id, range: { from: old.range.from + delta, to: old.range.to + delta }, node });
      children.push(node);
    }
  };
  let at = 0;
  for (const w of windows) {
    reuse(at, w.start);
    // The window's nodes are fresh, positioned in the text with only its own edits applied.
    for (const node of w.nodes) {
      if (delta !== 0 || lineDelta !== 0) shiftInPlace(node as Nodes, delta, lineDelta);
      const entry = classify(node, `b${blocks.length}`, rangeOf(node)!, nextText);
      blocks.push(entry);
      children.push(node);
    }
    delta += w.delta;
    lineDelta += w.lineDelta;
    at = w.end;
  }
  reuse(at, previous.blocks.length);

  let frontMatter: FrontMatter | null = previous.frontMatter;
  let diagnostics: readonly ParseDiagnostic[] = previous.diagnostics;
  if (windows[0]!.start === 0) {
    const fmDiagnostics: ParseDiagnostic[] = [];
    const first = blocks[0];
    frontMatter = first && first.node.type === 'yaml' ? buildFrontMatter(nextText, first.node.value, first.range, fmDiagnostics) : null;
    diagnostics = fmDiagnostics;
  }
  const mdast: Root = { type: 'root', children, position: { start: { line: 1, column: 1, offset: 0 }, end: endPoint(nextText) } };
  return withRawSyntax({ text: nextText, mdast, frontMatter, blocks, diagnostics, parserVersion: PARSER_VERSION }, options);
}

function endPoint(text: string): Point {
  let lines = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
  const lastStart = text.lastIndexOf('\n') + 1;
  return { line: lines + 1, column: text.length - lastStart + 1, offset: text.length };
}

function shiftPoint(p: Point, offset: number, lines: number): Point {
  return { line: p.line + lines, column: p.column, offset: (p.offset ?? 0) + offset };
}

function shiftInPlace(node: Nodes, offset: number, lines: number): void {
  if (node.position) node.position = { start: shiftPoint(node.position.start, offset, lines), end: shiftPoint(node.position.end, offset, lines) };
  if ('children' in node) for (const c of node.children as Nodes[]) shiftInPlace(c, offset, lines);
}

/** Copy of a subtree with shifted positions (`data` objects are shared: they hold no absolute offsets). */
function shiftClone(node: Nodes, offset: number, lines: number): Nodes {
  const copy = { ...node } as Nodes;
  if (node.position) copy.position = { start: shiftPoint(node.position.start, offset, lines), end: shiftPoint(node.position.end, offset, lines) };
  if ('children' in node) (copy as { children: Nodes[] }).children = (node.children as Nodes[]).map((c) => shiftClone(c, offset, lines));
  return copy;
}
