import type { AlertType, BlockKind, ParsedDocument, Range } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';

/*
 * Public data types of @gitedit/diff. Everything here is plain, structured-clone-safe data: the engine runs in the
 * markdown worker and its results cross RPC unchanged (IMPLEMENTATION 2.3).
 */

// =====================================================================================================================
// Rendered diff engine (D-10, IMPLEMENTATION 3.6)
// =====================================================================================================================

export type ChangeKind = 'equal' | 'inserted' | 'deleted' | 'modified' | 'moved';

export interface BlockRef {
  /** Path id of the block in its document: `b3` is `mdast.children[3]` (the `ParsedDocument.blocks` id), `b3.1` its child 1. */
  readonly blockId: string;
  readonly range: Range;
  /** 1-based first and last source line (inclusive): links the rendered view to source hunks. */
  readonly lines: { readonly start: number; readonly end: number };
  /** Hash of kind, attributes and exact source (containers: of their children's hashes, so renumbered lists match). */
  readonly hash: string;
  /** Whitespace-normalized hash (ignore-whitespace: a reflowed paragraph counts as unchanged). */
  readonly normHash: string;
}

export type InlineMark = 'strong' | 'em' | 'code' | 'strike' | 'link';

export interface InlineToken {
  /** `format`: text unchanged, marks or link target changed (shown as a format change). */
  readonly op: 'equal' | 'insert' | 'delete' | 'format';
  readonly text: string;
  /** Enclosing marks on the new side (old side for deletes). */
  readonly marks: readonly InlineMark[];
  /** Atomic token kind (inline code, math, image) or plain text. */
  readonly atom?: 'code' | 'math' | 'image';
  /** Link target (links) or image URL (atoms of kind `image`). */
  readonly href?: string;
  /** `format` only: the old marks and link target. */
  readonly oldMarks?: readonly InlineMark[];
  readonly oldHref?: string;
}

export interface InlineDetail {
  readonly type: 'inline';
  readonly tokens: readonly InlineToken[];
}

export interface LineDetail {
  readonly type: 'lines';
  readonly lines: readonly { readonly op: 'equal' | 'insert' | 'delete'; readonly text: string; readonly words?: readonly InlineToken[] }[];
}

export interface TableDetail {
  readonly type: 'table';
  /** Columns aligned by header text; `insert`/`delete` columns exist on one side only. */
  readonly columns: readonly { readonly header: string; readonly op: 'equal' | 'insert' | 'delete'; readonly align: 'left' | 'center' | 'right' | null }[];
  /** Header cells per aligned column (a renamed header is an `equal` column whose cell shows the word diff). */
  readonly head?: readonly InlineDetail[];
  /** Rows aligned like blocks; `cells` follow `columns`. */
  readonly rows: readonly { readonly op: 'equal' | 'insert' | 'delete' | 'modified'; readonly cells: readonly InlineDetail[] }[];
}

/** Mermaid, math, images, HTML and raw blocks: rendered before/after, toggle to source (FR-DIFF-08/09). */
export interface VisualDetail {
  readonly type: 'visual';
  readonly kind?: 'mermaid' | 'math' | 'image' | 'html' | 'raw';
  readonly oldSource?: string;
  readonly newSource?: string;
  /** Images (FR-DIFF-09): the image-diff component (2-up, swipe, onion skin) is deferred; these feed it. */
  readonly oldSrc?: string;
  readonly newSrc?: string;
  readonly alt?: string;
  /** Line diff of the sources, for "Show source diff" (FR-DIFF-08). */
  readonly source?: LineDetail;
}

/** Block kinds of diff nodes: markdown block kinds plus nested `listItem` and image-only paragraphs (`image`). */
export type DiffBlockKind = BlockKind | 'listItem' | 'tableRow' | 'image';

/** Rendering attributes of a block on one side. */
export interface BlockAttrs {
  /** Headings. */
  readonly depth?: number;
  /** Lists. */
  readonly ordered?: boolean;
  readonly start?: number | null;
  /** Task list items. */
  readonly checked?: boolean | null;
  /** Code, Mermaid. */
  readonly lang?: string | null;
  readonly alertType?: AlertType;
  /** Images. */
  readonly src?: string;
  readonly alt?: string;
  /** Footnote definitions. */
  readonly label?: string;
}

export interface DiffNode {
  /**
   * Stable id: navigation and deep links (FR-DIFF-13). Path-based: `n3-1` is new-side block `b3.1`, `o5` old-side block
   * `b5` (deleted or moved away). Same inputs and options give the same ids.
   */
  readonly id: string;
  readonly kind: ChangeKind;
  readonly blockKind: DiffBlockKind;
  readonly old?: BlockRef;
  readonly new?: BlockRef;
  readonly similarity?: number;
  readonly movedPeer?: string;
  /** Moves: `from` sits at the old position (old side only), `to` at the new position (both refs). */
  readonly move?: 'from' | 'to';
  /** Containers (lists, list items, blockquotes/alerts, footnote definitions) are diffed recursively. */
  readonly children?: readonly DiffNode[];
  /** Every leaf has a detail (unchanged leaves too, so the view needs nothing else). */
  readonly detail?: InlineDetail | LineDetail | TableDetail | VisualDetail;
  readonly attrs?: { readonly old?: BlockAttrs; readonly new?: BlockAttrs };
}

export interface PropertyRow {
  readonly key: string;
  readonly op: 'equal' | 'insert' | 'delete' | 'modified';
  readonly old?: string;
  readonly new?: string;
}

export interface DiffSide {
  readonly rev: string;
  readonly path: RelPath;
  readonly oid: string;
  readonly doc: ParsedDocument;
}

/** Id used in {@link PageDiff.changes} for the front matter property table (FR-DIFF-10). */
export const FRONT_MATTER_CHANGE_ID = 'fm';

export interface PageDiff {
  readonly old?: { readonly rev: string; readonly path: RelPath; readonly oid: string };
  readonly new?: { readonly rev: string; readonly path: RelPath; readonly oid: string };
  /** From the git layer (FR-DIFF-12). */
  readonly rename?: { readonly similarity: number };
  readonly frontMatter: readonly PropertyRow[] | null;
  readonly root: readonly DiffNode[];
  /**
   * Navigation targets in document order: drives next/previous and "3 of 17" (FR-DIFF-11). One id per change:
   * a modified block, or a run of inserted/deleted blocks (`groups` lists the members). The id is the first member's
   * id, which is also the id of its {@link RenderedDiffBlock}. `fm` = the front matter table.
   */
  readonly changes: readonly string[];
  /** Members of each change (same order as `changes`). */
  readonly groups: readonly (readonly string[])[];
  readonly stats: Readonly<Record<Exclude<ChangeKind, 'equal'>, number>>;
  /** Options the diff was computed with. */
  readonly ignoreWhitespace: boolean;
}

export interface PageDiffOptions {
  readonly ignoreWhitespace?: boolean;
  /** Rename similarity from the git layer (FR-DIFF-12), copied into {@link PageDiff.rename}. */
  readonly rename?: { readonly similarity: number };
  /** Pairing threshold θ (default 0.5). */
  readonly similarityThreshold?: number;
  readonly signal?: AbortSignal;
}

// =====================================================================================================================
// Source diff model (FR-DIFF-04, FR-DIFF-11)
// =====================================================================================================================

export interface SourceWord {
  readonly op: '' | 'add' | 'del';
  readonly text: string;
}

export interface SourceDiffLine {
  readonly op: 'equal' | 'insert' | 'delete';
  readonly oldNo: number | null;
  readonly newNo: number | null;
  /** Line text without the line break (new side for `equal`). */
  readonly text: string;
  /** Word-level highlights inside changed lines (absent when the whole line is new or gone). */
  readonly words?: readonly SourceWord[];
}

export interface SourceDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** `@@ -1,23 +1,25 @@` (git's format: `,1` omitted, empty ranges start at the line before). */
  readonly header: string;
  /** Nearest heading at or above the hunk's first change (the design shows it next to the `@@` range). */
  readonly context: string;
  readonly lines: readonly SourceDiffLine[];
  /** Index of the hunk's first line in {@link SourceDiffModel.lines} (and one past its last). */
  readonly start: number;
  readonly end: number;
}

/** Line-level source diff (git-style), with word-level highlights inside changed lines (FR-DIFF-04). */
export interface SourceDiffModel {
  readonly hunks: readonly SourceDiffHunk[];
  readonly additions: number;
  readonly deletions: number;
  /** Every line of both files in display order (hidden context included, for expanding folds). */
  readonly lines: readonly SourceDiffLine[];
  readonly context: number;
  readonly ignoreWhitespace: boolean;
}

export interface SourceDiffOptions {
  readonly ignoreWhitespace?: boolean;
  /** Context lines around changes (git `-U`, default 3). */
  readonly context?: number;
  /** Line pairing threshold for word highlights (default 0.5). */
  readonly similarityThreshold?: number;
}

// =====================================================================================================================
// View models (design-specs/Changes.md §2.2, Compare.md §2.2)
// =====================================================================================================================

export type BlockChange = 'same' | 'add' | 'del' | 'mod';

/** A word/inline run. The split old side drops `add` runs, the new side drops `del` runs; inline keeps both. */
export interface DiffRun {
  readonly op: '' | 'add' | 'del';
  readonly kind: 'text' | 'code' | 'strong' | 'em' | 'link' | 'math' | 'image';
  readonly text: string;
  readonly href?: string;
  /** Full mark stack (`kind` is the most specific one). */
  readonly marks?: readonly InlineMark[];
  /** Part of a format change (same text, other marks or link target): `del` = before, `add` = after. */
  readonly format?: boolean;
}

/** Fields every rendered block may carry. */
export interface RenderedBlockCommon {
  /** Nesting inside list items (blocks other than list items; list items carry their own `depth`). */
  readonly nest?: number;
  /** Blockquote nesting level. */
  readonly quote?: number;
  /** Moves: `from` at the old position (shown deleted), `to` at the new position (shown inserted). */
  readonly moved?: 'from' | 'to';
  readonly movedPeer?: string;
  /** Screen-reader description of the change, e.g. "Inserted paragraph" (NFR-11). Absent for unchanged blocks. */
  readonly srLabel?: string;
  /**
   * 1-based source lines of the block on each side: "Show source diff" scrolls the source view there (FR-DIFF-08),
   * deep links can name them (FR-DIFF-13).
   */
  readonly sourceLines?: { readonly old?: { readonly start: number; readonly end: number }; readonly new?: { readonly start: number; readonly end: number } };
}

export type RenderedDiffBlock = (
  | { readonly id: string; readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly change: BlockChange; readonly runs: readonly DiffRun[] }
  | { readonly id: string; readonly type: 'paragraph'; readonly change: BlockChange; readonly runs: readonly DiffRun[] }
  /** `marker` is `1.` / `-`; `checked` for task items. */
  | {
      readonly id: string;
      readonly type: 'listItem';
      readonly change: BlockChange;
      readonly marker: string;
      readonly depth: number;
      readonly checked?: boolean;
      readonly runs: readonly DiffRun[];
    }
  | { readonly id: string; readonly type: 'alert'; readonly change: BlockChange; readonly alertType: AlertType; readonly runs: readonly DiffRun[] }
  /** Code blocks diff at line level inside the rendered view (FR-DIFF-07). */
  | {
      readonly id: string;
      readonly type: 'code';
      readonly change: BlockChange;
      readonly lang: string | null;
      readonly lines: readonly { readonly op: '' | 'add' | 'del'; readonly text: string; readonly runs?: readonly SourceWord[] }[];
    }
  /** Rendered before/after; `Show source diff` toggles to the source view (FR-DIFF-08). */
  | { readonly id: string; readonly type: 'mermaid'; readonly change: BlockChange; readonly oldSource?: string; readonly newSource?: string }
  | { readonly id: string; readonly type: 'math'; readonly change: BlockChange; readonly oldTex?: string; readonly newTex?: string }
  | {
      readonly id: string;
      readonly type: 'table';
      readonly change: BlockChange;
      readonly head: readonly (readonly DiffRun[])[];
      readonly align: readonly ('left' | 'center' | 'right' | null)[];
      readonly rows: readonly { readonly change: 'same' | 'add' | 'del'; readonly cells: readonly (readonly DiffRun[])[] }[];
    }
  | { readonly id: string; readonly type: 'image'; readonly change: BlockChange; readonly alt: string; readonly oldSrc?: string; readonly newSrc?: string }
  | { readonly id: string; readonly type: 'raw'; readonly change: BlockChange; readonly oldSource?: string; readonly newSource?: string }
  | { readonly id: string; readonly type: 'thematicBreak'; readonly change: BlockChange }
  /**
   * Collapsed unchanged blocks (FR-DIFF-11): "1 unchanged code block". Always full width in split layout.
   * `blocks` holds the hidden blocks for "expand".
   */
  | {
      readonly id: string;
      readonly type: 'fold';
      readonly change: 'same';
      readonly hiddenBlocks: number;
      readonly label: string;
      readonly blocks?: readonly RenderedDiffBlock[];
    }
) &
  RenderedBlockCommon;

export interface SourceLine {
  readonly kind: 'ctx' | 'add' | 'del';
  readonly oldNo: number | null;
  readonly newNo: number | null;
  readonly runs: readonly { readonly op: '' | 'add' | 'del'; readonly text: string }[];
}

export type SourceDiffRow =
  | { readonly kind: 'hunk'; readonly id: string; readonly header: string; readonly context: string }
  /** "Show 3 unchanged lines"; `rows` are the hidden lines for "expand". */
  | { readonly kind: 'fold'; readonly id: string; readonly hiddenLines: number; readonly rows?: readonly ({ readonly id: string } & SourceLine)[] }
  | ({ readonly id: string } & SourceLine);

/** One row of the side-by-side rendered layout. `null` = hatched empty side. */
export type SplitRenderedRow =
  | { readonly kind: 'full'; readonly block: RenderedDiffBlock }
  | { readonly kind: 'pair'; readonly old: RenderedDiffBlock | null; readonly new: RenderedDiffBlock | null };

/** One row of the side-by-side source layout. `null` side = hatched filler. */
export type SplitSourceRow =
  | { readonly kind: 'full'; readonly row: Extract<SourceDiffRow, { kind: 'hunk' | 'fold' }> }
  | { readonly kind: 'pair'; readonly left: (SourceLine & { id: string }) | null; readonly right: (SourceLine & { id: string }) | null };
