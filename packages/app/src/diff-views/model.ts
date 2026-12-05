import { sourceChangeIds, type RenderedDiffBlock, type SourceDiffRow } from '@gitedit/diff';
import type { PageDiffView } from '../services/types';

/**
 * Pure view-model helpers for the shared diff views (Changes.md §2.2, Compare.md §2.2; FR-DIFF-04..11). No React, no
 * DOM: everything here is unit-tested directly.
 */

export type DiffViewMode = 'rendered' | 'source';
export type DiffLayout = 'inline' | 'split';

/** Id of the front matter property table in {@link PageDiffView.changes} (`@gitedit/diff` `FRONT_MATTER_CHANGE_ID`). */
export const FRONT_MATTER_ID = 'fm';

/**
 * Change navigation targets for the active view (FR-DIFF-11 "next/previous change, change count").
 * - Rendered: the `renderedId` of each change (a modified block, or a run of inserted/deleted blocks).
 * - Source: the linked `sourceId` of each change when the service linked all of them; otherwise the first row of
 *   every run of added/deleted lines (`sourceChangeIds`), which is what the board counts ("1 of 3").
 * Ids are deduplicated, document order is kept.
 */
export function navTargets(diff: Pick<PageDiffView, 'changes' | 'frontMatter'>, view: DiffViewMode, rows: readonly SourceDiffRow[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null) => {
    if (id === null || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  if (view === 'rendered') {
    for (const c of diff.changes) push(c.renderedId);
    return out;
  }
  const linked = diff.changes.filter((c) => c.renderedId !== FRONT_MATTER_ID);
  if (linked.length > 0 && linked.every((c) => c.sourceId !== null)) {
    const visible = new Set(rows.map((r) => r.id));
    if (linked.every((c) => visible.has(c.sourceId!))) {
      for (const c of linked) push(c.sourceId);
      return out;
    }
  }
  for (const id of sourceChangeIds(rows)) push(id);
  return out;
}

/**
 * Expands the given rendered folds (nested folds too, as long as their ids are in `ids`): `expandRenderedFold` for each
 * of them, in one pass over the blocks (a page with thousands of changes has thousands of folds; NFR-04). The input
 * itself when nothing expands.
 */
export function applyRenderedFolds(blocks: readonly RenderedDiffBlock[], ids: ReadonlySet<string>): readonly RenderedDiffBlock[] {
  return expandRendered(blocks, (b) => ids.has(b.id));
}

/** Expands every rendered fold that carries its hidden blocks ("collapse unchanged" off). */
export function expandAllRendered(blocks: readonly RenderedDiffBlock[]): readonly RenderedDiffBlock[] {
  return expandRendered(blocks, () => true);
}

function expandRendered(blocks: readonly RenderedDiffBlock[], open: (fold: RenderedDiffBlock) => boolean): readonly RenderedDiffBlock[] {
  const hidden = (b: RenderedDiffBlock) => (b.type === 'fold' && b.blocks !== undefined && open(b) ? b.blocks : null);
  if (!blocks.some((b) => hidden(b) !== null)) return blocks;
  const out: RenderedDiffBlock[] = [];
  const walk = (list: readonly RenderedDiffBlock[]) => {
    for (const b of list) {
      const inner = hidden(b);
      if (inner) walk(inner);
      else out.push(b);
    }
  };
  walk(blocks);
  return out;
}

/** Expands the given source folds (`expandSourceFold` for each, in one pass; the input itself when nothing expands). */
export function applySourceFolds(rows: readonly SourceDiffRow[], ids: ReadonlySet<string>): readonly SourceDiffRow[] {
  return expandSource(rows, (r) => ids.has(r.id));
}

/** Expands every source fold that carries its hidden lines ("collapse unchanged" off). */
export function expandAllSource(rows: readonly SourceDiffRow[]): readonly SourceDiffRow[] {
  return expandSource(rows, () => true);
}

function expandSource(rows: readonly SourceDiffRow[], open: (fold: SourceDiffRow) => boolean): readonly SourceDiffRow[] {
  let out: SourceDiffRow[] | null = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.kind === 'fold' && r.rows !== undefined && open(r)) {
      out ??= rows.slice(0, i);
      for (const x of r.rows) out.push(x);
    } else out?.push(r);
  }
  return out ?? rows;
}

/** Whether a view has anything that "collapse unchanged" could change. */
export function hasExpandableFolds(blocks: readonly RenderedDiffBlock[], rows: readonly SourceDiffRow[]): boolean {
  return blocks.some((b) => b.type === 'fold' && b.blocks !== undefined) || rows.some((r) => r.kind === 'fold' && r.rows !== undefined);
}

/** `Show 3 unchanged lines` (Changes.md §6 pattern `Show {n} unchanged lines`). */
export function foldLabel(hiddenLines: number): string {
  return `Show ${hiddenLines} unchanged ${hiddenLines === 1 ? 'line' : 'lines'}`;
}

/**
 * The source row to show for a rendered block ("Show TeX source diff", "Show source diff"; FR-DIFF-08): the linked
 * change's `sourceId` when the block starts a change, else the first changed row inside the block's source lines,
 * else the first row inside them. `null` when that part of the file is not visible (folded).
 */
export function sourceRowForBlock(
  block: Pick<RenderedDiffBlock, 'id' | 'sourceLines'>,
  diff: Pick<PageDiffView, 'changes'>,
  rows: readonly SourceDiffRow[],
): string | null {
  const linked = diff.changes.find((c) => c.renderedId === block.id)?.sourceId ?? null;
  if (linked !== null && rows.some((r) => r.id === linked)) return linked;
  const lines = block.sourceLines;
  if (!lines) return null;
  const inRange = (no: number | null, range: { start: number; end: number } | undefined) =>
    no !== null && range !== undefined && no >= range.start && no <= range.end;
  const hit = (r: SourceDiffRow) => (r.kind === 'ctx' || r.kind === 'add' || r.kind === 'del') && (inRange(r.newNo, lines.new) || inRange(r.oldNo, lines.old));
  return (rows.find((r) => r.kind !== 'ctx' && hit(r)) ?? rows.find(hit))?.id ?? null;
}

/**
 * Rebuilds both file texts from source rows for the CodeMirror engine (`@gitedit/diff/codemirror`). Only possible
 * when nothing is hidden: every fold carries its lines and the first line of both sides is line 1. Otherwise `null`
 * (the row renderer is used).
 */
export function sourceTextsFromRows(rows: readonly SourceDiffRow[]): { readonly oldText: string; readonly newText: string } | null {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const all = expandAllSource(rows);
  if (all.some((r) => r.kind === 'fold')) return null;
  let firstOld: number | null = null;
  let firstNew: number | null = null;
  for (const r of all) {
    if (r.kind === 'hunk' || r.kind === 'fold') continue;
    const text = r.runs.map((x) => x.text).join('');
    if (r.oldNo !== null) {
      firstOld ??= r.oldNo;
      if (r.kind !== 'add')
        oldLines.push(
          r.kind === 'ctx'
            ? text
            : r.runs
                .filter((x) => x.op !== 'add')
                .map((x) => x.text)
                .join(''),
        );
    }
    if (r.newNo !== null) {
      firstNew ??= r.newNo;
      if (r.kind !== 'del')
        newLines.push(
          r.kind === 'ctx'
            ? text
            : r.runs
                .filter((x) => x.op !== 'del')
                .map((x) => x.text)
                .join(''),
        );
    }
  }
  if ((firstOld !== null && firstOld !== 1) || (firstNew !== null && firstNew !== 1)) return null;
  const join = (ls: string[]) => (ls.length ? `${ls.join('\n')}\n` : '');
  return { oldText: join(oldLines), newText: join(newLines) };
}

/** Whether a page diff has no visible difference at all (identical sides, or only whitespace while ignoring it). */
export function isEmptyDiff(diff: Pick<PageDiffView, 'changes' | 'rendered' | 'source' | 'binary' | 'frontMatter'>): boolean {
  if (diff.binary) return false;
  if (diff.changes.length > 0) return false;
  if (diff.frontMatter?.some((r) => r.op !== 'equal')) return false;
  if (diff.source.some((r) => r.kind === 'add' || r.kind === 'del')) return false;
  return !diff.rendered.some((b) => b.change !== 'same');
}

/** `1 of 3`; `No changes` when there is nothing to navigate. */
export function counterLabel(index: number, total: number): string {
  return total === 0 ? 'No changes' : `${Math.min(index, total - 1) + 1} of ${total}`;
}

/** Board copy for the Mermaid badge (`mermaid · new`). */
export function visualBadge(kind: 'mermaid' | 'math', change: RenderedDiffBlock['change']): string | null {
  if (change === 'add') return `${kind} · new`;
  if (change === 'del') return `${kind} · removed`;
  return null;
}
