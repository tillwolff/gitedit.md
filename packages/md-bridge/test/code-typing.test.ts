import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument, projectText, type CanonicalDocument, type Projection } from '../src/index';
import type { LeafSrc } from '../src/internal/model';
import * as parser from '../src/internal/parser';
import type { Index } from '../src/internal/records';

/**
 * Typing in a long fenced code block (NFR-03, FR-EDIT-02): a change inside the body that leaves the fence lines alone
 * is spliced into the bytes without parsing the block again, so a keystroke costs about the same in a code block of
 * 5,000 lines as in one of 5. Counted, not timed (the characters handed to the parser), so the check holds on a loaded
 * machine. Every change must still mean what a fresh parse of the text means, and the block's source map (value lines,
 * closing fence: selection mapping) must be the one a fresh projection builds.
 */

vi.mock('../src/internal/parser', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/parser')>();
  return { ...m, parseFragment: vi.fn(m.parseFragment) };
});
const parseFragment = vi.mocked(parser.parseFragment);

const NL = '\n';
const codePage = (lines: number, fence = '```js'): string =>
  ['# Code', '', 'Before.', '', fence, ...Array.from({ length: lines }, (_, i) => `const x${i} = ${i};`), fence.replace(/\w+$/, ''), '', 'After.', ''].join(NL);

const CODE = new Set(['code_block', 'mermaid']);

/** Position in the code block's text (`offset` into its value). */
function codePos(doc: PMNode, offset: number): number {
  let at = -1;
  doc.forEach((node, pos) => {
    if (at < 0 && CODE.has(node.type.name)) at = pos + 1 + offset;
  });
  if (at < 0) throw new Error('no code block');
  return at;
}

function codeText(doc: PMNode): string {
  let t = '';
  doc.forEach((node) => {
    if (CODE.has(node.type.name)) t = node.textContent;
  });
  return t;
}

/** The code block's record range and source map (ranges inside it are relative to its start). */
function codeSource(p: Projection): unknown {
  const r = (p.blocks as Index).records.find((x) => CODE.has(x.pm.type.name));
  if (!r) throw new Error('no code block record');
  const src = r.src as LeafSrc;
  return { range: r.range, length: src.to - src.from, code: src.code };
}

/** Applies `edit` to the projection through the printer; returns the characters the parser was handed meanwhile. */
function type(canon: CanonicalDocument, edit: (s: EditorState, doc: PMNode) => EditorState['tr']): number {
  const doc = canon.projection.doc;
  const tr = edit(EditorState.create({ doc }), doc);
  parseFragment.mockClear();
  const result = canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
  const parsed = parseFragment.mock.calls.reduce((n, [t]) => n + t.length, 0);
  expect(result.projection.doc).toBe(tr.doc);
  assertProjectionInSync(canon.text, canon.projection);
  expect(codeSource(canon.projection)).toEqual(codeSource(projectText(canon.text, canon.schema)));
  return parsed;
}

const insertAt = (offset: number, text: string) => (s: EditorState, doc: PMNode) => s.tr.insertText(text, codePos(doc, offset));
const deleteAt = (from: number, to: number) => (s: EditorState, doc: PMNode) => s.tr.delete(codePos(doc, from), codePos(doc, to));

describe('typing in a long fenced code block', () => {
  it('does not parse the block again for a change inside its body', () => {
    const canon = createCanonicalDocument({ text: codePage(5000), encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const value = () => codeText(canon.projection.doc);
    const lineEnd = value().indexOf(NL);
    // Typing at the end of the first line, in the middle and at the end of the block.
    expect(type(canon, insertAt(lineEnd, ' // x'))).toBeLessThan(1000);
    expect(type(canon, insertAt(Math.floor(value().length / 2), 'y'))).toBeLessThan(1000);
    expect(type(canon, insertAt(value().length, ' // end'))).toBeLessThan(1000);
    // Enter, a deletion across a line break, a paste of several lines with backticks, and Backspace.
    expect(type(canon, insertAt(lineEnd, `${NL}let more = 1;`))).toBeLessThan(1000);
    expect(type(canon, deleteAt(lineEnd - 3, lineEnd + 3))).toBeLessThan(1000);
    expect(type(canon, insertAt(10, `a\`b\`${NL}  \`\`x${NL}~~ y`))).toBeLessThan(1000);
    expect(type(canon, deleteAt(10, 11))).toBeLessThan(1000);
    expect(canon.text.startsWith(`# Code${NL}${NL}Before.${NL}${NL}\`\`\`js${NL}const x0`)).toBe(true);
    expect(canon.text.endsWith(`const x4999 = 4999; // end${NL}\`\`\`${NL}${NL}After.${NL}`)).toBe(true);
  });

  it('keeps every byte outside the change', () => {
    const text = codePage(50);
    const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const at = codeText(canon.projection.doc).indexOf('x7 =') + 2;
    type(canon, insertAt(at, 'abc'));
    const i = text.indexOf('x7 =') + 2;
    expect(canon.text).toBe(text.slice(0, i) + 'abc' + text.slice(i));
  });

  it('splices into a Mermaid diagram, a tilde fence and a block of one blank line too', () => {
    const mermaid = createCanonicalDocument({ text: codePage(2000, '```mermaid'), encoding: DEFAULT_ENCODING, baseBlobOid: null });
    expect(type(mermaid, insertAt(codeText(mermaid.projection.doc).length, `${NL}A --> B`))).toBeLessThan(1000);
    expect(mermaid.text.endsWith(`const x1999 = 1999;${NL}A --> B${NL}\`\`\`${NL}${NL}After.${NL}`)).toBe(true);
    const tilde = createCanonicalDocument({ text: codePage(2000, '~~~~ py'), encoding: DEFAULT_ENCODING, baseBlobOid: null });
    expect(type(tilde, insertAt(3, '`'))).toBeLessThan(1000);
    const blank = createCanonicalDocument({ text: `\`\`\`${NL}${NL}\`\`\`${NL}`, encoding: DEFAULT_ENCODING, baseBlobOid: null });
    type(blank, insertAt(0, 'x'));
    type(blank, insertAt(1, NL));
    expect(blank.text).toBe(`\`\`\`${NL}x${NL}${NL}\`\`\`${NL}`);
  });

  it.each([
    ['a closing fence', `${NL}\`\`\``],
    ['a closing fence with spaces', `${NL}   \`\`\`\`  `],
    ['a tilde fence line', `${NL}~~~`],
    ['a fence after the line break typed before it', '```'],
  ])('takes the general path for %s, which means what the bytes mean', (_name, insert) => {
    const canon = createCanonicalDocument({ text: codePage(20), encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const lineEnd = codeText(canon.projection.doc).indexOf(NL);
    if (insert === '```') type(canon, insertAt(lineEnd, NL));
    const doc = canon.projection.doc;
    const tr = EditorState.create({ doc }).tr.insertText(insert, codePos(doc, insert === '```' ? lineEnd + 1 : lineEnd));
    canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
    expect(() => assertProjectionInSync(canon.text, canon.projection)).not.toThrow();
  });

  it('a fence line typed into the body stays code (the printer lengthens the fences or adopts the bytes)', () => {
    const canon = createCanonicalDocument({ text: codePage(3), encoding: DEFAULT_ENCODING, baseBlobOid: null });
    const doc = canon.projection.doc;
    const at = codePos(doc, codeText(doc).indexOf(NL));
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, at) });
    canon.applyTransaction(doc, state.tr.insertText(`${NL}\`\`\``, at).doc, { userEvent: 'input.type' });
    expect(() => assertProjectionInSync(canon.text, canon.projection)).not.toThrow();
  });

  it('random edits of fence characters, spaces, tabs and line breaks mean what the bytes mean', () => {
    const piece = fc.constantFrom('a', ' ', '   ', '`', '```', '~~~', '\t', NL, `${NL}\`\`\``, '😀');
    const edit = fc.record({ at: fc.nat(40), del: fc.nat(4), insert: fc.array(piece, { maxLength: 3 }).map((xs) => xs.join('')) });
    fc.assert(
      fc.property(fc.constantFrom('```js', '````', '~~~ py', '```mermaid'), fc.array(edit, { minLength: 1, maxLength: 6 }), (fence, edits) => {
        const canon = createCanonicalDocument({ text: codePage(4, fence), encoding: DEFAULT_ENCODING, baseBlobOid: null });
        for (const e of edits) {
          const doc = canon.projection.doc;
          if (!doc.childCount || ![...Array(doc.childCount).keys()].some((i) => CODE.has(doc.child(i).type.name))) return;
          const len = codeText(doc).length;
          const from = Math.min(e.at, len);
          const to = Math.min(from + e.del, len);
          const s = EditorState.create({ doc });
          const tr = e.insert === '' ? s.tr.delete(codePos(doc, from), codePos(doc, to)) : s.tr.insertText(e.insert, codePos(doc, from), codePos(doc, to));
          if (tr.doc.eq(doc)) continue;
          const result = canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
          assertProjectionInSync(canon.text, canon.projection);
          // The source map, where the editor kept its document (a correction may have turned the block into others).
          const kept = result.projection.doc === tr.doc && codeText(tr.doc) !== '';
          expect(kept ? codeSource(canon.projection) : null).toEqual(kept ? codeSource(projectText(canon.text, canon.schema)) : null);
        }
      }),
      { numRuns: 300, seed: 20261107 },
    );
  });
});
