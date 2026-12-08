import { expect, test } from '@playwright/test';

/**
 * "Find unused files" (FR-ASSET-09) in real Chromium against dev:web (`?unused=1`: four more files no page links to,
 * besides the deploy page's `pipeline.png`): opened from the repository menu, one file kept, the rest deleted in one
 * change, and the toast's Undo brings them back.
 * Owner: app (packages/app/src/overlays/UnusedFiles.tsx).
 */

test('the repository menu opens the report; Delete removes the ticked files and Undo brings them back', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/?latency=0&repo=1&unused=1#/page?path=${encodeURIComponent('docs/guides/deploy.md')}&mode=read`);
  await expect(page.getByTestId('app-shell')).toBeVisible();
  await page.getByRole('button', { name: /^Repository acme\/platform/ }).click();
  await page.getByRole('menuitem', { name: 'Find unused files' }).click();

  const dialog = page.getByRole('dialog', { name: 'Unused files' });
  const list = dialog.getByRole('list', { name: 'Unused files' });
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await expect(dialog.getByText('5 files · 1.9 MB')).toBeVisible();
  // Cancel has the focus: a destructive dialog never starts on its Delete button.
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

  // The row is the checkbox's label: press the file name like a pointer user does.
  await dialog.getByText('incident-timeline.pdf').click();
  await expect(dialog.getByRole('checkbox', { name: 'runbooks/incident-timeline.pdf' })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Delete 4 files' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Delete 4 files', { exact: true })).toBeVisible();

  // Only the kept file is left.
  await page.getByRole('button', { name: /^Repository acme\/platform/ }).click();
  await page.getByRole('menuitem', { name: 'Find unused files' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('incident-timeline.pdf');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByRole('button', { name: /^Repository acme\/platform/ }).click();
  await page.getByRole('menuitem', { name: 'Find unused files' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  expect(errors).toEqual([]);
});
