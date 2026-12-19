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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, GLOSSARY, sessionOf, noSession, mergeHead, divergeOn } from './mergeServices';

describe('a merge of GitEdit’s Sync replaced in another tool while the app was closed (--state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
    git(h.repo, ['config', 'pull.rebase', 'false']);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'is a merge started outside GitEdit.md after the restart, not GitEdit’s own',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      // A local branch "feature" that changes the same page (made in a clone, so this window sees no branch switch).
      const tool = join(h.dir, 'feature-clone');
      git(h.dir, ['clone', '--quiet', h.repo, tool]);
      git(tool, ['checkout', '--quiet', '-b', 'feature', 'HEAD~1']);
      writeFileSync(join(tool, PAGE), '# Team notes\n\nFrom the feature branch.\n');
      git(tool, ['add', '--', PAGE]);
      git(tool, ['commit', '--quiet', '--no-verify', '-m', 'docs: feature change']);
      git(h.repo, ['fetch', '--quiet', tool, 'feature:feature']);

      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'conflicts', pushed: 'skipped' });
      await sessionOf(h.services, (x) => x.conflictsTotal === 1 && !x.startedElsewhere);

      // While the app is closed, a terminal aborts that merge and merges "feature" instead (it conflicts too).
      const w = await h.restart(() => {
        git(h.repo, ['merge', '--abort']);
        expect(() => git(h.repo, ['merge', '--no-edit', 'feature'])).toThrow(/Command failed/);
        expect(mergeHead(h)).toBe(true);
      });
      const s = await sessionOf(w.services, (x) => x.from === 'feature');
      expect(s).toMatchObject({ startedElsewhere: true });
      const st = await until(() => {
        const g = w.services.git.state.get();
        if (g?.operation?.kind !== 'merge' || g.operation.theirsLabel !== 'feature') throw new Error('no merge of feature');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(false);
      await w.services.merge.abort().result;
      await noSession(w.services);
      expect(mergeHead(h)).toBe(false);
    },
    T,
  );
});

describe('a merge of GitEdit’s Sync replaced in another tool while the repository was closed (--state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
    git(h.repo, ['config', 'pull.rebase', 'false']);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'is a merge started outside GitEdit.md once the repository is open again, with its own labels',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      const tool = join(h.dir, 'feature-clone');
      git(h.dir, ['clone', '--quiet', h.repo, tool]);
      git(tool, ['checkout', '--quiet', '-b', 'feature', 'HEAD~1']);
      writeFileSync(join(tool, PAGE), '# Team notes\n\nFrom the feature branch.\n');
      git(tool, ['add', '--', PAGE]);
      git(tool, ['commit', '--quiet', '--no-verify', '-m', 'docs: feature change']);
      git(h.repo, ['fetch', '--quiet', tool, 'feature:feature']);

      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'conflicts', pushed: 'skipped' });
      await sessionOf(h.services, (x) => x.conflictsTotal === 1 && !x.startedElsewhere);

      // The repository is closed (Switch or Close in the page tree menu); the app, and its host, keep running.
      await h.services.repositories.close();
      // Meanwhile a terminal aborts that merge and merges "feature" instead (it conflicts too).
      git(h.repo, ['merge', '--abort']);
      expect(() => git(h.repo, ['merge', '--no-edit', 'feature'])).toThrow(/Command failed/);
      expect(mergeHead(h)).toBe(true);
      expect(await h.services.repositories.open(h.repo)).toMatchObject({ kind: 'opened' });

      const s = await sessionOf(h.services, (x) => x.from === 'feature');
      expect(s).toMatchObject({ startedElsewhere: true });
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'merge' || g.operation.theirsLabel !== 'feature') throw new Error('no merge of feature');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(false);
      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(mergeHead(h)).toBe(false);
    },
    T,
  );
});

describe('a pull that stopped at one of your commits (a rebase; --state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    // The repository's pull strategy is `rebase` (the default), and the user's git config does not say otherwise.
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'is resolved commit by commit in the Merge screen, and Finish puts the commits on top of the remote branch',
    async () => {
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      // A second commit of the user's that conflicts again once the first one takes the teammate's text.
      writeFileSync(join(h.repo, PAGE), '# Team notes\n\nFrom Maria, again.\n');
      git(h.repo, ['commit', '--quiet', '--no-verify', '-am', 'docs: my second change']);
      const remoteTip = git(h.manifest.layout.remote, ['rev-parse', 'docs/deploy-guide']).trim();

      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      const s = await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      expect(s).toMatchObject({
        kind: 'rebase',
        from: 'origin/docs/deploy-guide',
        into: 'docs/deploy-guide',
        startedElsewhere: false,
        message: 'docs: my change',
        step: { current: 3, total: 4 },
        conflictedPages: [expect.objectContaining({ path: PAGE, total: 1, resolved: 0 })],
      });
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'rebase') throw new Error('no rebase');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(true);
      // Mine is the user's commit (git's "theirs" during a rebase), Theirs the remote branch.
      const page = await h.services.merge.conflictedPage(PAGE);
      expect(page).toMatchObject({ mineLabel: 'docs/deploy-guide', theirsLabel: 'origin/docs/deploy-guide' });
      expect(page.regions[0]).toMatchObject({ mine: 'From Maria.', theirs: 'From Priya.' });
      await h.services.merge.resolve(PAGE, page.regions[0]!.id, { kind: 'theirs' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      await h.services.merge.finish().result;

      // The rebase went on and stopped at the next commit: its conflicts are the session now.
      const s2 = await sessionOf(h.services, (x) => x.kind === 'rebase' && x.message === 'docs: my second change');
      expect(s2).toMatchObject({ conflictsTotal: 1, conflictsResolved: 0, step: { current: 4, total: 4 } });
      const page2 = await h.services.merge.conflictedPage(PAGE);
      expect(page2.regions[0]).toMatchObject({ mine: 'From Maria, again.', theirs: 'From Priya.' });
      await h.services.merge.resolve(PAGE, page2.regions[0]!.id, { kind: 'mine' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      await h.services.merge.finish().result;

      await noSession(h.services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
      expect(git(h.repo, ['branch', '--show-current']).trim()).toBe('docs/deploy-guide');
      expect(readFileSync(join(h.repo, PAGE), 'utf8')).toBe('# Team notes\n\nFrom Maria, again.\n');
      // On top of the teammate's commit (throws when it is not an ancestor), with the commit's own message.
      git(h.repo, ['merge-base', '--is-ancestor', remoteTip, 'HEAD']);
      expect(git(h.repo, ['log', '-1', '--format=%s']).trim()).toBe('docs: my second change');
      await until(() => {
        if (h.services.git.state.get()?.operation) throw new Error('the rebase still shows');
      });
    },
    T,
  );

  it(
    'Cancel puts the branch back as it was, with the uncommitted change the pull set aside',
    async () => {
      divergeOn(h, 'docs/deploy-guide', 'docs/more-notes.md', 'Priya\n', 'Maria\n');
      writeFileSync(join(h.repo, GLOSSARY), `${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nAn uncommitted line.\n`);
      const before = git(h.repo, ['rev-parse', 'HEAD']).trim();
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
      expect(git(h.repo, ['rev-parse', 'HEAD']).trim()).toBe(before);
      expect(git(h.repo, ['branch', '--show-current']).trim()).toBe('docs/deploy-guide');
      expect(readFileSync(join(h.repo, GLOSSARY), 'utf8')).toContain('An uncommitted line.');
    },
    T,
  );

  it(
    'a rebase that stops while a pull runs is read once the pull is done',
    async () => {
      // Regression (Windows): a change event read the pull's stopped rebase before the pull had marked it GitEdit's, so
      // the Merge screen said "Started outside GitEdit.md". Here another tool's pull stops while GitEdit's still runs.
      let done!: () => void;
      const pulling = h.git.core.syncing(new Promise<void>((r) => (done = r)));
      divergeOn(h, 'docs/deploy-guide', 'docs/race-notes.md', 'Priya\n', 'Maria\n');
      expect(() => git(h.repo, ['pull', '--rebase', '--autostash', '--quiet'])).toThrow(/CONFLICT|could not apply/i);
      await new Promise((r) => setTimeout(r, 1000));
      expect(h.services.merge.session.get()).toBeNull();
      done();
      await pulling;
      expect(await sessionOf(h.services, (x) => x.kind === 'rebase')).toMatchObject({ startedElsewhere: true });
      git(h.repo, ['rebase', '--abort']);
      await noSession(h.services);
    },
    T,
  );
});
