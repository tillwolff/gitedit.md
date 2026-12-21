import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GitEditError, ValueStore } from '@gitedit/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatLocation, parseLocation, useLocation, type Route } from '../../router';
import { ServicesProvider } from '../../services/context';
import { contentWidthPatch } from '../../services/contentWidth';
import { createMockServices, type MockAppServices, type MockOptions } from '../../services/mock/index';
import type { AppServices, GitHubAccountState, GitProgramView, UpdateView } from '../../services/types';
import { App } from '../../App';
import { rememberRouteBeforeSettings, resetSettingsBackTarget } from './backTarget';
import { SettingsScreen } from './SettingsScreen';

/** Renders the Settings screen as App.tsx does: from the route (section, dialog); other screens are stand-ins. */
function Harness() {
  const { route } = useLocation();
  return route.screen === 'settings' ? (
    <SettingsScreen section={route.section ?? null} dialog={route.dialog ?? null} />
  ) : (
    <div data-testid={`at-${route.screen}`} />
  );
}

function go(route: Route) {
  history.replaceState(null, '', formatLocation({ route }));
}

function mount(o: { services?: AppServices; route?: Route; mock?: MockOptions } = {}) {
  const services = o.services ?? createMockServices({ latencyMs: 0, ...o.mock });
  go(o.route ?? { screen: 'settings' });
  render(
    <ServicesProvider services={services}>
      <Harness />
    </ServicesProvider>,
  );
  return services as MockAppServices;
}

const route = () => parseLocation(location.hash).route;
const settingsOf = (s: AppServices) => s.settings.value.get();
const nav = () => screen.getByRole('navigation', { name: 'Settings sections' });
const segment = (group: string, name: string) => within(screen.getByRole('group', { name: group })).getByRole('button', { name });
const pressed = (group: string) =>
  within(screen.getByRole('group', { name: group }))
    .getAllByRole('button')
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent);
const toggle = (name: string) => screen.getByRole('switch', { name }) as HTMLInputElement;

beforeEach(() => resetSettingsBackTarget());
afterEach(() => cleanup());

describe('Settings: frame (Settings board)', () => {
  it('has the header with Back, the title, the section list, the footnote and Reset', () => {
    mount();
    const back = screen.getByRole('button', { name: 'Back' });
    const header = back.closest('header')!;
    expect(header.className).toContain('ge-titlebar');
    expect(header.className).toContain('ge-titlebar--end');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
    expect(
      within(nav())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Appearance',
      'Pages and editing',
      'Spelling',
      'Checks',
      'Changes and compare',
      'Diagrams',
      'Git',
      'Accounts',
      'AI',
      'Updates',
      'Version and release notes',
    ]);
    expect(
      screen.getByText('Changes apply at once and stay on this computer. Only the files marked Shared in the repository, under Checks, reach everyone else.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset all settings…' }).getAttribute('aria-haspopup')).toBe('dialog');
  });

  it('shows Appearance first and marks it as the current section', () => {
    mount();
    expect(within(nav()).getByRole('button', { name: 'Appearance' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav()).getByRole('button', { name: 'Git' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
    expect(screen.getByText('How GitEdit looks. On this computer, for every repository.')).toBeTruthy();
  });

  it('puts the section in the URL and shows it (no history entry)', async () => {
    const user = userEvent.setup();
    mount();
    const length = history.length;
    await user.click(within(nav()).getByRole('button', { name: 'Git' }));
    expect(route()).toEqual({ screen: 'settings', section: 'git' });
    expect(history.length).toBe(length);
    expect(screen.getByRole('heading', { level: 2, name: 'Git' })).toBeTruthy();
    expect(within(nav()).getByRole('button', { name: 'Git' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav()).getByRole('button', { name: 'Appearance' }).getAttribute('aria-current')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Appearance' })).toBeNull();
  });

  it('opens the section of the URL, and Spelling under a dialog', () => {
    mount({ route: { screen: 'settings', section: 'diagrams' } });
    expect(screen.getByRole('region', { name: 'Diagrams' })).toBeTruthy();
    cleanup();
    mount({ route: { screen: 'settings', section: 'git', dialog: 'words' } });
    expect(screen.getByRole('region', { name: 'Spelling' })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'My dictionary' })).toBeTruthy();
  });

  it('moves through the section list with the keyboard', async () => {
    const user = userEvent.setup();
    mount();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back' }));
    await user.tab();
    expect(document.activeElement).toBe(within(nav()).getByRole('button', { name: 'Appearance' }));
    await user.tab();
    await user.keyboard('{Enter}');
    expect(route()).toEqual({ screen: 'settings', section: 'editing' });
    expect(document.activeElement).toBe(within(nav()).getByRole('button', { name: 'Pages and editing' }));
  });
});

describe('Settings: Back', () => {
  it('goes to Welcome without a repository', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(route()).toEqual({ screen: 'welcome' });
  });

  it('goes back to the page it was opened from while the repository is open', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ latencyMs: 0, startWithRepository: true });
    rememberRouteBeforeSettings({ screen: 'page', path: 'docs/guides/testing.md', anchor: 'unit-tests' }, services.repositories.current.get()!.id);
    mount({ services });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(route()).toEqual({ screen: 'page', path: 'docs/guides/testing.md', anchor: 'unit-tests' });
  });

  it('goes to the most recent page when Settings was opened directly with a repository open', async () => {
    const user = userEvent.setup();
    const services = mount({ mock: { startWithRepository: true } });
    const recent = services.search.recentPages.get()[0]!;
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(route()).toEqual({ screen: 'page', path: recent.path });
  });

  it('goes to the repository’s home page when no page is known (no recent pages)', async () => {
    const user = userEvent.setup();
    const mock = createMockServices({ latencyMs: 0, startWithRepository: true });
    const services: AppServices = { ...mock, search: { ...mock.search, recentPages: new ValueStore<readonly { title: string; path: string }[]>([]) } };
    mount({ services });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    const root = mock.workspace.tree.get()!;
    expect(route()).toEqual({ screen: 'page', path: root.nodes.get(root.rootId)!.pagePath });
    expect(route()).toEqual({ screen: 'page', path: 'docs/README.md' });
  });

  it('says what Back does on hover and focus', async () => {
    const user = userEvent.setup();
    mount();
    await user.tab();
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Press to go back'));
  });
});

describe('Settings: Appearance', () => {
  it('changes the theme, the text size and the page width at once', async () => {
    const user = userEvent.setup();
    const s = mount();
    expect(pressed('Theme')).toEqual(['Follow the system']);
    expect(pressed('Text size')).toEqual(['100%']);
    expect(pressed('Page width')).toEqual(['Default']);
    await user.click(segment('Theme', 'Dark'));
    expect(settingsOf(s).theme).toBe('dark');
    expect(pressed('Theme')).toEqual(['Dark']);
    await user.click(segment('Text size', '125%'));
    expect(settingsOf(s).fontScale).toBe(125);
    await user.click(segment('Text size', '90%'));
    expect(settingsOf(s).fontScale).toBe(90);
    await user.click(segment('Page width', 'Full width'));
    expect(settingsOf(s).contentWidth).toBe(2000);
    expect(pressed('Page width')).toEqual(['Full width']);
    expect(screen.getByTestId('settings-page-width-now').textContent).toContain('Now: as wide as the window allows');
    // Custom before any width was dragged: the Wide of earlier versions.
    await user.click(segment('Page width', 'Custom'));
    expect(settingsOf(s).contentWidth).toBe(880);
    expect(pressed('Page width')).toEqual(['Custom']);
  });

  it('Custom is the width dragged on a page, and comes back after Default (#180)', async () => {
    const user = userEvent.setup();
    const s = mount();
    // What the page width dividers store when a drag ends.
    await act(() => s.settings.update(contentWidthPatch(1040)));
    expect(pressed('Page width')).toEqual(['Custom']);
    await user.click(segment('Page width', 'Default'));
    expect(settingsOf(s).contentWidth).toBe(680);
    await user.click(segment('Page width', 'Custom'));
    expect(settingsOf(s).contentWidth).toBe(1040);
    // Pressed again while Custom, it keeps the width.
    await user.click(segment('Page width', 'Custom'));
    expect(settingsOf(s).contentWidth).toBe(1040);
    // A drag back to Default or Full width is no custom width: Custom keeps the last one.
    await act(() => s.settings.update(contentWidthPatch(2000)));
    expect(pressed('Page width')).toEqual(['Full width']);
    expect(settingsOf(s).contentWidthCustom).toBe(1040);
  });

  it('shows the page width set now and resets it to the default (#180)', async () => {
    const user = userEvent.setup();
    const s = mount();
    const now = () => screen.getByTestId('settings-page-width-now');
    const reset = () => within(now()).getByRole('button', { name: 'Reset to default' });
    expect(now().textContent).toContain('Now: 680 px (default)');
    expect(reset().hasAttribute('disabled') || reset().getAttribute('aria-disabled') === 'true').toBe(true);
    // A width dragged on the page is Custom and shown here.
    await act(() => s.settings.update(contentWidthPatch(1040)));
    expect(pressed('Page width')).toEqual(['Custom']);
    expect(now().textContent).toContain('Now: 1040 px');
    await user.click(reset());
    expect(settingsOf(s).contentWidth).toBe(680);
    expect(pressed('Page width')).toEqual(['Default']);
    expect(now().textContent).toContain('Now: 680 px (default)');
  });

  it('shows a setting that could not be saved, until dismissed', async () => {
    const user = userEvent.setup();
    const s = mount();
    s.mock.failNext('settings.update', 'IO_ERROR', 'The disk is full.');
    await user.click(segment('Theme', 'Light'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The file could not be written');
    expect(settingsOf(s).theme).toBe('system');
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Settings: Pages and editing', () => {
  beforeEach(() => go({ screen: 'settings', section: 'editing' }));

  it('switches Read or Edit, the tree labels, preview and remote images', async () => {
    const user = userEvent.setup();
    const s = mount({ route: { screen: 'settings', section: 'editing' } });
    expect(pressed('Read or Edit')).toEqual(['Read']);
    await user.click(segment('Read or Edit', 'Edit'));
    expect(settingsOf(s).pageMode).toBe('edit');
    expect(pressed('Labels in the page tree')).toEqual(['As the repository sets']);
    await user.click(segment('Labels in the page tree', 'File names'));
    expect(settingsOf(s).treeLabels).toBe('filename');
    await user.click(segment('Labels in the page tree', 'Page titles'));
    expect(settingsOf(s).treeLabels).toBe('title');
    await user.click(segment('Labels in the page tree', 'As the repository sets'));
    expect(settingsOf(s).treeLabels).toBeNull();
    expect(toggle('Preview next to Markdown source').checked).toBe(true);
    await user.click(toggle('Preview next to Markdown source'));
    expect(settingsOf(s).sourceSplit).toBe(false);
    expect(toggle('Preview next to Markdown source').checked).toBe(false);
    await user.click(segment('Images from other websites', 'Click to load'));
    expect(settingsOf(s).remoteImages).toBe('click-to-load');
  });

  it('has no save setting: every edit is saved as you type, and a commit keeps a version (D-36)', () => {
    mount({ route: { screen: 'settings', section: 'editing' } });
    expect(screen.queryByRole('switch', { name: 'Save automatically' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Autosave delay' })).toBeNull();
    expect(document.body.textContent).toContain('GitEdit saves every edit to the files as you type; commit in Changes to keep a version.');
  });
});

describe('Settings: Changes and compare, Diagrams', () => {
  it('changes the diff settings shared with Changes, Compare and History', async () => {
    const user = userEvent.setup();
    const s = mount({ route: { screen: 'settings', section: 'changes' } });
    await user.click(segment('Show differences as', 'Source'));
    expect(settingsOf(s).diff.view).toBe('source');
    await user.click(segment('Layout', 'Side by side'));
    expect(settingsOf(s).diff.layout).toBe('split');
    await user.click(toggle('Ignore whitespace changes'));
    expect(settingsOf(s).diff.ignoreWhitespace).toBe(true);
    await user.click(segment('Files in Compare', 'Folders'));
    expect(settingsOf(s).diff).toEqual({
      view: 'source',
      layout: 'split',
      ignoreWhitespace: true,
      compareFileView: 'tree',
      changesFileView: 'list',
      changesLabels: 'title',
    });
  });

  it('chooses the diagram image page and the editor preload', async () => {
    const user = userEvent.setup();
    const s = mount({ route: { screen: 'settings', section: 'diagrams' } });
    const select = screen.getByRole('button', { name: /Diagram images show/ });
    expect(select.textContent).toContain('The repository’s choice (usually the first page)');
    await user.click(select);
    await user.click(await screen.findByRole('option', { name: 'The page open when saving' }));
    expect(settingsOf(s).diagramImagePage).toBe('current');
    expect(toggle('Prepare the diagram editor after start-up').checked).toBe(true);
    await user.click(toggle('Prepare the diagram editor after start-up'));
    expect(settingsOf(s).diagramEditorPreload).toBe(false);
  });
});

describe('Settings: Spelling', () => {
  const spelling: Route = { screen: 'settings', section: 'spelling' };

  it('turns spelling off and hides the languages', async () => {
    const user = userEvent.setup();
    const s = mount({ route: spelling });
    expect(screen.getByRole('group', { name: 'Default languages' })).toBeTruthy();
    await user.click(toggle('Check spelling'));
    expect(settingsOf(s).spellcheck).toEqual({ enabled: false, languages: ['en-US'] });
    expect(screen.queryByRole('group', { name: 'Default languages' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit words…' })).toBeTruthy();
  });

  it('turns grammar on and off (off by default)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: spelling });
    expect(settingsOf(s).grammar).toEqual({ enabled: false });
    expect(screen.getByText(/English pages only/)).toBeTruthy();
    await user.click(toggle('Check grammar and style'));
    expect(settingsOf(s).grammar).toEqual({ enabled: true });
    await user.click(toggle('Check grammar and style'));
    expect(settingsOf(s).grammar).toEqual({ enabled: false });
  });

  it('turns the checks while typing on and off (off by default)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: spelling });
    expect(settingsOf(s).checksWhileTyping).toBe(false);
    expect(screen.getByText(/a moment after you stop typing/)).toBeTruthy();
    await user.click(toggle('Check while typing'));
    expect(settingsOf(s).checksWhileTyping).toBe(true);
    await user.click(toggle('Check while typing'));
    expect(settingsOf(s).checksWhileTyping).toBe(false);
  });

  it('shows the languages as chips by name and removes one', async () => {
    const user = userEvent.setup();
    const s = mount({ route: spelling });
    await s.settings.update({ spellcheck: { enabled: true, languages: ['en-US', 'de-DE', 'xx-YY'] } });
    const chips = await screen.findAllByRole('button', { name: /^Remove / });
    expect(chips.map((b) => b.getAttribute('aria-label'))).toEqual(['Remove English (US)', 'Remove German (Germany)', 'Remove xx-YY']);
    await user.click(screen.getByRole('button', { name: 'Remove German (Germany)' }));
    expect(settingsOf(s).spellcheck.languages).toEqual(['en-US', 'xx-YY']);
    // The focus moves to the remove button now in its place.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove xx-YY' })));
    await user.click(screen.getByRole('button', { name: 'Remove xx-YY' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add language…' })));
    await user.click(screen.getByRole('button', { name: 'Remove English (US)' }));
    expect(settingsOf(s).spellcheck.languages).toEqual([]);
    expect(screen.getByText('With no default language, spelling is checked only on pages and in repositories that set one.')).toBeTruthy();
    expect(screen.getByText('A dictionary is downloaded once per language, then spelling works offline.')).toBeTruthy();
  });

  it('counts the words of my dictionary', async () => {
    const s = mount({ route: spelling });
    expect(screen.getByText('0 words')).toBeTruthy();
    await act(() => s.checks.setPersonalWords(['Kubernetes']));
    expect(screen.getByText('1 word')).toBeTruthy();
    await act(() => s.checks.setPersonalWords(['Kubernetes', 'Grafana']));
    expect(screen.getByText('2 words')).toBeTruthy();
  });
});

describe('Settings: Add a spelling language', () => {
  const dialogRoute: Route = { screen: 'settings', section: 'spelling', dialog: 'add-language' };
  const row = (name: string) => screen.getByText(name, { selector: '.ge-settings-langs__name' }).closest('li')!;

  it('opens from "Add language…" with its address and closes back to Spelling', async () => {
    const user = userEvent.setup();
    mount({ route: { screen: 'settings', section: 'spelling' } });
    await user.click(screen.getByRole('button', { name: 'Add language…' }));
    expect(route()).toEqual(dialogRoute);
    const dialog = screen.getByRole('dialog', { name: 'Add a spelling language' });
    expect(within(dialog).getByText('Dictionaries are downloaded once from a pinned list and checked before use. Spelling then works offline.')).toBeTruthy();
    // The header's close button and the footer's Close both close it.
    expect(within(dialog).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    await user.click(within(dialog).getAllByRole('button', { name: 'Close' })[1]!);
    expect(route()).toEqual({ screen: 'settings', section: 'spelling' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('lists the catalogue with sizes and licences; English (US) is built in and in use', () => {
    const s = mount({ route: dialogRoute });
    const list = screen.getByRole('list', { name: 'Spelling languages' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(s.checks.dictionaries.get().length);
    expect(row('English (US)').textContent).toContain('MIT AND BSD');
    expect(row('English (US)').textContent).not.toContain('(MIT AND BSD)');
    expect(row('English (US)').textContent).toMatch(/\d+ KB/);
    expect(within(row('English (US)')).queryByRole('button')).toBeNull();
    expect(row('English (US)').textContent).toContain('Built in, in use');
    expect(within(row('German (Germany)')).getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(row('German (Germany)').textContent).toMatch(/1\.\d MB/);
  });

  it('filters by name and tag, and says when nothing matches', async () => {
    const user = userEvent.setup();
    mount({ route: dialogRoute });
    const filter = screen.getByRole('searchbox', { name: 'Filter languages' });
    await user.type(filter, 'germ');
    expect(
      within(screen.getByRole('list', { name: 'Spelling languages' }))
        .getAllByRole('listitem')
        .map((li) => li.querySelector('.ge-settings-langs__name')!.textContent),
    ).toEqual(['German (Germany)', 'German (Austria)', 'German (Switzerland)']);
    await user.clear(filter);
    await user.type(filter, 'pt-br');
    expect(screen.getByText('Portuguese (Brazil)')).toBeTruthy();
    await user.clear(filter);
    await user.type(filter, 'zzz');
    expect(screen.getByText('No language matches “zzz”.')).toBeTruthy();
  });

  it('downloads a language with progress, then adds it', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute, mock: { latencyMs: 10 } });
    const install = vi.spyOn(s.checks, 'installDictionary');
    await user.click(within(row('German (Germany)')).getByRole('button', { name: 'Download' }));
    expect(install).toHaveBeenCalledWith('de-DE');
    expect(await within(row('German (Germany)')).findByRole('progressbar', { name: 'Downloading German (Germany)' })).toBeTruthy();
    expect(row('German (Germany)').textContent).toContain('Downloading…');
    expect(within(row('German (Germany)')).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    await waitFor(() => expect(settingsOf(s).spellcheck.languages).toEqual(['en-US', 'de-DE']));
    await waitFor(() => expect(row('German (Germany)').textContent).toContain('Installed, in use'));
    expect(within(row('German (Germany)')).queryByRole('button')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('German (Germany) downloaded and added to your default languages.');
    // The chip shows behind the dialog.
    expect(screen.getByRole('button', { name: 'Remove German (Germany)', hidden: true })).toBeTruthy();
  });

  it('adds an installed language that is not in use', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    await act(() => s.checks.installDictionary('de-AT').result);
    expect(row('German (Austria)').textContent).toContain('Installed');
    await user.click(within(row('German (Austria)')).getByRole('button', { name: 'Add' }));
    expect(settingsOf(s).spellcheck.languages).toEqual(['en-US', 'de-AT']);
    await waitFor(() => expect(within(row('German (Austria)')).queryByRole('button')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Filter languages' }));
  });

  it('cancels a download: nothing is added, the row offers Download again', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute, mock: { latencyMs: 40 } });
    await user.click(within(row('French')).getByRole('button', { name: 'Download' }));
    const cancel = await within(row('French')).findByRole('button', { name: 'Cancel' });
    await user.click(cancel);
    await waitFor(() => expect(within(row('French')).getByRole('button', { name: 'Download' })).toBeTruthy());
    expect(settingsOf(s).spellcheck.languages).toEqual(['en-US']);
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'fr')?.installed).toBe(false);
  });

  it('shows a failed download with Retry, and Retry downloads it', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    s.mock.failNext('checks.installDictionary', 'NETWORK', 'offline');
    await user.click(within(row('Dutch')).getByRole('button', { name: 'Download' }));
    const alert = await within(row('Dutch')).findByRole('alert');
    expect(alert.textContent).toBe('The download failed. Check the connection and try again.');
    expect(settingsOf(s).spellcheck.languages).toEqual(['en-US']);
    await user.click(within(row('Dutch')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(settingsOf(s).spellcheck.languages).toEqual(['en-US', 'nl']));
    await waitFor(() => expect(within(row('Dutch')).queryByRole('alert')).toBeNull());
  });

  it('keeps a download going when the dialog closes and shows it again when it opens', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute, mock: { latencyMs: 30 } });
    await user.click(within(row('Swedish')).getByRole('button', { name: 'Download' }));
    await user.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Add language…' }));
    expect(await within(row('Swedish')).findByRole('progressbar')).toBeTruthy();
    await waitFor(() => expect(settingsOf(s).spellcheck.languages).toEqual(['en-US', 'sv']));
  });
});

describe('Settings: My dictionary', () => {
  const dialogRoute: Route = { screen: 'settings', section: 'spelling', dialog: 'words' };
  const words = () =>
    within(screen.getByRole('list', { name: 'Words in my dictionary' }))
      .queryAllByRole('listitem')
      .map((li) => li.querySelector('.ge-settings-words__word')?.textContent ?? li.textContent);

  it('opens from "Edit words…" with the empty state, focus in the field', async () => {
    const user = userEvent.setup();
    mount({ route: { screen: 'settings', section: 'spelling' } });
    const focused: Element[] = [];
    const onFocus = (e: FocusEvent) => focused.push(e.target as Element);
    document.addEventListener('focusin', onFocus);
    screen.getByRole('button', { name: 'Edit words…' }).focus();
    await user.keyboard('{Enter}');
    document.removeEventListener('focusin', onFocus);
    expect(route()).toEqual(dialogRoute);
    const dialog = screen.getByRole('dialog', { name: 'My dictionary' });
    expect(within(dialog).getByText('No words yet. Words you add while checking spelling show up here.')).toBeTruthy();
    // The field takes the focus as the dialog opens. (happy-dom then lets react-aria move it to the dialog itself:
    // its isFocusWithin check fails there; Chromium keeps it in the field, see apps/e2e/tests/web/settings.spec.ts.)
    expect(focused.find((el) => dialog.contains(el))).toBe(within(dialog).getByRole('textbox', { name: 'Word to add' }));
    expect(within(dialog).getByRole('button', { name: 'Add word' }).hasAttribute('disabled')).toBe(true);
  });

  it('adds words with Enter and the button, sorted, and counts them', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    const field = screen.getByRole('textbox', { name: 'Word to add' });
    await user.type(field, 'Kubernetes{Enter}');
    await waitFor(() => expect(words()).toEqual(['Kubernetes']));
    expect((field as HTMLInputElement).value).toBe('');
    await user.type(field, '  Grafana ');
    await user.click(screen.getByRole('button', { name: 'Add word' }));
    await waitFor(() => expect(words()).toEqual(['Grafana', 'Kubernetes']));
    expect(s.checks.personalWords.get()).toEqual(['Grafana', 'Kubernetes']);
    expect(within(screen.getByRole('dialog')).getByText('2 words')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('“Grafana” added.');
  });

  it('refuses spaces and duplicates with a message', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    await act(() => s.checks.setPersonalWords(['Kubernetes']));
    const field = screen.getByRole('textbox', { name: 'Word to add' });
    await user.type(field, 'two words');
    expect(screen.getByText('Enter one word, without spaces.')).toBeTruthy();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('button', { name: 'Add word' }).hasAttribute('disabled')).toBe(true);
    await user.keyboard('{Enter}');
    expect(s.checks.personalWords.get()).toEqual(['Kubernetes']);
    await user.clear(field);
    await user.type(field, 'Kubernetes');
    expect(screen.getByText('“Kubernetes” is already in your dictionary.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add word' }).hasAttribute('disabled')).toBe(true);
    await user.clear(field);
    await user.type(field, 'kubernetes');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add word' }).hasAttribute('disabled')).toBe(false);
  });

  it('removes words; the focus goes to the next remove button, then to the field', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    await act(() => s.checks.setPersonalWords(['Grafana', 'Helm', 'Kubernetes']));
    await user.click(screen.getByRole('button', { name: 'Remove Helm' }));
    await waitFor(() => expect(words()).toEqual(['Grafana', 'Kubernetes']));
    expect(s.checks.personalWords.get()).toEqual(['Grafana', 'Kubernetes']);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove Kubernetes' })));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(words()).toEqual(['Grafana']));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove Grafana' })));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Word to add' })));
    expect(s.checks.personalWords.get()).toEqual([]);
  });

  it('shows a failed save in the dialog and keeps the word', async () => {
    const user = userEvent.setup();
    const s = mount({ route: dialogRoute });
    s.mock.failNext('checks.setPersonalWords', 'IO_ERROR', 'The disk is full.');
    const field = screen.getByRole('textbox', { name: 'Word to add' });
    await user.type(field, 'Helm{Enter}');
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toContain('The file could not be written');
    expect((field as HTMLInputElement).value).toBe('Helm');
    expect(s.checks.personalWords.get()).toEqual([]);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(words()).toEqual(['Helm']));
  });
});

describe('Settings: Checks', () => {
  it('says to open a repository when none is open', () => {
    mount({ route: { screen: 'settings', section: 'checks' } });
    expect(screen.getByText('Checks run only when you ask for them.')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toBe('Open a repository to change its checks.');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('switches checking links to other websites for the open repository', async () => {
    const user = userEvent.setup();
    const s = mount({ route: { screen: 'settings', section: 'checks' }, mock: { startWithRepository: true } });
    expect(screen.getByText('acme/platform')).toBeTruthy();
    const sw = toggle('Check links to other websites');
    expect(sw.checked).toBe(false);
    expect(document.getElementById(sw.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Run checks then asks each linked website whether the link still works. Off by default, and only for this repository.',
    );
    await user.click(sw);
    expect(s.checks.externalLinks.get()).toBe(true);
    await waitFor(() => expect(toggle('Check links to other websites').checked).toBe(true));
    expect(screen.getAllByText('Shared in the repository')).toHaveLength(3);
    expect(screen.getByText('This computer')).toBeTruthy();
  });

  it('"Stop commits with a possible secret" writes commit.block of the repository settings file (D-55)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: { screen: 'settings', section: 'checks' }, mock: { startWithRepository: true } });
    const name = 'Stop commits with a possible secret';
    await waitFor(() => expect(toggle(name).disabled).toBe(false));
    expect(toggle(name).checked).toBe(false);
    await user.click(toggle(name));
    await waitFor(() => expect(toggle(name).checked).toBe(true));
    expect(JSON.parse(s.mock.repoFile('.gitedit/checks.json')!)).toEqual({ version: 1, commit: { block: ['safety'] } });
    await user.click(toggle(name));
    await waitFor(() => expect(toggle(name).checked).toBe(false));
    expect(JSON.parse(s.mock.repoFile('.gitedit/checks.json')!)).toEqual({ version: 1, commit: { block: [] } });

    // A list of the repository's own: the switch follows secrets only and leaves the other rules in it.
    s.mock.writeRepoFile('.gitedit/checks.json', '{ "commit": { "block": ["link/broken-internal"] } }\n');
    await waitFor(() => expect(s.checks.files.get()?.config.commitBlock).toEqual(['link/broken-internal']));
    expect(toggle(name).checked).toBe(false);
    await user.click(toggle(name));
    await waitFor(() => expect(toggle(name).checked).toBe(true));
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{ "commit": { "block": ["link/broken-internal", "safety"] } }\n');
    await user.click(toggle(name));
    await waitFor(() => expect(toggle(name).checked).toBe(false));
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{ "commit": { "block": ["link/broken-internal"] } }\n');
  });

  const checksRoute: Route = { screen: 'settings', section: 'checks' };
  const fileLine = (kind: 'config' | 'dictionary') => screen.getByTestId(`settings-checks-${kind}-file`).textContent;
  const rowOf = (title: string) => screen.getByText(title, { selector: '.ge-settings-row__title' }).closest('.ge-settings-row') as HTMLElement;

  it('shows the repository files with the word count and opens them (Settings board)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'valid' } });
    expect(fileLine('config')).toBe('.gitedit/checks.json');
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · 21 words');
    const settings = within(rowOf('Repository settings'));
    const dictionary = within(rowOf('Project dictionary'));
    const open = settings.getByRole('button', { name: 'Open file' });
    await user.click(open);
    await user.click(dictionary.getByRole('button', { name: 'Open file' }));
    expect(s.mock.openedFiles()).toEqual(['.gitedit/checks.json', '.gitedit/dictionary.txt']);
    // Nothing was created or changed.
    expect(s.git.changes.get()?.groups.unstaged.some((e) => e.path.startsWith('.gitedit/'))).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what the buttons do on hover and focus', async () => {
    const user = userEvent.setup();
    mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'valid' } });
    const open = within(rowOf('Repository settings')).getByRole('button', { name: 'Open file' });
    await user.hover(open);
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Press to open .gitedit/checks.json'));
    // The hint names the file: it describes the button while it shows.
    expect(document.getElementById(open.getAttribute('aria-describedby')!)!.textContent).toBe('Press to open .gitedit/checks.json');
    await user.unhover(open);
    await user.hover(within(rowOf('Project dictionary')).getByRole('button', { name: 'Show .gitedit/dictionary.txt in its folder' }));
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Press to show the file in its folder'));
  });

  it('shows a file in its folder', async () => {
    const user = userEvent.setup();
    const s = mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'valid' } });
    const reveal = vi.spyOn(s.system, 'revealInFileManager');
    await user.click(screen.getByRole('button', { name: 'Show .gitedit/checks.json in its folder' }));
    await user.click(screen.getByRole('button', { name: 'Show .gitedit/dictionary.txt in its folder' }));
    expect(reveal.mock.calls).toEqual([['.gitedit/checks.json'], ['.gitedit/dictionary.txt']]);
    s.mock.failNext('system.revealInFileManager', 'UNSUPPORTED', 'This app cannot show files in the file manager.');
    await user.click(screen.getByRole('button', { name: 'Show .gitedit/dictionary.txt in its folder' }));
    const alert = await within(rowOf('Project dictionary')).findByRole('alert');
    expect(alert.textContent).toContain('The file could not be shown');
    expect(alert.textContent).toContain('This app cannot show files in the file manager.');
  });

  it('offers "Create file" for a missing file: the starter file is created, listed in Changes and opened', async () => {
    const user = userEvent.setup();
    const s = mount({ route: checksRoute, mock: { startWithRepository: true } });
    expect(fileLine('config')).toBe('.gitedit/checks.json · Not created yet');
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · Not created yet');
    // A missing file cannot be shown in its folder.
    expect(screen.queryByRole('button', { name: /in its folder$/ })).toBeNull();
    await user.hover(within(rowOf('Project dictionary')).getByRole('button', { name: 'Create file' }));
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Press to create .gitedit/dictionary.txt and open it'));
    await user.click(within(rowOf('Project dictionary')).getByRole('button', { name: 'Create file' }));
    await waitFor(() => expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · 0 words'));
    expect(within(rowOf('Project dictionary')).getByRole('button', { name: 'Open file' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show .gitedit/dictionary.txt in its folder' })).toBeTruthy();
    expect(s.mock.repoFile('.gitedit/dictionary.txt')).toBe('# Project words for spelling checks, one per line\n');
    expect(s.git.changes.get()?.groups.unstaged.find((e) => e.path === '.gitedit/dictionary.txt')).toMatchObject({ status: 'A' });
    expect(s.mock.openedFiles()).toEqual(['.gitedit/dictionary.txt']);
    // The other file is still missing.
    expect(within(rowOf('Repository settings')).getByRole('button', { name: 'Create file' })).toBeTruthy();
    await user.click(within(rowOf('Repository settings')).getByRole('button', { name: 'Create file' }));
    await waitFor(() => expect(fileLine('config')).toBe('.gitedit/checks.json'));
    expect(s.mock.repoFile('.gitedit/checks.json')).toBe('{\n  "version": 1\n}\n');
  });

  it('shows the problems of checks.json in the warning colour, with the first ones as the hint', () => {
    mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'broken' } });
    expect(fileLine('config')).toBe('.gitedit/checks.json · 2 problems in this file');
    const warning = screen.getByTestId('settings-checks-config-problems');
    expect(warning.className).toBe('ge-settings-row__file-warning');
    expect(warning.querySelector('svg')).not.toBeNull();
    const list = screen.getByRole('list', { name: 'Problems in .gitedit/checks.json' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Line 3: Expected a language tag such as "en-US" or "de-DE"; using the default.',
      'Line 4: Expected "off", "error", "warning" or "info"; this setting is ignored.',
    ]);
    // The dictionary is fine: its word count.
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · 21 words');
    expect(screen.queryByTestId('settings-checks-dictionary-problems')).toBeNull();
  });

  it('follows the files as they change: singular counts, invalid JSON, more problems than shown, a deleted file', async () => {
    const s = mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'valid' } });
    act(() => s.mock.writeRepoFile('.gitedit/dictionary.txt', '# ours\nHelm\n'));
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · 1 word');
    act(() => s.mock.writeRepoFile('.gitedit/checks.json', '{ "rules": [ }'));
    expect(fileLine('config')).toBe('.gitedit/checks.json · 1 problem in this file');
    expect(within(screen.getByRole('list', { name: 'Problems in .gitedit/checks.json' })).getByRole('listitem').textContent).toMatch(
      /^Line 1: The file is not valid JSON: .* Using the defaults\.$/,
    );
    act(() =>
      s.mock.writeRepoFile(
        '.gitedit/checks.json',
        '{\n  "language": 1,\n  "version": 2,\n  "rules": { "a": "loud", "b": "off" },\n  "ignore": "docs/**",\n  "spelling": { "ignoreAllCaps": "yes" }\n}\n',
      ),
    );
    const items = within(screen.getByRole('list', { name: 'Problems in .gitedit/checks.json' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(fileLine('config')).toMatch(/^\.gitedit\/checks\.json · \d problems in this file$/);
    const n = Number(/(\d) problems/.exec(fileLine('config')!)![1]);
    expect(n).toBeGreaterThan(3);
    expect(items).toHaveLength(4);
    expect(items[3]).toBe(n - 3 === 1 ? '1 more problem.' : `${n - 3} more problems.`);
    act(() => s.mock.writeRepoFile('.gitedit/checks.json', null));
    expect(fileLine('config')).toBe('.gitedit/checks.json · Not created yet');
    expect(screen.queryByRole('list', { name: 'Problems in .gitedit/checks.json' })).toBeNull();
  });

  it('shows why a file could not be opened under its row, until dismissed', async () => {
    const user = userEvent.setup();
    const s = mount({ route: checksRoute, mock: { startWithRepository: true, seedChecksFiles: 'valid' } });
    s.mock.failNext(
      'checks.openFile',
      'UNSUPPORTED',
      'No app opened .gitedit/checks.json: no app for it. Choose an app for .json files, or show the file in its folder.',
    );
    await user.click(within(rowOf('Repository settings')).getByRole('button', { name: 'Open file' }));
    const alert = await within(rowOf('Repository settings')).findByRole('alert');
    expect(alert.textContent).toContain('The file could not be opened');
    expect(alert.textContent).toContain('Choose an app for .json files, or show the file in its folder.');
    expect(within(rowOf('Project dictionary')).queryByRole('alert')).toBeNull();
    // Dismissed; another failure (a file written meanwhile) shows its guide.
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(within(rowOf('Repository settings')).queryByRole('alert')).toBeNull();
    s.mock.failNext('checks.openFile', 'CONFLICT', '".gitedit/checks.json" already exists.');
    await user.click(within(rowOf('Repository settings')).getByRole('button', { name: 'Open file' }));
    expect((await within(rowOf('Repository settings')).findByRole('alert')).textContent).toContain('The file changed on disk');
    expect(s.mock.openedFiles()).toEqual([]);
  });

  it('waits for the files before offering to open them; shells that cannot open files show only the file', () => {
    const mock = createMockServices({ latencyMs: 0, startWithRepository: true, seedChecksFiles: 'valid' });
    const unknown = new ValueStore(null);
    mount({ services: { ...mock, checks: { ...mock.checks, files: unknown } }, route: checksRoute });
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt');
    for (const b of screen.getAllByRole('button', { name: 'Open file' }))
      expect(b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(screen.queryByRole('button', { name: /in its folder$/ })).toBeNull();
    cleanup();

    const { openFile: _absent, ...withoutOpen } = mock.checks;
    const services: AppServices = {
      ...mock,
      checks: withoutOpen,
      app: { ...mock.app, info: { ...mock.app.info, capabilities: { ...mock.app.info.capabilities, revealInFileManager: false } } },
    };
    mount({ services, route: checksRoute });
    expect(fileLine('dictionary')).toBe('.gitedit/dictionary.txt · 21 words');
    expect(screen.queryByRole('button', { name: /Open file|Create file|in its folder$/ })).toBeNull();
    cleanup();

    // Only showing in the folder: for files that exist.
    mount({ services: { ...mock, checks: withoutOpen }, route: checksRoute });
    expect(screen.getByRole('button', { name: 'Show .gitedit/checks.json in its folder' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Open file|Create file/ })).toBeNull();
  });
});

describe('Settings: Git', () => {
  const git = { screen: 'settings', section: 'git' } as const;
  const path = () => screen.getByTestId('settings-git-path').textContent;
  const status = () => screen.queryByTestId('settings-git-status')?.textContent ?? null;
  const automatic = () => screen.queryByRole('button', { name: 'Use the git found automatically' });
  /** A file named like git on the mock's OS (`git.exe` on Windows). */
  const gitFile = (s: AppServices, dir: string) => (s.app.info.os === 'win' ? `C:\\${dir}\\git.exe` : `/${dir}/git`);

  it('shows the git found automatically and the minimum version (Settings board)', async () => {
    const s = mount({ route: git });
    expect(screen.getByText('Needs git 2.39 or newer. Choose another one if the found git is too old or not the one you use.')).toBeTruthy();
    expect(screen.getByText('GitEdit runs the git program installed on this computer, for every repository.')).toBeTruthy();
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    expect(path()).toBe(s.app.gitProgram!.state.get()!.inUse!.path);
    expect(path()).toBe(s.app.info.os === 'win' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git');
    expect(screen.getByRole('button', { name: 'Choose…' }).hasAttribute('disabled')).toBe(false);
    expect(automatic()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('chooses a git program ("Chosen by you") and goes back to the one found automatically', async () => {
    const user = userEvent.setup();
    const s = mount({ route: git });
    const chosen = gitFile(s, 'tools');
    s.mock.nextGitProgram({ path: chosen, version: '2.51.0' });
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(status()).toBe('Chosen by you · git 2.51.0'));
    expect(path()).toBe(chosen);
    expect(s.app.gitProgram!.state.get()).toEqual({ inUse: { path: chosen, version: '2.51.0', source: 'chosen', supported: true }, chosenPath: chosen });
    await user.click(automatic()!);
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    expect(automatic()).toBeNull();
    expect(s.app.gitProgram!.state.get()!.chosenPath).toBeNull();
  });

  it('changes nothing when the file dialog is cancelled', async () => {
    const user = userEvent.setup();
    const s = mount({ route: git });
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    s.mock.nextGitProgram(null);
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose…' }).hasAttribute('disabled')).toBe(false));
    expect(status()).toBe('Found automatically · git 2.47.1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refuses a file that is not git, does not run as git or is too old, and says why under the row', async () => {
    const user = userEvent.setup();
    const s = mount({ route: git });
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    const choose = async (pick: { path: string; version: string | null }) => {
      s.mock.nextGitProgram(pick);
      await user.click(screen.getByRole('button', { name: 'Choose…' }));
      return screen.findByRole('alert');
    };

    let alert = await choose({ path: s.app.info.os === 'win' ? 'C:\\Windows\\notepad.exe' : '/usr/bin/vim', version: '9.0' });
    expect(within(alert).getByText('This file cannot be used')).toBeTruthy();
    expect(alert.textContent).toMatch(/“(notepad\.exe|vim)” is not git\. Choose the file named git(\.exe)?\./);
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    alert = await choose({ path: gitFile(s, 'broken'), version: null });
    expect(alert.textContent).toContain('This file cannot be used');
    expect(alert.textContent).toContain(`“${gitFile(s, 'broken')}” could not be run as git.`);

    alert = await choose({ path: gitFile(s, 'old'), version: '2.30.2' });
    // GIT_TOO_OLD keeps the guide's title; the host's sentence names the version.
    expect(within(alert).getByText('git is too old')).toBeTruthy();
    expect(alert.textContent).toContain('This is git 2.30.2. GitEdit needs git 2.39 or newer.');

    // Nothing changed.
    expect(status()).toBe('Found automatically · git 2.47.1');
    expect(s.app.gitProgram!.state.get()!.chosenPath).toBeNull();
    // The next choice clears the notice.
    s.mock.nextGitProgram({ path: gitFile(s, 'tools'), version: '2.51.0' });
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(status()).toBe('Chosen by you · git 2.51.0'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows other failures with their guide (forgetting the chosen git failed)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: git, mock: { gitProgram: 'chosen' } });
    await waitFor(() => expect(status()).toBe('Chosen by you · git 2.51.0'));
    s.mock.failNext('app.gitProgram.resetToAutomatic', 'IO_ERROR', 'The disk is full.');
    await user.click(automatic()!);
    expect((await screen.findByRole('alert')).textContent).toContain('The file could not be written');
    expect(status()).toBe('Chosen by you · git 2.51.0');
  });

  it('warns about a git that is too old or missing, and about a chosen git that cannot be used any more', async () => {
    const user = userEvent.setup();
    mount({ route: git, mock: { gitProgram: 'too-old' } });
    await waitFor(() => expect(status()).toBe('git 2.30.2 is too old. GitEdit needs git 2.39 or newer.'));
    expect(document.querySelector('.ge-settings-git__status--warning')).toBeTruthy();
    cleanup();

    mount({ route: git, mock: { gitProgram: 'missing' } });
    await waitFor(() => expect(path()).toBe('No git found'));
    expect(status()).toBe('git was not found on this computer. Install git 2.39 or newer.');
    cleanup();

    const s = mount({ route: git, mock: { gitProgram: 'chosen-unusable' } });
    const chosenPath = s.app.gitProgram!.state.get()!.chosenPath!;
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    expect(screen.getByTestId('settings-git-unusable').textContent).toBe(
      `The git you chose cannot be used any more (${chosenPath}), so GitEdit uses the one found automatically.`,
    );
    await user.click(automatic()!);
    await waitFor(() => expect(screen.queryByTestId('settings-git-unusable')).toBeNull());
    expect(automatic()).toBeNull();
  });

  it('asks again when the section opens, and copes when the answer fails', async () => {
    const mock = createMockServices({ latencyMs: 0 });
    const state = new ValueStore<GitProgramView | null>(null);
    const refresh = vi.fn(async (): Promise<GitProgramView> => {
      throw new GitEditError('RPC_CLOSED', 'The host process is not running.');
    });
    mount({ route: git, services: { ...mock, app: { ...mock.app, gitProgram: { ...mock.app.gitProgram!, state, refresh } } } });
    expect(path()).toBe('Looking for git…');
    await waitFor(() => expect(path()).toBe('Not known in this window'));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(status()).toBeNull();
  });

  it('is hidden in shells without a git program (web): the section list leaves it out and its URL opens Appearance', () => {
    const mock = createMockServices({ latencyMs: 0 });
    const { gitProgram: _gitProgram, ...app } = mock.app;
    mount({ route: git, services: { ...mock, app } });
    expect(
      within(nav())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      'Appearance',
      'Pages and editing',
      'Spelling',
      'Checks',
      'Changes and compare',
      'Diagrams',
      'Accounts',
      'AI',
      'Updates',
      'Version and release notes',
    ]);
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Git' })).toBeNull();
  });

  it('"Reset all settings…" goes back to the git found automatically', async () => {
    const user = userEvent.setup();
    const s = mount({ route: git, mock: { gitProgram: 'chosen' } });
    await waitFor(() => expect(status()).toBe('Chosen by you · git 2.51.0'));
    await user.click(screen.getByRole('button', { name: 'Reset all settings…' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reset settings' }));
    await waitFor(() => expect(status()).toBe('Found automatically · git 2.47.1'));
    expect(s.app.gitProgram!.state.get()!.chosenPath).toBeNull();
  });
});

describe('Settings: Version and release notes (#183)', () => {
  function show(version: string, web = false) {
    const mock = createMockServices({ latencyMs: 0 });
    const app = {
      ...mock.app,
      info: { ...mock.app.info, version, shell: web ? ('web' as const) : ('desktop' as const) },
      updates: web ? undefined : mock.app.updates,
    };
    return mount({ route: { screen: 'settings', section: 'version' }, services: { ...mock, app } });
  }

  it.each([true, false])('copies the running version and shows only its history, newest first (web %s)', async (web) => {
    const user = userEvent.setup();
    const services = show('0.2.0', web);
    const copy = vi.spyOn(services.system, 'copyText').mockResolvedValue();
    expect(screen.getByText('0.2.0')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Copy version' }));
    expect(copy).toHaveBeenCalledWith('0.2.0');
    expect(await screen.findByText('Version copied.')).toBeTruthy();
    const history = screen.getByRole('region', { name: 'Release notes' });
    expect(history.tabIndex).toBe(0);
    expect(
      within(history)
        .getAllByRole('article')
        .map((el) => el.getAttribute('aria-label')),
    ).toEqual(['Version 0.2.0', 'Version 0.1.0']);
    expect(within(history).getByText('Current')).toBeTruthy();
  });

  it('identifies a beta and keeps the version selectable after a clipboard error', async () => {
    const user = userEvent.setup();
    const services = show('1.0.0-beta.3', true);
    vi.spyOn(services.system, 'copyText').mockRejectedValue(new Error('Permission denied'));
    expect(screen.getAllByRole('article')[0]?.getAttribute('aria-label')).toBe('Version 1.0.0-beta.3');
    await user.click(screen.getByRole('button', { name: 'Copy version' }));
    expect(await screen.findByText(/Select the number above/)).toBeTruthy();
    expect(screen.getByText('1.0.0-beta.3')).toBeTruthy();
  });
});

describe('Settings: Updates (D-35)', () => {
  const updates = { screen: 'settings', section: 'updates' } as const;
  const status = () => screen.getByTestId('settings-update-status').textContent;

  it('shows the version, that it is up to date, and checks on request', async () => {
    const user = userEvent.setup();
    const s = mount({ route: updates });
    expect(screen.getByText('New versions of GitEdit come from its website. Updating keeps your settings and repositories as they are.')).toBeTruthy();
    expect(screen.getByText('GitEdit 0.8.0')).toBeTruthy();
    expect(status()).toBe('GitEdit is up to date. Checked 1 hour ago.');
    const check = vi.spyOn(s.app.updates!, 'check');
    await user.click(screen.getByRole('button', { name: 'Check now' }));
    expect(check).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(status()).toBe('GitEdit is up to date. Checked just now.'));
  });

  it('turns automatic checks off and on', async () => {
    const user = userEvent.setup();
    const s = mount({ route: updates });
    expect(toggle('Check for updates automatically').checked).toBe(true);
    await user.click(toggle('Check for updates automatically'));
    await waitFor(() => expect(s.app.updates!.state.get()!.automatic).toBe(false));
    expect(toggle('Check for updates automatically').checked).toBe(false);
  });

  it('shows the download, then offers to restart into the new version', async () => {
    mount({ route: updates, mock: { updates: 'downloading' } });
    expect(status()).toBe('Downloading version 0.9.0… 40 %');
    expect((screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    const user = userEvent.setup();
    const s = mount({ route: updates, mock: { updates: 'ready' } });
    expect(status()).toBe('Version 0.9.0 is ready to install.');
    const install = vi.spyOn(s.app.updates!, 'install');
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    await user.click(screen.getByRole('button', { name: 'What’s new in 0.9.0' }));
    expect(open).toHaveBeenCalledWith('https://website-production-1a7d.up.railway.app/release-notes#v0.9.0');
    await user.click(screen.getByRole('button', { name: 'Restart to update' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart to update?' });
    expect(dialog.textContent).toContain('installs version 0.9.0 and opens again. Your edits are saved to the files first.');
    await user.click(within(dialog).getByRole('button', { name: 'Restart and update' }));
    expect(install).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(status()).toBe('Installing version 0.9.0… GitEdit restarts in a moment.'));
  });

  it('says that installing asks for the password (Linux)', async () => {
    const user = userEvent.setup();
    mount({ route: updates, mock: { updates: 'password' } });
    expect(status()).toBe('Version 0.9.0 is ready to install. Installing asks for your password.');
    await user.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect((await screen.findByRole('alertdialog')).textContent).toContain('Installing asks for your password first.');
  });

  it('says why the last attempt failed, and offers the installer when installing failed', async () => {
    mount({ route: updates, mock: { updates: 'error' } });
    expect(status()).toBe('Checking for updates failed. Check the connection and try again.');
    expect(document.querySelector('.ge-settings-update__status--warning')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open the installer' })).toBeNull();
    cleanup();

    const user = userEvent.setup();
    const s = mount({ route: updates, mock: { updates: 'ready' } });
    act(() =>
      (s.app.updates!.state as ValueStore<UpdateView | null>).update(
        (v) => v && { ...v, error: { code: 'CANCELLED', message: 'The password prompt was closed, so nothing was installed.' } },
      ),
    );
    expect(status()).toBe('Version 0.9.0 could not be installed. The password prompt was closed, so nothing was installed.');
    const openInstaller = vi.spyOn(s.app.updates!, 'openInstaller');
    await user.click(screen.getByRole('button', { name: 'Open the installer' }));
    expect(openInstaller).toHaveBeenCalledTimes(1);
  });

  it('offers the installer on the website when the download failed (a network that blocks or changes it)', async () => {
    const user = userEvent.setup();
    const s = mount({ route: updates, mock: { updates: 'blocked' } });
    expect(status()).toBe(
      'Version 0.9.0 could not be downloaded. More data arrived than the update has, so the network (a firewall or proxy) probably changes the download. Download it from the website and install it yourself.',
    );
    expect(document.querySelector('.ge-settings-update__status--warning')).toBeTruthy();
    const open = vi.spyOn(s.system, 'openExternal').mockResolvedValue();
    await user.click(screen.getByRole('button', { name: 'Download version 0.9.0 from the website' }));
    expect(open).toHaveBeenCalledWith('https://website-production-1a7d.up.railway.app/download/windows/0.9.0');
    cleanup();
    // Not while the download runs, nor once it is ready.
    for (const seed of ['downloading', 'ready'] as const) {
      mount({ route: updates, mock: { updates: seed } });
      expect(screen.queryByRole('button', { name: /from the website/ })).toBeNull();
      cleanup();
    }
  });

  it('says that the beta updates to new betas only, and offers no release notes for a beta (D-41)', () => {
    mount({ route: updates, mock: { updates: 'beta' } });
    expect(status()).toBe('Version 0.11.0-beta.3 is ready to install.');
    expect(screen.getByTestId('settings-update-channel').textContent).toContain('It updates to each new beta, never to a released version.');
    expect(screen.queryByRole('button', { name: /What’s new/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Restart to update' })).toBeTruthy();
    cleanup();
    mount({ route: updates, mock: { updates: 'ready' } });
    expect(screen.queryByTestId('settings-update-channel')).toBeNull();
    expect(screen.getByRole('button', { name: 'What’s new in 0.9.0' })).toBeTruthy();
  });

  it('explains a copy that cannot update itself', () => {
    mount({ route: updates, mock: { updates: 'not-installed' } });
    expect(status()).toBe('This copy of GitEdit was not installed with its installer, so it cannot update itself. Download new versions from the website.');
    expect((screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement).disabled).toBe(true);
    expect(toggle('Check for updates automatically').disabled).toBe(true);
  });

  it('leaves updates to the Microsoft Store in a copy installed from it (D-53)', () => {
    mount({ route: updates, mock: { updates: 'store' } });
    expect(status()).toBe('Installed from the Microsoft Store, which keeps GitEdit up to date.');
    expect(screen.getByText('New versions of GitEdit come from the Microsoft Store. Updating keeps your settings and repositories as they are.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Check for updates automatically' })).toBeNull();
    cleanup();
    mount({ route: updates });
    expect(screen.getByText('New versions of GitEdit come from its website. Updating keeps your settings and repositories as they are.')).toBeTruthy();
  });

  it('is hidden in shells that do not update themselves', () => {
    const mock = createMockServices({ latencyMs: 0 });
    const { updates: _updates, ...app } = mock.app;
    mount({ route: updates, services: { ...mock, app } });
    expect(within(nav()).queryByRole('button', { name: 'Updates' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
  });
});

describe('Settings: Accounts', () => {
  const accounts = { screen: 'settings', section: 'accounts' } as const;

  it('signs in to GitHub through the sign-in dialog', async () => {
    const user = userEvent.setup();
    const s = mount({ route: accounts });
    expect(screen.getByText('Sign-ins are kept in the system keychain, never in a repository. On this computer, for every repository.')).toBeTruthy();
    expect(screen.getByText('Not signed in. Sign in to push and open pull requests without typing a password.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Sign in to GitHub' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to GitHub' });
    // The browser sign-in shows its code; the user takes a token instead.
    expect(await within(dialog).findByLabelText('Code WDJB-MJHT')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Use a token' }));
    const token = await within(dialog).findByLabelText('Personal access token');
    await user.type(token, 'ghp_test');
    await user.click(within(dialog).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(s.accounts.github.get()).toEqual({ status: 'signed-in', login: 'maria-keller', method: 'token' });
    expect(screen.getByText('Signed in as maria-keller. GitEdit uses this account to push and to open pull requests.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out…' })).toBeTruthy();
  });

  it('describes the other account states', () => {
    const mock = createMockServices({ latencyMs: 0 });
    const github = new ValueStore<GitHubAccountState>({ status: 'unavailable', reason: 'Sign-in is not available in this build.' });
    mount({ route: accounts, services: { ...mock, accounts: { ...mock.accounts, github } } });
    expect(screen.getByText('Not signed in. Sign-in is not available in this build.')).toBeTruthy();
    act(() => github.set({ status: 'signing-in', userCode: 'ABCD-1234' }));
    expect(screen.getByText('Signing in… Finish in the sign-in dialog.')).toBeTruthy();
  });
});

describe('Settings: Reset all settings…', () => {
  it('asks first, then puts every setting back to its default', async () => {
    const user = userEvent.setup();
    const s = mount();
    const defaults = settingsOf(s);
    await s.settings.update({ theme: 'dark', fontScale: 125, sourceSplit: false, spellcheck: { enabled: true, languages: ['de-DE'] } });
    await user.click(screen.getByRole('button', { name: 'Reset all settings…' }));
    let dialog = await screen.findByRole('alertdialog', { name: 'Reset all settings?' });
    expect(dialog.textContent).toContain(
      'The settings on this computer go back to their defaults. Your dictionary, downloaded dictionaries, the Checks settings of each repository and the files in repositories stay as they are.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(settingsOf(s).theme).toBe('dark');
    await user.click(screen.getByRole('button', { name: 'Reset all settings…' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Reset all settings?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reset settings' }));
    await waitFor(() => expect(settingsOf(s)).toEqual(defaults));
    expect(pressed('Theme')).toEqual(['Follow the system']);
  });

  it('shows a reset that failed', async () => {
    const user = userEvent.setup();
    const s = mount();
    s.mock.failNext('settings.reset', 'IO_ERROR', 'The disk is full.');
    await user.click(screen.getByRole('button', { name: 'Reset all settings…' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reset settings' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The file could not be written');
  });
});

describe('Settings in the app (App.tsx)', () => {
  it('opens from Welcome and Back returns there; the URL keeps the section', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ latencyMs: 0 });
    go({ screen: 'welcome' });
    render(<App services={services} />);
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('screen-settings')).toBeTruthy();
    await user.click(within(nav()).getByRole('button', { name: 'Accounts' }));
    expect(route()).toEqual({ screen: 'settings', section: 'accounts' });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('screen-welcome')).toBeTruthy();
    expect(route()).toEqual({ screen: 'welcome' });
  });

  it('returns to the repository screen it was opened from', async () => {
    const user = userEvent.setup();
    const services = createMockServices({ latencyMs: 0, startWithRepository: true });
    go({ screen: 'changes' });
    render(<App services={services} />);
    await waitFor(() => expect(document.querySelector('[data-testid="app-shell"]')).toBeTruthy());
    act(() => {
      history.pushState(null, '', formatLocation({ route: { screen: 'settings', section: 'git' } }));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('screen-settings')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Git' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(route()).toEqual({ screen: 'changes' }));
  });
});
