import type { FsCaps, RelPath, RepoId } from '@gitedit/platform';
import type { PingApi, PingResult } from '@gitedit/rpc';
import type { FileEncoding, TextEdit } from '@gitedit/text';
import type { GitCapabilities, RepoLocation } from '@gitedit/git';
import { diffTextEdits } from '@gitedit/workspace';
import { buildMergeDocument, mergeTexts } from '@gitedit/diff';
import type {
  DocsRootCandidate,
  DocsRootPreview,
  DraftRecovery,
  EditRequest,
  EditWarning,
  FolderIndexData,
  LinkTarget,
  OpenFileReaction,
  PlannedAsset,
  PlannedFileChange,
  ResolvedConfig,
  SpaceConfig,
  TreePatch,
  TreeSnapshot,
  UserRepoOverrides,
} from '@gitedit/workspace';
import type { FullTextFacets, FullTextResults, QuickOpenResults, SearchFilters } from '@gitedit/search';
import type { RenderResult } from '@gitedit/render';
import type { DiagramFormat } from '@gitedit/drawio';
import type { FileContent, TableCompare } from '@gitedit/preview';
import type { MarkerInput, MergeDocument, MergeInput, MergeResult, PropertyRow, RenderedDiffBlock, Resolution, SourceDiffRow } from '@gitedit/diff';
import type { ConfigDiagnostic, Problem } from '@gitedit/checks';

/**
 * RPC surfaces of the renderer workers (IMPLEMENTATION 2.3). The same worker bundles run in both shells.
 *
 * - Workspace worker: runs `@gitedit/workspace` (tree, config, links, WorkspaceEdit, drafts, watch pipeline) and the
 *   quick-open index (`@gitedit/search`). It gets a direct MessagePort to the repo host (desktop: the host
 *   utilityProcess; web: the repo worker), so file bytes never cross the renderer main thread.
 * - Markdown worker: render to per-block HTML (`@gitedit/render`, block cache, Shiki, KaTeX), rendered and source
 *   diffs (`@gitedit/diff`).
 * - Checks worker (D-33): `@gitedit/checks` with the `@gitedit/spell` engine, on its own host port
 *   ({@link ChecksWorkerApi}).
 *
 * Every method is async and every argument and result is structured-clone safe (Maps included).
 */
export interface WorkspaceWorkerApi extends PingApi {
  /** Hands the worker its host connection (the port is transferred). */
  attachHost(port: MessagePort): Promise<void>;
  /** Pings the host over the worker's own connection (skeleton health check). */
  pingHost(payload?: string): Promise<PingResult>;

  // --- repositories before a workspace is open (Setup) -----------------------------------------------------------
  /** Makes a repository the host has opened known to the worker (ports are created per repository). */
  registerRepository(repo: RegisteredRepository): Promise<void>;
  docsRootCandidates(repoId: RepoId): Promise<DocsRootCandidate[]>;
  previewDocsRoot(repoId: RepoId, root: RelPath): Promise<DocsRootPreview>;
  /** Writes `spaces` into `.gitedit/config.yml` (comments kept; the file stays uncommitted). FR-REPO-06 "shared". */
  writeSharedSpaces(repoId: RepoId, spaces: readonly SpaceConfig[]): Promise<void>;

  // --- the open workspace -----------------------------------------------------------------------------------------
  /** Opens the workspace (recovers an interrupted change first, then the tree; titles may patch in). */
  open(repoId: RepoId, o: { readonly overrides: UserRepoOverrides; readonly rootPathLength?: number }): Promise<WorkspaceOpened>;
  /** Re-reads config and rebuilds (docs root, space or label overrides changed). */
  reload(overrides: UserRepoOverrides): Promise<{ readonly tree: TreeSnapshot; readonly config: ResolvedConfig }>;
  close(): Promise<void>;
  /** The current snapshot (after a missed patch). */
  tree(): Promise<TreeSnapshot>;
  /** Resolves when background work settled, the indexes included (tests, "ready" UIs). */
  idle(): Promise<void>;
  /**
   * Resolves when the file changes reported so far are processed and the open editors told about them, without
   * waiting for the indexes: the end of an own operation's grace period (slow-disk audit, D-36).
   */
  watcherIdle(): Promise<void>;

  readPage(path: RelPath): Promise<PageFile>;
  /** Codec save, atomic, echo-suppressed; `CONFLICT` when the disk no longer has `expectOid`. */
  savePage(
    path: RelPath,
    text: string,
    o: { readonly encoding: FileEncoding; readonly expectOid: string | null },
  ): Promise<{ oid: string; unchanged: boolean }>;
  /** Registers an open editor (FR-REPO-09 reactions arrive as `open-file` events). */
  trackOpen(path: RelPath, state: OpenState): Promise<void>;
  untrackOpen(path: RelPath): Promise<void>;
  /**
   * An open page's file changed on disk (FR-REPO-09, D-36 "Slow disks never hold up the editors"): reads the file and
   * works out what the editor takes ({@link takeDiskText} of `base`, `ours` and the file's text), so the 3-way merge
   * and the diff of a large page (tens of ms) never run on the renderer main thread. `missing`: the file is gone;
   * `same`: it still has `knownOid` (nothing computed). Other errors of the read reject as `readPage` does.
   */
  diskChange(path: RelPath, o: DiskChangeRequest): Promise<DiskChangeResult>;

  // --- diagrams (FR-DIO-01/02; IMPLEMENTATION 3.9: the DrawioNormalizer runs here) -------------------------------
  /** The `mxfile` XML of a diagram file and its blob oid. `NOT_FOUND`; `PARSE_ERROR` for an image without a diagram. */
  diagramRead(path: RelPath): Promise<{ readonly xml: string; readonly oid: string }>;
  /**
   * Normalizes what draw.io exported against the file on disk and writes it (no-op saves write nothing). `CONFLICT`.
   * `expectOid: null` creates the file (it must not exist). An open diagram editor's tracked oid follows the save.
   */
  diagramSave(
    path: RelPath,
    o: {
      readonly xml: string;
      readonly image?: string | Uint8Array;
      readonly imagePage?: number;
      /** F22: the page chosen for the image (`null` removes the choice; absent keeps it). */
      readonly imagePageId?: string | null;
      readonly expectOid: string | null;
    },
  ): Promise<{ readonly oid: string; readonly unchanged: boolean }>;
  /** The bytes of a new diagram file (normalized like a save without a baseline); `seed` makes SVG ids stable. */
  diagramEncode(o: {
    readonly format: DiagramFormat;
    readonly seed: string;
    readonly xml: string;
    readonly image?: string | Uint8Array;
    readonly imagePage?: number;
  }): Promise<Uint8Array>;

  /**
   * NFR-05, D-36: drafts kept by earlier versions (nothing writes them any more). Reconciles one with the disk (3-way
   * merge when the base changed).
   */
  draftReconcile(path: RelPath, disk: { readonly text: string; readonly oid: string } | null): Promise<DraftRecovery>;
  draftDiscard(path: RelPath): Promise<void>;
  draftList(): Promise<
    readonly { readonly path: RelPath; readonly savedAt: number; readonly baseBlobOid: string | null; readonly lastEditBy?: 'you' | 'ai' }[]
  >;

  plan(request: EditRequest): Promise<PlanSummary>;
  apply(planId: string): Promise<AppliedSummary>;
  discardPlan(planId: string): Promise<void>;
  undo(appliedId: string): Promise<AppliedSummary>;

  folderIndex(folder: RelPath): Promise<FolderIndexData>;
  resolveLink(fromPage: RelPath, href: string): Promise<LinkTarget>;
  /**
   * AI tools (FR-AI-17, get_page_info): the outgoing links of `text` (the page `path`'s current text) with their
   * targets and whether they work, and the pages that link to `path` (link index).
   */
  aiPageLinks(
    path: RelPath,
    text: string,
  ): Promise<{
    readonly links: readonly {
      readonly href: string;
      readonly target: string;
      readonly kind: 'page' | 'anchor' | 'asset' | 'folder' | 'external' | 'other';
      readonly broken: boolean;
      readonly line: number;
    }[];
    readonly backlinks: readonly RelPath[];
  }>;
  /** Pages that link to or embed a file (asset users, FR-AI-17, FR-AI-25). */
  aiFileUsers(path: RelPath): Promise<readonly RelPath[]>;
  /**
   * FR-ASSET-09 "Find unused files": asset files at or below `scope` (`null`: the docs root) that no page links to,
   * sorted, with their size on disk (`null` when it cannot be read). Waits for the cold link index and indexes pages
   * written moments ago first; `complete: false` when the index still misses pages (then `files` is empty).
   */
  unusedAssets(
    scope: RelPath | null,
  ): Promise<{ readonly complete: boolean; readonly files: readonly { readonly path: RelPath; readonly sizeBytes: number | null }[] }>;
  /** Every file of the repository (pages, assets, other files) for the markdown worker's link classifier. */
  fileList(): Promise<{ readonly version: number; readonly paths: readonly RelPath[] }>;

  quickOpen(query: string, o: { readonly currentPage?: RelPath | null }): Promise<QuickOpenResults & { readonly indexing: boolean }>;
  recordVisit(path: RelPath): Promise<readonly RelPath[]>;
  recentPaths(): Promise<readonly RelPath[]>;
  /**
   * Full-text search over the docs root (FR-SRCH-01, D-32): ranked hits with snippets, filtered by folder, tag and
   * status. Rejects with `CANCELLED` when `signal` aborts.
   */
  fullTextSearch(
    query: string,
    o: {
      readonly filters?: SearchFilters;
      readonly limit?: number;
      /** The user's languages (Settings): their stemmers group word forms on pages without a `lang` (F36). */
      readonly languages?: readonly string[];
      readonly signal?: AbortSignal;
    },
  ): Promise<FullTextSearchData>;

  /**
   * Newest commit touching `path` (following renames), for "Last change" (FR-GIT-08). With `head` (the HEAD commit
   * the caller sees) the answer is reused for that HEAD until git or the file structure changes.
   */
  lastCommit(path: RelPath, head?: string | null): Promise<CommitSummaryData | null>;
  /** The page at a commit, following renames (FR-GIT-09 time travel). `NOT_FOUND` if it did not exist there. */
  revision(path: RelPath, sha: string): Promise<RevisionData>;
  /** A blob as canonical text, for diffs (`rev` may be `:` for the index, `HEAD`, a sha). `null` if missing or binary. */
  readRevisionText(rev: string, path: RelPath): Promise<{ readonly text: string; readonly encoding: FileEncoding; readonly oid: string } | null>;
}

export interface RegisteredRepository {
  readonly repoId: RepoId;
  /** Absolute host path of the worktree root (path-length warnings, reveal). */
  readonly rootPath: string;
  readonly fsCaps: FsCaps;
  readonly gitCaps: GitCapabilities;
  /** Worktree, git dir and common dir as the host located them. */
  readonly location?: RepoLocation;
}

export interface WorkspaceOpened {
  readonly tree: TreeSnapshot;
  readonly config: ResolvedConfig;
  /** Messages of interrupted changes finished on open (journal recovery). */
  readonly recovered: readonly { readonly id: string; readonly message: string }[];
}

export interface PageFile {
  readonly path: RelPath;
  readonly text: string;
  readonly encoding: FileEncoding;
  readonly oid: string;
  readonly mtimeMs: number;
  readonly readOnlyReason: string | null;
  /** Bytes could not be decoded as text (shown read-only). */
  readonly undecodable: boolean;
}

export interface OpenState {
  /** Blob the editor loaded or last wrote (`null`: the file does not exist). */
  readonly oid: string | null;
}

/** What an open page's session knows when its file changed on disk ({@link WorkspaceWorkerApi.diskChange}). */
export interface DiskChangeRequest {
  /** The editor's text (canonical). */
  readonly ours: string;
  /** The text last written or read, the base of the merge; absent: `ours` (nothing waits to be written). */
  readonly base?: string;
  /** The blob the session has as the file's (`null`: none); when the file still has it, nothing is computed. */
  readonly knownOid?: string | null;
}

/** A page file as read from disk: canonical text, its encoding and its blob oid. */
export interface DiskFile {
  readonly text: string;
  readonly oid: string;
  readonly encoding: FileEncoding;
}

/** The answer of {@link WorkspaceWorkerApi.diskChange}. */
export type DiskChangeResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'same'; readonly oid: string }
  | {
      readonly kind: 'changed';
      readonly file: DiskFile;
      /** The editor's next text when it is not the file's (edits not written yet were merged in). */
      readonly merged?: string;
      /** From `ours` to the next text (the file's, or `merged`), one per changed region. */
      readonly edits: readonly TextEdit[];
      /** Edits not written yet and the change on disk changed the same words: the places to decide ({@link DiskTake}). */
      readonly conflict: MergeDocument | null;
    };

/** What an open page takes from a change on disk ({@link takeDiskText}). */
export interface DiskTake {
  /** The editor's next text: the file's, or the edits not written yet combined with it; `ours` on a conflict. */
  readonly next: string;
  /** From `ours` to `next`, one per changed region (`diffTextEdits`). */
  readonly edits: readonly TextEdit[];
  /**
   * Edits not written yet and the change on disk changed the same words (D-37): the editor keeps the user's version and
   * the page asks which to keep, place by place (regions of whole blocks; `mine` = the user's version, `theirs` = the
   * file's). Everything else is combined in the document already.
   */
  readonly conflict: MergeDocument | null;
}

/**
 * The text an open page takes when its file changed on disk to `theirs` (FR-REPO-09, D-36, D-37). Edits not written yet
 * (`ours` differs from `base`, the text last written or read) are combined with the change ({@link mergeTexts}: git's
 * line merge, then word by word); where both changed the same words, nothing is taken and `conflict` has the places to
 * decide. The workspace worker runs it ({@link WorkspaceWorkerApi.diskChange}); the page session runs it itself only
 * when the worker's answers kept missing what the user typed meanwhile.
 */
export function takeDiskText(path: RelPath, base: string, ours: string, theirs: string): DiskTake {
  const next = ours === base ? theirs : mergeTexts(base, ours, theirs);
  if (next !== null) return { next, edits: diffTextEdits(ours, next), conflict: null };
  const conflict = buildMergeDocument({
    path,
    base,
    mine: ours,
    theirs,
    mineLabel: 'Your version',
    theirsLabel: 'Version on disk',
    refine: 'words',
    granularity: 'blocks',
  });
  return { next: ours, edits: [], conflict };
}

/** A planned `WorkspaceEdit` without its file operations (they stay in the worker until `apply`). */
export interface PlanSummary {
  readonly id: string;
  readonly label: string;
  readonly request: EditRequest;
  readonly files: readonly PlannedFileChange[];
  readonly summary: { readonly files: number; readonly linksRewritten: number; readonly assetsMoved: number };
  readonly warnings: readonly EditWarning[];
  readonly needsConfirmation: boolean;
  readonly resultPath: RelPath | null;
  readonly asset?: PlannedAsset;
  readonly followUps?: readonly { readonly label: string; readonly request: EditRequest }[];
}

export interface AppliedSummary {
  readonly id: string;
  readonly planId: string;
  readonly label: string;
  readonly message: string;
  readonly resultPath: RelPath | null;
  readonly appliedAt: number;
  readonly changedPaths: readonly RelPath[];
  /** Text edits for open documents (link rewrites, restores), relative to their disk text `fromOid`. */
  readonly openDocumentEdits: readonly {
    readonly path: RelPath;
    readonly edits: readonly TextEdit[];
    readonly movedFrom?: RelPath;
    readonly fromOid?: string;
    readonly toOid?: string;
  }[];
  readonly moves: readonly { readonly from: RelPath; readonly to: RelPath }[];
  readonly warnings: readonly string[];
  readonly undoable: boolean;
}

export interface CommitSummaryData {
  readonly sha: string;
  readonly subject: string;
  readonly authorName: string;
  /** ISO 8601 author date. */
  readonly date: string;
  readonly pathAtCommit: RelPath;
}

export interface RevisionData {
  readonly path: RelPath;
  readonly pathAtRevision: RelPath;
  readonly commit: CommitSummaryData;
  readonly text: string;
  readonly encoding: FileEncoding;
  readonly undecodable: boolean;
}

export interface FullTextSearchData extends FullTextResults {
  /** The index is still being built (cold start) or catching up with a checkout. */
  readonly indexing: boolean;
  /** Pages indexed so far. */
  readonly indexed: number;
  /** Tags and statuses across the docs root, for the filter menus. */
  readonly facets: FullTextFacets;
}

/** Events the workspace worker pushes to the renderer main thread. */
export interface WorkspaceWorkerEvents extends Record<string, unknown> {
  /** A patch between consecutive tree snapshots (`applyTreePatch`). */
  'tree-patch': TreePatch;
  config: ResolvedConfig;
  /** FR-REPO-09: an open file changed on disk. */
  'open-file': OpenFileReaction;
  /**
   * Files changed on disk (not our own writes): `paths` whose content changed (or that were created), for page
   * invalidation; `removed` the ones deleted; `unnamed` when files may have changed that are not named (a rescan: a
   * checkout, more changes at once than the watcher names, a lost watch). Asset URLs take new tokens for all of them.
   */
  'content-changed': { readonly paths: readonly RelPath[]; readonly removed?: readonly RelPath[]; readonly unnamed?: boolean };
  /** The file list changed (re-fetch `fileList()` for the link classifier). */
  'files-changed': { readonly version: number };
  /** The quick-open index finished (re)building. */
  'search-ready': { readonly pages: number; readonly headings: number };
  /** Background problems worth a toast. */
  notice: { readonly kind: 'info' | 'warning' | 'error'; readonly message: string };
}

export interface MarkdownWorkerApi extends PingApi {
  /** Optional host port for asset reads during rendering. */
  attachHost?(port: MessagePort): Promise<void>;
  /** Repository context for link classification and asset URLs (`null` when no repository is open). */
  setRepository(repo: { readonly repoId: string; readonly docsRoot: RelPath } | null): Promise<void>;
  /** Known files for link classification; `version` lets the renderer skip stale lists. */
  setFiles(version: number, paths: readonly RelPath[]): Promise<void>;
  render(request: MarkdownRenderRequest, o?: { readonly signal?: AbortSignal }): Promise<RenderResult>;
  /** Warms Shiki, KaTeX and the pipeline (NFR-03; called once after start). */
  prewarm(): Promise<void>;
  /** Rendered + source page diff (FR-DIFF-03..11) as the Changes/Compare view models. */
  diffPage(request: PageDiffRequest, o?: { readonly signal?: AbortSignal }): Promise<PageDiffData>;
  /**
   * The merge document of a conflicted page (FR-GIT-07): from the index stages (`MergeInput`) or from the working-tree
   * file with git's markers (`{ markers: MarkerInput }`, exact for merges started elsewhere).
   */
  mergeDocument(input: MergeInput | { readonly markers: MarkerInput }): Promise<MergeDocument>;
  /** `applyResolutions`: result text, origins and region ranges for the resolver's Result pane. */
  mergeResult(doc: MergeDocument, resolutions: Readonly<Record<string, Resolution | null>>): Promise<MergeResult>;
  /**
   * The converted preview of a file that is not a page (FR-ASSET-12, D-40): tables (CSV, TSV, Excel), code (Shiki, the
   * same highlighter as the pages) and text, and the simple views of Word documents (HTML) and presentations (their
   * text) for when the viewer frame cannot show them. The bytes are transferred.
   */
  previewFile(request: FilePreviewRequest, o?: { readonly signal?: AbortSignal }): Promise<FileContent>;
  /** Both versions of a file for a diff (FR-ASSET-14): their previews, and the table compare when both are tables. */
  compareFiles(request: FileCompareRequest, o?: { readonly signal?: AbortSignal }): Promise<FileCompareData>;
  /** The text a file is compared by in a diff's Text view (Word paragraphs, sheets as rows, slides); `null` without one. */
  fileText(request: FilePreviewRequest, o?: { readonly signal?: AbortSignal }): Promise<string | null>;
}

export interface FilePreviewRequest {
  readonly path: RelPath;
  readonly bytes: Uint8Array;
}

export interface FileCompareRequest {
  readonly path: RelPath;
  /** `null`: the file is not on that side. */
  readonly old: Uint8Array | null;
  readonly new: Uint8Array | null;
}

export interface FileCompareData {
  readonly old: FileContent | null;
  readonly new: FileContent | null;
  readonly tables: TableCompare | null;
}

export interface MarkdownRenderRequest {
  readonly path: RelPath;
  readonly text: string;
  /** Revision for asset URLs; `null` = working tree. */
  readonly rev: string | null;
  readonly theme: 'light' | 'dark';
  readonly variant?: 'page' | 'preview' | 'diff';
  readonly sourceOffsets?: boolean;
  /** The page's `conflict-marker-size` (`.gitattributes`) when known: the length of git's markers in it. */
  readonly conflictMarkerSize?: number;
  /**
   * git reports the file as conflicted (an unmerged path, FR-GIT-03): marker lines of the page's length count as git's
   * even when their region is incomplete, and show as leftover lines. Only for the working tree (`rev: null`).
   */
  readonly conflicted?: boolean;
}

export interface PageDiffRequest {
  readonly path: RelPath;
  /** `null` = the page does not exist on that side (added / deleted). */
  readonly oldText: string | null;
  readonly newText: string | null;
  readonly ignoreWhitespace?: boolean;
}

export interface PageDiffData {
  readonly additions: number;
  readonly deletions: number;
  readonly changes: readonly { readonly renderedId: string | null; readonly sourceId: string | null }[];
  readonly rendered: readonly RenderedDiffBlock[];
  readonly source: readonly SourceDiffRow[];
  readonly frontMatter: readonly PropertyRow[] | null;
}

// --- checks worker (D-33, FR-CHECK-01..20) ---------------------------------------------------------------------------

/**
 * The checks worker (IMPLEMENTATION 2.3, D-33): `@gitedit/checks` rules with the `@gitedit/spell` engine, on request
 * only (FR-CHECK-01). It has its own host port (`host:checks-worker`): pages, `.gitedit/checks.json` and
 * `.gitedit/dictionary.txt` are read there (fresh at the start of every run), downloaded dictionaries through
 * `dictionaryRead`, external links through `checkExternalLinks` (opt-in). English (US) comes from the app bundle (the
 * shell's worker entry passes a loader). Every result is structured-clone safe.
 */
export interface ChecksWorkerApi extends PingApi {
  /** Hands the worker its host connection (the port is transferred). */
  attachHost(port: MessagePort): Promise<void>;
  /** Pings the host over the worker's own connection (boot diagnostics). */
  pingHost(payload?: string): Promise<PingResult>;
  /**
   * The open repository (`null`: none); call again when its config changes (docs root, include/exclude). Forgets the
   * last run's link data; a different `repoId` also forgets the file list (runs then wait for `setFiles`).
   */
  setRepository(repo: ChecksRepository | null): Promise<void>;
  /** Every repository file (`WorkspaceWorkerApi.fileList`), for link existence and "All pages"; stale versions are ignored. */
  setFiles(version: number, paths: readonly RelPath[]): Promise<void>;
  /**
   * Spelling (FR-CHECK-12..15): the user's languages (used when neither the page nor `checks.json` sets one; several
   * are checked together), the personal dictionary, the "Check spelling" switch (`enabled`, default `true`) and the
   * "Check grammar" switch (`grammar`, FR-CHECK-22, default `false`).
   */
  setLanguages(o: {
    readonly defaultLanguages: readonly string[];
    readonly personalWords: readonly string[];
    readonly enabled?: boolean;
    readonly grammar?: boolean;
  }): Promise<void>;
  /**
   * One run. Pages are read through the host except `buffers` (open editor text), which win. Emits `checks-progress`
   * (at most every 100 ms) and yields between pages, so cancelling (`signal` → `CANCELLED`) and other calls stay
   * responsive. A page that fails is skipped and listed in `failed`; it never aborts the run. Resolves with every
   * problem of the checked pages, sorted by page, offset and rule.
   */
  run(req: ChecksRunRequest, o?: { readonly signal?: AbortSignal }): Promise<ChecksRunResult>;
  /** Full suggestions for a word (n-gram phase included; "More suggestions…"). `lang` may list several tags (`en-US,de-DE`). */
  suggest(req: { readonly word: string; readonly lang: string; readonly max: number }): Promise<readonly string[]>;
  /**
   * Checks one page text in memory (the open page after a fix, tests): the same rules and context as a run, with the
   * last run's external link results and orphan counts for that page; no network. With `live`, only the rules checked
   * while typing (F31, D-57).
   */
  checkText(req: ChecksTextRequest): Promise<readonly Problem[]>;
}

/** The repository as the checks worker needs it. `config` is the workspace's resolved config (or its `repo` + `space`). */
export interface ChecksRepository {
  readonly repoId: RepoId;
  /** The docs root (`config.space.root` wins when both are given). */
  readonly docsRoot: RelPath;
  /** Defines "pages": Markdown files under the docs root that the include/exclude filter keeps (`createFileFilter`). */
  readonly config: ChecksRepositoryConfig | null;
}

/** The part of `ResolvedConfig` the checks worker uses (a whole `ResolvedConfig` fits). */
export type ChecksRepositoryConfig = Pick<ResolvedConfig, 'repo' | 'space'>;

/**
 * The pages of a run. `pages`: exactly these (the label says what the user asked for; `all` also enables orphan
 * detection); `all`: every page of the docs root from the worker's file list (`setFiles`).
 */
export type CheckScopeResolved =
  | { readonly kind: 'pages'; readonly paths: readonly RelPath[]; readonly label: 'page' | 'all' | 'branch' }
  | { readonly kind: 'all' };

/**
 * "Ignore once" (FR-CHECK-08): a problem is skipped when its `id` matches, or when rule, page and quoted text match
 * and the context on at least one side is unchanged. Build keys with `ignoredKeyOf` (`workers/checksIgnore.ts`).
 * The quote is kept as hashes only (`quoteHash`), never as text: a key is stored in app data, and the quote of a
 * secret is the secret.
 */
export interface IgnoredKey {
  readonly id: string;
  readonly rule: string;
  readonly page: RelPath;
  /** `quoteHash('exact', quote.exact)`. */
  readonly exactHash: string;
  readonly prefixHash: string;
  readonly suffixHash: string;
}

export interface ChecksRunRequest {
  readonly runId: string;
  readonly scope: CheckScopeResolved;
  /** Open editor buffers (canonical text); they win over the disk for checked pages, link targets and orphan counts. */
  readonly buffers: readonly { readonly path: RelPath; readonly text: string }[];
  readonly ignored: readonly IgnoredKey[];
  /** Check links to other websites (the repository's opt-in); the host is asked only when this is `true`. */
  readonly external: boolean;
  /** Page titles (tree titles) for messages ("Deploy to production has no heading …"); else the path is shown. */
  readonly titles?: Readonly<Record<RelPath, string>>;
  /**
   * Check grammar when "Check grammar" is on (FR-CHECK-22; default `true`). The summary before a commit passes `false`:
   * it names what breaks (links, secrets, spelling), and grammar is slow.
   */
  readonly grammar?: boolean;
}

export interface ChecksTextRequest {
  readonly path: RelPath;
  readonly text: string;
  readonly ignored?: readonly IgnoredKey[];
  readonly titles?: Readonly<Record<RelPath, string>>;
  /**
   * The checks while typing (F31, D-57): only `LIVE_RULES` (spelling, the glossary, conflict markers, possible secrets), so
   * no grammar, no headings of linked pages and no link results. The result is what a full check of the text reports
   * for those rules.
   */
  readonly live?: boolean;
}

export interface ChecksRunResult {
  readonly runId: string;
  /** Pages that were checked (in scope order); pages that are missing or could not be read are not listed. */
  readonly checked: readonly RelPath[];
  /** Sorted by page, `from`, rule. */
  readonly problems: readonly Problem[];
  readonly durationMs: number;
  /** Page languages without an installed dictionary (catalogue tags where known, e.g. `de-DE`). */
  readonly languagesMissing: readonly string[];
  /** Pages skipped because checking them failed (logged in the worker), with the reason. */
  readonly failed: readonly { readonly path: RelPath; readonly message: string }[];
  /** Notes and errors of `.gitedit/checks.json` (empty when the file is missing, fine, or not text). */
  readonly configDiagnostics: readonly ConfigDiagnostic[];
  /**
   * Checks files that exist but are not text (not UTF-8 or UTF-16 with a byte order mark), so the run did not use
   * them: `.gitedit/checks.json` (its settings) and `.gitedit/dictionary.txt` (its words). Reported per file.
   */
  readonly unreadableFiles: readonly RelPath[];
  /**
   * Checks files larger than a megabyte (`MAX_CHECKS_FILE_BYTES` of `@gitedit/checks`), which the run did not use:
   * they are the repository's own files and are read before every check. Reported per file.
   */
  readonly tooLargeFiles: readonly RelPath[];
  /**
   * The opt-in external link check of this run: how many URLs went to the host and why that failed (`error`, e.g.
   * offline; the pages were still checked, without external results). `null` when the run did not ask for it.
   */
  readonly external: { readonly urls: number; readonly error: string | null } | null;
  /**
   * Grammar (FR-CHECK-22): why the grammar checker failed (`error`, e.g. it could not be loaded; the pages were still
   * checked, without grammar), `null` inside when it worked. `null` when the run did not check grammar.
   */
  readonly grammar: { readonly error: string | null } | null;
  /**
   * `commit.block` of `.gitedit/checks.json` (F32, D-55): the rule keys whose problems stop a commit of their page
   * (empty: the summary before a commit only warns).
   */
  readonly commitBlock: readonly string[];
}

/** Events the checks worker pushes to the renderer main thread. */
export interface ChecksWorkerEvents extends Record<string, unknown> {
  /** Run progress, at most every 100 ms (`phase: 'links'` while the host checks external links). */
  'checks-progress': { readonly runId: string; readonly done: number; readonly total: number; readonly phase?: 'pages' | 'links' };
}
