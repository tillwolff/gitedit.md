import { GitEditError } from '@gitedit/platform';
import { Fragment, Slice, type Node as PMNode, type Schema } from 'prosemirror-model';
import type { Nodes } from 'mdast';
import type { ParsedDocument, RawRange } from '@gitedit/markdown';
import { applyEdits, normalizeEdits, normalizeLineBreaks, type TextEdit } from '@gitedit/text';
import type { BlockId, BlockIndex, BlockRecord, ConflictOptions, PrintResult, Projection, RepoStyle } from './types';
import { createSchema } from './schema';
import { stripBlockIds } from './pm';
import { listWithOtherMarker, printBlock, sharesListMarker, type BlockPrintCtx } from './internal/block-print';
import { collectDefs, definitionsSuffix } from './internal/defs';
import { blockKey, isEmptyParagraph, topLevelKeys } from './internal/keys';
import { newBlockId, srcChildren, type SrcNode, type TextSrc } from './internal/model';
import { fragmentNodes, parseDocument, parseFragment } from './internal/parser';
import { printTransaction } from './internal/printer';
import { Index, projectParsedDocument, projectTopLevel, type Record } from './internal/records';
import { reprojectEdits, reprojectFull, type ProjState } from './internal/reproject';
import { offsetToPos, posToOffset, rangeToPos } from './internal/selection';
import { DEFAULT_REPO_STYLE, effectiveStyle } from './internal/style';

export { DEFAULT_REPO_STYLE } from './internal/style';
export { setRawSyntaxProfiles } from './internal/parser';
export { setCorrectionListener, type CorrectionSample } from './internal/printer';

/**
 * Projection mdast → ProseMirror and the format-preserving printer ProseMirror → text.
 *
 * Open (IMPLEMENTATION 3.4 step 1): decode → parse → normalize position quirks → raw-syntax detection →
 * {@link projectDocument}.
 *
 * ProseMirror transaction → text (step 2), {@link printChange}:
 * 1. Dirty blocks = top-level nodes whose identity changed (structural sharing makes this a pointer compare).
 * 2. Textblocks: flatten to atoms and Myers-diff against the original atoms (softbreak ≡ space, escape ≡ char,
 *    entity ≡ char); kept runs emit their original bytes (keeps `*` vs `_`, hard wraps, escapes, entities). New
 *    marks use the block's inferred style, else the repo style. Containers align children by id and reuse the
 *    original gaps and line prefixes.
 * 3. Validate: re-parse the candidate in context; it must mean the same as the ProseMirror node, else fall back:
 *    raw splice → escaped splice → whole-block reprint → adopt the bytes (corrective transaction).
 * 4. Emit one normalized batch.
 *
 * Text → ProseMirror (step 3), {@link reprojectChange}: re-parse a block window around each changed range, rebuild
 * only those nodes, map the selection through the atom source map.
 *
 * Invariants (property-tested, NFR-01): no-op round trip is byte-identical on the CommonMark/GFM corpus; random
 * ProseMirror operations never touch bytes outside the edited blocks; an operation plus undo restores the bytes.
 * Performance: printer + block re-parse + verify < 1 ms per keystroke on a 1,000-line page (see the README for
 * measured numbers).
 *
 * Raw-syntax profiles (Q-10): md-bridge re-parses fragments with the profiles set by `setRawSyntaxProfiles`
 * (default: all built-in detectors); parse the document with the same profiles.
 */

function asIndex(blocks: BlockIndex): Index {
  if (!(blocks instanceof Index)) throw new GitEditError('INVALID_ARGUMENT', 'The block index was not created by md-bridge.');
  return blocks;
}

function stateOf(text: string, doc: PMNode, blocks: BlockIndex): ProjState {
  const index = asIndex(blocks);
  return { text, doc, index, defs: index.defs };
}

/**
 * Projects a parsed document. `raw` are raw-syntax ranges (FR-MD-11); when empty, the ranges the parser
 * produced (`parsed.raw`) are used.
 */
export function projectDocument(parsed: ParsedDocument, raw: readonly RawRange[], schema: Schema, conflicts: ConflictOptions | null = null): Projection {
  const p = projectParsedDocument(parsed, raw.length ? raw : (parsed.raw ?? []), schema, newBlockId, conflicts);
  return { doc: p.doc, blocks: p.index };
}

/**
 * Convenience: parse canonical text and project it. `conflicts`: git's conflict regions become atomic `raw_block`s of
 * kind `conflict` (FR-GIT-03, FR-GIT-07); every later print and re-projection of this projection uses them too.
 */
export function projectText(text: string, schema: Schema = createSchema(), conflicts: ConflictOptions | null = null): Projection {
  return projectDocument(parseDocument(text, conflicts), [], schema, conflicts);
}

export interface PrintInput {
  /** Canonical text before the transaction. */
  readonly text: string;
  readonly blocks: BlockIndex;
  readonly before: PMNode;
  readonly after: PMNode;
  readonly style: RepoStyle;
}

/** Prints a ProseMirror change (`before` → `after`) into one minimal batch of text edits (FR-EDIT-02, FR-EDIT-03). */
export function printChange(input: PrintInput): PrintResult {
  const out = printTransaction({
    state: stateOf(input.text, input.before, input.blocks),
    after: input.after,
    style: input.style,
    schema: input.after.type.schema,
  });
  return {
    edits: out.edits,
    blocks: out.blocks,
    corrective: out.corrective,
    text: out.state.text,
    projection: { doc: out.state.doc, blocks: out.state.index },
    reprojected: out.reprojected,
    offsetOfAfter: out.offsetOfAfter,
  };
}

export interface Reprojection {
  readonly doc: PMNode;
  readonly blocks: BlockIndex;
  /** Records that were rebuilt. */
  readonly changed: readonly BlockRecord[];
  /** Maps a canonical offset to a ProseMirror position (for selection mapping). */
  mapOffsetToPm(offset: number, assoc?: -1 | 1): number;
  mapPmToOffset(pos: number, assoc?: -1 | 1): number;
}

function reprojection(state: ProjState, changed: readonly BlockRecord[]): Reprojection {
  return {
    doc: state.doc,
    blocks: state.index,
    changed,
    mapOffsetToPm: (offset, assoc = 1) => offsetToPos(state.doc, state.index, offset, assoc),
    mapPmToOffset: (pos) => posToOffset(state.doc, state.index, pos),
  };
}

/** Applies text edits (undo/redo, Source mode, reloads, link rewrites, merges) to the projection. */
export function reprojectChange(prev: Projection, textBefore: string, edits: readonly TextEdit[], textAfter: string, schema: Schema): Reprojection {
  const res = reprojectEdits(stateOf(textBefore, prev.doc, prev.blocks), edits, textAfter, schema);
  return reprojection(res.state, res.changed);
}

/** Re-projects the whole text (external reloads where no edit information exists), keeping unchanged nodes. */
export function reprojectAll(prev: Projection, textBefore: string, textAfter: string, schema: Schema): Reprojection {
  const res = reprojectFull(stateOf(textBefore, prev.doc, prev.blocks), textAfter, schema);
  return reprojection(res.state, res.changed);
}

/**
 * Re-projects `text` with other git conflict facts (FR-GIT-03, FR-GIT-07: the file became conflicted or resolved, or its
 * marker length changed), keeping the nodes of blocks they leave as they were.
 */
export function reprojectConflicts(prev: Projection, text: string, schema: Schema, conflicts: ConflictOptions | null): Reprojection {
  const index = asIndex(prev.blocks);
  const res = reprojectFull({ text, doc: prev.doc, index: new Index(index.records, index.defs, index, undefined, conflicts), defs: index.defs }, text, schema);
  return reprojection(res.state, res.changed);
}

/** Canonical offset → ProseMirror position in `projection` (a cursor inside markup snaps to the nearest atom). */
export function offsetToPm(projection: Projection, offset: number, assoc: -1 | 1 = 1): number {
  return offsetToPos(projection.doc, asIndex(projection.blocks), offset, assoc);
}

/** ProseMirror position → canonical offset in `projection`. */
export function pmToOffset(projection: Projection, pos: number): number {
  return posToOffset(projection.doc, asIndex(projection.blocks), pos);
}

/**
 * The ProseMirror range that shows the canonical range `[from, to)` (problem underlines in WYSIWYG, FR-CHECK-07).
 * DOM-free; O(log blocks + atoms of the block) per call, so hundreds of ranges can be resolved per rebuild.
 *
 * - Text maps exactly; an escape, entity, image, math or other inline atom the range touches is included whole;
 *   inside inline code the range maps per character.
 * - Syntax only: a range that covers only mark delimiters widens to the marked text (a link destination
 *   `(../missing.md)` or a reference label shows on the link text, a closing `**` on the bold text); any other
 *   syntax of a textblock (a heading marker, trailing spaces) shows on the nearest visible character.
 * - `node: true` when the range is shown by one whole node (`from`/`to` are the positions before and after it):
 *   code, Mermaid and math blocks, raw blocks (HTML, definitions, unknown syntax), front matter and rules (their
 *   node views ignore inner decorations), a textblock without text, or a container whose own syntax is all the
 *   range covers (a list marker, a table's delimiter row, an alert marker).
 * - A range over several top-level blocks maps its ends; one that covers no visible text there shows on its first
 *   block. A range between blocks (blank lines) is collapsed (`from === to`). `from > to` is swapped; offsets are
 *   clamped to the text.
 */
export function offsetRangeToPm(projection: Projection, from: number, to: number): { from: number; to: number; node: boolean } {
  return rangeToPos(projection.doc, asIndex(projection.blocks), from, to);
}

/**
 * "Format page" (FR-LINT-02): every block is reprinted with the repo style (bullets, emphasis and strong markers,
 * heading style, fences, aligned tables, hard breaks; `lineWrap`: `preserve` keeps each paragraph's line breaks,
 * `none` joins them, a number rewraps). Never implicit. Raw blocks, front matter and definitions stay byte for byte;
 * a block whose reprint would not mean the same is left alone; a list right after a list of the same type keeps a
 * marker of its own (with the same marker they would be one list); runs of blank lines between top-level blocks
 * collapse to one.
 */
export function formatDocument(parsed: ParsedDocument, style: RepoStyle = DEFAULT_REPO_STYLE): TextEdit[] {
  const schema = createSchema();
  const p = projectParsedDocument(parsed, parsed.raw ?? [], schema, newBlockId);
  const text = parsed.text;
  const edits: TextEdit[] = [];
  const recs = p.index.records.filter((r) => !r.phantom);
  // The text the previous block ends up with: a list must not take the marker of the list it now follows.
  let before = '';
  recs.forEach((r, i) => {
    const next = recs[i + 1];
    const e = formatRecord(text, r, p.index, style, listNeighbours(text, r, recs[i - 1], before, next));
    if (e) edits.push(e);
    before = e ? e.insert : text.slice(r.range.from, r.range.to);
    if (next) {
      const gap = text.slice(r.range.to, next.range.from);
      if (/\n[ \t]*\n[ \t]*\n/.test(gap) && gap.trim() === '') edits.push({ from: r.range.to, to: next.range.from, insert: '\n\n' });
    }
  });
  return normalizeEdits(edits);
}

/**
 * Formats one top-level block of the current projection with the repo style, e.g. the table toolbar's "Format
 * table" (Q-06: cell edits leave other rows ragged; this realigns them). Returns the edits to apply to `text`
 * (empty when nothing changes, for raw blocks, or when the reprint would not mean the same).
 */
export function formatBlock(text: string, projection: Projection, blockId: BlockId, style: RepoStyle = DEFAULT_REPO_STYLE): TextEdit[] {
  const index = asIndex(projection.blocks);
  const r = index.byId(blockId);
  if (!r || r.phantom) return [];
  const recs = index.records.filter((x) => !x.phantom);
  const i = recs.indexOf(r);
  const prev = recs[i - 1];
  const e = formatRecord(text, r, index, style, listNeighbours(text, r, prev, prev ? text.slice(prev.range.from, prev.range.to) : '', recs[i + 1]));
  return e ? [e] : [];
}

/**
 * The texts of the lists of the same type as `r` around it (`before`: what the previous block is printed as; the next
 * block as it is). Lists that touch merge when their markers are the same, so `r` must not take theirs. As every list
 * avoids the original marker of the one after it, that list can always keep its own.
 */
function listNeighbours(text: string, r: Record, prev: Record | undefined, before: string, next: Record | undefined): string[] {
  const type = r.pm.type;
  if (type.name !== 'bullet_list' && type.name !== 'ordered_list') return [];
  const out: string[] = [];
  if (prev && prev.pm.type === type) out.push(before);
  if (next && next.pm.type === type) out.push(text.slice(next.range.from, next.range.to));
  return out;
}

function formatRecord(text: string, r: Record, index: Index, style: RepoStyle, lists: readonly string[] = []): TextEdit | null {
  if (r.raw) return null;
  const breaks = style.lineWrap === 'preserve' ? textSources(r.src, r.range.from, new Map()) : undefined;
  const ctx: BlockPrintCtx = { text, style: effectiveStyle({}, style, false), mode: 'format', ...(breaks ? { breaks } : {}) };
  let t = printBlock(r.pm, null, 0, [], [], ctx);
  if (sharesListMarker(r.pm, t, lists)) {
    // In the repo style it would join a list next to it: another marker, or as it is.
    const alt = listWithOtherMarker(r.pm, t, lists, ctx);
    if (!alt) return null;
    t = printBlock(alt.node, null, 0, [], [], alt.ctx);
  }
  const old = text.slice(r.range.from, r.range.to);
  if (t === old || !formatsTo(t, r.pm, index, r.range.from === 0)) return null;
  return { from: r.range.from, to: r.range.to, insert: t };
}

/** The textblock sources of a block (absolute offsets), keyed by their ProseMirror nodes. */
function textSources(src: SrcNode, abs: number, out: Map<PMNode, { src: TextSrc; abs: number }>): Map<PMNode, { src: TextSrc; abs: number }> {
  if (src.kind === 'text') out.set(src.pm, { src, abs });
  else for (const c of srcChildren(src)) textSources(c, abs + c.from, out);
  return out;
}

function formatsTo(t: string, pm: PMNode, index: Index, docStart: boolean): boolean {
  const frag = parseFragment(t, definitionsSuffix(index.defs, t), docStart, index.conflicts);
  const { projected } = projectTopLevel(frag.text, fragmentNodes(frag), pm.type.schema, index.defs, frag.raw);
  return projected.length === 1 && blockKey(projected[0]!.pm) === blockKey(pm);
}

/**
 * Markdown as a ProseMirror slice without block ids: pasted plain text that looks like Markdown, the editor's
 * `insertMarkdown` command, the Markdown an asset insert returns (FR-EDIT-11, FR-EDIT-12). The text is read as the
 * middle of a document (a leading `---` block is a rule, not front matter). A single paragraph is an open slice, so
 * it flows into the paragraph at the cursor. The printer writes the inserted nodes in the repo style; raw syntax
 * stays verbatim.
 */
export function markdownToSlice(markdown: string, schema: Schema = createSchema()): Slice {
  const text = normalizeLineBreaks(markdown.replace(/^﻿/, ''));
  const frag = parseFragment(text);
  const { projected } = projectTopLevel(frag.text, fragmentNodes(frag), schema, collectDefs(frag.root.children as Nodes[]), frag.raw);
  const nodes = projected.map((p) => p.pm).filter((n) => !isEmptyParagraph(n));
  if (nodes.length === 0) return Slice.empty;
  const open = nodes.length === 1 && nodes[0]!.type.name === 'paragraph' ? 1 : 0;
  return stripBlockIds(new Slice(Fragment.from(nodes), open, open), { styles: true });
}

/** Dev-build invariant: the projection means what the canonical text means and its records match (IMPLEMENTATION §6 risk table). */
export function assertProjectionInSync(text: string, projection: Projection): void {
  const index = asIndex(projection.blocks);
  const doc = projection.doc;
  if (index.records.length !== doc.childCount) {
    throw new GitEditError('INTERNAL', 'The WYSIWYG projection is out of sync with the Markdown text (record count).', {
      details: { records: index.records.length, nodes: doc.childCount },
    });
  }
  index.records.forEach((r, i) => {
    if (r.pm !== doc.child(i))
      throw new GitEditError('INTERNAL', 'The WYSIWYG projection is out of sync with the Markdown text (node identity).', { details: { index: i } });
  });
  const parsed = parseDocument(text, index.conflicts);
  const fresh = projectParsedDocument(parsed, parsed.raw ?? [], doc.type.schema, newBlockId, index.conflicts);
  const a = topLevelKeys(doc);
  const b = topLevelKeys(fresh.doc);
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      throw new GitEditError('INTERNAL', 'The WYSIWYG projection is out of sync with the Markdown text.', {
        details: { block: i, projection: (a[i] ?? '').slice(0, 200), text: (b[i] ?? '').slice(0, 200) },
      });
    }
  }
  const ra = index.records.filter((r) => !r.phantom).map((r) => `${r.range.from}-${r.range.to}`);
  const rb = fresh.index.records.filter((r) => !r.phantom).map((r) => `${r.range.from}-${r.range.to}`);
  if (ra.join(',') !== rb.join(',')) {
    const k = ra.findIndex((x, i) => x !== rb[i]);
    throw new GitEditError('INTERNAL', 'The WYSIWYG projection is out of sync with the Markdown text (block ranges).', {
      details: { block: k, projection: ra[k] ?? null, text: rb[k] ?? null },
    });
  }
}

/** Applies a print result's edits to its input text (testing helper; equals `result.text`). */
export function applyPrint(text: string, result: PrintResult): string {
  return applyEdits(text, result.edits);
}

export { blockKey as semanticKey } from './internal/keys';
