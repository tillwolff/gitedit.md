import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import { boardMatch } from '../services/mock/quickopen';
import type { AppServices, QuickOpenResult } from '../services/types';
import { parseLocation } from '../router';
import { QuickOpen } from './QuickOpen';

// ---------------------------------------------------------------------------------------------------------------------
// The QuickOpen board's script with the board's own fixtures (QuickOpen.md §4.2, §8), so the overlay is checked
// against the scripted result table (§4.3) independently of the mock repository's page order.
// ---------------------------------------------------------------------------------------------------------------------
const PAGES: readonly (readonly [title: string, path: string])[] = [
  ['Platform docs', 'README.md'],
  ['Getting started', 'getting-started.md'],
  ['Architecture', 'architecture/README.md'],
  ['Backend services', 'architecture/backend.md'],
  ['Data model', 'architecture/data-model.md'],
  ['Web client', 'architecture/web-client.md'],
  ['Deploy to production', 'guides/deploy.md'],
  ['Local development', 'guides/local-development.md'],
  ['Testing', 'guides/testing.md'],
  ['Runbooks', 'runbooks/README.md'],
  ['Incident response', 'runbooks/incident-response.md'],
  ['Database failover', 'runbooks/database-failover.md'],
  ['Record architecture decisions', 'adr/0001-record-architecture-decisions.md'],
  ['Use Postgres for events', 'adr/0002-use-postgres-for-events.md'],
  ['Glossary', 'glossary.md'],
];
const HEADINGS: readonly (readonly [text: string, page: string])[] = [
  ['Pipeline', 'Deploy to production'],
  ['Deploy steps', 'Deploy to production'],
  ['Environments', 'Deploy to production'],
  ['Roll back', 'Deploy to production'],
  ['Hotfixes', 'Incident response'],
  ['Roll back a deploy', 'Incident response'],
  ['Start the services', 'Local development'],
  ['Seed the database', 'Local development'],
  ['Failover checklist', 'Database failover'],
];
const RECENT = ['Deploy to production', 'Backend services', 'Local development', 'Incident response'];
const pathOf = (title: string) => `docs/${PAGES.find((p) => p[0] === title)![1]}`;
const slug = (s: string) => s.toLowerCase().replace(/\s+/g, '-');

function boardSearch(raw: string): QuickOpenResult {
  const headingsOnly = raw.charAt(0) === '#';
  const q = (headingsOnly ? raw.slice(1) : raw).trim().toLowerCase();
  const createTarget = { folder: 'docs/guides', label: 'guides/' };
  if (!q && !headingsOnly) {
    const pages = RECENT.map((t) => ({ title: t, path: pathOf(t), highlight: [] }));
    return { query: raw, mode: 'recent', pages, headings: [], total: pages.length, createTarget, indexing: false };
  }
  const pages = headingsOnly
    ? []
    : PAGES.map(([title, path]) => {
        const t = boardMatch(title, q);
        if (t) return { title, path: `docs/${path}`, highlight: t.idx, score: t.score };
        const m = boardMatch(path, q);
        return m ? { title, path: `docs/${path}`, highlight: [] as number[], score: m.score } : null;
      })
        .filter((x) => x !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map(({ title, path, highlight }) => ({ title, path, highlight }));
  const headings = HEADINGS.map(([text, page]) => {
    const m = boardMatch(text, q);
    return m ? { text, anchor: slug(text), level: 2, pageTitle: page, pagePath: pathOf(page), highlight: m.idx, score: m.score } : null;
  })
    .filter((x) => x !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(({ score: _score, ...h }) => h);
  return { query: raw, mode: headingsOnly ? 'headings' : 'search', pages, headings, total: pages.length + headings.length, createTarget, indexing: false };
}

function withBoardSearch(mock: MockAppServices): AppServices {
  return { ...mock, search: { ...mock.search, quickOpen: async (q) => boardSearch(q) } };
}

function renderQuickOpen(services: AppServices, props: Partial<Parameters<typeof QuickOpen>[0]> = {}) {
  const onClose = vi.fn();
  render(
    <ServicesProvider services={services}>
      <button type="button">Before</button>
      <QuickOpen currentPage="docs/guides/deploy.md" currentMode="read" onClose={onClose} {...props} />
    </ServicesProvider>,
  );
  return { onClose, input: screen.getByRole('combobox', { name: 'Search pages and headings' }) };
}

/** Rows as `[group, title with [highlight], sub line]`. */
function rows() {
  const listbox = screen.getByRole('listbox', { name: 'Results' });
  return within(listbox)
    .queryAllByRole('option')
    .map((o) => {
      const group = o.closest('[role="group"]')?.querySelector('[role="presentation"]')?.textContent ?? '';
      const label = o.querySelector('.ge-option__label');
      const title = label
        ? Array.from(label.querySelectorAll('.ge-highlight > *'))
            .map((n) => (n.tagName === 'MARK' ? `[${n.textContent}]` : n.textContent))
            .join('')
        : (o.textContent ?? '');
      return [group, title, o.querySelector('.ge-option__description')?.textContent ?? ''];
    });
}

async function search(input: HTMLElement, query: string, count: string) {
  fireEvent.change(input, { target: { value: query } });
  await waitFor(() => expect(screen.getByText(count, { selector: '.ge-key-hint-bar span[aria-live]' })).toBeTruthy());
}

beforeEach(() => {
  history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=quick-open');
});
afterEach(() => cleanup());

describe('QuickOpen: the scripted search table (QuickOpen.md §4.3)', () => {
  it('shows recent pages for the empty query', async () => {
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await screen.findByText('4 results');
    expect(rows()).toEqual([
      ['Recent pages', 'Deploy to production', 'docs/guides/deploy.md'],
      ['Recent pages', 'Backend services', 'docs/architecture/backend.md'],
      ['Recent pages', 'Local development', 'docs/guides/local-development.md'],
      ['Recent pages', 'Incident response', 'docs/runbooks/incident-response.md'],
    ]);
    expect(document.activeElement).toBe(input);
  });

  it.each([
    [
      'depl',
      '3 results',
      [
        ['Pages', '[Depl]oy to production', 'docs/guides/deploy.md'],
        ['Headings', '[Depl]oy steps', 'in Deploy to production'],
        ['Headings', 'Roll back a [depl]oy', 'in Incident response'],
      ],
    ],
    [
      '#',
      '4 results',
      [
        ['Headings', 'Pipeline', 'in Deploy to production'],
        ['Headings', 'Deploy steps', 'in Deploy to production'],
        ['Headings', 'Environments', 'in Deploy to production'],
        ['Headings', 'Roll back', 'in Deploy to production'],
      ],
    ],
    [
      '#roll',
      '2 results',
      [
        ['Headings', '[Roll] back', 'in Deploy to production'],
        ['Headings', '[Roll] back a deploy', 'in Incident response'],
      ],
    ],
    [
      'roll',
      '2 results',
      [
        ['Headings', '[Roll] back', 'in Deploy to production'],
        ['Headings', '[Roll] back a deploy', 'in Incident response'],
      ],
    ],
    [
      'arch',
      '6 results',
      [
        ['Pages', '[Arch]itecture', 'docs/architecture/README.md'],
        ['Pages', 'Backend services', 'docs/architecture/backend.md'],
        ['Pages', 'Data model', 'docs/architecture/data-model.md'],
        ['Pages', 'Web client', 'docs/architecture/web-client.md'],
        ['Pages', 'Record [arch]itecture decisions', 'docs/adr/0001-record-architecture-decisions.md'],
        ['Headings', 'F[a]ilove[r] [ch]ecklist', 'in Database failover'],
      ],
    ],
    [
      'data',
      '3 results',
      [
        ['Pages', '[Data] model', 'docs/architecture/data-model.md'],
        ['Pages', '[Data]base failover', 'docs/runbooks/database-failover.md'],
        ['Headings', 'Seed the [data]base', 'in Local development'],
      ],
    ],
    [
      'runbok',
      '3 results',
      [
        // "Runbooks" matches its title as a subsequence (highlighted); the other two match their paths only.
        ['Pages', '[Runbo]o[k]s', 'docs/runbooks/README.md'],
        ['Pages', 'Incident response', 'docs/runbooks/incident-response.md'],
        ['Pages', 'Database failover', 'docs/runbooks/database-failover.md'],
      ],
    ],
    [
      'guides/',
      '3 results',
      [
        ['Pages', 'Deploy to production', 'docs/guides/deploy.md'],
        ['Pages', 'Local development', 'docs/guides/local-development.md'],
        ['Pages', 'Testing', 'docs/guides/testing.md'],
      ],
    ],
    [
      'test',
      '2 results',
      [
        ['Pages', '[Test]ing', 'docs/guides/testing.md'],
        ['Pages', 'Use Pos[t]gr[es] for even[t]s', 'docs/adr/0002-use-postgres-for-events.md'],
      ],
    ],
  ] as const)('“%s” → %s', async (query, count, expected) => {
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await screen.findByText('4 results');
    await search(input, query, count);
    expect(rows()).toEqual(expected);
    // The first result is active and shows the ↵ hint.
    const first = screen.getAllByRole('option')[0]!;
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
    expect(first.querySelector('kbd')?.textContent).toBe('↵');
  });

  it('offers to create the page when nothing matches (“Rollout plan” → 0 results)', async () => {
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await search(input, 'Rollout plan', '0 results');
    expect(screen.getByText('No page or heading matches “Rollout plan”.')).toBeTruthy();
    const create = screen.getByRole('option', { name: 'Create page “Rollout plan” in guides/' });
    expect(create.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(create.id);
  });

  it('does not offer to create a page in headings-only mode', async () => {
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await search(input, '#zz', '0 results');
    expect(screen.getByText('No page or heading matches “#zz”.')).toBeTruthy();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
  });
});

describe('QuickOpen: combobox keyboard and pointer (NFR-11)', () => {
  it('is a labelled modal dialog with an ARIA combobox controlling the results listbox', async () => {
    const { input } = renderQuickOpen(createMockServices({ startWithRepository: true }));
    const dialog = screen.getByRole('dialog', { name: 'Quick open' });
    expect(dialog).toBeTruthy();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox', { name: 'Results' }).id);
    expect(screen.getByText('Navigate')).toBeTruthy();
    expect(screen.getByText('Headings only')).toBeTruthy();
  });

  it('moves the active option with ↑/↓ (wrapping) and hover, and opens it with ↵', async () => {
    const user = userEvent.setup();
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await screen.findByText('4 results');
    const options = () => screen.getAllByRole('option');
    const activeTitle = () =>
      options()
        .find((o) => o.getAttribute('aria-selected') === 'true')
        ?.querySelector('.ge-option__label')?.textContent;
    expect(activeTitle()).toBe('Deploy to production');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeTitle()).toBe('Local development');
    expect(input.getAttribute('aria-activedescendant')).toBe(options()[2]!.id);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeTitle()).toBe('Deploy to production');
    await user.keyboard('{ArrowUp}');
    expect(activeTitle()).toBe('Incident response');
    fireEvent.mouseMove(options()[1]!);
    expect(activeTitle()).toBe('Backend services');
    await user.keyboard('{Enter}');
    expect(parseLocation(location.hash)).toEqual({
      route: { screen: 'page', path: 'docs/architecture/backend.md' },
      overlay: null,
      overlayParams: {},
    });
  });

  it('opens a heading at its anchor and keeps the mode of the current page', async () => {
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })), { currentMode: 'edit' });
    await search(input, '#', '4 results');
    fireEvent.click(screen.getAllByRole('option')[1]!);
    expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/deploy.md', mode: 'edit', anchor: 'deploy-steps' });
  });

  it('typing resets the active option to the first result', async () => {
    const user = userEvent.setup();
    const { input } = renderQuickOpen(withBoardSearch(createMockServices({ startWithRepository: true })));
    await screen.findByText('4 results');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    await search(input, 'depl', '3 results');
    expect(screen.getAllByRole('option')[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    const { onClose } = renderQuickOpen(createMockServices({ startWithRepository: true }));
    await screen.findByText('4 results');
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('creates the page in the current folder and opens it in Edit mode (FR-TREE-06)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const { input } = renderQuickOpen(services);
    await search(input, 'Rollout plan', '0 results');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/rollout-plan.md', mode: 'edit' }));
    expect((await services.workspace.resolveRoute('docs/guides/rollout-plan.md')).kind).toBe('page');
  });

  it('records the visit when a page is opened', async () => {
    const services = createMockServices({ startWithRepository: true });
    const recordVisit = vi.spyOn(services.search, 'recordVisit');
    renderQuickOpen(services);
    await screen.findByText('4 results');
    fireEvent.click(screen.getAllByRole('option')[2]!);
    expect(recordVisit).toHaveBeenCalledWith('docs/guides/local-development.md');
  });

  it('works against the mock repository: recent pages, then pages and headings for “depl”', async () => {
    const { input } = renderQuickOpen(createMockServices({ startWithRepository: true }));
    await screen.findByText('4 results');
    expect(rows().map((r) => r[1])).toEqual(['Deploy to production', 'Backend services', 'Local development', 'Incident response']);
    await search(input, 'depl', '3 results');
    expect(rows()).toEqual([
      ['Pages', '[Depl]oy to production', 'docs/guides/deploy.md'],
      ['Headings', '[Depl]oy steps', 'in Deploy to production'],
      ['Headings', 'Roll back a [depl]oy', 'in Incident response'],
    ]);
  });

  it('shows "Indexing pages…" while the index builds', async () => {
    const mock = createMockServices({ startWithRepository: true });
    const services: AppServices = { ...mock, search: { ...mock.search, quickOpen: async (q) => ({ ...boardSearch(q), indexing: true }) } };
    renderQuickOpen(services);
    expect(await screen.findByText('Indexing pages…')).toBeTruthy();
  });

  it('reports search errors in the list', async () => {
    const mock = createMockServices({ startWithRepository: true });
    mock.mock.failNext('search.quickOpen', 'NO_REPOSITORY', 'No repository is open.');
    renderQuickOpen(mock);
    expect((await screen.findByRole('alert')).textContent).toBe('No repository is open.');
  });

  it('↵ right after typing searches the typed query before opening', async () => {
    const mock = createMockServices({ startWithRepository: true });
    let release: () => void = () => undefined;
    const services: AppServices = {
      ...mock,
      search: {
        ...mock.search,
        quickOpen: (q) => (q === 'test' ? new Promise((r) => (release = () => r(boardSearch(q)))) : Promise.resolve(boardSearch(q))),
      },
    };
    const { input } = renderQuickOpen(services);
    await screen.findByText('4 results');
    fireEvent.change(input, { target: { value: 'test' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => release());
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/guides/testing.md' }));
  });
});
