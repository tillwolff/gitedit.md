import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices } from '../services/types';
import { parseLocation } from '../router';
import { Search } from './Search';
import { QuickOpen } from './QuickOpen';
import { CommandLayer } from '../shell/CommandLayer';

/** FR-SRCH-01: the Search overlay over the mock services (which run the real full-text index on the mock pages). */

function renderSearch(services: AppServices = createMockServices({ startWithRepository: true }), props: Partial<Parameters<typeof Search>[0]> = {}) {
  const onClose = vi.fn();
  render(
    <ServicesProvider services={services}>
      <Search currentPage="docs/guides/deploy.md" currentMode="read" onClose={onClose} {...props} />
    </ServicesProvider>,
  );
  return { onClose, input: screen.getByRole('combobox', { name: 'Search the text of every page' }) };
}

/** Hits as `[title, "Section · snippet" with [marks]]`. */
function hits() {
  const listbox = screen.getByRole('listbox', { name: 'Results' });
  const marked = (el: Element | null) =>
    el
      ? Array.from(el.querySelectorAll(':scope > .ge-highlight > *'))
          .map((n) => (n.tagName === 'MARK' ? `[${n.textContent}]` : n.textContent))
          .join('')
      : '';
  return within(listbox)
    .queryAllByRole('option')
    .map((o) => {
      const section = o.querySelector('.ge-search-overlay__section');
      const snippet = marked(o.querySelector('.ge-search-overlay__snippet'));
      return [marked(o.querySelector('.ge-search-overlay__title')), section ? `${marked(section)} · ${snippet}` : snippet];
    });
}

const count = (label: string) => waitFor(() => expect(screen.getByText(label, { selector: '.ge-key-hint-bar span[aria-live]' })).toBeTruthy());

beforeEach(() => {
  history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=search');
});
afterEach(() => cleanup());

describe('Search overlay (FR-SRCH-01)', () => {
  it('is a labelled modal with a combobox; an empty query explains the syntax', async () => {
    const { input } = renderSearch();
    expect(screen.getByRole('dialog', { name: 'Search' })).toBeTruthy();
    expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox', { name: 'Results' }).id);
    expect(await screen.findByText(/Type to search the text of every page/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Folder/ })).toBeTruthy();
  });

  it('shows ranked hits with highlighted snippets under their section, and opens the page at that section', async () => {
    const user = userEvent.setup();
    const { input } = renderSearch(undefined, { initialQuery: 'roll back' });
    expect((input as HTMLInputElement).value).toBe('roll back');
    await count('2 pages');
    expect(hits()).toEqual([
      ['Incident response', '[Roll] [back] a deploy · Redeploy the previous tag and post in #incidents.'],
      ['Deploy to production', expect.stringMatching(/^\[Roll\] \[back\] · If the smoke tests fail after a production deploy, redeploy the previous tag/)],
    ]);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(parseLocation(location.hash)).toEqual({
      route: { screen: 'page', path: 'docs/guides/deploy.md', mode: 'read', anchor: 'roll-back' },
      overlay: null,
      overlayParams: {},
    });
  });

  it('says when nothing matches, and narrows by status', async () => {
    const user = userEvent.setup();
    const { input } = renderSearch();
    fireEvent.change(input, { target: { value: 'zzqx' } });
    expect(await screen.findByText('No page contains “zzqx”.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: /Status/ }));
    await user.click(await screen.findByRole('option', { name: 'published (1)' }));
    await count('1 page');
    expect(hits().map((h) => h[0])).toEqual(['Deploy to production']);
  });

  it('shows errors from the service', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('search.fullText', 'IO_ERROR', 'The index could not be read.');
    renderSearch(services, { initialQuery: 'deploy' });
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read|try again/i);
  });

  it('Ctrl Shift F in quick open carries the query over to search', async () => {
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=quick-open');
    const services = createMockServices({ startWithRepository: true });
    render(
      <ServicesProvider services={services}>
        <CommandLayer />
        <QuickOpen currentPage="docs/guides/deploy.md" onClose={() => {}} />
      </ServicesProvider>,
    );
    const input = screen.getByRole('combobox', { name: 'Search pages and headings' });
    fireEvent.change(input, { target: { value: 'smoke tests' } });
    fireEvent.keyDown(input, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(parseLocation(location.hash)).toMatchObject({ overlay: 'search', overlayParams: { q: 'smoke tests' } }));
  });

  it('quick open offers "Search page text" when no page or heading matches', async () => {
    history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read&overlay=quick-open');
    render(
      <ServicesProvider services={createMockServices({ startWithRepository: true })}>
        <QuickOpen currentPage="docs/guides/deploy.md" onClose={() => {}} />
      </ServicesProvider>,
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Search pages and headings' }), { target: { value: 'friday freeze' } });
    fireEvent.click(await screen.findByRole('option', { name: 'Search page text for “friday freeze”' }));
    expect(parseLocation(location.hash)).toMatchObject({ overlay: 'search', overlayParams: { q: 'friday freeze' } });
  });
});
