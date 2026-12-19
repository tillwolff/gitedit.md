import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPO_CONFIG,
  createMemoryFileSystem,
  docsRootLabel,
  loadResolvedConfig,
  mergeWithDefaults,
  normalizeRoot,
  parseRepoConfig,
  resolveConfigText,
  setSpacesInConfigText,
} from '../src/index';

/** The fixture repo's `.gitedit/config.yml` (tools/fixture-repo), REQUIREMENTS §12 in full. */
const FIXTURE_CONFIG = `# GitEdit.md repository settings. See REQUIREMENTS.md section 12.
version: 1

spaces:
  - name: Platform docs
    root: docs

exclude: ["**/node_modules/**", "docs/_drafts/**"]

pages:
  folderPageFiles: [README.md, index.md]   # first match wins
  titleSource: frontmatter-h1-filename
  treeLabel: title
  order: orderFile                         # folders without a .order file sort alphabetically
  orderFile: .order
  templatesDir: .gitedit/templates

assets:
  strategy: page-assets-folder
  pageAssetsDir: "{pageName}.assets"
  rootAssetsDir: assets
  fileName: "{slug}.{ext}"
  pasteImageFormat: png
  maxImageWidth: 2000
  warnSizeKB: 1024

diagrams:
  defaultFormat: drawio.png
  exportPage: 0

markdown:
  bullet: "-"
  emphasis: "_"
  strong: "**"
  headingStyle: atx
  lineWrap: preserve
  frontMatterSchema: .gitedit/frontmatter.schema.json

git:
  protectedBranches: [main]
  branchPrefix: docs/
  commitTemplate: "docs: {summary}"
  pullStrategy: rebase

ai:
  llmsTxt: { enabled: true, path: llms.txt, full: false }
`;

describe('.gitedit/config.yml (REQUIREMENTS §12)', () => {
  it('reads the full example without diagnostics', () => {
    const r = resolveConfigText(FIXTURE_CONFIG);
    expect(r.diagnostics).toEqual([]);
    expect(r.fileExists).toBe(true);
    expect(r.space).toEqual({ name: 'Platform docs', root: 'docs' });
    expect(r.docsRootSource).toBe('shared');
    expect(r.repo.exclude).toEqual(['**/node_modules/**', 'docs/_drafts/**']);
    expect(r.repo.pages.order).toBe('orderFile');
    expect(r.repo.include).toEqual(DEFAULT_REPO_CONFIG.include);
    expect(r.repo.pages.orderKey).toBe('order');
    expect(r.repo.ai.llmsTxt).toEqual({ enabled: true, path: 'llms.txt', full: false });
  });

  it('reads the diagram export options and drops invalid ones (FR-DIO-09)', () => {
    const r = resolveConfigText('diagrams:\n  transparent: true\n  svgTheme: auto\n  border: 8\n');
    expect(r.diagnostics).toEqual([]);
    expect(r.repo.diagrams).toEqual({ defaultFormat: 'drawio.png', exportPage: 0, transparent: true, svgTheme: 'auto', border: 8 });
    const bad = resolveConfigText('diagrams:\n  svgTheme: system\n  border: -2\n');
    expect(bad.repo.diagrams).toEqual(DEFAULT_REPO_CONFIG.diagrams);
    expect(bad.diagnostics.map((d) => d.pointer)).toEqual(['/diagrams/svgTheme', '/diagrams/border']);
  });

  it('has a default for every key and works without a file', () => {
    const r = resolveConfigText(null);
    expect(r.repo).toEqual(DEFAULT_REPO_CONFIG);
    // FR-DIO-03: new diagrams are .drawio.png unless the repo says otherwise; images show the first page (FR-DIO-07).
    expect(r.repo.diagrams).toEqual({ defaultFormat: 'drawio.png', exportPage: 0, transparent: false, svgTheme: 'light', border: 0 });
    expect(r.fileExists).toBe(false);
    expect(r.space).toEqual({ name: 'Docs', root: '' });
    expect(r.docsRootSource).toBe('default');
    expect(resolveConfigText('').repo).toEqual(DEFAULT_REPO_CONFIG);
    expect(resolveConfigText('# only comments\n').diagnostics).toEqual([]);
  });

  it('turns invalid values into warnings with line numbers and keeps the defaults', () => {
    const text =
      'version: 2\npages:\n  order: random\n  treeLabel: filename\nassets:\n  strategy: s3\n  maxImageWidth: -5\nmarkdown:\n  lineWrap: 80\n  bullet: "#"\nspaces:\n  - name: A\n    root: ../outside\n  - root: docs/\nunknown: 1\n';
    const { input, diagnostics } = parseRepoConfig(text);
    expect(input).not.toBeNull();
    const byPointer = Object.fromEntries(diagnostics.map((d) => [d.pointer, d]));
    expect(byPointer['/version']).toMatchObject({ severity: 'warning', line: 1 });
    expect(byPointer['/pages/order']).toMatchObject({ severity: 'warning', line: 3 });
    expect(byPointer['/assets/strategy']).toMatchObject({ severity: 'warning', line: 6 });
    expect(byPointer['/assets/maxImageWidth']).toMatchObject({ severity: 'warning', line: 7 });
    expect(byPointer['/markdown/bullet']).toMatchObject({ severity: 'warning', line: 10 });
    expect(byPointer['/spaces/0/root']).toMatchObject({ severity: 'warning', line: 13 });
    expect(byPointer['/unknown']).toMatchObject({ severity: 'info', line: 15 });
    const r = resolveConfigText(text);
    expect(r.repo.pages.order).toBe('alphabetical');
    expect(r.repo.pages.treeLabel).toBe('filename');
    expect(r.repo.assets.strategy).toBe('page-assets-folder');
    expect(r.repo.assets.maxImageWidth).toBe(2000);
    expect(r.repo.markdown.lineWrap).toBe(80);
    expect(r.repo.markdown.bullet).toBe('-');
    expect(r.repo.spaces).toEqual([{ name: 'docs', root: 'docs' }]);
    expect(r.repo.version).toBe(1);
  });

  it('reports YAML syntax errors as errors and falls back to the defaults', () => {
    const r = resolveConfigText('spaces: [\n  - broken\npages: {\n');
    expect(r.diagnostics[0]).toMatchObject({ severity: 'error' });
    expect(r.diagnostics[0]?.line).toBeGreaterThan(0);
    expect(r.repo).toEqual(DEFAULT_REPO_CONFIG);
    expect(resolveConfigText('- a list\n').diagnostics[0]).toMatchObject({ severity: 'error', message: expect.stringContaining('mapping') });
    expect(resolveConfigText('a: 1\na: 2\n').diagnostics[0]).toMatchObject({ severity: 'error' });
  });

  it('never evaluates: tags and aliases are data', () => {
    const r = resolveConfigText('pages: &p\n  order: frontmatter\nx: *p\ny: !!js/function "function(){}"\n');
    expect(r.repo.pages.order).toBe('frontmatter');
    expect(r.diagnostics.some((d) => d.pointer === '/x')).toBe(true);
  });

  it('layers user overrides: docs root and tree labels only (FR-REPO-06, FR-TREE-03)', () => {
    const r = resolveConfigText(FIXTURE_CONFIG, { docsRoot: 'handbook/', treeLabel: 'filename' });
    expect(r.space).toEqual({ name: 'Platform docs', root: 'handbook' });
    expect(r.docsRootSource).toBe('local');
    expect(r.treeLabel).toBe('filename');
    expect(r.repo.pages.treeLabel).toBe('title');
    expect(r.repo.assets.strategy).toBe('page-assets-folder'); // content conventions stay with the repo
    const spaces = resolveConfigText('spaces:\n  - name: Docs\n    root: docs\n  - name: ADRs\n    root: adr\n', { space: 'ADRs' });
    expect(spaces.space).toEqual({ name: 'ADRs', root: 'adr' });
    expect(resolveConfigText('spaces:\n  - name: Docs\n    root: docs\n', { space: 'Missing' }).space.root).toBe('docs');
  });

  it('normalizes docs roots and labels them', () => {
    expect(normalizeRoot('./docs/')).toBe('docs');
    expect(normalizeRoot('/docs')).toBe('docs');
    expect(normalizeRoot('.')).toBe('');
    expect(normalizeRoot('../x')).toBeNull();
    expect(docsRootLabel('')).toBe('repo root');
    expect(docsRootLabel('docs/adr')).toBe('docs/adr/');
  });

  it('keeps the existing mergeWithDefaults contract', () => {
    const bad = mergeWithDefaults({ pages: { folderPageFiles: 'README.md' } } as never);
    expect(bad.config.pages.folderPageFiles).toEqual(['README.md', 'index.md']);
    expect(bad.diagnostics).toEqual([expect.objectContaining({ severity: 'warning', pointer: '/pages/folderPageFiles' })]);
  });

  it('loads through the file system (missing file → defaults)', async () => {
    const fs = createMemoryFileSystem({ '.gitedit/config.yml': FIXTURE_CONFIG });
    expect((await loadResolvedConfig(fs)).space.root).toBe('docs');
    expect((await loadResolvedConfig(createMemoryFileSystem())).fileExists).toBe(false);
  });
});

describe('setSpacesInConfigText (Setup "For everyone", FR-REPO-06)', () => {
  it('creates the file content', () => {
    const text = setSpacesInConfigText(null, [{ name: 'Docs', root: 'docs' }]);
    expect(text).toBe('version: 1\n\nspaces:\n  - name: Docs\n    root: docs\n');
    expect(resolveConfigText(text).space).toEqual({ name: 'Docs', root: 'docs' });
    expect(setSpacesInConfigText(null, [{ name: 'Docs', root: '' }])).toContain('root: ""');
  });

  it('replaces an existing block list and keeps every other byte (comments included)', () => {
    const next = setSpacesInConfigText(FIXTURE_CONFIG, [
      { name: 'Docs', root: 'docs' },
      { name: 'ADRs: decisions', root: 'adr/' },
    ]);
    const before = FIXTURE_CONFIG.split('spaces:\n')[0]!;
    const after = FIXTURE_CONFIG.slice(FIXTURE_CONFIG.indexOf('\nexclude:'));
    expect(next.startsWith(`${before}spaces:\n  - name: Docs\n    root: docs\n  - name: "ADRs: decisions"\n    root: adr\n`)).toBe(true);
    expect(next.endsWith(after)).toBe(true);
    expect(resolveConfigText(next).repo.spaces).toEqual([
      { name: 'Docs', root: 'docs' },
      { name: 'ADRs: decisions', root: 'adr' },
    ]);
  });

  it('replaces a flow list in place, inserts after version, or before the first key', () => {
    expect(setSpacesInConfigText('spaces: [{ name: A, root: a }]  # c\nx: 1\n', [{ name: 'B', root: 'b' }])).toBe(
      'spaces: [{ name: B, root: b }]  # c\nx: 1\n',
    );
    expect(setSpacesInConfigText('version: 1  # v\npages:\n  order: alphabetical\n', [{ name: 'Docs', root: 'docs' }])).toBe(
      'version: 1  # v\n\nspaces:\n  - name: Docs\n    root: docs\n\npages:\n  order: alphabetical\n',
    );
    expect(setSpacesInConfigText('# header\npages:\n  order: alphabetical\n', [{ name: 'Docs', root: 'docs' }])).toBe(
      '# header\nspaces:\n  - name: Docs\n    root: docs\n\npages:\n  order: alphabetical\n',
    );
    const crlf = setSpacesInConfigText('version: 1\r\nspaces:\r\n  - name: A\r\n    root: a\r\nx: 1\r\n', [{ name: 'B', root: 'b' }]);
    expect(crlf).toBe('version: 1\r\nspaces:\r\n  - name: B\r\n    root: b\r\nx: 1\r\n');
  });

  it('refuses to edit invalid YAML and invalid roots', () => {
    expect(() => setSpacesInConfigText('a: [\n', [{ name: 'D', root: 'docs' }])).toThrowError(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => setSpacesInConfigText(null, [{ name: 'D', root: '../x' }])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
