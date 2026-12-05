// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createSourceDiffView, whitespaceInsensitiveDiff } from '../src/codemirror';
import { fixture } from './helpers';

const OPTS = { layout: 'split', ignoreWhitespace: false, collapseUnchanged: true, readOnly: true } as const;

describe('CodeMirror source diff view (FR-DIFF-04, FR-DIFF-11)', () => {
  it('whitespace-insensitive diff drops whitespace-only changes and keeps real ones', () => {
    expect(whitespaceInsensitiveDiff('a  b\n  c\n', 'a b\nc\n')).toEqual([]);
    const ch = whitespaceInsensitiveDiff('one two three', 'one TWO   three');
    expect(ch.map((c) => [c.fromA, c.toA, c.fromB, c.toB])).toEqual([[4, 7, 4, 7]]);
  });

  it('builds the split MergeView with chunk navigation and the change counter', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    const seen: { changeCount: number; currentChange: number }[] = [];
    const view = createSourceDiffView(parent, fixture('deploy.head.md'), fixture('deploy.staged.md'), OPTS, (s) => seen.push(s));
    expect(parent.querySelector('.cm-mergeView')).not.toBeNull();
    expect(parent.querySelectorAll('.cm-editor')).toHaveLength(2);
    expect(view.changeCount).toBe(3); // intro, Pipeline section, step 2 ("1 of 3")
    expect(view.currentChange).toBe(0);
    view.next();
    view.next();
    expect(view.currentChange).toBe(2);
    view.next();
    view.next();
    expect(view.currentChange).toBe(3);
    view.previous();
    expect(view.currentChange).toBe(2);
    expect(seen[seen.length - 1]).toEqual({ changeCount: 3, currentChange: 2 });
    view.destroy();
    expect(parent.querySelector('.cm-editor')).toBeNull();
  });

  it('switches to the unified inline view, honours ignore-whitespace and new documents', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    const view = createSourceDiffView(parent, 'a\nb\nc\n', 'a\nB\nc\n', { ...OPTS, layout: 'inline' });
    expect(parent.querySelectorAll('.cm-editor')).toHaveLength(1);
    expect(parent.querySelector('.cm-merge-b')).not.toBeNull();
    expect(view.changeCount).toBe(1);
    view.setDocuments('x  y\n', 'x y\n');
    expect(view.changeCount).toBe(1);
    view.update({ ignoreWhitespace: true });
    expect(view.changeCount).toBe(0);
    view.update({ layout: 'split' });
    expect(parent.querySelectorAll('.cm-editor')).toHaveLength(2);
    expect(parent.querySelector('[aria-label="Old version"]')).not.toBeNull();
    view.destroy();
  });
});
