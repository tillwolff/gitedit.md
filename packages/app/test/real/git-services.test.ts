// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyTreePatch, type TreeNode } from '@gitedit/workspace';
import { onlyTitlesChanged } from '../../src/services/real/gitState';
import { git, shaOf, until } from './gitHarness';
import { h, T, state, changes, paths, useSharedHarness } from './gitServices';

useSharedHarness();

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
      expect(h.services.pages.changeMarks.get().get(u.path)).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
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
    'stages and unstages one page without touching the other staged files',
    async () => {
      const page = 'docs/architecture/backend.md';
      const before = await changes((x) => paths(x, 'unstaged').includes(page));
      await h.services.git.stage([page]);
      try {
        const staged = await changes((x) => paths(x, 'staged').includes(page));
        expect(paths(staged, 'unstaged')).not.toContain(page);
        expect(paths(staged, 'staged').sort()).toEqual([...paths(before, 'staged'), page].sort());
        expect(git(h.repo, ['diff', '--cached', '--name-only'])).toContain(page);
      } finally {
        await h.services.git.unstage([page]);
      }
      const restored = await changes((x) => paths(x, 'unstaged').includes(page));
      expect(paths(restored, 'staged')).toEqual(paths(before, 'staged'));
    },
    T,
  );

  it(
    'stages and unstages every change, including the untracked page',
    async () => {
      const before = await changes((x) => x.groups.staged.length === 2 && x.groups.unstaged.length === 2);
      const all = [...paths(before, 'staged'), ...paths(before, 'unstaged')].sort();
      try {
        await h.services.git.stageAll();
        const staged = await changes((x) => x.groups.unstaged.length === 0);
        await h.services.git.unstageAll();
        const unstaged = await changes((x) => x.groups.staged.length === 0);
        expect(paths(staged, 'staged').sort()).toEqual(all);
        expect(paths(unstaged, 'unstaged').sort()).toEqual(all);
      } finally {
        await h.services.git.stage(paths(before, 'staged'));
        await changes((x) => x.groups.staged.length === 2 && x.groups.unstaged.length === 2);
      }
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
