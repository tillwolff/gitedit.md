/**
 * The applier on real temporary git repositories with the git CLI driver (`createCliGitEngine`) and a Node file
 * system: git-mv semantics (status shows clean renames), leaf → folder conversion with assets, case-only renames on
 * case-insensitive volumes, undo of bytes and index, crash recovery, and the fixture repository (broken-link oracle,
 * moves that keep every link resolving).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CliRepo } from '@gitedit/git';
import { createMemoryAppData } from '../src/index';
import { applyAndRefresh, createHarness, snapshotFiles } from './edits-harness';
import { docsRepo } from './edits-fixture';
import { caseInsensitiveVolume, cleanupTempDirs, createNodeFs, git, gitEnv, initRepo, openCliRepo, tempDir } from './edits-node';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

const repos: CliRepo[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

async function open(dir: string) {
  const repo = await openCliRepo(dir);
  repos.push(repo);
  const fs = createNodeFs(dir);
  const appData = createMemoryAppData();
  const h = await createHarness({ fs, git: repo, appData });
  return { h, repo, fs, appData };
}

/** `git status --porcelain` lines (renames as `R  old -> new`). */
const status = (dir: string) =>
  git(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=all']).split('\n').filter(Boolean).sort();
const lsFiles = (dir: string) => git(dir, ['-c', 'core.quotePath=false', 'ls-files', '-s']);

describe.skipIf(!hasGit)('applier on real git repositories', { timeout: 60_000 }, () => {
  it('moves a page with its assets across folders: links follow, status shows 100% renames, undo restores bytes and index', async () => {
    const dir = initRepo(docsRepo());
    const { h, fs } = await open(dir);
    const before = await snapshotFiles(fs);
    const indexBefore = lsFiles(dir);
    const applier = h.applier();
    const applied = await applyAndRefresh(h, await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' }), applier);
    expect(applied.message).toBe('Moved "Deploy to production" · 8 links in 6 files');
    expect(status(dir)).toEqual([
      ' M docs/README.md',
      ' M docs/glossary.md',
      ' M docs/guides/setup.md',
      ' M docs/guides/testing.md',
      ' M docs/runbooks/incident-response.md',
      'R  docs/guides/deploy.assets/pipeline.png -> docs/runbooks/deploy.assets/pipeline.png',
      'RM docs/guides/deploy.md -> docs/runbooks/deploy.md',
    ]);
    expect(git(dir, ['diff', '--cached', '-M', '--name-status'])).toContain('R100\tdocs/guides/deploy.md\tdocs/runbooks/deploy.md');
    // CRLF preserved, only the destinations changed
    expect(git(dir, ['diff', '--stat', '--', 'docs/guides/testing.md'])).toContain('1 file changed, 1 insertion(+), 1 deletion(-)');
    expect(h.links.brokenLinks().filter((b) => b.reason !== 'missing-anchor')).toEqual([]);
    await applier.undo(applied);
    expect(await snapshotFiles(fs)).toEqual(before);
    expect(lsFiles(dir)).toBe(indexBefore);
    expect(status(dir)).toEqual([]);
  });

  it('converts a leaf into a folder page with its assets (FR-TREE-07) and keeps every link resolving', async () => {
    const dir = initRepo(docsRepo());
    const { h } = await open(dir);
    await applyAndRefresh(h, await h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Blue green' }));
    const st = status(dir);
    expect(st).toContain('R  docs/guides/deploy.assets/pipeline.png -> docs/guides/deploy/deploy.assets/pipeline.png');
    expect(st).toContain('RM docs/guides/deploy.md -> docs/guides/deploy/README.md');
    expect(st).toContain('?? docs/guides/deploy/blue-green.md');
    expect(h.links.brokenLinks().filter((b) => b.reason !== 'missing-anchor')).toEqual([]);
    expect(h.tree.nodes.get('docs/guides/deploy/')?.kind).toBe('folderPage');
  });

  it.skipIf(!caseInsensitiveVolume)('renames case-only on a case-insensitive volume: files, folders and index paths', async () => {
    const dir = initRepo(docsRepo());
    const { h } = await open(dir);
    const applier = h.applier();
    const file = await applyAndRefresh(h, await h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newFileName: 'Setup.md' }), applier);
    expect(status(dir)).toContain('R  docs/guides/setup.md -> docs/guides/Setup.md');
    expect(git(dir, ['ls-files', 'docs/guides'])).toContain('docs/guides/Setup.md');
    await applier.undo(file);
    await h.refresh();
    expect(status(dir)).toEqual([]);
    const folder = await applyAndRefresh(h, await h.plan({ kind: 'rename', target: 'docs/guides', newFileName: 'Guides' }), applier);
    const listed = git(dir, ['ls-files']).split('\n');
    expect(listed.filter((p) => p.toLowerCase().startsWith('docs/guides/')).every((p) => p.startsWith('docs/Guides/'))).toBe(true);
    expect(status(dir).filter((l) => l.startsWith('R'))).toEqual([
      'R  docs/guides/deploy.assets/pipeline.png -> docs/Guides/deploy.assets/pipeline.png',
      'R  docs/guides/deploy.md -> docs/Guides/deploy.md',
      'R  docs/guides/setup.md -> docs/Guides/setup.md',
      'R  docs/guides/testing.md -> docs/Guides/testing.md',
    ]);
    expect(readdirSync(path.join(dir, 'docs'))).toContain('Guides');
    await applier.undo(folder);
    expect(status(dir)).toEqual([]);
  });

  it('recovers from a crash in the middle of an apply (journal in app data)', async () => {
    const reference = await open(initRepo(docsRepo()));
    await applyAndRefresh(reference.h, await reference.h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Child' }));
    const expected = await snapshotFiles(reference.fs);
    const dir = initRepo(docsRepo());
    const { h, repo, fs, appData } = await open(dir);
    const edit = await h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Child' });
    const crashAt = `edit:${edit.ops.findIndex((o) => o.op === 'edit')}`;
    await expect(
      h
        .applier({
          beforeStep: (s) => {
            if (s === crashAt) throw Object.assign(new Error('power loss'), { crash: true });
          },
        })
        .apply(edit),
    ).rejects.toThrow('power loss');
    const h2 = await createHarness({ fs, git: repo, appData });
    const [recovered] = await h2.applier().recover();
    expect(recovered?.message).toMatch(/^Finished an interrupted change/);
    expect(await snapshotFiles(fs)).toEqual(expected);
    expect(status(dir)).toContain('RM docs/guides/deploy.md -> docs/guides/deploy/README.md');
  });
});

type CreateFixture = (
  dest: string,
  o: Record<string, unknown>,
) => Promise<{
  layout: { repo: string };
  edgeCases: { links: { page: string; broken: { href: string }[]; caseMismatch: { href: string; target: string }[] } };
}>;

describe.skipIf(!hasGit)('fixture repository (tools/fixture-repo)', () => {
  it('reports the catalogued broken links and keeps all links resolving through a folder move', { timeout: 120_000 }, async () => {
    gitEnv();
    const root = path.resolve(import.meta.dirname, '../../..');
    const mod = (await import(/* @vite-ignore */ pathToFileURL(path.join(root, 'tools/fixture-repo/create.mjs')).href)) as { createFixture: CreateFixture };
    const manifest = await mod.createFixture(tempDir('ge-fx-'), { state: 'clean', quiet: true });
    const dir = manifest.layout.repo;
    const { h } = await open(dir);
    const expected = manifest.edgeCases.links;
    const onPage = h.links.brokenLinks(expected.page);
    expect(
      onPage
        .filter((b) => b.reason !== 'case-mismatch')
        .map((b) => b.link.dest)
        .sort(),
    ).toEqual(expected.broken.map((b) => b.href).sort());
    expect(onPage.filter((b) => b.reason === 'case-mismatch').map((b) => [b.link.dest, (b.target as { caseMismatch?: string }).caseMismatch])).toEqual(
      expected.caseMismatch.map((c) => [c.href, c.target]),
    );
    const brokenBefore = h.links.brokenLinks().map((b) => `${b.from} ${b.link.dest}`);
    const edit = await h.plan({ kind: 'move', source: 'docs/guides', targetFolder: 'docs/runbooks' });
    expect(edit.summary.linksRewritten).toBeGreaterThan(5);
    await applyAndRefresh(h, edit);
    const brokenAfter = h.links.brokenLinks().map((b) => `${b.from} ${b.link.dest}`);
    expect(brokenAfter.length).toBe(brokenBefore.length);
    expect(status(dir).filter((l) => l.startsWith('R'))).toEqual([
      'R  docs/guides/local-development.md -> docs/runbooks/guides/local-development.md',
      'R  docs/guides/testing.md -> docs/runbooks/guides/testing.md',
      'RM docs/guides/deploy.md -> docs/runbooks/guides/deploy.md',
    ]);
  });
});
