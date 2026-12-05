import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { Nodes, RootContent } from 'mdast';
import { locateFrontMatter } from '@gitedit/markdown';
import { mapOffset, normalizeEdits, type TextEdit } from '@gitedit/text';
import { collectDefs, definitionsSuffix, type Defs } from './defs';
import { conflictReaching, farReaching, hasPageMarker } from './far';
import { blockKey } from './keys';
import { endOfLine, newBlockId, startOfLine } from './model';
import { conflictsUnstable, fragmentNodes, parseDocument, parseFragment } from './parser';
import { Index, phantomRecord, projectTopLevel, Record, recordFromProjected } from './records';

/**
 * Text → ProseMirror (IMPLEMENTATION 3.4 step 3): re-parse a block window around each changed range, rebuild only
 * those top-level nodes (unchanged neighbours keep their node identity), grow the window while its boundary
 * blocks parse differently (fences, lazy continuation, setext underlines), and fall back to a full parse when a
 * link or footnote definition changed (references elsewhere may change meaning).
 *
 * Edits far apart get a window each (D-36: an outside change in two sections, a formatter's many hunks, undo of a
 * change in several places): windows merge only when they overlap or touch, and the blocks between them are kept, so
 * the cost follows the changed blocks, not the distance between them.
 */

export interface ProjState {
  readonly text: string;
  readonly doc: PMNode;
  readonly index: Index;
  readonly defs: Defs;
}

export interface ReprojectResult {
  readonly state: ProjState;
  /** New records (nodes whose identity changed). */
  readonly changed: readonly Record[];
  /** `true` when the whole document was re-parsed. */
  readonly full: boolean;
}

function defsOfRecords(recs: readonly Record[]): string {
  const nodes: Nodes[] = [];
  for (const r of recs) for (const n of r.mdastNodes()) nodes.push(n as Nodes);
  return collectDefs(nodes).key;
}

function defsOfNodes(nodes: readonly RootContent[]): string {
  return collectDefs(nodes as Nodes[]).key;
}

/** Re-projects after `edits` (relative to `prev.text`) turned it into `textAfter`. */
export function reprojectEdits(prev: ProjState, edits: readonly TextEdit[], textAfter: string, schema: Schema): ReprojectResult {
  const sorted = normalizeEdits(edits);
  if (sorted.length === 0) return { state: prev.text === textAfter ? prev : { ...prev, text: textAfter }, changed: [], full: false };
  const recs = prev.index.records;
  if (recs.length === 0) return reprojectFull(prev, textAfter, schema);
  // Front matter appearing, disappearing or changing its extent: its closing fence may lie outside any block
  // window (a `---` line, then YAML that parses as other blocks), so the whole document is re-parsed.
  if (frontMatterChanged(prev.text, sorted, textAfter)) return reprojectFull(prev, textAfter, schema);
  // git's conflict regions (FR-GIT-03): which lines are markers is decided over the whole page (a region pairs marker
  // lines far apart, a fence opened in a version reaches past it), so a page with a region, a region left to Markdown,
  // or an opening or closing marker line (in a conflicted file any marker line) is re-projected in full (unchanged
  // blocks keep their nodes).
  const conflicts = prev.index.conflicts;
  if (conflicts) {
    const marker = (t: string) => hasPageMarker(t, conflicts.markerSize, conflicts.conflicted ?? false);
    if (prev.index.conflictsUnstable || prev.index.hasConflict || marker(prev.text) || marker(textAfter)) return reprojectFull(prev, textAfter, schema);
  }
  // A page without any marker line before and after the edit has no region a touched fence could change.
  const marked = conflicts !== null && (hasPageMarker(prev.text, conflicts.markerSize, true) || hasPageMarker(textAfter, conflicts.markerSize, true));
  // Far-reaching syntax on a touched line (before or after the edit) or in a touched raw block: whole document.
  for (const e of sorted) {
    const oldLines = prev.text.slice(startOfLine(prev.text, e.from), endOfLine(prev.text, e.to));
    const nFrom = mapOffset(sorted, e.from, -1);
    const nTo = mapOffset(sorted, e.to, 1);
    const newLines = textAfter.slice(startOfLine(textAfter, nFrom), endOfLine(textAfter, nTo));
    if (farReaching(oldLines) || farReaching(newLines)) return reprojectFull(prev, textAfter, schema);
    // A marker line (a `=======` starts a region in a conflicted file) or a fence on a touched line.
    if (conflicts && marked && (conflictReaching(oldLines, conflicts.markerSize) || conflictReaching(newLines, conflicts.markerSize)))
      return reprojectFull(prev, textAfter, schema);
    for (let i = firstEndingAt(recs, e.from); i < recs.length; i++) {
      const r = recs[i]!;
      if (r.range.from > e.to) break;
      if (r.raw && farReaching(prev.text.slice(r.range.from, r.range.to))) return reprojectFull(prev, textAfter, schema);
    }
  }
  // One unedited real block on each side is a window's context (phantom paragraphs have no bytes: skipped).
  const back = (i: number, n: number): number => {
    let k = Math.max(0, i - n);
    while (k > 0 && recs[k]!.phantom) k--;
    return k;
  };
  const forward = (i: number, n: number): number => {
    let k = Math.min(recs.length - 1, i + n);
    while (k < recs.length - 1 && recs[k]!.phantom) k++;
    return k;
  };
  // The records each edit affects, with context; windows that overlap or touch are one.
  const pending: Win[] = [];
  for (const e of sorted) {
    let a = firstEndingAt(recs, e.from);
    let b = a;
    while (b < recs.length && recs[b]!.range.from <= e.to) b++;
    if (b > a) b--;
    else {
      // Edit in a gap: the records around it.
      const k = firstStartingAt(recs, e.to);
      a = Math.max(0, k - 1);
      b = Math.min(recs.length - 1, k);
    }
    const w: Win = { i0: back(a, 1), i1: forward(b, 1), edits: [e] };
    const last = pending[pending.length - 1];
    if (last && w.i0 <= last.i1 + 1) {
      last.i0 = Math.min(last.i0, w.i0);
      last.i1 = Math.max(last.i1, w.i1);
      last.edits.push(e);
    } else pending.push(w);
  }
  // Windows over most of the document: one full parse costs less than many window parses.
  if (pending.reduce((n, w) => n + w.i1 - w.i0 + 1, 0) > recs.length / 2 && pending.length > 1) return reprojectFull(prev, textAfter, schema);
  // Grow each window until it parses on its own; one that reaches its neighbour merges with it.
  const done: (Win & { fresh: Record[] })[] = [];
  let k = 0;
  let cur: Win | null = null;
  let attempt = 0;
  while (cur || k < pending.length) {
    if (!cur) {
      cur = pending[k++]!;
      attempt = 0;
    }
    const prevWin = done[done.length - 1];
    if (prevWin && cur.i0 <= prevWin.i1 + 1) {
      done.pop();
      cur = { i0: Math.min(cur.i0, prevWin.i0), i1: Math.max(cur.i1, prevWin.i1), edits: [...prevWin.edits, ...cur.edits] };
      attempt = 0;
      continue;
    }
    const nextWin = pending[k];
    if (nextWin && nextWin.i0 <= cur.i1 + 1) {
      cur = { i0: Math.min(cur.i0, nextWin.i0), i1: Math.max(cur.i1, nextWin.i1), edits: [...cur.edits, ...nextWin.edits] };
      k++;
      attempt = 0;
      continue;
    }
    if (attempt >= 8) return reprojectFull(prev, textAfter, schema);
    const r = tryWindow(prev, cur.edits, sorted, textAfter, schema, cur.i0, cur.i1);
    if (r === 'defs' || r === null) return reprojectFull(prev, textAfter, schema);
    if ('grow' in r) {
      if (r.grow === 'start') cur.i0 = back(cur.i0, 2);
      else cur.i1 = forward(cur.i1, 2);
      if (cur.i0 === 0 && cur.i1 === recs.length - 1 && attempt > 2) return reprojectFull(prev, textAfter, schema);
      attempt++;
      continue;
    }
    done.push({ ...cur, fresh: r.fresh });
    cur = null;
  }
  return assemble(prev, textAfter, schema, done, prev.defs, false);
}

/** A block window: records `i0..i1` and the edits inside them. */
interface Win {
  i0: number;
  i1: number;
  readonly edits: TextEdit[];
}

/** The first record that ends at or after `offset` (records are sorted and disjoint; phantoms are points). */
function firstEndingAt(recs: readonly Record[], offset: number): number {
  let lo = 0;
  let hi = recs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recs[mid]!.range.to < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first record that starts at or after `offset`. */
function firstStartingAt(recs: readonly Record[], offset: number): number {
  let lo = 0;
  let hi = recs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recs[mid]!.range.from < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function frontMatterChanged(before: string, edits: readonly TextEdit[], after: string): boolean {
  if (!before.startsWith('---') && !after.startsWith('---')) return false;
  const a = locateFrontMatter(before);
  const b = locateFrontMatter(after);
  if (a === null || b === null) return a !== b;
  return mapOffset(edits, a.range.to, 1) !== b.range.to;
}

type WindowOutcome = { fresh: Record[] } | { grow: 'start' | 'end' } | 'defs' | null;

/**
 * Re-parses records `i0..i1` after `edits` (the window's own edits; `all`: every edit of the change, sorted, which
 * places the window in the new text). Returns the new records, or how the window must change.
 */
function tryWindow(prev: ProjState, edits: readonly TextEdit[], all: readonly TextEdit[], text: string, schema: Schema, i0: number, i1: number): WindowOutcome {
  const recs = prev.index.records;
  // The window's bytes run from its first to its last real record (phantom paragraphs have no bytes; their
  // position is the end of the previous block, so a line start computed from it could reach into that block).
  let fi = i0;
  while (fi < i1 && recs[fi]!.phantom) fi++;
  let li = i1;
  while (li > fi && recs[li]!.phantom) li--;
  const firstReal = recs[fi]!;
  const lastReal = recs[li]!;
  const wFrom = i0 === 0 ? 0 : firstReal.phantom ? firstReal.range.from : startOfLine(prev.text, firstReal.range.from);
  const wTo = i1 === recs.length - 1 ? prev.text.length : lastReal.range.to;
  // The window must contain every edit with unedited context around it.
  if (i0 > 0 && edits.some((e) => e.from <= wFrom)) return { grow: 'start' };
  if (i1 < recs.length - 1 && edits.some((e) => e.to >= wTo)) return { grow: 'end' };
  const nFrom = mapOffset(all, wFrom, -1);
  const nTo = mapOffset(all, wTo, 1);
  const wText = text.slice(nFrom, nTo);
  // A window at the document start may begin with front matter.
  const frag = parseFragment(wText, definitionsSuffix(prev.defs, wText), nFrom === 0, prev.index.conflicts);
  // The window ends in an open construct that swallowed the definitions: references may be unresolved.
  if (frag.absorbed) return 'defs';
  // A conflict region of the window is left to Markdown: the whole page decides what its marker lines are.
  if (conflictsUnstable(frag.doc)) return 'defs';
  const parseText = frag.text;
  const start = frag.start;
  const nodes: RootContent[] = fragmentNodes(frag);
  const raw = frag.raw;
  // Definitions changed inside the window → full parse.
  if (defsOfRecords(recs.slice(i0, i1 + 1)) !== defsOfNodes(nodes)) return 'defs';
  const { projected, styles } = projectTopLevel(parseText, nodes, schema, prev.defs, raw);
  const fresh = projected.map((p, k) => {
    const rec = recordFromProjected(p, 0, styles[k]!);
    const from = nFrom + (rec.range.from - start);
    return rec.with({ range: { from, to: from + (rec.range.to - rec.range.from) } });
  });
  // Boundary stability: unchanged neighbours must come back unchanged (phantom paragraphs never come back from a
  // parse: the first and last real records are compared).
  if (!firstReal.phantom) {
    const startEdited = edits.some((e) => e.from <= firstReal.range.to && e.to >= wFrom);
    const endEdited = edits.some((e) => e.to >= lastReal.range.from && e.from <= wTo);
    if (i0 > 0 && !startEdited) {
      const f = fresh[0];
      if (!f || !sameBlock(prev.text, firstReal, text, f)) return { grow: 'start' };
    }
    if (i1 < recs.length - 1 && !endEdited) {
      const l = fresh[fresh.length - 1];
      if (!l || !sameBlock(prev.text, lastReal, text, l)) return { grow: 'end' };
    }
  }
  if (i1 < recs.length - 1 && fresh.length && fresh[fresh.length - 1]!.range.to > nTo) return { grow: 'end' };
  // Far-reaching syntax that became (or stopped being) block syntax, e.g. `<details>` lines that an unclosed fence
  // had swallowed: its partners may lie outside the window.
  const farBlocks = (rs: readonly Record[], t: string): string =>
    rs
      .filter((r) => (r.raw || r.pm.type.name === 'details') && farReaching(t.slice(r.range.from, r.range.to)))
      .map((r) => t.slice(r.range.from, r.range.to))
      .join('\u0000');
  if (farBlocks(recs.slice(i0, i1 + 1), prev.text) !== farBlocks(fresh, text)) return 'defs';
  return { fresh };
}

function sameBlock(textA: string, a: Record, textB: string, b: Record): boolean {
  if (a.range.to - a.range.from !== b.range.to - b.range.from) return false;
  if (textA.slice(a.range.from, a.range.to) !== textB.slice(b.range.from, b.range.to)) return false;
  return blockKey(a.pm) === blockKey(b.pm);
}

/**
 * Replaces the records of each window (`i0..i1`, sorted, disjoint) by its `fresh` records, keeping identity for
 * unchanged blocks; the records between windows move by the length change of the edits before them.
 */
function assemble(
  prev: ProjState,
  text: string,
  schema: Schema,
  windows: readonly { readonly i0: number; readonly i1: number; readonly edits: readonly TextEdit[]; readonly fresh: readonly Record[] }[],
  defs: Defs,
  full: boolean,
  unstable = false,
): ReprojectResult {
  const recs = prev.index.records;
  let all: Record[] = [];
  const changed: Record[] = [];
  let next = 0;
  let delta = 0;
  for (const w of windows) {
    for (let i = next; i < w.i0; i++) all.push(recs[i]!.shifted(delta));
    const old = recs.slice(w.i0, w.i1 + 1);
    // Match unchanged blocks (same bytes) in order.
    let k = 0;
    for (const f of w.fresh) {
      let reused: Record | null = null;
      for (let q = k; q < old.length; q++) {
        const o = old[q]!;
        if (
          !o.phantom &&
          o.range.to - o.range.from === f.range.to - f.range.from &&
          prev.text.slice(o.range.from, o.range.to) === text.slice(f.range.from, f.range.to) &&
          blockKey(o.pm) === blockKey(f.pm)
        ) {
          reused = o.shifted(f.range.from - o.range.from);
          k = q + 1;
          break;
        }
      }
      if (reused) all.push(reused);
      else {
        all.push(f);
        changed.push(f);
      }
    }
    for (const e of w.edits) delta += e.insert.length - (e.to - e.from);
    next = w.i1 + 1;
  }
  for (let i = next; i < recs.length; i++) all.push(recs[i]!.shifted(delta));
  if (!all.some((r) => r.pm.type.name !== 'front_matter')) {
    const ph = phantomRecord(schema, all.length ? all[all.length - 1]!.range.to : 0, newBlockId());
    all = [...all, ph];
    changed.push(ph);
  }
  const docChildren: PMNode[] = all.map((r) => r.pm);
  const sameDoc = docChildren.length === prev.doc.childCount && docChildren.every((c, i) => c === prev.doc.child(i));
  const doc = sameDoc ? prev.doc : schema.nodes['doc']!.create(null, docChildren);
  return { state: { text, doc, index: new Index(all, defs, undefined, undefined, prev.index.conflicts, unstable), defs }, changed, full };
}

/** Full re-parse; unchanged blocks keep their records and nodes. */
export function reprojectFull(prev: ProjState, text: string, schema: Schema): ReprojectResult {
  const doc = parseDocument(text, prev.index.conflicts);
  const defs = collectDefs(doc.mdast.children as Nodes[]);
  const { projected, styles } = projectTopLevel(doc.text, doc.mdast.children, schema, defs, doc.raw ?? []);
  const fresh = projected.map((p, k) => recordFromProjected(p, 0, styles[k]!));
  // Reuse needs equal bytes *and* an equal key, so blocks whose meaning changed with the definitions are replaced.
  return assemble(prev, text, schema, [{ i0: 0, i1: prev.index.records.length - 1, edits: [], fresh }], defs, true, conflictsUnstable(doc));
}
