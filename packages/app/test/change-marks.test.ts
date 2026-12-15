/**
 * Change marks (FR-AI-27, D-36): what stays marked until the commit, and what goes earlier.
 */
import { describe, expect, it } from 'vitest';
import { applyEdits, type TextEdit } from '@gitedit/text';
import { ChangeMarks } from '../src/services/changeMarks';

const AT = '2026-10-16T10:51:00.000Z';

describe('ChangeMarks (D-36)', () => {
  it('a deletion of the marked text leaves no empty mark behind (no bar on the next block, no tree dot)', () => {
    const marks = new ChangeMarks();
    const text = 'Intro.\n\nKeep me.\n';
    const f = marks.for('docs/a.md', text);
    const insert: TextEdit = { from: 8, to: 8, insert: 'Note.\n\n' };
    const inserted = applyEdits(text, [insert]);
    f.add([insert], inserted, 'ai', 'Chat', AT);
    expect(f.value.get()).toEqual([expect.objectContaining({ kind: 'ai', from: 8, to: 15 })]);
    // The AI (or another program) takes the paragraph out again: a pure deletion.
    const remove: TextEdit = { from: 8, to: 15, insert: '' };
    f.add([remove], applyEdits(inserted, [remove]), 'ai', 'Chat', AT);
    expect(f.value.get()).toEqual([]);
    expect(marks.summary.get().has('docs/a.md')).toBe(false);
  });

  it('an outside deletion of an AI mark removes it too, and so does the user deleting it', () => {
    const marks = new ChangeMarks();
    const f = marks.for('docs/a.md', 'A.\n');
    f.add([{ from: 3, to: 3, insert: 'B.\n' }], 'A.\nB.\n', 'ai', 'Chat', AT);
    f.add([{ from: 3, to: 6, insert: '' }], 'A.\n', 'external', 'outside GitEdit.md', AT);
    expect(f.value.get()).toEqual([]);
    f.add([{ from: 3, to: 3, insert: 'C.\n' }], 'A.\nC.\n', 'ai', 'Chat', AT);
    f.map([{ from: 4, to: 6, insert: '' }], 'A.\nC');
    expect(f.value.get()).toEqual([expect.objectContaining({ from: 3, to: 4 })]);
    f.map([{ from: 3, to: 4, insert: '' }], 'A.\n');
    expect(f.value.get()).toEqual([]);
  });

  it('a folder move takes the marks of every file inside along, and only those', () => {
    const marks = new ChangeMarks();
    for (const p of ['docs/ops/README.md', 'docs/ops/runbook.md', 'docs/ops-notes.md'])
      marks.for(p, 'x\n').add([{ from: 0, to: 0, insert: 'AI\n' }], 'AI\nx\n', 'ai', 'Claude Code', AT);
    const runbook = marks.get('docs/ops/runbook.md');
    marks.move('docs/ops', 'docs/operations');
    expect([...marks.summary.get().keys()].sort()).toEqual(['docs/operations/README.md', 'docs/operations/runbook.md', 'docs/ops-notes.md']);
    // The same marks object (an open session holds it) is now under the new path.
    expect(marks.get('docs/operations/runbook.md')).toBe(runbook);
    expect(marks.get('docs/ops/runbook.md')).toBeUndefined();
    // A page opened at the new path sees its marks.
    expect(marks.for('docs/operations/README.md', 'AI\nx\n').value.get()).toEqual([expect.objectContaining({ kind: 'ai', from: 0, to: 3 })]);
    // A plain file move still works.
    marks.move('docs/ops-notes.md', 'docs/notes.md');
    expect(marks.summary.get().has('docs/notes.md')).toBe(true);
    expect(marks.summary.get().has('docs/ops-notes.md')).toBe(false);
  });

  it('a file renamed in case only on a case-insensitive disk keeps one set of marks, under the spelling they moved to (NFR-10)', () => {
    // Regression: a page opened under the old spelling after the marks moved to git's got new, empty marks.
    const marks = new ChangeMarks((p) => p.toLowerCase());
    const f = marks.for('docs/adr/0023-Tree.md', 'x\n');
    f.add([{ from: 0, to: 0, insert: 'AI\n' }], 'AI\nx\n', 'ai', 'Claude Code', AT);
    marks.move('docs/adr/0023-Tree.md', 'docs/adr/0023-tree.md');
    expect(marks.for('docs/adr/0023-Tree.md', 'AI\nx\n')).toBe(f);
    expect(f.value.get()).toEqual([expect.objectContaining({ kind: 'ai', from: 0, to: 3 })]);
    expect([...marks.summary.get().keys()]).toEqual(['docs/adr/0023-tree.md']);
    // On a case-sensitive disk the two spellings are two files.
    const exact = new ChangeMarks();
    exact.for('docs/A.md', 'x\n').add([{ from: 0, to: 0, insert: 'AI\n' }], 'AI\nx\n', 'ai', 'Claude Code', AT);
    expect(exact.for('docs/a.md', 'x\n').value.get()).toEqual([]);
  });

  it('cleared marks do not attach to a new file at the same path', () => {
    const marks = new ChangeMarks();
    marks.for('docs/notes.md', '# Old notes\n').add([{ from: 0, to: 12, insert: '# AI notes\n' }], '# AI notes\n', 'ai', 'Claude Code', AT);
    marks.clearPaths(['docs/notes.md']);
    expect(marks.for('docs/notes.md', '# Notes\n').value.get()).toEqual([]);
    expect(marks.summary.get().size).toBe(0);
  });
});

describe('ChangeMarks while typing (D-36: the editor must not wait for the marks)', () => {
  it('typing below every mark sends no new list; typing above sends the moved marks once per change', () => {
    const marks = new ChangeMarks();
    let text = 'Intro.\n\nAI paragraph.\n\nEnd.\n';
    const f = marks.for('docs/a.md', text);
    const ai: TextEdit = { from: 8, to: 8, insert: 'New. ' };
    text = applyEdits(text, [ai]);
    f.add([ai], text, 'ai', 'Chat', AT);
    const sent: unknown[] = [];
    const summaries: unknown[] = [];
    const offMarks = f.value.subscribe((m) => sent.push(m));
    const offSummary = marks.summary.subscribe((s) => summaries.push(s));
    // Below the mark: nothing moved.
    for (const ch of 'typed') {
      const e: TextEdit = { from: text.length - 1, to: text.length - 1, insert: ch };
      text = applyEdits(text, [e]);
      f.map([e], text);
    }
    expect(sent).toEqual([]);
    // Above the mark: the moved list, and the summary stays as it was.
    const e: TextEdit = { from: 0, to: 0, insert: 'x' };
    text = applyEdits(text, [e]);
    f.map([e], text);
    expect(sent).toHaveLength(1);
    expect(f.value.get()).toEqual([expect.objectContaining({ from: 9, to: 14 })]);
    expect(text.slice(9, 14)).toBe('New. ');
    expect(summaries).toEqual([]);
    offMarks();
    offSummary();
  });

  it('updates only the changed file in the summary', () => {
    const marks = new ChangeMarks();
    const a = marks.for('docs/a.md', 'A.\n');
    const b = marks.for('docs/b.md', 'B.\n');
    a.add([{ from: 0, to: 0, insert: 'AI.\n' }], 'AI.\nA.\n', 'ai', 'Chat', AT);
    b.add([{ from: 0, to: 0, insert: 'Out.\n' }], 'Out.\nB.\n', 'external', 'outside GitEdit.md', AT);
    const before = marks.summary.get();
    expect([...before]).toEqual([
      ['docs/a.md', { ai: 'Chat', ais: ['Chat'], external: false }],
      ['docs/b.md', { ai: null, ais: [], external: true }],
    ]);
    a.add([{ from: 4, to: 4, insert: 'More.\n' }], 'AI.\nMore.\nA.\n', 'external', 'outside GitEdit.md', AT);
    const after = marks.summary.get();
    expect(after.get('docs/a.md')).toEqual({ ai: 'Chat', ais: ['Chat'], external: true });
    expect(after.get('docs/b.md')).toBe(before.get('docs/b.md'));
    a.clear();
    expect([...marks.summary.get().keys()]).toEqual(['docs/b.md']);
  });

  it('names every AI with a change still marked, by their last change (FR-AI-45)', () => {
    const marks = new ChangeMarks();
    const a = marks.for('docs/a.md', 'A.\n');
    a.add([{ from: 0, to: 0, insert: 'One.\n' }], 'One.\nA.\n', 'ai', 'Claude Code', '2026-12-13T10:00:00.000Z');
    a.add([{ from: 7, to: 7, insert: 'Two.\n' }], 'One.\nA.\nTwo.\n', 'ai', 'Chat', '2026-12-13T11:00:00.000Z');
    expect(marks.summary.get().get('docs/a.md')).toEqual({ ai: 'Chat', ais: ['Claude Code', 'Chat'], external: false });
    // Undoing the chat's text leaves Claude Code alone.
    a.map([{ from: 7, to: 12, insert: '' }], 'One.\nA.\n');
    expect(marks.summary.get().get('docs/a.md')).toEqual({ ai: 'Claude Code', ais: ['Claude Code'], external: false });
  });
});
