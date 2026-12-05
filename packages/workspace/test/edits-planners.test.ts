import { describe, expect, it } from 'vitest';
import { applyEdits, decode, type TextEdit } from '@gitedit/text';
import { createMemoryFileSystem, createMemoryGitRepo, type FileOp, type WorkspaceEdit } from '../src/index';
import { createHarness, type Harness } from './edits-harness';
import { docsRepo, PNG } from './edits-fixture';

async function harness(extra: Record<string, string | Uint8Array> = {}, caps: { caseSensitive?: boolean } = {}): Promise<Harness> {
  const fs = createMemoryFileSystem({ ...docsRepo(), ...extra }, caps);
  const git = createMemoryGitRepo(fs);
  await git.commitAll('initial');
  return createHarness({ fs, git });
}

const opsOf = (e: WorkspaceEdit) => e.ops.map((o) => (o.op === 'move' ? `move ${o.from} -> ${o.to}` : `${o.op} ${o.path}`));
const editOf = (e: WorkspaceEdit, path: string) => e.ops.find((o): o is Extract<FileOp, { op: 'edit' }> => o.op === 'edit' && o.path === path);
const createOf = (e: WorkspaceEdit, path: string) => e.ops.find((o): o is Extract<FileOp, { op: 'create' }> => o.op === 'create' && o.path === path);

/** The text a planned edit op produces (from the file's pre-move location). */
async function editedText(h: Harness, e: WorkspaceEdit, path: string, origin = path): Promise<string> {
  const op = editOf(e, path);
  if (!op) throw new Error(`no edit for ${path}: ${opsOf(e).join(', ')}`);
  const { text } = decode(await h.fs.readFile(origin));
  return applyEdits(text, op.edits as TextEdit[]);
}
const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe('create page / child page / README (FR-TREE-02, FR-TREE-06, FR-UX-02)', () => {
  it('creates a page with a slug file name and a free name on collision', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Local setup' });
    expect(opsOf(e)).toEqual(['create docs/guides/local-setup.md']);
    expect(text(createOf(e, 'docs/guides/local-setup.md')!.bytes)).toBe('# Local setup\n');
    expect(e).toMatchObject({
      label: 'Create "Local setup"',
      message: 'Created "Local setup"',
      resultPath: 'docs/guides/local-setup.md',
      needsConfirmation: false,
    });
    const again = await h.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Setup' });
    expect(opsOf(again)).toEqual(['create docs/guides/setup-1.md']);
    await expect(h.plan({ kind: 'createPage', folder: 'docs/guides', title: 'X', fileName: 'setup.md' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(h.plan({ kind: 'createPage', folder: 'docs/guides', title: 'X', fileName: 'Setup.md' })).rejects.toMatchObject({ code: 'CASE_CLASH' });
    await expect(h.plan({ kind: 'createPage', folder: 'docs/guides', title: 'X', fileName: 'con.md' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.plan({ kind: 'createPage', folder: 'docs/guides/setup.md', title: 'X' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('fills templates with {{title}}, {{date}} and {{author}} (YAML-safe in front matter)', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'createPage', folder: 'docs/runbooks', title: 'Database: failover', template: 'runbook' });
    expect(text(createOf(e, 'docs/runbooks/database-failover.md')!.bytes)).toBe(
      '---\ntitle: "Database: failover"\nowner: Maria Keller\n---\n\n# Database: failover\n\nCreated 2026-09-26. {{unknown}}\n',
    );
    await expect(h.plan({ kind: 'createPage', folder: 'docs', title: 'X', template: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('adds a child to a leaf page: foo.md → foo/README.md with its assets and links (FR-TREE-07, Q-12)', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Blue green' });
    expect(opsOf(e)).toEqual([
      'mkdir docs/guides/deploy',
      'move docs/guides/deploy.md -> docs/guides/deploy/README.md',
      'move docs/guides/deploy.assets -> docs/guides/deploy/deploy.assets',
      'create docs/guides/deploy/blue-green.md',
      'edit docs/README.md',
      'edit docs/glossary.md',
      'edit docs/guides/deploy/README.md',
      'edit docs/guides/setup.md',
      'edit docs/guides/testing.md',
      'edit docs/runbooks/incident-response.md',
    ]);
    expect(await editedText(h, e, 'docs/README.md')).toBe(
      '# Platform docs\n\n- [Deploy](guides/deploy/README.md)\n- ![Pipeline](guides/deploy/deploy.assets/pipeline.png)\n- [Runbooks](runbooks/)\n- [Setup](<guides/setup.md> "Setup")\n',
    );
    expect(await editedText(h, e, 'docs/glossary.md')).toContain('[d]: guides/deploy/README.md "Deploy"');
    // relative links inside the moved page are rebased; links into its own assets stay as written
    expect(await editedText(h, e, 'docs/guides/deploy/README.md', 'docs/guides/deploy.md')).toBe(
      '---\ntitle: Deploy to production\n---\n\n# Deploy\n\n![Pipeline](deploy.assets/pipeline.png)\n\nSee [setup](../setup.md) and [the glossary](../../glossary.md#glossary).\n',
    );
    expect(await editedText(h, e, 'docs/guides/setup.md')).toBe('# Local setup\n\nBack to [deploy](deploy/README.md#deploy).\n');
    // CRLF file: offsets are canonical; HTML src and angle-bracket links keep their style
    expect(await editedText(h, e, 'docs/guides/testing.md')).toBe(
      '# Testing\n\nSee <img src="deploy/deploy.assets/pipeline.png" alt="p"> and [Deploy](<deploy/README.md>).\nNo final newline',
    );
    expect(e.summary).toEqual({ files: 8, linksRewritten: 9, assetsMoved: 1 });
    expect(e).toMatchObject({ cause: 'createChild', needsConfirmation: true, resultPath: 'docs/guides/deploy/blue-green.md', index: 'git-mv' });
    expect(e.message).toBe('Added "Blue green" · 9 links in 6 files');
    expect(e.label).toBe('Make "Deploy to production" a folder page and add "Blue green"');
    expect(e.files.find((f) => f.path === 'docs/guides/deploy/README.md')).toMatchObject({ change: 'move', from: 'docs/guides/deploy.md', linksRewritten: 2 });
  });

  it('adds a child to a folder page without conversion, and creates a README for a plain folder', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'createChildPage', parentPage: 'docs/runbooks/README.md', title: 'Failover' });
    expect(opsOf(e)).toEqual(['create docs/runbooks/failover.md']);
    const r = await h.plan({ kind: 'createFolderReadme', folder: 'docs/guides' });
    expect(opsOf(r)).toEqual(['create docs/guides/README.md']);
    expect(text(createOf(r, 'docs/guides/README.md')!.bytes)).toBe('# guides\n');
    expect(r).toMatchObject({ message: 'Created guides/README.md', resultPath: 'docs/guides/README.md', summary: { linksRewritten: 0 } });
    await expect(h.plan({ kind: 'createFolderReadme', folder: 'docs/runbooks' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });
});

describe('rename (Q-14) and move (FR-TREE-05, FR-TREE-09, FR-LINK-02)', () => {
  it('title mode renames the title: front matter, H1, or a new H1', async () => {
    const h = await harness({ 'docs/guides/notes.md': 'Just text.\n' });
    const fm = await h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newTitle: 'Ship it: prod' });
    expect(opsOf(fm)).toEqual(['edit docs/guides/deploy.md']);
    expect(await editedText(h, fm, 'docs/guides/deploy.md')).toContain("---\ntitle: 'Ship it: prod'\n---\n\n# Deploy\n");
    const h1 = await h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newTitle: 'Set *up*' });
    expect(await editedText(h, h1, 'docs/guides/setup.md')).toBe('# Set \\*up\\*\n\nBack to [deploy](deploy.md#deploy).\n');
    const none = await h.plan({ kind: 'rename', target: 'docs/guides/notes.md', newTitle: 'Notes' });
    expect(await editedText(h, none, 'docs/guides/notes.md')).toBe('# Notes\n\nJust text.\n');
    expect(fm).toMatchObject({ label: 'Rename "Deploy to production" to "Ship it: prod"', needsConfirmation: false, resultPath: 'docs/guides/deploy.md' });
  });

  it('renames the file on request: page-local assets follow and links are rewritten', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newTitle: 'Release', renameFile: true });
    expect(opsOf(e)).toEqual([
      'move docs/guides/deploy.md -> docs/guides/release.md',
      'move docs/guides/deploy.assets -> docs/guides/release.assets',
      'edit docs/guides/release.md',
      'edit docs/README.md',
      'edit docs/glossary.md',
      'edit docs/guides/setup.md',
      'edit docs/guides/testing.md',
      'edit docs/runbooks/incident-response.md',
    ]);
    const self = await editedText(h, e, 'docs/guides/release.md', 'docs/guides/deploy.md');
    expect(self).toContain('title: Release');
    expect(self).toContain('![Pipeline](release.assets/pipeline.png)');
    expect(self).toContain('[setup](./setup.md)');
    expect(e.resultPath).toBe('docs/guides/release.md');
    await expect(h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'setup.md' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'deploy.md' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('renames a folder page: the folder moves and {pageName}.assets follows (Q-12)', async () => {
    const h = await harness({
      'docs/runbooks/runbooks.assets/flow.png': PNG,
      'docs/runbooks/README.md': '# Runbooks\n\n![f](runbooks.assets/flow.png) [i](incident-response.md)\n',
    });
    const e = await h.plan({ kind: 'rename', target: 'docs/runbooks/README.md', newFileName: 'operations' });
    expect(opsOf(e)).toEqual([
      'move docs/runbooks -> docs/operations',
      'move docs/operations/runbooks.assets -> docs/operations/operations.assets',
      'edit docs/README.md',
      'edit docs/glossary.md',
      'edit docs/operations/README.md',
    ]);
    expect(await editedText(h, e, 'docs/README.md')).toContain('- [Runbooks](operations/)');
    expect(await editedText(h, e, 'docs/glossary.md')).toContain('[hotfixes](operations/incident-response.md#hotfixes)');
    expect(await editedText(h, e, 'docs/operations/README.md', 'docs/runbooks/README.md')).toBe(
      '# Runbooks\n\n![f](operations.assets/flow.png) [i](incident-response.md)\n',
    );
    expect(e.resultPath).toBe('docs/operations/README.md');
  });

  it('moves a page with its assets to another folder; incoming links follow, its own links are rebased', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' });
    expect(opsOf(e)).toEqual([
      'move docs/guides/deploy.md -> docs/runbooks/deploy.md',
      'move docs/guides/deploy.assets -> docs/runbooks/deploy.assets',
      'edit docs/README.md',
      'edit docs/glossary.md',
      'edit docs/runbooks/deploy.md',
      'edit docs/guides/setup.md',
      'edit docs/guides/testing.md',
      'edit docs/runbooks/incident-response.md',
    ]);
    expect(await editedText(h, e, 'docs/runbooks/deploy.md', 'docs/guides/deploy.md')).toContain(
      'See [setup](../guides/setup.md) and [the glossary](../glossary.md#glossary).',
    );
    expect(await editedText(h, e, 'docs/runbooks/incident-response.md')).toBe(
      '# Incident response\n\n## Hotfixes\n\nSee [deploy](deploy.md) and [setup](/docs/guides/setup.md).\n',
    );
    expect(e).toMatchObject({ label: 'Move "Deploy to production" to runbooks/', resultPath: 'docs/runbooks/deploy.md', needsConfirmation: true });
    expect(e.message).toBe('Moved "Deploy to production" · 8 links in 6 files');
    await expect(h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/guides' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.plan({ kind: 'move', source: 'docs/runbooks/README.md', targetFolder: 'docs/runbooks' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('moves a folder (with children) and drops onto a leaf page (converted first)', async () => {
    const h = await harness();
    const folder = await h.plan({ kind: 'move', source: 'docs/runbooks', targetFolder: 'docs/guides' });
    expect(opsOf(folder).slice(0, 1)).toEqual(['move docs/runbooks -> docs/guides/runbooks']);
    expect(await editedText(h, folder, 'docs/guides/runbooks/incident-response.md', 'docs/runbooks/incident-response.md')).toBe(
      '# Incident response\n\n## Hotfixes\n\nSee [deploy](../deploy.md) and [setup](/docs/guides/setup.md).\n',
    );
    const onto = await h.plan({ kind: 'move', source: 'docs/glossary.md', targetFolder: 'docs/guides/setup.md' });
    expect(opsOf(onto).slice(0, 3)).toEqual([
      'mkdir docs/guides/setup',
      'move docs/guides/setup.md -> docs/guides/setup/README.md',
      'move docs/glossary.md -> docs/guides/setup/glossary.md',
    ]);
    expect(await editedText(h, onto, 'docs/guides/setup/glossary.md', 'docs/glossary.md')).toBe(
      '# Glossary\n\nSee [deploy][d] and [hotfixes](../../runbooks/incident-response.md#hotfixes).\n\n[d]: ../deploy.md "Deploy"\n',
    );
  });

  it('keeps .order files in step (orderFile mode) and positions with `before`', async () => {
    const h = await harness({
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\npages:\n  order: orderFile\n',
      'docs/guides/.order': '# custom\nsetup\ndeploy\ntesting\n',
      'docs/runbooks/.order': 'incident-response\n',
    });
    const e = await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks', before: 'incident-response' });
    expect(await editedText(h, e, 'docs/guides/.order')).toBe('# custom\nsetup\ntesting\n');
    expect(await editedText(h, e, 'docs/runbooks/.order')).toBe('deploy\nincident-response\n');
    const r = await h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newFileName: 'install.md' });
    expect(await editedText(h, r, 'docs/guides/.order')).toBe('# custom\ninstall\ndeploy\ntesting\n');
    const same = await h.plan({ kind: 'move', source: 'docs/guides/testing.md', targetFolder: 'docs/guides', before: 'setup' });
    expect(same.cause).toBe('reorder');
    expect(await editedText(h, same, 'docs/guides/.order')).toBe('# custom\ntesting\nsetup\ndeploy\n');
  });
});

describe('leaf ↔ folder page, duplicate, delete (FR-TREE-06..08, NFR-05)', () => {
  it('converts a folder page without children back to a leaf (FR-TREE-08)', async () => {
    const h = await harness({
      'docs/ops/README.md': '# Ops\n\n![x](ops.assets/x.png) [g](../glossary.md)\n',
      'docs/ops/ops.assets/x.png': PNG,
      'docs/ops/.order': '',
      'docs/links.md': '[folder](ops/) [readme](ops/README.md#top) [asset](ops/ops.assets/x.png)\n',
    });
    const e = await h.plan({ kind: 'toLeafPage', folderPage: 'docs/ops/README.md' });
    expect(opsOf(e)).toEqual([
      'move docs/ops/README.md -> docs/ops.md',
      'move docs/ops/ops.assets -> docs/ops.assets',
      'edit docs/links.md',
      'edit docs/ops.md',
      'delete docs/ops/.order',
      'rmdir docs/ops',
    ]);
    expect(await editedText(h, e, 'docs/ops.md', 'docs/ops/README.md')).toBe('# Ops\n\n![x](ops.assets/x.png) [g](glossary.md)\n');
    // links to the folder itself now point at the page (the folder is gone)
    expect(await editedText(h, e, 'docs/links.md')).toBe('[folder](ops.md) [readme](ops.md#top) [asset](ops.assets/x.png)\n');
    await expect(h.plan({ kind: 'toLeafPage', folderPage: 'docs/runbooks/README.md' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const to = await h.plan({ kind: 'toFolderPage', page: 'docs/guides/setup.md' });
    expect(opsOf(to).slice(0, 2)).toEqual(['mkdir docs/guides/setup', 'move docs/guides/setup.md -> docs/guides/setup/README.md']);
  });

  it('duplicates a page next to it with a "(copy)" title', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'duplicate', page: 'docs/guides/deploy.md' });
    expect(opsOf(e)).toEqual(['create docs/guides/deploy-copy.md']);
    const t = text(createOf(e, 'docs/guides/deploy-copy.md')!.bytes);
    expect(t).toContain('title: Deploy to production (copy)');
    expect(t).toContain('![Pipeline](deploy.assets/pipeline.png)');
    const folder = await h.plan({ kind: 'duplicate', page: 'docs/runbooks/README.md' });
    expect(text(createOf(folder, 'docs/runbooks-copy.md')!.bytes)).toBe('# Runbooks (copy)\n\n- [Incident response](runbooks/incident-response.md)\n');
  });

  it('deletes pages with their page-local assets and warns about links that break', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'delete', targets: ['docs/guides/deploy.md'] });
    expect(opsOf(e)).toEqual(['delete docs/guides/deploy.md', 'delete docs/guides/deploy.assets']);
    expect(e.needsConfirmation).toBe(true);
    expect(e.warnings).toEqual([
      expect.objectContaining({
        code: 'broken-links',
        paths: ['docs/README.md', 'docs/glossary.md', 'docs/guides/setup.md', 'docs/guides/testing.md', 'docs/runbooks/incident-response.md'],
      }),
    ]);
    const kids = await h.plan({ kind: 'delete', targets: ['docs/runbooks/incident-response.md'] });
    expect(kids.followUps).toEqual([{ label: 'Make "Runbooks" a single page', request: { kind: 'toLeafPage', folderPage: 'docs/runbooks/README.md' } }]);
    const folder = await h.plan({ kind: 'delete', targets: ['docs/runbooks', 'docs/runbooks/incident-response.md'] });
    expect(opsOf(folder)).toEqual(['delete docs/runbooks']);
    expect(folder.label).toBe('Delete "Runbooks"');
  });
});

describe('order, assets, config, restore', () => {
  it('reorder in an alphabetical repo writes .order and switches pages.order after confirmation (Q-15)', async () => {
    const h = await harness();
    const e = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['testing.md', 'deploy', 'setup'] });
    expect(opsOf(e)).toEqual(['create docs/guides/.order', 'edit .gitedit/config.yml']);
    expect(text(createOf(e, 'docs/guides/.order')!.bytes)).toBe('testing\ndeploy\nsetup\n');
    expect(await editedText(h, e, '.gitedit/config.yml')).toBe(
      'version: 1\n\nspaces:\n  - name: Docs\n    root: docs\n\npages:\n  order: orderFile   # keep\n',
    );
    expect(e.warnings.map((w) => w.code)).toEqual(['order-mode-change']);
    expect(e.needsConfirmation).toBe(true);
  });

  it('reorder in front matter mode writes the order key', async () => {
    const h = await harness({ '.gitedit/config.yml': 'spaces:\n  - name: Docs\n    root: docs\npages:\n  order: frontmatter\n  orderKey: sidebar_position\n' });
    const e = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['testing', 'deploy', 'setup'] });
    // Only the page that moved needs a key: the others have none and still show after it, by title (FR-TREE-04).
    expect(opsOf(e)).toEqual(['edit docs/guides/testing.md']);
    expect(await editedText(h, e, 'docs/guides/testing.md')).toMatch(/^---\r?\nsidebar_position: 1\r?\n---\r?\n# Testing/);
    // Moved below a page without a key, the page above it takes one too.
    const down = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['setup', 'testing', 'deploy'] });
    expect(opsOf(down)).toEqual(['edit docs/guides/setup.md', 'edit docs/guides/testing.md']);
    expect(await editedText(h, down, 'docs/guides/setup.md')).toBe('---\nsidebar_position: 1\n---\n# Local setup\n\nBack to [deploy](deploy.md#deploy).\n');
    const mode = await h.plan({ kind: 'setOrderMode', folder: 'docs/guides', mode: 'orderFile' });
    expect(opsOf(mode)).toEqual(['create docs/guides/.order', 'edit .gitedit/config.yml']);
  });

  it('inserts pasted and picked files per strategy with the Markdown to insert (FR-ASSET-01..03, 06, 10)', async () => {
    const h = await harness();
    const pasted = await h.plan({ kind: 'insertAsset', page: 'docs/guides/deploy.md', fileName: 'image.png', bytes: PNG, pasted: true });
    expect(opsOf(pasted)).toEqual(['create docs/guides/deploy.assets/image-2026-09-26-1432.png']);
    expect(pasted.asset).toMatchObject({
      path: 'docs/guides/deploy.assets/image-2026-09-26-1432.png',
      markdown: '![](deploy.assets/image-2026-09-26-1432.png)',
      createsFolder: null,
    });
    const collide = await h.plan({ kind: 'insertAsset', page: 'docs/guides/deploy.md', fileName: 'Pipeline.PNG', bytes: PNG });
    expect(collide.asset!.path).toBe('docs/guides/deploy.assets/pipeline-1.png');
    const pdf = await h.plan({ kind: 'insertAsset', page: 'docs/guides/setup.md', fileName: 'Run book.pdf', bytes: new Uint8Array(2 * 1024 * 1024) });
    expect(opsOf(pdf)).toEqual(['mkdir docs/guides/setup.assets', 'create docs/guides/setup.assets/run-book.pdf']);
    expect(pdf.asset).toMatchObject({ markdown: '[Run book.pdf](setup.assets/run-book.pdf)', createsFolder: 'docs/guides/setup.assets', oversize: true });
    expect(pdf.warnings.map((w) => w.code)).toEqual(['large-file']);
    const readme = await h.plan({ kind: 'insertAsset', page: 'docs/runbooks/README.md', fileName: 'flow.svg', bytes: PNG, alt: 'Flow' });
    expect(readme.asset).toMatchObject({ path: 'docs/runbooks/runbooks.assets/flow.svg', markdown: '![Flow](runbooks.assets/flow.svg)' });
  });

  it('writes spaces into the config (FR-REPO-06) and restores a revision as an edit (FR-GIT-09)', async () => {
    const h = await harness();
    const e = await h.plan({
      kind: 'writeSpaces',
      spaces: [
        { name: 'Docs', root: 'docs' },
        { name: 'ADRs', root: 'adr' },
      ],
    });
    expect(await editedText(h, e, '.gitedit/config.yml')).toContain('  - name: ADRs\n    root: adr\n');
    const head = await h.fs.readFile('docs/guides/setup.md');
    await h.fs.writeFile('docs/guides/setup.md', new TextEncoder().encode('# Local setup\n\nRewritten.\n'));
    const r = await h.plan({ kind: 'restoreRevision', path: 'docs/guides/setup.md', rev: 'HEAD' });
    expect(opsOf(r)).toEqual(['edit docs/guides/setup.md']);
    expect(await editedText(h, r, 'docs/guides/setup.md')).toBe(text(head));
    expect(r.label).toBe('Restore "Local setup" from HEAD');
  });
});

describe('assets in the tree ("Show assets")', () => {
  it('renames and moves an asset file; every link to it follows', async () => {
    const h = await harness();
    const r = await h.plan({ kind: 'rename', target: 'docs/guides/deploy.assets/pipeline.png', newFileName: 'flow' });
    expect(opsOf(r)).toEqual([
      'move docs/guides/deploy.assets/pipeline.png -> docs/guides/deploy.assets/flow.png',
      'edit docs/README.md',
      'edit docs/guides/deploy.md',
      'edit docs/guides/testing.md',
    ]);
    expect(await editedText(h, r, 'docs/guides/testing.md')).toContain('<img src="deploy.assets/flow.png" alt="p">');
    const m = await h.plan({ kind: 'move', source: 'docs/guides/deploy.assets/pipeline.png', targetFolder: 'docs/assets' });
    expect(opsOf(m).slice(0, 2)).toEqual(['mkdir docs/assets', 'move docs/guides/deploy.assets/pipeline.png -> docs/assets/pipeline.png']);
    expect(await editedText(h, m, 'docs/guides/deploy.md')).toContain('![Pipeline](../assets/pipeline.png)');
    expect(m.summary.assetsMoved).toBe(1);
  });
});

describe('case-insensitive collisions (NFR-10)', () => {
  it('allows case-only renames of the same file and rejects twins', async () => {
    const h = await harness({}, { caseSensitive: false });
    const e = await h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newFileName: 'Setup.md' });
    expect(e.ops[0]).toEqual({ op: 'move', from: 'docs/guides/setup.md', to: 'docs/guides/Setup.md', caseOnly: true, tracked: true });
    await expect(h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'SETUP.md' })).rejects.toMatchObject({ code: 'CASE_CLASH' });
  });
});
