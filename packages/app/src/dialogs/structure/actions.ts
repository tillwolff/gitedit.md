import { isMarkdownPath, type TreeNode, type TreeSnapshot } from '@gitedit/workspace';
import type { AppServices } from '../../services/types';
import { navigate } from '../../router';
import { folderLabel, isChildlessFolderPage, isDiagramNode } from '../../tree/model';
import { currentRoutePath, leafCandidatesFor, parentRoute, runEdit, showError, showInfo, targetFromNode } from './flow';
import { openStructureDialog, type StructureTarget } from './store';

/**
 * Page and folder actions shared by the tree context menu (Folder board), the page menu (PageMenu board), the folder
 * menu and the keyboard shortcuts. Every structural change goes through the WorkspaceEdit flow (`flow.ts`).
 */

/** "New page" from a row: inside a plain folder, next to a page or folder page, in the docs root for home. */
export function newPageFrom(tree: TreeSnapshot, n: TreeNode): void {
  const folder = n.kind === 'plainFolder' ? n.path : n.id === tree.rootId ? tree.docsRoot : parentFolder(tree, n);
  openNewPage(tree, folder);
}

export function openNewPage(tree: TreeSnapshot, folder: string): void {
  openStructureDialog({ kind: 'new-page', folder, folderLabel: folderLabel(folder, tree.docsRoot), openIn: 'edit' });
}

/** "New child page" (FR-TREE-06/07): a leaf page becomes a folder page first; plain folders and home add inside. */
export function newChildPage(tree: TreeSnapshot, n: TreeNode): void {
  if (n.kind === 'plainFolder') return openNewPage(tree, n.path);
  if (n.id === tree.rootId) return openNewPage(tree, tree.docsRoot);
  const folder = n.kind === 'folderPage' ? n.path : n.path.replace(/\.(md|markdown)$/i, '');
  openStructureDialog({
    kind: 'new-page',
    folder,
    folderLabel: folderLabel(folder, tree.docsRoot),
    parent: targetFromNode(n, tree),
    openIn: 'edit',
  });
}

export function renameNode(tree: TreeSnapshot, n: TreeNode): void {
  openStructureDialog({ kind: 'rename', target: targetFromNode(n, tree) });
}

export function moveNode(tree: TreeSnapshot, n: TreeNode): void {
  if (n.id === tree.rootId) return;
  openStructureDialog({ kind: 'move', target: targetFromNode(n, tree) });
}

export function deleteNode(tree: TreeSnapshot, n: TreeNode): void {
  if (n.id === tree.rootId) return;
  openStructureDialog({ kind: 'delete', target: targetFromNode(n, tree) });
}

/** FR-TREE-08 from a menu (folder page without children). */
export function convertToLeaf(tree: TreeSnapshot, n: TreeNode): void {
  if (!isChildlessFolderPage(n, tree)) return;
  openStructureDialog({ kind: 'to-leaf', target: targetFromNode(n, tree), offered: false });
}

/** Duplicate (Ctrl D): plans and applies, then opens the copy (FR-TREE-06). */
export async function duplicateNode(services: AppServices, n: TreeNode): Promise<void> {
  if (!n.pagePath || n.kind === 'plainFolder') return;
  await runEdit(services, { kind: 'duplicate', page: n.pagePath }, { navigate: 'result' });
}

/** "Create README for this folder" (FR-TREE-02): the plain folder becomes a folder page and shows its README. */
export async function createFolderReadme(services: AppServices, folder: string): Promise<void> {
  await runEdit(services, { kind: 'createFolderReadme', folder }, { navigate: 'result' });
}

/** Deletes without the dialog (used by tests and the delete dialog's apply). */
export function deleteFlowOptions(tree: TreeSnapshot | null, target: StructureTarget) {
  return {
    affects: [target.path, ...(target.pagePath ? [target.pagePath] : [])],
    fallback: parentRoute(tree, target),
    leafCandidates: leafCandidatesFor(tree, target),
    destructive: true,
    confirmLabel: 'Delete',
  } as const;
}

/** "Copy relative link" (FR-LINK-02): relative to the page on screen, so it can be pasted there. */
export async function copyRelativeLink(services: AppServices, n: TreeNode, fromPage: string | null = currentPagePath()): Promise<void> {
  try {
    const target = n.pagePath ?? `${n.path}`;
    const link = await services.workspace.relativeLink(fromPage === target ? null : fromPage, target);
    await services.system.copyText(link);
    showInfo('Copied relative link', link);
  } catch (error) {
    showError(error);
  }
}

/** "Copy page as Markdown" (FR-AI-04): the page source, for pasting into AI tools. */
export async function copyPageAsMarkdown(services: AppServices, path: string, title: string): Promise<void> {
  try {
    const text = await services.pages.markdown(path);
    await services.system.copyText(text);
    showInfo(`Copied “${title}” as Markdown`);
  } catch (error) {
    showError(error);
  }
}

export async function revealInFileManager(services: AppServices, n: TreeNode): Promise<void> {
  try {
    await services.system.revealInFileManager(n.pagePath ?? n.path);
  } catch (error) {
    showError(error);
  }
}

export function openHistory(n: TreeNode): void {
  if (n.pagePath) navigate({ screen: 'history', path: n.pagePath });
}

/**
 * Opens a node the way the tree does (FR-TREE-02): pages and folder pages render, plain folders show the index,
 * diagram files open the diagram viewer (FR-DIO-01/06).
 */
export function openNode(n: TreeNode): void {
  if (n.pagePath) navigate({ screen: 'page', path: n.pagePath });
  else if (n.kind === 'plainFolder') navigate({ screen: 'folder', path: n.path });
  else if (isDiagramNode(n)) navigate({ screen: 'diagram', path: n.path });
  // Every other file opens read-only on the File screen (FR-ASSET-12, D-40).
  else if (n.kind === 'asset') navigate({ screen: 'file', path: n.path });
}

/**
 * "New diagram" (FR-DIO-03) from a row: inside plain folders and folder pages, in the docs root for home, next to
 * a page. Asks for the file name, then opens the diagram editor; the file is written on its first Save.
 */
export function newDiagramFrom(tree: TreeSnapshot, n: TreeNode): void {
  const folder = n.kind === 'plainFolder' || n.kind === 'folderPage' ? n.path : n.id === tree.rootId ? tree.docsRoot : parentFolder(tree, n);
  openNewDiagram(tree, folder);
}

export function openNewDiagram(tree: TreeSnapshot, folder: string): void {
  openStructureDialog({ kind: 'new-diagram', folder, folderLabel: folderLabel(folder, tree.docsRoot) });
}

function currentPagePath(): string | null {
  const p = currentRoutePath();
  return p && isMarkdownPath(p) ? p : null;
}

function parentFolder(tree: TreeSnapshot, n: TreeNode): string {
  const parent = n.parentId ? tree.nodes.get(n.parentId) : undefined;
  return parent?.path ?? tree.docsRoot;
}
