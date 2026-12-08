import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, eventually, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Edit pages on disk (built app, `--state clean`): WYSIWYG typing, slash menu, table cell — every edit is written to the
 * file by itself shortly after it is made, only in the edited lines (git diff), and Ctrl+S with nothing pending writes
 * nothing (FR-EDIT-02, D-36); Source mode and one undo history across both modes, undo writes the bytes back
 * (FR-EDIT-01/15); a change made outside GitEdit.md while editing is taken at once, keeps the typed edits and is marked
 * (FR-REPO-09, D-36); typed edits that a change on disk meets are combined with it, and where both changed the same
 * words the Two versions window asks (D-37); rename and move with backlinks rewritten on disk, then undo (FR-TREE-06/07,
 * FR-LINK-02).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;
const DEPLOY = 'docs/guides/deploy.md';
const deployFile = () => join(l.repo, DEPLOY);

/** Opens a tree row's context menu and picks an item (again if a tree refresh closed the menu in between). */
const treeMenu = async (row: string, item: RegExp) => {
  await expect(async () => {
    await l.win.getByRole('treeitem', { name: row }).click({ button: 'right' });
    await l.win.getByRole('menuitem', { name: item }).click({ timeout: 3000 });
  }).toPass({ timeout: 20_000 });
};

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('Edit: type, slash menu, table cell; written by itself, only the edited lines change; Ctrl+S with nothing pending writes nothing', async () => {
  const { win } = l;
  await go(win, pageRoute(DEPLOY));
  await win.getByRole('button', { name: 'Edit', exact: true }).click();
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  // Edit is app-wide (FR-EDIT-01): the switch changes a setting, not the page URL.
  await expect(win.getByRole('group', { name: 'View mode' }).getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
  await expect(win).not.toHaveURL(/mode=/);

  // Ctrl+S with nothing changed: no write at all.
  const before = readFileSync(deployFile());
  const mtime = statSync(deployFile()).mtimeMs;
  await pm.locator('h1').click();
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(800);
  expect(statSync(deployFile()).mtimeMs).toBe(mtime);

  await pm.locator('li', { hasText: 'Watch the deploy job in CI.' }).locator('p').first().click();
  await win.keyboard.press('End');
  await win.keyboard.type(' Ask in #deploys.');
  await pm.locator('td', { hasText: 'Two reviewers' }).click();
  await win.keyboard.press('End');
  await win.keyboard.type(' + QA');
  await pm.locator('li', { hasText: 'Run the smoke tests against staging.' }).locator('p').first().click();
  await win.keyboard.press('End');
  await win.keyboard.press('Enter');
  await win.keyboard.press('Enter');
  await win.keyboard.type('/');
  const slash = win.getByRole('listbox', { name: 'Insert block' });
  await expect(slash).toBeVisible();
  await l.shot('10-edit-slash-menu');
  await win.keyboard.type('Heading 3');
  await expect(slash.locator('[role=option][aria-selected=true]')).toContainText('Heading 3');
  await win.keyboard.press('Enter');
  await win.keyboard.type('After the deploy');
  // No Save: the edits reach the file shortly after the last key, without any action (D-36).
  await expect(win.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await l.shot('09-edit-typed');

  // Writes also go out while typing (a pause in the slash menu writes the "/"): wait for the final text.
  const changed = () =>
    l
      .git('diff', '-U0', '--no-color', '--', DEPLOY)
      .split('\n')
      .filter((x) => /^[+-](?![+-]{2} )/.test(x));
  await eventually(() =>
    expect(changed()).toEqual([
      '-2. Watch the deploy job in CI.',
      '+2. Watch the deploy job in CI. Ask in #deploys.',
      '+### After the deploy',
      '+',
      '-| production | app.example.com | Two reviewers |',
      '+| production | app.example.com | Two reviewers + QA |',
    ]),
  );
  expect(l.git('diff', '--numstat', '--', DEPLOY)).toBe(`4\t2\t${DEPLOY}\n`);
  await expect(win.locator('footer').last()).toContainText('Saved to working tree');

  // Ctrl+S with nothing pending leaves the file alone.
  const saved = statSync(deployFile()).mtimeMs;
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(800);
  expect(statSync(deployFile()).mtimeMs).toBe(saved);
  expect(before.equals(readFileSync(deployFile()))).toBe(false);
});

test('Source mode and undo across modes; undoing everything restores the bytes', async () => {
  const { win } = l;
  const pm = win.locator('.ProseMirror');
  const saved = readFileSync(deployFile());
  await pm.locator('h1').click();
  await win.keyboard.press('End');
  await win.keyboard.type(' EDITX');
  await win.keyboard.press('Control+/');
  const cm = win.getByRole('textbox', { name: 'Markdown source' });
  await expect(cm).toBeVisible();
  await expect(win).toHaveURL(/mode=source/);
  const text = () =>
    cm.evaluate(
      (e) => (e as HTMLElement & { cmView?: { view: { state: { doc: { toString(): string } } } } }).cmView?.view.state.doc.toString() ?? e.textContent ?? '',
    );
  expect(await text()).toContain('# Deploy to production EDITX');
  await cm.locator('.cm-line', { hasText: 'Staging mirrors production' }).click();
  await win.keyboard.press('End');
  await win.keyboard.type(' SRCY');
  await l.shot('11-source');
  // One history: Source undoes its own edit, then the one typed in Edit.
  await win.keyboard.press('Control+Z');
  await expect.poll(async () => (await text()).includes('SRCY')).toBe(false);
  expect(await text()).toContain('EDITX');
  await win.keyboard.press('Control+Z');
  await expect.poll(async () => (await text()).includes('EDITX')).toBe(false);
  await win.keyboard.press('Control+Shift+Z');
  await expect.poll(async () => (await text()).includes('EDITX')).toBe(true);
  // Back to Edit with Mod+/: the editor keeps the focus, so Mod+Z goes on in the new mode.
  await win.keyboard.press('Control+/');
  await expect(pm).toBeVisible();
  await expect(pm.locator('h1')).toHaveText('Deploy to production EDITX');
  await win.keyboard.press('Control+Z');
  await expect(pm.locator('h1')).toHaveText('Deploy to production');
  // Undo is an edit like any other: the file is written back to the same bytes.
  await eventually(() => expect(readFileSync(deployFile()).equals(saved)).toBe(true));
});

test('a change made outside GitEdit.md while editing is taken at once, keeps the typed edit and is marked (FR-REPO-09, D-36)', async () => {
  const { win } = l;
  const pm = win.locator('.ProseMirror');
  await pm.locator('h1').click();
  await win.keyboard.press('End');
  await win.keyboard.type(' now');
  await eventually(() => expect(readFileSync(deployFile(), 'utf8')).toContain('# Deploy to production now\n'));
  // Another program changes another line of the open page.
  const t = readFileSync(deployFile(), 'utf8');
  writeFileSync(deployFile(), t.replace('Run the smoke tests against staging.', 'Run the smoke tests against staging twice.'));
  await expect(pm).toContainText('staging twice', { timeout: 15_000 });
  await expect(pm.locator('h1')).toHaveText('Deploy to production now');
  // No question: the change is marked in the page until the next commit.
  await expect(win.getByRole('dialog')).toHaveCount(0);
  const marked = pm.locator('.ge-ed-changed.is-external');
  await expect(marked).toHaveCount(1);
  await expect(marked).toContainText('staging twice');
  await expect(pm.locator('.ge-ed-changed.is-ai')).toHaveCount(0);
  // The card opens over the bar (the block's ::before, left of its text), not over the text.
  const bar = await marked.evaluate((el) => {
    const s = getComputedStyle(el, '::before');
    const r = el.getBoundingClientRect();
    return { x: r.left + parseFloat(s.left) + parseFloat(s.width) / 2, y: r.top + r.height / 2 };
  });
  await win.mouse.move(bar.x, bar.y);
  const card = win.locator('.ge-ed-change-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText(/Changed outside GitEdit\.md · \d{2}:\d{2}/);
  await expect(card).toContainText('Another program changed this while the page was open. Marked until you commit.');
  await l.shot('12-external-change-marked');
  // Nothing is written back: the file keeps both changes.
  await win.waitForTimeout(800);
  const both = readFileSync(deployFile(), 'utf8');
  expect(both).toContain('staging twice');
  expect(both).toContain('# Deploy to production now\n');
  // Put the file back with git outside GitEdit.md: the open page follows.
  l.git('checkout', '--', DEPLOY);
  await expect(pm).not.toContainText('staging twice', { timeout: 15_000 });
  await expect(pm.locator('h1')).toHaveText('Deploy to production');
  await win.waitForTimeout(800);
  expect(l.git('status', '--porcelain')).toBe('');
});

test('typing while another program changes the page: other words combine on their own, the same words open the Two versions window (D-37)', async () => {
  const { win } = l;
  const pm = win.locator('.ProseMirror');
  const committed = readFileSync(deployFile(), 'utf8');
  // Neighbouring lines, before GitEdit wrote. Regression: the line merge counted them as one change, and the version on
  // disk replaced what the user typed.
  await pm.locator('li', { hasText: 'Run the smoke tests against staging.' }).first().click();
  await win.keyboard.press('End');
  await win.keyboard.type(' Twice.');
  writeFileSync(deployFile(), committed.replace('in CI.', 'in the release dashboard.'));
  await eventually(() => {
    const t = readFileSync(deployFile(), 'utf8');
    expect(t).toContain('in the release dashboard.');
    expect(t).toContain('against staging. Twice.\n');
  });
  await expect(win.getByRole('dialog')).toHaveCount(0);

  // The same word: the window asks, and nothing is written meanwhile.
  const before = readFileSync(deployFile(), 'utf8');
  const theirs = before.replace('the smoke tests', 'the load tests');
  await win.keyboard.press('End');
  for (let i = 0; i < ' tests against staging. Twice.'.length; i++) await win.keyboard.press('ArrowLeft');
  for (let i = 0; i < 'smoke'.length; i++) await win.keyboard.press('Backspace');
  await win.keyboard.type('unit');
  writeFileSync(deployFile(), theirs);
  const dialog = win.getByRole('dialog', { name: 'This page changed on disk while you were typing' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByText('1 of 1 overlap left')).toBeVisible();
  await expect(dialog.getByText(/no branch or commit is involved/)).toBeVisible();
  await expect(win.getByText('Not saved', { exact: true })).toBeVisible();
  await l.shot('13-two-versions');
  await win.waitForTimeout(800);
  expect(readFileSync(deployFile(), 'utf8')).toBe(theirs);

  await dialog.getByRole('group', { name: 'Overlap 1, your version' }).locator('label', { hasText: 'Use yours' }).click();
  await dialog.getByRole('button', { name: 'Save result' }).click();
  await expect(dialog).toHaveCount(0);
  await eventually(() => expect(readFileSync(deployFile(), 'utf8')).toBe(before.replace('the smoke tests', 'the unit tests')));
  await expect(pm).toContainText('in the release dashboard.');
  await expect(win.getByText('Saved to working tree')).toBeVisible();

  l.git('checkout', '--', DEPLOY);
  await expect(pm).not.toContainText('unit tests', { timeout: 15_000 });
  await win.waitForTimeout(800);
  expect(l.git('status', '--porcelain')).toBe('');
});

test('rename a page file: preview, links rewritten on disk, undo restores everything', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/README.md'));
  await win.getByRole('button', { name: 'Show page file names' }).click();
  await treeMenu('testing.md', /^Rename/);
  const input = win.getByRole('textbox', { name: 'New name for testing.md' });
  await expect(input).toBeFocused();
  await win.keyboard.press('Control+A');
  await win.keyboard.type('testing-guide.md');
  await win.keyboard.press('Enter');
  const dialog = win.getByRole('dialog');
  await expect(dialog).toContainText('Rename "testing.md" to "testing-guide.md"');
  await expect(dialog).toContainText('3 files · 2 links updated');
  await l.shot('13-rename-preview');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
  const undo = win.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await eventually(() =>
    expect(l.git('status', '--porcelain')).toBe(
      ' M docs/guides/deploy.md\n M docs/guides/local-development.md\nR  docs/guides/testing.md -> docs/guides/testing-guide.md\n',
    ),
  );
  expect(readFileSync(join(l.repo, 'docs/guides/deploy.md'), 'utf8')).toContain('[smoke tests](testing-guide.md#smoke-tests)');
  expect(readFileSync(join(l.repo, 'docs/guides/local-development.md'), 'utf8')).toContain('[Testing](testing-guide.md)');
  await undo.click();
  await eventually(() => expect(l.git('status', '--porcelain')).toBe(''));
  // The app has taken the undo in too: the tree shows the page at its old name again. Regression: the next test opened
  // Move for the renamed node, which the tree dropped right then (the disk was already back).
  await expect(win.getByRole('treeitem', { name: 'testing.md' })).toBeVisible({ timeout: 15_000 });
  await expect(win.getByRole('treeitem', { name: 'testing-guide.md' })).toHaveCount(0);
  await win.getByRole('button', { name: 'Show page titles' }).click();
});

test('move a page to another folder from the tree menu: links rewritten, undo', async () => {
  const { win } = l;
  await treeMenu('Testing', /^Move to/);
  const dialog = win.getByRole('dialog');
  await dialog.getByText('runbooks/', { exact: true }).click();
  await l.shot('14-move-dialog');
  await dialog.getByRole('button', { name: 'Move here' }).click();
  // The preview step lists what changes, then Move applies it.
  await expect(dialog).toContainText('Move "Testing" to runbooks/');
  await expect(dialog).toContainText('What will change');
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(win.getByText(/Moved "Testing" · 3 links in 3 files/).first()).toBeVisible({ timeout: 15_000 });
  await eventually(() => expect(l.git('status', '--porcelain')).toMatch(/RM? docs\/guides\/testing\.md -> docs\/runbooks\/testing\.md/));
  expect(readFileSync(join(l.repo, 'docs/guides/deploy.md'), 'utf8')).toContain('(../runbooks/testing.md#smoke-tests)');
  await win.getByRole('button', { name: 'Undo', exact: true }).first().click();
  await eventually(() => expect(l.git('status', '--porcelain')).toBe(''));
  // Back in guides in the tree too (the moved row is titled Testing as well), so a later test starts from there.
  await expect(win.locator('[data-node-id="docs/guides/testing.md"]')).toBeVisible({ timeout: 15_000 });
  await expect(win.locator('[data-node-id="docs/runbooks/testing.md"]')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
