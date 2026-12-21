import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { Mark } from 'prosemirror-model';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument } from '../src/index';
import { codeSpan, escapeTablePipes, rawInline } from '../src/internal/escape';
import { project, schema } from './helpers';

/**
 * In a table cell the printer writes every `|` as `\|` and leaves backslashes alone: the bytes it escapes are already
 * Markdown for their place, so doubling a backslash would change what the cell says (FR-EDIT-06). One function does
 * it for code spans, raw text and link destinations and titles (`escapeTablePipes`), which CodeQL's
 * js/incomplete-sanitization took for a backslash escape that forgot the backslash.
 */

const TABLE = '| a |\n| - |\n| x |\n';

/** Replaces the cell text `x` of `TABLE` with `text` carrying `marks`; returns the printed page. */
function print(text: string, marks: readonly Mark[]): string {
  const c = createCanonicalDocument({ text: TABLE, encoding: DEFAULT_ENCODING, baseBlobOid: null });
  const doc = c.projection.doc;
  let at = -1;
  doc.descendants((n, pos) => {
    if (at < 0 && n.isText && n.text === 'x') at = pos;
    return at < 0;
  });
  const tr = EditorState.create({ doc }).tr.replaceWith(at, at + 1, schema.text(text, marks));
  c.applyTransaction(doc, tr.doc, { userEvent: 'input' });
  assertProjectionInSync(c.text, c.projection);
  return c.text;
}

/** The text and marks of the last row's cell, read again from scratch. */
function cell(text: string): { text: string; marks: unknown[] } {
  const table = project(text).doc.child(0);
  const node = table.child(table.childCount - 1).firstChild!.firstChild!;
  return { text: node.text!, marks: node.marks.map((m) => ({ type: m.type.name, ...m.attrs })) };
}

describe('pipes in a table cell', () => {
  it('escapes every pipe and no backslash', () => {
    expect(escapeTablePipes('a|b||c')).toBe('a\\|b\\|\\|c');
    expect(escapeTablePipes('C:\\dir\\*')).toBe('C:\\dir\\*');
    expect(codeSpan('C:\\dir|x', true)).toBe('`C:\\dir\\|x`');
    expect(codeSpan('C:\\dir|x', false)).toBe('`C:\\dir|x`');
    expect([rawInline('a\\*b|c', true), rawInline('a|b', false)]).toEqual(['a\\*b\\|c', 'a|b']);
  });

  it('writes a code span with a backslash and a pipe that reads back as written', () => {
    const out = print('C:\\dir|x', [schema.marks['code']!.create()]);
    expect(out).toBe('| a |\n| - |\n| `C:\\dir\\|x` |\n');
    expect(cell(out).text).toBe('C:\\dir|x');
  });

  it('writes a link whose destination and title hold backslashes and pipes that reads back as written', () => {
    const link = schema.marks['link']!.create({ href: 'x|y\\', title: 'a\\b|c' });
    const out = print('t', [link]);
    expect(out).toBe('| a |\n| - |\n| [t](x\\|y\\\\ "a\\\\b\\|c") |\n');
    expect(cell(out).marks).toEqual([expect.objectContaining({ type: 'link', href: 'x|y\\', title: 'a\\b|c' })]);
  });
});
