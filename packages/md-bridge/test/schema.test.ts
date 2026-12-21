import { describe, expect, it } from 'vitest';
import { ChangeSet, EditorState as CMState } from '@codemirror/state';
import { EditorState } from 'prosemirror-state';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { applyEdits } from '@gitedit/text';
import {
  BLOCK_ID_ATTR,
  CODE_BLOCKS,
  INLINE_TEXTBLOCKS,
  MARK,
  NODE,
  createSchema,
  fromChangeSet,
  setRawSyntaxProfiles,
  stripBlockIds,
  syncTransaction,
  toChangeSpec,
  userEventFor,
} from '../src/index';
import { project, schema } from './helpers';

/** Schema contract (node/mark names shared with the editor), projection of every construct, ProseMirror glue. */

function find(doc: PMNode, type: string): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((n) => {
    if (n.type.name === type) out.push(n);
    return true;
  });
  return out;
}

describe('schema', () => {
  it('has every node and mark of the contract, block ids on block nodes, and is created once', () => {
    expect(createSchema()).toBe(schema);
    expect(Object.values(NODE).filter((name) => !schema.nodes[name])).toEqual([]);
    expect(Object.values(MARK).filter((name) => !schema.marks[name])).toEqual([]);
    const withoutId = Object.values(NODE).filter((name) => {
      const type = schema.nodes[name]!;
      return type.isBlock && !['doc', 'table_header', 'table_cell'].includes(name) && !type.spec.attrs?.[BLOCK_ID_ATTR];
    });
    expect(withoutId).toEqual([]);
    for (const t of INLINE_TEXTBLOCKS) expect(schema.nodes[t]!.isTextblock).toBe(true);
    for (const t of CODE_BLOCKS) expect(schema.nodes[t]!.spec.code).toBe(true);
    // GFM-constrained cells: inline-only, no hard breaks.
    expect(schema.nodes['table_cell']!.contentMatch.matchType(schema.nodes['hard_break']!)).toBeNull();
    expect(schema.nodes['table_cell']!.contentMatch.matchType(schema.nodes['image']!)).not.toBeNull();
  });
});

describe('projection of GFM and extensions', () => {
  it('projects blocks with their style attributes', () => {
    const text = [
      'Title',
      '=====',
      '',
      '## ATX',
      '',
      '* star',
      '* list',
      '',
      '3) three',
      '4) four',
      '',
      '- [ ] open',
      '- [x] done',
      '',
      '~~~~py title="x.py"',
      'print(1)',
      '~~~~',
      '',
      '```mermaid',
      'flowchart LR',
      '```',
      '',
      '```math',
      'a^2',
      '```',
      '',
      '$$',
      'b^2',
      '$$',
      '',
      '***',
      '',
      '| a | b | c |',
      '|:--|:-:|--:|',
      '| 1 | 2 | 3 |',
      '',
      '> [!WARNING]',
      '> Careful.',
      '',
      '[^n]: A note.',
      '',
    ].join('\n');
    const { doc } = project(text);
    const h = find(doc, 'heading');
    expect(h.map((n) => [n.attrs['level'], n.attrs['style']])).toEqual([
      [1, 'setext'],
      [2, 'atx'],
    ]);
    const ul = find(doc, 'bullet_list');
    expect(ul[0]!.attrs['bullet']).toBe('*');
    expect(ul[0]!.attrs['tight']).toBe(true);
    const ol = find(doc, 'ordered_list')[0]!;
    expect([ol.attrs['start'], ol.attrs['delimiter']]).toEqual([3, ')']);
    expect(find(doc, 'task_item').map((n) => n.attrs['checked'])).toEqual([false, true]);
    const code = find(doc, 'code_block')[0]!;
    expect([code.attrs['info'], code.attrs['fence'], code.textContent]).toEqual(['py title="x.py"', '~~~~', 'print(1)']);
    expect(find(doc, 'mermaid')[0]!.textContent).toBe('flowchart LR');
    expect(find(doc, 'math_block').map((n) => [n.attrs['syntax'], n.textContent])).toEqual([
      ['fence', 'a^2'],
      ['dollar', 'b^2'],
    ]);
    expect(find(doc, 'horizontal_rule')[0]!.attrs['markup']).toBe('***');
    const table = find(doc, 'table')[0]!;
    expect(table.firstChild!.content.content.map((c) => [c.type.name, c.attrs['align']])).toEqual([
      ['table_header', 'left'],
      ['table_header', 'center'],
      ['table_header', 'right'],
    ]);
    expect(find(doc, 'alert')[0]!.attrs['alertType']).toBe('WARNING');
    expect(find(doc, 'footnote_definition')[0]!.attrs['label']).toBe('n');
  });

  it('keeps unknown syntax, HTML, definitions and front matter as verbatim atoms (FR-EDIT-14, FR-MD-11)', () => {
    const text = [
      '---',
      'title: x',
      '---',
      '',
      '!!! tip "Faster rollbacks"',
      '    Keep the previous image tag.',
      '',
      ':::note Title',
      'Directive body.',
      ':::',
      '',
      '<div align="center">',
      '  <img src="a.png">',
      '</div>',
      '',
      '[ref]: https://example.com "Title"',
      '',
      'Inline <kbd>K</kbd>, {{< hint >}}, math $x^2$ and a note.[^1]',
      '',
      '[^1]: Note.',
      '',
    ].join('\n');
    const { doc } = project(text);
    expect(doc.firstChild!.type.name).toBe('front_matter');
    expect(doc.firstChild!.attrs['source']).toBe('---\ntitle: x\n---');
    const raws = find(doc, 'raw_block').map((n) => [n.attrs['kind'], n.attrs['source']]);
    expect(raws).toEqual([
      ['raw', '!!! tip "Faster rollbacks"\n    Keep the previous image tag.'],
      ['raw', ':::note Title\nDirective body.\n:::'],
      ['html', '<div align="center">\n  <img src="a.png">\n</div>'],
      ['definition', '[ref]: https://example.com "Title"'],
    ]);
    expect(find(doc, 'raw_inline').map((n) => n.attrs['source'])).toEqual(['<kbd>', '</kbd>', '{{< hint >}}']);
    expect(find(doc, 'math_inline')[0]!.attrs['tex']).toBe('x^2');
    expect(find(doc, 'footnote_ref')[0]!.attrs['label']).toBe('1');
  });

  it('follows the raw-syntax profiles (Q-10)', () => {
    const text = ':::note\nDirective body.\n:::\n';
    expect(project(text).doc.firstChild!.type.name).toBe('raw_block');
    setRawSyntaxProfiles('none');
    try {
      expect(project(text).doc.firstChild!.type.name).toBe('paragraph');
    } finally {
      setRawSyntaxProfiles('all');
    }
    expect(project(text).doc.firstChild!.type.name).toBe('raw_block');
  });

  it('keeps link kinds as found and resolves reference links', () => {
    const text = 'See [inline](a.md "T"), [full][r], [collapsed][], [r], <https://x.y> and www.example.com.\n\n[r]: b.md\n[collapsed]: c.md\n';
    const { doc } = project(text);
    const links: string[] = [];
    doc.firstChild!.forEach((n) => {
      const m = n.marks.find((x) => x.type.name === 'link');
      if (m) links.push(`${m.attrs['kind']}:${m.attrs['href']}:${m.attrs['ref'] ?? ''}`);
    });
    expect(links).toEqual([
      'inline:a.md:',
      'full:b.md:r',
      'collapsed:c.md:collapsed',
      'shortcut:b.md:r',
      'autolink:https://x.y:',
      'literal:http://www.example.com:',
    ]);
  });
});

describe('ProseMirror glue', () => {
  it('strips block ids from pasted slices', () => {
    const { doc } = project('- a\n- b\n\n> q\n');
    const ids: unknown[] = [];
    const slice = stripBlockIds(new Slice(doc.content, 0, 0), { styles: true });
    slice.content.descendants((n) => {
      if (BLOCK_ID_ATTR in n.attrs) ids.push(n.attrs[BLOCK_ID_ATTR]);
      return true;
    });
    expect(ids.length).toBeGreaterThan(4);
    expect(ids.every((id) => id === null)).toBe(true);
    expect(slice.content.firstChild!.attrs['bullet']).toBeNull();
    expect(stripBlockIds(new Slice(doc.content, 0, 0)).content.firstChild!.attrs['bullet']).toBe('-');
  });

  it('derives the history user event of a transaction', () => {
    const { doc } = project('Hello world\n');
    const st = EditorState.create({ doc });
    expect(userEventFor(st.tr.insertText('x', 2))).toBe('input.type');
    expect(userEventFor(st.tr.delete(2, 4))).toBe('delete');
    expect(userEventFor(st.tr.insertText('x', 2).setMeta('uiEvent', 'paste'))).toBe('input.paste');
    expect(userEventFor(st.tr.delete(2, 4).setMeta('uiEvent', 'cut'))).toBe('delete.cut');
    // The first change of a composition starts it; later changes of the same composition continue it (FR-EDIT-15).
    expect(userEventFor(st.tr.insertText('x', 2).setMeta('composition', 1))).toBe('input.type.compose.start');
    expect(userEventFor(st.tr.insertText('x', 2).setMeta('composition', 1), 1)).toBe('input.type.compose');
    expect(userEventFor(st.tr.insertText('x', 2).setMeta('composition', 2), 1)).toBe('input.type.compose.start');
    expect(userEventFor(st.tr.setNodeMarkup(0, schema.nodes['heading'], { level: 1 }))).toBe('input');
  });

  it('adopts a projection with minimal steps', () => {
    const { doc } = project('# A\n\nb\n\nc\n');
    const st = EditorState.create({ doc });
    expect(syncTransaction(st, doc)).toBeNull();
    // Only a block id differs: setNodeMarkup keeps the node (and the selection inside it).
    const relabeled = doc.copy(
      Fragment.from([doc.child(0), doc.child(1).type.create({ ...doc.child(1).attrs, blockId: 'other' }, doc.child(1).content), doc.child(2)]),
    );
    const t1 = syncTransaction(st, relabeled)!;
    expect(t1.steps.length).toBe(1);
    expect(t1.doc.child(1).attrs['blockId']).toBe('other');
    // A replaced block: one replace step over that block only.
    const replaced = doc.copy(Fragment.from([doc.child(0), schema.nodes['paragraph']!.create(null, schema.text('B')), doc.child(2)]));
    const t2 = syncTransaction(st, replaced)!;
    expect(t2.steps.length).toBe(1);
    expect(t2.doc.eq(replaced)).toBe(true);
    expect(t2.getMeta('addToHistory')).toBe(false);
  });
});

describe('CodeMirror adapters', () => {
  it('round-trips edit batches through ChangeSet', () => {
    const text = '# Title\n\nHello world\n';
    const edits = [
      { from: 2, to: 7, insert: 'Deploy' },
      { from: 15, to: 20, insert: 'GitEdit' },
    ];
    const cs = ChangeSet.of(toChangeSpec(edits), text.length);
    const state = CMState.create({ doc: text });
    const next = state.update({ changes: cs }).state;
    expect(next.doc.toString()).toBe(applyEdits(text, edits));
    expect(fromChangeSet(cs)).toEqual(edits);
  });
});
