// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { applyTreePatch, type TreeNode } from '@gitedit/workspace';
import { onlyTitlesChanged } from '../../src/services/real/gitState';
import type { AppGitHostApi } from '../../src/services/real/gitHost';
import { describeError, keptStashOf } from '../../src/services/errors';
import { switchErrorToast } from '../../src/dialogs/branch/flow';
import { putBackErrorToast, putBackToast } from '../../src/dialogs/branch/putBack';
import { commitLabel, commitScope } from '../../src/screens/changes/model';
import type { ChangesView, GitStateView, PageDiffView } from '../../src/services/types';
import { createGitHarness, currentBranch, git, shaOf, until, type GitHarness } from './gitHarness';

let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('changes');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

const T = 60_000;
const state = (pred: (s: GitStateView) => boolean = () => true) =>
  until(() => {
    const s = h.services.git.state.get();
    if (!s || !pred(s)) throw new Error(`git state not as expected: ${JSON.stringify(s)}`);
    return s;
  });
const changes = (pred: (c: ChangesView) => boolean) =>
  until(() => {
    const c = h.services.git.changes.get();
    if (!c || !pred(c)) throw new Error(`changes not as expected: ${JSON.stringify(c?.summary)}`);
    return c;
  });
const paths = (c: ChangesView, g: keyof ChangesView['groups']) => c.groups[g].map((e) => e.path);

describe('state, changes and diffs (Changes, StatusBar boards)', () => {
  it(
    'reports the branch, upstream, protection, identity and default branch',
    async () => {
      expect(h.opened.kind).toBe('opened');
      const s = await state();
      expect(s).toMatchObject({
        branch: 'docs/deploy-guide',
        headSha: shaOf(h.manifest, '5b20d4e'),
        upstream: { name: 'origin/docs/deploy-guide', ahead: 2, behind: 0, gone: false },
        operation: null,
        locked: false,
        defaultBranch: 'main',
        protectedBranches: ['main'],
        currentIsProtected: false,
        identity: { name: 'Maria Keller' },
        syncing: false,
      });
      expect(s.caps.hooks).toBe(true);
    },
    T,
  );

  it(
    'groups the changes by page with line counts and sizes (4 changes in 3 pages)',
    async () => {
      const c = await changes((x) => x.summary.changeCount === 4);
      expect(c.summary).toEqual({ changeCount: 4, pageCount: 3 });
      expect(c.groups.staged).toEqual([
        expect.objectContaining({
          path: 'docs/guides/deploy.md',
          displayPath: 'guides/deploy.md',
          title: 'Deploy to production',
          status: 'M',
          added: 18,
          removed: 3,
        }),
        expect.objectContaining({
          path: 'docs/guides/deploy.assets/pipeline.png',
          displayPath: 'guides/deploy.assets/',
          isAsset: true,
          pagePath: 'docs/guides/deploy.md',
          status: 'A',
        }),
      ]);
      expect(c.groups.staged[1]!.sizeBytes).toBeGreaterThan(80_000);
      expect(c.groups.unstaged).toEqual([
        expect.objectContaining({ path: 'docs/architecture/backend.md', title: 'Backend services', status: 'M', added: 2, removed: 1 }),
        expect.objectContaining({ path: 'docs/architecture/data-model.md', title: 'Data model', status: 'A', added: 41 }),
      ]);
    },
    T,
  );

  it(
    'an edit typed in the editor is written to the file and joins Unstaged; a discard reloads it without "outside" marks (D-36)',
    async () => {
      const u = h.manifest.workingTree.editsToType[0]!;
      const session = await h.services.pages.openEditor(u.path);
      const text = session.initial.text;
      const from = text.indexOf(u.find);
      expect(from).toBeGreaterThan(0);
      const next = text.slice(0, from) + u.replace + text.slice(from + u.find.length);
      session.update({ edits: [{ from, to: from + u.find.length, insert: u.replace }], text: next });
      const c = await changes((x) => x.groups.unstaged.some((e) => e.path === u.path));
      expect(c.groups.unstaged.find((e) => e.path === u.path)).toMatchObject({ title: 'Local development', status: 'M', added: u.plus, removed: u.minus });
      expect(c.summary).toMatchObject({ changeCount: 5 });
      expect(await h.services.git.workInProgress()).toEqual({ uncommittedChanges: 5 });
      // An AI edit is marked as the AI's.
      session.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await session.flush();
      expect(h.services.pages.changeMarks.get().get(u.path)).toEqual({ ai: 'Claude Code', external: false });
      // GitEdit's own discard changes the open file back: the editor takes it, the AI's text (gone) loses its mark,
      // and nothing is marked as changed outside GitEdit.md.
      const incoming: string[] = [];
      session.incoming.subscribe((e) => incoming.push(e.reason));
      await h.services.git.discard([u.path]);
      await until(() => {
        if (!incoming.includes('external-reload')) throw new Error('not reloaded yet');
      });
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toBe(text);
      expect(session.changeMarks!.get()).toEqual([]);
      expect(h.services.pages.changeMarks.get().has(u.path)).toBe(false);
      await session.close();
      await changes((x) => x.summary.changeCount === 4);
    },
    T,
  );

  it(
    'diffs staged, unstaged and binary rows (FR-DIFF-03..05, FR-DIFF-09)',
    async () => {
      const staged = await h.services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
      expect(staged).toMatchObject({
        title: 'Deploy to production',
        displayPath: 'guides/deploy.md',
        additions: 18,
        deletions: 3,
        chip: 'Staged',
        left: { label: 'HEAD', detail: shaOf(h.manifest, '5b20d4e').slice(0, 7) },
        right: { label: 'Staged', detail: 'index' },
        binary: null,
      });
      // Each side's images and diagrams come from its own version (old: HEAD's commit, new: the index).
      expect(staged.assetRevs).toEqual({ old: shaOf(h.manifest, '5b20d4e'), new: ':' });
      expect(staged.changes.length).toBeGreaterThan(1);
      expect(staged.rendered.some((b) => b.change === 'add' && b.type === 'mermaid')).toBe(true);
      expect(staged.source.some((r) => r.kind === 'hunk')).toBe(true);
      const unstaged = await h.services.git.fileDiff({ group: 'unstaged', path: 'docs/architecture/backend.md', ignoreWhitespace: true });
      expect(unstaged).toMatchObject({ additions: 2, deletions: 1, chip: 'Unstaged' });
      expect(unstaged.assetRevs).toEqual({ old: ':', new: null });
      const untracked = await h.services.git.fileDiff({ group: 'unstaged', path: 'docs/architecture/data-model.md' });
      expect(untracked).toMatchObject({ additions: 41, deletions: 0 });
      expect(untracked.frontMatter?.some((r) => r.key === 'status')).toBe(true);
      const png = await h.services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.assets/pipeline.png' });
      expect(png.binary).toMatchObject({ oldUrl: null, oldSize: null });
      // The index moves (a stage, a commit): its URL carries the token of the index's version (a browser keeps an image by URL).
      expect(png.binary?.newUrl).toMatch(/^gitedit-asset:\/\/[a-z0-9]+\/%3A\/docs\/guides\/deploy\.assets\/pipeline\.png(\?v=[a-z0-9]+)?$/);
      expect(png.binary?.newSize).toBeGreaterThan(80_000);
    },
    T,
  );

  it(
    'stages and unstages a file and all files',
    async () => {
      await h.services.git.stage(['docs/architecture/backend.md']);
      let c = await changes((x) => paths(x, 'staged').includes('docs/architecture/backend.md'));
      expect(paths(c, 'unstaged')).not.toContain('docs/architecture/backend.md');
      expect(git(h.repo, ['diff', '--cached', '--name-only'])).toContain('docs/architecture/backend.md');
      await h.services.git.unstage(['docs/architecture/backend.md']);
      c = await changes((x) => paths(x, 'unstaged').includes('docs/architecture/backend.md'));
      await h.services.git.stageAll();
      c = await changes((x) => x.groups.unstaged.length === 0);
      expect(paths(c, 'staged')).toHaveLength(4);
      await h.services.git.unstageAll();
      c = await changes((x) => x.groups.staged.length === 0);
      expect(paths(c, 'unstaged')).toHaveLength(4);
      // Back to the board state.
      await h.services.git.stage(['docs/guides/deploy.md', 'docs/guides/deploy.assets/pipeline.png']);
      await changes((x) => x.groups.staged.length === 2 && x.groups.unstaged.length === 2);
    },
    T,
  );

  it(
    'an image at the index or HEAD gets a new URL when they move, so diffs do not show it from the cache; a commit keeps its URL (FR-DIFF-09)',
    async () => {
      const img = 'docs/guides/deploy.assets/pipeline.png';
      const sha = shaOf(h.manifest, '5b20d4e');
      const commitUrl = h.services.pages.assetUrl(img, sha);
      expect(commitUrl).not.toContain('?v=');
      const seen = new Set([h.services.pages.assetUrl(img, ':')]);
      const head = h.services.pages.assetUrl(img, 'HEAD');
      await h.services.git.unstage([img]);
      await changes((x) => paths(x, 'unstaged').includes(img));
      await until(() => {
        if (seen.has(h.services.pages.assetUrl(img, ':'))) throw new Error('the index URL did not change');
      });
      seen.add(h.services.pages.assetUrl(img, ':'));
      await h.services.git.stage([img]);
      await changes((x) => paths(x, 'staged').includes(img));
      await until(() => {
        if (seen.has(h.services.pages.assetUrl(img, ':'))) throw new Error('the index URL did not change again');
      });
      // The diff of the image asks for the index as it is now.
      const staged = await h.services.git.fileDiff({ group: 'staged', path: img });
      expect(staged.binary?.newUrl).toBe(h.services.pages.assetUrl(img, ':'));
      // One token stands for every named revision (the index, HEAD, branches).
      expect(h.services.pages.assetUrl(img, 'HEAD')).not.toBe(head);
      expect(h.services.pages.assetUrl(img, sha)).toBe(commitUrl);
    },
    T,
  );

  it(
    'offers the commit context: identity, hooks, template, upstream (FR-GIT-02, FR-GIT-15)',
    async () => {
      const ctx = await h.services.git.commitContext();
      expect(ctx).toMatchObject({
        authorName: 'Maria Keller',
        hooks: ['pre-commit'],
        suggestedMessage: 'docs: update Deploy to production',
        stagedCount: 2,
        hasUpstream: true,
        upstreamDeleted: false,
        protectedBranch: false,
        signing: { enabled: false },
      });
      // Nothing staged: "Commit all N files" commits every unstaged change, and the template names those pages.
      await h.services.git.unstageAll();
      await changes((x) => x.groups.staged.length === 0 && x.groups.unstaged.length === 4);
      const all = await h.services.git.commitContext();
      expect(all.stagedCount).toBe(0);
      expect(all.suggestedMessage).toMatch(/^docs: update .+ and 2 other pages$/);
      await h.services.git.stage(['docs/guides/deploy.md', 'docs/guides/deploy.assets/pipeline.png']);
      await changes((x) => x.groups.staged.length === 2 && x.groups.unstaged.length === 2);
    },
    T,
  );
});

describe('status reads while an editor writes (D-36, slow-disk audit)', () => {
  it(
    'a burst of writes to a page that shows as changed reads the status once after it; an unchanged status rebuilds nothing',
    async () => {
      const u = h.manifest.workingTree.editsToType[0]!;
      const core = h.git.core;
      const session = await h.services.pages.openEditor(u.path);
      let text = session.initial.text;
      const type = (from: number, to: number, insert: string) => {
        const next = text.slice(0, from) + insert + text.slice(to);
        session.update({ edits: [{ from, to, insert }], text: next });
        text = next;
      };
      // The first write: the page joins Unstaged soon.
      const from = text.indexOf(u.find);
      type(from, from + u.find.length, u.replace);
      await session.flush();
      const row = { path: u.path, status: 'M', added: u.plus, removed: u.minus };
      await changes((x) => x.groups.unstaged.some((e) => e.path === u.path && e.added === u.plus));
      await core.settled();
      const before = core.stats();
      // The user keeps typing on the changed line: ten writes, further apart than the status debounce.
      let end = from + u.replace.length;
      for (let i = 0; i < 10; i++) {
        type(end, end, 'x');
        end++;
        await session.flush();
        await new Promise((r) => setTimeout(r, 200));
      }
      // No whole-repository status run per write (it ran once per write before; a stray watcher event may add one).
      expect(core.stats().statusReads - before.statusReads).toBeLessThanOrEqual(1);
      // Once the writes pause, one read; the counts did not move, so the Changes view is not rebuilt.
      await until(() => {
        if (core.stats().statusReads === before.statusReads) throw new Error('no read after the burst yet');
      }, 10_000);
      await core.settled();
      expect(core.stats().statusReads - before.statusReads).toBeLessThanOrEqual(2);
      expect(core.stats().changesBuilt).toBe(before.changesBuilt);
      expect(h.services.git.changes.get()!.groups.unstaged.find((e) => e.path === u.path)).toMatchObject(row);
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toBe(text);
      // settled() does not wait out the pause: a write followed by the commit dialog reads the status at once. Checked by
      // the read starting when settled() is called, not by a time limit: how long the read takes depends on the machine
      // (a Windows runner took 2.9 s for it).
      type(end, end, '\n\nA new paragraph.');
      await session.flush();
      const reads = core.stats().statusReads;
      const settled = core.settled();
      expect(core.stats().statusReads).toBe(reads + 1);
      await settled;
      expect(h.services.git.changes.get()!.groups.unstaged.find((e) => e.path === u.path)).toMatchObject({ added: u.plus + 2 });
      await h.services.git.discard([u.path]);
      await session.close();
      await changes((x) => x.summary.changeCount === 4);
    },
    T,
  );

  it(
    'typing in the title of a page that shows as changed reads the status once after the writes, not per write',
    async () => {
      // Regression: each write's new title reached the tree before the write itself was reported, and the tree change
      // queued a read of its own, so typing a title (front matter or H1) ran a whole-repository status per write.
      const u = h.manifest.workingTree.editsToType[0]!;
      const core = h.git.core;
      const session = await h.services.pages.openEditor(u.path);
      let text = session.initial.text;
      const type = (from: number, to: number, insert: string) => {
        const next = text.slice(0, from) + insert + text.slice(to);
        session.update({ edits: [{ from, to, insert }], text: next });
        text = next;
      };
      const from = text.indexOf(u.find);
      type(from, from + u.find.length, u.replace);
      await session.flush();
      await changes((x) => x.groups.unstaged.some((e) => e.path === u.path && e.added === u.plus));
      await core.settled();
      const before = core.stats();
      const title = h.services.git.changes.get()!.groups.unstaged.find((e) => e.path === u.path)!.title;
      // Ten writes at the end of `title: Local development`, each changing the page's title in the tree.
      let end = text.indexOf('\n', text.indexOf('title: '));
      for (let i = 0; i < 10; i++) {
        type(end, end, 'x');
        end++;
        await session.flush();
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(core.stats().statusReads - before.statusReads).toBeLessThanOrEqual(1);
      // The writes and title changes are read once they pause.
      await until(() => {
        if (core.stats().statusReads === before.statusReads) throw new Error('no read after the burst yet');
      }, 10_000);
      // The Changes row still follows the title (the tree change rebuilds the view without a status read).
      await changes((x) => x.groups.unstaged.some((e) => e.path === u.path && e.title === `${title}${'x'.repeat(10)}`));
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toBe(text);
      await h.services.git.discard([u.path]);
      await session.close();
      await changes((x) => x.summary.changeCount === 4);
    },
    T,
  );

  it('only a tree that changed titles waits for the writes to pause; new letters, files and moves read soon', () => {
    const t = h.git.core.ctx.tree.get()!;
    const node = [...t.nodes.values()].find((n) => n.path === 'docs/guides/local-development.md')!;
    const parent = t.nodes.get(node.parentId!)!;
    const patch = (...upserts: TreeNode[]) => applyTreePatch(t, { fromVersion: t.version, toVersion: t.version + 1, upserts, removals: [] });
    expect(onlyTitlesChanged(t, patch({ ...node, title: 'Local developmentx', description: 'Other' }, { ...parent }))).toBe(true);
    expect(onlyTitlesChanged(t, t)).toBe(true);
    // A page deleted on disk and written back ("Keep mine"): the counts stay, the letter changes.
    expect(onlyTitlesChanged(t, patch({ ...node, status: node.status === 'D' ? 'M' : 'D' }))).toBe(false);
    expect(onlyTitlesChanged(t, patch({ ...node, parentId: t.rootId }))).toBe(false);
    expect(onlyTitlesChanged(t, patch({ ...node, id: 'new-node', path: 'docs/guides/new.md' }))).toBe(false);
    expect(onlyTitlesChanged(t, { ...t, changes: { changeCount: 99, pageCount: 1 } })).toBe(false);
  });
});

describe('page history and the commit picker (History, CommitPicker boards)', () => {
  it(
    'follows renames, puts the pending entry first and pages with a cursor (FR-GIT-08)',
    async () => {
      const view = await h.services.git.pageHistory('docs/guides/deploy.md');
      expect(view.title).toBe('Deploy to production');
      expect(view.entries[0]).toMatchObject({ kind: 'uncommitted', subject: 'Uncommitted changes', pendingSummary: 'Staged in the working tree' });
      const commits = view.entries.filter((e) => e.kind === 'commit');
      expect(commits.map((e) => e.shortSha)).toEqual(['5b20d4e', '7d3a1f2', '2e9c0aa', '91d4c3b', '0c11b7f'].map((d) => shaOf(h.manifest, d).slice(0, 7)));
      expect(commits[2]).toMatchObject({ authorName: 'Priya Shah', pathAtCommit: 'docs/guides/deploy.md', renamedFrom: 'docs/deploy.md' });
      expect(commits[3]).toMatchObject({ pathAtCommit: 'docs/deploy.md' });
      expect(view.cursor).toBeNull();
      const p1 = await h.services.git.pageHistory('docs/guides/deploy.md', { limit: 2 });
      expect(p1.entries.filter((e) => e.kind === 'commit')).toHaveLength(2);
      expect(p1.cursor).not.toBeNull();
      const p2 = await h.services.git.pageHistory('docs/guides/deploy.md', { limit: 2, cursor: p1.cursor });
      expect(p2.entries.map((e) => e.kind)).toEqual(['commit', 'commit']);
      expect(p2.entries[0]).toMatchObject({ shortSha: shaOf(h.manifest, '2e9c0aa').slice(0, 7), renamedFrom: 'docs/deploy.md' });
      await expect(h.services.git.pageHistory('docs/nope.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
    T,
  );

  it(
    'time travel reads the renamed page at its old path (FR-GIT-09)',
    async () => {
      const rev = await h.services.pages.atRevision('docs/guides/deploy.md', shaOf(h.manifest, '91d4c3b'));
      expect(rev).toMatchObject({ pathAtRevision: 'docs/deploy.md', authorName: 'Jonas Brandt' });
      expect(rev.rendered.blocks.length).toBeGreaterThan(0);
    },
    T,
  );

  it(
    'what a commit from before the rename changed, scoped to the page at its path then (History "Compare with previous")',
    async () => {
      const sha = shaOf(h.manifest, '91d4c3b');
      const s = await h.services.compare.open({ base: { kind: 'parentOf', sha }, compare: { kind: 'commit', sha }, scope: 'docs/deploy.md' });
      expect(s.files).toEqual([expect.objectContaining({ path: 'docs/deploy.md', status: 'M', title: 'Deploy to production' })]);
      expect(s.initialPath).toBe('docs/deploy.md');
      const d = await h.services.compare.pageDiff(s.id, 'docs/deploy.md');
      expect(d.additions).toBeGreaterThan(0);
      await h.services.compare.close(s.id);
    },
    T,
  );

  it(
    'lists branches, tags and commits, and searches history (FR-DIFF-01)',
    async () => {
      const all = await h.services.git.revisionBranches();
      const main = all.find((b) => b.name === 'main')!;
      expect(main).toMatchObject({ group: 'Local', isCurrent: false, tipSha: shaOf(h.manifest, '9c41e07') });
      expect(main.commits[0]).toMatchObject({ subject: 'docs: update runbooks index', authorName: 'Maria Keller' });
      expect(all.find((b) => b.name === 'docs/deploy-guide')).toMatchObject({ isCurrent: true });
      expect(all.find((b) => b.name === 'origin/docs/api-reference')).toMatchObject({ group: 'Remote' });
      expect(all.filter((b) => b.group === 'Tags').map((b) => b.name)).toEqual(expect.arrayContaining(['v2.12.0', 'v2.13.0']));
      const page = await h.services.git.listCommits('main', { limit: 2 });
      expect(page.commits).toHaveLength(2);
      const next = await h.services.git.listCommits('main', { limit: 2, cursor: page.cursor });
      expect(next.commits[0]!.sha).not.toBe(page.commits[0]!.sha);
      const freeze = await h.services.git.searchRevisions('friday deploy freeze');
      expect(freeze.length).toBeGreaterThan(0);
      for (const b of freeze) expect(b.commits.every((c) => /friday deploy freeze/i.test(c.subject))).toBe(true);
      const prefix = shaOf(h.manifest, '2e9c0aa').slice(0, 6);
      const bySha = await h.services.git.searchRevisions(prefix);
      expect(bySha.find((b) => b.name === 'docs/deploy-guide')?.commits.map((c) => c.sha)).toContain(shaOf(h.manifest, '2e9c0aa'));
      const byName = await h.services.git.searchRevisions('release');
      expect(byName.map((b) => b.name)).toContain('origin/release/3.2');
      expect(await h.services.git.searchRevisions('zzz-nothing')).toEqual([]);
    },
    T,
  );
});

describe('git graph (Git graph board; FR-GIT-16, FR-GIT-17)', () => {
  it(
    'walks every branch and tag, children first, with branch and tag labels and the branch list',
    async () => {
      const s = (d: string) => shaOf(h.manifest, d);
      const g = await h.services.git.graph();
      expect(g).toMatchObject({ headSha: s('5b20d4e'), branch: 'docs/deploy-guide', defaultBranch: 'main', cursor: null });
      const row = new Map(g.commits.map((c, i) => [c.sha, i]));
      expect(g.commits.filter((c, i) => c.parents.some((p) => (row.get(p) ?? Infinity) <= i))).toEqual([]);
      // Commits only a remote branch has are in the graph too.
      for (const d of ['5b20d4e', '9c41e07', 'e41b2d0', 'c77e1a4', 'd02f7aa', 'b19d0f3']) expect(row.has(s(d))).toBe(true);
      const at = (d: string) => g.commits.find((c) => c.sha === s(d))!;
      expect(at('5b20d4e').refs).toEqual([{ name: 'docs/deploy-guide', kind: 'branch', local: true, remote: null, current: true }]);
      // origin/docs/deploy-guide: the local branch is 2 ahead, so not "remote only".
      expect(at('7d3a1f2').refs).toEqual([
        { name: 'docs/deploy-guide', kind: 'branch', local: false, remote: 'origin', current: false },
        { name: 'v2.13.0', kind: 'tag', local: false, remote: null, current: false },
      ]);
      expect(at('d02f7aa').refs).toEqual([{ name: 'docs/api-reference', kind: 'branch', local: false, remote: 'origin', current: false, remoteOnly: true }]);
      expect(at('c77e1a4').refs).toEqual([{ name: 'docs/runbook-cleanup', kind: 'branch', local: true, remote: 'origin', current: false }]);
      expect(at('5b20d4e')).toMatchObject({ authorName: 'Jonas Brandt', shortSha: s('5b20d4e').slice(0, 7), parents: [expect.any(String)] });
      const local = g.branches.filter((b) => b.kind === 'local');
      expect(local[0]).toMatchObject({ name: 'docs/deploy-guide', isCurrent: true, ahead: 2, behind: 0, tipSha: s('5b20d4e') });
      expect(local[1]).toMatchObject({ name: 'main', isCurrent: false, ahead: 0, behind: 3 });
      expect(g.branches.find((b) => b.ref === 'origin/docs/api-reference')).toMatchObject({
        kind: 'remote',
        name: 'docs/api-reference',
        remote: 'origin',
        remoteOnly: true,
        tipSha: s('d02f7aa'),
      });
      expect(g.branches.find((b) => b.ref === 'origin/main')).not.toHaveProperty('remoteOnly');
      expect(g.branches.find((b) => b.kind === 'tag' && b.name === 'v2.13.0')).toMatchObject({ tipSha: s('7d3a1f2') });
      expect(g.branches.some((b) => b.ref.endsWith('/HEAD'))).toBe(false);
    },
    T,
  );

  it(
    'pages through older commits with a cursor',
    async () => {
      const all = await h.services.git.graph();
      const p1 = await h.services.git.graph({ limit: 3 });
      expect(p1.commits.map((c) => c.sha)).toEqual(all.commits.slice(0, 3).map((c) => c.sha));
      expect(p1.cursor).not.toBeNull();
      const p2 = await h.services.git.graph({ limit: 3, cursor: p1.cursor });
      expect(p2.commits.map((c) => c.sha)).toEqual(all.commits.slice(3, 6).map((c) => c.sha));
    },
    T,
  );

  it(
    "shows a commit's changes against its first parent (FR-GIT-17)",
    async () => {
      const sha = shaOf(h.manifest, '5b20d4e');
      const s = await h.services.compare.open({ base: { kind: 'parentOf', sha }, compare: { kind: 'commit', sha } });
      expect(s.compare).toMatchObject({ sha, authorName: 'Jonas Brandt' });
      expect(s.files.map((f) => f.path)).toContain('docs/guides/deploy.md');
      const d = await h.services.compare.pageDiff(s.id, 'docs/guides/deploy.md');
      expect(d.additions + d.deletions).toBeGreaterThan(0);
      await h.services.compare.close(s.id);
    },
    T,
  );
});

describe('compare (Compare board)', () => {
  it(
    'compares 2e9c0aa with docs/deploy-guide: pages, rename, commits, tree (FR-DIFF-01/03/12)',
    async () => {
      const s = await h.services.compare.open({
        base: { kind: 'commit', sha: shaOf(h.manifest, '2e9c0aa'), branch: 'main' },
        compare: { kind: 'branch', name: 'docs/deploy-guide' },
      });
      expect(s.base).toMatchObject({ label: 'main', branch: 'main', shortSha: shaOf(h.manifest, '2e9c0aa').slice(0, 7), authorName: 'Priya Shah' });
      expect(s.compare).toMatchObject({ label: 'docs/deploy-guide', sha: shaOf(h.manifest, '5b20d4e') });
      expect(s.commitCount).toBe(3);
      const rename = s.files.find((f) => f.status === 'R')!;
      expect(rename).toMatchObject({
        path: 'docs/guides/local-development.md',
        oldPath: 'docs/guides/setup.md',
        displayPath: 'guides/setup.md → guides/local-development.md',
        title: 'Local development',
        additions: 6,
        deletions: 4,
      });
      expect(s.files.find((f) => f.path === 'docs/glossary.md')).toMatchObject({ status: 'M', additions: 2, title: 'Glossary' });
      expect(s.files.every((f) => f.path.startsWith('docs/'))).toBe(true);
      expect(s.tree[0]).toMatchObject({ kind: 'home', path: 'docs/README.md' });
      const guides = s.tree.find((n) => n.path === 'docs/guides/')!;
      expect(guides).toMatchObject({ kind: 'folder', changed: true });
      expect(guides.children?.find((c) => c.path === 'docs/guides/local-development.md')).toMatchObject({
        status: 'R',
        tooltip: 'docs/guides/setup.md → docs/guides/local-development.md',
      });
      const d = await h.services.compare.pageDiff(s.id, rename.path);
      expect(d).toMatchObject({ oldPath: 'docs/guides/setup.md', additions: 6, deletions: 4, left: { label: 'main' }, right: { label: 'docs/deploy-guide' } });
      await h.services.compare.close(s.id);
      await expect(h.services.compare.pageDiff(s.id, rename.path)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
    T,
  );

  it(
    'gives the board source diff of backend.md on main (+10 −8) and page scope',
    async () => {
      const s = await h.services.compare.open({
        base: { kind: 'commit', sha: shaOf(h.manifest, '7d3a1f2') },
        compare: { kind: 'branch', name: 'main' },
        scope: 'docs/architecture/backend.md',
      });
      expect(s.scope).toBe('docs/architecture/backend.md');
      expect(s.files).toHaveLength(1);
      const d = await h.services.compare.pageDiff(s.id, 'docs/architecture/backend.md');
      expect(d).toMatchObject({ additions: 10, deletions: 8, title: 'Backend services' });
      expect(d.source[0]).toMatchObject({ kind: 'hunk' });
    },
    T,
  );

  it(
    'compares a branch with main from their merge base, so main-only commits do not show up reversed (FR-DIFF-02)',
    async () => {
      const s = await h.services.compare.open({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'branch', name: 'docs/deploy-guide' } });
      const mergeBase = git(h.repo, ['merge-base', 'main', 'docs/deploy-guide']).trim();
      expect(s.base).toMatchObject({ label: 'main', branch: 'main', sha: mergeBase });
      const paths = s.files.map((f) => f.path);
      // Only main changed these (the Merge board's clean pages): not part of what the branch changed.
      expect(paths).not.toContain('docs/runbooks/database-failover.md');
      expect(paths).not.toContain('docs/runbooks/incident-response.md');
      expect(paths).not.toContain('docs/architecture/backend.md');
      expect(paths).toContain('docs/guides/deploy.md');
      expect(s.commitCount).toBe(Number(git(h.repo, ['rev-list', '--count', 'main..docs/deploy-guide']).trim()));
    },
    T,
  );

  it(
    'compares pseudo revisions: working tree, staged, the previous version, swapped sides',
    async () => {
      const wt = await h.services.compare.open({ base: { kind: 'staged' }, compare: { kind: 'workingTree' } });
      expect(wt.files.map((f) => f.path).sort()).toEqual(['docs/architecture/backend.md', 'docs/architecture/data-model.md']);
      expect(wt.files.find((f) => f.path === 'docs/architecture/data-model.md')).toMatchObject({ status: 'A', additions: 41 });
      const swapped = await h.services.compare.open({ base: { kind: 'workingTree' }, compare: { kind: 'staged' } });
      expect(swapped.files.find((f) => f.path === 'docs/architecture/data-model.md')).toMatchObject({ status: 'D' });
      const prev = await h.services.compare.open({
        base: { kind: 'previous', path: 'docs/guides/deploy.md' },
        compare: { kind: 'staged' },
        scope: 'docs/guides/deploy.md',
      });
      expect(prev.base).toMatchObject({ label: 'Previous version', sha: shaOf(h.manifest, '5b20d4e') });
      expect((await h.services.compare.pageDiff(prev.id, 'docs/guides/deploy.md')).additions).toBe(18);
      const parent = await h.services.compare.open({
        base: { kind: 'parentOf', sha: shaOf(h.manifest, '5b20d4e') },
        compare: { kind: 'commit', sha: shaOf(h.manifest, '5b20d4e') },
      });
      expect(parent.commitCount).toBe(1);
      expect(parent.files.length).toBeGreaterThan(0);
      await expect(h.services.compare.open({ base: { kind: 'branch', name: 'no-such-branch' }, compare: { kind: 'workingTree' } })).rejects.toMatchObject({
        code: 'INVALID_REF',
      });
    },
    T,
  );
});

describe('commit, discard, branches and remotes (FR-GIT-01..05)', () => {
  it(
    'runs the pre-commit hook and reports its failure with the output (FR-GIT-15)',
    async () => {
      const page = join(h.repo, 'docs/guides/testing.md');
      const before = readFileSync(page, 'utf8');
      await h.ctx.host.remote.fsWriteFile(
        h.ctx.requireRepo().repoId,
        'docs/guides/testing.md',
        new TextEncoder().encode(`${before}\n<<<<<<< mine\na\n=======\nb\n>>>>>>> theirs\n`),
      );
      await h.services.git.stage(['docs/guides/testing.md']);
      const err = await h.services.git.commit({ message: 'docs: broken', signoff: false }).result.catch((e: unknown) => e);
      expect(isGitEditError(err, 'HOOK_FAILED')).toBe(true);
      expect((err as { details?: Record<string, unknown> }).details?.['hook']).toBe('pre-commit');
      // Put it back: unstage and discard (restores the committed text).
      await h.services.git.unstage(['docs/guides/testing.md']);
      await h.services.git.discard(['docs/guides/testing.md']);
      expect(readFileSync(page, 'utf8')).toBe(before);
    },
    T,
  );

  it(
    'commits the staged pages with sign-off and updates state, changes and history',
    async () => {
      const task = h.services.git.commit({ message: 'docs: explain the deploy pipeline', signoff: true });
      const out = await task.result;
      expect(out).toMatchObject({ branch: 'docs/deploy-guide', files: 2, pushed: false });
      expect(out.hookOutput.map((x) => x.name)).toContain('pre-commit');
      expect(task.progress.get().phase).toBe('hook:pre-commit');
      expect(git(h.repo, ['log', '-1', '--format=%s%n%b'])).toMatch(/^docs: explain the deploy pipeline\nSigned-off-by: Maria Keller/);
      const s = await state((x) => x.headSha === out.sha);
      expect(s.upstream).toMatchObject({ ahead: 3 });
      const c = await changes((x) => x.groups.staged.length === 0);
      expect(c.summary.changeCount).toBe(2);
      expect((await h.services.git.pageHistory('docs/guides/deploy.md')).entries[0]).toMatchObject({ kind: 'commit', sha: out.sha });
      expect((await h.services.git.commitContext()).signoffDefault).toBe(true);
      await expect(h.services.git.commit({ message: 'nothing', signoff: false }).result).rejects.toMatchObject({ code: 'NOTHING_TO_COMMIT' });
    },
    T,
  );

  it(
    'discards to the trash: new files are moved, never deleted (FR-GIT-01, NFR-05)',
    async () => {
      const abs = join(h.repo, 'docs/architecture/data-model.md');
      await h.services.git.discard(['docs/architecture/data-model.md', 'docs/architecture/backend.md']);
      expect(existsSync(abs)).toBe(false);
      expect(h.trashed.map((p) => p.replace(/\\/g, '/'))).toContain(abs.replace(/\\/g, '/'));
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      await changes((x) => x.summary.changeCount === 0);
    },
    T,
  );

  it(
    'commits all unstaged changes, new files included, when nothing is staged',
    async () => {
      const id = h.ctx.requireRepo().repoId;
      const enc = (t: string) => new TextEncoder().encode(t);
      const page = 'docs/guides/testing.md';
      // "Last change" is cached per HEAD: the page view right after an in-app commit (before any watcher event) must
      // show the new commit, and the old one again once HEAD moves back.
      const before = (await h.services.pages.view(page)).lastCommit;
      expect(before?.subject).not.toBe('docs: commit everything');
      await h.ctx.host.remote.fsWriteFile(
        id,
        page,
        enc(`${readFileSync(join(h.repo, page), 'utf8')}
One more line.
`),
      );
      await h.ctx.host.remote.fsWriteFile(id, 'docs/guides/new-page.md', enc('# New page\n'));
      await changes((x) => x.groups.unstaged.length === 2 && x.groups.staged.length === 0);
      const task = h.services.git.commit({ message: 'docs: commit everything', signoff: false, all: true });
      const out = await task.result;
      expect(out.files).toBe(2);
      expect(git(h.repo, ['show', '--name-only', '--format=%s', 'HEAD']).trim().split('\n')).toEqual([
        'docs: commit everything',
        '',
        'docs/guides/new-page.md',
        'docs/guides/testing.md',
      ]);
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect((await h.services.pages.view(page)).lastCommit?.subject).toBe('docs: commit everything');
      // Leave the fixture as the later tests expect it (their ahead counts).
      git(h.repo, ['reset', '--hard', 'HEAD~1']);
      await h.services.git.refresh();
      await changes((x) => x.summary.changeCount === 0);
      expect((await h.services.pages.view(page)).lastCommit?.subject).toBe(before?.subject);
    },
    T,
  );

  it(
    'reverts a staged file to its last commit, staged and unstaged changes alike; a staged new file goes to the trash',
    async () => {
      const id = h.ctx.requireRepo().repoId;
      const enc = (t: string) => new TextEncoder().encode(t);
      const page = 'docs/guides/testing.md';
      const committed = readFileSync(join(h.repo, page), 'utf8');
      await h.ctx.host.remote.fsWriteFile(
        id,
        page,
        enc(`${committed}
Staged line.
`),
      );
      await h.ctx.host.remote.fsWriteFile(id, 'docs/guides/staged-new.md', enc('# Staged new\n'));
      await h.services.git.stage([page, 'docs/guides/staged-new.md']);
      await h.ctx.host.remote.fsWriteFile(
        id,
        page,
        enc(`${committed}
Staged line.
Unstaged line.
`),
      );
      // Without includeStaged only the unstaged edit goes: the file is back at its staged version.
      await h.services.git.discard([page]);
      expect(readFileSync(join(h.repo, page), 'utf8')).toBe(`${committed}
Staged line.
`);
      await h.ctx.host.remote.fsWriteFile(
        id,
        page,
        enc(`${committed}
Staged line.
Unstaged line.
`),
      );
      await h.services.git.discard([page, 'docs/guides/staged-new.md'], { includeStaged: true });
      expect(readFileSync(join(h.repo, page), 'utf8')).toBe(committed);
      expect(existsSync(join(h.repo, 'docs/guides/staged-new.md'))).toBe(false);
      expect(h.trashed.map((x) => x.replace(/\\/g, '/'))).toContain(join(h.repo, 'docs/guides/staged-new.md').replace(/\\/g, '/'));
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      await changes((x) => x.summary.changeCount === 0);
    },
    T,
  );

  it(
    'lists branches for the picker and checks names (FR-GIT-04)',
    async () => {
      const list = await h.services.git.branches();
      expect(list).toMatchObject({ current: 'docs/deploy-guide', defaultBranch: 'main' });
      expect(list.local[0]).toMatchObject({ name: 'docs/deploy-guide', isCurrent: true });
      expect(list.local.find((b) => b.name === 'main')).toMatchObject({ isProtected: true, ahead: 0, behind: 3 });
      expect(list.local.find((b) => b.name === 'docs/adr-template')).toMatchObject({ ahead: 1, behind: 0 });
      expect(list.remote.map((b) => b.name).sort()).toEqual(['origin/docs/api-reference', 'origin/feature/search-v2', 'origin/release/3.2']);
      expect(list.remote.find((b) => b.name === 'origin/feature/search-v2')).toMatchObject({ lastAuthorShortName: 'Priya' });
      expect(list.recent.length).toBeGreaterThan(0);
      expect(list.recent.every((b) => !b.isCurrent)).toBe(true);
      expect(await h.services.git.branchNameProblem('docs/deploy-guide')).toMatch(/already exists/);
      expect(await h.services.git.branchNameProblem('bad name')).toMatch(/space/);
      expect(await h.services.git.branchNameProblem('docs')).toMatch(/folder/);
      expect(await h.services.git.branchNameProblem('docs/new-page')).toBeNull();
    },
    T,
  );

  it(
    'creates, switches (carry and stash), tracks a remote branch and deletes (FR-GIT-04)',
    async () => {
      const pagePath = join(h.repo, 'docs/getting-started.md');
      await h.ctx.host.remote.fsWriteFile(
        h.ctx.requireRepo().repoId,
        'docs/getting-started.md',
        new TextEncoder().encode(`${readFileSync(pagePath, 'utf8')}\nOne more line.\n`),
      );
      const created = await h.services.git.createBranch({ name: 'docs/new-page', checkout: true, localChanges: 'carry' }).result;
      expect(created).toEqual({ branch: 'docs/new-page', stashed: false, createdFrom: null });
      await state((s) => s.branch === 'docs/new-page');
      expect(readFileSync(pagePath, 'utf8')).toMatch(/One more line\.\n$/);
      await expect(h.services.git.createBranch({ name: 'docs/new-page', checkout: false }).result).rejects.toMatchObject({ code: 'BRANCH_EXISTS' });
      const remote = await h.services.git.checkout({ name: 'origin/docs/api-reference', localChanges: 'stash' }).result;
      expect(remote).toEqual({ branch: 'docs/api-reference', stashed: true, createdFrom: 'origin/docs/api-reference' });
      await state((s) => s.branch === 'docs/api-reference' && s.upstream?.name === 'origin/docs/api-reference');
      expect(git(h.repo, ['stash', 'list'])).toMatch(/GitEdit:/);
      await h.services.git.checkout({ name: 'docs/deploy-guide', localChanges: 'carry' }).result;
      await state((s) => s.branch === 'docs/deploy-guide');
      // Opening the branch the work was set aside on puts it back ("they come back when you open it again").
      await h.services.git.checkout({ name: 'docs/new-page', localChanges: 'carry' }).result;
      await state((s) => s.branch === 'docs/new-page');
      await until(() => expect(readFileSync(pagePath, 'utf8')).toMatch(/One more line\.\n$/));
      expect(git(h.repo, ['stash', 'list'])).not.toMatch(/set aside on docs\/new-page/);
      await h.services.git.checkout({ name: 'docs/deploy-guide', localChanges: 'carry' }).result;
      await state((s) => s.branch === 'docs/deploy-guide');
      expect((await h.services.git.branches()).recent.map((b) => b.name)).toEqual(expect.arrayContaining(['docs/api-reference', 'docs/new-page']));
      await h.services.git.deleteBranch('docs/new-page');
      const err = await h.services.git.deleteBranch('docs/api-reference').catch((e: unknown) => e);
      // Fully merged into its upstream: deleted without force. (Unmerged branches reject CONFLICT, reason 'unmerged'.)
      expect(err).toBeUndefined();
      expect((await h.services.git.branches()).local.map((b) => b.name)).not.toContain('docs/new-page');
    },
    T,
  );

  it(
    'deletes branches on the remote: a remote row, a local branch with its upstream, never the default branch (FR-GIT-04)',
    async () => {
      const origin = h.manifest.layout.remote;
      const list = await h.services.git.branches();
      expect(list.local.find((b) => b.name === 'docs/runbook-cleanup')).toMatchObject({
        remoteCopy: { name: 'origin/docs/runbook-cleanup', remote: 'origin' },
      });
      // The default branch's upstream is never offered for deleting.
      expect(list.local.find((b) => b.name === 'main')?.remoteCopy).toBeUndefined();
      expect(list.remote.find((b) => b.name === 'origin/release/3.2')).toMatchObject({ remote: 'origin' });
      const task = h.services.git.deleteRemoteBranch('origin/release/3.2');
      expect(task.title).toBe('Delete origin/release/3.2');
      await task.result;
      expect(git(origin, ['branch', '--list', 'release/3.2']).trim()).toBe('');
      expect((await h.services.git.branches()).remote.map((b) => b.name)).not.toContain('origin/release/3.2');
      // The dialog's "Also delete it on origin": the local branch, then its upstream.
      await h.services.git.deleteBranch('docs/runbook-cleanup', { force: true, withUpstream: true });
      await h.services.git.deleteRemoteBranch('origin/docs/runbook-cleanup').result;
      expect(git(origin, ['branch', '--list', 'docs/runbook-cleanup']).trim()).toBe('');
      expect(git(h.repo, ['branch', '-a', '--list', '*runbook-cleanup']).trim()).toBe('');
      await expect(h.services.git.deleteRemoteBranch('origin/main').result).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(git(origin, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).trim()).toMatch(/^[0-9a-f]{40}$/);
    },
    T,
  );

  it(
    'pushes, fetches and syncs against the remote with progress (FR-GIT-03)',
    async () => {
      const push = h.services.git.push();
      expect(push.title).toBe('Push 3 commits');
      expect(await push.result).toMatchObject({ pushed: 'pushed', ahead: 0, behind: 0 });
      await state((s) => s.upstream?.ahead === 0 && !s.syncing);
      expect(git(h.repo, ['rev-parse', 'origin/docs/deploy-guide']).trim()).toBe(git(h.repo, ['rev-parse', 'HEAD']).trim());
      await h.services.git.fetch().result;
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'up-to-date', pushed: 'up-to-date', ahead: 0, behind: 0 });
      // A new branch without upstream: sync publishes it.
      await h.services.git.createBranch({ name: 'docs/publish-me', checkout: true, localChanges: 'carry' }).result;
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'skipped', pushed: 'created' });
      await state((s) => s.branch === 'docs/publish-me' && s.upstream?.name === 'origin/docs/publish-me');
      await h.services.git.checkout({ name: 'docs/deploy-guide', localChanges: 'carry' }).result;
    },
    T,
  );

  it(
    'counts a changed file outside every page as a change, not as a page (tree footer card)',
    async () => {
      const before = await changes(() => true);
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, 'scripts/e2e-note.sh', new TextEncoder().encode('echo hi\n'), { mkdirp: true });
      const after = await changes((c) => c.summary.changeCount === before.summary.changeCount + 1);
      expect(after.summary.pageCount).toBe(before.summary.pageCount);
      rmSync(join(h.repo, 'scripts/e2e-note.sh'));
    },
    T,
  );

  it(
    'explains the consent-based fixes instead of changing git config (Q-19)',
    async () => {
      await expect(h.services.git.applyFix('long-paths')).rejects.toMatchObject({ code: 'UNSUPPORTED', message: /core\.longpaths/ });
    },
    T,
  );
});

describe('the commit is the review (D-36)', () => {
  let own: GitHarness;
  beforeAll(async () => {
    own = await createGitHarness('changes');
  }, 120_000);
  afterAll(async () => {
    await own?.dispose();
  }, 60_000);

  it(
    'AI marks last until the page is committed, also after the page closed',
    async () => {
      const u = own.manifest.workingTree.editsToType[0]!;
      const session = await own.services.pages.openEditor(u.path);
      session.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await session.close();
      expect(readFileSync(join(own.repo, u.path), 'utf8').startsWith('AI line.')).toBe(true);
      expect(own.services.pages.changeMarks.get().get(u.path)).toEqual({ ai: 'Claude Code', external: false });
      // Opening the page again shows the same mark.
      const again = await own.services.pages.openEditor(u.path);
      expect(again.changeMarks!.get()).toEqual([expect.objectContaining({ kind: 'ai', by: 'Claude Code', from: 0, to: 'AI line.\n\n'.length })]);
      await again.close();
      const out = await own.services.git.commit({ message: 'Local development tips', signoff: false, all: true }).result;
      expect(out.files).toBeGreaterThan(0);
      expect(git(own.repo, ['show', `HEAD:${u.path}`])).toContain('AI line.');
      expect(own.services.pages.changeMarks.get().has(u.path)).toBe(false);
    },
    T,
  );
});

describe('change marks follow the status: "Marked until you commit" (D-36)', () => {
  let m: GitHarness;
  beforeAll(async () => {
    m = await createGitHarness('changes');
  }, 120_000);
  afterAll(async () => {
    await m?.dispose();
  }, 60_000);

  const marked = () => m.services.pages.changeMarks.get();
  const AI = { ai: 'Claude Code', external: false };
  /** An AI edit of a page that is not open (opened, changed, written and closed, as the tool host does). */
  const aiEdit = async (path: string, edit: (text: string) => { from: number; to: number; insert: string }) => {
    const s = await m.services.pages.openEditor(path);
    s.applyAiEdit!([edit(s.initial.text)], { by: 'Claude Code' });
    await s.close();
    expect(marked().get(path)).toEqual(AI);
  };
  /** Holds the open pages' timed writes (a flush, a close or a git operation still writes). */
  const holdWrites = () => {
    const deps = m.ctx.deps as { writeDelayMs?: number; writeMaxWaitMs?: number };
    const before = { delay: deps.writeDelayMs, max: deps.writeMaxWaitMs };
    deps.writeDelayMs = 60_000;
    deps.writeMaxWaitMs = 60_000;
    return () => {
      deps.writeDelayMs = before.delay;
      deps.writeMaxWaitMs = before.max;
    };
  };
  const gone = (path: string) =>
    until(() => {
      if (marked().has(path)) throw new Error(`${path} is still marked`);
    });

  it(
    'Discard of a page the AI changed while it was closed drops its marks',
    async () => {
      const p = 'docs/guides/local-development.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await m.services.git.discard([p]);
      await gone(p);
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(false);
    },
    T,
  );

  it(
    'Discard of an open page drops the marks also when the reload changes less than the AI edit did',
    async () => {
      const p = 'docs/glossary.md';
      const s = await m.services.pages.openEditor(p);
      const heading = /^# .*\n/m.exec(s.initial.text)!;
      // The AI rewrites the whole heading line, the discard's reload changes back one word of it.
      s.applyAiEdit!([{ from: heading.index, to: heading.index + heading[0].length, insert: heading[0].replace('# ', '# The ') }], { by: 'Claude Code' });
      await s.flush();
      expect(marked().get(p)).toEqual(AI);
      await m.services.git.discard([p]);
      await gone(p);
      expect(s.changeMarks!.get()).toEqual([]);
      await s.close();
    },
    T,
  );

  it(
    'a fresh AI edit keeps its mark while its write is pending',
    async () => {
      const release = holdWrites();
      try {
        const p = 'docs/runbooks/incident-response.md';
        const s = await m.services.pages.openEditor(p);
        s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
        // A status read while the file is still clean on disk.
        await m.services.git.refresh();
        expect(marked().get(p)).toEqual(AI);
        await s.close();
        await m.services.git.refresh();
        expect(marked().get(p)).toEqual(AI);
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'History and Compare opened right after typing include the last edit',
    async () => {
      const release = holdWrites();
      try {
        const p = 'docs/runbooks/database-failover.md';
        const s = await m.services.pages.openEditor(p);
        const t = s.initial.text;
        s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
        expect((await m.services.git.pageHistory(p)).entries[0]).toMatchObject({ kind: 'uncommitted', pendingSummary: 'Changed in the working tree' });
        const q = 'docs/architecture/web-client.md';
        const c = await m.services.pages.openEditor(q);
        const u = c.initial.text;
        c.update({ edits: [{ from: u.length, to: u.length, insert: 'Typed.\n' }], text: `${u}Typed.\n` });
        const cmp = await m.services.compare.open({ base: { kind: 'previous', path: q }, compare: { kind: 'workingTree' }, scope: q });
        expect(cmp.files.map((f) => f.path)).toEqual([q]);
        await s.close();
        await c.close();
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'a commit keeps the marks of a page staged and changed again',
    async () => {
      const p = 'docs/guides/testing.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'First AI line.\n\n' }));
      await m.services.git.stage([p]);
      await aiEdit(p, (t) => ({ from: t.length, to: t.length, insert: '\nSecond AI line.\n' }));
      await until(() => {
        const c = m.services.git.changes.get();
        if (!c?.groups.unstaged.some((e) => e.path === p) || !c.groups.staged.some((e) => e.path === p)) throw new Error('not staged and unstaged yet');
      });
      await m.services.git.commit({ message: 'Testing tips', signoff: false }).result;
      expect(git(m.repo, ['show', `HEAD:${p}`])).toContain('First AI line.');
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    'a deleted page loses its marks, so a new page at the same path starts unmarked',
    async () => {
      const p = 'docs/style-guide/writing.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      await m.services.workspace.apply(plan.id);
      await gone(p);
      writeFileSync(join(m.repo, p), '# Writing\n\nNew text.\n');
      const s = await m.services.pages.openEditor(p);
      expect(s.changeMarks!.get()).toEqual([]);
      await s.close();
    },
    T,
  );

  it(
    'a folder move takes the marks of the pages inside along and moves the pages open inside',
    async () => {
      mkdirSync(join(m.repo, 'docs/ops'), { recursive: true });
      writeFileSync(join(m.repo, 'docs/ops/notes.md'), '# Notes\n\nSome notes.\n');
      writeFileSync(join(m.repo, 'docs/ops/plan.md'), '# Plan\n\nThe plan.\n');
      git(m.repo, ['add', 'docs/ops']);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Ops pages', '--', 'docs/ops']);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute('docs/ops/plan.md')).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit('docs/ops/notes.md', () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await aiEdit('docs/ops/plan.md', () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      const open = await m.services.pages.openEditor('docs/ops/plan.md');
      const plan = await m.services.workspace.plan({ kind: 'move', source: 'docs/ops', targetFolder: 'docs/guides' });
      const release = holdWrites();
      try {
        // Typed while the move runs: written at the new path.
        const t = open.initial.text;
        open.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
        await m.services.workspace.apply(plan.id);
        expect(marked().get('docs/guides/ops/notes.md')).toEqual(AI);
        expect(marked().get('docs/guides/ops/plan.md')).toEqual(AI);
        expect([...marked().keys()].some((k) => k.startsWith('docs/ops/'))).toBe(false);
        await until(() => {
          if (m.pages.sessions.has('docs/ops/plan.md')) throw new Error('the open page did not move');
          expect(readFileSync(join(m.repo, 'docs/guides/ops/plan.md'), 'utf8')).toContain('Typed.');
        });
        expect(existsSync(join(m.repo, 'docs/ops/plan.md'))).toBe(false);
      } finally {
        release();
        await open.close();
      }
    },
    T,
  );

  it(
    'a status read while a workspace edit moves a marked page keeps its marks (the edit carries them along)',
    async () => {
      // Regression: a read that ran while an apply was moving files saw the old paths deleted and dropped their marks
      // before the move could carry them to the new paths.
      mkdirSync(join(m.repo, 'docs/moving'), { recursive: true });
      writeFileSync(join(m.repo, 'docs/moving/notes.md'), '# Notes\n\nSome notes.\n');
      git(m.repo, ['add', 'docs/moving']);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Moving pages', '--', 'docs/moving']);
      const p = 'docs/moving/notes.md';
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      try {
        await m.ctx.workspaceEdit(async () => {
          renameSync(join(m.repo, p), join(m.repo, 'docs/moving/renamed.md'));
          await m.services.git.refresh();
          expect(marked().get(p)).toEqual(AI);
        });
      } finally {
        renameSync(join(m.repo, 'docs/moving/renamed.md'), join(m.repo, p));
      }
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    'a commit made outside GitEdit.md drops the marks of what it committed',
    async () => {
      const p = 'docs/getting-started.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Agent commit', '--', p]);
      await gone(p);
      expect(git(m.repo, ['show', `HEAD:${p}`])).toContain('AI line.');
    },
    T,
  );

  /**
   * Opens `path`, lets the AI change it and writes it, and waits until the watcher has reported the write. A delete
   * before that may never reach the page: @parcel/watcher (Linux) reports a file replaced by a rename (the page's atomic
   * write) as created, and a create and a delete in one batch window as nothing (FR-REPO-09).
   */
  const aiWritten = async (path: string) => {
    const s = await m.services.pages.openEditor(path);
    const reported = m.watcherReports(path);
    s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
    await s.flush();
    expect(marked().get(path)).toEqual(AI);
    await until(() => {
      if (m.watcherReports(path) === reported) throw new Error('the watcher has not reported the write yet');
    });
    return s;
  };

  /** Opens `path`, lets the AI change it, writes it and deletes the file on disk while the page stays open. */
  const deletedWhileOpen = async (path: string) => {
    const s = await aiWritten(path);
    // The write has been seen by git too before the file goes.
    await until(() => {
      if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === path)) throw new Error('not changed yet');
    });
    rmSync(join(m.repo, path));
    await until(() => {
      if (!s.state.get().deleted) throw new Error('not deleted yet');
    });
    // A status read while the page shows the file deleted on disk.
    await m.services.git.refresh();
    expect(marked().get(path)).toEqual(AI);
    return s;
  };

  it(
    'a page deleted on disk while open keeps its marks: "Put it back" writes the AI text back still marked',
    async () => {
      const p = 'docs/adr/0001-record-architecture-decisions.md';
      const s = await deletedWhileOpen(p);
      await s.putBack();
      await m.services.git.refresh();
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
      expect(marked().get(p)).toEqual(AI);
      expect(s.changeMarks!.get()).toHaveLength(1);
      await s.close();
    },
    T,
  );

  it(
    'a page deleted on disk loses its marks when it is closed without "Put it back"',
    async () => {
      const p = 'docs/style-guide/links.md';
      const s = await deletedWhileOpen(p);
      await s.close();
      await gone(p);
      writeFileSync(join(m.repo, p), '# Links\n\nNew text.\n');
      const again = await m.services.pages.openEditor(p);
      expect(again.changeMarks!.get()).toEqual([]);
      await again.close();
    },
    T,
  );

  /**
   * Opens `path`, lets the AI change it and writes it, then deletes the file while the watcher's reports wait: git sees
   * the file gone before the open page does. A status read then keeps the marks, and the page shows the file deleted.
   */
  const deletedBeforeThePageKnows = async (path: string, seen: (c: ChangesView) => boolean) => {
    // Regression (flaky under load): git listed a new file before the AI's write already, so the file went within the
    // watcher's batch window after the write and the page never showed it deleted.
    const s = await aiWritten(path);
    await until(() => {
      if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === path)) throw new Error('not changed yet');
    });
    const release = m.holdWorkspaceEvents();
    try {
      rmSync(join(m.repo, path));
      await m.services.git.refresh();
      expect(seen(m.services.git.changes.get()!)).toBe(true);
      expect(s.state.get().deleted).toBe(false);
      expect(marked().get(path)).toEqual(AI);
    } finally {
      release();
    }
    await until(() => {
      if (!s.state.get().deleted) throw new Error('not deleted yet');
    });
    await m.services.git.refresh();
    expect(marked().get(path)).toEqual(AI);
    return s;
  };

  it(
    'a status read that sees an open page deleted before the page does keeps its marks',
    async () => {
      // Regression (flaky under load): git status showed the file deleted while the watcher had not reported it to the
      // open page yet, and the read dropped the marks: "Put it back" then wrote the AI text unmarked.
      const p = 'docs/adr/0002-use-postgres-for-events.md';
      const s = await deletedBeforeThePageKnows(p, (c) => c.groups.unstaged.some((e) => e.path === p && e.status === 'D'));
      await s.putBack();
      await m.services.git.refresh();
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
      expect(marked().get(p)).toEqual(AI);
      await s.close();
    },
    T,
  );

  it(
    'a status read that no longer lists a new open page deleted on disk keeps its marks',
    async () => {
      // A new file is not deleted in the status, it is just not listed any more (as after a commit): the read asks the disk.
      const p = 'docs/adr/0004-new-decision.md';
      writeFileSync(join(m.repo, p), '# New decision\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await deletedBeforeThePageKnows(p, (c) => !c.groups.unstaged.some((e) => e.path === p));
      await s.putBack();
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
      await s.close();
      // Closed without a commit: the marks stay with the new file.
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    "a page GitEdit deletes while it is open shows it deleted and loses its marks when it closes (the AI's delete_page)",
    async () => {
      // Regression: the workspace edit's own delete never reached the open page (its watcher events are echoes), so the
      // page did not show it deleted, every status read kept its marks for the file git showed gone, and closing it read
      // nothing: a new file at that path started marked.
      const p = 'docs/adr/0005-deleted-while-open.md';
      writeFileSync(join(m.repo, p), '# Deleted while open\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 5', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      await m.services.workspace.apply(plan.id);
      await until(() => {
        if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
      });
      // While the page offers "Put it back", the marks stay with its text.
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
      await s.close();
      await gone(p);
      writeFileSync(join(m.repo, p), '# Deleted while open\n\nNew text written by someone else.\n');
      await m.services.git.refresh();
      expect(marked().has(p)).toBe(false);
      const again = await m.services.pages.openEditor(p);
      expect(again.changeMarks!.get()).toEqual([]);
      await again.close();
    },
    T,
  );

  it(
    'Undo of a delete GitEdit made while the page was open brings the page back',
    async () => {
      const p = 'docs/adr/0006-undone-delete.md';
      writeFileSync(join(m.repo, p), '# Undone delete\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 6', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      const applied = await m.services.workspace.apply(plan.id);
      await until(() => {
        if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
      });
      await m.services.workspace.undo(applied.id);
      await until(() => {
        if (s.state.get().deleted) throw new Error('the page still shows its file deleted');
      });
      // Typed after the Undo: written to the file that is back.
      const t = s.initial.text;
      s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
      await s.flush();
      expect(readFileSync(join(m.repo, p), 'utf8')).toBe('# Undone delete\n\nText.\nTyped.\n');
      await s.close();
    },
    T,
  );

  it(
    'Discard of an open new page drops its marks: "Put it back" writes the discarded text unmarked',
    async () => {
      // Regression: the read after the discard kept the marks of the open page whose file the discard had trashed, as if
      // it were deleted outside GitEdit.md, so "Put it back" wrote the discarded AI text back still marked.
      for (const [p, staged] of [
        ['docs/adr/0007-discarded.md', false],
        ['docs/adr/0008-discarded-staged.md', true],
      ] as const) {
        writeFileSync(join(m.repo, p), '# Discarded\n\nText.\n');
        if (staged) git(m.repo, ['add', p]);
        await until(async () => {
          if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
        });
        const s = await m.services.pages.openEditor(p);
        s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
        await s.flush();
        expect(marked().get(p)).toEqual(AI);
        await m.services.git.discard([p], { includeStaged: staged });
        expect(existsSync(join(m.repo, p))).toBe(false);
        await gone(p);
        expect(s.changeMarks!.get()).toEqual([]);
        await until(() => {
          if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
        });
        await s.putBack();
        await m.services.git.refresh();
        expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
        expect(marked().has(p)).toBe(false);
        expect(s.changeMarks!.get()).toEqual([]);
        await s.close();
      }
    },
    T,
  );

  it(
    'an open page whose file git sees gone loses its marks when it closes before the page heard of it',
    async () => {
      // Regression: the read kept the marks of the open page whose file was gone (the page would show it deleted soon),
      // and only a close of a page that showed it deleted read the status again: the marks outlived the page.
      const p = 'docs/architecture/backend.md';
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const release = m.holdWorkspaceEvents();
      try {
        rmSync(join(m.repo, p));
        await m.services.git.refresh();
        expect(s.state.get().deleted).toBe(false);
        expect(marked().get(p)).toEqual(AI);
        // A slow watcher: the page closes before it reports the file gone.
        await s.close();
        await gone(p);
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'AI edits of a changed page that is not open read the status once they pause, not after each close',
    async () => {
      // Regression: every close of a marked page read the status soon, so each AI edit of a page that was not open (the
      // tool host opens the page, writes the edit and closes it) ran a whole-repository status read, though no read had
      // kept its marks only because it was open.
      const p = 'docs/adr/0014-edited-by-ai.md';
      writeFileSync(join(m.repo, p), '# Edited by AI\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 14', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const edit = async (n: number) => {
        const s = await m.services.pages.openEditor(p);
        const t = s.initial.text;
        s.applyAiEdit!([{ from: t.length, to: t.length, insert: `AI line ${n}.\n` }], { by: 'Claude Code' });
        await s.flush();
        await s.close();
      };
      await edit(0);
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const core = m.git.core;
      await core.settled();
      const before = core.stats().statusReads;
      for (let i = 1; i <= 6; i++) {
        await edit(i);
        await new Promise((r) => setTimeout(r, 400));
      }
      // Not a read per edit (one per close before; a stray watcher event may add one).
      expect(core.stats().statusReads - before).toBeLessThanOrEqual(1);
      // Once the edits pause, one read.
      await until(() => {
        if (core.stats().statusReads === before) throw new Error('no read after the edits yet');
      }, 10_000);
      await core.settled();
      expect(core.stats().statusReads - before).toBeLessThanOrEqual(2);
      expect(m.services.git.changes.get()!.groups.unstaged.find((e) => e.path === p)).toMatchObject({ added: 7 });
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'an open new page renamed outside GitEdit.md in case only keeps its marks under the new spelling (case-insensitive disks)',
    async () => {
      // Regression: the read compared the marked path with git's spelling of the file exactly, so the page, still open
      // and still a new file, lost its marks at every read (the disk finds the file under either spelling). Then the
      // marks stayed under the old spelling, which Changes, the page tree and a page opened from the tree never look up:
      // no AI dot, and the reopened page had no marks.
      const p = 'docs/adr/0013-Case.md';
      const renamed = 'docs/adr/0013-case.md';
      writeFileSync(join(m.repo, p), '# Case\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === renamed)) throw new Error('not listed under its new name yet');
      });
      expect(s.state.get().deleted).toBe(false);
      // Under git's spelling, as Changes and the page tree list the file; the page open under the old one still shows them.
      expect(marked().get(renamed)).toEqual(AI);
      expect(marked().has(p)).toBe(false);
      expect(s.changeMarks!.get()).toHaveLength(1);
      // Kept while the open page writes again (under either spelling, the file is the same), and after it closes.
      const t = s.initial.text;
      s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
      await s.flush();
      await s.close();
      await m.services.git.refresh();
      const listed = m.services.git.changes.get()!.groups.unstaged.find((e) => e.path.toLowerCase() === renamed)!.path;
      expect([...marked()].filter(([k]) => k.toLowerCase() === renamed)).toEqual([[listed, AI]]);
      expect((await m.services.workspace.resolveRoute(listed)).kind).toBe('page');
      // Opened again from the tree: the AI text is still marked.
      const again = await m.services.pages.openEditor(listed);
      expect(again.initial.text.startsWith('AI line.')).toBe(true);
      expect(again.changeMarks!.get()).toHaveLength(1);
      await again.close();
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page still open under the old spelling after a case-only rename keeps the marks of an AI edit whose write is pending',
    async () => {
      // The marks moved to git's spelling while the page kept its own: the read must still find the open page, or a
      // commit outside GitEdit.md drops the marks of the AI edit that page is about to write.
      const p = 'docs/adr/0015-Pending.md';
      const renamed = 'docs/adr/0015-pending.md';
      writeFileSync(join(m.repo, p), '# Pending\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      const release = holdWrites();
      try {
        const t = s.initial.text;
        s.applyAiEdit!([{ from: t.length, to: t.length, insert: 'Second AI line.\n' }], { by: 'Claude Code' });
        git(m.repo, ['add', '--', renamed]);
        git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 15', '--', renamed]);
        await m.services.git.refresh();
        expect(marked().get(renamed)).toEqual(AI);
      } finally {
        release();
      }
      await s.flush();
      await until(async () => {
        await m.services.git.refresh();
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === renamed)) throw new Error('the second edit is not listed yet');
      });
      expect(marked().get(renamed)).toEqual(AI);
      expect(s.changeMarks!.get()).toHaveLength(2);
      await s.close();
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'an AI edit by the new spelling of a page still open under the old one after a case-only rename keeps its marks',
    async () => {
      // Regression: the marks moved to git's spelling while the page kept its own, and opening the file by its listed
      // name (the tool host's editPage, with the name the tree and list_files show) made a second session for the same
      // file with the same marks. The marks then followed that session's text, and the page open under the old spelling
      // took its write from disk with edits for its own, longer text: every mark of the file went.
      const p = 'docs/adr/0022-Shared.md';
      const renamed = 'docs/adr/0022-shared.md';
      writeFileSync(join(m.repo, p), '# Shared\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      expect(s.changeMarks!.get()).toHaveLength(1);
      // The AI edits the page by its listed name while the page stays open under the old one.
      const ai = await m.services.pages.openEditor(renamed);
      const t = ai.initial.text;
      const at = t.indexOf('# Shared');
      ai.applyAiEdit!([{ from: at, to: t.length, insert: 'Short.\n' }], { by: 'Claude Code', expect: t });
      await ai.flush();
      await ai.close();
      const edited = 'AI line.\n\nShort.\n';
      await until(() => {
        if (s.initial.text !== edited) throw new Error('the open page does not have the AI edit yet');
      });
      const ofFile = () => [...marked()].filter(([k]) => k.toLowerCase() === renamed).map(([, v]) => v);
      expect(ofFile()).toEqual([AI]);
      expect(s.changeMarks!.get().map((x) => [x.kind, x.from, x.to])).toEqual([['ai', 0, edited.length]]);
      // Kept while the page writes again, and after it closes.
      s.update({ edits: [{ from: edited.length, to: edited.length, insert: 'Typed.\n' }], text: `${edited}Typed.\n` });
      await s.flush();
      await s.close();
      await m.services.git.refresh();
      expect(ofFile()).toEqual([AI]);
      expect(readFileSync(join(m.repo, renamed), 'utf8')).toBe(`${edited}Typed.\n`);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page opened under its old spelling after a case-only rename outside GitEdit.md shows its marks',
    async () => {
      // Regression: the marks moved to git's spelling, and a page opened under the old one (Back to the page's earlier
      // route) got new, empty marks for the same file.
      const p = 'docs/adr/0023-Tree.md';
      const renamed = 'docs/adr/0023-tree.md';
      writeFileSync(join(m.repo, p), '# Tree\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      const s = await m.services.pages.openEditor(p);
      expect(s.initial.text.startsWith('AI line.')).toBe(true);
      expect(s.changeMarks!.get().map((x) => [x.kind, x.from, x.to])).toEqual([['ai', 0, 10]]);
      await s.close();
      expect(marked().get(renamed)).toEqual(AI);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page GitEdit.md renames in case only while its last write is on its way opens anew under the new spelling, and what is typed there is written',
    async () => {
      // Regression: the session moving away stayed in the table until its write landed, and under the case rules the new
      // spelling found it: the page screen following the rename revived it, the move then ended it, and everything typed
      // on the new page was dropped without a word.
      const p = 'docs/adr/0041-Case.md';
      const renamed = 'docs/adr/0041-case.md';
      writeFileSync(join(m.repo, p), '# Case\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const a = await m.services.pages.openEditor(p);
      const moving = m.pages.sessions.get(p)!;
      const plan = await m.services.workspace.plan({ kind: 'rename', target: p, newFileName: '0041-case.md', renameFile: true });
      // A slow disk: the page's write is on its way while the rename lands.
      const ctx = m.ctx as { workspaceWorker: typeof m.ctx.workspaceWorker };
      const real = ctx.workspaceWorker;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const savePage = async (...args: Parameters<typeof real.savePage>) => {
        await held;
        return real.savePage(...args);
      };
      ctx.workspaceWorker = new Proxy(real, { get: (target, key, receiver) => (key === 'savePage' ? savePage : Reflect.get(target, key, receiver)) });
      try {
        const t = a.initial.text;
        a.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed before.\n' }], text: `${t}Typed before.\n` });
        const writing = a.flush();
        await m.services.workspace.apply(plan.id);
        // The page screen follows the rename: the old one closes, the new one opens the new spelling.
        const closing = a.close();
        const opening = m.services.pages.openEditor(renamed);
        release();
        await writing;
        await closing;
        const b = await opening;
        const now = b.initial.text;
        expect(now).toBe('# Case\n\nText.\nTyped before.\n');
        b.update({ edits: [{ from: now.length, to: now.length, insert: 'Typed after.\n' }], text: `${now}Typed after.\n` });
        expect(m.pages.sessions.get(renamed)).toBeDefined();
        expect(m.pages.sessions.get(renamed)).not.toBe(moving);
        await b.flush();
        await b.close();
        expect(readFileSync(join(m.repo, renamed), 'utf8')).toBe('# Case\n\nText.\nTyped before.\nTyped after.\n');
      } finally {
        release();
        ctx.workspaceWorker = real;
      }
    },
    T,
  );
});

describe('renames and conflicts in Changes (FR-GIT-01)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const staged = (pred: (c: ChangesView) => boolean) =>
    until(() => {
      const c = r.services.git.changes.get();
      return c && pred(c) ? c : null;
    });

  it(
    'Revert of a staged rename brings the page back under its old name (not a deletion)',
    async () => {
      // Regression: the status was read for the new path only, so the rename looked like a new file: the page was
      // trashed and its old path stayed deleted.
      git(r.repo, ['mv', 'docs/guides/testing.md', 'docs/guides/tests.md']);
      await r.services.git.refresh();
      await staged((c) => c.groups.staged.some((e) => e.path === 'docs/guides/tests.md' && e.oldPath === 'docs/guides/testing.md'));
      await r.services.git.discard(['docs/guides/tests.md'], { includeStaged: true });
      expect(existsSync(join(r.repo, 'docs/guides/testing.md'))).toBe(true);
      expect(existsSync(join(r.repo, 'docs/guides/tests.md'))).toBe(false);
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );

  it(
    'Unstage of one rename row unstages its old path too',
    async () => {
      // Regression: the old path's deletion stayed staged.
      git(r.repo, ['mv', 'docs/guides/testing.md', 'docs/guides/tests.md']);
      await r.services.git.refresh();
      await staged((c) => c.groups.staged.some((e) => e.path === 'docs/guides/tests.md'));
      await r.services.git.unstage(['docs/guides/tests.md']);
      expect(git(r.repo, ['diff', '--cached', '--name-only'])).toBe('');
      // Back as it was: the file under its old name, nothing staged.
      renameSync(join(r.repo, 'docs/guides/tests.md'), join(r.repo, 'docs/guides/testing.md'));
      await r.services.git.refresh();
    },
    T,
  );

  it(
    'a deleted page keeps its title in Changes, staged or not (titleOf too: commit message suggestions, merge views)',
    async () => {
      // Regression: the tree no longer has a deleted page, so Changes showed its file name ("local-development").
      const LOCAL = 'docs/guides/local-development.md';
      const INCIDENT = 'docs/runbooks/incident-response.md';
      git(r.repo, ['rm', '-q', '--', LOCAL]);
      rmSync(join(r.repo, INCIDENT));
      await r.services.git.refresh();
      const c = await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.staged.some((e) => e.path === LOCAL) || !x.groups.unstaged.some((e) => e.path === INCIDENT)) throw new Error('not listed yet');
        return x;
      });
      expect(c.groups.staged.find((e) => e.path === LOCAL)).toMatchObject({ status: 'D', title: 'Local development' });
      expect(c.groups.unstaged.find((e) => e.path === INCIDENT)).toMatchObject({ status: 'D', title: 'Incident response' });
      expect(r.git.core.titleOf(LOCAL)).toBe('Local development');
      git(r.repo, ['reset', '-q', '--', LOCAL]);
      git(r.repo, ['checkout', '--', LOCAL, INCIDENT]);
      await r.services.git.refresh();
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );

  it(
    'Revert of a staged new file that is already gone from the disk only unstages it',
    async () => {
      writeFileSync(join(r.repo, 'docs/new.md'), '# New\n');
      git(r.repo, ['add', 'docs/new.md']);
      rmSync(join(r.repo, 'docs/new.md'));
      await r.services.git.refresh();
      // Regression: it failed with "does not exist" after it had unstaged the file.
      await r.services.git.discard(['docs/new.md'], { includeStaged: true });
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe('a page moved in GitEdit and not committed yet (History, FR-GIT-08, FR-GIT-09)', () => {
  let r: GitHarness;
  const OLD = 'docs/guides/deploy.md';
  const NEW = 'docs/reference/deploy.md';
  let before: string[] = [];
  beforeAll(async () => {
    r = await createGitHarness('clean');
    before = (await r.services.git.pageHistory(OLD)).entries.flatMap((e) => (e.kind === 'commit' && e.sha ? [e.sha] : []));
    const plan = await r.services.workspace.plan({ kind: 'move', source: OLD, targetFolder: 'docs/reference' });
    await r.services.workspace.apply(plan.id);
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'History lists every earlier commit right after the move',
    async () => {
      // Staged as a rename (its relative links and the links to it in other pages are rewritten in the working tree).
      const line = git(r.repo, ['status', '--porcelain'])
        .split('\n')
        .find((l) => l.endsWith(`${OLD} -> ${NEW}`));
      expect(line?.[0]).toBe('R');
      // Regression: "This page has not been committed" until the move was committed.
      const view = await r.services.git.pageHistory(NEW);
      expect(view.entries[0]).toMatchObject({ kind: 'uncommitted', pathAtCommit: NEW, renamedFrom: OLD });
      const commits = view.entries.filter((e) => e.kind === 'commit');
      expect(before.length).toBeGreaterThan(2);
      expect(commits.map((e) => e.sha)).toEqual(before);
      expect(commits[0]).toMatchObject({ pathAtCommit: OLD });
    },
    T,
  );

  it(
    'Compare with previous version and time travel find the earlier versions',
    async () => {
      const s = await r.services.compare.open({ base: { kind: 'previous', path: NEW }, compare: { kind: 'workingTree' }, scope: NEW });
      expect(s.base.sha).toBe(before[0]);
      expect(s.files).toEqual([expect.objectContaining({ path: NEW, oldPath: OLD, status: 'R' })]);
      const rev = await r.services.pages.atRevision(NEW, before[1]!);
      expect(rev).toMatchObject({ path: NEW, pathAtRevision: OLD, sha: before[1] });
    },
    T,
  );

  it(
    'Restore this version reads a version from before the renames at its path then and writes it where the page is now',
    async () => {
      // Regression: "docs/... does not exist at <sha>" for every version from before a rename (git-live #2).
      const sha = shaOf(r.manifest, '91d4c3b');
      const then = git(r.repo, ['show', `${sha}:docs/deploy.md`]);
      expect(then).toContain('# ');
      await r.services.pages.restoreRevision(NEW, sha);
      expect(readFileSync(join(r.repo, NEW), 'utf8')).toBe(then);
      expect(existsSync(join(r.repo, 'docs/deploy.md'))).toBe(false);
      expect(existsSync(join(r.repo, OLD))).toBe(false);
    },
    T,
  );
});

describe('Stage all during a merge (FR-GIT-07)', () => {
  let m: GitHarness;
  beforeAll(async () => {
    m = await createGitHarness('merging');
  }, 120_000);
  afterAll(async () => {
    await m?.dispose();
  }, 60_000);

  it(
    'leaves the files with conflicts alone: staging one would mark it resolved with its markers',
    async () => {
      await m.services.git.refresh();
      const before = await until(() => {
        const c = m.services.git.changes.get();
        return c && c.groups.conflicted.length > 0 ? c : null;
      });
      const conflicted = before!.groups.conflicted.map((e) => e.path);
      await m.services.git.stageAll();
      // Regression: they were staged, so git saw them resolved, markers and all.
      const unmerged = git(m.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      expect(unmerged.sort()).toEqual([...conflicted].sort());
    },
    T,
  );
});

describe('Stage all with conflicts and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const GLOSSARY = 'docs/glossary.md';
  const NEW = 'docs/new-page.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'marks a file resolved once its conflict markers are gone, and leaves it alone while they remain',
    async () => {
      // A teammate changed the glossary; the user changed it too without committing, and added a page.
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      const base = readFileSync(join(other, GLOSSARY), 'utf8');
      writeFileSync(join(other, GLOSSARY), `${base}\nFrom Priya.\n`);
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, GLOSSARY), `${base}\nFrom Maria.\n`);
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress, which
      // the merge screen does not take (and Revert refuses), so Stage all is how it gets marked resolved.
      await r.services.git.pull().result;
      const c = await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === GLOSSARY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(paths(c, 'conflicted')).toEqual([GLOSSARY]);
      expect(r.services.git.state.get()?.operation).toBeNull();
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // The markers are still in it: staging it would mark it resolved with them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([GLOSSARY]);
      expect(staged()).toContain(NEW);

      // Fixed in the editor: Stage all marks it resolved.
      writeFileSync(join(r.repo, GLOSSARY), `${base}\nFrom Priya.\nFrom Maria.\n`);
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([GLOSSARY, NEW].sort());
    },
    T,
  );
});

describe('Commit all with conflicts another git tool left and no operation in progress (FR-GIT-01, FR-GIT-14, FR-CHECK-18)', () => {
  const PAGE = 'docs/getting-started.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
    // Only the app stops the commit (the design fixture's hook would too).
    rmSync(join(r.repo, '.git', 'hooks', 'pre-commit'), { force: true });
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'a squash merge with conflicts made in a terminal: Commit all does not commit git’s markers',
    async () => {
      // Regression: every conflict with no operation in progress was taken to be labelled as a stash's, so git's
      // `<<<<<<< HEAD` / `>>>>>>> feature` lines counted as page text and Commit all committed them.
      const branch = currentBranch(r.repo);
      git(r.repo, ['checkout', '-q', '-b', 'feature']);
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace('fresh laptop', 'new computer'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'feature']);
      git(r.repo, ['checkout', '-q', branch]);
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'mine']);
      expect(() => git(r.repo, ['merge', '--squash', 'feature'])).toThrow(/Command failed/);
      await r.services.git.refresh();
      await until(() => expect(r.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      expect(r.services.git.state.get()?.operation ?? null).toBeNull();
      const err = await r.services.git.commit({ message: 'squash', signoff: false, all: true }).result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'MERGE_CONFLICT' });
      expect(git(r.repo, ['log', '-1', '--format=%s']).trim()).toBe('mine');
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\n`);
    },
    T,
  );
});

describe('Stage all with a conflict in a page that is not UTF-8 and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves a Latin-1 page alone while git’s conflict markers are in it, and marks it resolved once they are gone',
    async () => {
      // A Latin-1 page ("é" is 0xE9, not UTF-8): git merges it as text and writes its markers into it, but GitEdit
      // opens it read-only, so the user cannot remove them in the app before pressing Stage all for other changes.
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nbase\n'));
      git(r.repo, ['add', '--', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), latin1('# Caf\xe9\n\nFrom Priya.\n'));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nFrom Maria.\n'));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY), 'latin1');
      expect(onDisk).toMatch(/^<{7} /m);
      expect(onDisk).toMatch(/^>{7} /m);
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: it was staged with its markers (marked resolved), and the next commit would have committed them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in another editor (still Latin-1): Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nFrom Priya.\nFrom Maria.\n'));
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe('Stage all with a conflict in a UTF-16 page (working-tree-encoding) and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  const utf16le = (text: string) => Buffer.from(text, 'utf16le');
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves a UTF-16 page without a BOM alone while git’s conflict markers are in it, and marks it resolved once they are gone',
    async () => {
      // git merges the page in its UTF-8 form as text and writes it back, markers included, in UTF-16LE: its NUL bytes
      // make it look binary, and GitEdit cannot open it (no BOM), so the user cannot remove the markers in the app.
      writeFileSync(join(r.repo, '.gitattributes'), `${LEGACY} working-tree-encoding=UTF-16LE\n`);
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nbase\n'));
      git(r.repo, ['add', '--', '.gitattributes', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), utf16le('# Legacy\n\nFrom Priya.\n'));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nFrom Maria.\n'));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY));
      expect(onDisk.includes(0)).toBe(true);
      expect([onDisk[0], onDisk[1]]).not.toEqual([0xff, 0xfe]);
      expect(onDisk.toString('utf16le')).toMatch(/^<{7} /m);
      expect(onDisk.toString('utf16le')).toMatch(/^>{7} /m);
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: it was taken for binary, so for free of markers, and staged with them (marked resolved).
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in another editor (still UTF-16LE): Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nFrom Priya.\nFrom Maria.\n'));
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe.each([
  [32, 'longer'],
  [3, 'shorter'],
])('Stage all with a conflict in a page with conflict-marker-size=%i (%s markers) and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', (size) => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves the page alone while git’s markers of that length are in it, and marks it resolved once they are gone',
    async () => {
      // git documents the attribute for files with `=======` lines of their own, which is what a Markdown setext
      // heading underline is: it writes markers of that length instead of seven characters.
      writeFileSync(join(r.repo, '.gitattributes'), `*.md conflict-marker-size=${size}\n`);
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nbase\n');
      git(r.repo, ['add', '--', '.gitattributes', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), '# Legacy\n\nFrom Priya.\n');
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nFrom Maria.\n');
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY), 'utf8');
      expect(onDisk).toMatch(new RegExp(`^<{${size}} `, 'm'));
      expect(onDisk).toMatch(new RegExp(`^>{${size}} `, 'm'));
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: only markers of exactly seven characters were looked for, then (the attribute not read) seven or
      // more, so it was staged with its markers (marked resolved), and the next commit would have committed them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in the editor: Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nFrom Priya.\nFrom Maria.\n');
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe('Stage all with a conflict in a binary file too large for a string and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const ASSET = 'docs/assets/demo.mp4';
  const NEW = 'docs/new-page.md';
  /** V8's longest string, in characters. */
  const MAX_STRING_LENGTH = 0x1fffffe8;
  /** While set, the window reads the asset as these bytes (writing half a gigabyte to the disk is too slow for a test). */
  let large: Uint8Array | null = null;
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean', {
      hostCalls: (real) => ({
        fsReadFile: (repoId, path, o) => (large && path === ASSET ? Promise.resolve(large) : real.fsReadFile(repoId, path, o)),
      }),
    });
  }, 120_000);
  afterAll(async () => {
    large = null;
    await r?.dispose();
  }, 60_000);

  it(
    'stages the other changes, and marks the file resolved: it holds no conflict markers',
    async () => {
      const video = (take: number) => {
        const bytes = Buffer.alloc(4096);
        bytes.write('\0\0\0\x18ftypisom', 0, 'latin1');
        bytes[100] = take;
        return bytes;
      };
      mkdirSync(join(r.repo, 'docs/assets'), { recursive: true });
      writeFileSync(join(r.repo, ASSET), video(1));
      git(r.repo, ['add', '--', ASSET]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: demo video']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, ASSET), video(2));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: new take']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, ASSET), video(3));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === ASSET) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();
      expect(unmerged()).toEqual([ASSET]);

      // Regression: the file was read into one string to look for the markers, which threw for a file larger than a
      // string can hold, so Stage all staged nothing (and froze the window for smaller ones).
      large = new Uint8Array(MAX_STRING_LENGTH + 8);
      large.set(video(2));
      try {
        await r.services.git.stageAll();
      } finally {
        large = null;
      }
      expect(unmerged()).toEqual([]);
      expect(staged()).toContain(NEW);
    },
    T,
  );
});

describe('Compare with previous version of a page with one saved version (FR-DIFF-02, FR-GIT-08)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'compares with the version before the page was added, so the page shows as new',
    async () => {
      const page = 'docs/onboarding-checklist.md';
      writeFileSync(join(r.repo, page), '# Onboarding checklist\n\n- Laptop\n- Accounts\n');
      git(r.repo, ['add', '-A']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add onboarding checklist']);
      const parent = git(r.repo, ['rev-parse', 'HEAD~1']).trim();
      await r.services.git.refresh();
      const s = await r.services.compare.open({ base: { kind: 'previous', path: page }, compare: { kind: 'workingTree' }, scope: page });
      expect(s.base).toMatchObject({ label: 'Before this page was added', sha: parent });
      expect(s.files).toEqual([expect.objectContaining({ path: page, status: 'A' })]);
    },
    T,
  );
});

describe('temporary save files in Changes and commits (NFR-05, FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves out a save that never finished (.~gitedit-*.tmp): not listed, not in the suggested message, not committed',
    async () => {
      // A crash or power loss during a save leaves the temp file next to the page.
      writeFileSync(join(r.repo, 'docs', '.~gitedit-0123456789ab.tmp'), '# Getting started\n\nHalf-written page.\n');
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await r.services.git.refresh();
      const c = await until(() => {
        const v = r.services.git.changes.get();
        if (!v || v.summary.changeCount === 0) throw new Error('no changes yet');
        return v;
      });
      expect(paths(c, 'unstaged')).toEqual([page]);
      expect(c.summary).toEqual({ changeCount: 1, pageCount: 1 });
      expect((await r.services.git.commitContext()).suggestedMessage).not.toMatch(/gitedit/);
      await r.services.git.commit({ message: 'docs: my edits', signoff: false, all: true }).result;
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
    },
    T,
  );
});

describe('switching back and forth with "Stash them here" (FR-GIT-04, D-36)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, path, new TextEncoder().encode(text));

  it(
    "brings back the changes set aside on a branch when it is opened again with Stash, and keeps the other branch's",
    async () => {
      const A = 'docs/deploy-guide';
      const B = 'docs/adr-template';
      const pageA = 'docs/getting-started.md';
      const pageB = 'docs/glossary.md';
      await write(pageA, `${readFileSync(join(r.repo, pageA), 'utf8')}\nWork on A.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await r.services.git.checkout({ name: B, localChanges: 'stash' }).result).toMatchObject({ branch: B, stashed: true });
      await until(() => expect(r.services.git.state.get()?.branch).toBe(B));
      await write(pageB, `${readFileSync(join(r.repo, pageB), 'utf8')}\nWork on B.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      const notes: string[] = [];
      r.services.notifications.subscribe((n) => void notes.push(n.message));
      expect(await r.services.git.checkout({ name: A, localChanges: 'stash' }).result).toMatchObject({ branch: A, stashed: true });
      expect(readFileSync(join(r.repo, pageA), 'utf8')).toContain('Work on A.');
      expect(readFileSync(join(r.repo, pageB), 'utf8')).not.toContain('Work on B.');
      expect(notes).toContain(`Your changes on ${A} are back.`);
      const stashes = git(r.repo, ['stash', 'list', '--format=%gs']);
      expect(stashes).not.toMatch(/set aside on docs\/deploy-guide/);
      expect(stashes).toMatch(/set aside on docs\/adr-template before switching to docs\/deploy-guide/);
    },
    T,
  );
});

describe('a linked repository (git submodule) under the docs root (FR-GIT-01, NFR-05)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  /** The added and removed lines of a source diff, as `add <text>` / `del <text>`. */
  const lines = (d: PageDiffView) =>
    d.source.flatMap((row) => (row.kind === 'add' || row.kind === 'del' ? [`${row.kind} ${row.runs.map((x) => x.text).join('')}`] : []));

  it(
    'shows it as a linked repository, diffs its commit, and Discard says it leaves it alone instead of succeeding',
    async () => {
      const sub = join(r.dir, 'shared-snippets');
      mkdirSync(sub, { recursive: true });
      git(r.dir, ['init', '-q', '-b', 'main', sub]);
      writeFileSync(join(sub, 'intro.md'), '# Intro\n\nShared.\n');
      git(sub, ['add', '-A']);
      git(sub, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'init']);
      git(r.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'docs/shared']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add shared snippets']);
      const linked = join(r.repo, 'docs/shared');
      const before = git(linked, ['rev-parse', 'HEAD']).trim();
      // Work inside it: a new commit there (the link moves) and an edit not committed.
      writeFileSync(join(linked, 'intro.md'), '# Intro\n\nShared, edited.\n');
      git(linked, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-am', 'edit']);
      const after = git(linked, ['rev-parse', 'HEAD']).trim();
      writeFileSync(join(linked, 'intro.md'), '# Intro\n\nShared, edited twice.\n');
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await r.services.git.refresh();
      const c = await until(() => {
        const v = r.services.git.changes.get();
        if (!v || v.summary.changeCount < 2) throw new Error('no changes yet');
        return v;
      });
      const row = c.groups.unstaged.find((e) => e.path === 'docs/shared');
      expect(row).toMatchObject({ title: 'shared', linkedRepository: { newCommits: true, localEdits: true } });
      expect(row).not.toHaveProperty('added');

      // The diff is the link's commit, old to new, and says there are edits inside.
      const d = await r.services.git.fileDiff({ group: 'unstaged', path: 'docs/shared' });
      expect(lines(d)).toEqual(expect.arrayContaining([`del Commit ${before}`, `add Commit ${after}`, expect.stringMatching(/^add .*edits/)]));

      // Discard changes nothing inside it, and says so; the page beside it is discarded.
      const err = await r.services.git.discard(['docs/shared', page]).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'UNSUPPORTED', details: expect.objectContaining({ reason: 'linked-repository', paths: ['docs/shared'] }) });
      expect(describeError(err).title).toBe('Discard leaves linked repositories alone');
      expect(git(linked, ['rev-parse', 'HEAD']).trim()).toBe(after);
      expect(readFileSync(join(linked, 'intro.md'), 'utf8')).toContain('edited twice');
      expect(git(r.repo, ['status', '--porcelain']).trim()).toBe('M docs/shared');

      // Staged, it is the link's move only, and diffs as one.
      await r.services.git.stage(['docs/shared']);
      const staged = await until(() => {
        const e = r.services.git.changes.get()?.groups.staged.find((x) => x.path === 'docs/shared');
        if (!e) throw new Error('not staged yet');
        return e;
      });
      expect(staged.linkedRepository).toEqual({ newCommits: true, localEdits: false });
      expect(lines(await r.services.git.fileDiff({ group: 'staged', path: 'docs/shared' }))).toEqual([`del Commit ${before}`, `add Commit ${after}`]);
      await expect(r.services.git.discard(['docs/shared'], { includeStaged: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('docs/shared');
    },
    T,
  );
});

describe('a linked repository (git submodule) with only edits inside it (FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'keeps its row, but Commit all, Stage all and the suggested message leave it out: its edits are its own repository’s',
    async () => {
      const sub = join(r.dir, 'shared-snippets');
      mkdirSync(sub, { recursive: true });
      git(r.dir, ['init', '-q', '-b', 'main', sub]);
      writeFileSync(join(sub, 'intro.md'), '# Intro\n\nShared.\n');
      git(sub, ['add', '-A']);
      git(sub, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'init']);
      git(r.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'docs/shared']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add shared snippets']);
      writeFileSync(join(r.repo, 'docs/shared/intro.md'), '# Intro\n\nShared, edited.\n');
      await r.services.git.refresh();
      await until(() =>
        expect(r.services.git.changes.get()?.groups.unstaged.map((e) => [e.path, e.linkedRepository])).toEqual([
          ['docs/shared', { newCommits: false, localEdits: true }],
        ]),
      );
      // Nothing of this repository to commit: no "Commit all 1 file" that fails with nothing to commit.
      expect(scope()).toEqual({ staged: 0, unstaged: 0, all: false, label: 'Commit' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('');
      await r.services.git.stageAll();
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('');

      // With a page edited too, Commit all commits the page, and the linked repository's row stays.
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged).toHaveLength(2));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('docs: update Glossary');
      const out = await r.services.git.commit({ message: 'docs: glossary', signoff: false, all: scope().all }).result;
      expect(out.files).toBe(1);
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
      expect(git(r.repo, ['status', '--porcelain']).trim()).toBe('M docs/shared');
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged.map((e) => e.path)).toEqual(['docs/shared']));
    },
    T,
  );

  it(
    'its folder deleted: Commit all and Stage all take the deletion',
    async () => {
      // Regression: a deleted submodule folder has no new commits (porcelain v2 `S...`), so Commit all and Stage all
      // left the deletion out, and with other pages edited committed them without it, saying nothing.
      rmSync(join(r.repo, 'docs/shared'), { recursive: true, force: true, maxRetries: 10 });
      await r.services.git.refresh();
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged.map((e) => [e.path, e.status])).toEqual([['docs/shared', 'D']]));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      await r.services.git.stageAll();
      expect(git(r.repo, ['diff', '--cached', '--name-status']).trim()).toBe('D\tdocs/shared');
    },
    T,
  );
});

describe('a folder under the docs root that is a git repository of its own, not a submodule (FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const NESTED = 'docs/vendor-docs';
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'is a "separate repository" row that Commit all, Stage all, Discard and the suggested message leave alone',
    async () => {
      const nested = join(r.repo, NESTED);
      mkdirSync(nested, { recursive: true });
      git(r.repo, ['init', '-q', '-b', 'main', nested]);
      writeFileSync(join(nested, 'intro.md'), '# Vendor intro\n\nText.\n');
      git(nested, ['add', '-A']);
      git(nested, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'vendor']);
      await r.services.git.refresh();
      // git lists it as `? docs/vendor-docs/`: no path of the repository ends in a slash.
      await until(() =>
        expect(r.services.git.changes.get()?.groups.unstaged).toEqual([
          expect.objectContaining({ path: NESTED, title: 'vendor-docs', linkedRepository: { newCommits: false, localEdits: false, nested: true } }),
        ]),
      );
      expect(scope()).toEqual({ staged: 0, unstaged: 0, all: false, label: 'Commit' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('');
      const d = await r.services.git.fileDiff({ group: 'unstaged', path: NESTED });
      expect(d.source.flatMap((row) => (row.kind === 'add' ? [row.runs.map((x) => x.text).join('')] : []))).toEqual([
        'A separate git repository, not part of this one',
      ]);
      await r.services.git.stageAll();
      await r.services.git.stage([NESTED]);
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('');
      await expect(r.services.git.discard([NESTED])).rejects.toMatchObject({ code: 'UNSUPPORTED', details: expect.objectContaining({ paths: [NESTED] }) });
      expect(existsSync(join(nested, '.git'))).toBe(true);
      expect(r.trashed).toEqual([]);

      // With a page edited too, Commit all commits the page only.
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged).toHaveLength(2));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('docs: update Glossary');
      expect((await r.services.git.commit({ message: 'docs: glossary', signoff: false, all: scope().all }).result).files).toBe(1);
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`?? ${NESTED}/\n`);
    },
    T,
  );
});

describe('Put my changes back: a switch set them aside, failed and could not put them back (FR-GIT-04)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  const NEW = 'docs/new-notes.md';
  const SENTENCE = 'This page gets you from a fresh laptop to your first merged change.';
  let r: GitHarness;
  /** While set, the next switch that sets the changes aside fails after that, as when git refuses it and they cannot go back. */
  let failNextSwitch = false;
  beforeAll(async () => {
    r = await createGitHarness('clean', {
      hostCalls: (host) => {
        const real = host as AppGitHostApi;
        const calls: Partial<AppGitHostApi> = {
          async gitCheckout(repoId, taskId, target, o) {
            if (!failNextSwitch || o.localChanges !== 'stash') return real.gitCheckout(repoId, taskId, target, o);
            failNextSwitch = false;
            const entry = await real.gitStashPush(repoId, `Changes set aside on docs/deploy-guide before switching to ${target}`, { includeUntracked: true });
            if (!entry) throw new Error('nothing was set aside');
            throw new GitEditError('LOCKED', `Another app holds a git lock. Your local changes were set aside as "${entry.message}" and are kept there.`, {
              retryable: true,
              details: { stash: { oid: entry.oid, message: entry.message } },
            });
          },
        };
        return calls;
      },
    });
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, path, new TextEncoder().encode(text));
  const stashes = () => git(r.repo, ['stash', 'list', '--format=%H']).split('\n').filter(Boolean);
  /** A switch to main with "Stash them here" that fails with the changes kept in a stash entry; returns the error. */
  const failedSwitch = async () => {
    failNextSwitch = true;
    const err = await r.services.git.checkout({ name: 'main', localChanges: 'stash' }).result.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', details: { stash: { oid: expect.stringMatching(/^[0-9a-f]{40}$/) } } });
    expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    return err;
  };

  it(
    'is offered with the error, puts the changes back as they were, staged and not, and drops the entry',
    async () => {
      // Regression: the error named the stash entry, but nothing offered to put the changes back.
      await write(PAGE, readFileSync(join(r.repo, PAGE), 'utf8').replace(SENTENCE, 'This page takes you from a new laptop to your first merged change.'));
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      await r.services.git.stage([PAGE]);
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nMore.\n`);
      await write(NEW, '# Notes\n');
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(3));
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      expect(stashes()).toContain(stash.oid);
      expect(describeError(err).actions[0]).toEqual({ id: 'restore-stash', label: 'Put my changes back' });
      const toast = switchErrorToast(r.services, err, 'main');
      expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Put my changes back', 'Retry']);

      const outcome = await r.services.git.putBackSetAside(stash).result;
      expect(outcome).toEqual({ overlaps: [] });
      expect(putBackToast(outcome)).toEqual({ title: 'Your changes are back', tone: 'success' });
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`M  ${PAGE}\n M ${GLOSSARY}\n?? ${NEW}\n`);
      expect(stashes()).not.toContain(stash.oid);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(3));
      // Pressed again (a second toast): the entry is gone, and nothing is offered to try again.
      const again = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
      expect(again).toMatchObject({ code: 'NOT_FOUND' });
      expect(putBackErrorToast(r.services, again, stash)).toMatchObject({
        title: 'Your changes could not be put back',
        description: 'These set-aside changes are no longer in the stash list: they were put back or removed in another tool.',
      });
      expect(putBackErrorToast(r.services, again, stash).action).toBeUndefined();
    },
    T,
  );

  it(
    'refuses, touching nothing, while a file it changes has edits again or a merge is in progress',
    async () => {
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      // The user edits a page the entry changes again: putting them back would overwrite that edit.
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nAnother edit.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      const dirty = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
      expect(dirty).toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: [GLOSSARY] } });
      expect(describeError(dirty).message).toBe(
        `${GLOSSARY} has changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.`,
      );
      const toast = putBackErrorToast(r.services, dirty, stash);
      expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Review changes', 'Try again']);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(` M ${GLOSSARY}\n`);
      expect(stashes()).toContain(stash.oid);
      await r.services.git.discard([GLOSSARY]);
      // A merge in progress (another tool's): not into the middle of it.
      writeFileSync(join(r.repo, '.git', 'MERGE_HEAD'), `${git(r.repo, ['rev-parse', 'HEAD']).trim()}\n`);
      try {
        const busy = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
        expect(busy).toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
        expect(putBackErrorToast(r.services, busy, stash)).toMatchObject({
          description: 'A merge is in progress. Finish or cancel it before you put your changes back.',
          action: { label: 'Open merge' },
          secondaryAction: { label: 'Try again' },
        });
      } finally {
        rmSync(join(r.repo, '.git', 'MERGE_HEAD'));
      }
      expect(stashes()).toContain(stash.oid);
      // Dealt with: Try again puts them back.
      expect(await r.services.git.putBackSetAside(stash).result).toEqual({ overlaps: [] });
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`M  ${PAGE}\n M ${GLOSSARY}\n?? ${NEW}\n`);
      expect(stashes()).not.toContain(stash.oid);
    },
    T,
  );

  it(
    'over what changed since: the page has both versions, and the entry stays until it is marked resolved',
    async () => {
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      // Meanwhile another tool commits a change of the same sentence.
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace(SENTENCE, 'This page gets a new hire to their first change.'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'docs: elsewhere']);
      await r.services.git.refresh();
      const outcome = await r.services.git.putBackSetAside(stash).result;
      expect(outcome).toEqual({ overlaps: [{ path: PAGE, title: 'Getting started', kind: 'markers' }] });
      expect(putBackToast(outcome)).toMatchObject({
        title: 'Your edit of Getting started overlaps a change made since',
        description: 'Your changes are back. The page now has both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.',
        tone: 'error',
        action: { label: 'Open Getting started' },
      });
      const text = readFileSync(join(r.repo, PAGE), 'utf8');
      expect([text.includes('takes you from a new laptop'), text.includes('a new hire')]).toEqual([true, true]);
      // The other files are back too (git leaves the ones it combined cleanly staged, as after a pull's overlap); the
      // entry stays while the page has both versions.
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\nM  ${GLOSSARY}\n?? ${NEW}\n`);
      await until(() => expect(r.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      expect(stashes()).toContain(stash.oid);
      await expect(r.services.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'overlap' } });
      // Not again into the middle of it.
      expect(await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e)).toMatchObject({
        code: 'MERGE_CONFLICT',
        details: { reason: 'overlap', paths: [PAGE] },
      });
      expect(stashes()).toContain(stash.oid);
      // Sorted out and marked resolved: the entry goes.
      await write(PAGE, text.replace(/^<{7}[^\n]*\n[\s\S]*?^={7}\n/m, '').replace(/^>{7}[^\n]*\n/m, ''));
      await r.services.git.stage([PAGE]);
      await until(() => expect(stashes()).not.toContain(stash.oid));
      expect(readFileSync(join(r.repo, PAGE), 'utf8')).toContain('takes you from a new laptop');
    },
    T,
  );

  it(
    'when opening a branch again puts its set-aside changes back over what changed there since, says so and keeps the entry until resolved',
    async () => {
      // The previous test's work, committed and published; then set aside on this branch for main.
      await r.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await r.services.git.push().result;
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nMy line.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await r.services.git.checkout({ name: 'main', localChanges: 'stash' }).result).toMatchObject({ branch: 'main', stashed: true });
      const [entry] = git(r.repo, ['stash', 'list', '--format=%H %gs']).split('\n');
      expect(entry).toMatch(/Changes set aside on docs\/deploy-guide before switching to main/);
      const oid = entry!.slice(0, 40);
      // Meanwhile the branch gets a colleague's change of the same line (pulled in another tool).
      const other = join(r.dir, 'other-put-back');
      git(r.dir, ['clone', '-q', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, GLOSSARY), `${readFileSync(join(other, GLOSSARY), 'utf8')}\nTheir line.\n`);
      git(other, ['-c', 'user.name=Col', '-c', 'user.email=c@example.com', 'commit', '-q', '--no-verify', '-am', 'docs: colleague']);
      git(other, ['push', '-q', 'origin', 'docs/deploy-guide']);
      git(r.repo, ['fetch', '-q', 'origin']);
      git(r.repo, ['branch', '-f', 'docs/deploy-guide', 'origin/docs/deploy-guide']);
      const notes: { kind: string; message: string; action?: { kind: string } }[] = [];
      const off = r.services.notifications.subscribe((n) => void notes.push(n));
      try {
        await r.services.git.checkout({ name: 'docs/deploy-guide', localChanges: 'carry' }).result;
      } finally {
        off();
      }
      // Regression: it said they could not be put back and left them in the stash, half in the page; opening the
      // branch again would have applied them once more.
      expect(notes).toContainEqual(
        expect.objectContaining({
          message:
            'Your changes on docs/deploy-guide are back, but some overlap changes made since. The files have both versions: keep what you want, then mark them resolved in Changes.',
          action: expect.objectContaining({ kind: 'open-changes' }),
        }),
      );
      const text = readFileSync(join(r.repo, GLOSSARY), 'utf8');
      expect([text.includes('My line.'), text.includes('Their line.')]).toEqual([true, true]);
      expect(stashes()).toContain(oid);
      await write(GLOSSARY, text.replace(/^<{7}[^\n]*\n|^={7}\n|^>{7}[^\n]*\n/gm, ''));
      await r.services.git.refresh();
      await r.services.git.stage([GLOSSARY]);
      await until(() => expect(stashes()).not.toContain(oid));
    },
    T,
  );
});

describe('Sync that pulls a teammate’s move of a staged page (FR-GIT-01, FR-GIT-03, D-36)', () => {
  const PAGE = 'docs/getting-started.md';
  const MOVED = 'docs/guides/getting-started.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'the page stays staged at its new path, so the form still commits only it',
    async () => {
      // Regression: git carried the staged edit to where the teammate moved the page, but it came back unstaged there,
      // so "Commit 1 file" became "Commit all 1 file" and would have committed the text typed after staging too.
      await r.services.git.push().result;
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      mkdirSync(join(other, 'docs/guides'), { recursive: true });
      git(other, ['mv', PAGE, MOVED]);
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-m', 'docs: move the guide']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      const base = readFileSync(join(r.repo, PAGE), 'utf8');
      const staged = base.replace('fresh laptop', 'new machine');
      expect(staged).not.toBe(base);
      writeFileSync(join(r.repo, PAGE), staged);
      await r.services.git.stage([PAGE]);
      writeFileSync(join(r.repo, PAGE), `${staged}\nTyped after staging.\n`);
      await r.services.git.refresh();
      await until(() => expect(scope()).toMatchObject({ staged: 1, label: 'Commit 1 file' }));
      expect(await r.services.git.sync().result).toMatchObject({ pulled: 'fast-forward', pushed: 'up-to-date' });
      await r.services.git.refresh();
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`MM ${MOVED}\n`);
      expect(git(r.repo, ['show', `:${MOVED}`])).toBe(staged);
      expect(readFileSync(join(r.repo, MOVED), 'utf8')).toBe(`${staged}\nTyped after staging.\n`);
      await until(() => expect(r.services.git.changes.get()!.groups.staged.map((e) => e.path)).toEqual([MOVED]));
      expect(scope()).toMatchObject({ staged: 1, unstaged: 1, all: false, label: 'Commit 1 file' });
      await r.services.git.commit({ message: 'docs: new machine', signoff: false, all: scope().all }).result;
      expect(git(r.repo, ['show', `HEAD:${MOVED}`])).toBe(staged);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(` M ${MOVED}\n`);
    },
    T,
  );
});
