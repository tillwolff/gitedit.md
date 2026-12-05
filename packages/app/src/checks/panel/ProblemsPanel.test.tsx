import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, ValueStore } from '@gitedit/platform';
import { structureToasts } from '../../dialogs/structure/flow';
import { parseLocation, useLocation } from '../../router';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices, type MockOptions } from '../../services/mock/index';
import type { AppNotification, ChecksState } from '../../services/types';
import { StatusBar } from '../../shell/StatusBar';
import { revealProblem, useRevealStore } from '../reveal';
import { ProblemsPanelSlot } from './ProblemsPanel';
import { resetProblemsPanelStore, useProblemsPanelStore } from './store';

const DEPLOY = 'docs/guides/deploy.md';
const pageHash = (path: string) => `#/page?path=${encodeURIComponent(path)}&mode=read`;

// happy-dom has no layout: give the list's scroll viewport a size so the virtualizer renders every row (a test that
// needs a list taller than its viewport lowers `listHeight`).
let listHeight = 600;
const sized = (el: HTMLElement, value: number) => (el.classList?.contains('ge-problems__scroll') ? value : 0);
const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, listHeight);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 1160);
  },
});
// How far the list can scroll: its content (the tree's height) and its viewport.
const isScroller = (el: HTMLElement) => el.classList?.contains('ge-problems__scroll') === true;
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return isScroller(this) ? Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0 : 0;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return isScroller(this) ? listHeight : 0;
  },
});
afterAll(() => {
  if (offsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight);
  if (offsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidth);
  // Back to the inherited (Element) getters.
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
  Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
});

async function setup(o: MockOptions & { readonly statusBar?: boolean; readonly services?: MockAppServices } = {}) {
  const services = o.services ?? createMockServices({ startWithRepository: true, seedProblems: true, ...o });
  await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
  const notifications: AppNotification[] = [];
  services.notifications.subscribe((n) => notifications.push(n));
  const utils = render(
    <ServicesProvider services={services}>
      <ProblemsPanelSlot />
      {o.statusBar ? <StatusBar /> : null}
    </ServicesProvider>,
  );
  return { services, notifications, ...utils };
}

/** The services with `checks.state` replaced by a store the test drives. */
function withState(mock: MockAppServices, state: ChecksState): { services: MockAppServices; store: ValueStore<ChecksState> } {
  const store = new ValueStore(state);
  return { services: { ...mock, checks: { ...mock.checks, state: store } }, store };
}

/** The category select's button. */
const categoryButton = () => panel().querySelector<HTMLElement>('.ge-problems__category .ge-select__button')!;

const panel = () => screen.getByTestId('problems-panel');
const rows = () => within(panel()).queryAllByRole('treeitem');
const problemRows = () => rows().filter((r) => r.getAttribute('aria-level') === '2');
const pageRows = () => rows().filter((r) => r.getAttribute('aria-level') === '1');
const toggle = (name: RegExp) => within(screen.getByRole('group', { name: 'Filter by severity. None pressed shows all' })).getByRole('button', { name });
const autofix = () => screen.getByTestId('problems-autofix');
const summary = () => screen.getByTestId('problems-summary').textContent;

describe('Problems panel (FR-CHECK-05, FR-CHECK-06, FR-CHECK-09; Problems board)', () => {
  beforeEach(() => {
    location.hash = pageHash(DEPLOY);
    resetProblemsPanelStore();
    useRevealStore.setState({ request: null });
    listHeight = 600;
  });
  afterEach(() => {
    cleanup();
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });

  it('shows the board header and the problems grouped by page', async () => {
    await setup();
    const region = screen.getByRole('region', { name: 'Problems' });
    expect(within(region).getByRole('heading', { name: 'Problems', level: 2 })).toBeTruthy();
    expect(toggle(/^Errors/).textContent).toBe('3');
    expect(toggle(/^Warnings/).textContent).toBe('8');
    expect(toggle(/^Info/).textContent).toBe('1');
    for (const name of [/^Errors/, /^Warnings/, /^Info/]) expect(toggle(name).getAttribute('aria-pressed')).toBe('false');
    expect(summary()).toBe('Checked 20 pages · 2 min ago');
    const scope = screen.getByRole('group', { name: 'Which pages' });
    expect(within(scope).getByRole('button', { name: 'All pages' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(scope).getByRole('button', { name: 'This page' }).getAttribute('aria-pressed')).toBe('false');
    expect(categoryButton().textContent).toBe('All categories');
    expect(autofix().getAttribute('aria-label')).toBe('Autofix 4 problems that have a safe fix');
    expect(autofix().textContent).toBe('Autofix4');
    expect(autofix().querySelector('[data-icon="wand"]')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Run checks' }).textContent).toBe('Run checksAll pages');
    expect(screen.getByRole('button', { name: 'Clear all' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'Close problems panel' })).toBeTruthy();

    const tree = screen.getByRole('tree', { name: 'Problems by page' });
    expect(tree).toBeTruthy();
    expect(pageRows().map((r) => r.getAttribute('aria-label'))).toEqual([
      'Deploy to production, guides/deploy.md, 7 problems',
      'Einrichtung, guides/einrichtung.md, 1 problem',
      'Roll back a release, guides/rollback.md, 2 problems',
      'API keys, reference/api-keys.md, 1 problem',
      'CLI reference, reference/cli.md, 1 problem',
    ]);
    expect(pageRows().every((r) => r.getAttribute('aria-expanded') === 'true')).toBe(true);
    expect(problemRows()).toHaveLength(12);
    const first = problemRows()[0]!;
    expect(first.getAttribute('aria-label')).toBe('Error: This link points to docs/guides/hotfix.md, which doesn’t exist. link/broken-internal, line 18');
    expect(first.textContent).toBe('This link points to docs/guides/hotfix.md, which doesn’t existlink/broken-internalLn 18');
    expect(first.querySelector('[data-icon="x-circle"]')!.getAttribute('class')).toContain('ge-problems__sev--error');
    expect(first.getAttribute('aria-posinset')).toBe('1');
    expect(first.getAttribute('aria-setsize')).toBe('7');
    expect(first.hasAttribute('aria-selected')).toBe(false);
    // One tab stop: the first row.
    expect(rows().filter((r) => r.tabIndex === 0)).toEqual([rows()[0]]);
  });

  it('severity toggles filter the list; none pressed shows every severity', async () => {
    const user = userEvent.setup();
    await setup();
    await user.click(toggle(/^Errors/));
    expect(toggle(/^Errors/).getAttribute('aria-pressed')).toBe('true');
    expect(problemRows().map((r) => r.getAttribute('aria-label')!.split(':')[0])).toEqual(['Error', 'Error', 'Error']);
    expect(pageRows()).toHaveLength(3);
    // The counts stay; Autofix has nothing in the list to fix.
    expect(toggle(/^Warnings/).textContent).toBe('8');
    expect(autofix().hasAttribute('disabled')).toBe(true);
    expect(autofix().getAttribute('aria-label')).toBe('Autofix 0 problems that have a safe fix');
    await user.click(toggle(/^Warnings/));
    expect(problemRows()).toHaveLength(11);
    expect(autofix().textContent).toBe('Autofix4');
    await user.click(toggle(/^Errors/));
    expect(problemRows()).toHaveLength(8);
    await user.click(toggle(/^Warnings/));
    expect(problemRows()).toHaveLength(12);
  });

  it('All pages | This page: the page on screen; unavailable off a page screen', async () => {
    const user = userEvent.setup();
    await setup();
    await user.click(screen.getByRole('button', { name: 'This page' }));
    expect(useProblemsPanelStore.getState().scope).toBe('page');
    expect(pageRows().map((r) => r.getAttribute('aria-label'))).toEqual(['Deploy to production, guides/deploy.md, 7 problems']);
    expect([toggle(/^Errors/), toggle(/^Warnings/), toggle(/^Info/)].map((t) => t.textContent)).toEqual(['1', '6', '0']);
    expect(autofix().textContent).toBe('Autofix4');
    act(() => {
      location.hash = pageHash('docs/guides/rollback.md');
    });
    await waitFor(() => expect(pageRows().map((r) => r.getAttribute('aria-label'))).toEqual(['Roll back a release, guides/rollback.md, 2 problems']));
    expect(autofix().hasAttribute('disabled')).toBe(true);
    act(() => {
      location.hash = '#/changes';
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'This page' }).hasAttribute('disabled')).toBe(true));
    expect(screen.getByRole('button', { name: 'All pages' }).getAttribute('aria-pressed')).toBe('true');
    expect(problemRows()).toHaveLength(12);
  });

  it('the category select narrows the list and the counts', async () => {
    const user = userEvent.setup();
    await setup();
    await user.click(categoryButton());
    await user.click(await screen.findByRole('option', { name: 'Spelling' }));
    expect(useProblemsPanelStore.getState().category).toBe('spelling');
    expect(problemRows()).toHaveLength(6);
    expect([toggle(/^Errors/), toggle(/^Warnings/), toggle(/^Info/)].map((t) => t.textContent)).toEqual(['0', '5', '1']);
    expect(autofix().textContent).toBe('Autofix4');
    expect(categoryButton().textContent).toBe('Spelling');
    await user.click(categoryButton());
    await user.click(await screen.findByRole('option', { name: 'Structure' }));
    expect(problemRows().map((r) => r.textContent)).toEqual(['Heading level skipped: H1 to H3structure/heading-skipLn 5']);
    expect(autofix().hasAttribute('disabled')).toBe(true);
  });

  it('Autofix applies the safe fixes of the listed problems: the counts drop, a toast offers Undo, the result is announced', async () => {
    const user = userEvent.setup();
    const { services, notifications } = await setup();
    const spy = vi.spyOn(services.checks, 'autofix');
    const ids = services.checks.state
      .get()
      .problems.filter((p) => p.fixes.some((f) => f.autofix))
      .map((p) => p.id);
    expect(ids).toHaveLength(4);
    autofix().focus();
    await user.click(autofix());
    expect(spy).toHaveBeenCalledWith(ids);
    await waitFor(() => expect(screen.getByTestId('problems-announcement').textContent).toBe('Fixed 4 problems.'));
    expect(problemRows()).toHaveLength(8);
    expect(toggle(/^Warnings/).textContent).toBe('4');
    expect(autofix().hasAttribute('disabled')).toBe(true);
    expect(autofix().textContent).toBe('Autofix0');
    expect(notifications.map((n) => [n.message, n.action?.kind])).toEqual([['Fixed 4 problems in Deploy to production', 'undo-edit']]);
    expect(services.mock.pageText(DEPLOY)).not.toContain('the the');
    // The disabled button lost the focus: it stays in the panel, on the list.
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('treeitem'));
  });

  it('Autofix leaves out problems that are filtered out or outdated', async () => {
    const user = userEvent.setup();
    const base = createMockServices({ startWithRepository: true, seedProblems: true });
    const state = base.checks.state.get();
    const glossary = state.problems.filter((p) => p.rule === 'terms/glossary');
    // One "Write GitHub" shown as info (filtered out below), one outdated.
    const problems = state.problems.map((p) =>
      p.id === glossary[0]!.id ? { ...p, severity: 'info' as const } : p.id === glossary[1]!.id ? { ...p, status: 'outdated' as const } : p,
    );
    const { services } = withState(base, { ...state, problems });
    const spy = vi.spyOn(services.checks, 'autofix').mockResolvedValue({ fixed: 1, skipped: 1 });
    await setup({ services });
    expect(autofix().textContent).toBe('Autofix3');
    await user.click(toggle(/^Warnings/));
    expect(autofix().textContent).toBe('Autofix2');
    expect(within(panel()).getByText('(outdated)').closest('[role="treeitem"]')!.className).toContain('is-outdated');
    await user.click(autofix());
    expect(spy).toHaveBeenCalledWith(
      problems.filter((p) => p.severity === 'warning' && p.status === 'open' && p.fixes.some((f) => f.autofix)).map((p) => p.id),
    );
    await waitFor(() => expect(screen.getByTestId('problems-announcement').textContent).toBe('Fixed 1 problem.'));
    expect(structureToasts.visibleToasts.map((t) => t.content.title)).toEqual([
      '1 problem was not fixed because the text changed since the check. Run checks again.',
    ]);
  });

  it('an Autofix the service refuses shows its error', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    services.mock.failNext('checks.autofix', 'CONFLICT', 'The page changed.');
    await user.click(autofix());
    await waitFor(() => expect(structureToasts.visibleToasts).toHaveLength(1));
    expect(structureToasts.visibleToasts[0]!.content.tone).toBe('error');
    expect(problemRows()).toHaveLength(12);
  });

  it('Clear all empties the list and offers Run checks; the focus moves there', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const clear = screen.getByRole('button', { name: 'Clear all' });
    clear.focus();
    await user.click(clear);
    expect(services.checks.state.get().status).toBe('cleared');
    expect(summary()).toBe('Cleared · run checks to find problems again');
    expect(screen.queryByRole('group', { name: 'Filter by severity. None pressed shows all' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear all' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('problems-empty').textContent).toBe('No problems to show. The list was cleared.Run checks');
    const again = within(screen.getByTestId('problems-empty')).getByRole('button', { name: 'Run checks' });
    await waitFor(() => expect(document.activeElement).toBe(again));
    const rerun = vi.spyOn(services.checks, 'rerun');
    await user.click(again);
    expect(rerun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(problemRows()).toHaveLength(12));
  });

  it('a Clear all the service refuses shows its error and keeps the list', async () => {
    const user = userEvent.setup();
    const base = createMockServices({ startWithRepository: true, seedProblems: true });
    const failing = {
      ...base,
      checks: {
        ...base.checks,
        clear: () => {
          throw new GitEditError('NOT_IMPLEMENTED', 'Not implemented: app.checks.clear');
        },
      },
    };
    await setup({ services: failing });
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(structureToasts.visibleToasts).toHaveLength(1));
    expect(structureToasts.visibleToasts[0]!.content.tone).toBe('error');
    expect(problemRows()).toHaveLength(12);
  });

  it('Run checks: the main half checks its choice; the menu half picks All pages, This page or the branch and runs it', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const run = vi.spyOn(services.checks, 'run');
    await user.click(screen.getByTestId('problems-run-main'));
    expect(run).toHaveBeenLastCalledWith({ kind: 'all' });
    const menuHalf = screen.getByTestId('problems-run-menu');
    expect(menuHalf.getAttribute('aria-label')).toBe('All pages. Choose pages to check: all pages, this page, pages changed on this branch');
    await user.click(menuHalf);
    const items = within(await screen.findByRole('menu')).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['All pages20', 'This pageDeploy to production', 'Pages changed on this branch']);
    await user.click(items[1]!);
    expect(run).toHaveBeenLastCalledWith({ kind: 'page', path: DEPLOY });
    await waitFor(() => expect(screen.getByTestId('problems-run-menu').textContent).toBe('This page'));
    await user.click(screen.getByTestId('problems-run-main'));
    expect(run).toHaveBeenLastCalledWith({ kind: 'page', path: DEPLOY });
    await user.click(screen.getByTestId('problems-run-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Pages changed on this branch' }));
    expect(run).toHaveBeenLastCalledWith({ kind: 'branch' });
    await waitFor(() => expect(screen.getByTestId('problems-run-menu').textContent).toBe('Changed pages'));
  });

  it('while a run goes on the header shows its progress and Cancel', async () => {
    const user = userEvent.setup();
    const { services } = await setup({ latencyMs: 60 });
    await user.click(screen.getByTestId('problems-run-main'));
    await waitFor(() => expect(screen.getByTestId('problems-progress').textContent).toMatch(/^Checking \d+ \/ 20 pages…Cancel$/));
    expect(panel().querySelector('.ge-problems__head')!.className).toContain('is-running');
    // The previous problems stay listed meanwhile.
    expect(problemRows()).toHaveLength(12);
    await user.click(within(screen.getByTestId('problems-progress')).getByRole('button', { name: 'Cancel' }));
    expect(services.checks.state.get().status).toBe('done');
    expect(summary()).toBe('Checked 20 pages · 2 min ago');
  });

  it('after edits the header says the results may be out of date, with Run again', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    act(() => services.mock.simulateExternalChange(DEPLOY, services.mock.pageText(DEPLOY)!.replace('pipline', 'pipeline')));
    expect(screen.getByTestId('problems-stale').textContent).toBe('Results may be out of dateRun again');
    expect(screen.getByTestId('problems-panel').querySelector('.ge-problems__head')!.className).toContain('is-stale');
    // The fixed misspelling is outdated now: dimmed, "(outdated)", said so to screen readers.
    const outdated = problemRows().find((r) => r.textContent!.includes('pipline'))!;
    expect(outdated.className).toContain('is-outdated');
    expect(outdated.textContent).toContain('(outdated)');
    expect(outdated.getAttribute('aria-label')).toMatch(/Outdated: the text changed since the check$/);
    const rerun = vi.spyOn(services.checks, 'rerun');
    await user.click(within(screen.getByTestId('problems-stale')).getByRole('button', { name: 'Run again' }));
    expect(rerun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(services.checks.state.get().status).toBe('done'));
    expect(screen.queryByTestId('problems-stale')).toBeNull();
    expect(problemRows()).toHaveLength(11);
  });

  it('keyboard: ↑/↓, Home/End, ←/→ collapse and expand pages, Enter reveals a problem on its page', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const all = rows();
    act(() => all[0]!.focus());
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows()[1]);
    expect(rows()[1]!.tabIndex).toBe(0);
    expect(rows()[0]!.tabIndex).toBe(-1);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(rows()[16]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(rows()[0]);
    await user.keyboard('{ArrowLeft}');
    expect(rows()[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(10);
    await user.keyboard('{ArrowRight}');
    expect(rows()[0]!.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(rows()[1]);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(rows()[0]);
    await user.keyboard(' ');
    expect(rows()[0]!.getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{Enter}');
    expect(rows()[0]!.getAttribute('aria-expanded')).toBe('true');
    // Down to the rollback page's conflict markers and open it.
    for (let i = 0; i < 12; i++) await user.keyboard('{ArrowDown}');
    const target = services.checks.state.get().problems.find((p) => p.rule === 'safety/conflict-marker')!;
    expect(document.activeElement!.getAttribute('data-problem-id')).toBe(target.id);
    await user.keyboard('{Enter}');
    expect(useRevealStore.getState().request).toMatchObject({
      problemId: target.id,
      page: target.page,
      from: target.from,
      to: target.to,
      openCard: true,
      outdated: false,
    });
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/rollback.md' }));
    const selected = within(panel()).getAllByRole('treeitem', { selected: true });
    expect(selected.map((r) => r.getAttribute('data-problem-id'))).toEqual([target.id]);
    expect(selected[0]!.className).toContain('is-selected');
  });

  it('a click on a problem reveals it (every click, with a new nonce); a click on a page row collapses it', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const misspelled = services.checks.state.get().problems.find((p) => p.rule === 'spelling/misspelled')!;
    const row = () => problemRows().find((r) => r.getAttribute('data-problem-id') === misspelled.id)!;
    await user.click(row());
    const first = useRevealStore.getState().request!;
    expect(first).toMatchObject({ problemId: misspelled.id, page: DEPLOY, from: misspelled.from, to: misspelled.to });
    // Already on the page: no navigation.
    expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: DEPLOY, mode: 'read' });
    expect(document.activeElement).toBe(row());
    await user.click(row());
    expect(useRevealStore.getState().request!.nonce).toBeGreaterThan(first.nonce);
    await user.click(pageRows()[0]!);
    expect(pageRows()[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(problemRows()).toHaveLength(5);
  });

  it('the selection follows a problem made active elsewhere (F8, a reveal): its row is selected, the tab stop, in view', async () => {
    // A viewport of three rows: most rows are off screen.
    listHeight = 3 * 28;
    const { services } = await setup();
    const scroller = screen.getByTestId('problems-list');
    const scrolled = vi.spyOn(scroller, 'scrollTo');
    const problems = services.checks.state.get().problems;
    const last = problems.at(-1)!;
    expect(last.page).not.toBe(DEPLOY);
    act(() => useProblemsPanelStore.getState().setGroupExpanded(last.page, false));
    // F8 in Read and a reveal from the tree or a card all go through revealProblem.
    act(() => revealProblem(last, { openCard: false }));
    expect(useProblemsPanelStore.getState()).toMatchObject({ selectedId: last.id, focusKey: `problem:${last.id}` });
    // Its page group opens, the row is selected and has the tab stop, and the list scrolled down to it.
    await waitFor(() =>
      expect(
        within(panel())
          .getAllByRole('treeitem', { selected: true })
          .map((r) => r.getAttribute('data-problem-id')),
      ).toEqual([last.id]),
    );
    const row = problemRows().find((r) => r.getAttribute('data-problem-id') === last.id)!;
    expect(row.tabIndex).toBe(0);
    expect(row.className).toContain('is-selected');
    expect(scrolled).toHaveBeenCalled();
    expect(scrolled.mock.calls.at(-1)![0]).toMatchObject({ top: expect.any(Number) });
    expect((scrolled.mock.calls.at(-1)![0] as ScrollToOptions).top).toBeGreaterThan(0);
    // Back to the first problem: scrolled up again.
    const first = problems[0]!;
    act(() => useProblemsPanelStore.getState().follow(first));
    await waitFor(() =>
      expect(
        within(panel())
          .getAllByRole('treeitem', { selected: true })
          .map((r) => r.getAttribute('data-problem-id')),
      ).toEqual([first.id]),
    );
    await waitFor(() => expect((scrolled.mock.calls.at(-1)![0] as ScrollToOptions).top).toBe(0));
    expect(document.activeElement).not.toBe(row);
  });

  it('a selected problem is scrolled into view when the panel mounts again (another screen) or opens', async () => {
    listHeight = 3 * 28;
    const { services, unmount } = await setup();
    const last = services.checks.state.get().problems.at(-1)!;
    // F8 in Read on another page: the screen changes, so the panel mounts again.
    act(() => revealProblem(last, { openCard: false }));
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollTo');
    const scrolledDown = () => scrolled.mock.calls.some(([o]) => ((o as ScrollToOptions).top ?? 0) > 0);
    try {
      unmount();
      await setup({ services });
      await waitFor(() => expect(scrolledDown()).toBe(true));
      expect(
        within(panel())
          .getAllByRole('treeitem', { selected: true })
          .map((r) => r.getAttribute('data-problem-id')),
      ).toEqual([last.id]);
      // Closed while the selection moves (the slot keeps the state bound to the repository): opening shows it.
      await act(() => services.settings.update({ problemsPanel: { open: false, height: 280 } }));
      expect(screen.queryByTestId('problems-panel')).toBeNull();
      const first = services.checks.state.get().problems[0]!;
      act(() => revealProblem(last, { openCard: false }));
      act(() => revealProblem(first, { openCard: false }));
      act(() => revealProblem(last, { openCard: false }));
      scrolled.mockClear();
      await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
      await waitFor(() => expect(scrolledDown()).toBe(true));
      expect(
        within(panel())
          .getAllByRole('treeitem', { selected: true })
          .map((r) => r.getAttribute('data-problem-id')),
      ).toEqual([last.id]);
    } finally {
      scrolled.mockRestore();
    }
  });

  it('the selection stays with the repository: another one starts without it', async () => {
    const { services } = await setup();
    const last = services.checks.state.get().problems.at(-1)!;
    act(() => revealProblem(last, { openCard: false }));
    const nonce = useProblemsPanelStore.getState().followNonce;
    await act(() => services.repositories.close());
    expect(useProblemsPanelStore.getState()).toMatchObject({ repoId: null, selectedId: null, focusKey: null, followNonce: nonce });
  });

  it('another repository drops a "go to problem" request its page has not handled yet', async () => {
    const { services } = await setup();
    const last = services.checks.state.get().problems.at(-1)!;
    // Asked for while the page is on screen (no navigation), not handled yet.
    location.hash = `#/page?path=${encodeURIComponent(last.page)}`;
    act(() => revealProblem(last));
    expect(useRevealStore.getState().request?.problemId).toBe(last.id);
    await act(() => services.repositories.close());
    expect(useRevealStore.getState().request).toBeNull();
  });

  it('keys act on the row that has the focus: a row focused by assistive technology opens with Enter and becomes the tab stop', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const target = services.checks.state.get().problems.find((p) => p.rule === 'safety/conflict-marker')!;
    const row = () => problemRows().find((r) => r.getAttribute('data-problem-id') === target.id)!;
    expect(rows()[0]!.tabIndex).toBe(0);
    expect(row().tabIndex).toBe(-1);
    act(() => row().focus());
    expect(row().tabIndex).toBe(0);
    expect(rows()[0]!.tabIndex).toBe(-1);
    // Regression: Enter acted on the old tab stop (collapsed the first page) instead of the focused row.
    await user.keyboard('{Enter}');
    expect(useRevealStore.getState().request?.problemId).toBe(target.id);
    expect(pageRows()[0]!.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: target.page }));
  });

  it('Enter on a problem from another screen (Git graph): the panel of the page screen takes the focus, on that problem', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
    location.hash = '#/graph';
    // Every repository screen renders its own shell: the panel mounts again when the screen changes.
    function PerScreen() {
      const { route } = useLocation();
      return <ProblemsPanelSlot key={route.screen} />;
    }
    render(
      <ServicesProvider services={services}>
        <PerScreen />
      </ServicesProvider>,
    );
    const target = services.checks.state.get().problems.find((p) => p.rule === 'spelling/misspelled')!;
    act(() => rows()[0]!.focus());
    while (document.activeElement?.getAttribute('data-problem-id') !== target.id) await user.keyboard('{ArrowDown}');
    const before = panel();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: target.page }));
    await waitFor(() => expect(panel()).not.toBe(before));
    // Regression: the focus fell to the document when the graph's panel went away.
    await waitFor(() => expect(document.activeElement?.getAttribute('data-problem-id')).toBe(target.id));
    expect((document.activeElement as HTMLElement).tabIndex).toBe(0);
    expect(useProblemsPanelStore.getState().focusRequest).toBeNull();
  });

  it('the focus moves on to the next row when the focused problem goes away', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const repeated = services.checks.state.get().problems.find((p) => p.rule === 'spelling/repeated-word')!;
    const row = problemRows().find((r) => r.getAttribute('data-problem-id') === repeated.id)!;
    await user.click(row);
    const index = rows().indexOf(row);
    await act(() => services.checks.applyFix(repeated.id, 0));
    await waitFor(() => expect(document.activeElement).toBe(rows()[index]));
    expect(document.activeElement!.getAttribute('data-problem-id')).not.toBe(repeated.id);
  });

  it('the divider resizes the panel with ↑/↓ and Home/End (160 px to 70 % of the window), saved in the settings', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    const separator = screen.getByRole('separator', { name: 'Problems panel height' });
    expect(separator.getAttribute('aria-orientation')).toBe('horizontal');
    expect(separator.getAttribute('aria-valuenow')).toBe('280');
    expect(separator.getAttribute('aria-valuemin')).toBe('160');
    const max = Math.floor(window.innerHeight * 0.7);
    expect(separator.getAttribute('aria-valuemax')).toBe(String(max));
    expect(panel().style.height).toBe('280px');
    act(() => separator.focus());
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(services.settings.value.get().problemsPanel).toEqual({ open: true, height: 296 }));
    expect(separator.getAttribute('aria-valuenow')).toBe('296');
    expect(panel().style.height).toBe('296px');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    await waitFor(() => expect(services.settings.value.get().problemsPanel.height).toBe(264));
    await user.keyboard('{Home}');
    await waitFor(() => expect(services.settings.value.get().problemsPanel.height).toBe(160));
    await user.keyboard('{ArrowDown}');
    expect(services.settings.value.get().problemsPanel.height).toBe(160);
    await user.keyboard('{End}');
    await waitFor(() => expect(services.settings.value.get().problemsPanel.height).toBe(max));
    fireEvent.doubleClick(separator);
    await waitFor(() => expect(services.settings.value.get().problemsPanel.height).toBe(280));
    // A height saved in a taller window fits this one.
    await act(() => services.settings.update({ problemsPanel: { open: true, height: 5000 } }));
    expect(panel().style.height).toBe(`${max}px`);
  });

  it('dragging the divider changes the height and saves it when the drag ends', async () => {
    const { services } = await setup();
    const separator = screen.getByRole('separator', { name: 'Problems panel height' });
    const section = panel();
    section.getBoundingClientRect = () => ({ height: 280, width: 1160, top: 0, left: 0, right: 1160, bottom: 280, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerDown(separator, { button: 0, clientY: 700, pointerId: 1 });
    expect(separator.className).toContain('is-dragging');
    fireEvent.pointerMove(separator, { clientY: 600, pointerId: 1 });
    expect(section.style.height).toBe('380px');
    expect(services.settings.value.get().problemsPanel.height).toBe(280);
    fireEvent.pointerMove(separator, { clientY: 900, pointerId: 1 });
    expect(section.style.height).toBe('160px');
    fireEvent.pointerUp(separator, { clientY: 900, pointerId: 1 });
    await waitFor(() => expect(services.settings.value.get().problemsPanel.height).toBe(160));
    expect(separator.className).not.toContain('is-dragging');
  });

  it('Close closes the panel (settings) and gives the focus to the status bar entry; the count opens it with the focus in the list', async () => {
    const user = userEvent.setup();
    const { services } = await setup({ statusBar: true });
    await user.click(screen.getByRole('button', { name: 'Close problems panel' }));
    await waitFor(() => expect(screen.queryByTestId('problems-panel')).toBeNull());
    expect(services.settings.value.get().problemsPanel).toEqual({ open: false, height: 280 });
    const count = screen.getByRole('button', { name: '12 problems. Show the problems panel' });
    expect(document.activeElement).toBe(count);
    await user.click(count);
    await waitFor(() => expect(screen.getByTestId('problems-panel')).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(rows()[0]));
    expect(useProblemsPanelStore.getState().focusRequest).toBeNull();
  });

  it('empty states: no run yet, nothing found, nothing on this page, filtered to nothing', async () => {
    const user = userEvent.setup();
    // No run yet.
    const fresh = await setup({ seedProblems: false });
    expect(summary()).toBe('Not checked yet · run checks to find problems');
    expect(screen.getByTestId('problems-empty').textContent).toBe('No checks yet. Run checks to find broken links, misspellings and other problems.Run checks');
    expect(screen.getByRole('button', { name: 'Clear all' }).hasAttribute('disabled')).toBe(true);
    const run = vi.spyOn(fresh.services.checks, 'run');
    await user.click(within(screen.getByTestId('problems-empty')).getByRole('button', { name: 'Run checks' }));
    expect(run).toHaveBeenCalledWith({ kind: 'all' });
    cleanup();

    // Nothing found.
    const base = createMockServices({ startWithRepository: true, seedProblems: true });
    const state = base.checks.state.get();
    await setup({ services: withState(base, { ...state, problems: [], lastRun: { ...state.lastRun!, pageCount: 1 } }).services });
    expect(screen.getByTestId('problems-empty').textContent).toBe('No problems found. Checked 1 page.');
    cleanup();

    // Nothing on this page.
    location.hash = pageHash('docs/guides/testing.md');
    await setup();
    await user.click(screen.getByRole('button', { name: 'This page' }));
    expect(screen.getByTestId('problems-empty').textContent).toBe('No problems on this page.Show all pages');
    await user.click(screen.getByRole('button', { name: 'Show all pages' }));
    expect(problemRows()).toHaveLength(12);

    // Filtered to nothing.
    await user.click(toggle(/^Info/));
    await user.click(categoryButton());
    await user.click(await screen.findByRole('option', { name: 'Links' }));
    expect(screen.getByTestId('problems-empty').textContent).toBe('No problems match the filters.Show all problems');
    await user.click(screen.getByRole('button', { name: 'Show all problems' }));
    expect(problemRows()).toHaveLength(12);
    expect(useProblemsPanelStore.getState()).toMatchObject({ category: 'all', severities: { error: false, warning: false, info: false } });
  });

  it('comes back open, at its height, on the next screen (settings problemsPanel); closed stays closed', async () => {
    const user = userEvent.setup();
    const { services, unmount } = await setup();
    act(() => screen.getByRole('separator', { name: 'Problems panel height' }).focus());
    await user.keyboard('{ArrowUp}{ArrowUp}');
    await waitFor(() => expect(services.settings.value.get().problemsPanel).toEqual({ open: true, height: 312 }));
    // Every repository screen renders its own shell: the panel mounts again from the settings.
    unmount();
    const again = render(
      <ServicesProvider services={services}>
        <ProblemsPanelSlot />
      </ServicesProvider>,
    );
    expect(panel().style.height).toBe('312px');
    expect(screen.getByRole('separator', { name: 'Problems panel height' }).getAttribute('aria-valuenow')).toBe('312');
    await user.click(screen.getByRole('button', { name: 'Close problems panel' }));
    await waitFor(() => expect(screen.queryByTestId('problems-panel')).toBeNull());
    again.unmount();
    render(
      <ServicesProvider services={services}>
        <ProblemsPanelSlot />
      </ServicesProvider>,
    );
    expect(screen.queryByTestId('problems-panel')).toBeNull();
    expect(services.settings.value.get().problemsPanel).toEqual({ open: false, height: 312 });
  });

  it('is not there while the setting is off or no repository is open', async () => {
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    render(
      <ServicesProvider services={services}>
        <ProblemsPanelSlot />
      </ServicesProvider>,
    );
    expect(screen.queryByTestId('problems-panel')).toBeNull();
    await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
    expect(screen.getByTestId('problems-panel')).toBeTruthy();
    await act(() => services.repositories.close());
    expect(screen.queryByTestId('problems-panel')).toBeNull();
  });

  it('starts over in another repository (filters, collapsed pages, selection)', () => {
    const s = useProblemsPanelStore.getState();
    s.forRepository('a');
    s.toggleSeverity('error');
    s.setCategory('links');
    s.setGroupExpanded('docs/x.md');
    s.select('p1');
    s.setRunScope('branch');
    s.forRepository('a');
    expect(useProblemsPanelStore.getState()).toMatchObject({ category: 'links', selectedId: 'p1' });
    s.forRepository('b');
    expect(useProblemsPanelStore.getState()).toMatchObject({
      repoId: 'b',
      category: 'all',
      selectedId: null,
      severities: { error: false, warning: false, info: false },
      runScope: 'branch',
    });
    expect(useProblemsPanelStore.getState().collapsed.size).toBe(0);
  });
});
