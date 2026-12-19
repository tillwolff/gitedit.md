// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isGitEditError } from '@gitedit/platform';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { h, T, state, changes, useSharedHarness } from './gitServices';

useSharedHarness();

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
      expect(own.services.pages.changeMarks.get().get(u.path)).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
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
