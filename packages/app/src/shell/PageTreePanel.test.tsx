import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLocation } from '../router';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { AppServices } from '../services/types';
import { PageTreePanel } from './PageTreePanel';

/** The page tree's repository menu (PageTree board): Switch repository…, Settings, Find unused files, Close repository. */
function mount(services: AppServices = createMockServices({ startWithRepository: true, latencyMs: 0 })) {
  render(
    <ServicesProvider services={services}>
      <PageTreePanel />
    </ServicesProvider>,
  );
  return services;
}

const route = () => parseLocation(location.hash).route;
const repoButton = () => screen.getByRole('button', { name: 'Repository acme/platform. Switch repository or open settings' });

beforeEach(() => history.replaceState(null, '', '#/page?path=docs%2Fguides%2Fdeploy.md'));
afterEach(() => cleanup());

describe('PageTreePanel: repository menu', () => {
  it('is a menu button with the board hint', async () => {
    const user = userEvent.setup();
    mount();
    const button = repoButton();
    expect(button.getAttribute('aria-haspopup')).toBe('true');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toBe('acme/platform');
    await user.tab();
    expect(document.activeElement).toBe(button);
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Press to switch repository or open settings'));
  });

  it('lists Switch repository…, Settings, Find unused files, a separator and Close repository', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(repoButton());
    // Named by its trigger (react-aria's aria-labelledby wins over the menu's own aria-label).
    const menu = screen.getByRole('menu', { name: 'Repository acme/platform. Switch repository or open settings' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Switch repository…', 'Settings', 'Find unused files', 'Close repository']);
    expect(within(menu).getAllByRole('separator')).toHaveLength(1);
    expect(repoButton().getAttribute('aria-expanded')).toBe('true');
    expect(Array.from(menu.querySelectorAll('[data-icon]')).map((i) => i.getAttribute('data-icon'))).toEqual(['swap', 'settings', 'image', 'log-out']);
  });

  it('Settings opens Settings and keeps the repository open', async () => {
    const user = userEvent.setup();
    const services = mount();
    const close = vi.spyOn(services.repositories, 'close');
    await user.click(repoButton());
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(route()).toEqual({ screen: 'settings' });
    expect(close).not.toHaveBeenCalled();
    expect(services.repositories.current.get()?.displayName).toBe('acme/platform');
  });

  it('Find unused files opens the report for the docs root (FR-ASSET-09)', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(repoButton());
    await user.click(screen.getByRole('menuitem', { name: 'Find unused files' }));
    const loc = parseLocation(location.hash);
    expect(loc.overlay).toBe('unused-files');
    expect(loc.overlayParams).toEqual({});
    expect(loc.route).toEqual({ screen: 'page', path: 'docs/guides/deploy.md' });
  });

  it.each(['Switch repository…', 'Close repository'])('%s closes the repository and goes to Welcome', async (item) => {
    const user = userEvent.setup();
    const services = mount();
    const close = vi.spyOn(services.repositories, 'close');
    await user.click(repoButton());
    await user.click(screen.getByRole('menuitem', { name: item }));
    await waitFor(() => expect(route()).toEqual({ screen: 'welcome' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(services.repositories.current.get()).toBeNull();
  });

  it('opens from the keyboard and Escape closes it, back on the button', async () => {
    const user = userEvent.setup();
    mount();
    repoButton().focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('menu')).toBeTruthy();
    expect(repoButton().getAttribute('aria-expanded')).toBe('true');
    // Arrow keys between the items need layout (happy-dom has none): apps/e2e/tests/web/settings.spec.ts covers them.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(repoButton());
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/deploy.md' });
  });
});

describe('PageTreePanel: a read-only repository (the web app, D-60)', () => {
  it('has no New page button and no "Find unused files"', async () => {
    const user = userEvent.setup();
    mount(createMockServices({ startWithRepository: true, latencyMs: 0, readOnly: true }));
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    await user.click(repoButton());
    const menu = screen.getByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Switch repository…', 'Settings', 'Close repository']);
  });

  it('a repository open for writing has the New page button and no left-out card', () => {
    mount();
    expect(screen.getByRole('button', { name: 'New page' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /left out/ })).toBeNull();
  });

  it('lists the files the clone left out as too large for the browser (WebLeftOut)', async () => {
    const user = userEvent.setup();
    const open = vi.fn(async () => {});
    const services = createMockServices({
      startWithRepository: true,
      latencyMs: 0,
      readOnly: true,
      leftOut: ['docs/media/launch-video.mp4', 'docs/img/scan.png'],
    });
    vi.spyOn(services.system, 'openExternal').mockImplementation(open);
    mount(services);
    const card = screen.getByRole('button', { name: '2 files left out, too large for the browser' });
    expect(card.textContent).toBe('2 files left outToo large for the browser');
    await user.click(card);
    const dialog = await screen.findByRole('dialog', { name: 'Some files are too large for the browser' });
    expect(
      within(within(dialog).getByRole('list', { name: 'Files left out' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['docs/media/launch-video.mp4', 'docs/img/scan.png']);
    await user.click(within(dialog).getByRole('link', { name: 'Get the desktop app' }));
    expect(open).toHaveBeenCalledWith('https://gitedit.md/#download');
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
