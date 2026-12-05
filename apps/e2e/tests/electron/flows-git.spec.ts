import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, eventually, go, launch, openFolder, pageRoute, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * Git flows on real data (built app, `--state changes`): Changes (stage, commit, push to the bare remote), the
 * branch menu (fetch and pull an upstream commit, new branch, switch with stash and back), Compare main with the
 * branch (rendered and source), page history with time travel and restore (FR-GIT-01..09, FR-DIFF-01..05).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(150_000);

let l: Launched;
const BRANCH = 'docs/deploy-guide';

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('changes');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

const openBranchMenu = async () => {
  await statusBar(l.win)
    .getByRole('button', { name: /^Branch .* Open branch menu$/ })
    .click();
  await expect(l.win.getByTestId('overlay-branch-menu')).toBeVisible();
};

test('Changes: groups from git, diffs, stage, commit, push to the bare remote', async () => {
  const { win } = l;
  await expect(statusBar(win)).toContainText('↑2 ↓0');
  await win.getByRole('link', { name: 'Review 4 changes in 3 pages, not committed' }).click();
  const screen = win.getByTestId('screen-changes');
  await expect(screen).toBeVisible();
  const side = win.getByRole('region', { name: 'Changes', exact: true });
  const staged = side.getByRole('region', { name: 'Staged', exact: true });
  const unstaged = side.getByRole('region', { name: 'Unstaged', exact: true });
  await expect(staged).toContainText('Staged · 2');
  await expect(staged).toContainText('Deploy to production');
  await expect(staged).toContainText('pipeline.png');
  await expect(unstaged).toContainText('Unstaged · 2');
  await expect(unstaged).toContainText('Backend services');
  await expect(unstaged).toContainText('Data model');
  // The first change is selected: a rendered diff of the staged page.
  const panel = win.getByTestId('diff-panel');
  await expect(panel).toContainText('Deploy to production');
  await expect(panel.getByTestId('rendered-diff')).toBeVisible();
  // The new Pipeline diagram renders in the sandbox.
  await expect(panel.locator('figure.ge-mermaid--ready .ge-mermaid__canvas svg').first()).toBeVisible({ timeout: 30_000 });
  await l.shot('20-changes');
  await panel.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(panel.getByTestId('source-diff').or(panel.getByTestId('source-diff-codemirror'))).toBeVisible();
  await panel.getByRole('button', { name: 'Rendered', exact: true }).click();

  // The row action shows on the selected row.
  await unstaged.getByRole('link', { name: /Backend services/ }).click();
  await expect(panel).toContainText('Backend services');
  await unstaged.getByRole('button', { name: 'Stage architecture/backend.md' }).click();
  await eventually(() => expect(l.git('diff', '--cached', '--name-only')).toContain('docs/architecture/backend.md'));
  await expect(staged).toContainText('Staged · 3');
  const message = win.getByRole('textbox', { name: 'Commit message' });
  await message.fill('docs: e2e commit of the deploy guide');
  await win.getByRole('button', { name: /^Commit 3 files$/ }).click();
  await eventually(() => expect(l.git('log', '-1', '--format=%s')).toBe('docs: e2e commit of the deploy guide\n'), 30_000);
  expect(l.git('status', '--porcelain')).toBe('?? docs/architecture/data-model.md\n');
  await expect(statusBar(win)).toContainText('↑3 ↓0');

  await openBranchMenu();
  await win.getByRole('menuitem', { name: /^Push/ }).click();
  await eventually(() => expect(l.git('rev-parse', `origin/${BRANCH}`)).toBe(l.git('rev-parse', 'HEAD')), 30_000);
  expect(l.gitIn(l.manifest.layout.remote, 'rev-parse', BRANCH)).toBe(l.git('rev-parse', 'HEAD'));
  await expect(statusBar(win)).toContainText('↑0 ↓0');
  await win.keyboard.press('Escape');
});

test('Branch menu: fetch and pull a commit pushed by someone else', async () => {
  const { win } = l;
  const other = join(l.tmp, 'other');
  l.gitIn(l.tmp, 'clone', '-q', '-b', BRANCH, l.manifest.layout.remote, other);
  appendFileSync(join(other, 'docs/getting-started.md'), '\nA line from a teammate.\n');
  l.gitIn(other, '-c', 'core.hooksPath=.nohooks', 'commit', '-q', '-am', 'docs: teammate change');
  l.gitIn(other, 'push', '-q', 'origin', BRANCH);

  await openBranchMenu();
  await l.shot('21-branch-menu');
  await win.getByRole('menuitem', { name: /^Fetch/ }).click();
  await expect(statusBar(win)).toContainText('↑0 ↓1', { timeout: 30_000 });
  await expect(win.getByRole('menuitem', { name: /^Pull/ })).toContainText('↓1');
  await win.getByRole('menuitem', { name: /^Pull/ }).click();
  await expect(statusBar(win)).toContainText('↑0 ↓0', { timeout: 30_000 });
  expect(l.git('log', '-1', '--format=%s')).toBe('docs: teammate change\n');
  await win.keyboard.press('Escape');
});

test('Branch menu: new branch, switch with stash, and back', async () => {
  const { win } = l;
  await openBranchMenu();
  await win.getByRole('menuitem', { name: /^New branch/ }).click();
  const dlg = win.getByTestId('dialog-new-branch');
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText('Branches in this repository start with docs/');
  await l.shot('22-new-branch');
  const name = dlg.getByRole('textbox').first();
  await expect(name).toHaveValue('docs/');
  await name.click();
  await win.keyboard.press('End');
  await win.keyboard.type('e2e-flow');
  await dlg.getByRole('button', { name: 'Create branch' }).click();
  await eventually(() => expect(l.git('branch', '--show-current')).toBe('docs/e2e-flow\n'));
  await expect(statusBar(win)).toContainText('docs/e2e-flow');
  // The untracked page came along.
  expect(existsSync(join(l.repo, 'docs/architecture/data-model.md'))).toBe(true);

  await win.keyboard.press('Control+B');
  const picker = win.getByTestId('overlay-open-branch');
  await expect(picker).toBeVisible();
  await expect(picker).toContainText('Now on');
  await expect(picker).toContainText('You have 1 uncommitted change');
  await l.shot('23-branch-picker');
  await picker.getByText('Stash them here and open the branch clean').click();
  await picker
    .getByRole('option', { name: new RegExp(`^${BRANCH}`) })
    .first()
    .click();
  await picker.getByRole('button', { name: `Open ${BRANCH}` }).click();
  await eventually(() => expect(l.git('branch', '--show-current')).toBe(`${BRANCH}\n`));
  expect(l.git('status', '--porcelain')).toBe('');
  expect(l.git('stash', 'list')).toMatch(/GitEdit: Changes set aside on docs\/e2e-flow/);
  await expect(win.getByText(/Your changes are set aside on docs\/e2e-flow/)).toBeVisible();

  // Opening the branch again puts the work back.
  await win.keyboard.press('Control+B');
  await expect(picker).toBeVisible();
  await picker
    .getByRole('option', { name: /^docs\/e2e-flow/ })
    .first()
    .click();
  await picker.getByRole('button', { name: 'Open docs/e2e-flow' }).click();
  await eventually(() => expect(l.git('branch', '--show-current')).toBe('docs/e2e-flow\n'));
  await eventually(() => expect(l.git('status', '--porcelain')).toBe('?? docs/architecture/data-model.md\n'));
  await eventually(() => expect(l.git('stash', 'list')).toBe(''));
  await expect(win.getByText('Your changes on docs/e2e-flow are back.')).toBeVisible();
  // Back on the branch the rest of the suite expects (carry the untracked page along), from the branch menu.
  await openBranchMenu();
  await win.getByRole('menuitem', { name: /^Open branch/ }).click();
  await expect(picker).toBeVisible();
  await picker.getByText('Take them to the new branch').click();
  await picker
    .getByRole('option', { name: new RegExp(`^${BRANCH}`) })
    .first()
    .click();
  await picker.getByRole('button', { name: `Open ${BRANCH}` }).click();
  await eventually(() => expect(l.git('branch', '--show-current')).toBe(`${BRANCH}\n`));
});

test('Compare main with the branch: what the branch changed, rendered and source', async () => {
  const { win } = l;
  await openBranchMenu();
  await win.getByRole('menuitem', { name: /^Compare with main/ }).click();
  const screen = win.getByTestId('screen-compare');
  await expect(screen).toBeVisible();
  await expect(win).toHaveURL(/#\/compare\?base=main&compare=docs%2Fdeploy-guide/);
  const summary = win.getByTestId('compare-summary');
  await expect(summary).toContainText(/\d+ files? changed across \d+ commits?/);
  // From the merge base: main's own commits (Database failover, Incident response) are not shown reversed.
  const files = win.getByRole('region', { name: 'Compare', exact: true });
  await expect(files.getByText('Deploy to production').first()).toBeVisible();
  await expect(files.getByText('Local development').first()).toBeVisible();
  await expect(files.getByText('Database failover')).toHaveCount(0);
  const panel = win.getByTestId('diff-panel');
  await files.getByText('Deploy to production').first().click();
  await expect(panel.getByTestId('rendered-diff')).toBeVisible();
  await l.shot('24-compare-rendered');
  await panel.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(panel.getByTestId('source-diff').or(panel.getByTestId('source-diff-codemirror'))).toBeVisible();
  await l.shot('25-compare-source');
  await panel.getByRole('button', { name: 'Rendered', exact: true }).click();
});

test('History: commits following the rename, time travel, restore and undo', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/guides/deploy.md'));
  await win.getByRole('button', { name: 'Page history' }).click();
  const history = win.getByTestId('history-panel');
  await expect(history).toBeVisible();
  await expect(history).toContainText('docs: add Friday deploy freeze');
  await expect(history).toContainText('renamed from');
  await expect(history).toContainText('docs/deploy.md');
  await l.shot('26-history');
  await history.getByText('docs: add Friday deploy freeze').click();
  const banner = win.getByTestId('time-travel-banner');
  await expect(banner).toContainText(/Old version · Sep 12, 2026 · [0-9a-f]{7} · read-only/);
  await expect(win.getByText('2026-08-30').first()).toBeVisible();
  await expect(win.locator('.ge-markdown').first()).not.toContainText('Use the hotfix process instead');
  await l.shot('27-history-old-version');
  await banner.getByRole('button', { name: 'Restore this version' }).click();
  const confirm = win.getByRole('alertdialog', { name: 'Restore this version?' });
  await expect(confirm).toContainText('Restore this version?');
  await l.shot('28-restore-confirm');
  await confirm.getByRole('button', { name: 'Restore this version' }).click();
  await eventually(() => expect(l.git('status', '--porcelain', '--', 'docs/guides/deploy.md')).toBe(' M docs/guides/deploy.md\n'));
  expect(l.git('diff', '--', 'docs/guides/deploy.md')).toMatch(/^-.*Deploys are frozen on Fridays after 14:00 UTC\. Use the/m);
  await expect(win.getByText(/Restored "Deploy to production" from [0-9a-f]{7}/)).toBeVisible();
  await win.getByRole('button', { name: 'Undo', exact: true }).first().click();
  await eventually(() => expect(l.git('status', '--porcelain', '--', 'docs/guides/deploy.md')).toBe(''));
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
