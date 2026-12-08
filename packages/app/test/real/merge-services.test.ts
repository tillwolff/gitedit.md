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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isGitEditError } from '@gitedit/platform';
import { pushPullDisabled } from '../../src/dialogs/branch/names';
import { describeError } from '../../src/services/errors';
import type { AppServices, MergeSessionView } from '../../src/services/types';
import { createGitHarness, git, shaOf, until, type FixtureManifest, type GitHarness } from './gitHarness';

const T = 90_000;
const DEPLOY = 'docs/guides/deploy.md';
const GLOSSARY = 'docs/glossary.md';
const BACKEND = 'docs/architecture/backend.md';
const DATA_MODEL = 'docs/architecture/data-model.md';
const PIPELINE = 'docs/guides/deploy.assets/pipeline.png';
const ESCALATION = 'docs/runbooks/incident-response.assets/escalation.png';

interface DesignMerge {
  readonly deployConflict2: { readonly mine: readonly string[]; readonly theirs: readonly string[] };
  readonly glossaryConflict: { readonly mine: readonly string[]; readonly theirs: readonly string[] };
}
const design = (m: FixtureManifest) => m.merge['designExpectation'] as DesignMerge;

const sessionOf = (services: AppServices, pred: (s: MergeSessionView) => boolean = () => true) =>
  until(() => {
    const s = services.merge.session.get();
    if (!s || !pred(s)) throw new Error(`merge session not as expected: ${JSON.stringify(s && { t: s.conflictsTotal, r: s.conflictsResolved })}`);
    return s;
  });
const noSession = (services: AppServices) =>
  until(() => {
    if (services.merge.session.get() !== null) throw new Error('merge session still open');
  });

/** `git status --porcelain` lines (sorted; leading spaces kept). */
const porcelain = (h: GitHarness) =>
  git(h.repo, ['status', '--porcelain'])
    .split(/\r?\n/)
    .filter((l) => l !== '')
    .sort();
const mergeHead = (h: GitHarness) => existsSync(join(h.repo, '.git', 'MERGE_HEAD'));

/** Types the manifest's edit into an editor; the editor writes it to the file shortly after (D-36). */
async function typeEdit(h: GitHarness) {
  const u = h.manifest.workingTree.editsToType[0]!;
  const s = await h.services.pages.openEditor(u.path);
  const from = s.initial.text.indexOf(u.find);
  s.update({
    edits: [{ from, to: from + u.find.length, insert: u.replace }],
    text: s.initial.text.slice(0, from) + u.replace + s.initial.text.slice(from + u.find.length),
  });
  return u;
}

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

/**
 * A teammate's commit of `path` on the remote's `branch` (another clone, pushed), and the user's own commit of the same
 * page with other text, so that pulling stops at a conflict.
 */
function divergeOn(h: GitHarness, branch: string, path: string, theirs: string, mine: string) {
  const other = join(h.dir, `teammate-${Date.now()}`);
  git(h.dir, ['clone', '--quiet', '--branch', branch, h.manifest.layout.remote, other]);
  writeFileSync(join(other, path), theirs);
  git(other, ['add', '--', path]);
  git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-m', 'docs: teammate change']);
  git(other, ['push', '--quiet', 'origin', branch]);
  writeFileSync(join(h.repo, path), mine);
  git(h.repo, ['add', '--', path]);
  git(h.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: my change']);
}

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

describe('a pull’s rebase replaced in another tool while the repository was closed (--state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  /** GitEdit's pull stops at the user's commit; then another tool aborts that rebase and rebases onto "feature". */
  async function pullThenReplace(n: number, close: (replace: () => void) => Promise<AppServices>): Promise<AppServices> {
    divergeOn(h, 'docs/deploy-guide', PAGE, `# Team notes\n\nFrom Priya, ${n}.\n`, `# Team notes\n\nFrom Maria, ${n}.\n`);
    const tool = join(h.dir, `feature-clone-${n}`);
    git(h.dir, ['clone', '--quiet', h.repo, tool]);
    git(tool, ['checkout', '--quiet', '-B', 'feature', 'HEAD~1']);
    writeFileSync(join(tool, PAGE), `# Team notes\n\nFrom the feature branch, ${n}.\n`);
    git(tool, ['add', '--', PAGE]);
    git(tool, ['commit', '--quiet', '--no-verify', '-m', 'docs: feature change']);
    git(h.repo, ['fetch', '--quiet', '--force', tool, 'feature:feature']);
    expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
    await sessionOf(h.services, (x) => x.kind === 'rebase' && x.from === 'origin/docs/deploy-guide' && !x.startedElsewhere);
    return close(() => {
      git(h.repo, ['rebase', '--abort']);
      expect(() => git(h.repo, ['rebase', 'feature'])).toThrow(/Command failed/);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(true);
    });
  }

  /** The session and the git state's operation once they show the rebase onto "feature". */
  async function rebaseOntoFeature(services: AppServices) {
    const session = await sessionOf(services, (x) => x.kind === 'rebase' && x.from === 'feature');
    const operation = await until(() => {
      const op = services.git.state.get()?.operation;
      if (op?.kind !== 'rebase' || op.oursLabel !== 'feature') throw new Error('no rebase onto feature');
      return op;
    });
    return { session, operation };
  }

  it(
    'is a rebase started outside GitEdit.md once the repository is open again',
    async () => {
      const services = await pullThenReplace(1, async (replace) => {
        await h.services.repositories.close();
        replace();
        expect(await h.services.repositories.open(h.repo)).toMatchObject({ kind: 'opened' });
        return h.services;
      });
      const { session, operation } = await rebaseOntoFeature(services);
      expect(session).toMatchObject({ startedElsewhere: true, into: 'docs/deploy-guide' });
      expect(operation.startedByGitEdit).toBe(false);
      await services.merge.abort().result;
      await noSession(services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
    },
    T,
  );

  it(
    'is a rebase started outside GitEdit.md after the app restarted',
    async () => {
      const services = await pullThenReplace(2, async (replace) => (await h.restart(replace)).services);
      const { session, operation } = await rebaseOntoFeature(services);
      expect(session).toMatchObject({ startedElsewhere: true, into: 'docs/deploy-guide' });
      expect(operation.startedByGitEdit).toBe(false);
      await services.merge.abort().result;
      await noSession(services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
    },
    T,
  );
});

describe('assets in a merge, also while the page tree hides them (--state merge-ready)', () => {
  let h: GitHarness;
  /** main's version of pipeline.png (the branch has its own since "docs: explain the deploy pipeline"). */
  const theirsPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x74, 0x68, 0x65, 0x69, 0x72, 0x73]);
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
    // Another clone's commit on main: a new image for Incident response, and a different pipeline.png (add/add).
    const wt = join(h.dir, 'main-wt');
    git(h.repo, ['worktree', 'add', '--quiet', wt, 'main']);
    for (const [path, bytes] of [
      [PIPELINE, theirsPng],
      [ESCALATION, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])],
    ] as const) {
      mkdirSync(join(wt, path, '..'), { recursive: true });
      writeFileSync(join(wt, path), bytes);
    }
    git(wt, ['add', '--', PIPELINE, ESCALATION]);
    git(wt, ['commit', '--quiet', '--no-verify', '-m', 'docs: add the escalation chart']);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'previews, lists and resolves them; Finish keeps the chosen version',
    async () => {
      expect(h.services.workspace.treeState.get().showAssets).toBe(false);
      const p = await h.services.merge.preview({ from: 'main', into: 'docs/deploy-guide' });
      expect(p.clean).toContainEqual({ title: 'escalation.png', path: ESCALATION, kind: 'asset', status: 'A' });
      expect(p.conflicted).toContainEqual({ title: 'pipeline.png', path: PIPELINE, kind: 'asset', conflictCount: 1 });

      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 4 });
      const s = await sessionOf(h.services, (x) => x.conflictsTotal === 4);
      expect(s.binaryConflicts).toEqual([
        expect.objectContaining({ path: PIPELINE, displayPath: 'guides/deploy.assets/pipeline.png', title: 'pipeline.png', kind: 'asset', resolution: null }),
      ]);
      // HEAD and MERGE_HEAD move: their URLs carry the token of the refs' version.
      expect(s.binaryConflicts[0]!.mine?.url).toMatch(/\/HEAD\/docs\/guides\/deploy\.assets\/pipeline\.png(\?v=[a-z0-9]+)?$/);
      expect(s.binaryConflicts[0]!.theirs?.url).toMatch(/pipeline\.png(\?v=[a-z0-9]+)?$/);
      expect(s.cleanPages).toContainEqual(
        expect.objectContaining({
          path: ESCALATION,
          displayPath: 'runbooks/incident-response.assets/',
          title: 'escalation.png',
          kind: 'asset',
          pagePath: 'docs/runbooks/incident-response.md',
          status: 'A',
        }),
      );
      // Grouped by page: the asset right after Incident response.
      const order = s.cleanPages.map((c) => c.path);
      expect(order.indexOf(ESCALATION)).toBe(order.indexOf('docs/runbooks/incident-response.md') + 1);

      const m = h.services.merge;
      for (const path of [DEPLOY, GLOSSARY]) for (const r of (await m.conflictedPage(path)).regions) await m.resolve(path, r.id, { kind: 'mine' });
      await expect(m.conflictedPage(PIPELINE)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await m.resolve(PIPELINE, 'file', { kind: 'theirs' });
      const done = await sessionOf(h.services, (x) => x.conflictsResolved === 4);
      expect(done.binaryConflicts[0]!.resolution).toBe('theirs');
      await m.finish().result;
      await noSession(h.services);
      expect(Buffer.from(readFileSync(join(h.repo, PIPELINE))).equals(theirsPng)).toBe(true);
      expect(git(h.repo, ['ls-tree', '--name-only', 'HEAD', '--', ESCALATION]).trim()).toBe(ESCALATION);
    },
    T,
  );
});

describe('a merge GitEdit started that ends in another tool (--state merge-ready, D-36)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'puts the set-aside work back as its own change: the open page takes it without "changed outside" marks',
    async () => {
      const u = await typeEdit(h);
      const s = h.pages.sessions.get(u.path)!;
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      // The edit is set aside: the open page shows the file without it.
      await until(() => {
        if (s.text.includes(u.replace)) throw new Error('the open page still has the set-aside edit');
      });
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // Cancelled in a terminal: GitEdit puts the set-aside work back.
      git(h.repo, ['merge', '--abort']);
      await noSession(h.services);
      // Noticing the abort, applying the set-aside work and reloading the open page each wait on git and the watcher: a
      // few seconds alone, but more than until()'s 20 s twice on a loaded Windows machine running the whole suite.
      await until(() => {
        if (!s.text.includes(u.replace)) throw new Error('the set-aside edit is not back in the open page');
      }, 60_000);
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toContain(u.replace);
      expect(git(h.repo, ['stash', 'list'])).not.toMatch(/GitEdit:/);
      // The user's own work, put back by GitEdit: not marked as changed outside GitEdit.md.
      expect(s.api.changeMarks!.get()).toEqual([]);
      expect(h.services.pages.changeMarks.get().has(u.path)).toBe(false);
    },
    T,
  );
});

describe('a merge into another branch that ends in another tool (--state merge-ready, FR-GIT-04)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const branch = () => git(h.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

  it(
    'switches back to the branch the work was set aside on before putting it back',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      const before = porcelain(h);
      const backendBefore = readFileSync(join(h.repo, BACKEND), 'utf8');
      await h.services.merge.start({ from: 'docs/deploy-guide', into: 'docs/adr-template' }).result;
      await sessionOf(h.services, (x) => x.into === 'docs/adr-template');
      expect(branch()).toBe('docs/adr-template');
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // Cancelled in a terminal while the merge target is checked out.
      git(h.repo, ['merge', '--abort']);
      await noSession(h.services);
      await until(() => {
        if (git(h.repo, ['stash', 'list']).includes('GitEdit:')) throw new Error('the set-aside work is still in the stash');
      });
      expect(branch()).toBe('docs/deploy-guide');
      expect(porcelain(h)).toEqual(before);
      expect(readFileSync(join(h.repo, BACKEND), 'utf8')).toBe(backendBefore);
      expect(existsSync(join(h.repo, DATA_MODEL))).toBe(true);
      expect(git(h.repo, ['status', '--porcelain', '--untracked-files=no', '--', 'docs/'])).not.toMatch(/^(UU|AA|DU|UD)/m);
      expect(notes).toContain('The merge ended outside GitEdit.md. You are back on docs/deploy-guide with your set-aside changes.');
    },
    T,
  );

  it(
    'keeps the work in its stash when the user moved on to a third branch there',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      await h.services.merge.start({ from: 'docs/deploy-guide', into: 'docs/adr-template' }).result;
      await sessionOf(h.services, (x) => x.into === 'docs/adr-template');
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // One command ends the merge and leaves for a third branch (a forced checkout drops the merge state).
      git(h.repo, ['checkout', '--force', '--quiet', 'main']);
      await noSession(h.services);
      const warning = await until(() => {
        const n = notes.find((m) => m.startsWith('The merge ended outside GitEdit.md. You are on main now.'));
        if (!n) throw new Error(`no warning yet: ${JSON.stringify(notes)}`);
        return n;
      });
      expect(warning).toContain('Your set-aside changes belong on docs/deploy-guide');
      expect(branch()).toBe('main');
      expect(porcelain(h)).toEqual([]);
      expect(git(h.repo, ['stash', 'list'])).toMatch(/GitEdit: merge docs\/deploy-guide into docs\/adr-template/);
    },
    T,
  );
});

describe('set-aside work put back while another app keeps git busy (--state merge-ready, B13, FR-GIT-12)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'says the work is back and keeps a copy of its stash when the index stays locked after putting it back',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      // A staged change, so putting the work back has an index entry to write.
      git(h.repo, ['add', '--', BACKEND]);
      const before = porcelain(h);
      expect(before).toEqual(['?? docs/architecture/data-model.md', 'M  docs/architecture/backend.md']);
      const backendBefore = readFileSync(join(h.repo, BACKEND), 'utf8');
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      // Another app takes index.lock while the work is put back (stash apply on its copy of the index) and keeps it.
      const lock = join(h.repo, '.git', 'index.lock').replace(/\\/g, '/');
      writeFileSync(
        join(h.repo, '.git', 'hooks', 'post-index-change'),
        `#!/bin/sh\ncase "$GIT_INDEX_FILE" in *gitedit-apply-*) : > "${lock}" ;; esac\nexit 0\n`,
        { mode: 0o755 },
      );
      try {
        await h.services.merge.abort().result;
      } finally {
        rmSync(lock, { force: true });
        rmSync(join(h.repo, '.git', 'hooks', 'post-index-change'), { force: true });
      }
      await noSession(h.services);
      expect(notes).toContainEqual(
        expect.stringMatching(
          /^The set-aside changes are back in your files, but another app kept git busy, so git could not record which of them were staged\. A copy stays in the stash "GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]"\.$/,
        ),
      );
      // Nothing is lost and nothing came back staged that was not: the files have the work, the index is as before the
      // put back (the staged change shows unstaged), and the entry, staging included, stays as a copy.
      expect(porcelain(h)).toEqual([' M docs/architecture/backend.md', '?? docs/architecture/data-model.md']);
      expect(readFileSync(join(h.repo, BACKEND), 'utf8')).toBe(backendBefore);
      // Under a name no flow puts back again.
      expect(git(h.repo, ['stash', 'list', '--format=%gs']).trim()).toMatch(/^GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]$/);
    },
    T,
  );
});

describe('a merge in a repository that sets conflict-marker-size for its pages (--state merge-ready, FR-GIT-07, FR-GIT-11)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'shows the conflicts left open in the Result with the markers git wrote into the page, in their length',
    async () => {
      // Committed on the branch merged into, so git writes the merge's markers in that length.
      writeFileSync(join(h.repo, '.gitattributes'), '*.md conflict-marker-size=32\n');
      git(h.repo, ['add', '--', '.gitattributes']);
      git(h.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: longer conflict markers']);
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      await sessionOf(h.services, (x) => x.conflictsTotal === 3);
      expect(readFileSync(join(h.repo, DEPLOY), 'utf8')).toMatch(/^<{32} HEAD$/m);
      // Regression: the Result showed seven-character markers for the open regions, unlike the file git wrote.
      const page = await h.services.merge.conflictedPage(DEPLOY);
      expect(page.regions).toHaveLength(2);
      const long = (c: string, label: string) => `${c.repeat(32)} ${label}`;
      expect(page.resultText.match(/^<+ docs\/deploy-guide$/gm)).toEqual([long('<', 'docs/deploy-guide'), long('<', 'docs/deploy-guide')]);
      expect(page.resultText.match(/^>+ main$/gm)).toEqual([long('>', 'main'), long('>', 'main')]);
      expect(page.resultRanges).toHaveLength(2);
    },
    T,
  );
});

describe("git's lone marker lines in a page git reports as conflicted (--state merging, FR-GIT-03, FR-GIT-07)", () => {
  const OTHER = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merging');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'shows them as leftover lines in Read, the preview and the editor, and keeps them Markdown in a page that is not conflicted',
    async () => {
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toContain(DEPLOY));
      // The opening line of the region deleted by hand: the rest is still git's (the page is not resolved yet).
      const text = '# Deploy to production\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> main\n';
      writeFileSync(join(h.repo, DEPLOY), text);
      writeFileSync(join(h.repo, OTHER), text);
      const kinds = async (path: string) => (await h.services.pages.view(path)).rendered.blocks.map((b) => b.kind);
      // Regression: `=======` made "From Priya." a heading, and only the closing line showed as git's.
      await until(async () => expect(await kinds(DEPLOY)).toEqual(['heading', 'paragraph', 'conflict']));
      const preview = await h.services.pages.render({ path: DEPLOY, text, variant: 'preview' });
      expect(preview.blocks.find((b) => b.kind === 'conflict')!.html).toContain('ge-conflict--leftover');
      // Not conflicted: a setext heading, and only the lone closing line is git's (the checks' rule, as before).
      await until(async () => expect(await kinds(OTHER)).toEqual(['heading', 'heading', 'paragraph', 'conflict']));
      // The editor gets the same facts (it shows the regions as atomic blocks, see mock-services.test.ts).
      const [mine, other] = [await h.services.pages.openEditor(DEPLOY), await h.services.pages.openEditor(OTHER)];
      expect([mine.conflictMarkers, other.conflictMarkers]).toEqual([{ conflicted: true }, { conflicted: false }]);
      // Resolved while its editor is open: the editor gets the new facts (regression: it kept the ones it opened with).
      let fired = 0;
      mine.conflictMarkersChanged!.subscribe(() => fired++);
      writeFileSync(join(h.repo, DEPLOY), '# Deploy to production\n\nFrom Maria.\n');
      await h.services.git.stage([DEPLOY]);
      await until(() => expect([mine.conflictMarkers, fired]).toEqual([{ conflicted: false }, 1]));
      await Promise.all([mine.close(), other.close()]);
    },
    T,
  );
});

describe('a pull stopped at your commit whose set-aside edit overlaps once it is finished (a rebase; --state clean, FR-GIT-03, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const stashes = () => git(h.repo, ['stash', 'list', '--format=%H %gs']).split('\n').filter(Boolean);

  it(
    'drops the entry git kept the edit in once the page is sorted out and marked resolved',
    async () => {
      // Regression: git's `autostash` entry stayed in the stash list after the page was resolved.
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      writeFileSync(join(h.repo, PAGE), '# Team notes\n\nFrom Maria, not committed yet.\n');
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      const page = await h.services.merge.conflictedPage(PAGE);
      await h.services.merge.resolve(PAGE, page.regions[0]!.id, { kind: 'theirs' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      await h.services.merge.finish().result;
      await noSession(h.services);
      // The edit went back over the teammate's line: both versions, and git's entry keeps the edit.
      const [entry] = stashes();
      expect(entry).toMatch(/^[0-9a-f]{40} autostash$/);
      const text = readFileSync(join(h.repo, PAGE), 'utf8');
      expect([text.includes('From Priya.'), text.includes('From Maria, not committed yet.')]).toEqual([true, true]);
      await h.services.git.refresh();
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      await new Promise((r) => setTimeout(r, 600));
      expect(stashes()).toEqual([entry]);
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, PAGE, new TextEncoder().encode('# Team notes\n\nFrom Maria, not committed yet.\n'));
      await h.services.git.refresh();
      await h.services.git.stage([PAGE]);
      await until(() => expect(stashes()).toEqual([]));
    },
    T,
  );
});
