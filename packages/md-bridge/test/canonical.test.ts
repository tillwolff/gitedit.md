import { describe, expect, it } from 'vitest';
import { EditorState as PMState } from 'prosemirror-state';
import { Transaction } from '@codemirror/state';
import { decode, DEFAULT_ENCODING } from '@gitedit/text';
import {
  assertProjectionInSync,
  createCanonicalDocument,
  reprojectAll,
  semanticKey,
  syncTransaction,
  type CanonicalChange,
  type CanonicalDocument,
} from '../src/index';
import { project, schema } from './helpers';
import { sameBytes } from './corpus';

/**
 * The canonical document (D-05, IMPLEMENTATION 3.4): one CodeMirror state, the only undo history across WYSIWYG and
 * Source mode (FR-EDIT-15), the codec round trip on save (FR-EDIT-16, Q-08 mixed line endings), drafts (Q-11).
 */

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function open(bytes: Uint8Array | string): CanonicalDocument {
  const { text, encoding } = decode(typeof bytes === 'string' ? enc(bytes) : bytes);
  return createCanonicalDocument({ text, encoding, baseBlobOid: 'base' });
}

function keys(c: CanonicalDocument): string[] {
  const out: string[] = [];
  c.projection.doc.forEach((n) => out.push(semanticKey(n)));
  return out;
}

/** Inserts `text` into the first text node containing `needle` (WYSIWYG edit through the printer). */
function typeAfter(c: CanonicalDocument, needle: string, text: string, userEvent = 'input.type'): void {
  const doc = c.projection.doc;
  let at = -1;
  doc.descendants((n, pos) => {
    if (at < 0 && n.isText && n.text!.includes(needle)) at = pos + n.text!.indexOf(needle) + needle.length;
    return at < 0;
  });
  if (at < 0) throw new Error(`not found: ${needle}`);
  const tr = PMState.create({ doc }).tr.insertText(text, at);
  c.applyTransaction(doc, tr.doc, { userEvent });
}

describe('canonical document', () => {
  it('saves byte-identically with CRLF, BOM and no final newline, and new lines get the dominant line ending (FR-EDIT-16)', () => {
    const lf = '# Title\n\nFirst line\nsecond line\n\n- a\n- b';
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(lf.replace(/\n/g, '\r\n'))]);
    const c = open(bom);
    expect(sameBytes(c.encodeBytes(), bom)).toBe(true);
    typeAfter(c, 'second line', ' and more');
    const pmDoc = c.projection.doc;
    // A new list item (a new line).
    let listEnd = 0;
    pmDoc.forEach((n, pos) => {
      if (n.type.name === 'bullet_list') listEnd = pos + n.nodeSize - 1;
    });
    const tr = PMState.create({ doc: pmDoc }).tr.insert(
      listEnd,
      schema.nodes['list_item']!.create(null, schema.nodes['paragraph']!.create(null, schema.text('c'))),
    );
    c.applyTransaction(pmDoc, tr.doc, { userEvent: 'input' });
    const out = new TextDecoder('utf-8', { ignoreBOM: true }).decode(c.encodeBytes());
    expect(out).toBe('﻿# Title\r\n\r\nFirst line\r\nsecond line and more\r\n\r\n- a\r\n- b\r\n- c');
  });

  it('keeps mixed line endings per line and restores them on undo (Q-08)', () => {
    const bytes = enc('one\r\ntwo\nthree\r\n\r\nfour\n');
    const c = open(bytes);
    expect(c.encoding.eolOverrides.length).toBeGreaterThan(0);
    // Delete "two\n" (a line whose ending differs from its neighbours) in Source mode, then undo.
    const at = c.text.indexOf('two');
    c.dispatch({ changes: { from: at, to: at + 4, insert: '' }, userEvent: 'delete' });
    expect(new TextDecoder().decode(c.encodeBytes())).toBe('one\r\nthree\r\n\r\nfour\n');
    expect(c.undo()).toBe(true);
    expect(sameBytes(c.encodeBytes(), bytes)).toBe(true);
    expect(c.redo()).toBe(true);
    expect(c.undo()).toBe(true);
    expect(sameBytes(c.encodeBytes(), bytes)).toBe(true);
  });

  it('has one history across WYSIWYG and Source mode (FR-EDIT-15)', () => {
    const text = '# Title\n\nSome text here.\n\nOther paragraph.\n';
    const c = open(text);
    const events: CanonicalChange[] = [];
    c.changes.subscribe((e) => events.push(e));
    typeAfter(c, 'Some', ' more', 'input');
    const afterWysiwyg = c.text;
    expect(afterWysiwyg).toBe('# Title\n\nSome more text here.\n\nOther paragraph.\n');
    // Source mode edit.
    const at = c.text.indexOf('Other');
    c.dispatch({ changes: { from: at, to: at + 5, insert: 'Another' }, userEvent: 'input' });
    expect(c.text).toBe('# Title\n\nSome more text here.\n\nAnother paragraph.\n');
    expect(keys(c)).toEqual(keys({ projection: project(c.text) } as CanonicalDocument));
    // Undo Source, then undo WYSIWYG: back to the original bytes and projection.
    expect(c.undo()).toBe(true);
    expect(c.text).toBe(afterWysiwyg);
    expect(c.undo()).toBe(true);
    expect(c.text).toBe(text);
    expect(c.canUndo).toBe(false);
    expect(keys(c)).toEqual(keys({ projection: project(text) } as CanonicalDocument));
    expect(c.redo()).toBe(true);
    expect(c.text).toBe(afterWysiwyg);
    expect(events.map((e) => e.origin)).toEqual(['wysiwyg', 'text', 'undo', 'undo', 'redo']);
    expect(events.map((e) => e.reproject)).toEqual([false, true, true, true, true]);
    expect(events[0]!.userEvent).toBe('input');
  });

  it('groups typing into one undo step and keeps other user events apart', () => {
    const c = open('Hello\n\nWorld\n');
    for (const ch of [' t', 'h', 'e', 'r', 'e']) {
      const end = c.text.indexOf('\n');
      c.dispatch({ changes: { from: end, insert: ch }, userEvent: 'input.type' });
    }
    expect(c.text).toBe('Hello there\n\nWorld\n');
    // A paste is its own step.
    c.dispatch({ changes: { from: c.text.length, insert: 'pasted\n' }, userEvent: 'input.paste' });
    expect(c.undo()).toBe(true);
    expect(c.text).toBe('Hello there\n\nWorld\n');
    expect(c.undo()).toBe(true);
    expect(c.text).toBe('Hello\n\nWorld\n');
    expect(c.canUndo).toBe(false);
  });

  it('starts a new group after the group delay and for non-adjacent typing', () => {
    const c = open('ab\n\ncd\n');
    c.dispatch({ changes: { from: 1, insert: 'x' }, userEvent: 'input.type', annotations: Transaction.time.of(1000) });
    c.dispatch({ changes: { from: 2, insert: 'y' }, userEvent: 'input.type', annotations: Transaction.time.of(1100) });
    c.dispatch({ changes: { from: 3, insert: 'z' }, userEvent: 'input.type', annotations: Transaction.time.of(5000) });
    c.dispatch({ changes: { from: c.text.length - 1, insert: 'w' }, userEvent: 'input.type', annotations: Transaction.time.of(5100) });
    expect(c.text).toBe('axyzb\n\ncdw\n');
    c.undo();
    expect(c.text).toBe('axyzb\n\ncd\n');
    c.undo();
    expect(c.text).toBe('axyb\n\ncd\n');
    c.undo();
    expect(c.text).toBe('ab\n\ncd\n');
  });

  it('reloads a clean file outside the history and keeps earlier steps undoable (external change)', () => {
    const c = open('# A\n\nalpha\n\nomega\n');
    typeAfter(c, 'alpha', '!', 'input');
    c.markSaved('saved-1');
    expect(c.dirty).toBe(false);
    // Another app changed the last paragraph on disk; the file was clean, so the reload is not undoable.
    c.reload('# A\n\nalpha!\n\nomega and more\n', { baseBlobOid: 'disk-2', addToHistory: false });
    expect(c.baseBlobOid).toBe('disk-2');
    expect(c.dirty).toBe(false);
    expect(keys(c)).toEqual(keys({ projection: project(c.text) } as CanonicalDocument));
    // The earlier edit is still undoable and the external change survives.
    expect(c.undo()).toBe(true);
    expect(c.text).toBe('# A\n\nalpha\n\nomega and more\n');
    expect(c.dirty).toBe(true);
  });

  it('applies link rewrites and merges as undoable text changes and re-projects only what changed', () => {
    const c = open('See [guide](old/guide.md) here.\n\n# Other\n\nText.\n');
    const before = c.projection.doc;
    const from = c.text.indexOf('old/guide.md');
    c.apply([{ from, to: from + 'old/guide.md'.length, insert: 'new/guide.md' }], { userEvent: 'link-rewrite' });
    const after = c.projection.doc;
    expect(after.child(0)).not.toBe(before.child(0));
    expect(after.child(1)).toBe(before.child(1));
    expect(after.child(2)).toBe(before.child(2));
    expect(after.child(0).child(1).marks[0]!.attrs['href']).toBe('new/guide.md');
    // The editor adopts the projection with a minimal transaction.
    const state = PMState.create({ doc: before });
    const sync = syncTransaction(state, after)!;
    expect(sync.doc.eq(after)).toBe(true);
    expect(c.undo()).toBe(true);
    expect(c.text).toContain('old/guide.md');
  });

  it('re-projects a whole new text without edit information and keeps unchanged blocks (reprojectAll)', () => {
    const before = '# A\n\nkept paragraph\n\n- list\n\nlast\n';
    const after = '# A changed\n\nkept paragraph\n\n- list\n- more\n\nlast\n';
    const proj = project(before);
    const r = reprojectAll(proj, before, after, schema);
    assertProjectionInSync(after, { doc: r.doc, blocks: r.blocks });
    expect(r.doc.child(1)).toBe(proj.doc.child(1));
    expect(r.doc.child(3)).toBe(proj.doc.child(3));
    expect(r.changed.length).toBe(2);
    expect(r.mapPmToOffset(r.mapOffsetToPm(after.indexOf('more') + 2))).toBe(after.indexOf('more') + 2);
  });

  it('serializes the history into drafts and restores it (Q-11, NFR-05)', () => {
    const c = open('One\n\nTwo\n');
    typeAfter(c, 'One', ' 1', 'input');
    c.dispatch({ changes: { from: c.text.length, insert: '\nThree\n' }, userEvent: 'input' });
    const json = JSON.parse(JSON.stringify(c.serializeHistory())) as unknown;
    const restored = createCanonicalDocument({ text: c.text, encoding: DEFAULT_ENCODING, baseBlobOid: null, history: json });
    expect(restored.canUndo).toBe(true);
    restored.undo();
    restored.undo();
    expect(restored.text).toBe('One\n\nTwo\n');
    // History that does not fit the text is refused.
    expect(c.restoreHistory({ version: 1, docLength: 3, done: [], undone: [] })).toBe(false);
    expect(createCanonicalDocument({ text: 'other', encoding: DEFAULT_ENCODING, baseBlobOid: null, history: json }).canUndo).toBe(false);
  });

  it('tracks selection, dirty state and snapshots', () => {
    const c = open('abc\n');
    c.setSelection(1, 3);
    expect(c.selection).toEqual({ anchor: 1, head: 3 });
    c.apply([{ from: 3, to: 3, insert: 'd' }], { userEvent: 'input', selection: { anchor: 4 } });
    expect(c.selection).toEqual({ anchor: 4, head: 4 });
    expect(c.dirty).toBe(true);
    const snap = c.snapshot();
    expect(snap.text).toBe('abcd\n');
    expect(snap.baseBlobOid).toBe('base');
    expect(snap.blocks.records.length).toBe(1);
    c.markSaved('next');
    expect(c.dirty).toBe(false);
  });

  it('rejects text with carriage returns and stale ProseMirror documents', () => {
    expect(() => createCanonicalDocument({ text: 'a\r\nb', encoding: DEFAULT_ENCODING, baseBlobOid: null })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
    const c = open('Text\n');
    const stale = c.projection.doc;
    c.apply([{ from: 0, to: 0, insert: 'More ' }], { userEvent: 'input' });
    const tr = PMState.create({ doc: stale }).tr.insertText('x', 1);
    expect(() => c.applyTransaction(stale, tr.doc)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => c.apply([{ from: 0, to: 0, insert: '\r' }])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
