import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, relaunch, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * Settings > Git in the built app (IMPLEMENTATION 3.7 "Finding git"): "Choose…" opens main's native file dialog
 * (replaced here, a dialog cannot be scripted), the host checks the picked file and keeps only a supported git, in
 * its own store; the choice applies without a restart (git keeps working in the open repository: the status bar
 * follows a branch switch) and survives one; "Use the git found automatically" goes back. A renderer cannot hand the
 * host a program to run.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

const isWin = process.platform === 'win32';
const exe = isWin ? 'git.exe' : 'git';
let l: Launched;

/** Replaces main's file dialog: the next "Choose…" picks `path` (`null`: the user cancels); the options main passed are kept. */
async function pickInDialog(path: string | null): Promise<void> {
  await l.app.evaluate(({ dialog }, p) => {
    const g = globalThis as { gitEditTestDialogCalls?: unknown[][] };
    g.gitEditTestDialogCalls = [];
    dialog.showOpenDialog = (async (...args: unknown[]) => {
      g.gitEditTestDialogCalls!.push(args);
      return p === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [p] };
    }) as typeof dialog.showOpenDialog;
  }, path);
}

/** The options of the last file dialog main opened (`showOpenDialog(window, options)`). */
const lastDialogOptions = () =>
  l.app.evaluate(() => {
    const calls = (globalThis as { gitEditTestDialogCalls?: unknown[][] }).gitEditTestDialogCalls ?? [];
    const args = calls.at(-1) ?? [];
    return (args.length > 1 ? args[1] : args[0]) as { title?: string; properties?: string[]; filters?: unknown[]; defaultPath?: string } | undefined;
  });

const gitSection = (win: Page) => win.getByRole('region', { name: 'Git' });
const gitStatus = (win: Page) => win.getByTestId('settings-git-status');
const gitPath = (win: Page) => win.getByTestId('settings-git-path');

/** A second git program on this computer, other than `found`: Git for Windows' `bin\git.exe`, else the git in git's exec path. */
function otherGit(found: string): string {
  const same = (a: string, b: string) => (isWin ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
  const execPath = resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim());
  const candidates = [
    ...(isWin ? [resolve(dirname(found), '..', 'bin', 'git.exe'), resolve(dirname(found), '..', 'mingw64', 'bin', 'git.exe')] : []),
    join(execPath, exe),
  ];
  return candidates.find((c) => existsSync(c) && !same(c, found)) ?? found;
}

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('shows the git found automatically and refuses files that are not a usable git', async () => {
  const { win } = l;
  await go(win, '#/settings?section=git');
  await expect(gitSection(win)).toBeVisible();
  await expect(gitStatus(win)).toHaveText(/^Found automatically · git \d+\.\d+\.\d+/, { timeout: 30_000 });
  const found = (await gitPath(win).textContent())!;
  expect(existsSync(found)).toBe(true);
  await l.shot('settings-git-found');

  // Cancelled: nothing happens. Main opens the dialog for one file, at the git in use.
  await pickInDialog(null);
  await gitSection(win).getByRole('button', { name: 'Choose…' }).click();
  await expect.poll(lastDialogOptions).toMatchObject({ title: 'Choose the git program', defaultPath: dirname(found) });
  const options = (await lastDialogOptions())!;
  expect(options.properties).toContain('openFile');
  expect(options.properties).not.toContain('multiSelections');
  if (isWin) expect(options.filters).toEqual([{ name: 'git (git.exe)', extensions: ['exe'] }]);
  await expect(gitStatus(win)).toHaveText(/^Found automatically/);
  await expect(gitSection(win).getByRole('alert')).toHaveCount(0);

  // A file named git that is no program.
  const fake = join(l.tmp, 'fake-git', exe);
  mkdirSync(dirname(fake), { recursive: true });
  writeFileSync(fake, 'not a program\n');
  await pickInDialog(fake);
  await gitSection(win).getByRole('button', { name: 'Choose…' }).click();
  const alert = gitSection(win).getByRole('alert');
  await expect(alert).toContainText('This file cannot be used');
  await expect(alert).toContainText('could not be run as git');
  await l.shot('settings-git-refused');
  await alert.getByRole('button', { name: 'Dismiss' }).click();
  await expect(alert).toHaveCount(0);

  // Another program: refused by its name, never started.
  await pickInDialog(process.execPath);
  await gitSection(win).getByRole('button', { name: 'Choose…' }).click();
  await expect(alert).toContainText('is not git. Choose the file named');
  await expect(gitStatus(win)).toHaveText(/^Found automatically/);
  await expect(gitPath(win)).toHaveText(found);
});

test('a renderer cannot hand the host a git program, and the old settings.gitPath does nothing', async () => {
  const { win } = l;
  const fake = join(l.tmp, 'fake-git', exe);
  const result = await win.evaluate(async (p) => {
    const g = globalThis as unknown as { __gitedit: { host: { remote: Record<string, (...a: unknown[]) => Promise<unknown>> } } };
    try {
      await g.__gitedit.host.remote['setGitProgram']!(p);
      return 'accepted';
    } catch (err) {
      return (err as { code?: string }).code ?? String(err);
    }
  }, fake);
  expect(result).toBe('PERMISSION_DENIED');
  // An old build's renderer-written setting is ignored (and dropped) by the host.
  await win.evaluate(async (p) => {
    const g = globalThis as unknown as { __gitedit: { host: { remote: Record<string, (...a: unknown[]) => Promise<unknown>> } } };
    await g.__gitedit.host.remote['appDataSet']!('settings', { gitPath: p });
  }, fake);
  await expect(gitStatus(win)).toHaveText(/^Found automatically/);
});

test('chooses another git: "Chosen by you", applied at once, git keeps working in the open repository', async () => {
  const { win } = l;
  const found = (await gitPath(win).textContent())!;
  const other = otherGit(found);
  await pickInDialog(other);
  await gitSection(win).getByRole('button', { name: 'Choose…' }).click();
  await expect(gitStatus(win)).toHaveText(/^Chosen by you · git \d+\.\d+\.\d+/);
  await expect(gitPath(win)).toHaveText(other);
  await expect(gitSection(win).getByRole('button', { name: 'Use the git found automatically' })).toBeVisible();
  const state = (await win.evaluate(() =>
    (globalThis as unknown as { __gitedit: { host: { remote: { gitProgram(): Promise<unknown> } } } }).__gitedit.host.remote.gitProgram(),
  )) as { inUse: { path: string; source: string }; chosenPath: string };
  expect(state).toMatchObject({ chosenPath: other, inUse: { path: other, source: 'chosen' } });
  await l.shot('settings-git-chosen');

  // Git still works in the open repository, now through the chosen program: a branch made outside follows in the status bar.
  await win.getByRole('button', { name: 'Back' }).click();
  await expect(win.getByRole('tree')).toBeVisible();
  l.git('checkout', '-q', '-b', 'e2e/chosen-git');
  await expect(statusBar(win)).toContainText('e2e/chosen-git', { timeout: 30_000 });
  l.git('checkout', '-q', '-');
  await expect(statusBar(win)).not.toContainText('e2e/chosen-git', { timeout: 30_000 });
});

test('the choice survives a restart; "Use the git found automatically" goes back', async () => {
  const found = await l.win.evaluate(() =>
    (globalThis as unknown as { __gitedit: { host: { remote: { gitProgram(): Promise<{ chosenPath: string | null }> } } } }).__gitedit.host.remote.gitProgram(),
  );
  l = await relaunch(l);
  const { win } = l;
  await openFolder(l);
  await go(win, '#/settings?section=git');
  await expect(gitStatus(win)).toHaveText(/^Chosen by you · git /, { timeout: 30_000 });
  await expect(gitPath(win)).toHaveText(found.chosenPath!);
  await gitSection(win).getByRole('button', { name: 'Use the git found automatically' }).click();
  await expect(gitStatus(win)).toHaveText(/^Found automatically · git /);
  await expect(gitSection(win).getByRole('button', { name: 'Use the git found automatically' })).toHaveCount(0);
  await win.getByRole('button', { name: 'Back' }).click();
  l.git('checkout', '-q', '-b', 'e2e/automatic-git');
  await expect(statusBar(win)).toContainText('e2e/automatic-git', { timeout: 30_000 });
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
