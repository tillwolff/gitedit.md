// @vitest-environment node
/// <reference types="node" />
/**
 * Two windows on one desktop host core (the second-instance case): what they keep in app data in memory, the user
 * settings and the recent repositories (FR-REPO-04), is merged on every write and followed when the other window
 * changes it (HostApi v9 `app-data-changed`), so neither window writes its older copy over the other's change.
 */
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

const T = 90_000;

describe('settings in two windows', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'keeps both windows’ changes, and each window follows the other’s',
    async () => {
      const w2 = await h.newWindow();
      await h.services.settings.update({ theme: 'dark' });
      // Window 2 still shows the theme it loaded, then changes something else.
      await w2.services.settings.update({ treeLabels: 'filename' });
      const stored = (await h.ctx.appData.get<Record<string, unknown>>('settings')) ?? {};
      expect(stored).toMatchObject({ theme: 'dark', treeLabels: 'filename' });
      // Each window shows the other's change too.
      expect(w2.services.settings.value.get().theme).toBe('dark');
      await until(() => expect(h.services.settings.value.get().treeLabels).toBe('filename'));
      // Window 1 writes again: window 2's change stays.
      await h.services.settings.update({ fontScale: 110 });
      expect(await h.ctx.appData.get('settings')).toMatchObject({ theme: 'dark', treeLabels: 'filename', fontScale: 110 });
      await until(() => expect(w2.services.settings.value.get().fontScale).toBe(110));
    },
    T,
  );
});

describe('recent repositories in two windows (FR-REPO-04)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'shows the folder another window opened, and keeps it when this window changes the list',
    async () => {
      // The host names folders as git does (forward slashes on Windows).
      const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
      const stored = async () => (await h.ctx.appData.get<{ absPath: string; lastBranch: string }[]>('recent-repositories')) ?? [];
      const w2 = await h.newWindow();
      const wt = join(h.dir, 'wt-recent');
      git(h.repo, ['worktree', 'add', '--quiet', '-b', 'docs/recent-wt', wt]);
      expect((await w2.services.repositories.open(wt)).kind).toBe('opened');
      const opened = norm(await realpath(wt));
      // Window 1's Welcome lists it (one row per repository: its newest folder).
      await until(() => expect(h.services.repositories.recent.get().map((r) => norm(r.absPath))).toEqual([opened]));
      // Window 1 switches branches: its recent record gets the new branch, the other window's folder stays.
      await h.services.git.checkout({ name: 'main', localChanges: 'carry' }).result;
      await until(async () => expect((await stored()).find((r) => norm(r.absPath) === norm(h.repo))?.lastBranch).toBe('main'));
      expect((await stored()).map((r) => norm(r.absPath))).toEqual(expect.arrayContaining([opened, norm(h.repo)]));
    },
    T,
  );
});
