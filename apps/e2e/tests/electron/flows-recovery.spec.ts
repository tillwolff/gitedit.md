import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, eventually, go, launch, openFolder, pageRoute, relaunch, repoIdFor, unexpectedErrors, type Launched } from './support';

/**
 * Nothing is lost across a restart (built app, `--state clean`; NFR-05, D-36): every edit is written to the file as it
 * is made, and quitting the app or closing its window right after typing writes what is still pending first, so the
 * next start opens the page with the edit and asks nothing. Drafts that earlier versions of GitEdit.md kept in app data
 * still show in "Recover unsaved changes" on the next start: Restore writes the draft into the file and opens the
 * page in Edit; Discard drops it and leaves the file alone.
 */
test.setTimeout(180_000);

const DEPLOY = 'docs/guides/deploy.md';
const STEP = 'Run the smoke tests against staging.';

/** Types into the deploy page in Edit (WYSIWYG) and returns the file's bytes as they were. */
async function typeIntoDeploy(l: Launched, text: string): Promise<string> {
  const { win } = l;
  await go(win, pageRoute(DEPLOY, 'edit'));
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  const before = readFileSync(join(l.repo, DEPLOY), 'utf8');
  await pm.locator('li', { hasText: STEP }).locator('p').first().click();
  await win.keyboard.press('End');
  await win.keyboard.type(text);
  await expect(pm).toContainText(text.trim());
  return before;
}

/**
 * Puts a draft where earlier versions kept them (`<userData>/app-data/drafts/<repoId>/<path>.json`, the layout of
 * `@gitedit/platform-node`'s app data store; the repository id is `repoIdFor` of the desktop host) as if such a
 * version had been quit with unsaved edits, on top of the file's current blob.
 */
function seedLegacyDraft(l: Launched, path: string, text: string): void {
  const repoId = repoIdFor(l.repo);
  // Repository ids are lower-case hex; the page path only needs `/` encoded.
  const dir = join(l.tmp, 'ud', 'app-data', 'drafts', repoId);
  mkdirSync(dir, { recursive: true });
  const baseBlobOid = l.git('rev-parse', `HEAD:${path}`).trim();
  const draft = { repoId, path, baseBlobOid, text, savedAt: Date.now() - 60_000 };
  writeFileSync(join(dir, `${path.replace(/\//g, '%2F')}.json`), JSON.stringify({ v: 1, byteLength: Buffer.byteLength(text, 'utf8'), draft }));
}

let l: Launched | null = null;

test.beforeEach(() => {
  test.skip(!built(), NOT_BUILT);
});

test.afterEach(async () => {
  await l?.close();
  l = null;
});

test('quitting right after typing writes the edit; the next start opens it and asks nothing', async () => {
  l = await launch('clean');
  await openFolder(l);
  await typeIntoDeploy(l, ' Written before quitting.');
  // Quit at once (Ctrl+Q / app.quit()), before the write that follows typing is due: the app writes it first.
  l = await relaunch(l);
  const { win } = l;
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toContain(`${STEP} Written before quitting.`);
  await openFolder(l);
  await go(win, pageRoute(DEPLOY, 'edit'));
  await expect(win.locator('.ProseMirror')).toContainText('Written before quitting.', { timeout: 20_000 });
  await expect(win.getByTestId('recovery-dialog')).toHaveCount(0);
  await expect(win.getByTestId('kept-drafts')).toHaveCount(0);
  // The edit is an ordinary change in the working tree, ready to commit.
  expect(l.git('status', '--porcelain')).toBe(` M ${DEPLOY}\n`);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('closing the window right after typing writes the edit too', async () => {
  l = await launch('clean');
  await openFolder(l);
  await typeIntoDeploy(l, ' Written before closing.');
  // Close the window (the last one: the app quits on Windows and Linux).
  const closed = l.app.waitForEvent('close');
  await l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await closed;
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toContain(`${STEP} Written before closing.`);
  l = await relaunch(l);
  await openFolder(l);
  await expect(l.win.getByTestId('recovery-dialog')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('a draft kept by an earlier version shows on the next start; Restore writes it into the file and opens it in Edit', async () => {
  l = await launch('clean');
  const before = readFileSync(join(l.repo, DEPLOY), 'utf8');
  seedLegacyDraft(l, DEPLOY, before.replace(STEP, `${STEP} Kept by an earlier version.`));
  l = await relaunch(l);
  const { win } = l;
  await openFolder(l);
  const dialog = win.getByTestId('recovery-dialog');
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText('An earlier version of GitEdit kept these changes as drafts; they are not in the files.');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await expect(dialog.getByRole('option').first()).toContainText('Deploy to production');
  await expect(dialog.getByTestId('recovery-notice')).toContainText('The file has not changed since.');
  await expect(dialog.getByTestId('diff-columns')).toContainText('On disk');
  await expect(dialog.getByTestId('diff-columns')).toContainText('Your draft');
  await expect(dialog.getByTestId('diff-panel')).toContainText('Kept by an earlier version.');
  await dialog.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Source' }).click();
  // The source diff: the edited line, removed and added, with the inserted words marked.
  await expect(dialog.getByTestId('diff-panel')).toContainText(`Added line: 3. ${STEP}`);
  await expect(dialog.getByTestId('diff-panel')).toContainText('inserted  Kept by an earlier version.');
  await l.shot('30-recovery-dialog');
  // Nothing is written before a choice.
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toBe(before);

  await dialog.getByRole('button', { name: 'Restore' }).click();
  await expect(dialog).toBeHidden();
  await expect(win.getByRole('group', { name: 'View mode' }).getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
  await expect(win.locator('.ProseMirror')).toContainText('Kept by an earlier version.', { timeout: 20_000 });
  await eventually(() => expect(readFileSync(join(l!.repo, DEPLOY), 'utf8')).toContain(`${STEP} Kept by an earlier version.`));
  await expect(win.getByTestId('kept-drafts')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('Discard drops a draft kept by an earlier version and keeps the file', async () => {
  l = await launch('clean');
  const before = readFileSync(join(l.repo, DEPLOY), 'utf8');
  seedLegacyDraft(l, DEPLOY, before.replace(STEP, `${STEP} Thrown away.`));
  l = await relaunch(l);
  const { win } = l;
  await openFolder(l);
  const dialog = win.getByTestId('recovery-dialog');
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByTestId('diff-panel')).toContainText('Thrown away.');

  await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
  const confirm = win.getByRole('alertdialog');
  await expect(confirm).toContainText('Discard the unsaved changes to “Deploy to production”?');
  await confirm.getByRole('button', { name: 'Discard' }).click();
  await expect(dialog).toBeHidden();
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toBe(before);
  await expect(win.getByTestId('kept-drafts')).toHaveCount(0);
  // Edit opens the file as it is on disk, without a question.
  await go(win, pageRoute(DEPLOY, 'edit'));
  await expect(win.locator('.ProseMirror')).toBeVisible({ timeout: 20_000 });
  await expect(win.locator('.ProseMirror')).not.toContainText('Thrown away.');
  await expect(dialog).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
