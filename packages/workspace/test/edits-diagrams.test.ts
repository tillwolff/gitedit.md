import { describe, expect, it } from 'vitest';
import { createMemoryFileSystem, createMemoryGitRepo, flattenTree, isShownInTree, type GitPort } from '../src/index';
import { applyAndRefresh, createHarness, snapshotFiles } from './edits-harness';
import { docsRepo } from './edits-fixture';

const XML = '<mxfile host="test">\n  <diagram id="a" name="A"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram>\n</mxfile>\n';
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" content="..."></svg>\n');

async function setup(extra: Record<string, string | Uint8Array> = {}) {
  const fs = createMemoryFileSystem({
    ...docsRepo(),
    'docs/guides/flow.drawio': XML,
    'docs/guides/deploy.assets/legacy.drawio': XML,
    'docs/guides/deploy.md':
      '---\ntitle: Deploy to production\n---\n\n# Deploy\n\n![Flow](flow.drawio)\n\n![Legacy](deploy.assets/legacy.drawio "old")\n\nSee [setup](./setup.md).\n',
    'docs/README.md': '# Platform docs\n\n- [Deploy](guides/deploy.md)\n- [The flow source](guides/flow.drawio)\n',
    ...extra,
  });
  const repo = createMemoryGitRepo(fs);
  await repo.commitAll('initial');
  const h = await createHarness({ fs, git: repo });
  return { h, fs, repo };
}

async function index(git: GitPort): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const e of git.indexEntries()) out[e.path] = e.oid;
  return out;
}

describe('createFile: "New diagram" from the tree (FR-DIO-03)', () => {
  it('creates the file in the folder, never overwrites, and undo removes it', async () => {
    const { h } = await setup();
    const e = await h.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'diagram.drawio.svg', bytes: SVG });
    expect(e.ops).toEqual([{ op: 'create', path: 'docs/guides/diagram.drawio.svg', bytes: SVG, ifExists: 'fail' }]);
    expect(e).toMatchObject({ label: 'Create "diagram.drawio.svg" in guides/', resultPath: 'docs/guides/diagram.drawio.svg', needsConfirmation: false });
    const before = await snapshotFiles(h.fs);
    const applier = h.applier();
    const applied = await applyAndRefresh(h, e, applier);
    expect(await h.files()).toContain('docs/guides/diagram.drawio.svg');
    expect(h.tree.nodes.get('docs/guides/diagram.drawio.svg')?.kind).toBe('asset');
    await applier.undo(applied);
    await h.refresh();
    expect(await snapshotFiles(h.fs)).toEqual(before);
  });

  it('refuses taken names (also by case), invalid names, Markdown files and folders outside the docs root', async () => {
    const { h } = await setup();
    await expect(h.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'flow.drawio', bytes: SVG })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(h.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'Flow.drawio', bytes: SVG })).rejects.toMatchObject({ code: 'CASE_CLASH' });
    await expect(h.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'a:b.drawio.svg', bytes: SVG })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(h.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'notes.md', bytes: SVG })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.plan({ kind: 'createFile', folder: 'src', fileName: 'x.drawio.svg', bytes: SVG })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('convertDiagram: plain .drawio to .drawio.svg (FR-DIO-06)', () => {
  it('renames and rewrites the file in one edit, updates every link, keeps git history, and undo restores everything', async () => {
    const { h, repo } = await setup();
    const before = await snapshotFiles(h.fs);
    const indexBefore = await index(repo);
    const e = await h.plan({ kind: 'convertDiagram', source: 'docs/guides/flow.drawio', newFileName: 'flow.drawio.svg', bytes: SVG });
    expect(e.ops.map((o) => (o.op === 'move' ? `move ${o.from} -> ${o.to}` : `${o.op} ${o.path}`))).toEqual([
      'move docs/guides/flow.drawio -> docs/guides/flow.drawio.svg',
      'edit docs/README.md',
      'edit docs/guides/deploy.md',
      'write docs/guides/flow.drawio.svg',
    ]);
    expect(e).toMatchObject({
      cause: 'drawioConvert',
      label: 'Convert "flow.drawio" to "flow.drawio.svg"',
      message: 'Converted "flow.drawio" to "flow.drawio.svg" · 2 links in 2 files',
      resultPath: 'docs/guides/flow.drawio.svg',
      needsConfirmation: false,
      index: 'git-mv',
    });
    const applier = h.applier();
    const applied = await applyAndRefresh(h, e, applier);
    const files = await h.files();
    expect(files).toContain('docs/guides/flow.drawio.svg');
    expect(files).not.toContain('docs/guides/flow.drawio');
    expect(await h.fs.readFile('docs/guides/flow.drawio.svg')).toEqual(SVG);
    expect(await h.text('docs/guides/deploy.md')).toContain('![Flow](flow.drawio.svg)');
    expect(await h.text('docs/guides/deploy.md')).toContain('![Legacy](deploy.assets/legacy.drawio "old")');
    expect(await h.text('docs/README.md')).toContain('[The flow source](guides/flow.drawio.svg)');
    // git mv semantics: the index follows the rename
    const idx = await index(repo);
    expect(idx['docs/guides/flow.drawio.svg']).toBe(indexBefore['docs/guides/flow.drawio']);
    expect(idx['docs/guides/flow.drawio']).toBeUndefined();

    await applier.undo(applied);
    await h.refresh();
    expect(await snapshotFiles(h.fs)).toEqual(before);
    expect(await index(repo)).toEqual(indexBefore);
  });

  it('converts files in asset folders too and refuses wrong sources, wrong targets and taken names', async () => {
    const { h } = await setup({ 'docs/guides/taken.drawio': XML, 'docs/guides/taken.drawio.png': new Uint8Array([1]) });
    const png = await h.plan({
      kind: 'convertDiagram',
      source: 'docs/guides/deploy.assets/legacy.drawio',
      newFileName: 'legacy.drawio.png',
      bytes: new Uint8Array([1, 2]),
    });
    expect(png.resultPath).toBe('docs/guides/deploy.assets/legacy.drawio.png');
    await expect(h.plan({ kind: 'convertDiagram', source: 'docs/guides/deploy.md', newFileName: 'x.drawio.svg', bytes: SVG })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(h.plan({ kind: 'convertDiagram', source: 'docs/guides/flow.drawio', newFileName: 'flow.svg', bytes: SVG })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(h.plan({ kind: 'convertDiagram', source: 'docs/guides/missing.drawio', newFileName: 'missing.drawio.svg', bytes: SVG })).rejects.toMatchObject(
      {
        code: 'NOT_FOUND',
      },
    );
    await expect(h.plan({ kind: 'convertDiagram', source: 'docs/guides/taken.drawio', newFileName: 'taken.drawio.png', bytes: SVG })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });
  });
});

describe('diagram files in the tree (FR-DIO-01, FR-TREE-11)', () => {
  it('shows diagram files next to pages while assets are hidden; diagrams in asset folders stay hidden with their folder', async () => {
    const { h } = await setup();
    const labels = (showAssets: boolean) => flattenTree(h.tree, { labels: 'filename', showAssets, collapsed: {} }).map((r) => r.label);
    expect(labels(false)).toContain('flow.drawio');
    expect(labels(false)).not.toContain('legacy.drawio');
    expect(labels(false)).not.toContain('pipeline.png');
    expect(labels(true)).toEqual(expect.arrayContaining(['flow.drawio', 'legacy.drawio', 'pipeline.png']));
    const flow = h.tree.nodes.get('docs/guides/flow.drawio')!;
    const png = h.tree.nodes.get('docs/guides/deploy.assets/pipeline.png')!;
    expect([isShownInTree(flow, false), isShownInTree(png, false), isShownInTree(png, true)]).toEqual([true, false, true]);
  });
});
