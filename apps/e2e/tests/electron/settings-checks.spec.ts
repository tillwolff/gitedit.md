import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, unexpectedErrors, type Launched } from './support';

/**
 * Settings > Checks in the built app (FR-CHECK-15, FR-CHECK-19): the rows of the repository's shared checks files
 * (`.gitedit/checks.json`, `.gitedit/dictionary.txt`) read through the host and follow the files on disk (the
 * project dictionary's word count, the problems of `checks.json`). "Create file" saves the starter file through the
 * workspace (git sees a new file), then main opens it with `shell.openPath` (replaced here, so no editor starts:
 * the stub records the path). Main builds that path from the window's repository root: a renderer can name only the
 * two files, nothing else.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;

/** Replaces `shell.openPath` in main: records the path and answers `result` (`''` = opened, else the OS's error). */
async function stubOpenPath(result = ''): Promise<void> {
  await l.app.evaluate(({ shell }, r) => {
    const g = globalThis as { gitEditTestOpened?: string[] };
    g.gitEditTestOpened = [];
    shell.openPath = (async (p: string) => {
      g.gitEditTestOpened!.push(p);
      return r;
    }) as typeof shell.openPath;
  }, result);
}

/** Paths main handed to `shell.openPath` since the last stub. */
const opened = () => l.app.evaluate(() => (globalThis as { gitEditTestOpened?: string[] }).gitEditTestOpened ?? []);

/** Same file (Windows compares paths without case). */
const samePath = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

const section = (win: Page) => win.getByRole('region', { name: 'Checks' });
const fileLine = (win: Page, kind: 'config' | 'dictionary') => win.getByTestId(`settings-checks-${kind}-file`);
const row = (win: Page, title: string) =>
  section(win)
    .locator('.ge-settings-row')
    .filter({ has: win.locator('.ge-settings-row__title', { hasText: title }) });

/** The app's Changes (git status through the host), as paths. */
const changedPaths = (win: Page) =>
  win.evaluate(() => {
    const g = globalThis as unknown as {
      __gitedit: { services: { git: { changes: { get(): { groups: Record<string, readonly { path: string }[]> } | null } } } };
    };
    const c = g.__gitedit.services.git.changes.get();
    return c ? Object.values(c.groups).flatMap((list) => list.map((e) => e.path)) : [];
  });

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('"Create file": the starter checks.json is saved (a new file for git and in Changes) and main opens it', async () => {
  const { win } = l;
  const config = join(l.repo, '.gitedit', 'checks.json');
  expect(existsSync(config)).toBe(false);
  await stubOpenPath();
  await go(win, '#/settings?section=checks');
  await expect(section(win)).toBeVisible();
  await expect(fileLine(win, 'config')).toHaveText('.gitedit/checks.json · Not created yet', { timeout: 30_000 });
  await expect(fileLine(win, 'dictionary')).toHaveText('.gitedit/dictionary.txt · Not created yet');
  await l.shot('settings-checks-not-created');

  await row(win, 'Repository settings').getByRole('button', { name: 'Create file' }).click();
  await expect(fileLine(win, 'config')).toHaveText('.gitedit/checks.json');
  await expect(row(win, 'Repository settings').getByRole('button', { name: 'Open file' })).toBeVisible();
  expect(readFileSync(config, 'utf8')).toBe('{\n  "version": 1\n}\n');
  await expect.poll(opened).toHaveLength(1);
  expect(samePath((await opened())[0]!, config)).toBe(true);
  expect(l.git('status', '--porcelain', '--', '.gitedit')).toContain('?? .gitedit/checks.json');
  await expect.poll(() => changedPaths(win), { timeout: 15_000 }).toContain('.gitedit/checks.json');

  // The dictionary: one comment line, no words yet; "Open file" afterwards opens it as it is.
  await row(win, 'Project dictionary').getByRole('button', { name: 'Create file' }).click();
  await expect(fileLine(win, 'dictionary')).toHaveText('.gitedit/dictionary.txt · 0 words');
  const dict = join(l.repo, '.gitedit', 'dictionary.txt');
  expect(readFileSync(dict, 'utf8')).toBe('# Project words for spelling checks, one per line\n');
  await row(win, 'Project dictionary').getByRole('button', { name: 'Open file' }).click();
  await expect.poll(opened).toHaveLength(3);
  const paths = await opened();
  expect(samePath(paths[1]!, dict) && samePath(paths[2]!, dict)).toBe(true);
  expect(readFileSync(dict, 'utf8')).toBe('# Project words for spelling checks, one per line\n');
});

test('the rows follow the files on disk: the word count, problems in checks.json, a deleted file', async () => {
  const { win } = l;
  const config = join(l.repo, '.gitedit', 'checks.json');
  const dict = join(l.repo, '.gitedit', 'dictionary.txt');
  writeFileSync(dict, '# Project words\nHelm\nkubectl\nTerraform\n');
  await expect(fileLine(win, 'dictionary')).toHaveText('.gitedit/dictionary.txt · 3 words', { timeout: 15_000 });
  writeFileSync(config, '{\n  "version": 1,\n  "language": "english",\n  "rules": { "a11y/link-text": "loud" }\n}\n');
  await expect(fileLine(win, 'config')).toHaveText('.gitedit/checks.json · 2 problems in this file', { timeout: 15_000 });
  await expect(section(win).getByRole('list', { name: 'Problems in .gitedit/checks.json' }).getByRole('listitem')).toHaveText([
    'Line 3: Expected a language tag such as "en-US" or "de-DE"; using the default.',
    'Line 4: Expected "off", "error", "warning" or "info"; this setting is ignored.',
  ]);
  await l.shot('settings-checks-problems');
  rmSync(dict);
  await expect(fileLine(win, 'dictionary')).toHaveText('.gitedit/dictionary.txt · Not created yet', { timeout: 15_000 });
  writeFileSync(dict, 'Helm\n');
  await expect(fileLine(win, 'dictionary')).toHaveText('.gitedit/dictionary.txt · 1 word', { timeout: 15_000 });
  writeFileSync(config, '{ "version": 1 }\n');
  await expect(fileLine(win, 'config')).toHaveText('.gitedit/checks.json', { timeout: 15_000 });
  await l.shot('settings-checks-files');
});

test('a file no app opens: the reason under its row; a renderer cannot name any other file', async () => {
  const { win } = l;
  await stubOpenPath('Failed to open path');
  await row(win, 'Repository settings').getByRole('button', { name: 'Open file' }).click();
  const alert = row(win, 'Repository settings').getByRole('alert');
  await expect(alert).toContainText('The file could not be opened');
  await expect(alert).toContainText('No app opened .gitedit/checks.json: Failed to open path. Choose an app for .json files, or show the file in its folder.');
  await l.shot('settings-checks-open-failed');
  await alert.getByRole('button', { name: 'Dismiss' }).click();
  await expect(alert).toHaveCount(0);

  // Straight through the main port: only the two names, no paths.
  const answers = await win.evaluate(async () => {
    const g = globalThis as unknown as { __gitedit: { main: { remote: { openRepositoryFile(p: unknown): Promise<void> } } } };
    const out: string[] = [];
    for (const p of ['../../outside.json', '.gitedit/config.yml', 'C:\\Windows\\System32\\notepad.exe', '/etc/passwd', '.GITEDIT/checks.json', 42]) {
      try {
        await g.__gitedit.main.remote.openRepositoryFile(p);
        out.push('opened');
      } catch (err) {
        out.push((err as { code?: string }).code ?? String(err));
      }
    }
    return out;
  });
  expect(answers).toEqual(Array(6).fill('INVALID_ARGUMENT'));
  // Only the one press reached the OS.
  expect(await opened()).toHaveLength(1);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
