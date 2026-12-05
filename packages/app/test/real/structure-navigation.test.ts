import { afterEach, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import type { RelPath } from '@gitedit/platform';
import { applyPlan, followAiEdit, targetFromNode, undoApplied } from '../../src/dialogs/structure/flow';
import { deleteFlowOptions } from '../../src/dialogs/structure/actions';
import { navigate, parseLocation, replaceRoute } from '../../src/router';
import type { AiEnvironment } from '../../src/services/ai/env';
import type { AppliedEditView } from '../../src/services/types';
import { createToolHost } from '../../src/services/ai/toolHost';
import { ROOT, createHarness, type Harness } from './harness';

/**
 * Where the screen goes when the page or the folder index on it goes away with a folder without README.md, which the
 * page tree shows only while it holds a page (FR-TREE-07, FR-TREE-09): the nearest folder that is left, never a
 * folder index that says "Folder not found".
 */
const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n',
  'docs/reference/README.md': '# Reference\n',
  'docs/reference/v1/endpoints.md': '# Endpoints v1\n',
  'docs/reference/v2/endpoints.md': '# Endpoints v2\n',
  'docs/reference/v2/auth.md': '# Auth\n',
  'docs/archive/2019/notes.md': '# Notes 2019\n',
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
  history.replaceState(null, '', '#/');
});

async function setup(files: Record<string, string> = FILES) {
  const h = (current = await createHarness(files));
  await h.services.repositories.open(ROOT);
  await h.workspace.remote.idle();
  return h;
}
const nodeOf = (h: Harness, path: string) => [...h.services.workspace.tree.get()!.nodes.values()].find((n) => n.pagePath === path || n.path === path)!;
const route = () => parseLocation(location.hash).route;
const shows = async (h: Harness) => {
  const r = route();
  if (r.screen === 'folder') await h.services.workspace.folderIndex(r.path);
  if (r.screen === 'page') expect(nodeOf(h, r.path)).toBeDefined();
  return r;
};
/** Deletes `path` as the delete dialog's confirm does. */
async function deleteAsDialog(h: Harness, path: string) {
  const tree = h.services.workspace.tree.get()!;
  const plan = await h.services.workspace.plan({ kind: 'delete', targets: [path] });
  await applyPlan(h.services, plan, deleteFlowOptions(tree, targetFromNode(nodeOf(h, path), tree)));
  await h.workspace.remote.idle();
}

describe('a folder without README.md emptied by a delete or a move', () => {
  it('deleting the only page of the folder while reading it goes to the nearest folder page above', async () => {
    // Regression: the screen went to the folder index of docs/reference/v1, which the delete removed ("Folder not found").
    const h = await setup();
    history.replaceState(null, '', '#/page?path=docs%2Freference%2Fv1%2Fendpoints.md');
    await deleteAsDialog(h, 'docs/reference/v1/endpoints.md');
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/reference/README.md' });
  });

  it('a folder that keeps a page is still where the screen goes', async () => {
    const h = await setup();
    history.replaceState(null, '', '#/page?path=docs%2Freference%2Fv2%2Fauth.md');
    await deleteAsDialog(h, 'docs/reference/v2/auth.md');
    expect(await shows(h)).toEqual({ screen: 'folder', path: 'docs/reference/v2' });
  });

  it('with no folder page above, the docs root page', async () => {
    const h = await setup();
    history.replaceState(null, '', '#/page?path=docs%2Farchive%2F2019%2Fnotes.md');
    await deleteAsDialog(h, 'docs/archive/2019/notes.md');
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/README.md' });
  });

  it('deleting the last page of the folder whose index is on screen leaves it too', async () => {
    const h = await setup();
    history.replaceState(null, '', '#/folder?path=docs%2Freference%2Fv1');
    await deleteAsDialog(h, 'docs/reference/v1/endpoints.md');
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/reference/README.md' });
  });

  it('moving the only page out while the folder index is on screen goes to the nearest folder left', async () => {
    // Regression: the screen stayed on the folder index of docs/reference/v1, which the move removed.
    const h = await setup();
    history.replaceState(null, '', '#/folder?path=docs%2Freference%2Fv1');
    await h.services.workspace.folderIndex('docs/reference/v1');
    const n = nodeOf(h, 'docs/reference/v1/endpoints.md');
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/reference/v1/endpoints.md', targetFolder: 'docs/reference' });
    // As the page tree's drop does.
    await applyPlan(h.services, plan, { affects: [n.path, ...(n.pagePath ? [n.pagePath] : [])] });
    await h.workspace.remote.idle();
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/reference/README.md' });
  });

  it('a move that leaves a page in the folder on screen keeps the screen there', async () => {
    const h = await setup();
    history.replaceState(null, '', '#/folder?path=docs%2Freference%2Fv2');
    const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/reference/v2/auth.md', targetFolder: 'docs/reference' });
    await applyPlan(h.services, plan, { affects: ['docs/reference/v2/auth.md'] });
    await h.workspace.remote.idle();
    expect(await shows(h)).toEqual({ screen: 'folder', path: 'docs/reference/v2' });
  });
});

/**
 * The same for an AI tool's move or delete (FR-AI-24: the screen follows AI edits as it does the user's own): the
 * folder index on screen goes with the last page the AI takes out of it, and Undo from the edit's toast comes back.
 */
describe('an AI edit that empties the folder without README.md on screen', () => {
  /** An MCP agent's tool call over a tool host wired as the AI service and StructureHost wire it. */
  async function aiTool(h: Harness, tool: string, input: Record<string, unknown>) {
    const seen: AppliedEditView[] = [];
    const host = createToolHost({
      services: () => h.services,
      env: { files: { assetUsers: async () => [], listFiles: async () => [], filesOnDisk: async () => [] } } as unknown as AiEnvironment,
      appState: () => Promise.reject(new Error('not used')),
      diagram: () => null,
      noteImages: () => {},
      applied: (plan, applied, tree) => {
        seen.push(applied);
        followAiEdit(plan, applied, tree);
      },
    });
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    const r = await runTool(tool, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    expect(r.isError).toBe(false);
    await h.workspace.remote.idle();
    expect(seen).toHaveLength(1);
    return seen[0]!;
  }

  it('moving its only page out goes to the nearest folder left, keeping the overlay; Undo comes back', async () => {
    // Regression: the screen stayed on the folder index of docs/reference/v1, which said "Folder not found".
    const h = await setup();
    navigate({ screen: 'folder', path: 'docs/reference/v1' }, { overlay: 'search', replace: true });
    await h.services.workspace.folderIndex('docs/reference/v1');
    const applied = await aiTool(h, 'move_page', { path: 'docs/reference/v1/endpoints.md', to: 'docs/reference/endpoints.md' });
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/reference/README.md' });
    expect(parseLocation(location.hash).overlay).toBe('search');
    await undoApplied(h.services, applied.id);
    await h.workspace.remote.idle();
    expect(await shows(h)).toEqual({ screen: 'folder', path: 'docs/reference/v1' });
  });

  it('deleting its only page goes to the nearest folder left; Undo comes back', async () => {
    // Regression: the screen stayed on the folder index of docs/reference/v1, which said "Folder not found".
    const h = await setup();
    navigate({ screen: 'folder', path: 'docs/reference/v1' }, { replace: true });
    const applied = await aiTool(h, 'delete_page', { path: 'docs/reference/v1/endpoints.md' });
    expect(await shows(h)).toEqual({ screen: 'page', path: 'docs/reference/README.md' });
    await undoApplied(h.services, applied.id);
    await h.workspace.remote.idle();
    expect(await shows(h)).toEqual({ screen: 'folder', path: 'docs/reference/v1' });
  });

  it('a move that leaves a page in the folder on screen keeps the screen there', async () => {
    const h = await setup();
    navigate({ screen: 'folder', path: 'docs/reference/v2' }, { replace: true });
    await aiTool(h, 'move_page', { path: 'docs/reference/v2/auth.md', to: 'docs/reference/auth.md' });
    expect(await shows(h)).toEqual({ screen: 'folder', path: 'docs/reference/v2' });
  });
});

/**
 * Undo of an AI move from its toast goes back to where the screen was before the move (FR-AI-24): to the page the AI
 * moved when the screen followed it, and nowhere when the screen was on the new path already (a missing page the AI
 * moved a page onto).
 */
describe('Undo of an AI move', () => {
  const AI_FILES = {
    '.gitedit/config.yml': FILES['.gitedit/config.yml'],
    'docs/README.md': '# Acme docs\n\nSee [Setup](guides/setup.md).\n',
    'docs/old/setup.md': '# Setup\n',
  };
  /** An MCP agent's move_page over a tool host wired as the AI service and StructureHost wire it; `follow` runs first. */
  async function aiMove(h: Harness, from: string, to: string, follow: () => void = () => {}) {
    const seen: AppliedEditView[] = [];
    const host = createToolHost({
      services: () => h.services,
      env: { files: { assetUsers: async () => [] } } as unknown as AiEnvironment,
      appState: () => Promise.reject(new Error('not used')),
      diagram: () => null,
      noteImages: () => {},
      applied: (plan, applied, tree) => {
        seen.push(applied);
        follow();
        followAiEdit(plan, applied, tree);
      },
    });
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    const r = await runTool('move_page', { path: from, to }, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    expect(r.isError).toBe(false);
    await h.workspace.remote.idle();
    expect(seen).toHaveLength(1);
    return seen[0]!;
  }

  it('onto the missing page on screen: after Undo the screen stays on that page', async () => {
    // Regression: Undo took the user to docs/old/setup.md, the page the AI moved, which they never opened.
    const h = await setup(AI_FILES);
    navigate({ screen: 'page', path: 'docs/README.md' }, { replace: true });
    navigate({ screen: 'page', path: 'docs/guides/setup.md' }, { replace: true });
    const applied = await aiMove(h, 'docs/old/setup.md', 'docs/guides/setup.md');
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/setup.md' });
    await undoApplied(h.services, applied.id);
    await h.workspace.remote.idle();
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/setup.md' });
  });

  it('of the page on screen, which followed its file as the move started: Undo goes back to it', async () => {
    const h = await setup(AI_FILES);
    navigate({ screen: 'page', path: 'docs/old/setup.md' }, { replace: true });
    // As the page screen does when its edit session follows the file (D-36).
    const applied = await aiMove(h, 'docs/old/setup.md', 'docs/guides/setup.md', () => replaceRoute({ screen: 'page', path: 'docs/guides/setup.md' }));
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/setup.md' });
    await undoApplied(h.services, applied.id);
    expect(route()).toEqual({ screen: 'page', path: 'docs/old/setup.md' });
  });

  it('of the page on screen, which follows after the move: Undo goes back to it', async () => {
    const h = await setup(AI_FILES);
    navigate({ screen: 'page', path: 'docs/old/setup.md' }, { replace: true });
    const applied = await aiMove(h, 'docs/old/setup.md', 'docs/guides/setup.md');
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/setup.md' });
    await undoApplied(h.services, applied.id);
    expect(route()).toEqual({ screen: 'page', path: 'docs/old/setup.md' });
  });
});
