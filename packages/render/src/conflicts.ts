import { parse, type ParsedDocument } from '@gitedit/markdown';
import type { Element, ElementContent } from 'hast';
import { toHtml } from 'hast-util-to-html';
import type { Nodes, RootContent } from 'mdast';
import { alertIconSvg } from './alerts';

/**
 * git's conflict markers in a page (FR-GIT-03, FR-GIT-07, FR-CHECK-18): Read mode and the Source split preview show
 * each region between them as its lines, as they are in the file, instead of rendering them as Markdown (where
 * `=======` makes the line above a heading and `<<<<<<<` / `>>>>>>>` lines become paragraph text).
 *
 * - Which lines are markers is the caller's {@link ConflictFinder}: the app passes the checks' `scanConflicts`
 *   (`@gitedit/checks`, `rules/safety.ts`), so a page shows as two versions exactly where the checks report a conflict.
 *   A conflict whose marker lines are all inside one fenced code block is a documented example and renders as code,
 *   as the checks demote it; one that overlaps the front matter is left to the properties row.
 * - The rest of the page renders as before: {@link parseAroundConflicts} parses the text with each region's lines
 *   blanked (offsets unchanged), its first line replaced by what ends the block open there, so the blocks around a
 *   region (a list, a fenced code block a version closes) end where the region starts and start again after it.
 * - {@link conflictHtml} is the region's block: a short note (two versions, how to choose), then every line in mono, the
 *   versions between the marker lines framed. Text only, escaped by `hast-util-to-html`: nothing of the page becomes
 *   markup. Every line carries its source offsets, so a selection in Read maps to exactly those characters.
 */

/** A marker line: its range in the text (the line without its line break) and its text. */
export interface ConflictLine {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * One conflict as the checks find it (`Conflict` of `@gitedit/checks`): its first marker line (`<<<<<<<`, or a lone
 * `>>>>>>>`) and the marker lines after it, in order.
 */
export interface ConflictMarkers {
  readonly first: ConflictLine;
  readonly others: readonly { readonly line: ConflictLine; readonly kind: 'middle' | 'base' | 'end' }[];
}

/**
 * The conflicts of a text. `markerSize` is the page's `conflict-marker-size` attribute when the caller knows it
 * (`.gitattributes`); without it the finder tells git's marker lengths from the text. `conflicted`: git reports the
 * file as conflicted (unmerged, or left with markers by Sync's or Put my changes back's overlap), so marker lines of the
 * page's length count as git's even when their region is incomplete (a `=======` without its opening marker).
 */
export type ConflictFinder = (text: string, markerSize?: number, conflicted?: boolean) => readonly ConflictMarkers[];

/** A conflict shown as its lines: from the start of its first marker line to the end of its last one. */
export interface ConflictRegion {
  readonly from: number;
  readonly to: number;
  /** 1-based line of `from`. */
  readonly line: number;
  readonly markers: ConflictMarkers;
}

/** What the note says: how to choose (the working tree), or only what the lines are (an old version, read-only). */
export type ConflictNote = 'page' | 'old';

/**
 * The conflicts of `doc` shown as their lines, in order and not overlapping: not the examples (every marker line inside
 * one fenced code block, the checks' rule), not the ones that overlap the front matter, not one inside another shown.
 */
export function shownConflicts(doc: ParsedDocument, conflicts: readonly ConflictMarkers[]): ConflictRegion[] {
  if (conflicts.length === 0) return [];
  const code = fencedCode(doc);
  const fm = doc.frontMatter?.range ?? null;
  const out: ConflictRegion[] = [];
  let line = 1;
  let counted = 0;
  for (const c of [...conflicts].sort((a, b) => a.first.from - b.first.from)) {
    const lines = [c.first, ...c.others.map((o) => o.line)];
    const from = c.first.from;
    const to = Math.max(...lines.map((l) => l.to));
    if (code.some((b) => lines.every((l) => l.from > b.from && l.to <= b.to))) continue;
    if (fm && from < fm.to && fm.from < to) continue;
    const prev = out[out.length - 1];
    if (prev && from <= prev.to) continue;
    for (let i = doc.text.indexOf('\n', counted); i >= 0 && i < from; i = doc.text.indexOf('\n', i + 1)) line++;
    counted = from;
    out.push({ from, to, line, markers: c });
  }
  return out;
}

/** Source ranges of fenced code blocks (``` or ~~~), as the checks find them (`safety.ts`). */
function fencedCode(doc: ParsedDocument): { readonly from: number; readonly to: number }[] {
  const out: { from: number; to: number }[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === 'code') {
      const from = n.position?.start.offset;
      const to = n.position?.end.offset;
      if (from !== undefined && to !== undefined && /^[ \t>]*(?:`{3,}|~{3,})/.test(doc.text.slice(from, from + 40))) out.push({ from, to });
      return;
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  return out;
}

/** The longest a page is parsed again to end a block open at a region (one region per round). */
const MAX_ROUNDS = 8;

/**
 * `doc` parsed again with every region blanked: its lines become spaces (offsets and line numbers stay), and its first
 * line becomes what ends the block open there, so nothing before a region runs into it or past it. By default a
 * thematic break (`***`: ends a paragraph, list, quote, table or indented code); a top-level fenced code block gets
 * its closing fence, raw HTML that only ends at a closing tag or `-->` gets that, other raw HTML a blank line. Which
 * block is open is read from the new parse (a region can hide a fence), one region per round.
 */
export function parseAroundConflicts(doc: ParsedDocument, regions: readonly ConflictRegion[]): ParsedDocument {
  if (regions.length === 0) return doc;
  const closers = new Map<ConflictRegion, string>();
  let parsed = parse(mask(doc.text, regions, closers));
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const next = regions.find((r) => !closers.has(r) && openAt(parsed, r.from) !== null);
    if (!next) break;
    const width = next.markers.first.to - next.markers.first.from;
    const closer = closerFor(parsed, openAt(parsed, next.from)!, width);
    closers.set(next, closer ?? THEMATIC);
    if (closer === null) continue;
    parsed = parse(mask(doc.text, regions, closers));
  }
  return parsed;
}

const THEMATIC = '***';

function mask(text: string, regions: readonly ConflictRegion[], closers: ReadonlyMap<ConflictRegion, string>): string {
  let out = '';
  let kept = 0;
  for (const r of regions) {
    const firstEnd = r.markers.first.to;
    const closer = closers.get(r) ?? THEMATIC;
    out += text.slice(kept, r.from) + closer.padEnd(firstEnd - r.from, ' ') + text.slice(firstEnd, r.to).replace(/[^\n]/g, ' ');
    kept = r.to;
  }
  return out + text.slice(kept);
}

/** The top-level block of `doc` that `offset` is inside (not at its start). */
function openAt(doc: ParsedDocument, offset: number): RootContent | null {
  for (const n of doc.mdast.children) {
    const from = n.position?.start.offset ?? Infinity;
    const to = n.position?.end.offset ?? -Infinity;
    if (from < offset && offset < to && n.type !== 'thematicBreak') return n;
    if (from >= offset) return null;
  }
  return null;
}

/** What ends `node` on a line of `width` characters, or `null` when nothing that fits does. */
function closerFor(doc: ParsedDocument, node: RootContent, width: number): string | null {
  const from = node.position?.start.offset ?? 0;
  const head = doc.text.slice(from, from + 200);
  let closer: string | null = null;
  if (node.type === 'code') {
    const fence = /^[ \t]*(`{3,}|~{3,})/.exec(head)?.[1];
    closer = fence ?? null;
  } else if (node.type === 'html') {
    const tag = /^[ \t]*<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(head)?.[1];
    if (tag) closer = `</${tag.toLowerCase()}>`;
    else if (/^[ \t]*<!--/.test(head)) closer = '-->';
    else if (/^[ \t]*<\?/.test(head)) closer = '?>';
    else if (/^[ \t]*<!\[CDATA\[/.test(head)) closer = ']]>';
    else if (/^[ \t]*<![A-Za-z]/.test(head)) closer = '>';
    // Other raw HTML ends at a blank line.
    else closer = '';
  }
  return closer !== null && closer.length <= width ? closer : null;
}

/** Whether `from..to` lies inside `region` (the blocks a region replaces). */
export function insideConflict(region: { readonly from: number; readonly to: number }, from: number, to: number): boolean {
  return from >= region.from && to <= region.to;
}

/** The note above a region's lines (in the app's words: the toast of Sync's overlap, Changes' Mark resolved). */
export const CONFLICT_NOTES = {
  page: {
    versions:
      "Both versions are here, between git's marker lines. In Markdown source, keep what you want and delete the rest, marker lines included. Then press Mark resolved in Changes.",
    leftover: "Git's marker lines are still here. Delete them in Markdown source, then press Mark resolved in Changes.",
  },
  old: {
    versions: "Both versions, between git's marker lines: this version of the page was committed with them.",
    leftover: "Git's marker lines: this version of the page was committed with them.",
  },
} as const;

/** The accessible names of a region and of its versions, and the text of a version without lines. */
export const CONFLICT_LABELS = {
  versions: "Both versions, between git's marker lines",
  leftover: "Git's marker lines",
  first: 'First version',
  base: 'Version before both changes',
  middle: 'Second version',
  empty: 'No lines in this version',
} as const;

/** The note a region shows (exported for tests and the mock renderer). */
export function conflictNote(region: ConflictRegion, note: ConflictNote): string {
  return CONFLICT_NOTES[note][hasVersions(region) ? 'versions' : 'leftover'];
}

function hasVersions(region: ConflictRegion): boolean {
  return region.markers.first.text.startsWith('<') && region.markers.others.some((o) => o.kind === 'middle');
}

/** The version that follows a marker line, by its character (none after `>>>>>>>`). */
const VERSION_AFTER: Readonly<Record<string, 'first' | 'base' | 'middle'>> = { '<': 'first', '|': 'base', '=': 'middle' };

const MARKER_LINE = /^(?:(<+)(?:[ \t]|$)|(\|+)(?:[ \t]|$)|(=+)[ \t]*$|(>+)(?:[ \t]|$))/;

/**
 * The region that `text` is, read back from its lines (Edit's conflict block keeps only the region's text, md-bridge):
 * its first line is the first marker, and the marker lines are the lines with a marker run as long as that one (the
 * finder's rule: a conflict's markers are as long as its first, other runs are its text).
 */
export function regionOfText(text: string): ConflictRegion {
  const nl = text.indexOf('\n');
  const firstTo = nl < 0 ? text.length : nl;
  const run = (line: string) => {
    const m = MARKER_LINE.exec(line);
    return m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '') : '';
  };
  const size = run(text.slice(0, firstTo)).length;
  const others: { line: ConflictLine; kind: 'middle' | 'base' | 'end' }[] = [];
  if (nl >= 0 && size > 0)
    for (let from = firstTo + 1; from <= text.length;) {
      const end = text.indexOf('\n', from);
      const to = end < 0 ? text.length : end;
      const line = text.slice(from, to);
      const r = run(line);
      if (r.length === size && r[0] !== '<') others.push({ line: { from, to, text: line }, kind: r[0] === '>' ? 'end' : r[0] === '|' ? 'base' : 'middle' });
      if (end < 0) break;
      from = end + 1;
    }
  return { from: 0, to: text.length, line: 1, markers: { first: { from: 0, to: firstTo, text: text.slice(0, firstTo) }, others } };
}

/**
 * The HTML of a region (trusted: constant markup and the page's lines as escaped text). `offsets`: `relative` writes
 * `data-src-from="@n"` relative to the region's start (the pipeline's cached form), `absolute` the offsets themselves,
 * `none` no offsets.
 */
export function conflictHtml(
  text: string,
  region: ConflictRegion,
  o: { readonly note: ConflictNote; readonly offsets: 'relative' | 'absolute' | 'none' },
): string {
  return toHtml(conflictHast(text, region, o), { allowDangerousHtml: true });
}

/**
 * The hast of {@link conflictHtml}: Edit builds its conflict block from it (as DOM, without HTML strings). The note's
 * icon is a `raw` node (the warning icon's SVG markup).
 */
export function conflictHast(
  text: string,
  region: ConflictRegion,
  o: { readonly note: ConflictNote; readonly offsets: 'relative' | 'absolute' | 'none' },
): Element {
  const at = (n: number) => (o.offsets === 'relative' ? `@${n - region.from}` : String(n));
  const offsets = (from: number, to: number): Record<string, string> => (o.offsets === 'none' ? {} : { dataSrcFrom: at(from), dataSrcTo: at(to) });
  const el = (tagName: string, className: string, props: Record<string, string>, children: ElementContent[]): Element => ({
    type: 'element',
    tagName,
    properties: { className: className.split(' '), ...props },
    children,
  });
  const lineEl = (className: string, from: number, to: number) => {
    const value = text.slice(from, to);
    return el('div', className, offsets(from, to), value === '' ? [] : [{ type: 'text', value }]);
  };

  const markers = [{ line: region.markers.first, kind: 'first' as const }, ...region.markers.others].sort((a, b) => a.line.from - b.line.from);
  const lines: Element[] = [];
  for (const [i, m] of markers.entries()) {
    lines.push(lineEl('ge-conflict__marker', m.line.from, m.line.to));
    const next = markers[i + 1];
    // The lines after a marker up to the next one are a version (none after the last marker or a `>>>>>>>`); after a
    // first marker that is a `=======` or `|||||||` (a conflicted file's region without its opening), the one it starts.
    const kind = m.kind === 'first' ? VERSION_AFTER[m.line.text[0] ?? ''] : m.kind === 'end' ? undefined : m.kind;
    if (!next || !kind) continue;
    const version: Element[] = [];
    for (let from = m.line.to + 1; from < next.line.from;) {
      const nl = text.indexOf('\n', from);
      const to = nl < 0 || nl > next.line.from ? next.line.from : nl;
      version.push(lineEl('ge-conflict__line', from, to));
      from = to + 1;
    }
    const label = CONFLICT_LABELS[kind];
    if (version.length === 0) version.push(el('div', 'ge-conflict__empty ge-conflict__label', {}, [{ type: 'text', value: CONFLICT_LABELS.empty }]));
    lines.push(el('div', `ge-conflict__version ge-conflict__version--${kind}`, { role: 'group', ariaLabel: label }, version));
  }

  const versions = hasVersions(region);
  const root = el(
    'div',
    `ge-conflict${versions ? '' : ' ge-conflict--leftover'}`,
    { role: 'group', ariaLabel: CONFLICT_LABELS[versions ? 'versions' : 'leftover'], ...offsets(region.from, region.to) },
    [
      el('p', 'ge-conflict__note ge-conflict__label', {}, [
        { type: 'raw', value: alertIconSvg('WARNING') } as unknown as ElementContent,
        el('span', 'ge-conflict__note-text', {}, [{ type: 'text', value: conflictNote(region, o.note) }]),
      ]),
      el('div', 'ge-conflict__lines', {}, lines),
    ],
  );
  return root;
}
