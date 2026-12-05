/**
 * Merge model internals: block-granularity widening of conflict regions and ordered-list renumbering.
 */
import { parse } from '@gitedit/markdown';
import { LineIndex } from '@gitedit/text';
import { splitRecords } from './lines';
import { offsets, type MdNode } from './md';

export type RawPart =
  | { readonly kind: 'clean'; readonly text: string }
  | { readonly kind: 'conflict'; readonly mine: string; readonly theirs: string; readonly base: string | null; readonly refined?: boolean };

const lineCount = (s: string) => splitRecords(s).length;

interface Span {
  readonly start: number;
  readonly end: number;
  readonly item: boolean;
}

/** Units a region must not split: list items, leaf blocks, tables, footnote definitions (1-based line spans). */
function units(text: string): Span[] {
  const doc = parse(text);
  const li = new LineIndex(text);
  const out: Span[] = [];
  const walk = (nodes: readonly MdNode[]) => {
    for (const n of nodes) {
      const r = offsets(n);
      if (!r) continue;
      const span = (item: boolean): Span => ({ start: li.lineAt(r.from).number, end: li.lineAt(r.to > r.from ? r.to - 1 : r.from).number, item });
      switch (n.type) {
        case 'list':
        case 'blockquote':
          walk(n.children ?? []);
          break;
        case 'listItem':
          out.push(span(true));
          walk(n.children ?? []);
          break;
        case 'yaml':
          break;
        default:
          out.push(span(false));
      }
    }
  };
  walk(doc.mdast.children as unknown as MdNode[]);
  return out;
}

function unitAt(spans: readonly Span[], line: number): Span | null {
  let best: Span | null = null;
  for (const s of spans) {
    if (s.start > line || s.end < line) continue;
    if (!best || (s.item && !best.item) || (s.item === best.item && s.end - s.start < best.end - best.start)) best = s;
  }
  return best;
}

/**
 * Widens conflict regions so they never split a list item, a leaf block or a table (on either side); regions that
 * meet are joined. The base text of a widened region gets the same context lines (approximate).
 */
export function widenToBlocks(parts0: readonly RawPart[]): RawPart[] {
  let parts = [...parts0];
  for (let pass = 0; pass < 20; pass++) {
    const need = parts.map(() => ({ before: 0, after: 0 }));
    for (const side of ['mine', 'theirs'] as const) {
      let text = '';
      const starts: number[] = [];
      for (const p of parts) {
        starts.push(lineCount(text) + 1);
        text += p.kind === 'clean' ? p.text : p[side];
      }
      const spans = units(text);
      parts.forEach((p, k) => {
        if (p.kind !== 'conflict') return;
        const n = lineCount(p[side]);
        if (n === 0) return;
        const first = starts[k]!;
        const last = first + n - 1;
        const u1 = unitAt(spans, first);
        if (u1 && u1.start < first) need[k]!.before = Math.max(need[k]!.before, first - u1.start);
        const u2 = unitAt(spans, last);
        if (u2 && u2.end > last) need[k]!.after = Math.max(need[k]!.after, u2.end - last);
      });
    }
    if (need.every((x) => x.before === 0 && x.after === 0)) return parts;
    parts = applyWidening(parts, need);
  }
  return parts;
}

function applyWidening(parts: readonly RawPart[], need: readonly { before: number; after: number }[]): RawPart[] {
  // Line-level view: clean parts become single lines, so widening marks lines next to a conflict as absorbed.
  type Cell = { kind: 'line'; text: string; absorbed: boolean } | { kind: 'conflict'; part: Extract<RawPart, { kind: 'conflict' }> };
  const cells: Cell[] = [];
  const at: number[] = [];
  parts.forEach((p) => {
    if (p.kind === 'clean') for (const t of splitRecords(p.text)) cells.push({ kind: 'line', text: t, absorbed: false });
    else {
      at.push(cells.length);
      cells.push({ kind: 'conflict', part: p });
    }
  });
  let c = 0;
  parts.forEach((p, k) => {
    if (p.kind !== 'conflict') return;
    const q = at[c++]!;
    for (let i = q - 1, n = need[k]!.before; n > 0 && i >= 0; i--, n--) {
      const it = cells[i]!;
      if (it.kind !== 'line') break;
      it.absorbed = true;
    }
    for (let i = q + 1, n = need[k]!.after; n > 0 && i < cells.length; i++, n--) {
      const it = cells[i]!;
      if (it.kind !== 'line') break;
      it.absorbed = true;
    }
  });
  const out: RawPart[] = [];
  let clean = '';
  let group: Cell[] = [];
  const flush = () => {
    if (!group.length) return;
    const conflicts = group.filter((g): g is Extract<Cell, { kind: 'conflict' }> => g.kind === 'conflict');
    const pick = (f: (p: Extract<RawPart, { kind: 'conflict' }>) => string) => group.map((g) => (g.kind === 'line' ? g.text : f(g.part))).join('');
    const hasBase = conflicts.every((g) => g.part.base !== null);
    out.push({ kind: 'conflict', mine: pick((p) => p.mine), theirs: pick((p) => p.theirs), base: hasBase ? pick((p) => p.base ?? '') : null, refined: true });
    group = [];
  };
  for (const it of cells) {
    if (it.kind === 'line' && !it.absorbed) {
      flush();
      clean += it.text;
      continue;
    }
    if (clean) out.push({ kind: 'clean', text: clean });
    clean = '';
    group.push(it);
  }
  flush();
  if (clean) out.push({ kind: 'clean', text: clean });
  // A group made only of absorbed lines cannot happen: absorbed lines always touch their conflict.
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Ordered list renumbering (Merge.md "Renumbering")
// ---------------------------------------------------------------------------------------------------------------------

const ITEM = /^( *)(\d{1,9})([.)])([ \t]|$)/;

interface Item {
  readonly line: number;
  readonly indent: number;
  readonly n: number;
  readonly delim: string;
}

function items(lines: readonly string[]): Item[] {
  const out: Item[] = [];
  lines.forEach((l, line) => {
    const m = ITEM.exec(l);
    if (m) out.push({ line, indent: m[1]!.length, n: Number(m[2]), delim: m[3]! });
  });
  return out;
}

const indentOf = (l: string) => l.length - l.trimStart().length;

/** The consecutive items of the list that starts at the first non-blank line of `lines` (same indent and delimiter). */
function leadingList(lines: readonly string[]): Item[] | null {
  const firstIdx = lines.findIndex((l) => l.trim() !== '');
  if (firstIdx < 0) return null;
  const m = ITEM.exec(lines[firstIdx]!);
  if (!m) return null;
  const indent = m[1]!.length;
  const delim = m[3]!;
  const out: Item[] = [];
  for (let i = firstIdx; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === '') continue;
    const im = ITEM.exec(l);
    if (im && im[1]!.length === indent && im[3] === delim) {
      out.push({ line: i, indent, n: Number(im[2]), delim });
      continue;
    }
    if (indentOf(l) > indent) continue; // continuation or nested content
    break;
  }
  return out;
}

const sequential = (xs: readonly Item[]) => xs.every((x, k) => k === 0 || x.n === xs[k - 1]!.n + 1);

function setNumber(line: string, n: number): string {
  return line.replace(ITEM, (_m, sp: string, _d: string, delim: string, after: string) => `${sp}${n}${delim}${after}`);
}

function lastItemAt(text: string, indent: number, delim: string): number | null {
  const its = items(text.split('\n')).filter((x) => x.indent === indent && x.delim === delim);
  return its.length ? its[its.length - 1]!.n : null;
}

function firstItemAt(text: string, indent: number, delim: string): number | null {
  const its = items(text.split('\n')).filter((x) => x.indent === indent && x.delim === delim);
  return its.length ? its[0]!.n : null;
}

/**
 * Renumbers the ordered list items at the start of `next` so they continue after the resolved region (`both` adds an
 * item → the following items shift by one; an empty edit removes one → they shift back). Only lists numbered
 * sequentially are touched; `original` is the region's mine text (the numbering the clean text was written for).
 */
export function renumberFollowing(resolved: string, original: string, prev: string, next: string): string {
  const lines = next.split('\n');
  const list = leadingList(lines);
  if (!list || list.length === 0 || !sequential(list)) return next;
  const { indent, delim } = list[0]!;
  let p = lastItemAt(resolved, indent, delim);
  if (p === null) {
    const f = firstItemAt(original, indent, delim);
    if (f !== null) p = f - 1;
    else p = lastItemAt(prev, indent, delim);
  }
  if (p === null || list[0]!.n === p + 1) return next;
  list.forEach((it, k) => (lines[it.line] = setNumber(lines[it.line]!, p! + 1 + k)));
  return lines.join('\n');
}

/** For `both`: the second version's leading items continue after the first version's items. */
export function continueNumbering(first: string, second: string): string {
  const lines = second.split('\n');
  const list = leadingList(lines);
  if (!list || list.length === 0 || !sequential(list)) return second;
  const { indent, delim } = list[0]!;
  const p = lastItemAt(first, indent, delim);
  if (p === null || list[0]!.n > p) return second;
  list.forEach((it, k) => (lines[it.line] = setNumber(lines[it.line]!, p + 1 + k)));
  return lines.join('\n');
}
