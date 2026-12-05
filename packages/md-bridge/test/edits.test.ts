import { describe, expect, it } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { assertProjectionInSync, type Projection } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { print, project, schema } from './helpers';

/** PM range of the first occurrence of `needle` inside one text node. */
function find(doc: PMNode, needle: string, nth = 0): { from: number; to: number } {
  let hit: { from: number; to: number } | null = null;
  let count = 0;
  doc.descendants((node, pos) => {
    if (hit) return false;
    if (node.isText) {
      let i = node.text!.indexOf(needle);
      while (i >= 0) {
        if (count === nth) {
          hit = { from: pos + i, to: pos + i + needle.length };
          return false;
        }
        count++;
        i = node.text!.indexOf(needle, i + 1);
      }
    }
    return true;
  });
  if (!hit) throw new Error(`not found: ${needle}`);
  return hit;
}

/** Number of changed lines between two texts (common prefix/suffix lines trimmed). */
function changedLines(a: string, b: string): { removed: string[]; added: string[] } {
  const la = a.split('\n');
  const lb = b.split('\n');
  let s = 0;
  while (s < la.length && s < lb.length && la[s] === lb[s]) s++;
  let e = 0;
  while (e < la.length - s && e < lb.length - s && la[la.length - 1 - e] === lb[lb.length - 1 - e]) e++;
  return { removed: la.slice(s, la.length - e), added: lb.slice(s, lb.length - e) };
}

function edit(text: string, f: (tr: Transaction, proj: Projection) => void): { text: string; proj: Projection; after: Projection } {
  const proj = project(text);
  const tr = EditorState.create({ doc: proj.doc }).tr;
  f(tr, proj);
  const { text: out, result } = print(text, proj, tr.doc);
  try {
    assertProjectionInSync(out, result.projection);
  } catch (e) {
    throw new Error(`${JSON.stringify((e as { details?: unknown }).details)}\n${out}`, { cause: e });
  }
  return { text: out, proj, after: result.projection };
}

describe('format-preserving edits (prototype scenarios)', () => {
  it('E1: one word in a hard-wrapped paragraph changes one line and keeps *quick*', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'explains');
      tr.insertText('describes', from, to);
    });
    const d = changedLines(SAMPLE, r.text);
    expect(d.removed).toEqual(['This guide explains how the *quick* deploy works and why we use']);
    expect(d.added).toEqual(['This guide describes how the *quick* deploy works and why we use']);
  });

  it('E2: a word inside emphasis', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'quick');
      tr.insertText('fast', from, to);
    });
    expect(changedLines(SAMPLE, r.text).added).toEqual(['This guide explains how the *fast* deploy works and why we use']);
  });

  it('E3: new bold uses the block style (`__` here)', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'defaults');
      tr.addMark(from, to, schema.marks['strong']!.create());
    });
    expect(changedLines(SAMPLE, r.text).added).toEqual(['__strong__ __defaults__. It is hard-wrapped at around sixty-five columns']);
  });

  it('E4: nested list item keeps the `*` bullet and 4-space indent', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'nested item');
      tr.insertText('deeper item', from, to);
    });
    expect(changedLines(SAMPLE, r.text)).toEqual({
      removed: ['    * nested item with four-space indent'],
      added: ['    * deeper item with four-space indent'],
    });
  });

  it('E5: one table cell changes one row only and keeps the padding', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'Skips checks');
      tr.insertText('Skips all', from, to);
    });
    expect(changedLines(SAMPLE, r.text)).toEqual({ removed: ['| `--force`   | false | Skips checks  |'], added: ['| `--force`   | false | Skips all     |'] });
  });

  it('E6: a new paragraph after the first paragraph', () => {
    const r = edit(SAMPLE, (tr, proj) => {
      let pos = 0;
      let idx = -1;
      proj.doc.forEach((n, off, i) => {
        if (idx < 0 && n.type.name === 'paragraph') {
          idx = i;
          pos = off + n.nodeSize;
        }
      });
      const p = schema.nodes['paragraph']!.create(null, [
        schema.text('New text with '),
        schema.text('style', [schema.marks['em']!.create()]),
        schema.text(' and a * star.'),
      ]);
      tr.insert(pos, p);
    });
    const d = changedLines(SAMPLE, r.text);
    expect(d.removed).toEqual([]);
    expect(d.added.sort()).toEqual(['', 'New text with _style_ and a * star.']);
    expect(r.text).toContain('<https://example.com>.\n\nNew text with _style_ and a * star.\n\nPrerequisites\n');
  });

  it('E7: typed Markdown characters are escaped only where needed', () => {
    const r = edit(SAMPLE, (tr) => {
      const { from, to } = find(tr.doc, 'Hidden ');
      tr.insertText('Hidden 2 * 3 and _x_ ', from, to);
    });
    expect(changedLines(SAMPLE, r.text).added).toEqual(['Hidden 2 * 3 and \\_x\\_ *content* here.']);
  });

  it('E8: CJK and emoji text, and emphasis inside a CJK word (`_` cannot open intraword)', () => {
    const text = '中文段落，含有 emoji 😀 与文字。\n\n下一段。\n';
    const r1 = edit(text, (tr) => {
      const { from } = find(tr.doc, '😀');
      tr.insertText('🎉漢字', from + 2);
    });
    expect(r1.text).toBe('中文段落，含有 emoji 😀🎉漢字 与文字。\n\n下一段。\n');
    const r2 = edit(text, (tr) => {
      const { from, to } = find(tr.doc, '段落');
      tr.addMark(from, to, schema.marks['em']!.create());
    });
    expect(r2.text).toBe('中文*段落*，含有 emoji 😀 与文字。\n\n下一段。\n');
  });

  it('no-op print is byte-identical and touches nothing', () => {
    const proj = project(SAMPLE);
    const { text, result } = print(SAMPLE, proj, proj.doc);
    expect(text).toBe(SAMPLE);
    expect(result.edits).toEqual([]);
  });
});
