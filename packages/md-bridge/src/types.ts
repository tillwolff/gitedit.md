import type { Node as PMNode } from 'prosemirror-model';
import type { RootContent } from 'mdast';
import type { FileEncoding, TextEdit } from '@gitedit/text';
import type { BlockKind, Range } from '@gitedit/markdown';

/**
 * Types of the source-anchored projection (IMPLEMENTATION 3.4 "The round-trip algorithm").
 *
 * The canonical Markdown text is the single source of truth (D-05). ProseMirror shows a projection of it (D-07).
 * Every WYSIWYG transaction is printed back as a **minimal** text splice; unchanged blocks and unchanged inline
 * runs inside edited blocks keep their original bytes (FR-EDIT-02, NFR-01).
 */

/**
 * git's conflict regions in Edit (FR-GIT-03, FR-GIT-07, FR-EDIT-02): each region becomes one atomic `raw_block` of kind
 * `conflict` holding its exact text, and the page around it is projected as if the region were not there. The app
 * passes the checks' finder with the page's marker length and whether git reports the file as conflicted.
 */
export interface ConflictOptions {
  /**
   * The page's marker length (`conflict-marker-size`, seven by default). A change on a line that starts with a run of
   * `<`, `=`, `|` or `>` that long (before or after it) re-projects the whole page: it can start, end or join a region
   * outside any block window.
   */
  readonly markerSize: number;
  /**
   * git reports the file as conflicted, so `regions` also takes marker lines left without their region (a lone
   * `=======` or `|||||||` line is git's unless a fence anywhere above it makes it code): every edit of a page with a
   * marker line of any kind then re-projects the whole page.
   */
  readonly conflicted?: boolean;
  /**
   * The regions of a parse, in order and not overlapping, each from the start of its first marker line to the end of
   * its last one (render's `shownConflicts` over the checks' `scanConflicts`). Called for every parse md-bridge makes of
   * the page (the document and its block windows), so it must depend on the parsed text only.
   */
  regions(doc: import('@gitedit/markdown').ParsedDocument): readonly Range[];
}

/** Stable block id (also stored as the `blockId` attribute of the projected ProseMirror node). */
export type BlockId = string;

/** Per-block inferred style (reused when reprinting or when adding children). */
export interface BlockStyle {
  readonly bullet?: '-' | '*' | '+';
  readonly orderedDelimiter?: '.' | ')';
  readonly emphasis?: '_' | '*';
  readonly strong?: '**' | '__';
  readonly fence?: { readonly char: '`' | '~'; readonly length: number };
  readonly heading?: 'atx' | 'setext';
  /** Column widths when the table is padded (Q-06: cell edits leave other rows ragged). */
  readonly tablePadding?: 'aligned' | 'compact';
  /** Continuation indent of list items / nested content. */
  readonly indent?: number;
  /** Hard-wrapped paragraph width (`lineWrap: preserve` keeps it). */
  readonly wrapColumn?: number;
  /** How hard breaks are written in this block. */
  readonly hardBreak?: 'backslash' | 'spaces';
}

/** The repo style for new content (FR-EDIT-03): `.gitedit/config.yml` → `.markdownlint.json` → dominant style. */
export interface RepoStyle {
  readonly bullet: '-' | '*' | '+';
  readonly emphasis: '_' | '*';
  readonly strong: '**' | '__';
  readonly headingStyle: 'atx' | 'setext';
  /** `preserve`: keep existing line breaks; `none`: no wrapping; a number: rewrap edited paragraphs (Q-07). */
  readonly lineWrap: 'preserve' | 'none' | number;
  /** Optional refinements (defaults: `` ` `` fences of 3, `.` ordered delimiter, backslash hard breaks, `---` rules). */
  readonly fence?: '`' | '~';
  readonly orderedDelimiter?: '.' | ')';
  readonly hardBreak?: 'backslash' | 'spaces';
  readonly rule?: '---' | '***' | '___';
}

/** An enclosing mark with its delimiter spans in the source. */
export interface MarkFrame {
  readonly type: 'strong' | 'em' | 'strike' | 'link' | 'code';
  readonly open: Range;
  readonly close: Range;
  /** Links: destination as written (kept on unchanged links). */
  readonly href?: string;
  readonly title?: string | null;
}

/** Flattened inline stream of a textblock; each atom owns its exact source bytes. */
export interface InlineAtom {
  /** `atom` = image, inline code, math, HTML, raw span, footnote reference. */
  readonly kind: 'char' | 'softbreak' | 'hardbreak' | 'atom';
  /** What WYSIWYG shows (a softbreak shows as " "). */
  readonly text: string;
  readonly marks: readonly MarkFrame[];
  readonly src: Range;
}

export interface BlockRecord {
  readonly id: BlockId;
  /** Absolute range in the canonical text; mapped through every ChangeSet. Starts at the line start (indentation included). */
  readonly range: Range;
  readonly kind: BlockKind;
  /** mdast node with positions relative to `range.from` (the first node of a group; see `nodes`). */
  readonly mdast: RootContent;
  /** Textblocks only (positions relative to `range.from`). */
  readonly atoms?: readonly InlineAtom[];
  readonly style: BlockStyle;
  /** HTML blocks and unknown syntax: never reprinted (FR-EDIT-14, FR-MD-11). */
  readonly raw: boolean;
  /** The ProseMirror node projected from this record (same identity = clean). */
  readonly pm: PMNode;
}

/** Sorted top-level records; ranges are mapped through every change. */
export interface BlockIndex {
  readonly records: readonly BlockRecord[];
  byId(id: BlockId): BlockRecord | undefined;
  /** Record containing `offset` (or the nearest before it). */
  at(offset: number): BlockRecord | undefined;
}

/** A ProseMirror document plus the block index that anchors it in the canonical text. */
export interface Projection {
  readonly doc: PMNode;
  readonly blocks: BlockIndex;
}

/** How a dirty block was printed (validation fallbacks, in order). */
export type PrintStrategy = 'preserving' | 'raw-splice' | 'escaped-splice' | 'block-reprint' | 'adopt-bytes';

export interface PrintedBlock {
  readonly id: BlockId;
  readonly strategy: PrintStrategy;
  /** Edits relative to the canonical text before the transaction. */
  readonly edits: readonly TextEdit[];
}

export interface PrintResult {
  /** One normalized batch for the canonical state (`userEvent` controls history grouping). */
  readonly edits: readonly TextEdit[];
  readonly blocks: readonly PrintedBlock[];
  /** Set when the printer had to adopt what the bytes mean (corrective transaction, logged as a corpus sample, Q-09). */
  readonly corrective: boolean;
  /** The canonical text after `edits`. */
  readonly text: string;
  /**
   * The projection after the transaction: `doc` is `after` itself unless a correction was needed (`corrective`,
   * duplicate block ids, blocks whose meaning changed because a definition changed); then it is `after` with the
   * changed top-level nodes replaced (apply it with {@link syncTransaction} from `./pm`).
   */
  readonly projection: Projection;
  /** Top-level nodes of `projection.doc` that differ from `after` (re-projected). */
  readonly reprojected: readonly BlockId[];
  /**
   * The canonical offset (in `text`) of a position in `after`, as it was printed before any correction. A corrective
   * projection shows other nodes there, so a caret is put back by this offset (Q-09); `null` when the bytes printed for
   * that block have another shape at that position.
   */
  readonly offsetOfAfter: (pos: number) => number | null;
}

/** Headless document state as described in IMPLEMENTATION 3.4 (`state` is a CodeMirror `EditorState`). */
export interface CanonicalDocSnapshot {
  readonly text: string;
  readonly encoding: FileEncoding;
  /** The blob that was opened (drafts, conflict detection). */
  readonly baseBlobOid: string | null;
  readonly blocks: BlockIndex;
}
