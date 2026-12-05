import { afterEach, describe, expect, it } from 'vitest';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { caretAt, open, press, selectText, type, type Opened } from './helpers';

/**
 * Commands and input rules (FR-EDIT-04, FR-EDIT-05): each produces the Markdown of the repo style, the projection
 * stays in sync with the bytes, and undo restores the file byte for byte (FR-EDIT-15).
 */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

function inSync(o: Opened): void {
  assertProjectionInSync(o.doc.text, o.doc.projection);
  expect(o.view.state.doc).toBe(o.doc.projection.doc);
}

function undoAll(o: Opened): void {
  for (let i = 0; i < 50 && o.doc.canUndo; i++) o.editor.exec({ type: 'undo' });
}

const BASE = '# Title\n\nIntro *text* here.\n\n';

describe('input rules (FR-EDIT-04)', () => {
  const cases: [string, string, string][] = [
    ['# ', 'Heading', '# Heading'],
    ['## ', 'Sub', '## Sub'],
    ['- ', 'item', '- item'],
    ['* ', 'item', '- item'],
    ['1. ', 'first', '1. first'],
    ['3) ', 'third', '3. third'],
    ['> ', 'quoted', '> quoted'],
    ['- [ ] ', 'todo', '- [ ] todo'],
    ['- [x] ', 'done', '- [x] done'],
  ];
  for (const [trigger, text, expected] of cases) {
    it(`"${trigger}" converts and prints "${expected}"`, () => {
      e = open(`${BASE}Last`);
      caretAt(e.view, 'Last');
      press(e.view, 'Enter');
      type(e.view, trigger + text);
      // An empty task item has no GFM encoding (md-bridge writes "- [ ]"); the text typed into it leaves no
      // trailing space.
      expect(e.doc.text).toBe(`${BASE}Last\n\n${expected}`);
      inSync(e);
      undoAll(e);
      expect(e.doc.text).toBe(`${BASE}Last`);
      inSync(e);
    });
  }

  it('"```" + space makes a code block and opens no language when one is typed', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '```ts ');
    expect(e.view.state.selection.$from.parent.type.name).toBe('code_block');
    type(e.view, 'let a = 1;');
    expect(e.doc.text).toBe('Para\n\n```ts\nlet a = 1;\n```\n');
    inSync(e);
  });

  it('"```" + Enter makes a code block too', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '```bash');
    press(e.view, 'Enter');
    expect(e.view.state.selection.$from.parent.type.name).toBe('code_block');
    expect(e.view.state.selection.$from.parent.attrs['info']).toBe('bash');
  });

  it('"---" makes a thematic break in the repo style', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '---');
    expect(e.view.state.doc.child(1).type.name).toBe('horizontal_rule');
    type(e.view, 'After');
    expect(e.doc.text).toBe('Para\n\n---\n\nAfter\n');
    inSync(e);
  });

  // Regression: a `---` rule right under the `[!NOTE]` line of an alert made that line a setext heading: the alert
  // became a quote with the heading "[!NOTE]".
  it.each([
    ['> [!NOTE]\n> one\n', '> [!NOTE]\n>\n> ---\n'],
    ['> [!WARNING]\n> one\n>\n> two\n', '> [!WARNING]\n>\n> ---\n>\n> two\n'],
  ])('"---" as the first block of an alert keeps the alert: %j', (text, expected) => {
    e = open(text);
    selectText(e.view, 'one');
    type(e.view, '---');
    expect(e.view.state.doc.firstChild?.type.name).toBe('alert');
    expect(e.view.state.doc.firstChild?.firstChild?.type.name).toBe('horizontal_rule');
    expect(e.doc.text).toBe(expected);
    inSync(e);
  });

  it('**bold** and `code` become marks; the repo style decides the delimiter', () => {
    e = open('Para\n', { style: { bullet: '-', emphasis: '_', strong: '__', headingStyle: 'atx', lineWrap: 'preserve' } });
    caretAt(e.view, 'Para');
    type(e.view, ' **strong** and `x`');
    expect(e.doc.text).toBe('Para __strong__ and `x`\n');
    inSync(e);
    // The mark ended: typing continues unmarked.
    type(e.view, '!');
    expect(e.doc.text).toBe('Para __strong__ and `x`!\n');
  });

  it('Backspace right after a rule undoes it (keeps the typed text)', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '# ');
    expect(e.view.state.selection.$from.parent.type.name).toBe('heading');
    press(e.view, 'Backspace');
    expect(e.view.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(e.view.state.selection.$from.parent.textContent).toBe('# ');
  });

  it('does not fire inside code blocks', () => {
    e = open('```\nx\n```\n');
    const pos = 2;
    e.view.dispatch(e.view.state.tr.setSelection(e.view.state.selection.constructor === undefined ? e.view.state.selection : e.view.state.selection));
    void pos;
    caretAt(e.view, 'x');
    type(e.view, '\n# ');
    expect(e.doc.text).toBe('```\nx\n# \n```\n');
  });
});

describe('marks and block types', () => {
  it('toggles bold, italic, strike and code with the repo style', () => {
    e = open('Watch the deploy-staging job.\n');
    selectText(e.view, 'deploy-staging');
    e.editor.exec({ type: 'toggleMark', mark: 'bold' });
    expect(e.doc.text).toBe('Watch the **deploy-staging** job.\n');
    expect(e.editor.state.get().selection.marks.bold).toBe(true);
    e.editor.exec({ type: 'toggleMark', mark: 'bold' });
    expect(e.doc.text).toBe('Watch the deploy-staging job.\n');
    e.editor.exec({ type: 'toggleMark', mark: 'italic' });
    expect(e.doc.text).toBe('Watch the _deploy-staging_ job.\n');
    e.editor.exec({ type: 'toggleMark', mark: 'italic' });
    e.editor.exec({ type: 'toggleMark', mark: 'strike' });
    expect(e.doc.text).toBe('Watch the ~~deploy-staging~~ job.\n');
    e.editor.exec({ type: 'toggleMark', mark: 'strike' });
    e.editor.exec({ type: 'toggleMark', mark: 'code' });
    expect(e.doc.text).toBe('Watch the `deploy-staging` job.\n');
    inSync(e);
  });

  it('keyboard shortcuts Mod-B / Mod-I / Mod-E', () => {
    e = open('one two three\n');
    selectText(e.view, 'two');
    press(e.view, 'b', { mod: true });
    expect(e.doc.text).toBe('one **two** three\n');
    press(e.view, 'i', { mod: true });
    expect(e.doc.text).toBe('one **_two_** three\n');
  });

  it('sets block types and keeps the rest of the file', () => {
    e = open('# Title\n\nSome text.\n\nOther.\n');
    caretAt(e.view, 'Some');
    for (const [bt, md] of [
      ['heading2', '## Some text.'],
      ['heading3', '### Some text.'],
      ['paragraph', 'Some text.'],
      ['bulletList', '- Some text.'],
      ['orderedList', '1. Some text.'],
      ['taskList', '- [ ] Some text.'],
      ['bulletList', '- Some text.'],
      ['paragraph', 'Some text.'],
      ['quote', '> Some text.'],
      ['paragraph', 'Some text.'],
    ] as const) {
      e.editor.exec({ type: 'setBlockType', blockType: bt });
      expect(`${bt}: ${e.doc.text}`).toBe(`${bt}: # Title\n\n${md}\n\nOther.\n`);
      inSync(e);
      expect(e.editor.state.get().selection.blockType === bt || bt === 'taskList' || bt === 'paragraph').toBe(true);
    }
  });

  it('indents and outdents list items (Tab / Shift-Tab)', () => {
    e = open('- one\n- two\n');
    caretAt(e.view, 'two');
    press(e.view, 'Tab');
    expect(e.doc.text).toBe('- one\n  - two\n');
    press(e.view, 'Tab', { shift: true });
    expect(e.doc.text).toBe('- one\n- two\n');
    inSync(e);
  });

  it('Enter splits list items and an empty item leaves the list', () => {
    e = open('- one\n');
    caretAt(e.view, 'one');
    press(e.view, 'Enter');
    type(e.view, 'two');
    expect(e.doc.text).toBe('- one\n- two\n');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'after');
    expect(e.doc.text).toBe('- one\n- two\n\nafter\n');
    inSync(e);
    // A split never duplicates block ids.
    const ids: string[] = [];
    e.view.state.doc.descendants((n) => {
      const id = n.attrs['blockId'] as string | null;
      if (id) ids.push(id);
      return true;
    });
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a split task item is unchecked', () => {
    e = open('- [x] done\n');
    caretAt(e.view, 'done');
    press(e.view, 'Enter');
    type(e.view, 'next');
    // See the input-rule test: md-bridge keeps the space it wrote for the empty task item.
    expect(e.doc.text.replace(/ \n$/, '\n')).toBe('- [x] done\n- [ ] next\n');
  });

  // Regression (FR-EDIT-18): no key checked a task where the caret is (Tab indents it), so the checkbox needed the
  // mouse or a long walk with the browser's Tab.
  it('Mod-Enter checks and unchecks the task the caret is in (the innermost one), one undo step each', () => {
    e = open('- [ ] one\n- [ ] two\n  - [x] sub\n\nText\n');
    caretAt(e.view, 'two');
    expect(press(e.view, 'Enter', { mod: true })).toBe(true);
    expect(e.doc.text).toBe('- [ ] one\n- [x] two\n  - [x] sub\n\nText\n');
    inSync(e);
    caretAt(e.view, 'sub', { before: true });
    press(e.view, 'Enter', { mod: true });
    expect(e.doc.text).toBe('- [ ] one\n- [x] two\n  - [ ] sub\n\nText\n');
    caretAt(e.view, 'two');
    press(e.view, 'Enter', { mod: true });
    expect(e.doc.text).toBe('- [ ] one\n- [ ] two\n  - [ ] sub\n\nText\n');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('- [ ] one\n- [x] two\n  - [ ] sub\n\nText\n');
    // Outside a task, Mod-Enter still breaks the line.
    caretAt(e.view, 'Te');
    press(e.view, 'Enter', { mod: true });
    expect(e.doc.text).toBe('- [ ] one\n- [x] two\n  - [ ] sub\n\nTe\\\nxt\n');
    inSync(e);
  });

  // Regression: Mod-Enter checked the nearest task among the caret's ancestors, so in a plain sub-item or a table cell
  // inside a task it ticked that task instead of breaking the line.
  it('Mod-Enter in a plain sub-item of a task breaks the line and leaves the task as it is', () => {
    e = open('- [ ] parent\n  - child\n');
    caretAt(e.view, 'ch');
    expect(press(e.view, 'Enter', { mod: true })).toBe(true);
    expect(e.doc.text.startsWith('- [ ] parent\n')).toBe(true);
    expect(e.view.state.selection.$from.parent.textContent).toBe('child');
    expect(e.view.state.selection.$from.parent.childCount).toBe(3);
    inSync(e);
  });

  it('Mod-Enter in a table cell inside a task leaves the task as it is', () => {
    const text = '- [ ] parent\n\n  | a |\n  | - |\n  | x |\n';
    e = open(text);
    caretAt(e.view, 'x');
    expect(e.view.state.selection.$from.parent.type.name).toBe('table_cell');
    press(e.view, 'Enter', { mod: true });
    expect(e.doc.text).toBe(text);
  });

  // Regression: with a selected block (Esc from a code block selects it) Mod-Enter fell through to the hard break, which
  // replaced the block.
  it.each([
    ['Intro\n\n```\ncode\n```\n\nEnd\n', 'code_block'],
    ['Intro\n\n---\n\nEnd\n', 'horizontal_rule'],
    ['Intro\n\n![a](x.png)\n\nEnd\n', 'image'],
  ])('Mod-Enter on a selected %j exits below it and keeps it', (text, name) => {
    e = open(text);
    let at = -1;
    e.view.state.doc.descendants((n, pos) => {
      if (at < 0 && n.type.name === name) at = pos;
      return at < 0;
    });
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, at)));
    expect(press(e.view, 'Enter', { mod: true })).toBe(true);
    expect(e.doc.text).toBe(text);
    const $c = e.view.state.selection.$from;
    expect(e.view.state.selection.empty).toBe(true);
    expect($c.parent.type.name).toBe('paragraph');
    expect($c.parent.content.size).toBe(0);
    expect($c.index(0)).toBe(2);
    inSync(e);
    type(e.view, 'X');
    expect(e.doc.text).toBe(text.replace('\n\nEnd', '\n\nX\n\nEnd'));
    inSync(e);
  });

  it('Mod-Enter changes no task in a read-only editor', () => {
    e = open('- [ ] one\n', { options: { readOnly: true } });
    caretAt(e.view, 'one');
    const ev = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    e.view.dom.dispatchEvent(ev);
    expect(e.doc.text).toBe('- [ ] one\n');
  });

  it('links: set, edit and remove; a URL pasted over a selection links it', () => {
    e = open('See the guide.\n');
    selectText(e.view, 'guide');
    e.editor.exec({ type: 'setLink', href: '../guides/deploy.md' });
    expect(e.doc.text).toBe('See the [guide](../guides/deploy.md).\n');
    expect(e.editor.state.get().selection.marks.link).toBe(true);
    e.editor.exec({ type: 'setLink', href: null });
    expect(e.doc.text).toBe('See the guide.\n');
    caretAt(e.view, 'See ');
    e.editor.exec({ type: 'setLink', href: 'https://example.com', text: 'site' });
    expect(e.doc.text).toBe('See [site](https://example.com)the guide.\n');
    inSync(e);
  });

  it('keeps a reference link a reference link when its target does not change', () => {
    e = open('See [the guide][g].\n\n[g]: ./deploy.md\n');
    selectText(e.view, 'the guide');
    e.editor.exec({ type: 'setLink', href: './deploy.md' });
    expect(e.doc.text).toBe('See [the guide][g].\n\n[g]: ./deploy.md\n');
  });

  it('moves and deletes top-level blocks', () => {
    e = open('# A\n\nB para\n\nC para\n');
    caretAt(e.view, 'C para');
    press(e.view, 'ArrowUp', { alt: true });
    expect(e.doc.text).toBe('# A\n\nC para\n\nB para\n');
    inSync(e);
    const id = String(e.view.state.doc.child(0).attrs['blockId']);
    e.editor.exec({ type: 'moveBlock', blockId: id, toIndex: 2 });
    expect(e.doc.text).toBe('C para\n\nB para\n\n# A\n');
    e.editor.exec({ type: 'deleteBlock', blockId: String(e.view.state.doc.child(1).attrs['blockId']) });
    expect(e.doc.text).toBe('C para\n\n# A\n');
    undoAll(e);
    expect(e.doc.text).toBe('# A\n\nB para\n\nC para\n');
  });
});

describe('insert block (FR-EDIT-05)', () => {
  const expected: Record<string, string> = {
    h1: '# x',
    h2: '## x',
    h3: '### x',
    bullet: '- x',
    ordered: '1. x',
    task: '- [ ] x',
    quote: '> x',
    alert: '> [!NOTE]\n> x',
    details: '<details>',
    code: '```\nx\n```',
    math: '$$\nx\n$$',
  };
  for (const [item, md] of Object.entries(expected)) {
    it(`inserts ${item}`, () => {
      e = open('Para\n');
      caretAt(e.view, 'Para');
      e.editor.exec({ type: 'insertBlock', item: item as never });
      type(e.view, 'x');
      expect(e.doc.text.startsWith('Para\n\n')).toBe(true);
      expect(e.doc.text).toContain(md);
      inSync(e);
      undoAll(e);
      expect(e.doc.text).toBe('Para\n');
    });
  }

  it('inserts a table (GFM, header row) and a divider', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    e.editor.exec({ type: 'insertBlock', item: 'table' });
    expect(e.doc.text).toMatch(/^Para\n\n\| Column 1 \| Column 2 \|\n\| -+ \| -+ \|\n\|\s+\|\s+\|\n$/);
    inSync(e);
    e = (e.destroy(), open('Para\n'));
    caretAt(e.view, 'Para');
    e.editor.exec({ type: 'insertBlock', item: 'divider' });
    type(e.view, 'next');
    expect(e.doc.text).toBe('Para\n\n---\n\nnext\n');
  });

  it('inserts a Mermaid block from a starter template', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    e.editor.exec({ type: 'insertBlock', item: 'mermaid', template: 'sequence' });
    expect(e.doc.text).toContain('```mermaid\nsequenceDiagram\n');
    expect(e.view.state.doc.child(1).type.name).toBe('mermaid');
    inSync(e);
  });

  it('inserts an image through the host asset callback', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    e = open('Para\n', { host: { pickFiles: async () => [file] } });
    caretAt(e.view, 'Para');
    e.editor.exec({ type: 'insertBlock', item: 'image' });
    await new Promise((r) => setTimeout(r, 20));
    expect(e.host.inserted).toEqual(['shot.png']);
    expect(e.doc.text).toBe('Para![shot.png](assets/shot.png)\n');
  });

  it('inserts Markdown in the repo style (FR-EDIT-03)', () => {
    e = open('Para\n\nEnd\n', { style: { bullet: '*', emphasis: '_', strong: '**', headingStyle: 'atx', lineWrap: 'preserve' } });
    caretAt(e.view, 'Para');
    e.editor.exec({ type: 'insertMarkdown', markdown: '\n\n+ one\n+ *two*\n' });
    expect(e.doc.text).toBe('Para\n\n* one\n* _two_\n\nEnd\n');
    inSync(e);
  });
});

describe('list editing (FR-EDIT-04)', () => {
  // Regression: the nested list copied the outer list's start (3), and CommonMark lets only a list starting at 1
  // interrupt a paragraph, so "   3. Configure" was a lazy continuation line of "Install".
  it.each([
    ['3. Install\n4. Configure\n5. Deploy\n', 'Configure', '3. Install\n   1. Configure\n5. Deploy\n'],
    ['10. a\n11. b\n12. c\n', 'b', '10. a\n    1. b\n12. c\n'],
    ['2) a\n3) b\n', 'b', '2) a\n   1) b\n'],
  ])('Tab nests an item of an ordered list that does not start at 1 under the item above: %j', (text, item, expected) => {
    e = open(text);
    caretAt(e.view, item);
    press(e.view, 'Tab');
    expect(e.doc.text).toBe(expected);
    const outer = e.view.state.doc.child(0);
    expect(outer.childCount).toBe(text.trimEnd().split('\n').length - 1);
    expect(outer.child(0).child(0).textContent).toBe(text.split('\n')[0]!.replace(/^\d+[.)] /, ''));
    inSync(e);
  });

  it.each([
    ['1. Install\n2. Configure\n3. Deploy\n', 'Install', '1. Install\n\nNote\n\n2. Configure\n3. Deploy\n'],
    ['3. a\n4. b\n5. c\n', 'a', '3. a\n\nNote\n\n4. b\n5. c\n'],
    ['- a\n- b\n- c\n', 'a', '- a\n\nNote\n\n- b\n- c\n'],
  ])('a paragraph inserted between list items keeps the rest of the list as it was: %j', (text, item, expected) => {
    e = open(text);
    caretAt(e.view, item);
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'Note');
    expect(e.doc.text).toBe(expected);
    inSync(e);
  });

  // Regression: only a top-level list got its own marker back once text separated it from the first part; in a quote or
  // a nested list the untouched rest kept the other marker (`> 2) b`, `  * y`).
  it.each([
    ['> 1. a\n> 2. b\n> 3. c\n', 'a', '> 2. b\n> 3. c\n'],
    ['> - a\n> - b\n> - c\n', 'a', '> - b\n> - c\n'],
    ['- a\n  - x\n  - y\n  - z\n- b\n', 'x', '- a\n  - x\n\n  Note\n  - y\n  - z\n- b\n'],
    ['- a\n  1. x\n  2. y\n  3. z\n', 'x', '- a\n  1. x\n\n  Note\n\n  2. y\n  3. z\n'],
  ])('a paragraph typed between list items in a quote or a nested list keeps the rest as written: %j', (text, item, rest) => {
    e = open(text);
    caretAt(e.view, item);
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'Note');
    expect(e.doc.text).toContain(rest);
    inSync(e);
    // The text deleted again: the rest keeps apart from the first part once more.
    const at = e.view.state.selection.from;
    e.view.dispatch(e.view.state.tr.delete(at - 4, at));
    const lists = (e.doc.text.match(/^[> ]*(?:[-*+]|\d+[.)]) /gm) ?? []).length;
    expect(lists).toBe(text.trimEnd().split('\n').length);
    expect(e.view.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(e.view.state.selection.$from.parent.content.size).toBe(0);
    inSync(e);
  });

  // Regression: once the rest of the list had its own marker back, deleting the text typed between the two parts let
  // them touch with the same marker; nothing gave the rest another one (only a new list got one), so they merged into
  // one list, the empty paragraph was gone and the next text went into the last item.
  it.each([
    ['- a\n- b\n- c\n', '- a\n\nM\n\n- b\n- c\n'],
    ['1. a\n2. b\n3. c\n', '1. a\n\nM\n\n2. b\n3. c\n'],
  ])('typing, deleting and typing again between two parts of a list keeps them apart: %j', (text, expected) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'N');
    // Deleting a character is the browser's (no key binding): as its DOM change arrives.
    const at = e.view.state.selection.from;
    e.view.dispatch(e.view.state.tr.delete(at - 1, at));
    expect(e.view.state.doc.childCount).toBe(3);
    expect(e.view.state.selection.$from.parent.type.name).toBe('paragraph');
    inSync(e);
    type(e.view, 'M');
    expect(e.doc.text).toBe(expected);
    inSync(e);
  });

  // Regression: the rest of a nested ordered list numbers on (start 2) and was written right under the typed paragraph;
  // CommonMark lets only a list starting at 1 interrupt a paragraph, so its items became text of that paragraph, and the
  // correction put the caret at the end of the list, so the rest of the word went into another item.
  it.each([
    ['- a\n  1. x\n  2. y\n  3. z\n', ['a', 'x', 'Note', 'y', 'z']],
    ['1. a\n   1. x\n   2. y\n   3. z\n2. b\n', ['a', 'x', 'Note', 'y', 'z', 'b']],
    ['- a\n  - x\n  - y\n  - z\n- b\n', ['a', 'x', 'Note', 'y', 'z', 'b']],
  ])('a paragraph typed between nested list items keeps the items after it and the caret: %j', (text, paras) => {
    e = open(text);
    caretAt(e.view, 'x');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'Note');
    const got: string[] = [];
    e.view.state.doc.descendants((n) => {
      if (n.type.name === 'paragraph') got.push(n.textContent);
      return true;
    });
    expect(got).toEqual(paras);
    expect(e.view.state.selection.$from.parent.textContent).toBe('Note');
    inSync(e);
  });

  it('the rest of an ordered list split by Shift-Tab or "Turn into paragraph" numbers on from the items in front', () => {
    for (const lift of [() => press(e!.view, 'Tab', { shift: true }), () => e!.editor.exec({ type: 'setBlockType', blockType: 'paragraph' })]) {
      e = open('3. a\n4. b\n5. c\n6. d\n');
      caretAt(e.view, 'b');
      lift();
      expect(e.doc.text).toBe('3. a\n\nb\n\n4. c\n5. d\n');
      inSync(e);
      e.destroy();
      e = null;
    }
  });

  // Regression: the new item below took the text and was always unchecked, so the done task became open and the new
  // empty task above it done.
  it('Enter at the start of a checked task adds an open task above it; the task stays done', () => {
    e = open('- [x] Write the docs\n- [ ] Review\n');
    caretAt(e.view, 'Write', { before: true });
    press(e.view, 'Enter');
    const list = e.view.state.doc.child(0);
    expect(list.childCount).toBe(3);
    expect([0, 1, 2].map((i) => [list.child(i).attrs['checked'], list.child(i).textContent])).toEqual([
      [false, ''],
      [true, 'Write the docs'],
      [false, 'Review'],
    ]);
    // The caret stays in front of the text it was in front of; the user goes up to the new task to type it.
    expect(e.view.state.selection.$from.parent.textContent).toBe('Write the docs');
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, 3)));
    type(e.view, 'Plan');
    expect(e.doc.text).toBe('- [ ] Plan\n- [x] Write the docs\n- [ ] Review\n');
    inSync(e);
  });

  // Regression: the sub-task followed the emptied task's `- [ ] ` on its line and became its text ("- [x] Build"), so the
  // sub-task was gone and the next typing landed at the end of another item.
  it.each([
    ['- [ ] Ship\n  - [x] Build\n- [ ] Announce\n', '- [ ]\n  - [x] Build\n- [ ] Announce\n'],
    ['- [x] Ship\n  - [ ] Build\n  - [ ] Test\n', '- [x]\n  - [ ] Build\n  - [ ] Test\n'],
    ['- [ ] Ship\n  ```sh\n  make\n  ```\n- [ ] Announce\n', '- [ ]\n  ```sh\n  make\n  ```\n- [ ] Announce\n'],
    ['- [ ] Ship\n  - [x] Build\n- [ ] Announce\n\n  more\n', '- [ ]\n  - [x] Build\n- [ ] Announce\n\n  more\n'],
    ['> - [ ] Ship\n>   - [x] Build\n', '> - [ ]\n>   - [x] Build\n'],
  ])('clearing the text of a task in front of a sub-task or block keeps them apart: %j', (text, cleared) => {
    e = open(text);
    selectText(e.view, 'Ship');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(cleared);
    expect(e.view.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(e.view.state.selection.$from.parent.content.size).toBe(0);
    inSync(e);
    type(e.view, 'Release');
    expect(e.doc.text).toBe(text.replace('Ship', 'Release'));
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
  });

  // Regression: an empty first sub-item has no encoding on the line after the item's text ("  - " is a setext underline,
  // "   1. " more text of the paragraph), so the item's text became a heading or "a 1.". The sub-list gets a blank line
  // in front of it instead (the list becomes loose, a correction), which goes again once the sub-item has text.
  function paragraphs(o: Opened): string[] {
    const got: string[] = [];
    o.view.state.doc.descendants((n) => {
      if (n.type.name === 'heading') got.push('#' + n.textContent);
      if (n.type.name === 'paragraph') got.push(n.textContent);
      return true;
    });
    return got;
  }

  it.each([
    ['- a\n', '- a\n  - sub\n', ['a', 'sub']],
    ['1. a\n', '1. a\n   1. sub\n', ['a', 'sub']],
    ['- a\n- z\n', '- a\n  - sub\n- z\n', ['a', 'sub', 'z']],
  ])('Enter then Tab starts a sub-item and the item keeps its text: %j', (text, expected, paras) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Tab');
    expect(paragraphs(e)).toEqual([...paras.slice(0, 1), '', ...paras.slice(2)]);
    type(e.view, 'sub');
    expect(e.doc.text).toBe(expected);
    expect(paragraphs(e)).toEqual(paras);
    inSync(e);
  });

  it.each([
    ['- a\n  - s\n  - t\n', '- a\n  - new\n  - s\n  - t\n'],
    ['1. a\n   1. s\n   2. t\n', '1. a\n   1. new\n   2. s\n   2. t\n'],
  ])('Enter at the start of the first sub-item adds a sub-item above it: %j', (text, expected) => {
    e = open(text);
    caretAt(e.view, 's', { before: true });
    press(e.view, 'Enter');
    expect(paragraphs(e)).toEqual(['a', '', 's', 't']);
    expect(e.view.state.selection.$from.parent.textContent).toBe('s');
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, e.view.state.selection.from - 4)));
    type(e.view, 'new');
    expect(e.doc.text).toBe(expected);
    expect(paragraphs(e)).toEqual(['a', 'new', 's', 't']);
    inSync(e);
  });

  // Regression: an empty item cannot interrupt the `[!NOTE]` line of an alert, so its `- ` made that line a setext
  // heading: the alert became a quote with the heading "[!NOTE]", the new item was gone, and the next typing went into
  // the last item. The blank line written for the empty item goes again once it has text.
  it.each([
    ['> [!NOTE]\n> - one\n> - two\n', '> [!NOTE]\n> - new\n> - one\n> - two\n'],
    ['> [!TIP]\n> 1. one\n> 2. two\n', '> [!TIP]\n> 1. new\n> 2. one\n> 2. two\n'],
  ])('Enter at the start of the first item of a list in an alert adds an item above it: %j', (text, expected) => {
    e = open(text);
    caretAt(e.view, 'one', { before: true });
    press(e.view, 'Enter');
    expect(e.view.state.doc.firstChild?.type.name).toBe('alert');
    expect(paragraphs(e)).toEqual(['', 'one', 'two']);
    expect(e.view.state.selection.$from.parent.textContent).toBe('one');
    inSync(e);
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, e.view.state.selection.from - 4)));
    type(e.view, 'new');
    expect(e.doc.text).toBe(expected);
    expect(e.view.state.doc.firstChild?.type.name).toBe('alert');
    inSync(e);
  });

  // Regression: the blank line written in front of a list whose first item was emptied (an empty item cannot follow the
  // `[!NOTE]` line or a paragraph on the next line) stayed once the item had text again, a change the user did not make.
  // A blank line the user wrote there stays.
  it.each([
    ['> [!NOTE]\n> - one\n> - two\n', '> [!NOTE]\n>\n> - \n> - two\n', '> [!NOTE]\n> - x\n> - two\n'],
    ['Steps:\n- one\n- two\n', 'Steps:\n\n- \n- two\n', 'Steps:\n- x\n- two\n'],
    ['> Steps:\n> - one\n> - two\n', '> Steps:\n>\n> - \n> - two\n', '> Steps:\n> - x\n> - two\n'],
    ['> [!NOTE]\n>\n> - one\n> - two\n', '> [!NOTE]\n>\n> - \n> - two\n', '> [!NOTE]\n>\n> - x\n> - two\n'],
    ['Steps:\n\n- one\n- two\n', 'Steps:\n\n- \n- two\n', 'Steps:\n\n- x\n- two\n'],
  ])('the text of the first item of %j cleared and typed again gives the lines back as they were', (text, cleared, typed) => {
    e = open(text);
    selectText(e.view, 'one');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(cleared);
    inSync(e);
    type(e.view, 'x');
    expect(e.doc.text).toBe(typed);
    inSync(e);
  });

  it.each([
    ['- a\n  - s\n  - t\n', '- a\n  - x\n  - t\n'],
    ['1. a\n   1. s\n   2. t\n', '1. a\n   1. x\n   2. t\n'],
  ])('deleting the text of the first sub-item keeps the item and its text: %j', (text, expected) => {
    e = open(text);
    caretAt(e.view, 's');
    const at = e.view.state.selection.from;
    e.view.dispatch(e.view.state.tr.delete(at - 1, at));
    expect(paragraphs(e)).toEqual(['a', '', 't']);
    type(e.view, 'x');
    expect(e.doc.text).toBe(expected);
    expect(paragraphs(e)).toEqual(['a', 'x', 't']);
    inSync(e);
  });

  // Regression: the blank line written in front of a sub-list that could not follow the item's text (an empty first
  // sub-item, a paragraph after a sub-list) made the list loose for good: it stayed when it was no longer needed, and
  // every later reprint wrote blank lines between the untouched items too, so edits that undo each other changed the
  // file and how its items render.
  const tights = (o: Opened): boolean[] => {
    const out: boolean[] = [];
    o.view.state.doc.descendants((n) => {
      if (n.type.name === 'bullet_list' || n.type.name === 'ordered_list') out.push(n.attrs['tight'] as boolean);
      return true;
    });
    return out;
  };
  const deleteBack = (o: Opened): void => {
    const at = o.view.state.selection.from;
    o.view.dispatch(o.view.state.tr.delete(at - 1, at));
  };
  /** The top-level blocks, lists with their item count and `tight`. */
  const topBlocks = (o: Opened): string[] => {
    const out: string[] = [];
    o.view.state.doc.forEach((n) => {
      const list = n.type.name === 'bullet_list' || n.type.name === 'ordered_list';
      out.push(list ? `${n.type.name}(${n.childCount}${n.attrs['tight'] ? '' : ', loose'})` : n.type.name);
    });
    return out;
  };

  it.each([
    ['- a\n- b\n', 'Shift-Tab'],
    ['1. a\n2. b\n', 'Shift-Tab'],
    ['- a\n', 'Shift-Tab'],
    ['- a\n- b\n', 'Backspace'],
    ['1. a\n2. b\n', 'Backspace'],
  ])('a sub-item started with Enter and Tab and taken back gives the list back: %j (%s)', (text, how) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    const item = e.doc.text;
    press(e.view, 'Tab');
    press(e.view, how === 'Shift-Tab' ? 'Tab' : 'Backspace', how === 'Shift-Tab' ? { shift: true } : undefined);
    expect(e.doc.text).toBe(item);
    expect(tights(e)).toEqual([true]);
    inSync(e);
    // Backspace in the empty item ends the list there, as Enter in it does; the next one goes back to the item.
    press(e.view, 'Backspace');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([true]);
    inSync(e);
  });

  it.each([
    ['- a\n  - s\n  - t\n', 's'],
    ['1. a\n   1. s\n   2. t\n', 's'],
    ['- Install\n  - npm\n  - pnpm\n- Run\n', 'npm'],
    ['> - u\n>   - v\n', 'v'],
  ])('the text of the first sub-item deleted and typed again gives the list back: %j', (text, word) => {
    e = open(text);
    caretAt(e.view, word);
    for (let i = 0; i < word.length; i++) deleteBack(e);
    inSync(e);
    type(e.view, word);
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([true, true]);
    inSync(e);
  });

  // Regression: undo and redo (or reopening the page) brought the bytes back projected from the text, where the list
  // was loose as written for good: the blank line stayed once the sub-item had text again, and new items got one too.
  it.each([
    ['- a\n  - s\n- b\n', 's', '- a\n\n  - \n- b\n'],
    ['1. a\n   1. s\n2. b\n', 's', '1. a\n\n   1. \n2. b\n'],
  ])('a first sub-item deleted, undone, redone and typed again gives the list back: %j', (text, word, cleared) => {
    e = open(text);
    selectText(e.view, word);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(cleared);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(text);
    e.editor.exec({ type: 'redo' });
    expect(e.doc.text).toBe(cleared);
    inSync(e);
    let empty = -1;
    e.view.state.doc.descendants((n, pos) => {
      if (empty < 0 && n.type.name === 'paragraph' && n.content.size === 0) empty = pos + 1;
      return empty < 0;
    });
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, empty)));
    type(e.view, word);
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([true, true]);
    inSync(e);
  });

  it('Backspace at the start of a first sub-item after a new empty one writes no blank lines between the other items', () => {
    e = open('- a\n  - s\n  - t\n- b\n');
    caretAt(e.view, 's', { before: true });
    press(e.view, 'Enter');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n\n  - \n- s\n  - t\n- b\n');
    inSync(e);
    // The blank line goes with the empty sub-item that needs it.
    let empty = -1;
    e.view.state.doc.descendants((n, pos) => {
      if (empty < 0 && n.type.name === 'paragraph' && n.content.size === 0) empty = pos + 1;
      return empty < 0;
    });
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, empty)));
    type(e.view, 'r');
    expect(e.doc.text).toBe('- a\n  - r\n- s\n  - t\n- b\n');
    inSync(e);
  });

  it.each([
    ['- a\n  1. x\n  2. y\n  3. z\n', '- a\n  1. x\n  2) y\n  3) z\n'],
    ['- a\n  - x\n  - y\n  - z\n- b\n', '- a\n  - x\n  * y\n  * z\n- b\n'],
  ])('a paragraph typed between nested items and deleted again leaves the items as they were: %j', (text, split) => {
    e = open(text);
    caretAt(e.view, 'x');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, 'N');
    deleteBack(e);
    expect(e.doc.text).toBe(split);
    inSync(e);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([true, true]);
    inSync(e);
  });

  // Regression: after Enter twice in a list, Backspace wrapped the empty line into a new item of the list before it
  // (ProseMirror's deleteBarrier) and the next Backspace lifted that item out again, so the two states alternated, the
  // user never got back to the list, and each press rewrote the markers of the untouched items.
  it.each([
    ['- a\n- b\n- c\n', '- a\n\n* b\n* c\n'],
    ['1. a\n2. b\n3. c\n', '1. a\n\n2) b\n3) c\n'],
    ['> - a\n> - b\n> - c\n', '> - a\n> * b\n> * c\n'],
    ['- a\n', '- a\n'],
  ])('Backspace on the empty line that Enter twice left after an item goes back to the end of the item: %j', (text, left) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(left);
    expect(press(e.view, 'Backspace')).toBe(true);
    expect(e.doc.text).toBe(text);
    inSync(e);
    type(e.view, 'X');
    expect(e.doc.text).toBe(text.replace('a', 'aX'));
    inSync(e);
  });

  // Regression: the rest of the list was numbered anew when Backspace joined it again, so all-ones and other numbers the
  // user wrote were rewritten.
  it.each([
    ['1. a\n1. b\n1. c\n', '1. a\n\n2) b\n1) c\n'],
    ['3. a\n4. b\n7. c\n', '3. a\n\n4) b\n7) c\n'],
    ['> 1. a\n> 1. b\n> 1. c\n', '> 1. a\n> 2) b\n> 1) c\n'],
  ])('Enter twice and Backspace in the ordered list %j keep its numbers as written', (text, left) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(left);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    inSync(e);
  });

  it('Backspace on an empty line after a list and before another kind of list keeps both lists', () => {
    e = open('- a\n\n1. b\n');
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe('- a\n\n1. b\n');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n\n1. b\n');
    expect(e.view.state.doc.childCount).toBe(2);
    type(e.view, 'X');
    expect(e.doc.text).toBe('- aX\n\n1. b\n');
    inSync(e);
  });

  // Regression: a loose list printed tight because its blank lines could not be written (the one item left by Enter
  // twice, an item whose paragraph was emptied) was taken as the user's tight list. Backspace then joined the lists into
  // a tight one, and the text typed into the emptied item came back without the blank line, so the untouched items lost
  // their blank lines and the list rendered tight.
  it.each([
    ['- a\n\n- b\n\n- c\n', '- a\n\n* b\n\n* c\n'],
    ['1. a\n\n2. b\n\n3. c\n', '1. a\n\n2) b\n\n3) c\n'],
    ['> - a\n>\n> - b\n>\n> - c\n', '> - a\n> * b\n>\n> * c\n'],
  ])('Backspace after Enter twice in a loose list gives the loose list back: %j', (text, left) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(left);
    expect(e.view.state.selection.$from.parent.content.size).toBe(0);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([false]);
    inSync(e);
    type(e.view, 'X');
    expect(e.doc.text).toBe(text.replace('a', 'aX'));
    inSync(e);
  });

  // Regression: in a list loose only by a blank line inside an item, the items that joined it again (and new ones) got
  // a blank line in front of them, which the user's items do not have.
  it('Backspace after Enter twice in a list loose by a blank line inside an item gives its items back as written', () => {
    const text = '- a\n\n  more\n- b\n- c\n';
    e = open(text);
    caretAt(e.view, 'b');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    expect(tights(e)).toEqual([false]);
    inSync(e);
    caretAt(e.view, 'c');
    press(e.view, 'Enter');
    type(e.view, 'd');
    expect(e.doc.text).toBe(text + '- d\n');
    inSync(e);
  });

  // Regression: Enter at the start of an item's second paragraph wrote the new item without the blank line that had
  // been between the two paragraphs: the list, loose only by that line, was printed tight (`forcedTight`), and its
  // untouched items lost the spacing they rendered with.
  it.each([
    ['- a\n\n  more\n- b\n- c\n', '- a\n\n- more\n- b\n- c\n'],
    ['1. a\n\n   more\n2. b\n', '1. a\n\n2. more\n2. b\n'],
    ['> - a\n>\n>   more\n> - b\n', '> - a\n>\n> - more\n> - b\n'],
  ])('Enter at the start of the second paragraph of an item keeps a list loose by it loose: %j', (text, expected) => {
    e = open(text);
    caretAt(e.view, 'more', { before: true });
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(expected);
    expect(tights(e)).toEqual([false]);
    const forced: unknown[] = [];
    e.view.state.doc.descendants((n) => {
      if (n.type.name === 'bullet_list' || n.type.name === 'ordered_list') forced.push(n.attrs['forcedTight']);
      return true;
    });
    expect(forced).toEqual([false]);
    inSync(e);
  });

  // Regression: Backspace joined any list of the same kind after the empty line, also a list of its own (another
  // marker is another list in Markdown, and the editor writes such pairs itself): the user's two lists were merged for
  // good and the markers of the second one rewritten.
  it.each([
    ['- a\n\n* b\n', 'a'],
    ['1. a\n\n1) b\n', 'a'],
    ['- a\n- b\n\n* c\n', 'b'],
  ])('Backspace on the empty line that Enter twice left between two lists keeps them apart: %j', (text, needle) => {
    e = open(text);
    caretAt(e.view, needle);
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(text);
    expect(press(e.view, 'Backspace')).toBe(true);
    expect(e.doc.text).toBe(text);
    expect(e.view.state.doc.childCount).toBe(2);
    inSync(e);
    type(e.view, 'X');
    expect(e.doc.text).toBe(text.replace(needle, needle + 'X'));
    inSync(e);
  });

  // Regression: in a quote a list's bytes run on to the line of the block after it, and once the empty line between
  // them was deleted, that block got a line of its own after them: a stray `> ` line was left.
  it.each([
    ['> - a\n> - b\n>\n> Para\n>\n> 1. q\n', 'Para', '> - a\n> - b\n>\n> 1. q\n'],
    ['> [!NOTE]\n> - a\n>\n> Para\n>\n> 1. q\n', 'Para', '> [!NOTE]\n> - a\n>\n> 1. q\n'],
  ])('deleting an emptied paragraph between two lists in a quote leaves no empty line: %j', (text, word, left) => {
    e = open(text);
    selectText(e.view, word);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(left);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(left);
    inSync(e);
    type(e.view, 'X');
    // The caret is at the end of the list's last item.
    expect(e.doc.text).toBe(left.replace('\n>\n> 1. q', 'X\n>\n> 1. q'));
    inSync(e);
  });

  // Regression: in a quote or alert Enter twice and Backspace left one more `> ` line in front of the paragraph after the
  // list each time (only the top-level case kept the bytes).
  it.each([['> - a\n> - b\n>\n> p\n'], ['> [!NOTE]\n> - a\n> - b\n>\n> After the list.\n'], ['> 1. a\n> 2. b\n>\n> p\n']])(
    'Enter twice and Backspace in a list in a quote with a paragraph after it change nothing: %j',
    (text) => {
      e = open(text);
      for (let round = 0; round < 3; round++) {
        caretAt(e.view, 'a');
        press(e.view, 'Enter');
        press(e.view, 'Enter');
        inSync(e);
        press(e.view, 'Backspace');
        expect(e.doc.text).toBe(text);
        inSync(e);
      }
    },
  );

  it('Backspace on the empty line that Enter twice left between two lists in a quote keeps them as they were', () => {
    const text = '> - a\n>\n> * b\n';
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(text);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    inSync(e);
    type(e.view, 'X');
    expect(e.doc.text).toBe('> - aX\n>\n> * b\n');
    inSync(e);
  });

  it('Backspace joins the parts of a list that Shift-Tab split, once the line between them is empty', () => {
    e = open('- a\n- b\n- c\n');
    caretAt(e.view, 'b');
    press(e.view, 'Tab', { shift: true });
    expect(e.doc.text).toBe('- a\n\nb\n\n- c\n');
    deleteBack(e);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n- c\n');
    inSync(e);
  });

  it.each([
    ['- Install:\n\n  ```sh\n  npm i\n  ```\n- Run it\n', 'Install:', 'Setup:', '- ```sh\n  npm i\n  ```\n- Run it\n'],
    ['1. a\n\n   > note\n2. b\n3. c\n', 'a', 'z', '1. > note\n2. b\n3. c\n'],
    ['- x\n\n  # H\n- y\n', 'x', 'z', '- # H\n- y\n'],
    ['- x\n\n  - s\n- y\n', 'x', 'z', '- - s\n- y\n'],
    ['> - x\n>\n>   ```\n>   c\n>   ```\n> - y\n', 'x', 'z', '> - ```\n>   c\n>   ```\n> - y\n'],
  ])('the text of an item cleared and typed again gives its blank line back: %j', (text, word, repl, cleared) => {
    e = open(text);
    selectText(e.view, word);
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(cleared);
    inSync(e);
    type(e.view, repl);
    expect(e.doc.text).toBe(text.replace(word, repl));
    expect(tights(e)[0]).toBe(false);
    inSync(e);
  });

  // Regression: an edit of the items of the rest of a list split by Enter twice printed it with its own marker again,
  // the empty line between the two parts had no bytes, and the two parts merged into one loose list.
  it.each([
    ['Enter at the end of c, then d', '- a\n\n* b\n* c\n* d\n', 3],
    ['Tab on c', '- a\n\n* b\n  - c\n', 1],
    ['Enter at the start of b', '- a\n\n* \n* b\n* c\n', 3],
  ])('an item edit in the rest of a list split by Enter twice keeps the two parts apart: %s', (how, expected, items) => {
    e = open('- a\n- b\n- c\n');
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe('- a\n\n* b\n* c\n');
    if (how === 'Tab on c') {
      caretAt(e.view, 'c');
      press(e.view, 'Tab');
    } else if (how === 'Enter at the start of b') {
      caretAt(e.view, 'b', { before: true });
      press(e.view, 'Enter');
    } else {
      caretAt(e.view, 'c');
      press(e.view, 'Enter');
      type(e.view, 'd');
    }
    expect(e.doc.text).toBe(expected);
    expect(topBlocks(e)).toEqual(['bullet_list(1)', 'paragraph', `bullet_list(${items})`]);
    inSync(e);
  });

  it.each([['the checkbox'], ['Mod-Enter']])('checking the first task of the rest of a task list split by Enter twice keeps the parts apart (%s)', (how) => {
    e = open('- [ ] a\n- [ ] b\n- [ ] c\n');
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe('- [ ] a\n\n* [ ] b\n* [ ] c\n');
    if (how === 'Mod-Enter') {
      caretAt(e.view, 'b');
      press(e.view, 'Enter', { mod: true });
    } else {
      const box = e.parent.querySelectorAll('input[type="checkbox"]')[1] as HTMLInputElement;
      box.checked = true;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    expect(e.doc.text).toBe('- [ ] a\n\n* [x] b\n* [ ] c\n');
    expect(topBlocks(e)).toEqual(['bullet_list(1)', 'paragraph', 'bullet_list(2)']);
    inSync(e);
  });

  // Regression: the other marker was picked from the blocks printed around the list only, so it could be the marker of
  // the list after it: `* s` before `* t` merged in the bytes, and the editor was out of sync with them.
  it('deleting the text of a paragraph between a list and the parts of a split list keeps all three lists', () => {
    e = open('- a\n\nNote\n\n- s\n- t\n');
    caretAt(e.view, 's');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe('- a\n\nNote\n\n- s\n\n* t\n');
    selectText(e.view, 'Note');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n\n+ s\n\n* t\n');
    expect(topBlocks(e)).toEqual(['bullet_list(1)', 'paragraph', 'bullet_list(1)', 'paragraph', 'bullet_list(1)']);
    inSync(e);
    type(e.view, 'N');
    expect(e.doc.text).toBe('- a\n\nN\n\n- s\n\n* t\n');
    inSync(e);
  });

  it.each([
    ['- a\n\nP\n\n- s\n\n* b\n', '- a\n\n+ s\n\n* b\n'],
    ['- a\n\nP\n\n- s\n* b\n', '- a\n\n+ s\n* b\n'],
    ['1. a\n\nP\n\n1. s\n\n1) b\n', '1) a\n\n1. s\n\n1) b\n'],
  ])('clearing the paragraph between two lists of %j keeps the list after them apart', (text, expected) => {
    e = open(text);
    selectText(e.view, 'P');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(expected);
    inSync(e);
  });

  // Regression: in a quote, alert or list item the other marker of a list was picked against the list before it only,
  // so the user's untouched list after it (`* c`) was given another marker to stay apart.
  it.each([
    ['> - a\n> - b\n>\n> * c\n', '> - a\n>\n> + b\n>\n> * c\n', '> - a\n>\n> x\n>\n> - b\n>\n> * c\n'],
    ['> [!NOTE]\n> - a\n> - b\n>\n> * c\n', '> [!NOTE]\n> - a\n>\n> + b\n>\n> * c\n', '> [!NOTE]\n> - a\n>\n> x\n>\n> - b\n>\n> * c\n'],
    // Ordered lists have two delimiters: the edited list in front takes the other one, as at the top level.
    ['> 1. a\n> 2. b\n>\n> 1) c\n', '> 1) a\n>\n> 2. b\n>\n> 1) c\n', '> 1. a\n>\n> x\n>\n> 2. b\n>\n> 1) c\n'],
  ])('Enter twice in a list of %j keeps the marker of the list after it', (text, split, typed) => {
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(split);
    inSync(e);
    type(e.view, 'x');
    expect(e.doc.text).toBe(typed);
    inSync(e);
  });

  it.each([
    ['> - a\n>\n> P\n>\n> - s\n>\n> * t\n', '> - a\n>\n> + s\n>\n> * t\n'],
    ['- x\n  - a\n\n  P\n\n  - s\n\n  * t\n', '- x\n  - a\n\n  + s\n\n  * t\n'],
  ])('clearing the paragraph between two lists in a container of %j keeps the marker of the list after them', (text, expected) => {
    e = open(text);
    selectText(e.view, 'P');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(expected);
    inSync(e);
    type(e.view, 'P');
    expect(e.doc.text).toBe(text);
    inSync(e);
  });

  // Regression: in a quote or alert these list prints did not validate, and the whole quote or alert was printed again
  // without its bytes: the table's delimiter row, the numbers, the lazy line and the blank line between the lists that
  // the user had not touched changed.
  it.each([
    ['> | a | b |\n> |---|:-:|\n>\n> * c\n>   - d\n>\n> p\n', '> | a | b |\n> |---|:-:|\n>\n> * \n> * c\n>   - d\n>\n> p\n'],
    ['> 1. one\n> 1. two\n>\n> * c\n>   - d\n>\n> p\n', '> 1. one\n> 1. two\n>\n> * \n> * c\n>   - d\n>\n> p\n'],
    ['> [!NOTE]\n> Intro\nlazy\n>\n> - a\n>\n> * c\n>   - d\n>\n> p\n', '> [!NOTE]\n> Intro\nlazy\n>\n> - a\n>\n> * \n> * c\n>   - d\n>\n> p\n'],
    ['> - a\n>\n> * c\n>   - d\n>\n> p\n', '> - a\n>\n> * \n> * c\n>   - d\n>\n> p\n'],
  ])('Enter at the start of an item in %j leaves the rest of the quote as it is', (text, expected) => {
    e = open(text);
    caretAt(e.view, 'c', { before: true });
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(expected);
    inSync(e);
  });

  it.each([
    ['> - a\n>\n> * c\n>   - d\n>\n> p\n', '> - a\n>\n> * c\n>   - d\n> * \n>\n> p\n', '> - a\n>\n> * c\n>   - d\n> * e\n>\n> p\n'],
    [
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n>\n> p\n',
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n> - \n>\n> p\n',
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n> - e\n>\n> p\n',
    ],
  ])('Enter twice after the last sub-item in %j and typing leave the rest of the quote as it is', (text, lifted, typed) => {
    e = open(text);
    caretAt(e.view, 'd');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(lifted);
    inSync(e);
    type(e.view, 'e');
    expect(e.doc.text).toBe(typed);
    inSync(e);
  });

  // Regression: the note of the last Enter twice survived its undo (undo reaches the view as a bridge transaction, which
  // kept it), so a later Backspace on an empty line at the same place joined two lists of their own.
  it.each([['undo'], ['a Source edit']])('Backspace keeps two lists apart after an Enter twice that was taken back by %s', (how) => {
    const text = '- a\n- b\n\nP\n\n* c\n';
    e = open(text);
    caretAt(e.view, 'a');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    expect(e.doc.text).toBe('- a\n\n* b\n\nP\n\n* c\n');
    if (how === 'undo') {
      e.editor.exec({ type: 'undo' });
      e.editor.exec({ type: 'undo' });
    } else e.doc.apply([{ from: 0, to: e.doc.text.length, insert: text }], { userEvent: 'input' });
    expect(e.doc.text).toBe(text);
    selectText(e.view, 'P');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n- b\n\n* c\n');
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe('- a\n- b\n\n* c\n');
    expect(topBlocks(e)).toEqual(['bullet_list(2)', 'bullet_list(1)']);
    inSync(e);
  });

  // Regression: the item's marker line held the markers of all three levels (`- - - `), a thematic break, and the list
  // became a rule and an indented code block.
  it.each([
    ['-', '-\n  - - \n    - a\n'],
    ['*', '*\n  * * \n    * a\n'],
  ])('Enter at the start of the innermost item of three nested %s lists keeps the lists', (m, expected) => {
    e = open(`${m} a\n`);
    caretAt(e.view, 'a', { before: true });
    type(e.view, `${m} `);
    type(e.view, `${m} `);
    expect(e.doc.text).toBe(`${m} ${m} ${m} a\n`);
    press(e.view, 'Enter');
    expect(e.doc.text).toBe(expected);
    expect(topBlocks(e)).toEqual(['bullet_list(1)']);
    expect(e.view.state.doc.textContent).toBe('a');
    inSync(e);
    type(e.view, 'b');
    expect(e.doc.text).toBe(expected.replace('a\n', 'ba\n'));
    inSync(e);
  });
});

// Regression: ProseMirror's Backspace/Delete deleted the atom across the cut at once: the whole front matter (shown
// read-only, edited by the properties form), or a link definition, HTML block or comment.
describe('Backspace and Delete next to front matter and raw blocks (FR-EDIT-13, FR-EDIT-14)', () => {
  const FM = '---\ntitle: Deploy\n---\n\n';

  it('Backspace at the start of a heading after the front matter changes nothing', () => {
    e = open(`${FM}# Deploy\n\nBody\n`);
    caretAt(e.view, 'Deploy', { before: true });
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(`${FM}# Deploy\n\nBody\n`);
    inSync(e);
  });

  it('Backspace on an empty line after the front matter deletes only that line', () => {
    e = open(`${FM}Intro\n`);
    caretAt(e.view, 'Intro', { before: true });
    press(e.view, 'Enter');
    const empty = e.view.state.doc.child(1);
    expect(empty.content.size).toBe(0);
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, e.view.state.doc.child(0).nodeSize + 1)));
    type(e.view, 'x');
    // Deleting a character is the browser's (no key binding): as its DOM change arrives.
    const at = e.view.state.selection.from;
    e.view.dispatch(e.view.state.tr.delete(at - 1, at));
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(`${FM}Intro\n`);
    inSync(e);
    // Nothing is left to delete in front of the first block.
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(`${FM}Intro\n`);
  });

  it.each([
    ['a link definition', 'See [docs][d].\n\n[d]: https://x.dev\n\n'],
    ['an HTML block', 'Intro\n\n<div align="center">\n  <img src="logo.png">\n</div>\n\n'],
    ['an HTML comment', 'Intro\n\n<!-- note -->\n\n'],
  ])('Backspace at the start of a paragraph after %s selects it first; the next Backspace deletes it', (_name, before) => {
    const text = `${before}Next paragraph\n`;
    e = open(text);
    caretAt(e.view, 'Next', { before: true });
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(text);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.type.name).toBe('raw_block');
    press(e.view, 'Backspace');
    expect(e.doc.text).not.toBe(text);
    expect(e.doc.text).toContain('Next paragraph');
    inSync(e);
  });

  // Regression: only the textblock's own siblings were looked at; at the end of a list or a quote the raw block is the
  // sibling of an ancestor, and ProseMirror's Delete wrapped it into a new list item or into the quote.
  it.each([
    ['a list before an HTML comment', '- a\n- b\n\n<!-- note -->\n\nNext\n', 'b'],
    ['an ordered list before an HTML block', '1. a\n2. b\n\n<div align="center">\n  <img src="logo.png">\n</div>\n\nNext\n', 'b'],
    ['a list before a link definition', '- a\n- b\n\n[d]: https://x.dev\n\nSee [docs][d].\n', 'b'],
    ['a quote before an HTML comment', '> quote\n\n<!-- note -->\n\nNext\n', 'quote'],
    ['a nested list before an HTML comment', '- a\n  - b\n\n<!-- note -->\n', 'b'],
  ])('Delete at the end of %s selects the raw block first; the next Delete deletes it', (_name, text, at) => {
    e = open(text);
    caretAt(e.view, at);
    press(e.view, 'Delete');
    expect(e.doc.text).toBe(text);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.type.name).toBe('raw_block');
    press(e.view, 'Delete');
    const blocks: string[] = [];
    e.view.state.doc.forEach((n) => void blocks.push(n.type.name));
    expect(blocks).not.toContain('raw_block');
    expect(e.view.state.doc.firstChild!.textContent).toBe(
      text
        .split('\n\n')[0]!
        .replace(/^[-> 0-9.]+/gm, '')
        .replace(/\n/g, ''),
    );
    inSync(e);
  });

  it('Delete at the end of a paragraph before a raw block selects it first', () => {
    const text = 'Intro\n\n<!-- note -->\n\nNext\n';
    e = open(text);
    caretAt(e.view, 'Intro');
    press(e.view, 'Delete');
    expect(e.doc.text).toBe(text);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.type.name).toBe('raw_block');
  });
});

// Regression: Delete at the end of a list's last item (or a quote's last block) right before an alert, and Backspace at
// the start of the alert, wrapped the alert into a new list item (into the quote), where it is a plain quote with the
// text "[!TIP]" (GitHub shows alerts only at the top level). An alert stays a top-level block: Delete selects it first,
// as it does a raw block there; Backspace lifts the alert's first block out of it, as after a paragraph.
describe('Backspace and Delete next to an alert (FR-EDIT-02, FR-EDIT-04)', () => {
  const blocks = (): string[] => {
    const out: string[] = [];
    e!.view.state.doc.forEach((n) => void out.push(n.type.name));
    return out;
  };

  it.each([
    ['a list', '- a\n- b\n\n> [!TIP]\n> Use it.\n\nNext\n', 'b'],
    ['a task list', '- [ ] a\n- [x] b\n\n> [!WARNING]\n> Careful.\n', 'b'],
    ['a nested list', '- a\n  - b\n\n> [!NOTE]\n> Note.\n>\n> More.\n', 'b'],
    ['an empty last item', '- a\n- \n\n> [!TIP]\n> Use it.\n', null],
    ['a quote', '> quote\n\n> [!CAUTION]\n> Stop.\n', 'quote'],
    // Regression: right after a paragraph or heading, Delete lifted the alert's first block out, which ended an alert
    // of one block.
    ['a paragraph', 'Intro\n\n> [!TIP]\n> Use it.\n\nNext\n', 'Intro'],
    ['a heading', '# Title\n\n> [!IMPORTANT]\n> Read this.\n>\n> More.\n', 'Title'],
  ])('Delete at the end of %s selects the alert first; the next Delete deletes it', (_name, text, at) => {
    e = open(text);
    if (at) caretAt(e.view, at);
    else {
      const items: number[] = [];
      e.view.state.doc.descendants((n, pos) => void (n.type.name === 'paragraph' && n.content.size === 0 && items.push(pos + 1)));
      e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, items[0]!)));
    }
    press(e.view, 'Delete');
    expect(e.doc.text).toBe(text);
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.type.name).toBe('alert');
    press(e.view, 'Delete');
    expect(blocks()).not.toContain('alert');
    expect(e.doc.text).not.toContain('[!');
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
  });

  it('Delete in an empty paragraph right before an alert deletes the paragraph and keeps the alert', () => {
    const text = 'Intro\n\n> [!TIP]\n> Use it.\n';
    e = open(text);
    caretAt(e.view, 'Intro');
    press(e.view, 'Enter');
    press(e.view, 'Delete');
    expect(blocks()).toEqual(['paragraph', 'alert']);
    expect(e.view.state.selection.$from.parent.textContent).toBe('Use it.');
    expect(e.doc.text).toBe(text);
    inSync(e);
  });

  it.each([
    ['a list', '- a\n- b\n\n> [!TIP]\n> Use it.\n>\n> More.\n', 'Use', '- a\n- b\n\nUse it.\n\n> [!TIP]\n> More.\n'],
    ['a list, its only block', '- a\n\n> [!TIP]\n> Use it.\n', 'Use', '- a\n\nUse it.\n'],
    ['a quote', '> quote\n\n> [!NOTE]\n> Note.\n>\n> More.\n', 'Note', '> quote\n\nNote.\n\n> [!NOTE]\n> More.\n'],
  ])('Backspace at the start of an alert after %s lifts its first block out of it', (_name, text, at, expected) => {
    e = open(text);
    caretAt(e.view, at, { before: true });
    press(e.view, 'Backspace');
    expect(e.doc.text).toBe(expected);
    expect(e.view.state.selection.$from.parent.textContent.startsWith(at)).toBe(true);
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
  });
});

// Regression: the first typed character replaced the selection through `insertText`, whose `marksAcross` drops a mark
// that is not inclusive (a link) when the text after the selection lacks it: typing over a link's whole text, or its
// end, removed the link, and a reference link left its definition unused.
describe('typing over the selected text of a link (FR-EDIT-10, FR-EDIT-02)', () => {
  it.each([
    ['a whole reference link text', 'See [Acme][a].\n\n[a]: https://acme.example\n', 'Acme', 'Contoso', 'See [Contoso][a].\n\n[a]: https://acme.example\n'],
    ['a whole inline link text', 'See [Acme](https://acme.example).\n', 'Acme', 'Contoso', 'See [Contoso](https://acme.example).\n'],
    ['the end of a link text', 'See [Install the CLI](cli.md) first.\n', 'CLI', 'tool', 'See [Install the tool](cli.md) first.\n'],
    // Regression: a shortcut or collapsed reference typed over became an inline link `[Contoso](https://acme.example)`,
    // so it no longer followed its definition.
    [
      'a whole shortcut reference text',
      'See [Acme].\n\n[acme]: https://acme.example\n',
      'Acme',
      'Contoso',
      'See [Contoso][Acme].\n\n[acme]: https://acme.example\n',
    ],
    [
      'a whole collapsed reference text',
      'See [Acme][].\n\n[acme]: https://acme.example\n',
      'Acme',
      'Contoso',
      'See [Contoso][Acme].\n\n[acme]: https://acme.example\n',
    ],
    [
      'the end of a shortcut reference text',
      'See [Acme docs].\n\n[acme docs]: https://acme.example\n',
      'docs',
      'guide',
      'See [Acme guide][Acme docs].\n\n[acme docs]: https://acme.example\n',
    ],
  ])('keeps the link over %s', (_name, text, needle, replacement, expected) => {
    e = open(text);
    selectText(e.view, needle);
    type(e.view, replacement);
    expect(e.doc.text).toBe(expected);
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
  });

  it('keeps a shortcut reference whose text has marks a reference when all of its text is typed over', () => {
    const text = 'See [*Acme* docs].\n\n[*acme* docs]: https://acme.example\n';
    e = open(text);
    const from = caretAt(e.view, 'Acme', { before: true });
    const to = caretAt(e.view, ' docs');
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, from, to)));
    type(e.view, 'Contoso');
    // The typed text takes the marks of the first selected character (emphasis); the label stays as written.
    expect(e.doc.text).toBe('See *[Contoso][*Acme* docs]*.\n\n[*acme* docs]: https://acme.example\n');
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
  });

  it('ends the link once the caret moves, and typing at the end of a link still does not extend it', () => {
    e = open('See [Acme](https://acme.example).\n');
    selectText(e.view, 'Acme');
    type(e.view, 'Co');
    caretAt(e.view, 'Co');
    type(e.view, 'x');
    expect(e.doc.text).toBe('See [Co](https://acme.example)x.\n');
    inSync(e);
  });

  it('does not link text typed over a selection that reaches past the link', () => {
    e = open('See [Acme](https://acme.example) now.\n');
    const from = caretAt(e.view, 'Acme', { before: true });
    const to = caretAt(e.view, ' now');
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, from, to)));
    type(e.view, 'x');
    expect(e.doc.text).toBe('See x.\n');
    inSync(e);
  });
});

// Regression: editing the text of `<https://…>` kept the old URL as the target, so the link was rewritten as
// `[new text](old URL)` and still opened the old page.
describe('editing the text of an autolink (FR-EDIT-10)', () => {
  function hrefs(o: Opened): Set<string> {
    const out = new Set<string>();
    o.view.state.doc.descendants((n) => {
      const link = n.marks.find((m) => m.type.name === 'link');
      if (n.isText && link) out.add(String(link.attrs['href']));
    });
    return out;
  }

  it.each([
    ['a URL', 'See <https://example.com/a> now.\n', 'example', 'gitedit', 'See <https://gitedit.com/a> now.\n', 'https://gitedit.com/a'],
    [
      'a URL with syntax characters',
      'See <https://example.com/a> now.\n',
      'example',
      'x*y_z[1]\\',
      'See <https://x*y_z[1]\\.com/a> now.\n',
      'https://x*y_z[1]\\.com/a',
    ],
    ['an email address', 'Mail <team@example.com> today.\n', 'team', 'docs', 'Mail <docs@example.com> today.\n', 'mailto:docs@example.com'],
    ['a mailto URL', 'Mail <mailto:team@example.com> today.\n', 'team', 'docs', 'Mail <mailto:docs@example.com> today.\n', 'mailto:docs@example.com'],
    // Regression: once the typed text was a URL of its own ("https:"), the link's target followed it and the marks
    // kept for the next character were lost, so the rest of the URL was typed after the link: `<https:>//y.dev`.
    ['a whole URL typed again', 'See <https://x.dev> now.\n', 'https://x.dev', 'https://y.dev', 'See <https://y.dev> now.\n', 'https://y.dev'],
    ['the end of a URL typed again', 'See <https://x.dev> now.\n', 'x.dev', 'y.dev/a', 'See <https://y.dev/a> now.\n', 'https://y.dev/a'],
    ['a whole email address typed again', 'Mail <team@x.dev> today.\n', 'team@x.dev', 'ops@y.dev', 'Mail <ops@y.dev> today.\n', 'mailto:ops@y.dev'],
  ])('the target of %s follows its edited text', (_name, text, needle, replacement, expected, href) => {
    e = open(text);
    selectText(e.view, needle);
    type(e.view, replacement);
    expect(e.doc.text).toBe(expected);
    expect(hrefs(e)).toEqual(new Set([href]));
    inSync(e);
    undoAll(e);
    expect(e.doc.text).toBe(text);
    inSync(e);
  });

  // Regression: in a table cell the pipe is escaped, and a backslash is literal in `<…>`, so the text and target of
  // the autolink gained a backslash.
  it('a pipe typed into an autolink in a table cell stays in its text and target', () => {
    e = open('| a | b |\n| --- | --- |\n| x | <https://example.com/page> |\n');
    caretAt(e.view, 'example.com/pa');
    type(e.view, '|');
    expect(e.doc.text).toBe('| a | b |\n| --- | --- |\n| x | [https://example.com/pa\\|ge](https://example.com/pa\\|ge) |\n');
    let shown = '';
    e.view.state.doc.descendants((n) => {
      if (n.isText && n.marks.some((m) => m.type.name === 'link')) shown += n.text!;
    });
    expect(shown).toBe('https://example.com/pa|ge');
    expect(hrefs(e)).toEqual(new Set(['https://example.com/pa|ge']));
    inSync(e);
  });

  it('text that is no longer a URL keeps the last target and is written as a link', () => {
    e = open('See <https://example.com/a> now.\n');
    caretAt(e.view, 'example');
    type(e.view, ' x');
    expect(e.doc.text).toBe('See [https://example x.com/a](https://example.com/a) now.\n');
    expect(hrefs(e)).toEqual(new Set(['https://example.com/a']));
    inSync(e);
  });

  it('a target changed in the link form stays as set', () => {
    e = open('See <https://example.com/a> now.\n');
    selectText(e.view, 'https://example.com/a');
    e.editor.exec({ type: 'setLink', href: 'https://gitedit.dev' });
    expect(e.doc.text).toBe('See [https://example.com/a](https://gitedit.dev) now.\n');
    expect(hrefs(e)).toEqual(new Set(['https://gitedit.dev']));
    inSync(e);
  });

  it('new text set in the link form keeps the target', () => {
    e = open('See <https://example.com/a> now.\n');
    caretAt(e.view, 'example');
    e.editor.exec({ type: 'setLink', href: 'https://example.com/a', text: 'https://gitedit.dev' });
    expect(e.doc.text).toBe('See [https://gitedit.dev](https://example.com/a) now.\n');
    expect(hrefs(e)).toEqual(new Set(['https://example.com/a']));
    inSync(e);
  });
});
