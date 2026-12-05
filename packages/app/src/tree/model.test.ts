import { describe, expect, it } from 'vitest';
import { buildTreeSnapshotFromSpec, flattenTree, type TreeSnapshot, type TreeSpecNode } from '@gitedit/workspace';
import { createMockServices } from '../services/mock/index';
import {
  TREE_ROOT_ID,
  TreeModel,
  addHintFor,
  childConversion,
  dropToRequest,
  fileNameForTitle,
  isChildlessFolderPage,
  nodeIdForPath,
  renameRequest,
  typeaheadMatch,
  type TreeModelOptions,
} from './model';

const mockTree = () => createMockServices({ startWithRepository: true }).workspace.tree.get()!;
const BOARD_COLLAPSED = { 'docs/runbooks/': true, 'docs/adr/': true };
const opts = (o: Partial<TreeModelOptions> = {}): TreeModelOptions => ({ labels: 'title', showAssets: false, collapsed: BOARD_COLLAPSED, filter: '', ...o });

const rowsOf = (t: TreeSnapshot, o: TreeModelOptions) =>
  new TreeModel(t, o).rows().map((r) => ({ id: r.id, depth: r.depth, label: r.label, tooltip: r.tooltip, expanded: r.expanded, dot: r.changeDot }));
const flatOf = (t: TreeSnapshot, o: TreeModelOptions) =>
  flattenTree(t, o).map((r) => ({ id: r.id, depth: r.depth, label: r.label, tooltip: r.tooltip, expanded: r.expanded, dot: r.changeDot }));

describe('TreeModel mirrors flattenTree and the PageTree board (PageTree.md §4)', () => {
  const t = mockTree();
  it.each([
    ['titles', opts()],
    ['file names', opts({ labels: 'filename' })],
    ['titles + assets', opts({ showAssets: true })],
    ['file names + assets', opts({ labels: 'filename', showAssets: true })],
    ['filter deploy', opts({ filter: 'deploy' })],
    ['filter incident', opts({ filter: 'incident' })],
    ['filter xyz', opts({ filter: 'xyz' })],
    ['nothing collapsed', opts({ collapsed: {} })],
  ])('%s', (_name, o) => {
    expect(rowsOf(t, o)).toEqual(flatOf(t, o));
  });

  it('renders the 13 default rows with the design tooltips, dots and pads', () => {
    const rows = new TreeModel(t, opts()).rows();
    expect(rows.map((r) => r.label)).toEqual([
      'Platform docs',
      'adr',
      'Architecture',
      'Backend services',
      'Data model',
      'Web client',
      'Getting started',
      'Glossary',
      'guides',
      'Deploy to production',
      'Local development',
      'Testing',
      'Runbooks',
    ]);
    expect(rows[0]).toMatchObject({ kind: 'home', tooltip: 'docs/README.md', hasChildren: false });
    expect(rows[1]).toMatchObject({ label: 'adr', kind: 'folder', tooltip: 'docs/adr/', expanded: false });
    expect(rows.filter((r) => r.changeDot).map((r) => r.label)).toEqual(['Architecture', 'guides']);
    expect(rows.find((r) => r.label === 'Deploy to production')?.depth).toBe(1);
  });

  it('file names: README.md for home, folder names for folders, titles in tooltips', () => {
    const rows = new TreeModel(t, opts({ labels: 'filename' })).rows();
    expect(rows.slice(0, 3).map((r) => [r.label, r.tooltip])).toEqual([
      ['README.md', 'Platform docs'],
      ['adr', 'adr'],
      ['architecture', 'Architecture'],
    ]);
    // deploy.assets sorts before deploy.md in file-name mode with assets shown.
    const withAssets = new TreeModel(t, opts({ labels: 'filename', showAssets: true })).rows().map((r) => r.label);
    expect(withAssets.indexOf('deploy.assets')).toBeLessThan(withAssets.indexOf('deploy.md'));
  });

  it('17 rows with assets shown; the asset change bubbles only while assets are shown', () => {
    const shown = new TreeModel(t, opts({ showAssets: true })).rows();
    expect(shown).toHaveLength(17);
    expect(shown.find((r) => r.label === 'deploy.assets')?.changeDot).toBe(true);
    const hidden = new TreeModel(t, opts()).rows();
    expect(hidden.find((r) => r.label === 'deploy.assets')).toBeUndefined();
  });

  it('filters force-expand parents and keep only matches (FR-TREE-12)', () => {
    expect(new TreeModel(t, opts({ filter: 'incident' })).rows().map((r) => [r.label, r.expanded])).toEqual([
      ['Runbooks', true],
      ['Incident response', false],
    ]);
    const m = new TreeModel(t, opts({ filter: 'deploy' }));
    expect(m.filtering).toBe(true);
    expect(m.expandedIds).toContain('docs/guides/');
    expect(new TreeModel(t, opts({ filter: 'xyz' })).rows()).toEqual([]);
  });

  it('exposes the structure for the tree widget: root children with home first, expanded ids', () => {
    const m = new TreeModel(t, opts());
    expect(m.childrenOf(TREE_ROOT_ID)[0]).toBe('/');
    expect(m.childrenOf('/')).toEqual([]);
    expect(m.isFolder('/')).toBe(false);
    expect(m.isFolder('docs/guides/')).toBe(true);
    expect(m.expandedIds).toContain('docs/guides/');
    expect(m.expandedIds).not.toContain('docs/runbooks/');
    expect(m.expandedIds).toBe(m.expandedIds);
  });

  it('maps route paths to node ids', () => {
    expect(nodeIdForPath(t, 'docs/guides/deploy.md')).toBe('docs/guides/deploy.md');
    expect(nodeIdForPath(t, 'docs/runbooks/README.md')).toBe('docs/runbooks/');
    expect(nodeIdForPath(t, 'docs/README.md')).toBe('/');
    expect(nodeIdForPath(t, 'docs/guides')).toBe('docs/guides/');
    expect(nodeIdForPath(t, 'nope.md')).toBeNull();
  });
});

describe('row helpers', () => {
  const t = mockTree();
  it('add hints and the leaf → folder page conversion (FR-TREE-07)', () => {
    expect(addHintFor(t.nodes.get('docs/guides/')!, 'guides', false)).toBe('Press to add a page to guides');
    expect(addHintFor(t.nodes.get('docs/guides/testing.md')!, 'Testing', false)).toBe('Press to add a page inside Testing');
    expect(addHintFor(t.nodes.get('/')!, 'Platform docs', true)).toBe('Press to add a page inside Platform docs');
    expect(childConversion(t.nodes.get('docs/guides/testing.md')!)).toEqual({ from: 'testing.md', to: 'testing/README.md' });
    expect(childConversion(t.nodes.get('docs/runbooks/')!)).toBeNull();
  });

  it('childless folder pages (FR-TREE-08)', () => {
    const snap = buildTreeSnapshotFromSpec({
      docsRoot: 'docs',
      title: 'Docs',
      children: [
        {
          kind: 'folderPage',
          name: 'empty',
          title: 'Empty',
          children: [{ kind: 'assetFolder', name: 'empty.assets', children: [{ kind: 'asset', name: 'a.png' }] }],
        },
        { kind: 'folderPage', name: 'full', title: 'Full', children: [{ kind: 'page', name: 'x.md', title: 'X' }] },
      ],
    });
    expect(isChildlessFolderPage(snap.nodes.get('docs/empty/'), snap)).toBe(true);
    expect(isChildlessFolderPage(snap.nodes.get('docs/full/'), snap)).toBe(false);
    expect(isChildlessFolderPage(snap.nodes.get('/'), snap)).toBe(false);
  });

  it('typeahead cycles through matching labels', () => {
    const labels = ['Platform docs', 'adr', 'Architecture', 'Getting started', 'Glossary', 'guides'];
    expect(typeaheadMatch(labels, 0, 'g')).toBe(3);
    expect(typeaheadMatch(labels, 3, 'g')).toBe(4);
    expect(typeaheadMatch(labels, 3, 'gl')).toBe(4);
    expect(typeaheadMatch(labels, 5, 'g')).toBe(3);
    expect(typeaheadMatch(labels, 3, 'gg')).toBe(4);
    expect(typeaheadMatch(labels, -1, 'p')).toBe(0);
    expect(typeaheadMatch(labels, 0, 'z')).toBe(-1);
  });

  it('suggests file names from titles', () => {
    expect(fileNameForTitle('Deploy checklist')).toBe('deploy-checklist.md');
    expect(fileNameForTitle('  Größe & Maße ')).toBe('größe-maße.md');
    expect(fileNameForTitle('???')).toBe('untitled.md');
  });
});

describe('rename requests (FR-TREE-06, FR-TREE-09, Q-14)', () => {
  const t = mockTree();
  const testing = t.nodes.get('docs/guides/testing.md')!;
  const runbooks = t.nodes.get('docs/runbooks/')!;
  const guides = t.nodes.get('docs/guides/')!;
  it('title mode changes titles; folders rename their folder', () => {
    expect(renameRequest(testing, 'Testing guide', 'title', false)).toEqual({ kind: 'rename', target: 'docs/guides/testing.md', newTitle: 'Testing guide' });
    expect(renameRequest(testing, 'Testing', 'title', false)).toBeNull();
    expect(renameRequest(guides, 'how-to', 'title', false)).toEqual({ kind: 'rename', target: 'docs/guides', newFileName: 'how-to', renameFile: true });
    expect(renameRequest(t.nodes.get('/')!, 'Docs', 'title', true)).toEqual({ kind: 'rename', target: 'docs/README.md', newTitle: 'Docs' });
  });
  it('file-name mode renames files (adds .md) and folders', () => {
    expect(renameRequest(testing, 'testing-guide', 'filename', false)).toEqual({
      kind: 'rename',
      target: 'docs/guides/testing.md',
      newFileName: 'testing-guide.md',
      renameFile: true,
    });
    expect(renameRequest(runbooks, 'ops', 'filename', false)).toEqual({
      kind: 'rename',
      target: 'docs/runbooks/README.md',
      newFileName: 'ops',
      renameFile: true,
    });
    expect(renameRequest(t.nodes.get('/')!, 'INDEX.md', 'filename', true)).toBeNull();
    expect(renameRequest(testing, '   ', 'filename', false)).toBeNull();
  });
});

describe('drag and drop → WorkspaceEdit requests (FR-TREE-05)', () => {
  const t = mockTree();
  const m = new TreeModel(t, opts({ collapsed: {} }));
  it('dropping into a folder or folder page moves the page there', () => {
    // No `before` (regression: `before: null` asked for a custom position at the end, which wrote a new order file into
    // an alphabetical folder).
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'into', targetId: 'docs/runbooks/' })).toEqual({
      request: { kind: 'move', source: 'docs/guides/testing.md', targetFolder: 'docs/runbooks' },
      reorder: false,
      folder: 'docs/runbooks',
    });
    // Home row and the invisible root mean the docs root.
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'into', targetId: '/' })?.request).toMatchObject({ targetFolder: 'docs' });
    // A folder page moves as a page (with its children).
    expect(dropToRequest(m, 'docs/runbooks/', { kind: 'into', targetId: 'docs/guides/' })?.request).toMatchObject({
      source: 'docs/runbooks/README.md',
      targetFolder: 'docs/guides',
    });
  });
  it('refuses leaf pages, assets, its own folder and its own subtree', () => {
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'into', targetId: 'docs/glossary.md' })).toBeNull();
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'into', targetId: 'docs/guides/' })).toBeNull();
    expect(dropToRequest(m, 'docs/guides/', { kind: 'into', targetId: 'docs/guides/' })).toBeNull();
    expect(dropToRequest(m, '/', { kind: 'into', targetId: 'docs/guides/' })).toBeNull();
    const withAssets = new TreeModel(t, opts({ collapsed: {}, showAssets: true }));
    expect(dropToRequest(withAssets, 'docs/guides/deploy.assets/', { kind: 'into', targetId: 'docs/runbooks/' })).toBeNull();
  });
  it('dropping between siblings of another folder moves with `before`', () => {
    // runbooks children (title order): Database failover, Incident response.
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'between', parentId: 'docs/runbooks/', childIndex: 1 })?.request).toEqual({
      kind: 'move',
      source: 'docs/guides/testing.md',
      targetFolder: 'docs/runbooks',
      before: 'incident-response',
    });
  });
  it('dropping between siblings of the same folder reorders it', () => {
    // guides: Deploy to production, Local development, Testing → Testing first.
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'between', parentId: 'docs/guides/', childIndex: 0 })).toEqual({
      request: { kind: 'reorder', folder: 'docs/guides', orderedNames: ['testing', 'deploy', 'local-development'] },
      reorder: true,
      folder: 'docs/guides',
    });
    // Same position → nothing to do.
    expect(dropToRequest(m, 'docs/guides/testing.md', { kind: 'between', parentId: 'docs/guides/', childIndex: 3 })).toBeNull();
    // Root level: the home row (index 0) is not part of the order.
    const root = dropToRequest(m, 'docs/glossary.md', { kind: 'between', parentId: TREE_ROOT_ID, childIndex: 1 });
    expect(root?.request).toMatchObject({ kind: 'reorder', folder: 'docs' });
    expect(root?.request.kind === 'reorder' ? root.request.orderedNames[0] : null).toBe('glossary');
  });
});

describe('a 5,000-page tree (NFR-02)', () => {
  it('builds the model and its rows quickly', () => {
    const folders: TreeSpecNode[] = Array.from({ length: 50 }, (_, f) => ({
      kind: 'plainFolder',
      name: `area-${String(f).padStart(2, '0')}`,
      children: Array.from({ length: 100 }, (_unused, p) => ({
        kind: 'page',
        name: `page-${p}.md`,
        title: `Page ${f}.${p}`,
        status: p % 37 === 0 ? 'M' : null,
      })),
    }));
    const snap = buildTreeSnapshotFromSpec({ docsRoot: 'docs', title: 'Docs', children: folders });
    const start = performance.now();
    const m = new TreeModel(snap, opts({ collapsed: {} }));
    const rows = m.rows();
    const elapsed = performance.now() - start;
    expect(rows).toHaveLength(1 + 50 + 5000);
    expect(rows.filter((r) => r.changeDot)).toHaveLength(50);
    expect(elapsed).toBeLessThan(500);
    const filtered = new TreeModel(snap, opts({ filter: 'page 7.1' })).rows();
    expect(filtered.filter((r) => r.kind === 'page').length).toBeGreaterThan(0);
  });
});
