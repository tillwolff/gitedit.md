import { expect, test } from '@playwright/test';
import { built, launch, NOT_BUILT } from './support';

test('Settings shows the running desktop version and scrollable release history (#183)', async () => {
  test.skip(!built(), NOT_BUILT);
  const desktop = await launch('clean');
  try {
    const { app, win } = desktop;
    const version = await app.evaluate(({ app }) => app.getVersion());
    await win.getByRole('button', { name: 'Settings', exact: true }).click();
    await win.getByRole('button', { name: 'Version and release notes' }).click();
    await expect(win.getByText(version, { exact: true })).toBeVisible();
    await expect(win.getByRole('button', { name: 'Copy version' })).toBeVisible();
    const history = win.getByRole('region', { name: 'Release notes', exact: true });
    await expect(history.getByRole('article').first()).toHaveAccessibleName(`Version ${version}`);
    await desktop.shot('settings-version');
    await history.focus();
    await win.keyboard.press('End');
    await expect(history.getByRole('article').last()).toBeInViewport();
    await expect(win.getByText(version, { exact: true })).toBeInViewport();
  } finally {
    await desktop.close();
  }
});
