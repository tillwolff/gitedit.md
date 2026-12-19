import { describe, expect, it, vi } from 'vitest';
import { parse } from '@gitedit/markdown';
import { buildTreeSnapshotFromSpec, diffTextEdits, flattenTree } from '@gitedit/workspace';
import { createMockServices, MOCK_NOT_A_REPO, MOCK_UNCONFIGURED_FOLDER } from '../src/services/mock/index';
import { mockDescription, mockTitle } from '../src/services/mock/render';
import { describeError, recentLabel, syncLabel } from '../src/services/index';
import { keptStashOf } from '../src/services/errors';
import { appAttributions } from '../src/services/attributions';
import { BUNDLED_LANG, dictionaryFor } from '@gitedit/spell/catalogue';
import type { PageEditSession, RenderResult } from '../src/services/types';
import { sharedEditorFor } from '../src/screens/page/edit/sharedEditor';

// Counted, not changed: what a write costs on the main thread (parses of a page's text, full builds of the page tree).
vi.mock('@gitedit/markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gitedit/markdown')>();
  return { ...actual, parse: vi.fn(actual.parse) };
});
vi.mock('@gitedit/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gitedit/workspace')>();
  return { ...actual, buildTreeSnapshotFromSpec: vi.fn(actual.buildTreeSnapshotFromSpec) };
});

describe('mock AppServices: Welcome and Setup', () => {
  it('starts on Welcome with the four recent repositories', async () => {
    const s = createMockServices();
    expect(s.repositories.current.get()).toBeNull();
    const recent = s.repositories.recent.get();
    expect(recent.map((r) => r.displayName)).toEqual(['acme/platform', 'acme/design-system', 'acme/handbook', 'acme/mobile']);
    expect(recent.map((r) => recentLabel(r.lastOpenedAt, s.app.info.now()))).toEqual(['2 hours ago', 'Yesterday', 'Sep 21', 'Sep 14']);
    expect(recent[2]?.docsRootLabel).toBe('repo root');
  });

  it('routes folders to Main, Setup or git init', async () => {
    const s = createMockServices();
    expect((await s.repositories.open(MOCK_NOT_A_REPO)).kind).toBe('not-a-repository');
    expect((await s.repositories.open(MOCK_UNCONFIGURED_FOLDER)).kind).toBe('needs-docs-root');
    const candidates = await s.repositories.docsRootCandidates(MOCK_UNCONFIGURED_FOLDER);
    expect(candidates.filter((c) => c.suggested).map((c) => c.label)).toEqual(['docs/']);
    expect((await s.repositories.previewDocsRoot(MOCK_UNCONFIGURED_FOLDER, 'docs')).nodes).toHaveLength(7);
    expect((await s.repositories.previewDocsRoot(MOCK_UNCONFIGURED_FOLDER, 'apps')).nodes).toBeNull();
    const opened = await s.repositories.confirmDocsRoot(MOCK_UNCONFIGURED_FOLDER, { root: 'docs', scope: 'shared' });
    expect(opened.kind).toBe('opened');
    expect(s.git.changes.get()?.groups.unstaged.some((e) => e.path === '.gitedit/config.yml')).toBe(true);
  });
});

describe('mock AppServices: Help / About', () => {
  it("credits what the real services credit: the GitHub Copilot icon, the Lucide icons, the diagram editor and the AI's draw.io knowledge, the git that ships with the app, the bundled English (US) dictionary, the grammar checker and the file viewers", async () => {
    const s = createMockServices();
    const credits = await s.app.attributions();
    expect(credits).toEqual(appAttributions());
    // The GitEdit.md mark is our own since logo proposal 18 (D-44), so it is not credited.
    expect(credits.map((a) => a.subject)).toEqual([
      'GitHub Copilot icon',
      'Lucide icons',
      'Diagram editor',
      'Diagram knowledge for AI',
      'Git',
      'Spelling dictionary',
      'Grammar checker',
      'File viewers',
      'Embedded font decoder',
    ]);
    // MPL-2.0: the source of the bundled font decoder is named (D-40).
    expect(credits.find((a) => a.subject === 'Embedded font decoder')).toMatchObject({ license: 'MPL-2.0' });
    expect(credits.find((a) => a.subject === 'Embedded font decoder')!.text).toContain('https://github.com/ChristopherVR/mtx-decompressor/tree/v1.4.2');
    const dictionary = credits.find((a) => a.subject === 'Spelling dictionary')!;
    expect(dictionary).toMatchObject({ license: 'MIT AND BSD', url: dictionaryFor(BUNDLED_LANG)!.licenseUrl });
    expect(dictionary.text).toContain('English (US) dictionary');
    expect(dictionary.text).toContain('carry their own licences');
  });
});

describe('mock AppServices: the git program (Settings > Git)', () => {
  const gitAt = (os: string, dir: string) => (os === 'win' ? `C:\\${dir}\\git.exe` : `/${dir}/git`);

  it('starts with the git found automatically and reports it in About', async () => {
    const s = createMockServices();
    const found = s.app.gitProgram!.state.get()!;
    expect(found).toEqual({
      inUse: { path: s.app.info.os === 'win' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git', version: '2.47.1', source: 'found', supported: true },
      chosenPath: null,
    });
    expect(await s.app.gitProgram!.refresh()).toEqual(found);
    expect((await s.app.about!()).git).toEqual({ version: 'git 2.47.1 (system)', path: found.inUse!.path, source: 'found', supported: true });
  });

  it('chooses a git like the host does: refuses other programs, ones that do not run and old ones; cancel changes nothing', async () => {
    const s = createMockServices();
    const program = s.app.gitProgram!;
    const found = program.state.get();
    const os = s.app.info.os;

    s.mock.nextGitProgram(null);
    expect(await program.choose()).toBeNull();
    s.mock.nextGitProgram({ path: os === 'win' ? 'C:\\Windows\\notepad.exe' : '/usr/bin/vim', version: '9.0' });
    await expect(program.choose()).rejects.toMatchObject({ code: 'GIT_NOT_FOUND', details: { reason: 'name' } });
    s.mock.nextGitProgram({ path: gitAt(os, 'broken'), version: null });
    await expect(program.choose()).rejects.toMatchObject({ code: 'GIT_NOT_FOUND', details: { reason: 'not-git' } });
    s.mock.nextGitProgram({ path: gitAt(os, 'old'), version: '2.38.9' });
    await expect(program.choose()).rejects.toMatchObject({ code: 'GIT_TOO_OLD', message: 'This is git 2.38.9. GitEdit needs git 2.39 or newer.' });
    expect(program.state.get()).toEqual(found);

    // The minimum itself is fine; with no pick set, "Choose…" picks the mock's newer git.
    s.mock.nextGitProgram({ path: gitAt(os, 'min'), version: '2.39.0' });
    expect((await program.choose())?.inUse).toMatchObject({ path: gitAt(os, 'min'), version: '2.39.0', source: 'chosen', supported: true });
    const chosen = await program.choose();
    expect(chosen?.inUse).toMatchObject({ version: '2.51.0', source: 'chosen' });
    expect(chosen?.chosenPath).toBe(chosen?.inUse?.path);
    expect(program.state.get()).toEqual(chosen);

    expect(await program.resetToAutomatic()).toEqual(found);
    expect(program.state.get()).toEqual(found);
  });

  it('fails on request (failNext) and goes back to automatic on "Reset all settings…"', async () => {
    const s = createMockServices({ gitProgram: 'chosen' });
    const program = s.app.gitProgram!;
    expect(program.state.get()?.inUse?.source).toBe('chosen');
    s.mock.failNext('app.gitProgram.choose', 'IO_ERROR');
    await expect(program.choose()).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(program.state.get()?.inUse?.source).toBe('chosen');
    await s.settings.reset();
    expect(program.state.get()).toMatchObject({ inUse: { source: 'found', version: '2.47.1' }, chosenPath: null });
  });

  it('turns "Check for updates automatically" back on with "Reset all settings…" (D-35)', async () => {
    const s = createMockServices();
    const updates = s.app.updates!;
    await updates.setAutomatic(false);
    expect(updates.state.get()?.automatic).toBe(false);
    await s.settings.reset();
    expect(updates.state.get()?.automatic).toBe(true);
  });

  it('has a seed for every state of the Git section', () => {
    expect(createMockServices({ gitProgram: 'too-old' }).app.gitProgram!.state.get()?.inUse).toMatchObject({ version: '2.30.2', supported: false });
    expect(createMockServices({ gitProgram: 'missing' }).app.gitProgram!.state.get()).toEqual({ inUse: null, chosenPath: null });
    const unusable = createMockServices({ gitProgram: 'chosen-unusable' }).app.gitProgram!.state.get()!;
    expect(unusable.inUse?.source).toBe('found');
    expect(unusable.chosenPath).not.toBeNull();
  });
});

describe('mock AppServices: page tree, read, edit', () => {
  it('derives the PageTree board rows from the page fixtures', async () => {
    const s = createMockServices({ startWithRepository: true });
    const tree = s.workspace.tree.get()!;
    const rows = flattenTree(tree, { ...s.workspace.treeState.get(), selectedId: 'docs/guides/deploy.md' });
    expect(rows.map((r) => r.label)).toEqual([
      'Platform docs',
      'adr',
      'Architecture',
      'Backend services',
      'Data model',
      'Web client',
      'Getting started',
      'Glossary',
      'guides',
      'Deploy to production',
      'Local development',
      'Testing',
      'Runbooks',
    ]);
    expect(rows.find((r) => r.label === 'guides')?.changeDot).toBe(true);
    expect(s.git.changes.get()?.summary).toEqual({ changeCount: 4, pageCount: 3 });
  });

  it('renders the deploy page with outline, properties and last change', async () => {
    const s = createMockServices({ startWithRepository: true });
    const page = await s.pages.view('docs/guides/deploy.md');
    expect(page.title).toBe('Deploy to production');
    expect(page.breadcrumbs.map((b) => b.label)).toEqual(['Platform docs', 'guides', 'Deploy to production']);
    expect(page.rendered.outline.filter((o) => o.level <= 3 && o.level >= 2).map((o) => o.text)).toEqual([
      'Pipeline',
      'Deploy steps',
      'Environments',
      'Staging',
      'Production',
      'Roll back',
    ]);
    expect(page.rendered.frontMatter?.pills.map((p) => p.key)).toEqual(['owner', 'status', 'last_reviewed', 'tags']);
    expect(page.lastCommit?.shortSha).toBe('5b20d4e');
    expect(page.rendered.blocks.some((b) => b.kind === 'mermaid')).toBe(true);
    expect(page.rendered.blocks.find((b) => b.kind === 'alert')?.html).toContain('ge-alert--warning');
  });

  it('edit sessions write every change to the disk, and take changes made outside with marks (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 10 });
    const session = await s.pages.openEditor('docs/guides/testing.md');
    const start = session.initial.text;
    const text = `${start}More.\n`;
    session.update({ edits: [{ from: start.length, to: start.length, insert: 'More.\n' }], text });
    expect(session.state.get().writing).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.mock.pageText('docs/guides/testing.md')).toBe(text);
    expect(session.state.get()).toMatchObject({ writing: false, error: null });
    expect(s.git.changes.get()?.groups.unstaged.some((e) => e.path === 'docs/guides/testing.md')).toBe(true);
    // A change made outside GitEdit.md: taken at once and marked.
    const incoming: string[] = [];
    session.incoming.subscribe((e) => incoming.push(e.reason));
    s.mock.simulateExternalChange('docs/guides/testing.md', `${text}Edited in another app.\n`);
    expect(incoming).toEqual(['external-reload']);
    expect(await s.pages.markdown('docs/guides/testing.md')).toBe(`${text}Edited in another app.\n`);
    expect(session.changeMarks!.get()).toEqual([expect.objectContaining({ kind: 'external', from: text.length })]);
    expect(s.pages.changeMarks.get().get('docs/guides/testing.md')).toEqual({ ai: null, ais: [], external: true });
    // Mod+S (flush) writes at once; closing keeps the marks for the file.
    session.update({ edits: [{ from: 0, to: 0, insert: 'X' }], text: `X${text}Edited in another app.\n` });
    await session.flush();
    expect(s.mock.pageText('docs/guides/testing.md')).toBe(`X${text}Edited in another app.\n`);
    await session.close();
    expect(s.pages.changeMarks.get().get('docs/guides/testing.md')).toEqual({ ai: null, ais: [], external: true });
  });

  it('a write rebuilds the page tree only when it changes what the tree shows of the page (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const path = 'docs/guides/testing.md';
    const node = () => s.workspace.tree.get()!.nodes.get(path)!;
    let rebuilds = 0;
    s.workspace.tree.subscribe(() => rebuilds++);
    const session = await s.pages.openEditor(path);
    let text = session.initial.text;
    const write = async (next: string) => {
      session.update({ edits: diffTextEdits(text, next), text: next });
      text = next;
      await session.flush();
      expect(s.mock.pageText(path)).toBe(next);
    };
    expect(node().status).toBeNull();
    // The first write: the page joins Unstaged, and its row shows that.
    await write(`${text}First.\n`);
    expect(rebuilds).toBe(1);
    expect(node().status).toBe('M');
    // Typing in the body (a write after every pause): written and listed, but the tree snapshot stays the same.
    const snapshot = s.workspace.tree.get();
    for (const line of ['Second.', 'Third.', 'Fourth.']) await write(`${text}${line}\n`);
    expect(rebuilds).toBe(1);
    expect(s.workspace.tree.get()).toBe(snapshot);
    expect(s.git.changes.get()?.groups.unstaged.some((e) => e.path === path)).toBe(true);
    // A new title, description or draft line shows in the tree with the write.
    await write(text.replace('title: Testing', 'title: Tests'));
    expect([rebuilds, node().title]).toEqual([2, 'Tests']);
    await write(text.replace('description: Unit,', 'description: Unit tests,'));
    expect([rebuilds, node().description]).toEqual([3, 'Unit tests, contract and end-to-end tests, and when to run them.']);
    await write(text.replace('\n---\n', '\nstatus: draft\n---\n'));
    expect([rebuilds, node().draft]).toEqual([4, true]);
    await session.close();
  });

  it('every write of a page already in Changes gives Changes a new view, so the diff on screen shows the write (FR-GIT-01, D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const path = 'docs/guides/testing.md';
    const session = await s.pages.openEditor(path);
    let text = session.initial.text;
    const write = async (next: string) => {
      session.update({ edits: diffTextEdits(text, next), text: next });
      text = next;
      await session.flush();
    };
    const additions = async () => (await s.git.fileDiff({ group: 'unstaged', path })).additions;
    await write(`${text}First.\n`);
    const listed = s.git.changes.get();
    expect(listed?.groups.unstaged.some((e) => e.path === path)).toBe(true);
    const first = await additions();
    // ChangesScreen fetches the selected file's diff again when `git.changes` gives a new view (part of its query key).
    let views = 0;
    s.git.changes.subscribe(() => views++);
    await write(`${text}Second.\n`);
    await write(`${text}Third.\n`);
    expect(views).toBe(2);
    expect(s.git.changes.get()).not.toBe(listed);
    expect(await additions()).toBe(first + 2);
    await session.close();
  });

  it('an AI replace_asset shows the new size in the tree at once (FR-AI-25)', async () => {
    const s = createMockServices({ startWithRepository: true, ai: { key: true, mcp: 'edit' } });
    const path = 'docs/guides/deploy.assets/pipeline.png';
    for (let i = 0; i < 100 && s.ai.availability.get().mcp !== 'ready'; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.workspace.tree.get()!.nodes.get(path)?.sizeBytes).toBe(86_016);
    // An 8×8 PNG.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP8z4AATEhsBmQOAD8CAQ5lqhYJAAAAAElFTkSuQmCC';
    const replaced = await s.mock.ai.callTool('Claude Code', 'replace_asset', { path, data: png });
    expect(replaced).toMatchObject({ kind: 'tool', isError: false });
    expect(s.workspace.tree.get()!.nodes.get(path)?.sizeBytes).toBe(atob(png).length);
    s.dispose();
  });

  it('an AI edit is written and marked until the commit (FR-AI-27, D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 0 });
    const session = await s.pages.openEditor('docs/guides/testing.md');
    session.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Claude Code' });
    await session.close();
    expect(s.mock.pageText('docs/guides/testing.md')?.startsWith('AI. ')).toBe(true);
    expect(s.pages.changeMarks.get().get('docs/guides/testing.md')).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
    await s.git.commit({ message: 'Testing', signoff: false, all: true }).result;
    expect(s.pages.changeMarks.get().has('docs/guides/testing.md')).toBe(false);
  });

  it('marks go with Discard (closed and open pages) and stay while a fresh AI edit is not written yet (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 0 });
    const closed = 'docs/guides/testing.md';
    const ai = await s.pages.openEditor(closed);
    ai.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Claude Code' });
    await ai.close();
    expect(s.pages.changeMarks.get().get(closed)).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
    await s.git.discard([closed]);
    expect(s.pages.changeMarks.get().has(closed)).toBe(false);
    // An open page takes the discarded file back without marks.
    const open = await s.pages.openEditor(closed);
    const head = open.initial.text;
    open.applyAiEdit!([{ from: 0, to: 0, insert: 'AI again. ' }], { by: 'Claude Code' });
    await open.flush();
    await s.git.discard([closed]);
    expect(open.changeMarks!.get()).toEqual([]);
    expect(s.pages.changeMarks.get().has(closed)).toBe(false);
    expect(await s.pages.markdown(closed)).toBe(head);
    await open.close();
    // A fresh AI edit is marked before it is written: other changes meanwhile do not take its mark.
    const slow = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const pending = await slow.pages.openEditor(closed);
    pending.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Claude Code' });
    await slow.git.stage(['docs/architecture/backend.md']);
    expect(slow.pages.changeMarks.get().get(closed)).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
    await pending.close();
    expect(slow.git.changes.get()?.groups.unstaged.some((e) => e.path === closed)).toBe(true);
    expect(slow.pages.changeMarks.get().get(closed)).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
  });

  it('a renamed page keeps its marks, also through Undo and when it becomes a folder page; a deleted one loses them (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 0 });
    const AI = { ai: 'Claude Code', ais: ['Claude Code'], external: false };
    const ai = await s.pages.openEditor('docs/guides/testing.md');
    ai.applyAiEdit!([{ from: 0, to: 0, insert: 'AI. ' }], { by: 'Claude Code' });
    await ai.close();
    const rename = await s.workspace.plan({ kind: 'rename', target: 'docs/guides/testing.md', renameFile: true, newFileName: 'tests.md' });
    const renamed = await s.workspace.apply(rename.id);
    expect(s.pages.changeMarks.get().get('docs/guides/tests.md')).toEqual(AI);
    expect(s.pages.changeMarks.get().has('docs/guides/testing.md')).toBe(false);
    // Undo takes the marks back to the old path.
    await s.workspace.undo(renamed.id);
    expect(s.pages.changeMarks.get().get('docs/guides/testing.md')).toEqual(AI);
    expect(s.pages.changeMarks.get().has('docs/guides/tests.md')).toBe(false);
    // A child page makes it a folder page: the marks go to its README (and back with Undo).
    const child = await s.workspace.plan({ kind: 'createChildPage', parentPage: 'docs/guides/testing.md', title: 'Contract tests' });
    const made = await s.workspace.apply(child.id);
    expect(s.pages.changeMarks.get().get('docs/guides/testing/README.md')).toEqual(AI);
    await s.workspace.undo(made.id);
    expect(s.pages.changeMarks.get().get('docs/guides/testing.md')).toEqual(AI);
    const del = await s.workspace.plan({ kind: 'delete', targets: ['docs/guides/testing.md'] });
    await s.workspace.apply(del.id);
    expect(s.pages.changeMarks.get().has('docs/guides/testing.md')).toBe(false);
  });

  it('a slow disk (writeLatencyMs, dev:web ?write-latency): one write at a time, later edits written next, Read shows them at once (D-36)', async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 10, writeLatencyMs: 300 });
    const path = 'docs/guides/testing.md';
    const session = await s.pages.openEditor(path);
    const start = session.initial.text;
    const a = `${start}Slow disk A.\n`;
    session.update({ edits: [{ from: start.length, to: start.length, insert: 'Slow disk A.\n' }], text: a });
    await sleep(100);
    // The write runs: the file has the text from before it, Read the session's text.
    expect(session.state.get().writing).toBe(true);
    expect(s.mock.pageText(path)).toBe(start);
    expect(JSON.stringify((await s.pages.view(path)).rendered)).toContain('Slow disk A.');
    const ab = `${a}Slow disk B.\n`;
    session.update({ edits: [{ from: a.length, to: a.length, insert: 'Slow disk B.\n' }], text: ab });
    await sleep(300);
    // The first write landed with what it took; the edit made meanwhile is the next write.
    expect(s.mock.pageText(path)).toBe(a);
    expect(session.state.get().writing).toBe(true);
    await session.flush();
    expect(s.mock.pageText(path)).toBe(ab);
    expect(session.state.get().writing).toBe(false);
    await session.close();
  });

  it('workInProgress, History and Compare include an edit typed a moment ago (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const path = 'docs/guides/testing.md';
    const session = await s.pages.openEditor(path);
    const text = `${session.initial.text}More.\n`;
    session.update({ edits: [{ from: session.initial.text.length, to: session.initial.text.length, insert: 'More.\n' }], text });
    // Counted at once, without waiting for its write (the branch dialogs enable their buttons; the switch writes it).
    expect(await s.git.workInProgress()).toEqual({ uncommittedChanges: 5 });
    expect(s.mock.pageText(path)).not.toBe(text);
    const other = await s.pages.openEditor('docs/getting-started.md');
    const next = `X${other.initial.text}`;
    other.update({ edits: [{ from: 0, to: 0, insert: 'X' }], text: next });
    expect((await s.git.pageHistory('docs/getting-started.md')).entries[0]).toMatchObject({ kind: 'uncommitted' });
    const third = await s.pages.openEditor('docs/glossary.md');
    const glossary = `Y${third.initial.text}`;
    third.update({ edits: [{ from: 0, to: 0, insert: 'Y' }], text: glossary });
    await s.compare.open({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'workingTree' } });
    expect(s.mock.pageText('docs/glossary.md')).toBe(glossary);
    for (const x of [session, other, third]) await x.close();
  });

  it('plans, applies and undoes structural edits', async () => {
    const s = createMockServices({ startWithRepository: true });
    const plan = await s.workspace.plan({ kind: 'createChildPage', parentPage: 'docs/guides/testing.md', title: 'Contract tests' });
    expect(plan.files.map((f) => f.change)).toEqual(['move', 'create']);
    const applied = await s.workspace.apply(plan.id);
    expect(applied.resultPath).toBe('docs/guides/testing/contract-tests.md');
    expect(s.workspace.tree.get()!.nodes.get('docs/guides/testing/')?.kind).toBe('folderPage');
    await s.workspace.undo(applied.id);
    expect(s.workspace.tree.get()!.nodes.get('docs/guides/testing.md')?.kind).toBe('page');
  });

  it('quick open reproduces the board results', async () => {
    const s = createMockServices({ startWithRepository: true });
    const r = await s.search.quickOpen('depl');
    expect(r.pages.map((p) => p.title)).toEqual(['Deploy to production']);
    expect(r.headings.map((h) => h.text)).toEqual(['Deploy steps', 'Roll back a deploy']);
    expect(r.total).toBe(3);
    expect((await s.search.quickOpen('')).mode).toBe('recent');
    expect((await s.search.quickOpen('Rollout plan')).total).toBe(0);
  });

  it('full-text search runs the real index over the mock pages (FR-SRCH-01)', async () => {
    const s = createMockServices({ startWithRepository: true });
    const r = await s.search.fullText('roll back');
    expect(r.hits.map((h) => [h.path, h.heading?.anchor])).toEqual([
      ['docs/runbooks/incident-response.md', 'roll-back-a-deploy'],
      ['docs/guides/deploy.md', 'roll-back'],
    ]);
    expect(r).toMatchObject({ total: 2, searched: true, indexing: false });
    expect(r.facets.tags.map((t) => t.value)).toEqual(['deploy', 'operations']);
    expect((await s.search.fullText('', { filters: { statuses: ['published'] } })).hits.map((h) => h.path)).toEqual(['docs/guides/deploy.md']);
    expect((await s.search.fullText('roll back', { filters: { folder: 'docs/guides' } })).total).toBe(1);
    s.mock.failNext('search.fullText', 'IO_ERROR', 'Disk unavailable.');
    await expect(s.search.fullText('x')).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('a diagram the diagram editor wrote is listed in Changes and its tree row shows it; an unchanged save changes nothing (FR-GIT-01, D-36)', async () => {
    const { SAMPLE_DIAGRAM_SVG } = await import('../src/services/mock/diagrams');
    const s = createMockServices({ startWithRepository: true });
    const path = 'docs/architecture/diagrams/overview.drawio.svg';
    const sizeOnDisk = (p: string) => {
      const url = s.pages.assetUrl(p);
      return atob(url.slice(url.indexOf(',') + 1)).length;
    };
    const listed = (p: string) => s.git.changes.get()!.groups.unstaged.filter((e) => e.path === p);
    const before = s.workspace.tree.get()!;
    expect(before.nodes.get(path)).toMatchObject({ kind: 'asset', status: null, sizeBytes: 18_000 });
    expect(before.nodes.get('docs/architecture/')?.descendantChanges.assets).toBe(false);
    expect(listed(path)).toEqual([]);
    const file = await s.diagrams.open(path);
    let views = 0;
    s.git.changes.subscribe(() => views++);
    vi.mocked(buildTreeSnapshotFromSpec).mockClear();

    // Unchanged: nothing written, so neither Changes nor the tree hears of it.
    expect(await s.diagrams.save({ path, xml: file.xml, image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid })).toMatchObject({ unchanged: true });
    expect(views).toBe(0);
    expect(s.workspace.tree.get()).toBe(before);

    // Changed (the file is in the last commit): `M` in Unstaged, and only its row and its folders' change dots change.
    const first = await s.diagrams.save({ path, xml: file.xml.replace('value="API"', 'value="Gateway"'), image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid });
    expect(first.unchanged).toBe(false);
    expect(views).toBe(1);
    expect(listed(path)).toEqual([
      { path, displayPath: 'architecture/diagrams/', title: 'overview.drawio.svg', isAsset: true, pagePath: null, status: 'M', sizeBytes: sizeOnDisk(path) },
    ]);
    const after = s.workspace.tree.get()!;
    expect(after.nodes.get(path)).toMatchObject({ status: 'M', sizeBytes: sizeOnDisk(path) });
    expect(after.nodes.get('docs/architecture/')?.descendantChanges.assets).toBe(true);
    expect([...before.nodes].filter(([id, node]) => after.nodes.get(id) !== node).map(([id]) => id)).toEqual([
      path,
      'docs/architecture/diagrams/',
      'docs/architecture/',
    ]);
    expect(vi.mocked(buildTreeSnapshotFromSpec)).not.toHaveBeenCalled();

    // Written again: listed once, with the new size; the row follows.
    await s.diagrams.save({ path, xml: file.xml.replace('value="API"', 'value="API gateway service"'), image: SAMPLE_DIAGRAM_SVG, expectOid: first.oid });
    expect(views).toBe(2);
    expect(listed(path)).toMatchObject([{ status: 'M', sizeBytes: sizeOnDisk(path) }]);
    expect(s.workspace.tree.get()!.nodes.get(path)).toMatchObject({ status: 'M', sizeBytes: sizeOnDisk(path) });
    expect(vi.mocked(buildTreeSnapshotFromSpec)).not.toHaveBeenCalled();

    // A diagram file that was not there: `A`, and the tree shows it.
    const added = 'docs/architecture/diagrams/flow.drawio.svg';
    await s.diagrams.save({ path: added, xml: file.xml, image: SAMPLE_DIAGRAM_SVG, expectOid: null });
    expect(listed(added)).toMatchObject([{ status: 'A', isAsset: true, sizeBytes: sizeOnDisk(added) }]);
    expect(s.workspace.tree.get()!.nodes.get(added)).toMatchObject({ kind: 'asset', status: 'A', sizeBytes: sizeOnDisk(added) });
    s.dispose();
  });
});

describe('mock AppServices: git, compare, merge', () => {
  it('status bar state and sync task', async () => {
    const s = createMockServices({ startWithRepository: true });
    const g = s.git.state.get()!;
    expect(g.branch).toBe('docs/deploy-guide');
    expect(syncLabel(g.upstream!.ahead, g.upstream!.behind)).toBe('↑2 ↓0');
    const task = s.git.sync();
    await expect(task.result).resolves.toMatchObject({ pushed: 'pushed' });
    expect(s.git.state.get()!.upstream?.ahead).toBe(0);
  });

  it('stages, commits and reports failures with guided actions', async () => {
    const s = createMockServices({ startWithRepository: true });
    await s.git.stageAll();
    expect(s.git.changes.get()?.groups.staged).toHaveLength(4);
    s.mock.failNext('git.commit', 'HOOK_FAILED');
    await expect(s.git.commit({ message: 'docs: x', signoff: true }).result).rejects.toMatchObject({ code: 'HOOK_FAILED' });
    expect(describeError({ name: 'GitEditError', code: 'NON_FAST_FORWARD', message: 'x', retryable: false }).actions[0]?.id).toBe('pull-then-push');
    const outcome = await s.git.commit({ message: 'docs: explain the deploy pipeline', signoff: true }).result;
    expect(outcome.files).toBe(4);
    expect(s.git.changes.get()?.summary.changeCount).toBe(0);
  });

  it('compares main with the branch and serves the designed diffs', async () => {
    const s = createMockServices({ startWithRepository: true });
    const cmp = await s.compare.open({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'branch', name: 'docs/deploy-guide' } });
    expect(cmp.files).toHaveLength(6);
    const diff = await s.compare.pageDiff(cmp.id, 'docs/architecture/backend.md');
    expect(diff.rendered).toHaveLength(10);
    expect(diff.source.filter((r) => r.kind !== 'hunk')).toHaveLength(33);
    const changes = await s.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
    expect(changes.changes).toHaveLength(5);
  });

  it('runs the merge flow with undo/redo', async () => {
    const s = createMockServices({ startWithRepository: true });
    const preview = await s.merge.preview({ from: 'main', into: 'docs/deploy-guide' });
    expect(preview.conflicted.map((c) => c.title)).toEqual(['Deploy to production', 'Glossary']);
    await s.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result;
    expect(s.merge.session.get()).toMatchObject({ conflictsTotal: 3, conflictsResolved: 1 });
    await s.merge.resolve('docs/guides/deploy.md', 'deploy-2', { kind: 'both', order: 'mine-first' });
    const page = await s.merge.conflictedPage('docs/guides/deploy.md');
    expect(page.resultText).toContain('3. Watch the **deploy-staging** job in the release dashboard.');
    await s.merge.undo();
    expect(s.merge.session.get()?.conflictsResolved).toBe(1);
    await s.merge.redo();
    await expect(s.merge.finish().result).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    await s.merge.resolve('docs/glossary.md', 'glossary-1', { kind: 'theirs' });
    await s.merge.finish().result;
    expect(s.merge.session.get()).toBeNull();
  });

  it('mirrors Sync’s overlap: both versions, Mark resolved once sorted out, and git’s entry goes with it (FR-GIT-03)', async () => {
    const s = createMockServices({ startWithRepository: true });
    const PAGE = 'docs/guides/deploy.md';
    s.mock.overlapNextPull([PAGE]);
    expect(await s.git.sync().result).toMatchObject({
      pulled: 'overlaps',
      pushed: 'skipped',
      overlaps: [{ path: PAGE, title: 'Deploy to production', kind: 'markers' }],
    });
    expect(s.git.changes.get()!.groups.conflicted.map((e) => e.path)).toEqual([PAGE]);
    expect(s.mock.pageText(PAGE)).toMatch(/^<<<<<<< Updated upstream\n[\s\S]*^=======\n[\s\S]*^>>>>>>> Stashed changes\n$/m);
    expect(s.mock.stashes()).toEqual([{ oid: expect.stringMatching(/^[0-9a-f]{40}$/), message: 'autostash' }]);
    // Both versions still in the page: Mark resolved, Commit and Sync refuse, and the entry stays.
    await expect(s.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'overlap', paths: [PAGE] } });
    await expect(s.git.commit({ message: 'docs: x', signoff: false, all: true }).result).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    await expect(s.git.sync().result).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect(s.mock.stashes()).toHaveLength(1);
    // Sorted out and marked resolved: the entry goes.
    s.mock.simulateExternalChange(PAGE, '# Deploy to production\n\nSorted out.\n');
    expect(s.git.changes.get()!.groups.conflicted.map((e) => e.path)).toEqual([PAGE]);
    await s.git.stage([PAGE]);
    expect(s.git.changes.get()!.groups.conflicted).toEqual([]);
    expect(s.git.changes.get()!.groups.staged.map((e) => e.path)).toContain(PAGE);
    expect(s.mock.stashes()).toEqual([]);
  });

  it('mirrors Put my changes back after a switch that set the changes aside and failed (FR-GIT-04)', async () => {
    const s = createMockServices({ startWithRepository: true });
    const PAGE = 'docs/guides/deploy.md';
    const before = s.git.changes.get()!;
    s.mock.keepSetAsideOnNextSwitch();
    const err = await s.git.checkout({ name: 'main', localChanges: 'stash' }).result.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', details: { stash: { message: 'Changes set aside on docs/deploy-guide before switching to main' } } });
    expect(describeError(err).actions[0]?.id).toBe('restore-stash');
    expect(s.git.state.get()?.branch).toBe('docs/deploy-guide');
    expect(s.git.changes.get()!.summary.changeCount).toBe(0);
    const stash = keptStashOf(err)!;
    // A page it changes was edited again: refused, nothing touched.
    s.mock.simulateExternalChange(PAGE);
    await expect(s.git.putBackSetAside(stash).result).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: [PAGE] } });
    await s.git.discard([PAGE]);
    // A merge in progress: refused.
    s.mock.startMergeSession();
    await expect(s.git.putBackSetAside(stash).result).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await s.merge.abort().result;
    // Back as they were, staged and not, and the entry is gone.
    expect(await s.git.putBackSetAside(stash).result).toEqual({ overlaps: [] });
    expect(s.git.changes.get()!.groups.staged.map((e) => e.path)).toEqual(before.groups.staged.map((e) => e.path));
    expect(s.git.changes.get()!.groups.unstaged.map((e) => e.path)).toEqual(before.groups.unstaged.map((e) => e.path));
    expect(s.mock.stashes()).toEqual([]);
    await expect(s.git.putBackSetAside(stash).result).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Once more, over what changed since: the page has both versions, and the entry stays until it is marked resolved.
    s.mock.keepSetAsideOnNextSwitch();
    const again = keptStashOf(await s.git.checkout({ name: 'main', localChanges: 'stash' }).result.catch((e: unknown) => e))!;
    s.mock.overlapNextPutBack([PAGE]);
    expect(await s.git.putBackSetAside(again).result).toEqual({ overlaps: [{ path: PAGE, title: 'Deploy to production', kind: 'markers' }] });
    expect(s.git.changes.get()!.groups.conflicted.map((e) => e.path)).toEqual([PAGE]);
    expect(s.mock.stashes().map((e) => e.oid)).toEqual([again.oid]);
    s.mock.simulateExternalChange(PAGE, '# Deploy to production\n\nSorted out.\n');
    await s.git.stage([PAGE]);
    expect(s.mock.stashes()).toEqual([]);
  });
});

describe('mock AppServices: checks (D-33; FR-CHECK-01..20)', () => {
  it('has the checks service and the Problems panel settings', async () => {
    const s = createMockServices({ startWithRepository: true });
    expect(s.settings.value.get().problemsPanel).toEqual({ open: false, height: 280 });
    await s.settings.update({ problemsPanel: { open: true, height: 320 } });
    expect(s.settings.value.get().problemsPanel).toEqual({ open: true, height: 320 });
    expect(s.checks.state.get()).toMatchObject({ status: 'none', problems: [], stale: false });
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'en-US')).toMatchObject({ installed: true, bundled: true });
    expect(s.mock.repoFile('.gitedit/checks.json')).toBeUndefined();
  });

  it('runs the real checks over the default pages: no spelling problems in the fixtures', async () => {
    const s = createMockServices({ startWithRepository: true });
    await s.checks.run({ kind: 'all' }).result;
    const st = s.checks.state.get();
    expect(st).toMatchObject({ status: 'done', lastRun: { pageCount: 15 }, stale: false, languagesMissing: [] });
    expect([...new Set(st.problems.map((p) => p.rule))]).toEqual(['link/orphan-page']);
  });

  it('seedProblems adds the Problems board pages and a finished run, leaving other fixtures alone', () => {
    const s = createMockServices({ startWithRepository: true, seedProblems: true });
    const tree = s.workspace.tree.get()!;
    const rows = flattenTree(tree, { ...s.workspace.treeState.get(), selectedId: 'docs/guides/deploy.md' });
    expect(rows.map((r) => r.label)).toEqual([
      'Platform docs',
      'adr',
      'Architecture',
      'Backend services',
      'Data model',
      'Web client',
      'Getting started',
      'Glossary',
      'guides',
      'Deploy to production',
      'Einrichtung',
      'Local development',
      'Roll back a release',
      'Testing',
      'reference',
      'API keys',
      'CLI reference',
      'Runbooks',
    ]);
    expect(s.mock.pageText('docs/guides/deploy.md')).toContain('Every tag runs through the same pipline.');
    expect(s.mock.repoFile('.gitedit/checks.json')).toContain('"use": "GitHub"');
    expect(s.checks.state.get()).toMatchObject({ status: 'done', lastRun: { finishedAt: '2026-09-28T09:58:00.000Z', pageCount: 20 } });
    const pages = new Set(s.checks.state.get().problems.map((p) => p.page));
    expect([...pages]).toEqual([
      'docs/guides/deploy.md',
      'docs/guides/einrichtung.md',
      'docs/guides/rollback.md',
      'docs/reference/api-keys.md',
      'docs/reference/cli.md',
    ]);
    // Git, changes and the other pages are as without problems.
    expect(s.git.changes.get()?.summary).toEqual({ changeCount: 4, pageCount: 3 });
    expect(s.mock.pageText('docs/guides/testing.md')).toBe(createMockServices().mock.pageText('docs/guides/testing.md'));
  });

  // FR-GIT-03, FR-GIT-07: the gallery's "both versions between git's markers" states (the rollback page of seedProblems).
  it("renders a page's region between git's markers as its lines, as the pipeline does, in Read, the preview and History", async () => {
    const s = createMockServices({ startWithRepository: true, seedProblems: true, latencyMs: 0 });
    const path = 'docs/guides/rollback.md';
    const text = s.mock.pageText(path)!;
    const from = text.indexOf('<<<<<<< HEAD');
    const to = text.indexOf('>>>>>>> main') + '>>>>>>> main'.length;
    const view = await s.pages.view(path);
    const preview = await s.pages.render({ path, text, variant: 'preview' });
    for (const r of [view.rendered, preview]) {
      expect(r.blocks.filter((b) => b.kind === 'conflict').map((b) => [b.from, b.to])).toEqual([[from, to]]);
      // No heading made up by `=======`, and the sections around the region render as before.
      expect(r.outline.map((o) => o.text)).toEqual(['Roll back a release', 'Before you start', 'Redeploy the last good tag', 'After the rollback']);
      const html = r.blocks.find((b) => b.kind === 'conflict')!.html;
      expect(html).toContain(`data-src-from="${from}" data-src-to="${from + '<<<<<<< HEAD'.length}">&#x3C;&#x3C;&#x3C;&#x3C;&#x3C;&#x3C;&#x3C; HEAD</div>`);
      expect(html).toContain('Mark resolved in Changes');
    }
    // An old version shows the same lines, without a way to choose (History is read-only).
    const old = (await s.pages.atRevision(path, '7d3a1f2'.padEnd(40, 'f'))).rendered.blocks.find((b) => b.kind === 'conflict')!;
    expect([old.from, old.to]).toEqual([from, to]);
    expect(old.html).toContain('this version of the page was committed with them');
    expect(old.html).not.toContain('Mark resolved');
  });

  // FR-GIT-03, FR-GIT-07: in a file git reports as conflicted, marker lines left without their region are git's too, and
  // the editor shows the regions Read shows as atomic blocks.
  it("shows a conflicted page's lone marker lines as leftover lines in Read, the preview and the editor, not in other pages or History", async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const PAGE = 'docs/guides/deploy.md';
    const OTHER = 'docs/guides/testing.md';
    s.mock.overlapNextPull([PAGE]);
    await s.git.sync().result;
    const text = '# Deploy to production\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
    s.mock.simulateExternalChange(PAGE, text);
    s.mock.simulateExternalChange(OTHER, text);
    expect(s.git.changes.get()!.groups.conflicted.map((e) => e.path)).toEqual([PAGE]);
    const kinds = (r: RenderResult) => r.blocks.map((b) => b.kind);
    const leftover = ['heading', 'paragraph', 'conflict'];
    // Not conflicted (another page, a version in History): `=======` underlines a heading, and only the lone closing line
    // is git's (the checks' rule, as before).
    const markdown = ['heading', 'heading', 'paragraph', 'conflict'];
    expect(kinds((await s.pages.view(PAGE)).rendered)).toEqual(leftover);
    const preview = await s.pages.render({ path: PAGE, text, variant: 'preview' });
    expect(kinds(preview)).toEqual(leftover);
    expect(preview.blocks[2]!.html).toContain('ge-conflict--leftover');
    expect(kinds(await s.pages.render({ path: PAGE, text, rev: 'f'.repeat(40) }))).toEqual(markdown);
    expect(kinds((await s.pages.view(OTHER)).rendered)).toEqual(markdown);
    // The editor: the same facts, and the same regions as atomic blocks.
    const shape = (session: PageEditSession) => {
      const out: string[] = [];
      sharedEditorFor(session).doc.projection.doc.forEach((n) => out.push(n.type.name === 'raw_block' ? `${n.attrs['kind']}` : n.type.name));
      return out;
    };
    const [mine, other] = [await s.pages.openEditor(PAGE), await s.pages.openEditor(OTHER)];
    expect([mine.conflictMarkers, other.conflictMarkers]).toEqual([{ conflicted: true }, { conflicted: false }]);
    expect(shape(mine)).toEqual(['heading', 'paragraph', 'conflict']);
    expect(shape(other)).toEqual(['heading', 'heading', 'paragraph', 'conflict']);
    expect(sharedEditorFor(mine).doc.projection.doc.lastChild!.attrs['source']).toBe('=======\nFrom Maria.\n>>>>>>> Stashed changes');
    await Promise.all([mine.close(), other.close()]);
  });

  // Regression: an open editor kept the facts it was created with until the page was opened again.
  it('passes changed conflict facts on to an open editor: conflicted after a pull that overlapped, then resolved (FR-GIT-03)', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const PAGE = 'docs/guides/deploy.md';
    const session = await s.pages.openEditor(PAGE);
    const editor = sharedEditorFor(session);
    expect(session.conflictMarkers).toEqual({ conflicted: false });
    let fired = 0;
    session.conflictMarkersChanged!.subscribe(() => fired++);
    s.mock.overlapNextPull([PAGE]);
    await s.git.sync().result;
    expect([session.conflictMarkers, fired]).toEqual([{ conflicted: true }, 1]);
    s.mock.simulateExternalChange(PAGE, '# Deploy to production\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n');
    const shape: string[] = [];
    editor.doc.projection.doc.forEach((n) => void shape.push(n.type.name === 'raw_block' ? `${n.attrs['kind']}` : n.type.name));
    expect(shape).toEqual(['heading', 'paragraph', 'conflict']);
    s.mock.simulateExternalChange(PAGE, '# Deploy to production\n\nFrom Maria.\n');
    await s.git.stage([PAGE]);
    expect([session.conflictMarkers, fired]).toEqual([{ conflicted: false }, 2]);
    await session.close();
  });

  it('repository files outside the docs root can change behind the app', () => {
    const s = createMockServices({ startWithRepository: true });
    s.mock.writeRepoFile('.gitedit/dictionary.txt', 'acme\n');
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBe('acme\n');
    s.mock.writeRepoFile('.gitedit/dictionary.txt', null);
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBeUndefined();
  });

  it('cancelled tasks are no failures worth a toast', async () => {
    const s = createMockServices({ startWithRepository: true });
    const toasts: string[] = [];
    s.notifications.subscribe((n) => toasts.push(n.message));
    const task = s.checks.run({ kind: 'all' });
    task.cancel();
    await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(s.tasks.list.get().find((t) => t.id === task.id)).toMatchObject({ state: 'cancelled', error: { code: 'CANCELLED' } });
    expect(toasts).toEqual([]);
    expect(s.checks.state.get().status).toBe('none');
  });
});

describe('mock AppServices: the cost of a write (D-36: the editors stay responsive on large pages)', () => {
  const PATH = 'docs/guides/testing.md';
  /** `sections` sections of body (about 180 characters each) to append to a page. */
  const body = (sections: number) => {
    const out: string[] = [];
    for (let i = 1; i <= sections; i++)
      out.push(
        `\n## Section ${i}\n`,
        `Paragraph ${i} explains one step of the rollout in plain words, with a [link](deploy.md) and some **bold** text.\n`,
        `- First item of list ${i}\n- Second item of list ${i}\n`,
      );
    return out.join('');
  };
  /** Parses of `text` (or of any text of at least 100 000 characters) and full builds of the page tree since `resetCosts`. */
  const costs = (text?: string) => ({
    parses: vi.mocked(parse).mock.calls.filter(([t]) => (text === undefined ? t.length >= 100_000 : t === text)).length,
    treeBuilds: vi.mocked(buildTreeSnapshotFromSpec).mock.calls.length,
  });
  const resetCosts = () => {
    vi.mocked(parse).mockClear();
    vi.mocked(buildTreeSnapshotFromSpec).mockClear();
  };

  it('a write after typing in the body of a 200 KB page parses nothing and builds no tree; its first write changes only its row', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const session = await s.pages.openEditor(PATH);
    let text = session.initial.text;
    const type = async (at: number, insert: string) => {
      text = text.slice(0, at) + insert + text.slice(at);
      session.update({ edits: [{ from: at, to: at, insert }], text });
      await session.flush();
      expect(s.mock.pageText(PATH)).toBe(text);
    };
    const before = s.workspace.tree.get()!;
    expect(before.nodes.get(PATH)).toMatchObject({ title: 'Testing', status: null });
    resetCosts();
    // The first write: 200 KB more, and the page joins Unstaged. Its row shows that; every other node stays as it was.
    await type(text.length, body(1200));
    expect(text.length).toBeGreaterThan(200_000);
    expect(costs()).toEqual({ parses: 0, treeBuilds: 0 });
    const first = s.workspace.tree.get()!;
    expect(first).not.toBe(before);
    expect(first.nodes.get(PATH)).toMatchObject({ title: 'Testing', status: 'M', description: 'Unit, contract and end-to-end tests, and when to run them.' });
    expect([...before.nodes].filter(([id, node]) => first.nodes.get(id) !== node).map(([id]) => id)).toEqual([PATH]);
    expect(s.git.changes.get()?.groups.unstaged.find((e) => e.path === PATH)).toMatchObject({ title: 'Testing', status: 'M' });
    // Typing in the body, a write after every pause: written, nothing parsed, the same tree snapshot.
    for (const word of ['one', 'two', 'three']) {
      await type(Math.floor(text.length / 2), ` ${word}`);
      await type(text.indexOf('\n## Section 1\n'), ` ${word}`);
    }
    expect((await s.workspace.breadcrumbs(PATH)).map((b) => b.label)).toEqual(['Platform docs', 'guides', 'Testing']);
    expect(costs()).toEqual({ parses: 0, treeBuilds: 0 });
    expect(s.workspace.tree.get()).toBe(first);
    await session.close();
  }, 60_000);

  it('a write that changes the title builds the tree again (a new place among its siblings), as do new, moved and deleted pages', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const tree = () => s.workspace.tree.get()!;
    const guides = () => {
      const rows = flattenTree(tree(), { ...s.workspace.treeState.get(), selectedId: PATH }).map((r) => r.label);
      return rows.slice(rows.indexOf('guides') + 1, rows.indexOf('guides') + 4);
    };
    expect(guides()).toEqual(['Deploy to production', 'Local development', 'Testing']);
    const session = await s.pages.openEditor(PATH);
    const start = session.initial.text;
    const renamed = start.replace('title: Testing', 'title: A testing guide');
    resetCosts();
    session.update({ edits: diffTextEdits(start, renamed), text: renamed });
    await session.flush();
    expect(costs().treeBuilds).toBe(1);
    expect(tree().nodes.get(PATH)?.title).toBe('A testing guide');
    expect(guides()).toEqual(['A testing guide', 'Deploy to production', 'Local development']);
    await session.close();

    resetCosts();
    await s.workspace.apply((await s.workspace.plan({ kind: 'createPage', folder: 'docs/guides', title: 'Release checklist' })).id);
    expect(tree().nodes.get('docs/guides/release-checklist.md')).toMatchObject({ title: 'Release checklist', status: 'A' });
    await s.workspace.apply((await s.workspace.plan({ kind: 'move', source: 'docs/guides/release-checklist.md', targetFolder: 'docs/runbooks' })).id);
    expect(tree().nodes.has('docs/guides/release-checklist.md')).toBe(false);
    expect(tree().nodes.get('docs/runbooks/release-checklist.md')?.title).toBe('Release checklist');
    await s.workspace.apply((await s.workspace.plan({ kind: 'delete', targets: ['docs/runbooks/release-checklist.md'] })).id);
    expect(tree().nodes.has('docs/runbooks/release-checklist.md')).toBe(false);
    expect(costs().treeBuilds).toBe(3);
  });

  it('after every write the tree shows the title, description and draft line of the written text, wherever the edit is (FR-TREE-03)', async () => {
    // A small deterministic generator (mulberry32): the same edits on every run.
    let seed = 36;
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const snippets = ['x', ' ', '\n', '# ', '#', '=', '\n===\n', '---\n', '---', 'title: New\n', 'description: Other\n', 'status: draft\n'];
    snippets.push('[a]', '[a]: https://example.com/a\n', '\n# Heading with [a]\n', '\n# Another title\n', '\n\n');
    // Each start with, first, an edit far below the title that changes it all the same: a later `---` line makes front
    // matter of the page's first lines; the title's link loses its reference definition; the page gets its first H1.
    const starts: [string, ((text: string) => string)?][] = [
      ['---\ntitle: Testing\ndescription: Unit tests.\n---\n\n# Testing\n\nBody.\n'],
      ['# Plain title\n\nBody.\n\n## Section\n\nMore.\n'],
      [
        '---\ndescription: Only a description\n---\n\n# A title with [a] link\n\n[a]: https://example.com/b\n',
        (t) => t.replace('[a]: https://example.com/b\n', ''),
      ],
      ['---\n\nA thematic break first.\n\n# Late title\n\nBody.\n', (t) => t.replace('Body.', '---\nBody.')],
      ['No title at all.\n\nJust text.\n', (t) => `${t}\n# A late first title\n`],
    ];
    const farTitles: [string, string][] = [];
    for (const [start, far] of starts) {
      const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
      const session = await s.pages.openEditor(PATH);
      const title = () => s.workspace.tree.get()!.nodes.get(PATH)!.title;
      let text = session.initial.text;
      const write = async (next: string) => {
        if (next !== text) session.update({ edits: diffTextEdits(text, next), text: next });
        text = next;
        await session.flush();
        const node = s.workspace.tree.get()!.nodes.get(PATH)!;
        // The text is part of what is compared: a failure shows it.
        expect({ text, title: node.title, description: node.description, draft: node.draft }).toEqual({
          text,
          title: mockTitle(PATH, text),
          description: mockDescription(text) || null,
          draft: /\nstatus: draft\n/.test(text),
        });
      };
      await write(start);
      if (far) {
        const before = title();
        await write(far(text));
        farTitles.push([before, title()]);
      }
      for (let i = 0; i < 60; i++) {
        // Every third edit near the start, where the front matter and the title are.
        const at = random(3) === 0 ? random(Math.min(text.length, 48) + 1) : random(text.length + 1);
        await write(
          random(3) === 0 ? text.slice(0, at) + text.slice(at + 1 + random(4)) : text.slice(0, at) + snippets[random(snippets.length)]! + text.slice(at),
        );
      }
      await session.close();
    }
    expect(farTitles).toEqual([
      ['A title with a link', 'A title with [a] link'],
      ['Late title', 'testing'],
      ['testing', 'A late first title'],
    ]);
  }, 60_000);

  it('renders a text once for the outline, the preview, Read and the page view, and not at all for a caller that gave up', async () => {
    const s = createMockServices({ startWithRepository: true, writeDelayMs: 60_000 });
    const session = await s.pages.openEditor(PATH);
    const start = session.initial.text;
    const text = `${start}${body(60)}`;
    session.update({ edits: [{ from: start.length, to: start.length, insert: text.slice(start.length) }], text });
    resetCosts();
    const outline = await s.pages.render({ path: PATH, text, variant: 'page' });
    expect(await s.pages.render({ path: PATH, text, variant: 'preview' })).toBe(outline);
    const view = await s.pages.view(PATH);
    expect(view.rendered).toBe(outline);
    expect(view.title).toBe('Testing');
    expect(costs(text).parses).toBe(1);
    const gaveUp = new AbortController();
    gaveUp.abort();
    const later = `${text}More.\n`;
    await expect(s.pages.render({ path: PATH, text: later, signal: gaveUp.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(costs(later).parses).toBe(0);
    await session.close();
  });
});
