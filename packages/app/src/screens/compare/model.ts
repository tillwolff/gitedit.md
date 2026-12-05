import type { ChangedFile, ChangedTreeNode } from '../../services/types';

/**
 * Pure helpers of the Compare left panel (Compare.md §2.1, §4; FR-DIFF-03, FR-DIFF-12, FR-TREE-10).
 */

export interface ChangedTreeRowView {
  readonly node: ChangedTreeNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly open: boolean;
}

/**
 * The tree rows (Compare.md "Tree-row rules", the board's `walk`):
 * - `showUnchanged = false`: only changed nodes (own status, or a changed descendant), changed folders open;
 * - `showUnchanged = true`: every node; unchanged nodes are dimmed and unchanged folders stay collapsed.
 * `toggled` flips a folder's default open state (the user pressed its chevron). A node has children only when some are
 * shown: a folder page whose own README changed but none of its pages is a plain row without the unchanged pages.
 */
export function changedTreeRows(
  nodes: readonly ChangedTreeNode[],
  o: { readonly showUnchanged: boolean; readonly toggled?: ReadonlySet<string> },
): ChangedTreeRowView[] {
  const out: ChangedTreeRowView[] = [];
  const walk = (list: readonly ChangedTreeNode[], depth: number) => {
    for (const node of list) {
      if (!o.showUnchanged && !node.changed) continue;
      const shown = o.showUnchanged ? (node.children ?? []) : (node.children ?? []).filter((c) => c.changed);
      const hasChildren = shown.length > 0;
      const byDefault = hasChildren && node.changed;
      const open = hasChildren && (o.toggled?.has(node.path) ? !byDefault : byDefault);
      out.push({ node, depth, hasChildren, open });
      if (open) walk(shown, depth + 1);
    }
  };
  walk(nodes, 0);
  return out;
}

/** Whether a tree node can be selected (opens a page or asset diff): pages and assets, not plain folders. */
export function isSelectableNode(node: ChangedTreeNode): boolean {
  return node.kind !== 'folder' && node.kind !== 'assetfolder';
}

/** `Pages · 5` / `Assets · 1` groups of the list view (pages first, then assets). Empty groups are dropped. */
export function fileGroups(files: readonly ChangedFile[]): { readonly title: 'Pages' | 'Assets'; readonly files: readonly ChangedFile[] }[] {
  const pages = files.filter((f) => f.kind === 'page');
  const assets = files.filter((f) => f.kind === 'asset');
  return [...(pages.length ? [{ title: 'Pages' as const, files: pages }] : []), ...(assets.length ? [{ title: 'Assets' as const, files: assets }] : [])];
}

/** `6 files changed across 3 commits` (Compare.md §6 template); pseudo revisions have no commit count. */
export function compareSummary(fileCount: number, commitCount: number): string {
  const files = `${fileCount} ${fileCount === 1 ? 'file' : 'files'} changed`;
  return commitCount > 0 ? `${files} across ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'}` : files;
}

/** The file to preselect: the route's path when it is in the comparison, else the session's initial path, else the first page. */
export function initialSelection(files: readonly ChangedFile[], routePath: string | undefined, initialPath: string | null): string | null {
  if (routePath && files.some((f) => f.path === routePath)) return routePath;
  if (initialPath && files.some((f) => f.path === initialPath)) return initialPath;
  return files.find((f) => f.kind === 'page')?.path ?? files[0]?.path ?? null;
}
