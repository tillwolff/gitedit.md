import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTool } from '@gitedit/ai';
import type { Emitter, RelPath } from '@gitedit/platform';
import { applyPlan, structureToasts } from '../../src/dialogs/structure/flow';
import { StructureHost } from '../../src/dialogs/structure/StructureHost';
import { parseLocation, useLocation } from '../../src/router';
import { PageScreen } from '../../src/screens/page/PageScreen';
import type { AiEnvironment } from '../../src/services/ai/env';
import { createToolHost } from '../../src/services/ai/toolHost';
import { ServicesProvider } from '../../src/services/context';
import { CommandLayer } from '../../src/shell/CommandLayer';
import { ROOT, createHarness, type Harness } from './harness';

/**
 * The screen while the open page moves (FR-TREE-06, FR-TREE-07, D-36), with the real services behind the rendered page
 * screen and StructureHost: the page screen follows its file (`state.movedTo`) as soon as the move starts, and the
 * move flow (`navigateAfter`) must not move it on from there.
 */
vi.setConfig({ testTimeout: 30_000 });

const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n\nStart with [Deploy](guides/deploy.md).\n',
  'docs/guides/deploy.md': '# Deploy to production\n\nRead the [API reference](../reference/api.md).\n',
  'docs/reference/api.md': '# API reference\n\n## Endpoints\n\nSee [deploy](../guides/deploy.md).\n',
};

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}
const route = () => parseLocation(location.hash).route;
const shows = (t: string) => waitFor(() => expect(document.querySelector('main')?.textContent ?? '').toContain(t), { timeout: 5000 });
/** Lets the page screens and the flow settle after a move (a route replaced late would show here). */
const settle = () => new Promise((r) => setTimeout(r, 500));

let current: Harness | null = null;
afterEach(async () => {
  cleanup();
  structureToasts.clear();
  await current?.dispose();
  current = null;
  history.replaceState(null, '', '#/welcome');
});

async function openAt(path: string, extra: Record<string, string> = {}) {
  const h = (current = await createHarness({ ...FILES, ...extra }));
  await h.services.repositories.open(ROOT);
  await h.workspace.remote.idle();
  location.hash = `#/page?path=${encodeURIComponent(path)}`;
  render(
    <ServicesProvider services={h.services}>
      <CommandLayer />
      <Routes />
      <StructureHost />
    </ServicesProvider>,
  );
  await waitFor(() => expect(document.querySelector('main h1')).not.toBeNull(), { timeout: 5000 });
  return { h, user: userEvent.setup() };
}

async function toEdit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Edit' }));
  await screen.findByRole('textbox', { name: 'Page editor' });
}
async function toRead(user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Page editor' })).toBeNull());
}

/** An MCP agent's tool call (Edit access), over a tool host wired as the AI service wires it (FR-AI-24). */
function aiTools(h: Harness) {
  const host = createToolHost({
    services: () => h.services,
    env: { files: { assetUsers: async () => [] } } as unknown as AiEnvironment,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => null,
    noteImages: () => {},
    applied: (plan, applied, tree) => (h.services.ai.workspaceEdits as unknown as Emitter<unknown>).emit({ plan, applied, tree }),
  });
  return async (name: string, input: Record<string, unknown>) => {
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    return runTool(name, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
  };
}

describe('the user moves the folder holding the open page (FR-TREE-07, D-36)', () => {
  const cases: { name: string; extra: Record<string, string>; affects: string[] }[] = [
    { name: 'a plain folder', extra: {}, affects: ['docs/guides'] },
    { name: 'a folder page’s folder', extra: { 'docs/guides/README.md': '# Guides\n\nAll guides.\n' }, affects: ['docs/guides', 'docs/guides/README.md'] },
  ];
  for (const c of cases)
    for (const mode of ['read', 'edit'] as const)
      it(`${c.name}, with a page in it open in ${mode === 'edit' ? 'Edit' : 'Read'} that links outside it: the screen ends on that page at its new path`, async () => {
        const { h, user } = await openAt('docs/guides/deploy.md', c.extra);
        if (mode === 'edit') await toEdit(user);
        const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides', targetFolder: 'docs/reference' });
        // The page's own link to ../reference/api.md is rewritten at its new path.
        expect(plan.files.some((f) => f.change === 'edit' && f.path === 'docs/reference/guides/deploy.md')).toBe(true);
        const outcome = await applyPlan(h.services, plan, { affects: c.affects });
        expect(outcome.status).toBe('applied');
        await settle();
        // Regression (Edit): the page screen followed its file to the new path, then the flow took the page as moved
        // by its own link rewrite, could not map it and went to the plan's result: the folder ("This page does not
        // exist") or the folder's main page.
        expect(route()).toMatchObject({ screen: 'page', path: 'docs/reference/guides/deploy.md' });
        await shows('Deploy to production');
        expect(document.body.textContent).not.toContain('This page does not exist');
      });
});

describe('the AI renames the open page, and the user undoes it from the toast (FR-AI-24, D-36)', () => {
  const OLD = 'docs/reference/api.md';
  const NEW = 'docs/reference/api-v2.md';
  const ways = [
    { name: 'in Read', steps: [] as const },
    { name: 'in Edit', steps: ['edit'] as const },
    { name: 'in Read after editing it (the page keeps its session)', steps: ['edit', 'read'] as const },
  ];
  for (const way of ways)
    it(`${way.name}: the screen follows the page there and back`, async () => {
      const { h, user } = await openAt(OLD);
      const call = aiTools(h);
      for (const step of way.steps) await (step === 'edit' ? toEdit(user) : toRead(user));
      expect((await call('move_page', { path: OLD, to: NEW })).isError).toBe(false);
      await waitFor(() => expect(route()).toMatchObject({ screen: 'page', path: NEW }));
      await shows('Endpoints');
      const toasts = await waitFor(() => {
        const region = document.querySelector<HTMLElement>('.ge-toast-region');
        expect(region).not.toBeNull();
        return region!;
      });
      const undo = await within(toasts).findAllByRole('button', { name: 'Undo' });
      await user.click(undo[undo.length - 1]!);
      await waitFor(() => expect(h.host.fs.list()).toContain(OLD));
      await settle();
      // Regression (Read after Edit): the page screen followed the rename before the AI edit was reported, so nothing
      // recorded where the screen came from, and Undo left it on the new path: "This page does not exist".
      expect(route()).toMatchObject({ screen: 'page', path: OLD });
      await shows('Endpoints');
      expect(document.body.textContent).not.toContain('This page does not exist');
    });
});

describe('the user moves another page than the open one (FR-TREE-07)', () => {
  for (const mode of ['read', 'edit'] as const)
    it(`a page the open page links to, in ${mode === 'edit' ? 'Edit' : 'Read'}: the screen stays on the open page`, async () => {
      const { h, user } = await openAt('docs/README.md');
      if (mode === 'edit') await toEdit(user);
      const plan = await h.services.workspace.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/reference' });
      // The open page's link to guides/deploy.md is rewritten.
      expect(plan.files.some((f) => f.change === 'edit' && f.path === 'docs/README.md')).toBe(true);
      expect((await applyPlan(h.services, plan, { affects: ['docs/guides/deploy.md'] })).status).toBe('applied');
      await settle();
      // Regression: the flow took the open page as moved because the move rewrote its link, and went to the moved page.
      expect(route()).toMatchObject({ screen: 'page', path: 'docs/README.md' });
      await shows('Acme docs');
    });
});
