import { basename, GitEditError, type RelPath } from '@gitedit/platform';
import type { GitStatusLetter } from '@gitedit/git';
import type { OrderMode, ResolvedConfig, TreeLabelMode } from './config';
import { buildTreeImpl, diffTreesImpl } from './tree/build';
import { ROOT_NODE_ID as ROOT_ID } from './tree/constants';

/**
 * The page tree (FR-TREE-01..15, NFR-02). Built in the workspace worker; the UI receives immutable snapshots plus
 * patches (structural sharing: unchanged nodes keep their identity across versions).
 *
 * Rules (REQUIREMENTS §3, IMPLEMENTATION 3.8):
 * - Only files under the docs root that pass `.gitignore` + include/exclude globs appear (FR-REPO-05/08).
 * - A folder with a folder-page file (`pages.folderPageFiles`, matched case-insensitively, first match wins) is a
 *   **folderPage**; its README/index is never listed as a child. Without one it is a **plainFolder**.
 * - Folders that contain only non-Markdown files are **assetFolders** (hidden unless "Show assets", FR-TREE-11).
 * - Titles: front matter `title` → first H1 → file name (FR-TREE-03). On a cold cache, titles start as file names
 *   (`titleSource: 'pending'`) and patch in.
 * - Ordering per folder: `alphabetical` with one shared `Intl.Collator(undefined, { numeric: true, sensitivity:
 *   'base' })` over the displayed label (so the order differs between title and file-name mode; both are
 *   precomputed), folders and pages mixed; or `frontmatter` (`order` key) / `orderFile` (`.order`, Azure DevOps
 *   Wiki format: one name per line without `.md`, unlisted entries appended alphabetically). The docs-root page is
 *   always first.
 * - Git badges come from status; folders aggregate child status (FR-TREE-10). Asset changes count toward the
 *   owning page's changes but do not bubble while assets are hidden (design: PageTree §4).
 * - Warnings (FR-TREE-15) are attached to nodes.
 *
 * Node ids ({@link TreeNodeId}) are stable string keys derived from paths: files use their RelPath, folders use
 * their RelPath plus a trailing `/` (`docs/guides/`), the docs root is `'/'`. A leaf page converted to a folder page
 * therefore gets a new id (the tree state migrates collapsed flags).
 */

export type TreeNodeId = string;
export const ROOT_NODE_ID: TreeNodeId = ROOT_ID;

export type TreeNodeKind = 'page' | 'folderPage' | 'plainFolder' | 'assetFolder' | 'asset';

export type TreeWarningCode =
  /** `foo.md` next to `foo/README.md`. */
  | 'page-and-folder-page'
  /** README.md and index.md in the same folder. */
  | 'multiple-folder-page-files'
  | 'invalid-name'
  /** Two entries differ only in case (breaks on Windows/macOS). */
  | 'case-clash'
  | 'path-too-long'
  /** Name listed twice in `.order`, or `order` values collide. */
  | 'order-conflict';

export interface TreeWarning {
  readonly code: TreeWarningCode;
  readonly message: string;
  /** Other paths involved (e.g. the clashing twin). */
  readonly related?: readonly RelPath[];
  /** A structural edit that fixes it (e.g. merge or rename), shown as the fix action. */
  readonly fix?: { readonly label: string; readonly request: import('./edits').EditRequest };
}

export interface TreeNode {
  readonly id: TreeNodeId;
  readonly kind: TreeNodeKind;
  /** File or folder name on disk (`deploy.md`, `architecture`, `deploy.assets`). */
  readonly name: string;
  /** The node's own path: file path, or folder path without trailing slash. */
  readonly path: RelPath;
  /** The Markdown file shown when the node is opened: the page itself, or the folder's README/index. */
  readonly pagePath: RelPath | null;
  /** Display title (FR-TREE-03). Folders without a page and assets use their name. */
  readonly title: string;
  readonly titleSource: 'frontmatter' | 'h1' | 'filename' | 'pending';
  readonly parentId: TreeNodeId | null;
  /** Children in display order, precomputed for both label modes. Empty for leaves. */
  readonly children: { readonly title: readonly TreeNodeId[]; readonly filename: readonly TreeNodeId[] };
  /** Own git status (the file itself, or the folder page's README). */
  readonly status: GitStatusLetter | null;
  /** Some descendant (pages only, or pages + assets) has a status. */
  readonly descendantChanges: { readonly pages: boolean; readonly assets: boolean };
  /** Front matter `status: draft` (or configured) → subtle badge (FR-TREE-14). */
  readonly draft: boolean;
  /** Front matter `description` (folder index rows, quick open). */
  readonly description: string | null;
  readonly warnings: readonly TreeWarning[];
  /** Assets only. */
  readonly sizeBytes?: number;
  /** Asset folders (and assets inside them): the page they belong to (`deploy.assets` → `docs/guides/deploy.md`). */
  readonly ownerPage?: RelPath;
  /** Folders: the effective child order (`orderFile` only when the folder has an order file; FR-TREE-04). */
  readonly order?: OrderMode;
}

/** Agent instruction file kinds (FR-AI-03). */
export type AgentFileKind = 'agents' | 'claude' | 'gemini' | 'cursor-rules' | 'copilot';

/** An agent instruction file, shown in its own tree section even outside the docs root (FR-AI-03). */
export interface AgentFileEntry {
  readonly path: RelPath;
  readonly name: string;
  readonly kind: AgentFileKind;
  readonly status: GitStatusLetter | null;
  readonly insideDocsRoot: boolean;
}

/** Footer of the tree ("4 changes in 3 pages"): changed files under the docs root; assets count toward their page. */
export interface TreeChangeSummary {
  readonly changeCount: number;
  readonly pageCount: number;
}

export interface TreeSnapshot {
  /** Increments with every change. */
  readonly version: number;
  /** Docs root RelPath (`''` for the repo root). */
  readonly docsRoot: RelPath;
  readonly rootId: TreeNodeId;
  readonly nodes: ReadonlyMap<TreeNodeId, TreeNode>;
  /** Number of pages (page + folderPage nodes). */
  readonly pageCount: number;
  /** `false` while titles are still being extracted (cold cache). */
  readonly titlesComplete: boolean;
  /** Agent instruction files anywhere in the repo (FR-AI-03); `[]`/missing when there are none. */
  readonly agentFiles?: readonly AgentFileEntry[];
  /** Change summary for the footer card (deleted files included). */
  readonly changes?: TreeChangeSummary;
}

export interface TreePatch {
  readonly fromVersion: number;
  readonly toVersion: number;
  /** New or changed nodes (full objects). A changed child list changes the parent too. */
  readonly upserts: readonly TreeNode[];
  readonly removals: readonly TreeNodeId[];
  readonly titlesComplete?: boolean;
  readonly agentFiles?: readonly AgentFileEntry[];
  readonly changes?: TreeChangeSummary;
}

/** Applies a patch with structural sharing. Throws `STALE_PLAN` if versions do not line up (caller re-fetches). */
export function applyTreePatch(snapshot: TreeSnapshot, patch: TreePatch): TreeSnapshot {
  if (patch.fromVersion !== snapshot.version) {
    throw new GitEditError('STALE_PLAN', `Tree patch ${patch.fromVersion}->${patch.toVersion} does not apply to version ${snapshot.version}.`, {
      retryable: true,
    });
  }
  const nodes = new Map(snapshot.nodes);
  for (const id of patch.removals) nodes.delete(id);
  for (const n of patch.upserts) nodes.set(n.id, n);
  let pageCount = 0;
  for (const n of nodes.values()) if (n.kind === 'page' || n.kind === 'folderPage') pageCount++;
  return {
    version: patch.toVersion,
    docsRoot: snapshot.docsRoot,
    rootId: snapshot.rootId,
    nodes,
    pageCount,
    titlesComplete: patch.titlesComplete ?? snapshot.titlesComplete,
    agentFiles: patch.agentFiles ?? snapshot.agentFiles ?? [],
    ...((patch.changes ?? snapshot.changes) ? { changes: patch.changes ?? snapshot.changes } : {}),
  };
}

/** The shared label collator (IMPLEMENTATION 3.8: `localeCompare` with options was 30-50x slower). */
export { labelCollator } from './tree/constants';

/** Parses a `.order` file (Azure DevOps Wiki format): one entry per line, `#` comments and blanks ignored. */
export function parseOrderFile(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

// --- building (worker) -----------------------------------------------------------------------------------------

/** One file known to the workspace (from `ls-files -s` + status + untracked, filtered by ignore rules). */
export interface TreeInputFile {
  readonly path: RelPath;
  /** Blob oid for clean files; `null` for dirty/untracked (read from disk). */
  readonly oid: string | null;
  readonly size?: number;
  readonly status: GitStatusLetter | null;
  /** Missing from the working tree: no node, but counted in {@link TreeSnapshot.changes}. */
  readonly deleted?: boolean;
}

/** Page metadata extracted from Markdown (cached by blob OID). */
export interface PageMeta {
  readonly title: string | null;
  readonly titleSource: 'frontmatter' | 'h1' | null;
  readonly description: string | null;
  readonly order: number | null;
  readonly draft: boolean;
}

export interface BuildTreeOptions {
  /** The current snapshot: unchanged nodes keep their identity; an unchanged tree returns `previous` itself. */
  readonly previous?: TreeSnapshot;
  /** Version of the new snapshot (default `previous.version + 1`, or 1). */
  readonly version?: number;
  /** Length of the absolute worktree root (desktop), for `path-too-long` warnings (default 60). */
  readonly rootPathLength?: number;
  /** Agent instruction files to carry in the snapshot (FR-AI-03). */
  readonly agentFiles?: readonly AgentFileEntry[];
  /** File system case sensitivity (case clashes are reported either way). */
  readonly caseSensitive?: boolean | 'unknown';
}

/**
 * Pure tree builder. Target: 5,000 pages < 50 ms given cached metadata.
 *
 * - `files` may be the whole repository listing: only files under the docs root that pass include/exclude appear
 *   (non-Markdown files with an asset extension always count as assets); deleted files only count as changes.
 * - `meta` is keyed by page path; a page without an entry gets `titleSource: 'pending'` (`titlesComplete: false`) and
 *   the title it has in `options.previous`, or else its file name.
 * - `orderFiles` maps a folder path (or the order file's own path) to its parsed entries ({@link parseOrderFile}).
 */
export function buildTree(
  files: readonly TreeInputFile[],
  meta: ReadonlyMap<RelPath, PageMeta>,
  config: ResolvedConfig,
  orderFiles: ReadonlyMap<RelPath, readonly string[]>,
  options?: BuildTreeOptions,
): TreeSnapshot {
  return buildTreeImpl(files, meta, config, orderFiles, options);
}

/** Diff two snapshots into a patch (used to send updates from the worker). `applyTreePatch(prev, patch)` equals `next`. */
export function diffTrees(prev: TreeSnapshot, next: TreeSnapshot): TreePatch {
  return diffTreesImpl(prev, next);
}

// --- view helpers (pure, used by the UI) ------------------------------------------------------------------------

/** The design's row kinds (PageTree.md §5). */
export type TreeRowKind = 'home' | 'page' | 'folderpage' | 'folder' | 'assetfolder' | 'asset';

export interface TreeRow {
  readonly id: TreeNodeId;
  readonly kind: TreeRowKind;
  readonly depth: number;
  /** Displayed label (title or file name). */
  readonly label: string;
  /** Tooltip: the other value (title mode: full path; file-name mode: title) — FR-TREE-03. */
  readonly tooltip: string;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly status: GitStatusLetter | null;
  /** Aggregate change dot (folders without own status, with a changed *shown* descendant). */
  readonly changeDot: boolean;
  readonly selected: boolean;
  readonly isAsset: boolean;
  readonly node: TreeNode;
}

export interface FlattenOptions {
  readonly labels: TreeLabelMode;
  readonly showAssets: boolean;
  /** Collapsed flags by node id (`true` = collapsed). Missing = expanded. */
  readonly collapsed: Readonly<Record<TreeNodeId, boolean>>;
  /** Filter text (FR-TREE-12): substring of `title + ' ' + path`, case-insensitive. Parents of matches are force-expanded. */
  readonly filter?: string;
  readonly selectedId?: TreeNodeId | null;
}

/** `true` for draw.io diagram files (`.drawio`, `.drawio.svg`, `.drawio.png`; FR-DIO-01). Case-insensitive. */
export function isDiagramFileName(name: string): boolean {
  return /\.drawio(\.svg|\.png)?$/i.test(name);
}

/**
 * Whether the tree shows a node (FR-TREE-11, FR-DIO-01/03/06): pages and folders always; images and other assets
 * only with "Show assets". Diagram files are documents people open and edit, so they show next to the pages even
 * while assets are hidden; diagrams inside a (hidden) asset folder stay hidden with their folder.
 */
export function isShownInTree(n: TreeNode, showAssets: boolean): boolean {
  if (showAssets) return true;
  if (n.kind === 'assetFolder') return false;
  return n.kind !== 'asset' || isDiagramFileName(n.name);
}

/**
 * Flattens a snapshot into visible rows, exactly as the PageTree board's script does (PageTree.md §4 "Derived row
 * values"): the docs-root page is the first row (`home`, depth 0), followed by the root's children at depth 0;
 * asset nodes only when `showAssets` (diagram files always, {@link isShownInTree}); filtering keeps a node if it
 * matches or a shown descendant matches; while filtering every remaining parent is expanded.
 */
export function flattenTree(snapshot: TreeSnapshot, o: FlattenOptions): TreeRow[] {
  const q = (o.filter ?? '').trim().toLowerCase();
  const root = snapshot.nodes.get(snapshot.rootId);
  if (!root) return [];
  const isAsset = (n: TreeNode) => n.kind === 'asset' || n.kind === 'assetFolder';
  const shown = (n: TreeNode) => isShownInTree(n, o.showAssets);
  const keepCache = new Map<TreeNodeId, boolean>();
  const childIds = (n: TreeNode) => (o.labels === 'title' ? n.children.title : n.children.filename);
  const keep = (n: TreeNode): boolean => {
    if (!q) return true;
    const cached = keepCache.get(n.id);
    if (cached !== undefined) return cached;
    const own = `${n.title} ${displayPath(n)}`.toLowerCase().includes(q);
    const result =
      own ||
      childIds(n).some((id) => {
        const c = snapshot.nodes.get(id);
        return c !== undefined && shown(c) && keep(c);
      });
    keepCache.set(n.id, result);
    return result;
  };
  const visibleChildren = (n: TreeNode) =>
    childIds(n)
      .map((id) => snapshot.nodes.get(id))
      .filter((c): c is TreeNode => c !== undefined && shown(c) && keep(c));
  const hasShownChange = (n: TreeNode): boolean => visibleChildren(n).some((c) => (c.status !== null && shown(c)) || hasShownChange(c));

  const rows: TreeRow[] = [];
  const push = (n: TreeNode, depth: number, kind: TreeRowKind) => {
    const kids = kind === 'home' ? [] : visibleChildren(n);
    const hasChildren = kids.length > 0;
    const expanded = hasChildren && (q ? true : !o.collapsed[n.id]);
    const label = o.labels === 'title' ? n.title : kind === 'home' ? basename(n.pagePath ?? n.name) : n.name;
    const tooltip = o.labels === 'title' ? displayPath(n) : n.title;
    rows.push({
      id: n.id,
      kind,
      depth,
      label,
      tooltip,
      hasChildren,
      expanded,
      status: n.status,
      changeDot: n.status === null && hasChildren && hasShownChange(n),
      selected: o.selectedId === n.id,
      isAsset: isAsset(n),
      node: n,
    });
    if (expanded) for (const c of kids) push(c, depth + 1, rowKind(c));
  };
  if (root.pagePath && (!q || `${root.title} ${root.pagePath}`.toLowerCase().includes(q))) push(root, 0, 'home');
  for (const c of visibleChildren(root)) push(c, 0, rowKind(c));
  return rows;
}

function rowKind(n: TreeNode): TreeRowKind {
  switch (n.kind) {
    case 'page':
      return 'page';
    case 'folderPage':
      return 'folderpage';
    case 'plainFolder':
      return 'folder';
    case 'assetFolder':
      return 'assetfolder';
    case 'asset':
      return 'asset';
  }
}

/** Path shown in tooltips and used by the filter: page file for pages, `folder/` for plain folders. */
function displayPath(n: TreeNode): string {
  if (n.pagePath) return n.pagePath;
  return n.kind === 'plainFolder' || n.kind === 'assetFolder' ? `${n.path}/` : n.path;
}
