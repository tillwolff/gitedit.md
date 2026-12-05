import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Emitter } from '@gitedit/platform';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import type { Invalidation, PageHistoryView } from '../../services/types';
import { parseLocation } from '../../router';
import { useUiStore } from '../../store';
import { HistoryScreen } from './HistoryScreen';
import { parseRevisionParam } from '../compare/revisions';
import { compareWithCurrentRoute, compareWithPreviousRoute } from './revisionParams';

const DEPLOY = 'docs/guides/deploy.md';
const SHA_7D3 = '7d3a1f2';

function renderHistory(services: MockAppServices, sha?: string, path = DEPLOY) {
  return render(
    <ServicesProvider services={services}>
      <HistoryScreen path={path} {...(sha ? { sha } : {})} />
    </ServicesProvider>,
  );
}

/** `[subject, meta, sha, rename note]`; `*` marks the selected row. */
function rows() {
  return within(screen.getByTestId('history-panel'))
    .getAllByRole('link')
    .map((a) => [
      `${a.getAttribute('aria-current') === 'true' ? '*' : ''}${a.querySelector('.ge-timeline__subject')?.textContent}`,
      a.querySelector('.ge-timeline__meta')?.textContent,
      a.querySelector('.ge-timeline__sha')?.textContent,
      a.querySelector('.ge-timeline__rename')?.textContent ?? '',
    ]);
}

async function fullSha(services: MockAppServices, short: string) {
  const h = await services.git.pageHistory(DEPLOY);
  return h.entries.find((e) => e.shortSha === short)!.sha!;
}

beforeEach(() => {
  history.replaceState(null, '', `#/history?path=${encodeURIComponent(DEPLOY)}`);
});
afterEach(() => cleanup());

describe('History (History.md; FR-GIT-08)', () => {
  it('lists the commits touching the page, following renames, with the pending entry first', async () => {
    const services = createMockServices({ startWithRepository: true });
    renderHistory(services, await fullSha(services, SHA_7D3));
    await screen.findByText('docs: add Friday deploy freeze');
    expect(screen.getByRole('heading', { name: 'History' })).toBeTruthy();
    expect(screen.getByText('Commits that changed this page, following renames.')).toBeTruthy();
    expect(rows()).toEqual([
      ['Uncommitted changes', 'Staged in the working tree', '', ''],
      ['docs: link hotfix process from deploy guide', 'Jonas Brandt · Sep 24', '5b20d4e', ''],
      ['*docs: add Friday deploy freeze', 'Maria Keller · Sep 12', '7d3a1f2', ''],
      ['docs: move deploy guide into guides/', 'Priya Shah · Aug 30', '2e9c0aa', 'renamed from docs/deploy.md'],
      ['docs: document staging smoke tests', 'Jonas Brandt · Aug 11', '91d4c3b', ''],
      ['docs: first deploy guide', 'Priya Shah · Jul 14', '0c11b7f', ''],
    ]);
    const pending = within(screen.getByTestId('history-panel')).getAllByRole('link')[0]!;
    expect(pending.className).toContain('is-pending');
  });

  it('selects the newest commit by default', async () => {
    renderHistory(createMockServices({ startWithRepository: true }));
    await waitFor(() => expect(rows().find((r) => r[0]!.startsWith('*'))?.[2]).toBe('5b20d4e'));
  });

  it('opens Changes from the pending entry and selects other commits in place', async () => {
    const services = createMockServices({ startWithRepository: true });
    renderHistory(services);
    await screen.findByText('docs: first deploy guide');
    fireEvent.click(screen.getByText('docs: first deploy guide'));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'history', path: DEPLOY, sha: await fullSha(services, '0c11b7f') });
    fireEvent.click(screen.getByText('Uncommitted changes'));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'changes', path: DEPLOY });
  });
});

describe('Time travel (FR-GIT-09)', () => {
  it('renders the page at the revision, read-only, under the banner', async () => {
    const services = createMockServices({ startWithRepository: true });
    renderHistory(services, await fullSha(services, SHA_7D3));
    const banner = await screen.findByTestId('time-travel-banner');
    await waitFor(() => expect(banner.querySelector('.ge-timetravel-banner__text')?.textContent).toBe('Old version · Sep 12, 2026 · 7d3a1f2 · read-only'));
    expect(banner.getAttribute('role')).toBe('status');
    // The rendered revision (the board's content at 7d3a1f2: no Pipeline section yet).
    await waitFor(() => expect(screen.getByText('Deploys are frozen on Fridays after 14:00 UTC.')).toBeTruthy());
    expect(screen.queryByText('Pipeline')).toBeNull();
    // Read-only: Edit is disabled, the history button closes it.
    expect(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Close page history' })).toBeTruthy();
    expect(useUiStore.getState().fileInfo).toEqual({ eolLabel: 'LF', encodingLabel: 'UTF-8' });
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).textContent).toContain('Deploy to production');
  });

  it('compares with the current page and with the previous version', async () => {
    const services = createMockServices({ startWithRepository: true });
    const sha = await fullSha(services, SHA_7D3);
    renderHistory(services, sha);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare with current' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', base: `commit:${sha}`, compare: 'working-tree', scope: DEPLOY });
    fireEvent.click(screen.getByRole('button', { name: 'Compare with previous' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', base: `parent:${sha}`, compare: `commit:${sha}`, scope: DEPLOY });
  });

  it('compares a commit from before the rename with its previous version under the old path', async () => {
    // Regression: the scope was the current path, which that commit did not touch ("No files changed").
    const services = createMockServices({ startWithRepository: true });
    const sha = await fullSha(services, '91d4c3b');
    renderHistory(services, sha);
    await waitFor(() => expect(screen.getByTestId('time-travel-banner').textContent).toContain('91d4c3b'));
    fireEvent.click(screen.getByRole('button', { name: 'Compare with previous' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', base: `parent:${sha}`, compare: `commit:${sha}`, scope: 'docs/deploy.md' });
    // Against the working tree the rename is paired, so the current path stays the scope.
    fireEvent.click(screen.getByRole('button', { name: 'Compare with current' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', base: `commit:${sha}`, compare: 'working-tree', scope: DEPLOY });
  });

  it('restores a version after confirmation, as an uncommitted change, and opens the page', async () => {
    const services = createMockServices({ startWithRepository: true });
    const sha = await fullSha(services, SHA_7D3);
    const restore = vi.spyOn(services.pages, 'restoreRevision');
    renderHistory(services, sha);
    await screen.findByText('Deploys are frozen on Fridays after 14:00 UTC.');
    fireEvent.click(screen.getByRole('button', { name: 'Restore this version' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Restore this version?');
    expect(dialog.textContent).toContain('“Deploy to production” goes back to the version of Sep 12, 2026 (7d3a1f2).');
    expect(dialog.textContent).toContain('Your uncommitted changes to this page are replaced.');
    // Edits are on disk as they are made (D-36): nothing speaks of unsaved edits.
    expect(dialog.textContent).not.toMatch(/unsaved/i);
    expect(restore).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore this version' }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith(DEPLOY, sha));
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: DEPLOY }));
  });

  it('cancelling the confirmation restores nothing', async () => {
    const services = createMockServices({ startWithRepository: true });
    const restore = vi.spyOn(services.pages, 'restoreRevision');
    renderHistory(services, await fullSha(services, SHA_7D3));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore this version' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(restore).not.toHaveBeenCalled();
  });

  it('the latest commit of a clean page is the current version: no restore', async () => {
    const services = createMockServices({ startWithRepository: true });
    const real = services.git.pageHistory.bind(services.git);
    vi.spyOn(services.git, 'pageHistory').mockImplementation(async (p, o) => {
      const h = await real(p, o);
      return { ...h, entries: h.entries.filter((e) => e.kind === 'commit') };
    });
    renderHistory(services);
    const banner = await screen.findByTestId('time-travel-banner');
    await waitFor(() => expect(banner.textContent).toContain('Latest version'));
    expect(screen.queryByRole('button', { name: 'Restore this version' })).toBeNull();
  });
});

describe('History states', () => {
  it('loading', () => {
    const services = createMockServices({ startWithRepository: true });
    vi.spyOn(services.git, 'pageHistory').mockReturnValue(new Promise(() => {}));
    renderHistory(services);
    expect(screen.getAllByText('Loading history…').length).toBeGreaterThan(0);
  });

  it('no commits yet', async () => {
    const services = createMockServices({ startWithRepository: true });
    const view: PageHistoryView = {
      path: DEPLOY,
      title: 'Deploy to production',
      cursor: null,
      entries: [{ kind: 'uncommitted', subject: 'Uncommitted changes', pathAtCommit: DEPLOY, pendingSummary: 'Changed in the working tree' }],
    };
    vi.spyOn(services.git, 'pageHistory').mockResolvedValue(view);
    renderHistory(services);
    expect(await screen.findByText('No earlier versions yet')).toBeTruthy();
    expect(screen.getByTestId('history-empty').textContent).toContain('No commits yet');
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'changes', path: DEPLOY });
  });

  it('errors with Retry', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.failNext('git.pageHistory', 'NETWORK', 'The remote could not be reached.');
    renderHistory(services);
    expect(await screen.findByText('The history could not be loaded')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('docs: first deploy guide')).toBeTruthy();
  });

  it('pages through long histories', async () => {
    const services = createMockServices({ startWithRepository: true });
    const real = services.git.pageHistory.bind(services.git);
    const spy = vi.spyOn(services.git, 'pageHistory').mockImplementation(async (p, o) => {
      const h = await real(p);
      if (!o?.cursor) return { ...h, entries: h.entries.slice(0, 3), cursor: 'page-2' };
      return { ...h, entries: h.entries.slice(3), cursor: null };
    });
    renderHistory(services);
    await screen.findByText('docs: add Friday deploy freeze');
    expect(rows()).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Show older commits' }));
    await screen.findByText('docs: first deploy guide');
    expect(rows()).toHaveLength(6);
    expect(spy).toHaveBeenLastCalledWith(DEPLOY, { cursor: 'page-2' });
    expect(screen.queryByRole('button', { name: 'Show older commits' })).toBeNull();
  });

  it('drops the older commits when a new commit reloads the first page: none missing, none twice', async () => {
    // Regression: the older pages were kept with their old positions after the first page reloaded.
    const services = createMockServices({ startWithRepository: true });
    const real = services.git.pageHistory.bind(services.git);
    const all = (await real(DEPLOY)).entries.filter((e) => e.kind === 'commit');
    let commits = all;
    // Positional pages of two commits, like the real service's cursors.
    vi.spyOn(services.git, 'pageHistory').mockImplementation(async (p, o) => {
      const h = await real(p);
      const at = o?.cursor ? Number(o.cursor) : 0;
      return { ...h, entries: commits.slice(at, at + 2), cursor: at + 2 < commits.length ? String(at + 2) : null };
    });
    const subjects = () => rows().map((r) => r[0]!.replace(/^\*/, ''));
    renderHistory(services, all[1]!.sha!);
    await screen.findByText(all[1]!.subject);
    fireEvent.click(screen.getByRole('button', { name: 'Show older commits' }));
    await screen.findByText(all[3]!.subject);
    expect(subjects()).toEqual(all.slice(0, 4).map((e) => e.subject));
    // A commit made elsewhere: every position moves by one.
    commits = [{ ...all[0]!, sha: 'f'.repeat(40), shortSha: 'fffffff', subject: 'docs: a newer commit' }, ...all];
    // The mock's invalidations are an Emitter (what the git state emits when HEAD moves).
    act(() => (services.invalidations as Emitter<Invalidation>).emit({ scope: 'history', path: null }));
    await screen.findByText('docs: a newer commit');
    expect(subjects()).toEqual(commits.slice(0, 2).map((e) => e.subject));
    fireEvent.click(screen.getByRole('button', { name: 'Show older commits' }));
    await screen.findByText(all[2]!.subject);
    fireEvent.click(screen.getByRole('button', { name: 'Show older commits' }));
    await screen.findByText(all[4]!.subject);
    expect(subjects()).toEqual(commits.map((e) => e.subject));
    expect(screen.queryByRole('button', { name: 'Show older commits' })).toBeNull();
  });
});

describe('Compare routes (Compare URL convention)', () => {
  it('encodes the viewed commit, its parent and the working tree', () => {
    const current = compareWithCurrentRoute(DEPLOY, 'abc');
    const previous = compareWithPreviousRoute(DEPLOY, 'abc');
    expect(current).toEqual({ screen: 'compare', base: 'commit:abc', compare: 'working-tree', scope: DEPLOY });
    expect(previous).toEqual({ screen: 'compare', base: 'parent:abc', compare: 'commit:abc', scope: DEPLOY });
    if (current.screen !== 'compare' || previous.screen !== 'compare') throw new Error('unreachable');
    expect(parseRevisionParam(current.base!)).toEqual({ kind: 'commit', sha: 'abc' });
    expect(parseRevisionParam(current.compare!)).toEqual({ kind: 'workingTree' });
    expect(parseRevisionParam(previous.base!)).toEqual({ kind: 'parentOf', sha: 'abc' });
  });
});
