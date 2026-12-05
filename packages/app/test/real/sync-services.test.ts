// @vitest-environment node
/// <reference types="node" />
/**
 * Sync, Pull, Fetch and Push of the real git service against the design fixture's bare remote, in the situations a
 * remote puts a user in: a colleague changed the page being edited, the branch was deleted on the remote (a merged pull
 * request), the user's git settings allow fast-forward pulls only, a repository with no remote (FR-GIT-03, FR-GIT-12,
 * Q-18, D-36).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gitErrorToast, gitOutcomeToast } from '../../src/dialogs/branch/flow';
import { describeError } from '../../src/services/errors';
import { commitLabel, commitScope } from '../../src/screens/changes/model';
import { menuModel } from '../../src/overlays/BranchMenu';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

const T = 90_000;
const enc = (s: string) => new TextEncoder().encode(s);

/** A colleague's commit on the remote branch, from a clone of it. */
function colleagueCommit(h: GitHarness, change: (other: string) => void, branch = 'docs/deploy-guide'): void {
  const other = join(h.dir, `other-${Math.random().toString(36).slice(2, 8)}`);
  execFileSync('git', ['clone', '-q', '--branch', branch, h.manifest.layout.remote, other], { stdio: 'pipe' });
  change(other);
  git(other, ['add', '-A']);
  git(other, ['-c', 'user.name=Col', '-c', 'user.email=c@example.com', 'commit', '-q', '--no-verify', '-m', 'docs: colleague']);
  git(other, ['push', '-q', 'origin', branch]);
}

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
      const branch = h.services.git.state.get()!.branch!;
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
      const branch = h.services.git.state.get()!.branch!;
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

describe('Sync while two pages are edited and one of them also changed on the remote (D-36, FR-GIT-02, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  /** The colleague's and the user's wording of the same words of the page; returns the user's text of it. */
  const overlap = async (words: string, theirs: string, mine: string): Promise<string> => {
    colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(words, theirs)));
    const text = readFileSync(join(h.repo, PAGE), 'utf8').replace(words, mine);
    await write(PAGE, text);
    return text;
  };
  const form = () => {
    const scope = commitScope(h.services.git.changes.get(), h.services.git.state.get()?.operation ?? null);
    return { ...scope, label: commitLabel(scope.staged, scope.unstaged) };
  };
  const groups = () => {
    const g = h.services.git.changes.get()!.groups;
    return { staged: g.staged.map((e) => e.path), unstaged: g.unstaged.map((e) => e.path), conflicted: g.conflicted.map((e) => e.path) };
  };
  const stillOverlapping = (err: unknown) => {
    expect(err).toMatchObject({ code: 'MERGE_CONFLICT', details: expect.objectContaining({ reason: 'overlap', paths: [PAGE] }) });
    const g = describeError(err);
    expect(g.title).toBe('Sort out the overlapping changes first');
    expect(g.message).toContain('Getting started still has both versions');
    expect(g.actions.map((a) => a.id)).not.toContain('open-merge');
  };

  it(
    'leaves the other page unstaged, says which page still has both versions, and Commit all commits both once it is sorted out',
    async () => {
      await h.services.git.push().result;
      const mine = await overlap('first merged change', 'first change on the docs', 'first change in the docs');
      await write(GLOSSARY, `${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nMy other edit.\n`);
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(2));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
      await h.services.git.refresh();
      // The staging is as the user left it: nothing staged.
      expect(groups()).toEqual({ staged: [], unstaged: [GLOSSARY], conflicted: [PAGE] });
      expect(form()).toEqual({ staged: 0, unstaged: 2, all: true, label: 'Commit all 2 files' });
      // Both versions still in the page: committing, staging it or pulling again says which page, nothing is staged.
      stillOverlapping(await h.services.git.commit({ message: 'docs: x', signoff: false, all: true }).result.catch((e: unknown) => e));
      stillOverlapping(await h.services.git.stage([PAGE]).catch((e: unknown) => e));
      stillOverlapping(await h.services.git.pull().result.catch((e: unknown) => e));
      expect(git(h.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\n M ${GLOSSARY}\n`);
      // Sorted out by hand, keeping the user's wording: the form's Commit all commits both pages.
      await write(PAGE, mine);
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: form().all }).result;
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.repo, ['show', `HEAD:${PAGE}`])).toContain('first change in the docs');
      expect(git(h.repo, ['show', `HEAD:${GLOSSARY}`])).toContain('My other edit.');
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'a commit of the staged pages marks the sorted-out page resolved and leaves its edit unstaged',
    async () => {
      const mine = await overlap('fresh laptop', 'new computer', 'new machine');
      await write(GLOSSARY, `${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nAnother edit.\n`);
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(2));
      await h.services.git.stage([GLOSSARY]);
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
      await h.services.git.refresh();
      expect(groups()).toEqual({ staged: [GLOSSARY], unstaged: [], conflicted: [PAGE] });
      expect(form()).toEqual({ staged: 1, unstaged: 1, all: false, label: 'Commit 1 file' });
      stillOverlapping(await h.services.git.commit({ message: 'docs: x', signoff: false }).result.catch((e: unknown) => e));
      await write(PAGE, mine);
      await h.services.git.commit({ message: 'docs: glossary', signoff: false, all: form().all }).result;
      expect(git(h.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(GLOSSARY);
      expect(git(h.repo, ['status', '--porcelain'])).toBe(` M ${PAGE}\n`);
    },
    T,
  );
});

describe('Sync that pulls a colleague’s commit while a page is staged (FR-GIT-01, FR-GIT-03, D-36)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));

  it(
    'the page stays staged, so the form still commits only it',
    async () => {
      // Regression: putting the set-aside edits back cleanly unstaged every staged page ("Commit 1 file" became
      // "Commit all 2 files").
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, GLOSSARY), `${readFileSync(join(other, GLOSSARY), 'utf8')}\nColleague words.\n`));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await write('docs/faq.md', '# FAQ\n\nNot staged.\n');
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(2));
      await h.services.git.stage([PAGE]);
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'fast-forward', pushed: 'up-to-date' });
      await h.services.git.refresh();
      const g = h.services.git.changes.get()!.groups;
      expect({ staged: g.staged.map((e) => e.path), unstaged: g.unstaged.map((e) => e.path) }).toEqual({ staged: [PAGE], unstaged: ['docs/faq.md'] });
      const s = commitScope(h.services.git.changes.get(), h.services.git.state.get()?.operation ?? null);
      expect(commitLabel(s.staged, s.unstaged)).toBe('Commit 1 file');
      expect(git(h.repo, ['status', '--porcelain'])).toBe(`M  ${PAGE}\n?? docs/faq.md\n`);
      expect(readFileSync(join(h.repo, GLOSSARY), 'utf8')).toContain('Colleague words.');
    },
    T,
  );
});

describe('Sync’s overlap sorted out by hand with a marker line left, or in a page that shows markers (FR-GIT-01, FR-GIT-03, FR-CHECK-18)', () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
    // A repository without the design fixture's own marker hook (the usual case): only the app stops the commit.
    rmSync(join(h.repo, '.git', 'hooks', 'pre-commit'), { force: true });
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  const overlap = async (words: string, theirs: string, mine: string) => {
    colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(words, theirs)));
    await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace(words, mine));
    await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
    expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
    await h.services.git.refresh();
    await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
  };
  const stillOverlapping = (err: unknown) =>
    expect(err).toMatchObject({ code: 'MERGE_CONFLICT', details: expect.objectContaining({ reason: 'overlap', paths: [PAGE] }) });

  it(
    'a page where only the >>>>>>> line is left is not marked resolved or committed',
    async () => {
      // Regression: a file counted as conflicted only with both a <<<<<<< and a >>>>>>> line, so Commit all committed
      // the closing marker the user forgot, and Mark resolved staged it.
      await h.services.git.push().result;
      await overlap('fresh laptop', 'new computer', 'new machine');
      // Keep mine: delete from <<<<<<< through =======, but not the closing line.
      const lines = readFileSync(join(h.repo, PAGE), 'utf8').split('\n');
      const [open, mid] = [lines.findIndex((l) => l.startsWith('<<<<<<<')), lines.findIndex((l) => l.startsWith('======='))];
      const sorted = [...lines.slice(0, open), ...lines.slice(mid + 1)];
      await write(PAGE, sorted.join('\n'));
      stillOverlapping(await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result.catch((e: unknown) => e));
      stillOverlapping(await h.services.git.stage([PAGE]).catch((e: unknown) => e));
      stillOverlapping(await h.services.git.stageAll().catch((e: unknown) => e));
      expect(git(h.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\n`);
      // Once that line is gone too, Commit all commits the page.
      await write(PAGE, sorted.filter((l) => !l.startsWith('>>>>>>>')).join('\n'));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      const committed = git(h.repo, ['show', `HEAD:${PAGE}`]);
      expect([committed.includes('new machine'), /^(?:<{7}|>{7})/m.test(committed)]).toEqual([true, false]);
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'a page that shows conflict markers as an example is marked resolved and committed once the overlap is sorted out',
    async () => {
      // Regression: the page's own markers counted as git's, so Commit all, Mark resolved, Stage all and Sync refused
      // the page for good, and nothing else gets it out of the conflicted state (Discard and switches refuse it too).
      const example = '\n## What a conflict looks like\n\n```text\n<<<<<<< HEAD\nOur line.\n=======\nTheir line.\n>>>>>>> feature\n```\n';
      writeFileSync(join(h.repo, PAGE), `${readFileSync(join(h.repo, PAGE), 'utf8')}${example}`);
      git(h.repo, ['commit', '-q', '--no-verify', '-am', 'docs: conflict example']);
      await h.services.git.refresh();
      await h.services.git.push().result;
      await overlap('your first merged change', 'your first change on the docs', 'your first change in the docs');
      // git's markers next to the example's still count.
      stillOverlapping(await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result.catch((e: unknown) => e));
      // Sorted out by hand, keeping the user's wording; the example stays as it was.
      const mine = git(h.repo, ['show', `HEAD:${PAGE}`]).replace('your first change on the docs', 'your first change in the docs');
      await write(PAGE, mine);
      // With one more marker line than the page has of its own, it still has git's.
      await write(PAGE, `${mine}>>>>>>> Stashed changes\n`);
      stillOverlapping(await h.services.git.stage([PAGE]).catch((e: unknown) => e));
      await write(PAGE, mine);
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.repo, ['show', `HEAD:${PAGE}`])).toBe(mine);
    },
    T,
  );
});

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

describe('Sync’s overlap sorted out by keeping the remote’s version (FR-GIT-02, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const IMG = 'docs/images/diagram.png';
  const COPY = 'docs/images/diagram (mine).png';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, data: string | Uint8Array) =>
    h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, typeof data === 'string' ? enc(data) : data);
  const form = () => {
    const s = commitScope(h.services.git.changes.get(), h.services.git.state.get()?.operation ?? null);
    return commitLabel(s.staged, s.unstaged);
  };
  const png = (seed: number) =>
    Uint8Array.from({ length: 64 }, (_, i) => (i < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i]! : (seed * 31 + i * 7) & 0xff));
  // Regression: Commit all staged the file, which then matched the last commit, and git refused the empty commit, so
  // the user got "Nothing to commit" for a commit the form said would hold 1 file.
  const commitAll = async () => {
    expect(form()).toBe('Commit all 1 file');
    const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true }).result;
    expect(out).toMatchObject({ markedResolved: 1, sha: '', files: 0, pushed: false });
    expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    await until(() => expect(h.services.git.changes.get()?.groups.conflicted).toEqual([]));
  };

  it(
    'a page: Commit all marks it resolved and says there was nothing to commit',
    async () => {
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps' });
      await h.services.git.refresh();
      // Keep the colleague's version: the page is now as in the pulled commit.
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      await commitAll();
    },
    T,
  );

  it(
    'an image: keeping the remote’s by deleting the "(mine)" copy, Commit all marks it resolved',
    async () => {
      mkdirSync(join(h.repo, 'docs/images'), { recursive: true });
      writeFileSync(join(h.repo, IMG), png(1));
      git(h.repo, ['add', IMG]);
      git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: image']);
      await h.services.git.refresh();
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, IMG), png(2)));
      await write(IMG, png(3));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ kind: 'copy' }] });
      rmSync(join(h.repo, COPY));
      await h.services.git.refresh();
      await commitAll();
    },
    T,
  );
});

describe('Commit & push after keeping the remote’s version of an overlap, with a commit of the user’s to push (FR-GIT-02, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));

  it(
    'marks the page resolved and pushes the commit Sync held back',
    async () => {
      // Regression: the commit returned before the push, so the user's commit stayed unpushed and nothing said so.
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      writeFileSync(join(h.repo, GLOSSARY), `${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nMore words.\n`);
      git(h.repo, ['commit', '-q', '--no-verify', '-am', 'docs: glossary']);
      await h.services.git.refresh();
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', pushed: 'skipped', ahead: 1 });
      await h.services.git.refresh();
      // Keep the colleague's version.
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true, push: true }).result;
      expect(out).toMatchObject({ markedResolved: 1, sha: '', files: 0, pushed: true });
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.manifest.layout.remote, ['log', '-1', '--format=%s', 'docs/deploy-guide']).trim()).toBe('docs: glossary');
      await until(() => expect(h.services.git.state.get()?.upstream).toMatchObject({ ahead: 0, behind: 0 }));
    },
    T,
  );

  it(
    'with nothing to push, it pushes nothing',
    async () => {
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('new computer', 'newer computer')));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('new computer', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', ahead: 0 });
      await h.services.git.refresh();
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true, push: true }).result;
      expect(out).toMatchObject({ markedResolved: 1, pushed: false });
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe('Sync while an image the user replaced was also replaced on the remote (FR-GIT-03)', () => {
  const IMG = 'docs/images/diagram.png';
  const COPY = 'docs/images/diagram (mine).png';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const png = (seed: number) =>
    Uint8Array.from({ length: 64 }, (_, i) => (i < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i]! : (seed * 31 + i * 7) & 0xff));
  const disk = (path: string) => new Uint8Array(readFileSync(join(h.repo, path)));

  it(
    'keeps the user’s version next to it, says so, and Commit all does not drop it',
    async () => {
      mkdirSync(join(h.repo, 'docs/images'), { recursive: true });
      writeFileSync(join(h.repo, IMG), png(1));
      git(h.repo, ['add', IMG]);
      git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: image']);
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, IMG), png(2)));
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, IMG, png(3));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      const before = h.services.git.state.get();
      const outcome = await h.services.git.sync().result;
      expect(outcome).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: IMG, kind: 'copy', copy: { path: COPY, title: 'diagram (mine).png' } }] });
      expect(gitOutcomeToast('sync', outcome, before, h.services.git.state.get()).description).toBe(
        "Pulled the new commits. diagram.png now has the remote's version, and yours is next to it as diagram (mine).png: keep the one you want and delete the other.",
      );
      expect(disk(IMG)).toEqual(png(2));
      expect(disk(COPY)).toEqual(png(3));
      // Commit all before choosing one: nothing of the user's is lost.
      await h.services.git.refresh();
      await h.services.git.commit({ message: 'docs: image', signoff: false, all: true }).result;
      expect(new Uint8Array(execFileSync('git', ['show', `HEAD:${COPY}`], { cwd: h.repo }))).toEqual(png(3));
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe("Read and the preview with the repository's own conflict-marker-size (FR-GIT-07)", () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it("shows the region between git's markers of that length as its lines, not as a heading", async () => {
    // Regression: the render request never carried the attribute, so markers shorter than seven rendered as Markdown
    // (`===` made the remote's line a heading).
    writeFileSync(join(h.repo, '.gitattributes'), '*.md conflict-marker-size=3\n');
    const text = '# Getting started\n\n<<< Updated upstream\nFrom Priya.\n===\nFrom Maria.\n>>> Stashed changes\n';
    writeFileSync(join(h.repo, PAGE), text);
    await until(async () => {
      const v = await h.services.pages.view(PAGE);
      expect(v.rendered.blocks.map((b) => b.kind)).toEqual(['heading', 'conflict']);
    });
    const preview = await h.services.pages.render({ path: PAGE, text, variant: 'preview' });
    expect(preview.blocks.map((b) => b.kind)).toEqual(['heading', 'conflict']);
  }, 60_000);
});

describe('the stash entry git keeps the edits of Sync’s overlap in (FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  /** The stash list, newest first: `<commit id> <message>`. */
  const stashes = () => git(h.repo, ['stash', 'list', '--format=%H %gs']).split('\n').filter(Boolean);
  /** Time for the app to act on what it saw (it must not drop the entry). */
  const settle = () => new Promise((r) => setTimeout(r, 600));
  /** The colleague's and the user's wording of the same words of the page: Sync overlaps. Returns git's new entry and the user's text. */
  const overlap = async (words: string, theirs: string, mine: string) => {
    colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(words, theirs)));
    const text = readFileSync(join(h.repo, PAGE), 'utf8').replace(words, mine);
    await write(PAGE, text);
    await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
    const before = new Set(stashes());
    expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
    await h.services.git.refresh();
    await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
    const added = stashes().filter((s) => !before.has(s));
    expect(added).toEqual([expect.stringMatching(/^[0-9a-f]{40} autostash$/)]);
    return { autostash: added[0]!, mine: text };
  };

  it(
    'goes once the page is sorted out and marked resolved, not while it has both versions, and never the user’s own',
    async () => {
      // Regression: git's entry stayed in the stash list after the page was resolved, one more for every overlap.
      await h.services.git.push().result;
      const { autostash, mine } = await overlap('fresh laptop', 'new computer', 'new machine');
      // The user's own entry, stored in another tool after it: git's is no longer the newest.
      const message = 'On docs/deploy-guide: my own';
      const oid = git(h.repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', message]).trim();
      git(h.repo, ['update-ref', '--create-reflog', '-m', message, 'refs/stash', oid]);
      const own = `${oid} ${message}`;
      expect(stashes()).toEqual([own, autostash]);
      // Both versions still in the page: Mark resolved refuses, and the entry stays.
      await expect(h.services.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'overlap' } });
      // Sorted out by hand but not marked resolved yet: still conflicted, the entry stays.
      await write(PAGE, mine);
      await h.services.git.refresh();
      await settle();
      expect(stashes()).toEqual([own, autostash]);
      // Mark resolved: git's entry goes, by its commit id; the user's stays.
      await h.services.git.stage([PAGE]);
      await until(() => expect(stashes()).toEqual([own]));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false }).result;
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'stays while git’s marker lines are in the page, also when another tool marked it resolved',
    async () => {
      const own = stashes();
      const { autostash, mine } = await overlap('your first merged change', 'your first change on the docs', 'your first change in the docs');
      git(h.repo, ['add', PAGE]);
      await h.services.git.refresh();
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted).toEqual([]));
      await settle();
      expect(stashes()).toEqual([autostash, ...own]);
      // The markers go: so does the entry.
      await write(PAGE, mine);
      await until(() => expect(stashes()).toEqual(own));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'goes when the sorted-out page is committed, also when it was sorted out while the app was closed',
    async () => {
      const own = stashes();
      const first = await overlap('the staging cluster', 'the test cluster', 'the staging environment');
      // Commit all once it is sorted out.
      await write(PAGE, first.mine);
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await until(() => expect(stashes()).toEqual(own));
      await h.services.git.push().result;

      // Another overlap, sorted out and committed in another tool while the app is closed: the entry goes when it opens.
      const second = await overlap('after your first week', 'after a week', 'after your first month');
      expect(stashes()).toEqual([second.autostash, ...own]);
      const w = await h.restart(() => {
        writeFileSync(join(h.repo, PAGE), second.mine);
        git(h.repo, ['add', PAGE]);
        git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: sorted out elsewhere']);
      });
      expect(w.opened.kind).toBe('opened');
      await until(() => expect(stashes()).toEqual(own));
    },
    T,
  );
});
