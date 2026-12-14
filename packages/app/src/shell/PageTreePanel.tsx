import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Button as AriaButton, Link as AriaLink } from 'react-aria-components';
import { formatShortcut } from '@gitedit/platform';
import { Mark, Icon, IconButton, Menu, MenuItem, MenuSeparator, MenuTrigger, SearchField, Select, withHint } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import { navigate, setOverlay, useLocation } from '../router';
import { useUiStore } from '../store';
import { PageTree } from '../tree/PageTree';
import { folderLabel, nodeIdForPath } from '../tree/model';
import { openNewPage } from '../dialogs/structure/actions';
import { LeftOutCard } from '../web/LeftOutFiles';
import './repo-menu.css';

/**
 * The page tree panel (design-specs/PageTree.md; FR-TREE-01..15, FR-REPO-04, FR-LINK-01, FR-GIT-01): 280 wide, left
 * edge of every page screen.
 * - Repo header: Git mark + repository menu (PageTree board: "Switch repository…" and "Close repository" close it and
 *   go to Welcome, "Settings" opens Settings; "Find unused files" opens that report, FR-ASSET-09), quick open (Ctrl/⌘ P).
 * - Section header: "Pages" (or the active space when there are several, FR-REPO-07) + docs root, the labels
 *   toggle "Aa" / ".md" (FR-TREE-03; row tooltips always show the other value), "Show images and diagrams"
 *   (FR-TREE-11) and New page (in the folder of the page on screen, FR-TREE-06).
 * - Filter (FR-TREE-12; ↓ moves into the tree), the tree itself ({@link PageTree}), and the changes card
 *   "4 changes / in 3 pages, not committed" → Changes (FR-GIT-01), hidden when there is nothing to commit.
 * - A read-only repository (the web app's, D-60) has no New page button and no "Find unused files" (it is for
 *   deleting). Files the web app's clone left out as too large for the browser get a card in the footer that lists
 *   them (WebLeftOut).
 */
export function PageTreePanel() {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const tree = useObservable(services.workspace.tree);
  const state = useObservable(services.workspace.treeState);
  const changes = useObservable(services.git.changes);
  const filter = useUiStore((s) => s.treeFilter);
  const setFilter = useUiStore((s) => s.setTreeFilter);
  const { route } = useLocation();
  const os = services.app.info.os;
  const byTitle = state.labels === 'title';
  const spaces = repo?.spaces ?? [];
  const activeSpace = spaces.find((s) => s.active);

  // New page goes next to the page on screen (or into the folder on screen); the docs root otherwise.
  const newPageFolder = (() => {
    if (!tree) return null;
    if (route.screen === 'folder') return route.path;
    const path = route.screen === 'page' || route.screen === 'history' || route.screen === 'diagram' ? route.path : null;
    const id = nodeIdForPath(tree, path);
    const n = id ? tree.nodes.get(id) : undefined;
    if (!n || n.id === tree.rootId) return tree.docsRoot;
    const parent = n.parentId ? tree.nodes.get(n.parentId) : undefined;
    return parent?.path ?? tree.docsRoot;
  })();
  const newPageLabel = tree && newPageFolder !== null ? folderLabel(newPageFolder, tree.docsRoot) : '';

  const focusTree = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown') return;
    const row = document.querySelector<HTMLElement>('.ge-tree [role="tree"] [role="treeitem"][tabindex="0"]');
    if (row) {
      e.preventDefault();
      row.focus();
    }
  };

  return (
    <aside aria-label="Pages" className="ge-tree">
      <div className="ge-tree__repo">
        <MenuTrigger>
          {withHint(
            <AriaButton className="ge-tree__switcher" aria-label={`Repository ${repo?.displayName ?? ''}. Switch repository or open settings`}>
              <span className="ge-tree__mark" aria-hidden="true">
                <Mark size={22} />
              </span>
              <span className="ge-tree__repo-name">{repo?.displayName}</span>
              <Icon name="chevron-down" size={14} strokeWidth={2} />
            </AriaButton>,
            'Press to switch repository or open settings',
            'bottom',
          )}
          <Menu
            aria-label={`Repository ${repo?.displayName ?? ''}`}
            placement="bottom start"
            width={248}
            onAction={(key) => {
              if (key === 'settings') navigate({ screen: 'settings' });
              else if (key === 'unused-files') setOverlay('unused-files');
              else if (key === 'switch' || key === 'close') void services.repositories.close().then(() => navigate({ screen: 'welcome' }));
            }}
          >
            <MenuItem id="switch" icon="swap">
              Switch repository…
            </MenuItem>
            <MenuItem id="settings" icon="settings">
              Settings
            </MenuItem>
            {repo?.readOnlyReason ? null : (
              <MenuItem id="unused-files" icon="image">
                Find unused files
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem id="close" icon="log-out">
              Close repository
            </MenuItem>
          </Menu>
        </MenuTrigger>
        <IconButton
          icon="search"
          label={`Search pages and headings, ${formatShortcut(os, ['Mod', 'P'])}`}
          hint={`Press to search pages and headings (${formatShortcut(os, ['Mod', 'P'])})`}
          strokeWidth={1.9}
          onPress={() => setOverlay('quick-open')}
        />
      </div>
      <div className="ge-tree__section">
        <h2>
          {spaces.length > 1 && activeSpace ? (
            <Select
              aria-label="Space"
              variant="ghost"
              options={spaces.map((s) => ({ id: s.name, label: s.name }))}
              selectedKey={activeSpace.name}
              onSelectionChange={(key) => {
                if (key !== null && key !== activeSpace.name) void services.repositories.switchSpace(String(key));
              }}
            />
          ) : (
            <span className="ge-tree__space">Pages</span>
          )}{' '}
          <span className="ge-mono">{repo?.docsRootLabel}</span>
        </h2>
        {withHint(
          <AriaButton
            className="ge-tree__labels"
            aria-label={byTitle ? 'Show page file names' : 'Show page titles'}
            onPress={() => void services.workspace.setTreeLabels(byTitle ? 'filename' : 'title')}
          >
            {byTitle ? 'Aa' : '.md'}
          </AriaButton>,
          byTitle ? 'Press to show page file names' : 'Press to show page titles',
        )}
        <IconButton
          icon="image"
          size={28}
          iconSize={16}
          strokeWidth={1.8}
          appearance="toggle"
          label="Show images and diagrams"
          hint={state.showAssets ? 'Press to hide images and diagrams' : 'Press to show images and diagrams'}
          pressed={state.showAssets}
          onPress={() => void services.workspace.setShowAssets(!state.showAssets)}
        />
        {repo?.readOnlyReason ? null : (
          <IconButton
            icon="plus"
            size={28}
            iconSize={15}
            strokeWidth={2.2}
            label="New page"
            hint={`Press to add a page to ${newPageLabel || 'the docs'}`}
            isDisabled={!tree}
            onPress={() => tree && newPageFolder !== null && openNewPage(tree, newPageFolder)}
          />
        )}
      </div>
      <div className="ge-tree__filter">
        <SearchField label="Filter pages" placeholder="Filter pages" variant="filter" value={filter} onChange={setFilter} onKeyDown={focusTree} />
      </div>
      <PageTree filter={filter} />
      {changes && changes.summary.changeCount > 0 ? (
        <div className="ge-tree__footer">
          {withHint(
            <AriaLink
              href="#/changes"
              className="ge-tree__changes"
              aria-label={`Review ${changes.summary.changeCount} ${changes.summary.changeCount === 1 ? 'change' : 'changes'} ${pagesPart(changes.summary.pageCount)}not committed`}
            >
              <span className="ge-tree__changes-dot" />
              <span className="ge-tree__changes-text">
                <strong>
                  {changes.summary.changeCount} {changes.summary.changeCount === 1 ? 'change' : 'changes'}
                </strong>
                <span>{pagesPart(changes.summary.pageCount)}not committed</span>
              </span>
              <Icon name="chevron-right" size={16} strokeWidth={2} />
            </AriaLink>,
            'Press to review and commit your changes',
            'top',
          )}
        </div>
      ) : null}
      {repo && repo.leftOut.length > 0 ? (
        <div className="ge-tree__footer">
          <LeftOutCard files={repo.leftOut} />
        </div>
      ) : null}
    </aside>
  );
}

/** `in 3 pages, ` (Changes board card); nothing when only files outside pages changed (`.gitedit/config.yml`). */
function pagesPart(n: number): string {
  return n === 0 ? '' : `in ${n} ${n === 1 ? 'page' : 'pages'}, `;
}
