import type { Node as PMNode } from 'prosemirror-model';
import type { Atom, Frame, LeafSrc, SrcNode, TextSrc } from './model';
import type { Index } from './records';
import { isRun } from './runs';

/**
 * Source map between canonical offsets and ProseMirror positions (FR-EDIT-01: the cursor survives mode switches;
 * IMPLEMENTATION 3.4 step 3.3). Offsets inside markup (delimiters, markers, container prefixes) snap to the
 * nearest atom boundary.
 */

function childOffsets(pm: PMNode): number[] {
  const out: number[] = [];
  let o = 0;
  pm.forEach((c) => {
    out.push(o);
    o += c.nodeSize;
  });
  return out;
}

function childrenOf(src: SrcNode): readonly SrcNode[] {
  switch (src.kind) {
    case 'container':
    case 'list':
      return src.children;
    case 'table':
      return src.rows;
    case 'row':
      return src.cells;
    default:
      return [];
  }
}

function isPhantomAt(s: SrcNode, rel: number): boolean {
  return s.kind === 'text' && s.phantom === true && s.from === rel;
}

/**
 * What a textblock shows that its bytes do not have. The printer drops what Markdown cannot encode (whitespace at the
 * start of a paragraph or next to a hard break, a hard break at the start or end of a textblock), but the ProseMirror
 * node keeps it while the user edits: splitting a paragraph right before a space leaves ` long` in ProseMirror and
 * `long` in the bytes. Atoms then cover fewer units than the node has, and counting units from the start would put
 * every later position one character early.
 *
 * `gaps` lists the content offsets of such units (ascending); `units` is the atoms' unit count. Only unmarked
 * whitespace that no whitespace atom explains and hard breaks that no hard-break atom explains become gaps; when the
 * node still does not line up, nothing is corrected (`gaps` empty), as before.
 */
interface Alignment {
  readonly gaps: readonly number[];
  readonly units: number;
}

const NO_GAPS: readonly number[] = [];
const alignments = new WeakMap<TextSrc, { readonly pm: PMNode; readonly a: Alignment }>();

function isWsCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** The atom stands for whitespace in ProseMirror (a soft break, a space or tab character). */
function isWsAtom(a: Atom): boolean {
  return a.k === 'soft' || (a.k === 'char' && a.key !== '' && isWsCode(a.key.charCodeAt(0)));
}

const WS = 1;
const BREAK = 2;

function alignmentOf(src: TextSrc, pm: PMNode): Alignment {
  const cached = alignments.get(src);
  if (cached && cached.pm === pm) return cached.a;
  let units = 0;
  for (const a of src.atoms) units += a.units;
  const size = pm.content.size;
  let gaps = NO_GAPS;
  if (units < size && pm.isTextblock) {
    // Gap candidates: unmarked whitespace characters (whitespace in code is content) and hard breaks.
    const kind = new Uint8Array(size);
    let o = 0;
    pm.forEach((c) => {
      if (c.isText) {
        const t = c.text ?? '';
        if (!c.marks.some((m) => m.type.name === 'code')) for (let i = 0; i < t.length; i++) if (isWsCode(t.charCodeAt(i))) kind[o + i] = WS;
        o += t.length;
      } else {
        if (c.type.name === 'hard_break') kind[o] = BREAK;
        o += c.nodeSize;
      }
    });
    const found: number[] = [];
    let p = 0;
    const gapsBefore = (ws: boolean, hard: boolean): void => {
      for (;;) {
        const k = p < size ? kind[p] : 0;
        if ((k === WS && !ws) || (k === BREAK && !hard)) found.push(p++);
        else break;
      }
    };
    for (const a of src.atoms) {
      if (isRun(a)) {
        // A run of characters (`runs.ts`): character by character, as one atom per character.
        const t = a.text;
        for (let i = 0; i < t.length;) {
          const c = t.charCodeAt(i);
          const n = c >= 0xd800 && c <= 0xdbff && i + 1 < t.length ? 2 : 1;
          gapsBefore(n === 1 && isWsCode(c), false);
          p += n;
          i += n;
        }
        continue;
      }
      gapsBefore(isWsAtom(a), a.k === 'hard');
      p += a.units;
    }
    while (p < size && kind[p]) found.push(p++);
    if (p === size && found.length === size - units) gaps = found;
  }
  const a: Alignment = { gaps, units };
  alignments.set(src, { pm, a });
  return a;
}

/**
 * Content offset of unit boundary `u`: with `assoc > 0` past the gaps at the boundary (the next character the bytes
 * have), else before them. Trailing gaps (after the last unit) are never skipped.
 */
function pmOfUnit(al: Alignment, u: number, assoc: -1 | 1): number {
  let p = u;
  const skip = assoc > 0 && u < al.units;
  for (const g of al.gaps) {
    if (g < p || (skip && g === p)) p++;
    else break;
  }
  return p;
}

/** Unit boundary of content offset `p` (a gap belongs to the unit after it). */
function unitOfPm(al: Alignment, p: number): number {
  let u = p;
  for (const g of al.gaps) {
    if (g < p) u--;
    else break;
  }
  return u;
}

/** Unit index (0..content size) in a textblock for an offset relative to the textblock. */
function unitAt(src: TextSrc, rel: number, assoc: -1 | 1): number {
  let units = 0;
  if (rel <= src.cFrom) return 0;
  for (const a of src.atoms) {
    if (rel <= a.src.from) return units;
    if (rel < a.src.to) {
      if (a.k === 'char' && a.units === a.src.to - a.src.from) return units + (rel - a.src.from);
      if (a.k === 'code') {
        const inner = Math.max(0, rel - a.src.from - 1);
        return units + Math.min(a.units, inner);
      }
      return assoc < 0 ? units : units + a.units;
    }
    units += a.units;
  }
  return units;
}

/** Offset (relative to the textblock) of a unit index. */
function offsetOfUnit(src: TextSrc, unit: number): number {
  let units = 0;
  if (src.atoms.length === 0) return src.cFrom;
  for (const a of src.atoms) {
    if (unit < units + a.units) {
      const k = unit - units;
      if (k === 0) return a.src.from;
      if (a.k === 'char' && a.units === a.src.to - a.src.from) return a.src.from + k;
      if (a.k === 'code') return Math.min(a.src.to, a.src.from + 1 + k);
      return a.src.from;
    }
    units += a.units;
  }
  const last = src.atoms[src.atoms.length - 1]!;
  return last.src.to;
}

function codeLinesOf(src: LeafSrc): readonly { readonly from: number; readonly to: number }[] {
  const code = src.code;
  if (!code) return [];
  return code.lines.length ? code.lines : (code.selLines ?? []);
}

function codeOffsetToIndex(src: LeafSrc, rel: number): number | null {
  const lines = codeLinesOf(src);
  if (lines.length === 0) return null;
  let idx = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (rel < l.from) return idx;
    if (rel <= l.to) return idx + (rel - l.from);
    idx += l.to - l.from + 1;
  }
  return Math.max(0, idx - 1);
}

function codeIndexToOffset(src: LeafSrc, index: number): number | null {
  const lines = codeLinesOf(src);
  if (lines.length === 0) return null;
  let idx = 0;
  for (const l of lines) {
    const len = l.to - l.from;
    if (index <= idx + len) return l.from + (index - idx);
    idx += len + 1;
  }
  const last = lines[lines.length - 1]!;
  return last.to;
}

/** Position (relative to before `pm`) for an offset relative to the source node's start. */
function posIn(src: SrcNode, pm: PMNode, rel: number, assoc: -1 | 1): number {
  if (src.kind === 'text') return 1 + Math.min(pm.content.size, pmOfUnit(alignmentOf(src, pm), unitAt(src, rel, assoc), assoc));
  if (src.kind === 'leaf') {
    if (pm.isTextblock) {
      const i = codeOffsetToIndex(src, rel);
      return 1 + Math.min(pm.content.size, i ?? 0);
    }
    return assoc < 0 || rel <= 0 ? 0 : pm.nodeSize;
  }
  const kids = childrenOf(src);
  const offs = childOffsets(pm);
  if (kids.length === 0 || pm.childCount === 0) return 1;
  let j = 0;
  // A phantom child (empty paragraph, missing table cell) has no bytes: an offset at its position stays in the
  // child before it.
  while (j + 1 < kids.length && kids[j + 1]!.from <= rel && !(isPhantomAt(kids[j + 1]!, rel) && rel <= kids[j]!.to)) j++;
  const k = kids[j]!;
  const child = pm.child(Math.min(j, pm.childCount - 1));
  const base = 1 + (offs[Math.min(j, offs.length - 1)] ?? 0);
  if (rel < k.from) return base + posIn(k, child, 0, 1);
  // After a child: its end (after an atom such as a raw block or rule, so later offsets never map to earlier
  // positions).
  if (rel > k.to) return base + posIn(k, child, k.to - k.from, k.kind === 'leaf' && !child.isTextblock ? 1 : -1);
  return base + posIn(k, child, rel - k.from, assoc);
}

/** Offset (relative to the source node's start) for a position relative to before `pm`. */
function offsetIn(src: SrcNode, pm: PMNode, rel: number): number {
  if (src.kind === 'text') return offsetOfUnit(src, unitOfPm(alignmentOf(src, pm), Math.max(0, rel - 1)));
  if (src.kind === 'leaf') {
    if (pm.isTextblock) return codeIndexToOffset(src, Math.max(0, rel - 1)) ?? 0;
    return rel <= 0 ? 0 : src.to - src.from;
  }
  const kids = childrenOf(src);
  if (kids.length === 0) return 0;
  let o = 1;
  for (let j = 0; j < pm.childCount && j < kids.length; j++) {
    const c = pm.child(j);
    if (rel < o + c.nodeSize || j === pm.childCount - 1 || j === kids.length - 1) {
      return kids[j]!.from + offsetIn(kids[j]!, c, Math.max(0, rel - o));
    }
    o += c.nodeSize;
  }
  return 0;
}

/**
 * Canonical offset → ProseMirror position. O(log blocks + atoms of the block): change marks and problem underlines
 * resolve hundreds of ranges per rebuild (D-36).
 */
export function offsetToPos(doc: PMNode, index: Index, offset: number, assoc: -1 | 1 = 1): number {
  const recs = index.records;
  if (recs.length === 0) return 0;
  // The last record that starts at or before `offset` (records are sorted; phantoms are points).
  let lo = 0;
  let hi = recs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recs[mid]!.range.from <= offset) lo = mid + 1;
    else hi = mid;
  }
  let ri = Math.max(0, lo - 1);
  // A phantom paragraph at the end of the previous block does not take that block's last offset (nor do the phantoms
  // right after it at the same point).
  if (ri > 0 && recs[ri]!.phantom && recs[ri]!.range.from === offset) {
    let g = ri;
    while (g > 0 && recs[g - 1]!.phantom && recs[g - 1]!.range.from === offset) g--;
    const before = g > 0 ? recs[g - 1]! : null;
    if (before && !before.phantom && offset <= before.range.to) ri = g - 1;
  }
  const starts = startsOf(doc);
  const pos = ri < starts.length ? starts[ri]! : doc.content.size;
  const rec = recs[ri]!;
  const node = doc.child(Math.min(ri, doc.childCount - 1));
  if (offset > rec.range.to && ri + 1 < recs.length && assoc > 0) {
    return pos + node.nodeSize + posIn(recs[ri + 1]!.src, doc.child(ri + 1), 0, 1);
  }
  const rel = Math.max(0, Math.min(offset, rec.range.to) - rec.range.from);
  return pos + posIn(rec.src, node, rel, assoc);
}

/** ProseMirror position → canonical offset. */
export function posToOffset(doc: PMNode, index: Index, pos: number): number {
  const recs = index.records;
  let o = 0;
  for (let i = 0; i < doc.childCount && i < recs.length; i++) {
    const c = doc.child(i);
    if (pos < o + c.nodeSize || i === doc.childCount - 1) {
      const rec = recs[i]!;
      return rec.range.from + offsetIn(rec.src, c, Math.max(0, pos - o));
    }
    o += c.nodeSize;
  }
  return 0;
}

// ------------------------------------------------------------------------------------------------ ranges

/** A ProseMirror range for a canonical range; `node`: the range is one whole node (use a node decoration). */
export interface PosRange {
  readonly from: number;
  readonly to: number;
  readonly node: boolean;
}

/** Position before each top-level child, per document (documents are immutable, so the cache never goes stale). */
const topStarts = new WeakMap<PMNode, number[]>();

function startsOf(doc: PMNode): number[] {
  let s = topStarts.get(doc);
  if (!s) {
    const out: number[] = [];
    let p = 0;
    doc.forEach((c) => {
      out.push(p);
      p += c.nodeSize;
    });
    s = out;
    topStarts.set(doc, s);
  }
  return s;
}

function wholeNode(pos: number, pm: PMNode): PosRange {
  return { from: pos, to: pos + pm.nodeSize, node: true };
}

function collapsed(pos: number): PosRange {
  return { from: pos, to: pos, node: false };
}

function intersects(r: { readonly from: number; readonly to: number }, from: number, to: number): boolean {
  return r.from < to && from < r.to;
}

/** Opening delimiter length of a code span (backticks plus a stripped space): the source is symmetric around the value. */
function codeOpen(a: Atom): number {
  const pad = a.src.to - a.src.from - a.units;
  return pad > 0 && pad % 2 === 0 ? pad / 2 : 1;
}

/**
 * Some inline content (what an inline decoration can show) lies between `from` and `to`. `starts`: the position of
 * each child of `doc` ({@link startsOf}), so the walk begins at the first child in the range, not at the first child.
 */
function showsText(doc: PMNode, from: number, to: number, starts?: readonly number[]): boolean {
  let found = false;
  const a = Math.max(0, from);
  const b = Math.min(doc.content.size, to);
  if (a >= b) return false;
  const visit = (n: PMNode, pos: number): boolean => {
    if (found) return false;
    if (n.isInline && pos + n.nodeSize > a && pos < b) found = true;
    return !found && !n.isLeaf;
  };
  if (!starts) {
    doc.nodesBetween(a, b, visit);
    return found;
  }
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= a) lo = mid + 1;
    else hi = mid;
  }
  for (let k = Math.max(0, lo - 1); k < doc.childCount && starts[k]! < b; k++) {
    const c = doc.child(k);
    const pos = starts[k]!;
    if (pos + c.nodeSize <= a) continue;
    if (visit(c, pos) && c.content.size) c.nodesBetween(Math.max(0, a - pos - 1), Math.min(c.content.size, b - pos - 1), visit, pos + 1);
    if (found) return true;
  }
  return false;
}

function sameFrame(a: Frame, b: Frame): boolean {
  return a === b || (a.type === b.type && a.open.from === b.open.from && a.close.from === b.close.from);
}

/** `[rf, rt)` relative to the textblock's start; `pos` is the position before the textblock. */
function textRange(src: TextSrc, pm: PMNode, pos: number, rf: number, rt: number): PosRange {
  const size = pm.content.size;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  let units = 0;
  if (rf < rt) {
    for (const a of src.atoms) {
      if (a.src.from >= rt) break;
      if (a.src.to > rf) {
        let s = units;
        let e = units + a.units;
        if (a.k === 'char' && a.units === a.src.to - a.src.from) {
          s = units + Math.max(0, rf - a.src.from);
          e = units + Math.min(a.units, rt - a.src.from);
        } else if (a.k === 'code') {
          const open = codeOpen(a);
          const cs = Math.max(0, Math.min(a.units, rf - a.src.from - open));
          const ce = Math.max(0, Math.min(a.units, rt - a.src.from - open));
          // Only the backticks: the whole span.
          if (cs < ce) {
            s = units + cs;
            e = units + ce;
          }
        }
        if (s < lo) lo = s;
        if (e > hi) hi = e;
      }
      units += a.units;
    }
    if (lo >= hi) {
      // Only syntax: the text of the mark frames whose delimiters the range touches (a link destination shows on
      // the link text, a closing `**` on the bold text).
      const hit: Frame[] = [];
      for (const a of src.atoms)
        for (const f of a.marks)
          if (!f.transparent && (intersects(f.open, rf, rt) || intersects(f.close, rf, rt)) && !hit.some((g) => sameFrame(g, f))) hit.push(f);
      if (hit.length) {
        units = 0;
        for (const a of src.atoms) {
          if (a.marks.some((f) => hit.some((g) => sameFrame(g, f)))) {
            lo = Math.min(lo, units);
            hi = Math.max(hi, units + a.units);
          }
          units += a.units;
        }
      }
    }
  }
  const al = alignmentOf(src, pm);
  if (lo < hi) return { from: pos + 1 + pmOfUnit(al, Math.max(0, lo), 1), to: pos + 1 + Math.min(size, pmOfUnit(al, hi, -1)), node: false };
  // Syntax outside any mark (a heading marker, trailing spaces): the nearest visible character, or the block itself
  // when it shows no text.
  if (size === 0) return wholeNode(pos, pm);
  const u = Math.min(size - 1, pmOfUnit(al, unitAt(src, rf, -1), 1));
  return { from: pos + 1 + u, to: pos + 2 + u, node: false };
}

/** `[rf, rt)` relative to the node's start (inside its bytes); `pos` is the position before `pm`. */
function locate(src: SrcNode, pm: PMNode, pos: number, rf: number, rt: number): PosRange {
  if (src.kind === 'text') return textRange(src, pm, pos, rf, rt);
  // Code, Mermaid and math blocks, raw blocks, front matter, rules, definitions: node views show their own content.
  if (src.kind === 'leaf') return wholeNode(pos, pm);
  const kids = childrenOf(src);
  const offs = childOffsets(pm);
  let first = -1;
  let last = -1;
  for (let j = 0; j < kids.length && j < pm.childCount; j++) {
    const k = kids[j]!;
    if (k.from >= k.to) continue; // a phantom child has no bytes
    if (rf < rt ? intersects(k, rf, rt) : k.from <= rf && rf <= k.to) {
      if (first < 0) first = j;
      last = j;
    }
  }
  if (first >= 0 && (first === last || rf === rt)) {
    // An empty range at a boundary belongs to the child it ends (trailing bytes of the last item).
    const j = rf === rt ? last : first;
    const k = kids[j]!;
    const a = Math.max(rf, k.from) - k.from;
    const b = Math.min(rt, k.to) - k.from;
    return locate(k, pm.child(j), pos + 1 + offs[j]!, a, Math.max(a, b));
  }
  if (first >= 0) {
    // Several children (two paragraphs of a quote, cells of a row): an inline range across them.
    const a = pos + posIn(src, pm, rf, 1);
    const b = pos + posIn(src, pm, rt, -1);
    if (a < b && showsText(pm, a - pos - 1, b - pos - 1)) return { from: a, to: b, node: false };
  }
  // Only the container's own syntax (list marker, quote prefix, table delimiter row, alert marker, HTML wrapper).
  return wholeNode(pos, pm);
}

/**
 * Canonical range → the ProseMirror range that shows it (see `offsetRangeToPm` in `projection.ts`). A range inside
 * one top-level block is resolved in that block's source tree (binary search, then the block's own atoms); a range
 * over several top-level blocks maps its ends.
 */
export function rangeToPos(doc: PMNode, index: Index, from: number, to: number): PosRange {
  const recs = index.records;
  const size = doc.content.size;
  if (recs.length === 0 || doc.childCount === 0) return collapsed(0);
  const end = recs[recs.length - 1]!.range.to;
  const f = Math.min(end, Math.max(0, Math.min(from, to)));
  const t = Math.min(end, Math.max(0, Math.max(from, to)));
  const at = (offset: number, assoc: -1 | 1): number => Math.max(0, Math.min(size, offsetToPos(doc, index, offset, assoc)));
  if (f === t) return collapsed(at(f, 1));
  // First record that ends after `f` (records are sorted and disjoint; phantoms are points).
  let lo = 0;
  let hi = recs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recs[mid]!.range.to <= f) lo = mid + 1;
    else hi = mid;
  }
  const n = Math.min(recs.length, doc.childCount);
  const starts = startsOf(doc);
  let firstHit = -1;
  let hits = 0;
  for (let i = lo; i < n && recs[i]!.range.from < t && hits < 2; i++) {
    const r = recs[i]!;
    if (r.phantom || r.range.from >= r.range.to) continue;
    if (firstHit < 0) firstHit = i;
    hits++;
  }
  if (hits === 1) {
    const r = recs[firstHit]!;
    const a = Math.max(f, r.range.from) - r.range.from;
    const b = Math.min(t, r.range.to) - r.range.from;
    return locate(r.src, doc.child(firstHit), starts[firstHit]!, a, b);
  }
  if (hits > 1) {
    const a = at(f, 1);
    const b = at(t, -1);
    if (a < b && showsText(doc, a, b, starts)) return { from: a, to: b, node: false };
    return wholeNode(starts[firstHit]!, doc.child(firstHit));
  }
  // No bytes of any block (blank lines between blocks). A range starting right at a block's end (trailing spaces
  // the block does not own) shows on that block.
  let j = Math.min(lo, n) - 1;
  while (j >= 0 && recs[j]!.phantom) j--;
  if (j >= 0 && recs[j]!.range.to === f) {
    const r = recs[j]!;
    const len = r.range.to - r.range.from;
    return locate(r.src, doc.child(j), starts[j]!, len, len);
  }
  return collapsed(at(f, 1));
}
