// @vitest-environment node
/// <reference types="node" />
/**
 * Links in pages the tree does not show, written by another program while the repository is open (real git and the
 * desktop host core; FR-LINK-02, FR-REPO-08): a page excluded by `exclude:` (the fixture excludes `docs/_drafts/**`)
 * and a page outside the docs root. A later rename of their link target rewrites both.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, until, type GitHarness } from './gitHarness';

const T = 90_000;

let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('clean');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

describe('links written elsewhere into pages outside the tree (FR-LINK-02)', () => {
  it(
    'a rename rewrites the links of an excluded draft and of a repository-root page changed after the repository opened',
    async () => {
      // Regression: the watcher ignored the `exclude:` globs, so the draft's new link never reached the link index and
      // the rename left it pointing at the old name (CONTRIBUTING.md, outside the docs root, was rewritten).
      await until(async () => {
        if ((await h.services.search.quickOpen('getting')).indexing) throw new Error('still indexing');
      }, 60_000);
      writeFileSync(join(h.repo, 'docs/_drafts/release-checklist.md'), '# Release checklist\n\nSee [getting started](../getting-started.md).\n');
      writeFileSync(join(h.repo, 'CONTRIBUTING.md'), '# Contributing\n\nRead [getting started](docs/getting-started.md) first.\n');
      const plan = await until(async () => {
        const p = await h.services.workspace.plan({ kind: 'rename', target: 'docs/getting-started.md', newFileName: 'start-here.md', renameFile: true });
        const edited = p.files.filter((f) => f.change === 'edit').map((f) => f.path);
        if (!edited.includes('docs/_drafts/release-checklist.md') || !edited.includes('CONTRIBUTING.md')) {
          await h.services.workspace.discardPlan(p.id);
          throw new Error(`not indexed yet: ${edited.join(', ')}`);
        }
        return p;
      });
      await h.services.workspace.apply(plan.id);
      expect(readFileSync(join(h.repo, 'docs/_drafts/release-checklist.md'), 'utf8')).toBe('# Release checklist\n\nSee [getting started](../start-here.md).\n');
      expect(readFileSync(join(h.repo, 'CONTRIBUTING.md'), 'utf8')).toBe('# Contributing\n\nRead [getting started](docs/start-here.md) first.\n');
      expect(h.errors).toEqual([]);
    },
    T,
  );
});
