import type { RelPath } from '@gitedit/platform';
import type { ImageData } from '../messages';
import type { AiCaller } from '../policy';

/**
 * What the tools need from the app (FR-AI-17 to FR-AI-26, FR-AI-41). The app implements it over its services (pages,
 * workspace, search, checks, git, compare, diagrams) for the mock and the real shell alike; `runTool` (`run.ts`) does
 * the checks, the quoted-text edits, paging and the wording of results, so the behaviour is the same in every shell
 * and testable without one.
 *
 * Paths are repository-relative. The host does the file access, applies ignore rules and resolves symbolic links;
 * `runTool` has already applied the scope policy (`policy.ts`) before any call.
 */
export interface AiToolHost {
  workspace(): Promise<WorkspaceInfo>;
  appState(): Promise<AppStateInfo>;
  listPages(o: { readonly folder: RelPath | null }): Promise<readonly PageEntry[]>;
  listAssets(o: { readonly folder: RelPath | null }): Promise<readonly AssetEntry[]>;
  search(
    query: string,
    o: { readonly folder: RelPath | null; readonly tags: readonly string[]; readonly statuses: readonly string[]; readonly limit: number },
  ): Promise<SearchResultInfo>;
  /**
   * The page's current text (the open editor's, which is the file plus at most the last moment's change, D-36), or at
   * `revision`. `NOT_FOUND`.
   */
  readPage(path: RelPath, o: { readonly revision: string | null }): Promise<{ readonly text: string; readonly title: string }>;
  pageInfo(path: RelPath): Promise<PageInfo>;
  problems(o: { readonly path: RelPath | null }): Promise<ProblemsInfo>;
  validatePage(path: RelPath): Promise<readonly ProblemInfo[]>;
  changes(): Promise<ChangesInfo>;
  pageHistory(path: RelPath, limit: number): Promise<readonly HistoryEntry[]>;
  /** A unified diff of `path` between two versions (`working` = the current text), or the files that differ. */
  diff(o: { readonly path: RelPath | null; readonly from: string; readonly to: string }): Promise<DiffInfo>;
  conventions(): Promise<ConventionsInfo>;
  readAsset(path: RelPath, o: { readonly render: boolean }): Promise<AssetContent>;
  /** Whole repository (FR-AI-20): files that are not ignored by git. */
  listFiles(o: { readonly folder: RelPath }): Promise<readonly { readonly path: RelPath; readonly size: number }[]>;
  readFile(path: RelPath): Promise<{ readonly text: string } | { readonly binary: true; readonly size: number }>;
  searchFiles(
    query: string,
    o: { readonly folder: RelPath | null; readonly limit: number },
  ): Promise<readonly { readonly path: RelPath; readonly line: number; readonly text: string }[]>;
  openDiagram(): Promise<OpenDiagramInfo | null>;
  drawioReference(topic: 'xml' | 'style' | 'mermaid' | 'csv'): Promise<string>;
  searchShapes(query: string, limit: number): Promise<readonly ShapeInfo[]>;

  // --- writes (each one is attributed to `caller`: change marks, activity log) ------------------------------------------
  /**
   * Applies text edits (offsets into the text `readPage` returned, which still equals `expectText`) as one undoable AI
   * edit, written to the file like the user's edits and marked with the caller's name until the user commits (FR-AI-22,
   * FR-AI-27, D-36). `CONFLICT` when the text changed meanwhile; `READ_ONLY`; `MERGE_CONFLICT` when the page has merge
   * conflicts (FR-AI-16).
   */
  editPage(
    path: RelPath,
    edits: readonly { readonly from: number; readonly to: number; readonly insert: string }[],
    o: { readonly expectText: string; readonly caller: AiCaller },
  ): Promise<void>;
  /** A new page, written at once and marked as the caller's (FR-AI-23, D-36). `ALREADY_EXISTS`. */
  createPage(path: RelPath, content: string, o: { readonly caller: AiCaller }): Promise<void>;
  /** Page templates' content by name (for create_page). */
  pageTemplate(name: string): Promise<string | null>;
  movePage(path: RelPath, to: RelPath, o: { readonly caller: AiCaller }): Promise<{ readonly linksRewritten: number; readonly files: number }>;
  /**
   * Deletes a page with its own assets; `brokenLinks`: the files whose links now point to what was deleted. The page of a
   * folder (FR-TREE-07) is not deleted while the folder holds other files, which the delete would take too: `refused`
   * has the folder and those files, and `runTool` names only those AI may read (FR-AI-11).
   */
  deletePage(path: RelPath, o: { readonly caller: AiCaller }): Promise<DeletePageOutcome>;
  /**
   * `allow` (on applyFix, addAsset, createDiagram) throws when the caller may not write the file the host is about to
   * write (FR-AI-10): the host calls it with that path (for an asset or a diagram next to a page, the one the asset
   * settings chose) before writing anything, and writes nothing when it throws.
   */
  applyFix(
    problemId: string,
    fixIndex: number,
    o: { readonly caller: AiCaller; readonly allow?: (path: RelPath) => void },
  ): Promise<{ readonly path: RelPath }>;
  addAsset(
    page: RelPath,
    file: { readonly name: string; readonly bytes: Uint8Array },
    o: { readonly caller: AiCaller; readonly allow?: (path: RelPath) => void },
  ): Promise<{ readonly path: RelPath; readonly markdown: string; readonly oversize: boolean }>;
  replaceAsset(path: RelPath, bytes: Uint8Array, o: { readonly caller: AiCaller }): Promise<void>;
  moveAsset(path: RelPath, to: RelPath, o: { readonly caller: AiCaller }): Promise<{ readonly linksRewritten: number }>;
  deleteAsset(path: RelPath, o: { readonly caller: AiCaller }): Promise<void>;
  /** Uses of an asset by pages (delete_asset needs `force` while any are left). */
  assetUsers(path: RelPath): Promise<readonly RelPath[]>;
  /**
   * Changes a diagram (FR-AI-26, FR-AI-41): live in the open editor when it shows `path` (which writes it, D-36), else
   * written as the diagram editor writes it (FR-DIO-02). `PARSE_ERROR` with what is wrong when the XML cannot be used.
   */
  editDiagram(path: RelPath, change: DiagramChange, o: { readonly expectVersion: string | null; readonly caller: AiCaller }): Promise<DiagramEditOutcome>;
  createDiagram(
    target: { readonly page: RelPath; readonly name: string | null } | { readonly path: RelPath },
    source: DiagramSource,
    o: { readonly caller: AiCaller; readonly layout?: DiagramLayout; readonly allow?: (path: RelPath) => void },
  ): Promise<{ readonly path: RelPath; readonly markdown: string; readonly repaired?: readonly string[]; readonly notes?: readonly string[] }>;
}

/**
 * What `deletePage` did: deleted the page, or refused a folder's page because of the other files in the folder: `files`
 * those the file listing shows, `hidden` how many more are on disk that it leaves out (git ignores them), which the
 * delete would take as well and AI never sees (FR-AI-11).
 */
export type DeletePageOutcome =
  | { readonly brokenLinks: readonly RelPath[] }
  | { readonly refused: { readonly folder: RelPath; readonly files: readonly RelPath[]; readonly hidden: number } };

export interface WorkspaceInfo {
  readonly name: string;
  readonly absPath: string | null;
  readonly branch: string | null;
  readonly docsRoots: readonly { readonly name: string; readonly root: RelPath; readonly absPath: string | null; readonly active: boolean }[];
  /** A merge is in progress: pages with conflicts cannot be changed (FR-AI-16). */
  readonly merging: boolean;
}

export interface AppStateInfo {
  readonly screen: string;
  readonly mode: 'read' | 'edit' | 'source' | null;
  readonly page: RelPath | null;
  readonly diagram: { readonly path: RelPath; readonly page: string | null } | null;
  readonly compare: { readonly base: string; readonly compare: string; readonly path: RelPath | null } | null;
  readonly history: { readonly path: RelPath; readonly revision: string | null } | null;
  readonly selection: SelectionInfo | null;
  readonly selectedShapes: readonly { readonly id: string; readonly label: string }[];
  readonly selectedTreePages: readonly RelPath[];
}

export type SelectionInfo =
  | {
      readonly kind: 'text';
      readonly path: RelPath;
      readonly text: string;
      readonly startLine: number;
      readonly endLine: number;
      /** The text of the block around the selection. */
      readonly block: string;
      /** Read mode: the selection as the user sees it (rendered), when it is not the Markdown of `text` itself. */
      readonly shown?: string;
    }
  | { readonly kind: 'cursor'; readonly path: RelPath; readonly line: number; readonly column: number; readonly block: string };

export interface PageEntry {
  readonly path: RelPath;
  readonly title: string;
  readonly description: string | null;
  readonly status: string | null;
  readonly kind: 'page' | 'folderPage';
}

export interface AssetEntry {
  readonly path: RelPath;
  readonly type: 'image' | 'diagram' | 'pdf' | 'other';
  readonly size: number;
  readonly usedBy: readonly RelPath[];
}

export interface SearchResultInfo {
  readonly total: number;
  readonly hits: readonly { readonly path: RelPath; readonly title: string; readonly heading: string | null; readonly snippet: string }[];
  readonly indexing: boolean;
}

export interface PageInfo {
  readonly title: string;
  readonly headings: readonly { readonly level: number; readonly text: string; readonly anchor: string; readonly line: number }[];
  readonly links: readonly { readonly href: string; readonly target: string; readonly kind: string; readonly broken: boolean; readonly line: number }[];
  readonly backlinks: readonly RelPath[];
}

export interface ProblemInfo {
  readonly id: string;
  readonly path: RelPath;
  readonly line: number;
  readonly column: number;
  readonly severity: string;
  readonly rule: string;
  readonly message: string;
  readonly quote: string;
  readonly fixes: readonly string[];
  readonly outdated: boolean;
}

export interface ProblemsInfo {
  /** `null`: Checks never ran in this session. */
  readonly lastRun: { readonly finishedAt: string | null; readonly scope: string } | null;
  readonly stale: boolean;
  readonly problems: readonly ProblemInfo[];
}

/** What is not committed yet (every edit is in the working tree, D-36). */
export interface ChangesInfo {
  readonly files: readonly {
    readonly path: RelPath;
    readonly oldPath: RelPath | null;
    readonly status: string;
    readonly staged: boolean;
    readonly added: number | null;
    readonly removed: number | null;
  }[];
}

export interface HistoryEntry {
  readonly sha: string;
  readonly date: string;
  readonly author: string;
  readonly subject: string;
  readonly path: RelPath;
}

export type DiffInfo =
  | { readonly kind: 'page'; readonly text: string }
  | { readonly kind: 'files'; readonly files: readonly { readonly path: RelPath; readonly status: string }[] };

export interface ConventionsInfo {
  readonly agentFiles: readonly { readonly path: RelPath; readonly text: string }[];
  readonly style: Readonly<Record<string, string>>;
  readonly templates: readonly { readonly name: string; readonly path: RelPath }[];
  readonly frontMatterSchema: string | null;
  readonly terminology: readonly { readonly use: string; readonly avoid: readonly string[] }[];
  readonly commitTemplate: string | null;
}

export type AssetContent =
  | { readonly kind: 'image'; readonly image: ImageData; readonly width: number | null; readonly height: number | null; readonly size: number }
  | { readonly kind: 'diagram'; readonly xml: string; readonly version: string; readonly pages: readonly string[]; readonly image: ImageData | null }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'unsupported'; readonly size: number; readonly type: string };

export interface OpenDiagramInfo {
  readonly path: RelPath;
  readonly version: string;
  readonly pages: readonly { readonly id: string; readonly name: string; readonly xml: string }[];
  readonly currentPage: string | null;
  readonly selection: readonly { readonly id: string; readonly label: string }[];
}

export interface ShapeInfo {
  readonly name: string;
  readonly library: string;
  /** The exact style of a one-cell shape (`''` for templates of several cells, see `xml`). */
  readonly style: string;
  readonly width: number;
  readonly height: number;
  /** A template of several cells (`<mxGraphModel>` XML) to copy into a diagram. */
  readonly xml?: string;
}

/** What a diagram change is made of (exactly one source). */
export type DiagramSource = { readonly xml: string } | { readonly mermaid: string } | { readonly csv: string };

/**
 * The layout arguments of the diagram tools and their values (drawio-mcp's `postLayout`, `routing`, `direction`): the
 * tool schemas, the input check and the recovery of arguments a model wrote into its XML all read this one table.
 */
export const DIAGRAM_LAYOUT_VALUES = {
  postLayout: ['elk'],
  routing: ['libavoid'],
  direction: ['vertical', 'horizontal'],
} as const;

/** A layout pass by the bundled draw.io before the XML is used (see {@link DIAGRAM_LAYOUT_VALUES}). */
export type DiagramLayout = { readonly [K in keyof typeof DIAGRAM_LAYOUT_VALUES]?: (typeof DIAGRAM_LAYOUT_VALUES)[K][number] };

export type DiagramChange = (
  | ({ readonly page: string | null } & DiagramSource)
  | {
      readonly page: string | null;
      readonly operations: readonly { readonly op: 'add' | 'update' | 'delete'; readonly id: string; readonly cell?: string }[];
    }
) & { readonly layout?: DiagramLayout };

export interface DiagramEditOutcome {
  /** `live`: changed in the open diagram editor (one undo step; the editor writes it like the user's edits); `file`: the file was written. */
  readonly applied: 'live' | 'file';
  readonly version: string;
  /** Shapes and connectors added or changed (selected in the editor after a live edit). */
  readonly changed: number;
  readonly removed: number;
  /** Mistakes the XML repair step fixed. */
  readonly repaired: readonly string[];
  /** How the input was used where it differs from what the agent asked (Mermaid passed as XML, a layout not used, D-43). */
  readonly notes?: readonly string[];
}
