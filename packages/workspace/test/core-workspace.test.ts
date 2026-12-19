import { describe, expect, it, vi } from 'vitest';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { DEFAULT_ENCODING } from '@gitedit/text';
import {
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  flattenTree,
  listDocsRootCandidates,
  openWorkspace,
  previewDocsRoot,
  type AppliedEdit,
  type EditApplier,
  type OpenFileReaction,
  type TreePatch,
  type TreeSnapshot,
  type Workspace,
  type WorkspaceChange,
} from '../src/index';
import { BOARD_CHANGES, BOARD_FILES, setupBoardFiles } from './core-board';

const CONFIG = 'version: 1\nspaces:\n  - name: Platform docs\n    root: docs\n';

async function boardRepo(o: { changes?: boolean } = {}) {
  const fs = createMemoryFileSystem({ ...BOARD_FILES, '.gitedit/config.yml': CONFIG });
  const git = createMemoryGitRepo(fs);
  await git.commitAll('docs: initial', { date: '2026-09-24T10:00:00+02:00' });
  if (o.changes !== false) {
    for (const [p, c] of Object.entries(BOARD_CHANGES)) fs.writeText(p, c);
    await git.add(['docs/guides/deploy.md', 'docs/guides/deploy.assets/pipeline.png']);
  }
  const watcher = createMemoryWatcher(fs);
  return { fs, git, watcher };
}

const rows = (t: TreeSnapshot, showAssets = false) =>
  flattenTree(t, { labels: 'title', showAssets, collapsed: {} }).map(
    (r) => `${'  '.repeat(r.depth)}${r.label}${r.status ? ` <${r.status}>` : ''}${r.changeDot ? ' (dot)' : ''}`,
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function settle(ws: Workspace) {
  await sleep(40); // watcher microtasks + pipeline debounce (10 ms in these tests)
  await ws.idle();
}

describe('openWorkspace over in-memory ports (IMPLEMENTATION 4 "Open a repository")', () => {
  it('builds the board tree: config docs root, .gitignore, statuses from git, titles from front matter and H1', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const t = ws.tree.get();
    expect(t.docsRoot).toBe('docs');
    expect(t.titlesComplete).toBe(true);
    expect(rows(t)).toEqual([
      'Platform docs',
      'adr',
      '  Record architecture decisions',
      '  Use Postgres for events',
      'Architecture (dot)',
      '  Backend services <M>',
      '  Data model <A>',
      '  Web client',
      'Getting started',
      'Glossary',
      'guides (dot)',
      '  Deploy to production <M>',
      '  Local development',
      '  Testing',
      'Runbooks',
      '  Database failover',
      '  Incident response',
    ]);
    expect(t.nodes.has('docs/notes.local.md')).toBe(false); // ignored by git
    expect(t.nodes.get('docs/architecture/backend.md')?.titleSource).toBe('h1');
    expect(t.nodes.get('docs/architecture/data-model.md')?.draft).toBe(true);
    expect(t.changes).toEqual({ changeCount: 4, pageCount: 3 });
    expect(t.agentFiles?.map((a) => a.path)).toEqual(['AGENTS.md']);
    expect(ws.config.get().space.root).toBe('docs');
    ws.dispose();
  });

  it('cold build reads clean pages from one blob batch and dirty pages from disk; warm build hits the OID cache', async () => {
    const { fs, git, watcher } = await boardRepo();
    const appData = createMemoryAppData();
    const partial: TreeSnapshot[] = [];
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData }, { overrides: {}, watch: false });
    ws.tree.subscribe((s) => partial.push(s));
    await ws.idle();
    expect(git.calls.readBlobs).toBe(1);
    // 15 pages: 12 clean (blobs; deploy.md is staged-only, so its index blob equals the disk) + backend (dirty) + data-model (untracked) from disk
    expect(git.calls.blobsRead).toBe(13);
    ws.dispose();
    await sleep(0);
    expect(appData.values.has('repo/r1/page-meta')).toBe(true);

    // Same repository, reopened: every clean page comes from the OID cache, no blob is read.
    const ws2 = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData }, { overrides: {}, watch: false });
    await ws2.idle();
    expect(git.calls.readBlobs).toBe(1);
    expect(git.calls.blobsRead).toBe(13);
    expect(ws2.tree.get().titlesComplete).toBe(true);
    ws2.dispose();

    // A clone with the changes committed: only the two pages that were dirty before are new blobs.
    const git2 = createMemoryGitRepo(fs);
    await git2.commitAll('same content');
    const ws3 = await openWorkspace({ repoId: 'r1', fs, git: git2, watcher, appData }, { overrides: {}, watch: false });
    await ws3.idle();
    expect(git2.calls.blobsRead).toBe(2);
    const ws2b = ws3;
    expect(ws2b.tree.get().titlesComplete).toBe(true);
    expect(rows(ws2b.tree.get()).slice(0, 2)).toEqual(['Platform docs', 'adr']);
    ws2b.dispose();
  });

  it('on a cold cache the first snapshot shows file names, then titles patch in', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slowGit = {
      ...git,
      async *readBlobs(oids: readonly string[]) {
        await gate; // the object database is slow: the first snapshot must not wait for it
        yield* git.readBlobs(oids);
      },
    };
    const ws = await openWorkspace({ repoId: 'r2', fs, git: slowGit, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    const patches: number[] = [];
    ws.treePatches.subscribe((p) => patches.push(p.upserts.length));
    const first = ws.tree.get();
    expect(first.titlesComplete).toBe(false);
    expect(first.nodes.get('docs/glossary.md')).toMatchObject({ title: 'glossary', titleSource: 'pending' });
    expect(rows(first).slice(0, 2)).toEqual(['docs', 'adr']); // the root page's title is pending too: its folder name
    open();
    await ws.idle();
    const done = ws.tree.get();
    expect(patches.length).toBe(1);
    expect(done.titlesComplete).toBe(true);
    expect(done.nodes.get('docs/glossary.md')?.title).toBe('Glossary');
    ws.dispose();
  });

  it('saves through the codec, suppresses the echo and updates title and badge', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const changes: WorkspaceChange[] = [];
    ws.changes.subscribe((c) => changes.push(...c));
    const file = await ws.readFile('docs/glossary.md');
    expect(file.text).toContain('title: Glossary');
    const r = await ws.saveFile('docs/glossary.md', file.text.replace('title: Glossary', 'title: Terms'), { encoding: file.encoding, expectOid: file.oid });
    expect(r.unchanged).toBe(false);
    await settle(ws);
    expect(changes).toEqual([]); // our own write is not reported back
    expect(ws.tree.get().nodes.get('docs/glossary.md')).toMatchObject({ title: 'Terms', status: 'M' });
    // no-op save writes nothing
    const again = await ws.readFile('docs/glossary.md');
    expect((await ws.saveFile('docs/glossary.md', again.text, { encoding: again.encoding, expectOid: again.oid })).unchanged).toBe(true);
    // stale expectation → CONFLICT
    await expect(ws.saveFile('docs/glossary.md', 'x\n', { encoding: DEFAULT_ENCODING, expectOid: file.oid })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(ws.saveFile('docs/new.md', '# New\n', { encoding: DEFAULT_ENCODING, expectOid: 'nope' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await ws.saveFile('docs/new.md', '# New page\n', { encoding: DEFAULT_ENCODING, expectOid: null });
    await settle(ws);
    expect(ws.tree.get().nodes.get('docs/new.md')).toMatchObject({ title: 'New page', status: 'A' });
    ws.dispose();
  });

  it('saveBytes writes binary files with the same checks: no-op, CONFLICT, new files (FR-DIO-02)', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    const path = 'docs/architecture/overview.drawio.png';
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await expect(ws.saveBytes(path, bytes, { expectOid: 'stale' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const created = await ws.saveBytes(path, bytes, { expectOid: null });
    expect(created.unchanged).toBe(false);
    expect(Array.from(await fs.readFile(path))).toEqual(Array.from(bytes));
    expect((await ws.saveBytes(path, bytes, { expectOid: created.oid })).unchanged).toBe(true);
    const next = new Uint8Array([...bytes, 4]);
    const updated = await ws.saveBytes(path, next, { expectOid: created.oid });
    expect(updated.oid).not.toBe(created.oid);
    await expect(ws.saveBytes(path, bytes, { expectOid: created.oid })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(ws.saveBytes(path, bytes, { expectOid: null })).rejects.toMatchObject({ code: 'CONFLICT' });
    ws.dispose();
  });

  it('preserves CRLF and BOM through read and save (FR-EDIT-02, NFR-10)', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    fs.writeText('docs/crlf.md', '﻿# CRLF\r\nline\r\n');
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    const f = await ws.readFile('docs/crlf.md');
    expect(f.text).toBe('# CRLF\nline\n');
    await ws.saveFile('docs/crlf.md', '# CRLF\nline 2\n', { encoding: f.encoding, expectOid: f.oid });
    expect(fs.readText('docs/crlf.md')).toBe('﻿# CRLF\r\nline 2\r\n');
    ws.dispose();
  });

  it('reacts to external changes: tree updates, open files learn about the new blob (D-36)', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const reactions: OpenFileReaction[] = [];
    ws.openFileReactions.subscribe((r) => reactions.push(r));
    const testing = await ws.readFile('docs/guides/testing.md');
    const local = await ws.readFile('docs/guides/local-development.md');
    ws.trackOpenFile('docs/guides/testing.md', () => ({ oid: testing.oid }));
    ws.trackOpenFile('docs/guides/local-development.md', () => ({ oid: local.oid }));
    fs.writeText('docs/guides/testing.md', testing.text.replace('title: Testing', 'title: Testing strategy'));
    fs.writeText('docs/guides/local-development.md', `${local.text}\nExternal edit.\n`);
    await settle(ws);
    expect(reactions.map((r) => `${r.kind}:${r.path}`).sort()).toEqual(['changed:docs/guides/local-development.md', 'changed:docs/guides/testing.md']);
    expect(ws.tree.get().nodes.get('docs/guides/testing.md')).toMatchObject({ title: 'Testing strategy', status: 'M' });
    // structure: a new folder with a README becomes a folder page; a deletion disappears
    fs.writeText('docs/howto/README.md', '# How-to\n');
    await fs.remove('docs/glossary.md');
    await settle(ws);
    const t = ws.tree.get();
    expect(t.nodes.get('docs/howto/')).toMatchObject({ kind: 'folderPage', title: 'How-to' });
    expect(t.nodes.has('docs/glossary.md')).toBe(false);
    expect(t.changes?.changeCount).toBe(8); // 4 board changes + testing, local-development, howto/README (A), glossary (D)
    ws.dispose();
  });

  it('reloads when .gitedit/config.yml changes and on docs root overrides', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const changes: WorkspaceChange[] = [];
    ws.changes.subscribe((c) => changes.push(...c));
    fs.writeText('.gitedit/config.yml', `${CONFIG}pages:\n  treeLabel: filename\n`);
    await settle(ws);
    expect(ws.config.get().treeLabel).toBe('filename');
    await ws.reload({ docsRoot: 'docs/runbooks' });
    expect(ws.tree.get().docsRoot).toBe('docs/runbooks');
    expect(ws.tree.get().nodes.get('/')?.title).toBe('Runbooks');
    expect(ws.config.get().docsRootSource).toBe('local');
    expect(changes).toContainEqual({ kind: 'rescan', reason: 'docs-root-change' });
    ws.dispose();
  });

  it('ignores files the tree never shows (build output, sources outside the docs root)', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const before = git.calls.status;
    const tree = ws.tree.get();
    fs.writeText('apps/web/src/main.ts', 'export const x = 1;\n');
    fs.writeText('dist/bundle.js', '//\n');
    fs.writeText('docs/build.log', 'noise\n');
    await settle(ws);
    expect(git.calls.status).toBe(before);
    expect(ws.tree.get()).toBe(tree);
    fs.writeText('apps/web/AGENTS.md', '# Agents for web\n'); // agent files count anywhere (FR-AI-03)
    await settle(ws);
    expect(ws.tree.get().agentFiles?.map((a) => a.path)).toEqual(['AGENTS.md', 'apps/web/AGENTS.md']);
    ws.dispose();
  });

  it('reports changes to pages excluded by `exclude:` for the link index, but leaves them out of the tree (FR-REPO-08, FR-LINK-02)', async () => {
    // Regression: the watcher ignored the `exclude:` globs, so links that another program wrote into an excluded draft
    // after the repository opened never reached the link index, and a later rename left them broken.
    const { fs, git, watcher } = await boardRepo({ changes: false });
    fs.writeText('.gitedit/config.yml', `${CONFIG}exclude: ["**/node_modules/**", "docs/_drafts/**"]\n`);
    fs.writeText('docs/_drafts/checklist.md', '# Checklist\n');
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const tree = ws.tree.get();
    expect(tree.nodes.has('docs/_drafts/checklist.md')).toBe(false);
    const changes: WorkspaceChange[] = [];
    ws.changes.subscribe((c) => changes.push(...c));
    const status = git.calls.status;
    fs.writeText('docs/_drafts/checklist.md', '# Checklist\n\nSee [deploy](../guides/deploy.md).\n');
    fs.writeText('docs/_drafts/new.md', '# New\n');
    fs.writeText('node_modules/pkg/README.md', '# Package\n');
    await settle(ws);
    const paths = changes.flatMap((c) => (c.kind === 'content' ? c.paths : c.kind === 'structure' ? c.added : []));
    expect(paths.sort()).toEqual(['docs/_drafts/checklist.md', 'docs/_drafts/new.md']);
    // Still not in the tree, and no git status for them.
    expect(ws.tree.get()).toBe(tree);
    expect(git.calls.status).toBe(status);
    ws.dispose();
  });

  it('switches spaces (FR-REPO-07)', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    fs.writeText('.gitedit/config.yml', 'version: 1\nspaces:\n  - name: Platform docs\n    root: docs\n  - name: ADRs\n    root: docs/adr\n');
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    await ws.idle();
    expect(ws.config.get().space.name).toBe('Platform docs');
    await ws.reload({ space: 'ADRs' });
    expect(ws.tree.get().docsRoot).toBe('docs/adr');
    expect(ws.tree.get().nodes.get('/')?.children.title).toEqual([
      'docs/adr/0001-record-architecture-decisions.md',
      'docs/adr/0002-use-postgres-for-events.md',
    ]);
    expect(ws.config.get().repo.spaces.map((s) => s.name)).toEqual(['Platform docs', 'ADRs']);
    ws.dispose();
  });

  it('git index/HEAD changes refresh badges', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    await ws.idle();
    await git.commitAll('docs: commit everything');
    git.emitChange(['head', 'index']);
    await sleep(0);
    await ws.idle();
    expect(ws.tree.get().changes).toEqual({ changeCount: 0, pageCount: 0 });
    expect(ws.tree.get().nodes.get('docs/guides/deploy.md')?.status).toBeNull();
    ws.dispose();
  });

  it('folder index for a plain folder (design-specs/Folder.md §8)', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    await ws.idle();
    const idx = await ws.folderIndex('docs/guides');
    expect(idx.folder).toEqual({ name: 'guides', path: 'docs/guides', readmePath: 'docs/guides/README.md' });
    expect(idx.sort).toBe('alphabetical');
    expect(idx.pages.map((p) => [p.title, p.description, p.fileName, p.status, p.lastChange?.kind])).toEqual([
      ['Deploy to production', 'Ship a release from main to production.', 'deploy.md', 'M', 'working-tree'],
      ['Local development', 'Run the platform on your machine with Docker.', 'local-development.md', null, 'commit'],
      ['Testing', 'Unit, contract and end-to-end tests, and when to run them.', 'testing.md', null, 'commit'],
    ]);
    const lc = idx.pages[1]!.lastChange;
    expect(lc?.kind === 'commit' && lc.date).toBe('2026-09-24T10:00:00+02:00');
    expect(idx.hiddenAssetFolders).toEqual(['deploy.assets']);
    expect(idx.pages.every((p) => p.kind === 'page')).toBe(true);
    await expect(ws.folderIndex('docs/nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    ws.dispose();
  });

  it('the folder index lists the folders without README.md too, with their page counts (FR-TREE-02)', async () => {
    // Regression: only pages were listed, so reference/ (pages only in v1/ and v2/) said it had no pages, while the
    // tree showed three children.
    const fs = createMemoryFileSystem({
      '.gitedit/config.yml': CONFIG,
      'docs/README.md': '# Home\n',
      'docs/reference/v1/endpoints.md': '# Endpoints v1\n',
      'docs/reference/v2/endpoints.md': '# Endpoints v2\n',
      'docs/reference/v2/old/removed.md': '# Removed\n',
      'docs/reference/cli/README.md': '# CLI\n',
    });
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    const ws = await openWorkspace(
      { repoId: 'r1', fs, git, watcher: createMemoryWatcher(fs), appData: createMemoryAppData() },
      { overrides: {}, watch: false },
    );
    await ws.idle();
    const idx = await ws.folderIndex('docs/reference');
    expect(idx.pages.map((p) => [p.kind, p.title, p.fileName, p.path, p.pageCount ?? null])).toEqual([
      ['page', 'CLI', 'cli/README.md', 'docs/reference/cli/README.md', null],
      ['folder', 'v1', 'v1/', 'docs/reference/v1', 1],
      ['folder', 'v2', 'v2/', 'docs/reference/v2', 2],
    ]);
    expect(idx.pages[1]).toMatchObject({ description: null, status: null, lastChange: null });
    ws.dispose();
  });

  it('quick open lists every page (and headings once the link index has them)', async () => {
    const { fs, git, watcher } = await boardRepo();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    await ws.idle();
    const items = await ws.quickOpenItems();
    const pages = items.filter((i) => i.kind === 'page');
    expect(pages).toHaveLength(15);
    expect(pages).toContainEqual({ kind: 'page', title: 'Deploy to production', path: 'docs/guides/deploy.md' });
    ws.dispose();
  });

  it('apply/undo go through the applier with the watcher paused, then refresh the tree', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const calls: string[] = [];
    const applier: EditApplier = {
      async preflight() {
        return { ok: true, problems: [] };
      },
      async apply(edit) {
        calls.push(`apply:${edit.id}`);
        fs.writeText('docs/moved.md', '# Moved\n');
        await fs.remove('docs/glossary.md');
        return { id: 'a1', edit, inverse: edit, appliedAt: 1, changedPaths: ['docs/moved.md'], openDocumentEdits: [], message: 'Moved' } satisfies AppliedEdit;
      },
      async undo(a) {
        calls.push(`undo:${a.id}`);
        fs.writeText('docs/glossary.md', '# Glossary\n');
        await fs.remove('docs/moved.md');
        return { ...a, id: 'a2' };
      },
      async recover() {
        return [];
      },
    };
    const ws = await openWorkspace(
      { repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() },
      { overrides: {}, watch: { debounceMs: 10 }, createApplier: () => applier },
    );
    await ws.idle();
    const edit = { id: 'e1' } as never;
    const a = await ws.apply(edit);
    expect(ws.tree.get().nodes.has('docs/moved.md')).toBe(true);
    expect(ws.tree.get().nodes.has('docs/glossary.md')).toBe(false);
    await ws.undo(a.id);
    expect(ws.tree.get().nodes.has('docs/glossary.md')).toBe(true);
    expect(calls).toEqual(['apply:e1', 'undo:a1']);
    await expect(ws.undo('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    ws.dispose();
  });

  it('plan() delegates to the planner (typed error until it exists)', async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: false });
    const outcome = await ws.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Release notes' }).then(
      (plan) => plan.cause,
      (err: unknown) => (GitEditError.is(err) ? 'typed-error' : 'untyped-error'),
    );
    expect(['create', 'typed-error']).toContain(outcome);
    ws.dispose();
  });

  it('writing a page leaves a draft kept by an earlier version on its own base, so Restore merges it (NFR-05, D-36)', async () => {
    // Regression: saves used to move a kept draft's base onto the written version, so the draft looked unchanged
    // against the disk and Restore replaced the newer edits with the old draft.
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const appData = createMemoryAppData();
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData }, { overrides: {}, watch: false });
    const f = await ws.readFile('docs/glossary.md');
    const draft = `${f.text}Kept by an earlier version.\n`;
    await appData.drafts.put({ repoId: 'r1', path: 'docs/glossary.md', baseBlobOid: f.oid, text: draft, savedAt: 1 });
    const written = f.text.replace('title: Glossary', 'title: Terms');
    const r = await ws.saveFile('docs/glossary.md', written, { encoding: f.encoding, expectOid: f.oid });
    await sleep(10);
    expect(await appData.drafts.get('r1', 'docs/glossary.md')).toMatchObject({ baseBlobOid: f.oid, text: draft });
    const recovery = await ws.drafts.reconcile('docs/glossary.md', { text: written, oid: r.oid }, async (oid) => (oid === f.oid ? f.text : null));
    expect(recovery).toMatchObject({ kind: 'merged', text: `${written}Kept by an earlier version.\n` });
    ws.dispose();
    // Closing the workspace writes nothing either.
    await sleep(10);
    expect((await appData.drafts.list('r1')).map((d) => d.path)).toEqual(['docs/glossary.md']);
  });
});

describe('an open page whose own write is taken back and then put back (FR-REPO-09, D-36)', () => {
  it('reports the bytes of its own write when they come back after the disk moved past them, also after an overflow', async () => {
    // Regression (Windows, merge-services "puts the set-aside work back"): the page wrote its edit, a stash push took it
    // out, and the watcher reported that only as a rescan naming no paths (an overflow). The open-file check saw the
    // change, but the write's echo entry stayed for its 5 s, so the stash put back within that time, the same bytes,
    // was taken for the write's echo: the page never learned that its edit was back.
    const PATH = 'docs/guides/local-development.md';
    const { fs, git } = await boardRepo({ changes: false });
    const watcher = createMemoryWatcher(); // events only as the test sends them
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const reactions: OpenFileReaction[] = [];
    ws.openFileReactions.subscribe((r) => reactions.push(r));
    const before = await ws.readFile(PATH);
    const edited = `${before.text}\nMy edit.\n`;
    const written = await ws.saveFile(PATH, edited, { encoding: before.encoding, expectOid: before.oid });
    let state = { oid: written.oid };
    ws.trackOpenFile(PATH, () => state);
    // Set aside: the file is as before; the watcher lost the events.
    fs.writeText(PATH, before.text);
    watcher.emit([{ type: 'overflow' }]);
    await settle(ws);
    expect(reactions).toEqual([{ kind: 'changed', path: PATH, diskOid: before.oid }]);
    state = { oid: before.oid };
    // Put back within the write's 5 s: its bytes again.
    fs.writeText(PATH, edited);
    watcher.emit([{ type: 'update', path: PATH }]);
    await settle(ws);
    expect(reactions.at(-1)).toEqual({ kind: 'changed', path: PATH, diskOid: written.oid });
    ws.dispose();
  });
});

/**
 * D-36 writes every 0.5-2 s while the user types. Regressions of the slow-disk audit: what a write costs after it
 * landed (no git status or tree rebuild when nothing in the tree changed, refreshes coalesced), echoes of writes and
 * changes slower than the echo's lifetime, and files another program holds for a moment.
 */
describe('writes on a slow disk (slow-disk audit, D-36)', () => {
  const PATH = 'docs/glossary.md';
  /** `hold` makes the workspace's next reads of a path fail with `LOCKED` (git reads the files unhindered). */
  const open = async () => {
    const { fs, git, watcher } = await boardRepo({ changes: false });
    const errors: unknown[] = [];
    const held = new Map<RelPath, number>();
    const wsFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'readFile')
          return async (p: RelPath, o?: { signal?: AbortSignal }) => {
            const n = held.get(p) ?? 0;
            if (n > 0) {
              held.set(p, n - 1);
              throw new GitEditError('LOCKED', 'Another program has the file open.', { details: { path: p } });
            }
            return target.readFile(p, o);
          };
        const v: unknown = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ws = await openWorkspace(
      { repoId: 'r1', fs: wsFs, git, watcher, appData: createMemoryAppData() },
      { overrides: {}, watch: { debounceMs: 10 }, onError: (err) => void errors.push(err) },
    );
    await ws.idle();
    const changes: WorkspaceChange[] = [];
    ws.changes.subscribe((c) => changes.push(...c));
    const reactions: OpenFileReaction[] = [];
    ws.openFileReactions.subscribe((r) => reactions.push(r));
    const hold = (path: RelPath, reads: number) => void held.set(path, reads);
    return { fs, git, ws, changes, reactions, errors, hold };
  };

  it('a write that changes neither the status nor the title runs no git status and leaves the tree alone', async () => {
    const { git, ws } = await open();
    const f = await ws.readFile(PATH);
    const save = async (text: string, expectOid: string) => (await ws.saveFile(PATH, text, { encoding: f.encoding, expectOid })).oid;
    let oid = await save(`${f.text}\nFirst edit.\n`, f.oid);
    await settle(ws);
    expect(ws.tree.get().nodes.get(PATH)).toMatchObject({ title: 'Glossary', status: 'M' });
    const status = git.calls.status;
    const tree = ws.tree.get();
    const patches: TreePatch[] = [];
    ws.treePatches.subscribe((p) => patches.push(p));
    for (let i = 0; i < 10; i++) oid = await save(`${f.text}\nEdit ${i}.\n`, oid);
    await settle(ws);
    expect(git.calls.status).toBe(status);
    expect(ws.tree.get()).toBe(tree);
    // A new title: one tree patch, still no git status.
    oid = await save(f.text.replace('title: Glossary', 'title: Terms'), oid);
    await settle(ws);
    expect(git.calls.status).toBe(status);
    expect(patches).toHaveLength(1);
    expect(ws.tree.get().nodes.get(PATH)).toMatchObject({ title: 'Terms', status: 'M' });
    // Back to the committed text: the status letter goes.
    await save(f.text, oid);
    await settle(ws);
    expect(ws.tree.get().nodes.get(PATH)).toMatchObject({ title: 'Glossary', status: null });
    ws.dispose();
  });

  it("a diagram's first write shows its letter in the tree; the writes after it run no git status while it stays changed", async () => {
    const { git, ws } = await open();
    const path = 'docs/architecture/diagrams/overview.drawio.svg';
    const svg = (n: number) => new TextEncoder().encode(`<svg data-n="${n}"/>`);
    expect(ws.tree.get().nodes.get(path)?.status).toBe(null);
    expect(ws.tree.get().changes?.changeCount ?? 0).toBe(0);
    let oid = (await ws.saveBytes(path, svg(1), { expectOid: (await ws.readFile(path)).oid })).oid;
    await settle(ws);
    expect(ws.tree.get().nodes.get(path)?.status).toBe('M');
    expect(ws.tree.get().changes?.changeCount).toBe(1);
    // The diagram editor writes 1 s after each change (D-36): the letter stays, nothing is refreshed.
    const status = git.calls.status;
    const tree = ws.tree.get();
    for (let i = 2; i <= 4; i++) oid = (await ws.saveBytes(path, svg(i), { expectOid: oid })).oid;
    await settle(ws);
    expect(git.calls.status).toBe(status);
    expect(ws.tree.get()).toBe(tree);
    // Back to the committed bytes: the letter goes.
    await ws.saveBytes(path, new TextEncoder().encode('<svg/>'), { expectOid: oid });
    await settle(ws);
    expect(ws.tree.get().nodes.get(path)?.status).toBe(null);
    expect(ws.tree.get().changes?.changeCount ?? 0).toBe(0);
    ws.dispose();
  });

  it('writes to a file git ignores reload the listing once, not once per write', async () => {
    const { git, ws } = await open();
    const path = 'docs/notes.local.md';
    const f = await ws.readFile(path);
    const loads = git.calls.indexEntries;
    let oid = f.oid;
    for (let i = 0; i < 5; i++) oid = (await ws.saveFile(path, `${f.text}\nEdit ${i}.\n`, { encoding: f.encoding, expectOid: oid })).oid;
    await settle(ws);
    expect(git.calls.indexEntries - loads).toBeLessThanOrEqual(1);
    expect(ws.tree.get().nodes.has(path)).toBe(false);
    // A new page is listed by its first write.
    await ws.saveFile('docs/new.md', '# New page\n', { encoding: DEFAULT_ENCODING, expectOid: null });
    await settle(ws);
    expect(ws.tree.get().nodes.get('docs/new.md')).toMatchObject({ title: 'New page', status: 'A' });
    ws.dispose();
  });

  it('refreshes after writes are coalesced while git status is slow: one runs, one waits with every path', async () => {
    const { git, ws } = await open();
    const status = git.status.bind(git);
    let pathspecRuns = 0;
    (git as { status: typeof git.status }).status = async (o) => {
      if (o?.pathspec?.length) {
        pathspecRuns++;
        await sleep(150);
      }
      return status(o);
    };
    const pages = ['docs/glossary.md', 'docs/getting-started.md', 'docs/guides/testing.md', 'docs/guides/deploy.md', 'docs/runbooks/database-failover.md'];
    for (const p of pages) {
      const f = await ws.readFile(p);
      await ws.saveFile(p, `${f.text}\nEdited.\n`, { encoding: f.encoding, expectOid: f.oid });
    }
    await settle(ws);
    expect(pathspecRuns).toBeLessThanOrEqual(2);
    for (const p of pages) expect(ws.tree.get().nodes.get(p)?.status).toBe('M');
    ws.dispose();
  });

  it("a write whose fsync outlasts the echo's 5 s is not reported back as a change made outside GitEdit.md", async () => {
    // The echo registry reads the clock it was created with.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    try {
      const { fs, ws, changes, reactions } = await open();
      const f = await ws.readFile(PATH);
      let state = { oid: f.oid };
      ws.trackOpenFile(PATH, () => state);
      const write = fs.writeFile.bind(fs);
      // The slow part of an atomic write (temp file and fsync) comes before the rename the watcher reports.
      (fs as { writeFile: typeof fs.writeFile }).writeFile = async (p, b, o) => {
        vi.setSystemTime(Date.now() + 6000);
        return write(p, b, o);
      };
      const r = await ws.saveFile(PATH, `${f.text}\nSlow.\n`, { encoding: f.encoding, expectOid: f.oid });
      state = { oid: r.oid };
      await settle(ws);
      expect(changes).toEqual([]);
      expect(reactions).toEqual([]);
      ws.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a change applied or undone over more than the echo's 5 s is not reported back as changes made outside GitEdit.md", async () => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    try {
      const { fs, ws, changes } = await open();
      // Every step takes 6 s on this disk; the paused watch pipeline sees the steps only once the change ended.
      const slow =
        <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
        async (...a: A) => {
          vi.setSystemTime(Date.now() + 6000);
          return f(...a);
        };
      (fs as { writeFile: typeof fs.writeFile }).writeFile = slow(fs.writeFile.bind(fs));
      (fs as { rename: typeof fs.rename }).rename = slow(fs.rename.bind(fs));
      (fs as { remove: typeof fs.remove }).remove = slow(fs.remove.bind(fs));
      const renamed = await ws.apply(await ws.plan({ kind: 'rename', target: PATH, newFileName: 'terms.md', renameFile: true }));
      await settle(ws);
      await ws.apply(await ws.plan({ kind: 'createFile', folder: 'docs', fileName: 'notes.txt', bytes: new TextEncoder().encode('Notes') }));
      await settle(ws);
      await ws.undo(renamed.id);
      await settle(ws);
      expect(changes).toEqual([]);
      expect(ws.tree.get().nodes.has(PATH)).toBe(true);
      ws.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a file another program holds for a moment is not taken for deleted', async () => {
    const { fs, ws, changes, reactions, errors, hold } = await open();
    const f = await ws.readFile(PATH);
    ws.trackOpenFile(PATH, () => ({ oid: f.oid }));
    // Another program's change, read while the file is held once: the open editor learns the new blob.
    hold(PATH, 1);
    fs.writeText(PATH, `${f.text}\nTheirs.\n`);
    await settle(ws);
    expect(reactions.map((x) => x.kind)).toEqual(['changed']);
    // Held for longer: no reaction at all, and the error is reported.
    reactions.length = 0;
    hold(PATH, 2);
    fs.writeText(PATH, `${f.text}\nTheirs again.\n`);
    await settle(ws);
    expect(reactions).toEqual([]);
    expect(errors).toEqual([expect.objectContaining({ code: 'LOCKED' })]);
    // Our own write, hashed by the watcher while a virus scanner holds it: no deletion, the page stays in the tree.
    const write = fs.writeFile.bind(fs);
    (fs as { writeFile: typeof fs.writeFile }).writeFile = async (p, b, o) => {
      const st = await write(p, b, o);
      hold(PATH, 1);
      return st;
    };
    const now = await ws.readFile(PATH);
    await ws.saveFile(PATH, `${f.text}\nMine.\n`, { encoding: f.encoding, expectOid: now.oid });
    await settle(ws);
    expect(changes.filter((c) => c.kind === 'structure')).toEqual([]);
    expect(ws.tree.get().nodes.has(PATH)).toBe(true);
    ws.dispose();
  });
});

// Not timing tests: the 178-file board repository is committed and listed per test, which under a parallel `pnpm test`
// run can take longer than Vitest's 5 s default.
describe('docs-root candidates and preview (design-specs/Setup.md §8)', { timeout: 60_000 }, () => {
  it('lists the repo root and top-level folders with Markdown counts; docs/ is suggested', async () => {
    const fs = createMemoryFileSystem(setupBoardFiles());
    const git = createMemoryGitRepo(fs);
    await git.commitAll();
    const c = await listDocsRootCandidates({ fs, git });
    expect(c.map((x) => [x.label, x.markdownFileCount, x.suggested])).toEqual([
      ['/ (repo root)', 178, false],
      ['.github/', 3, false],
      ['apps/', 61, false],
      ['docs/', 15, true],
      ['infra/', 9, false],
      ['packages/', 87, false],
    ]);
    expect(c[0]).toMatchObject({ id: 'root', path: '' });
  });

  it('suggests the folder with most Markdown files without docs/, else the root', async () => {
    const fs = createMemoryFileSystem({ 'a/x.md': '#', 'b/x.md': '#', 'b/y.md': '#', 'README.md': '#' });
    const git = createMemoryGitRepo(fs);
    await git.commitAll();
    expect((await listDocsRootCandidates({ fs, git })).find((x) => x.suggested)?.path).toBe('b');
    const empty = createMemoryFileSystem({ 'src/main.ts': '' });
    const g2 = createMemoryGitRepo(empty);
    await g2.commitAll();
    expect(await listDocsRootCandidates({ fs: empty, git: g2 })).toEqual([
      { id: 'root', path: '', label: '/ (repo root)', markdownFileCount: 0, suggested: true },
    ]);
  });

  it('previews docs/ exactly as the board: root page, folders and pages alphabetical, "README.md + 3", "2 pages"', async () => {
    const files = setupBoardFiles();
    const fs = createMemoryFileSystem(files);
    const git = createMemoryGitRepo(fs);
    await git.commitAll();
    const p = await previewDocsRoot({ fs, git }, 'docs');
    expect(p.pageCount).toBe(15);
    expect(p.nodes?.map((n) => [n.kind, n.title, n.meta, n.depth])).toEqual([
      ['page', 'Platform docs', 'README.md', 0],
      ['folder', 'adr', '2 pages', 0],
      ['folderPage', 'Architecture', 'README.md + 3', 0],
      ['page', 'Getting started', 'getting-started.md', 0],
      ['page', 'Glossary', 'glossary.md', 0],
      ['folder', 'guides', '3 pages', 0],
      ['folderPage', 'Runbooks', 'README.md + 2', 0],
    ]);
    const root = await previewDocsRoot({ fs, git }, '');
    expect(root.pageCount).toBe(177); // 178 Markdown files; AGENTS.md is not a page (FR-AI-03)
    expect((await previewDocsRoot({ fs, git }, 'docs', { maxNodes: 3 })).nodes).toHaveLength(3);
  });
});

void (null as unknown as RelPath);
