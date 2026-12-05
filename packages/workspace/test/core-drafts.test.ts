import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createDraftService, createMemoryAppData, merge3, type DraftService } from '../src/index';

describe('merge3 (draft recovery)', () => {
  const base = 'a\nb\nc\nd\ne\n';
  it('merges non-overlapping changes and takes one side when the other is unchanged', () => {
    expect(merge3(base, 'A\nb\nc\nd\ne\n', 'a\nb\nc\nd\nE\n')).toEqual({ clean: true, text: 'A\nb\nc\nd\nE\n' });
    expect(merge3(base, base, 'x\n')).toEqual({ clean: true, text: 'x\n' });
    expect(merge3(base, 'same\n', 'same\n')).toEqual({ clean: true, text: 'same\n' });
    expect(merge3(base, 'a\nb\nINS\nc\nd\ne\n', 'a\nb\nc\nd\ne\nEND\n')).toEqual({ clean: true, text: 'a\nb\nINS\nc\nd\ne\nEND\n' });
  });

  it('reports overlapping or touching different changes as conflicts', () => {
    expect(merge3(base, 'a\nB1\nc\nd\ne\n', 'a\nB2\nc\nd\ne\n')).toEqual({ clean: false, conflicts: 1 });
    expect(merge3(base, 'a\nB\nc\nd\ne\n', 'a\nb\nC\nd\ne\n').clean).toBe(false); // adjacent: conservative
    expect(merge3('x', 'xy', 'xz').clean).toBe(false); // no final newline
  });

  it('property: one-sided edits always merge to that side; identical edits merge to themselves', () => {
    const lines = fc.array(fc.constantFrom('a\n', 'b\n', 'c\n', 'd\n', ''), { maxLength: 12 }).map((l) => l.join(''));
    fc.assert(
      fc.property(lines, lines, (b, x) => {
        expect(merge3(b, x, b)).toEqual({ clean: true, text: x });
        expect(merge3(b, b, x)).toEqual({ clean: true, text: x });
        expect(merge3(b, x, x)).toEqual({ clean: true, text: x });
      }),
    );
  });

  it('property: edits to disjoint halves merge to both', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 6, maxLength: 12 }), fc.nat(), fc.nat(), (letters, i, j) => {
        const b = letters.map((l, k) => `${l}${k}\n`);
        const half = Math.floor(b.length / 2);
        const x = [...b];
        const y = [...b];
        x[i % (half - 1)] = 'X\n';
        y[half + 1 + (j % (b.length - half - 1))] = 'Y\n';
        const r = merge3(b.join(''), x.join(''), y.join(''));
        const expected = [...b];
        expected[i % (half - 1)] = 'X\n';
        expected[half + 1 + (j % (b.length - half - 1))] = 'Y\n';
        expect(r).toEqual({ clean: true, text: expected.join('') });
      }),
    );
  });
});

describe('DraftService: drafts kept by earlier versions (NFR-05, D-36)', () => {
  let appData: ReturnType<typeof createMemoryAppData>;
  let drafts: DraftService;
  beforeEach(() => {
    appData = createMemoryAppData();
    drafts = createDraftService(appData.drafts, 'repo-1');
  });
  const stored = () => appData.drafts.get('repo-1', 'docs/a.md');

  it('lists them newest first with who made the last edit (FR-AI-27); discard removes one', async () => {
    await appData.drafts.put({ repoId: 'repo-1', path: 'docs/a.md', baseBlobOid: null, text: 'by the agent', savedAt: 2, lastEditBy: 'ai' });
    await appData.drafts.put({ repoId: 'repo-1', path: 'docs/b.md', baseBlobOid: 'b0', text: 'older draft', savedAt: 1 });
    await appData.drafts.put({ repoId: 'repo-2', path: 'docs/c.md', baseBlobOid: null, text: 'another repository', savedAt: 3 });
    expect(await drafts.list()).toEqual([
      { path: 'docs/a.md', savedAt: 2, baseBlobOid: null, lastEditBy: 'ai' },
      { path: 'docs/b.md', savedAt: 1, baseBlobOid: 'b0' },
    ]);
    await drafts.discard('docs/a.md');
    expect(await stored()).toBeUndefined();
    expect((await drafts.list()).map((d) => d.path)).toEqual(['docs/b.md']);
  });

  it('reconciles: none, restore, merged, conflict, orphaned', async () => {
    const put = (text: string, baseBlobOid: string | null) => appData.drafts.put({ repoId: 'repo-1', path: 'docs/a.md', baseBlobOid, text, savedAt: 1 });
    const readBase = async (oid: string) => (oid === 'base' ? 'a\nb\nc\nd\n' : null);
    expect(await drafts.reconcile('docs/a.md', { text: 'x', oid: 'o' }, readBase)).toEqual({ kind: 'none' });

    await put('a\nB\nc\nd\n', 'base');
    expect((await drafts.reconcile('docs/a.md', { text: 'a\nb\nc\nd\n', oid: 'base' }, readBase)).kind).toBe('restore');

    const merged = await drafts.reconcile('docs/a.md', { text: 'a\nb\nc\nD\n', oid: 'disk2' }, readBase);
    expect(merged).toMatchObject({ kind: 'merged', text: 'a\nB\nc\nD\n' });

    const conflict = await drafts.reconcile('docs/a.md', { text: 'a\nX\nc\nd\n', oid: 'disk3' }, readBase);
    expect(conflict).toMatchObject({ kind: 'conflict', diskText: 'a\nX\nc\nd\n', baseText: 'a\nb\nc\nd\n' });

    expect((await drafts.reconcile('docs/a.md', null, readBase)).kind).toBe('orphaned');

    await put('a\nb\nc\nd\n', 'old');
    expect(await drafts.reconcile('docs/a.md', { text: 'a\nb\nc\nd\n', oid: 'other' }, readBase)).toEqual({ kind: 'none' });
    expect(await stored()).toBeUndefined(); // identical to disk: nothing to recover, the draft is dropped

    await put('new file', null);
    expect((await drafts.reconcile('docs/a.md', null, readBase)).kind).toBe('restore');
    await put('a\nb\n', 'unknown-base');
    expect(await drafts.reconcile('docs/a.md', { text: 'z\n', oid: 'z' }, readBase)).toMatchObject({ kind: 'conflict', baseText: null });
  });
});
