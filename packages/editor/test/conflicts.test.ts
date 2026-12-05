import { afterEach, describe, expect, it } from 'vitest';
import { NodeSelection } from 'prosemirror-state';
import { scanConflicts } from '@gitedit/checks';
import { assertProjectionInSync, type ConflictOptions } from '@gitedit/md-bridge';
import { CONFLICT_LABELS, CONFLICT_NOTES, shownConflicts } from '@gitedit/render/conflicts';
import { caretAt, open, press, type, type Opened } from './helpers';

/**
 * git's conflict regions in Edit (FR-GIT-03, FR-GIT-07): each region the checks' finder finds is one atomic,
 * non-editable block that looks like Read's (render's markup and CSS, built as DOM), Backspace/Delete next to it select
 * it first, and deleting it removes the whole region, undoably. The page's bytes never change otherwise (FR-EDIT-02).
 */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

const finder = (conflicted = false): ConflictOptions => ({
  markerSize: 7,
  conflicted,
  regions: (doc) => shownConflicts(doc, scanConflicts(doc.text, undefined, { conflicted })),
});
const CONFLICT = '<<<<<<< Updated upstream\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes';
const PAGE = `# Legacy\n\nIntro\n\n${CONFLICT}\n\nNext paragraph\n`;

const inSync = (o: Opened) => assertProjectionInSync(o.doc.text, o.doc.projection);
const box = (o: Opened) => o.parent.querySelector<HTMLElement>('.ge-conflict');
const lines = (el: HTMLElement) => [...el.querySelectorAll('.ge-conflict__marker, .ge-conflict__line')].map((l) => [l.className, l.textContent]);

describe("git's conflict regions in Edit (FR-GIT-03, FR-GIT-07)", () => {
  it('shows a region as Read does: the note, its lines, each version framed, and nothing to edit', () => {
    e = open(PAGE, { conflicts: finder() });
    // Regression: `=======` made "From Priya." a heading and both versions editable paragraphs.
    expect(e.view.dom.querySelectorAll('h1, h2').length).toBe(1);
    const el = box(e)!;
    expect(el).not.toBeNull();
    expect(el.getAttribute('contenteditable')).toBe('false');
    expect(el.getAttribute('aria-label')).toBe(CONFLICT_LABELS.versions);
    expect(el.querySelector('.ge-conflict__note')!.textContent).toBe(CONFLICT_NOTES.page.versions);
    expect(el.querySelector('.ge-conflict__note svg.ge-alert__icon')).not.toBeNull();
    expect(lines(el)).toEqual([
      ['ge-conflict__marker', '<<<<<<< Updated upstream'],
      ['ge-conflict__line', 'From Priya.'],
      ['ge-conflict__marker', '======='],
      ['ge-conflict__line', 'From Maria.'],
      ['ge-conflict__marker', '>>>>>>> Stashed changes'],
    ]);
    expect([...el.querySelectorAll('.ge-conflict__version')].map((v) => v.getAttribute('aria-label'))).toEqual([CONFLICT_LABELS.first, CONFLICT_LABELS.middle]);
    // No buttons or other UI beyond Read's block.
    expect(el.querySelectorAll('button, input, select').length).toBe(0);
    inSync(e);
  });

  it('Backspace after it selects it first, the next Backspace deletes the whole region, and undo brings it back', () => {
    e = open(PAGE, { conflicts: finder() });
    caretAt(e.view, 'Next', { before: true });
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(PAGE);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && [sel.node.type.name, sel.node.attrs['kind']]).toEqual(['raw_block', 'conflict']);
    expect(box(e)!.classList.contains('is-selected')).toBe(true);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('# Legacy\n\nIntro\n\nNext paragraph\n');
    expect(box(e)).toBeNull();
    inSync(e);
    e.doc.undo();
    expect(e.doc.text).toBe(PAGE);
    expect(box(e)).not.toBeNull();
    inSync(e);
  });

  it('Delete before it selects it first; typing around it prints only there', () => {
    e = open(PAGE, { conflicts: finder() });
    caretAt(e.view, 'Intro');
    press(e.view, 'Delete');
    expect(e.doc.text).toBe(PAGE);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.attrs['kind']).toBe('conflict');
    caretAt(e.view, 'Intro');
    type(e.view, ' text');
    caretAt(e.view, 'Next paragraph');
    type(e.view, '!');
    expect(e.doc.text).toBe(PAGE.replace('Intro', 'Intro text').replace('Next paragraph', 'Next paragraph!'));
    inSync(e);
  });

  it('in a file git reports as conflicted, shows marker lines left without their opening as leftover lines', () => {
    const text = '# Legacy\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
    e = open(text, { conflicts: finder(true) });
    const el = box(e)!;
    expect(el.classList.contains('ge-conflict--leftover')).toBe(true);
    expect(el.querySelector('.ge-conflict__note')!.textContent).toBe(CONFLICT_NOTES.page.leftover);
    expect(lines(el).map(([, t]) => t)).toEqual(['=======', 'From Maria.', '>>>>>>> Stashed changes']);
    expect(e.view.dom.querySelectorAll('h1').length).toBe(1);
    inSync(e);
  });

  it('keeps Markdown that looks like markers in other files and in fenced code: a setext heading, a nested quote, code', () => {
    e = open('Title\n=======\n\n>>>>>>>> eight levels deep\n\n```text\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> x\n```\n', { conflicts: finder() });
    expect(box(e)).toBeNull();
    expect(e.view.dom.querySelector('h1')!.textContent).toBe('Title');
    expect(e.view.dom.querySelector('blockquote')).not.toBeNull();
    expect(e.view.state.doc.lastChild!.type.name).toBe('code_block');
    inSync(e);
  });
});
