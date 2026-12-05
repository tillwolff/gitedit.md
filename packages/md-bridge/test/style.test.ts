import { assert, describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { parse } from '@gitedit/markdown';
import { applyEdits } from '@gitedit/text';
import {
  DEFAULT_REPO_STYLE,
  assertProjectionInSync,
  formatBlock,
  formatDocument,
  inferRepoStyle,
  markdownToSlice,
  semanticKey,
  type Projection,
  type RepoStyle,
} from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { STRUCTURES } from './fixtures/structures';
import { freshBlock } from './ops';
import { print, project, schema } from './helpers';

/** Repo style for new content (FR-EDIT-03), line wrapping (Q-07), Format page / Format table (FR-LINT-02, Q-06). */

const style = (o: Partial<RepoStyle>): RepoStyle => ({ ...DEFAULT_REPO_STYLE, ...o });

function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

/** Appends `node` at the end of the document and prints the transaction. */
function append(text: string, node: PMNode, st: RepoStyle): string {
  const proj = project(text);
  const tr = EditorState.create({ doc: proj.doc }).tr.insert(proj.doc.content.size, node);
  const out = print(text, proj, tr.doc, st);
  assertProjectionInSync(out.text, out.result.projection);
  expect(out.result.corrective).toBe(false);
  return out.text;
}

function edit(text: string, st: RepoStyle, f: (tr: import('prosemirror-state').Transaction, p: Projection) => void): string {
  const proj = project(text);
  const tr = EditorState.create({ doc: proj.doc }).tr;
  f(tr, proj);
  const out = print(text, proj, tr.doc, st);
  assertProjectionInSync(out.text, out.result.projection);
  expect(keys(out.result.projection.doc)).toEqual(keys(project(out.text).doc));
  return out.text;
}

function textPos(doc: PMNode, needle: string): number {
  let at = -1;
  doc.descendants((n, pos) => {
    if (at < 0 && n.isText && n.text!.includes(needle)) at = pos + n.text!.indexOf(needle);
    return at < 0;
  });
  if (at < 0) throw new Error(`not found: ${needle}`);
  return at;
}

describe('repo style for new content (FR-EDIT-03)', () => {
  it('writes new blocks in the repo style (the file keeps its final newline)', () => {
    const base = 'Intro.\n';
    const cases: [PMNode, RepoStyle, string][] = [
      [freshBlock('bullet', 'a'), style({ bullet: '*' }), '* a\n* second'],
      [freshBlock('ordered', 'a'), style({ orderedDelimiter: ')' }), '3) a\n4) next'],
      [freshBlock('task', 'a'), style({ bullet: '+' }), '+ [x] a\n+ [ ] todo'],
      [freshBlock('paragraph', 'x'), style({ emphasis: '*', strong: '__' }), 'x *em* and __bold__'],
      [freshBlock('heading', 'Title'), style({ headingStyle: 'setext' }), 'Title\n-----'],
      [freshBlock('heading', 'Title'), style({ headingStyle: 'atx' }), '## Title'],
      [freshBlock('hr', ''), style({ rule: '***' }), '***'],
      [freshBlock('mermaid', ''), style({ fence: '~' }), '~~~mermaid\nflowchart LR\n  a --> b\n~~~'],
      [freshBlock('table', 'v'), DEFAULT_REPO_STYLE, '| Name | Value |\n| ---- | :---: |\n| v    |       |'],
      [freshBlock('alert', 'Careful'), DEFAULT_REPO_STYLE, '> [!TIP]\n> Careful'],
      [freshBlock('mathDollar', ''), DEFAULT_REPO_STYLE, '$$\nx^2 + y^2\n$$'],
      [freshBlock('details', 'Body'), DEFAULT_REPO_STYLE, '<details>\n<summary>More</summary>\n\nBody\n\n</details>'],
    ];
    for (const [node, st, expected] of cases) expect(append(base, node, st)).toBe(`Intro.\n\n${expected}\n`);
  });

  it('prefers the style the block already uses', () => {
    // `+` bullets and `*` emphasis in the block win over the repo style.
    const text = '+ one *a*\n+ two\n';
    const out = edit(text, style({ bullet: '-', emphasis: '_' }), (tr, p) => {
      const at = textPos(p.doc, 'two') + 3;
      tr.insert(at, schema.text(' new', [schema.marks['em']!.create()]));
      let end = 0;
      p.doc.forEach((n, pos) => {
        if (n.type.name === 'bullet_list') end = pos + n.nodeSize - 1;
      });
      tr.insert(tr.mapping.map(end), schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create(null, schema.text('three'))));
    });
    expect(out).toBe('+ one *a*\n+ two *new*\n+ three\n');
  });
});

describe('lineWrap (FR-EDIT-03, Q-07)', () => {
  const para = 'This paragraph is hard-wrapped by hand\nat odd places so that a rewrap is visible\nin the output.';

  it('preserve: an edit changes only the edited line', () => {
    const text = `${para}\n`;
    const out = edit(text, DEFAULT_REPO_STYLE, (tr, p) => tr.insertText('nicely ', textPos(p.doc, 'hard')));
    expect(out).toBe('This paragraph is nicely hard-wrapped by hand\nat odd places so that a rewrap is visible\nin the output.\n');
  });

  it('a column number rewraps the whole edited paragraph and leaves the others alone', () => {
    const text = `# Title\n\n${para}\n\nUntouched paragraph that is much longer than the wrap width of the repository.\n`;
    const out = edit(text, style({ lineWrap: 30 }), (tr, p) => tr.insertText('nicely ', textPos(p.doc, 'hard')));
    const [, edited, untouched] = out.split('\n\n');
    expect(edited).toBe('This paragraph is nicely\nhard-wrapped by hand at odd\nplaces so that a rewrap is\nvisible in the output.');
    for (const line of edited!.split('\n')) expect(line.length).toBeLessThanOrEqual(30);
    expect(untouched).toBe('Untouched paragraph that is much longer than the wrap width of the repository.\n');
  });

  it('wraps inside containers with the continuation prefix, never inside code or in front of block syntax', () => {
    const text = '- item\n';
    const out = edit(text, style({ lineWrap: 24 }), (tr, p) => {
      const at = textPos(p.doc, 'item');
      tr.replaceWith(at, at + 4, [
        schema.text('item with words and '),
        schema.text('some code', [schema.marks['code']!.create()]),
        schema.text(' then - a dash and 1. a number and more words'),
      ]);
    });
    const lines = out.split('\n').filter((l) => l !== '');
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0]!.startsWith('- item')).toBe(true);
    for (const line of lines.slice(1)) {
      assert.isTrue(line.startsWith('  '), line);
      assert.isFalse(/^\s*(?:-|\d\.)\s/.test(line), line);
    }
    expect(out).toContain('`some code`');
  });
});

describe('Format page and Format table (FR-LINT-02, Q-06)', () => {
  const messy = [
    '---',
    'title: x',
    '---',
    '',
    'Setext title',
    '============',
    '',
    '* one *em*',
    '* two __strong__',
    '',
    '',
    '',
    'A hard-wrapped',
    'paragraph.',
    '',
    '~~~js',
    'code();',
    '~~~',
    '',
    '| a | long header |',
    '|---|---|',
    '| wider cell | x |',
    '',
    '!!! note "Raw"',
    '    kept as written',
    '',
  ].join('\n');

  it('reprints every block in the repo style, keeps raw syntax and line breaks, and is idempotent', () => {
    const edits = formatDocument(parse(messy), DEFAULT_REPO_STYLE);
    const out = applyEdits(messy, edits);
    expect(out).toBe(
      [
        '---',
        'title: x',
        '---',
        '',
        '# Setext title',
        '',
        '- one _em_',
        '- two **strong**',
        '',
        'A hard-wrapped',
        'paragraph.',
        '',
        '```js',
        'code();',
        '```',
        '',
        '| a          | long header |',
        '| ---------- | ----------- |',
        '| wider cell | x           |',
        '',
        '!!! note "Raw"',
        '    kept as written',
        '',
      ].join('\n'),
    );
    expect(keys(project(out).doc)).toEqual(keys(project(messy).doc));
    expect(formatDocument(parse(out), DEFAULT_REPO_STYLE)).toEqual([]);
  });

  it('keeps lists that follow each other separate (another marker instead of the repo one)', () => {
    // Regression: each list was reprinted with the repo marker on its own, so two lists that were separate only by
    // their markers became one loose list (`- a\n\n* b` -> `- a\n\n- b`) and the second ordered list continued the first.
    const cases: [string, string][] = [
      ['- a\n\n* b\n', '- a\n\n* b\n'],
      ['- a\n* b\n', '- a\n* b\n'],
      // The first list avoids the marker the second one has, so the second keeps it.
      ['* a\n\n- b\n', '* a\n\n- b\n'],
      ['* a\n\n+ b\n\n- c\n', '- a\n\n* b\n\n- c\n'],
      ['+ a\n\n* b\n\n+ c\n\n* d\n', '- a\n\n* b\n\n- c\n\n* d\n'],
      ['1. a\n\n1) b\n', '1. a\n\n1) b\n'],
      ['1) a\n\n1. b\n\n1) c\n', '1) a\n\n1. b\n\n1) c\n'],
      ['1) a\n\n- b\n\n1) c\n', '1. a\n\n- b\n\n1. c\n'],
      ['* a\n\nText.\n\n* b\n', '- a\n\nText.\n\n- b\n'],
    ];
    for (const [text, want] of cases) {
      const out = applyEdits(text, formatDocument(parse(text), DEFAULT_REPO_STYLE));
      expect({ text, out }).toEqual({ text, out: want });
      expect(keys(project(out).doc)).toEqual(keys(project(text).doc));
      expect(formatDocument(parse(out), DEFAULT_REPO_STYLE)).toEqual([]);
    }
    // Format of one list block avoids the markers of the lists around it too.
    const text = '* a\n\n+ b\n\n- c\n';
    const proj = project(text);
    const [first, middle] = proj.blocks.records.filter((r) => r.kind === 'list');
    expect(formatBlock(text, proj, middle!.id, DEFAULT_REPO_STYLE)).toEqual([]);
    expect(applyEdits(text, formatBlock(text, proj, first!.id, DEFAULT_REPO_STYLE))).toBe('- a\n\n+ b\n\n- c\n');
  });

  it('writes inline math as $x$ wherever that form reads as math, in every block (FR-LINT-02)', () => {
    // Regression: Format page printed every formula in GitHub's `` $`x`$ `` form, which renderers other than GitHub
    // (remark-math, MkDocs, Obsidian, VS Code) do not read as math, so every formula of the page was in the diff.
    const cases: [string, string][] = [
      ['# Euler\n\nThe identity $e^{i\\pi} + 1 = 0$ holds.\n\n* one\n* two\n', '# Euler\n\nThe identity $e^{i\\pi} + 1 = 0$ holds.\n\n- one\n- two\n'],
      ['Inline $x^2$ and $`y`$, ($z$).\n\n* a\n', 'Inline $x^2$ and $y$, ($z$).\n\n- a\n'],
      [
        'Setext $a$\n===\n\n* $b$ and _$c$_\n\n| $d$ | e |\n|---|---|\n| f | $g$ |\n',
        '# Setext $a$\n\n- $b$ and _$c$_\n\n| $d$ | e   |\n| --- | --- |\n| f   | $g$ |\n',
      ],
      // `$x$` needs non-alphanumeric neighbours and no space at the edges: the backtick form stays where it is needed.
      ['* x$`a`$y and $` b`$ and $`c\\`$\n', '- x$`a`$y and $` b`$ and $`c\\`$\n'],
    ];
    for (const [text, want] of cases) {
      const out = applyEdits(text, formatDocument(parse(text), DEFAULT_REPO_STYLE));
      expect({ text, out }).toEqual({ text, out: want });
      expect(keys(project(out).doc)).toEqual(keys(project(text).doc));
      expect(formatDocument(parse(out), DEFAULT_REPO_STYLE)).toEqual([]);
    }
    // The other line-wrap settings print the same way.
    expect(applyEdits('A $b$\nc\n', formatDocument(parse('A $b$\nc\n'), style({ lineWrap: 'none' })))).toBe('A $b$ c\n');
  });

  it('joins or rewraps paragraphs with lineWrap none or a column number', () => {
    const text = 'A hard-wrapped\nparagraph with several\nwords in it.\n';
    expect(applyEdits(text, formatDocument(parse(text), style({ lineWrap: 'none' })))).toBe('A hard-wrapped paragraph with several words in it.\n');
    expect(applyEdits(text, formatDocument(parse(text), style({ lineWrap: 20 })))).toBe('A hard-wrapped\nparagraph with\nseveral words in it.\n');
  });

  it('realigns a table whose rows a cell edit left ragged', () => {
    const text = 'Intro.\n\n| Option | Default |\n| ------ | ------- |\n| `--force-all` | false |\n| x      | true    |\n';
    const proj = project(text);
    const table = proj.blocks.records.find((r) => r.kind === 'table')!;
    const out = applyEdits(text, formatBlock(text, proj, table.id, DEFAULT_REPO_STYLE));
    expect(out).toBe('Intro.\n\n| Option        | Default |\n| ------------- | ------- |\n| `--force-all` | false   |\n| x             | true    |\n');
    expect(formatBlock(text, proj, proj.blocks.records[0]!.id)).toEqual([]);
  });
});

describe('markdownToSlice (paste, insertMarkdown)', () => {
  it('turns one paragraph into an open slice and blocks into a closed one, without block ids', () => {
    const inline = markdownToSlice('**bold** and _em_');
    expect([inline.openStart, inline.openEnd, inline.content.childCount]).toEqual([1, 1, 1]);
    expect(inline.content.firstChild!.attrs['blockId']).toBeNull();
    const blocks = markdownToSlice('- a\n- b\r\n\r\n---\ntitle: x\n---\n');
    expect(blocks.openStart).toBe(0);
    const types: string[] = [];
    blocks.content.forEach((n) => types.push(n.type.name));
    expect(types).toEqual(['bullet_list', 'horizontal_rule', 'heading']);
  });

  it('inserts pasted Markdown in the repo style', () => {
    const text = 'Before paste.\n';
    const proj = project(text);
    const slice = markdownToSlice('* pasted *list*\n* items');
    const tr = EditorState.create({ doc: proj.doc }).tr.replace(proj.doc.content.size, proj.doc.content.size, slice);
    const out = print(text, proj, tr.doc, DEFAULT_REPO_STYLE);
    expect(out.text).toBe('Before paste.\n\n- pasted _list_\n- items\n');
  });
});

describe('inferRepoStyle', () => {
  it('finds the dominant style of existing documents', () => {
    const docs = ['* a\n* b\n\n*x* and __y__\n', 'Title\n=====\n\n* c\n', SAMPLE].map((t) => parse(t));
    expect(inferRepoStyle(docs)).toMatchObject({ bullet: '*', emphasis: '*', strong: '__', headingStyle: 'setext' });
    expect(inferRepoStyle(parse(STRUCTURES)).bullet).toBe('-');
    expect(inferRepoStyle(parse('- a\n\n_e_ **s**\n\n# H\n'))).toMatchObject({ bullet: '-', emphasis: '_', strong: '**', headingStyle: 'atx' });
  });
});
