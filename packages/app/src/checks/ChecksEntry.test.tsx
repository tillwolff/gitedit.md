import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import type { AppServices, ChecksState } from '../services/types';
import { ChecksEntry, ChecksEntryView, checksEntryMode, type ChecksEntryViewProps } from './ChecksEntry';
import { resetProblemsPanelStore, useProblemsPanelStore } from './panel/store';

const DEPLOY = 'docs/guides/deploy.md';

function renderEntry(services: AppServices) {
  return render(
    <ServicesProvider services={services}>
      <footer className="ge-sbar" aria-label="Status">
        <ChecksEntry />
      </footer>
    </ServicesProvider>,
  );
}

/** The services with `checks.state` replaced by a store the test drives (states the mock reaches only briefly). */
function withState(services: MockAppServices, state: ChecksState): { services: AppServices; store: ValueStore<ChecksState> } {
  const store = new ValueStore(state);
  return { services: { ...services, checks: { ...services.checks, state: store } }, store };
}

const entry = () => screen.getByTestId('checks-entry');
const announcement = () => screen.getByTestId('checks-announcement').textContent;

describe('ChecksEntry (FR-CHECK-01, FR-CHECK-04; StatusBar and ProblemsFooter boards)', () => {
  beforeEach(() => {
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    resetProblemsPanelStore();
  });
  afterEach(() => cleanup());

  it('before the first run: "Run checks" opens a menu with This page (its title) and All pages (their number)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true });
    renderEntry(services);
    expect(entry().dataset['mode']).toBe('none');
    const trigger = screen.getByRole('button', { name: 'Run checks' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('true');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.querySelector('[data-icon="list-checks"]')).toBeTruthy();
    expect(trigger.querySelector('[data-icon="chevron-up"]')).toBeTruthy();
    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: 'Run checks' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(menu.className).toContain('ge-menu-list--context');
    const items = screen.getAllByRole('menuitem');
    const pages = services.workspace.tree.get()!.pageCount;
    expect(items.map((i) => i.textContent)).toEqual(['This pageDeploy to production', `All pages${pages}`]);
    expect(items[0]!.querySelector('[data-icon="page"]')).toBeTruthy();
    expect(items[1]!.querySelector('[data-icon="files"]')).toBeTruthy();
  });

  it('"This page" checks the page on screen: progress, then the result, announced', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedProblems: true, latencyMs: 60 });
    services.checks.clear();
    const run = vi.spyOn(services.checks, 'run');
    renderEntry(services);
    await user.click(screen.getByRole('button', { name: 'Run checks' }));
    await user.click(await screen.findByRole('menuitem', { name: /^This page/ }));
    expect(run).toHaveBeenCalledWith({ kind: 'page', path: DEPLOY });
    // The run starts at once: "Checking 0 / 1 page…" with Cancel.
    expect(screen.getByTestId('checks-progress').textContent).toBe('Checking 0 / 1 page…Cancel');
    expect(announcement()).toBe('Checking 1 page…');
    await waitFor(() => expect(entry().dataset['mode']).toBe('count'));
    const toggle = screen.getByRole('button', { name: '7 problems. Show the problems panel' });
    expect(toggle.textContent).toBe('7 problems');
    expect(toggle.className).toContain('ge-sbar__problems');
    expect(toggle.querySelector('[data-icon="x-circle"]')).toBeTruthy();
    expect(announcement()).toBe('Checks finished: 7 problems in 1 page.');
  });

  it('"All pages" checks every page; Cancel stops the run and the entry goes back', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, latencyMs: 60 });
    renderEntry(services);
    await user.click(screen.getByRole('button', { name: 'Run checks' }));
    await user.click(await screen.findByRole('menuitem', { name: /^All pages/ }));
    expect(entry().dataset['mode']).toBe('running');
    const total = services.checks.state.get().progress!.total;
    expect(screen.getByTestId('checks-progress').textContent).toBe(`Checking 0 / ${total} pages…Cancel`);
    expect(screen.getByRole('progressbar', { name: 'Checking pages' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(entry().dataset['mode']).toBe('none'));
    expect(services.checks.state.get().status).toBe('none');
    expect(announcement()).toBe('Checks stopped.');
    expect(screen.getByRole('button', { name: 'Run checks' })).toBeTruthy();
  });

  it('a cancelled run after an earlier one says it stopped, also when the status bar remounted meanwhile (another screen)', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedProblems: true, latencyMs: 60 });
    const first = renderEntry(services);
    // Seeded: a finished run with 12 problems. Another run starts (the panel's Run checks).
    act(() => void services.checks.run({ kind: 'all' }).result.catch(() => undefined));
    expect(entry().dataset['mode']).toBe('running');
    expect(announcement()).toBe('Checking 20 pages…');
    // Another screen: a new status bar while the run goes on.
    first.unmount();
    renderEntry(services);
    expect(announcement()).toBe('Checking 20 pages…');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(entry().dataset['mode']).toBe('count'));
    // Back to the earlier run's 12 problems, which is not a finished run.
    expect(services.checks.state.get().status).toBe('done');
    expect(announcement()).toBe('Checks stopped.');
    act(() => void services.checks.rerun().result.catch(() => undefined));
    await waitFor(() => expect(announcement()).toBe('Checks finished: 12 problems in 5 pages.'));
  });

  it('the count shows or hides the Problems panel (settings), pressed while open, and hands the focus to the panel', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    renderEntry(services);
    const toggle = screen.getByRole('button', { name: '12 problems. Show the problems panel' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.className).not.toContain('is-pressed');
    await user.click(toggle);
    await waitFor(() => expect(services.settings.value.get().problemsPanel).toEqual({ open: true, height: 280 }));
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.className).toContain('is-pressed');
    expect(useProblemsPanelStore.getState().focusRequest).not.toBeNull();
    useProblemsPanelStore.getState().consumeFocus();
    await user.click(toggle);
    await waitFor(() => expect(services.settings.value.get().problemsPanel.open).toBe(false));
    // Closing does not ask for the focus.
    expect(useProblemsPanelStore.getState().focusRequest).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('after edits: "· may be out of date" and Run again, which checks the last scope again', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ startWithRepository: true, seedProblems: true });
    renderEntry(services);
    act(() => services.mock.simulateExternalChange(DEPLOY, `${services.mock.pageText(DEPLOY)}\nOne more line.\n`));
    expect(services.checks.state.get().stale).toBe(true);
    expect(entry().textContent).toBe('12 problems· may be out of dateRun again');
    expect(screen.getByRole('button', { name: '12 problems, results may be out of date. Show the problems panel' })).toBeTruthy();
    const rerun = vi.spyOn(services.checks, 'rerun');
    await user.click(screen.getByRole('button', { name: 'Run again' }));
    expect(rerun).toHaveBeenCalledTimes(1);
    expect(entry().dataset['mode']).toBe('running');
    await waitFor(() => expect(entry().dataset['mode']).toBe('count'));
    expect(services.checks.state.get().stale).toBe(false);
  });

  it('nothing found: "No problems" (also toggles the panel); cleared lists offer Run checks again', async () => {
    const user = userEvent.setup();
    const base = createMockServices({ startWithRepository: true, seedProblems: true });
    const done = base.checks.state.get();
    const { services, store } = withState(base, { ...done, problems: [] });
    renderEntry(services);
    const clean = screen.getByRole('button', { name: 'No problems' });
    expect(clean.className).toContain('ge-sbar__clean');
    expect(clean.querySelector('[data-icon="check-circle"]')).toBeTruthy();
    await user.click(clean);
    await waitFor(() => expect(base.settings.value.get().problemsPanel.open).toBe(true));
    act(() => store.set({ ...done, problems: [], stale: true }));
    expect(entry().textContent).toBe('No problems· may be out of dateRun again');
    act(() => store.set({ ...done, status: 'cleared', problems: [] }));
    expect(entry().dataset['mode']).toBe('none');
    expect(screen.getByRole('button', { name: 'Run checks' })).toBeTruthy();
  });

  it('"This page" is disabled when no page is on screen', async () => {
    const user = userEvent.setup();
    location.hash = '#/changes';
    renderEntry(createMockServices({ startWithRepository: true }));
    await user.click(screen.getByRole('button', { name: 'Run checks' }));
    await screen.findByRole('menu');
    expect(screen.getByRole('menuitem', { name: 'This page' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitem', { name: /^All pages/ }).getAttribute('aria-disabled')).toBeNull();
  });

  it('maps the service state to the board states', () => {
    const state = createMockServices({ startWithRepository: true, seedProblems: true }).checks.state.get();
    expect(checksEntryMode(state)).toBe('count');
    expect(checksEntryMode({ ...state, problems: [] })).toBe('clean');
    expect(checksEntryMode({ ...state, status: 'running' })).toBe('running');
    expect(checksEntryMode({ ...state, status: 'cleared' })).toBe('none');
    expect(checksEntryMode({ ...state, status: 'none' })).toBe('none');
  });

  it('draws every ProblemsFooter state without services (gallery)', () => {
    const props: ChecksEntryViewProps = {
      mode: 'running',
      count: 9,
      severity: 'error',
      stale: false,
      progress: { done: 120, total: 486 },
      panelOpen: false,
      page: { path: DEPLOY, title: 'Deploy to production' },
      pageCount: 486,
      rerunHint: 'Press to check all pages again',
      announcement: '',
      onRun: () => {},
      onCancel: () => {},
      onRerun: () => {},
      onTogglePanel: () => {},
    };
    const { rerender } = render(<ChecksEntryView {...props} />);
    expect(entry().textContent).toBe('Checking 120 / 486 pages…Cancel');
    rerender(<ChecksEntryView {...props} mode="count" panelOpen />);
    expect(screen.getByRole('button', { name: '9 problems. Show the problems panel' }).getAttribute('aria-expanded')).toBe('true');
    rerender(<ChecksEntryView {...props} mode="count" count={1} stale />);
    expect(entry().textContent).toBe('1 problem· may be out of dateRun again');
    rerender(<ChecksEntryView {...props} mode="clean" />);
    expect(entry().textContent).toBe('No problems');
    rerender(<ChecksEntryView {...props} mode="none" />);
    expect(entry().textContent).toBe('Run checks');
  });

  it('the count takes the icon and colour of the highest severity found: error, else warning, else info', () => {
    const props: ChecksEntryViewProps = {
      mode: 'count',
      count: 3,
      severity: 'error',
      stale: false,
      progress: null,
      panelOpen: false,
      page: null,
      pageCount: 486,
      rerunHint: 'Press to check all pages again',
      announcement: '',
      onRun: () => {},
      onCancel: () => {},
      onRerun: () => {},
      onTogglePanel: () => {},
    };
    const cases = [
      ['error', 'x-circle'],
      ['warning', 'alert-triangle'],
      ['info', 'info'],
    ] as const;
    const { rerender } = render(<ChecksEntryView {...props} />);
    for (const [severity, icon] of cases) {
      rerender(<ChecksEntryView {...props} severity={severity} />);
      const toggle = screen.getByTestId('checks-toggle');
      expect(toggle.className).toContain(`ge-sbar__problems--${severity}`);
      expect(toggle.querySelector(`[data-icon="${icon}"]`)).toBeTruthy();
    }
  });
});
