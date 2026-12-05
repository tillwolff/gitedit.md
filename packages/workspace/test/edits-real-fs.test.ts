/**
 * The applier over the production Node file system (`@gitedit/platform-node`, imported from source: the workspace
 * package itself stays Node-free) and the real git CLI: long paths, case-only renames of a page together with its
 * asset folder on case-insensitive volumes, delete to the trash, and undo to the exact bytes and index.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { CliRepo } from '@gitedit/git';
import type { FileSystem } from '@gitedit/platform';
import { createNodeFileSystem } from '../../platform-node/src/index';
import { createMemoryAppData } from '../src/index';
import { applyAndRefresh, createHarness, snapshotFiles } from './edits-harness';
import { PNG } from './edits-fixture';
import { caseInsensitiveVolume, cleanupTempDirs, git, initRepo, openCliRepo, tempDir, writeFiles } from './edits-node';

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

async function open(dir: string, o: { trash?: (abs: string) => Promise<void> } = {}) {
  const repo = await openCliRepo(dir);
  repos.push(repo);
  const fs: FileSystem = await createNodeFileSystem({ root: dir, probe: true, ...(o.trash ? { trash: o.trash } : {}) });
  const h = await createHarness({ fs, git: repo, appData: createMemoryAppData() });
  return { h, fs, repo };
}

const status = (dir: string) =>
  git(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=all']).split('\n').filter(Boolean).sort();
const lsFiles = (dir: string) => git(dir, ['-c', 'core.quotePath=false', 'ls-files', '-s']);

const FILES: Record<string, string | Uint8Array> = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Home\n\n[Deploy](guides/deploy.md) ![p](guides/deploy.assets/p.png)\n',
  'docs/guides/deploy.md': '# Deploy\n\n![p](deploy.assets/p.png) [setup](setup.md)\n',
  'docs/guides/deploy.assets/p.png': PNG,
  'docs/guides/setup.md': '# Setup\n\n[deploy](deploy.md)\r\n',
  'docs/runbooks/README.md': '# Runbooks\n',
};

describe.skipIf(!hasGit)('applier on the production Node file system and git', { timeout: 120_000 }, () => {
  it.skipIf(!caseInsensitiveVolume)('renames a page and its asset folder case-only (index paths, links, undo)', async () => {
    const dir = initRepo(FILES);
    const { h, fs } = await open(dir);
    const before = await snapshotFiles(fs);
    const indexBefore = lsFiles(dir);
    const applier = h.applier();
    const edit = await h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'Deploy' });
    const applied = await applyAndRefresh(h, edit, applier);
    expect(readdirSync(path.join(dir, 'docs/guides')).sort()).toEqual(['Deploy.assets', 'Deploy.md', 'setup.md']);
    expect(status(dir)).toEqual(
      [
        'R  docs/guides/deploy.assets/p.png -> docs/guides/Deploy.assets/p.png',
        'RM docs/guides/deploy.md -> docs/guides/Deploy.md',
        ' M docs/README.md',
        ' M docs/guides/setup.md',
      ].sort(),
    );
    expect(await h.text('docs/README.md')).toBe('# Home\n\n[Deploy](guides/Deploy.md) ![p](guides/Deploy.assets/p.png)\n');
    expect(await h.text('docs/guides/Deploy.md')).toBe('# Deploy\n\n![p](Deploy.assets/p.png) [setup](setup.md)\n');
    expect(await h.text('docs/guides/setup.md')).toBe('# Setup\n\n[deploy](Deploy.md)\r\n');
    await applier.undo(applied);
    expect(await snapshotFiles(fs)).toEqual(before);
    expect(readdirSync(path.join(dir, 'docs/guides')).sort()).toEqual(['deploy.assets', 'deploy.md', 'setup.md']);
    expect(lsFiles(dir)).toBe(indexBefore);
    expect(status(dir)).toEqual([]);
  });

  it('moves a folder across a path longer than 260 characters and back (NFR-10)', async () => {
    // Several folders of 60 characters (each far below the 255-byte limit of a name): the repository-relative path
    // alone passes 260 characters, whatever the length of the temp folder (`/tmp` on Linux, `/var/folders/...` on macOS).
    const levels = 5;
    const deep = `docs/${Array.from({ length: levels }, (_, i) => `level-${i}-${'long-folder-name-'.repeat(3)}x`).join('/')}`;
    const up = '../'.repeat(levels);
    const dir = initRepo(FILES);
    git(dir, ['config', 'core.longpaths', 'true']);
    writeFiles(dir, { [`${deep}/page.md`]: `# Deep\n\n[home](${up}README.md) [deploy](${up}guides/deploy.md)\n` });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'deep']);
    expect(status(dir)).toEqual([]);
    const { h, fs } = await open(dir);
    const before = await snapshotFiles(fs);
    const applier = h.applier();
    const edit = await h.plan({ kind: 'move', source: 'docs/guides', targetFolder: deep });
    expect(edit.warnings.map((w) => w.code)).toContain('path-too-long');
    expect(path.join(dir, deep, 'guides/deploy.assets/p.png').length).toBeGreaterThan(260);
    const applied = await applyAndRefresh(h, edit, applier);
    expect(h.links.brokenLinks()).toEqual([]);
    expect(status(dir).filter((l) => l.startsWith('R')).length).toBe(3);
    await applier.undo(applied);
    expect(await snapshotFiles(fs)).toEqual(before);
    expect(status(dir)).toEqual([]);
  });

  it('deletes a page with its assets to the trash and undo brings every byte back', async () => {
    const dir = initRepo(FILES);
    const bin = tempDir('ge-trash-');
    let n = 0;
    const trash = async (abs: string) => {
      const dest = path.join(bin, String(n++));
      mkdirSync(dest);
      renameSync(abs, path.join(dest, path.basename(abs)));
    };
    const { h, fs } = await open(dir, { trash });
    expect(fs.caps.trash).toBe(true);
    const before = await snapshotFiles(fs);
    const applier = h.applier();
    const edit = await h.plan({ kind: 'delete', targets: ['docs/guides/deploy.md'] });
    expect(edit.warnings.find((w) => w.code === 'broken-links')?.paths).toEqual(['docs/README.md', 'docs/guides/setup.md']);
    const applied = await applyAndRefresh(h, edit, applier);
    expect(n).toBe(2);
    expect(status(dir)).toEqual([' D docs/guides/deploy.assets/p.png', ' D docs/guides/deploy.md']);
    await applier.undo(applied);
    expect(await snapshotFiles(fs)).toEqual(before);
    expect(status(dir)).toEqual([]);
  });
});
