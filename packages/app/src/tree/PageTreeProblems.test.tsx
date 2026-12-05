import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import type { ChecksState, ProblemView } from '../services/types';
import { useUiStore } from '../store';
import { PageTreePanel } from '../shell/PageTreePanel';
import { countProblems, problemCountsOf, problemsLabel } from './problems';

/**
 * Page-tree problem badges (FR-CHECK-20; PageTree board `problems`): a red pill with the number of problems on pages
 * with errors, an amber dot for warnings only, a grey dot for info only; collapsed folders add up what is inside them;
 * the row's `aria-description` says "N problems".
 */

const tree = () => screen.getByRole('tree', { name: 'Pages' });
const row = (name: string) => within(tree()).getByRole('treeitem', { name });
const pill = (name: string) => row(name).querySelector('.ge-tree-row__problems');
const dot = (name: string) => row(name).querySelector('.ge-tree-row__problem-dot');

// happy-dom has no layout: give the tree's scroll viewport a size so the virtualizer renders rows.
const sized = (el: HTMLElement, value: number) => (el.classList?.contains('ge-page-tree__scroll') ? value : 0);
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 2000);
  },
});
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get: function (this: HTMLElement) {
    return sized(this, 263);
  },
});

async function mount(): Promise<MockAppServices> {
  const services = createMockServices({ startWithRepository: true, seedProblems: true, latencyMs: 0 });
  await waitFor(() => expect(services.checks.state.get().status).toBe('done'));
  render(
    <ServicesProvider services={services}>
      <PageTreePanel />
    </ServicesProvider>,
  );
  await waitFor(() => expect(row('Deploy to production')).toBeTruthy());
  return services;
}

describe('Page tree problem badges (FR-CHECK-20)', { timeout: 20_000 }, () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
    useUiStore.setState({ treeFilter: '', treeMenu: null });
  });
  afterEach(() => cleanup());

  it('a red pill counts every problem of a page with errors; dots for warnings and info only', async () => {
    await mount();
    // Deploy to production: 1 error and 6 warnings.
    await waitFor(() => expect(pill('Deploy to production')?.textContent).toBe('7'));
    expect(pill('Deploy to production')!.getAttribute('title')).toBe('7 problems, 1 error');
    expect(pill('Deploy to production')!.getAttribute('aria-hidden')).toBe('true');
    expect(row('Deploy to production').getAttribute('aria-description')).toContain('7 problems');
    // Roll back a release: conflict markers (error) and a broken anchor (warning).
    expect(pill('Roll back a release')?.textContent).toBe('2');
    expect(pill('Roll back a release')!.getAttribute('title')).toBe('2 problems, 1 error');
    expect(pill('API keys')?.textContent).toBe('1');
    expect(row('API keys').getAttribute('aria-description')).toContain('1 problem');
    // CLI reference: one warning, an amber dot.
    expect(pill('CLI reference')).toBeNull();
    expect(dot('CLI reference')!.className).toContain('is-warning');
    expect(dot('CLI reference')!.getAttribute('title')).toBe('1 problem, 1 warning');
    // Einrichtung: the German dictionary is missing (info), a grey dot.
    expect(dot('Einrichtung')!.className).toContain('is-info');
    expect(dot('Einrichtung')!.getAttribute('title')).toBe('1 problem');
    // Pages without problems, and expanded folders without a page of their own, show nothing.
    expect(row('Testing').querySelector('.ge-tree-row__problems, .ge-tree-row__problem-dot')).toBeNull();
    expect(row('guides').querySelector('.ge-tree-row__problems, .ge-tree-row__problem-dot')).toBeNull();
    expect(row('guides').getAttribute('aria-description') ?? '').not.toContain('problem');
  });

  it('a collapsed folder adds up everything inside it', async () => {
    const user = userEvent.setup();
    await mount();
    await waitFor(() => expect(pill('API keys')).not.toBeNull());
    await user.click(row('reference').querySelector('.ge-tree-row__chevron')!);
    await waitFor(() => expect(within(tree()).queryByRole('treeitem', { name: 'API keys' })).toBeNull());
    expect(pill('reference')?.textContent).toBe('2');
    expect(pill('reference')!.getAttribute('title')).toBe('In this folder: 2 problems, 1 error');
    expect(row('reference').getAttribute('aria-description')).toContain('2 problems');

    await user.click(row('guides').querySelector('.ge-tree-row__chevron')!);
    await waitFor(() => expect(within(tree()).queryByRole('treeitem', { name: 'Deploy to production' })).toBeNull());
    expect(pill('guides')?.textContent).toBe('10');
    expect(pill('guides')!.getAttribute('title')).toBe('In this folder: 10 problems, 2 errors');

    // Expanded again: the folder shows nothing, its pages their own.
    await user.click(row('reference').querySelector('.ge-tree-row__chevron')!);
    await waitFor(() => expect(pill('API keys')?.textContent).toBe('1'));
    expect(row('reference').querySelector('.ge-tree-row__problems, .ge-tree-row__problem-dot')).toBeNull();
  });

  it('follows the checks: fixes, outdated problems and Clear all', async () => {
    const services = await mount();
    await waitFor(() => expect(pill('Deploy to production')?.textContent).toBe('7'));
    const deploy = services.checks.forPage('docs/guides/deploy.md').get();
    const glossary = deploy.filter((p) => p.rule === 'terms/glossary').map((p) => p.id);
    await act(() => services.checks.autofix(glossary));
    await waitFor(() => expect(pill('Deploy to production')?.textContent).toBe('4'));
    // The only error fixed: a warning dot remains.
    const broken = deploy.find((p) => p.rule === 'link/broken-internal')!;
    await act(() => services.checks.ignore(broken.id, 'once'));
    await waitFor(() => expect(pill('Deploy to production')).toBeNull());
    expect(dot('Deploy to production')!.className).toContain('is-warning');
    act(() => services.checks.clear());
    await waitFor(() => expect(tree().querySelector('.ge-tree-row__problems, .ge-tree-row__problem-dot')).toBeNull());
  });
});

describe('problem counts', () => {
  const view = (o: Partial<ProblemView>): ProblemView =>
    ({
      id: 'x',
      rule: 'structure/heading-skip',
      category: 'structure',
      severity: 'warning',
      page: 'docs/a.md',
      from: 0,
      to: 1,
      line: 1,
      column: 1,
      quote: { prefix: '', exact: 'a', suffix: '' },
      message: 'm',
      fixes: [],
      actions: [],
      status: 'open',
      pageTitle: 'A',
      ...o,
    }) as ProblemView;
  const state = (problems: readonly ProblemView[]): ChecksState => ({
    status: 'done',
    progress: null,
    lastRun: null,
    problems,
    stale: false,
    rerunScope: { kind: 'all' },
    languagesMissing: [],
  });

  it('counts open problems per page by severity', () => {
    const counts = countProblems([
      view({ id: '1', severity: 'error' }),
      view({ id: '2', severity: 'warning' }),
      view({ id: '3', severity: 'info' }),
      view({ id: '4', severity: 'error', status: 'outdated' }),
      view({ id: '5', page: 'docs/b.md', severity: 'info' }),
    ]);
    expect(Object.fromEntries(counts)).toEqual({ 'docs/a.md': { count: 3, errors: 1, warnings: 1 }, 'docs/b.md': { count: 1, errors: 0, warnings: 0 } });
    expect(problemsLabel({ count: 3, errors: 1, warnings: 1 }, false)).toBe('3 problems, 1 error');
    expect(problemsLabel({ count: 2, errors: 0, warnings: 2 }, true)).toBe('In this folder: 2 problems, 2 warnings');
    expect(problemsLabel({ count: 1, errors: 0, warnings: 0 }, false)).toBe('1 problem');
  });

  it('changes only when a count changes (re-anchoring while typing does not re-render the tree)', () => {
    const store = new ValueStore<ChecksState>(state([view({ id: '1', from: 0, to: 1 })]));
    const counts$ = problemCountsOf(store);
    const first = counts$.get();
    const seen: unknown[] = [];
    const off = counts$.subscribe((v) => seen.push(v));
    store.set(state([view({ id: '1', from: 5, to: 6 })]));
    expect(counts$.get()).toBe(first);
    expect(seen).toEqual([]);
    store.set(state([view({ id: '1', from: 5, to: 6, severity: 'error' })]));
    expect(seen).toHaveLength(1);
    expect(counts$.get().get('docs/a.md')).toEqual({ count: 1, errors: 1, warnings: 0 });
    store.set(state([]));
    expect(counts$.get().size).toBe(0);
    off();
  });
});
