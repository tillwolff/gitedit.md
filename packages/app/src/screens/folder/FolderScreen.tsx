import type { MouseEvent } from 'react';
import { formatShortcut } from '@gitedit/platform';
import { Button, Icon, IconButton, Menu, MenuItem, MenuSeparator, MenuTrigger, Select, StatusLetter } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { plural, shortDate } from '../../services/format';
import type { FolderIndexEntry, FolderIndexView } from '../../services/types';
import { describeError } from '../../services/errors';
import { useRepositoryReadOnly } from '../../services/readOnly';
import { formatLocation, navigate } from '../../router';
import { AppShell, PageHeader } from '../../shell/AppShell';
import { Breadcrumb } from '../../components/Breadcrumb';
import { nodeIdForPath } from '../../tree/model';
import {
  copyRelativeLink,
  createFolderReadme,
  deleteNode,
  moveNode,
  openNewDiagram,
  openNewPage,
  renameNode,
  revealInFileManager,
} from '../../dialogs/structure/actions';
import { runEdit } from '../../dialogs/structure/flow';
import './folder.css';

const SORT_OPTIONS = [
  { id: 'alphabetical', label: 'Alphabetical' },
  { id: 'frontmatter', label: 'Front matter order' },
  { id: 'orderFile', label: 'Order file' },
] as const;

/**
 * Plain folder index (design-specs/Folder.md; FR-TREE-02, FR-TREE-04, FR-TREE-06, FR-TREE-11, FR-UX-02): what a folder
 * without README.md / index.md shows. Kind line, title, the call to action "Create README for this folder" (the folder
 * becomes a folder page and shows its README; no links change), the pages with description, file name and last change
 * ("Edited today" with the status letter for uncommitted pages) and the folders without README.md with their page
 * counts (each opens its own folder index; the empty state only when there is neither), the sort ("Alphabetical", "Front matter order",
 * "Order file") and the note about hidden asset folders with "Show assets". Header: breadcrumb, "New page", and the
 * folder menu (not drawn: the tree context menu's folder actions). A read-only repository (the web app's, D-60) has no
 * write actions here: no New page, no call to action, only the folder menu's Copy relative link, and the sort shows but
 * cannot change.
 */
export function FolderScreen({ path }: { readonly path: string }) {
  const services = useServices();
  const treeState = useObservable(services.workspace.treeState);
  const index = useQuery(
    () => services.workspace.folderIndex(path),
    [path, treeState.showAssets],
    (i) => i.scope === 'all' || (i.scope === 'folder' && i.path === path),
  );
  if (index.status === 'loading') return <AppShell>{null}</AppShell>;
  if (index.status === 'error')
    return (
      <AppShell>
        <div data-testid="screen-folder" className="ge-folder-index">
          <div className="ge-folder-index__scroll">
            <article className="ge-folder-index__article">
              <h1 className="ge-folder-index__title">Folder not found</h1>
              <p className="ge-folder-index__intro">{describeError(index.error).message}</p>
            </article>
          </div>
        </div>
      </AppShell>
    );
  return <FolderIndex index={index.value} />;
}

function FolderIndex({ index: f }: { readonly index: FolderIndexView }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const now = services.app.info.now();
  const os = services.app.info.os;
  const folder = f.folder.path;
  const nodeId = tree ? nodeIdForPath(tree, folder) : null;
  const node = nodeId ? tree?.nodes.get(nodeId) : undefined;
  const newPage = () => tree && openNewPage(tree, folder);
  // A read-only repository (the web app's, D-60): no New page, README, diagram, rename, move or delete, and no new order.
  const writable = useRepositoryReadOnly() === null;
  const routeOf = (p: FolderIndexEntry) => ({ screen: p.kind === 'folder' ? ('folder' as const) : ('page' as const), path: p.path });
  const open = (e: MouseEvent<HTMLAnchorElement>, p: FolderIndexEntry) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(routeOf(p));
  };
  const pageCount = f.pages.filter((p) => p.kind === 'page').length;
  const folderCount = f.pages.length - pageCount;
  const count = [pageCount || !folderCount ? plural(pageCount, 'page') : null, folderCount ? plural(folderCount, 'folder') : null].filter(Boolean).join(', ');
  const changeLabel = (p: FolderIndexEntry) => {
    if (!p.lastChange) return '';
    if (p.lastChange.kind === 'working-tree') {
      const d = p.lastChange.editedAt;
      return d.slice(0, 10) === now.toISOString().slice(0, 10) ? 'Edited today' : `Edited ${shortDate(d, now)}`;
    }
    return shortDate(p.lastChange.date, now);
  };
  const hidden = f.hiddenAssetFolders;

  return (
    <AppShell>
      <div data-testid="screen-folder" className="ge-folder-index">
        <PageHeader>
          <Breadcrumb items={f.breadcrumbs} />
          {writable ? (
            <Button icon="plus" iconSize={15} hint={`Press to add a page to ${f.folder.name}`} onPress={newPage}>
              New page
            </Button>
          ) : null}
          <MenuTrigger>
            <IconButton icon="more-horizontal" label="More folder actions" hint="Press to see more folder actions" />
            <Menu aria-label={`Folder actions for ${f.folder.name}`} placement="bottom end">
              {writable ? (
                <MenuItem id="new" icon="file-plus" shortcut={formatShortcut(os, ['Mod', 'N'])} onAction={newPage}>
                  New page
                </MenuItem>
              ) : null}
              {writable ? (
                <MenuItem id="readme" icon="folder-page" onAction={() => void createFolderReadme(services, folder)}>
                  Create README for this folder
                </MenuItem>
              ) : null}
              {writable && services.diagrams.editorBase !== null ? (
                <MenuItem id="diagram" icon="shapes" onAction={() => tree && openNewDiagram(tree, folder)}>
                  New diagram
                </MenuItem>
              ) : null}
              {writable ? <MenuSeparator /> : null}
              {writable ? (
                <MenuItem id="rename" icon="pencil" isDisabled={!node} onAction={() => tree && node && renameNode(tree, node)}>
                  Rename folder…
                </MenuItem>
              ) : null}
              {writable ? (
                <MenuItem id="move" icon="arrow-right" isDisabled={!node} onAction={() => tree && node && moveNode(tree, node)}>
                  Move folder to…
                </MenuItem>
              ) : null}
              <MenuItem id="link" icon="link" isDisabled={!node} onAction={() => node && void copyRelativeLink(services, node)}>
                Copy relative link
              </MenuItem>
              {services.app.info.capabilities.revealInFileManager ? (
                <MenuItem id="reveal" icon="folder" isDisabled={!node} onAction={() => node && void revealInFileManager(services, node)}>
                  Reveal in file manager
                </MenuItem>
              ) : null}
              {writable ? <MenuSeparator /> : null}
              {writable ? (
                <MenuItem id="delete" icon="trash" destructive isDisabled={!node} onAction={() => tree && node && deleteNode(tree, node)}>
                  Delete folder…
                </MenuItem>
              ) : null}
            </Menu>
          </MenuTrigger>
        </PageHeader>
        <div className="ge-folder-index__scroll">
          <article className="ge-folder-index__article">
            <div className="ge-folder-index__kind">
              <Icon name="folder" size={15} strokeWidth={1.8} /> Plain folder <span className="ge-folder-index__kind-path">{f.folder.displayPath}</span>
            </div>
            <h1 className="ge-folder-index__title">{f.folder.name}</h1>
            <p className="ge-folder-index__intro">This folder has no README.md, so GitEdit.md lists its pages here.</p>
            {writable ? (
              <section className="ge-folder-index__callout" aria-label={`Make ${f.folder.name} a folder page`}>
                <div className="ge-folder-index__callout-text">
                  <h2 className="ge-folder-index__callout-title">Make {f.folder.name} a folder page</h2>
                  <p className="ge-folder-index__callout-body">
                    Creates <span className="ge-folder-index__mono">{f.folder.readmePath}</span>. The folder gets its own content and the pages below become its
                    child pages. No links change.
                  </p>
                </div>
                <Button variant="primary" size={40} icon="plus" iconSize={15} onPress={() => void createFolderReadme(services, folder)}>
                  Create README for this folder
                </Button>
              </section>
            ) : null}
            <div className="ge-folder-index__list-header">
              <h2 className="ge-folder-index__count">{count}</h2>
              <Select
                aria-label="Sort pages"
                variant="ghost"
                placement="bottom end"
                options={SORT_OPTIONS}
                selectedKey={f.sort}
                isDisabled={!writable}
                onSelectionChange={(key) => {
                  if (key !== null && key !== f.sort)
                    void runEdit(services, { kind: 'setOrderMode', folder, mode: key as FolderIndexView['sort'] }, { navigate: 'none' });
                }}
              />
            </div>
            {f.pages.length === 0 ? (
              <div className="ge-folder-index__empty">
                <p>There are no pages in this folder yet.</p>
                {writable ? (
                  <Button icon="plus" iconSize={15} onPress={newPage}>
                    New page
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul className="ge-folder-index__list">
                {f.pages.map((p) => (
                  <li key={p.id}>
                    <a className="ge-folder-index__row" href={formatLocation({ route: routeOf(p) })} onClick={(e) => open(e, p)}>
                      <Icon name={p.kind === 'folder' ? 'folder' : 'page'} size={18} strokeWidth={1.8} className="ge-folder-index__row-icon" />
                      <span className="ge-folder-index__row-text">
                        <span className="ge-folder-index__row-title">{p.title}</span>
                        {p.kind === 'folder' ? (
                          <span className="ge-folder-index__row-description">{plural(p.pageCount ?? 0, 'page')}</span>
                        ) : p.description ? (
                          <span className="ge-folder-index__row-description">{p.description}</span>
                        ) : null}
                      </span>
                      <span className="ge-folder-index__row-file">{p.fileName}</span>
                      <span className={`ge-folder-index__row-date${p.status ? ' has-status' : ''}`}>
                        {p.status ? <StatusLetter status={p.status} /> : null}
                        {changeLabel(p)}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {hidden.length ? (
              <p className="ge-folder-index__assets">
                <Icon name="folder-dashed" size={15} strokeWidth={1.8} />
                <span>
                  {hidden.length === 1 ? '1 asset folder is hidden' : `${hidden.length} asset folders are hidden`} (
                  <span className="ge-folder-index__mono-small">{hidden.join(', ')}</span>).
                </span>
                <Button variant="link" hint="Press to show assets in the page tree" onPress={() => void services.workspace.setShowAssets(true)}>
                  Show assets
                </Button>
              </p>
            ) : null}
          </article>
        </div>
      </div>
    </AppShell>
  );
}
