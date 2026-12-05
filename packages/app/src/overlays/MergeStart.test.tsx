import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import type { GitStateView, MergePreviewView } from '../services/types';
import { parseLocation, useLocation } from '../router';
import { MergeStart, countPhrase, fromNote, primaryAction, workNoteText } from './MergeStart';

// Interaction tests run many react-aria presses; the default 5 s is tight when every project runs in parallel.
vi.setConfig({ testTimeout: 20_000 });

const DEPLOY = 'docs/guides/deploy.md';

/** Like the OverlayHost: the dialog exists while the URL says `overlay=merge-start`. */
function Host() {
  const { overlay } = useLocation();
  return overlay === 'merge-start' ? <MergeStart /> : null;
}

function mount(params = '', setup?: (s: MockAppServices) => void, o: { mergeAssets?: boolean } = {}): MockAppServices {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, ...o });
  setup?.(services);
  history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read&overlay=merge-start${params}`);
  render(
    <ServicesProvider services={services}>
      <Host />
    </ServicesProvider>,
  );
  return services;
}

const loc = () => parseLocation(location.hash);
const dialog = () => screen.findByRole('dialog', { name: 'Merge branches' });
const card = (name: RegExp) => screen.getByRole('button', { name });

afterEach(() => cleanup());

describe('Merge branches dialog (MergeStart.md; FR-GIT-07, FR-GIT-06, FR-GIT-04, FR-GIT-14)', () => {
  it('direction in: From main (protected, 9c41e07), Into the current branch, the preview and the info note', async () => {
    mount();
    const d = await dialog();
    await within(d).findByText('3 pages merge cleanly');
    const from = card(/^main/);
    expect(from.getAttribute('aria-haspopup')).toBe('dialog');
    expect(from.textContent).toBe("main9c41e073 commits you don't have yet");
    expect(within(from).getByRole('img', { name: 'Protected branch' })).toBeTruthy();
    expect(card(/^docs\/deploy-guide/).textContent).toBe("docs/deploy-guide5b20d4eThe branch you're on");
    const preview = within(d).getByRole('region', { name: 'Preview' });
    expect(within(preview).getByText('What will happen')).toBeTruthy();
    expect(within(preview).getByText('Backend services, Incident response, Database failover')).toBeTruthy();
    expect(within(preview).getByText('2 pages need your decision')).toBeTruthy();
    expect(within(preview).getByText('Deploy to production, Glossary')).toBeTruthy();
    expect(within(preview).getByText(/You resolve conflicts page by page\./)).toBeTruthy();
    expect(within(d).getByText('Your 4 uncommitted changes are set aside during the merge and put back afterwards.')).toBeTruthy();
    expect(d.textContent).not.toMatch(/unsaved/i);
    expect(within(d).queryByRole('region', { name: 'Protected branch' })).toBeNull();
    expect(within(d).getByRole('button', { name: 'Start merge' }).hasAttribute('disabled')).toBe(false);
    expect(within(d).getByRole('button', { name: 'Swap From and Into' })).toBeTruthy();
  });

  it('Start merge sets work aside, starts the merge and opens the resolver', async () => {
    const user = userEvent.setup();
    const services = mount();
    const d = await dialog();
    await within(d).findByText('3 pages merge cleanly');
    await user.click(within(d).getByRole('button', { name: 'Start merge' }));
    await waitFor(() => expect(loc().route).toEqual({ screen: 'merge' }));
    expect(loc().overlay).toBeNull();
    expect(services.merge.session.get()).toMatchObject({ from: 'main', into: 'docs/deploy-guide', conflictsTotal: 3 });
  });

  it('swap → Into main is protected: the alert and "Open pull request" opening the GitHub compare URL', async () => {
    const user = userEvent.setup();
    const services = mount();
    const open = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    const d = await dialog();
    await within(d).findByText('3 pages merge cleanly');
    await user.click(within(d).getByRole('button', { name: 'Swap From and Into' }));
    const alert = await within(d).findByRole('region', { name: 'Protected branch' });
    expect(alert.textContent).toBe('main is protected. GitEdit.md opens a pull request on GitHub instead, so your team can review the change before it lands.');
    expect(within(d).queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(card(/^main/).textContent).toContain('Protected branch');
    expect(card(/^docs\/deploy-guide/).textContent).toContain("The branch you're on");
    await user.click(within(d).getByRole('button', { name: 'Open pull request' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.stringContaining('github.com/acme/platform/compare/main...docs')));
    await waitFor(() => expect(loc().overlay).toBeNull());
  });

  it('o.dir=out opens in the protected direction; Close and Cancel go back to the branch menu', async () => {
    const user = userEvent.setup();
    mount('&o.dir=out');
    const d = await dialog();
    await within(d).findByRole('region', { name: 'Protected branch' });
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(loc().overlay).toBe('branch-menu');
  });

  it('a From card opens the branch picker in its "Use …" mode and returns with the choice', async () => {
    const user = userEvent.setup();
    mount();
    await within(await dialog()).findByText('3 pages merge cleanly');
    await user.click(card(/^main/));
    const picker = await screen.findByRole('dialog', { name: 'Choose the branch to merge from' });
    await user.click(within(picker).getAllByRole('option', { name: /docs\/adr-template/ })[0]!);
    await user.click(within(picker).getByRole('button', { name: 'Use docs/adr-template' }));
    const d = await dialog();
    await waitFor(() => expect(within(d).getByRole('button', { name: /^docs\/adr-template/ })).toBeTruthy());
  });

  it('a merge already in progress blocks a new one and offers to open it (FR-GIT-14)', async () => {
    const user = userEvent.setup();
    mount('', (s) => s.mock.startMergeSession());
    const d = await dialog();
    await within(d).findByText('A merge is already in progress.');
    expect(within(d).queryByText(/set aside during the merge/)).toBeNull();
    await user.click(within(d).getByRole('button', { name: 'Open the merge' }));
    expect(loc().route).toEqual({ screen: 'merge' });
  });

  it('takes the branch a stopped pull is on for the one you are on, not the commit HEAD is detached at (FR-GIT-14)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const stopped = new ValueStore<GitStateView | null>({
      ...services.git.state.get()!,
      branch: null,
      headShortSha: '0ddcc48',
      operation: {
        kind: 'rebase',
        id: 'rebase 5b20d4e 0ddcc48',
        oursLabel: 'origin/docs/deploy-guide',
        theirsLabel: 'docs/deploy-guide',
        startedByGitEdit: true,
        branch: 'docs/deploy-guide',
      },
    });
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read&overlay=merge-start`);
    render(
      <ServicesProvider services={{ ...services, git: { ...services.git, state: stopped } }}>
        <Host />
      </ServicesProvider>,
    );
    await dialog();
    expect(card(/^docs\/deploy-guide/).textContent).toContain("The branch you're on");
    expect(screen.queryByRole('button', { name: /^0ddcc48/ })).toBeNull();
  });

  it('shows why starting failed (lock held by another tool)', async () => {
    const user = userEvent.setup();
    const services = mount();
    services.mock.failNext('merge.start', 'LOCKED', 'index.lock exists');
    const d = await dialog();
    await within(d).findByText('3 pages merge cleanly');
    await user.click(within(d).getByRole('button', { name: 'Start merge' }));
    const alert = await within(d).findByRole('alert');
    expect(alert.textContent).toContain('Another tool is using git.');
    expect(within(d).getByRole('button', { name: 'Start merge' }).hasAttribute('disabled')).toBe(false);
  });

  it('names the assets the merge brings, also while the page tree hides them', async () => {
    const services = mount('', undefined, { mergeAssets: true });
    expect(services.workspace.treeState.get().showAssets).toBe(false);
    const d = await dialog();
    const preview = within(d).getByRole('region', { name: 'Preview' });
    await within(preview).findByText('3 pages and 1 asset merge cleanly');
    expect(within(preview).getByText('Backend services, Incident response, Database failover, escalation.png')).toBeTruthy();
    expect(within(preview).getByText('2 pages and 1 asset need your decision')).toBeTruthy();
    expect(within(preview).getByText('Deploy to production, Glossary, pipeline.png')).toBeTruthy();
  });
});

describe('MergeStart copy helpers', () => {
  const preview = (o: Partial<MergePreviewView>): MergePreviewView => ({
    from: { name: 'main', sha: 'a', shortSha: 'a', isCurrent: false, isProtected: true },
    into: { name: 'x', sha: 'b', shortSha: 'b', isCurrent: true, isProtected: false },
    commitsToBring: 3,
    clean: [],
    conflicted: [],
    upToDate: false,
    intoProtected: false,
    blocked: null,
    workInProgress: { uncommittedChanges: 0 },
    ...o,
  });

  it('pluralizes the notes', () => {
    expect(fromNote(preview({ commitsToBring: 1 }), 'main', 'x')).toBe("1 commit you don't have yet");
    expect(fromNote(preview({}), 'x', 'x')).toBe("The branch you're on");
    expect(workNoteText({ uncommittedChanges: 4 })).toBe('Your 4 uncommitted changes are set aside during the merge and put back afterwards.');
    expect(workNoteText({ uncommittedChanges: 1 })).toBe('Your 1 uncommitted change is set aside during the merge and put back afterwards.');
    expect(workNoteText({ uncommittedChanges: 0 })).toBeNull();
  });

  it('counts pages and assets apart', () => {
    const page = { kind: 'page' as const };
    const asset = { kind: 'asset' as const };
    expect(countPhrase([page, page])).toBe('2 pages');
    expect(countPhrase([asset])).toBe('1 asset');
    expect(countPhrase([page, asset, asset])).toBe('1 page and 2 assets');
  });

  it('picks the primary action', () => {
    expect(primaryAction(null, null)).toEqual({ label: 'Start merge', disabled: true });
    expect(primaryAction(preview({}), null)).toEqual({ label: 'Start merge', disabled: false });
    expect(primaryAction(preview({ upToDate: true }), null).disabled).toBe(true);
    expect(primaryAction(preview({ intoProtected: true }), null)).toEqual({ label: 'Open pull request', disabled: false });
    expect(primaryAction(preview({ blocked: { reason: 'same-branch', message: '' } }), null).disabled).toBe(true);
    expect(primaryAction(preview({ blocked: { reason: 'operation-in-progress', message: '' } }), null)).toEqual({ label: 'Open the merge', disabled: false });
    expect(primaryAction(preview({}), 'start')).toEqual({ label: 'Starting merge…', disabled: true });
  });
});
