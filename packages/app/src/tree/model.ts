import { basename } from '@gitedit/platform';
import type { EditRequest, TreeLabelMode, TreeNode, TreeNodeId, TreeRowKind, TreeSnapshot } from '@gitedit/workspace';
import type { PressHint } from '@gitedit/ui';

/**
 * Pure view model of the page tree (design-specs/PageTree.md §4 "Derived row values", FR-TREE-01..04, 10..12).
 *
 * It mirrors `flattenTree` from `@gitedit/workspace` exactly (same visibility, filter, order and change-dot rules), but
 * exposes the structure node by node so the tree widget (`@headless-tree/core`) can build, navigate and drop on it:
 * - {@link TREE_ROOT_ID} is the invisible root item. Its children are the docs-root page (`home`, id `'/'`, always
 *   first) followed by the docs root's visible children, all at level 0.
 * - The home row never has children in the tree (the docs root's children are its siblings).
 * - Asset folders and assets are shown only with `showAssets` (FR-TREE-11); diagram files outside asset folders
 *   always ({@link isDiagramNode}, FR-DIO-01/03). A filter keeps a node when its
 *   `title + ' ' + path` contains the text or a shown descendant is kept, and force-expands every remaining parent
 *   (FR-TREE-12).
 *
 * Everything is memoized per model instance; create a new model whenever one of the inputs changes.
 */

/** Id of the invisible root item of the tree widget. Never a valid path. */
export const TREE_ROOT_ID = '\u0000root';

export interface TreeModelOptions {
  readonly labels: TreeLabelMode;
  readonly showAssets: boolean;
  /** Collapsed flags by node id (`true` = collapsed, missing = expanded). FR-TREE-13. */
  readonly collapsed: Readonly<Record<TreeNodeId, boolean>>;
  /** Filter text (FR-TREE-12). */
  readonly filter: string;
}

export interface ModelRow {
  readonly id: TreeNodeId;
  readonly depth: number;
  readonly kind: TreeRowKind;
  readonly label: string;
  readonly tooltip: string;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly changeDot: boolean;
}

const isAssetNode = (n: TreeNode) => n.kind === 'asset' || n.kind === 'assetFolder';

/**
 * A draw.io diagram file in the tree (`.drawio`, `.drawio.svg`, `.drawio.png`; FR-DIO-01/06). Diagrams show next to
 * the pages even while assets are hidden (`isShownInTree` in `@gitedit/workspace`), open in the diagram viewer and
 * get the "shapes" icon.
 */
export function isDiagramNode(n: TreeNode | undefined): boolean {
  return n !== undefined && n.kind === 'asset' && /\.drawio(\.svg|\.png)?$/i.test(n.name);
}

export class TreeModel {
  readonly snapshot: TreeSnapshot;
  readonly options: TreeModelOptions;
  /** Trimmed, lower-cased filter text. */
  readonly query: string;
  readonly filtering: boolean;
  /** Node id of the docs-root page row (`'/'`), or `null` when the docs root has no README/index. */
  readonly homeId: TreeNodeId | null;

  readonly #keep = new Map<TreeNodeId, boolean>();
  readonly #visible = new Map<TreeNodeId, readonly TreeNodeId[]>();
  readonly #shownChange = new Map<TreeNodeId, boolean>();
  #expanded: readonly TreeNodeId[] | null = null;
  #expandedSet: ReadonlySet<TreeNodeId> | null = null;

  constructor(snapshot: TreeSnapshot, options: TreeModelOptions) {
    this.snapshot = snapshot;
    this.options = options;
    this.query = options.filter.trim().toLowerCase();
    this.filtering = this.query !== '';
    const root = snapshot.nodes.get(snapshot.rootId);
    this.homeId = root?.pagePath && (!this.filtering || `${root.title} ${root.pagePath}`.toLowerCase().includes(this.query)) ? root.id : null;
  }

  node(id: TreeNodeId): TreeNode | undefined {
    return this.snapshot.nodes.get(id === TREE_ROOT_ID ? this.snapshot.rootId : id);
  }

  /** The node shown in the row (the root node for the home row). */
  isHome(id: TreeNodeId): boolean {
    return id === this.snapshot.rootId;
  }

  /** Same rule as `isShownInTree` (workspace): assets only with `showAssets`, diagram files always. */
  shown(n: TreeNode): boolean {
    return this.options.showAssets || !isAssetNode(n) || isDiagramNode(n);
  }

  #childIds(n: TreeNode): readonly TreeNodeId[] {
    return this.options.labels === 'title' ? n.children.title : n.children.filename;
  }

  #keepNode(n: TreeNode): boolean {
    if (!this.filtering) return true;
    const cached = this.#keep.get(n.id);
    if (cached !== undefined) return cached;
    this.#keep.set(n.id, false); // cycle guard
    const own = `${n.title} ${displayPath(n)}`.toLowerCase().includes(this.query);
    const result =
      own ||
      this.#childIds(n).some((id) => {
        const c = this.snapshot.nodes.get(id);
        return c !== undefined && this.shown(c) && this.#keepNode(c);
      });
    this.#keep.set(n.id, result);
    return result;
  }

  /** Visible children of a node (shown and kept), in display order. */
  visibleChildren(n: TreeNode): readonly TreeNodeId[] {
    const cached = this.#visible.get(n.id);
    if (cached) return cached;
    const ids = this.#childIds(n).filter((id) => {
      const c = this.snapshot.nodes.get(id);
      return c !== undefined && this.shown(c) && this.#keepNode(c);
    });
    this.#visible.set(n.id, ids);
    return ids;
  }

  /** Children of a tree item: the root item lists the home row first; the home row is a leaf. */
  childrenOf(id: TreeNodeId): readonly TreeNodeId[] {
    if (id === TREE_ROOT_ID) {
      const root = this.snapshot.nodes.get(this.snapshot.rootId);
      if (!root) return [];
      const kids = this.visibleChildren(root);
      return this.homeId ? [this.homeId, ...kids] : kids;
    }
    if (this.isHome(id)) return [];
    const n = this.snapshot.nodes.get(id);
    return n ? this.visibleChildren(n) : [];
  }

  isFolder(id: TreeNodeId): boolean {
    return id === TREE_ROOT_ID || this.childrenOf(id).length > 0;
  }

  /** Ids of every expanded item (all parents while filtering). Identity-stable for this model. */
  get expandedIds(): readonly TreeNodeId[] {
    if (this.#expanded) return this.#expanded;
    const out: TreeNodeId[] = [];
    for (const n of this.snapshot.nodes.values()) {
      if (n.id === this.snapshot.rootId) continue;
      if (this.visibleChildren(n).length === 0) continue;
      if (this.filtering || !this.options.collapsed[n.id]) out.push(n.id);
    }
    this.#expanded = out;
    return out;
  }

  isExpanded(id: TreeNodeId): boolean {
    this.#expandedSet ??= new Set(this.expandedIds);
    return this.#expandedSet.has(id);
  }

  rowKind(id: TreeNodeId): TreeRowKind {
    if (this.isHome(id)) return 'home';
    const n = this.node(id);
    switch (n?.kind) {
      case 'folderPage':
        return 'folderpage';
      case 'plainFolder':
        return 'folder';
      case 'assetFolder':
        return 'assetfolder';
      case 'asset':
        return 'asset';
      default:
        return 'page';
    }
  }

  /** Displayed label: title, or file name (home: `README.md`) — FR-TREE-03. */
  label(id: TreeNodeId): string {
    const n = this.node(id);
    if (!n) return '';
    if (this.options.labels === 'title') return n.title;
    return this.isHome(id) ? basename(n.pagePath ?? n.name) : n.name;
  }

  /** Tooltip: always the other value (title mode: the path; file-name mode: the title) — FR-TREE-03. */
  tooltip(id: TreeNodeId): string {
    const n = this.node(id);
    if (!n) return '';
    return this.options.labels === 'title' ? displayPath(n) : n.title;
  }

  #hasShownChange(n: TreeNode): boolean {
    const cached = this.#shownChange.get(n.id);
    if (cached !== undefined) return cached;
    this.#shownChange.set(n.id, false);
    const result = this.visibleChildren(n).some((cid) => {
      const c = this.snapshot.nodes.get(cid);
      return c !== undefined && ((c.status !== null && this.shown(c)) || this.#hasShownChange(c));
    });
    this.#shownChange.set(n.id, result);
    return result;
  }

  /** Aggregate "contains changes" dot (FR-TREE-10): no own status, visible children, a shown descendant changed. */
  changeDot(id: TreeNodeId): boolean {
    if (this.isHome(id)) return false;
    const n = this.node(id);
    if (!n || n.status !== null || this.visibleChildren(n).length === 0) return false;
    return this.#hasShownChange(n);
  }

  /** Visible rows (depth-first over expanded items); the tree widget computes the same list. */
  rows(): ModelRow[] {
    const out: ModelRow[] = [];
    const walk = (ids: readonly TreeNodeId[], depth: number) => {
      for (const id of ids) {
        const hasChildren = this.isFolder(id);
        const expanded = hasChildren && this.isExpanded(id);
        out.push({
          id,
          depth,
          kind: this.rowKind(id),
          label: this.label(id),
          tooltip: this.tooltip(id),
          hasChildren,
          expanded,
          changeDot: this.changeDot(id),
        });
        if (expanded) walk(this.childrenOf(id), depth + 1);
      }
    };
    walk(this.childrenOf(TREE_ROOT_ID), 0);
    return out;
  }

  /** The folder a node lives in (docs root for level-0 rows). */
  parentFolderPath(id: TreeNodeId): string {
    const n = this.node(id);
    const parent = n?.parentId ? this.snapshot.nodes.get(n.parentId) : undefined;
    return parent?.path ?? this.snapshot.docsRoot;
  }

  /** Folder path a drop "into" this item targets, or `null` when the item cannot contain pages. */
  folderPathOf(id: TreeNodeId): string | null {
    if (id === TREE_ROOT_ID || this.isHome(id)) return this.snapshot.docsRoot;
    const n = this.node(id);
    return n && (n.kind === 'folderPage' || n.kind === 'plainFolder') ? n.path : null;
  }
}

/** Path shown in tooltips and matched by the filter: the page file, `folder/` for plain and asset folders. */
export function displayPath(n: TreeNode): string {
  if (n.pagePath) return n.pagePath;
  return n.kind === 'plainFolder' || n.kind === 'assetFolder' ? `${n.path}/` : n.path;
}

/** Docs-root-relative display path (`docs/guides/deploy.md` → `guides/deploy.md`); the docs root itself → `docs/`. */
export function docsRelative(path: string, docsRoot: string): string {
  if (!docsRoot) return path || '/';
  if (path === docsRoot) return `${docsRoot}/`;
  return path.startsWith(`${docsRoot}/`) ? path.slice(docsRoot.length + 1) : path;
}

/** Folder label for dialogs: `guides/`, or `docs/` for the docs root. */
export function folderLabel(folder: string, docsRoot: string): string {
  const rel = docsRelative(folder, docsRoot);
  return rel.endsWith('/') ? rel : `${rel}/`;
}

const lookupCache = new WeakMap<TreeSnapshot, Map<string, TreeNodeId>>();

/**
 * Node id for a route path (FR-TREE-02, FR-TREE-13): a page file (`docs/guides/deploy.md`), a folder page's
 * README/index (`docs/runbooks/README.md` → `docs/runbooks/`), the docs-root README (`/`), or a folder path
 * (`docs/guides` → `docs/guides/`).
 */
export function nodeIdForPath(snapshot: TreeSnapshot, path: string | null): TreeNodeId | null {
  if (!path) return null;
  let map = lookupCache.get(snapshot);
  if (!map) {
    map = new Map();
    for (const n of snapshot.nodes.values()) {
      if (n.pagePath) map.set(n.pagePath, n.id);
      map.set(n.path, n.id);
    }
    lookupCache.set(snapshot, map);
  }
  return map.get(path) ?? (snapshot.nodes.has(path) ? path : snapshot.nodes.has(`${path}/`) ? `${path}/` : null);
}

// --------------------------------------------------------------------------------------------------- row helpers

/** Add-row hint (PageTree §4 `addHint`): "to" a plain folder, "inside" pages, folder pages and home. */
export function addHintFor(n: TreeNode, title: string, isHome: boolean): PressHint {
  return !isHome && n.kind === 'plainFolder' ? `Press to add a page to ${title}` : `Press to add a page inside ${title}`;
}

/** FR-TREE-07: a leaf page `foo.md` becomes `foo/README.md` when it gets a child. */
export function childConversion(n: TreeNode): { readonly from: string; readonly to: string } | null {
  if (n.kind !== 'page') return null;
  const stem = n.name.replace(/\.(md|markdown)$/i, '');
  return { from: n.name, to: `${stem}/README.md` };
}

/** Whether a node is a folder page whose last child is gone (FR-TREE-08: offer "Convert to page"). */
export function isChildlessFolderPage(n: TreeNode | undefined, snapshot: TreeSnapshot): boolean {
  if (!n || n.kind !== 'folderPage' || n.id === snapshot.rootId) return false;
  return !n.children.title.some((id) => {
    const c = snapshot.nodes.get(id);
    return c !== undefined && !isAssetNode(c);
  });
}

/**
 * Whether a file can have a committed version to compare with ("Compare with previous version", FR-DIFF-02, FR-ASSET-14).
 * Not a new file (`A`: untracked or added, never committed) nor one renamed or moved here and not committed yet (`R`):
 * the previous version is looked up by the path in the commits, which have neither.
 */
export function mayHaveEarlierVersion(n: Pick<TreeNode, 'status'>): boolean {
  return n.status !== 'A' && n.status !== 'R';
}

/** Structural warnings as one tooltip line (FR-TREE-15). */
export function warningText(n: TreeNode): string | undefined {
  return n.warnings.length ? n.warnings.map((w) => w.message).join('\n') : undefined;
}

/**
 * `source` of a move request: the page file for pages and folder pages (a folder page moves with its children and
 * assets, EditRequest `move`), the folder itself for plain folders.
 */
export function moveSourcePath(n: TreeNode): string {
  return n.pagePath ?? n.path;
}

/** Entry name in a `.order` file (Azure DevOps Wiki format: pages without `.md`). */
export function orderName(n: TreeNode): string {
  return n.kind === 'page' ? n.name.replace(/\.md$/i, '') : n.name;
}

export function canDragNode(model: TreeModel, id: TreeNodeId): boolean {
  if (id === TREE_ROOT_ID || model.isHome(id)) return false;
  const n = model.node(id);
  return n !== undefined && !isAssetNode(n);
}

// --------------------------------------------------------------------------------------------------- drag and drop

export type DropSpec =
  /** Dropped onto an item: move inside it. */
  | { readonly kind: 'into'; readonly targetId: TreeNodeId }
  /** Dropped between two children of `parentId`; `childIndex` among its (visible) tree children. */
  | { readonly kind: 'between'; readonly parentId: TreeNodeId; readonly childIndex: number };

/** Whether `draggedId` may be dropped onto/into `targetId` (FR-TREE-05). */
export function canDropInto(model: TreeModel, draggedId: TreeNodeId, targetId: TreeNodeId): boolean {
  if (!canDragNode(model, draggedId)) return false;
  const folder = model.folderPathOf(targetId);
  if (folder === null) return false;
  const dragged = model.node(draggedId)!;
  // Not into itself or its own subtree.
  if (folder === dragged.path || folder.startsWith(`${dragged.path}/`)) return false;
  return true;
}

export interface DropPlan {
  readonly request: EditRequest;
  /** A reorder inside the same folder (FR-TREE-04/05) rather than a move. */
  readonly reorder: boolean;
  /** Folder whose order changes (reorders) or the move target folder. */
  readonly folder: string;
}

/**
 * Maps a drop to a structural edit (FR-TREE-05): into a folder (or the home row / root: the docs root) → `move`
 * without a position (the folder keeps its order); between siblings in the same folder → `reorder` with the new order;
 * between siblings elsewhere → `move` with `before`. Returns `null` for drops that change nothing or are not allowed.
 */
export function dropToRequest(model: TreeModel, draggedId: TreeNodeId, spec: DropSpec): DropPlan | null {
  if (!canDragNode(model, draggedId)) return null;
  const dragged = model.node(draggedId)!;
  const source = moveSourcePath(dragged);
  const currentFolder = model.parentFolderPath(draggedId);
  if (spec.kind === 'into') {
    if (!canDropInto(model, draggedId, spec.targetId)) return null;
    const folder = model.folderPathOf(spec.targetId)!;
    if (folder === currentFolder) return null;
    // Onto the folder, not between its children: no position, so the folder keeps its order (FR-TREE-04).
    return { request: { kind: 'move', source, targetFolder: folder }, reorder: false, folder };
  }
  const folder = model.folderPathOf(spec.parentId);
  if (folder === null || !canDropInto(model, draggedId, spec.parentId)) return null;
  // Siblings that take part in an order: no home row, no assets.
  const siblings = model.childrenOf(spec.parentId);
  const before = siblings.slice(0, spec.childIndex);
  const after = siblings.slice(spec.childIndex);
  const orderable = (id: TreeNodeId) => {
    const n = model.node(id);
    return !model.isHome(id) && n !== undefined && !isAssetNode(n);
  };
  const nextSibling = after.find((id) => id !== draggedId && orderable(id));
  if (folder !== currentFolder) {
    const beforeName = nextSibling ? orderName(model.node(nextSibling)!) : null;
    return { request: { kind: 'move', source, targetFolder: folder, before: beforeName }, reorder: false, folder };
  }
  const ordered = [...before.filter((id) => id !== draggedId && orderable(id)), draggedId, ...after.filter((id) => id !== draggedId && orderable(id))];
  const current = siblings.filter(orderable);
  if (ordered.length === current.length && ordered.every((id, i) => id === current[i])) return null;
  return { request: { kind: 'reorder', folder, orderedNames: ordered.map((id) => orderName(model.node(id)!)) }, reorder: true, folder };
}

// --------------------------------------------------------------------------------------------------- rename

/**
 * Rename request for an inline rename (FR-TREE-06, FR-TREE-09, Q-14): in title mode pages change their title (front
 * matter / H1) and folders their name; in file-name mode the file (or folder) is renamed and links are updated.
 * Returns `null` when nothing changes.
 */
export function renameRequest(n: TreeNode, value: string, labels: TreeLabelMode, isHome: boolean): EditRequest | null {
  const v = value.trim();
  if (!v) return null;
  const isFolderNode = n.kind === 'plainFolder';
  if (labels === 'title' && !isFolderNode) {
    if (v === n.title || !n.pagePath) return null;
    return { kind: 'rename', target: n.pagePath, newTitle: v };
  }
  if (isHome) return null;
  if (n.kind === 'page') {
    const name = /\.(md|markdown)$/i.test(v) ? v : `${v}.md`;
    if (name === n.name) return null;
    return { kind: 'rename', target: n.pagePath ?? n.path, newFileName: name, renameFile: true };
  }
  if (v === n.name) return null;
  // Folder pages: the "file name" is the folder name (PageTree.md §5), so the folder is renamed; the target stays
  // the page file like every page-level request. Plain folders target the folder itself.
  return { kind: 'rename', target: n.kind === 'folderPage' && n.pagePath ? n.pagePath : n.path, newFileName: v, renameFile: true };
}

// --------------------------------------------------------------------------------------------------- typeahead

/**
 * Typeahead (NFR-11): the next row after `fromIndex` whose label starts with `prefix` (case-insensitive), wrapping
 * around. A repeated single character cycles through the matches.
 */
export function typeaheadMatch(labels: readonly string[], fromIndex: number, prefix: string): number {
  const p = prefix.toLowerCase();
  if (!p || labels.length === 0) return -1;
  const repeated = p.length > 1 && [...p].every((c) => c === p[0]);
  const needle = repeated ? p[0]! : p;
  const start = needle.length === 1 || repeated ? fromIndex + 1 : fromIndex;
  for (let k = 0; k < labels.length; k++) {
    const i = (((start + k) % labels.length) + labels.length) % labels.length;
    if (labels[i]!.toLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

// --------------------------------------------------------------------------------------------------- file names

/** File name suggested for a new page title (`Deploy checklist` → `deploy-checklist.md`). */
export function fileNameForTitle(title: string): string {
  const slug = title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'untitled'}.md`;
}
