import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { DEFAULT_ENCODING } from '@gitedit/text';
import {
  assertProjectionInSync,
  createCanonicalDocument,
  semanticKey,
  setCorrectionListener,
  type CanonicalDocument,
  type CorrectionSample,
} from '../src/index';
import { project, schema } from './helpers';
import { applyOp } from './ops';

/**
 * Regression tests for printer and re-projection bugs found by the property and session tests (each one was a
 * desync between the WYSIWYG projection and the bytes, or bytes changed where they should not).
 */

function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

function open(text: string): CanonicalDocument {
  return createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
}

/** Applies a WYSIWYG change and checks that the projection means what the bytes mean. */
function pm(c: CanonicalDocument, f: (tr: Transaction, doc: PMNode) => void): void {
  const doc = c.projection.doc;
  const tr = EditorState.create({ doc }).tr;
  f(tr, doc);
  c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
  check(c);
}

function check(c: CanonicalDocument): void {
  assertProjectionInSync(c.text, c.projection);
  expect(keys(c.projection.doc)).toEqual(keys(project(c.text).doc));
}

/** Position of `needle` in the first text node containing it. */
function at(doc: PMNode, needle: string): number {
  let hit = -1;
  doc.descendants((n, pos) => {
    if (hit < 0 && n.isText && n.text!.includes(needle)) hit = pos + n.text!.indexOf(needle);
    return hit < 0;
  });
  if (hit < 0) throw new Error(`not found: ${needle}`);
  return hit;
}

afterEach(() => setCorrectionListener(null));

describe('typing fast path', () => {
  it('keeps the projection in sync over consecutive keystrokes in nested lists', () => {
    const c = open('* Install the CLI\n* Configure _credentials_\n    * nested item with four-space indent\n+ plus\n');
    for (const [needle, ch, offset] of [
      ['Install', 'u', 3],
      ['Configure', 'x', 3],
      ['nested', 'y', 3],
      ['plus', ' ', 4],
      ['plus', 'z', 4],
    ] as const) {
      pm(c, (tr, doc) => tr.insertText(ch, at(doc, needle) + offset));
    }
    expect(c.text).toBe('* Insutall the CLI\n* Conxfigure _credentials_\n    * nesyted item with four-space indent\n+ plusz \n');
  });

  it('does not open or close an HTML comment or declaration whose other end is far away without a parse', () => {
    const words = 'more words '.repeat(10);
    const cases: [string, (tr: Transaction, doc: PMNode) => void][] = [
      // The `x` goes: `<!--` opens a comment that the `-->` far after it closes.
      [`See <!-x- ${words}--> end.\n`, (tr, doc) => tr.delete(at(doc, '<!-x') + 3, at(doc, '<!-x') + 4)],
      // The `x` goes: `-->` closes the comment opened far before it.
      [`And <!-- ${words}-x-> end.\n`, (tr, doc) => tr.delete(at(doc, '-x->') + 1, at(doc, '-x->') + 2)],
      // A letter typed right after `<!` opens a declaration (`<!x … >`).
      [`See <! ${words}> end.\n`, (tr, doc) => tr.insertText('x', at(doc, '<! ') + 2)],
    ];
    const failed: string[] = [];
    for (const [text, edit] of cases) {
      try {
        pm(open(text), edit);
      } catch {
        failed.push(text);
      }
    }
    expect(failed).toEqual([]);
  });

  it('does not empty a setext heading into a thematic break', () => {
    const c = open('Prerequisites\n-------------\n\ntext\n');
    pm(c, (tr, doc) => tr.delete(at(doc, 'Prerequisites'), at(doc, 'Prerequisites') + 'Prerequisites'.length));
    expect(keys(c.projection.doc)[0]).toBe('h2()');
  });

  it('drops the space a deleted first word leaves in a list item (the content column stays)', () => {
    const c = open('1. Step one\n2. Step two\n\n   A second paragraph.\n');
    pm(c, (tr, doc) => tr.delete(at(doc, 'Step two'), at(doc, 'Step two') + 4));
    expect(c.text).toBe('1. Step one\n2. two\n\n   A second paragraph.\n');
  });

  it('separates the first content of an empty `#` heading', () => {
    const c = open('#\n\ntext\n');
    pm(c, (tr) => tr.insertText('Title', 1));
    expect(c.text).toBe('# Title\n\ntext\n');
  });

  it('turns an ATX heading with a typed hard break into a setext heading', () => {
    const c = open('# Title\n\ntext\n');
    pm(c, (tr, doc) => tr.insert(at(doc, 'Title') + 1, schema.nodes['hard_break']!.create()));
    expect(c.text).toBe('T\\\nitle\n====\n\ntext\n');
  });

  it('does not complete a block opener in the middle of a paragraph without a parse (`+ ` + `x`)', () => {
    // `+` on a continuation line is text; `+ ` is still text (an empty list item cannot interrupt a paragraph); the
    // first character after it would make the line a list item, so the paragraph is written on one line instead.
    const c = open('para\n+\n');
    expect(c.projection.doc.childCount).toBe(1);
    pm(c, (tr, doc) => tr.insertText(' ', doc.child(0).content.size + 1));
    expect(c.projection.doc.childCount).toBe(1);
    pm(c, (tr, doc) => tr.insertText('x', doc.child(0).content.size + 1));
    expect(c.text).toBe('para + x\n');
    expect(c.projection.doc.childCount).toBe(1);
  });

  it('turns a paragraph left with nothing but raw spans into a raw block', () => {
    const c = open('{{< hint >}} x\n');
    pm(c, (tr, doc) => tr.delete(doc.child(0).content.size - 1, doc.child(0).content.size + 1));
    expect(c.projection.doc.firstChild!.type.name).toBe('raw_block');
  });

  it('prints a paragraph holding only a hard break as nothing', () => {
    const c = open('');
    pm(c, (tr) => tr.insert(1, schema.nodes['hard_break']!.create()));
    expect(c.text).toBe('');
  });

  it('gives a block typed in front of a whitespace-only line the range the parser gives it', () => {
    const c = open(' \n\n');
    pm(c, (tr) => tr.insertText('a', 1));
    expect(c.text).toBe('a \n\n');
  });

  it('never treats typed MDX ESM as a paragraph', () => {
    const c = open('Intro.\n\nport x from "y"\n');
    pm(c, (tr, doc) => tr.insertText('im', at(doc, 'port')));
    expect(c.projection.doc.child(1).type.name).toBe('raw_block');
  });
});

describe('general printer', () => {
  it('drops the bytes of a table cell the row lost and keeps the trailing pipe', () => {
    const c = open('| a | b |\n|---|---|\n| 1 | 2 |\n');
    pm(c, (tr, doc) => {
      // Join the two body cells (no Markdown encoding for a short row: GFM fills it with an empty cell).
      const $p = doc.resolve(at(doc, '2'));
      tr.join($p.before($p.depth));
    });
    expect(c.text).toBe('| a | b |\n|---|---|\n| 12 |\n');
  });

  it('keeps a backslash at the end of a cell from escaping the next pipe', () => {
    const c = open('| a | b |\n|---|---|\n| x ||\n');
    pm(c, (tr, doc) => {
      // Inside the empty second cell of the last row.
      const table = doc.child(0);
      const row = table.child(1);
      const pos = 1 + table.child(0).nodeSize + 1 + row.child(0).nodeSize + 1;
      tr.insertText('\\', pos);
    });
    expect(c.text).toBe('| a | b |\n|---|---|\n| x |\\ |\n');
  });

  it('keeps a pipe-less table row that lost its content (a blank line would end the table)', () => {
    const c = open('| a | b |\n|---|---|\n| 1 | 2 |\nx\n');
    expect(c.projection.doc.child(0).childCount).toBe(3);
    pm(c, (tr, doc) => tr.delete(at(doc, 'x'), at(doc, 'x') + 1));
    expect(c.projection.doc.child(0).childCount).toBe(3);
    expect(c.text.split('\n')[3]!.includes('|')).toBe(true);
  });

  it('keeps emphasis and strike delimiters off line breaks', () => {
    const c = open('a  \nb\\\nc\n');
    pm(c, (tr, doc) => tr.addMark(1, doc.child(0).content.size + 1, schema.marks['strike']!.create()));
    expect(c.text).toBe('~~a  \nb\\\nc~~\n');
  });

  it('re-trims both halves of a mark span split by a crossing mark', () => {
    const c = open('Hidden *content* here.\n');
    pm(c, (tr, doc) => tr.addMark(at(doc, 'content') + 6, at(doc, 'here') + 5, schema.marks['strong']!.create()));
    expect(c.text).toBe('Hidden *conten**t*** **here.**\n');
  });

  // The empty paragraph (and the two lists ProseMirror shows) stay: the merge would drop them, and the next text typed
  // there would go into the last item. The list after it keeps apart with another marker until text separates them.
  it('keeps two same-marker lists apart after the paragraph between them is emptied, and gives the marker back', () => {
    const samples: CorrectionSample[] = [];
    setCorrectionListener((s) => samples.push(s));
    const c = open('* a\n\npara\n\n* b\n');
    pm(c, (tr, doc) => tr.delete(at(doc, 'para'), at(doc, 'para') + 4));
    expect(c.text).toBe('* a\n\n- b\n');
    expect(c.projection.doc.childCount).toBe(3);
    expect(samples).toEqual([]);
    pm(c, (tr, doc) => void tr.insertText('new', doc.child(0).nodeSize + 1));
    expect(c.text).toBe('* a\n\nnew\n\n* b\n');
    // A block deleted between them (no empty paragraph left): they merge, as the bytes say.
    const d = open('* a\n\npara\n\n* b\n');
    pm(d, (tr, doc) => void tr.delete(doc.child(0).nodeSize, doc.child(0).nodeSize + doc.child(1).nodeSize));
    expect(d.text).toBe('* a\n\n* b\n');
    expect(d.projection.doc.childCount).toBe(1);
    expect(samples.map((s) => s.reason)).toContain('neighbour');
  });

  it('validates a block whose tightly preceding paragraph was deleted (`>-` after a paragraph)', () => {
    const c = open('a\n>-  \nb\\\nc\n');
    expect(keys(c.projection.doc)[1]).toContain('bq[p(');
    pm(c, (tr) => tr.delete(1, 2));
    expect(keys(c.projection.doc)[0]).toBe('bq[ul(t)[li[]]]');
  });

  it('never opens front matter with a rule inserted at the start of the document', () => {
    const c = open('Title line\n---\n');
    pm(c, (tr) => tr.insert(0, schema.nodes['horizontal_rule']!.create()));
    expect(c.text.startsWith('***\n\n')).toBe(true);
    expect(c.projection.doc.firstChild!.type.name).toBe('horizontal_rule');
  });

  it('does not feed extra blank lines to an unclosed fence at the end of a list item', () => {
    // The list's bytes end with the blank line its unclosed fence absorbed: no second blank line is added.
    const c = open('- item\n\n  ```\n  code\n\n> quote\n');
    pm(c, (tr) => void applyOp(tr, { k: 'unwrap', n: 0 }));
    expect(c.text).toBe('- item\n\n  ```\n  code\n\nquote\n');
    expect(c.projection.doc.lastChild!.type.name).toBe('paragraph');
  });

  it('re-checks a block whose unclosed fence absorbed a line break when its neighbours change', () => {
    // `> ```` followed by a lazy line: the blockquote's bytes end with the line break; after a move a blank line
    // follows and the blockquote ends one character earlier.
    const c = open('> ```\n- `\n> acode\n> ```\n');
    pm(c, (tr) => void applyOp(tr, { k: 'moveBlock', n: 1, to: 0 }));
    expect(c.text.startsWith('- `\n\n> ```')).toBe(true);
  });

  it('re-checks a list ending in an unclosed fence when the gap after it is synthesized', () => {
    const c = open('- ```\nmermaid\n  flowchart LR\n');
    pm(c, (tr, doc) => tr.setNodeMarkup(doc.child(0).nodeSize, schema.nodes['heading'], { level: 1 }));
    expect(c.projection.doc.child(1).type.name).toBe('heading');
  });

  it('ignores a code mark on an inline atom (a code span holds text only)', () => {
    const c = open('text and <kbd>x</kbd>\n');
    pm(c, (tr, doc) => tr.addMark(doc.child(0).content.size, doc.child(0).content.size + 1, schema.marks['code']!.create()));
    expect(c.text).toBe('text and <kbd>x</kbd>\n');
  });

  it('keeps a paragraph that holds only a code span with a space', () => {
    const c = open('` ` and more\n');
    pm(c, (tr, doc) => tr.delete(2, doc.child(0).content.size + 1));
    expect(c.text).toBe('` `\n');
  });

  it('reports no-encoding corrections (Q-09)', () => {
    const samples: CorrectionSample[] = [];
    setCorrectionListener((s) => samples.push(s));
    const c = open('# Title\n\ntext\n');
    pm(c, (tr, doc) =>
      tr.setNodeMarkup(0, undefined, { ...doc.child(0).attrs, level: 3 }).insert(at(tr.doc, 'Title') + 1, schema.nodes['hard_break']!.create()),
    );
    expect(samples.length).toBeGreaterThan(0);
    expect(samples[0]!.reason).toBe('no-encoding');
  });
});

describe('re-projection of text edits', () => {
  it('re-forms a <details> group when its closing tag comes back (undo)', () => {
    const c = open('<details>\n<summary>More</summary>\n\nHidden *text*.\n\n</details>\n');
    const at0 = c.text.indexOf('</details>');
    c.apply([{ from: at0, to: at0, insert: 'a' }], { userEvent: 'input' });
    check(c);
    c.undo();
    check(c);
    expect(c.projection.doc.firstChild!.type.name).toBe('details');
  });

  it('does not let an unclosed fence swallow the definitions of a window parse', () => {
    const c = open('[^n]: note\n\nText.[^n]\n\n```\ncode\n```\n');
    const close = c.text.lastIndexOf('```');
    c.apply([{ from: close, to: close + 3, insert: '' }], { userEvent: 'input' });
    check(c);
    const last = c.projection.doc.lastChild!;
    expect(last.type.name).toBe('code_block');
    expect(last.textContent).not.toContain('[^n]');
  });

  it('uses a real block as window context when a phantom paragraph is next to the edit', () => {
    const c = open('- a\n\n  b\n- c\n');
    pm(c, (tr) => void applyOp(tr, { k: 'split', n: 360543740, at: 0 }));
    const from = 939044578 % (c.text.length + 1);
    c.apply([{ from, to: from, insert: '>\na' }], { userEvent: 'input' });
    check(c);
    pm(c, (tr) => void applyOp(tr, { k: 'unwrap', n: 0 }));
    // Several undos before the projection is read: one re-projection of the composed edits.
    while (c.undo());
    check(c);
    expect(c.text).toBe('- a\n\n  b\n- c\n');
  });
});
