import { describe, expect, it } from 'vitest';
import { buildSourceMap, parse } from '@gitedit/markdown';
import {
  DEFAULT_REPO_CONFIG,
  assetFileName,
  assetsLosingLastReference,
  createLinkIndex,
  assetFolderFor,
  buildTreeSnapshotFromSpec,
  pageAssetMoves,
  pageLocalAssets,
  planAssetPath,
  pastedImageName,
  unusedAssets,
  withCollisionSuffix,
  type AssetNameInput,
  type AssetStrategy,
  type RepoConfig,
} from '../src/index';
import { PAGE_TREE_FIXTURE } from './fixture';

type Assets = RepoConfig['assets'];
const cfg = (strategy: AssetStrategy, extra: Partial<Assets> = {}): Assets => ({ ...DEFAULT_REPO_CONFIG.assets, strategy, ...extra });
const now = new Date(2026, 8, 26, 14, 32);
const input = (o: Partial<AssetNameInput> = {}): AssetNameInput => ({
  page: 'docs/guides/deploy.md',
  docsRoot: 'docs',
  originalName: 'screenshot.png',
  ext: 'png',
  now,
  contentHash: 'ab12cd34ef56'.padEnd(64, '0'),
  isFolderPage: false,
  ...o,
});
const none = () => false;

describe('asset strategies (REQUIREMENTS §9 table)', () => {
  it.each<[AssetStrategy, string]>([
    ['same-folder', 'docs/guides/screenshot.png'],
    ['page-assets-folder', 'docs/guides/deploy.assets/screenshot.png'],
    ['folder-assets', 'docs/guides/assets/screenshot.png'],
    ['root-assets', 'docs/assets/screenshot.png'],
    ['root-assets-mirrored', 'docs/assets/guides/deploy/screenshot.png'],
    ['custom', 'docs/_media/guides/deploy/screenshot.png'],
  ])('%s → %s', (strategy, path) => {
    expect(planAssetPath(cfg(strategy), input(), 1000, 'Screenshot', none).path).toBe(path);
  });

  it('uses the folder name as {pageName} for folder pages (Q-12)', () => {
    const i = input({ page: 'docs/guides/foo/README.md', isFolderPage: true });
    expect(assetFolderFor(cfg('page-assets-folder'), i)).toBe('docs/guides/foo/foo.assets');
    expect(assetFolderFor(cfg('root-assets-mirrored'), i)).toBe('docs/assets/guides/foo');
    expect(assetFolderFor(cfg('same-folder'), i)).toBe('docs/guides/foo');
  });

  it('expands every template variable, including full-path custom templates', () => {
    const custom = cfg('custom', { customPath: '{docsRoot}/_media/{pageDir}/{pageName}/{date}-{hash:6}-{slug}.{ext}' });
    expect(planAssetPath(custom, input({ originalName: 'Screenshot 2026-09-26 at 14.32.png' }), 10, '', none).path).toBe(
      'docs/_media/docs/guides/deploy/2026-09-26-ab12cd-screenshot-2026-09-26-at-1432.png',
    );
    const named = cfg('page-assets-folder', { fileName: '{name}.{ext}' });
    expect(assetFileName(named, input({ originalName: 'Diagram: v2?.drawio.svg', ext: 'drawio.svg' }), none)).toBe('Diagram- v2-.drawio.svg');
    expect(assetFileName(cfg('page-assets-folder'), input({ originalName: 'Screenshot 2026-09-26 at 14.32.png' }), none)).toBe(
      'screenshot-2026-09-26-at-1432.png',
    );
  });

  it('names pasted screenshots readably and resolves collisions with -1, -2 (FR-ASSET-03)', () => {
    expect(pastedImageName(now)).toBe('image-2026-09-26-1432.png');
    const pasted = input({ originalName: null });
    const taken = new Set(['docs/guides/deploy.assets/image-2026-09-26-1432.png', 'docs/guides/deploy.assets/image-2026-09-26-1432-1.png']);
    expect(assetFileName(cfg('page-assets-folder'), pasted, (p) => taken.has(p))).toBe('image-2026-09-26-1432-2.png');
    expect(withCollisionSuffix('overview.drawio.svg', 3)).toBe('overview-3.drawio.svg');
    // content-addressed names are reused, not suffixed
    const hashed = cfg('root-assets', { fileName: '{hash:8}.{ext}' });
    const planned = planAssetPath(hashed, input(), 10, '', (p) => p === 'docs/assets/ab12cd34.png');
    expect(planned).toMatchObject({ path: 'docs/assets/ab12cd34.png', existing: true });
  });

  it('builds relative Markdown links, images vs attachments (FR-ASSET-10), folder creation and size warnings', () => {
    const img = planAssetPath(cfg('root-assets'), input({ originalName: 'My shot (1).png' }), 2_000_000, 'Pipeline [v2]', none);
    expect(img.link).toBe('../assets/my-shot-1.png');
    expect(img.markdown).toBe('![Pipeline \\[v2\\]](../assets/my-shot-1.png)');
    expect(img.oversize).toBe(true);
    expect(img.createsFolder).toBe('docs/assets');
    const pdf = planAssetPath(cfg('page-assets-folder', { fileName: '{name}.{ext}' }), input({ originalName: 'Run book.pdf', ext: 'pdf' }), 10, '', none);
    expect(pdf.markdown).toBe('[Run book.pdf](deploy.assets/Run%20book.pdf)');
    expect(pdf.oversize).toBe(false);
    const same = planAssetPath(cfg('same-folder'), input(), 10, 'x', none);
    expect(same).toMatchObject({ link: 'screenshot.png', createsFolder: null });
  });
});

describe('page-local assets travel with their page (FR-ASSET-07)', () => {
  const tree = buildTreeSnapshotFromSpec(PAGE_TREE_FIXTURE);

  it('page-assets-folder: the whole folder', () => {
    expect(pageLocalAssets('docs/guides/deploy.md', tree, cfg('page-assets-folder'), () => [])).toEqual(['docs/guides/deploy.assets/pipeline.png']);
    expect(
      pageAssetMoves(
        'docs/guides/deploy.md',
        'docs/guides/deploy/README.md',
        { oldIsFolderPage: false, newIsFolderPage: true },
        tree,
        cfg('page-assets-folder'),
        () => [],
      ),
    ).toEqual([{ from: 'docs/guides/deploy.assets', to: 'docs/guides/deploy/deploy.assets', folder: true, files: ['docs/guides/deploy.assets/pipeline.png'] }]);
  });

  it('shared folders: only assets no other page references', () => {
    const spec = {
      docsRoot: 'docs',
      title: 'Docs',
      children: [
        {
          kind: 'plainFolder' as const,
          name: 'guides',
          children: [
            { kind: 'page' as const, name: 'deploy.md' },
            { kind: 'page' as const, name: 'setup.md' },
            { kind: 'asset' as const, name: 'own.png' },
            { kind: 'asset' as const, name: 'shared.png' },
            { kind: 'asset' as const, name: 'unused.png' },
          ],
        },
      ],
    };
    const t = buildTreeSnapshotFromSpec(spec);
    const refs: Record<string, string[]> = {
      'docs/guides/own.png': ['docs/guides/deploy.md'],
      'docs/guides/shared.png': ['docs/guides/deploy.md', 'docs/guides/setup.md'],
    };
    expect(pageLocalAssets('docs/guides/deploy.md', t, cfg('same-folder'), (a) => refs[a] ?? [])).toEqual(['docs/guides/own.png']);
    expect(
      pageAssetMoves(
        'docs/guides/deploy.md',
        'docs/runbooks/deploy.md',
        { oldIsFolderPage: false, newIsFolderPage: false },
        t,
        cfg('same-folder'),
        (a) => refs[a] ?? [],
      ),
    ).toEqual([{ from: 'docs/guides/own.png', to: 'docs/runbooks/own.png', folder: false, files: ['docs/guides/own.png'] }]);
    expect(pageLocalAssets('docs/guides/deploy.md', t, cfg('root-assets'), (a) => refs[a] ?? [])).toEqual([]);
    expect(pageLocalAssets('docs/guides/deploy.md', t, cfg('root-assets-mirrored'), (a) => refs[a] ?? [])).toEqual([]);
  });
});

describe('removing the last reference offers to delete the asset (FR-ASSET-08)', () => {
  it('lists assets no other page references any more', () => {
    const map = (t: string) => buildSourceMap(parse(t, { rawSyntax: 'none' }));
    const ix = createLinkIndex();
    ix.update('docs/guides/deploy.md', map('![a](deploy.assets/a.png) ![b](deploy.assets/b.png) <img src="shared.png"> [p](setup.md)\n'));
    ix.update('docs/guides/setup.md', map('![s](shared.png)\n'));
    ix.setFiles([
      'docs/guides/deploy.md',
      'docs/guides/setup.md',
      'docs/guides/deploy.assets/a.png',
      'docs/guides/deploy.assets/b.png',
      'docs/guides/shared.png',
    ]);
    ix.setComplete(true);
    expect(assetsLosingLastReference(ix, 'docs/guides/deploy.md', map('![b](deploy.assets/b.png)\n'))).toEqual(['docs/guides/deploy.assets/a.png']);
    expect(assetsLosingLastReference(ix, 'docs/guides/deploy.md', map('nothing\n'))).toEqual([
      'docs/guides/deploy.assets/a.png',
      'docs/guides/deploy.assets/b.png',
    ]);
  });
});

describe('find unused assets (FR-ASSET-09)', () => {
  it('lists assets in scope that no page links to, once the index is complete', () => {
    const t = buildTreeSnapshotFromSpec({
      docsRoot: 'docs',
      title: 'Docs',
      children: [
        {
          kind: 'plainFolder' as const,
          name: 'guides',
          children: [
            { kind: 'page' as const, name: 'deploy.md' },
            { kind: 'asset' as const, name: 'used.png' },
            { kind: 'asset' as const, name: 'Cased.png' },
            { kind: 'asset' as const, name: 'unused.pdf' },
          ],
        },
        { kind: 'asset' as const, name: 'orphan.svg' },
      ],
    });
    const ix = createLinkIndex();
    ix.update('docs/guides/deploy.md', buildSourceMap(parse('![u](used.png) ![c](cased.png)\n', { rawSyntax: 'none' })));
    ix.setFiles([...t.nodes.values()].filter((n) => n.kind === 'asset' || n.kind === 'page').map((n) => n.path));
    expect(unusedAssets(t, ix)).toEqual([]);
    ix.setComplete(true);
    // a case-mismatched link still counts as a use (it is reported as a broken link instead, Q-17)
    expect(unusedAssets(t, ix)).toEqual(['docs/guides/unused.pdf', 'docs/orphan.svg']);
    expect(unusedAssets(t, ix, 'docs/guides')).toEqual(['docs/guides/unused.pdf']);
  });
});
