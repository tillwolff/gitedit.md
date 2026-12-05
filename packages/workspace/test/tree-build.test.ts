import { describe, expect, it } from 'vitest';
import type { GitStatusLetter } from '@gitedit/git';
import {
  applyTreePatch,
  buildTree,
  buildTreeSnapshotFromSpec,
  diffTrees,
  flattenTree,
  labelCollator,
  resolveConfig,
  revealPath,
  nodeIdForPath,
  breadcrumbsFor,
  migrateCollapsed,
  detectAgentFiles,
  type FlattenOptions,
  type PageMeta,
  type RepoConfigInput,
  type TreeInputFile,
  type TreeSnapshot,
} from '../src/index';
import { PAGE_TREE_FIXTURE } from './fixture';

// --- the PageTree board's data (design-specs/PageTree.md §8) as files + metadata --------------------------------

const BOARD: [path: string, title: string | null, status?: GitStatusLetter][] = [
  ['docs/README.md', 'Platform docs'],
  ['docs/getting-started.md', 'Getting started'],
  ['docs/architecture/README.md', 'Architecture'],
  ['docs/architecture/diagrams/overview.drawio.svg', null],
  ['docs/architecture/backend.md', 'Backend services', 'M'],
  ['docs/architecture/data-model.md', 'Data model', 'A'],
  ['docs/architecture/web-client.md', 'Web client'],
  ['docs/guides/deploy.assets/pipeline.png', null, 'A'],
  ['docs/guides/deploy.md', 'Deploy to production', 'M'],
  ['docs/guides/local-development.md', 'Local development'],
  ['docs/guides/testing.md', 'Testing'],
  ['docs/runbooks/README.md', 'Runbooks'],
  ['docs/runbooks/database-failover.md', 'Database failover'],
  ['docs/runbooks/incident-response.md', 'Incident response'],
  ['docs/adr/0001-record-architecture-decisions.md', 'Record architecture decisions'],
  ['docs/adr/0002-use-postgres-for-events.md', 'Use Postgres for events'],
  ['docs/glossary.md', 'Glossary'],
  // outside the docs root: never in the tree
  ['README.md', 'acme/platform'],
  ['apps/web/src/main.ts', null],
];

const meta = (title: string | null, extra: Partial<PageMeta> = {}): PageMeta => ({
  title,
  titleSource: title === null ? null : 'frontmatter',
  description: null,
  order: null,
  draft: false,
  ...extra,
});

function boardInput(): { files: TreeInputFile[]; metas: Map<string, PageMeta> } {
  const files: TreeInputFile[] = [];
  const metas = new Map<string, PageMeta>();
  for (const [path, title, status] of BOARD) {
    files.push({ path, oid: status ? null : `oid-${path}`, status: status ?? null });
    if (path.endsWith('.md')) metas.set(path, meta(title));
  }
  return { files, metas };
}

const docsConfig = (extra: RepoConfigInput = {}, overrides = {}) =>
  resolveConfig({ spaces: [{ name: 'Docs', root: 'docs' }], ...extra } as RepoConfigInput, overrides);

function boardTree(): TreeSnapshot {
  const { files, metas } = boardInput();
  return buildTree(files, metas, docsConfig(), new Map());
}

const base: FlattenOptions = { labels: 'title', showAssets: false, collapsed: { 'docs/runbooks/': true, 'docs/adr/': true } };
const fmt = (tree: TreeSnapshot, o: FlattenOptions) =>
  flattenTree(tree, o).map(
    (r) =>
      `${' '.repeat(r.depth * 2)}${r.hasChildren ? (r.expanded ? 'v' : '>') : '.'} [${r.kind}] ${r.label}${r.status ? ` <${r.status}>` : ''}${r.changeDot ? ' (dot)' : ''}`,
  );

describe('buildTree: the PageTree board (design-specs/PageTree.md §4 rendered row sets)', () => {
  const tree = boardTree();

  it('default: titles, assets hidden — the 13 rows of the script output', () => {
    expect(fmt(tree, base)).toEqual([
      '. [home] Platform docs',
      '> [folder] adr',
      'v [folderpage] Architecture (dot)',
      '  . [page] Backend services <M>',
      '  . [page] Data model <A>',
      '  . [page] Web client',
      '. [page] Getting started',
      '. [page] Glossary',
      'v [folder] guides (dot)',
      '  . [page] Deploy to production <M>',
      '  . [page] Local development',
      '  . [page] Testing',
      '> [folderpage] Runbooks',
    ]);
    const rows = flattenTree(tree, base);
    expect(rows.map((r) => r.tooltip)).toEqual([
      'docs/README.md',
      'docs/adr/',
      'docs/architecture/README.md',
      'docs/architecture/backend.md',
      'docs/architecture/data-model.md',
      'docs/architecture/web-client.md',
      'docs/getting-started.md',
      'docs/glossary.md',
      'docs/guides/',
      'docs/guides/deploy.md',
      'docs/guides/local-development.md',
      'docs/guides/testing.md',
      'docs/runbooks/README.md',
    ]);
    expect(rows.map((r) => r.depth * 16 + 4)).toEqual([4, 4, 4, 20, 20, 20, 4, 4, 4, 20, 20, 20, 4]);
  });

  it('file names: sorted by file name, tooltips show titles', () => {
    const rows = flattenTree(tree, { ...base, labels: 'filename' });
    expect(rows.map((r) => r.label)).toEqual([
      'README.md',
      'adr',
      'architecture',
      'backend.md',
      'data-model.md',
      'web-client.md',
      'getting-started.md',
      'glossary.md',
      'guides',
      'deploy.md',
      'local-development.md',
      'testing.md',
      'runbooks',
    ]);
    expect(rows.find((r) => r.label === 'adr')?.tooltip).toBe('adr');
    expect(rows.map((r) => r.tooltip).slice(0, 4)).toEqual(['Platform docs', 'adr', 'Architecture', 'Backend services']);
  });

  it('titles + assets shown — 17 rows; "Deploy to production" before "deploy.assets", deploy.assets before deploy.md by name', () => {
    const rows = fmt(tree, { ...base, showAssets: true });
    expect(rows).toEqual([
      '. [home] Platform docs',
      '> [folder] adr',
      'v [folderpage] Architecture (dot)',
      '  . [page] Backend services <M>',
      '  . [page] Data model <A>',
      '  v [assetfolder] diagrams',
      '    . [asset] overview.drawio.svg',
      '  . [page] Web client',
      '. [page] Getting started',
      '. [page] Glossary',
      'v [folder] guides (dot)',
      '  . [page] Deploy to production <M>',
      '  v [assetfolder] deploy.assets (dot)',
      '    . [asset] pipeline.png <A>',
      '  . [page] Local development',
      '  . [page] Testing',
      '> [folderpage] Runbooks',
    ]);
    const byName = flattenTree(tree, { ...base, showAssets: true, labels: 'filename' }).map((r) => r.label);
    expect(byName.indexOf('deploy.assets')).toBeLessThan(byName.indexOf('deploy.md'));
    expect(labelCollator.compare('Deploy to production', 'deploy.assets')).toBeLessThan(0);
    const pipeline = flattenTree(tree, { ...base, showAssets: true }).find((r) => r.label === 'pipeline.png');
    expect(pipeline?.tooltip).toBe('docs/guides/deploy.assets/pipeline.png');
    expect(pipeline?.depth).toBe(2);
  });

  it('filters by title and path, force-expanding parents', () => {
    expect(fmt(tree, { ...base, filter: 'deploy' })).toEqual(['v [folder] guides (dot)', '  . [page] Deploy to production <M>']);
    expect(fmt(tree, { ...base, filter: 'incident' })).toEqual(['v [folderpage] Runbooks', '  . [page] Incident response']);
    expect(fmt(tree, { ...base, filter: 'xyz' })).toEqual([]);
    // path match: "adr/0002" matches only the path
    expect(fmt(tree, { ...base, filter: 'adr/0002' })).toEqual(['v [folder] adr', '  . [page] Use Postgres for events']);
  });

  it('matches the hand-written spec snapshot (kinds, titles, child order, aggregates, owner pages)', () => {
    const spec = buildTreeSnapshotFromSpec(PAGE_TREE_FIXTURE);
    expect([...tree.nodes.keys()].sort()).toEqual([...spec.nodes.keys()].sort());
    for (const [id, s] of spec.nodes) {
      const n = tree.nodes.get(id)!;
      expect({ id, kind: n.kind, title: n.title, pagePath: n.pagePath, children: n.children, status: n.status, changes: n.descendantChanges }).toEqual({
        id,
        kind: s.kind,
        title: s.title,
        pagePath: s.pagePath,
        children: s.children,
        status: s.status,
        changes: s.descendantChanges,
      });
    }
    expect(tree.nodes.get('docs/guides/deploy.assets/')?.ownerPage).toBe('docs/guides/deploy.md');
    expect(tree.pageCount).toBe(spec.pageCount);
    expect(tree.pageCount).toBe(15);
    expect(tree.titlesComplete).toBe(true);
  });

  it('counts the footer: 4 changes in 3 pages (assets count toward their page)', () => {
    expect(tree.changes).toEqual({ changeCount: 4, pageCount: 3 });
  });

  it('only shows files under the docs root', () => {
    expect(tree.nodes.has('README.md')).toBe(false);
    expect([...tree.nodes.keys()].every((id) => id === '/' || id.startsWith('docs/'))).toBe(true);
  });
});

// --- REQUIREMENTS §3 folder page resolution rules -------------------------------------------------------------

function treeOf(paths: (string | [string, string | null, Partial<PageMeta>?])[], extra: RepoConfigInput = {}, orderFiles = new Map<string, string[]>()) {
  const files: TreeInputFile[] = [];
  const metas = new Map<string, PageMeta>();
  for (const p of paths) {
    const [path, title, m] = typeof p === 'string' ? [p, null, undefined] : p;
    files.push({ path, oid: 'x', status: null });
    if (/\.(md|markdown)$/i.test(path)) metas.set(path, meta(title, m));
  }
  return buildTree(
    files,
    metas,
    resolveConfig({ spaces: [{ name: 'Docs', root: '' }], include: ['**/*.md', '**/*.markdown', '**/*.drawio*'], ...extra } as RepoConfigInput),
    orderFiles,
  );
}

describe('folder page resolution (REQUIREMENTS §3)', () => {
  it('matches folder-page files case-insensitively', () => {
    for (const name of ['README.md', 'readme.md', 'Readme.md', 'INDEX.md']) {
      const t = treeOf([`guide/${name}`, 'guide/a.md']);
      const n = t.nodes.get('guide/')!;
      expect(n.kind).toBe('folderPage');
      expect(n.pagePath).toBe(`guide/${name}`);
      expect(n.children.title).toEqual(['guide/a.md']);
    }
  });

  it('README.md wins over index.md, with a warning; neither is listed as a child', () => {
    const t = treeOf([['t/README.md', 'Templates'], 't/index.md', 't/how-to.md']);
    const n = t.nodes.get('t/')!;
    expect(n.pagePath).toBe('t/README.md');
    expect(n.title).toBe('Templates');
    expect(n.children.title).toEqual(['t/how-to.md']);
    expect(n.warnings).toEqual([expect.objectContaining({ code: 'multiple-folder-page-files', related: ['t/index.md'] })]);
    expect(n.warnings[0]?.fix?.request).toEqual({ kind: 'rename', target: 't/index.md', renameFile: true });
    expect(t.nodes.has('t/index.md')).toBe(false);
  });

  it('uses the configured list in order (e.g. _index.md first)', () => {
    const t = treeOf(['s/_index.md', 's/README.md', 's/x.md'], { pages: { folderPageFiles: ['_index.md', 'README.md'] } } as RepoConfigInput);
    expect(t.nodes.get('s/')?.pagePath).toBe('s/_index.md');
    expect(t.nodes.get('s/')?.children.title).toEqual(['s/x.md']);
    const plain = treeOf(['s/index.md', 's/x.md'], { pages: { folderPageFiles: ['README.md'] } } as RepoConfigInput);
    expect(plain.nodes.get('s/')?.kind).toBe('plainFolder');
    expect(plain.nodes.get('s/')?.children.title).toContain('s/index.md');
  });

  it('shows foo.md and foo/README.md both, with a warning and a fix action on each', () => {
    const t = treeOf([['ex.md', 'Examples overview'], ['ex/README.md', 'Examples'], 'ex/a.md']);
    expect(t.nodes.get('/')?.children.title).toEqual(['ex/', 'ex.md']);
    const folder = t.nodes.get('ex/')!;
    const page = t.nodes.get('ex.md')!;
    expect(folder.warnings.map((w) => w.code)).toEqual(['page-and-folder-page']);
    expect(page.warnings.map((w) => w.code)).toEqual(['page-and-folder-page']);
    expect(page.warnings[0]?.related).toEqual(['ex/README.md']);
    expect(folder.warnings[0]?.fix).toEqual({ label: 'Rename ex.md…', request: { kind: 'rename', target: 'ex.md', renameFile: true } });
    // a plain folder next to foo.md is not a conflict (REQUIREMENTS names foo/README.md)
    const plain = treeOf(['g.md', 'g/a.md']);
    expect(plain.nodes.get('g/')?.warnings).toEqual([]);
  });

  it('the docs root README is the home page; without one the root is a plain folder titled by the space', () => {
    const t = treeOf([['README.md', 'Home'], 'a.md']);
    expect(t.nodes.get('/')).toMatchObject({ kind: 'folderPage', pagePath: 'README.md', title: 'Home' });
    expect(t.nodes.get('/')?.children.title).toEqual(['a.md']);
    const plain = treeOf(['a.md']);
    expect(plain.nodes.get('/')).toMatchObject({ kind: 'plainFolder', pagePath: null, title: 'Docs' });
  });

  it('kinds: asset folders hold no Markdown; plain folders hold pages deeper down; Q-12 owner for foo/foo.assets', () => {
    const t = treeOf([['a/README.md', 'A'], 'a/a.assets/x.png', 'a/img/sub/y.png', 'p/q/r.md', 'm/n.assets/z.pdf', 'm/n.md']);
    expect(t.nodes.get('a/img/')?.kind).toBe('assetFolder');
    expect(t.nodes.get('a/img/sub/')?.kind).toBe('assetFolder');
    expect(t.nodes.get('a/img/sub/y.png')?.kind).toBe('asset');
    expect(t.nodes.get('p/')?.kind).toBe('plainFolder');
    expect(t.nodes.get('a/a.assets/')?.ownerPage).toBe('a/README.md');
    expect(t.nodes.get('m/n.assets/')?.ownerPage).toBe('m/n.md');
    expect(t.nodes.get('m/n.assets/z.pdf')?.ownerPage).toBe('m/n.md');
    expect(t.nodes.get('a/img/')?.ownerPage).toBeUndefined();
  });

  it('applies include/exclude globs; assets with known extensions always count; other files never appear', () => {
    const t = treeOf(['a.md', 'b.markdown', 'c.ts', 'd.png', '_drafts/x.md', 'node_modules/p/README.md', '.order'], {
      exclude: ['**/node_modules/**', '_drafts/**'],
      include: ['**/*.md'],
    } as RepoConfigInput);
    expect(t.nodes.get('/')?.children.filename).toEqual(['a.md', 'd.png']);
  });
});

describe('titles (FR-TREE-03)', () => {
  it('uses the metadata title, else the file name; pending without metadata', () => {
    const files: TreeInputFile[] = [
      { path: 'a.md', oid: 'x', status: null },
      { path: 'page with spaces.md', oid: 'y', status: null },
      { path: 'c.md', oid: 'z', status: null },
    ];
    const metas = new Map<string, PageMeta>([
      ['a.md', meta('Alpha')],
      ['page with spaces.md', meta(null)],
    ]);
    const t = buildTree(files, metas, resolveConfig(null), new Map());
    expect(t.nodes.get('a.md')).toMatchObject({ title: 'Alpha', titleSource: 'frontmatter' });
    expect(t.nodes.get('page with spaces.md')).toMatchObject({ title: 'page with spaces', titleSource: 'filename' });
    expect(t.nodes.get('c.md')).toMatchObject({ title: 'c', titleSource: 'pending' });
    expect(t.titlesComplete).toBe(false);
  });

  // Regression: a refresh after a change of a page (Sync, changes put back with both versions) publishes a first
  // snapshot before it read the page again; the page showed its file name meanwhile, also in what the app said about it
  // ("Your edit of getting-started overlaps a change made since").
  it('a page whose metadata is read again keeps its title from the previous snapshot meanwhile', () => {
    const files: TreeInputFile[] = [
      { path: 'docs/README.md', oid: 'r1', status: null },
      { path: 'docs/getting-started.md', oid: 'g1', status: null },
      { path: 'docs/new.md', oid: 'n1', status: 'A' },
    ];
    const config = resolveConfig({ spaces: [{ name: 'Docs', root: 'docs' }] } as RepoConfigInput);
    const read = new Map<string, PageMeta>([
      ['docs/README.md', meta('Platform docs', { description: 'All of it' })],
      ['docs/getting-started.md', meta('Getting started', { draft: true, description: 'Set up' })],
      ['docs/new.md', meta('New notes')],
    ]);
    const before = buildTree(files, read, config, new Map());
    // Both pages changed: no metadata for their new content yet; a new page has none either.
    const changed: TreeInputFile[] = [
      { path: 'docs/README.md', oid: 'r2', status: 'M' },
      { path: 'docs/getting-started.md', oid: 'g2', status: 'U' },
      { path: 'docs/other.md', oid: 'o1', status: 'A' },
    ];
    const partial = buildTree(changed, new Map(), config, new Map(), { previous: before });
    expect(partial.nodes.get('docs/getting-started.md')).toMatchObject({
      title: 'Getting started',
      titleSource: 'pending',
      draft: true,
      description: 'Set up',
    });
    expect(partial.nodes.get('/')).toMatchObject({ title: 'Platform docs', titleSource: 'pending', description: 'All of it' });
    expect(partial.nodes.get('docs/other.md')).toMatchObject({ title: 'other', titleSource: 'pending' });
    expect(partial.titlesComplete).toBe(false);
    // Read again: what the page says now wins, also no title at all.
    const done = buildTree(changed, new Map([['docs/getting-started.md', meta(null)]]), config, new Map(), { previous: partial });
    expect(done.nodes.get('docs/getting-started.md')).toMatchObject({ title: 'getting-started', titleSource: 'filename', draft: false, description: null });
  });

  it('folder page titles come from their README; plain folders use their name', () => {
    const t = treeOf([['x/README.md', 'Ex'], 'y/a.md', 'x/README.md'.replace('README', 'b')]);
    expect(t.nodes.get('x/')?.title).toBe('Ex');
    expect(t.nodes.get('y/')?.title).toBe('y');
  });

  it('drafts and descriptions come from front matter (FR-TREE-14, folder index)', () => {
    const t = treeOf([['a.md', 'A', { draft: true, description: 'About A' }]]);
    expect(t.nodes.get('a.md')).toMatchObject({ draft: true, description: 'About A' });
  });
});

describe('order (FR-TREE-04)', () => {
  it('alphabetical: one numeric, case- and accent-insensitive collator; folders and pages mixed', () => {
    const t = treeOf([['10-z.md', 'Step 10'], ['2-b.md', 'Step 2'], 'Beta/x.md', ['alpha.md', 'alpha'], ['Écrire.md', 'Écrire'], ['e.md', 'Eagle']]);
    expect(t.nodes.get('/')?.children.title).toEqual(['alpha.md', 'Beta/', 'e.md', 'Écrire.md', '2-b.md', '10-z.md']);
    expect(t.nodes.get('/')?.children.filename).toEqual(['2-b.md', '10-z.md', 'alpha.md', 'Beta/', 'e.md', 'Écrire.md']);
  });

  it('front matter order with a configurable key; unordered entries follow alphabetically', () => {
    const t = treeOf(
      [
        ['b.md', 'B', { order: 2 }],
        ['a.md', 'A'],
        ['c.md', 'C', { order: 1 }],
        ['d/README.md', 'D', { order: 0 }],
        ['e.md', 'E', { order: 1 }],
      ],
      { pages: { order: 'frontmatter', orderKey: 'sidebar_position' } } as RepoConfigInput,
    );
    const root = t.nodes.get('/')!;
    expect(root.children.title).toEqual(['d/', 'c.md', 'e.md', 'b.md', 'a.md']);
    expect(root.order).toBe('frontmatter');
    expect(root.warnings.map((w) => w.code)).toEqual(['order-conflict']);
  });

  it('.order files (Azure DevOps format): listed first, unlisted appended alphabetically, foo matches foo.md and foo/', () => {
    const order = new Map([['sg', ['writing', 'links', 'examples', 'templates', 'links']]]);
    const t = treeOf(
      [
        ['sg/index.md', 'Style guide'],
        ['sg/writing.md', 'Writing pages'],
        ['sg/links.md', 'Links'],
        ['sg/examples.md', 'Examples overview'],
        ['sg/examples/README.md', 'Examples'],
        ['sg/templates/README.md', 'Templates'],
        ['sg/zeta.md', 'Zeta'],
        ['sg/alpha.md', 'Alpha'],
        'sg/writing.assets/h.png',
      ],
      { pages: { order: 'orderFile' } } as RepoConfigInput,
      order,
    );
    const sg = t.nodes.get('sg/')!;
    expect(sg.children.title).toEqual([
      'sg/writing.md',
      'sg/links.md',
      'sg/examples.md',
      'sg/examples/',
      'sg/templates/',
      'sg/alpha.md',
      'sg/writing.assets/',
      'sg/zeta.md',
    ]);
    expect(sg.order).toBe('orderFile');
    expect(sg.warnings.map((w) => w.code)).toContain('order-conflict');
    // folders without an order file stay alphabetical
    expect(t.nodes.get('sg/examples/')?.order).toBe('alphabetical');
  });
});

describe('git status badges (FR-TREE-10) and structural warnings (FR-TREE-15)', () => {
  it('aggregates page and asset changes separately; hidden asset changes do not bubble', () => {
    const files: TreeInputFile[] = [
      { path: 'g/a.md', oid: 'x', status: null },
      { path: 'g/a.assets/p.png', oid: null, status: 'A' },
      { path: 'h/b.md', oid: null, status: 'M' },
    ];
    const t = buildTree(
      files,
      new Map([
        ['g/a.md', meta('A')],
        ['h/b.md', meta('B')],
      ]),
      resolveConfig(null),
      new Map(),
    );
    expect(t.nodes.get('g/')?.descendantChanges).toEqual({ pages: false, assets: true });
    expect(t.nodes.get('h/')?.descendantChanges).toEqual({ pages: true, assets: false });
    const rows = (showAssets: boolean) =>
      flattenTree(t, { labels: 'title', showAssets, collapsed: {} })
        .filter((r) => r.changeDot)
        .map((r) => r.id);
    expect(rows(false)).toEqual(['h/']);
    expect(rows(true)).toEqual(['g/', 'g/a.assets/', 'h/']);
    expect(t.changes).toEqual({ changeCount: 2, pageCount: 2 });
  });

  it('deleted files are not shown but counted', () => {
    const t = buildTree(
      [
        { path: 'a.md', oid: 'x', status: null },
        { path: 'gone.md', oid: null, status: 'D', deleted: true },
      ],
      new Map([['a.md', meta('A')]]),
      resolveConfig(null),
      new Map(),
    );
    expect(t.nodes.has('gone.md')).toBe(false);
    expect(t.changes).toEqual({ changeCount: 1, pageCount: 1 });
  });

  it('warns about invalid names, case clashes and long paths', () => {
    const t = treeOf(['CON.md', 'notes .md', 'Glossary.md', 'glossary.md', 'Guides/a.md', 'guides/b.md', `${'x'.repeat(220)}.md`]);
    const codes = (id: string) => t.nodes.get(id)?.warnings.map((w) => w.code);
    expect(codes('CON.md')).toEqual(['invalid-name']);
    expect(t.nodes.get('CON.md')?.warnings[0]?.message).toContain('reserved name on Windows');
    expect(codes('notes .md')).toEqual([]); // the space is inside the name; only trailing dots/spaces matter
    expect(codes('Glossary.md')).toEqual(['case-clash']);
    expect(codes('glossary.md')).toEqual(['case-clash']);
    expect(t.nodes.get('Glossary.md')?.warnings[0]?.related).toEqual(['glossary.md']);
    expect(codes('Guides/')).toEqual(['case-clash']);
    expect(codes(`${'x'.repeat(220)}.md`)).toEqual(['path-too-long']);
    const trailing = treeOf(['dir./a.md']);
    expect(trailing.nodes.get('dir./')?.warnings.map((w) => w.code)).toEqual(['invalid-name']);
  });
});

describe('snapshots and patches', () => {
  it('an unchanged rebuild returns the previous snapshot; a title change shares every other node', () => {
    const { files, metas } = boardInput();
    const config = docsConfig();
    const a = buildTree(files, metas, config, new Map());
    expect(buildTree(files, metas, config, new Map(), { previous: a })).toBe(a);
    const m2 = new Map(metas);
    m2.set('docs/guides/testing.md', meta('Testing guide'));
    const b = buildTree(files, m2, config, new Map(), { previous: a });
    expect(b.version).toBe(a.version + 1);
    expect(b.nodes.get('docs/glossary.md')).toBe(a.nodes.get('docs/glossary.md'));
    expect(b.nodes.get('docs/guides/testing.md')).not.toBe(a.nodes.get('docs/guides/testing.md'));
    const patch = diffTrees(a, b);
    expect(patch.upserts.map((n) => n.id)).toEqual(['docs/guides/testing.md']);
    expect(patch.removals).toEqual([]);
    const applied = applyTreePatch(a, patch);
    expect(applied.nodes.get('docs/guides/testing.md')?.title).toBe('Testing guide');
    expect([...applied.nodes.keys()].sort()).toEqual([...b.nodes.keys()].sort());
  });

  it('patches carry removals, new nodes and changed parents', () => {
    const { files, metas } = boardInput();
    const config = docsConfig();
    const a = buildTree(files, metas, config, new Map());
    const b = buildTree(
      files.filter((f) => f.path !== 'docs/glossary.md'),
      metas,
      config,
      new Map(),
      { previous: a },
    );
    const p = diffTrees(a, b);
    expect(p.removals).toEqual(['docs/glossary.md']);
    expect(p.upserts.map((n) => n.id)).toEqual(['/']);
    expect(applyTreePatch(a, p).nodes.get('/')?.children.title).not.toContain('docs/glossary.md');
  });
});

describe('navigation helpers (FR-TREE-13)', () => {
  const tree = boardTree();
  it('maps paths to nodes, reveals with ancestors, builds breadcrumbs', () => {
    expect(nodeIdForPath(tree, 'docs/guides/deploy.md')).toBe('docs/guides/deploy.md');
    expect(nodeIdForPath(tree, 'docs/runbooks/README.md')).toBe('docs/runbooks/');
    expect(nodeIdForPath(tree, 'docs/guides')).toBe('docs/guides/');
    expect(nodeIdForPath(tree, 'docs/README.md')).toBe('/');
    expect(nodeIdForPath(tree, 'docs/nope.md')).toBeNull();
    expect(revealPath(tree, 'docs/runbooks/incident-response.md')).toEqual({
      nodeId: 'docs/runbooks/incident-response.md',
      expand: ['docs/runbooks/'],
      needsAssets: false,
    });
    expect(revealPath(tree, 'docs/guides/deploy.assets/pipeline.png')?.needsAssets).toBe(true);
    expect(breadcrumbsFor(tree, 'docs/guides/deploy.md').map((b) => `${b.kind}:${b.label}`)).toEqual([
      'home:Platform docs',
      'folder:guides',
      'page:Deploy to production',
    ]);
  });

  it('migrates collapsed flags across leaf → folder page conversions and drops removed nodes', () => {
    const t = treeOf([['a/README.md', 'A'], 'a/b.md']);
    expect(migrateCollapsed({ 'a.md': true, 'gone/': true, 'a/': false }, t)).toEqual({ 'a/': true });
  });
});

describe('agent files (FR-AI-03)', () => {
  it('finds AGENTS.md, CLAUDE.md, GEMINI.md, .cursor/rules and copilot instructions anywhere', () => {
    const files = [
      'AGENTS.md',
      'apps/web/CLAUDE.md',
      '.cursor/rules/style.mdc',
      '.github/copilot-instructions.md',
      'GEMINI.md',
      'docs/agents.md',
      'docs/x.md',
      '.cursor/other.md',
    ].map((path) => ({
      path,
      status: null,
    }));
    expect(detectAgentFiles(files, 'docs').map((a) => `${a.kind}:${a.path}:${a.insideDocsRoot}`)).toEqual([
      'agents:AGENTS.md:false',
      'gemini:GEMINI.md:false',
      'copilot:.github/copilot-instructions.md:false',
      'agents:docs/agents.md:true',
      'cursor-rules:.cursor/rules/style.mdc:false',
      'claude:apps/web/CLAUDE.md:false',
    ]);
  });

  it('keeps AGENTS.md, CLAUDE.md, GEMINI.md and tool rules out of the page tree, but not a lower-case agents.md page', () => {
    const t = treeOf([
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      'guide/CLAUDE.md',
      'guide/intro.md',
      '.github/copilot-instructions.md',
      '.cursor/rules/style.md',
      'agents.md',
    ]);
    expect(
      [...t.nodes.values()]
        .filter((n) => n.parentId !== null)
        .map((n) => n.id)
        .sort(),
    ).toEqual(['agents.md', 'guide/', 'guide/intro.md']);
  });
});
