import { Slice, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, NodeSelection, Selection, TextSelection, type Transaction } from 'prosemirror-state';
import { CellSelection } from 'prosemirror-tables';
import { ReplaceStep, type StepMap } from 'prosemirror-transform';
import {
  BRIDGE_META,
  NODE,
  markdownToSlice,
  printChange,
  syncTransaction,
  type CanonicalChange,
  type CanonicalDocument,
  type ChangeOrigin,
  type Projection,
} from '@gitedit/md-bridge';
import type { TextEdit } from '@gitedit/text';
import { safeToOffset, safeToPm } from './positions';

/**
 * Where pasted and dropped files land while they are written (FR-EDIT-12, D-36). A file is stored through
 * `host.insertAsset` before its Markdown goes in, which can take seconds on a slow disk; meanwhile the user types on,
 * selects other text, switches to Source or closes the editor, and the file still goes where it was pasted.
 *
 * Each paste or drop is a {@link FileTarget}, kept twice:
 *
 * - in canonical offsets, per page document ({@link pendingFiles}): moved through every canonical change while any
 *   file is written, so it works in Source mode and after the editor was closed;
 * - as a {@link FilePlace} in the document of the WYSIWYG view that shows it (`Wysiwyg` maps it through its
 *   transactions): exact where the Markdown is ambiguous (a place between blocks, an empty paragraph, either side of
 *   an insertion the printer made at the place). A keystroke maps it in O(steps) and converts it to offsets again
 *   only where the printed edit may have moved them otherwise: in the textblock the keystroke changed, or where the
 *   printer could have made its edit instead ({@link printedZones}). A re-projection, undo or Source edit around it,
 *   or a file this view did not land, drops it: the offsets know better then.
 *
 * Where a file goes:
 *
 * - A caret stays in front of text typed at it (the paste came first), and on its side of text deleted at it that an
 *   undo or redo puts back. A selection keeps what is left of it (all of it deleted: the place it was); once text is
 *   typed or another file lands strictly inside it, or it overlaps another pasted selection, it is no longer replaced:
 *   the file goes in front of what is there. A caret at the start of a pasted selection is a place in front of it. A
 *   selection the user made meanwhile is never replaced (one the file lands next to keeps what it held); selected table
 *   cells only when the user has exactly them selected as the file lands, else the file goes to the start of the
 *   top-left cell. Select all replaces the whole page wherever the user's selection is as the file lands, unless
 *   anything was inserted in the page meanwhile: then the file goes in front of the first block.
 * - A place between blocks (a gap cursor) gets a new paragraph; an empty paragraph gets the file in front of what was
 *   typed there; a caret whose text was deleted up to a table, code block, list or quote gets a new paragraph in front
 *   of that block; a place that became part of a code block lands just after that block, a caret in front of the front
 *   matter just after that (a selection there, such as the whole page, is replaced).
 * - Files pasted at the same place (caret, selection, selected block) land in paste order, whichever is written
 *   first, also across an undo and redo of one of them and across editors on the same page.
 * - Through the view the file goes in as a paste (undoable); straight in the text the printed paste is applied as one
 *   edit at that place, so the user's selection there maps exactly and stays theirs ({@link landInText}).
 * - Limits: without the view's place (Source shown, the editor closed, or a re-projection around it) a gap or selected
 *   block inside a list, quote or table goes after its top-level block; a whole-text `reload` (one edit) moves a place
 *   inside the changed text to its start, like the user's caret; an undo that puts back text deleted and retyped at a
 *   caret in one step, or text deleted inside a run of equal characters, can put the file one character off (the side
 *   is recorded at the printer's offset); a write that never settles keeps its target and the document's listener
 *   until the document is dropped (a closed editor only as long as the host holds the write).
 */

// ---------------------------------------------------------------------------------------------- places

/** Where a file goes in a view's document. */
export interface FilePlace {
  readonly from: number;
  readonly to: number;
  /**
   * - `text`: a caret or a text selection; collapsed outside inline content, a place between blocks (a gap cursor)
   *   where the file gets its own paragraph.
   * - `node`: a selected node, replaced like a selection.
   * - `cells`: selected table cells, from the start of the top-left one to the end of the bottom-right one. They are
   *   replaced only when the user has exactly them selected as the file lands; else the file goes to the start of the
   *   top-left cell and no cell is cleared.
   * - `all`: the whole page (select all), replaced as a whole as on a fast disk, wherever the user's selection is when
   *   the file lands. Anything inserted in the page meanwhile makes it a place in front of the first block (nothing is
   *   replaced then); deletions keep it.
   */
  readonly kind: 'text' | 'node' | 'cells' | 'all';
}

/**
 * A place in canonical offsets. `block`: a place between top-level blocks (`from === to`) or whole top-level blocks
 * (a selected block), never text inside one: a gap cursor or an empty paragraph has no text to hold on to (an empty
 * paragraph is not in the Markdown at all).
 */
export interface FileOffsets {
  readonly from: number;
  readonly to: number;
  readonly block: boolean;
  /** The whole page (a `FilePlace` of kind `all`): `from`/`to` are only informative. */
  readonly all?: boolean;
}

/** One paste or drop of files while they are written (FR-EDIT-12, D-36). */
export interface FileTarget {
  /** Paste order in the page: files pasted at the same place land in this order. */
  readonly seq: number;
  /** Where its files go, in the current canonical text. */
  at: FileOffsets;
  /**
   * For a caret: on which side of it (`-1` in front) each deletion at it was, latest last, by what puts the deleted text
   * back: an undo (deletions typed, redone or from outside) or a redo (deletions an undo made). The undo or redo that
   * puts it back puts the caret on the same side again: text deleted up to the caret and undone comes back in front of
   * it, a file that landed, then was undone and redone, stays in front of the next file of the paste.
   */
  readonly deleted: { readonly undo: (-1 | 1)[]; readonly redo: (-1 | 1)[] };
}

const caretPlace = (pos: number): FilePlace => ({ from: pos, to: pos, kind: 'text' });

/** `a` and `b` are the same place of the same kind. */
function samePlace(a: FilePlace, b: FilePlace): boolean {
  return a.from === b.from && a.to === b.to && a.kind === b.kind;
}

/** The place of a selection. */
export function placeOfSelection(sel: Selection): FilePlace {
  if (sel instanceof AllSelection) return { from: 0, to: sel.to, kind: 'all' };
  if (sel instanceof NodeSelection) return { from: sel.from, to: sel.to, kind: 'node' };
  if (sel instanceof CellSelection) {
    // Each range is a cell's content (cells are textblocks); document order puts the top-left cell first.
    let from = sel.$from.pos;
    let to = sel.$to.pos;
    for (const r of sel.ranges) {
      from = Math.min(from, r.$from.pos);
      to = Math.max(to, r.$to.pos);
    }
    return { from, to, kind: 'cells' };
  }
  return { from: sel.from, to: sel.to, kind: 'text' };
}

/** `place` (in `doc`, which `p` projects) in canonical offsets. O(blocks): it resolves positions. */
export function placeToOffsets(doc: PMNode, p: Projection, place: FilePlace): FileOffsets {
  if (place.kind === 'all') return { from: 0, to: safeToOffset(p, doc.content.size), block: false, all: true };
  // Selected cells in the Markdown: the start of the top-left one.
  const { from, to, kind } = place.kind === 'cells' ? caretPlace(place.from) : place;
  const text = (): FileOffsets => {
    const start = safeToOffset(p, from);
    return { from: start, to: to === from ? start : safeToOffset(p, to), block: false };
  };
  const $from = doc.resolve(from);
  const inline = $from.parent.inlineContent;
  if (kind === 'node' ? inline : from < to) return text();
  const records = p.blocks.records;
  const r = records[$from.index(0)];
  // A caret in text; in an empty top-level paragraph (not in the Markdown at all) the place in front of it.
  if (inline) return $from.depth === 1 && r && r.range.from === r.range.to ? { from: r.range.from, to: r.range.from, block: true } : text();
  // Between blocks or a selected block inside a list, quote or table: after the top-level block.
  if ($from.depth > 0) return { from: r?.range.to ?? 0, to: r?.range.to ?? 0, block: true };
  if (kind === 'node' && r) return { from: r.range.from, to: r.range.to, block: true };
  const at = r ? r.range.from : (records[records.length - 1]?.range.to ?? 0);
  return { from: at, to: at, block: true };
}

/**
 * The position in front of the top-level block whose Markdown starts at `offset` when no caret there holds that offset
 * (a table, code block, list or quote, whose text starts after its syntax), else `null`. A caret target lands there
 * after the text it was in was deleted up to that block: the file then goes where that text was, not into the block.
 */
function blockStartGap(doc: PMNode, p: Projection, offset: number): number | null {
  const records = p.blocks.records;
  const count = Math.min(records.length, doc.childCount);
  let pos = 0;
  for (let i = 0; i < count && records[i]!.range.from <= offset; i++) {
    const node = doc.child(i);
    if (records[i]!.range.from === offset) {
      if (node.isTextblock && !node.type.spec.code) return null;
      const pm = Math.max(0, Math.min(doc.content.size, safeToPm(p, offset, 1)));
      const $pm = doc.resolve(pm);
      return $pm.parent.inlineContent && !$pm.parent.type.spec.code && safeToOffset(p, pm) === offset ? null : pos;
    }
    pos += node.nodeSize;
  }
  return null;
}

/** Canonical offsets as a place in `doc` (which `p` projects): text where possible; a place between top-level blocks for `block`. */
function offsetsToPlace(doc: PMNode, p: Projection, at: FileOffsets): FilePlace {
  const size = doc.content.size;
  if (at.all) return { from: 0, to: size, kind: 'all' };
  if (!at.block) {
    const gap = at.from === at.to ? blockStartGap(doc, p, at.from) : null;
    if (gap !== null) return caretPlace(gap);
    const from = Math.max(0, Math.min(size, safeToPm(p, at.from, 1)));
    const to = at.from === at.to ? from : Math.max(0, Math.min(size, safeToPm(p, at.to, -1)));
    return { from: Math.min(from, to), to: Math.max(from, to), kind: 'text' };
  }
  // Before the first top-level block that starts at or after the offset (after the one the offset is in); in the empty
  // paragraph there, if any (it has no text in the Markdown: its record is a point).
  const records = p.blocks.records;
  const count = Math.min(records.length, doc.childCount);
  let i = 0;
  let pos = 0;
  for (; i < count && records[i]!.range.from < at.from; i++) pos += doc.child(i).nodeSize;
  const r = i < count ? records[i]! : null;
  if (r && at.from < at.to && r.range.from === at.from && r.range.to === at.to) return { from: pos, to: pos + doc.child(i).nodeSize, kind: 'node' };
  const empty = r && r.range.from === at.from && r.range.to === at.from && doc.child(i).isTextblock && doc.child(i).content.size === 0;
  return caretPlace(empty ? pos + 1 : pos);
}

/** Every pending target's place in `doc` (which `p` projects): the view's own where it has one (`known`), else from its offsets. */
export function placesOf(pending: PendingFiles, doc: PMNode, p: Projection, known?: ReadonlyMap<FileTarget, FilePlace>): Map<FileTarget, FilePlace> {
  const places = new Map<FileTarget, FilePlace>();
  for (const t of pending.targets) places.set(t, known?.get(t) ?? offsetsToPlace(doc, p, t.at));
  return places;
}

// ---------------------------------------------------------------------------------------------- mapping

/** One replaced range of a change: `[oldStart, oldEnd)` became `[newStart, newEnd)` (new positions include earlier ranges). */
type Replaced = readonly [oldStart: number, oldEnd: number, newStart: number, newEnd: number];

/** The replaced ranges of canonical edits (sorted, relative to the text before them). */
function replacedByEdits(edits: readonly TextEdit[]): Replaced[] {
  const out: Replaced[] = [];
  let delta = 0;
  for (const e of edits) {
    out.push([e.from, e.to, e.from + delta, e.from + delta + e.insert.length]);
    delta += e.insert.length - (e.to - e.from);
  }
  return out;
}

/** The replaced ranges of one ProseMirror step. */
function replacedByStep(map: StepMap): Replaced[] {
  const out: Replaced[] = [];
  map.forEach((oldStart, oldEnd, newStart, newEnd) => out.push([oldStart, oldEnd, newStart, newEnd]));
  return out;
}

/**
 * Moves a position through one change. `start` / `end`: a range's edge, which leaves out what is inserted at it or
 * replaces it. `-1` / `1`: a caret, which goes to that side of what is inserted at it, stays in front of a replacement
 * starting at it and after one ending at it (as ProseMirror maps).
 */
function movePos(pos: number, changes: readonly Replaced[], side: 'start' | 'end' | -1 | 1): number {
  let delta = 0;
  for (const [oldStart, oldEnd, newStart, newEnd] of changes) {
    if (oldStart > pos) break;
    if (pos <= oldEnd) {
      if (side === 'start') return newEnd;
      if (side === 'end') return newStart;
      if (oldStart < oldEnd && pos === oldStart) return newStart;
      if (oldStart < oldEnd && pos === oldEnd) return newEnd;
      return side < 0 ? newStart : newEnd;
    }
    delta = newEnd - oldEnd;
  }
  return pos + delta;
}

/**
 * Moves a target through one change. A caret goes to the `caret` side of what is inserted at it. A range keeps what is
 * left of it, without what is inserted at its edges; once anything is inserted strictly inside it, it collapses to a
 * caret at its start, so nothing typed or landed there meanwhile is replaced later.
 */
function moveRange(from: number, to: number, changes: readonly Replaced[], caret: -1 | 1): [number, number] {
  if (from === to) {
    const at = movePos(from, changes, caret);
    return [at, at];
  }
  const inside = changes.some(([oldStart, oldEnd, newStart, newEnd]) => newEnd > newStart && oldStart > from && oldEnd < to);
  const start = movePos(from, changes, 'start');
  return [start, inside ? start : Math.max(start, movePos(to, changes, 'end'))];
}

/** A place after a transaction; `touched`: a step replaced something in its textblock, or at or inside it. */
interface MappedPlace {
  readonly place: FilePlace;
  readonly touched: boolean;
}

/**
 * `a` and `b` are the same nodes with the same text, whatever their attributes (other block ids, a list that became
 * loose): a position in one is the same position in the other.
 */
function sameShape(a: PMNode, b: PMNode): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.childCount !== b.childCount || a.text !== b.text) return false;
  for (let i = 0; i < a.childCount; i++) if (!sameShape(a.child(i), b.child(i))) return false;
  return true;
}

/**
 * Step `i` of `tr` (a re-projection) replaced whole nodes, and those up to `pos` by nodes of the same shape (new block
 * ids, a list that became loose): every position up to `pos` stays where it was.
 */
function sameUpTo(tr: Transaction, i: number, pos: number): boolean {
  const step = tr.steps[i];
  const before = tr.docs[i];
  if (!(step instanceof ReplaceStep) || !before || step.slice.openStart || step.slice.openEnd) return false;
  const old = before.slice(step.from, step.to);
  if (old.openStart || old.openEnd) return false;
  let at = step.from;
  for (let k = 0; k < old.content.childCount && at < pos; k++) {
    const node = old.content.child(k);
    if (k >= step.slice.content.childCount || !sameShape(node, step.slice.content.child(k))) return false;
    at += node.nodeSize;
  }
  return true;
}

/** `[from, to]` (positions in `doc`) widened to the textblocks it starts and ends in. */
function textblocksAround(doc: PMNode, from: number, to: number): [number, number] {
  const $from = doc.resolve(from);
  const $to = to === from ? $from : doc.resolve(to);
  return [$from.parent.inlineContent ? $from.start() : from, $to.parent.inlineContent ? $to.end() : to];
}

/**
 * Maps `place` through a transaction (see {@link moveRange}); `null` when a bridge transaction (a re-projection, an
 * undo, an edit in Source) replaced content around or inside it, or inserted some at a caret: what is there now was not
 * typed there, the canonical offsets know better. Nodes replaced by nodes of the same shape (new block ids, other
 * attributes) keep the positions in them, and a node's new attributes replace only its edge tokens. `touched`: a step
 * changed the place's textblock (the printer diffs a changed textblock as a whole: the edit it prints can be anywhere
 * in it) or something at or inside the place. O(steps) (a bridge step over the place also compares the nodes it
 * replaced up to the place).
 */
function mapPlace(place: FilePlace, tr: Transaction, caret: -1 | 1): MappedPlace | null {
  if (place.kind === 'all') {
    // Deletions keep the whole page; anything inserted makes it the place in front of the first block.
    const changes = tr.mapping.maps.flatMap((m) => replacedByStep(m));
    if (!changes.length) return { place, touched: false };
    const inserted = changes.some(([, , newStart, newEnd]) => newEnd > newStart);
    return { place: inserted ? caretPlace(0) : { from: 0, to: tr.doc.content.size, kind: 'all' }, touched: true };
  }
  const bridge = tr.getMeta(BRIDGE_META) === true;
  let from = place.from;
  let to = place.to;
  let touched = false;
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const changes = replacedByStep(tr.mapping.maps[i]!);
    if (!changes.length) continue;
    if (bridge) {
      if (from === to && changes.some(([oldStart, oldEnd, newStart, newEnd]) => oldStart === from && oldEnd === from && newEnd > newStart)) return null;
      if (changes.some(([oldStart, oldEnd]) => oldStart < to && oldEnd > from)) {
        if (sameUpTo(tr, i, to)) continue;
        return null;
      }
    }
    touched ||= changes.some(([oldStart, oldEnd]) => {
      const [start, end] = textblocksAround(tr.docs[i]!, oldStart, oldEnd);
      return start <= to && end >= from;
    });
    [from, to] = moveRange(from, to, changes, caret);
  }
  // A selection that collapsed (all of it deleted, or text typed inside) is a caret now.
  return { place: { from, to, kind: from < to || place.from === place.to ? place.kind : 'text' }, touched };
}

/** Maps `place` through `trs` as a caret that stays in front of what is inserted at it (see {@link mapPlace}). */
export function mapPlaceThrough(place: FilePlace, trs: readonly Transaction[]): MappedPlace | null {
  let out: MappedPlace = { place, touched: false };
  for (const tr of trs) {
    const next = mapPlace(out.place, tr, -1);
    if (!next) return null;
    out = { place: next.place, touched: out.touched || next.touched };
  }
  return out;
}

/** A range of the canonical text (both ends included). */
export type Zone = readonly [from: number, to: number];

/**
 * Where the printer could have made each of its `edits` (relative to `before`) instead, in the text after them
 * (`after`): the edit's range, widened over the equal characters an insertion or a deletion can slide across with the
 * same result ("l" typed in "Hel|lo" can be printed after "Hell", a list item typed in front of an equal one after
 * it). Mapping moves offsets outside these zones exactly; offsets in one may belong on the other side of the edit
 * (D-36). O(edits + the equal characters around them).
 */
export function printedZones(edits: readonly TextEdit[], before: string, after: string): Zone[] {
  const out: Zone[] = [];
  let delta = 0;
  for (const e of edits) {
    const at = e.from + delta;
    if (e.from === e.to) out.push(slide(after, at, at + e.insert.length));
    else if (e.insert === '') {
      const [l, r] = slide(before, e.from, e.to);
      out.push([at - (e.from - l), at + (r - e.to)]);
    } else out.push([at, at + e.insert.length]);
    delta += e.insert.length - (e.to - e.from);
  }
  return out;
}

/** Where `text[from, to)` could be instead with the same text around it: within `[l, r)`. */
function slide(text: string, from: number, to: number): [l: number, r: number] {
  const n = to - from;
  let l = from;
  while (l > 0 && text.charCodeAt(l - 1) === text.charCodeAt(l - 1 + n)) l--;
  let r = to;
  while (r < text.length && text.charCodeAt(r) === text.charCodeAt(r - n)) r++;
  return [l, r];
}

/** `at` is in one of `zones` (see {@link printedZones}). */
export function inZones(at: FileOffsets, zones: readonly Zone[]): boolean {
  return zones.some(([from, to]) => from <= at.to && to >= at.from);
}

// ---------------------------------------------------------------------------------------------- landing

/**
 * Where a file at `from..to` goes instead: just after the code block `from` is in (a file never goes into code) or, for
 * a caret, just after the front matter it is in front of (nothing goes before it; a selection there, such as the whole
 * page, is replaced); `null` when it can go there.
 */
function movedOut(doc: PMNode, from: number, to = from): number | null {
  const $pos = doc.resolve(Math.max(0, Math.min(doc.content.size, from)));
  if ($pos.parent.type.spec.code) return $pos.after();
  const next = from === to && $pos.depth === 0 ? $pos.nodeAfter : null;
  return next && next.type.name === NODE.frontMatter ? $pos.pos + next.nodeSize : null;
}

/**
 * What a file at `place` replaces: a selection, or a position between blocks where it gets its own paragraph. Never a
 * place in a code block (it became one after the paste) or a caret in front of the front matter: just after it instead
 * ({@link movedOut}). Selected cells: the start of the top-left one (they are replaced only as a paste on the user's
 * selection).
 */
function landingSelection(doc: PMNode, place: FilePlace): Selection | number {
  if (place.kind === 'all') return new AllSelection(doc);
  const size = doc.content.size;
  const from = Math.max(0, Math.min(size, place.from));
  let to = place.kind === 'cells' ? from : Math.max(from, Math.min(size, place.to));
  if (place.kind === 'node') {
    const node = doc.nodeAt(from);
    if (node && from + node.nodeSize === to && NodeSelection.isSelectable(node)) return NodeSelection.create(doc, from);
    to = from; // the node is gone: where it was
  }
  const out = movedOut(doc, from, to);
  if (out !== null) return out;
  const $from = doc.resolve(from);
  if (from === to || doc.resolve(to).parent.type.spec.code) return $from.parent.inlineContent ? TextSelection.create(doc, from) : from;
  return TextSelection.between($from, doc.resolve(to));
}

/**
 * The user's selection after a file landed elsewhere: a text selection keeps what it held, without the file landed at
 * its edges (as CodeMirror maps a selection in Source); other selections map as usual.
 */
function mapSelection(sel: Selection, tr: Transaction): Selection {
  if (!(sel instanceof TextSelection) || sel.empty) return sel.map(tr.doc, tr.mapping);
  const from = tr.mapping.map(sel.from, 1);
  const to = Math.max(from, tr.mapping.map(sel.to, -1));
  const forward = sel.anchor < sel.head;
  return TextSelection.between(tr.doc.resolve(forward ? from : to), tr.doc.resolve(forward ? to : from));
}

/**
 * The paste of a written file's `slice` at `target` (FR-EDIT-12, D-36) and where every pending target is after it
 * (`places`: each one's place in `state.doc`).
 *
 * - `asPaste` and the user's selection is the target's place (selected cells too): it is replaced like any paste (as on
 *   a fast disk; a caret in front of the front matter or in code takes the file where it goes instead), the caret
 *   follows the file into view.
 * - Else the file goes at the target and the selection stays where it is (mapped; a text selection keeps what it
 *   held). Selected cells the user no longer has selected are a caret at the start of the top-left cell. Selected
 *   targets that overlap (an edge of one strictly inside the other: a caret pasted inside, or two selections that share
 *   text) are not replaced, whichever is written first: each file goes in front of its own.
 * - The target becomes a caret after the file (the next file of the paste goes after it). Other targets at the same
 *   place (the same caret, the same selection) go after the file when pasted later, in front of it when pasted
 *   earlier; at a place between blocks, and over a replaced block, they go into the file's paragraph.
 *
 * `used`: where the file went in `state.doc` (the range it replaced, or the position between blocks).
 */
export function landFile(
  state: EditorState,
  slice: Slice,
  target: FileTarget,
  places: ReadonlyMap<FileTarget, FilePlace>,
  asPaste: boolean,
): { tr: Transaction; next: Map<FileTarget, FilePlace>; used: FilePlace } {
  const doc = state.doc;
  const sel = state.selection;
  const here = placeOfSelection(sel);
  const covers = (a: FilePlace, pos: number) => pos > a.from && pos < a.to;
  const overlaps = (a: FilePlace, b: FilePlace) => covers(a, b.from) || covers(a, b.to);
  const settled = (p: FilePlace) => (p.kind === 'cells' && !samePlace(p, here) ? caretPlace(p.from) : p);
  const own = settled(places.get(target)!);
  let place = own;
  const others = new Map<FileTarget, FilePlace>();
  for (const [t, p] of places) {
    if (t === target) continue;
    const other = settled(p);
    if (overlaps(own, other)) place = caretPlace(own.from);
    others.set(t, overlaps(other, own) ? caretPlace(other.from) : other);
  }
  const tr = state.tr.setMeta('uiEvent', 'paste');
  const mine = asPaste && samePlace(here, place);
  const replaced = mine && movedOut(doc, place.from, place.to) === null;
  let gap: number | null = null;
  let caret: number;
  let used: FilePlace;
  if (replaced) {
    if (sel.empty && !sel.$from.parent.inlineContent) gap = sel.from;
    used = place;
    tr.replaceSelection(slice);
    caret = tr.selection.head;
  } else {
    const at = landingSelection(doc, place);
    if (typeof at === 'number') {
      gap = at;
      used = caretPlace(at);
      tr.replace(at, at, new Slice(slice.content, 0, 0));
      caret = Selection.near(tr.doc.resolve(tr.mapping.map(at, 1)), -1).head;
    } else {
      used = { from: at.from, to: at.to, kind: at instanceof AllSelection ? 'all' : at instanceof NodeSelection ? 'node' : 'text' };
      tr.setSelection(at).replaceSelection(slice);
      caret = tr.selection.head;
    }
  }
  // Between blocks or over a block the file got a paragraph of its own (where the fitting put it: a gap in a table splits
  // the table): the caret goes to its end, files pasted earlier there to its start. Else in front of it in the text,
  // where the paste put it (selected cells: in the cell it went into).
  const para = gap !== null || !doc.resolve(used.from).parent.inlineContent ? insertedParagraph(tr, slice) : null;
  if (para) caret = para.end;
  const before = para ? para.start : pastedAt(tr, used.from);
  if (!replaced) tr.setSelection(mine ? Selection.near(tr.doc.resolve(caret), -1) : mapSelection(sel, tr));
  if (mine) tr.scrollIntoView();
  // At the same place between blocks: a caret there, or in the code block (in front of the front matter) it left.
  const atGap = (o: FilePlace) => gap !== null && o.from === o.to && (o.from === gap || movedOut(doc, o.from) === gap);
  const sameSelection = (o: FilePlace) => used.from < used.to && o.from === used.from && o.to === used.to;
  const next = new Map<FileTarget, FilePlace>([[target, caretPlace(caret)]]);
  for (const [t, other] of others) {
    const later = t.seq > target.seq;
    if (atGap(other) || sameSelection(other)) next.set(t, caretPlace(later ? caret : before));
    else {
      const moved = mapPlace(other, tr, later ? 1 : -1);
      if (moved) next.set(t, moved.place);
    }
  }
  return { tr, next, used };
}

/** Where `tr` (a paste) put the file: the start of the range its first step replaced (`fallback` without steps), in `tr.doc`. */
function pastedAt(tr: Transaction, fallback: number): number {
  let at: number | null = null;
  tr.mapping.maps[0]?.forEach((oldStart) => (at ??= oldStart));
  return tr.mapping.map(at ?? fallback, -1);
}

/** The content range of the paragraph holding a file's `slice` that `tr` inserted as a block, or `null`. */
function insertedParagraph(tr: Transaction, slice: Slice): { start: number; end: number } | null {
  const file = slice.content.childCount === 1 ? slice.content.firstChild : null;
  if (!file?.isTextblock) return null;
  let found: { start: number; end: number } | null = null;
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      tr.doc.nodesBetween(rest.map(newStart, -1), rest.map(newEnd, 1), (node, pos) => {
        if (found) return false;
        if (node.isTextblock && node.content.eq(file.content)) found = { start: pos + 1, end: pos + node.nodeSize - 1 };
        return !node.isTextblock;
      });
    });
  });
  return found;
}

/**
 * The change from `before` to `after` as one edit of `before`'s `[from, to)`, when it is one (`null` otherwise): the
 * printer's minimal splice can start elsewhere when the text around the place repeats (in front of an image it starts
 * after the shared `![`), which would move a caret in the Markdown after the file.
 */
function editAt(before: string, after: string, from: number, to: number): TextEdit | null {
  const tail = before.length - to;
  if (from > to || tail < 0 || after.length < from + tail) return null;
  if (!after.startsWith(before.slice(0, from)) || !after.endsWith(before.slice(to))) return null;
  return { from, to, insert: after.slice(from, after.length - tail) };
}

/**
 * Puts a written file's Markdown at `target` straight in the canonical text (Source shown, the editor closed): the
 * same paste on the projection as in Edit ({@link landFile}), printed like a WYSIWYG edit (escaping, gaps and code
 * blocks as in Edit) and applied as one text edit at the place the file went, so the canonical selection (CodeMirror's
 * in Source) maps exactly and stays the user's. Every target's offsets are then taken from the paste's places
 * (through the new projection), except where the text means something else than the paste (a correction): there the
 * offsets mapped through the change stay. A view catches up when it is shown.
 */
export function landInText(doc: CanonicalDocument, markdown: string, target: FileTarget): void {
  const p = doc.projection;
  const slice = markdownToSlice(markdown, doc.schema);
  if (slice.size === 0) return;
  const pending = pendingFiles(doc);
  const { tr, next, used } = landFile(EditorState.create({ doc: p.doc }), slice, target, placesOf(pending, p.doc, p), false);
  const text = doc.text;
  const printed = printChange({ text, blocks: p.blocks, before: p.doc, after: tr.doc, style: doc.style });
  const at = placeToOffsets(p.doc, p, used);
  const exact = editAt(text, printed.text, at.from, at.to);
  pending.land(target, () => doc.apply(exact ? [exact] : printed.edits, { userEvent: 'input.paste' }));
  // Through the sync to the new projection: nodes of the same shape keep the places, other differences drop those in them.
  const projection = doc.projection;
  const sync = syncTransaction(EditorState.create({ doc: tr.doc }), projection.doc);
  const via = !sync ? [] : sync.doc.eq(projection.doc) ? [sync] : null;
  for (const [t, place] of next) {
    const moved = via && mapPlaceThrough(place, via);
    if (moved) t.at = placeToOffsets(projection.doc, projection, moved.place);
  }
}

// ---------------------------------------------------------------------------------------------- per document

/**
 * The files being written into one page document (D-36), shared by every editor on it (closed and opened again while
 * a file is written, files pasted in both keep their order): the targets in canonical offsets, moved through every
 * change of the document by one listener while any is pending (nothing listens otherwise). It holds no view, so a
 * closed editor is not kept alive by the document.
 */
export class PendingFiles {
  readonly targets = new Set<FileTarget>();
  /**
   * How many files landed. A view drops its places from before one it did not land itself (straight in the text, or
   * through another editor on the page): the sync that shows such a file cannot tell on which side of it a place at the
   * same spot belongs (the offsets were set exactly).
   */
  landings = 0;
  #landing: FileTarget | null = null;
  #seq = 0;
  #off: (() => void) | null = null;

  constructor(private readonly doc: CanonicalDocument) {}

  /** A new target at `at` (offsets in the current text). */
  add(at: FileOffsets): FileTarget {
    const target: FileTarget = { seq: ++this.#seq, at, deleted: { undo: [], redo: [] } };
    this.targets.add(target);
    this.#off ??= this.doc.changes.subscribe((c) => this.#move(c));
    return target;
  }

  /** All files of `target` are written (or failed). */
  delete(target: FileTarget): void {
    this.targets.delete(target);
    if (this.targets.size) return;
    this.#off?.();
    this.#off = null;
  }

  /**
   * Runs `change`, which puts a file of `target` into the document, with the landing rules for the offsets it moves:
   * `target` becomes a caret after the file, targets at the same place pasted later stay after it, earlier ones in
   * front ({@link landFile} decides the same for the view's places). These offsets count where no place in a view
   * does: straight in the text before the exact offsets are known, and where the printed projection was corrected.
   */
  land(target: FileTarget, change: () => void): void {
    this.landings++;
    this.#landing = target;
    try {
      change();
    } finally {
      this.#landing = null;
    }
  }

  #move(c: CanonicalChange): void {
    const changes = replacedByEdits(c.edits);
    for (const t of this.targets) moveTarget(t, changes, this.#landing, c.origin);
  }
}

/**
 * Moves `t`'s offsets through one canonical change (`changes`, relative to the text before it; see {@link moveRange}).
 * While `landing`'s file goes in: `landing` becomes a caret after it, other carets go after it when pasted later. A
 * caret records on which side of it each deletion at it was, and goes to that side again when an undo or redo puts the
 * text back (see {@link FileTarget.deleted}).
 */
function moveTarget(t: FileTarget, changes: readonly Replaced[], landing: FileTarget | null, origin: ChangeOrigin): void {
  if (t === landing) {
    const at = movePos(t.at.to, changes, 'start');
    t.at = { from: at, to: at, block: false };
    t.deleted.undo.length = t.deleted.redo.length = 0;
    return;
  }
  if (t.at.all) {
    // See FilePlace `all`: anything inserted makes it the place in front of the first block.
    const inserted = changes.some(([, , newStart, newEnd]) => newEnd > newStart);
    t.at = inserted ? { from: 0, to: 0, block: true } : { ...t.at, to: movePos(t.at.to, changes, 'end') };
    return;
  }
  const { from, to, block } = t.at;
  let side: -1 | 1 = landing !== null && t.seq > landing.seq ? 1 : -1;
  if (from === to) {
    const deletion = changes.find(([oldStart, oldEnd, newStart, newEnd]) => oldStart < oldEnd && newStart === newEnd && oldStart <= from && from <= oldEnd);
    if (deletion) t.deleted[origin === 'undo' ? 'redo' : 'undo'].push(deletion[1] === from ? 1 : -1);
    else if (
      (origin === 'undo' || origin === 'redo') &&
      changes.some(([oldStart, oldEnd, newStart, newEnd]) => oldStart === from && oldEnd === from && newEnd > newStart)
    )
      side = t.deleted[origin].pop() ?? side;
  }
  const [f, tt] = moveRange(from, to, changes, side);
  t.at = { from: f, to: tt, block };
}

const pending = new WeakMap<CanonicalDocument, PendingFiles>();

/** The files being written into `doc` (created on first use; dropped with the document). */
export function pendingFiles(doc: CanonicalDocument): PendingFiles {
  let files = pending.get(doc);
  if (!files) pending.set(doc, (files = new PendingFiles(doc)));
  return files;
}
