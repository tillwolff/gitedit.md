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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isGitEditError } from '@gitedit/platform';
import { createGitHarness, git, shaOf, until, type GitHarness } from './gitHarness';
import { T, DEPLOY, GLOSSARY, BACKEND, DATA_MODEL, design, sessionOf, noSession, porcelain, mergeHead, typeEdit, divergeOn } from './mergeServices';

describe('merge round trip of the Merge board (--state merge-ready)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'previews main into docs/deploy-guide with merge-tree (MergeStart board)',
    async () => {
      const p = await h.services.merge.preview({ from: 'main', into: 'docs/deploy-guide' });
      expect(p).toMatchObject({
        from: { name: 'main', shortSha: shaOf(h.manifest, '9c41e07').slice(0, 7), isCurrent: false, isProtected: true },
        into: { name: 'docs/deploy-guide', isCurrent: true, isProtected: false },
        commitsToBring: 3,
        upToDate: false,
        intoProtected: false,
        blocked: null,
        workInProgress: { uncommittedChanges: 2 },
      });
      expect(p.clean.map((c) => c.title).sort()).toEqual(['Backend services', 'Database failover', 'Incident response']);
      expect(p.conflicted).toEqual(
        expect.arrayContaining([
          { title: 'Deploy to production', path: DEPLOY, kind: 'page', conflictCount: 2 },
          { title: 'Glossary', path: GLOSSARY, kind: 'page', conflictCount: 1 },
        ]),
      );
      expect(p.conflicted).toHaveLength(2);
      const out = await h.services.merge.preview({ from: 'docs/deploy-guide', into: 'main' });
      expect(out).toMatchObject({ intoProtected: true, into: { name: 'main', isProtected: true }, from: { isCurrent: true } });
      expect((await h.services.merge.preview({ from: 'main', into: 'main' })).blocked).toMatchObject({ reason: 'same-branch' });
      // Writes nothing.
      expect(porcelain(h)).toEqual([' M docs/architecture/backend.md', '?? docs/architecture/data-model.md']);
    },
    T,
  );

  it(
    'starts: the open editor wrote its edit, the work is set aside in a tagged stash, merges without committing',
    async () => {
      const u = await typeEdit(h);
      // The edit typed a moment ago counts as an uncommitted change at once; starting the merge writes it first (D-36).
      expect(await h.services.git.workInProgress()).toEqual({ uncommittedChanges: 3 });
      const headBefore = git(h.repo, ['rev-parse', 'HEAD']).trim();
      const task = h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' });
      expect(await task.result).toEqual({ conflicts: 3 });
      const s = await sessionOf(h.services, (x) => x.conflictsTotal === 3);
      expect(s).toMatchObject({
        from: 'main',
        into: 'docs/deploy-guide',
        conflictsResolved: 0,
        message: 'Merge branch main into docs/deploy-guide',
        setAside: { uncommittedChanges: 3 },
        startedElsewhere: false,
        canUndo: false,
        binaryConflicts: [],
      });
      expect(s.conflictedPages).toEqual([
        { path: DEPLOY, displayPath: 'guides/deploy.md', title: 'Deploy to production', total: 2, resolved: 0 },
        { path: GLOSSARY, displayPath: 'glossary.md', title: 'Glossary', total: 1, resolved: 0 },
      ]);
      expect([...s.cleanPages].sort((a, b) => a.title.localeCompare(b.title))).toEqual([
        expect.objectContaining({ title: 'Backend services', status: 'M', additions: 10, deletions: 8 }),
        expect.objectContaining({ title: 'Database failover', additions: 37, deletions: 0 }),
        expect.objectContaining({ title: 'Incident response', status: 'M', additions: 3, deletions: 1 }),
      ]);
      expect(git(h.repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
      expect(mergeHead(h)).toBe(true);
      expect(git(h.repo, ['stash', 'list'])).toMatch(/GitEdit: merge main into docs\/deploy-guide/);
      expect(existsSync(join(h.repo, DATA_MODEL))).toBe(false);
      expect(readFileSync(join(h.repo, u.path), 'utf8')).not.toContain(u.replace);
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'merge') throw new Error('no merge in state');
        return g;
      });
      expect(st.operation).toMatchObject({ startedByGitEdit: true, oursLabel: 'docs/deploy-guide', theirsLabel: 'main' });
      // Changes shows the conflicts; their diff is mine vs theirs.
      const c = await until(() => {
        const x = h.services.git.changes.get();
        if (!x || x.groups.conflicted.length !== 2) throw new Error('conflicts not listed');
        return x;
      });
      expect(c.groups.conflicted.map((e) => e.status)).toEqual(['U', 'U']);
      expect((await h.services.git.fileDiff({ group: 'conflicted', path: GLOSSARY })).chip).toBe('Conflicted');
      // Starting again is refused while the merge runs.
      await expect(h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
      expect((await h.services.merge.preview({ from: 'main', into: 'docs/deploy-guide' })).blocked).toMatchObject({ reason: 'operation-in-progress' });
    },
    T,
  );

  it(
    'shows each conflict with the diff merge model (Mine / Theirs by branch, index stages)',
    async () => {
      const d = design(h.manifest);
      const page = await h.services.merge.conflictedPage(DEPLOY);
      expect(page).toMatchObject({ title: 'Deploy to production', displayPath: 'guides/deploy.md', mineLabel: 'docs/deploy-guide', theirsLabel: 'main' });
      expect(page.regions).toHaveLength(2);
      expect(page.regions[1]).toMatchObject({
        index: 2,
        mine: d.deployConflict2.mine.join('\n'),
        theirs: d.deployConflict2.theirs.join('\n'),
        resolution: null,
      });
      expect(page.regions[0]!.mine).toMatch(/^This guide walks through shipping a release of the platform, from a/);
      expect(page.resultText).toContain('<<<<<<< docs/deploy-guide');
      expect(page.resultRanges).toHaveLength(2);
      expect(page.segments?.filter((x) => x.kind === 'conflict')).toHaveLength(2);
      const g = await h.services.merge.conflictedPage(GLOSSARY);
      expect(g.regions[0]).toMatchObject({ mine: d.glossaryConflict.mine.join('\n'), theirs: d.glossaryConflict.theirs.join('\n') });
      await expect(h.services.merge.conflictedPage(BACKEND)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
    T,
  );

  it(
    'resolves per conflict with undo and redo, renumbering the steps',
    async () => {
      const m = h.services.merge;
      const [c1, c2] = (await m.conflictedPage(DEPLOY)).regions;
      await m.resolve(DEPLOY, c1!.id, { kind: 'mine' });
      await m.resolve(DEPLOY, c2!.id, { kind: 'both', order: 'mine-first' });
      const g1 = (await m.conflictedPage(GLOSSARY)).regions[0]!;
      await m.resolve(GLOSSARY, g1.id, { kind: 'theirs' });
      let s = await sessionOf(h.services, (x) => x.conflictsResolved === 3);
      expect(s).toMatchObject({ canUndo: true, canRedo: false });
      expect(s.conflictedPages.map((p) => p.resolved)).toEqual([2, 1]);
      await m.undo();
      s = await sessionOf(h.services, (x) => x.conflictsResolved === 2);
      expect(s).toMatchObject({ canRedo: true });
      expect((await m.conflictedPage(GLOSSARY)).regions[0]!.resolution).toBeNull();
      await m.redo();
      await sessionOf(h.services, (x) => x.conflictsResolved === 3 && !x.canRedo);
      const page = await m.conflictedPage(DEPLOY);
      expect(page.resultText).not.toContain('<<<<<<<');
      const d = design(h.manifest);
      expect(page.resultText).toContain(
        `${d.deployConflict2.mine[0]}\n3. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.\n4. Run the smoke tests`,
      );
      expect(page.resultOrigins.map((o) => o.origin)).toEqual(['mine', 'mine', 'theirs']);
      await m.setMessage('Merge branch main into docs/deploy-guide');
      await expect(m.resolve(DEPLOY, 'c9', { kind: 'mine' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
    T,
  );

  it(
    'finishes: writes and stages the results, commits with the hook, puts the work back; git fsck is clean',
    async () => {
      const u = h.manifest.workingTree.editsToType[0]!;
      const task = h.services.merge.finish();
      const out = await task.result;
      expect(out).toMatchObject({ branch: 'docs/deploy-guide', pushed: false });
      expect(out.hookOutput.map((x) => x.name)).toContain('pre-commit');
      await noSession(h.services);
      expect(git(h.repo, ['log', '-1', '--format=%P']).trim().split(' ')).toHaveLength(2);
      expect(git(h.repo, ['log', '-1', '--format=%s']).trim()).toBe('Merge branch main into docs/deploy-guide');
      expect(git(h.repo, ['rev-parse', 'HEAD^2']).trim()).toBe(shaOf(h.manifest, '9c41e07'));
      const d = design(h.manifest);
      const deploy = readFileSync(join(h.repo, DEPLOY), 'utf8');
      expect(deploy).not.toMatch(/^(<{7}|={7}|>{7})/m);
      expect(deploy).toContain(d.deployConflict2.mine[0]!);
      expect(deploy).toContain('3. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.');
      const glossary = readFileSync(join(h.repo, GLOSSARY), 'utf8');
      for (const l of d.glossaryConflict.theirs) expect(glossary).toContain(l);
      for (const l of d.glossaryConflict.mine) expect(glossary).not.toContain(l);
      // The set-aside work is back: the unstaged edit on top of main's backend.md, the new page, the typed editor edit.
      expect(porcelain(h)).toEqual([' M docs/architecture/backend.md', ' M docs/guides/local-development.md', '?? docs/architecture/data-model.md']);
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toContain(u.replace);
      expect(git(h.repo, ['stash', 'list'])).not.toMatch(/GitEdit:/);
      expect(git(h.repo, ['fsck', '--no-dangling', '--no-progress'])).not.toMatch(/error|missing|broken/i);
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (!g || g.operation) throw new Error('operation still shown');
        return g;
      });
      // 3 commits ahead before, plus main's 3 and the merge commit.
      expect(st.upstream).toMatchObject({ ahead: 3 + 3 + 1, behind: 0 });
    },
    T,
  );
});

describe('re-entry, a failing hook and cancel (--state merge-ready)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'keeps the merge and its decisions when the window is reopened (FR-GIT-14)',
    async () => {
      const headBefore = git(h.repo, ['rev-parse', 'HEAD']).trim();
      const backendBefore = readFileSync(join(h.repo, BACKEND), 'utf8');
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      const c1 = (await h.services.merge.conflictedPage(DEPLOY)).regions[0]!;
      await h.services.merge.resolve(DEPLOY, c1.id, { kind: 'theirs' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      // The window goes away (reload); a new one opens the repository again.
      await h.services.repositories.close();
      const w = await h.newWindow();
      const s = await sessionOf(w.services, (x) => x.conflictsResolved === 1);
      expect(s).toMatchObject({ startedElsewhere: false, conflictsTotal: 3, setAside: { uncommittedChanges: 2 } });
      expect((await w.services.merge.conflictedPage(DEPLOY)).regions[0]!.resolution).toEqual({ kind: 'theirs' });

      // Finish with text that still has conflict markers: the fixture's pre-commit hook stops the commit.
      const regions = (await w.services.merge.conflictedPage(DEPLOY)).regions;
      await w.services.merge.resolve(DEPLOY, regions[1]!.id, { kind: 'edited', text: '<<<<<<< oops\n2. Watch it.\n=======\n2. Watch that.\n>>>>>>> oops' });
      const g = (await w.services.merge.conflictedPage(GLOSSARY)).regions[0]!;
      await w.services.merge.resolve(GLOSSARY, g.id, { kind: 'both', order: 'mine-first' });
      const failed = w.services.merge.finish();
      const err = await failed.result.catch((e: unknown) => e);
      expect(isGitEditError(err, 'HOOK_FAILED')).toBe(true);
      // Everything stays for a retry: the session, the decisions, the written pages.
      const after = await sessionOf(w.services, (x) => x.conflictsResolved === 3);
      expect(after.conflictedPages.map((p) => p.path)).toEqual([DEPLOY, GLOSSARY]);
      expect(git(h.repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);

      // Cancel: merge --abort, the branch as before, the work put back, nothing committed.
      await w.services.merge.abort().result;
      await noSession(w.services);
      expect(git(h.repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
      expect(porcelain(h)).toEqual([' M docs/architecture/backend.md', '?? docs/architecture/data-model.md']);
      expect(readFileSync(join(h.repo, BACKEND), 'utf8')).toBe(backendBefore);
      expect(git(h.repo, ['stash', 'list'])).not.toMatch(/GitEdit:/);
      expect(git(h.repo, ['fsck', '--no-dangling', '--no-progress'])).not.toMatch(/error|missing|broken/i);
    },
    T,
  );

  it(
    'refuses to merge into a protected branch and gives the GitHub compare URL instead (FR-GIT-06)',
    async () => {
      const w = await h.newWindow();
      await expect(w.services.merge.start({ from: 'docs/deploy-guide', into: 'main' }).result).rejects.toMatchObject({ code: 'PROTECTED_BRANCH' });
      await expect(w.services.merge.openPullRequest({ head: 'docs/deploy-guide', base: 'main' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      git(h.repo, ['remote', 'set-url', 'origin', 'https://github.com/acme/platform.git']);
      expect(await w.services.merge.openPullRequest({ head: 'docs/deploy-guide', base: 'main' })).toEqual({
        url: 'https://github.com/acme/platform/compare/main...docs/deploy-guide?expand=1',
      });
      expect((await w.services.merge.openPullRequest({ head: 'origin/docs/api-reference', base: 'origin/main' })).url).toBe(
        'https://github.com/acme/platform/compare/main...docs/api-reference?expand=1',
      );
    },
    T,
  );
});

describe('a merge started in another tool (--state merging, FR-GIT-14)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merging');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'is detected on open, can be resolved and cancelled without touching the other tool’s stash',
    async () => {
      const stashesBefore = git(h.repo, ['stash', 'list']);
      const s = await sessionOf(h.services, (x) => x.conflictsTotal === 3);
      expect(s).toMatchObject({ startedElsewhere: true, from: 'main', into: 'docs/deploy-guide', setAside: { uncommittedChanges: 0 } });
      expect(s.message).toMatch(/^Merge branch 'main' into docs\/deploy-guide/);
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'merge') throw new Error('no merge');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(false);
      const g = await h.services.merge.conflictedPage(GLOSSARY);
      expect(g.regions[0]).toMatchObject({ mine: design(h.manifest).glossaryConflict.mine.join('\n') });
      await h.services.merge.resolve(GLOSSARY, g.regions[0]!.id, { kind: 'mine' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(mergeHead(h)).toBe(false);
      expect(git(h.repo, ['stash', 'list'])).toBe(stashesBefore);
    },
    T,
  );
});

describe('a merge left behind by GitEdit’s own Sync (--state clean, FR-GIT-14)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
    // The user's git config asks for merges (Q-18: it wins over the repository's pull strategy).
    git(h.repo, ['config', 'pull.rebase', 'false']);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'is GitEdit’s own merge, not one started outside GitEdit.md',
    async () => {
      divergeOn(h, 'docs/deploy-guide', 'docs/team-notes.md', '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'conflicts', pushed: 'skipped' });
      const s = await sessionOf(h.services, (x) => x.conflictsTotal === 1);
      expect(s).toMatchObject({ startedElsewhere: false, into: 'docs/deploy-guide' });
      const st = await until(() => {
        const g = h.services.git.state.get();
        if (g?.operation?.kind !== 'merge') throw new Error('no merge');
        return g;
      });
      expect(st.operation?.startedByGitEdit).toBe(true);
      await h.services.merge.abort().result;
      await noSession(h.services);
      expect(mergeHead(h)).toBe(false);
    },
    T,
  );
});
