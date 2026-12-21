import { blocksOf, emitFolded, ROOT_CTX } from './internal/viewblocks';
import type {
  DiffRun,
  PageDiff,
  RenderedDiffBlock,
  SourceDiffLine,
  SourceDiffModel,
  SourceDiffRow,
  SourceLine,
  SplitRenderedRow,
  SplitSourceRow,
} from './types';

/**
 * UI view models for the Changes and Compare screens, produced
 * from {@link PageDiff} / {@link SourceDiffModel}. These are what `AppServices` returns; the React diff components
 * render them without further diffing (FR-DIFF-04..08, FR-DIFF-11, NFR-11).
 */

/**
 * Split pairing for rendered blocks: a fold is one full-width cell; a `del` block
 * followed by an `add` block of the same type is one row [old = del, new = add]; an `add` is [null, block], a `del`
 * is [block, null]; anything else shows the same block on both sides.
 */
export function pairRenderedForSplit(blocks: readonly RenderedDiffBlock[]): SplitRenderedRow[] {
  const rows: SplitRenderedRow[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.type === 'fold') rows.push({ kind: 'full', block: b });
    else if (b.change === 'del') {
      const next = blocks[i + 1];
      if (next && next.change === 'add' && next.type === b.type && !b.moved && !next.moved) {
        rows.push({ kind: 'pair', old: b, new: next });
        i++;
      } else rows.push({ kind: 'pair', old: b, new: null });
    } else if (b.change === 'add') rows.push({ kind: 'pair', old: null, new: b });
    else rows.push({ kind: 'pair', old: b, new: b });
  }
  return rows;
}

/**
 * Split pairing for source rows: hunks and folds pass through; a ctx line pairs with itself; a
 * run of `del` lines followed by `add` lines is zipped row by row, the shorter side padded with fillers.
 */
export function pairSourceForSplit(rows: readonly SourceDiffRow[]): SplitSourceRow[] {
  const out: SplitSourceRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.kind === 'hunk' || r.kind === 'fold') {
      out.push({ kind: 'full', row: r });
      i++;
      continue;
    }
    if (r.kind === 'ctx') {
      out.push({ kind: 'pair', left: r, right: r });
      i++;
      continue;
    }
    const dels: (SourceLine & { id: string })[] = [];
    const adds: (SourceLine & { id: string })[] = [];
    while (i < rows.length && rows[i]!.kind === 'del') dels.push(rows[i++] as SourceLine & { id: string });
    while (i < rows.length && rows[i]!.kind === 'add') adds.push(rows[i++] as SourceLine & { id: string });
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) out.push({ kind: 'pair', left: dels[k] ?? null, right: adds[k] ?? null });
  }
  return out;
}

/** Runs visible on one side of a split layout. */
export function runsForSide<T extends { op: '' | 'add' | 'del' }>(runs: readonly T[], side: 'old' | 'new' | 'inline'): T[] {
  if (side === 'inline') return [...runs];
  return runs.filter((r) => (side === 'old' ? r.op !== 'add' : r.op !== 'del'));
}

/**
 * Parses git word-diff markup used by the design fixtures: `[-deleted-]` and `{+inserted+}`.
 * `parseWordDiff('the [-queue-]{+event bus+}.')` → runs `the ` / del `queue` / add `event bus` / `.`.
 *
 * Same runs as matching `/\[-(.*?)-\]|\{\+(.*?)\+\}/g` (a run never spans a line break), as a linear scan: the regex
 * rescans to the end of the line from every unclosed `[-` / `{+` (#196, CodeQL js/polynomial-redos).
 */
export function parseWordDiff(markup: string): { op: '' | 'add' | 'del'; text: string }[] {
  const out: { op: '' | 'add' | 'del'; text: string }[] = [];
  const openDel = forwardSearch(markup, '[-');
  const openAdd = forwardSearch(markup, '{+');
  const closeDel = forwardSearch(markup, '-]');
  const closeAdd = forwardSearch(markup, '+}');
  const lineBreak = forwardSearch(markup, null);
  let last = 0;
  let pos = 0;
  for (;;) {
    const d = openDel(pos);
    const a = openAdd(pos);
    if (d === -1 && a === -1) break;
    const del = a === -1 || (d !== -1 && d < a);
    const start = del ? d : a;
    const close = (del ? closeDel : closeAdd)(start + 2);
    const br = lineBreak(start + 2);
    if (close === -1 || (br !== -1 && br < close)) {
      pos = start + 1;
      continue;
    }
    if (start > last) out.push({ op: '', text: markup.slice(last, start) });
    out.push({ op: del ? 'del' : 'add', text: markup.slice(start + 2, close) });
    last = pos = close + 2;
  }
  if (last < markup.length) out.push({ op: '', text: markup.slice(last) });
  return out;
}

/**
 * First index `>= from` of `needle` in `text` (`null` = a line break, as excluded by regex `.`), or -1. Calls must pass
 * non-decreasing `from`; the last hit is reused while still ahead, so a whole scan stays linear.
 */
function forwardSearch(text: string, needle: string | null): (from: number) => number {
  let hit = -2;
  return (from) => {
    if (hit === -1 || hit >= from) return hit;
    if (needle !== null) return (hit = text.indexOf(needle, from));
    hit = -1;
    for (let i = from; i < text.length; i++) {
      const c = text[i];
      if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') return (hit = i);
    }
    return hit;
  };
}

export interface RenderedViewOptions {
  /** Collapse runs of unchanged blocks into fold rows (default true, FR-DIFF-11). */
  readonly collapseUnchanged?: boolean;
  /** Unchanged siblings kept visible next to a change (default 1). */
  readonly context?: number;
}

/**
 * Converts engine output into the rendered view model. With `collapseUnchanged` (default), unchanged blocks next to a
 * change stay as context and longer runs become fold rows ("1 unchanged code block"); ids equal diff node ids, so
 * {@link PageDiff.changes} addresses blocks directly.
 */
export function toRenderedDiffBlocks(diff: PageDiff, o: RenderedViewOptions = {}): RenderedDiffBlock[] {
  const out: RenderedDiffBlock[] = [];
  if (o.collapseUnchanged === false) for (const n of diff.root) blocksOf(n, ROOT_CTX, out);
  else emitFolded(diff.root, ROOT_CTX, out, Math.max(0, o.context ?? 1));
  return out;
}

/** Replaces a fold with the blocks it hides (the fold button, `expandFold(id)`). */
export function expandRenderedFold(blocks: readonly RenderedDiffBlock[], foldId: string): RenderedDiffBlock[] {
  return blocks.flatMap((b) => (b.type === 'fold' && b.id === foldId ? [...(b.blocks ?? [])] : [b]));
}

const KIND: Record<SourceDiffLine['op'], SourceLine['kind']> = { equal: 'ctx', insert: 'add', delete: 'del' };

function lineRow(l: SourceDiffLine): { id: string } & SourceLine {
  return {
    id: `l${l.oldNo ?? ''}-${l.newNo ?? ''}`,
    kind: KIND[l.op],
    oldNo: l.oldNo,
    newNo: l.newNo,
    runs: l.words ? l.words.map((w) => ({ op: w.op, text: w.text })) : [{ op: '', text: l.text }],
  };
}

export interface SourceRowsOptions {
  /** Show only hunks, with fold rows between them (default true). Off: the whole file as one hunk. */
  readonly collapseUnchanged?: boolean;
  /** Also fold the unchanged lines before the first and after the last hunk (default false, as on the boards). */
  readonly edgeFolds?: boolean;
}

/** Converts a source diff into rows with hunk headers and folds (`Show 3 unchanged lines`). */
export function toSourceDiffRows(model: SourceDiffModel, o: SourceRowsOptions = {}): SourceDiffRow[] {
  const rows: SourceDiffRow[] = [];
  if (o.collapseUnchanged === false) {
    if (model.lines.length === 0) return rows;
    const oldCount = model.lines.filter((l) => l.oldNo !== null).length;
    const newCount = model.lines.filter((l) => l.newNo !== null).length;
    const os = oldCount ? 1 : 0;
    const ns = newCount ? 1 : 0;
    const header = `@@ -${os}${oldCount === 1 ? '' : `,${oldCount}`} +${ns}${newCount === 1 ? '' : `,${newCount}`} @@`;
    rows.push({ kind: 'hunk', id: 'h0', header, context: model.hunks[0]?.context ?? '' });
    for (const l of model.lines) rows.push(lineRow(l));
    return rows;
  }
  const fold = (from: number, to: number) => {
    if (to <= from) return;
    const hidden = model.lines.slice(from, to).map(lineRow);
    rows.push({ kind: 'fold', id: `f${hidden[0]!.id.slice(1)}`, hiddenLines: hidden.length, rows: hidden });
  };
  let prev = 0;
  model.hunks.forEach((h, k) => {
    if (k > 0 || o.edgeFolds) fold(prev, h.start);
    rows.push({ kind: 'hunk', id: `h${k}`, header: h.header, context: h.context });
    for (const l of h.lines) rows.push(lineRow(l));
    prev = h.end;
  });
  if (o.edgeFolds && model.hunks.length) fold(prev, model.lines.length);
  return rows;
}

/** Replaces a fold row with the lines it hides. */
export function expandSourceFold(rows: readonly SourceDiffRow[], foldId: string): SourceDiffRow[] {
  return rows.flatMap((r) => (r.kind === 'fold' && r.id === foldId ? [...(r.rows ?? [])] : [r]));
}

/**
 * Change navigation for the source view (FR-DIFF-11): the first row id of each run of added/deleted lines, so
 * "1 of 3" counts the runs between context lines.
 */
export function sourceChangeIds(rows: readonly SourceDiffRow[]): string[] {
  const out: string[] = [];
  let inRun = false;
  for (const r of rows) {
    const changed = r.kind === 'add' || r.kind === 'del';
    if (changed && !inRun) out.push(r.id);
    inRun = changed;
  }
  return out;
}

/**
 * Links each rendered change to the first source row of the same lines, for `{ renderedId, sourceId }` navigation
 * and "Show source diff" (FR-DIFF-08): the first changed row whose old or new line falls into the block's old or
 * new lines (a context row if nothing changed there); `null` when that part of the file is folded away.
 */
export function linkChanges(diff: PageDiff, rows: readonly SourceDiffRow[]): { renderedId: string; sourceId: string | null }[] {
  const nodes = new Map<string, { old?: LineSpan; new?: LineSpan }>();
  const walk = (ns: PageDiff['root']) => {
    for (const n of ns) {
      nodes.set(n.id, { ...(n.old ? { old: n.old.lines } : {}), ...(n.new && n.move !== 'from' ? { new: n.new.lines } : {}) });
      if (n.children) walk(n.children);
    }
  };
  walk(diff.root);
  const lines = rows.filter((r): r is LineRow => r.kind === 'ctx' || r.kind === 'add' || r.kind === 'del');
  const firstIn = rowFinder(lines);
  return diff.groups.map((g) => {
    let sourceId: string | null = null;
    for (const id of g) {
      const n = nodes.get(id);
      if (!n) continue;
      const hit = firstIn(n.old, n.new, true) ?? firstIn(n.old, n.new, false);
      if (hit) {
        sourceId = hit.id;
        break;
      }
    }
    return { renderedId: g[0]!, sourceId };
  });
}

type LineSpan = { readonly start: number; readonly end: number };
type LineRow = Extract<SourceDiffRow, { oldNo: number | null }>;

/**
 * The first row (in row order) whose old line falls into `old` or whose new line falls into `new`, only among changed
 * rows when `changed` is set. Rows list their old and their new line numbers in increasing order, so each lookup is a
 * binary search (a page with thousands of changes and rows linked them in seconds, one scan per change; NFR-04). Rows
 * out of order (not what `toSourceDiffRows` makes) are scanned.
 */
function rowFinder(lines: readonly LineRow[]): (old: LineSpan | undefined, neu: LineSpan | undefined, changed: boolean) => LineRow | null {
  const index = (side: 'oldNo' | 'newNo', changed: boolean) => {
    const at: number[] = [];
    const no: number[] = [];
    lines.forEach((r, i) => {
      const n = r[side];
      if (n === null || (changed && r.kind === 'ctx')) return;
      at.push(i);
      no.push(n);
    });
    return { at, no };
  };
  const sides = [index('oldNo', true), index('newNo', true), index('oldNo', false), index('newNo', false)] as const;
  const ordered = sides.every((s) => s.no.every((n, k) => k === 0 || n >= s.no[k - 1]!));
  const first = (s: (typeof sides)[number], span: LineSpan | undefined): number => {
    if (!span) return -1;
    let lo = 0;
    let hi = s.no.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s.no[mid]! < span.start) lo = mid + 1;
      else hi = mid;
    }
    return lo < s.no.length && s.no[lo]! <= span.end ? s.at[lo]! : -1;
  };
  return (old, neu, changed) => {
    if (!ordered) {
      const within = (no: number | null, span: LineSpan | undefined) => no !== null && span !== undefined && no >= span.start && no <= span.end;
      return lines.find((r) => (!changed || r.kind !== 'ctx') && (within(r.newNo, neu) || within(r.oldNo, old))) ?? null;
    }
    const o = first(changed ? sides[0] : sides[2], old);
    const n = first(changed ? sides[1] : sides[3], neu);
    const i = o < 0 ? n : n < 0 ? o : Math.min(o, n);
    return i < 0 ? null : lines[i]!;
  };
}

/** Visually hidden prefix for a run in the inline view (NFR-11): colour is never the only cue. */
export function srRunText(run: Pick<DiffRun, 'op'>): string {
  return run.op === 'add' ? 'inserted ' : run.op === 'del' ? 'deleted ' : '';
}
