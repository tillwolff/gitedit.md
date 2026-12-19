import { useRef, useState } from 'react';
import { formatShortcut } from '@gitedit/platform';
import { Menu, MenuItem, MenuSeparator } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../services/context';
import { navigate, setOverlay } from '../router';
import { isChildlessFolderPage, nodeIdForPath } from '../tree/model';
import { agentShown } from '../ai/entry';
import { openChat } from '../ai/store';
import {
  convertToLeaf,
  copyPageAsMarkdown,
  copyRelativeLink,
  deleteNode,
  duplicateNode,
  moveNode,
  renameNode,
  revealInFileManager,
} from '../dialogs/structure/actions';
import { exportPages, printPages } from '../export/actions';
import { useRepositoryReadOnly } from '../services/readOnly';

/**
 * Page menu (design-specs/PageMenu.md "Source lives here"): the "More page actions" (⋯) menu of the page header.
 * FR-EDIT-01 (Edit Markdown source, Ctrl /), FR-GIT-08 (Page history), FR-DIFF-02 (Compare with previous version),
 * FR-CHECK-01 (Check this page: a checks run of this page; progress and results in the status bar, the Problems panel
 * and the editor), FR-LINK-02 (Copy relative link), FR-AI-04 (Copy page as Markdown), FR-TREE-06/05/09 (Rename…,
 * Duplicate, Move to…, Delete page… with confirmation, NFR-05), FR-TREE-08 (Convert to page for a childless folder
 * page), FR-MD-13 (Print…, Export as PDF…, Export as HTML… of this page, where the shell can save and print documents).
 *
 * Header density (34 px items, icon stroke 1.9), 280 wide, anchored bottom-end 6 px under the ⋯ button; focus starts
 * on the first item, Esc / outside click close and return focus to the button. "Compare with previous version" is
 * disabled for a page without an earlier version; "Reveal in file manager" only exists on desktop. A read-only repository
 * (the web app's, D-60) leaves out Rename…, Duplicate, Move to…, Convert to page and Delete page….
 */
export function PageMenu({ path }: { readonly path: string }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const page = useQuery(() => services.pages.view(path), [path]);
  const os = services.app.info.os;
  // Anchored to the page header's ⋯ button (owned by the page screen); a fixed anchor at its board position otherwise.
  const [trigger] = useState<Element | null>(() => document.querySelector('[data-overlay-anchor="page-menu"]'));
  const fallbackRef = useRef<HTMLSpanElement | null>(null);

  const id = tree ? nodeIdForPath(tree, path) : null;
  const node = id ? tree?.nodes.get(id) : undefined;
  const isHome = !!tree && node?.id === tree.rootId;
  const title = node?.title ?? (page.status === 'ready' ? page.value.title : path);
  const hasPrevious = page.status === 'ready' ? page.value.hasPreviousVersion : false;
  const agent = agentShown(useObservable(services.ai.availability));
  const writable = useRepositoryReadOnly() === null;
  const close = () => setOverlay(null);
  // This page only (the tree's context menu exports a folder with the pages below it).
  const docs = !!services.system.documents;
  const exportOf = () => ({ title, pages: [{ path, title, depth: 0 }] });
  const later = (fn: () => void) => () => {
    close();
    fn();
  };

  return (
    <>
      <span ref={fallbackRef} aria-hidden="true" className="ge-context-anchor" style={{ right: 16, top: 42 }} />
      <Menu
        aria-label="Page actions"
        density="header"
        isOpen
        onOpenChange={(open) => (open ? undefined : close())}
        triggerRef={trigger ? { current: trigger } : fallbackRef}
        placement="bottom end"
        autoFocus="first"
        disabledKeys={hasPrevious ? [] : ['compare']}
      >
        <MenuItem id="source" icon="code" shortcut={formatShortcut(os, ['Mod', '/'])} onAction={() => navigate({ screen: 'page', path, mode: 'source' })}>
          Edit Markdown source
        </MenuItem>
        <MenuItem id="history" icon="history" onAction={() => navigate({ screen: 'history', path })}>
          Page history
        </MenuItem>
        <MenuItem id="compare" icon="git-compare" onAction={() => navigate({ screen: 'compare', scope: path })}>
          Compare with previous version
        </MenuItem>
        <MenuItem id="checks" icon="list-checks" onAction={later(() => void services.checks.run({ kind: 'page', path }).result.catch(() => {}))}>
          Check this page
        </MenuItem>
        {agent ? (
          <MenuItem id="agent" icon="chat" shortcut={formatShortcut(os, ['Mod', 'L'])} onAction={later(openChat)}>
            Agent
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <MenuItem id="link" icon="link" onAction={later(() => node && void copyRelativeLink(services, node, null))}>
          Copy relative link
        </MenuItem>
        <MenuItem id="markdown" icon="file" onAction={later(() => void copyPageAsMarkdown(services, path, title))}>
          Copy page as Markdown
        </MenuItem>
        {services.app.info.capabilities.revealInFileManager ? (
          <MenuItem id="reveal" icon="folder" onAction={later(() => node && void revealInFileManager(services, node))}>
            Reveal in file manager
          </MenuItem>
        ) : null}
        {docs ? <MenuSeparator /> : null}
        {docs ? (
          <MenuItem id="print" icon="printer" onAction={later(() => void printPages(services, exportOf()))}>
            Print…
          </MenuItem>
        ) : null}
        {docs ? (
          <MenuItem id="export-pdf" icon="download" onAction={later(() => void exportPages(services, exportOf(), 'pdf'))}>
            Export as PDF…
          </MenuItem>
        ) : null}
        {docs ? (
          <MenuItem id="export-html" icon="download" onAction={later(() => void exportPages(services, exportOf(), 'html'))}>
            Export as HTML…
          </MenuItem>
        ) : null}
        {writable ? <MenuSeparator /> : null}
        {writable ? (
          <MenuItem id="rename" icon="pencil" shortcut="F2" isDisabled={!node} onAction={later(() => tree && node && renameNode(tree, node))}>
            Rename…
          </MenuItem>
        ) : null}
        {writable && !isHome ? (
          <MenuItem
            id="duplicate"
            icon="copy"
            shortcut={formatShortcut(os, ['Mod', 'D'])}
            isDisabled={!node}
            onAction={later(() => node && void duplicateNode(services, node))}
          >
            Duplicate
          </MenuItem>
        ) : null}
        {writable && !isHome ? (
          <MenuItem id="move" icon="arrow-right" isDisabled={!node} onAction={later(() => tree && node && moveNode(tree, node))}>
            Move to…
          </MenuItem>
        ) : null}
        {writable && tree && node && isChildlessFolderPage(node, tree) ? (
          <MenuItem id="leaf" icon="page" onAction={later(() => convertToLeaf(tree, node))}>
            Convert to page
          </MenuItem>
        ) : null}
        {writable && !isHome ? (
          <MenuItem id="delete" icon="trash" shortcut="Del" destructive isDisabled={!node} onAction={later(() => tree && node && deleteNode(tree, node))}>
            Delete page…
          </MenuItem>
        ) : null}
      </Menu>
    </>
  );
}
