// @vitest-environment node
/// <reference types="node" />
/**
 * Deleting a branch that is checked out in another worktree through the real services, the desktop host core and real
 * git (FR-GIT-04): `deleteBranch` with `removeWorktree` checks the commits, then removes the folder (uncommitted files
 * only with `forceWorktree`), refuses a folder a window shows, and a folder that is already gone no longer blocks it.
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

let h: GitHarness;
let adr: string;
let runbook: string;
let api: string;
beforeAll(async () => {
  h = await createGitHarness('clean');
  if (h.opened.kind === 'needs-docs-root') await h.services.repositories.confirmDocsRoot(h.repo, { root: 'docs', scope: 'local' });
  adr = join(h.dir, 'platform-adr');
  runbook = join(h.dir, 'platform-runbook');
  api = join(h.dir, 'platform-api');
  git(h.repo, ['worktree', 'add', '-q', adr, 'docs/adr-template']);
  git(h.repo, ['worktree', 'add', '-q', runbook, 'docs/runbook-cleanup']);
  git(h.repo, ['worktree', 'add', '-q', '-b', 'docs/api-notes', api]);
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

const T = 60_000;
const norm = (p: string | undefined) => (p ?? '').replace(/\\/g, '/').toLowerCase();

describe('deleting branches open in other folders (FR-GIT-04)', () => {
  it(
    'refuses a folder a window shows, then removes it with the branch',
    async () => {
      await until(async () => {
        const l = await h.services.git.branches();
        expect(norm(l.local.find((b) => b.name === 'docs/adr-template')?.worktree?.absPath)).toBe(norm(adr));
      });
      await expect(h.services.git.deleteBranch('docs/adr-template', { force: true })).rejects.toMatchObject({ code: 'BRANCH_IN_WORKTREE' });
      const second = await h.newWindow();
      expect((await second.services.repositories.open(adr, { replace: true })).kind).toBe('opened');
      await expect(h.services.git.deleteBranch('docs/adr-template', { force: true, removeWorktree: true })).rejects.toMatchObject({
        code: 'CONFLICT',
        details: expect.objectContaining({ reason: 'open' }),
      });
      expect(existsSync(adr)).toBe(true);
      await second.dispose();
      await h.services.git.deleteBranch('docs/adr-template', { force: true, removeWorktree: true });
      expect(existsSync(adr)).toBe(false);
      expect((await h.services.git.branches()).local.map((b) => b.name)).not.toContain('docs/adr-template');
    },
    T,
  );

  it(
    'removes a folder with uncommitted files only with forceWorktree, and checks the commits first',
    async () => {
      writeFileSync(join(runbook, 'only-here.md'), 'committed on this branch only\n');
      git(runbook, ['add', 'only-here.md']);
      git(runbook, ['commit', '-q', '-m', 'only here']);
      writeFileSync(join(runbook, 'scratch.md'), 'not committed\n');
      // Its new commit is on no other branch: refused before the folder (and its uncommitted file) is touched.
      await expect(h.services.git.deleteBranch('docs/runbook-cleanup', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
        code: 'CONFLICT',
        details: expect.objectContaining({ reason: 'unmerged' }),
      });
      expect(existsSync(join(runbook, 'scratch.md'))).toBe(true);
      await expect(h.services.git.deleteBranch('docs/runbook-cleanup', { force: true, removeWorktree: true })).rejects.toMatchObject({
        code: 'CONFLICT',
        details: expect.objectContaining({ reason: 'dirty' }),
      });
      expect(existsSync(join(runbook, 'scratch.md'))).toBe(true);
      await h.services.git.deleteBranch('docs/runbook-cleanup', { force: true, removeWorktree: true, forceWorktree: true });
      expect(existsSync(runbook)).toBe(false);
    },
    T,
  );

  it(
    'deletes a branch whose folder is already gone',
    async () => {
      rmSync(api, { recursive: true, force: true });
      const item = await until(async () => {
        const b = (await h.services.git.branches()).local.find((x) => x.name === 'docs/api-notes');
        expect(b?.worktree?.missing).toBe(true);
        return b!;
      });
      expect(norm(item.worktree?.absPath)).toBe(norm(api));
      await h.services.git.deleteBranch('docs/api-notes');
      expect((await h.services.git.branches()).local.map((b) => b.name)).not.toContain('docs/api-notes');
    },
    T,
  );
});
