import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, eventually, launch, openFolder, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * Merge main into the branch on real data (built app, `--state merge-ready`): MergeStart preview counts, start
 * (uncommitted work set aside in a GitEdit stash), resolve the two Deploy to production conflicts and the Glossary
 * conflict with mine / theirs / both / undo / edit, finish (a two-parent merge commit through the pre-commit hook),
 * the set-aside work put back and no stash left (FR-GIT-06, FR-GIT-07, FR-GIT-14; MergeStart and Merge boards).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(150_000);

let l: Launched;
const conflictMarkers = /^(<<<<<<<|=======|>>>>>>>)/m;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('merge-ready');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('MergeStart: preview of what main brings', async () => {
  const { win } = l;
  expect(l.git('status', '--porcelain')).toBe(' M docs/architecture/backend.md\n?? docs/architecture/data-model.md\n');
  await statusBar(win)
    .getByRole('button', { name: /Open branch menu$/ })
    .click();
  await win.getByRole('menuitem', { name: /^Merge/ }).click();
  const dlg = win.getByRole('dialog', { name: 'Merge branches' });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("3 commits you don't have yet", { timeout: 20_000 });
  await expect(dlg).toContainText('3 pages merge cleanly');
  await expect(dlg).toContainText('Backend services, Database failover, Incident response');
  await expect(dlg).toContainText('2 pages need your decision');
  await expect(dlg).toContainText('Deploy to production, Glossary');
  await expect(dlg).toContainText('Your 2 uncommitted changes are set aside during the merge and put back afterwards.');
  await l.shot('30-merge-start');
  await dlg.getByRole('button', { name: 'Start merge' }).click();
  await expect(win.getByTestId('screen-merge')).toBeVisible({ timeout: 30_000 });
  await expect(win.getByText('0 of 3 conflicts resolved')).toBeVisible();
  // Started by GitEdit: MERGE_HEAD, the work in a tagged stash, the conflicts in the index.
  expect(l.git('stash', 'list')).toMatch(/GitEdit: merge main into docs\/deploy-guide/);
  expect(l.git('status', '--porcelain')).toContain('UU docs/guides/deploy.md');
  expect(l.git('status', '--porcelain')).toContain('UU docs/glossary.md');
  await l.shot('31-merge');
});

test('Merge: resolve Deploy to production (mine, then theirs) and Glossary (both, undo, edit)', async () => {
  const { win } = l;
  const header = win.locator('main header').first();
  await expect(header).toContainText('Deploy to production');
  await expect(header).toContainText('2 of 2 conflicts left');
  // The label wraps the visually hidden checkbox, so the test clicks what the user clicks.
  await win.getByRole('group', { name: 'Conflict 1, mine version' }).locator('label', { hasText: 'Use mine' }).click();
  await expect(header).toContainText('1 of 2 conflicts left');
  await win.getByRole('button', { name: 'Next conflict' }).click();
  await expect(header).toContainText('Conflict 2 of 2');
  await l.shot('32-merge-conflict-2');
  await win.getByRole('group', { name: 'Conflict 2, theirs version' }).locator('label', { hasText: 'Use theirs' }).click();
  await expect(header).toContainText('All conflicts resolved');
  await expect(win.getByText('2 of 3 conflicts resolved')).toBeVisible();

  await win
    .getByRole('link', { name: /Glossary/ })
    .or(win.getByRole('button', { name: /Glossary/ }))
    .first()
    .click();
  await expect(header).toContainText('Glossary');
  await expect(header).toContainText('1 of 1 conflict left');
  await win.getByRole('group', { name: 'Conflict 1, mine version' }).locator('label', { hasText: 'Use mine' }).click();
  await win.getByRole('group', { name: 'Conflict 1, theirs version' }).locator('label', { hasText: 'Use theirs' }).click();
  await expect(win.getByText(/Conflict 1 resolved · kept both/).first()).toBeVisible();
  await l.shot('33-merge-glossary-both');
  await win.getByRole('button', { name: 'Undo' }).click();
  await expect(win.getByRole('group', { name: 'Conflict 1, theirs version' }).getByRole('checkbox')).not.toBeChecked();
  await expect(win.getByRole('group', { name: 'Conflict 1, mine version' }).getByRole('checkbox')).toBeChecked();
  await win.getByRole('button', { name: 'Redo' }).click();
  await expect(win.getByRole('group', { name: 'Conflict 1, theirs version' }).getByRole('checkbox')).toBeChecked();
  // Edit the result by hand.
  await win.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const ta = win.getByRole('textbox', { name: /Result for conflict 1/ });
  await expect(ta).toBeVisible();
  const text = await ta.inputValue();
  expect(text).toContain('**Local development**');
  expect(text).toContain('**Lead time**');
  await ta.fill(`${text}\n- **E2E**: Added while resolving the merge.`);
  await l.shot('34-merge-edit');
  await win.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(win.getByText('3 of 3 conflicts resolved')).toBeVisible();
  await expect(win.getByText('Ready. Finishing creates the merge commit.')).toBeVisible();
});

test('Finish: two-parent merge commit, work put back, no stash, clean history', async () => {
  const { win } = l;
  const before = l.git('rev-parse', 'HEAD').trim();
  await win.getByRole('button', { name: 'Finish merge' }).click();
  await eventually(() => expect(l.git('rev-parse', 'HEAD').trim()).not.toBe(before), 30_000);
  const [p1, p2] = l.git('log', '-1', '--format=%P').trim().split(' ');
  expect(p1).toBe(before);
  expect(p2).toBe(l.manifest.merge.fromSha);
  expect(l.git('log', '-1', '--format=%s')).toBe('Merge branch main into docs/deploy-guide\n');
  // The set-aside work is back on top of main's version; nothing else is left over.
  await eventually(() => expect(l.git('status', '--porcelain')).toBe(' M docs/architecture/backend.md\n?? docs/architecture/data-model.md\n'));
  await eventually(() => expect(l.git('stash', 'list')).toBe(''));
  expect(() => l.git('rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
  const deploy = readFileSync(join(l.repo, 'docs/guides/deploy.md'), 'utf8');
  expect(deploy).not.toMatch(conflictMarkers);
  expect(deploy).toContain('This guide walks through shipping a release of the platform, from a');
  expect(deploy).toContain('job in the release dashboard. It takes about 12 minutes.');
  const glossary = readFileSync(join(l.repo, 'docs/glossary.md'), 'utf8');
  expect(glossary).not.toMatch(conflictMarkers);
  expect(glossary).toContain('**Local development**');
  expect(glossary).toContain('**Lead time**');
  expect(glossary).toContain('**E2E**: Added while resolving the merge.');
  l.git('fsck', '--no-progress');
  await expect(win.getByTestId('screen-merge')).toBeHidden();
  const ahead = l.git('rev-list', '--count', '@{upstream}..HEAD').trim();
  await expect(statusBar(win)).toContainText(`↑${ahead} ↓0`);
  await l.shot('35-merge-done');
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
