import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices, MOCK_UNCONFIGURED_FOLDER } from '../../services/mock/index';
import type { AppServices } from '../../services/types';
import { parseLocation } from '../../router';
import { SetupScreen } from './SetupScreen';

function renderSetup(services: AppServices = createMockServices(), absPath = MOCK_UNCONFIGURED_FOLDER) {
  render(
    <ServicesProvider services={services}>
      <SetupScreen absPath={absPath} />
    </ServicesProvider>,
  );
  return services;
}

const route = () => parseLocation(location.hash).route;
const rootGroup = () => screen.getByRole('group', { name: 'Docs root' });
const options = () => within(rootGroup()).getAllByRole('radio') as HTMLInputElement[];
const optionCard = (label: string) => screen.getByText(label, { selector: '.ge-docsroot__option-label' }).closest('label')!;
const primary = () => screen.getByRole('button', { name: /^Open/ });
const previewRows = () =>
  Array.from(document.querySelectorAll('.ge-docsroot__tree-row')).map((r) => [
    r.querySelector('svg')!.getAttribute('data-icon'),
    r.querySelector('.ge-docsroot__tree-title')!.textContent,
    r.querySelector('.ge-docsroot__tree-meta')!.textContent,
  ]);

beforeEach(() => history.replaceState(null, '', `#/setup?path=${encodeURIComponent(MOCK_UNCONFIGURED_FOLDER)}`));
afterEach(() => cleanup());

describe('Setup: choose docs root (Setup.md)', () => {
  it('shows the header, the step, the question and the six candidates with counts (§6, §8)', async () => {
    const services = renderSetup();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    await screen.findByText('~/src/platform-fresh');
    // Name and path come from repositories.inspect (the mock names this folder after its basename).
    const inspected = await services.repositories.inspect(MOCK_UNCONFIGURED_FOLDER);
    expect(document.querySelector('.ge-docsroot__repo-name')!.textContent).toBe(inspected.displayName);
    expect(screen.getByText('Open repository · Step 2 of 2')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Where do your docs live?' })).toBeTruthy();
    expect(screen.getByText('GitEdit.md shows only the pages inside the docs root. You can change it later.')).toBeTruthy();
    await waitFor(() => expect(options()).toHaveLength(6));
    expect(
      Array.from(document.querySelectorAll('.ge-docsroot__option')).map((o) => [
        o.querySelector('.ge-docsroot__option-label')!.textContent,
        o.querySelector('.ge-docsroot__option-count')!.textContent,
        o.querySelector('.ge-solid-badge')?.textContent ?? null,
      ]),
    ).toEqual([
      ['/ (repo root)', '178 Markdown files', null],
      ['.github/', '3 Markdown files', null],
      ['apps/', '61 Markdown files', null],
      ['docs/', '15 Markdown files', 'Suggested'],
      ['infra/', '9 Markdown files', null],
      ['packages/', '87 Markdown files', null],
    ]);
  });

  it('preselects the suggested root and previews its page tree (FR-REPO-05, FR-TREE-01/04)', async () => {
    renderSetup();
    await waitFor(() => expect(options().find((o) => o.checked)?.value).toBe('docs'));
    expect(optionCard('docs/').classList.contains('is-selected')).toBe(true);
    expect(primary().textContent).toBe('Open docs/');
    await waitFor(() => expect(previewRows()).toHaveLength(7));
    expect(previewRows()).toEqual([
      ['page', 'Platform docs', 'README.md'],
      ['folder', 'adr', '2 pages'],
      ['folder-page', 'Architecture', 'README.md + 3'],
      ['page', 'Getting started', 'getting-started.md'],
      ['page', 'Glossary', 'glossary.md'],
      ['folder', 'guides', '3 pages'],
      ['folder-page', 'Runbooks', 'README.md + 2'],
    ]);
    const preview = screen.getByRole('region', { name: 'Preview' });
    expect(preview.querySelector('.ge-docsroot__summary')!.textContent).toBe('docs/15 pages');
    expect(within(preview).getByText('Folders with a README.md or index.md become folder pages.')).toBeTruthy();
    expect(within(preview).getByText('Files ignored by .gitignore stay hidden.')).toBeTruthy();
    expect(within(preview).getByText('Opening changes no files.')).toBeTruthy();
  });

  it('switches the label, the counts and the placeholder when another root is picked', async () => {
    const user = userEvent.setup();
    renderSetup();
    await waitFor(() => expect(options()).toHaveLength(6));
    await user.click(optionCard('apps/'));
    expect(options().find((o) => o.checked)?.value).toBe('apps');
    expect(optionCard('apps/').classList.contains('is-selected')).toBe(true);
    expect(optionCard('docs/').classList.contains('is-selected')).toBe(false);
    expect(primary().textContent).toBe('Open apps/');
    await waitFor(() => expect(screen.getByText('The page tree for apps/ is built when you open it.')).toBeTruthy());
    expect(document.querySelector('.ge-docsroot__summary')!.textContent).toBe('apps/61 pages');
    await user.click(optionCard('/ (repo root)'));
    expect(primary().textContent).toBe('Open repo root');
    expect(await screen.findByText('The page tree for repo root is built when you open it.')).toBeTruthy();
  });

  it('by default “Only for me” stores a local override and leaves the repository unchanged (FR-REPO-06)', async () => {
    const user = userEvent.setup();
    const services = renderSetup();
    const confirm = vi.spyOn(services.repositories, 'confirmDocsRoot');
    await waitFor(() => expect(options()).toHaveLength(6));
    expect((screen.getByRole('radio', { name: /Only for me/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: /For everyone/ }) as HTMLInputElement).checked).toBe(false);
    await user.click(optionCard('infra/'));
    await user.click(primary());
    await waitFor(() => expect(route().screen).toBe('page'));
    expect(confirm).toHaveBeenCalledWith(MOCK_UNCONFIGURED_FOLDER, { root: 'infra', scope: 'local' });
    expect(services.git.changes.get()?.groups.unstaged.some((e) => e.path === '.gitedit/config.yml')).toBe(false);
  });

  it('“For everyone” writes .gitedit/config.yml (uncommitted) and opens the repository (FR-REPO-06)', async () => {
    const user = userEvent.setup();
    const services = renderSetup();
    const confirm = vi.spyOn(services.repositories, 'confirmDocsRoot');
    await waitFor(() => expect(primary().textContent).toBe('Open docs/'));
    await user.click(screen.getByRole('radio', { name: /For everyone/ }));
    await user.click(primary());
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: 'docs/guides/deploy.md' }));
    expect(confirm).toHaveBeenCalledWith(MOCK_UNCONFIGURED_FOLDER, { root: 'docs', scope: 'shared' });
    expect(services.git.changes.get()?.groups.unstaged.some((e) => e.path === '.gitedit/config.yml')).toBe(true);
  });

  it('Enter on a root card opens', async () => {
    const services = renderSetup();
    const confirm = vi.spyOn(services.repositories, 'confirmDocsRoot');
    await waitFor(() => expect(options()).toHaveLength(6));
    fireEvent.keyDown(options()[3]!, { key: 'Enter' });
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(MOCK_UNCONFIGURED_FOLDER, { root: 'docs', scope: 'local' }));
  });

  it.each([
    ['Back', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Back' }))],
    ['Cancel', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
  ] as const)('%s returns to Welcome without writing anything', async (_name, act) => {
    const user = userEvent.setup();
    const services = renderSetup();
    const confirm = vi.spyOn(services.repositories, 'confirmDocsRoot');
    await waitFor(() => expect(options()).toHaveLength(6));
    await act(user);
    expect(route()).toEqual({ screen: 'welcome' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('the Back link has a “Press to …” hint', async () => {
    const user = userEvent.setup();
    renderSetup();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('Press to go back to the start screen'));
  });

  it('shows a guided error when saving fails and stays on Setup', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('repositories.confirmDocsRoot', 'LOCKED', 'index.lock exists.');
    renderSetup(mock);
    await waitFor(() => expect(primary().textContent).toBe('Open docs/'));
    await user.click(primary());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Another tool is using git');
    expect(route().screen).toBe('setup');
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(route().screen).toBe('page'));
  });

  it('"Open settings" for a missing git opens the Git section of Settings (saving, GIT_NOT_FOUND)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('repositories.confirmDocsRoot', 'GIT_NOT_FOUND', 'git was not found.');
    renderSetup(mock);
    await waitFor(() => expect(primary().textContent).toBe('Open docs/'));
    await user.click(primary());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('git is not installed');
    await user.click(within(alert).getByRole('button', { name: 'Open settings' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
  });

  it('"Open settings" for a too old git opens the Git section of Settings (finding folders, GIT_TOO_OLD)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices();
    mock.mock.failNext('repositories.docsRootCandidates', 'GIT_TOO_OLD', 'git 2.30.0 is too old.');
    renderSetup(mock);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('git is too old');
    await user.click(within(alert).getByRole('button', { name: 'Open settings' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
  });

  it('handles a repository without Markdown (only the repo root, 0 files)', async () => {
    const mock = createMockServices();
    const services: AppServices = {
      ...mock,
      repositories: {
        ...mock.repositories,
        docsRootCandidates: async () => [{ id: 'root', path: '', label: '/ (repo root)', markdownFileCount: 0, suggested: false }],
        previewDocsRoot: async (_p, root) => ({ root, pageCount: 0, nodes: null }),
      },
    };
    renderSetup(services);
    await waitFor(() => expect(options()).toHaveLength(1));
    expect(options()[0]!.checked).toBe(true);
    expect(screen.getByText('0 Markdown files')).toBeTruthy();
    expect(primary().textContent).toBe('Open repo root');
    expect(document.querySelector('.ge-docsroot__summary')!.textContent).toBe('repo root0 pages');
  });
});
