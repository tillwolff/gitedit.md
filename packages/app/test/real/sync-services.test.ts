// @vitest-environment node
/// <reference types="node" />
/**
 * Sync, Pull, Fetch and Push of the real git service against the design fixture's bare remote, in the situations a
 * remote puts a user in: a colleague changed the page being edited, the branch was deleted on the remote (a merged pull
 * request), the user's git settings allow fast-forward pulls only, a repository with no remote (FR-GIT-03, FR-GIT-12,
 * Q-18, D-36).
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitErrorToast, gitOutcomeToast } from '../../src/dialogs/branch/flow';
import { describeError } from '../../src/services/errors';
import { menuModel } from '../../src/overlays/BranchMenu';
import { createGitHarness, currentBranch, git, until, type GitHarness } from './gitHarness';
import { T, enc, colleagueCommit } from './syncServices';

describe('the branch was deleted on the remote, as after a merged pull request (FR-GIT-03, FR-GIT-12)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const remoteBranches = () => git(h.manifest.layout.remote, ['branch', '--list', '--format=%(refname:short)']).split('\n').filter(Boolean);

  it(
    'Sync and Pull say so and offer to switch to the main branch; nothing publishes the branch again',
    async () => {
      const branch = currentBranch(h.repo);
      await h.services.git.push().result;
      git(h.manifest.layout.remote, ['branch', '-D', branch]);
      // Without a Fetch first: the pull finds nothing to pull from.
      for (const run of [() => h.services.git.sync(), () => h.services.git.pull()]) {
        const err = await run().result.catch((e: unknown) => e);
        expect(err).toMatchObject({ code: 'NO_UPSTREAM', details: expect.objectContaining({ reason: 'gone' }) });
        const g = describeError(err);
        expect(g.title).toBe('This branch was deleted on the remote');
        expect(g.actions.map((a) => a.id)).toEqual(['switch-default-branch', 'publish-again', 'dismiss']);
        expect(gitErrorToast(h.services, err, 'sync').action?.label).toBe('Switch to main');
      }
      expect(remoteBranches()).not.toContain(branch);
      await until(() => expect(h.services.git.state.get()?.upstream).toMatchObject({ gone: true }));
      // Fetch tells the deleted branch from the others (it prunes), and Sync still does not publish it again.
      await h.services.git.fetch().result;
      expect(h.services.git.state.get()?.upstream).toMatchObject({ gone: true });
      await expect(h.services.git.sync().result).rejects.toMatchObject({ code: 'NO_UPSTREAM', details: expect.objectContaining({ reason: 'gone' }) });
      expect(remoteBranches()).not.toContain(branch);
      // Publishing it again is the user's choice: Push.
      expect(await h.services.git.push().result).toMatchObject({ pushed: 'created' });
      expect(remoteBranches()).toContain(branch);
    },
    T,
  );

  it(
    'the status bar, the Branch menu and Commit & push say so too, and Commit & push does not publish it again',
    async () => {
      const branch = currentBranch(h.repo);
      git(h.manifest.layout.remote, ['branch', '-D', branch]);
      await h.services.git.fetch().result;
      await until(() => expect(h.services.git.state.get()?.upstream).toMatchObject({ gone: true, deleted: true }));
      const items = menuModel(h.services.git.state.get()!, new Date(), null);
      expect(items.find((i) => i.id === 'push')).toMatchObject({ label: 'Publish again', disabled: false });
      expect(items.find((i) => i.id === 'pull')).toMatchObject({ meta: 'Deleted on the remote', disabled: true });
      // The user keeps working on it and presses Commit & push: the commit is made, the branch is not published.
      const PAGE = 'docs/getting-started.md';
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, PAGE, enc(`${readFileSync(join(h.repo, PAGE), 'utf8')}\nMore.\n`));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.commitContext()).toMatchObject({ hasUpstream: false, upstreamDeleted: true });
      const notes: { message: string; error?: unknown }[] = [];
      const off = h.ctx.notifications.subscribe((n) => void notes.push(n));
      try {
        const out = await h.services.git.commit({ message: 'docs: more', signoff: false, all: true, push: true }).result;
        expect(out.pushed).toBe(false);
      } finally {
        off();
      }
      expect(remoteBranches()).not.toContain(branch);
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      const note = notes.find((n) => /deleted on the remote/.test(n.message));
      expect(note?.message).toMatch(/^Committed [0-9a-f]{7}, but did not push it: .* was deleted on the remote\.$/);
      expect(note?.error).toMatchObject({ code: 'NO_UPSTREAM', details: { reason: 'gone' } });
    },
    T,
  );

  it(
    'a remote repository that is gone is not reported as no connection',
    async () => {
      const origin = h.manifest.layout.remote;
      renameSync(origin, `${origin}-moved`);
      try {
        for (const run of [() => h.services.git.fetch(), () => h.services.git.push()]) {
          const err = await run().result.catch((e: unknown) => e);
          expect(err).toMatchObject({ code: 'NOT_FOUND', details: expect.objectContaining({ reason: 'remote-missing' }) });
          expect(describeError(err).title).toBe('The remote repository was not found');
        }
      } finally {
        renameSync(`${origin}-moved`, origin);
      }
    },
    T,
  );
});

describe('Sync with the user setting pull.ff=only on a branch that diverged (Q-18, FR-GIT-03)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k];
    await h?.dispose();
  }, 60_000);

  it(
    'explains the setting and offers a one-off rebase, which brings the commits in so the push goes through',
    async () => {
      // The fixture's branch has 2 commits to push; a colleague pushed one meanwhile.
      colleagueCommit(h, (other) => writeFileSync(join(other, 'docs/colleague.md'), '# Colleague\n\nText.\n'));
      // The user's git config: pull.ff=only (through git's environment: no config file is written).
      Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pull.ff', GIT_CONFIG_VALUE_0: 'only' });
      for (const run of [() => h.services.git.sync(), () => h.services.git.pull()]) {
        const err = await run().result.catch((e: unknown) => e);
        expect(err).toMatchObject({ code: 'NON_FAST_FORWARD', details: expect.objectContaining({ reason: 'ff-only' }) });
        expect(describeError(err).title).toBe('Both sides have new commits');
        const toast = gitErrorToast(h.services, err, 'sync');
        expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Put my commits on top', 'Merge them']);
      }
      // What "Put my commits on top" runs: this one pull rebases, then the push goes through.
      expect(await h.services.git.pull({ strategy: 'rebase' }).result).toMatchObject({ pulled: 'rebased' });
      expect(await h.services.git.push().result).toMatchObject({ pushed: 'pushed', ahead: 0, behind: 0 });
      expect(git(h.repo, ['log', '-1', '--format=%s', 'HEAD~2']).trim()).toBe('docs: colleague');
    },
    T,
  );
});

describe('Sync while the page being edited also changed on the remote (D-36, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const SENTENCE = 'This page gets you from a fresh laptop to your first merged change.';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'says the edit overlaps the remote change and where, instead of "Synced"; the edit is in the page',
    async () => {
      await h.services.git.push().result;
      colleagueCommit(h, (other) =>
        writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(SENTENCE, 'This page gets a new hire to their first change.')),
      );
      // The user's uncommitted edit of the same sentence, written as the editor writes it.
      const mine = readFileSync(join(h.repo, PAGE), 'utf8').replace(SENTENCE, 'This page takes you from a new laptop to your first merged change.');
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, PAGE, enc(mine));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      const before = h.services.git.state.get();
      const outcome = await h.services.git.sync().result;
      expect(outcome).toMatchObject({ pulled: 'overlaps', pushed: 'skipped', overlaps: [{ path: PAGE, title: 'Getting started' }] });
      await h.services.git.refresh();
      const toast = gitOutcomeToast('sync', outcome, before, h.services.git.state.get());
      expect(toast.title).toBe('Your edit of Getting started overlaps a change from the remote');
      expect(toast.tone).toBe('error');
      expect(toast.action?.label).toBe('Open Getting started');
      const text = readFileSync(join(h.repo, PAGE), 'utf8');
      expect(text).toContain('takes you from a new laptop');
      expect(text).toContain('a new hire');
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      expect(h.services.git.state.get()?.operation).toBeNull();

      // Sorted out by hand: Commit all marks it resolved and commits it.
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, PAGE, enc(mine));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.repo, ['show', 'HEAD:docs/getting-started.md'])).toContain('takes you from a new laptop');
    },
    T,
  );

  it(
    'Pull says so too',
    async () => {
      const GLOSSARY = 'docs/glossary.md';
      colleagueCommit(h, (other) => writeFileSync(join(other, GLOSSARY), `${readFileSync(join(other, GLOSSARY), 'utf8')}\nFrom Priya.\n`));
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, GLOSSARY, enc(`${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nFrom Maria.\n`));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      // The commit above is not pushed: the pull rebases it onto the colleague's.
      const outcome = await h.services.git.pull().result;
      expect(outcome).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: GLOSSARY, title: 'Glossary' }] });
      expect(git(h.repo, ['log', '-2', '--format=%s']).split('\n').filter(Boolean)).toEqual(['docs: my wording', 'docs: colleague']);
    },
    T,
  );
});
