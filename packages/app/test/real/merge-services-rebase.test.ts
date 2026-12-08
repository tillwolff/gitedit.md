// @vitest-environment node
/// <reference types="node" />
/**
 * The real merge service against the design fixture through the desktop host core and real git (MergeStart and
 * Merge boards; FR-GIT-06, FR-GIT-07, FR-GIT-14, FR-GIT-04):
 * - the full round trip of the Merge board (`--state merge-ready`: main into docs/deploy-guide, 2 conflicts in
 *   Deploy to production and 1 in Glossary), ending with the set-aside work put back and a clean `git fsck`;
 * - re-entry after the window closed, a failing pre-commit hook on Finish, then Cancel putting everything back;
 * - a merge started in another tool (`--state merging`): detected, resolved view, cancelled, its own stash untouched;
 * - assets (hidden in the page tree by default) in the preview, among the clean files and as whole-file conflicts.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pushPullDisabled } from '../../src/dialogs/branch/names';
import { describeError } from '../../src/services/errors';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, GLOSSARY, sessionOf, noSession, porcelain, mergeHead, divergeOn } from './mergeServices';

describe('a pull stopped at your commit while another page was edited (a rebase; --state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'Finish names the edited page and keeps the decided session; once it is staged, Finish goes on',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      // HEAD is detached while the pull is stopped; the status bar still names the branch, and its upstream with the
      // branch's counts (the branch moves only once the pull is finished), not "no upstream" (`—`, "Publish branch").
      const count = (range: string) => Number(git(h.repo, ['rev-list', '--count', range]).trim());
      expect(h.services.git.state.get()).toMatchObject({
        branch: null,
        upstream: {
          name: 'origin/docs/deploy-guide',
          ahead: count('origin/docs/deploy-guide..refs/heads/docs/deploy-guide'),
          behind: count('refs/heads/docs/deploy-guide..origin/docs/deploy-guide'),
          gone: false,
        },
        operation: { kind: 'rebase', branch: 'docs/deploy-guide' },
      });
      expect(h.services.git.state.get()?.upstream?.behind).toBe(1);
      // Push waits for the pull too. Regression: it said "You are not on a branch right now (detached HEAD)" while the
      // status bar named the branch, with a Retry that could not work until the pull was finished.
      const pushErr = await h.services.git.push().result.catch((e: unknown) => e);
      expect(pushErr).toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
      expect(describeError(pushErr).actions[0]).toMatchObject({ id: 'open-merge' });
      const page = await h.services.merge.conflictedPage(PAGE);
      await h.services.merge.resolve(PAGE, page.regions[0]!.id, { kind: 'mine' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      // Pages stay editable while the pull is open, and editors write to the disk (D-36): git will not go on.
      const glossary = readFileSync(join(h.repo, GLOSSARY), 'utf8');
      writeFileSync(join(h.repo, GLOSSARY), `${glossary}\nEdited during the pull.\n`);
      const step = git(h.repo, ['rev-parse', 'REBASE_HEAD']).trim();
      const err = await h.services.merge.finish().result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: [GLOSSARY] } });
      // The screen says which page and what to do (not "commit or stash", which a stopped pull cannot do).
      expect(describeError(err)).toMatchObject({ title: 'You have local changes', message: expect.stringContaining(GLOSSARY) });
      // The user started a pull, not a rebase.
      expect(describeError(err).message).not.toMatch(/rebase/i);
      // Nothing moved, and the session stays decided for a retry (not an empty "merged on its own" one).
      expect(git(h.repo, ['rev-parse', 'REBASE_HEAD']).trim()).toBe(step);
      const kept = await sessionOf(h.services, (x) => x.kind === 'rebase');
      expect(kept).toMatchObject({ conflictsTotal: 1, conflictsResolved: 1, conflictedPages: [expect.objectContaining({ path: PAGE })] });

      // Staged, the edit goes along with the commit.
      await h.services.git.stage([GLOSSARY]);
      await h.services.merge.finish().result;
      await noSession(h.services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
      expect(git(h.repo, ['branch', '--show-current']).trim()).toBe('docs/deploy-guide');
      expect(readFileSync(join(h.repo, PAGE), 'utf8')).toBe('# Team notes\n\nFrom Maria.\n');
      expect(readFileSync(join(h.repo, GLOSSARY), 'utf8')).toContain('Edited during the pull.');
      expect(porcelain(h)).toEqual([]);
    },
    T,
  );
});

describe('a pull stopped at a merge (pull.rebase=false in the user’s git config; --state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  // The user's git config asks for merges (Q-18: it wins over the repository's pull strategy). Given as environment
  // config, so no config file is written.
  const names = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const;
  const saved = names.map((k) => process.env[k]);
  let h: GitHarness;
  beforeAll(async () => {
    process.env['GIT_CONFIG_COUNT'] = '1';
    process.env['GIT_CONFIG_KEY_0'] = 'pull.rebase';
    process.env['GIT_CONFIG_VALUE_0'] = 'false';
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
    names.forEach((k, i) => {
      const v = saved[i];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }, 60_000);

  it(
    'Push waits for it, as Sync does: HEAD stays on the branch, and the remote has the commits the merge brings in',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      const remoteTip = git(h.manifest.layout.remote, ['rev-parse', 'docs/deploy-guide']).trim();
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts', pushed: 'skipped' });
      // A merge (a session without `kind`), not a rebase.
      await sessionOf(h.services, (x) => x.kind !== 'rebase' && x.conflictsTotal === 1);
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'merge' || !g.upstream || g.upstream.behind === 0) throw new Error('no merge with the upstream counts');
        return g;
      });
      expect(st).toMatchObject({ branch: 'docs/deploy-guide', upstream: { name: 'origin/docs/deploy-guide', behind: 1, gone: false } });
      expect(st.upstream?.ahead).toBeGreaterThan(0);
      // The Branch menu and the Git graph header do not offer it.
      expect(pushPullDisabled(st, false)).toEqual({ push: true, pull: true });
      // Regression: the push ran and was always rejected ("The remote has new commits"), and its "Pull, then push"
      // could not work either, while the status bar said Sync waits until the merge is finished.
      const pushErr = await h.services.git.push().result.catch((e: unknown) => e);
      expect(pushErr).toMatchObject({ code: 'OPERATION_IN_PROGRESS', details: { kind: 'merge' } });
      expect(describeError(pushErr).actions[0]).toMatchObject({ id: 'open-merge' });
      expect(mergeHead(h)).toBe(true);
      expect(git(h.manifest.layout.remote, ['rev-parse', 'docs/deploy-guide']).trim()).toBe(remoteTip);

      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(mergeHead(h)).toBe(false);
    },
    T,
  );
});

describe('a pull stopped at your commit across a restart (a rebase; --state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'stays GitEdit’s own pull at the next commit after the app restarted',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      writeFileSync(join(h.repo, PAGE), '# Team notes\n\nFrom Maria, again.\n');
      git(h.repo, ['commit', '--quiet', '--no-verify', '-am', 'docs: my second change']);
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1 && !x.startedElsewhere);

      // The app quits and starts again: the host no longer knows it started the rebase, the saved session does.
      const w = await h.restart();
      const s = await sessionOf(w.services, (x) => x.kind === 'rebase' && x.message === 'docs: my change');
      expect(s).toMatchObject({ startedElsewhere: false });
      expect(w.services.git.state.get()?.operation).toMatchObject({ kind: 'rebase', startedByGitEdit: true });
      const page = await w.services.merge.conflictedPage(PAGE);
      await w.services.merge.resolve(PAGE, page.regions[0]!.id, { kind: 'theirs' });
      await sessionOf(w.services, (x) => x.conflictsResolved === 1);
      await w.services.merge.finish().result;

      // Stopped at the next commit: still GitEdit's pull ("Pull in progress", Branch menu "Open pull").
      const s2 = await sessionOf(w.services, (x) => x.kind === 'rebase' && x.message === 'docs: my second change');
      expect(s2).toMatchObject({ startedElsewhere: false, conflictsTotal: 1, conflictsResolved: 0 });
      const st = await until(() => {
        const g = w.services.git.state.get();
        if (g?.operation?.kind !== 'rebase') throw new Error('no rebase');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(true);
      await w.services.merge.abort().result;
      await noSession(w.services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
    },
    T,
  );
});

describe('a pull stopped at your commit with a page staged (a rebase; --state clean, FR-GIT-14, FR-GIT-01, D-36)', () => {
  const NOTES = 'docs/team-notes.md';
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeEach(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterEach(async () => {
    await h?.dispose();
  }, 60_000);
  const enc = (s: string) => new TextEncoder().encode(s);
  /** The pull stops at the user's commit to the notes, with the getting-started page staged and the FAQ not. */
  const stopWithStaging = async (n: number) => {
    divergeOn(h, 'docs/deploy-guide', NOTES, `# Team notes\n\nFrom Priya, ${n}.\n`, `# Team notes\n\nFrom Maria, ${n}.\n`);
    await h.services.git.refresh();
    const id = h.ctx.requireRepo().repoId;
    await h.ctx.host.remote.fsWriteFile(id, PAGE, enc(readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', `new machine ${n}`)));
    await h.ctx.host.remote.fsWriteFile(id, 'docs/faq.md', enc(`# FAQ\n\nNot staged, ${n}.\n`));
    await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(2));
    await h.services.git.stage([PAGE]);
    const before = porcelain(h);
    expect(before).toEqual(['?? docs/faq.md', `M  ${PAGE}`]);
    expect(await h.services.git.sync().result).toMatchObject({ pulled: 'conflicts', pushed: 'skipped' });
    await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
    return before;
  };

  it(
    'Cancel puts the staging back as it was',
    async () => {
      // Regression: git puts the changes the pull set aside back without their staging when the rebase is cancelled (or
      // finished), so the staged page came back unstaged.
      const before = await stopWithStaging(1);
      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(porcelain(h)).toEqual(before);
    },
    T,
  );

  it(
    'Finish after the app restarted puts the staging back as it was',
    async () => {
      const before = await stopWithStaging(2);
      const w = await h.restart();
      const s = await sessionOf(w.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      const page = await w.services.merge.conflictedPage(s.conflictedPages[0]!.path);
      await w.services.merge.resolve(page.path, page.regions[0]!.id, { kind: 'theirs' });
      await sessionOf(w.services, (x) => x.conflictsResolved === 1);
      await w.services.merge.finish().result;
      await noSession(w.services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
      expect(porcelain(h)).toEqual(before);
      expect(git(h.repo, ['show', `:${PAGE}`])).toContain('new machine 2');
    },
    T,
  );
});
