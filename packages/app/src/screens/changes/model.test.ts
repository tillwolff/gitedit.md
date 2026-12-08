import { describe, expect, it } from 'vitest';
import { buildTreeSnapshotFromSpec } from '@gitedit/workspace';
import type { ChangeEntry, ChangesView } from '../../services/types';
import { changesTree, changesTreeRows, commitCheckRequest, commitChecksSummary, listLabel, type ChangesTreeNode } from './model';

/** Changes board "Show as" / "Names" (FR-GIT-01): the tree view and the label modes of the Changes panel. */

const page = (path: string, title: string, o: Partial<ChangeEntry> = {}): ChangeEntry => ({
  path,
  displayPath: path.replace(/^docs\//, ''),
  title,
  isAsset: false,
  pagePath: path,
  status: 'M',
  ...o,
});
const asset = (path: string, owner: string): ChangeEntry => ({
  path,
  displayPath: `${path.replace(/^docs\//, '').replace(/[^/]+$/, '')}`,
  title: path.replace(/^.*\//, ''),
  isAsset: true,
  pagePath: owner,
  status: 'A',
  sizeBytes: 84 * 1024,
});

const tree = buildTreeSnapshotFromSpec({
  docsRoot: 'docs',
  title: 'Platform docs',
  children: [
    {
      kind: 'folderPage',
      name: 'architecture',
      title: 'Architecture',
      children: [
        { kind: 'page', name: 'backend.md', title: 'Backend services' },
        { kind: 'page', name: 'data-model.md', title: 'Data model' },
      ],
    },
    {
      kind: 'plainFolder',
      name: 'guides',
      children: [
        { kind: 'page', name: 'deploy.md', title: 'Deploy to production' },
        { kind: 'assetFolder', name: 'deploy.assets', ownerPage: 'docs/guides/deploy.md', children: [{ kind: 'asset', name: 'pipeline.png' }] },
        { kind: 'page', name: 'testing.md', title: 'Testing' },
      ],
    },
  ],
});

/** `label [kind] → entry` per row, indented by depth. */
const shape = (nodes: readonly ChangesTreeNode[]) =>
  changesTreeRows(nodes, new Set()).map((r) => `${'  '.repeat(r.depth)}${r.node.label} [${r.node.kind}]${r.node.entry ? ` → ${r.node.entry.path}` : ''}`);

describe('changesTree', () => {
  const entries = [
    page('docs/guides/testing.md', 'Testing'),
    page('docs/architecture/data-model.md', 'Data model', { status: 'A' }),
    asset('docs/guides/deploy.assets/pipeline.png', 'docs/guides/deploy.md'),
    page('docs/guides/deploy.md', 'Deploy to production'),
    page('docs/architecture/backend.md', 'Backend services'),
  ];

  it('puts the files in their folders with the page tree’s folder kinds, titles and order', () => {
    expect(shape(changesTree(entries, tree, 'title'))).toEqual([
      'Architecture [folder-page]',
      '  Backend services [page] → docs/architecture/backend.md',
      '  Data model [page] → docs/architecture/data-model.md',
      'guides [folder]',
      '  Deploy to production [page] → docs/guides/deploy.md',
      '  deploy.assets [asset-folder]',
      '    pipeline.png [asset] → docs/guides/deploy.assets/pipeline.png',
      '  Testing [page] → docs/guides/testing.md',
    ]);
  });

  it('labels by file name with the title as tooltip, and by title with the path as tooltip', () => {
    const byName = changesTree(entries, tree, 'filename');
    expect(byName.map((n) => [n.label, n.tooltip])).toEqual([
      ['architecture', 'Architecture'],
      ['guides', 'guides'],
    ]);
    expect(byName[0]!.children.map((n) => [n.label, n.tooltip])).toEqual([
      ['backend.md', 'Backend services'],
      ['data-model.md', 'Data model'],
    ]);
    const byTitle = changesTree(entries, tree, 'title');
    expect(byTitle[0]!.tooltip).toBe('architecture/');
    expect(byTitle[0]!.children[0]!.tooltip).toBe('architecture/backend.md');
  });

  it('shows a folder page’s README change on the folder row and the docs-root README as the home row, first', () => {
    const rows = changesTree(
      [page('docs/guides/testing.md', 'Testing'), page('docs/architecture/README.md', 'Architecture'), page('docs/README.md', 'Platform docs')],
      tree,
      'title',
    );
    expect(shape(rows)).toEqual([
      'Platform docs [home] → docs/README.md',
      'Architecture [folder-page] → docs/architecture/README.md',
      'guides [folder]',
      '  Testing [page] → docs/guides/testing.md',
    ]);
  });

  it('keeps files the tree does not have (deleted, outside the docs root) under their folders, after the known ones', () => {
    const rows = changesTree(
      [
        page('docs/guides/old.md', 'Old guide', { status: 'D' }),
        page('docs/guides/testing.md', 'Testing'),
        page('docs/runbooks/rollback.md', 'Rollback', { status: 'D' }),
        page('.gitedit.yml', '.gitedit.yml', { displayPath: '.gitedit.yml', pagePath: null, isAsset: true }),
      ],
      tree,
      'title',
    );
    expect(shape(rows)).toEqual([
      'guides [folder]',
      '  Testing [page] → docs/guides/testing.md',
      '  Old guide [page] → docs/guides/old.md',
      '.gitedit.yml [asset] → .gitedit.yml',
      'runbooks [folder]',
      '  Rollback [page] → docs/runbooks/rollback.md',
    ]);
  });

  it('works without a page tree (folders by path) and shows renames as old → new', () => {
    const rows = changesTree([page('docs/guides/deploy-prod.md', 'Deploy', { status: 'R', oldPath: 'docs/guides/deploy.md' })], null, 'title');
    expect(shape(rows)).toEqual(['docs [folder]', '  guides [folder]', '    Deploy [page] → docs/guides/deploy-prod.md']);
    expect(rows[0]!.children[0]!.children[0]!.tooltip).toBe('docs/guides/deploy.md → docs/guides/deploy-prod.md');
  });

  it('hides the rows of a collapsed folder', () => {
    const nodes = changesTree(entries, tree, 'title');
    const rows = changesTreeRows(nodes, new Set(['docs/guides/']));
    expect(rows.map((r) => [r.node.label, r.depth, r.hasChildren, r.open])).toEqual([
      ['Architecture', 0, true, true],
      ['Backend services', 1, false, false],
      ['Data model', 1, false, false],
      ['guides', 0, true, false],
    ]);
  });
});

describe('listLabel', () => {
  it('shows the title over the path, or the file name over its folder', () => {
    const e = page('docs/guides/deploy.md', 'Deploy to production');
    expect(listLabel(e, 'title')).toEqual({ label: 'Deploy to production', path: 'guides/deploy.md', tooltip: 'guides/deploy.md' });
    expect(listLabel(e, 'filename')).toEqual({ label: 'deploy.md', path: 'guides/', tooltip: 'Deploy to production' });
    expect(listLabel(page('docs/index.md', 'Home'), 'filename')).toEqual({ label: 'index.md', path: '', tooltip: 'Home' });
  });

  it('keeps the asset folder as the path, and renames as old → new', () => {
    const a = asset('docs/guides/deploy.assets/pipeline.png', 'docs/guides/deploy.md');
    expect(listLabel(a, 'title')).toEqual({ label: 'pipeline.png', path: 'guides/deploy.assets/', tooltip: 'guides/deploy.assets/pipeline.png' });
    expect(listLabel(a, 'filename')).toEqual({ label: 'pipeline.png', path: 'guides/deploy.assets/', tooltip: 'pipeline.png' });
    const r = page('docs/guides/deploy-prod.md', 'Deploy', { status: 'R', oldPath: 'docs/guides/deploy.md' });
    expect(listLabel(r, 'filename')).toEqual({ label: 'deploy-prod.md', path: 'guides/deploy.md → guides/deploy-prod.md', tooltip: 'Deploy' });
  });
});

describe('the summary before a commit (F32, D-55)', () => {
  const MERGE = { kind: 'merge', id: 'm', oursLabel: 'main', theirsLabel: 'feature', startedByGitEdit: true } as const;
  const view = (staged: readonly ChangeEntry[], unstaged: readonly ChangeEntry[] = [], conflicted: readonly ChangeEntry[] = []): ChangesView => ({
    groups: { staged, unstaged, conflicted },
    summary: { changeCount: 0, pageCount: 0 },
  });

  it('checks the staged files as staged, or with nothing staged every change as it is, without deletions and assets', () => {
    const changes = view(
      [page('docs/b.md', 'B'), page('docs/gone.md', 'Gone', { status: 'D' }), asset('docs/b.assets/x.png', 'docs/b.md'), page('docs/a.md', 'A')],
      [page('docs/c.md', 'C')],
    );
    expect(commitCheckRequest(changes, null)).toEqual({ paths: ['docs/a.md', 'docs/b.md'], staged: true });
    expect(commitCheckRequest(view([], [page('docs/c.md', 'C')], [page('docs/d.md', 'D')]), null)).toEqual({
      paths: ['docs/c.md', 'docs/d.md'],
      staged: false,
    });
    // During a merge the conflicted files are the merge's, not the commit's.
    expect(commitCheckRequest(view([], [page('docs/c.md', 'C')], [page('docs/d.md', 'D')]), MERGE)).toEqual({ paths: ['docs/c.md'], staged: false });
    expect(commitCheckRequest(view([page('docs/gone.md', 'Gone', { status: 'D' })]), null)).toBeNull();
    expect(commitCheckRequest(view([]), null)).toBeNull();
    expect(commitCheckRequest(null, null)).toBeNull();
  });

  it('names secrets, conflicts, links and spelling, and counts the rest', () => {
    const p = (...rules: string[]) => rules.map((rule) => ({ rule }) as never);
    expect(commitChecksSummary(p('link/broken-internal', 'link/missing-image', 'safety/secret'))).toBe('1 possible secret and 2 broken links');
    expect(commitChecksSummary(p('safety/conflict-marker', 'spelling/misspelled', 'terms/glossary', 'a11y/image-alt'))).toBe(
      '1 unresolved conflict, 2 spelling problems and 1 other problem',
    );
    expect(commitChecksSummary(p('structure/heading-skip', 'leftovers/placeholder'))).toBe('2 problems');
    expect(commitChecksSummary(p('safety/secret', 'safety/secret'))).toBe('2 possible secrets');
    expect(commitChecksSummary([])).toBe('no problems');
  });
});
