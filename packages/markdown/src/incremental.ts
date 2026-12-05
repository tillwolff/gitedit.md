import type { Nodes, Root, RootContent } from 'mdast';
import type { Point } from 'unist';
import { normalizeEdits, type TextEdit } from '@gitedit/text';
import { PARSER_VERSION } from './extensions';
import { locateFrontMatter } from './fence';
import { buildFrontMatter, classify, parse, parseTree, rangeOf, withRawSyntax } from './parse';
import type { BlockEntry, FrontMatter, ParseDiagnostic, ParseOptions, ParsedDocument, Range } from './types';

/**
 * Incremental re-parse (IMPLEMENTATION 3.4 "Text -> ProseMirror": "Re-parse a block window around each changed
 * range"). Used on the typing path and by the Read preview.
 *
 * Contract:
 * - `edits` are relative to `previous.text`; `nextText === applyEdits(previous.text, edits)`.
 * - The window grows to the enclosing top-level blocks plus one neighbour on each side, and further while the
 *   re-parsed boundary blocks differ from the old ones (lazy continuation, fences, setext headings, list
 *   continuation and HTML blocks can change meaning at a distance). A change to the set of link reference or
 *   footnote definitions, or to the front matter, forces a full parse. Definitions outside the window are made
 *   known to the window parse, so reference links inside it resolve exactly as in a full parse.
 * - The result is identical to `parse(nextText)` (property-tested): same blocks, ids, ranges, mdast (positions and
 *   `data`), front matter and raw ranges. `previous` is never mutated: blocks before the window are reused as is
 *   (identity), blocks after it are reused when nothing shifts, else copied with shifted positions.
 */
export interface IncrementalParseResult {
  readonly doc: ParsedDocument;
  /** Blocks that were re-parsed (new identities). */
  readonly changed: readonly BlockEntry[];
  /** Ids of blocks from `previous` that were replaced by `changed` (ids are positional: `b<index>`). */
  readonly removed: readonly string[];
  /** `true` if the whole document had to be parsed again. */
  readonly full: boolean;
  /**
   * The replaced index range of `previous.blocks` (`[start, end)`) and the number of blocks that replace it. Old
   * block `i >= end` is new block `i - (end - start) + count`. Absent for a full parse.
   */
  readonly window?: { readonly start: number; readonly end: number; readonly count: number };
}

/** The re-parsed window, or `null` when a full parse is needed. */
export interface BlockWindow {
  /** Replaced index range `[start, end)` of `previous.blocks`. */
  readonly start: number;
  readonly end: number;
  /** New top-level nodes for that range (absolute positions in the new text). */
  readonly nodes: readonly RootContent[];
  /** Length delta of the edits; every block after the window moves by it. */
  readonly delta: number;
  /** Line delta of the edits. */
  readonly lineDelta: number;
  /** Source range of the window in the new text. */
  readonly range: Range;
}

const MAX_ROUNDS = 5;

export function reparse(previous: ParsedDocument, edits: readonly TextEdit[], nextText: string, options: ParseOptions = {}): IncrementalParseResult {
  const full = (): IncrementalParseResult => {
    const doc = parse(nextText, options);
    return { doc, changed: doc.blocks, removed: previous.blocks.map((b) => b.id), full: true };
  };
  let sorted: TextEdit[];
  try {
    sorted = normalizeEdits(edits, previous.text.length);
  } catch {
    return full();
  }
  if (sorted.length === 0 && nextText === previous.text)
    return { doc: previous, changed: [], removed: [], full: false, window: { start: 0, end: 0, count: 0 } };
  const win = reparseWindow(previous, sorted, nextText);
  if (!win) return full();

  const blocks: BlockEntry[] = [];
  const children: RootContent[] = [];
  for (let i = 0; i < win.start; i++) {
    blocks.push(previous.blocks[i]!);
    children.push(previous.blocks[i]!.node);
  }
  const changed: BlockEntry[] = [];
  for (const node of win.nodes) {
    const range = rangeOf(node)!;
    const entry = classify(node, `b${blocks.length}`, range, nextText);
    blocks.push(entry);
    children.push(node);
    changed.push(entry);
  }
  for (let i = win.end; i < previous.blocks.length; i++) {
    const old = previous.blocks[i]!;
    const id = `b${blocks.length}`;
    if (win.delta === 0 && win.lineDelta === 0) {
      const entry = id === old.id ? old : { ...old, id };
      blocks.push(entry);
      children.push(entry.node);
      continue;
    }
    const node = shiftClone(old.node as Nodes, win.delta, win.lineDelta) as RootContent;
    const defs = definitionCache.get(old.node);
    if (defs) definitionCache.set(node, defs);
    blocks.push({ ...old, id, range: { from: old.range.from + win.delta, to: old.range.to + win.delta }, node });
    children.push(node);
  }

  let frontMatter: FrontMatter | null = previous.frontMatter;
  let diagnostics: readonly ParseDiagnostic[] = previous.diagnostics;
  if (win.start === 0) {
    const fmDiagnostics: ParseDiagnostic[] = [];
    const first = blocks[0];
    frontMatter = first && first.node.type === 'yaml' ? buildFrontMatter(nextText, first.node.value, first.range, fmDiagnostics) : null;
    diagnostics = fmDiagnostics;
  }
  const mdast: Root = { type: 'root', children, position: { start: { line: 1, column: 1, offset: 0 }, end: endPoint(nextText) } };
  const doc = withRawSyntax({ text: nextText, mdast, frontMatter, blocks, diagnostics, parserVersion: PARSER_VERSION }, options);
  return {
    doc,
    changed: doc.blocks.slice(win.start, win.start + changed.length),
    removed: previous.blocks.slice(win.start, win.end).map((b) => b.id),
    full: false,
    window: { start: win.start, end: win.end, count: win.nodes.length },
  };
}

/**
 * Re-parses the block window around `edits` (a batch against `previous.text`); `null` when only a full parse is
 * exact. The returned nodes are fresh (absolute positions in `nextText`); `previous` is not touched.
 */
export function reparseWindow(previous: ParsedDocument, batch: readonly TextEdit[], nextText: string): BlockWindow | null {
  const old = previous.text;
  const blocks = previous.blocks;
  const n = blocks.length;
  let edits: TextEdit[];
  try {
    edits = normalizeEdits(batch, old.length);
  } catch {
    return null;
  }
  if (edits.length === 0 || n === 0) return null;
  const from = edits[0]!.from;
  const to = edits[edits.length - 1]!.to;
  let delta = 0;
  let lineDelta = 0;
  for (const e of edits) {
    delta += e.insert.length - (e.to - e.from);
    lineDelta += countNewlines(e.insert) - countNewlines(old.slice(e.from, e.to));
  }
  if (old.length + delta !== nextText.length) return null;
  // Front matter can appear, disappear or change meaning: full parse.
  const fm = previous.frontMatter;
  if (fm && from <= fm.range.to) return null;
  if (!fm && nextText.startsWith('---') && locateFrontMatter(nextText) !== null) return null;
  // The front matter block never takes part in a window: nothing after its closing fence can change it.
  const minStart = blocks[0]!.node.type === 'yaml' ? 1 : 0;
  if (n <= minStart) return null;

  // Touched blocks: [lo, hi] (a pure gap edit touches both neighbours).
  let i0 = 0;
  while (i0 < n && blocks[i0]!.range.to < from) i0++;
  let i1 = n - 1;
  while (i1 >= 0 && blocks[i1]!.range.from > to) i1--;
  const lo = Math.max(minStart, Math.min(i0, i1 < 0 ? 0 : i1));
  const hi = Math.max(lo, Math.min(n - 1, Math.max(i1, Math.min(i0, n - 1))));
  let start = Math.max(minStart, lo - 1);
  let end = Math.min(n - 1, hi + 1);

  for (let round = 0; round < MAX_ROUNDS; round++) {
    start = cleanStart(old, blocks, start, minStart);
    const regionFrom = start === 0 ? 0 : lineStart(old, blocks[start]!.range.from);
    const regionTo = end === n - 1 ? old.length : lineEnd(old, blocks[end]!.range.to);
    if (regionFrom > from || regionTo < to) return null;
    const newTo = regionTo + delta;
    const slice = nextText.slice(regionFrom, newTo);

    // Definitions outside the window must be known to the window parse (reference links, footnote calls).
    const suffix = definitionSuffix(blocks, start, end, slice);
    // The slice is parsed with the line break that follows it in the page (`nextText[newTo]`, since `regionTo` is a
    // line end at or after the edits): micromark reads a line holding only an HTML tag (`<img …>`, `<Foo>`) under a
    // list item or quote as its own block at the end of its input and as a lazy line when a line break follows. At the
    // end of a page without a final newline, the helper definitions would add that line break: full parse.
    const atEnd = newTo === nextText.length;
    if (atEnd && suffix !== '' && !slice.endsWith('\n')) return null;
    const tree = parseTree(slice + (atEnd ? '' : '\n') + suffix, regionFrom === 0);
    const windowNodes = suffix === '' ? tree.children : tree.children.filter((c) => (c.position?.start.offset ?? 0) < slice.length);
    // A construct left open at the end of the slice (fence, `<pre>`, comment) swallowed the helper definitions. (One
    // that only took the line break cannot match the old block after the window, so the window grows.)
    if (suffix !== '' && windowNodes.some((c) => (c.position?.end.offset ?? 0) > slice.length)) return null;

    // A changed set of definitions can change links anywhere: full parse.
    const oldNodes = blocks.slice(start, end + 1).map((b) => b.node);
    if (
      !sameSet(identifiers(oldNodes, 'defs'), identifiers(windowNodes, 'defs')) ||
      !sameSet(identifiers(oldNodes, 'notes'), identifiers(windowNodes, 'notes'))
    )
      return null;

    const lineBase = start === 0 ? 0 : (blocks[start]!.node.position?.start.line ?? lineNumberAt(old, regionFrom)) - 1;
    for (const node of windowNodes) shiftInPlace(node as Nodes, regionFrom, lineBase);

    const firstOk = start === minStart || sameBlock(windowNodes[0], blocks[start]!, 0, old, nextText);
    const lastOk = end === n - 1 || sameBlock(windowNodes[windowNodes.length - 1], blocks[end]!, delta, old, nextText);
    if (firstOk && lastOk) {
      return { start, end: end + 1, nodes: windowNodes, delta, lineDelta, range: { from: regionFrom, to: newTo } };
    }
    const width = end - start + 1;
    if (!firstOk) start = Math.max(minStart, start - width);
    if (!lastOk) end = Math.min(n - 1, end + width);
    if (start === minStart && end === n - 1 && round >= 2) return null;
  }
  return null;
}

/**
 * Moves the window's first block back while it directly follows the block before it (no blank line between). Such a
 * block may have interrupted that block's paragraph, and parsed on its own it can read differently inside while its
 * type, range and text stay the same, which {@link sameBlock} cannot see: `para\n> -` holds a paragraph, `> -` alone a
 * list (an empty list item cannot interrupt a paragraph). After a blank line the block before is closed.
 */
function cleanStart(oldText: string, blocks: readonly BlockEntry[], start: number, minStart: number): number {
  while (start > minStart && !/\n[ \t]*\n/.test(oldText.slice(blocks[start - 1]!.range.to, blocks[start]!.range.from))) start--;
  return start;
}

function sameBlock(node: RootContent | undefined, old: BlockEntry, delta: number, oldText: string, newText: string): boolean {
  if (!node) return false;
  const r = rangeOf(node);
  if (!r || node.type !== old.node.type) return false;
  if (r.from !== old.range.from + delta || r.to !== old.range.to + delta) return false;
  return newText.slice(r.from, r.to) === oldText.slice(old.range.from, old.range.to);
}

/**
 * `[identifier, folded identifier]` pairs. A reference matches a definition by the label's source (mdast `identifier`:
 * normalized, lower-cased, backslash escapes and character references kept as written, container prefixes left out),
 * not by the decoded `label` (`[my\_page]` has the label `my_page` and the identifier `my\_page`).
 */
interface BlockDefinitions {
  /** Link reference definitions. */
  readonly defs: readonly (readonly [string, string])[];
  /** Footnote definitions. */
  readonly notes: readonly (readonly [string, string])[];
}

const NO_DEFINITIONS: BlockDefinitions = { defs: [], notes: [] };
/** Per top-level node (shared by reused and shifted blocks). */
const definitionCache = new WeakMap<object, BlockDefinitions>();

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/**
 * Case- and whitespace-insensitive key for "could this text reference that label" (a superset test). Cases fold as
 * micromark's identifiers do (`toLowerCase().toUpperCase()`): `[Straße]` matches `[strasse]: …`, `[ı]` `[i]: …`.
 */
const foldLabel = (s: string): string =>
  s
    .toLowerCase()
    .toUpperCase()
    .replace(/[\s>]+/g, '');

function definitionsOf(node: RootContent): BlockDefinitions {
  const cached = definitionCache.get(node);
  if (cached) return cached;
  const defs: (readonly [string, string])[] = [];
  const notes: (readonly [string, string])[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === 'definition') {
      defs.push([n.identifier, foldLabel(n.identifier)]);
      return;
    }
    if (n.type === 'footnoteDefinition') notes.push([n.identifier, foldLabel(n.identifier)]);
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'code' || n.type === 'html' || n.type === 'table') return;
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(node as Nodes);
  const result = defs.length === 0 && notes.length === 0 ? NO_DEFINITIONS : { defs, notes };
  definitionCache.set(node, result);
  return result;
}

function identifiers(nodes: readonly RootContent[], kind: 'defs' | 'notes'): Set<string> {
  const out = new Set<string>();
  for (const n of nodes) for (const [id] of definitionsOf(n)[kind]) out.add(id);
  return out;
}

/**
 * Helper definitions for the window parse: every definition outside the window whose label the window text could
 * reference (case-, whitespace- and container-prefix-insensitive containment of the identifier; non-ASCII ones
 * always), so reference links and footnote calls inside the window resolve exactly as in a full parse. A helper is
 * written as its identifier, which normalizes to itself.
 */
function definitionSuffix(blocks: readonly BlockEntry[], start: number, end: number, slice: string): string {
  if (slice.indexOf('[') < 0) return '';
  const key = foldLabel(slice);
  const defs = new Set<string>();
  const notes = new Set<string>();
  const referenced = (id: string, folded: string): boolean => !isAscii(id) || key.includes(folded);
  for (let i = 0; i < blocks.length; i++) {
    if (i >= start && i <= end) continue;
    const d = definitionsOf(blocks[i]!.node);
    if (d === NO_DEFINITIONS) continue;
    for (const [id, folded] of d.defs) if (!defs.has(id) && referenced(id, folded)) defs.add(id);
    for (const [id, folded] of d.notes) if (!notes.has(id) && referenced(id, folded)) notes.add(id);
  }
  if (defs.size === 0 && notes.size === 0) return '';
  let out = '\n\n';
  // `[ ^x]: …` defines the link label `^x`; written without the space it would be a footnote definition.
  for (const id of defs) out += id.startsWith('^') ? `[ ${id}]: x\n` : `[${id}]: x\n`;
  for (const id of notes) out += `\n[^${id}]: x\n`;
  return out;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function countNewlines(s: string): number {
  let c = 0;
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) c++;
  return c;
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

function lineEnd(text: string, offset: number): number {
  const nl = text.indexOf('\n', offset);
  return nl < 0 ? text.length : nl;
}

function lineNumberAt(text: string, offset: number): number {
  return countNewlines(text.slice(0, offset)) + 1;
}

function endPoint(text: string): Point {
  const lines = countNewlines(text);
  const lastStart = text.lastIndexOf('\n') + 1;
  return { line: lines + 1, column: text.length - lastStart + 1, offset: text.length };
}

function shiftPoint(p: Point, offset: number, lines: number): Point {
  return { line: p.line + lines, column: p.column, offset: (p.offset ?? 0) + offset };
}

/** Moves a freshly parsed window subtree (positions relative to the slice) to absolute positions, in place. */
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
