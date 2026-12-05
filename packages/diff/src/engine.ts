import { parse, reparse, reparseRegions, type ParsedDocument } from '@gitedit/markdown';
import { throwIfAborted } from '@gitedit/platform';
import type { TextEdit } from '@gitedit/text';
import { diffFrontMatter } from './internal/frontmatter';
import { classify, splitRecords } from './internal/lines';
import { diffBlocks } from './internal/rendered';
import { sourceDiff } from './internal/source';
import { blocksOf, ROOT_CTX } from './internal/viewblocks';
import { xdiff } from './internal/xdiff';
import {
  FRONT_MATTER_CHANGE_ID,
  type ChangeKind,
  type DiffSide,
  type PageDiff,
  type PageDiffOptions,
  type RenderedDiffBlock,
  type SourceDiffModel,
  type SourceDiffOptions,
} from './types';

/**
 * The rendered-diff engine (D-10, IMPLEMENTATION 3.6). DOM-free; runs in the markdown worker.
 *
 * Steps: load both sides (mdast by OID) → split into blocks keeping the hierarchy (leaves vs containers) →
 * align (trim common prefix/suffix, patience anchors on unique hashes, Myers between anchors, pair del/ins runs by
 * Dice similarity on word bigrams with θ = 0.5, equal hashes → move) → diff each modified leaf (inline tokens via
 * `Intl.Segmenter` with mark stacks, atomic code/math/images, diff-match-patch + `cleanupSemantic`; tables by
 * header-aligned columns and rows; code by line diff + word diff; Mermaid/math before/after) → result.
 *
 * Front matter is diffed key by key into a property table (FR-DIFF-10). Performance: see `test/bench.test.ts`
 * (1,000-line page with 30 modified blocks; NFR-04 target < 1 s for the single-page rendered diff).
 *
 * Requirement IDs: FR-DIFF-05, FR-DIFF-06, FR-DIFF-07, FR-DIFF-08, FR-DIFF-09 (data only), FR-DIFF-10, FR-DIFF-11,
 * NFR-04.
 */

/** Either side may be missing (added / deleted pages). Throws `CANCELLED` when `o.signal` aborts. */
export function computePageDiff(oldSide: DiffSide | null, newSide: DiffSide | null, o: PageDiffOptions = {}): PageDiff {
  const ignoreWhitespace = o.ignoreWhitespace === true;
  const theta = o.similarityThreshold ?? 0.5;
  throwIfAborted(o.signal);
  const root = diffBlocks(oldSide?.doc ?? null, newSide?.doc ?? null, { ignoreWhitespace, theta, ...(o.signal ? { signal: o.signal } : {}) });
  const frontMatter = diffFrontMatter(oldSide?.doc.frontMatter ?? null, newSide?.doc.frontMatter ?? null);
  const blocks: RenderedDiffBlock[] = [];
  for (const n of root) blocksOf(n, ROOT_CTX, blocks);
  const { changes, groups, stats } = summarize(blocks, frontMatter?.some((r) => r.op !== 'equal') ?? false);
  return {
    ...(oldSide ? { old: { rev: oldSide.rev, path: oldSide.path, oid: oldSide.oid } } : {}),
    ...(newSide ? { new: { rev: newSide.rev, path: newSide.path, oid: newSide.oid } } : {}),
    ...(o.rename ? { rename: o.rename } : {}),
    frontMatter,
    root,
    changes,
    groups,
    stats,
    ignoreWhitespace,
  };
}

/**
 * Change navigation (FR-DIFF-11): a modified block is one change; a run of inserted/deleted blocks (a replaced or
 * added section) is one change. Matches the boards' counters (Changes "1 of 3", Compare "1 of 6").
 */
function summarize(blocks: readonly RenderedDiffBlock[], frontMatterChanged: boolean) {
  const groups: string[][] = frontMatterChanged ? [[FRONT_MATTER_CHANGE_ID]] : [];
  const stats: Record<Exclude<ChangeKind, 'equal'>, number> = { inserted: 0, deleted: 0, modified: 0, moved: 0 };
  let run: string[] | null = null;
  for (const b of blocks) {
    if (b.change === 'same') {
      run = null;
      continue;
    }
    if (b.change === 'mod') {
      groups.push([b.id]);
      run = null;
      stats.modified++;
      continue;
    }
    if (run) run.push(b.id);
    else groups.push((run = [b.id]));
    if (b.moved === 'to') stats.moved++;
    else if (!b.moved) stats[b.change === 'add' ? 'inserted' : 'deleted']++;
  }
  return { changes: groups.map((g) => g[0]!), groups, stats };
}

export interface MarkdownDiffOptions extends PageDiffOptions {
  readonly oldRev?: string;
  readonly newRev?: string;
  readonly path?: string;
}

/**
 * Convenience: parses two canonical texts (either may be `null` for added/deleted pages) and diffs them. The worker
 * normally parses once per blob OID and calls {@link computePageDiff} with cached documents.
 *
 * The new version is not parsed on its own: it is the old version's parse with the blocks around each change parsed
 * again (`reparse` / `reparseRegions`, identical to a full parse), so the diff of a long page costs one page parse, not
 * two (NFR-04). A small changed region is one window; a long one (changes at the top and at the bottom, a moved
 * section) is split into its changed lines, so the unchanged blocks between the changes are not parsed again.
 */
export function diffMarkdown(oldText: string | null, newText: string | null, o: MarkdownDiffOptions = {}): PageDiff {
  const path = o.path ?? '';
  const oldDoc = oldText === null ? null : parse(oldText);
  const newDoc = newText === null ? null : oldDoc ? deriveNew(oldDoc, newText) : parse(newText);
  const side = (doc: ParsedDocument | null, rev: string): DiffSide | null => (doc === null ? null : { rev, path, oid: '', doc });
  return computePageDiff(side(oldDoc, o.oldRev ?? 'old'), side(newDoc, o.newRev ?? 'new'), o);
}

/** A changed region up to this long is parsed again as one window; a longer one is split into its changed lines. */
const SPLIT_REGION_CHARS = 8_192;

/** The new version's parse from the old one's (identical to `parse(newText)`). */
function deriveNew(oldDoc: ParsedDocument, newText: string): ParsedDocument {
  const whole = changedRegion(oldDoc.text, newText);
  if (Math.max(whole.to - whole.from, whole.insert.length) <= SPLIT_REGION_CHARS) return reparse(oldDoc, [whole], newText).doc;
  return reparseRegions(oldDoc, lineEdits(oldDoc.text, newText, whole), newText);
}

/** The one edit from `a` to `b`: everything between their common prefix and common suffix. */
function changedRegion(a: string, b: string): TextEdit {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  return { from: p, to: a.length - s, insert: b.slice(p, b.length - s) };
}

/**
 * The edits from `a` to `b` as the line diff (xdiff) of the changed region `whole`, widened to whole lines: one edit
 * per run of changed lines, in order, not overlapping (`applyEdits(a, edits) === b`).
 */
function lineEdits(a: string, b: string, whole: TextEdit): TextEdit[] {
  // Line starts that lie in the common prefix and suffix are line starts in both texts.
  const start = whole.from === 0 ? 0 : a.lastIndexOf('\n', whole.from - 1) + 1;
  const nl = a.indexOf('\n', whole.to);
  const endA = nl < 0 ? a.length : nl + 1;
  const endB = endA + b.length - a.length;
  const recsA = splitRecords(a.slice(start, endA));
  const recsB = splitRecords(b.slice(start, endB));
  const [idsA, idsB] = classify([recsA, recsB]) as [Int32Array, Int32Array];
  const offA = new Int32Array(recsA.length + 1);
  offA[0] = start;
  for (let i = 0; i < recsA.length; i++) offA[i + 1] = offA[i]! + recsA[i]!.length;
  return xdiff(idsA, idsB).map((c) => ({ from: offA[c.i1]!, to: offA[c.i1 + c.chg1]!, insert: recsB.slice(c.i2, c.i2 + c.chg2).join('') }));
}

/**
 * Line-level source diff (git-style) with word-level highlights inside changed lines (FR-DIFF-04). Hunks equal
 * `git diff --no-indent-heuristic -U<context>`; ignore-whitespace compares lines without whitespace (`-w`).
 */
export function computeSourceDiff(oldText: string, newText: string, o: SourceDiffOptions = {}): SourceDiffModel {
  return sourceDiff(oldText, newText, o);
}
