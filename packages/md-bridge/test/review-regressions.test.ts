import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EditorState, type Transaction } from 'prosemirror-state';
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { DEFAULT_ENCODING } from '@gitedit/text';
import {
  assertProjectionInSync,
  createCanonicalDocument,
  offsetToPm,
  pmToOffset,
  semanticKey,
  setCorrectionListener,
  type CanonicalDocument,
} from '../src/index';
import { project, schema } from './helpers';
import { applyOp, type Op } from './ops';
import { NASTY } from './fixtures/nasty';

/**
 * Regression tests for the bugs found by the adversarial review (nasty corpus, Source-mode fuzzing at block
 * boundaries, undo/redo interleavings). Each test failed before its fix.
 */

function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

function open(text: string): CanonicalDocument {
  return createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
}

function check(c: CanonicalDocument): void {
  assertProjectionInSync(c.text, c.projection);
  expect(keys(c.projection.doc)).toEqual(keys(project(c.text).doc));
}

/** A Source-mode splice, then the sync check. */
function src(c: CanonicalDocument, from: number, to: number, insert: string): void {
  c.apply([{ from, to, insert }], { userEvent: 'input' });
  check(c);
}

/**
 * Applies a WYSIWYG change and checks that the projection means what the bytes mean and that the printer found an
 * encoding (no corrective transaction: the WYSIWYG state the user made is kept).
 */
function pm(c: CanonicalDocument, f: (tr: Transaction, doc: PMNode) => void, corrective = false): void {
  const doc = c.projection.doc;
  const tr = EditorState.create({ doc }).tr;
  f(tr, doc);
  const r = c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
  check(c);
  expect(r.corrective).toBe(corrective);
  // Without a correction the projection is the WYSIWYG state the user made.
  expect(corrective ? [] : keys(r.projection.doc)).toEqual(corrective ? [] : keys(tr.doc));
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

function nodePos(doc: PMNode, type: string, nth = 0): number {
  let hit = -1;
  let k = 0;
  doc.descendants((n, pos) => {
    if (hit < 0 && n.type.name === type && k++ === nth) hit = pos;
    return hit < 0;
  });
  if (hit < 0) throw new Error(`no ${type}`);
  return hit;
}

const para = (t: string): PMNode => schema.nodes['paragraph']!.create(null, schema.text(t));

afterEach(() => setCorrectionListener(null));

describe('re-projection after Source edits and undo', () => {
  it('brings front matter back when its closing fence lies outside the re-parsed window (undo)', () => {
    const text = '---\ntitle: x\nlist:\n  - a\n  - b\nmulti: |\n  one\n  ---\n  three\n---\n\n# Body\n';
    const c = open(text);
    src(c, 0, 0, '\n\n');
    expect(c.undo()).toBe(true);
    expect(c.text).toBe(text);
    check(c);
    expect(c.projection.doc.firstChild!.type.name).toBe('front_matter');
  });

  it('turns front matter into a rule when a Source edit breaks its opening fence', () => {
    const c = open('---\ntitle: x\nlist:\n  - a\n  - b\n  - c\n---\n\n# Body\n');
    src(c, 0, 0, 'x');
    expect(c.projection.doc.firstChild!.type.name).not.toBe('front_matter');
  });
});

describe('printer: encodings that exist must be found (no corrective transaction)', () => {
  it('keeps a non-breaking space typed at the start of a paragraph (it is not Markdown whitespace)', () => {
    const c = open('para one\n');
    pm(c, (tr, d) => void tr.insertText('\u00a0x ', at(d, 'para')));
    expect(c.text).toBe('\u00a0x para one\n');
  });

  it('treats a non-breaking space at the edge of an emphasis run like other Unicode whitespace', () => {
    const c = open('para one two\n');
    pm(c, (tr, d) => {
      tr.insertText('\u00a0', at(d, 'one') + 3);
      tr.addMark(at(d, 'one'), at(d, 'one') + 4, schema.marks['em']!.create());
    });
    expect(c.text).toContain('_one_');
  });

  it('writes a tilde fence when the info string contains a backtick', () => {
    const c = open('```\nx\n```\n');
    pm(c, (tr, d) => {
      const p = nodePos(d, 'code_block');
      tr.setNodeMarkup(p, undefined, { ...d.nodeAt(p)!.attrs, info: 'a```b' });
    });
    expect(c.text).toBe('~~~a```b\nx\n~~~\n');
  });

  it('escapes a `!` typed in front of a link (it would turn the link into an image)', () => {
    for (const text of ['see [x](/u) end\n', 'see[x](/u) end\n', 'see [x] end\n\n[x]: /u\n']) {
      const c = open(text);
      pm(c, (tr, d) => void tr.insertText('!', at(d, 'x')));
      expect(c.text).toContain('\\![x]');
    }
  });

  it('escapes a backslash at the end of a link destination (it would escape the closing parenthesis)', () => {
    const c = open('<https://a.b/\\[\\>\n');
    pm(c, (tr, d) => void tr.insertText('Z', at(d, 'https') + 2));
    expect(c.text).toContain('htZtps');
  });

  it('keeps a tight list tight when a quote, code block, heading or rule is added after an item paragraph', () => {
    const blocks: PMNode[] = [
      schema.nodes['blockquote']!.create(null, para('q')),
      schema.nodes['code_block']!.create({ info: '' }, schema.text('c')),
      schema.nodes['heading']!.create({ level: 3 }, schema.text('h')),
      schema.nodes['horizontal_rule']!.create(),
    ];
    for (const block of blocks) {
      const c = open('- a\n- b\n');
      pm(c, (tr, d) => void tr.insert(at(d, 'a') + 2, block));
      expect(c.projection.doc.firstChild!.attrs['tight']).toBe(true);
    }
  });

  it('writes a new list next to a list of the same type with another marker (they would merge)', () => {
    const list = (t: string): PMNode => schema.nodes['bullet_list']!.create({ tight: true }, schema.nodes['list_item']!.create(null, para(t)));
    const olist = (t: string): PMNode => schema.nodes['ordered_list']!.create({ tight: true, start: 1 }, schema.nodes['list_item']!.create(null, para(t)));
    const replacePara = (nth: number, node: PMNode) => (tr: Transaction, d: PMNode) => {
      const p = nodePos(d, 'paragraph', nth);
      tr.replaceWith(p, p + d.nodeAt(p)!.nodeSize, node);
    };
    // Top level: after and before an existing list.
    let c = open('- a\n- b\n\npara\n');
    pm(c, replacePara(2, list('n')));
    expect(c.projection.doc.childCount).toBe(2);
    c = open('para\n\n* a\n');
    pm(c, replacePara(0, list('n')));
    expect(c.projection.doc.childCount).toBe(2);
    c = open('1. a\n\npara\n');
    pm(c, replacePara(1, olist('n')));
    expect(c.projection.doc.childCount).toBe(2);
    // Inside a quote.
    c = open('> - a\n>\n> para\n');
    pm(c, replacePara(1, list('n')));
    expect(c.projection.doc.firstChild!.childCount).toBe(2);
  });

  // Regression: the other marker the rest of a split list got while an empty paragraph left it next to the first part
  // stayed once text was typed into that paragraph, so its untouched lines were rewritten (`2) b`, `* b`).
  it('gives the rest of a list split by a paragraph its own marker back once the paragraph has text (FR-EDIT-02)', () => {
    for (const [text, want] of [
      ['1. a\n2. b\n3. c\n', '1. a\n\nx\n\n2. b\n3. c\n'],
      ['- a\n- b\n- c\n', '- a\n\nx\n\n- b\n- c\n'],
    ] as const) {
      const c = open(text);
      // The editor's split: the rest is a copy of the list (its attributes), numbered on from the first part.
      pm(c, (tr, d) => {
        const list = d.firstChild!;
        const ordered = list.type.name === 'ordered_list';
        const rest = list.type.create({ ...list.attrs, blockId: null, ...(ordered ? { start: 2 } : {}) }, [list.child(1), list.child(2)]);
        tr.replaceWith(0, list.nodeSize, [list.type.create(list.attrs, list.child(0)), schema.nodes['paragraph']!.create(), rest]);
      });
      expect(c.text, 'the rest keeps apart from the first part').not.toContain(text.split('\n')[1]!);
      pm(c, (tr, d) => void tr.insertText('x', d.firstChild!.nodeSize + 1));
      expect(c.text).toBe(want);
    }
  });
});

describe('printer: bytes that would mean something else', () => {
  it('separates the first content of an empty heading from its closing sequence (`# #`)', () => {
    for (const [text, want] of [
      ['# #\n', '# a #\n'],
      ['## ##\n', '## a ##\n'],
    ] as const) {
      const c = open(text);
      pm(c, (tr) => void tr.insertText('a', 1));
      expect(c.text).toBe(want);
    }
  });

  it('never closes front matter with a new rule when the document starts with a `---` rule', () => {
    const c = open('---\nnot front matter\n\n- list\n');
    pm(c, (tr, d) => void tr.insert(nodePos(d, 'bullet_list'), schema.nodes['horizontal_rule']!.create()));
    expect(c.projection.doc.firstChild!.type.name).toBe('horizontal_rule');
  });

  it('notices front matter that a WYSIWYG edit completes further down (a `---` line typed in a code block)', () => {
    const c = open('---\nnot front matter\n\n```\ncode\n```\n');
    pm(c, (tr, d) => void tr.insertText('\n---', at(d, 'code') + 4), true);
    expect(c.projection.doc.firstChild!.type.name).toBe('front_matter');
  });
});

describe('tables without edge pipes', () => {
  it('keeps the cell count when the first or last cell of a row without edge pipes is emptied (only that row changes)', () => {
    const text = 'Header | Second\n--- | ---\nno | leading pipes\n';
    for (const [needle, len, want] of [
      ['Header', 6, '| | Second\n--- | ---\nno | leading pipes\n'],
      ['Second', 6, 'Header | |\n--- | ---\nno | leading pipes\n'],
      ['no', 2, 'Header | Second\n--- | ---\n| | leading pipes\n'],
    ] as const) {
      const c = open(text);
      pm(c, (tr, d) => void tr.delete(at(d, needle), at(d, needle) + len));
      expect(c.text).toBe(want);
    }
  });
});

describe('reference labels wrapped inside containers', () => {
  it('resolves a reference whose label the rewrap breaks onto a `>` line in adopted bytes (lineWrap: 40)', () => {
    // Found by the nasty-corpus property test (seed 9): a raw inline atom whose source parses as three nodes has no
    // encoding of its own, so the printer adopts the rewrapped bytes `> uses [quoted]<kbd>K</kbd> and [Foo\n> bar]`;
    // the adopted projection lost the link because the label's `> ` prefix hid it from the definitions suffix.
    const style = {
      bullet: '*',
      emphasis: '*',
      strong: '__',
      headingStyle: 'setext',
      lineWrap: 40,
      fence: '~',
      orderedDelimiter: ')',
      hardBreak: 'spaces',
      rule: '***',
    } as const;
    const c = createCanonicalDocument({ text: NASTY[3]!, encoding: DEFAULT_ENCODING, baseBlobOid: null, style });
    const ops: Op[] = [
      { k: 'inline', n: 384549576, at: 1006238891, kind: 'html' },
      { k: 'delete', n: 0, at: 0, len: 1 },
    ];
    pm(c, (tr) => ops.forEach((op) => applyOp(tr, op)), true);
    expect(c.text).toContain('[Foo\n> bar]');
  });
});

describe('typing fast path', () => {
  it('does not accept unchanged bytes for a mark change the inline printer could not encode', () => {
    // Found by the nasty-corpus session test (seed 4): strong added across `inside**` + soft break + `**unclosed`
    // printed the original bytes, and the parse-free check accepted them because nothing had changed.
    const c = open(NASTY[6]!);
    const steps: Op[][] = [
      [{ k: 'type', n: 0, at: 0, text: 'aa' }],
      [
        { k: 'mark', n: 0, at: 298656210, len: 5, mark: 'strong', add: true },
        { k: 'moveBlock', n: 321963166, to: 248777683 },
      ],
    ];
    for (const ops of steps) {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr;
      for (const op of ops) applyOp(tr, op);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
    }
    expect(c.text).toContain('aastrong');
  });
});

describe('far-reaching syntax uncovered by a window re-parse', () => {
  it('re-forms <details> groups whose lines an unclosed fence had swallowed (undo of a Source edit)', () => {
    // Found by the nasty-corpus session test (seed 6): deleting the line break before the closing fence makes the
    // fence swallow the rest of the page; undo brings the `<details>` lines back as block syntax.
    const text = NASTY[26]!;
    const c = open(text);
    const nl = text.indexOf('\n```\n\n<details>');
    src(c, nl, nl + 1, '');
    expect(c.undo()).toBe(true);
    expect(c.text).toBe(text);
    check(c);
    expect(c.projection.doc.firstChild!.type.name).toBe('details');
  });
});

describe('alerts', () => {
  it('reads `[!TYPE]` followed by inline content on the same line as a plain quote (no content is dropped)', () => {
    for (const text of ['> [!IMPORTANT][x](/u) trailing\n> body\n', '> [!NOTE]`code` more\n> body\n', '> [!TIP]<b>x</b>\n> body\n']) {
      const p = project(text);
      expect(p.doc.firstChild!.type.name).toBe('blockquote');
      expect(p.doc.textContent).toContain('body');
      expect(p.doc.textContent).toContain('[!');
    }
    // Found by the nasty-corpus property test (seed 33): a link added on the space after the marker.
    const c = open('> [!IMPORTANT] trailing text\n> body\n');
    pm(c, (tr, d) => {
      const p = at(d, ' trailing');
      tr.addMark(p, p + 1, schema.marks['link']!.create({ href: 'https://example.com/5' }));
    });
    expect(c.projection.doc.textContent).toContain('trailing text');
  });
});

describe('container prefixes of items nested on their parent marker line', () => {
  it('continues a quote inside a list item that starts on the marker line of an outer quote and item (`1. > - x`)', () => {
    // Found by the nasty-corpus session test (seed 9): the item's indentation was measured from the line start
    // (`1. > - two`: the outer markers do not match the chain's indentation), so a hard break wrote the wrong
    // continuation prefix and the parse-free check accepted it.
    for (const [text, want] of [
      ['1. > - two\n   >   > three\n', '1. > - two\n   >   > t\\\n   >   > hree\n'],
      ['- > - > three\n', '- > - > t\\\n  >   > hree\n'],
      ['1. > - one\n   >   - two\n   >     > three\n   >   - seven\n', '1. > - one\n   >   - two\n   >     > t\\\n   >     > hree\n   >   - seven\n'],
    ] as const) {
      const c = open(text);
      pm(c, (tr, d) => void tr.insert(at(d, 'three') + 1, schema.nodes['hard_break']!.create()));
      expect(c.text).toBe(want);
    }
  });
});

describe('corrections', () => {
  it('reports no correction when front matter is added to an empty page (only the phantom paragraph is replaced)', () => {
    const c = open('');
    pm(c, (tr) => void tr.insert(0, schema.nodes['front_matter']!.create({ source: '---\ntitle: x\n---' })));
    expect(c.text.startsWith('---\ntitle: x\n---')).toBe(true);
  });
});

describe('selection mapping (source map)', () => {
  /** Every text position maps to an offset and back to itself. */
  const roundTrips = (text: string): string[] => {
    const proj = project(text);
    const bad: string[] = [];
    proj.doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      for (let i = 0; i < node.content.size; i++) {
        const p = pos + 1 + i;
        const back = offsetToPm(proj, pmToOffset(proj, p), 1);
        if (back !== p) bad.push(`${node.type.name} ${p} -> ${back}`);
      }
      return false;
    });
    return bad;
  };

  it('maps the characters of a lazy line that keeps a literal `>` (`\\t>\\tx` after a quote)', () => {
    expect(roundTrips('>\tquote with tab\n\t>\tindented quote with tab\n')).toEqual([]);
  });

  it('maps the characters of single-line display math (`$$x$$`)', () => {
    expect(roundTrips('para\n\n$$single line display$$\n')).toEqual([]);
  });

  it('maps the characters of a fenced code block whose lines are indented with tabs inside a list item', () => {
    expect(roundTrips('1. item\n\n2. item with tab\n\t```\n\tin tab fence\n\t```\n')).toEqual([]);
  });

  it('never maps a later offset to an earlier position after an atom inside a container', () => {
    const text = '> [quoted]: /q\n> uses [quoted]\n';
    const proj = project(text);
    let last = -1;
    for (let off = 0; off <= text.length; off++) {
      const pos = offsetToPm(proj, off, 1);
      expect(pos, `offset ${off}`).toBeGreaterThanOrEqual(last);
      last = pos;
    }
  });
});

describe('editor-reported issues (stage-2 fixes)', () => {
  /** Types `chars` one by one after `needle` (WYSIWYG, `input.type`), then counts the undo steps back to the start. */
  function typeAndCountUndo(text: string, needle: string, chars: string): { text: string; steps: number } {
    const c = open(text);
    let after = needle;
    for (const ch of chars) {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr.insertText(ch, at(doc, after) + after.length);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
      check(c);
      after += ch;
    }
    const typed = c.text;
    let steps = 0;
    while (c.undo()) steps++;
    expect(c.text).toBe(text);
    return { text: typed, steps };
  }

  it('keeps a space typed in front of an existing space in the same undo step as the word before it', () => {
    // The printer's minimal edit puts the new space after the existing one (common prefix first), which did not
    // touch the previous keystroke: a separate undo step.
    expect(typeAndCountUndo('ab cd\n', 'ab', 'x y')).toEqual({ text: 'abx y cd\n', steps: 1 });
    expect(typeAndCountUndo('ab  cd\n', 'ab', 'x  y')).toEqual({ text: 'abx  y  cd\n', steps: 1 });
  });

  it('writes no trailing space after text typed into an emptied task item', () => {
    const c = open('- [ ] a\n');
    const pos = at(c.projection.doc, 'a');
    pm(c, (tr) => tr.delete(pos, pos + 1));
    expect(c.text).toBe('- [ ]\n');
    for (const [k, ch] of [...'todo'].entries()) {
      const doc = c.projection.doc;
      c.applyTransaction(doc, EditorState.create({ doc }).tr.insertText(ch, pos + k).doc, { userEvent: 'input.type' });
      check(c);
    }
    expect(c.text).toBe('- [ ] todo\n');
  });

  it('writes a new <details> with an empty body as a details group, not as one raw HTML block', () => {
    const c = open('Intro\n');
    const s = c.projection.doc.type.schema;
    const details = s.nodes['details']!.create({ summary: 'More' }, s.nodes['paragraph']!.create());
    pm(c, (tr, doc) => tr.insert(doc.content.size, details));
    expect(c.text).toBe('Intro\n\n<details>\n<summary>More</summary>\n\n</details>\n');
    expect(c.projection.doc.child(1).type.name).toBe('details');
    // typing into the body gives it content between the blank lines
    const body = nodePos(c.projection.doc, 'details') + 2;
    pm(c, (tr) => tr.insertText('x', body));
    expect(c.text).toBe('Intro\n\n<details>\n<summary>More</summary>\n\nx\n\n</details>\n');
    // and emptying it again keeps the group (inside a quote too)
    pm(c, (tr) => tr.delete(body, body + 1));
    expect(c.text).toBe('Intro\n\n<details>\n<summary>More</summary>\n\n</details>\n');
    const q = open('> Intro\n');
    pm(q, (tr, doc) => tr.insert(nodePos(doc, 'paragraph') + doc.child(0).child(0).nodeSize, details));
    expect(q.text).toBe('> Intro\n>\n> <details>\n> <summary>More</summary>\n>\n> </details>\n');
  });
});

describe('neighbour validation beyond pairs (stage-2 fixes)', () => {
  it('notices two unchanged code blocks merging when the empty quote in front of them gets content (seed 109)', () => {
    // After an empty quote, micromark splits the two tab-indented code lines into two code blocks; once the quote
    // has a paragraph (and so a blank line after it), they are one code block. Only a check of the edited block
    // together with both following blocks sees that.
    const text = 'x\n\n>\n    \tq\n\t>\ti\n\nend\n';
    expect(keys(project(text).doc).length).toBe(5);
    const c = open(text);
    pm(c, (tr, doc) => tr.insertText('a', nodePos(doc, 'blockquote') + 2), true);
    expect(c.text.startsWith('x\n\n>a\n')).toBe(true);
  });
});

describe('links with entity-like text', () => {
  it('keeps a new link’s target and title as entered when they hold `&name;` or `&#n;` (not decoded by the parser)', () => {
    // Regression: `a&amp;b.md` was written as is and read back as `a&b.md`; `T &amp; C` as `T & C`.
    for (const href of ['a&amp;b.md', 'https://x.y/?q=1&lt;2', 'docs/r&#38;d.md', 'x y&amp;z.md']) {
      const c = open('Read this.\n');
      pm(c, (tr, d) => {
        const p = at(d, 'this');
        tr.addMark(p, p + 4, schema.marks['link']!.create({ href, title: 'T &amp; C' }));
      });
      // The text as written, read again from scratch.
      const reread = project(c.text).doc.firstChild!;
      let link: { readonly attrs: Record<string, unknown> } | undefined;
      reread.forEach((n) => (link ??= n.marks.find((m) => m.type.name === 'link')));
      expect([href, link?.attrs['href'], link?.attrs['title']]).toEqual([href, href, 'T &amp; C']);
    }
  });
});

describe('autolinks whose text is edited', () => {
  // Regression: an autolink whose target followed its edited text was written `[text](target)` (FR-EDIT-10).
  it.each([
    ['See <https://example.com/a> now.\n', 'example', 'gitedit', 'https://gitedit.com/a', 'See <https://gitedit.com/a> now.\n'],
    ['Mail <team@example.com> today.\n', 'team', 'docs', 'mailto:docs@example.com', 'Mail <docs@example.com> today.\n'],
    // Not an autolink any more, or the target is not the text: a link.
    ['See <https://example.com/a> now.\n', 'example', 'a b', 'https://a b.com/a', 'See [https://a b.com/a](<https://a b.com/a>) now.\n'],
    ['See <https://example.com/a> now.\n', 'example', 'gitedit', 'https://example.com/a', 'See [https://gitedit.com/a](https://example.com/a) now.\n'],
    // Regression: a `|` in a table cell is escaped, and a backslash is literal in `<…>`, so text and target gained one.
    [
      '| a | b |\n| --- | --- |\n| x | <https://example.com/page> |\n',
      'example',
      'exa|mple',
      'https://exa|mple.com/page',
      '| a | b |\n| --- | --- |\n| x | [https://exa\\|mple.com/page](https://exa\\|mple.com/page) |\n',
    ],
  ])('%j: %j → %j, target %s', (text, needle, replacement, href, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = at(d, needle);
      tr.insertText(replacement, p, p + needle.length);
      let from = -1;
      let to = -1;
      tr.doc.descendants((n, pos) => {
        if (n.isText && n.marks.some((m) => m.type.name === 'link')) [from, to] = [from < 0 ? pos : from, pos + n.nodeSize];
      });
      const link = schema.marks['link']!;
      tr.removeMark(from, to, link).addMark(from, to, link.create({ href, kind: 'autolink' }));
    });
    expect(c.text).toBe(expected);
  });
});

describe('reference links whose whole text is replaced', () => {
  // Regression: the new text had no frame left, so the link was written `[text](target)` and its definition was left
  // unused (find and replace, FR-EDIT-17, FR-EDIT-02).
  it.each([
    ['See [Acme][a].\n\n[a]: https://acme.example\n', 'https://acme.example', 'See [Contoso][a].\n\n[a]: https://acme.example\n'],
    ['| x |\n| - |\n| [Acme][a] |\n\n[a]: https://acme.example\n', 'https://acme.example', '| x |\n| - |\n| [Contoso][a] |\n\n[a]: https://acme.example\n'],
    // A target that is not the definition's any more: an inline link.
    ['See [Acme][a].\n\n[a]: https://acme.example\n', 'https://other.example', 'See [Contoso](https://other.example).\n\n[a]: https://acme.example\n'],
  ])('%j, target %s → %j', (text, href, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = at(d, 'Acme');
      const link = d
        .resolve(p + 1)
        .marks()
        .find((m) => m.type.name === 'link')!;
      tr.replaceWith(p, p + 4, schema.text('Contoso', [link.type.create({ ...link.attrs, href })]));
    });
    expect(c.text).toBe(expected);
  });
});

describe('a sub-list that can no longer follow the paragraph of its item', () => {
  // Regression: the line break after the item's text came from the old bytes, so an empty first sub-item made the text a
  // setext heading (`- a\n  -`) or more paragraph text (`1. a\n   1.`); it gets a blank line (the list becomes loose).
  it.each([
    ['- a\n  - s\n  - t\n', '- a\n\n  - \n  - s\n  - t\n'],
    ['1. a\n   1. s\n   2. t\n', '1. a\n\n   1. \n   1. s\n   2. t\n'],
    ['> - a\n>   - s\n', '> - a\n>\n>   - \n>   - s\n'],
  ])('%j → %j', (text, expected) => {
    const c = open(text);
    pm(
      c,
      (tr, d) => {
        const p = at(d, 's') - 2;
        tr.insert(p, schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create()));
      },
      true,
    );
    expect(c.text).toBe(expected);
    const kinds: string[] = [];
    c.projection.doc.descendants((n) => {
      if (n.isTextblock) kinds.push(n.type.name + ':' + n.textContent);
      return true;
    });
    expect(kinds).toEqual(['paragraph:a', 'paragraph:', 'paragraph:s', ...(text.includes('t') ? ['paragraph:t'] : [])]);
  });

  // Regression: the blank line stayed once the sub-item had text again and the list stayed loose, so every later
  // reprint of it wrote blank lines between its items too.
  const lists = (doc: PMNode): string[] => {
    const out: string[] = [];
    doc.descendants((n) => {
      if (n.type.name === 'bullet_list' || n.type.name === 'ordered_list') out.push(n.attrs['tight'] ? 'tight' : n.attrs['forcedLoose'] ? 'forced' : 'loose');
      return true;
    });
    return out;
  };
  it.each([
    ['- a\n  - s\n  - t\n', '- a\n  - x\n  - s\n  - t\n'],
    ['1. a\n   1. s\n   2. t\n', '1. a\n   1. x\n   1. s\n   2. t\n'],
    ['> - a\n>   - s\n', '> - a\n>   - x\n>   - s\n'],
  ])('the blank line goes again once the new first sub-item has text: %j → %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => void tr.insert(at(d, 's') - 2, schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create())), true);
    expect(lists(c.projection.doc)).toEqual(['forced', 'tight']);
    pm(c, (tr, d) => void tr.insertText('x', at(d, 's') - 4), true);
    expect(c.text).toBe(expected);
    expect(lists(c.projection.doc)).toEqual(['tight', 'tight']);
  });

  // Regression: projected from the bytes (undo, redo, opening the page) such a list was loose as written, so the blank
  // line stayed once the sub-item had text again.
  it.each([
    ['- a\n\n  - \n- b\n', ['forced', 'tight']],
    ['1. a\n\n   1. \n2. b\n', ['forced', 'tight']],
    ['- a\n\n  2. x\n- b\n', ['forced', 'tight']],
    ['- a\n  - x\n\n  Note\n- b\n', ['forced', 'tight']],
    ['> - a\n>\n>   - \n> - b\n', ['forced', 'tight']],
    // Blank lines the user wrote: between items, between two paragraphs, in front of a sub-list that could follow.
    ['- a\n\n- b\n', ['loose']],
    ['- a\n\n  more\n- b\n', ['loose']],
    ['- a\n\n  - x\n- b\n', ['loose', 'tight']],
    ['- a\n\n  - \n\n- b\n', ['loose', 'tight']],
  ])('%j is projected with the blank lines the printer writes as forced', (text, expected) => {
    expect(lists(project(text).doc)).toEqual(expected);
  });

  // Regression: a loose list printed tight because its blank line could not be written (the paragraph in front of it
  // was emptied) was taken as the user's tight list, so the text typed again came back without the blank line.
  it.each([
    ['- Install:\n\n  ```sh\n  npm i\n  ```\n- Run it\n', 'Install:', '- ```sh\n  npm i\n  ```\n- Run it\n'],
    ['1. a\n\n   > note\n2. b\n', 'a', '1. > note\n2. b\n'],
  ])('a loose list whose blank line could not be written is loose again once it can be: %j', (text, word, cleared) => {
    const c = open(text);
    pm(c, (tr, d) => void tr.delete(at(d, word), at(d, word) + word.length), true);
    expect(c.text).toBe(cleared);
    expect(lists(c.projection.doc)[0]).toBe('tight');
    pm(c, (tr, d) => void tr.insertText(word, nodePos(d, 'paragraph') + 1), true);
    expect(c.text).toBe(text);
    expect(lists(c.projection.doc)[0]).toBe('loose');
  });
});

describe('a list in a container that a blank line ends', () => {
  // Regression: micromark counts the blank `>` line after a list in a block quote (before another list) as a gap in
  // the list, so it was projected loose although no blank line is between its items (CommonMark: tight). A new item
  // then wrote blank lines between its untouched items.
  function tights(doc: PMNode): boolean[] {
    const out: boolean[] = [];
    doc.descendants((n) => {
      if (n.type.name === 'bullet_list' || n.type.name === 'ordered_list') out.push(n.attrs['tight'] as boolean);
      return true;
    });
    return out;
  }

  it.each([
    ['> - a\n> - b\n>\n> 1. q\n', [true, true]],
    ['> - a\n> - b\n>\n>\n> 1. q\n', [true, true]],
    ['> - a\n>   - s\n>\n> 1. q\n', [true, true, true]],
    ['- x\n  > - a\n  > - b\n  >\n  > 1. q\n', [true, true, true]],
    // Blank lines between the items, or between the blocks of an item, still make a list loose.
    ['> - a\n>\n> - b\n>\n> 1. q\n', [false, true]],
    ['> - a\n>\n>   b\n>\n> 1. q\n', [false, true]],
    ['- x\n  - a\n  - b\n\n  1. q\n', [false, true, true]],
    ['- a\n  >\n- b\n', [true]],
  ])('%j', (text, expected) => {
    expect(tights(project(text).doc)).toEqual(expected);
  });

  it.each([
    ['> - a\n> - b\n>\n> 1. q\n', '> - a\n> - \n> - b\n>\n> 1. q\n'],
    ['> 1. a\n> 2. b\n> 3. c\n>\n> - q\n> - r\n', '> 1. a\n> 2. \n> 2. b\n> 3. c\n>\n> - q\n> - r\n'],
    ['> Tip\n>\n> - a\n> - b\n>\n> 1. q\n', '> Tip\n>\n> - a\n> - \n> - b\n>\n> 1. q\n'],
  ])('a new item in %j leaves the other items as they are', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = at(d, 'a') + 2;
      tr.insert(p, schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create()));
    });
    expect(c.text).toBe(expected);
  });
});

describe('two lists of one type in a container joined into one', () => {
  // Regression: in a container the first list's bytes run on to the line of the second (`> - a\n> `); joined, that tail
  // was written after the last item, an empty `> ` line.
  it.each([
    ['> - a\n> * b\n> * c\n', '> - a\n> - b\n> - c\n'],
    ['> 1. a\n> 2) b\n> 3) c\n\nNext\n', '> 1. a\n> 2. b\n> 3. c\n\nNext\n'],
    // Regression: with a block after them, the first list's run-on tail stayed in front of that block as an empty line.
    ['> - a\n> * b\n>\n> p\n', '> - a\n> - b\n>\n> p\n'],
    ['> [!NOTE]\n> - a\n>\n> * b\n>\n> After the list.\n', '> [!NOTE]\n> - a\n> - b\n>\n> After the list.\n'],
  ])('%j → %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      let at = -1;
      d.descendants((n, pos) => {
        if (at < 0 && (n.type.name === 'bullet_list' || n.type.name === 'ordered_list')) at = pos + n.nodeSize;
        return at < 0;
      });
      tr.join(at);
    });
    expect(c.text).toBe(expected);
  });
});

describe('the first block of an alert', () => {
  // Regression: a `---` rule (or a `===` line) right under the `[!NOTE]` line made that line a setext heading, and the
  // alert was a quote with a heading.
  it('a rule or a line of `=` as the first block gets a blank line after the title', () => {
    let c = open('> [!NOTE]\n> one\n');
    pm(c, (tr, d) => {
      const p = nodePos(d, 'paragraph');
      tr.replaceWith(p, p + d.nodeAt(p)!.nodeSize, schema.nodes['horizontal_rule']!.create());
    });
    expect(c.text).toBe('> [!NOTE]\n>\n> ---\n');
    expect(c.projection.doc.firstChild!.type.name).toBe('alert');
    c = open('> [!TIP]\n> one\n');
    pm(c, (tr, d) => {
      const p = at(d, 'one');
      tr.insertText('===', p, p + 3);
    });
    expect(c.projection.doc.firstChild!.type.name).toBe('alert');
    expect(c.projection.doc.firstChild!.firstChild!.textContent).toBe('===');
  });
});

describe('the blank line written in front of a list whose first item is empty', () => {
  // Regression: the blank line an empty first item needs after a paragraph or an alert's title stayed once the item had
  // text again; a blank line the user wrote there stays.
  it.each([
    ['Steps:\n- one\n- two\n', 'Steps:\n\n- \n- two\n', 'Steps:\n- x\n- two\n'],
    ['> [!NOTE]\n> - one\n> - two\n', '> [!NOTE]\n>\n> - \n> - two\n', '> [!NOTE]\n> - x\n> - two\n'],
    ['> Steps:\n> - one\n', '> Steps:\n>\n> - \n', '> Steps:\n> - x\n'],
    ['Steps:\n\n- one\n', 'Steps:\n\n- \n', 'Steps:\n\n- x\n'],
    ['> [!NOTE]\n>\n> - one\n', '> [!NOTE]\n>\n> - \n', '> [!NOTE]\n>\n> - x\n'],
  ])('%j: the first item cleared and typed again', (text, cleared, typed) => {
    const c = open(text);
    const p = at(c.projection.doc, 'one');
    pm(c, (tr) => void tr.delete(p, p + 3));
    expect(c.text).toBe(cleared);
    pm(c, (tr) => void tr.insertText('x', p));
    expect(c.text).toBe(typed);
  });
});

describe('a list right under a paragraph whose first item starts with an empty item', () => {
  // Regression: a sub-item whose text was deleted in front of its own sub-item, whose text was deleted too, was written
  // `- - ` right under the paragraph. micromark checks every list that starts on that line against the open paragraph
  // (CommonMark: a list item cannot interrupt a paragraph when it starts with a blank line), so the inner empty item was
  // the text "-" (`1.` when numbered): the item was gone, and the text typed back landed next to the "-" (`- x- `).
  // Such a list gets the blank line an empty first item gets, which goes again once the innermost item has text.
  /** The nodes and their text (`toString` leaves out `tight`, which the blank line changes for a while). */
  const shape = (c: CanonicalDocument): string => c.projection.doc.toString();
  it.each([
    ['- w\n  - x\n    - y\n', '- w\n\n  - - \n'],
    ['- w\n  - x\n    1. y\n', '- w\n\n  - 1. \n'],
    ['> - w\n>   - x\n>     - y\n', '> - w\n>\n>   - - \n'],
    ['1. w\n   - x\n     - y\n', '1. w\n\n   - - \n'],
    ['- [ ] w\n  - x\n    - y\n', '- [ ] w\n\n  - - \n'],
    ['w\n- x\n  - y\n', 'w\n\n- - \n'],
    ['> [!NOTE]\n> - x\n>   - y\n', '> [!NOTE]\n>\n> - - \n'],
  ])('%j: the two texts deleted and typed again', (text, cleared) => {
    const c = open(text);
    const states: string[] = [shape(c)];
    const edit = (f: (tr: Transaction) => void): void => {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr;
      f(tr);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
      expect(shape(c)).toBe(tr.doc.toString());
      states.push(shape(c));
    };
    const px = at(c.projection.doc, 'x');
    edit((tr) => void tr.delete(px, px + 1));
    const py = at(c.projection.doc, 'y');
    edit((tr) => void tr.delete(py, py + 1));
    expect(c.text).toBe(cleared);
    edit((tr) => void tr.insertText('y', py));
    edit((tr) => void tr.insertText('x', px));
    expect(c.text).toBe(text);
    expect(states[4]).toBe(states[0]);
  });
});

describe('text typed into an item whose first block starts on the next line', () => {
  // Regression: an item whose text was deleted in front of a list whose first item starts with an empty item starts that
  // list on the next line (`-\n  - - `: on the marker line, `- - - ` is a thematic break). Text typed into the item again
  // went onto that next line (`-\n  x`): retyping what was deleted did not give the bytes back, and in a sub-list the
  // item's blank first line kept it from following its parent's text, so the blank line in front of it stayed and the
  // parent list stayed loose (CommonMark: a list item starting with a blank line cannot interrupt a paragraph).
  const shape = (c: CanonicalDocument): string => c.projection.doc.toString();
  it.each([
    ['- x\n  - y\n    - z\n', ['- x\n  - y\n\n    - \n', '- x\n\n  - - \n', '-\n  - - \n', '- x\n\n  - - \n', '- x\n  - y\n\n    - \n']],
    ['- p\n  - x\n    - y\n      - z\n', []],
    ['> - x\n>   - y\n>     - z\n', []],
    ['* p\n  * x\n    * y\n      * z\n', []],
    ['1. p\n   - x\n     - y\n       - z\n', []],
    ['> [!NOTE]\n> - p\n>   - x\n>     - y\n>       - z\n', []],
  ])('%j: the texts deleted from the innermost out and typed again', (text, texts) => {
    const c = open(text);
    const start = shape(c);
    const got: string[] = [];
    const edit = (f: (tr: Transaction) => void): void => {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr;
      f(tr);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
      expect(shape(c)).toBe(tr.doc.toString());
      got.push(c.text);
    };
    const words = ['z', 'y', 'x'];
    const places = words.map((w) => at(c.projection.doc, w));
    for (const [k, w] of words.entries()) edit((tr) => void tr.delete(places[k]!, places[k]! + w.length));
    for (const k of [2, 1, 0]) edit((tr) => void tr.insertText(words[k]!, places[k]!));
    expect(got.slice(0, texts.length)).toEqual(texts);
    expect(c.text).toBe(text);
    expect(shape(c)).toBe(start);
  });
});

describe('an item emptied of the block that started on the line after its marker', () => {
  // Regression: an item whose first block starts on the next line (`-\n  foo`) kept the line break and indent in front
  // of that block once the block was gone (its text deleted, Enter in the empty text in front of a sub-list that starts
  // there): `-\n  \n- b` is an item ending with a blank line, so the list became loose, and the text typed back went
  // onto the marker line with the blank line still under it (`- foo\n  \n- b`).
  /** Is every list in the document tight? */
  const tight = (c: CanonicalDocument): boolean => {
    let all = true;
    c.projection.doc.descendants((n) => {
      if ((n.type.name === 'bullet_list' || n.type.name === 'ordered_list') && n.attrs['tight'] !== true) all = false;
      return true;
    });
    return all;
  };
  it.each([
    ['-\n  foo\n- b\n', '-\n- b\n', '- foo\n- b\n'],
    ['> -\n>   foo\n> - b\n', '> -\n> - b\n', '> - foo\n> - b\n'],
    ['1.\n   foo\n2. b\n', '1.\n2. b\n', '1. foo\n2. b\n'],
    ['- a\n  - c\n  -\n    foo\n- b\n', '- a\n  - c\n  -\n- b\n', '- a\n  - c\n  - foo\n- b\n'],
  ])('%j: the text deleted and typed again', (text, emptied, retyped) => {
    const c = open(text);
    const p = at(c.projection.doc, 'foo');
    pm(c, (tr) => void tr.delete(p, p + 3));
    expect(c.text).toBe(emptied);
    expect(tight(c)).toBe(true);
    pm(c, (tr) => void tr.insertText('foo', p));
    expect(c.text).toBe(retyped);
    expect(tight(c)).toBe(true);
  });
  it.each([
    ['- x\n  - y\n    - z\n- b\n', '-\n  - - \n- b\n', '-\n-\n  - - \n- b\n'],
    ['> - x\n>   - y\n>     - z\n', '> -\n>   - - \n', '> -\n> -\n>   - - \n'],
  ])('%j: Enter in the emptied text in front of the sub-list', (text, emptied, split) => {
    const c = open(text);
    // The texts deleted from the innermost out: the sub-list goes onto the next line (`- - - ` is a thematic break).
    const places = ['z', 'y', 'x'].map((w) => at(c.projection.doc, w));
    for (const p of places) {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr.delete(p, p + 1);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
    }
    expect(c.text).toBe(emptied);
    pm(c, (tr) => void tr.split(places[2]!, 2));
    expect(c.text).toBe(split);
    expect(tight(c)).toBe(true);
  });
});

describe('an empty task item over a sub-list that becomes loose', () => {
  // Regression: a task item whose text was deleted in front of its sub-list has no GFM encoding (`- [ ]` is a list item
  // with the paragraph "[ ]"). When the sub-list became loose (a second paragraph in its item), the check that the bytes
  // mean the user's nodes with other `tight` values did not pair the task item with that list item, so the bytes were
  // adopted: the empty task item turned into a list item showing "[ ]".
  const shape = (c: CanonicalDocument): string => c.projection.doc.toString();
  it.each([
    ['- [ ] t\n  - [ ] a\n', '- [ ]\n  - [ ] a\n\n    b\n'],
    ['- [x] t\n  - a\n', '- [x]\n  - a\n\n    b\n'],
    ['> 1. [ ] t\n>    - a\n', '> 1. [ ]\n>    - a\n>\n>      b\n'],
  ])('%j: the text deleted, then a second paragraph in the sub-item', (text, loose) => {
    const c = open(text);
    const edit = (f: (tr: Transaction) => void): void => {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr;
      f(tr);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
      expect(shape(c)).toBe(tr.doc.toString());
    };
    const t = at(c.projection.doc, 't');
    edit((tr) => void tr.delete(t, t + 1));
    const a = at(c.projection.doc, 'a');
    edit((tr) => void tr.insert(a + 2, para('b')));
    expect(c.text).toBe(loose);
    expect(shape(c)).toContain('task_item(paragraph, ');
  });
});

describe('an empty first sub-item under an empty task item', () => {
  // Regression: a task item whose text was deleted in front of its sub-list writes `- [ ]` on a line of its own, which
  // is a paragraph to the parser. When the sub-list's first item became empty (Enter at its start), the line break the
  // text had in front of the sub-list was kept: `- [ ]\n  - ` made "[ ]" a setext heading (CommonMark 5.2: an empty
  // list item cannot interrupt a paragraph), the empty sub-item was gone and the task item a list item with a heading.
  // The sub-list gets the blank line it gets after text, which goes again once the sub-item has text.
  const shape = (c: CanonicalDocument): string => c.projection.doc.toString();
  it.each([
    ['- [ ] t\n  - s\n', '- [ ]\n\n  - \n  - s\n', '- [ ]\n  - x\n  - s\n'],
    ['- [x] t\n  - s\n', '- [x]\n\n  - \n  - s\n', '- [x]\n  - x\n  - s\n'],
    ['> - [ ] t\n>   - s\n', '> - [ ]\n>\n>   - \n>   - s\n', '> - [ ]\n>   - x\n>   - s\n'],
    ['1. [ ] t\n   - s\n', '1. [ ]\n\n   - \n   - s\n', '1. [ ]\n   - x\n   - s\n'],
    ['> [!NOTE]\n> - [ ] t\n>   - s\n', '> [!NOTE]\n> - [ ]\n>\n>   - \n>   - s\n', '> [!NOTE]\n> - [ ]\n>   - x\n>   - s\n'],
  ])('%j: the text deleted, Enter at the start of the sub-item, text typed into it', (text, empty, typed) => {
    const c = open(text);
    const edit = (f: (tr: Transaction) => void): void => {
      const doc = c.projection.doc;
      const tr = EditorState.create({ doc }).tr;
      f(tr);
      c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
      check(c);
      expect(shape(c)).toBe(tr.doc.toString());
    };
    const t = at(c.projection.doc, 't');
    edit((tr) => void tr.delete(t, t + 1));
    const p = at(c.projection.doc, 's');
    edit((tr) => void tr.split(p, 2));
    expect(c.text).toBe(empty);
    edit((tr) => void tr.insertText('x', p));
    expect(c.text).toBe(typed);
    expect(shape(c)).toContain('task_item(paragraph, ');
  });
});

describe('the other marker of a list next to the edge of the print window', () => {
  // Regression: the marker was picked from the blocks printed around the list only, and the list after it lay outside
  // that window: the rest of a list took the marker of that list (`* s` before `* t`), the two merged in the bytes and
  // the projection was out of sync.
  it.each([
    ['- a\n\nP\n\n- s\n\n* t\n', '- a\n\n+ s\n\n* t\n'],
    ['- a\n\nP\n\n- s\n* b\n', '- a\n\n+ s\n* b\n'],
    ['1. a\n\nP\n\n1. s\n\n1) b\n', '1) a\n\n1. s\n\n1) b\n'],
  ])('clearing the paragraph between the lists of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = at(d, 'P');
      tr.delete(p, p + 1);
    });
    expect(c.text).toBe(expected);
    expect(c.projection.doc.childCount).toBe(4);
  });

  // Regression: in a container the marker was picked against the list before it only, so the untouched list after it
  // (`* t`) was given another marker.
  it.each([
    ['> - a\n>\n> P\n>\n> - s\n>\n> * t\n', '> - a\n>\n> + s\n>\n> * t\n'],
    ['> [!TIP]\n> - a\n>\n> P\n>\n> - s\n>\n> * t\n', '> [!TIP]\n> - a\n>\n> + s\n>\n> * t\n'],
    ['- x\n  - a\n\n  P\n\n  - s\n\n  * t\n', '- x\n  - a\n\n  + s\n\n  * t\n'],
    ['> 1. a\n>\n> P\n>\n> 1. s\n>\n> 1) t\n', '> 1) a\n>\n> 1. s\n>\n> 1) t\n'],
  ])('clearing the paragraph between the lists in a container of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = at(d, 'P');
      tr.delete(p, p + 1);
    });
    expect(c.text).toBe(expected);
  });
});

describe('the numbers of items that leave an ordered list and join it again', () => {
  // Regression: the rest of a list split off (Enter twice) was numbered anew, and so were its items once joined to the
  // list again (Backspace): `1. a\n1. b\n1. c` came back as `1. a\n2. b\n3. c`.
  it.each([
    ['1. a\n1. b\n1. c\n', '1. a\n\n2) b\n1) c\n'],
    ['3. a\n4. b\n7. c\n', '3. a\n\n4) b\n7) c\n'],
    ['> 1. a\n> 1. b\n> 1. c\n', '> 1. a\n> 2) b\n> 1) c\n'],
    // A list that counts up numbers them on.
    ['1. a\n2. b\n3. c\n', '1. a\n\n2) b\n3) c\n'],
  ])('%j split after its first item and joined again', (text, split) => {
    const c = open(text);
    const pos = nodePos(c.projection.doc, 'ordered_list');
    pm(c, (tr, d) => {
      const list = d.nodeAt(pos)!;
      const rest = list.type.create({ ...list.attrs, blockId: null, start: (list.attrs['start'] as number) + 1 }, [list.child(1), list.child(2)]);
      tr.replaceWith(pos, pos + list.nodeSize, [list.copy(Fragment.from(list.child(0))), schema.nodes['paragraph']!.create(), rest]);
    });
    expect(c.text).toBe(split);
    pm(c, (tr, d) => {
      const head = d.nodeAt(pos)!;
      const rest = d.nodeAt(pos + head.nodeSize + 2)!;
      tr.replaceWith(pos, pos + head.nodeSize + 2 + rest.nodeSize, head.copy(head.content.append(rest.content)));
    });
    expect(c.text).toBe(text);
  });
});

describe('an item whose first block is a list with an empty first item', () => {
  // Regression: the item's marker line held the markers of every level (`- - - `), a thematic break, and the lines
  // after it an indented code block: the list was gone (FR-EDIT-02).
  const item = (...blocks: PMNode[]): PMNode => schema.nodes['list_item']!.create(null, blocks);
  const empty = (): PMNode => item(schema.nodes['paragraph']!.create());

  it.each([
    ['- - - a\n', '-\n  - - \n    - a\n'],
    ['* * * a\n', '*\n  * * \n    * a\n'],
    ['> - - - a\n', '> -\n>   - - \n>     - a\n'],
    ['- - - - a\n', '- -\n    - - \n      - a\n'],
  ])('an empty item in front of the innermost item of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => void tr.insert(at(d, 'a') - 2, empty()));
    expect(c.text).toBe(expected);
    expect(c.projection.doc.firstChild!.type.name).toBe(text.startsWith('>') ? 'blockquote' : 'bullet_list');
  });

  // Property: nested lists that start on their item's marker line, whose innermost first item has no text, never print a
  // first line that is a thematic break, and mean what the editor holds.
  it('the marker line of nested lists is never a thematic break', () => {
    const marker = fc.constantFrom('-', '*', '+', '1.', '1)');
    fc.assert(
      fc.property(fc.array(marker, { minLength: 2, maxLength: 5 }), fc.boolean(), fc.boolean(), (markers, more, quote) => {
        const listOf = (m: string, items: PMNode[]): PMNode =>
          m.length === 1 ? schema.nodes['bullet_list']!.create({ bullet: m }, items) : schema.nodes['ordered_list']!.create({ delimiter: m.slice(-1) }, items);
        let node = listOf(markers[markers.length - 1]!, more ? [empty(), item(para('a'))] : [empty()]);
        for (let k = markers.length - 2; k >= 0; k--) node = listOf(markers[k]!, [item(node)]);
        if (quote) node = schema.nodes['blockquote']!.create(null, [node]);
        const c = open('x\n');
        pm(c, (tr, d) => void tr.replaceWith(0, d.content.size, node));
        const line = c.text.split('\n')[0]!.replace(/^> ?/, '');
        expect(line).not.toMatch(/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/);
        expect(c.projection.doc.firstChild!.type.name).toBe(node.type.name);
      }),
      { numRuns: 300 },
    );
  });
});

describe('a list in a quote or alert edited next to the other blocks of the container', () => {
  // Regression: these list prints did not validate, and the whole quote or alert was printed again without its bytes:
  // tables, numbers, lazy lines, escapes and blank lines the user had not touched changed (FR-EDIT-02).
  const lastEmpty = (doc: PMNode): number => {
    let p = -1;
    doc.descendants((n, pos) => {
      if (n.type.name === 'paragraph' && n.content.size === 0) p = pos + 1;
      return true;
    });
    return p;
  };

  // The blank `>` line after the list belongs to the innermost last list: an item added after it stays at the end.
  it.each([
    ['> - a\n>\n> * c\n>   - d\n>\n> p\n', '> - a\n>\n> * c\n>   - d\n> * \n>\n> p\n', '> - a\n>\n> * c\n>   - d\n> * e\n>\n> p\n'],
    [
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n>\n> p\n',
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n> - \n>\n> p\n',
      '> [!TIP]\n> 3. x\n> 7. y\n>\n> - c\n>   - d\n> - e\n>\n> p\n',
    ],
  ])('a new last item of the last list in %j', (text, added, typed) => {
    const c = open(text);
    pm(c, (tr, d) => {
      // After the item of `c`: its paragraph, the list of `d` and the item close there.
      const p = at(d, 'd') + 1 + 4;
      tr.insert(p, schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create()));
    });
    expect(c.text).toBe(added);
    pm(c, (tr, d) => void tr.insertText('e', lastEmpty(d)));
    expect(c.text).toBe(typed);
  });

  it.each([
    ['> - a\n>   - b\n>\n> * c\n', '> - a\n>   - b\n> - \n>\n> * c\n'],
    ['> - a\n>   - b\n>\n>\n> p\n', '> - a\n>   - b\n> - \n>\n>\n> p\n'],
  ])('a new last item of the list in %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = nodePos(d, 'bullet_list');
      tr.insert(p + d.nodeAt(p)!.nodeSize - 1, schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create()));
    });
    expect(c.text).toBe(expected);
  });

  // An empty last item typed into gets the blank line that keeps the paragraph after it out of the item.
  it.each([
    ['> - a\n>\n> * x\n> * \n> p\n', '> - a\n>\n> * x\n> * w\n>\n> p\n'],
    ['> - a\n>\n> * \n> p\n', '> - a\n>\n> * w\n>\n> p\n'],
    ['> 1. a\n>\n> 1) \n> p\n', '> 1. a\n>\n> 1) w\n>\n> p\n'],
  ])('typing into the empty last item of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => void tr.insertText('w', lastEmpty(d)));
    expect(c.text).toBe(expected);
  });

  // A list turned into the other kind prints its items anew: the blank `>` line the innermost list of its last item
  // owned stays between it and the next block.
  it.each([
    ['> - a\n>   - b\n>\n> | a | b |\n> |---|:-:|\n', '> 1. a\n>    - b\n>\n> | a | b |\n> |---|:-:|\n'],
    ['> - a\n>   - b\n> > deeper quote\nlazy line\n', '> 1. a\n>    - b\n> > deeper quote\nlazy line\n'],
    ['> [!NOTE]\n> Intro\nlazy\n>\n> - a\n>   - b\n>\n> 1. one\n> 1. two\n', '> [!NOTE]\n> Intro\nlazy\n>\n> 1) a\n>    - b\n>\n> 1. one\n> 1. two\n'],
  ])('%j: the list turned into a numbered list', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = nodePos(d, 'bullet_list');
      const list = d.nodeAt(p)!;
      tr.setNodeMarkup(p, schema.nodes['ordered_list']!, { blockId: list.attrs['blockId'], tight: list.attrs['tight'] });
    });
    expect(c.text).toBe(expected);
  });

  // A new block after such a list starts on the line those bytes run on to, after the blank line.
  it.each([
    ['> - a\n>   - b\n>\n> p\n', '> - a\n>   - b\n>\n> x\n>\n> p\n'],
    ['> - a\n>   - b\n> > q\n', '> - a\n>   - b\n>\n> x\n>\n> > q\n'],
  ])('a paragraph inserted after the list of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = nodePos(d, 'bullet_list');
      tr.insert(p + d.nodeAt(p)!.nodeSize, para('x'));
    });
    expect(c.text).toBe(expected);
  });

  // A block that does not validate as edited is printed again with only the changed blocks of its quote or alert anew:
  // the others keep their bytes, and so do the blank lines between them.
  it.each([
    ['> Intro\nlazy\n>\n> - a\n>   > q\n>\n> | a |\n> |:-|\n', '> Intro\\ lazy\n>\n> - a\n>   > q\n>\n> | a |\n> |:-|\n'],
    ['> [!NOTE]\n> Intro\nlazy\n>\n> 1. one\n> 1. two\n>\n> | a |\n> |:-|\n', '> [!NOTE]\n> Intro\\ lazy\n>\n> 1. one\n> 1. two\n>\n> | a |\n> |:-|\n'],
  ])('a backslash typed at the end of the first line of %j', (text, expected) => {
    const c = open(text);
    pm(c, (tr, d) => void tr.insertText('\\', at(d, 'Intro') + 5));
    expect(c.text).toBe(expected);
  });
});

describe('a setext heading that starts an item with `[ ]`', () => {
  // Regression: after a Source edit left `- [ ] a\n  - ` (a setext heading "[ ] a" in an item), every letter typed into
  // the heading wrote its `[ ]` as `\[ \]`. Only the first paragraph of an item can be a task's text (GFM); a heading
  // keeps the text "[ ]" as written, so the bytes the user did not touch keep theirs (FR-EDIT-02).
  it.each(['- [ ] a\n  - \n', '- [x] a b\n  ---\n', '# Head\n\n> 1. [ ] a\n>    ===\n\nTail.\n', '* [X]\n  -\n', '- [ ] a\n  b\n  -\n'])(
    'typing anywhere into the heading of %j inserts only the letter',
    (text) => {
      const heading = (d: PMNode): number => nodePos(d, 'heading', text.startsWith('# ') ? 1 : 0);
      const size = open(text).projection.doc.nodeAt(heading(open(text).projection.doc))!.content.size;
      const failed: string[] = [];
      for (let k = 0; k <= size; k++) {
        const c = open(text);
        const d = c.projection.doc;
        const p = heading(d) + 1 + k;
        const offset = pmToOffset(c.projection, p);
        pm(c, (tr) => void tr.insertText('x', p));
        if (c.text !== text.slice(0, offset) + 'x' + text.slice(offset)) failed.push(JSON.stringify(c.text));
      }
      expect(failed).toEqual([]);
    },
  );
});

describe('a task item without text in front of its blocks', () => {
  // Regression: such a task item (Turn into task list on an item whose first block is not a paragraph) has no GFM
  // encoding and is written as a list item whose first block is the paragraph "[ ]". Its blocks were paired with the
  // bytes one block too early ("# " with the "[ ]" line), so a print of the item wrote them anew: typing in a sibling
  // item rewrote an empty heading `# ` as `#`, typing into a setext heading rewrote its underline, and the caret in
  // its blocks mapped to the "[ ]" line (FR-EDIT-02, FR-EDIT-01).
  /** `text` with the first list item turned into a task item without its "[ ]" paragraph, as the editor's command does. */
  function boxed(text: string): CanonicalDocument {
    const c = open(text);
    pm(c, (tr, d) => {
      const p = nodePos(d, 'list_item');
      const item = d.nodeAt(p)!;
      const kids: PMNode[] = [];
      item.forEach((k, _o, i) => void (i > 0 && kids.push(k)));
      tr.replaceWith(p, p + item.nodeSize, schema.nodes['task_item']!.create({ checked: false }, kids));
    });
    expect(c.text).toBe(text);
    expect(c.projection.doc.nodeAt(nodePos(c.projection.doc, 'task_item'))!.firstChild!.type.name).not.toBe('paragraph');
    return c;
  }

  it.each([
    ['- [ ]\n  # \n- b\n', 'b', '- [ ]\n  # \n- xb\n'],
    ['# Head\n\n- [ ]\n  # \n  - s\n- b\n\nTail.\n', 'b', '# Head\n\n- [ ]\n  # \n  - s\n- xb\n\nTail.\n'],
    ['> - [x]\n>   ## \n>\n> - b\n', 'b', '> - [x]\n>   ## \n>\n> - xb\n'],
    ['- [ ]\n\n  Text:\n  -----\n', 'Text', '- [ ]\n\n  xText:\n  -----\n'],
    ['- [ ]\n  ## Two #\n  - s\n', 'Two', '- [ ]\n  ## xTwo #\n  - s\n'],
  ])('%j: typing in front of %j keeps the other bytes', (text, needle, typed) => {
    const c = boxed(text.replace('[x]', '[ ]'));
    if (text.includes('[x]'))
      pm(c, (tr, d) => void tr.setNodeMarkup(nodePos(d, 'task_item'), null, { ...d.nodeAt(nodePos(d, 'task_item'))!.attrs, checked: true }));
    expect(c.text).toBe(text);
    pm(c, (tr, d) => void tr.insertText('x', at(d, needle)));
    expect(c.text).toBe(typed);
  });

  it('maps the caret into its blocks, not to the "[ ]" line', () => {
    const text = '- [ ]\n\n  Text:\n  -----\n  - sub\n';
    const c = boxed(text);
    for (const needle of ['Text', 'sub']) {
      const p = at(c.projection.doc, needle);
      expect(pmToOffset(c.projection, p)).toBe(text.indexOf(needle));
      expect(offsetToPm(c.projection, text.indexOf(needle))).toBe(p);
    }
  });

  it('text typed into it goes on the "[ ]" line, the blocks after it keep their bytes', () => {
    const c = boxed('- [ ]\n  # T\n  - s\n- b\n');
    pm(c, (tr, d) => void tr.insert(nodePos(d, 'task_item') + 1, para('x')));
    expect(c.text).toBe('- [ ] x\n  # T\n  - s\n- b\n');
  });
});

describe("a task item's text on the line after its checkbox", () => {
  // Regression: GFM's task list extension starts such a text (a Source edit can write it) at the start of its line,
  // before the line's container prefix, so every print of the text dropped that prefix: typing "x" after "1." in
  // `- a\n  - [ ]\n    1. ` wrote `1.x ` at the line start, and in a quote the `>` went too (FR-EDIT-02).
  it.each([
    ['- a\n  - [ ]\n    1. ', '1.', 'end', '- a\n  - [ ]\n    1.x '],
    ['- a\n  - [ ]\n    Do this\n', 'Do this', 'start', '- a\n  - [ ]\n    xDo this\n'],
    ['- [ ]\n  Do this\n', 'Do this', 'bold', '- [ ]\n  **Do this**\n'],
    ['> - [x]\n>   Do this\n>   and that\n', 'Do this', 'start', '> - [x]\n>   xDo this\n>   and that\n'],
    ['- [ ]\n\tDo this\n', 'Do this', 'replace', '- [ ]\n\tDone\n'],
  ])('%j: %s at %j keeps the prefix of its line', (text, needle, edit, want) => {
    const c = open(text);
    pm(c, (tr, d) => {
      const from = at(d, needle);
      const to = from + needle.length;
      if (edit === 'start') tr.insertText('x', from);
      else if (edit === 'end') tr.insertText('x', to);
      else if (edit === 'bold') tr.addMark(from, to, schema.marks['strong']!.create());
      else tr.insertText('Done', from, to);
    });
    expect(c.text).toBe(want);
  });

  it('maps the caret to the text, after the prefix', () => {
    const text = '> - [ ]\n>   Do this\n';
    const c = open(text);
    const p = at(c.projection.doc, 'Do this');
    expect(pmToOffset(c.projection, p)).toBe(text.indexOf('Do this'));
    expect(offsetToPm(c.projection, text.indexOf('Do this'))).toBe(p);
  });
});

describe('moving a list that ends in an unclosed fence to or from the end of the page', () => {
  // Regression (found by a WYSIWYG fuzz): the list's bytes end with the line break its open fence takes in, and the
  // page's final line break followed the old last block. Moved to the end, both were written, a blank line was added
  // to the code and Edit went out of sync with the text; moved away from the end, the page lost its final line break.
  const move = (text: string, from: number, to: number): string => {
    const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const doc = canon.projection.doc;
    const order = [...Array(doc.childCount).keys()];
    order.splice(to, 0, ...order.splice(from, 1));
    const next = doc.copy(Fragment.from(order.map((i) => doc.child(i))));
    canon.applyTransaction(doc, EditorState.create({ doc }).tr.replaceWith(0, doc.content.size, next.content).doc, { userEvent: 'input' });
    assertProjectionInSync(canon.text, canon.projection);
    return canon.text;
  };
  it.each([
    ['- ```\n  item code\n\nPara\n', 'Para\n\n- ```\n  item code\n'],
    ['- a\n- ```\n  code\n\nPara\n', 'Para\n\n- a\n- ```\n  code\n'],
  ])('%j to the end', (text, want) => {
    expect(move(text, 0, 1)).toBe(want);
    expect(move(want, 1, 0)).toBe(text);
  });
});
