import { afterEach, describe, expect, it } from 'vitest';
import { CellSelection } from 'prosemirror-tables';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { caretAt, open, press, type, type Opened } from './helpers';

/** Table editing (FR-EDIT-06, Q-06): GFM-constrained, only edited rows change, "Format table" realigns. */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

const TABLE = '| Env     | URL           |\n| ------- | ------------- |\n| staging | s.example.com |\n| prod    | p.example.com |\n';

function inSync(o: Opened): void {
  assertProjectionInSync(o.doc.text, o.doc.projection);
  expect(o.view.state.doc).toBe(o.doc.projection.doc);
}

describe('tables', () => {
  it('editing a cell changes only that row', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    type(e.view, '-eu');
    expect(e.doc.text.split('\n')).toEqual(TABLE.replace('staging |', 'staging-eu |').split('\n'));
    expect(e.doc.text.split('\n')[3]).toBe('| prod    | p.example.com |');
    inSync(e);
  });

  it('Tab moves to the next cell and adds a row after the last one', () => {
    e = open(TABLE);
    caretAt(e.view, 'p.example.com');
    press(e.view, 'Tab');
    type(e.view, 'dev');
    expect(e.doc.text).toMatch(/\| dev\s*\|\s*\|\n$/);
    // Shift-Tab selects the previous cell's content (spreadsheet style): typing replaces it.
    press(e.view, 'Tab', { shift: true });
    type(e.view, 'x');
    expect(e.doc.text).toContain('| prod    | x |');
    inSync(e);
  });

  it('adds, deletes and moves rows and columns; the header row stays a header', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    expect(e.editor.state.get().inTable).toBe(true);
    e.editor.exec({ type: 'table', op: 'addRowAfter' });
    expect(e.doc.text.trimEnd().split('\n')).toHaveLength(5);
    inSync(e);
    // The caret stayed in the "staging" row: that row is deleted.
    e.editor.exec({ type: 'table', op: 'deleteRow' });
    expect(e.doc.text.trimEnd().split('\n')).toHaveLength(4);
    expect(e.doc.text).not.toContain('staging');
    e.editor.exec({ type: 'undo' });
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(TABLE);
    caretAt(e.view, 'Env');
    e.editor.exec({ type: 'table', op: 'addColumnAfter' });
    expect(e.doc.text.split('\n')[0]!.split('|').length).toBe(5);
    inSync(e);
    caretAt(e.view, 'URL');
    e.editor.exec({ type: 'table', op: 'deleteColumn' });
    expect(e.doc.text).not.toContain('URL');
    e.editor.exec({ type: 'undo' });
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(TABLE);
    caretAt(e.view, 'prod');
    e.editor.exec({ type: 'table', op: 'moveRowUp' });
    const rows = e.doc.text.split('\n');
    expect(rows[2]).toContain('prod');
    expect(rows[3]).toContain('staging');
    inSync(e);
    // Moving the header row down keeps a header row on top (GFM).
    caretAt(e.view, 'Env');
    e.editor.exec({ type: 'table', op: 'moveRowDown' });
    expect(e.view.state.doc.child(0).child(0).child(0).type.name).toBe('table_header');
    expect(e.doc.text.split('\n')[0]).toContain('prod');
    inSync(e);
    caretAt(e.view, 'URL');
    e.editor.exec({ type: 'table', op: 'moveColumnLeft' });
    // The header row now holds the "prod" row; its URL cell moved left.
    expect(e.doc.text.split('\n')[0]).toMatch(/^\| p\.example\.com +\| prod/);
    inSync(e);
  });

  it('sets column alignment on the delimiter row', () => {
    e = open(TABLE);
    caretAt(e.view, 'URL');
    e.editor.exec({ type: 'table', op: 'alignRight' });
    expect(e.doc.text.split('\n')[1]).toMatch(/\| -+ \| -+: \|/);
    e.editor.exec({ type: 'table', op: 'alignCenter' });
    expect(e.doc.text.split('\n')[1]).toMatch(/:-+:/);
    inSync(e);
  });

  it('"Format table" realigns ragged rows (Q-06)', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    type(e.view, ' and more');
    const ragged = e.doc.text;
    expect(e.editor.exec({ type: 'table', op: 'formatTable' })).toBe(true);
    const lines = e.doc.text.trimEnd().split('\n');
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
    expect(e.doc.text).not.toBe(ragged);
    inSync(e);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(ragged);
  });

  it('Enter in a cell moves down (and adds a row at the bottom)', () => {
    e = open(TABLE);
    caretAt(e.view, 'Env');
    press(e.view, 'Enter');
    type(e.view, '!');
    expect(e.doc.text).toContain('| !staging |');
    caretAt(e.view, 'prod');
    press(e.view, 'Enter');
    type(e.view, 'qa');
    expect(e.doc.text.trimEnd().split('\n')).toHaveLength(5);
    inSync(e);
  });

  it('deleting the last column or row deletes the table', () => {
    e = open('Before\n\n| A |\n| - |\n| 1 |\n\nAfter\n');
    caretAt(e.view, '1');
    e.editor.exec({ type: 'table', op: 'deleteColumn' });
    expect(e.doc.text).toBe('Before\n\nAfter\n');
  });
});

/** A paste event with clipboard data, through the editor's paste handlers (and ProseMirror's own paste when they decline). */
function pasteData(o: Opened, data: { html?: string; plain?: string }): void {
  const clipboardData = {
    getData: (t: string) => (t === 'text/html' ? (data.html ?? '') : t === 'text/plain' ? (data.plain ?? '') : ''),
    files: [],
    types: [...(data.html ? ['text/html'] : []), ...(data.plain ? ['text/plain'] : [])],
  };
  const ev = Object.assign(new Event('paste', { cancelable: true }), { clipboardData }) as unknown as ClipboardEvent;
  if (data.html) o.view.pasteHTML(data.html, ev);
  else o.view.pasteText(data.plain ?? '', ev);
}

// Regression: the pasted lines became paragraphs that cannot live in a cell, so ProseMirror split the table in two (the
// row's other cells moved into a second table, its first row the header).
describe('paste into a table cell (FR-EDIT-06, FR-EDIT-11)', () => {
  const rowAfter = (o: Opened) => o.doc.text.split('\n')[2];

  it.each([
    ['a copied line (VS Code, triple-click)', { plain: 'eu-west\n' }, 'stagingeu-west'],
    ['two plain lines', { plain: 'eu-west\neu-central' }, 'stagingeu-west eu-central'],
    ['two HTML paragraphs', { html: '<p>eu-west</p><p>eu-central</p>', plain: 'eu-west\neu-central' }, 'stagingeu-west eu-central'],
    ['an HTML heading', { html: '<h2>Title</h2>', plain: 'Title' }, 'stagingTitle'],
    ['a Markdown list', { plain: '- eu-west\n- eu-central\n' }, 'stagingeu-west eu-central'],
  ])('%s goes into the cell as one line', (_name, data, cell) => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    pasteData(e, data);
    expect(e.view.state.doc.childCount).toBe(1);
    expect(rowAfter(e)).toMatch(new RegExp(`^\\| ${cell} +\\| s\\.example\\.com +\\|$`));
    expect(e.doc.text.split('\n')[3]).toBe('| prod    | p.example.com |');
    inSync(e);
  });

  it('a plain-text paste (Mod-Shift-V) of two lines goes into the cell as one line', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    e.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, bubbles: true }));
    pasteData(e, { html: '<p>x</p><p>y</p>', plain: 'x\ny' });
    expect(e.view.state.doc.childCount).toBe(1);
    expect(rowAfter(e)).toMatch(/^\| stagingx y +\| s\.example\.com +\|$/);
    inSync(e);
  });

  it('tab-separated text fills the cells from the caret, like a spreadsheet', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    pasteData(e, { plain: 'x\ty\nz\tw' });
    expect(e.view.state.doc.childCount).toBe(1);
    const lines = e.doc.text.trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatch(/^\| x +\| y +\|$/);
    expect(lines[3]).toMatch(/^\| z +\| w +\|$/);
    inSync(e);
  });

  // Regression: the one-line rule ran only for content the editor converted itself; its own copies and HTML holding a
  // table went to ProseMirror's paste, which split the table.
  it.each([
    ['two paragraphs copied in the editor', 'Alpha one\n\nBeta two\n\n', ['one', 'Beta'], 'stagingone Beta', 3],
    ['a list copied in the editor', '- one\n- two\n\n', ['one', 'two'], 'stagingone two', 2],
  ] as const)('%s go into the cell as one line', (_name, before, [first, last], cell, blocks) => {
    e = open(before + TABLE);
    const from = caretAt(e.view, first, { before: true });
    const to = caretAt(e.view, last);
    const { dom, text } = e.view.serializeForClipboard(e.view.state.doc.slice(from, to));
    expect(dom.innerHTML).toContain('data-pm-slice');
    caretAt(e.view, 'staging');
    pasteData(e, { html: dom.innerHTML, plain: text });
    expect(e.view.state.doc.childCount).toBe(blocks);
    expect(e.doc.text).toMatch(new RegExp(`\\n\\| ${cell} +\\| s\\.example\\.com +\\|\\n\\| prod    \\| p\\.example\\.com \\|\\n$`));
    inSync(e);
  });

  it('HTML with a paragraph and a table goes into the cell as one line', () => {
    e = open(TABLE);
    caretAt(e.view, 'staging');
    pasteData(e, { html: '<p>Regions</p><table><tr><td>x</td><td>y</td></tr></table>', plain: 'Regions\nx\ty' });
    expect(e.view.state.doc.childCount).toBe(1);
    expect(rowAfter(e)).toMatch(/^\| stagingRegions x y +\| s\.example\.com +\|$/);
    inSync(e);
  });

  it('cells copied in the editor fill the cells from the caret', () => {
    e = open(TABLE);
    const doc = e.view.state.doc;
    const cell = (needle: string): number => doc.resolve(caretAt(e!.view, needle)).before();
    const { dom, text } = e.view.serializeForClipboard(CellSelection.create(doc, cell('staging'), cell('s.example.com')).content());
    caretAt(e.view, 'prod');
    pasteData(e, { html: dom.innerHTML, plain: text });
    expect(e.view.state.doc.childCount).toBe(1);
    expect(e.doc.text.trimEnd().split('\n')[3]).toMatch(/^\| staging +\| s\.example\.com +\|$/);
    inSync(e);
  });

  it('a pasted Markdown table fills the cells from the caret', () => {
    e = open(TABLE);
    caretAt(e.view, 'prod');
    pasteData(e, { plain: '| a | b |\n| --- | --- |\n| c | d |\n' });
    expect(e.view.state.doc.childCount).toBe(1);
    const lines = e.doc.text.trimEnd().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^\| Env +\| URL +\|$/);
    expect(lines[3]).toMatch(/^\| a +\| b +\|$/);
    expect(lines[4]).toMatch(/^\| c +\| d +\|$/);
    inSync(e);
  });
});
