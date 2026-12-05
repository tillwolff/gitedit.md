import { afterEach, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import { isInside, type RelPath } from '@gitedit/platform';
import { createToolHost } from '../../src/services/ai/toolHost';
import type { AiEnvironment } from '../../src/services/ai/env';
import { ROOT, createHarness, type Harness } from './harness';

/**
 * delete_page and move_page on a folder page (FR-AI-25, FR-TREE-07) over the real services: `list_pages` lists a folder
 * page by its README, and the workspace planner reads that path as the folder. The tools must never delete or move the
 * folder's other pages when the agent named only the README.
 */
const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n\nSee the [runbooks](runbooks/README.md).\n',
  'docs/runbooks/README.md': '# Runbooks\n\nWhat to do when things break.\n',
  'docs/runbooks/incident-response.md': '# Incident response\n\nPage the on-call engineer.\n',
  'docs/runbooks/failover.md': '# Failover\n\nSwitch to the standby region.\n',
  'docs/empty/README.md': '# Empty section\n\nNothing below it yet.\n',
  // A folder page with its own pasted image (`{pageName}.assets` inside the folder, the default asset strategy).
  'docs/media/README.md': '# Media\n\n![Logo](media.assets/logo.png)\n',
  'docs/media/media.assets/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  // A folder page whose folder holds its own images and another file.
  'docs/brand/README.md': '# Brand\n\n![Mark](brand.assets/mark.png)\n',
  'docs/brand/brand.assets/mark.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'docs/brand/palette.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  // A section next to the API spec it documents and the instructions for agents working there: the page tree shows
  // neither file (not a page or a known asset type, and an agent file).
  'docs/api/README.md': '# API\n\nThe spec is [openapi.yaml](openapi.yaml).\n',
  'docs/api/openapi.yaml': 'openapi: 3.1.0\ninfo:\n  title: Acme\n',
  'docs/api/AGENTS.md': '# Agents\n\nNever change openapi.yaml by hand.\n',
  // A section whose children went: its order file is the folder's own, not another file in it.
  'docs/ops/README.md': '# Operations\n',
  'docs/ops/.order': '',
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function setup(
  fixture: Readonly<Record<RelPath, string | Uint8Array>> = FILES,
  o: { readonly neverRead?: readonly RelPath[]; readonly wholeRepository?: boolean } = {},
) {
  const h = (current = await createHarness(fixture));
  await h.services.repositories.open(ROOT);
  await h.workspace.remote.idle();
  // The page and asset moves and deletes use the services (the workspace edits); of the environment only asset users
  // and the files on disk (what git does not ignore, as the desktop host lists them; the memory repository ignores
  // nothing, so the walk of the disk finds the same files).
  const filesOnDisk = async (folder: RelPath) => h.host.fs.list().filter((p) => isInside(p, folder));
  const listFiles = async (folder: RelPath) => (await filesOnDisk(folder)).map((p) => ({ path: p, size: 0 }));
  const host = createToolHost({
    services: () => h.services,
    env: { files: { assetUsers: async () => [], listFiles, filesOnDisk } } as unknown as AiEnvironment,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => null,
    noteImages: () => {},
  });
  const call = async (name: string, input: Record<string, unknown>) => {
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: o.wholeRepository ?? false, neverRead: o.neverRead ?? [] };
    const r = await runTool(name, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    return { isError: r.isError, text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
  };
  const files = () =>
    h.host.fs
      .list()
      .filter((p) => p.startsWith('docs/'))
      .sort();
  return { h, call, files };
}

describe('AI tools on a folder page', () => {
  it('delete_page refuses the README of a folder that holds other pages, and deletes nothing', async () => {
    const { call, files } = await setup();
    const before = files();
    const r = await call('delete_page', { path: 'docs/runbooks/README.md' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('docs/runbooks/');
    expect(r.text).toContain('docs/runbooks/failover.md');
    expect(files()).toEqual(before);
  });

  it('move_page refuses the README of a folder page, and moves nothing', async () => {
    const { call, files } = await setup();
    const before = files();
    const renamed = await call('move_page', { path: 'docs/runbooks/README.md', to: 'docs/runbooks/overview.md' });
    expect(renamed.isError).toBe(true);
    expect(renamed.text).toContain('is the page of the folder docs/runbooks/');
    const moved = await call('move_page', { path: 'docs/runbooks/README.md', to: 'docs/ops/README.md' });
    expect(moved).toMatchObject({ isError: true, text: expect.stringContaining('is the page of the folder docs/runbooks/') });
    // A folder page without other pages is a folder all the same: the move would rename the folder.
    const alone = await call('move_page', { path: 'docs/empty/README.md', to: 'docs/empty/overview.md' });
    expect(alone).toMatchObject({ isError: true, text: expect.stringContaining('is the page of the folder docs/empty/') });
    // The asset tools do not take a folder page's file either.
    expect(await call('delete_asset', { path: 'docs/runbooks/README.md', force: true })).toMatchObject({
      isError: true,
      text: expect.stringContaining('page of a folder'),
    });
    expect(await call('move_asset', { path: 'docs/runbooks/README.md', to: 'docs/ops/README.md' })).toMatchObject({
      isError: true,
      text: expect.stringContaining('page of a folder'),
    });
    expect(files()).toEqual(before);
  });

  it('delete_page deletes a folder page that has nothing else in its folder, and other pages as before', async () => {
    const { h, call, files } = await setup();
    const alone = await call('delete_page', { path: 'docs/empty/README.md' });
    expect(alone).toMatchObject({ isError: false });
    const page = await call('delete_page', { path: 'docs/runbooks/failover.md' });
    expect(page).toMatchObject({ isError: false });
    const runbooks = (all: readonly string[]) => all.filter((p) => !/^docs\/(media|brand|api|ops)\//.test(p));
    expect(runbooks(files())).toEqual(['docs/README.md', 'docs/runbooks/README.md', 'docs/runbooks/incident-response.md']);
    // A plain page still moves and renames.
    await h.workspace.remote.idle();
    const moved = await call('move_page', { path: 'docs/runbooks/incident-response.md', to: 'docs/runbooks/incidents.md' });
    expect(moved).toMatchObject({ isError: false });
    expect(runbooks(files())).toEqual(['docs/README.md', 'docs/runbooks/README.md', 'docs/runbooks/incidents.md']);
  });

  it('delete_page deletes a folder page whose folder holds only its own images, in one call', async () => {
    const { call, files } = await setup();
    // Regression: the page's own assets folder counted as other files of the folder, and the section was refused.
    const r = await call('delete_page', { path: 'docs/media/README.md' });
    expect(r).toMatchObject({ isError: false });
    expect(files().filter((p) => p.startsWith('docs/media/'))).toEqual([]);
    // Other files beside its own images still keep it.
    const before = files();
    const brand = await call('delete_page', { path: 'docs/brand/README.md' });
    expect(brand.isError).toBe(true);
    expect(brand.text).toContain('docs/brand/palette.png');
    expect(brand.text).not.toContain('mark.png');
    expect(files()).toEqual(before);
  });

  it('delete_page refuses a folder page whose folder holds files the page tree does not show, and deletes nothing', async () => {
    const { h, call, files } = await setup();
    // Regression: only the tree's pages and assets counted, and the spec and the agent file went with the section.
    const tree = h.services.workspace.tree.get()!;
    expect([...tree.nodes.values()].filter((n) => n.path.startsWith('docs/api')).map((n) => n.path)).toEqual(['docs/api']);
    const before = files();
    const r = await call('delete_page', { path: 'docs/api/README.md' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('docs/api/openapi.yaml');
    expect(r.text).toContain('docs/api/AGENTS.md');
    expect(files()).toEqual(before);
    expect(files()).toEqual(expect.arrayContaining(['docs/api/README.md', 'docs/api/openapi.yaml', 'docs/api/AGENTS.md']));
    // The folder's own order file is not another file of it: the section goes with it.
    const ops = await call('delete_page', { path: 'docs/ops/README.md' });
    expect(ops).toMatchObject({ isError: false });
    expect(files().filter((p) => p.startsWith('docs/ops/'))).toEqual([]);
  });

  it('delete_page counts the files of the folder that AI never reads, and does not name them', async () => {
    const SECTIONS = {
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/README.md': '# Acme docs\n',
      // The example env file a tutorial tells readers to copy (a built-in never-read name).
      'docs/quickstart/README.md': '# Quickstart\n\nCopy `.env.example` to `.env`.\n',
      'docs/quickstart/.env.example': 'API_TOKEN=change-me\n',
      // A folder the user put under "Files AI never reads".
      'docs/hr/README.md': '# HR\n',
      'docs/hr/private/layoffs-2027-q1.csv': 'name,team\n',
    };
    // Regression: list_files hid these files, while delete_page's refusal named them to the agent.
    const listing = await (
      await setup(SECTIONS, { neverRead: ['docs/hr/private/**'], wholeRepository: true })
    ).call('list_files', { folder: 'docs/quickstart' });
    expect(listing).toMatchObject({ isError: false, text: expect.not.stringContaining('.env.example') });
    for (const wholeRepository of [true, false]) {
      const { call, files } = await setup(SECTIONS, { neverRead: ['docs/hr/private/**'], wholeRepository });
      const before = files();
      const quickstart = await call('delete_page', { path: 'docs/quickstart/README.md' });
      expect(quickstart).toMatchObject({ isError: true, text: expect.stringContaining('the whole folder with 1 other file, so delete_page') });
      expect(quickstart.text).not.toContain('.env');
      const hr = await call('delete_page', { path: 'docs/hr/README.md' });
      expect(hr).toMatchObject({ isError: true, text: expect.stringContaining('the whole folder with 1 other file, so delete_page') });
      expect(hr.text).not.toContain('layoffs');
      expect(hr.text).not.toContain('private');
      expect(files()).toEqual(before);
      await current?.dispose();
      current = null;
    }
  });

  it('delete_page names the files it may read and counts the rest', async () => {
    const MIXED = {
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/README.md': '# Acme docs\n',
      'docs/app/README.md': '# Example app\n',
      'docs/app/setup.md': '# Setup\n',
      'docs/app/.env.example': 'API_TOKEN=change-me\n',
      'docs/app/server.pem': 'not a key\n',
    };
    const { call } = await setup(MIXED);
    const r = await call('delete_page', { path: 'docs/app/README.md' });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining('the whole folder with docs/app/setup.md and 2 other files, so') });
    expect(r.text).not.toMatch(/\.env|\.pem/);
  });
});

describe('delete_page and the links it breaks', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  /** The home page shows the images of a section and of a page, and a page AI never reads links to the page. */
  const LINKED = {
    '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
    'docs/README.md': '# Acme docs\n\n![Logo](media/media.assets/logo.png)\n\n![Pipeline](deploy.assets/pipeline.png)\n',
    'docs/media/README.md': '# Media\n\n![Logo](media.assets/logo.png)\n',
    'docs/media/media.assets/logo.png': PNG,
    'docs/deploy.md': '# Deploy\n\n![Pipeline](deploy.assets/pipeline.png)\n',
    'docs/deploy.assets/pipeline.png': PNG,
    'docs/secret/keys.md': '# Keys\n\nSee [Deploy](../deploy.md).\n',
  };

  it('names the pages whose links now point to a missing page or image, for a section and for a page', async () => {
    const { call, files } = await setup(LINKED, { neverRead: ['docs/secret/**'] });
    // Regression: the plan warned that the home page's links break, and the agent was told only "Deleted …".
    const section = await call('delete_page', { path: 'docs/media/README.md' });
    expect(section.isError).toBe(false);
    expect(section.text).toContain('Links in docs/README.md now point to a missing page or image.');
    expect(files()).not.toContain('docs/media/media.assets/logo.png');
    const page = await call('delete_page', { path: 'docs/deploy.md' });
    expect(page.isError).toBe(false);
    expect(page.text).toContain('docs/README.md');
    // A page AI never reads is counted, not named.
    expect(page.text).not.toContain('docs/secret/keys.md');
    expect(page.text).toContain('1 other file');
  });
});
