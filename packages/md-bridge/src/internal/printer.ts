import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { Nodes } from 'mdast';
import { locateFrontMatter } from '@gitedit/markdown';
import { applyEdits, normalizeEdits, type TextEdit } from '@gitedit/text';
import type { BlockId, PrintStrategy, PrintedBlock, RepoStyle } from '../types';
import { PARTIAL_CONTAINERS, familyOf, forcedBlankLine, listMarkerMoved, listWithOtherMarker, noteForcedBlankLine, printBlock } from './block-print';
import { collectDefs, definitionsSuffix } from './defs';
import { conflictReaching, farReaching, hasPageMarker } from './far';
import { fastPath } from './fastpath';
import { blockKey, isEmptyParagraph, startsWithText } from './keys';
import { endOfLine, newBlockId, startOfLine, type LeafSrc } from './model';
import { fragmentNodes, parseFragment } from './parser';
import { rebind } from './rebind';
import { Index, phantomRecord, projectTopLevel, Record } from './records';
import { reprojectEdits, reprojectFull, type ProjState } from './reproject';
import { posToOffset } from './selection';
import { effectiveStyle } from './style';

/**
 * ProseMirror transaction → minimal text edits (IMPLEMENTATION 3.4 step 2):
 * 0. the window: identical leading and trailing top-level nodes are clean and skipped (one clean neighbour on each
 *    side stays as context), so a keystroke costs O(changed blocks), not O(document);
 * 1. dirty blocks = top-level nodes whose identity changed (pointer compare; ids, then position pair the rest);
 * 2. each dirty block is printed (typing fast path, else the preserving block printer) and validated by re-parsing
 *    it in context, with the fallback chain raw splice → escaped splice → whole-block reprint → adopt the bytes
 *    (with `lineWrap: <n>`, a rewrapped print that fails is retried unwrapped first);
 * 3. gaps between blocks are reused where the neighbours were adjacent, else synthesized (one blank line, fewer
 *    after a block that already ends with line breaks); neighbours are validated as a pair when the gap has no
 *    blank line, when they can merge, or when a block lost the tightly preceding block it continued;
 * 4. one normalized batch is emitted; adopted blocks, merges with neighbours, definition changes, far-reaching
 *    syntax and front matter appearing or disappearing are re-projected (corrective transaction, Q-09).
 */

/**
 * A corrective print (Q-09): the bytes could not encode the WYSIWYG change, so the projection adopts what they mean.
 * Contains document text: for local diagnostics (dev builds log it; a user may choose to share it as a corpus
 * sample).
 */
export interface CorrectionSample {
  /** `no-encoding`: no Markdown means the edited block; `neighbour`: blocks merged or changed their neighbour;
   * `context`: a definition or far-reaching syntax changed the meaning of other blocks. */
  readonly reason: 'no-encoding' | 'neighbour' | 'context';
  /** Bytes of the block before the change (`''` for a new block) and as printed. */
  readonly before: string;
  readonly after: string;
  /** Semantic keys of what the editor wanted and of what the bytes mean. */
  readonly wanted: string;
  readonly adopted: string;
}

let correctionListener: ((sample: CorrectionSample) => void) | null = null;

/** Receives every corrective print (Q-09); `null` stops it. */
export function setCorrectionListener(listener: ((sample: CorrectionSample) => void) | null): void {
  correctionListener = listener;
}

export interface PrintArgs {
  readonly state: ProjState;
  readonly after: PMNode;
  readonly style: RepoStyle;
  readonly schema: Schema;
}

export interface PrintOutcome {
  readonly edits: TextEdit[];
  readonly state: ProjState;
  readonly blocks: PrintedBlock[];
  readonly corrective: boolean;
  readonly reprojected: BlockId[];
  /** The offset in the new text of a position in `after`, as printed before corrections (`null`: not there). */
  readonly offsetOfAfter: (pos: number) => number | null;
}

/** An offset for a position of `after` from a state whose document has the shape of `after` around it. */
function offsetsFrom(state: ProjState, after: PMNode): (pos: number) => number | null {
  return (pos) => (sameShapeAt(state.doc, after, pos) ? posToOffset(state.doc, state.index, pos) : null);
}

/** Is `pos` in the same node path in `a` and `b` (same types, starts and sizes), so that it means the same place? */
function sameShapeAt(a: PMNode, b: PMNode, pos: number): boolean {
  if (pos < 0 || pos > b.content.size) return false;
  if (a === b) return true;
  if (a.content.size !== b.content.size || a.childCount !== b.childCount) return false;
  const $a = a.resolve(pos);
  const $b = b.resolve(pos);
  if ($a.depth !== $b.depth) return false;
  for (let d = 1; d <= $a.depth; d++) {
    if ($a.node(d).type !== $b.node(d).type || $a.start(d) !== $b.start(d) || $a.node(d).content.size !== $b.node(d).content.size) return false;
  }
  return true;
}

type Piece = { readonly kind: 'orig'; readonly from: number; readonly to: number } | { readonly kind: 'text'; readonly text: string };

interface Entry {
  pm: PMNode;
  rec: Record | null;
  clean: boolean;
  /** The block id is already used by an earlier node (split) or missing. */
  needsId: boolean;
}

interface Printed {
  /** Bytes of the block; `null` = original bytes of `rec`. */
  readonly text: string | null;
  /** Records for the block, ranges relative to the block start. */
  readonly records: readonly Record[];
  readonly strategy: PrintStrategy | null;
  readonly adopt: boolean;
  /** The ProseMirror node(s) the result doc gets for this entry. */
  readonly nodes: readonly PMNode[];
  /** Printed by the typing fast path (inline-only change, validated in place). */
  readonly fast?: boolean;
  /** The change added, removed or edited far-reaching syntax (validated against the whole document). */
  readonly far?: boolean;
  /** The node is the user's with the `tight` of its lists as printed (a correction that keeps its structure). */
  readonly retight?: boolean;
}

/** Far-reaching syntax in the old or new bytes of a changed block (fast path: only the lines around the splice). */
function farChange(oldText: string, newText: string): boolean {
  return oldText !== newText && (farReaching(oldText) || farReaching(newText));
}

function hasBlankLine(s: string): boolean {
  return /\n[ \t]*\n/.test(s);
}

/** Text of the closing fence a code block needs when a block is appended after it (unclosed at the end of the file). */
function closingFenceNeeded(rec: Record): string | null {
  const src = rec.src;
  if (src.kind !== 'leaf' || !src.code) return null;
  const code = (src as LeafSrc).code!;
  if (code.close || code.open === null || !code.fence) return null;
  return '\n' + code.fence;
}

export function printTransaction(args: PrintArgs): PrintOutcome {
  const { state: prev, after, schema } = args;
  const text = prev.text;
  const before = prev.doc;
  if (before === after) return { edits: [], state: prev, blocks: [], corrective: false, reprojected: [], offsetOfAfter: offsetsFrom(prev, after) };
  const allRecs = prev.index.records;
  const nR = allRecs.length;
  const nA = after.childCount;
  // 0. The changed window: identical leading and trailing top-level nodes are clean (structural sharing makes this a
  // pointer compare per block) and need no work; one clean neighbour on each side stays in the window as context
  // for gaps and neighbour validation. That neighbour is a real block: empty paragraphs (phantom records, no bytes)
  // next to the change come along with it, so one empty paragraph anywhere does not make every keystroke print the
  // whole document.
  let lo = 0;
  let hi = 0;
  while (lo < nR && lo < nA && after.child(lo) === allRecs[lo]!.pm) lo++;
  while (hi < nR - lo && hi < nA - lo && after.child(nA - 1 - hi) === allRecs[nR - 1 - hi]!.pm) hi++;
  if (lo === nR && lo === nA) {
    const same = { ...prev, doc: after };
    return { edits: [], state: same, blocks: [], corrective: false, reprojected: [], offsetOfAfter: offsetsFrom(same, after) };
  }
  lo = Math.max(0, lo - 1);
  hi = Math.max(0, hi - 1);
  while (lo > 0 && allRecs[lo]!.phantom) lo--;
  while (hi > 0 && allRecs[nR - 1 - hi]!.phantom) hi--;
  const recs = lo === 0 && hi === 0 ? allRecs : allRecs.slice(lo, nR - hi);
  const phantomsIn = (rs: readonly Record[]): number => rs.reduce((n, r) => n + (r.phantom ? 1 : 0), 0);
  const windowPhantoms = prev.index.hasPhantom ? phantomsIn(recs) : 0;
  const real = windowPhantoms ? recs.filter((r) => !r.phantom) : recs;
  const realIdx = new Map<Record, number>();
  real.forEach((r, i) => realIdx.set(r, i));
  // 1. Classify the new top-level nodes of the window.
  const recByPm = new Map<PMNode, Record>();
  for (const r of recs) recByPm.set(r.pm, r);
  const inWindow = (r: Record | undefined): r is Record => !!r && recByPm.get(r.pm) === r;
  const used = new Set<Record>();
  const usedIds = new Set<string>();
  const entries: Entry[] = [];
  for (let i = lo; i < nA - hi; i++) {
    const c = after.child(i);
    let rec = recByPm.get(c) ?? null;
    let clean = false;
    if (rec && !used.has(rec)) clean = true;
    else {
      rec = null;
      const id = c.attrs['blockId'] as string | null;
      if (id) {
        const r = prev.index.byId(id);
        if (inWindow(r) && !used.has(r) && familyOf(r.pm.type.name) === familyOf(c.type.name)) rec = r;
      }
    }
    if (rec) used.add(rec);
    const id = c.attrs['blockId'] as string | null;
    // Ids of blocks outside the window belong to their clean nodes there.
    const needsId = !clean && (!id || usedIds.has(id) || (!rec && prev.index.byId(id) !== undefined));
    if (id) usedIds.add(id);
    entries.push({ pm: c, rec, clean, needsId });
  }
  // Positional pairing of id-less nodes with unused records between anchors.
  {
    let recIdx: Map<Record, number> | null = null;
    const indexOfRec = (r: Record): number => {
      if (!recIdx) {
        recIdx = new Map();
        recs.forEach((x, k) => recIdx!.set(x, k));
      }
      return recIdx.get(r) ?? -1;
    };
    let lastAnchor = -1;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.rec) continue;
      if (i > 0 && entries[i - 1]!.rec) lastAnchor = indexOfRec(entries[i - 1]!.rec!);
      let j = i;
      while (j < entries.length && !entries[j]!.rec) j++;
      const nextAnchor = j < entries.length ? indexOfRec(entries[j]!.rec!) : recs.length;
      let k = lastAnchor + 1;
      for (let q = i; q < j; q++) {
        while (k < nextAnchor && (used.has(recs[k]!) || recs[k]!.phantom)) k++;
        if (k < nextAnchor && familyOf(recs[k]!.pm.type.name) === familyOf(entries[q]!.pm.type.name)) {
          entries[q]!.rec = recs[k]!;
          used.add(recs[k]!);
          k++;
        }
      }
      i = j - 1;
    }
  }
  // An unclosed fence (only possible in the last real block of the document) that gets a successor needs a closing
  // fence.
  const forceClose = new Map<Entry, string>();
  {
    const lastReal = hi === 0 ? real[real.length - 1] : undefined;
    const i = lastReal ? entries.findIndex((e) => e.clean && e.rec === lastReal) : -1;
    if (i >= 0) {
      let successor = false;
      for (let k = i + 1; k < entries.length && !successor; k++) if (!isEmptyParagraph(entries[k]!.pm)) successor = true;
      const fence = successor ? closingFenceNeeded(lastReal!) : null;
      if (fence) forceClose.set(entries[i]!, fence);
    }
  }
  // 2. Print the dirty blocks. The first block of a document is validated as the document start (a leading `---`
  // block may be front matter there).
  const repo = args.style;
  const headTo = real.length ? real[0]!.range.from : 0;
  const tailFrom = real.length ? real[real.length - 1]!.range.to : 0;
  const docStartEntry = lo === 0 && headTo === 0 ? 0 : -1;
  // A document that starts with a `---` rule (not front matter): a new `---` rule anywhere would close front matter.
  const dashStart = text.startsWith('---') && allRecs[0]?.pm.type.name !== 'front_matter';
  const printed: Printed[] = entries.map((e, k) => printEntry(e, prev, repo, schema, forceClose.get(e) ?? null, k === docStartEntry, dashStart));
  // 3. Assemble pieces with gaps.
  const pieces: Piece[] = [];
  const pieceOf: (number | null)[] = [];
  pieces.push({ kind: 'orig', from: 0, to: headTo });
  let prevE: { e: Entry; p: Printed } | null = null;
  const typeChanged = (e: Entry): boolean => !!e.rec && !e.clean && e.rec.pm.type !== e.pm.type;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const p = printed[i]!;
    const empty = p.text === '' || (p.text === null && e.rec?.phantom);
    if (empty) {
      pieceOf.push(null);
      continue;
    }
    if (prevE) {
      const aText = prevE.p.text ?? (prevE.e.rec ? text.slice(prevE.e.rec.range.from, prevE.e.rec.range.to) : '');
      pieces.push(gapPiece(prevE.e, e, typeChanged(prevE.e) || typeChanged(e), real, realIdx, text, aText));
    }
    pieceOf.push(pieces.length);
    if (p.text === null && e.rec) pieces.push({ kind: 'orig', from: e.rec.range.from, to: e.rec.range.to });
    else pieces.push({ kind: 'text', text: p.text ?? '' });
    prevE = { e, p };
  }
  pieces.push(tailPiece(text, tailFrom, real[real.length - 1], prevE ? pieces[pieces.length - 1]! : null));
  // 3b. Neighbour validation: a block printed by the general path is parsed together with a neighbour when the
  // gap between them has no blank line (`para` + `-` would turn the paragraph into a setext heading) or the pair
  // can merge (two lists with the same marker, an unclosed fence or HTML block, indented continuation).
  const forcedAdopt = new Set<number>();
  /** Pairs that went through validation (entry indexes), for the check beyond pairs (3c). */
  const validated: { a: number; b: number; atStart: boolean }[] = [];
  {
    const pieceText = (pc: Piece): string => (pc.kind === 'orig' ? text.slice(pc.from, pc.to) : pc.text);
    /**
     * The bytes of the real block before (`dir` -1) or after (1) the block printed as piece `pk`: the one printed in the
     * window, else the first one outside it (empty paragraphs have no bytes); `''` at the document's edge.
     */
    const neighbourText = (pk: number, dir: -1 | 1): string => {
      const q = pk + 2 * dir;
      if (q >= 1 && q <= pieces.length - 2) return pieceText(pieces[q]!);
      let k = dir < 0 ? lo - 1 : nR - hi;
      while (k >= 0 && k < nR && allRecs[k]!.phantom) k += dir;
      return k >= 0 && k < nR ? text.slice(allRecs[k]!.range.from, allRecs[k]!.range.to) : '';
    };
    // A block that followed its old predecessor without a blank line may depend on it (an empty list item cannot
    // interrupt a paragraph, lazy continuation): when that predecessor is no longer in front of it unchanged, the
    // block is validated in its new context.
    const lostTight = (b: Entry, pred: Entry | null): boolean => {
      const ib = b.rec && !b.rec.phantom ? realIdx.get(b.rec) : undefined;
      if (ib === undefined || ib === 0) return false;
      const old = real[ib - 1]!;
      if (hasBlankLine(text.slice(old.range.to, b.rec!.range.from))) return false;
      return !pred || pred.rec !== old || !pred.clean;
    };
    let prevIdx = -1;
    for (let i = 0; i < entries.length; i++) {
      const pi = pieceOf[i];
      if (pi === null || pi === undefined) continue;
      if (prevIdx < 0) {
        const b = entries[i]!;
        const pb = printed[i]!;
        if (!pb.adopt && pb.nodes.length === 1 && lostTight(b, null)) {
          const atStart = pi === 1 && headTo === 0 && lo === 0;
          if (!aloneOk(pieceText(pieces[pi]!), pb.nodes[0]!, prev, schema, atStart)) forcedAdopt.add(i);
        }
      }
      if (prevIdx >= 0) {
        const a = entries[prevIdx]!;
        const b = entries[i]!;
        const pa = printed[prevIdx]!;
        const pb = printed[i]!;
        const general = (p: Printed, e: Entry): boolean => !(e.clean && p.text === null) && !p.fast;
        // Neighbours that were adjacent keep their relation unless one was printed by the general path; blocks that
        // became neighbours (something between them was deleted or emptied) are always checked.
        const ia = a.rec && !a.rec.phantom ? realIdx.get(a.rec) : undefined;
        const ib = b.rec && !b.rec.phantom ? realIdx.get(b.rec) : undefined;
        const wereAdjacent = ia !== undefined && ib === ia + 1;
        // The blank line the printer wrote in front of `b` (a list whose first item was empty after a paragraph) goes
        // once `b` can follow on the next line again; while it cannot, the node printed for `b` keeps the note.
        if (!b.clean && b.rec && wereAdjacent && forcedBlankLine(b.rec.pm) && !pa.adopt && !pb.adopt && pa.nodes.length === 1 && pb.nodes.length === 1) {
          const gi = pi - 1;
          const aText = pieceText(pieces[pieceOf[prevIdx]!]!);
          const bText = pieceText(pieces[pi]!);
          const atStart = prevIdx === docStartEntry && pieceOf[prevIdx] === 1 && headTo === 0;
          if (pieceText(pieces[gi]!) === '\n\n' && pairOk(aText, '\n', bText, pa.nodes[0]!, pb.nodes[0]!, prev, schema, atStart))
            pieces[gi] = { kind: 'text', text: '\n' };
          else noteForcedBlankLine(pb.nodes[0]!);
        }
        if (
          (general(pa, a) || general(pb, b) || !wereAdjacent) &&
          !pa.adopt &&
          !pb.adopt &&
          pa.nodes.length === 1 &&
          pb.nodes.length === 1 &&
          a.pm.type.name !== 'front_matter'
        ) {
          const gi = pi - 1;
          const gap = pieceText(pieces[gi]!);
          const aText = pieceText(pieces[pieceOf[prevIdx]!]!);
          const bText = pieceText(pieces[pi]!);
          const atStart = prevIdx === docStartEntry && pieceOf[prevIdx] === 1 && headTo === 0;
          // A gap that is not the original one between these two blocks (synthesized or borrowed) can change where
          // an open construct at the end of the first block ends.
          const gp = pieces[gi]!;
          const gapKept = wereAdjacent && gp.kind === 'orig' && gp.from === a.rec!.range.to && gp.to === b.rec!.range.from;
          if (!gapKept || !hasBlankLine(gap) || riskyPair(pa.nodes[0]!, pb.nodes[0]!, aText, bText) || lostTight(b, a)) {
            validated.push({ a: prevIdx, b: i, atStart });
            if (!pairOk(aText, gap, bText, pa.nodes[0]!, pb.nodes[0]!, prev, schema, atStart)) {
              if (!hasBlankLine(gap) && pairOk(aText, '\n\n', bText, pa.nodes[0]!, pb.nodes[0]!, prev, schema, atStart)) {
                pieces[gi] = { kind: 'text', text: '\n\n' };
                noteForcedBlankLine(pb.nodes[0]!);
              } else {
                // A new or reprinted list next to a list of the same type and marker merges with it: another marker. A
                // reprinted one is written with its own marker (its `bullet` / `delimiter`), also the rest of a list
                // split by Enter twice whose items were edited, and the empty line between the parts has no bytes. So
                // does a list that an empty paragraph now separates from its neighbour list (the text between them was
                // deleted: the rest of a list split by a paragraph whose text was deleted again): ProseMirror keeps the
                // two lists and the empty line, which the merge would drop. It keeps its bytes but the markers, and gets
                // its own marker back once text separates them again (3d).
                const emptied = !wereAdjacent && i - prevIdx > 1;
                const fresh = (e: Entry, p: Printed): boolean => general(p, e) || (emptied && !!e.rec && !e.rec.phantom);
                const other = (k: number, own: string, ownStart: boolean, ok: (t: string) => boolean): boolean => {
                  const node = printed[k]!.nodes[0]!;
                  const rec = entries[k]!.rec && !entries[k]!.rec!.phantom ? entries[k]!.rec : null;
                  // The marker must differ from both neighbours (the block before and the block after), also when one of
                  // them is outside the window.
                  const pk = pieceOf[k]!;
                  const around = [neighbourText(pk, -1), neighbourText(pk, 1)];
                  const ctx = rec
                    ? { text, style: effectiveStyle(rec.style, repo), mode: 'raw' as const }
                    : { text, style: effectiveStyle({}, repo), mode: 'fresh' as const };
                  const alt = listWithOtherMarker(node, own, around, ctx);
                  if (!alt) return false;
                  const t = rec ? printBlock(alt.node, rec.src, rec.range.from, [], [], alt.ctx) : printBlock(alt.node, null, 0, [], [], alt.ctx);
                  const v = verifyTop(t, node, prev, schema, rec, ownStart);
                  if (!v || !ok(t)) return false;
                  printed[k] = { ...printed[k]!, text: t, records: [v], strategy: 'block-reprint', nodes: [node] };
                  pieces[pieceOf[k]!] = { kind: 'text', text: t };
                  return true;
                };
                const [na, nb] = [pa.nodes[0]!, pb.nodes[0]!];
                const done =
                  (fresh(b, pb) && other(i, bText, false, (t) => pairOk(aText, gap, t, na, nb, prev, schema, atStart))) ||
                  (fresh(a, pa) && other(prevIdx, aText, atStart, (t) => pairOk(t, gap, bText, na, nb, prev, schema, atStart)));
                if (!done) forcedAdopt.add(general(pb, b) ? i : prevIdx);
              }
            }
          }
        }
      }
      prevIdx = i;
    }
    // 3c. Beyond pairs: a validated pair `a b` can still change how `b` relates to the block after it. Two
    // tab-indented code lines after an empty quote are two code blocks; once the quote has a paragraph (and a blank
    // line after it) they merge, although `b` and `c` are unchanged and were adjacent. So the pair is re-checked
    // together with the next real block `c` (in the window, or the first clean block after it) whenever `b` and `c`
    // can interact; when the three blocks do not parse as themselves, `b` is adopted (its re-projection grows over
    // `c`).
    for (const { a: ia, b: ib, atStart } of validated) {
      if (forcedAdopt.has(ia) || forcedAdopt.has(ib)) continue;
      const pa = printed[ia]!;
      const pb = printed[ib]!;
      if (pa.adopt || pb.adopt || pa.nodes.length !== 1 || pb.nodes.length !== 1) continue;
      let next: { text: string; gap: string; node: PMNode } | null = null;
      for (let k = ib + 1; k < entries.length && !next; k++) {
        const pk = pieceOf[k];
        if (pk === null || pk === undefined) continue;
        const p = printed[k]!;
        if (p.adopt || forcedAdopt.has(k) || p.nodes.length !== 1) break;
        next = { text: pieceText(pieces[pk]!), gap: pieceText(pieces[pk - 1]!), node: p.nodes[0]! };
      }
      if (!next && hi > 0 && pieceOf[ib] === pieces.length - 2) {
        const bRec = entries[ib]!.rec;
        // The first real block after the window (empty paragraphs have no bytes).
        let ci = nR - hi;
        while (ci < nR - 1 && allRecs[ci]!.phantom) ci++;
        const c = allRecs[ci]!;
        // Only for the clean context block at the end of the window: its original gap to the block after it is kept.
        if (bRec && entries[ib]!.clean && printed[ib]!.text === null && !c.phantom && bRec.range.to <= c.range.from)
          next = { text: text.slice(c.range.from, c.range.to), gap: text.slice(bRec.range.to, c.range.from), node: c.pm };
      }
      if (!next) continue;
      const bText = pieceText(pieces[pieceOf[ib]!]!);
      if (hasBlankLine(next.gap) && !riskyPair(pb.nodes[0]!, next.node, bText, next.text)) continue;
      const aText = pieceText(pieces[pieceOf[ia]!]!);
      const gap = pieceText(pieces[pieceOf[ib]! - 1]!);
      if (!seqOk([aText, bText, next.text], [gap, next.gap], [pa.nodes[0]!, pb.nodes[0]!, next.node], prev, schema, atStart)) forcedAdopt.add(ib);
    }
    // 3d. A list written with another marker to stay apart from a neighbour list (`listWithOtherMarker`: the rest of a
    // list split by an empty paragraph) gets its own marker back as soon as no neighbour merges with it any more (text
    // typed into that paragraph), so its untouched lines read as they did before the split (FR-EDIT-02).
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const pi = pieceOf[i];
      if (pi === null || pi === undefined || !e.clean || !e.rec || printed[i]!.text !== null || forcedAdopt.has(i)) continue;
      const own = text.slice(e.rec.range.from, e.rec.range.to);
      if (!listMarkerMoved(e.pm, own)) continue;
      // A copy: the unchanged node itself prints as its bytes. Its items keep theirs, numbers included; only the markers change.
      const t = printBlock(e.pm.type.create(e.pm.attrs, e.pm.content, e.pm.marks), e.rec.src, e.rec.range.from, [], [], {
        text,
        style: effectiveStyle(e.rec.style, repo),
        mode: 'raw',
      });
      const atStart = i === docStartEntry && pi === 1 && headTo === 0;
      const v = t === own ? null : verifyTop(t, e.pm, prev, schema, e.rec, atStart);
      if (!v) continue;
      // The real blocks next to it: printed in the window, else the first ones outside it (their gaps are kept).
      let before: { text: string; gap: string; node: PMNode; atStart: boolean } | null = null;
      let after: { text: string; gap: string; node: PMNode } | null = null;
      let ok = true;
      let j = i - 1;
      while (j >= 0 && (pieceOf[j] === null || pieceOf[j] === undefined)) j--;
      if (j >= 0) {
        ok = printed[j]!.nodes.length === 1 && !printed[j]!.adopt && !forcedAdopt.has(j);
        const pj = pieceOf[j]!;
        before = {
          text: pieceText(pieces[pj]!),
          gap: pieceText(pieces[pi - 1]!),
          node: printed[j]!.nodes[0]!,
          atStart: j === docStartEntry && pj === 1 && headTo === 0,
        };
      } else {
        let k = lo - 1;
        while (k >= 0 && allRecs[k]!.phantom) k--;
        const r = k >= 0 ? allRecs[k]! : null;
        if (r) before = { text: text.slice(r.range.from, r.range.to), gap: text.slice(r.range.to, headTo), node: r.pm, atStart: r.range.from === 0 };
      }
      j = i + 1;
      while (j < entries.length && (pieceOf[j] === null || pieceOf[j] === undefined)) j++;
      if (j < entries.length) {
        ok &&= printed[j]!.nodes.length === 1 && !printed[j]!.adopt && !forcedAdopt.has(j);
        const pj = pieceOf[j]!;
        after = { text: pieceText(pieces[pj]!), gap: pieceText(pieces[pj - 1]!), node: printed[j]!.nodes[0]! };
      } else if (hi > 0) {
        let k = nR - hi;
        while (k < nR - 1 && allRecs[k]!.phantom) k++;
        const r = allRecs[k]!;
        if (!r.phantom) after = { text: text.slice(r.range.from, r.range.to), gap: text.slice(tailFrom, r.range.from), node: r.pm };
      }
      if (!ok) continue;
      if (before && before.node.type.name !== 'front_matter' && !pairOk(before.text, before.gap, t, before.node, e.pm, prev, schema, before.atStart)) continue;
      if (after && !pairOk(t, after.gap, after.text, e.pm, after.node, prev, schema, atStart)) continue;
      printed[i] = { text: t, records: [v], strategy: 'preserving', adopt: false, nodes: [e.pm] };
      pieces[pi] = { kind: 'text', text: t };
    }
  }
  // 4. Positions, records, edits.
  const starts: number[] = [];
  let pos = 0;
  for (const pc of pieces) {
    starts.push(pos);
    pos += pc.kind === 'orig' ? pc.to - pc.from : pc.text.length;
  }
  const edits = piecesToEdits(pieces, text);
  const newText = applyEdits(text, edits);
  // Records and nodes before the window are kept as they are.
  const newRecords: Record[] = lo > 0 ? allRecs.slice(0, lo) : [];
  const docNodes: PMNode[] = [];
  for (let i = 0; i < lo; i++) docNodes.push(after.child(i));
  const blocks: PrintedBlock[] = [];
  let corrective = false;
  const reprojected: BlockId[] = [];
  const adoptRanges: { from: number; to: number }[] = [];
  const dirtyIds = new Set<BlockId>();
  const oldDirty: Record[] = [];
  const newDirty: Record[] = [];
  for (const r of recs) if (!used.has(r)) oldDirty.push(r);
  let cursor = headTo;
  let oldCursor = headTo;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const p = printed[i]!;
    const pi = pieceOf[i];
    if (pi === null || pi === undefined) {
      // Empty paragraph: a phantom record at the current position. A block that printed as nothing although it is
      // not an empty paragraph (no encoding at all) is replaced by the phantom paragraph it was adopted as.
      const adopted = p.adopt && p.nodes[0] !== undefined && p.nodes[0] !== e.pm ? p.nodes[0] : null;
      const src = adopted ?? e.pm;
      const own = src.attrs['blockId'] as string | null;
      const id = (e.needsId && !adopted) || !own ? newBlockId() : own;
      const node = id === own ? src : withId(src, id);
      if (node !== e.pm) reprojected.push(id);
      if (adopted) corrective = true;
      newRecords.push(phantomRecord(schema, cursor, id, node));
      docNodes.push(node);
      if (e.rec && !e.clean) oldDirty.push(e.rec);
      continue;
    }
    const start = starts[pi]!;
    const pc = pieces[pi]!;
    const len = pc.kind === 'orig' ? pc.to - pc.from : pc.text.length;
    cursor = start + len;
    if (e.clean && p.text === null && e.rec) {
      newRecords.push(e.rec.shifted(start - e.rec.range.from));
      docNodes.push(e.pm);
      oldCursor = e.rec.range.to;
      if (forcedAdopt.has(i)) {
        // An unchanged block that merges with its new neighbour (lists with the same marker): adopt the meaning.
        corrective = true;
        adoptRanges.push({ from: start, to: start + len });
        reprojected.push(e.rec.id);
        blocks.push({ id: e.rec.id, strategy: 'adopt-bytes', edits: [] });
      }
      continue;
    }
    if (e.rec) oldDirty.push(e.rec);
    // Whitespace that follows the block on its last line belongs to it (the parser's ranges include it; only `$$`
    // display math stops at its fence): the bytes after a block are usually a line ending, except where a block
    // was written in front of a whitespace-only line.
    let ext = 0;
    while (newText.charCodeAt(start + len + ext) === 32 || newText.charCodeAt(start + len + ext) === 9) ext++;
    if (ext > 0 && !(start + len + ext === newText.length || newText.charCodeAt(start + len + ext) === 10)) ext = 0;
    p.records.forEach((r, k) => {
      const last = k === p.records.length - 1;
      const grow = last && ext > 0 && !(r.pm.type.name === 'math_block' && r.pm.attrs['syntax'] === 'dollar') ? ext : 0;
      const nr = r.with({
        range: { from: start + r.range.from, to: start + r.range.to + grow },
        ...(grow ? { src: { ...r.src, to: r.src.to + grow } } : {}),
      });
      newRecords.push(nr);
      newDirty.push(nr);
      dirtyIds.add(nr.id);
    });
    docNodes.push(...p.nodes);
    if (p.adopt || forcedAdopt.has(i)) {
      corrective = true;
      adoptRanges.push({ from: start, to: start + len });
      for (const r of p.records) reprojected.push(r.id);
    } else if (p.nodes.length === 1 && p.nodes[0] !== e.pm) {
      reprojected.push(p.records[0]!.id);
      if (p.retight) corrective = true;
    }
    if (p.strategy) {
      const oFrom = e.rec && !e.rec.phantom ? e.rec.range.from : oldCursor;
      const oTo = e.rec && !e.rec.phantom ? e.rec.range.to : oldCursor;
      const strategy = forcedAdopt.has(i) ? 'adopt-bytes' : p.strategy;
      blocks.push({ id: p.records[0]?.id ?? (e.pm.attrs['blockId'] as string), strategy, edits: edits.filter((x) => x.to >= oFrom && x.from <= oTo) });
    }
    if (e.rec && !e.rec.phantom) oldCursor = e.rec.range.to;
  }
  // Records after the window move by the length delta.
  if (hi > 0) {
    const delta = newText.length - text.length;
    for (let i = nR - hi; i < nR; i++) newRecords.push(allRecs[i]!.shifted(delta));
    for (let i = nA - hi; i < nA; i++) docNodes.push(after.child(i));
  }
  if (!newRecords.some((r) => r.pm.type.name !== 'front_matter')) {
    const ph = phantomRecord(schema, newText.length, newBlockId());
    newRecords.push(ph);
    docNodes.push(ph.pm);
  }
  // Phantom records outside the window are unchanged: the count carries over (no scan of the document per keystroke).
  const phantoms = prev.index.phantoms - windowPhantoms + phantomsIn(newRecords.slice(lo, newRecords.length - hi));
  let sameDoc = docNodes.length === nA;
  for (let i = lo; sameDoc && i < nA - hi; i++) if (docNodes[i] !== after.child(i)) sameDoc = false;
  const doc = sameDoc ? after : schema.nodes['doc']!.create(null, docNodes);
  // The id → position map carries over when every block kept its id and position (typing).
  let sameIds = newRecords.length === nR;
  for (let i = lo; sameIds && i < nR - hi; i++) if (newRecords[i]!.id !== allRecs[i]!.id) sameIds = false;
  let state: ProjState = {
    text: newText,
    doc,
    index: new Index(newRecords, prev.defs, sameIds ? prev.index : undefined, phantoms, prev.index.conflicts, prev.index.conflictsUnstable),
    defs: prev.defs,
  };
  // Where the positions of `after` are in the new text, as printed: a correction shows other nodes there, so the editor
  // puts the caret back by its offset.
  const offsetOfAfter = offsetsFrom(state, after);
  // 5. Corrections: adopted bytes (and their neighbours) and definition changes are re-projected; far-reaching
  // syntax (`<details>` groups, pair-based raw syntax) printed or removed is checked against the whole document.
  const defsBefore = collectDefs(oldDirty.flatMap((r) => r.mdastNodes() as Nodes[])).key;
  const defsAfter = collectDefs(newDirty.flatMap((r) => r.mdastNodes() as Nodes[])).key;
  let far = printed.some((p) => p.far === true);
  // Front matter appeared or disappeared at the start of the document (a `---` block moved there, the fence edited).
  if (!far && (lo === 0 || newText.startsWith('---'))) {
    const hadFm = allRecs[0]?.pm.type.name === 'front_matter';
    const hasFm = newText.startsWith('---') && locateFrontMatter(newText) !== null;
    if (hadFm !== hasFm) far = true;
  }
  if (!far) {
    // Blocks that were deleted.
    const paired = new Set<Record>();
    for (const e of entries) if (e.rec) paired.add(e.rec);
    for (const r of oldDirty) if (!paired.has(r) && farReaching(text.slice(r.range.from, r.range.to))) far = true;
  }
  // git's conflict regions (FR-GIT-03): a marker line or a fence printed or removed can pair marker lines far apart, and
  // in a conflicted file a lone marker line is git's unless a fence anywhere above it makes it code. A page without any
  // marker line before and after the edit has no region to change (typing next to a fence stays incremental). A block
  // kept as it was but moved (Move up or down) changes which fence lies above which marker line as much as one printed.
  const conflicts = prev.index.conflicts;
  if (!far && conflicts && (hasPageMarker(text, conflicts.markerSize, true) || hasPageMarker(newText, conflicts.markerSize, true))) {
    const touched = (rs: readonly Record[], t: string) => rs.some((r) => conflictReaching(t.slice(r.range.from, r.range.to), conflicts.markerSize));
    far = conflicts.conflicted === true || touched(oldDirty, text) || touched(newDirty, newText) || touched(movedClean(entries), text);
  }
  const sample = (reason: CorrectionSample['reason'], r: Record): void =>
    correctionListener?.({ reason, before: '', after: newText.slice(r.range.from, r.range.to), wanted: '', adopted: blockKey(r.pm) });
  if (defsBefore !== defsAfter || far) {
    const res = reprojectFull(state, newText, schema);
    for (const r of res.changed) {
      if (!dirtyIds.has(r.id)) {
        reprojected.push(r.id);
        // A phantom (empty) paragraph replaced by another one means nothing new.
        if (r.phantom) continue;
        corrective = true;
        if (correctionListener) sample('context', r);
      }
    }
    state = res.state;
  } else if (adoptRanges.length) {
    const fake = adoptRanges.map((r) => ({ from: r.from, to: r.to, insert: newText.slice(r.from, r.to) }));
    const res = reprojectEdits(state, fake, newText, schema);
    for (const r of res.changed) {
      reprojected.push(r.id);
      if (correctionListener && forcedAdopt.size) sample('neighbour', r);
    }
    state = res.state;
  }
  return { edits, state, blocks, corrective, reprojected: [...new Set(reprojected)], offsetOfAfter };
}

/**
 * The window's blocks kept as they were but now in another order than before (Move up or down, a drag): each one with an
 * earlier block after it or a later one before it. Their records still hold their old ranges.
 */
function movedClean(entries: readonly Entry[]): Record[] {
  const kept = entries.flatMap((e) => (e.clean && e.rec ? [e.rec] : []));
  const minAfter: number[] = [];
  let min = Infinity;
  for (let i = kept.length - 1; i >= 0; i--) {
    minAfter[i] = min;
    min = Math.min(min, kept[i]!.range.from);
  }
  let max = -Infinity;
  return kept.filter((r, i) => {
    const out = max > r.range.from || minAfter[i]! < r.range.from;
    max = Math.max(max, r.range.from);
    return out;
  });
}

function withId(pm: PMNode, id: string): PMNode {
  return pm.type.create({ ...pm.attrs, blockId: id }, pm.content, pm.marks);
}

function gapPiece(a: Entry, b: Entry, typeChanged: boolean, real: readonly Record[], realIdx: Map<Record, number>, text: string, aText: string): Piece {
  const ra = a.rec && !a.rec.phantom ? a.rec : null;
  const rb = b.rec && !b.rec.phantom ? b.rec : null;
  const ia = ra ? (realIdx.get(ra) ?? -1) : -1;
  const ib = rb ? (realIdx.get(rb) ?? -1) : -1;
  const orig = (from: number, to: number): Piece => ({ kind: 'orig', from, to });
  if (ia >= 0 && ib === ia + 1) {
    const g = text.slice(ra!.range.to, rb!.range.from);
    if (!typeChanged || hasBlankLine(g)) return orig(ra!.range.to, rb!.range.from);
    return syntheticGap(aText);
  }
  if (ia >= 0 && ia + 1 < real.length) {
    const to = real[ia + 1]!.range.from;
    if (hasBlankLine(text.slice(ra!.range.to, to))) return orig(ra!.range.to, to);
  }
  if (ib > 0) {
    const from = real[ib - 1]!.range.to;
    if (hasBlankLine(text.slice(from, rb!.range.from))) return orig(from, rb!.range.from);
  }
  return syntheticGap(aText);
}

/**
 * One blank line between two blocks. A block whose bytes already end with line breaks (an unclosed fence at the end
 * of a container absorbs the blank lines after it) needs fewer: more would become part of it.
 */
function syntheticGap(aText: string): Piece {
  let k = 0;
  while (k < 2 && aText.charCodeAt(aText.length - 1 - k) === 10) k++;
  return { kind: 'text', text: '\n'.repeat(2 - k) };
}

/**
 * The bytes after the window, which followed its old last block `old`. At the end of the page, a block whose bytes end
 * with line breaks (an unclosed fence in a list item takes in the line break after it) that is now last, or no longer
 * last (Move up or down), would add a blank line to its code or drop the file's final line break: the line breaks after
 * it make up the difference. `last`: the piece of the window's new last block.
 */
function tailPiece(text: string, tailFrom: number, old: Record | undefined, last: Piece | null): Piece {
  const tail: Piece = { kind: 'orig', from: tailFrom, to: text.length };
  if (!old || !last || !/^[ \t\n]*$/.test(text.slice(tailFrom))) return tail;
  const breaks = (t: string): number => t.length - t.replace(/\n+$/, '').length;
  const had = breaks(text.slice(old.range.from, old.range.to));
  const has = breaks(last.kind === 'orig' ? text.slice(last.from, last.to) : last.text);
  if (has < had) return { kind: 'text', text: '\n'.repeat(had - has) + text.slice(tailFrom) };
  let from = tailFrom;
  for (let n = has - had; n > 0 && text.charCodeAt(from) === 10; n--) from++;
  return { kind: 'orig', from, to: text.length };
}

/** Turns pieces into a minimal normalized batch (longest increasing run of original pieces is kept). */
function piecesToEdits(pieces: readonly Piece[], text: string): TextEdit[] {
  // Longest increasing subsequence of original pieces by position (all of them unless blocks moved).
  const origIdx: number[] = [];
  let monotonic = true;
  let lastTo = -1;
  pieces.forEach((p, i) => {
    if (p.kind === 'orig' && p.to > p.from) {
      origIdx.push(i);
      if (p.from < lastTo) monotonic = false;
      lastTo = p.to;
    }
  });
  const keep = new Uint8Array(pieces.length);
  if (monotonic) for (const i of origIdx) keep[i] = 1;
  else {
    const tails: number[] = [];
    const prevOf = new Int32Array(origIdx.length).fill(-1);
    const tailIdx: number[] = [];
    origIdx.forEach((pi, k) => {
      const from = (pieces[pi] as { from: number }).from;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid]! < from) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = from;
      tailIdx[lo] = k;
      prevOf[k] = lo > 0 ? tailIdx[lo - 1]! : -1;
    });
    let k = tails.length ? tailIdx[tails.length - 1]! : -1;
    while (k >= 0) {
      keep[origIdx[k]!] = 1;
      k = prevOf[k]!;
    }
  }
  const edits: TextEdit[] = [];
  let cur = 0;
  let buf = '';
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!;
    if (p.kind === 'orig' && keep[i]) {
      if (p.from < cur) continue;
      if (p.from > cur || buf !== '') pushTrimmed(edits, text, cur, p.from, buf);
      cur = p.to;
      buf = '';
    } else buf += p.kind === 'orig' ? text.slice(p.from, p.to) : p.text;
  }
  if (cur < text.length || buf !== '') pushTrimmed(edits, text, cur, text.length, buf);
  return normalizeEdits(edits);
}

function pushTrimmed(edits: TextEdit[], text: string, from: number, to: number, insert: string): void {
  let a = 0;
  const max = Math.min(to - from, insert.length);
  while (a < max && text.charCodeAt(from + a) === insert.charCodeAt(a)) a++;
  let b = 0;
  while (b < max - a && text.charCodeAt(to - 1 - b) === insert.charCodeAt(insert.length - 1 - b)) b++;
  const f = from + a;
  const t = to - b;
  const ins = insert.slice(a, insert.length - b);
  if (f === t && ins === '') return;
  edits.push({ from: f, to: t, insert: ins });
}

/** Prints one top-level entry with validation and the fallback chain. */
function printEntry(e: Entry, prev: ProjState, repo: RepoStyle, schema: Schema, closeFence: string | null, docStart: boolean, dashStart = false): Printed {
  const text = prev.text;
  if (e.clean && e.rec) {
    if (closeFence) {
      const t = text.slice(e.rec.range.from, e.rec.range.to) + closeFence;
      const v = verifyTop(t, e.pm, prev, schema, e.rec, docStart);
      if (v) return { text: t, records: [v], strategy: 'preserving', adopt: false, nodes: [v.pm] };
    }
    return { text: null, records: [e.rec], strategy: null, adopt: false, nodes: [e.pm] };
  }
  const pm = e.needsId ? withId(e.pm, newBlockId()) : e.pm;
  const rec = e.rec && !e.rec.phantom ? e.rec : null;
  const oldText = rec ? text.slice(rec.range.from, rec.range.to) : '';
  if (isEmptyParagraph(pm)) return { text: '', records: [], strategy: null, adopt: false, nodes: [pm], far: farReaching(oldText) };
  let style = effectiveStyle(rec?.style ?? {}, repo);
  // A `---` rule on the first line of a document opens front matter when another `---` line follows (and closes it
  // when the document starts with one).
  if ((docStart || dashStart) && pm.type.name === 'horizontal_rule' && style.rule === '---') style = { ...style, rule: '***' };
  // Typing fast path.
  if (rec && rec.pm.type === pm.type) {
    const hit = fastPath(pm, rec.src, rec.range.from, { text, schema, defs: prev.defs, style });
    if (hit) {
      const s = hit.from - rec.range.from;
      const t = oldText.slice(0, s) + hit.insert + oldText.slice(hit.to - rec.range.from);
      const r = rec.with({ range: { from: 0, to: t.length }, src: hit.root, pm, id: (pm.attrs['blockId'] as string | null) ?? rec.id, staleText: t });
      const strategy: PrintStrategy =
        hit.mode === 'raw' ? (hit.special ? 'raw-splice' : 'preserving') : hit.mode === 'escaped' ? 'escaped-splice' : 'block-reprint';
      // Only the spliced lines can hold new far-reaching syntax (the block's structure is unchanged).
      const far = farChange(text.slice(startOfLine(text, hit.from), endOfLine(text, hit.to)), t.slice(startOfLine(t, s), endOfLine(t, s + hit.insert.length)));
      return { text: t, records: [r], strategy, adopt: false, nodes: [pm], fast: true, far };
    }
  }
  let escaped: string | null = null;
  let last: string | null = null;
  // The fallback chain; with `lineWrap: <n>` a rewrapped print that does not validate is retried unwrapped.
  const tries = typeof style.lineWrap === 'number' ? [style, { ...style, lineWrap: 'preserve' as const }] : [style];
  // A container that does not validate is first printed again with only its changed children fresh (`partial`), so the
  // children the user did not touch keep their bytes (FR-EDIT-02); then as a whole.
  const partial = rec !== null && PARTIAL_CONTAINERS.has(pm.type.name);
  for (const st of tries) {
    for (const step of ['raw', 'escaped', 'partial', 'fresh'] as const) {
      if (step === 'partial' && !partial) continue;
      const mode = step === 'partial' ? 'escaped' : step;
      const t = printBlock(pm, mode === 'fresh' ? null : (rec?.src ?? null), rec?.range.from ?? 0, [], [], {
        text,
        style: st,
        mode,
        partial: step === 'partial',
      });
      if (mode === 'escaped' && escaped === null) escaped = t;
      if (t === last) continue;
      last = t;
      const v = verifyTop(t, pm, prev, schema, rec, docStart) ?? verifyRetight(t, pm, prev, schema, rec, docStart);
      if (v) {
        const strategy: PrintStrategy = step === 'raw' ? 'preserving' : step === 'escaped' ? 'escaped-splice' : 'block-reprint';
        return { text: t, records: [v], strategy, adopt: false, nodes: [v.pm], far: farChange(oldText, t), retight: v.pm !== pm };
      }
    }
  }
  // Adopt what the bytes mean (corrective transaction, Q-09).
  const t = escaped ?? last ?? '';
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const { projected, styles } = projectTopLevel(frag.text, fragmentNodes(frag), schema, prev.defs, frag.raw);
  const records = projected.map((p, k) => {
    const r = new Record({
      id: p.src.id,
      range: { from: p.src.from - frag.start, to: p.src.to - frag.start },
      kind: p.kind,
      style: styles[k] ?? {},
      raw: p.raw,
      pm: p.pm,
      src: p.src,
      nodes: p.nodes,
      nodesBase: p.src.from,
    });
    return r;
  });
  const far = farChange(oldText, t);
  correctionListener?.({ reason: 'no-encoding', before: oldText, after: t, wanted: blockKey(pm), adopted: records.map((r) => blockKey(r.pm)).join(' + ') });
  if (records.length === 0) {
    const id = newBlockId();
    const ph = phantomRecord(schema, 0, id);
    return { text: t, records: [ph], strategy: 'adopt-bytes', adopt: true, nodes: [ph.pm], far };
  }
  return { text: t, records, strategy: 'adopt-bytes', adopt: true, nodes: records.map((r) => r.pm), far };
}

/** Validates the printed bytes of a top-level block: they must re-parse to exactly one block meaning `pm`. */
function verifyTop(t: string, pm: PMNode, prev: ProjState, schema: Schema, rec: Record | null, docStart: boolean): Record | null {
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const nodes = fragmentNodes(frag);
  if (nodes.length === 0) return null;
  const { projected, styles } = projectTopLevel(frag.text, nodes, schema, prev.defs, frag.raw);
  if (projected.length !== 1) return null;
  const p = projected[0]!;
  if (blockKey(p.pm) !== blockKey(pm)) return null;
  if (p.src.from - frag.start !== 0 && t.slice(0, p.src.from - frag.start).trim() !== '') return null;
  const src = rebind(p.src, pm) ?? p.src;
  return new Record({
    id: (pm.attrs['blockId'] as string | null) ?? p.src.id,
    range: { from: p.src.from - frag.start, to: p.src.to - frag.start },
    kind: p.kind,
    style: { ...styles[0], ...rec?.style },
    raw: p.raw,
    pm,
    src,
    nodes: p.nodes,
    nodesBase: p.src.from,
  });
}

/**
 * Validates printed bytes that mean `pm` with other `tight` values for some of its lists: the printer had to write a
 * blank line in a tight list (an empty first sub-item, a paragraph after a sub-list), or a list that only such blank
 * lines made loose prints tight again. The record keeps the user's nodes (empty lines, caret, ids) with the lists'
 * `tight` as printed; a list made loose that way is `forcedLoose`, so that it prints tight wherever it can (Q-09). A
 * loose list whose blank lines cannot be written (one item left, an emptied paragraph) is `forcedTight` the same way.
 */
function verifyRetight(t: string, pm: PMNode, prev: ProjState, schema: Schema, rec: Record | null, docStart: boolean): Record | null {
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const nodes = fragmentNodes(frag);
  if (nodes.length === 0) return null;
  const { projected } = projectTopLevel(frag.text, nodes, schema, prev.defs, frag.raw);
  if (projected.length !== 1) return null;
  const fixed = withTightOf(pm, projected[0]!.pm);
  return fixed && fixed !== pm ? verifyTop(t, fixed, prev, schema, rec, docStart) : null;
}

/**
 * `want` with the `tight` of the lists of `got` (the same blocks, empty paragraphs aside); `null`: they differ. A task
 * item without text in front of its blocks has no GFM encoding: it is the list item `got` whose first block is the
 * paragraph "[ ]" (as {@link blockKey} says), so an empty task item over a sub-list made loose keeps its nodes.
 */
function withTightOf(want: PMNode, got: PMNode): PMNode | null {
  let k = 0;
  if (want.type !== got.type) {
    const box = got.firstChild;
    const emptyTask = want.type.name === 'task_item' && got.type.name === 'list_item' && !startsWithText(want);
    if (!emptyTask || box?.type.name !== 'paragraph' || !/^\[[ xX]\]$/.test(box.textContent)) return null;
    k = 1;
  }
  if (want.isTextblock || want.isLeaf) return want;
  const kids: PMNode[] = [];
  let changed = false;
  const skip = (): void => {
    while (k < got.childCount && isEmptyParagraph(got.child(k))) k++;
  };
  for (let i = 0; i < want.childCount; i++) {
    const c = want.child(i);
    if (isEmptyParagraph(c)) {
      kids.push(c);
      continue;
    }
    skip();
    if (k >= got.childCount) return null;
    const r = withTightOf(c, got.child(k++));
    if (!r) return null;
    changed ||= r !== c;
    kids.push(r);
  }
  skip();
  if (k < got.childCount) return null;
  const tight = got.attrs['tight'] !== false;
  if ((want.type.name === 'bullet_list' || want.type.name === 'ordered_list') && (want.attrs['tight'] !== false) !== tight) {
    // A list forced the other way by an earlier print is the user's again (as written); a list as written is forced now:
    // a tight one loose (`forcedLoose`), a loose one tight (`forcedTight`: the user's blank lines cannot be written).
    const forced = want.attrs['forcedLoose'] === true || want.attrs['forcedTight'] === true;
    return want.type.create({ ...want.attrs, tight, forcedLoose: !forced && !tight, forcedTight: !forced && tight }, kids, want.marks);
  }
  return changed ? want.type.create(want.attrs, kids, want.marks) : want;
}

/** Pairs that can interact across a blank line (CommonMark: lists merge, open constructs swallow what follows). */
function riskyPair(a: PMNode, b: PMNode, aText: string, bText: string): boolean {
  const ta = a.type.name;
  // The first block ends with a line break: an open construct (an unclosed fence in a list item) absorbs what follows.
  if (aText.endsWith('\n')) return true;
  const tb = b.type.name;
  if ((ta === 'bullet_list' && tb === 'bullet_list') || (ta === 'ordered_list' && tb === 'ordered_list')) return true;
  if (/^[ \t]/.test(bText) && (ta === 'bullet_list' || ta === 'ordered_list' || ta === 'footnote_definition' || ta === 'code_block')) return true;
  if (ta === 'raw_block' || tb === 'raw_block' || ta === 'details' || tb === 'details') return true;
  if (ta === 'code_block' || ta === 'mermaid' || ta === 'math_block') return true;
  return false;
}

/** Does `t` alone (at the document start, or after a blank line) parse to exactly the block `b`? */
function aloneOk(t: string, b: PMNode, prev: ProjState, schema: Schema, docStart: boolean): boolean {
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const { projected } = projectTopLevel(frag.text, fragmentNodes(frag), schema, prev.defs, frag.raw);
  return projected.length === 1 && blockKey(projected[0]!.pm) === blockKey(b) && spans(projected[0]!, frag.start, 0, t.length);
}

/**
 * Do `aText + gap + bText` parse to exactly the two blocks `a` and `b`, with the same boundaries? (A block that
 * absorbed the line break after it, such as an unclosed fence in a blockquote, can end elsewhere next to another
 * neighbour; its record would keep a stale range.)
 */
function pairOk(aText: string, gap: string, bText: string, a: PMNode, b: PMNode, prev: ProjState, schema: Schema, docStart: boolean): boolean {
  const t = aText + gap + bText;
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const { projected } = projectTopLevel(frag.text, fragmentNodes(frag), schema, prev.defs, frag.raw);
  return (
    projected.length === 2 &&
    blockKey(projected[0]!.pm) === blockKey(a) &&
    blockKey(projected[1]!.pm) === blockKey(b) &&
    spans(projected[0]!, frag.start, 0, aText.length) &&
    spans(projected[1]!, frag.start, aText.length + gap.length, t.length)
  );
}

/** Do the texts, joined by the gaps, parse to exactly these blocks with the same boundaries? (`pairOk` for n blocks.) */
function seqOk(texts: readonly string[], gaps: readonly string[], nodes: readonly PMNode[], prev: ProjState, schema: Schema, docStart: boolean): boolean {
  let t = texts[0]!;
  const bounds: [number, number][] = [[0, t.length]];
  for (let k = 1; k < texts.length; k++) {
    t += gaps[k - 1]!;
    bounds.push([t.length, t.length + texts[k]!.length]);
    t += texts[k]!;
  }
  const frag = parseFragment(t, definitionsSuffix(prev.defs, t), docStart, prev.index.conflicts);
  const { projected } = projectTopLevel(frag.text, fragmentNodes(frag), schema, prev.defs, frag.raw);
  return (
    projected.length === nodes.length && projected.every((p, k) => blockKey(p.pm) === blockKey(nodes[k]!) && spans(p, frag.start, bounds[k]![0], bounds[k]![1]))
  );
}

/** The projected block covers exactly `[from, to)` of the parsed fragment. */
function spans(p: { readonly src: { readonly from: number; readonly to: number } }, start: number, from: number, to: number): boolean {
  return p.src.from - start === from && p.src.to - start === to;
}
