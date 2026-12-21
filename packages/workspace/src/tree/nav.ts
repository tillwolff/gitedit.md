import type { RelPath } from '@gitedit/platform';
import { trimTrailing } from '@gitedit/text';
import type { TreeNode, TreeNodeId, TreeSnapshot } from '../tree';
import { isMarkdownFile, pageStem } from '../core/paths';

/**
 * Navigation helpers over a snapshot (FR-TREE-02 routing, FR-TREE-13 reveal and expand state, breadcrumbs).
 */

/** Id of the folder node for a folder path (`docs/guides` → `docs/guides/`, the docs root → `/`). */
export function nodeIdForFolder(tree: TreeSnapshot, folder: RelPath): TreeNodeId | null {
  const f = trimTrailing(folder, '/');
  if (f === tree.docsRoot) return tree.rootId;
  const id = `${f}/`;
  return tree.nodes.has(id) ? id : null;
}

/**
 * The node that shows `path`: a page or asset by its path, a folder by its path (with or without trailing slash),
 * a folder page by its README/index path. `null` when the path is not in the tree.
 */
export function nodeIdForPath(tree: TreeSnapshot, path: RelPath): TreeNodeId | null {
  if (path === '' || path === '/') return tree.docsRoot === '' ? tree.rootId : null;
  if (tree.nodes.has(path)) return path;
  const folder = nodeIdForFolder(tree, path);
  if (folder) return folder;
  const slash = path.lastIndexOf('/');
  const parent = slash < 0 ? '' : path.slice(0, slash);
  const parentId = parent === tree.docsRoot ? tree.rootId : `${parent}/`;
  const p = tree.nodes.get(parentId);
  if (p && p.pagePath === path) return parentId;
  return null;
}

/** Ancestors of a node, root first (excluding the node itself). */
export function ancestorIds(tree: TreeSnapshot, id: TreeNodeId): TreeNodeId[] {
  const out: TreeNodeId[] = [];
  let cur = tree.nodes.get(id)?.parentId ?? null;
  while (cur !== null) {
    out.unshift(cur);
    cur = tree.nodes.get(cur)?.parentId ?? null;
  }
  return out;
}

/**
 * "Reveal current page" (FR-TREE-13): the node to select and the collapsed flags to clear so it is visible.
 * Asset nodes need "Show assets" (`needsAssets`).
 */
export function revealPath(tree: TreeSnapshot, path: RelPath): { nodeId: TreeNodeId; expand: TreeNodeId[]; needsAssets: boolean } | null {
  const nodeId = nodeIdForPath(tree, path);
  if (!nodeId) return null;
  const expand = ancestorIds(tree, nodeId).filter((id) => id !== tree.rootId);
  const isAsset = (n: TreeNode | undefined) => n?.kind === 'asset' || n?.kind === 'assetFolder';
  const needsAssets = isAsset(tree.nodes.get(nodeId)) || expand.some((id) => isAsset(tree.nodes.get(id)));
  return { nodeId, expand, needsAssets };
}

/** Collapsed flags with `reveal`'s ancestors expanded. */
export function expandForReveal(collapsed: Readonly<Record<TreeNodeId, boolean>>, expand: readonly TreeNodeId[]): Record<TreeNodeId, boolean> {
  const out = { ...collapsed };
  for (const id of expand) delete out[id];
  return out;
}

/**
 * Carries collapsed flags across a rebuild: flags of removed nodes are dropped; a leaf page that became a folder
 * page (`docs/foo.md` → `docs/foo/`) or back keeps its flag.
 */
export function migrateCollapsed(collapsed: Readonly<Record<TreeNodeId, boolean>>, next: TreeSnapshot): Record<TreeNodeId, boolean> {
  const out: Record<TreeNodeId, boolean> = {};
  for (const [id, v] of Object.entries(collapsed)) {
    if (!v) continue;
    if (next.nodes.has(id)) {
      out[id] = true;
      continue;
    }
    const asFolder = isMarkdownFile(id) ? `${pageStem(id)}/` : null;
    if (asFolder && next.nodes.has(asFolder)) out[asFolder] = true;
  }
  return out;
}

export interface TreeBreadcrumb {
  readonly id: TreeNodeId;
  readonly label: string;
  /** Page path for pages and folder pages, folder path for plain folders. */
  readonly path: RelPath;
  readonly kind: 'home' | 'folderpage' | 'folder' | 'page';
}

/** Breadcrumbs above the content (FR-TREE-13): docs root, folders, the node itself. Titles as labels. */
export function breadcrumbsFor(tree: TreeSnapshot, id: TreeNodeId): TreeBreadcrumb[] {
  const ids = [...ancestorIds(tree, id), id];
  const out: TreeBreadcrumb[] = [];
  for (const x of ids) {
    const n = tree.nodes.get(x);
    if (!n) continue;
    const kind = x === tree.rootId ? 'home' : n.kind === 'folderPage' ? 'folderpage' : n.kind === 'plainFolder' || n.kind === 'assetFolder' ? 'folder' : 'page';
    out.push({ id: x, label: n.title, path: n.pagePath ?? n.path, kind });
  }
  return out;
}
