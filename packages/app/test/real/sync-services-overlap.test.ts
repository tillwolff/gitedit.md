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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeError } from '../../src/services/errors';
import { commitLabel, commitScope } from '../../src/screens/changes/model';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, enc, colleagueCommit } from './syncServices';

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
