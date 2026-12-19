// @vitest-environment node
/// <reference types="node" />
/**
 * Sync, Pull, Fetch and Push of the real git service against the design fixture's bare remote, in the situations a
 * remote puts a user in: a colleague changed the page being edited, the branch was deleted on the remote (a merged pull
 * request), the user's git settings allow fast-forward pulls only, a repository with no remote (FR-GIT-03, FR-GIT-12,
 * Q-18, D-36).
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, enc, colleagueCommit } from './syncServices';

describe('Sync’s overlap in a page whose marker examples the merge adds or drops (FR-GIT-01, FR-GIT-03, FR-CHECK-18)', () => {
  const PAGE = 'docs/getting-started.md';
  const example = (word: string) =>
    `\n## What a conflict looks like (${word})\n\n\`\`\`text\n<<<<<<< HEAD\nOur line.\n=======\nTheir line.\n>>>>>>> feature\n\`\`\`\n`;
  let h: GitHarness;
  beforeEach(async () => {
    h = await createGitHarness('clean');
    rmSync(join(h.repo, '.git', 'hooks', 'pre-commit'), { force: true });
  }, 120_000);
  afterEach(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  const sync = async () => {
    await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
    expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
    await h.services.git.refresh();
  };

  it(
    'each side added an example: the page sorted out is committed',
    async () => {
      // Regression: the page had more marker lines than either side, though git's were gone, so it was stuck conflicted.
      await h.services.git.push().result;
      colleagueCommit(h, (other) => {
        const t = readFileSync(join(other, PAGE), 'utf8');
        writeFileSync(
          join(other, PAGE),
          t.replace('fresh laptop', 'new computer').replace('## Make your first change', `${example('A').trimStart()}\n## Make your first change`),
        );
      });
      await write(PAGE, `${readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine')}${example('B')}`);
      await sync();
      const sorted = `${git(h.repo, ['show', `HEAD:${PAGE}`]).replace('new computer', 'new machine')}${example('B')}`;
      await write(PAGE, sorted);
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.repo, ['show', `HEAD:${PAGE}`])).toBe(sorted);
    },
    T,
  );

  it(
    'the colleague deleted the example the user edited: git’s closing line left over is not committed',
    async () => {
      // Regression: the page had no more >>>>>>> lines than the user's side, which has the example, so it was committed.
      writeFileSync(join(h.repo, PAGE), `${readFileSync(join(h.repo, PAGE), 'utf8')}${example('X')}`);
      git(h.repo, ['commit', '-q', '--no-verify', '-am', 'docs: conflict example']);
      await h.services.git.refresh();
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(example('X'), '\n')));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('Our line.', 'Our changed line.'));
      await sync();
      // Keeps the colleague's deletion, but not git's closing line.
      const lines = readFileSync(join(h.repo, PAGE), 'utf8').split('\n');
      const [open, close] = [lines.findIndex((l) => l.startsWith('<<<<<<< Updated upstream')), lines.findIndex((l) => l.startsWith('>>>>>>> Stashed changes'))];
      expect([open >= 0, close > open]).toEqual([true, true]);
      await write(PAGE, [...lines.slice(0, open), ...lines.slice(close)].join('\n'));
      const err = await h.services.git.commit({ message: 'docs: keep the deletion', signoff: false, all: true }).result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'MERGE_CONFLICT', details: expect.objectContaining({ reason: 'overlap', paths: [PAGE] }) });
      await expect(h.services.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
      expect(git(h.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\n`);
      expect(git(h.repo, ['log', '-1', '--format=%s']).trim()).toBe('docs: colleague');
    },
    T,
  );
});

describe('Sync with a page moved on one side (FR-GIT-01, FR-GIT-03, FR-TREE-05)', () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeEach(async () => {
    h = await createGitHarness('clean');
    rmSync(join(h.repo, '.git', 'hooks', 'pre-commit'), { force: true });
  }, 120_000);
  afterEach(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  /** Commit all right after Sync, without touching the page: refused, nothing committed. */
  const commitAllRefused = async (moved: string) => {
    expect(readFileSync(join(h.repo, moved), 'utf8')).toMatch(/^<<<<<<< Updated upstream:/m);
    const err = await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MERGE_CONFLICT', details: expect.objectContaining({ reason: 'overlap' }) });
    expect(git(h.repo, ['log', '-1', '--format=%s']).trim()).toBe('docs: colleague');
  };

  it(
    'an overlap in a page the colleague moved: Commit all does not commit git’s markers',
    async () => {
      // Regression: git labels its markers `Updated upstream:<path>` when the sides' paths differ, and those lines did not
      // count as git's, so the page counted as sorted out and Commit all committed both versions with the markers.
      await h.services.git.push().result;
      colleagueCommit(h, (other) => {
        git(other, ['mv', PAGE, 'docs/start.md']);
        writeFileSync(join(other, 'docs/start.md'), readFileSync(join(other, 'docs/start.md'), 'utf8').replace('fresh laptop', 'new computer'));
      });
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps' });
      await h.services.git.refresh();
      await commitAllRefused('docs/start.md');
    },
    T,
  );

  it(
    'an overlap in a page the user moved: Commit all does not commit git’s markers',
    async () => {
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      const MOVED = 'docs/guides/getting-started.md';
      const plan = await h.services.workspace.plan({ kind: 'move', source: PAGE, targetFolder: 'docs/guides' });
      await h.services.workspace.apply(plan.id);
      await until(() => expect(git(h.repo, ['status', '--porcelain'])).toContain(`${PAGE} -> ${MOVED}`));
      await write(MOVED, readFileSync(join(h.repo, MOVED), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(readFileSync(join(h.repo, MOVED), 'utf8')).toContain('new machine'));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps' });
      await h.services.git.refresh();
      await commitAllRefused(MOVED);
    },
    T,
  );

  it(
    'the user moved a page the colleague changed: the move stays staged, with the colleague’s change',
    async () => {
      // Regression: the old page came back into the index with the colleague's change and the moved one was staged
      // without it, so "Commit 1 file" committed a copy and the colleague's sentence showed as the user's own edit.
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      const MOVED = 'docs/guides/getting-started.md';
      const plan = await h.services.workspace.plan({ kind: 'move', source: PAGE, targetFolder: 'docs/guides' });
      await h.services.workspace.apply(plan.id);
      await until(() => expect(git(h.repo, ['status', '--porcelain'])).toContain(`${PAGE} -> ${MOVED}`));
      const before = git(h.repo, ['status', '--porcelain']);
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'fast-forward' });
      await h.services.git.refresh();
      expect(git(h.repo, ['status', '--porcelain'])).toBe(before);
      expect(git(h.repo, ['ls-files', '--', PAGE])).toBe('');
      expect(git(h.repo, ['show', `:${MOVED}`])).toContain('new computer');
      expect(readFileSync(join(h.repo, MOVED), 'utf8')).toContain('new computer');
      await until(() =>
        expect(h.services.git.changes.get()!.groups.staged.map((e) => `${e.path}${e.oldPath ? ` <- ${e.oldPath}` : ''}`)).toEqual([`${MOVED} <- ${PAGE}`]),
      );
    },
    T,
  );
});
