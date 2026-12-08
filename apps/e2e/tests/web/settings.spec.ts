import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Settings in dev:web (Settings board; REQUIREMENTS §12 user layer, FR-CHECK-13, FR-CHECK-15): opened from Welcome and
 * from the page tree's repository menu, every change applied at once, the section in the URL, Back to where it was
 * opened, a dictionary download in the mock and the personal dictionary. Real keyboard and focus in Chromium (the
 * unit tests run in happy-dom, which has no layout). Owner: app-shell (packages/app/src/screens/settings).
 */

test.use({ viewport: { width: 1440, height: 1024 } });

const userSettings = (page: Page) => page.evaluate(() => window.__gitedit.services.settings.value.get());
const personalWords = (page: Page) => page.evaluate(() => [...window.__gitedit.services.checks.personalWords.get()]);
const sections = (page: Page) => page.getByRole('navigation', { name: 'Settings sections' });
/** A switch is a visually hidden checkbox inside its label: press the label like a pointer user does. */
const switchTrack = (sw: Locator) => sw.locator('xpath=ancestor::label[1]');

test('opens from Welcome, applies the theme and a switch at once, and Back returns to Welcome', async ({ page }) => {
  await page.goto('/?latency=0');
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByTestId('screen-settings')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await expect(sections(page).getByRole('button', { name: 'Appearance' })).toHaveAttribute('aria-current', 'page');

  await page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await sections(page).getByRole('button', { name: 'Pages and editing' }).click();
  await expect(page).toHaveURL(/#\/settings\?section=editing$/);
  // Every edit is written to the files as it is made (D-36): there is no save setting, the lead says so.
  const editing = page.getByRole('region', { name: 'Pages and editing' });
  await expect(editing).toContainText('GitEdit saves every edit to the files as you type; commit in Changes to keep a version.');
  await expect(page.getByRole('switch', { name: 'Save automatically' })).toHaveCount(0);
  const split = page.getByRole('switch', { name: 'Preview next to Markdown source' });
  await expect(split).toBeChecked();
  await switchTrack(split).click();
  await expect(split).not.toBeChecked();
  expect(await userSettings(page)).toMatchObject({ theme: 'dark', sourceSplit: false });
  expect(await userSettings(page)).not.toHaveProperty('autosave');

  // The keyboard toggles it back (Space on the focused switch).
  await split.focus();
  await page.keyboard.press('Space');
  await expect(split).toBeChecked();
  expect(await userSettings(page)).toMatchObject({ sourceSplit: true });

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('screen-welcome')).toBeVisible();
  // The theme stays: changes apply at once, there is no Save.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('opens from the repository menu with the keyboard and Back returns to the page', async ({ page }) => {
  await page.goto(`/?latency=0&repo=1#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`);
  await expect(page.getByTestId('app-shell')).toBeVisible();
  const repo = page.getByRole('button', { name: /^Repository acme\/platform/ });
  await repo.focus();
  await page.keyboard.press('ArrowDown');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText(['Switch repository…', 'Settings', 'Find unused files', 'Close repository']);
  await expect(menu.getByRole('menuitem', { name: 'Switch repository…' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Settings' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('screen-settings')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);

  // The Checks section belongs to the open repository.
  await sections(page).getByRole('button', { name: 'Checks' }).click();
  await expect(page.getByRole('region', { name: 'Checks' })).toContainText('acme/platform');
  await expect(page.getByRole('switch', { name: 'Check links to other websites' })).not.toBeChecked();

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('app-shell')).toBeVisible();
  await expect(page).toHaveURL(/#\/page\?path=docs%2Fguides%2Fdeploy\.md$/);
  await expect(page.getByRole('heading', { name: 'Deploy to production', level: 1 })).toBeVisible();
});

test('adds a spelling language through a download in the mock', async ({ page }) => {
  await page.goto('/?latency=20&repo=1#/settings?section=spelling');
  await page.getByRole('button', { name: 'Add language…' }).click();
  await expect(page).toHaveURL(/dialog=add-language/);
  const dialog = page.getByRole('dialog', { name: 'Add a spelling language' });
  await dialog.getByRole('searchbox', { name: 'Filter languages' }).fill('german');
  await expect(dialog.getByRole('listitem')).toHaveCount(3);
  const row = dialog.getByRole('listitem').filter({ hasText: 'German (Germany)' });
  await row.getByRole('button', { name: 'Download' }).click();
  await expect(row.getByRole('progressbar', { name: 'Downloading German (Germany)' })).toBeVisible();
  await expect(row).toContainText('Installed', { timeout: 10_000 });
  await expect(row.getByRole('button')).toHaveCount(0);
  expect((await userSettings(page)).spellcheck.languages).toEqual(['en-US', 'de-DE']);

  await page.keyboard.press('Escape'); // clears the filter
  await page.keyboard.press('Escape'); // closes the dialog
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/settings\?section=spelling$/);
  await expect(page.getByRole('group', { name: 'Default languages' }).getByText('German (Germany)')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add language…' })).toBeFocused();
});

test('edits my dictionary: add with Enter, refuse spaces, remove with the keyboard', async ({ page }) => {
  await page.goto('/?latency=0&repo=1#/settings?section=spelling');
  await page.getByRole('button', { name: 'Edit words…' }).click();
  const dialog = page.getByRole('dialog', { name: 'My dictionary' });
  const field = dialog.getByRole('textbox', { name: 'Word to add' });
  await expect(field).toBeFocused();
  await expect(dialog).toContainText('No words yet. Words you add while checking spelling show up here.');

  await field.fill('Kubernetes');
  await field.press('Enter');
  await field.fill('two words');
  await expect(dialog.getByText('Enter one word, without spaces.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Add word' })).toBeDisabled();
  await field.fill('Grafana');
  await dialog.getByRole('button', { name: 'Add word' }).click();
  const list = dialog.getByRole('list', { name: 'Words in my dictionary' });
  await expect(list.getByRole('listitem')).toHaveText(['Grafana', 'Kubernetes']);
  await expect(dialog.getByText('2 words')).toBeVisible();

  await dialog.getByRole('button', { name: 'Remove Grafana' }).focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('listitem')).toHaveText(['Kubernetes']);
  await expect(dialog.getByRole('button', { name: 'Remove Kubernetes' })).toBeFocused();
  expect(await personalWords(page)).toEqual(['Kubernetes']);

  // Keyboard focus shows the button's hint; the first Escape closes the hint, the next one the dialog.
  await expect(page.getByRole('tooltip')).toHaveText('Press to remove “Kubernetes” from your dictionary');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit words…' })).toBeFocused();
  await expect(page.getByRole('region', { name: 'Spelling' })).toContainText('1 word that counts as correct');
});

test('"Open settings" of a missing git opens the Git section, and Back returns to Welcome', async ({ page }) => {
  await page.goto('/?latency=0');
  await page.waitForFunction(() => !!window.__gitedit);
  await page.evaluate(() => window.__gitedit.services.mock.failNext('repositories.open', 'GIT_NOT_FOUND', 'git was not found.'));
  await page.getByRole('button', { name: /Open folder…/ }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('git is not installed');
  await alert.getByRole('button', { name: 'Open settings' }).click();
  await expect(page.getByTestId('screen-settings')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings\?section=git$/);
  await expect(sections(page).getByRole('button', { name: 'Git' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Git program', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('screen-welcome')).toBeVisible();
});

test('Git: chooses a git program, says why an old one is refused, and goes back to the git found automatically', async ({ page }) => {
  await page.goto('/?latency=0#/settings?section=git');
  const section = page.getByRole('region', { name: 'Git' });
  const status = page.getByTestId('settings-git-status');
  // The first look at the screen after the page load: more than the default 5 s when the machine is busy.
  await expect(status).toHaveText('Found automatically · git 2.47.1', { timeout: 20_000 });
  const os = await page.evaluate(() => window.__gitedit.services.app.info.os);
  const gitAt = (dir: string) => (os === 'win' ? `C:\\${dir}\\git.exe` : `/${dir}/git`);
  const choose = section.getByRole('button', { name: 'Choose…' });

  // The hover hint names the action (the first pointer move after loading does not count as hovering: move once first).
  await page.mouse.move(10, 10);
  await choose.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Press to choose the git program');

  await page.evaluate((p) => window.__gitedit.services.mock.nextGitProgram({ path: p, version: '2.30.2' }), gitAt('old'));
  await choose.click();
  const alert = section.getByRole('alert');
  await expect(alert).toContainText('git is too old');
  await expect(alert).toContainText('This is git 2.30.2. GitEdit needs git 2.39 or newer.');
  await expect(status).toHaveText('Found automatically · git 2.47.1');
  await alert.getByRole('button', { name: 'Dismiss' }).click();
  await expect(alert).toHaveCount(0);

  await page.evaluate((p) => window.__gitedit.services.mock.nextGitProgram({ path: p, version: '2.51.0' }), gitAt('tools'));
  await choose.click();
  await expect(status).toHaveText('Chosen by you · git 2.51.0');
  await expect(page.getByTestId('settings-git-path')).toHaveText(gitAt('tools'));
  expect(await page.evaluate(() => window.__gitedit.services.app.gitProgram.state.get()?.chosenPath)).toBe(gitAt('tools'));

  // Keyboard: the link is reachable and works with Enter.
  const automatic = section.getByRole('button', { name: 'Use the git found automatically' });
  await automatic.focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('Found automatically · git 2.47.1');
  await expect(automatic).toHaveCount(0);
  await expect(choose).toBeEnabled();
});

test('Git: a chosen git that cannot be used any more is named, and the warning states keep the board layout', async ({ page }) => {
  await page.goto('/?latency=0&git=chosen-unusable#/settings?section=git');
  await expect(page.getByTestId('settings-git-unusable')).toContainText('The git you chose cannot be used any more');
  await expect(page.getByTestId('settings-git-status')).toHaveText('Found automatically · git 2.47.1');
  // A long path stays on one line and does not push "Choose…" out of the row.
  const box = await page.getByTestId('settings-git-path').boundingBox();
  const button = await page.getByRole('region', { name: 'Git' }).getByRole('button', { name: 'Choose…' }).boundingBox();
  expect(box!.height).toBe(32);
  expect(button!.height).toBe(32);
  expect(Math.abs(box!.y - button!.y)).toBeLessThanOrEqual(1);
  await page.goto('/?latency=0&git=missing#/settings?section=git');
  await expect(page.getByTestId('settings-git-path')).toHaveText('No git found');
  await expect(page.getByTestId('settings-git-status')).toHaveText('git was not found on this computer. Install git 2.39 or newer.');
});

test('Checks: the repository files with the word count and the problems of checks.json in the warning colour', async ({ page }) => {
  await page.goto('/?latency=0&repo=1&checks-files=broken#/settings?section=checks');
  const region = page.getByRole('region', { name: 'Checks' });
  await expect(page.getByTestId('settings-checks-dictionary-file')).toHaveText('.gitedit/dictionary.txt · 21 words');
  await expect(page.getByTestId('settings-checks-config-file')).toHaveText('.gitedit/checks.json · 2 problems in this file');
  await expect(region.getByRole('list', { name: 'Problems in .gitedit/checks.json' }).getByRole('listitem')).toHaveText([
    'Line 3: Expected a language tag such as "en-US" or "de-DE"; using the default.',
    'Line 4: Expected "off", "error", "warning" or "info"; this setting is ignored.',
  ]);
  // The warning colour is the `--ge-warning` token; the word count stays black and white.
  const colorOf = (l: Locator) => l.evaluate((el) => getComputedStyle(el).color);
  const warning = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ge-warning)';
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  expect(await colorOf(page.getByTestId('settings-checks-config-problems'))).toBe(warning);
  expect(await colorOf(page.getByTestId('settings-checks-dictionary-file'))).not.toBe(warning);
  // The buttons sit at the right of their rows, the folder button before "Open file"; Tab reaches both.
  const open = region.getByRole('button', { name: 'Open file' });
  await expect(open).toHaveCount(2);
  const folder = page.getByRole('button', { name: 'Show .gitedit/checks.json in its folder' });
  await folder.focus();
  await page.keyboard.press('Tab');
  await expect(open.first()).toBeFocused();
  const [f, o] = [await folder.boundingBox(), await open.first().boundingBox()];
  expect(f!.x + f!.width).toBeLessThan(o!.x);
  expect(Math.abs(f!.y + f!.height / 2 - (o!.y + o!.height / 2))).toBeLessThanOrEqual(1);
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => [...window.__gitedit.services.mock.openedFiles()])).toEqual(['.gitedit/checks.json']);
  // Another program fixes the file: the warning goes.
  await page.evaluate(() => window.__gitedit.services.mock.writeRepoFile('.gitedit/checks.json', '{ "version": 1 }\n'));
  await expect(page.getByTestId('settings-checks-config-file')).toHaveText('.gitedit/checks.json');
  await expect(region.getByRole('list')).toHaveCount(0);
});

test('Checks: "Create file" makes the starter file, then the row offers "Open file"', async ({ page }) => {
  await page.goto('/?latency=20&repo=1#/settings?section=checks');
  const region = page.getByRole('region', { name: 'Checks' });
  await expect(page.getByTestId('settings-checks-config-file')).toHaveText('.gitedit/checks.json · Not created yet');
  await expect(page.getByTestId('settings-checks-dictionary-file')).toHaveText('.gitedit/dictionary.txt · Not created yet');
  await expect(region.getByRole('button', { name: /in its folder$/ })).toHaveCount(0);
  await region.getByRole('button', { name: 'Create file' }).last().click();
  await expect(page.getByTestId('settings-checks-dictionary-file')).toHaveText('.gitedit/dictionary.txt · 0 words');
  expect(await page.evaluate(() => window.__gitedit.services.mock.repoFile('.gitedit/dictionary.txt'))).toBe(
    '# Project words for spelling checks, one per line\n',
  );
  expect(await page.evaluate(() => [...window.__gitedit.services.mock.openedFiles()])).toEqual(['.gitedit/dictionary.txt']);
  await expect(region.getByRole('button', { name: 'Create file' })).toHaveCount(1);
  await expect(region.getByRole('button', { name: 'Open file' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Show .gitedit/dictionary.txt in its folder' })).toBeVisible();
});
