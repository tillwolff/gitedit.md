import { describe, expect, it } from 'vitest';
import type { GitPort } from '../src/index';
import { ECHO_DELETED, createMemoryAppData, createMemoryFileSystem, createMemoryGitRepo, gitBlobOidSync, invertEdit, type MemoryGitRepo } from '../src/index';
import { gitBlobOid } from '@gitedit/text';
import { applyAndRefresh, createHarness, snapshotFiles, type Harness } from './edits-harness';
import { docsRepo } from './edits-fixture';

async function setup(o: { caseSensitive?: boolean; git?: (g: MemoryGitRepo) => GitPort } = {}) {
  const fs = createMemoryFileSystem(docsRepo(), o.caseSensitive === undefined ? {} : { caseSensitive: o.caseSensitive });
  const repo = createMemoryGitRepo(fs);
  await repo.commitAll('initial');
  const appData = createMemoryAppData();
  const h = await createHarness({ fs, git: o.git ? o.git(repo) : repo, appData });
  return { h, fs, repo, appData };
}

async function index(git: GitPort): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const e of git.indexEntries()) out[e.path] = e.oid;
  return out;
}

describe('applier on an in-memory file system and git (IMPLEMENTATION 3.8)', () => {
  it('applies leaf → folder page with assets, keeps blob ids in the index, and undo restores bytes and index', async () => {
    const { h, repo } = await setup();
    const before = await snapshotFiles(h.fs);
    const indexBefore = await index(repo);
    const applier = h.applier();
    const edit = await h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Blue green' });
    const applied = await applyAndRefresh(h, edit, applier);
    expect(applied.message).toBe('Added "Blue green" · 9 links in 6 files');
    const files = await h.files();
    expect(files).toContain('docs/guides/deploy/README.md');
    expect(files).toContain('docs/guides/deploy/deploy.assets/pipeline.png');
    expect(files).toContain('docs/guides/deploy/blue-green.md');
    expect(files).not.toContain('docs/guides/deploy.md');
    // every link still resolves (acceptance: "all links still resolve")
    expect(h.links.brokenLinks().filter((b) => b.reason !== 'missing-anchor')).toEqual([]);
    // git mv semantics: the moved entries keep their blob ids
    const idx = await index(repo);
    expect(idx['docs/guides/deploy/README.md']).toBe(indexBefore['docs/guides/deploy.md']);
    expect(idx['docs/guides/deploy/deploy.assets/pipeline.png']).toBe(indexBefore['docs/guides/deploy.assets/pipeline.png']);
    expect(idx['docs/guides/deploy.md']).toBeUndefined();
    // open documents get the same edits as text edits, keyed by their new path
    expect(applied.openDocumentEdits.find((d) => d.path === 'docs/guides/deploy/README.md')).toMatchObject({ movedFrom: 'docs/guides/deploy.md' });
    expect(applied.moves).toEqual([
      { from: 'docs/guides/deploy.md', to: 'docs/guides/deploy/README.md' },
      { from: 'docs/guides/deploy.assets', to: 'docs/guides/deploy/deploy.assets' },
    ]);
    // the CRLF file kept its line endings and its missing final newline
    expect(await h.text('docs/guides/testing.md')).toBe(
      '# Testing\r\n\r\nSee <img src="deploy/deploy.assets/pipeline.png" alt="p"> and [Deploy](<deploy/README.md>).\r\nNo final newline',
    );
    // own echoes are registered for the watcher
    const readmeBytes = await h.fs.readFile('docs/guides/setup.md');
    expect(h.echoes.consume('docs/guides/setup.md', await gitBlobOid(readmeBytes))).toBe(true);
    expect(h.echoes.consume('docs/guides/deploy.md', ECHO_DELETED)).toBe(true);

    const undone = await applier.undo(applied);
    await h.refresh();
    expect(undone.message).toBe('Undone: Added "Blue green" · 9 links in 6 files');
    expect(await snapshotFiles(h.fs)).toEqual(before);
    expect(await index(repo)).toEqual(indexBefore);
    // and redo is the inverse of the inverse
    const redone = await applier.undo(undone);
    await h.refresh();
    expect((await h.files()).includes('docs/guides/deploy/blue-green.md')).toBe(true);
    expect(redone.message).toBe('Added "Blue green" · 9 links in 6 files');
  });

  it('moves, renames, duplicates, deletes and reorders, each undoable to the exact bytes', async () => {
    const { h, repo } = await setup();
    const applier = h.applier();
    const requests = [
      { kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' },
      { kind: 'rename', target: 'docs/runbooks/README.md', newFileName: 'operations' },
      { kind: 'rename', target: 'docs/guides/deploy.md', newTitle: 'Ship it' },
      { kind: 'duplicate', page: 'docs/guides/deploy.md' },
      { kind: 'delete', targets: ['docs/guides/deploy.md', 'docs/runbooks'] },
      { kind: 'reorder', folder: 'docs/guides', orderedNames: ['testing', 'setup', 'deploy'] },
      { kind: 'createFolderReadme', folder: 'docs/guides' },
      { kind: 'insertAsset', page: 'docs/guides/setup.md', fileName: 'shot.png', bytes: new Uint8Array([1, 2, 3]) },
    ] as const;
    for (const req of requests) {
      const before = await snapshotFiles(h.fs);
      const indexBefore = await index(repo);
      const edit = await h.plan(req);
      const applied = await applyAndRefresh(h, edit, applier);
      expect({ req: req.kind, files: await snapshotFiles(h.fs) }).not.toEqual({ req: req.kind, files: before });
      await applier.undo(applied);
      await h.refresh();
      expect({ undo: req.kind, files: await snapshotFiles(h.fs), index: await index(repo) }).toEqual({ undo: req.kind, files: before, index: indexBefore });
    }
  });

  it('renames case-only on a case-insensitive volume through a temporary name (file and folder)', async () => {
    const { h, repo } = await setup({ caseSensitive: false });
    const applier = h.applier();
    const file = await h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newFileName: 'Setup.md' });
    await applyAndRefresh(h, file, applier);
    expect(await h.files()).toContain('docs/guides/Setup.md');
    expect(await h.text('docs/guides/deploy.md')).toContain('[setup](./Setup.md)');
    expect(Object.keys(await index(repo))).toContain('docs/guides/Setup.md');
    const folder = await h.plan({ kind: 'rename', target: 'docs/guides', newFileName: 'Guides' });
    expect(folder.ops[0]).toMatchObject({ op: 'move', from: 'docs/guides', to: 'docs/Guides', caseOnly: true });
    await applyAndRefresh(h, folder, applier);
    const files = await h.files();
    expect(files.filter((f) => f.toLowerCase().startsWith('docs/guides/')).every((f) => f.startsWith('docs/Guides/'))).toBe(true);
    // the index paths are rewritten explicitly
    expect(
      Object.keys(await index(repo))
        .filter((p) => p.toLowerCase().startsWith('docs/guides/'))
        .every((p) => p.startsWith('docs/Guides/')),
    ).toBe(true);
    expect(await h.text('docs/README.md')).toContain('[Deploy](Guides/deploy.md)');
  });

  it('rejects stale plans, collisions and locked indexes in preflight without changing anything', async () => {
    const { h } = await setup();
    const applier = h.applier();
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' });
    await h.fs.writeFile('docs/glossary.md', new TextEncoder().encode('# Glossary\n\nchanged\n'));
    const before = await snapshotFiles(h.fs);
    expect((await applier.preflight(edit)).problems.map((p) => p.code)).toEqual(['stale']);
    await expect(applier.apply(edit)).rejects.toMatchObject({ code: 'STALE_PLAN', retryable: true });
    expect(await snapshotFiles(h.fs)).toEqual(before);

    await h.refresh();
    const edit2 = await h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    await h.fs.writeFile('docs/runbooks/setup.md', new TextEncoder().encode('# someone else\n'));
    await expect(applier.apply(edit2)).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    const locked = await setup({ git: (g) => ({ ...g, snapshot: async () => ({ ...(await g.snapshot()), locks: ['index'] as const }) }) as GitPort });
    const e3 = await locked.h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    await expect(locked.h.applier().apply(e3)).rejects.toMatchObject({ code: 'LOCKED', retryable: true });
    const merging = await setup({
      git: (g) =>
        ({
          ...g,
          snapshot: async () => ({ ...(await g.snapshot()), operation: { kind: 'merge', oursLabel: 'a', theirsLabel: 'b', startedByGitEdit: false } }),
        }) as GitPort,
    });
    const e4 = await merging.h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    await expect(merging.h.applier().apply(e4)).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
  });

  it('rolls back completed steps when a step fails', async () => {
    const { h, repo } = await setup();
    const before = await snapshotFiles(h.fs);
    const indexBefore = await index(repo);
    const edit = await h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Child' });
    const failAt = `edit:${edit.ops.findIndex((o) => o.op === 'edit' && o.path === 'docs/guides/testing.md')}`;
    const applier = h.applier({
      beforeStep: (s) => {
        if (s === failAt) throw new Error('disk full');
      },
    });
    await expect(applier.apply(edit)).rejects.toThrow('disk full');
    expect(await snapshotFiles(h.fs)).toEqual(before);
    expect(await index(repo)).toEqual(indexBefore);
    expect(await h.appData.keys('repo/test-repo/edit-journal')).toEqual([]);
  });

  it('recovers an interrupted apply from the journal (crash after any step)', async () => {
    const reference = await setup();
    const req = { kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Child' } as const;
    await applyAndRefresh(reference.h, await reference.h.plan(req));
    const expected = await snapshotFiles(reference.h.fs);
    const expectedIndex = await index(reference.repo);
    const stepsOf = async () => {
      const s: string[] = [];
      const t = await setup();
      await t.h.applier({ beforeStep: (x) => void s.push(x) }).apply(await t.h.plan(req));
      return s;
    };
    for (const crashAt of await stepsOf()) {
      const { h, repo, appData, fs } = await setup();
      const edit = await h.plan(req);
      const crashing = h.applier({
        beforeStep: (s) => {
          if (s === crashAt) throw Object.assign(new Error('power loss'), { crash: true });
        },
      });
      await expect(crashing.apply(edit)).rejects.toThrow('power loss');
      expect(await appData.keys('repo/test-repo/edit-journal')).not.toEqual([]);
      // next session: a fresh applier over the same app data
      const h2 = await createHarness({ fs, git: repo, appData });
      const recovered = await h2.applier().recover();
      expect({ crashAt, count: recovered.length }).toEqual({ crashAt, count: 1 });
      expect(recovered[0]!.message).toMatch(/^Finished an interrupted change: Added "Child"/);
      expect({ crashAt, files: await snapshotFiles(fs), index: await index(repo) }).toEqual({ crashAt, files: expected, index: expectedIndex });
      expect(await appData.keys('repo/test-repo/edit-journal')).toEqual([]);
      expect(await h2.applier().recover()).toEqual([]);
    }
  });

  it('swaps two names in one edit (move cycle through temporary names)', async () => {
    const { h } = await setup();
    const a = new TextEncoder().encode('# A\n');
    const b = new TextEncoder().encode('# B\n');
    await h.fs.writeFile('docs/a.md', a);
    await h.fs.writeFile('docs/b.md', b);
    await h.refresh();
    const base = await h.plan({ kind: 'createPage', folder: 'docs', title: 'x' });
    const swap = {
      ...base,
      ops: [
        { op: 'move', from: 'docs/a.md', to: 'docs/b.md', caseOnly: false, tracked: false },
        { op: 'move', from: 'docs/b.md', to: 'docs/a.md', caseOnly: false, tracked: false },
      ] as const,
      index: 'none' as const,
    };
    const applier = h.applier();
    const applied = await applier.apply(swap);
    expect(await h.text('docs/a.md')).toBe('# B\n');
    expect(await h.text('docs/b.md')).toBe('# A\n');
    expect((await h.files()).some((f) => f.includes('.gitedit-'))).toBe(false);
    await applier.undo(applied);
    expect(await h.text('docs/a.md')).toBe('# A\n');
  });

  it('computes inverse edits synchronously with matching hashes', async () => {
    const { h } = await setup();
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    const pre = new Map<string, Uint8Array>();
    for (const op of edit.ops) {
      if (op.op !== 'edit') continue;
      const origin = op.path === 'docs/runbooks/setup.md' ? 'docs/guides/setup.md' : op.path;
      pre.set(op.path, await h.fs.readFile(origin));
    }
    const inv = invertEdit(edit, pre);
    expect(inv.ops[0]).toEqual({ op: 'move', from: 'docs/runbooks/setup.md', to: 'docs/guides/setup.md', caseOnly: false, tracked: true });
    expect(inv.ops.filter((o) => o.op === 'edit').map((o) => o.path)).toContain('docs/guides/setup.md');
    expect(gitBlobOidSync(new TextEncoder().encode('hello\n'))).toBe(await gitBlobOid(new TextEncoder().encode('hello\n')));
  });
});

export type { Harness };
