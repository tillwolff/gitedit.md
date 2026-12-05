import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPO_CONFIG,
  applyTreePatch,
  buildTreeSnapshotFromSpec,
  createEchoRegistry,
  flattenTree,
  mergeWithDefaults,
  parseOrderFile,
  pastedImageName,
  resolveConfig,
  type FlattenOptions,
} from '../src/index';
import { PAGE_TREE_FIXTURE } from './fixture';

const tree = buildTreeSnapshotFromSpec(PAGE_TREE_FIXTURE);
const base: FlattenOptions = { labels: 'title', showAssets: false, collapsed: { 'docs/runbooks/': true, 'docs/adr/': true } };
const fmt = (o: FlattenOptions) =>
  flattenTree(tree, o).map(
    (r) =>
      `${' '.repeat(r.depth * 2)}${r.hasChildren ? (r.expanded ? 'v' : '>') : '.'} [${r.kind}] ${r.label}${r.status ? ` <${r.status}>` : ''}${r.changeDot ? ' (dot)' : ''}`,
  );

describe('config', () => {
  it('merges partial configs over the defaults', () => {
    const { config, diagnostics } = mergeWithDefaults({ spaces: [{ name: 'Docs', root: 'docs' }], assets: { strategy: 'same-folder' }, extra: 1 } as never);
    expect(config.spaces).toEqual([{ name: 'Docs', root: 'docs' }]);
    expect(config.assets.strategy).toBe('same-folder');
    expect(config.assets.fileName).toBe(DEFAULT_REPO_CONFIG.assets.fileName);
    expect(diagnostics).toContainEqual(expect.objectContaining({ pointer: '/extra', severity: 'info' }));
    const bad = mergeWithDefaults({ pages: { folderPageFiles: 'README.md' } } as never);
    expect(bad.config.pages.folderPageFiles).toEqual(['README.md', 'index.md']);
    expect(bad.diagnostics[0]?.severity).toBe('warning');
  });

  it('applies user overrides for docs root and tree labels only', () => {
    const r = resolveConfig({ spaces: [{ name: 'Docs', root: 'docs' }] }, { docsRoot: 'handbook', treeLabel: 'filename' });
    expect(r.space).toEqual({ name: 'Docs', root: 'handbook' });
    expect(r.treeLabel).toBe('filename');
    expect(resolveConfig(null).space.root).toBe('');
  });
});

describe('flattenTree (PageTree.md §4 row sets)', () => {
  it('default: titles, assets hidden, no filter - 13 rows', () => {
    expect(fmt(base)).toEqual([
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
  });

  it('file names mode sorts by file name and swaps tooltips', () => {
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
    expect(rows.find((r) => r.label === 'backend.md')?.tooltip).toBe('Backend services');
    expect(flattenTree(tree, base).find((r) => r.label === 'Backend services')?.tooltip).toBe('docs/architecture/backend.md');
  });

  it('titles + assets shown - 17 rows, asset ordering by label', () => {
    const rows = fmt({ ...base, showAssets: true });
    expect(rows).toHaveLength(17);
    expect(rows).toContain('  v [assetfolder] deploy.assets (dot)');
    expect(rows.indexOf('  . [page] Deploy to production <M>')).toBeLessThan(rows.indexOf('  v [assetfolder] deploy.assets (dot)'));
    const byName = flattenTree(tree, { ...base, showAssets: true, labels: 'filename' }).map((r) => r.label);
    expect(byName.indexOf('deploy.assets')).toBeLessThan(byName.indexOf('deploy.md'));
  });

  it('filters by title and path and force-expands parents', () => {
    expect(fmt({ ...base, filter: 'deploy' })).toEqual(['v [folder] guides (dot)', '  . [page] Deploy to production <M>']);
    expect(fmt({ ...base, filter: 'incident' })).toEqual(['v [folderpage] Runbooks', '  . [page] Incident response']);
    expect(fmt({ ...base, filter: 'xyz' })).toEqual([]);
  });
});

describe('tree patches and helpers', () => {
  it('applies patches with structural sharing', () => {
    const node = tree.nodes.get('docs/glossary.md')!;
    const next = applyTreePatch(tree, { fromVersion: 1, toVersion: 2, upserts: [{ ...node, status: 'M' }], removals: [] });
    expect(next.nodes.get('docs/glossary.md')?.status).toBe('M');
    expect(next.nodes.get('docs/getting-started.md')).toBe(tree.nodes.get('docs/getting-started.md'));
    expect(() => applyTreePatch(tree, { fromVersion: 7, toVersion: 8, upserts: [], removals: [] })).toThrowError(
      expect.objectContaining({ code: 'STALE_PLAN' }),
    );
  });

  it('parses .order files and names pasted images', () => {
    expect(parseOrderFile('# comment\nintro\n\nsetup\n')).toEqual(['intro', 'setup']);
    expect(pastedImageName(new Date(2026, 8, 26, 14, 32))).toBe('image-2026-09-26-1432.png');
  });

  it('suppresses own echoes while they last; another hash in between ends them (slow-disk audit, D-36)', () => {
    let t = 0;
    const echoes = createEchoRegistry(() => t);
    echoes.expect('docs/a.md', 'h1', 100);
    expect(echoes.consume('docs/a.md', 'h1')).toBe(true);
    expect(echoes.consume('docs/a.md', 'h1')).toBe(true); // the same write reported once more
    expect(echoes.consume('docs/a.md', 'h2')).toBe(false); // someone else wrote after it
    expect(echoes.consume('docs/a.md', 'h1')).toBe(false); // its bytes coming back are a change
    // A write in flight outlives other hashes and its lifetime; its lifetime starts when it is settled.
    echoes.expect('docs/c.md', 'w', Infinity);
    expect(echoes.consume('docs/c.md', 'old')).toBe(false);
    t = 10_000;
    expect(echoes.consume('docs/c.md', 'w')).toBe(true);
    echoes.settle('docs/c.md', 'w', 100);
    t = 10_200;
    expect(echoes.consume('docs/c.md', 'w')).toBe(false);
    echoes.expect('docs/b.md', 'x', 100);
    t = 10_400;
    expect(echoes.consume('docs/b.md', 'x')).toBe(false);
  });
});
