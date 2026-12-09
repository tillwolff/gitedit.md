// @vitest-environment node
/// <reference types="node" />
/**
 * Full-text search (FR-SRCH-01, D-32) through the desktop host core and real git (`tools/fixture-repo --state clean`):
 * the cold index of the docs root, and a re-index when a branch switch changes pages, both from the app and from a
 * terminal (the watcher's head-change rescan).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, currentBranch, git, until, type GitHarness } from './gitHarness';

let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('clean');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

const T = 60_000;
const PAGE = 'docs/getting-started.md';
const search = async (q: string) => {
  const r = await h.services.search.fullText(q);
  return { ...r, paths: r.hits.map((x) => x.path) };
};

describe('full-text search over a git repository', () => {
  it(
    'indexes every page of the docs root',
    async () => {
      const r = await until(async () => {
        const x = await search('getting started');
        expect(x.indexing).toBe(false);
        return x;
      });
      expect(r.paths).toContain(PAGE);
      expect(r.paths.every((p) => p.startsWith('docs/'))).toBe(true);
      expect(h.errors).toEqual([]);
    },
    T,
  );

  it(
    'follows branch switches from the app and from a terminal',
    async () => {
      const start = currentBranch(h.repo);
      await h.services.git.createBranch({ name: 'docs/narwhals', checkout: true, localChanges: 'carry' }).result;
      const abs = join(h.repo, PAGE);
      writeFileSync(abs, `${readFileSync(abs, 'utf8')}\nAsk the narwhal team for access.\n`);
      git(h.repo, ['commit', '-qam', 'Mention the narwhal team']);
      await until(async () => expect((await search('narwhal')).paths).toEqual([PAGE]));

      await h.services.git.checkout({ name: start, localChanges: 'carry' }).result;
      await until(async () => expect((await search('narwhal')).total).toBe(0));

      git(h.repo, ['checkout', '-q', 'docs/narwhals']);
      await until(async () => {
        const r = await search('narwhal team');
        expect(r.paths).toEqual([PAGE]);
        expect(r.hits[0]!.snippet).toContain('Ask the narwhal team for access.');
      });
      git(h.repo, ['checkout', '-q', start]);
      await until(async () => expect((await search('narwhal')).total).toBe(0));
      expect(h.errors).toEqual([]);
    },
    T,
  );
});

describe('pages excluded by the configuration (FR-SRCH-01, FR-REPO-05)', () => {
  const DRAFT = 'docs/_drafts/release-checklist.md';
  it(
    'Search leaves out what `exclude:` keeps out of the page tree and Quick open, also a page written later',
    async () => {
      // The fixture's .gitedit/config.yml excludes docs/_drafts/**.
      await until(async () => expect((await search('getting started')).indexing).toBe(false));
      const tree = h.services.workspace.tree.get()!;
      expect([...tree.nodes.values()].some((n) => n.pagePath === DRAFT)).toBe(false);
      expect((await h.services.search.quickOpen('release checklist')).pages).toEqual([]);
      // Regression: the draft was a Search hit, and a draft written after the repository opened became one at once.
      expect((await search('scratch page')).paths).not.toContain(DRAFT);
      writeFileSync(join(h.repo, 'docs/_drafts/launch-plan.md'), '# Launch plan\n\nNarwhal launch, not ready for the wiki.\n');
      writeFileSync(join(h.repo, 'docs/narwhal-faq.md'), '# Narwhal FAQ\n\nThe narwhal launch questions.\n');
      await until(async () => expect((await search('narwhal launch')).paths).toEqual(['docs/narwhal-faq.md']));
      expect((await search('getting started')).paths).toContain(PAGE);
      expect(h.errors).toEqual([]);
    },
    T,
  );

  it(
    'a page the configuration stops excluding becomes a Search hit',
    async () => {
      const config = join(h.repo, '.gitedit/config.yml');
      const before = readFileSync(config, 'utf8');
      expect(before).toContain('docs/_drafts/**');
      writeFileSync(config, before.replace(/,?\s*"docs\/_drafts\/\*\*"/, ''));
      await until(async () => expect((await search('scratch page')).paths).toContain(DRAFT));
      writeFileSync(config, before);
      await until(async () => expect((await search('scratch page')).paths).not.toContain(DRAFT));
      expect(h.errors).toEqual([]);
    },
    T,
  );
});
