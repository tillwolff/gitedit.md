import type { RelPath } from '@gitedit/platform';
import type { FileEncoding, TextEdit } from '@gitedit/text';
import type { ResolvedConfig, SpaceConfig } from './config';
import type { LinkIndex } from './links';
import type { PlannedAsset } from './assets';
import type { TreeSnapshot } from './tree';
import type { EditApplierDeps } from './workspace';
import type { PageReader } from './pageReader';
import { planEditImpl } from './edits/planners';
import { invertEditImpl } from './edits/invert';
import { createEditApplierImpl, type EditApplierOptions } from './edits/applier';

/**
 * `WorkspaceEdit`: every structural change is one planned, previewable transaction (D-18, IMPLEMENTATION 3.8).
 * Flow: `plan(request)` (pure planner) → UI preview (files, links, warnings) → `apply(edit)` (applier) → `undo`.
 *
 * Requirement IDs: FR-TREE-02, FR-TREE-05..09, FR-LINK-02, FR-ASSET-01..03/06/07/10, FR-REPO-06 (config write),
 * FR-GIT-09 (restore), FR-UX-02 (templates), FR-CHECK-08/09 (fixes in closed pages), NFR-05 (confirmation, undo,
 * journal), NFR-13.
 */

/** Content hash of the current bytes (git blob oid) used for optimistic checks. */
export type Hash = string;

export type FileOp =
  | { readonly op: 'mkdir'; readonly path: RelPath }
  /** `caseOnly` renames go through a temporary name; `tracked` moves update the index with git-mv semantics. */
  | { readonly op: 'move'; readonly from: RelPath; readonly to: RelPath; readonly caseOnly: boolean; readonly tracked: boolean }
  | { readonly op: 'create'; readonly path: RelPath; readonly bytes: Uint8Array; readonly ifExists: 'fail' | 'reuseIfSameHash' }
  /** Canonical-text offsets; applied through the codec with the file's own encoding. `expect` = hash before. */
  | { readonly op: 'edit'; readonly path: RelPath; readonly expect: Hash; readonly edits: readonly TextEdit[] }
  /**
   * Replaces an existing file's bytes exactly (FR-GIT-09: restore from a revision whose line endings, BOM or encoding
   * differ, binary files). `expect` = hash before (`null`: checked against the bytes read at preflight only). Runs
   * with the edits; the inverse writes the previous bytes back.
   */
  | { readonly op: 'write'; readonly path: RelPath; readonly expect: Hash | null; readonly bytes: Uint8Array }
  /**
   * To the OS trash on desktop. `expect: null` skips the content check; a folder path deletes the folder with
   * everything in it (the applier keeps every file's bytes for undo).
   */
  | { readonly op: 'delete'; readonly path: RelPath; readonly expect: Hash | null; readonly tracked: boolean }
  /** Removes a folder if it is empty (inverse of `mkdir`; folders left empty by a conversion). Runs last. */
  | { readonly op: 'rmdir'; readonly path: RelPath };

export type EditCause =
  | 'create'
  | 'createChild'
  | 'createFolderReadme'
  | 'move'
  | 'rename'
  | 'toFolderPage'
  | 'toLeafPage'
  | 'duplicate'
  | 'delete'
  | 'reorder'
  | 'assetInsert'
  | 'assetMigration'
  | 'drawioConvert'
  | 'llmsTxt'
  | 'config'
  | 'restore'
  /** New bytes for an existing file (AI replace_asset). */
  | 'replaceFile'
  /** Text edits in existing files (`textEdits`: fixes of the checks, FR-CHECK-08/09). */
  | 'textEdits';

export type EditWarningCode =
  | 'links-outside-scope'
  | 'case-clash'
  | 'path-too-long'
  | 'invalid-name'
  | 'overwrites-untracked'
  | 'dirty-open-document'
  | 'asset-shared'
  | 'order-mode-change'
  | 'large-file'
  /** Deleting pages that other pages link to (the links break). */
  | 'broken-links'
  /** The cold link index was not complete; unindexed pages were scanned. */
  | 'links-incomplete'
  /** `foo.md` and `foo/README.md` would both exist (FR-TREE-15). */
  | 'page-and-folder-page'
  /** Pages that are not UTF-8 text: their links could not be checked or rewritten (`paths`). */
  | 'unreadable-pages';

export interface EditWarning {
  readonly code: EditWarningCode;
  readonly message: string;
  readonly paths?: readonly RelPath[];
}

/** One row of the preview ("What will change"). */
export interface PlannedFileChange {
  readonly path: RelPath;
  readonly change: 'create' | 'move' | 'edit' | 'delete' | 'mkdir';
  readonly from?: RelPath;
  /** For edits: how many link destinations are rewritten in this file. */
  readonly linksRewritten?: number;
  readonly isAsset: boolean;
}

export interface WorkspaceEdit {
  readonly id: string;
  /** Human label: `Move "Deploy to production" to runbooks/`. */
  readonly label: string;
  /** Toast text after applying: `Moved "Deploy to production" · 12 links in 9 files`. */
  readonly message?: string;
  readonly cause: EditCause;
  readonly request: EditRequest;
  readonly ops: readonly FileOp[];
  readonly index: 'git-mv' | 'none';
  readonly summary: { readonly files: number; readonly linksRewritten: number; readonly assetsMoved: number };
  readonly files: readonly PlannedFileChange[];
  readonly warnings: readonly EditWarning[];
  /** The page to open afterwards (new page, moved page, created README). */
  readonly resultPath: RelPath | null;
  /** `true` for deletes and for edits touching more than one file (the UI shows the preview / confirmation). */
  readonly needsConfirmation: boolean;
  /** Snapshot versions the plan was made against; the applier rejects `STALE_PLAN` if files changed since. */
  readonly basedOn: { readonly treeVersion: number };
  /** `insertAsset`: where the file goes and the Markdown to insert at the caret (FR-ASSET-01..03, 10). */
  readonly asset?: PlannedAsset;
  /** Offers after applying, e.g. FR-TREE-08 "convert `foo/README.md` back to `foo.md`" after deleting the last child. */
  readonly followUps?: readonly { readonly label: string; readonly request: EditRequest }[];
}

/** Planner inputs. `page` fields are page file paths (`docs/guides/deploy.md` or `docs/runbooks/README.md`). */
export type EditRequest =
  /** `template`: a file in `pages.templatesDir` with `{{title}}`, `{{date}}`, `{{author}}` placeholders (FR-UX-02). */
  | { readonly kind: 'createPage'; readonly folder: RelPath; readonly title: string; readonly fileName?: string; readonly template?: RelPath }
  /** Adds a child to `parentPage`; a leaf `foo.md` becomes `foo/README.md` first, moving its assets (FR-TREE-07). */
  | { readonly kind: 'createChildPage'; readonly parentPage: RelPath; readonly title: string; readonly fileName?: string; readonly template?: RelPath }
  /** Q-14: in title mode Rename changes the title (front matter / H1); the file name follows only with `renameFile`. */
  | { readonly kind: 'rename'; readonly target: RelPath; readonly newTitle?: string; readonly newFileName?: string; readonly renameFile?: boolean }
  /**
   * Moves a page (with its children and page-local assets), a folder or an asset; `before` positions it in a custom
   * order (`null`: at the end), which writes the folder's order file when it has none. Without `before` the folder keeps
   * its order (an existing order file lists it last). A leaf page as `targetFolder` becomes a folder page first (FR-TREE-07).
   */
  | { readonly kind: 'move'; readonly source: RelPath; readonly targetFolder: RelPath; readonly before?: string | null }
  | { readonly kind: 'duplicate'; readonly page: RelPath }
  /** Pages delete with their page-local assets; folders recursively. Always needs confirmation (NFR-05). */
  | { readonly kind: 'delete'; readonly targets: readonly RelPath[] }
  | { readonly kind: 'createFolderReadme'; readonly folder: RelPath; readonly title?: string }
  | { readonly kind: 'toFolderPage'; readonly page: RelPath }
  /** FR-TREE-08: `foo/README.md` → `foo.md` when the folder page has no children left. */
  | { readonly kind: 'toLeafPage'; readonly folderPage: RelPath }
  /** Writes `.order` (or front matter `order`) for a folder (FR-TREE-04/05). Names with or without `.md`. */
  | { readonly kind: 'reorder'; readonly folder: RelPath; readonly orderedNames: readonly string[] }
  | { readonly kind: 'setOrderMode'; readonly folder: RelPath; readonly mode: 'alphabetical' | 'frontmatter' | 'orderFile' }
  /** Stores a pasted/dropped/picked file per the asset strategy and returns the link to insert (FR-ASSET-01..03, 10). */
  | {
      readonly kind: 'insertAsset';
      readonly page: RelPath;
      readonly fileName: string;
      readonly bytes: Uint8Array;
      readonly mime?: string;
      readonly pasted?: boolean;
      /** Alt text for images (FR-ASSET-04); default: empty for pasted images, the file name otherwise. */
      readonly alt?: string;
    }
  /**
   * A new file that is not a page in a folder of the docs root, e.g. "New diagram" from the page tree (FR-DIO-03).
   * Never overwrites: `ALREADY_EXISTS` / `CASE_CLASH` when the name is taken. Markdown files go through `createPage`.
   */
  | { readonly kind: 'createFile'; readonly folder: RelPath; readonly fileName: string; readonly bytes: Uint8Array }
  /**
   * FR-DIO-06: a plain `.drawio` file becomes `newFileName` (`.drawio.svg` / `.drawio.png` next to it) holding `bytes`.
   * The file is renamed (git-mv semantics) and rewritten in one edit, and every link to it follows; undo restores the
   * `.drawio` file and the links.
   */
  | { readonly kind: 'convertDiagram'; readonly source: RelPath; readonly newFileName: string; readonly bytes: Uint8Array }
  /** Setup "For everyone": writes `spaces` into `.gitedit/config.yml` (FR-REPO-06). */
  | { readonly kind: 'writeSpaces'; readonly spaces: readonly SpaceConfig[] }
  /**
   * FR-GIT-09 restore: replaces the working-tree file with its content at `rev` (an uncommitted change). `fromPath`:
   * the file's path at `rev` when it had another name then (renamed since, FR-GIT-08); default `path`.
   */
  | { readonly kind: 'restoreRevision'; readonly path: RelPath; readonly rev: string; readonly fromPath?: RelPath }
  /**
   * New bytes for an existing file (an asset), byte for byte, as one undoable change (AI replace_asset, FR-AI-25).
   * `NOT_FOUND` when the file does not exist; undo writes the previous bytes back.
   */
  | { readonly kind: 'replaceFile'; readonly path: RelPath; readonly bytes: Uint8Array }
  /**
   * Text edits in existing text files as one undoable change (FR-CHECK-08, FR-CHECK-09: fixes on pages that are not
   * open in an editor). Each file's `edits` are canonical-text offsets into its current text (LF only, one
   * non-overlapping batch per file); they are applied through the file's own encoding, so untouched bytes never change
   * (FR-EDIT-02). `expectOid` is the blob the edits were computed against: the plan fails with `CONFLICT` when the file
   * changed since. `label` is the preview label, `done` the toast text (default `label`). Undo restores every file;
   * open editors get the edits through `AppliedEdit.openDocumentEdits`.
   */
  | { readonly kind: 'textEdits'; readonly label: string; readonly done?: string; readonly files: readonly TextEditsFile[] };

/** One file of a `textEdits` request. */
export interface TextEditsFile {
  readonly path: RelPath;
  readonly edits: readonly TextEdit[];
  /** Blob oid of the text the edits were computed against (`readFile().oid`); absent: not checked at plan time. */
  readonly expectOid?: Hash;
}

/** Everything planners may read. Planners are pure given this context (NFR-13: easy to unit test). */
export interface PlannerContext {
  readonly tree: TreeSnapshot;
  readonly config: ResolvedConfig;
  readonly links: LinkIndex;
  readText(path: RelPath): Promise<{ text: string; encoding: FileEncoding; hash: Hash } | null>;
  exists(path: RelPath): Promise<boolean | 'case-mismatch'>;
  readRevision?(rev: string, path: RelPath): Promise<Uint8Array>;
  readonly caseSensitive: boolean | 'unknown';
  readonly now: Date;
  /** For templates: `{{author}}`. */
  readonly author: string | null;
  /** Reads the pages a plan rewrites (default: `localPageReader()`; R3-15, #186). */
  readonly pages?: PageReader;
}

/**
 * Plans any request. Rejects `INVALID_ARGUMENT` (bad names, impossible moves), `ALREADY_EXISTS`, `CASE_CLASH`,
 * `NOT_FOUND`, `CONFIG_INVALID` (asset templates), `UNSUPPORTED` (restore without revision access).
 */
export function planEdit(request: EditRequest, ctx: PlannerContext): Promise<WorkspaceEdit> {
  return planEditImpl(request, ctx);
}

/**
 * The inverse edit (for undo), computed from an edit and the pre-images of the files it changes: keyed by the path
 * each op names (edit ops: the post-move path), for folder deletes every file below the folder, and for creates that
 * found an existing identical file (`reuseIfSameHash`) the create path (then undo keeps the file).
 */
export function invertEdit(edit: WorkspaceEdit, preimages: ReadonlyMap<RelPath, Uint8Array>): WorkspaceEdit {
  return invertEditImpl(edit, preimages);
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly problems: readonly {
    readonly code: 'stale' | 'collision' | 'locked' | 'operation-in-progress' | 'case-clash';
    readonly path?: RelPath;
    readonly message: string;
  }[];
}

/** Text edits for one changed document, for editors that have it open. */
export interface OpenDocumentEdit {
  readonly path: RelPath;
  /** Canonical-text edits against the content with `fromOid` (the bytes before the edit). */
  readonly edits: readonly TextEdit[];
  /** Path before a move of the same edit (the editor re-keys its session). */
  readonly movedFrom?: RelPath;
  readonly fromOid?: Hash;
  readonly toOid?: Hash;
}

export interface AppliedEdit {
  readonly id: string;
  readonly edit: WorkspaceEdit;
  readonly inverse: WorkspaceEdit;
  readonly appliedAt: number;
  readonly changedPaths: readonly RelPath[];
  /** Text edits for documents open in an editor: the app applies them as one undoable transaction. */
  readonly openDocumentEdits: readonly OpenDocumentEdit[];
  /** Toast text: `Moved "Deploy" · 12 links in 9 files`. */
  readonly message: string;
  /** Every move done (top-level ops), so editors can re-key open documents. */
  readonly moves?: readonly { readonly from: RelPath; readonly to: RelPath }[];
  /** Non-fatal problems (e.g. the git index could not record a rename). */
  readonly warnings?: readonly string[];
}

/**
 * The one applier (IMPLEMENTATION 3.8): preflight (hashes, collisions case-insensitively, `index.lock`, in-progress
 * operations) → write-ahead journal in app data → phases (mkdir, moves with temp names for cycles/case-only,
 * creates, edits through the codec with atomic writes, deletes to trash) → index update with git-mv semantics
 * (case-only directory renames rewrite index paths explicitly) → echo registration for the watcher.
 * A crash mid-apply is recovered from the journal on next open.
 */
export interface EditApplier {
  preflight(edit: WorkspaceEdit): Promise<PreflightResult>;
  apply(edit: WorkspaceEdit, o?: { signal?: AbortSignal }): Promise<AppliedEdit>;
  undo(applied: AppliedEdit): Promise<AppliedEdit>;
  /** Replays or rolls back an interrupted journal. */
  recover(): Promise<readonly AppliedEdit[]>;
}

/**
 * Creates the applier over the workspace ports (picked up by `openWorkspace` automatically). Errors: `STALE_PLAN`
 * (files changed since planning: re-plan), `ALREADY_EXISTS`, `CASE_CLASH`, `LOCKED` (retryable),
 * `OPERATION_IN_PROGRESS`, plus file-system errors.
 */
export function createEditApplier(deps: EditApplierDeps, options?: EditApplierOptions): EditApplier {
  return createEditApplierImpl(deps, options);
}

export type { EditApplierOptions } from './edits/applier';
export { gitBlobOidSync } from './edits/sha1';
export { diffTextEdits } from './edits/diffEdits';
export { listPageTemplates, fillTemplate, type PageTemplate } from './edits/templates';
export { setConfigScalarInText } from './edits/order';
