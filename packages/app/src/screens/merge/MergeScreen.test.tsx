import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { ServicesProvider } from '../../services/context';
import { createMockServices, type MockAppServices } from '../../services/mock/index';
import type { MergeSessionView } from '../../services/types';
import { parseLocation } from '../../router';
import { CommandLayer } from '../../shell/CommandLayer';
import { MergeScreen } from './MergeScreen';
import { MergeStatusEntry } from './MergeStatusEntry';

// Interaction tests run many react-aria presses; the default 5 s is tight when every project runs in parallel.
vi.setConfig({ testTimeout: 20_000 });

const DEPLOY = 'docs/guides/deploy.md';

function mount(o: { start?: boolean; mergeAssets?: boolean } = {}): MockAppServices {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, mergeAssets: o.mergeAssets === true });
  if (o.start !== false) services.mock.startMergeSession();
  render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <MergeScreen />
    </ServicesProvider>,
  );
  return services;
}

const route = () => parseLocation(location.hash).route;
const status = () => document.querySelector('.ge-mg-result__status')!.textContent;
const side = () => screen.getByRole('region', { name: 'Merge' });
const result = () => screen.getByRole('region', { name: 'Result' });
const steps = (el: HTMLElement) => Array.from(el.querySelectorAll('.ge-mg-after .ge-mg-step__no')).map((n) => n.textContent);

beforeEach(() => history.replaceState(null, '', '#/merge'));
afterEach(() => cleanup());

describe('Merge · resolve conflicts (Merge.md; FR-GIT-07, FR-GIT-14, FR-EDIT-15)', () => {
  it('builds a second tick on the first one while the first is still on its way (Use mine, Use theirs = both)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 150 });
    services.mock.startMergeSession();
    render(
      <ServicesProvider services={services}>
        <CommandLayer />
        <MergeScreen />
      </ServicesProvider>,
    );
    await screen.findByText('Conflict 2 needs a decision', undefined, { timeout: 5000 });
    // Two ticks faster than the service answers (the real services go through the workers and the host).
    fireEvent.click(screen.getByText('Use mine', { selector: '.ge-checkbox__label' }));
    fireEvent.click(screen.getByText('Use theirs', { selector: '.ge-checkbox__label' }));
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · kept both, yours first'), { timeout: 5000 });
  });

  it('shows the board state: progress, page lists, header, panes and the open result', async () => {
    mount();
    await screen.findByText('Conflict 2 needs a decision');
    const panel = side();
    expect(within(panel).getByRole('heading', { name: 'Merge in progress' })).toBeTruthy();
    expect(panel.querySelector('.ge-mg-side__dir')!.textContent).toBe('maindocs/deploy-guide');
    expect(within(panel).getByText('1 of 3 conflicts resolved')).toBeTruthy();
    expect(within(panel).getByRole('progressbar', { name: 'Conflicts resolved' }).getAttribute('aria-valuenow')).toBe('1');
    expect(within(panel).getByText('Needs your decision · 2')).toBeTruthy();
    expect(within(panel).getByText('Merged cleanly · 3')).toBeTruthy();
    expect(within(panel).getAllByText('1 left')).toHaveLength(2);
    expect(
      within(panel)
        .getByRole('link', { name: /Deploy to production/ })
        .getAttribute('aria-current'),
    ).toBe('true');
    expect((within(panel).getByRole('textbox', { name: 'Merge commit message' }) as HTMLTextAreaElement).value).toBe(
      'Merge branch main into docs/deploy-guide',
    );
    expect(within(panel).getByText('Resolve 2 more conflicts to finish.')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Finish merge' }).hasAttribute('disabled')).toBe(true);

    expect(screen.getByText('guides/deploy.md', { selector: '.ge-mg-head__path' })).toBeTruthy();
    expect(screen.getByText('1 of 2 conflicts left')).toBeTruthy();
    expect(screen.getByText('Conflict 2 of 2')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'View' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Mine · docs/deploy-guide' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Theirs · main' })).toBeTruthy();
    const mine = screen.getByRole('group', { name: 'Conflict 2, mine version' });
    expect(Array.from(mine.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['in CI', '8 minutes']);
    const theirs = screen.getByRole('group', { name: 'Conflict 2, theirs version' });
    expect(Array.from(theirs.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['in the release dashboard', '12 minutes']);
    expect(screen.getAllByText('Intro and warning · conflict 1 already resolved')).toHaveLength(3);
    expect(within(result()).getByText(/tick Use mine, Use theirs or both above/)).toBeTruthy();
    expect(steps(result())).toEqual(['2.', '3.']);
    expect(screen.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(true);
  });

  it('ticks mine, then theirs: picked look, summaries, counts and renumbered steps; Ctrl Z / Ctrl Shift Z', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(screen.getByText('Use mine', { selector: '.ge-checkbox__label' }));
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · kept yours'));
    expect(screen.getByRole('group', { name: 'Conflict 2, mine version' }).className).toContain('is-picked');
    expect(screen.getByRole('group', { name: 'Conflict 2, theirs version' }).className).toContain('is-faded');
    expect(screen.getByText('All conflicts resolved')).toBeTruthy();
    expect(within(side()).getByText('2 of 3 conflicts resolved')).toBeTruthy();
    expect(within(side()).getByText('Done')).toBeTruthy();
    expect(steps(result())).toEqual(['3.', '4.']);

    await user.click(screen.getByText('Use theirs', { selector: '.ge-checkbox__label' }));
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · kept both, yours first'));
    expect(steps(result())).toEqual(['4.', '5.']);
    expect(result().querySelectorAll('.ge-mg-resline.is-mine')).toHaveLength(1);
    expect(result().querySelectorAll('.ge-mg-resline.is-theirs')).toHaveLength(1);

    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · kept yours'));
    fireEvent.keyDown(window, { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · kept both, yours first'));
  });

  it('edits a conflict in the inline Markdown editor (Cancel discards, Done is "your own text"), Reset reopens it', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(within(result()).getByRole('button', { name: 'Edit' }));
    const box = screen.getByRole('textbox', { name: 'Result for conflict 2' }) as HTMLTextAreaElement;
    expect(box.value).toBe(
      '2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.\n3. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.',
    );
    expect(status()).toBe('Editing conflict 2');
    await user.click(within(result()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Result for conflict 2' })).toBeNull();
    expect(status()).toBe('Conflict 2 needs a decision');

    await user.click(within(result()).getByRole('button', { name: 'Edit' }));
    const again = screen.getByRole('textbox', { name: 'Result for conflict 2' });
    await user.clear(again);
    await user.paste('2. Watch the job in CI.');
    await user.click(within(result()).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(status()).toBe('Conflict 2 resolved · your own text'));
    expect(result().querySelector('.ge-mg-resline.is-edited')!.textContent).toContain('Watch the job in CI.');
    // An own edit unticks both versions.
    expect(screen.getAllByRole('checkbox').every((c) => !(c as HTMLInputElement).checked)).toBe(true);

    await user.click(within(result()).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(status()).toBe('Conflict 2 needs a decision'));
  });

  // Regression (NFR-11): the inline editor unmounted with the focused textarea or button, and the focus fell back to
  // the page body in the middle of a merge.
  it.each([
    ['Escape', '{Escape}', 'Conflict 2 needs a decision'],
    ['Ctrl+Enter', '{Control>}{Enter}{/Control}', 'Conflict 2 resolved · your own text'],
    ['Cancel', 'Cancel', 'Conflict 2 needs a decision'],
    ['Done', 'Done', 'Conflict 2 resolved · your own text'],
  ])('leaving the inline editor with %s puts the focus back on the conflict’s Edit button', async (_name, keys, expected) => {
    const user = userEvent.setup();
    mount();
    await screen.findByText('Conflict 2 needs a decision');
    act(() => within(result()).getByRole('button', { name: 'Edit' }).focus());
    await user.keyboard('{Enter}');
    const box = await screen.findByRole('textbox', { name: 'Result for conflict 2' });
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.type(box, ' x');
    if (keys.startsWith('{')) await user.keyboard(keys);
    else {
      act(() => within(result()).getByRole('button', { name: keys }).focus());
      await user.keyboard('{Enter}');
    }
    await waitFor(() => expect(status()).toBe(expected));
    await waitFor(() => expect(document.activeElement).toBe(within(result()).getByRole('button', { name: 'Edit' })));
  });

  it('Source view: fold rows, the pick row and numbered lines with the side tints', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(screen.getByRole('button', { name: 'Source' }));
    const mine = screen.getByRole('region', { name: 'Mine · docs/deploy-guide' });
    expect(within(mine).getByText(/^Lines 1–\d+ · conflict 1 already resolved$/)).toBeTruthy();
    expect(within(mine).getByText('5 unchanged lines')).toBeTruthy();
    expect(mine.querySelector('.ge-mg-line.is-mine')!.textContent).toContain('2. Watch the **deploy-staging** job in CI.');
    expect(within(result()).getByText('Conflict 2 · choose a version above')).toBeTruthy();
  });

  it('moves between conflicts and pages; finishing commits and leaves the resolver', async () => {
    const user = userEvent.setup();
    const services = mount();
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(screen.getByRole('button', { name: 'Previous conflict' }));
    await screen.findByText('Conflict 1 resolved · kept yours');
    expect(screen.getByRole('button', { name: 'Previous conflict' }).hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Next conflict' }));
    await user.click(screen.getByRole('button', { name: 'Next conflict' }));
    await screen.findByText('Glossary', { selector: '.ge-mg-head__name' });
    expect(screen.getByText('Conflict 1 of 1')).toBeTruthy();
    await user.click(screen.getByText('Use theirs', { selector: '.ge-checkbox__label' }));
    await waitFor(() => expect(status()).toBe('Conflict 1 resolved · kept the version from main'));
    await user.click(within(side()).getByRole('link', { name: /Deploy to production/ }));
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(screen.getByText('Use mine', { selector: '.ge-checkbox__label' }));
    await waitFor(() => expect(within(side()).getByText('Ready. Finishing creates the merge commit.')).toBeTruthy());
    const finish = within(side()).getByRole('button', { name: 'Finish merge' });
    expect(finish.hasAttribute('disabled')).toBe(false);
    await user.click(finish);
    await waitFor(() => expect(services.merge.session.get()).toBeNull());
    await waitFor(() => expect(route()).toEqual({ screen: 'page', path: DEPLOY }));
  });

  it('shows hook and lock failures with guided actions; Try again retries', async () => {
    const user = userEvent.setup();
    const services = mount();
    await screen.findByText('Conflict 2 needs a decision');
    await services.merge.resolve(DEPLOY, 'deploy-2', { kind: 'mine' });
    await services.merge.resolve('docs/glossary.md', 'glossary-1', { kind: 'theirs' });
    await waitFor(() => expect(within(side()).getByRole('button', { name: 'Finish merge' }).hasAttribute('disabled')).toBe(false));
    services.mock.failNext('merge.finish', 'HOOK_FAILED', 'The pre-commit hook exited with code 1.');
    await user.click(within(side()).getByRole('button', { name: 'Finish merge' }));
    const alert = await within(side()).findByRole('alert');
    expect(alert.textContent).toContain('A git hook stopped the commit');
    expect(alert.textContent).toContain('The pre-commit hook exited with code 1.');
    expect(services.merge.session.get()).not.toBeNull();

    services.mock.failNext('merge.finish', 'LOCKED', 'index.lock exists');
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(within(side()).getByRole('alert').textContent).toContain('Another tool is using git'));
    await user.click(within(within(side()).getByRole('alert')).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(services.merge.session.get()).toBeNull());
  });

  it('Cancel aborts the merge and goes back to the page; Pages leaves it open', async () => {
    const user = userEvent.setup();
    const services = mount();
    await screen.findByText('Conflict 2 needs a decision');
    await user.click(within(side()).getByRole('button', { name: 'Pages' }));
    expect(route()).toEqual({ screen: 'page', path: DEPLOY });
    expect(services.merge.session.get()).not.toBeNull();
    history.replaceState(null, '', '#/merge');
    await user.click(within(side()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(services.merge.session.get()).toBeNull());
    expect(route()).toEqual({ screen: 'page', path: DEPLOY });
  });

  it('without a merge: says so and offers to start one', async () => {
    const user = userEvent.setup();
    mount({ start: false });
    expect(screen.getByRole('heading', { name: 'No merge in progress' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Merge branches…' }));
    expect(parseLocation(location.hash).overlay).toBe('merge-start');
  });
});

describe('Merge with assets (not on the board; the page tree hides assets by default)', () => {
  it('lists cleanly merged assets under their page and opens that page', async () => {
    const user = userEvent.setup();
    const services = mount({ mergeAssets: true });
    expect(services.workspace.treeState.get().showAssets).toBe(false);
    await screen.findByText('Conflict 2 needs a decision');
    const panel = side();
    expect(within(panel).getByText('Merged cleanly · 4')).toBeTruthy();
    const asset = within(panel).getByRole('link', { name: /escalation\.png/ });
    expect(asset.textContent).toContain('runbooks/incident-response.assets/');
    await user.click(asset);
    expect(route()).toEqual({ screen: 'page', path: 'docs/runbooks/incident-response.md' });
  });

  it('shows a conflicted asset with both versions and keeps one as a whole (undo, reset)', async () => {
    const user = userEvent.setup();
    mount({ mergeAssets: true });
    await screen.findByText('Conflict 2 needs a decision');
    const panel = side();
    expect(within(panel).getByText('Needs your decision · 3')).toBeTruthy();
    expect(within(panel).getByText('1 of 4 conflicts resolved')).toBeTruthy();
    const row = within(panel).getByRole('link', { name: /pipeline\.png/ });
    expect(row.textContent).toContain('Choose a version');
    await user.click(row);
    const view = await screen.findByTestId('merge-file-conflict');
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(within(view).getByText('guides/deploy.assets/pipeline.png', { selector: '.ge-mg-head__path' })).toBeTruthy();
    expect(status()).toBe('Choose which version to keep');
    expect(within(view).getByRole('img', { name: 'pipeline.png on docs/deploy-guide' })).toBeTruthy();
    expect(within(view).getByRole('img', { name: 'pipeline.png on main' })).toBeTruthy();

    await user.click(within(view).getByRole('button', { name: 'Use theirs' }));
    await waitFor(() => expect(status()).toBe('Resolved · uses the version from main'));
    expect(within(panel).getByText('2 of 4 conflicts resolved')).toBeTruthy();
    expect(row.textContent).toContain('Done');
    await user.click(within(view).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(status()).toBe('Choose which version to keep'));
    await user.click(within(view).getByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(status()).toBe('Resolved · keeps the version from docs/deploy-guide'));
    await user.click(within(view).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(status()).toBe('Choose which version to keep'));
    expect(within(panel).getByText('1 of 4 conflicts resolved')).toBeTruthy();
  });
});

describe('a pull that stopped at one of your commits (a rebase; FR-GIT-14)', () => {
  /** The mock's merge session as a rebase GitEdit's pull left behind. */
  function rebaseSession(services: MockAppServices) {
    services.mock.startMergeSession();
    const base = services.merge.session.get()!;
    const session = new ValueStore<MergeSessionView | null>({
      ...base,
      kind: 'rebase',
      step: { current: 1, total: 2 },
      from: 'origin/main',
      into: 'main',
      message: 'docs: tighten the rollback steps\n\nSigned-off-by: Maria',
    });
    Object.defineProperty(services.merge, 'session', { value: session });
    return session;
  }

  it('reads "Pull in progress" and "Finish pull", and says where the commits go instead of the message field', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    rebaseSession(services);
    render(
      <ServicesProvider services={services}>
        <CommandLayer />
        <MergeScreen />
      </ServicesProvider>,
    );
    const panel = await screen.findByRole('region', { name: 'Pull' });
    expect(within(panel).getByRole('heading', { name: 'Pull in progress' })).toBeTruthy();
    expect(panel.querySelector('.ge-mg-side__dir')!.textContent).toBe('origin/mainmain');
    expect(within(panel).queryByRole('textbox', { name: 'Merge commit message' })).toBeNull();
    expect(screen.getByTestId('merge-rebase-note').textContent).toBe(
      'Your commits go on top of origin/main one at a time (1 of 2). This one is “docs: tighten the rollback steps”; it keeps its message.',
    );
    expect(within(panel).getByRole('button', { name: 'Finish pull' })).toBeTruthy();
    expect(within(panel).getByRole('form', { name: 'Finish pull' })).toBeTruthy();
  });

  it('shows "Pulling origin/main" in the status bar', () => {
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    rebaseSession(services);
    render(
      <ServicesProvider services={services}>
        <MergeStatusEntry />
      </ServicesProvider>,
    );
    const entry = screen.getByRole('button', { name: 'Pulling origin/main into main, 2 conflicts left. Open the pull' });
    expect(entry.textContent).toBe('Pulling origin/main· 2 conflicts left');
  });
});

describe('MergeStatusEntry (FR-GIT-14: way back into a merge in progress)', () => {
  it('shows "Merging main · n conflicts left" outside the resolver and opens it', async () => {
    const user = userEvent.setup();
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    render(
      <ServicesProvider services={services}>
        <MergeStatusEntry />
      </ServicesProvider>,
    );
    expect(screen.queryByTestId('merge-status-entry')).toBeNull();
    act(() => services.mock.startMergeSession());
    const entry = screen.getByRole('button', { name: 'Merging main into docs/deploy-guide, 2 conflicts left. Open the merge' });
    expect(entry.textContent).toBe('Merging main· 2 conflicts left');
    await user.click(entry);
    expect(route()).toEqual({ screen: 'merge' });
    expect(screen.queryByTestId('merge-status-entry')).toBeNull();
  });
});
