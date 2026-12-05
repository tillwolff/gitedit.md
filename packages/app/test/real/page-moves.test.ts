import { afterEach, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { createToolHost } from '../../src/services/ai/toolHost';
import type { AiEnvironment } from '../../src/services/ai/env';
import type { AppNotification, PageEditSession } from '../../src/services/types';
import { ROOT, createHarness, eventually, type Harness } from './harness';

/**
 * An open page whose file moves (D-36, FR-TREE-06, FR-AI-24): the session ends with the move, says where the file
 * went (`state.movedTo`, the page screen follows it) and never drops what is typed into it without a word. What of the
 * page could not be written at the new path (a failed write, a choice between two versions, D-37) goes on in a session
 * there.
 */
const API = '# API reference\n\n## Endpoints\n\nSee [deploy](../guides/deploy.md).\n';
const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n\nStart with [Deploy](guides/deploy.md).\n',
  'docs/guides/deploy.md': '# Deploy to production\n\nRead the [API reference](../reference/api.md).\n',
  'docs/reference/api.md': API,
};
const OLD = 'docs/reference/api.md';
const NEW = 'docs/reference/api-v2.md';

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function setup(deps: { writeDelayMs?: number; writeMaxWaitMs?: number } = {}) {
  const h = (current = await createHarness(FILES, { deps }));
  await h.services.repositories.open(ROOT);
  await h.workspace.remote.idle();
  const host = createToolHost({
    services: () => h.services,
    env: { files: { assetUsers: async () => [] } } as unknown as AiEnvironment,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => null,
    noteImages: () => {},
  });
  /** An MCP agent's tool call (Edit access). */
  const call = async (name: string, input: Record<string, unknown>) => {
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    const r = await runTool(name, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    return { isError: r.isError, text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
  };
  const notes: AppNotification[] = [];
  h.services.notifications.subscribe((n) => notes.push(n));
  return { h, call, notes };
}

/** Writes of the files in the returned set fail as a read-only file's do (clear it to make them writable again). */
function failWrites(h: Harness, paths: readonly string[]): Set<string> {
  const locked = new Set(paths);
  const api = h.host.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = api.fsWriteFile!;
  api.fsWriteFile = async (...args) => {
    const path = args[1] as string;
    if (locked.has(path)) throw new GitEditError('PERMISSION_DENIED', `Could not write "${path}": the file is read-only.`, { details: { path } });
    return original(...args);
  };
  return locked;
}

/** Types `insert` at the end of the page. */
function typeAtEnd(s: PageEditSession, insert: string, h: Harness = current!): void {
  const before = h.pages.sessions.get(s.path)?.text ?? s.initial.text;
  s.update({ edits: [{ from: before.length, to: before.length, insert }], text: before + insert });
}

describe('a page open while its file moves (D-36)', () => {
  it('the AI moves the open page: the session says where it went, and the page opened there writes what is typed', async () => {
    const { h, call } = await setup();
    const a = await h.services.pages.openEditor(OLD);
    expect(await call('move_page', { path: OLD, to: NEW })).toMatchObject({ isError: false });
    // The page screen follows its file (it navigates to the new path).
    expect(a.state.get().movedTo).toBe(NEW);
    await a.close();
    const b = await h.services.pages.openEditor(NEW);
    typeAtEnd(b, 'Typed after the move.\n');
    await b.flush();
    await b.close();
    expect(h.host.fs.readText(NEW)).toBe(`${API}Typed after the move.\n`);
    expect(h.errors).toEqual([]);
  });

  it('what is typed into a page whose file moved away is never dropped without a word', async () => {
    const { h, call } = await setup();
    const a = await h.services.pages.openEditor(OLD);
    expect(await call('move_page', { path: OLD, to: NEW })).toMatchObject({ isError: false });
    await eventually(() => expect(h.pages.sessions.has(OLD)).toBe(false));
    // Before, the session ignored it: the status said saved and the text was gone.
    typeAtEnd(a, 'Typed into the old page.\n');
    expect(a.state.get().error).toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining(NEW) });
    await expect(a.flush()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await a.close();
    expect(h.host.fs.readText(NEW)).toBe(API);
  });

  it('a page whose write failed keeps its unwritten text through a rename: the page at the new path has it, with the error', async () => {
    // Regression: the move wrote the text once at the new path, and when that failed too the text was gone with the
    // error banner, and only the background error log heard of it.
    const { h } = await setup();
    const locked = failWrites(h, [OLD, NEW]);
    const a = await h.services.pages.openEditor(OLD);
    typeAtEnd(a, 'Unsaved line.\n');
    await expect(a.flush()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // The tree's rename; the page follows to the new path.
    const plan = await h.services.workspace.plan({ kind: 'rename', target: OLD, newFileName: 'api-v2.md', renameFile: true });
    await h.services.workspace.apply(plan.id);
    expect(a.state.get().movedTo).toBe(NEW);
    await a.close();
    const b = await h.services.pages.openEditor(NEW);
    expect(b.initial.text).toBe(`${API}Unsaved line.\n`);
    await eventually(() => expect(b.state.get().error).toMatchObject({ code: 'PERMISSION_DENIED' }));
    // Writable again: "Try again" writes it.
    locked.clear();
    await b.flush();
    expect(h.host.fs.readText(NEW)).toBe(`${API}Unsaved line.\n`);
    expect(b.state.get().error).toBeNull();
    await b.close();
    expect(h.pages.sessions.has(NEW)).toBe(false);
  });

  it('the unwritten text of a page nobody opens at the new path stays there, and a notification says so', async () => {
    const { h, notes } = await setup();
    const locked = failWrites(h, [OLD, NEW]);
    const a = await h.services.pages.openEditor(OLD);
    typeAtEnd(a, 'Unsaved line.\n');
    await expect(a.flush()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const plan = await h.services.workspace.plan({ kind: 'rename', target: OLD, newFileName: 'api-v2.md', renameFile: true });
    await h.services.workspace.apply(plan.id);
    await a.close();
    await eventually(() =>
      expect(notes).toContainEqual(
        expect.objectContaining({
          kind: 'error',
          message: expect.stringContaining('api-v2.md could not be written'),
          action: { label: 'Open page', kind: 'open-page', targetId: NEW },
        }),
      ),
    );
    // Read shows it meanwhile, and a window close asks first (it is not on disk).
    expect(await h.services.pages.markdown(NEW)).toBe(`${API}Unsaved line.\n`);
    expect(h.pages.sessions.get(NEW)?.pending).toBe(true);
    locked.clear();
    const b = await h.services.pages.openEditor(NEW);
    expect(b.initial.text).toBe(`${API}Unsaved line.\n`);
    await b.close();
    expect(h.host.fs.readText(NEW)).toBe(`${API}Unsaved line.\n`);
    expect(h.pages.sessions.has(NEW)).toBe(false);
  });

  it('a choice between two versions that was pending when the AI moved the page waits at the new path (D-37)', async () => {
    // Regression: the choice was dropped with the user's version, and the dialog's buttons did nothing.
    const { h, call } = await setup({ writeDelayMs: 60_000, writeMaxWaitMs: 60_000 });
    const a = await h.services.pages.openEditor(OLD);
    const at = API.indexOf('Endpoints');
    a.update({ edits: [{ from: at, to: at + 'Endpoints'.length, insert: 'Calls' }], text: API.replace('Endpoints', 'Calls') });
    await h.host.writeExternal(OLD, API.replace('Endpoints', 'Routes'));
    await eventually(() => expect(a.state.get().conflict).not.toBeNull());
    expect(await call('move_page', { path: OLD, to: NEW })).toMatchObject({ isError: false });
    expect(a.state.get().movedTo).toBe(NEW);
    // The dialog of the ended page reports instead of doing nothing.
    a.resolveConflict({ c1: { kind: 'mine' } });
    expect(a.state.get()).toMatchObject({ conflict: null, error: { code: 'NOT_FOUND' } });
    await a.close();
    const b = await h.services.pages.openEditor(NEW);
    expect(b.initial.text).toBe(API.replace('Endpoints', 'Calls'));
    expect(b.state.get().conflict?.doc.regions).toEqual([expect.objectContaining({ mine: '## Calls', theirs: '## Routes' })]);
    expect(h.host.fs.readText(NEW)).toBe(API.replace('Endpoints', 'Routes'));
    b.resolveConflict({ c1: { kind: 'mine' } });
    await eventually(() => expect(h.host.fs.readText(NEW)).toBe(API.replace('Endpoints', 'Calls')));
    await b.close();
    expect(h.pages.sessions.has(NEW)).toBe(false);
    expect(h.errors).toEqual([]);
  });

  it('after the Undo of the AI’s move the page at the old path writes what is typed', async () => {
    const { h, call } = await setup();
    const a = await h.services.pages.openEditor(OLD);
    expect(await call('move_page', { path: OLD, to: NEW })).toMatchObject({ isError: false });
    expect(a.state.get().movedTo).toBe(NEW);
    await a.close();
    const b = await h.services.pages.openEditor(NEW);
    // The AI's toast: Undo moves the file back, and the page follows it again.
    await h.services.workspace.undo(h.services.workspace.lastApplied.get()!.id);
    expect(b.state.get().movedTo).toBe(OLD);
    await b.close();
    const c = await h.services.pages.openEditor(OLD);
    typeAtEnd(c, 'Typed after the undo.\n');
    await c.flush();
    await c.close();
    expect(h.host.fs.readText(OLD)).toBe(`${API}Typed after the undo.\n`);
    expect(h.host.fs.list()).not.toContain(NEW);
    expect(h.errors).toEqual([]);
  });
});
