import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, type ErrorCode } from '@gitedit/platform';
import { applyEdits, gitBlobOid, type TextEdit } from '@gitedit/text';
import { createMemoryAppData, loadUserOverrides } from '@gitedit/workspace';
import type { PageEditSession, UpdateView } from '../../src/services/types';
import { hashId } from '../../src/services/diagramDrafts';
import { describeError, keptStashOf, toAppErrorView } from '../../src/services/errors';
import { incomingReason } from '../../src/services/real/workspace';
import { OWN_OPERATION_MAX_MS, createRealContext } from '../../src/services/real/context';
import type { RealServicesDeps, RealUpdatesApi } from '../../src/services/real/deps';
import { FOUND_GIT, PLAIN_FOLDER, REPO_ID, ROOT, bytes, createHarness, eventually, type Harness } from './harness';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const DEPLOY = [
  '# Deploy to production',
  '',
  'Read the [API reference](../reference/api.md) and [missing page](./nope.md).',
  '',
  '## Pipeline',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Build] --> B[Deploy]',
  '```',
  '',
  'The budget is $E = mc^2$ per release.',
  '',
  '$$',
  '\\sum_{i=1}^{n} i',
  '$$',
  '',
].join('\n');
const API = '# API reference\n\n## Endpoints\n\nSee [deploy](../guides/deploy.md).\n';
const HOME = '# Acme docs\n\nStart with [Deploy](guides/deploy.md).\n';
/** BOM + CRLF: saves must keep both (FR-EDIT-02, FR-EDIT-16). */
const CRLF_BYTES = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('# Windows page\r\n\r\nFirst line.\r\nSecond line.\r\n')]);

const FILES = {
  '.gitedit/config.yml': CONFIG,
  'README.md': '# Repo readme\n',
  'docs/README.md': HOME,
  'docs/guides/deploy.md': DEPLOY,
  'docs/guides/windows.md': CRLF_BYTES,
  'docs/reference/api.md': API,
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function harness(files: Record<string, string | Uint8Array> = FILES): Promise<Harness> {
  current = await createHarness(files);
  return current;
}

async function openRepo(files: Record<string, string | Uint8Array> = FILES) {
  const h = await harness(files);
  const r = await h.services.repositories.open(ROOT);
  return { h, r };
}

describe('Mermaid without a sandbox (the web app without its sandbox origin, D-60)', () => {
  it('shows a note at once instead of waiting for a frame that never loads', async () => {
    current = await createHarness(FILES, { deps: { mermaidUrl: null } });
    const result = await current.services.pages.renderMermaid({ source: 'graph TD; A-->B', theme: 'light', startLine: 3, cacheKey: 'k' });
    expect(result.error).toEqual({ message: expect.stringMatching(/no diagram sandbox/), line: 3 });
  });
});

describe('repositories (FR-REPO-01..07)', () => {
  it('opens a configured repository: tree, current repository, recent list, window', async () => {
    const { h, r } = await openRepo();
    expect(r.kind).toBe('opened');
    if (r.kind !== 'opened') return;
    expect(r.repository).toMatchObject({
      displayName: 'acme/docs',
      absPath: ROOT,
      displayPath: '~/acme-docs',
      docsRoot: 'docs',
      docsRootLabel: 'docs/',
      docsRootSource: 'shared',
      readOnlyReason: null,
      leftOut: [],
    });
    expect(r.landing.path).toBe('docs/README.md');
    const tree = h.services.workspace.tree.get()!;
    const titles = [...tree.nodes.values()].map((n) => n.title);
    expect(titles).toEqual(expect.arrayContaining(['Acme docs', 'Deploy to production', 'API reference', 'Windows page']));
    expect(h.services.repositories.current.get()?.spaces).toEqual([{ name: 'Docs', root: 'docs', label: 'docs/', active: true }]);
    await eventually(() =>
      expect(h.services.repositories.recent.get()[0]).toMatchObject({ absPath: ROOT, displayName: 'acme/docs', docsRoot: 'docs', lastBranch: 'main' }),
    );
    expect(h.window.calls).toContain(`set-window ${ROOT} acme/docs`);
    // NFR-07: main grants the folder before the window registry and the host see it.
    expect(h.window.calls.indexOf(`confirm open ${ROOT}`)).toBeLessThan(h.window.calls.indexOf(`open-window ${ROOT}`));
    expect(h.services.workspace.config.get()).toMatchObject({ docsRoot: 'docs', markdown: { bullet: '-' }, configFileExists: true });
  });

  it('asks for a docs root, then writes the shared config (uncommitted) and opens', async () => {
    const { '.gitedit/config.yml': _c, ...rest } = FILES;
    const h = await harness(rest);
    const r = await h.services.repositories.open(ROOT);
    expect(r).toEqual({ kind: 'needs-docs-root', context: { absPath: ROOT, displayName: 'acme/docs', displayPath: '~/acme-docs' } });
    const candidates = await h.services.repositories.docsRootCandidates(ROOT);
    expect(candidates.find((c) => c.suggested)?.path).toBe('docs');
    const preview = await h.services.repositories.previewDocsRoot(ROOT, 'docs');
    expect(preview.pageCount).toBeGreaterThan(0);
    const opened = await h.services.repositories.confirmDocsRoot(ROOT, { root: 'docs', scope: 'shared' });
    expect(opened.kind).toBe('opened');
    expect(h.host.fs.readText('.gitedit/config.yml')).toContain('root: docs');
    expect(h.services.repositories.current.get()?.docsRoot).toBe('docs');
  });

  it('lands on the docs folder when the docs have no page yet (an empty clone)', async () => {
    // Regression: it landed on a page whose path was the docs folder: "Something went wrong".
    const h = await harness({ '.gitedit/config.yml': CONFIG, 'docs/images/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
    const r = await h.services.repositories.open(ROOT);
    expect(r).toMatchObject({ kind: 'opened', landing: { path: 'docs', folder: true } });
  });

  it('lets go of a folder Setup was about to open when the user leaves Setup (FR-REPO-12)', async () => {
    // Regression: after Setup › Back the window stayed registered for that folder, so the next repository opened in a
    // new window and the folder "focused" this empty one.
    const { '.gitedit/config.yml': _c, ...rest } = FILES;
    const h = await harness(rest);
    expect((await h.services.repositories.open(ROOT)).kind).toBe('needs-docs-root');
    expect(h.window.calls).toContain(`open-window ${ROOT}`);
    await h.services.repositories.close();
    expect(h.window.calls.at(-1)).toBe('set-window null GitEdit.md');
    // Opened after all: nothing is let go.
    expect((await h.services.repositories.open(ROOT)).kind).toBe('needs-docs-root');
    await h.services.repositories.confirmDocsRoot(ROOT, { root: 'docs', scope: 'local' });
    expect(h.window.calls.at(-1)).toBe(`set-window ${ROOT} acme/docs`);
  });

  it('keeps a local docs root out of the repository', async () => {
    const { '.gitedit/config.yml': _c, ...rest } = FILES;
    const h = await harness(rest);
    const opened = await h.services.repositories.confirmDocsRoot(ROOT, { root: 'docs', scope: 'local' });
    expect(opened.kind).toBe('opened');
    expect(await h.host.fs.stat('.gitedit/config.yml')).toBeNull();
    expect(h.services.repositories.current.get()).toMatchObject({ docsRoot: 'docs', docsRootSource: 'local' });
    // The choice belongs to this repository only: it is filed under the repository's id, nothing is global.
    expect(await h.host.appData.get(`repo/${REPO_ID}/overrides`)).toEqual({ docsRoot: 'docs' });
    expect(await loadUserOverrides(h.host.appData, 'repo-another')).toEqual({});
    expect((await h.host.appData.keys('')).filter((k) => /overrides|docs-?root/i.test(k))).toEqual([`repo/${REPO_ID}/overrides`]);
    await h.services.repositories.close();
    // The override is remembered: the next open skips Setup.
    expect((await h.services.repositories.open(ROOT)).kind).toBe('opened');
  });

  it('offers git init for a plain folder and closes back to Welcome', async () => {
    const { h } = await openRepo();
    expect(await h.services.repositories.open(PLAIN_FOLDER)).toMatchObject({ kind: 'not-a-repository', absPath: PLAIN_FOLDER });
    await h.services.repositories.close();
    expect(h.services.repositories.current.get()).toBeNull();
    expect(h.services.workspace.tree.get()).toBeNull();
    expect(h.host.calls).toContain('close');
  });

  it('asks main to grant a folder before the host opens, creates or clones into it; declining cancels (NFR-07)', async () => {
    const h = await harness();
    h.window.allowFolders = false;
    await expect(h.services.repositories.open(ROOT)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h.services.repositories.docsRootCandidates(ROOT)).rejects.toMatchObject({ code: 'CANCELLED' });
    // The memory host has no init/clone (UNSUPPORTED): CANCELLED shows the host was never asked.
    await expect(h.services.repositories.init(PLAIN_FOLDER)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(
      h.services.repositories.clone({ url: 'https://github.com/acme/platform.git', destination: '/work/src/platform' }).result,
    ).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(h.window.calls.filter((c) => c.startsWith('confirm '))).toEqual([
      `confirm open ${ROOT}`,
      `confirm open ${ROOT}`,
      `confirm init ${PLAIN_FOLDER}`,
      'confirm clone /work/src/platform',
    ]);
    expect(h.host.calls.filter((c) => c.startsWith('open '))).toEqual([]);

    h.window.allowFolders = true;
    expect((await h.services.repositories.open(ROOT)).kind).toBe('opened');
    expect(h.host.calls).toContain(`open ${ROOT}`);
  });

  it('checks clone URLs and suggests a destination', async () => {
    const h = await harness();
    expect(await h.services.repositories.checkCloneUrl('https://github.com/acme/platform.git')).toEqual({
      ok: true,
      transport: 'https',
      displayName: 'acme/platform',
    });
    expect(await h.services.repositories.checkCloneUrl('git@github.com:acme/platform.git')).toMatchObject({ ok: true, transport: 'ssh' });
    expect((await h.services.repositories.checkCloneUrl('ftp://x')).ok).toBe(false);
    expect(await h.services.repositories.suggestCloneDestination('https://github.com/acme/platform.git')).toBe('/work/src/platform');
  });
});

describe('workspace (FR-TREE-*, FR-LINK-02)', () => {
  it('resolves routes and breadcrumbs from the tree', async () => {
    const { h } = await openRepo();
    const ws = h.services.workspace;
    expect(await ws.resolveRoute('docs/guides/deploy.md')).toMatchObject({ kind: 'page', path: 'docs/guides/deploy.md' });
    expect(await ws.resolveRoute('docs/guides')).toMatchObject({ kind: 'folder-index', folder: 'docs/guides' });
    expect((await ws.resolveRoute('docs/nope.md')).kind).toBe('missing');
    const crumbs = await ws.breadcrumbs('docs/guides/deploy.md');
    expect(crumbs.map((c) => [c.label, c.kind, c.current])).toEqual([
      ['Acme docs', 'home', false],
      ['guides', 'folder', false],
      ['Deploy to production', 'page', true],
    ]);
    expect(await ws.relativeLink('docs/guides/deploy.md', 'docs/reference/api.md')).toBe('../reference/api.md');
    const index = await ws.folderIndex('docs/guides');
    expect(index.pages.map((p) => p.title)).toEqual(['Deploy to production', 'Windows page']);
    expect(index.pages[0]!.lastChange).toMatchObject({ kind: 'commit', subject: 'Initial docs' });
  });

  it('persists tree UI state per repository', async () => {
    const { h } = await openRepo();
    const ws = h.services.workspace;
    await ws.setCollapsed('docs/guides/', true);
    await ws.setShowAssets(true);
    await ws.setTreeLabels('filename');
    expect(ws.treeState.get()).toEqual({ labels: 'filename', showAssets: true, collapsed: { 'docs/guides/': true } });
    await ws.reveal('docs/guides/deploy.md');
    expect(ws.treeState.get().collapsed).toEqual({});
  });

  it('plans, applies and undoes a rename with link rewrites; open editors take the rewrite', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const homeSession = await h.services.pages.openEditor('docs/README.md');
    const incoming: string[] = [];
    homeSession.incoming.subscribe((e) => incoming.push(`${e.reason}:${e.text}`));
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
    expect(plan.needsConfirmation).toBe(true);
    expect(plan.summary.linksRewritten).toBeGreaterThan(0);
    const notes: string[] = [];
    h.services.notifications.subscribe((n) => notes.push(n.message));
    const applied = await h.services.workspace.apply(plan.id);
    expect(applied.resultPath).toBe('docs/reference/deploy.md');
    expect(h.host.fs.readText('docs/README.md')).toContain('(reference/deploy.md)');
    expect(h.host.fs.readText('docs/reference/api.md')).toContain('(deploy.md)');
    expect(incoming).toEqual([`link-rewrite:${h.host.fs.readText('docs/README.md')}`]);
    expect(notes.some((m) => m.startsWith('Moved'))).toBe(true);
    await eventually(() => expect(h.services.workspace.tree.get()!.nodes.has('docs/reference/deploy.md')).toBe(true));
    await h.services.workspace.undo(applied.id);
    expect(h.host.fs.readText('docs/README.md')).toBe(HOME);
    expect(h.host.fs.readText('docs/guides/deploy.md')).toBe(DEPLOY);
  });

  it('a move applied for an AI caller marks the links it rewrites in open pages as its change (FR-AI-27)', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const home = await h.services.pages.openEditor('docs/README.md');
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
    await h.services.workspace.apply(plan.id, { by: 'Chat' });
    expect(h.host.fs.readText('docs/README.md')).toContain('(reference/deploy.md)');
    expect(home.changeMarks?.get().some((m) => m.kind === 'ai' && m.by === 'Chat')).toBe(true);
    expect(h.services.pages.changeMarks.get().get('docs/README.md')?.ai).toBe('Chat');
    await home.close();
    // Closed, the page keeps its mark until it is committed.
    expect(h.services.pages.changeMarks.get().get('docs/README.md')?.ai).toBe('Chat');
  });

  it('a textEdits edit (checks fixes) reaches an open editor as a fix, its undo too; other edits stay link rewrites', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const api = await h.services.pages.openEditor('docs/reference/api.md');
    const incoming: { reason: string; text: string; edits: readonly TextEdit[]; addToHistory: boolean }[] = [];
    api.incoming.subscribe((e) => incoming.push(e));
    const at = API.indexOf('Endpoints');
    const plan = await h.services.workspace.plan({
      kind: 'textEdits',
      label: 'Fix 1 problem in API reference',
      files: [{ path: 'docs/reference/api.md', edits: [{ from: at, to: at + 'Endpoints'.length, insert: 'Routes' }] }],
    });
    const applied = await h.services.workspace.apply(plan.id);
    const fixed = API.replace('Endpoints', 'Routes');
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(fixed);
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ reason: 'fix', text: fixed, addToHistory: true });
    expect(applyEdits(API, incoming[0]!.edits)).toBe(fixed);
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(fixed);
    expect(api.state.get().writing).toBe(false);
    // The fix's Undo (the toast) reaches the editor the same way: one undo step of exactly its edits.
    await h.services.workspace.undo(applied.id);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API);
    expect(incoming.map((e) => e.reason)).toEqual(['fix', 'fix']);
    expect(incoming[1]!.text).toBe(API);
    expect(applyEdits(fixed, incoming[1]!.edits)).toBe(API);
    // A move that rewrites the open page's links is still a link rewrite.
    const move = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs' });
    await h.services.workspace.apply(move.id);
    expect(incoming.map((e) => e.reason)).toEqual(['fix', 'fix', 'link-rewrite']);
    expect(h.errors).toEqual([]);
  });

  it('incomingReason: fixes, restores and every other structural edit', () => {
    expect(incomingReason('textEdits')).toBe('fix');
    expect(incomingReason('restoreRevision')).toBe('restore');
    for (const kind of ['move', 'rename', 'delete', 'reorder', 'insertAsset', 'convertDiagram'] as const) expect(incomingReason(kind)).toBe('link-rewrite');
    expect(incomingReason(undefined)).toBe('link-rewrite');
  });
});

describe('pages (FR-MD-*, FR-EDIT-*)', () => {
  it('renders Read mode in the markdown worker: Mermaid, math, classified links, last change', async () => {
    const { h } = await openRepo();
    await eventually(async () => {
      const v = await h.services.pages.view('docs/guides/deploy.md');
      expect(v.rendered.links.find((l) => l.href.includes('nope'))?.kind).toBe('broken');
      return v;
    });
    const v = await h.services.pages.view('docs/guides/deploy.md');
    expect(v).toMatchObject({ title: 'Deploy to production', kind: 'page', gitStatus: null, hasPreviousVersion: true, readOnlyReason: null });
    expect(v.lastCommit).toMatchObject({ kind: 'commit', subject: 'Initial docs', authorName: 'Maria Keller' });
    expect(v.fileInfo).toEqual({ eolLabel: 'LF', encodingLabel: 'UTF-8', language: 'Markdown' });
    expect(v.rendered.blocks.some((b) => b.mermaid?.source.includes('flowchart LR'))).toBe(true);
    expect(v.rendered.blocks.some((b) => b.html.includes('katex'))).toBe(true);
    expect(v.rendered.links.find((l) => l.href.includes('api.md'))).toMatchObject({ kind: 'internal-page', target: 'docs/reference/api.md' });
    expect(v.rendered.outline.map((o) => o.text)).toEqual(['Deploy to production', 'Pipeline']);
    expect(await h.services.pages.resolveLink('docs/guides/deploy.md', '../reference/api.md#endpoints')).toEqual({
      kind: 'page',
      path: 'docs/reference/api.md',
      anchor: 'endpoints',
    });
    expect((await h.services.pages.resolveLink('docs/guides/deploy.md', './nope.md')).kind).toBe('broken');
    expect(await h.services.pages.resolveLink('docs/guides/deploy.md', 'https://example.com')).toEqual({ kind: 'external', url: 'https://example.com' });
    expect(h.services.pages.assetUrl('docs/guides/a b.png', null)).toBe('gitedit-asset://repo-acme-docs/worktree/docs/guides/a%20b.png');
    const crlf = await h.services.pages.view('docs/guides/windows.md');
    expect(crlf.fileInfo).toMatchObject({ eolLabel: 'CRLF', encodingLabel: 'UTF-8 BOM' });
  });

  it('writes every edit to the file shortly after it, byte-exactly through the codec (CRLF + BOM kept; D-36)', async () => {
    const { h } = await openRepo();
    const s = await h.services.pages.openEditor('docs/guides/windows.md');
    expect(s.initial.text).toBe('# Windows page\n\nFirst line.\nSecond line.\n');
    const at = s.initial.text.indexOf('Second');
    edit(s, at, at, 'A new ');
    expect(s.state.get().writing).toBe(true);
    const expected = [0xef, 0xbb, 0xbf, ...bytes('# Windows page\r\n\r\nFirst line.\r\nA new Second line.\r\n')];
    await eventually(async () => expect([...(await h.host.fs.readFile('docs/guides/windows.md'))]).toEqual(expected));
    await eventually(() => expect(s.state.get()).toMatchObject({ writing: false, error: null, deleted: false }));
    expect(s.state.get().lastWrittenAt).not.toBeNull();
    // Undoing back to the original text gives the original bytes back.
    edit(s, at, at + 'A new '.length, '');
    await s.flush();
    expect([...(await h.host.fs.readFile('docs/guides/windows.md'))]).toEqual([...CRLF_BYTES]);
    expect(h.errors).toEqual([]);
  });

  it('flush (Mod+S) and close write at once (D-36)', async () => {
    // A long write delay: only flush and close write.
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const slow = current;
    await slow.services.repositories.open(ROOT);
    const s = await slow.services.pages.openEditor('docs/reference/api.md');
    edit(s, 0, 0, 'Flushed. ');
    await new Promise((r) => setTimeout(r, 50));
    expect(slow.host.fs.readText('docs/reference/api.md')).toBe(API);
    await s.flush();
    expect(slow.host.fs.readText('docs/reference/api.md')).toBe(`Flushed. ${API}`);
    edit(s, 0, 0, 'Closed. ');
    await s.close();
    expect(slow.host.fs.readText('docs/reference/api.md')).toBe(`Closed. Flushed. ${API}`);
    // flushAll writes every open page (before git operations, window close, quit).
    const t = await slow.services.pages.openEditor('docs/README.md');
    edit(t, 0, 0, 'All. ');
    await slow.services.pages.flushAll();
    expect(slow.host.fs.readText('docs/README.md')).toBe(`All. ${HOME}`);
  });

  it('takes a change made on disk at once and marks it "changed outside GitEdit.md" (FR-REPO-09, D-36)', async () => {
    const { h } = await openRepo();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const incoming: { reason: string; addToHistory: boolean }[] = [];
    s.incoming.subscribe((e) => incoming.push({ reason: e.reason, addToHistory: e.addToHistory }));
    await h.host.writeExternal('docs/reference/api.md', `${API}\nAdded elsewhere.\n`);
    await eventually(() => expect(incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]));
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(`${API}\nAdded elsewhere.\n`);
    const marks = s.changeMarks!.get();
    expect(marks).toEqual([expect.objectContaining({ kind: 'external', by: 'outside GitEdit.md' })]);
    expect(`${API}\nAdded elsewhere.\n`.slice(marks[0]!.from, marks[0]!.to)).toContain('Added elsewhere.');
    expect(h.services.pages.changeMarks.get().get('docs/reference/api.md')).toEqual({ ai: null, ais: [], external: true });
    expect(s.state.get().conflict).toBeNull();
    // Retyping the marked text takes the mark away.
    const from = marks[0]!.from;
    edit(s, from, marks[0]!.to, 'Rewritten.\n');
    expect(s.changeMarks!.get()).toEqual([]);
    await s.flush();
  });

  it('edits not written yet are combined with a change on disk, also word by word on one line (D-36, D-37)', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const incoming: { reason: string; addToHistory: boolean }[] = [];
    s.incoming.subscribe((e) => incoming.push({ reason: e.reason, addToHistory: e.addToHistory }));
    // Far apart: both kept, and the result is written.
    edit(s, 0, 0, 'Mine.\n\n');
    await h.host.writeExternal('docs/reference/api.md', `${API}\nTheirs.\n`);
    await eventually(() => expect(incoming).toHaveLength(1));
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    expect(s.state.get().conflict).toBeNull();
    await s.flush();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    // Regression: different words of one line (and neighbouring lines) were a conflict for the line merge, and the
    // version on disk replaced what the user typed.
    const disk = `Mine.\n\n${API}\nTheirs.\n`;
    const at = disk.indexOf('See [deploy]');
    edit(s, at, at + 'See'.length, 'Read');
    await h.host.writeExternal(
      'docs/reference/api.md',
      disk.replace('(../guides/deploy.md).', '(../guides/deploy.md) first.').replace('Theirs.', 'Theirs, too.'),
    );
    await eventually(() => expect(incoming).toHaveLength(2));
    const both = disk.replace('See [deploy](../guides/deploy.md).', 'Read [deploy](../guides/deploy.md) first.').replace('Theirs.', 'Theirs, too.');
    expect(incoming[1]).toEqual({ reason: 'external-reload', addToHistory: false });
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(both);
    expect(s.state.get().conflict).toBeNull();
    await s.flush();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(both);
    expect(h.errors).toEqual([]);
  });

  it('edits not written yet that a change on disk made at the same words wait for the user: nothing is written until they chose (D-37)', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const incoming: { reason: string; addToHistory: boolean }[] = [];
    s.incoming.subscribe((e) => incoming.push({ reason: e.reason, addToHistory: e.addToHistory }));
    const theirs = API.replace('## Endpoints', '## Routes').replace('# API reference', '# API reference (v2)');
    const at = API.indexOf('Endpoints');
    edit(s, at, at + 'Endpoints'.length, 'Calls');
    await h.host.writeExternal('docs/reference/api.md', theirs);
    await eventually(() => expect(s.state.get().conflict).not.toBeNull());
    const conflict = s.state.get().conflict!;
    expect(conflict).toMatchObject({ round: 1, changedAgain: false });
    // Only the heading both changed is to decide; the title the other program changed is combined already.
    expect(conflict.doc.regions).toEqual([expect.objectContaining({ mine: '## Calls', theirs: '## Routes' })]);
    // The editor keeps the user's version; the file keeps the other program's: nothing is written, also on flush.
    expect(incoming).toEqual([]);
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Calls'));
    await expect(s.flush()).rejects.toMatchObject({ code: 'CONFLICT' });
    await h.services.pages.flushAll();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(theirs);
    // Nothing else changes the page meanwhile (an AI edit would be lost in the user's choice).
    expect(() => s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Chat' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));

    // The file changes again elsewhere while the user chooses: noted, and combined after the choice.
    await h.host.writeExternal('docs/reference/api.md', `${theirs}\nAppended meanwhile.\n`);
    await eventually(() => expect(s.state.get().conflict?.changedAgain).toBe(true));
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`${theirs}\nAppended meanwhile.\n`);

    // Both, the user's first: one undoable change, the newer change combined, written at once.
    s.resolveConflict({ c1: { kind: 'both', order: 'mine-first' } });
    expect(s.state.get().conflict).toBeNull();
    expect(incoming[0]).toEqual({ reason: 'external-reload', addToHistory: true });
    const result = `${theirs.replace('## Routes', '## Calls\n## Routes')}\nAppended meanwhile.\n`;
    await eventually(() => expect(h.host.fs.readText('docs/reference/api.md')).toBe(result));
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(result);
    // What came from the file is marked; the user's own heading is not.
    const marks = s.changeMarks!.get().map((m) => result.slice(m.from, m.to));
    expect(marks.join('|')).toContain('(v2)');
    expect(marks.join('|')).toContain('## Routes');
    expect(marks.join('|')).toContain('Appended meanwhile.');
    expect(marks.join('|')).not.toContain('## Calls');
    expect(h.errors).toEqual([]);
  });

  it('asks again when the version the user chose meets a newer change at the same words (a follow-up, D-37)', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const at = API.indexOf('Endpoints');
    edit(s, at, at + 'Endpoints'.length, 'Calls');
    await h.host.writeExternal('docs/reference/api.md', API.replace('Endpoints', 'Routes'));
    await eventually(() => expect(s.state.get().conflict?.round).toBe(1));
    await h.host.writeExternal('docs/reference/api.md', API.replace('Endpoints', 'Paths'));
    await eventually(() => expect(s.state.get().conflict?.changedAgain).toBe(true));
    // The user keeps their heading; the newer file changed the same heading again: round 2, theirs against the newer file.
    s.resolveConflict({ c1: { kind: 'mine' } });
    await eventually(() => expect(s.state.get().conflict?.round).toBe(2));
    expect(s.state.get().conflict!.doc.regions).toEqual([expect.objectContaining({ mine: '## Calls', theirs: '## Paths' })]);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Paths'));
    // This time the file's version: the page takes it, and nothing is left to write.
    s.resolveConflict({ c1: { kind: 'theirs' } });
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Paths'));
    await s.flush();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Paths'));
    expect(s.state.get().conflict).toBeNull();

    // Deleted while the user chooses: after the choice the page says so, with "Put it back" (the choice is kept).
    edit(s, at, at + 'Paths'.length, 'Calls');
    await h.host.writeExternal('docs/reference/api.md', API.replace('Endpoints', 'Routes'));
    await eventually(() => expect(s.state.get().conflict?.round).toBe(1));
    await h.host.fs.remove('docs/reference/api.md');
    await eventually(() => expect(s.state.get().conflict?.changedAgain).toBe(true));
    s.resolveConflict({ c1: { kind: 'mine' } });
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Calls'));
    await s.putBack();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Calls'));
    expect(h.errors).toEqual([]);
  });

  it('a page left while the user has to choose keeps its version and the choice: opened again, it asks again (D-37)', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const notes: { message: string; action?: unknown }[] = [];
    h.services.notifications.subscribe((n) => notes.push({ message: n.message, ...(n.action ? { action: n.action } : {}) }));
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const at = API.indexOf('Endpoints');
    edit(s, at, at + 'Endpoints'.length, 'Calls');
    // The other program writes just before the page closes (the watcher or the close's own write meets the change).
    await h.host.writeExternal('docs/reference/api.md', API.replace('Endpoints', 'Routes'));
    await s.close();
    expect(notes).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('Your last edits are not saved until you choose which version to keep.'),
        action: { label: 'Open page', kind: 'open-page', targetId: 'docs/reference/api.md' },
      }),
    ]);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Routes'));
    // Read shows the user's version meanwhile; a window close asks first (the version is not on disk).
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Calls'));
    expect(h.pages.sessions.get('docs/reference/api.md')?.pending).toBe(true);
    const again = await h.services.pages.openEditor('docs/reference/api.md');
    expect(again.state.get().conflict?.doc.regions).toEqual([expect.objectContaining({ mine: '## Calls', theirs: '## Routes' })]);
    again.resolveConflict({ c1: { kind: 'mine' } });
    await again.close();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API.replace('Endpoints', 'Calls'));
    expect(h.pages.sessions.has('docs/reference/api.md')).toBe(false);
    expect(h.errors).toEqual([]);
  });

  it('a page deleted on disk stops writing until "Put it back" (FR-REPO-09, D-36)', async () => {
    const { h } = await openRepo();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    await h.host.fs.remove('docs/reference/api.md');
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    edit(s, 0, 0, 'Still here. ');
    await new Promise((r) => setTimeout(r, 100));
    await expect(h.host.fs.readFile('docs/reference/api.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await s.putBack();
    expect(s.state.get().deleted).toBe(false);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Still here. ${API}`);
  });

  it('AI edits are written and marked as the AI’s; the marks outlive the editor (FR-AI-22, FR-AI-27, D-36)', async () => {
    const { h } = await openRepo();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    s.applyAiEdit!([{ from: s.initial.text.length, to: s.initial.text.length, insert: 'Added by the agent.\n' }], { by: 'Agent' });
    expect(s.changeMarks!.get()).toEqual([
      expect.objectContaining({ kind: 'ai', by: 'Agent', from: API.length, to: API.length + 'Added by the agent.\n'.length }),
    ]);
    await s.close();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`${API}Added by the agent.\n`);
    expect(h.services.pages.changeMarks.get().get('docs/reference/api.md')).toEqual({ ai: 'Agent', ais: ['Agent'], external: false });
    // The file changes while no editor has it open: the marks follow the text.
    await h.host.writeExternal('docs/reference/api.md', `Intro.\n\n${API}Added by the agent.\n`);
    await h.workspace.remote.idle();
    const again = await h.services.pages.openEditor('docs/reference/api.md');
    const m = again.changeMarks!.get();
    expect(m).toHaveLength(1);
    expect(again.initial.text.slice(m[0]!.from, m[0]!.to)).toBe('Added by the agent.\n');
    // The user's own edit elsewhere keeps the mark; Undo-like replacing of the AI's text removes it.
    edit(again, 0, 0, 'Mine. ');
    expect(again.changeMarks!.get()).toHaveLength(1);
    const { from, to } = again.changeMarks!.get()[0]!;
    edit(again, from, to, '');
    expect(again.changeMarks!.get()).toEqual([]);
    expect(h.services.pages.changeMarks.get().has('docs/reference/api.md')).toBe(false);
  });

  it('drafts of earlier versions: listed, compared with the disk, restored into the file or discarded (D-28, D-36)', async () => {
    const { h } = await openRepo();
    const repoId = h.services.repositories.current.get()!.id;
    const put = async (path: string, text: string, base: string | null) =>
      h.host.appData.drafts.put({
        repoId,
        path,
        baseBlobOid: base === null ? null : await gitBlobOid(bytes(base)),
        text,
        savedAt: Date.parse('2026-10-01T10:00:00Z'),
      });
    await put('docs/reference/api.md', `${API}Draft line.\n`, API);
    const listed = await h.services.pages.listDrafts();
    expect(listed).toMatchObject([{ path: 'docs/reference/api.md', title: 'API reference' }]);
    expect(h.services.pages.drafts.get()).toBe(listed);
    // Opening the page does not take the draft (it is restored only from the dialog).
    const open = await h.services.pages.openEditor('docs/reference/api.md');
    expect(open.initial.text).toBe(API);
    await open.close();

    const unchanged = await h.services.pages.draftDiff('docs/reference/api.md');
    expect(unchanged).toMatchObject({ disk: 'unchanged', title: 'API reference' });
    expect(unchanged.diff).toMatchObject({ left: { label: 'On disk' }, right: { label: 'Your draft' }, additions: 1, deletions: 0, chip: 'Draft' });

    // The file changed on the line the draft touched: a conflict; restoring writes the draft over it.
    await h.host.writeExternal('docs/reference/api.md', `${API}Disk line.\n`);
    await h.workspace.remote.idle();
    expect(await h.services.pages.draftDiff('docs/reference/api.md')).toMatchObject({ disk: 'conflict' });
    expect(await h.services.pages.restoreDraft('docs/reference/api.md')).toEqual({ recreated: false });
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`${API}Draft line.\n`);
    expect(await h.services.pages.listDrafts()).toEqual([]);

    // With the page open, Restore goes through its editor (one undoable change) and is written.
    await put('docs/README.md', `${HOME}From the draft.\n`, HOME);
    const home = await h.services.pages.openEditor('docs/README.md');
    const reasons: string[] = [];
    home.incoming.subscribe((e) => reasons.push(e.reason));
    await h.services.pages.restoreDraft('docs/README.md');
    expect(reasons).toEqual(['restore']);
    expect(h.host.fs.readText('docs/README.md')).toBe(`${HOME}From the draft.\n`);
    await home.close();

    // Deleted on disk: restoring writes the draft back as the file; discard drops a draft and keeps the file.
    await put('docs/guides/windows.md', 'Kept. # Windows page\n\nFirst line.\nSecond line.\n', '# Windows page\n');
    await h.host.fs.remove('docs/guides/windows.md');
    await h.workspace.remote.idle();
    const gone = await h.services.pages.draftDiff('docs/guides/windows.md');
    expect(gone.disk).toBe('deleted');
    expect(gone.diff.left.detail).toBe('deleted');
    expect(await h.services.pages.restoreDraft('docs/guides/windows.md')).toEqual({ recreated: true });
    expect(h.host.fs.readText('docs/guides/windows.md')).toBe('Kept. # Windows page\n\nFirst line.\nSecond line.\n');

    await put('docs/reference/api.md', 'Throwaway.\n', `${API}Draft line.\n`);
    expect((await h.services.pages.listDrafts()).map((x) => x.path)).toEqual(['docs/reference/api.md']);
    await h.services.pages.discardDraft('docs/reference/api.md');
    expect(await h.services.pages.listDrafts()).toEqual([]);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`${API}Draft line.\n`);
    await expect(h.services.pages.draftDiff('docs/reference/api.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('diffs two texts of a page for the compare dialogs (D-28)', async () => {
    const { h } = await openRepo();
    const d = await h.services.pages.diffTexts({
      path: 'docs/reference/api.md',
      oldText: '# API\n\nMine.\n',
      newText: '# API\n\nTheirs.\n',
      left: { label: 'On disk', detail: 'the file now' },
      right: { label: 'Your draft', detail: 'kept by an earlier version' },
    });
    expect(d).toMatchObject({ path: 'docs/reference/api.md', displayPath: 'reference/api.md', additions: 1, deletions: 1, binary: null, chip: null });
    expect(d.rendered.some((b) => b.change !== 'same')).toBe(true);
    expect(d.changes.length).toBeGreaterThan(0);
  });

  it('time travel and restore through the git port (FR-GIT-09)', async () => {
    const { h } = await openRepo();
    const first = (await h.host.git.snapshot()).head.oid!;
    h.host.fs.writeText('docs/reference/api.md', '# API reference v2\n');
    await h.host.git.commitAll('Rewrite API page');
    const rev = await h.services.pages.atRevision('docs/reference/api.md', first);
    expect(rev).toMatchObject({
      sha: first,
      shortSha: first.slice(0, 7),
      subject: 'Initial docs',
      authorName: 'Maria Keller',
      pathAtRevision: 'docs/reference/api.md',
    });
    expect(rev.rendered.outline[0]?.text).toBe('API reference');
    const restored = await h.services.pages.restoreRevision('docs/reference/api.md', first);
    expect(restored.undoable).toBe(true);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API);
  });

  it('Copy page as Markdown prefers the open buffer', async () => {
    const { h } = await openRepo();
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(API);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    edit(s, 0, 0, 'X');
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(`X${API}`);
  });
});

describe('diagrams: changes on disk, drafts of earlier versions, the editor writer (NFR-05, FR-REPO-09, D-36)', () => {
  const FLOW = 'docs/guides/flow.drawio';
  const XML = `<mxfile host="test">
  <diagram id="p1" name="Page-1">
    <mxGraphModel>
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`;
  const withBox = (label: string) =>
    XML.replace(
      '      </root>',
      `        <mxCell id="b" value="${label}" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry" /></mxCell>\n      </root>`,
    );

  it('reports changes by other apps to an open diagram, never its own saves', async () => {
    const { h } = await openRepo({ ...FILES, [FLOW]: XML });
    const file = await h.services.diagrams.open(FLOW);
    const changes: unknown[] = [];
    const t = h.services.diagrams.track(FLOW, file.oid, (c) => changes.push(c));
    const saved = await h.services.diagrams.save({ path: FLOW, xml: withBox('Mine'), expectOid: file.oid });
    t.update(saved.oid);
    await new Promise((r) => setTimeout(r, 300));
    expect(changes).toEqual([]);
    await h.host.writeExternal(FLOW, withBox('Theirs'));
    await eventually(() => expect(changes).toEqual([{ kind: 'changed', diskOid: expect.stringMatching(/^[0-9a-f]{40}$/) }]));
    // A file that exists is never overwritten by a "write it back" save.
    await expect(h.services.diagrams.save({ path: FLOW, xml: withBox('Mine'), expectOid: null })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(h.services.diagrams.save({ path: FLOW, xml: withBox('Mine'), expectOid: saved.oid })).rejects.toMatchObject({ code: 'CONFLICT' });
    t.dispose();
  });

  it('lists, reads and discards the diagram drafts an earlier version kept in app data (none are written any more, D-36)', async () => {
    const { h } = await openRepo({ ...FILES, [FLOW]: XML });
    const file = await h.services.diagrams.open(FLOW);
    const repoId = h.ctx.repo.get()!.repoId;
    const draft = {
      id: FLOW,
      target: { kind: 'file', path: FLOW },
      format: 'drawio',
      baseOid: file.oid,
      savedAt: '2026-10-01T10:00:00.000Z',
      xml: withBox('Draft'),
    };
    await h.host.appData.set(`diagram-drafts/${repoId}/${hashId(FLOW)}`, { v: 1, draft });
    expect((await h.services.diagrams.listDrafts()).map((x) => [x.id, x.baseOid])).toEqual([[FLOW, file.oid]]);
    expect((await h.services.diagrams.draft(FLOW))?.xml).toBe(withBox('Draft'));
    await h.services.diagrams.discardDraft(FLOW);
    expect(await h.services.diagrams.listDrafts()).toEqual([]);
    expect(await h.host.appData.keys('diagram-drafts/')).toEqual([]);
  });

  it("the open editor's writer runs on flushWrites and before git operations (D-36)", async () => {
    const { h } = await openRepo({ ...FILES, [FLOW]: XML });
    const calls: string[] = [];
    const off = h.services.diagrams.registerWriter(async () => void calls.push('write'));
    await h.services.diagrams.flushWrites();
    await h.ctx.flushWrites();
    await h.ctx.ownOperation(async () => calls.push('git'));
    expect(calls).toEqual(['write', 'write', 'write', 'git']);
    off();
    await h.ctx.flushWrites();
    expect(calls).toHaveLength(4);
  });

  it("a new diagram's first write does not wait for itself (D-36)", async () => {
    // Regression: the first write of a new diagram is a workspace edit; planning it wrote everything pending first,
    // including the diagram editor, whose writer waits for the write in progress: the slash menu's new diagram hung on
    // "Saving…".
    const { h } = await openRepo({ ...FILES, [FLOW]: XML });
    let inProgress: Promise<unknown> = Promise.resolve();
    const off = h.services.diagrams.registerWriter(async () => void (await inProgress));
    const first = (inProgress = h.services.diagrams.create({ page: 'docs/README.md', format: 'drawio', xml: withBox('New'), name: 'sketch' }));
    const created = await Promise.race([first, sleep(4000).then(() => 'hung' as const)]);
    expect(created).not.toBe('hung');
    const atPath = (inProgress = h.services.diagrams.createAt({ path: 'docs/guides/second.drawio', xml: withBox('Second') }));
    expect(await Promise.race([atPath, sleep(4000).then(() => 'hung' as const)])).toMatchObject({ path: 'docs/guides/second.drawio' });
    off();
    // Git operations and closing the window still wait for the editor's write.
    const calls: string[] = [];
    const off2 = h.services.diagrams.registerWriter(async () => void calls.push('write'));
    await h.services.workspace.plan({ kind: 'createPage', folder: 'docs', title: 'More' }).then((p) => h.services.workspace.discardPlan(p.id));
    expect(calls).toEqual([]);
    await h.ctx.flushWrites();
    expect(calls).toEqual(['write']);
    off2();
  });

  it('a new diagram the check refuses where the asset settings put it is never written, also outside the docs (FR-AI-10)', async () => {
    // The asset settings put a page's files outside the docs root, where nothing can delete them again from the tree.
    const config = `${CONFIG}assets:\n  strategy: custom\n  customPath: 'assets/{pagePath}'\n`;
    const { h } = await openRepo({ ...FILES, '.gitedit/config.yml': config });
    const checked: string[] = [];
    const created = h.services.diagrams.create({
      page: 'docs/README.md',
      format: 'drawio',
      xml: withBox('New'),
      name: 'sketch',
      check: (path) => {
        checked.push(path);
        if (!path.startsWith('docs/')) throw new GitEditError('PERMISSION_DENIED', 'AI changes only files in the docs (docs/).');
      },
    });
    await expect(created).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // Regression: the diagram was written before the check, and the clean-up could not delete it outside the docs.
    expect(checked).toHaveLength(1);
    expect(checked[0]).toMatch(/^assets\/.*sketch\.drawio$/);
    expect(await h.host.fs.stat(checked[0]!)).toBeNull();
    // One the check lets through is written.
    const ok = await h.services.diagrams.create({ page: 'docs/README.md', format: 'drawio', xml: withBox('New'), name: 'sketch', check: () => {} });
    expect(ok.path).toBe(checked[0]);
    expect(await h.host.fs.stat(ok.path)).not.toBeNull();
  });
});

describe('search (FR-LINK-01)', () => {
  it('quick open matches titles and headings, records visits', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const r = await h.services.search.quickOpen('depl', { currentPage: 'docs/reference/api.md' });
    expect(r.mode).toBe('search');
    expect(r.pages[0]).toMatchObject({ title: 'Deploy to production', path: 'docs/guides/deploy.md' });
    expect(r.pages[0]!.highlight.length).toBeGreaterThan(0);
    expect(r.indexing).toBe(false);
    const hd = await h.services.search.quickOpen('#pipe');
    expect(hd.mode).toBe('headings');
    expect(hd.headings[0]).toMatchObject({ text: 'Pipeline', anchor: 'pipeline', pagePath: 'docs/guides/deploy.md', pageTitle: 'Deploy to production' });
    await h.services.search.recordVisit('docs/reference/api.md');
    expect(h.services.search.recentPages.get()).toEqual([{ title: 'API reference', path: 'docs/reference/api.md' }]);
    const empty = await h.services.search.quickOpen('');
    expect(empty.mode).toBe('recent');
    expect(empty.pages.map((p) => p.path)).toEqual(['docs/reference/api.md']);
    const none = await h.services.search.quickOpen('zzzzqq', { currentPage: 'docs/guides/deploy.md' });
    expect(none.total).toBe(0);
    expect(none.createTarget).toEqual({ folder: 'docs/guides', label: 'guides/' });
  });
});

describe('full-text search (FR-SRCH-01)', () => {
  const TAGGED =
    '---\ntitle: Release checklist\ntags: [release, ops]\nstatus: draft\n---\n\nFreeze the **main** branch.\n\n## Smoke tests\n\nRun `pnpm e2e` before tagging.\n';
  const search = async (h: Harness, q: string, filters = {}) => {
    const r = await h.services.search.fullText(q, { filters });
    return { ...r, paths: r.hits.map((x) => x.path) };
  };

  it('indexes the docs root: snippets, sections, Markdown stripped, pages outside the root left out', async () => {
    const { h } = await openRepo({ ...FILES, 'docs/guides/release.md': TAGGED });
    await h.workspace.remote.idle();
    const r = await search(h, 'budget release');
    expect(r).toMatchObject({ indexing: false, searched: true, total: 1, paths: ['docs/guides/deploy.md'] });
    const hit = r.hits[0]!;
    expect(hit.title).toBe('Deploy to production');
    expect(hit.heading).toEqual({ text: 'Pipeline', anchor: 'pipeline', marks: [] });
    expect(hit.snippet).toContain('The budget is E = mc^2 per release.');
    expect(hit.marks.map((m) => hit.snippet.slice(m.from, m.to))).toEqual(['budget', 'release']);
    // Link targets and front matter are not text; the repo README is outside the docs root.
    expect((await search(h, 'nope')).total).toBe(0);
    expect((await search(h, 'readme')).total).toBe(0);
    expect((await search(h, 'pnpm e2e')).hits[0]).toMatchObject({
      path: 'docs/guides/release.md',
      title: 'Release checklist',
      heading: { anchor: 'smoke-tests' },
    });
    expect(r.facets).toEqual({
      tags: [
        { value: 'ops', count: 1 },
        { value: 'release', count: 1 },
      ],
      statuses: [{ value: 'draft', count: 1 }],
    });
  });

  it('filters by folder, tag and status; filters alone list pages', async () => {
    const { h } = await openRepo({ ...FILES, 'docs/guides/release.md': TAGGED });
    await h.workspace.remote.idle();
    expect((await search(h, 'deploy')).paths.sort()).toEqual(['docs/README.md', 'docs/guides/deploy.md', 'docs/reference/api.md']);
    expect((await search(h, 'deploy', { folder: 'docs/guides' })).paths).toEqual(['docs/guides/deploy.md']);
    expect((await search(h, '', { tags: ['ops'] })).paths).toEqual(['docs/guides/release.md']);
    expect((await search(h, 'main', { statuses: ['published'] })).total).toBe(0);
    expect(await search(h, '')).toMatchObject({ searched: false, total: 0 });
  });

  it('follows the editor’s writes, external edits and deletions', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    edit(s, API.length, API.length, '\nRate limits apply per zebrafish.\n');
    await s.flush();
    expect((await search(h, 'zebrafish')).paths).toEqual(['docs/reference/api.md']);
    await s.close();
    await h.host.writeExternal('docs/README.md', '# Acme docs\n\nNow about narwhals.\n');
    await eventually(async () => expect((await search(h, 'narwhals')).paths).toEqual(['docs/README.md']));
    expect((await search(h, 'start')).paths).not.toContain('docs/README.md');
    await h.host.fs.remove('docs/README.md');
    await eventually(async () => expect((await search(h, 'narwhals')).total).toBe(0));
  });

  it('cancels with CANCELLED', async () => {
    const { h } = await openRepo();
    const ac = new AbortController();
    ac.abort();
    await expect(h.services.search.fullText('deploy', { signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('finds word forms in the user’s languages and keeps the index until the repository leaves the list (F36)', async () => {
    const GERMAN = '# Notizen\n\nDas Haus am See.\n';
    const { h } = await openRepo({ ...FILES, 'docs/notizen.md': GERMAN });
    await h.workspace.remote.idle();
    // English stems for every page by default; German ones once German is one of the user's languages.
    expect((await search(h, 'deploying')).paths).toContain('docs/guides/deploy.md');
    expect((await search(h, 'Häusern')).total).toBe(0);
    await h.services.settings.update({ spellcheck: { enabled: true, languages: ['en-US', 'de-DE'] } });
    expect((await search(h, 'Häusern')).paths).toEqual(['docs/notizen.md']);
    await eventually(() => expect(h.host.appData.values.has(`repo/${REPO_ID}/search-index`)).toBe(true));
    const id = h.services.repositories.recent.get()[0]!.id;
    await h.services.repositories.close();
    await h.services.repositories.removeRecent(id);
    expect(h.host.appData.values.has(`repo/${REPO_ID}/search-index`)).toBe(false);
  });
});

describe('"Download into repo" (F15, FR-ASSET-01)', () => {
  it('fetches the image in the host and stores it as an asset of the page, undoably', async () => {
    const { h } = await openRepo();
    const page = 'docs/guides/deploy.md';
    const r = await h.services.pages.downloadImage(page, 'https://cdn.example/brand/logo.svg?v=2', { alt: 'Logo' });
    expect(h.host.calls).toContain('download-image https://cdn.example/brand/logo.svg?v=2');
    expect(r.path).toMatch(/^docs\/guides\/.*logo\.png$/);
    expect(r.link).toMatch(/logo\.png$/);
    expect(r.link.startsWith('docs/')).toBe(false);
    expect(h.host.fs.readText(r.path)).not.toBeNull();
    // A failure in the host stores nothing.
    await expect(h.services.pages.downloadImage(page, 'https://cdn.example/missing.png')).rejects.toMatchObject({ code: 'NETWORK' });
  });
});

describe('shell services', () => {
  it('settings persist and drive the theme', async () => {
    const h = await harness();
    await h.services.settings.update({ theme: 'dark', sourceSplit: false });
    expect(h.services.app.theme.get()).toBe('dark');
    expect(h.services.settings.value.get().sourceSplit).toBe(false);
    expect(h.host.appData.values.get('settings')).toMatchObject({ theme: 'dark' });
    expect(h.window.calls).toContain('theme dark');
  });

  it('tells main the setting "Images from other websites" and what the user loaded (B7)', async () => {
    const h = await harness();
    await eventually(async () => expect(h.window.calls).toContain('remote-images load'));
    await h.services.settings.update({ remoteImages: 'click-to-load' });
    expect(h.window.calls.filter((c) => c.startsWith('remote-images'))).toEqual(['remote-images load', 'remote-images click-to-load']);
    await h.services.system.allowRemoteImages?.(['https://cdn.example/a.png']);
    expect(h.window.calls).toContain('allow-images https://cdn.example/a.png');
    await h.services.settings.reset();
    expect(h.window.calls.filter((c) => c.startsWith('remote-images')).at(-1)).toBe('remote-images load');
  });

  it('about, accounts, system', async () => {
    const h = await harness();
    expect(await h.services.app.about!()).toEqual({
      versions: [{ name: 'Electron', version: '44.5.1' }],
      git: { version: 'git 2.52.0 (system)', path: '/usr/bin/git', source: 'found', supported: true },
    });
    // F3: in the browser (main's device flow), with where to choose the repositories the GitHub App may reach.
    const browser = { status: 'signed-in', login: 'maria-keller', method: 'browser', accessUrl: 'https://github.com/apps/gitedit-md/installations/new' };
    expect(await h.services.accounts.signIn().result).toEqual(browser);
    expect(h.services.accounts.github.get()).toEqual(browser);
    await expect(h.services.accounts.signInWithToken('bad')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(await h.services.accounts.signInWithToken('ghp_valid')).toEqual({ status: 'signed-in', login: 'maria-keller', method: 'token' });
    expect(h.services.accounts.github.get()).toEqual({ status: 'signed-in', login: 'maria-keller', method: 'token' });
    await expect(h.services.system.openExternal('javascript:alert(1)')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await h.services.system.openExternal('https://example.com');
    await h.services.system.copyText('hello');
    expect(h.opened).toEqual(['https://example.com']);
    expect(h.copied).toEqual(['hello']);
  });

  it('the git program: state from the host, choosing through main, back to automatic, events from other windows', async () => {
    const h = await harness();
    const program = h.services.app.gitProgram!;
    expect(program.state.get()).toBeNull();
    expect(await program.refresh()).toEqual(FOUND_GIT);
    expect(program.state.get()).toEqual(FOUND_GIT);

    // A cancelled dialog changes nothing.
    expect(await program.choose()).toBeNull();
    expect(program.state.get()).toEqual(FOUND_GIT);

    // The host refuses a file (main's dialog + the host's check): the error reaches the caller, nothing changes.
    h.gitDialog.next = new GitEditError('GIT_TOO_OLD', 'This is git 2.30.2. GitEdit needs git 2.39 or newer.');
    await expect(program.choose()).rejects.toMatchObject({ code: 'GIT_TOO_OLD' });
    expect(program.state.get()).toEqual(FOUND_GIT);

    h.gitDialog.next = '/opt/homebrew/bin/git';
    const chosen = await program.choose();
    expect(chosen).toEqual({
      inUse: { path: '/opt/homebrew/bin/git', version: '2.51.0', source: 'chosen', supported: true },
      chosenPath: '/opt/homebrew/bin/git',
    });
    expect(program.state.get()).toEqual(chosen);
    expect((await h.services.app.about!()).git).toEqual({ version: 'git 2.51.0 (system)', path: '/opt/homebrew/bin/git', source: 'chosen', supported: true });

    expect(await program.resetToAutomatic()).toEqual(FOUND_GIT);
    expect(program.state.get()).toEqual(FOUND_GIT);

    // Another window chose a git: the host's `git-program` event updates this window too.
    h.host.changeGitProgram({ inUse: { path: '/usr/local/bin/git', version: '2.50.0', source: 'chosen', supported: true }, chosenPath: '/usr/local/bin/git' });
    await eventually(() => expect(program.state.get()?.chosenPath).toBe('/usr/local/bin/git'));
  });

  it('a late answer does not overwrite a newer git program state', async () => {
    const h = await harness();
    const program = h.services.app.gitProgram!;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = h.host.api.gitProgram;
    // The host read the state before the choice, but its answer arrives after it.
    h.host.api.gitProgram = async () => {
      await gate;
      return FOUND_GIT;
    };
    const stale = program.refresh();
    h.gitDialog.next = '/opt/homebrew/bin/git';
    await program.choose();
    release();
    expect((await stale).chosenPath).toBeNull();
    expect(program.state.get()?.chosenPath).toBe('/opt/homebrew/bin/git');
    h.host.api.gitProgram = original;
  });

  it('"Reset all settings…" also goes back to the git found automatically', async () => {
    const h = await harness();
    h.gitDialog.next = '/opt/homebrew/bin/git';
    await h.services.app.gitProgram!.choose();
    await h.services.settings.update({ theme: 'dark' });
    await h.services.settings.reset();
    expect(h.services.settings.value.get().theme).toBe('system');
    expect(h.host.calls).toContain('use-automatic-git');
    expect(h.host.gitProgram.current).toEqual(FOUND_GIT);
    await eventually(() => expect(h.services.app.gitProgram!.state.get()).toEqual(FOUND_GIT));
  });

  it('"Reset all settings…" also turns "Check for updates automatically" back on (D-35)', async () => {
    // Main's updater keeps the setting; it answers with its new state but tells no window (no `update-state` event).
    let view: UpdateView = {
      supported: true,
      unsupportedReason: null,
      currentVersion: '0.8.0',
      automatic: true,
      phase: 'idle',
      available: null,
      progress: null,
      lastCheckedAt: null,
      error: null,
      asksForPassword: false,
      installerReady: false,
    };
    const calls: boolean[] = [];
    const updates: RealUpdatesApi = {
      state: async () => view,
      check: async () => view,
      async setAutomatic(on) {
        calls.push(on);
        view = { ...view, automatic: on };
        return view;
      },
      install: async () => {},
      openInstaller: async () => {},
      onState: () => () => {},
    };
    const h = (current = await createHarness(FILES, { deps: { updates } }));
    const service = h.services.app.updates!;
    await service.setAutomatic(false);
    await h.services.settings.update({ theme: 'dark' });
    await h.services.settings.reset();
    expect(h.services.settings.value.get().theme).toBe('system');
    expect(calls).toEqual([false, true]);
    expect(service.state.get()?.automatic).toBe(true);
  });

  it('has no git program service when the shell cannot choose one (web); an old settings.gitPath is dropped', async () => {
    // An older build's `settings.gitPath` in app data: read back without it, and never written again.
    const appData = createMemoryAppData();
    await appData.set('settings', { theme: 'dark', gitPath: 'C:/Users/x/evil.exe' });
    const h = (current = await createHarness(FILES, { deps: { chooseGitProgram: undefined, appData } }));
    expect(h.services.app.gitProgram).toBeUndefined();
    await eventually(() => expect(h.services.settings.value.get().theme).toBe('dark'));
    expect(h.services.settings.value.get()).not.toHaveProperty('gitPath');
    await h.services.settings.update({ fontScale: 110 });
    expect(await appData.get('settings')).not.toHaveProperty('gitPath');
    // Reset does not ask the host about git where nothing can be chosen.
    await h.services.settings.reset();
    expect(h.host.calls).not.toContain('use-automatic-git');
  });

  it('reads the page width of versions with only Normal and Wide as px and writes px from then on (#180)', async () => {
    const appData = createMemoryAppData();
    await appData.set('settings', { theme: 'dark', contentWidth: 'wide' });
    const h = (current = await createHarness(FILES, { deps: { appData } }));
    await eventually(() => expect(h.services.settings.value.get().theme).toBe('dark'));
    expect(h.services.settings.value.get()).toMatchObject({ contentWidth: 880, contentWidthCustom: 880 });
    await h.services.settings.update({ fontScale: 110 });
    expect(await appData.get('settings')).toMatchObject({ contentWidth: 880, fontScale: 110 });
    await h.services.settings.update({ contentWidth: 1040 });
    expect(await appData.get('settings')).toMatchObject({ contentWidth: 1040 });
  });

  it('git state comes from the host snapshot (real git services; full coverage in git-services.test.ts)', async () => {
    const { h } = await openRepo();
    const state = await eventually(() => {
      const s = h.services.git.state.get();
      if (!s) throw new Error('no git state yet');
      return s;
    });
    expect(state.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(h.services.merge.session.get()).toBeNull();
    await expect(h.services.git.commit({ message: ' ', signoff: false }).result).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('reads the status only after the HEAD snapshot, so staged line counts never run against the empty tree (regression)', async () => {
    const h = await harness();
    // A slow snapshot: the tree loads and schedules a status read while it is still pending.
    const snapshot = h.host.api.gitSnapshot;
    let pending = true;
    h.host.api.gitSnapshot = async (r) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const s = await snapshot(r);
      pending = false;
      return s;
    };
    // One staged page (the memory host has no index), and the revision each staged diff starts from.
    const status = h.host.api.gitStatus;
    h.host.api.gitStatus = async (r, so) => [
      ...(await status(r, so)),
      { path: 'docs/guides/deploy.md', kind: 'tracked', index: 'modified', worktree: 'unmodified', headOid: 'a'.repeat(40), indexOid: 'b'.repeat(40) },
    ];
    const diffedFrom: string[] = [];
    h.host.api.gitDiffTrees = async (_r, from) => {
      diffedFrom.push(from);
      return [];
    };
    await h.services.repositories.open(ROOT);
    await eventually(() => {
      if (pending || h.services.git.changes.get()?.summary.changeCount !== 1) throw new Error('not loaded yet');
    }, 5000);
    expect(diffedFrom.length).toBeGreaterThan(0);
    expect(diffedFrom.every((rev) => rev === 'HEAD')).toBe(true);
  });
});

describe('error guides', () => {
  it('maps the codes the engines throw to guided actions', () => {
    const g = (code: ErrorCode, message = 'Thrown message.') => describeError(new GitEditError(code, message));
    expect(g('NOT_A_REPOSITORY')).toMatchObject({ title: 'This folder is not a git repository', actions: [{ id: 'init-repository' }, { id: 'dismiss' }] });
    expect(g('BRANCH_EXISTS', 'A branch named docs/x already exists.')).toMatchObject({
      message: 'A branch named docs/x already exists.',
      actions: [{ id: 'choose-another-name' }],
    });
    expect(g('CONFIG_INVALID').actions.map((a) => a.id)).toEqual(['open-config', 'dismiss']);
    expect(g('PROTECTED_BRANCH').actions.map((a) => a.id)).toEqual(['start-branch']);
    expect(g('CONFLICT').actions.map((a) => a.id)).toEqual(['reload-page']);
    expect(g('UNSUPPORTED').severity).toBe('warning');
    expect(g('RPC_CLOSED').actions.map((a) => a.id)).toContain('reload-page');
  });

  it('says which stash entry keeps the changes when the guide has its own text (FR-GIT-04)', () => {
    // Regression: a switch or merge set-aside that could not be undone fails with LOCKED and names the kept entry in
    // its message and `details.stash`; the switch dialog, its toast and the merge start showed only the lock guide's text.
    const entry = 'GitEdit: Changes set aside on main before switching to other [9c4690b2]';
    const kept = `Your local changes were set aside as "${entry}" and are kept there.`;
    const err = (code: ErrorCode) =>
      new GitEditError(code, `Thrown message. ${kept}`, {
        retryable: true,
        details: { stash: { oid: 'bf82c103e973fdc5a0d9aa4bde625cc22c2d0976', message: entry } },
      });
    expect(describeError(err('LOCKED')).message).toBe(`Another app holds a git lock. Wait for it to finish, then retry. ${kept}`);
    expect(describeError(err('GIT_FAILED')).message).toBe(`Thrown message. ${kept}`);
    expect(describeError(new GitEditError('LOCKED', 'Thrown message.')).message).toBe('Another app holds a git lock. Wait for it to finish, then retry.');
  });

  it('offers to put the kept changes back first, wherever the guide shows (FR-GIT-04)', () => {
    // Regression: the error named the stash entry, but nothing offered to restore it.
    const stash = { oid: 'bf82c103e973fdc5a0d9aa4bde625cc22c2d0976', message: 'GitEdit: Changes set aside on main before switching to other [9c4690b2]' };
    const ids = (err: unknown) => describeError(err).actions.map((a) => a.id);
    expect(ids(new GitEditError('LOCKED', 'Locked.', { details: { stash } }))).toEqual(['restore-stash', 'retry', 'dismiss']);
    expect(ids(new GitEditError('INTERNAL', 'Broken.', { details: { stash } }))).toEqual(['restore-stash', 'copy-details']);
    // An error that crossed a worker or the host (structured clone) keeps it, and so does its view in a notice.
    expect(ids({ name: 'GitEditError', code: 'GIT_FAILED', message: 'git failed.', retryable: false, details: { stash } })).toEqual([
      'restore-stash',
      'retry',
      'copy-details',
    ]);
    expect(keptStashOf(toAppErrorView(new GitEditError('GIT_FAILED', 'git failed.', { details: { stash } })))).toEqual(stash);
    expect(describeError(new GitEditError('LOCKED', 'Locked.', { details: { stash } })).actions[0]).toEqual({
      id: 'restore-stash',
      label: 'Put my changes back',
    });
    expect(keptStashOf(new GitEditError('LOCKED', 'Locked.', { details: { stash } }))).toEqual(stash);
    // Never a stash@{n} position or anything else git would read as a revision: only a full commit id.
    for (const oid of ['stash@{0}', 'HEAD', 'bf82c10', '--index', `${stash.oid}^`])
      expect(keptStashOf(new GitEditError('LOCKED', 'Locked.', { details: { stash: { oid } } }))).toBeNull();
    expect(ids(new GitEditError('LOCKED', 'Locked.'))).toEqual(['retry', 'dismiss']);
  });
});

/** Types into an editor session as the editor would (one TextEdit on the session's current text). */
function edit(s: PageEditSession, from: number, to: number, insert: string): void {
  const before = current!.pages.sessions.get(s.path)!.text;
  s.update({ edits: [{ from, to, insert }], text: before.slice(0, from) + insert + before.slice(to) });
}

describe('page sessions: races with workspace edits, deletions and failed writes (D-36, regressions)', () => {
  /** Makes the host's `methods` wait while `when(args)` holds, until the returned release (failure injection, see the harness). */
  function hold(h: Harness, methods: (name: string) => boolean, when: (args: readonly unknown[]) => boolean): () => void {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api = h.host.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of Object.keys(api).filter(methods)) {
      const original = api[name]!;
      api[name] = async (...args) => {
        if (when(args)) await gate;
        return original(...args);
      };
    }
    return release;
  }

  const MOVED = HOME.replace('(guides/deploy.md)', '(reference/deploy.md)');

  /** README open, the user typing after the move was planned, the move's apply held after its writes (until `release`). */
  async function moveWhileTyping() {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor('docs/README.md');
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
    edit(s, 0, 0, 'Intro.\n\n');
    // The worker's apply refreshes the tree and git status after its writes before it returns: the window a write races.
    const rewritten = () => h.host.fs.readText('docs/README.md').includes('(reference/deploy.md)');
    const release = hold(h, (name) => name.startsWith('git'), rewritten);
    const applying = h.services.workspace.apply(plan.id);
    await eventually(() => expect(rewritten()).toBe(true));
    return { h, s, applying, release };
  }

  it('a link rewrite that a write met on disk while the move ran is applied once and not marked as changed outside', async () => {
    const { h, s, applying, release } = await moveWhileTyping();
    try {
      // The write meets the rewrite (CONFLICT), takes it with the typing merged in, and writes again, all before the
      // move's result arrives.
      await s.flush();
      expect(h.host.fs.readText('docs/README.md')).toBe(`Intro.\n\n${MOVED}`);
    } finally {
      release();
    }
    await applying;
    expect(await h.services.pages.markdown('docs/README.md')).toBe(`Intro.\n\n${MOVED}`);
    await s.flush();
    expect(h.host.fs.readText('docs/README.md')).toBe(`Intro.\n\n${MOVED}`);
    // GitEdit's own rewrite, not a change outside GitEdit.md.
    expect(s.changeMarks!.get()).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it("the same when the move's result arrives before the write that took the rewrite is done", async () => {
    const { h, s, applying, release } = await moveWhileTyping();
    let holdWrites = true;
    const releaseWrites = hold(
      h,
      (name) => name === 'fsWriteFile',
      (args) => holdWrites && args[1] === 'docs/README.md',
    );
    const flushing = s.flush();
    try {
      // The write met the rewrite and took it; its next write waits.
      await eventually(() => expect(h.pages.sessions.get('docs/README.md')!.disk.text).toBe(MOVED));
      release();
      await applying;
      expect(await h.services.pages.markdown('docs/README.md')).toBe(`Intro.\n\n${MOVED}`);
      expect(s.changeMarks!.get()).toEqual([]);
    } finally {
      release();
      holdWrites = false;
      releaseWrites();
    }
    await flushing;
    expect(h.host.fs.readText('docs/README.md')).toBe(`Intro.\n\n${MOVED}`);
    expect(h.errors).toEqual([]);
  });

  it('a page deleted on disk takes the file back when it reappears, also unchanged; edits made meanwhile are kept or undoable', async () => {
    const { h } = await openRepo();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const incoming: { reason: string; addToHistory: boolean }[] = [];
    s.incoming.subscribe((e) => incoming.push({ reason: e.reason, addToHistory: e.addToHistory }));
    await h.host.fs.remove('docs/reference/api.md');
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    edit(s, 0, 0, 'Typed meanwhile. ');
    // The same bytes come back (`git stash -u` and `git stash pop`, a branch switch away and back).
    await h.host.writeExternal('docs/reference/api.md', API);
    await eventually(() => expect(s.state.get().deleted).toBe(false));
    await s.flush();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Typed meanwhile. ${API}`);
    expect(incoming).toEqual([]);

    // Other bytes come back that change what was typed meanwhile: the user chooses (D-37), the editor keeps theirs.
    await h.host.fs.remove('docs/reference/api.md');
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    edit(s, 0, 'Typed meanwhile. '.length, 'Replaced. ');
    await h.host.writeExternal('docs/reference/api.md', `Other. ${API}`);
    await eventually(() => expect(s.state.get().deleted).toBe(false));
    expect(incoming).toEqual([]);
    expect(s.state.get().conflict?.doc.regions).toHaveLength(1);
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(`Replaced. ${API}`);
    s.resolveConflict({ c1: { kind: 'theirs' } });
    expect(incoming).toEqual([{ reason: 'external-reload', addToHistory: true }]);
    expect(await h.services.pages.markdown('docs/reference/api.md')).toBe(`Other. ${API}`);
  });

  it('flush rejects when the file does not get the text: a failed write, a change on disk to choose from, a page deleted on disk', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    // A failed write.
    const write = h.host.api.fsWriteFile;
    h.host.api.fsWriteFile = async () => {
      throw new GitEditError('LOCKED', 'Another program has the file open.');
    };
    edit(s, 0, 0, 'Locked. ');
    await expect(s.flush()).rejects.toMatchObject({ code: 'LOCKED' });
    h.host.api.fsWriteFile = write;
    // A change on disk at the same place as the edits (the write meets it as a conflict): the user chooses first.
    await h.host.writeExternal('docs/reference/api.md', `Theirs. ${API}`);
    await expect(s.flush()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(s.state.get().conflict).not.toBeNull();
    s.resolveConflict({ c1: { kind: 'theirs' } });
    await s.flush();
    // Deleted on disk.
    await h.host.fs.remove('docs/reference/api.md');
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    await expect(s.flush()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('flush rejects when another program keeps changing the file; the page says "Not saved" until a write succeeds', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const stat = h.host.api.fsStat;
    let n = 0;
    h.host.api.fsStat = async (r, p) => {
      if (p === 'docs/reference/api.md') await h.host.fs.writeFile(p, bytes(`${API}\nChange ${++n}.\n`));
      return stat(r, p);
    };
    edit(s, 0, 0, 'Mine.\n\n');
    await expect(s.flush()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(s.state.get().error).toMatchObject({ code: 'CONFLICT' });
    h.host.api.fsStat = stat;
    await s.flush();
    expect(s.state.get().error).toBeNull();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Mine.\n\n${API}\nChange ${n}.\n`);
  });

  it("a failed write stops counting once the text is the file's again (Undo back to it); Try again then has nothing to do", async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const write = h.host.api.fsWriteFile;
    h.host.api.fsWriteFile = async () => {
      throw new GitEditError('PERMISSION_DENIED', 'The file is read-only.');
    };
    edit(s, 0, 0, 'Denied. ');
    await expect(s.flush()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(s.state.get().error).toMatchObject({ code: 'PERMISSION_DENIED' });
    edit(s, 0, 'Denied. '.length, '');
    expect(s.state.get().error).toBeNull();
    await s.flush();
    h.host.api.fsWriteFile = write;
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(API);
  });

  it('a link rewrite that makes the same text as a change taken from disk earlier is still applied', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor('docs/README.md');
    // Another program rewrites the link by hand; the page takes it as a change outside GitEdit.md.
    await h.host.writeExternal('docs/README.md', MOVED);
    await eventually(() => expect(h.pages.sessions.get('docs/README.md')!.text).toBe(MOVED));
    // The user puts the old link back, and it is written.
    const at = MOVED.indexOf('reference/deploy.md');
    edit(s, at, at + 'reference/deploy.md'.length, 'guides/deploy.md');
    await s.flush();
    expect(h.host.fs.readText('docs/README.md')).toBe(HOME);
    // Moving the linked page in GitEdit rewrites the link to the bytes the other program wrote.
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
    await h.services.workspace.apply(plan.id);
    expect(h.host.fs.readText('docs/README.md')).toBe(MOVED);
    expect(await h.services.pages.markdown('docs/README.md')).toBe(MOVED);
    expect(h.pages.sessions.get('docs/README.md')!.disk.text).toBe(MOVED);
    expect(h.errors).toEqual([]);
  });

  it('a link rewrite is combined word by word with typing not written yet on its line; where both changed the link, the page asks (D-37)', async () => {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor('docs/README.md');
    const incoming: string[] = [];
    s.incoming.subscribe((e) => incoming.push(e.reason));
    // Typed on the link's line after the move was planned. Before, the line merge gave way to the rewrite: the typing was
    // gone until Undo.
    let plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
    const start = HOME.indexOf('Start');
    edit(s, start, start + 'Start'.length, 'Begin');
    await h.services.workspace.apply(plan.id);
    const combined = MOVED.replace('Start', 'Begin');
    expect(await h.services.pages.markdown('docs/README.md')).toBe(combined);
    expect(incoming).toEqual(['link-rewrite']);
    await s.flush();
    expect(h.host.fs.readText('docs/README.md')).toBe(combined);

    // Typed at the link's own words: the editor keeps the user's text, nothing is written, and the page asks.
    plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/reference/deploy.md', targetFolder: 'docs/guides' });
    const at = combined.indexOf('reference/');
    edit(s, at, at + 'reference'.length, 'howto');
    await h.services.workspace.apply(plan.id);
    const back = combined.replace('reference/', 'guides/');
    expect(h.host.fs.readText('docs/README.md')).toBe(back);
    expect(await h.services.pages.markdown('docs/README.md')).toBe(combined.replace('reference/', 'howto/'));
    expect(incoming).toEqual(['link-rewrite']);
    const conflict = s.state.get().conflict!;
    expect(conflict.doc.regions).toHaveLength(1);
    await expect(s.flush()).rejects.toMatchObject({ code: 'CONFLICT' });
    s.resolveConflict({ [conflict.doc.regions[0]!.id]: { kind: 'theirs' } });
    expect(await h.services.pages.markdown('docs/README.md')).toBe(back);
    expect(incoming).toEqual(['link-rewrite', 'external-reload']);
    await s.flush();
    expect(h.host.fs.readText('docs/README.md')).toBe(back);
    // GitEdit's own rewrites: nothing is marked as changed outside GitEdit.md.
    expect(s.changeMarks!.get()).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('a page closed while its deletion on disk is being checked stays closed: not marked deleted, no longer watched', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const path = 'docs/reference/api.md';
    const s = await h.services.pages.openEditor(path);
    // The page's check of the deletion reads the file; that read waits until the page is closed.
    let armed = false;
    const release = hold(
      h,
      (name) => name.startsWith('fs'),
      (args) => armed && args[1] === path,
    );
    const events: string[] = [];
    h.workspace.on('open-file', (e) => {
      if (e.path !== path) return;
      events.push(e.kind);
      armed = true;
    });
    try {
      await h.host.fs.remove(path);
      await eventually(() => expect(events).toEqual(['deleted']));
      await s.close();
      expect(h.pages.sessions.has(path)).toBe(false);
    } finally {
      release();
    }
    await h.workspace.remote.idle();
    await sleep(50);
    expect(s.state.get().deleted).toBe(false);
    // The worker no longer watches the page: a file that comes back is not reported to it.
    await h.host.writeExternal(path, API);
    await h.workspace.remote.idle();
    await sleep(100);
    expect(events).toEqual(['deleted']);
    expect(h.errors).toEqual([]);
  });
});

describe('slow writes: nothing waits for the disk, and nothing is lost or marked wrongly (D-36, regressions)', () => {
  const PAGE = 'docs/README.md';

  /** Every file write of the host takes `ms` longer (a slow disk: old hardware, another program writing a lot). */
  function slowWrites(h: Harness, ms: number): void {
    const api = h.host.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = api.fsWriteFile!;
    api.fsWriteFile = async (...args) => {
      await sleep(ms);
      return original(...args);
    };
  }
  /** Every file write of the host waits until `release()` (a disk that does not answer). */
  function holdWrites(h: Harness): () => void {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api = h.host.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = api.fsWriteFile!;
    api.fsWriteFile = async (...args) => {
      await gate;
      return original(...args);
    };
    return release;
  }
  /** Within `ms`: what the promise gave, else `'still waiting'`. */
  const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, sleep(ms).then(() => 'still waiting' as const)]);

  async function openPage() {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    return { h, s: await h.services.pages.openEditor(PAGE) };
  }

  it('flush writes the text as it is when it is called: typing that goes on does not keep it waiting', async () => {
    const { h, s } = await openPage();
    slowWrites(h, 250);
    edit(s, HOME.length, HOME.length, 'a');
    let flushed = false;
    const flushing = s.flush().then(() => (flushed = true));
    // A key every 40 ms for up to 3 s: before, the flush resolved only once the user stopped typing.
    for (let i = 0; i < 75; i++) {
      if (flushed) break;
      await sleep(40);
      const text = h.pages.sessions.get(PAGE)!.text;
      edit(s, text.length, text.length, 'b');
    }
    expect(flushed).toBe(true);
    await flushing;
    expect(h.host.fs.readText(PAGE).startsWith(`${HOME}a`)).toBe(true);
    // Nothing typed meanwhile is lost: it is written on its own schedule (here: when the page closes).
    const last = h.pages.sessions.get(PAGE)!.text;
    await s.close();
    expect(h.host.fs.readText(PAGE)).toBe(last);
    expect(h.errors).toEqual([]);
  });

  it('a page opened again while its close still writes the last change gets that session back: its text, its tracking, no marks', async () => {
    const { h, s } = await openPage();
    slowWrites(h, 400);
    edit(s, HOME.length, HOME.length, 'Typed.\n');
    // The page screen goes (a link) without waiting for the write, and comes back (Back) while it runs.
    const closing = s.close();
    await sleep(50);
    const again = await h.services.pages.openEditor(PAGE);
    expect(again.initial.text).toBe(`${HOME}Typed.\n`);
    await closing;
    expect(h.host.fs.readText(PAGE)).toBe(`${HOME}Typed.\n`);
    expect(h.pages.sessions.get(PAGE)?.closed).toBe(false);
    // The user's own edit is not a change made outside GitEdit.md, and the worker still tracks the file.
    edit(again, 0, 0, 'X');
    await again.flush();
    expect(again.changeMarks?.get()).toEqual([]);
    const incoming: string[] = [];
    again.incoming.subscribe((e) => incoming.push(e.reason));
    await h.host.writeExternal(PAGE, `X${HOME}Typed.\nOutside.\n`);
    await eventually(() => expect(incoming).toEqual(['external-reload']));
    await again.close();
    expect(h.pages.sessions.has(PAGE)).toBe(false);
    expect(h.errors).toEqual([]);
  });

  it('Read of an open page shows its text while its write runs, and the same once it landed (no jump)', async () => {
    const { h, s } = await openPage();
    const release = holdWrites(h);
    let html: string[] = [];
    try {
      edit(s, HOME.length, HOME.length, '\nA fresh paragraph.\n');
      // The switch to Read starts the write; it does not land.
      void s.flush().catch(() => {});
      const view = await within(h.services.pages.view(PAGE), 2000);
      if (view === 'still waiting') throw new Error('Read waited for the write');
      html = view.rendered.blocks.map((b) => b.html);
      expect(html.join('')).toContain('A fresh paragraph.');
      expect(h.host.fs.readText(PAGE)).toBe(HOME);
    } finally {
      release();
    }
    await s.flush();
    expect((await h.services.pages.view(PAGE)).rendered.blocks.map((b) => b.html)).toEqual(html);
    await s.close();
  });

  it('pasting an image or creating a page does not wait for an open page’s write; a move, which rewrites pages, does', async () => {
    const { h, s } = await openPage();
    const release = holdWrites(h);
    try {
      edit(s, HOME.length, HOME.length, 'Typed.\n');
      void s.flush().catch(() => {});
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const paste = h.services.workspace.plan({ kind: 'insertAsset', page: PAGE, fileName: 'shot.png', bytes: png, mime: 'image/png', pasted: true });
      expect(await within(paste, 1500)).toMatchObject({ asset: { path: expect.stringMatching(/\.png$/) } });
      expect(await within(h.services.workspace.plan({ kind: 'createPage', folder: 'docs', title: 'New page' }), 1500)).toMatchObject({
        resultPath: 'docs/new-page.md',
      });
      const move = h.services.workspace.plan({ kind: 'move', source: 'docs/reference/api.md', targetFolder: 'docs/guides' });
      expect(await within(move, 300)).toBe('still waiting');
      release();
      await move;
      expect(h.host.fs.readText(PAGE)).toBe(`${HOME}Typed.\n`);
    } finally {
      release();
    }
    await s.close();
  });

  it('a child page under a folder page or the docs root does not wait for an open page’s write; under a leaf page, which becomes a folder page, it does', async () => {
    const { h } = await openRepo({ ...FILES, 'docs/guides/README.md': '# Guides\n' });
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor(PAGE);
    const release = holdWrites(h);
    try {
      edit(s, HOME.length, HOME.length, 'Typed.\n');
      void s.flush().catch(() => {});
      // "New page inside" a section (NewPageDialog: `createChildPage` of a folder page) reads no page text.
      const inSection = h.services.workspace.plan({ kind: 'createChildPage', parentPage: 'docs/guides/README.md', title: 'New one' });
      expect(await within(inSection, 1500)).toMatchObject({ resultPath: 'docs/guides/new-one.md' });
      const atRoot = h.services.workspace.plan({ kind: 'createChildPage', parentPage: PAGE, title: 'Top' });
      expect(await within(atRoot, 1500)).toMatchObject({ resultPath: 'docs/top.md' });
      // A leaf parent moves into a folder and its links are rewritten: the open page's text is written first.
      const underLeaf = h.services.workspace.plan({ kind: 'createChildPage', parentPage: 'docs/reference/api.md', title: 'New one' });
      expect(await within(underLeaf, 300)).toBe('still waiting');
      release();
      expect(await underLeaf).toMatchObject({ resultPath: 'docs/reference/api/new-one.md' });
      expect(h.host.fs.readText(PAGE)).toBe(`${HOME}Typed.\n`);
    } finally {
      release();
    }
    await s.close();
  });

  it('a page that closes while its last write fails: Read, which showed the edit meanwhile, reads the file again', async () => {
    const { h, s } = await openPage();
    const write = h.host.api.fsWriteFile;
    h.host.api.fsWriteFile = async () => {
      await sleep(300);
      throw new GitEditError('LOCKED', 'Another program has the file open.');
    };
    const invalidated: string[] = [];
    h.services.invalidations.subscribe((i) => {
      if (i.scope === 'page') invalidated.push(i.path);
    });
    const html = async () => (await h.services.pages.view(PAGE)).rendered.blocks.map((b) => b.html).join('');
    try {
      edit(s, HOME.length, HOME.length, '\nNot written.\n');
      // The page screen goes (a link, then Back in Read, which opens no editor) without waiting for the write.
      const closing = s.close();
      expect(await html()).toContain('Not written.');
      await closing;
      expect(h.pages.sessions.has(PAGE)).toBe(false);
      expect(h.host.fs.readText(PAGE)).toBe(HOME);
      // Read shows what the file has (the error notification says why the edit is not in it).
      expect(invalidated).toEqual([PAGE]);
      expect(await html()).not.toContain('Not written.');
    } finally {
      h.host.api.fsWriteFile = write;
    }
  });

  it('the branch dialogs count an open page’s edit at once, without waiting for its write', async () => {
    const { h } = await openRepo();
    await h.workspace.remote.idle();
    const before = await h.services.git.workInProgress();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const release = holdWrites(h);
    try {
      edit(s, 0, 0, 'Typed. ');
      expect(await within(h.services.git.workInProgress(), 1500)).toEqual({ uncommittedChanges: before.uncommittedChanges + 1 });
    } finally {
      release();
    }
    await s.close();
  });

  it('an own operation’s bracket ends at the latest some seconds after it while open pages keep writing', async () => {
    vi.useFakeTimers();
    try {
      // A workspace worker whose watcher is never idle (every page write gives it new work).
      const watcherIdle = vi.fn(() => new Promise<void>(() => {}));
      const worker = { remote: { watcherIdle, idle: watcherIdle }, on: () => () => {} };
      const deps = {
        appData: createMemoryAppData(),
        workers: { workspace: worker, markdown: { remote: {} }, checks: { remote: {}, on: () => () => {} } },
        onError: () => {},
      } as unknown as RealServicesDeps;
      const ctx = createRealContext(deps);
      await ctx.ownOperation(async () => {});
      expect(ctx.ownOperationRunning()).toBe(true);
      // No page writes: the worker processes the operation's own changes, as long as that takes (a large reload).
      await vi.advanceTimersByTimeAsync(OWN_OPERATION_MAX_MS * 2);
      expect(ctx.ownOperationRunning()).toBe(true);
      // The user types: the bracket ends, and changes made outside GitEdit.md get their marks again.
      ctx.notePageWrite();
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.ownOperationRunning()).toBe(false);

      await ctx.ownOperation(async () => {});
      ctx.notePageWrite();
      await vi.advanceTimersByTimeAsync(OWN_OPERATION_MAX_MS - 100);
      expect(ctx.ownOperationRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.ownOperationRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('changes on disk are worked out in the workspace worker, in order (D-36 "Slow disks never hold up the editors")', () => {
  const PAGE = 'docs/reference/api.md';

  /** The page open with nothing written on a timer, and the editor's side of it: its text and what it was sent. */
  async function openPage() {
    current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const h = current;
    await h.services.repositories.open(ROOT);
    await h.workspace.remote.idle();
    const s = await h.services.pages.openEditor(PAGE);
    const editor = { text: s.initial.text, incoming: [] as { reason: string; addToHistory: boolean }[], misfits: [] as string[] };
    // Every change sent to the editor must fit the text it has then.
    s.incoming.subscribe((e) => {
      if (applyEdits(editor.text, e.edits) !== e.text) editor.misfits.push(e.text);
      editor.text = e.text;
      editor.incoming.push({ reason: e.reason, addToHistory: e.addToHistory });
    });
    const type = (from: number, to: number, insert: string) => {
      edit(s, from, to, insert);
      editor.text = h.pages.sessions.get(PAGE)!.text;
    };
    /** Resolves once the disk reactions queued so far are done (one more that finds nothing to do joins the queue). */
    const settled = () => h.pages.sessions.get(PAGE)!.onDiskChanged('changed', h.pages.sessions.get(PAGE)!.disk.oid, false);
    return { h, s, editor, type, settled };
  }

  it('a change on disk while a write is in flight waits for it; the write meets it and takes it, and the queued reaction finds it taken', async () => {
    const { h, s, editor, type, settled } = await openPage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const write = h.host.api.fsWriteFile;
    let writes = 0;
    h.host.api.fsWriteFile = async (r, p, b, o) => {
      if (p === PAGE && writes++ === 0) await gate;
      return write(r, p, b, o);
    };
    try {
      type(0, 0, 'Mine.\n\n');
      const flushing = s.flush();
      await eventually(() => expect(writes).toBe(1));
      // Another program writes while the write waits for the disk; the watcher reports it to the page.
      await h.host.writeExternal(PAGE, `${API}\nTheirs.\n`);
      await h.workspace.remote.watcherIdle();
      await sleep(30);
      expect(editor.incoming).toEqual([]);
      release();
      await flushing;
    } finally {
      release();
      h.host.api.fsWriteFile = write;
    }
    await settled();
    expect(h.host.fs.readText(PAGE)).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    expect(editor.text).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(editor.misfits).toEqual([]);
    const marks = s.changeMarks!.get();
    expect(marks).toHaveLength(1);
    expect(editor.text.slice(marks[0]!.from, marks[0]!.to)).toContain('Theirs.');
    expect(h.errors).toEqual([]);
  });

  it('a write that lands while the worker works out a change: the answer made for the old file is not taken, and the change is taken once', async () => {
    const { h, s, editor, type, settled } = await openPage();
    // The reaction's read waits (the worker stats the file it read); nothing else is held.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stat = h.host.api.fsStat;
    let armed = false;
    let held = false;
    h.workspace.on('open-file', (e) => void (e.path === PAGE && (armed = true)));
    h.host.api.fsStat = async (r, p) => {
      if (armed && !held && p === PAGE) {
        held = true;
        await gate;
      }
      return stat(r, p);
    };
    try {
      type(0, 0, 'Mine.\n\n');
      await h.host.writeExternal(PAGE, `${API}\nTheirs.\n`);
      await eventually(() => expect(held).toBe(true));
      // A flush meanwhile (a git operation, the window closing): its write meets the change, takes it, writes the merge.
      await s.flush();
      expect(h.host.fs.readText(PAGE)).toBe(`Mine.\n\n${API}\nTheirs.\n`);
      expect(editor.incoming).toHaveLength(1);
    } finally {
      release();
      h.host.api.fsStat = stat;
    }
    await settled();
    expect(editor.text).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    expect(h.pages.sessions.get(PAGE)!.text).toBe(editor.text);
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(editor.misfits).toEqual([]);
    expect(s.changeMarks!.get()).toHaveLength(1);
    await s.flush();
    expect(h.host.fs.readText(PAGE)).toBe(editor.text);
    expect(h.errors).toEqual([]);
  });
});
