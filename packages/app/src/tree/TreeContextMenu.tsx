import { useRef, type ReactNode } from 'react';
import { formatShortcut } from '@gitedit/platform';
import { Menu, MenuItem, MenuSeparator } from '@gitedit/ui';
import type { TreeNode, TreeSnapshot } from '@gitedit/workspace';
import { useServices } from '../services/context';
import {
  convertToLeaf,
  copyPageAsMarkdown,
  copyRelativeLink,
  createFolderReadme,
  deleteNode,
  duplicateNode,
  moveNode,
  newChildPage,
  newDiagramFrom,
  newPageFrom,
  openHistory,
  revealInFileManager,
} from '../dialogs/structure/actions';
import { runEdit } from '../dialogs/structure/flow';
import { navigate, setOverlay } from '../router';
import { openDiagramEditor } from '../overlays/diagramStore';
import { convertPlainDiagram } from '../diagrams/actions';
import { useWarmDiagramEditor } from '../diagrams/useWarmDiagramEditor';
import { isPlainDiagramPath } from '../services/diagramRendering';
import { exportPages } from '../export/actions';
import { useRepositoryReadOnly } from '../services/readOnly';
import { pagesOfNode } from '../export/document';
import { copyContextBundle } from '../ai/contextBundle';
import { childConversion, isChildlessFolderPage, isDiagramNode, mayHaveEarlierVersion } from './model';

/**
 * Tree row context menu (Folder board §2.5; FR-TREE-06, FR-TREE-07, FR-TREE-05/09, FR-GIT-08, FR-TREE-08, FR-TREE-15).
 * Opens at the pointer (right-click) or below the row (Shift+F10 / context-menu key); the row keeps the context-target
 * ring while it is open. Context density (32 px items, icon stroke 1.8); "Delete…" uses the destructive red (the one
 * style settled for both menus, see packages/ui).
 *
 * Items by kind: pages get everything; folder pages add "Convert to page" when childless; plain folders get New page,
 * Create README, Rename, Move, Copy link, Reveal, Delete; the docs-root page cannot be moved, duplicated or deleted;
 * assets only offer Copy relative link and Reveal. "New diagram" (FR-DIO-03) follows "New page" wherever the diagram
 * editor exists; diagram files add "Edit diagram" (its hover or focus warms the editor up, {@link useWarmDiagramEditor})
 * and, for plain `.drawio`, "Convert to …" (FR-DIO-06). Structural warnings with a fix add "Fix: …". Home, folders,
 * folder pages and asset folders offer "Find unused files" for what is below them (FR-ASSET-09). Pages and folders
 * with pages add "Export as PDF…" and "Export as HTML…" (FR-MD-13): the page or folder with every page below it, in
 * tree order; the item says how many pages come along. "Copy page as Markdown" (a page alone) and "Copy pages as
 * Markdown" (a page with pages below it, a folder with pages; FR-AI-04, F14) copy the same pages as text for an AI tool.
 * In a read-only repository (the web app's, D-60) every item that would change it is left out: New page, New child
 * page, Create README, New diagram, Rename, Duplicate, Move to…, the conversions, Edit diagram, the fixes, Delete and
 * Find unused files (it is for deleting them).
 */
export function TreeContextMenu({
  node,
  tree,
  anchor,
  onClose,
  onRename,
}: {
  readonly node: TreeNode;
  readonly tree: TreeSnapshot;
  readonly anchor: { readonly x: number; readonly y: number };
  readonly onClose: () => void;
  /** Starts the inline rename of the row (F2). */
  readonly onRename: () => void;
}) {
  const services = useServices();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const os = services.app.info.os;
  const isHome = node.id === tree.rootId;
  const isAsset = node.kind === 'asset' || node.kind === 'assetFolder';
  const isFolder = node.kind === 'plainFolder';
  const conversion = childConversion(node);
  const canReveal = services.app.info.capabilities.revealInFileManager;
  const fixes = node.warnings.filter((w) => w.fix);
  const canDiagram = services.diagrams.editorBase !== null;
  const diagram = isDiagramNode(node);
  const warmEditor = useWarmDiagramEditor();
  const readOnly = useRepositoryReadOnly() !== null;

  const items: ReactNode[] = [];
  const sep = (k: string) => items.push(<MenuSeparator key={`sep-${k}`} />);
  if (!isAsset && !readOnly) {
    items.push(
      <MenuItem key="new" id="new" icon="file-plus" shortcut={formatShortcut(os, ['Mod', 'N'])} onAction={() => newPageFrom(tree, node)}>
        New page
      </MenuItem>,
    );
    if (!isFolder && !isHome)
      items.push(
        <MenuItem
          key="child"
          id="child"
          icon="folder-page"
          textValue="New child page"
          onAction={() => newChildPage(tree, node)}
          {...(conversion
            ? {
                description: (
                  <>
                    Moves <span className="ge-mono">{conversion.from}</span> to <span className="ge-mono">{conversion.to}</span> and updates links
                  </>
                ),
              }
            : {})}
        >
          New child page
        </MenuItem>,
      );
    if (isFolder)
      items.push(
        <MenuItem key="readme" id="readme" icon="file-plus" onAction={() => void createFolderReadme(services, node.path)}>
          Create README for this folder
        </MenuItem>,
      );
    if (canDiagram)
      items.push(
        <MenuItem key="diagram" id="diagram" icon="shapes" onAction={() => newDiagramFrom(tree, node)}>
          New diagram
        </MenuItem>,
      );
    sep('a');
    items.push(
      <MenuItem key="rename" id="rename" icon="pencil" shortcut="F2" onAction={onRename}>
        Rename
      </MenuItem>,
    );
    if (!isFolder && !isHome)
      items.push(
        <MenuItem key="duplicate" id="duplicate" icon="copy" shortcut={formatShortcut(os, ['Mod', 'D'])} onAction={() => void duplicateNode(services, node)}>
          Duplicate
        </MenuItem>,
      );
    if (!isHome)
      items.push(
        <MenuItem key="move" id="move" icon="arrow-right" onAction={() => moveNode(tree, node)}>
          Move to…
        </MenuItem>,
      );
    if (isChildlessFolderPage(node, tree))
      items.push(
        <MenuItem
          key="leaf"
          id="leaf"
          icon="page"
          textValue="Convert to page"
          description={
            <>
              Moves <span className="ge-mono">{`${node.name}/${node.pagePath?.slice(node.pagePath.lastIndexOf('/') + 1) ?? 'README.md'}`}</span> to{' '}
              <span className="ge-mono">{`${node.name}.md`}</span>
            </>
          }
          onAction={() => convertToLeaf(tree, node)}
        >
          Convert to page
        </MenuItem>,
      );
  }
  if (diagram && canDiagram && !readOnly) {
    items.push(
      <MenuItem key="edit-diagram" id="edit-diagram" icon="shapes" {...warmEditor} onAction={() => openDiagramEditor(node.path)}>
        Edit diagram
      </MenuItem>,
    );
    if (isPlainDiagramPath(node.path)) {
      const target = services.diagrams.defaultFormat() === 'drawio.png' ? '.drawio.png' : '.drawio.svg';
      items.push(
        <MenuItem
          key="convert-diagram"
          id="convert-diagram"
          icon="refresh"
          description="Renames the file, keeps the diagram editable and updates links"
          onAction={() => void convertPlainDiagram(services, node.path)}
        >
          {`Convert to ${target}`}
        </MenuItem>,
      );
    }
    sep('diagram');
  }
  // Files that are not pages or diagrams open read-only (FR-ASSET-12, D-40).
  if (node.kind === 'asset' && !diagram) {
    items.push(
      <MenuItem key="open-file" id="open-file" icon="eye" onAction={() => navigate({ screen: 'file', path: node.path })}>
        Open
      </MenuItem>,
      <MenuItem
        key="compare-file"
        id="compare-file"
        icon="git-compare"
        isDisabled={!mayHaveEarlierVersion(node)}
        onAction={() => navigate({ screen: 'compare', scope: node.path })}
      >
        Compare with previous version
      </MenuItem>,
    );
    sep('file');
  }
  items.push(
    <MenuItem key="link" id="link" icon="link" onAction={() => void copyRelativeLink(services, node)}>
      Copy relative link
    </MenuItem>,
  );
  // FR-AI-04: the page's Markdown, or the context bundle of the page or folder with every page below it (F14).
  const labels = services.workspace.treeState.get().labels;
  const pages = isAsset ? [] : pagesOfNode(tree, node, labels);
  const below = node.pagePath ? pages.length - 1 : pages.length;
  if (node.pagePath && below === 0)
    items.push(
      <MenuItem key="markdown" id="markdown" icon="file" onAction={() => void copyPageAsMarkdown(services, node.pagePath!, node.title)}>
        Copy page as Markdown
      </MenuItem>,
    );
  else if (pages.length)
    items.push(
      <MenuItem
        key="markdown"
        id="markdown"
        icon="file"
        textValue={pages.length === 1 ? 'Copy page as Markdown' : 'Copy pages as Markdown'}
        description={
          node.pagePath
            ? `This page and the ${below === 1 ? 'page' : `${below} pages`} below it, with their paths, for AI tools`
            : below === 1
              ? 'The page in this folder, with its path, for AI tools'
              : `The ${below} pages in this folder, with their paths, for AI tools`
        }
        onAction={() => void copyContextBundle(services, { title: node.title, pages, kind: node.pagePath ? 'page' : 'folder' })}
      >
        {pages.length === 1 ? 'Copy page as Markdown' : 'Copy pages as Markdown'}
      </MenuItem>,
    );
  sep('b');
  if (node.pagePath)
    items.push(
      <MenuItem key="history" id="history" icon="history" onAction={() => openHistory(node)}>
        Page history
      </MenuItem>,
    );
  if (canReveal)
    items.push(
      <MenuItem key="reveal" id="reveal" icon="folder" onAction={() => void revealInFileManager(services, node)}>
        Reveal in file manager
      </MenuItem>,
    );
  // FR-ASSET-09: the files of this folder no page links to (the docs root's: all of them).
  if (!readOnly && (isHome || isFolder || node.kind === 'folderPage' || node.kind === 'assetFolder'))
    items.push(
      <MenuItem key="unused-files" id="unused-files" icon="image" onAction={() => setOverlay('unused-files', isHome ? {} : { folder: node.path })}>
        Find unused files
      </MenuItem>,
    );
  // Print and export (FR-MD-13): the page, or the folder, with every page below it.
  const exported = services.system.documents ? pages : [];
  if (exported.length) {
    const request = { title: node.title, pages: exported };
    const description =
      below === 0
        ? undefined
        : node.pagePath
          ? `This page and the ${below === 1 ? 'page' : `${below} pages`} below it`
          : `The ${below === 1 ? 'page' : `${below} pages`} in this folder`;
    sep('export');
    items.push(
      <MenuItem
        key="export-pdf"
        id="export-pdf"
        icon="download"
        textValue="Export as PDF…"
        {...(description ? { description } : {})}
        onAction={() => void exportPages(services, request, 'pdf')}
      >
        Export as PDF…
      </MenuItem>,
      <MenuItem
        key="export-html"
        id="export-html"
        icon="download"
        textValue="Export as HTML…"
        {...(description ? { description } : {})}
        onAction={() => void exportPages(services, request, 'html')}
      >
        Export as HTML…
      </MenuItem>,
    );
  }
  if (fixes.length && !readOnly) {
    sep('c');
    for (const w of fixes)
      items.push(
        <MenuItem
          key={`fix-${w.code}`}
          id={`fix-${w.code}`}
          icon="alert-triangle"
          description={w.message}
          onAction={() => void runEdit(services, w.fix!.request)}
        >
          {`Fix: ${w.fix!.label}`}
        </MenuItem>,
      );
  }
  if (!isAsset && !isHome && !readOnly) {
    sep('d');
    items.push(
      <MenuItem key="delete" id="delete" icon="trash" shortcut="Del" destructive onAction={() => deleteNode(tree, node)}>
        Delete…
      </MenuItem>,
    );
  }
  // No separator at the end or twice in a row (asset and home menus are shorter).
  const cleaned = items.filter((el, i, all) => {
    const isSep = (x: ReactNode) => typeof x === 'object' && x !== null && 'type' in x && x.type === MenuSeparator;
    if (!isSep(el)) return true;
    return i > 0 && i < all.length - 1 && !isSep(all[i + 1]);
  });

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" className="ge-context-anchor" style={{ left: anchor.x, top: anchor.y }} />
      <Menu
        aria-label={`Page actions for ${node.title}`}
        density="context"
        isOpen
        onOpenChange={(open) => (open ? undefined : onClose())}
        triggerRef={anchorRef}
        placement="bottom start"
        autoFocus="first"
        onAction={() => onClose()}
      >
        {cleaned}
      </Menu>
    </>
  );
}
