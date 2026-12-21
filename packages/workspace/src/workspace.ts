import type { AppDataStore, Disposable, EventSource, FileStat, FileSystem, Observable, RelPath, RepoId, Watcher } from '@gitedit/platform';
import type { FileEncoding } from '@gitedit/text';
import type { CommitInfo, Repo } from '@gitedit/git';
import type { ResolvedConfig, UserRepoOverrides } from './config';
import type { AppliedEdit, EditApplier, EditRequest, WorkspaceEdit } from './edits';
import type { LinkIndex } from './links';
import type { TreeNodeId, TreePatch, TreeSnapshot } from './tree';
import type { DraftService } from './drafts';
import type { EchoRegistry, OpenFileReaction, WorkspaceChange } from './watch';
import type { PageReader } from './pageReader';
import { openWorkspaceImpl } from './core/workspaceImpl';
import { listDocsRootCandidatesImpl, previewDocsRootImpl } from './tree/docsRoot';

/**
 * The workspace core service (D-18). It runs in the **workspace worker** and depends only on ports; the app talks
 * to it through `@gitedit/rpc`. It owns: config, tree, link index, WorkspaceEdit planning/applying/undo, page file
 * I/O through the codec (echo-suppressed saves), drafts, folder indexes, quick-open data and the watch pipeline.
 *
 * Performance targets: tree for 5,000 pages < 2 s after the repo is local (NFR-02; desktop cold build ~365 ms from
 * the object database), quick-open data ready with the tree, planning a move < 1 s (S-6).
 */

/** The subset of `Repo` the workspace needs (web and desktop engines both provide it). */
export type GitPort = Pick<Repo, 'status' | 'snapshot' | 'onDidChange' | 'indexEntries' | 'readBlob' | 'readBlobs' | 'recordMoves' | 'move' | 'log' | 'caps'>;

export interface WorkspacePorts {
  readonly repoId: RepoId;
  readonly fs: FileSystem;
  readonly git: GitPort;
  readonly watcher: Watcher;
  /** App data (tree state, recent pages, metadata cache index). */
  readonly appData: AppDataStore;
}

export interface OpenWorkspaceOptions {
  readonly overrides: UserRepoOverrides;
  readonly signal?: AbortSignal;
  /** Length of the absolute worktree root (desktop), for `path-too-long` warnings. */
  readonly rootPathLength?: number;
  /**
   * The `WorkspaceEdit` applier (owned by the edits module). When omitted, an exported `createEditApplier(deps)` of
   * `./edits` is used if it exists; otherwise `apply`/`undo` reject `NOT_IMPLEMENTED`.
   */
  readonly createApplier?: (deps: EditApplierDeps) => EditApplier;
  /** Link index to use (default: `createLinkIndex()`, created lazily). */
  readonly linkIndex?: LinkIndex;
  /** Reads whole pages for the link index and page edits (default: {@link localPageReader}, no time limit; R3-15, #186). */
  readonly pageReader?: PageReader;
  /** Start the watch pipeline (default `true`). */
  readonly watch?: boolean | { readonly debounceMs?: number; readonly maxWaitMs?: number; readonly stormThreshold?: number };
  /** Background failures after open (refreshes, cache writes). Default: `console.error`. */
  readonly onError?: (err: unknown) => void;
}

/** What an applier gets from the workspace (all I/O through the same ports, echoes registered for the watcher). */
export interface EditApplierDeps {
  readonly repoId: RepoId;
  readonly fs: FileSystem;
  readonly git: GitPort;
  readonly appData: AppDataStore;
  readonly echoes: EchoRegistry;
  readonly links: LinkIndex;
  tree(): TreeSnapshot;
  config(): ResolvedConfig;
  /** Reads the pages an edit wrote for the link index (default: {@link localPageReader}; R3-15, #186). */
  readonly pages?: PageReader;
}

/** A page file read through the codec. */
export interface OpenedFile {
  readonly path: RelPath;
  readonly text: string;
  readonly encoding: FileEncoding;
  /** git blob oid of the bytes on disk (the draft base and the `expect` hash for saves). */
  readonly oid: string;
  readonly stat: FileStat;
  /** Set when the file cannot be edited (encoding unsupported, outside docs root, read-only FS). */
  readonly readOnlyReason?: string;
}

export interface SaveResult {
  readonly oid: string;
  readonly stat: FileStat;
  /** `true` if nothing was written because the bytes were identical (no-op save writes nothing). */
  readonly unchanged: boolean;
}

export interface FolderIndexData {
  readonly folder: { readonly name: string; readonly path: RelPath; readonly readmePath: RelPath };
  readonly sort: 'alphabetical' | 'frontmatter' | 'orderFile';
  /**
   * The folder's children in tree order: pages and folder pages (`kind: 'page'`, `path` = the page file), and folders
   * without README.md (`kind: 'folder'`, `path` = the folder, which has a folder index of its own; `fileName` ends in
   * `/`; no description, status or last change).
   */
  readonly pages: readonly {
    readonly kind: 'page' | 'folder';
    readonly id: TreeNodeId;
    readonly title: string;
    readonly description: string | null;
    readonly fileName: string;
    readonly path: RelPath;
    readonly status: import('@gitedit/git').GitStatusLetter | null;
    readonly lastChange:
      | { readonly kind: 'working-tree'; readonly editedAt: number }
      | { readonly kind: 'commit'; readonly date: string; readonly commit: Pick<CommitInfo, 'oid' | 'subject'> }
      | null;
    /** Folders: the pages at or below it. */
    readonly pageCount?: number;
  }[];
  readonly hiddenAssetFolders: readonly string[];
}

export interface QuickOpenItem {
  readonly kind: 'page' | 'heading';
  readonly title: string;
  /** Page path (repo-relative). */
  readonly path: RelPath;
  /** Headings only. */
  readonly anchor?: string;
  readonly level?: number;
  readonly pageTitle?: string;
}

export interface DocsRootCandidate {
  readonly id: string;
  /** `''` for the repo root. */
  readonly path: RelPath;
  /** `/ (repo root)` or `docs/`. */
  readonly label: string;
  readonly markdownFileCount: number;
  readonly suggested: boolean;
}

export interface DocsRootPreviewNode {
  readonly kind: 'page' | 'folderPage' | 'folder';
  readonly title: string;
  /** `README.md`, `README.md + 3`, `2 pages`. */
  readonly meta: string;
  readonly depth: number;
}

export interface DocsRootPreview {
  readonly root: RelPath;
  readonly pageCount: number;
  /** `null` when not (yet) available → dashed placeholder. */
  readonly nodes: readonly DocsRootPreviewNode[] | null;
}

export interface Workspace {
  readonly repoId: RepoId;
  readonly config: Observable<ResolvedConfig>;
  readonly tree: Observable<TreeSnapshot>;
  readonly changes: EventSource<readonly WorkspaceChange[]>;
  readonly links: LinkIndex;
  readonly drafts: DraftService;

  readFile(path: RelPath, o?: { signal?: AbortSignal }): Promise<OpenedFile>;
  /**
   * Saves canonical text through the codec with `encoding` (mapped by the caller through its edits). Atomic write
   * with `ifMtime`; fails `CONFLICT` if the disk content no longer has `expectOid`. The file is read and hashed for
   * that check unless, on a volume known to be local (`FsCaps.localVolume`), it still holds this workspace's last write
   * of it by its size, modification time and inode (sub-second times only; forgotten on changes from outside, applied
   * changes and failed writes: D-36). Registers the echo and refreshes the path's tree entry when its status letter or
   * title can change.
   */
  saveFile(path: RelPath, text: string, o: { encoding: FileEncoding; expectOid: string | null; signal?: AbortSignal }): Promise<SaveResult>;
  /**
   * Saves binary content (draw.io diagrams, FR-DIO-02) with the same rules as {@link saveFile}: atomic write with
   * `ifMtime`, `CONFLICT` if the disk no longer has `expectOid`, identical bytes write nothing, echo registered. The
   * path's tree entry is refreshed when its status letter can change (the first write of a committed diagram), not on
   * the writes after it while the file stays changed (D-36).
   */
  saveBytes(path: RelPath, bytes: Uint8Array, o: { expectOid: string | null; signal?: AbortSignal }): Promise<SaveResult>;

  plan(request: EditRequest): Promise<WorkspaceEdit>;
  apply(edit: WorkspaceEdit): Promise<AppliedEdit>;
  undo(appliedId: string): Promise<AppliedEdit>;

  folderIndex(folder: RelPath): Promise<FolderIndexData>;
  quickOpenItems(): Promise<readonly QuickOpenItem[]>;

  /** Re-reads config and rebuilds (after the docs root or `.gitedit/config.yml` changed). */
  reload(overrides?: UserRepoOverrides): Promise<void>;
  dispose(): void;

  /** Patches between consecutive {@link tree} snapshots, for sending over RPC (`applyTreePatch` on the other side). */
  readonly treePatches: EventSource<TreePatch>;
  /** Open files changed on disk (FR-REPO-09): another blob → `changed`, gone → `deleted`. */
  readonly openFileReactions: EventSource<OpenFileReaction>;
  /** The echo registry used by saves and the applier (exposed for other writers in the worker). */
  readonly echoes: EchoRegistry;
  /** Registers an open document; `state()` returns the blob it was loaded from or last wrote (`null`: no file). */
  trackOpenFile(path: RelPath, state: () => { readonly oid: string | null }): Disposable;
  /** Full rescan (listing, status, metadata) now. */
  refresh(): Promise<void>;
  /** Resolves when background work (titles, refreshes) has settled. For tests and "wait until ready" UIs. */
  idle(): Promise<void>;
}

/**
 * Opens the workspace (IMPLEMENTATION 4 "Open a repository"): reads `.gitedit/config.yml` (defaults when missing),
 * lists files through the git port, builds the tree from cached metadata and resolves as soon as the first snapshot
 * exists (on a cold cache titles patch in afterwards), then starts the watch pipeline.
 */
export function openWorkspace(ports: WorkspacePorts, options: OpenWorkspaceOptions): Promise<Workspace> {
  return openWorkspaceImpl(ports, options);
}

/**
 * Docs-root candidates for Setup (FR-REPO-05): the repo root plus top-level folders that contain Markdown files,
 * honouring `.gitignore` and default excludes (FR-REPO-08), with counts. Exactly one is `suggested` (a top-level
 * `docs/` if present, else the folder with most Markdown files, else the root). Order: repo root first, then
 * code-unit order (`.github/` before `apps/`).
 */
export function listDocsRootCandidates(ports: Pick<WorkspacePorts, 'fs' | 'git'>): Promise<DocsRootCandidate[]> {
  return listDocsRootCandidatesImpl(ports);
}

/** Read-only top-level preview of a docs root (Setup preview card). Changes no files. */
export function previewDocsRoot(ports: Pick<WorkspacePorts, 'fs' | 'git'>, root: RelPath, o?: { maxNodes?: number }): Promise<DocsRootPreview> {
  return previewDocsRootImpl(ports, root, o);
}
