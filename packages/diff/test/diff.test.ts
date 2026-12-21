import { describe, expect, it } from 'vitest';
import { UndoStack, pairRenderedForSplit, pairSourceForSplit, parseWordDiff, runsForSide, type RenderedDiffBlock, type SourceDiffRow } from '../src/index';

describe('word diff markup', () => {
  it('parses [-del-] and {+add+}', () => {
    expect(parseWordDiff('publishes events to the [-queue-]{+event bus+}.')).toEqual([
      { op: '', text: 'publishes events to the ' },
      { op: 'del', text: 'queue' },
      { op: 'add', text: 'event bus' },
      { op: '', text: '.' },
    ]);
    const runs = parseWordDiff('a [-b-]{+c+}');
    expect(
      runsForSide(runs, 'old')
        .map((r) => r.text)
        .join(''),
    ).toBe('a b');
    expect(
      runsForSide(runs, 'new')
        .map((r) => r.text)
        .join(''),
    ).toBe('a c');
  });
});

describe('split pairing', () => {
  it('pairs rendered blocks per the design rule', () => {
    const p = (id: string, change: RenderedDiffBlock['change']): RenderedDiffBlock => ({ id, type: 'paragraph', change, runs: [] });
    const rows = pairRenderedForSplit([
      p('a', 'same'),
      p('b', 'add'),
      p('c', 'del'),
      p('d', 'add'),
      { id: 'f', type: 'fold', change: 'same', hiddenBlocks: 1, label: '1 unchanged code block' },
      p('e', 'del'),
    ]);
    expect(rows.map((r) => (r.kind === 'full' ? 'full' : `${r.old?.id ?? '_'}|${r.new?.id ?? '_'}`))).toEqual(['a|a', '_|b', 'c|d', 'full', 'e|_']);
  });

  it('zips del/add runs in source rows', () => {
    const line = (id: string, kind: 'ctx' | 'add' | 'del', o: number | null, n: number | null): SourceDiffRow => ({
      id,
      kind,
      oldNo: o,
      newNo: n,
      runs: [{ op: '', text: id }],
    });
    const rows: SourceDiffRow[] = [
      { kind: 'hunk', id: 'h', header: '@@ -10,20 +10,35 @@', context: 'Deploy to production' },
      line('c10', 'ctx', 10, 10),
      line('d12', 'del', 12, null),
      line('d13', 'del', 13, null),
      line('a12', 'add', null, 12),
      line('a13', 'add', null, 13),
      line('a14', 'add', null, 14),
      { kind: 'fold', id: 'f', hiddenLines: 3 },
      line('a20', 'add', null, 20),
    ];
    const out = pairSourceForSplit(rows).map((r) => (r.kind === 'full' ? r.row.kind : `${r.left?.id ?? '_'}|${r.right?.id ?? '_'}`));
    expect(out).toEqual(['hunk', 'c10|c10', 'd12|a12', 'd13|a13', '_|a14', 'fold', '_|a20']);
  });
});

describe('merge helpers', () => {
  it('undo/redo snapshots like the Merge board', () => {
    const s = new UndoStack<string | null>(null);
    s.push('mine');
    s.push('both');
    expect(s.undo()).toBe('mine');
    expect(s.canRedo).toBe(true);
    s.push('theirs');
    expect(s.canRedo).toBe(false);
    expect(s.undo()).toBe('mine');
    expect(s.undo()).toBe(null);
    expect(s.canUndo).toBe(false);
    expect(s.redo()).toBe('mine');
  });
});
