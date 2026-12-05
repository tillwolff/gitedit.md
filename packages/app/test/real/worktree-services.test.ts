// @vitest-environment node
/// <reference types="node" />
/**
 * Branches checked out in other worktrees through the real services, the desktop host core and real git: the branch
 * list names their folders, a checkout is refused typed, and `repositories.open(folder, { replace: true })` switches
 * the window to that worktree, sharing the docs root of the repository it leaves.
 */
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

let h: GitHarness;
let other: string;
beforeAll(async () => {
  h = await createGitHarness('clean');
  if (h.opened.kind === 'needs-docs-root') await h.services.repositories.confirmDocsRoot(h.repo, { root: 'docs', scope: 'local' });
  other = join(h.dir, 'platform-adr');
  git(h.repo, ['worktree', 'add', '-q', other, 'docs/adr-template']);
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

const T = 60_000;
const norm = (p: string | undefined) => (p ?? '').replace(/\\/g, '/').toLowerCase();

describe('worktrees', () => {
  it(
    'lists the folder of a branch checked out elsewhere and refuses to check it out here',
    async () => {
      // The worktree was added after the repository opened: change detection drops the cached branch list.
      const list = await until(async () => {
        const l = await h.services.git.branches();
        expect(norm(l.local.find((b) => b.name === 'docs/adr-template')?.worktree?.absPath)).toBe(norm(other));
        return l;
      });
      expect(list.local.find((b) => b.isCurrent)?.worktree).toBeUndefined();
      const err = await h.services.git.checkout({ name: 'docs/adr-template', localChanges: 'carry' }).result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'BRANCH_IN_WORKTREE' });
    },
    T,
  );

  it(
    'switches this window to the worktree, with the docs root of the repository it leaves',
    async () => {
      const before = h.services.repositories.current.get();
      const docsRoot = h.ctx.config.get()?.space.root;
      const left = h.services.git.state.get()?.branch;
      const result = await h.services.repositories.open(other, { replace: true });
      expect(result.kind).toBe('opened');
      const now = h.services.repositories.current.get();
      expect(norm(now?.absPath)).toBe(norm(other));
      expect(now?.id).not.toBe(before?.id);
      expect(h.ctx.config.get()?.space.root).toBe(docsRoot);
      await until(() => expect(h.services.git.state.get()?.branch).toBe('docs/adr-template'));
      // The branch the window showed is now the other folder's.
      const list = await h.services.git.branches();
      expect(norm(list.local.find((b) => b.name === left)?.worktree?.absPath)).toBe(norm(h.repo));

      // Recent repositories: one entry for the repository, showing the folder and branch opened last.
      const recent = () => h.services.repositories.recent.get().map((r) => [norm(r.absPath), r.lastBranch]);
      await until(() => expect(recent()).toEqual([[norm(other), 'docs/adr-template']]));
      expect((await h.services.repositories.open(h.repo, { replace: true })).kind).toBe('opened');
      await until(() => expect(recent()).toEqual([[norm(h.repo), left]]));
      // A switch made with another git tool is the branch opened last too.
      git(h.repo, ['switch', '-q', 'docs/runbook-cleanup']);
      await until(() => expect(recent()).toEqual([[norm(h.repo), 'docs/runbook-cleanup']]));
    },
    T,
  );

  it(
    'opens the repository from Recent at another worktree when the one opened last is gone',
    async () => {
      expect((await h.services.repositories.open(other, { replace: true })).kind).toBe('opened');
      await until(() => expect(norm(h.services.repositories.recent.get()[0]?.absPath)).toBe(norm(other)));
      await h.services.repositories.close();
      git(h.repo, ['worktree', 'remove', '--force', other]);
      const entry = h.services.repositories.recent.get()[0]!;
      expect((await h.services.repositories.openRecent(entry.id)).kind).toBe('opened');
      expect(norm(h.services.repositories.current.get()?.absPath)).toBe(norm(h.repo));
      await until(() => expect(h.services.repositories.recent.get().map((r) => norm(r.absPath))).toEqual([norm(h.repo)]));
      // Remove from list takes the whole repository (every worktree's record) off the list.
      await h.services.repositories.removeRecent(h.services.repositories.recent.get()[0]!.id);
      expect(h.services.repositories.recent.get()).toEqual([]);
    },
    T,
  );
});
