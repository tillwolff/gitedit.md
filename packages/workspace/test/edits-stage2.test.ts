/**
 * Stage-2 fixes of the applier, planners and test doubles (each test failed before its fix):
 * transient Windows rename failures, folder-rename merges in the memory file system, byte-exact restore (FR-GIT-09),
 * bounded undo bytes for large folder deletes (NFR-05), staged-new page moves and pages that are not UTF-8.
 */
import { describe, expect, it } from 'vitest';
import { GitEditError, type FileSystem, type RelPath } from '@gitedit/platform';
import {
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  openWorkspace,
  type GitPort,
  type MemoryFileSystem,
} from '../src/index';
import { applyAndRefresh, createHarness, snapshotFiles } from './edits-harness';
import { PNG, docsRepo } from './edits-fixture';

const enc = new TextEncoder();
const bytesOf = (s: string) => enc.encode(s);

async function setup(files: Record<string, string | Uint8Array> = docsRepo(), fsOverride?: (fs: MemoryFileSystem) => FileSystem) {
  const mem = createMemoryFileSystem(files);
  const repo = createMemoryGitRepo(mem);
  await repo.commitAll('initial');
  const fs = fsOverride ? fsOverride(mem) : mem;
  const h = await createHarness({ fs, git: repo, appData: createMemoryAppData() });
  return { h, mem, repo };
}

async function indexPaths(git: GitPort): Promise<RelPath[]> {
  const out: RelPath[] = [];
  for await (const e of git.indexEntries()) out.push(e.path);
  return out.sort();
}

describe('memory file system: folder renames behave like the Node file system', () => {
  it('refuses to merge a folder into an existing folder and moves empty sub-folders along', async () => {
    const fs = createMemoryFileSystem({ 'a/x.md': 'x', 'b/y.md': 'y' });
    await expect(fs.rename('a', 'b')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(fs.list()).toEqual(['a/x.md', 'b/y.md']);
    await fs.mkdir('empty');
    await expect(fs.rename('a', 'empty')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await fs.rename('a', 'empty', { overwrite: true });
    expect(fs.list()).toEqual(['b/y.md', 'empty/x.md']);
    await expect(fs.rename('b', 'empty/x.md')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(fs.rename('b', 'b/inner')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await fs.mkdir('b/sub/deeper', { recursive: true });
    await fs.rename('b', 'c');
    expect((await fs.stat('c/sub/deeper'))?.kind).toBe('dir');
    expect(await fs.stat('b/sub')).toBeNull();
  });
});

describe('applier: transient rename failures (Windows sharing violations)', () => {
  /** Fails the first `n` renames with the error the Node file system throws after its own short retries. */
  const flaky = (n: number) => {
    const calls = { renames: 0 };
    const wrap = (fs: MemoryFileSystem): FileSystem =>
      new Proxy(fs, {
        get(target, prop, recv) {
          if (prop === 'rename') {
            return async (from: RelPath, to: RelPath, o?: { overwrite?: boolean }) => {
              calls.renames++;
              if (calls.renames <= n) {
                throw new GitEditError('IO_ERROR', `Could not move "${from}": another program is using it. Try again.`, {
                  retryable: true,
                  details: { path: from, action: 'move', errno: 'EBUSY' },
                });
              }
              return target.rename(from, to, o);
            };
          }
          return Reflect.get(target, prop, recv) as unknown;
        },
      });
    return { calls, wrap };
  };

  it('retries with backoff and then succeeds', async () => {
    const f = flaky(2);
    const { h } = await setup(docsRepo(), f.wrap);
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    const applied = await applyAndRefresh(h, edit, h.applier({ retryDelaysMs: [1, 1, 1] }));
    expect(applied.moves).toEqual([{ from: 'docs/guides/setup.md', to: 'docs/runbooks/setup.md' }]);
    expect(f.calls.renames).toBe(3);
    expect(await h.files()).toContain('docs/runbooks/setup.md');
  });

  it('gives up after the last retry, rolls back and reports a retryable error', async () => {
    const f = flaky(100);
    const { h } = await setup(docsRepo(), f.wrap);
    const before = await snapshotFiles(h.fs);
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    await expect(h.applier({ retryDelaysMs: [1, 1] }).apply(edit)).rejects.toMatchObject({ code: 'IO_ERROR', retryable: true });
    expect(f.calls.renames).toBe(3);
    expect(await snapshotFiles(h.fs)).toEqual(before);
  });
});

describe('restore from a revision is byte-exact (FR-GIT-09)', () => {
  it('restores line endings, BOM and binary content exactly, and undo brings the current bytes back', async () => {
    const files = { ...docsRepo(), 'docs/crlf.md': '# CRLF\r\n\r\nText\r\n', 'docs/bom.md': '﻿# BOM\n' };
    const { h, mem } = await setup(files);
    // Same text, other bytes: the old planner reported "already matches".
    mem.writeText('docs/crlf.md', '# CRLF\n\nText\n');
    mem.writeText('docs/bom.md', '# BOM\n\nmore\n');
    await mem.writeFile('docs/guides/deploy.assets/pipeline.png', new Uint8Array([1, 2, 3]));
    await h.refresh();
    for (const path of ['docs/crlf.md', 'docs/bom.md', 'docs/guides/deploy.assets/pipeline.png']) {
      const current = await mem.readFile(path);
      const edit = await h.plan({ kind: 'restoreRevision', path, rev: 'HEAD' });
      expect(edit.ops.map((o) => o.op)).toEqual(['write']);
      expect(edit.files).toEqual([{ path, change: 'edit', isAsset: path.endsWith('.png') }]);
      const applier = h.applier();
      const applied = await applyAndRefresh(h, edit, applier);
      const want = typeof files[path as keyof typeof files] === 'string' ? bytesOf(files[path as keyof typeof files] as string) : PNG;
      expect(await mem.readFile(path)).toEqual(want);
      await applier.undo(applied);
      expect(await mem.readFile(path)).toEqual(current);
    }
  });

  it('keeps the minimal text edit when the codec reproduces the revision bytes', async () => {
    const { h, mem } = await setup();
    mem.writeText('docs/guides/setup.md', '# Local setup\n\nRewritten.\n');
    await h.refresh();
    const edit = await h.plan({ kind: 'restoreRevision', path: 'docs/guides/setup.md', rev: 'HEAD' });
    expect(edit.ops.map((o) => o.op)).toEqual(['edit']);
  });

  it('restores a version from before a rename: read at its path then, written where the page is now', async () => {
    // Regression: the revision was read at the current path, which did not exist then ("does not exist at <sha>").
    const { h, mem } = await setup();
    const then = mem.readText('docs/guides/setup.md');
    await mem.rename('docs/guides/setup.md', 'docs/guides/local-setup.md');
    mem.writeText('docs/guides/local-setup.md', '# Local setup\n\nRewritten after the move.\n');
    await h.refresh();
    const edit = await h.plan({ kind: 'restoreRevision', path: 'docs/guides/local-setup.md', rev: 'HEAD', fromPath: 'docs/guides/setup.md' });
    expect(edit.files).toEqual([{ path: 'docs/guides/local-setup.md', change: 'edit', isAsset: false }]);
    await applyAndRefresh(h, edit, h.applier());
    expect(mem.readText('docs/guides/local-setup.md')).toBe(then);
    expect(mem.list()).not.toContain('docs/guides/setup.md');
    await expect(h.plan({ kind: 'restoreRevision', path: 'docs/guides/local-setup.md', rev: 'HEAD' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a write whose file changed since planning (STALE_PLAN)', async () => {
    const { h, mem } = await setup({ ...docsRepo(), 'docs/crlf.md': '# CRLF\r\n' });
    mem.writeText('docs/crlf.md', '# CRLF\n');
    await h.refresh();
    const edit = await h.plan({ kind: 'restoreRevision', path: 'docs/crlf.md', rev: 'HEAD' });
    mem.writeText('docs/crlf.md', '# changed meanwhile\n');
    await expect(h.applier().apply(edit)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(mem.readText('docs/crlf.md')).toBe('# changed meanwhile\n');
  });
});

describe('deleting a large folder keeps a bounded amount of bytes for undo (NFR-05)', () => {
  const bigRepo = () => {
    const files: Record<string, string | Uint8Array> = { ...docsRepo(), 'docs/media/notes.md': '# Media notes\n' };
    for (let i = 0; i < 8; i++) files[`docs/media/clip-${i}.bin`] = new Uint8Array(1000).fill(i);
    return files;
  };

  it('with the OS trash: keeps bytes up to the limit, warns, and undo restores what was kept', async () => {
    const files = bigRepo();
    const mem = createMemoryFileSystem(files, { trash: true });
    const repo = createMemoryGitRepo(mem);
    await repo.commitAll('initial');
    const appData = createMemoryAppData();
    const h = await createHarness({ fs: mem, git: repo, appData });
    const edit = await h.plan({ kind: 'delete', targets: ['docs/media'] });
    const applier = h.applier({ undoBytesLimit: 3000 });
    const applied = await applyAndRefresh(h, edit, applier);
    expect(mem.list().some((p) => p.startsWith('docs/media/'))).toBe(false);
    expect(applied.warnings?.join('\n')).toMatch(/too large to keep for undo.*trash/i);
    const restores = applied.inverse.ops.filter((o) => o.op === 'create');
    expect(restores.length).toBe(3);
    expect(restores.reduce((n, o) => n + (o.op === 'create' ? o.bytes.length : 0), 0)).toBeLessThanOrEqual(3000);
    await applier.undo(applied);
    // the smallest files are kept first (the page before the big binaries)
    expect(mem.list().filter((p) => p.startsWith('docs/media/'))).toEqual(['docs/media/clip-0.bin', 'docs/media/clip-1.bin', 'docs/media/notes.md']);
  });

  it('without a trash nothing is deleted that undo could not bring back: every byte is kept', async () => {
    const { h, mem } = await setup(bigRepo());
    const edit = await h.plan({ kind: 'delete', targets: ['docs/media'] });
    const applier = h.applier({ undoBytesLimit: 3000 });
    const applied = await applyAndRefresh(h, edit, applier);
    expect(applied.warnings ?? []).toEqual([]);
    await applier.undo(applied);
    expect(mem.list().filter((p) => p.startsWith('docs/media/'))).toHaveLength(9);
  });
});

describe('moving a staged-new page updates the index', () => {
  it('moves the index entry of a page that was added but never committed', async () => {
    const fs = createMemoryFileSystem(docsRepo());
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    fs.writeText('docs/new-page.md', '# New page\n');
    await git.add(['docs/new-page.md']);
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher: createMemoryWatcher(fs), appData: createMemoryAppData() }, { overrides: {} });
    await ws.idle();
    const plan = await ws.plan({ kind: 'move', source: 'docs/new-page.md', targetFolder: 'docs/runbooks' });
    await ws.apply(plan);
    const paths = await indexPaths(git);
    expect(paths).toContain('docs/runbooks/new-page.md');
    expect(paths).not.toContain('docs/new-page.md');
    ws.dispose();
  });
});

describe('pages that are not UTF-8', () => {
  it('warn when a move cannot check or rewrite their links', async () => {
    const latin1 = new Uint8Array([...bytesOf('# Caf'), 0xe9, ...bytesOf('\n\nSee [deploy](guides/deploy.md).\n')]);
    const { h } = await setup({ ...docsRepo(), 'docs/latin.md': latin1 });
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' });
    expect(edit.warnings).toContainEqual(expect.objectContaining({ code: 'unreadable-pages', paths: ['docs/latin.md'] }));
    // a moved page that is not UTF-8: its own relative links cannot be rewritten
    const own = await h.plan({ kind: 'move', source: 'docs/latin.md', targetFolder: 'docs/runbooks' });
    expect(own.warnings).toContainEqual(expect.objectContaining({ code: 'unreadable-pages', paths: ['docs/latin.md'] }));
  });
});
