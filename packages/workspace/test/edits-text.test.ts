/**
 * `textEdits` (FR-CHECK-08, FR-CHECK-09): text edits in several existing files as one planned, undoable change, the
 * way the checks apply fixes to pages that are not open in an editor. Byte-minimal through each file's encoding
 * (FR-EDIT-02), journaled, undoable (NFR-05), with open-document edits for editors.
 */
import { describe, expect, it } from 'vitest';
import { gitBlobOid, type TextEdit } from '@gitedit/text';
import {
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  openWorkspace,
  type FileOp,
  type TextEditsFile,
  type WorkspaceChange,
} from '../src/index';
import { applyAndRefresh, createHarness, snapshotFiles, type Harness } from './edits-harness';
import { docsRepo } from './edits-fixture';

const enc = new TextEncoder();

async function setup(extra: Record<string, string | Uint8Array> = {}): Promise<{ h: Harness; appData: ReturnType<typeof createMemoryAppData> }> {
  const fs = createMemoryFileSystem({ ...docsRepo(), ...extra });
  const git = createMemoryGitRepo(fs);
  await git.commitAll('initial');
  const appData = createMemoryAppData();
  return { h: await createHarness({ fs, git, appData }), appData };
}

const at = (text: string, needle: string, insert: string): TextEdit => {
  const from = text.indexOf(needle);
  if (from < 0) throw new Error(`"${needle}" not found`);
  return { from, to: from + needle.length, insert };
};
const oidOf = async (h: Harness, path: string) => gitBlobOid(await h.fs.readFile(path));
const bytesText = (b: Uint8Array) => new TextDecoder().decode(b);
/** The error code a promise rejects with (`'ok'` when it resolves). */
const codeOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (err: unknown) => String((err as { code?: string }).code),
  );
const editOps = (ops: readonly FileOp[]) => ops.filter((o): o is Extract<FileOp, { op: 'edit' }> => o.op === 'edit');

const SETUP = docsRepo()['docs/guides/setup.md'] as string;
const GLOSSARY = docsRepo()['docs/glossary.md'] as string;
/** CRLF and no final newline: canonical offsets are LF offsets; the file keeps its line endings. */
const TESTING_CANONICAL = '# Testing\n\nSee <img src="deploy.assets/pipeline.png" alt="p"> and [Deploy](<deploy.md>).\nNo final newline';

describe('textEdits: plan', () => {
  it('plans one edit op per file against its current blob, without confirmation', async () => {
    const { h } = await setup();
    const files: TextEditsFile[] = [
      { path: 'docs/guides/setup.md', edits: [at(SETUP, 'Local setup', 'Local Setup')], expectOid: await oidOf(h, 'docs/guides/setup.md') },
      { path: 'docs/glossary.md', edits: [at(GLOSSARY, 'See', 'Read'), at(GLOSSARY, 'hotfixes', 'hot fixes')] },
    ];
    const e = await h.plan({ kind: 'textEdits', label: 'Fix 3 problems in 2 pages', done: 'Fixed 3 problems in 2 pages', files });
    expect(e).toMatchObject({
      label: 'Fix 3 problems in 2 pages',
      message: 'Fixed 3 problems in 2 pages',
      cause: 'textEdits',
      needsConfirmation: false,
      resultPath: null,
      summary: { files: 2, linksRewritten: 0, assetsMoved: 0 },
      warnings: [],
    });
    expect(e.files).toEqual([
      { path: 'docs/guides/setup.md', change: 'edit', isAsset: false },
      { path: 'docs/glossary.md', change: 'edit', isAsset: false },
    ]);
    const ops = editOps(e.ops);
    expect(ops.map((o) => [o.path, o.expect])).toEqual([
      ['docs/guides/setup.md', await oidOf(h, 'docs/guides/setup.md')],
      ['docs/glossary.md', await oidOf(h, 'docs/glossary.md')],
    ]);
    // Sorted by offset, whatever order they came in.
    const [first, second] = files[1]!.edits;
    const reversed = await h.plan({ kind: 'textEdits', label: 'x', files: [{ path: 'docs/glossary.md', edits: [second!, first!] }] });
    expect(editOps(reversed.ops)[0]!.edits).toEqual(files[1]!.edits);
    // One file: it is the result path; `done` defaults to the label.
    const one = await h.plan({ kind: 'textEdits', label: '  Fix 1 problem  ', files: [files[0]!] });
    expect(one).toMatchObject({ label: 'Fix 1 problem', message: 'Fix 1 problem', resultPath: 'docs/guides/setup.md' });
  });

  it('works on any text file of the repository, also outside the docs root', async () => {
    const { h } = await setup();
    const e = await h.plan({ kind: 'textEdits', label: 'Fix', files: [{ path: 'src/index.ts', edits: [{ from: 0, to: 0, insert: '// x\n' }] }] });
    expect(editOps(e.ops).map((o) => o.path)).toEqual(['src/index.ts']);
  });

  it('refuses a file that changed since the edits were computed (CONFLICT)', async () => {
    const { h } = await setup();
    const expectOid = await oidOf(h, 'docs/guides/setup.md');
    await h.fs.writeFile('docs/guides/setup.md', enc.encode('# Local setup\n\nChanged by someone else.\n'));
    await expect(
      h.plan({ kind: 'textEdits', label: 'Fix', files: [{ path: 'docs/guides/setup.md', edits: [at(SETUP, 'Local setup', 'Local Setup')], expectOid }] }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { path: 'docs/guides/setup.md', expected: expectOid } });
  });

  it('refuses missing files, files that are not text, and paths that are not repository files', async () => {
    const { h } = await setup();
    const one = (path: string, edits: readonly TextEdit[] = [{ from: 0, to: 0, insert: 'x' }]) =>
      h.plan({ kind: 'textEdits', label: 'Fix', files: [{ path, edits }] });
    await expect(one('docs/nope.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(one('docs/guides/deploy.assets/pipeline.png')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const bad = ['', '/etc/passwd', 'C:/x.md', '../outside.md', 'docs/../x.md', './docs/glossary.md', '.git/config', 'sub/.git/HEAD'];
    expect(await Promise.all(bad.map((p) => codeOf(one(p))))).toEqual(bad.map(() => 'INVALID_ARGUMENT'));
  });

  it('refuses invalid batches: nothing to do, duplicates, overlaps, ranges, CR or BOM, split surrogate pairs, no-ops', async () => {
    const extra = { 'docs/emoji.md': '# Emoji 😀 here\n' };
    const { h } = await setup(extra);
    const plan = (files: readonly TextEditsFile[], label = 'Fix') => h.plan({ kind: 'textEdits', label, files });
    const cases: [string, Promise<unknown>][] = [
      ['no files', plan([])],
      ['no label', plan([{ path: 'docs/glossary.md', edits: [{ from: 0, to: 1, insert: '' }] }], ' ')],
      [
        'listed twice',
        plan([
          { path: 'docs/glossary.md', edits: [{ from: 0, to: 1, insert: '' }] },
          { path: 'docs/glossary.md', edits: [{ from: 3, to: 4, insert: '' }] },
        ]),
      ],
      [
        'listed twice (case)',
        plan([
          { path: 'docs/glossary.md', edits: [{ from: 0, to: 1, insert: '' }] },
          { path: 'docs/Glossary.md', edits: [{ from: 3, to: 4, insert: '' }] },
        ]),
      ],
      [
        'overlap',
        plan([
          {
            path: 'docs/glossary.md',
            edits: [
              { from: 0, to: 5, insert: 'a' },
              { from: 3, to: 7, insert: 'b' },
            ],
          },
        ]),
      ],
      ['past the end', plan([{ path: 'docs/glossary.md', edits: [{ from: 0, to: GLOSSARY.length + 1, insert: '' }] }])],
      ['negative', plan([{ path: 'docs/glossary.md', edits: [{ from: -1, to: 0, insert: '' }] }])],
      ['reversed', plan([{ path: 'docs/glossary.md', edits: [{ from: 4, to: 2, insert: '' }] }])],
      ['fraction', plan([{ path: 'docs/glossary.md', edits: [{ from: 0.5, to: 2, insert: '' }] }])],
      ['CR', plan([{ path: 'docs/glossary.md', edits: [{ from: 0, to: 0, insert: 'a\r\n' }] }])],
      ['BOM', plan([{ path: 'docs/glossary.md', edits: [{ from: 0, to: 0, insert: '\uFEFF' }] }])],
      ['surrogate', plan([{ path: 'docs/emoji.md', edits: [{ from: 9, to: 10, insert: 'x' }] }])],
      ['no-op', plan([{ path: 'docs/glossary.md', edits: [{ from: 0, to: 1, insert: '#' }] }])],
      ['not a list', plan([{ path: 'docs/glossary.md', edits: null as unknown as TextEdit[] }])],
    ];
    const codes = await Promise.all(cases.map(async ([name, p]) => [name, await codeOf(p)]));
    expect(codes).toEqual(cases.map(([name]) => [name, 'INVALID_ARGUMENT']));
    // A whole emoji is fine.
    const ok = await plan([{ path: 'docs/emoji.md', edits: [{ from: 8, to: 10, insert: ':)' }] }]);
    expect(editOps(ok.ops)).toHaveLength(1);
  });
});

describe('textEdits: apply and undo', () => {
  it('applies byte-minimal through each file’s encoding (CRLF, no final newline), and undo restores every byte', async () => {
    const { h } = await setup();
    const before = await snapshotFiles(h.fs);
    const e = await h.plan({
      kind: 'textEdits',
      label: 'Fix 2 problems in 2 pages',
      files: [
        {
          path: 'docs/guides/testing.md',
          edits: [at(TESTING_CANONICAL, 'No final newline', 'No final line break')],
          expectOid: await oidOf(h, 'docs/guides/testing.md'),
        },
        { path: 'docs/guides/setup.md', edits: [at(SETUP, 'Back to', 'Go back to')] },
      ],
    });
    const applier = h.applier();
    const applied = await applyAndRefresh(h, e, applier);
    expect(bytesText(await h.fs.readFile('docs/guides/testing.md'))).toBe(
      '# Testing\r\n\r\nSee <img src="deploy.assets/pipeline.png" alt="p"> and [Deploy](<deploy.md>).\r\nNo final line break',
    );
    expect(bytesText(await h.fs.readFile('docs/guides/setup.md'))).toBe('# Local setup\n\nGo back to [deploy](deploy.md#deploy).\n');
    expect(applied.message).toBe('Fix 2 problems in 2 pages');
    expect([...applied.changedPaths].sort()).toEqual(['docs/guides/setup.md', 'docs/guides/testing.md']);
    // Editors with one of the files open get the canonical edits, from the planned blob to the written one.
    const doc = applied.openDocumentEdits.find((d) => d.path === 'docs/guides/testing.md')!;
    expect(doc.edits).toEqual([at(TESTING_CANONICAL, 'No final newline', 'No final line break')]);
    expect(doc.fromOid).toBe(editOps(e.ops).find((o) => o.path === 'docs/guides/testing.md')!.expect);
    expect(doc.toOid).toBe(await oidOf(h, 'docs/guides/testing.md'));

    await applier.undo(applied);
    expect(await snapshotFiles(h.fs)).toEqual(before);
  });

  it('refuses to apply when a file changed after planning (STALE_PLAN) and writes nothing', async () => {
    const { h } = await setup();
    const e = await h.plan({
      kind: 'textEdits',
      label: 'Fix',
      files: [
        { path: 'docs/guides/setup.md', edits: [at(SETUP, 'Back to', 'Go back to')] },
        { path: 'docs/glossary.md', edits: [at(GLOSSARY, 'See', 'Read')] },
      ],
    });
    await h.fs.writeFile('docs/glossary.md', enc.encode('# Glossary\n\nRewritten.\n'));
    const before = await snapshotFiles(h.fs);
    await expect(h.applier().apply(e)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(await snapshotFiles(h.fs)).toEqual(before);
  });

  it('undo refuses when a file changed after the fix, and changes nothing', async () => {
    const { h } = await setup();
    const applier = h.applier();
    const applied = await applyAndRefresh(
      h,
      await h.plan({ kind: 'textEdits', label: 'Fix', files: [{ path: 'docs/guides/setup.md', edits: [at(SETUP, 'Back to', 'Go back to')] }] }),
      applier,
    );
    await h.fs.writeFile('docs/guides/setup.md', enc.encode('# Local setup\n\nMine now.\n'));
    await expect(applier.undo(applied)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(bytesText(await h.fs.readFile('docs/guides/setup.md'))).toBe('# Local setup\n\nMine now.\n');
  });

  it('recovers an apply interrupted after any step from the journal', async () => {
    const files = (h: Harness): Promise<readonly TextEditsFile[]> =>
      Promise.all([
        oidOf(h, 'docs/guides/setup.md').then((expectOid) => ({ path: 'docs/guides/setup.md', edits: [at(SETUP, 'Back to', 'Go back to')], expectOid })),
        Promise.resolve({ path: 'docs/glossary.md', edits: [at(GLOSSARY, 'See', 'Read')] }),
      ]);
    const reference = await setup();
    await applyAndRefresh(reference.h, await reference.h.plan({ kind: 'textEdits', label: 'Fix 2 problems', files: await files(reference.h) }));
    const expected = await snapshotFiles(reference.h.fs);
    const steps: string[] = [];
    const probe = await setup();
    await probe.h
      .applier({ beforeStep: (s) => void steps.push(s) })
      .apply(await probe.h.plan({ kind: 'textEdits', label: 'Fix 2 problems', files: await files(probe.h) }));
    expect(steps.length).toBeGreaterThanOrEqual(2);
    for (const crashAt of steps) {
      const { h, appData } = await setup();
      const e = await h.plan({ kind: 'textEdits', label: 'Fix 2 problems', files: await files(h) });
      const crashing = h.applier({
        beforeStep: (s) => {
          if (s === crashAt) throw Object.assign(new Error('power loss'), { crash: true });
        },
      });
      await expect(crashing.apply(e)).rejects.toThrow('power loss');
      const h2 = await createHarness({ fs: h.fs, git: h.git, appData });
      const recovered = await h2.applier().recover();
      expect({ crashAt, count: recovered.length }).toEqual({ crashAt, count: 1 });
      expect(recovered[0]!.message).toBe('Finished an interrupted change: Fix 2 problems');
      expect({ crashAt, files: await snapshotFiles(h.fs) }).toEqual({ crashAt, files: expected });
    }
  });

  it('through openWorkspace: own writes are not external changes; undo restores the files', async () => {
    const fs = createMemoryFileSystem(docsRepo());
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    const ws = await openWorkspace(
      { repoId: 'r1', fs, git, watcher: createMemoryWatcher(fs), appData: createMemoryAppData() },
      { overrides: {}, watch: { debounceMs: 10 } },
    );
    await ws.idle();
    const seen: WorkspaceChange[] = [];
    ws.changes.subscribe((batch) => seen.push(...batch));
    const read = await ws.readFile('docs/glossary.md');
    const plan = await ws.plan({
      kind: 'textEdits',
      label: 'Fix 1 problem in Glossary',
      files: [{ path: 'docs/glossary.md', edits: [at(read.text, 'See', 'Read')], expectOid: read.oid }],
    });
    const applied = await ws.apply(plan);
    await new Promise((r) => setTimeout(r, 40));
    await ws.idle();
    expect(fs.readText('docs/glossary.md')).toBe(GLOSSARY.replace('See', 'Read'));
    expect(seen.filter((c) => c.kind === 'content')).toEqual([]);
    await ws.undo(applied.id);
    await new Promise((r) => setTimeout(r, 40));
    await ws.idle();
    expect(fs.readText('docs/glossary.md')).toBe(GLOSSARY);
    ws.dispose();
  });
});
