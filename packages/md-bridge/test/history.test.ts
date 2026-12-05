import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState as PMState } from 'prosemirror-state';
import { Transaction } from '@codemirror/state';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { createCanonicalDocument, type CanonicalDocument } from '../src/index';

/**
 * History grouping (FR-EDIT-15, FR-CHECK-08): typing groups into one undo step, but a change never joins a previous
 * event that was not typing. Regression: typing within the group delay right after a fix (`input.fix`) joined the
 * fix's undo step, so one undo removed both the fix and what was typed after it.
 */

const open = (text: string): CanonicalDocument => createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });

/** Every text on the undo stack, most recent first, ending with the original text. */
function undoAll(c: CanonicalDocument): string[] {
  const out: string[] = [c.text];
  while (c.undo()) out.push(c.text);
  return out;
}

const at = (time: number) => ({ annotations: Transaction.time.of(time) });

describe('history grouping after non-typing changes', () => {
  beforeEach(() => {
    // `apply` stamps transactions with Date.now(): freeze it so "immediately after" is exactly the same millisecond.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a fix and text typed right after it as two undo steps (apply, like the editor)', () => {
    const c = open('Push to github now.\n');
    const from = c.text.indexOf('github');
    c.apply([{ from, to: from + 6, insert: 'GitHub' }], { userEvent: 'input.fix', selection: { anchor: from + 6 } });
    // Typing adjacent to the fixed word, in the same millisecond.
    c.apply([{ from: from + 6, to: from + 6, insert: 's' }], { userEvent: 'input.type' });
    c.apply([{ from: from + 7, to: from + 7, insert: '!' }], { userEvent: 'input.type' });
    expect(c.text).toBe('Push to GitHubs! now.\n');
    expect(undoAll(c)).toEqual(['Push to GitHubs! now.\n', 'Push to GitHub now.\n', 'Push to github now.\n']);
  });

  it('keeps a fix and a deletion right after it apart (Source mode transactions)', () => {
    const c = open('the the end\n');
    c.dispatch({ changes: { from: 3, to: 7, insert: '' }, userEvent: 'input.fix', ...at(1000) });
    c.dispatch({ changes: { from: 2, to: 3, insert: '' }, userEvent: 'delete.backward', ...at(1010) });
    expect(c.text).toBe('th end\n');
    expect(undoAll(c)).toEqual(['th end\n', 'the end\n', 'the the end\n']);
  });

  it('keeps WYSIWYG typing right after a fix apart', () => {
    const c = open('Some text here.\n');
    c.apply([{ from: 5, to: 9, insert: 'words' }], { userEvent: 'input.fix' });
    const doc = c.projection.doc;
    let pos = -1;
    doc.descendants((n, p) => {
      if (pos < 0 && n.isText) pos = p + n.text!.indexOf('words') + 'words'.length;
      return pos < 0;
    });
    c.applyTransaction(doc, PMState.create({ doc }).tr.insertText('!', pos).doc, { userEvent: 'input.type' });
    expect(c.text).toBe('Some words! here.\n');
    expect(undoAll(c)).toEqual(['Some words! here.\n', 'Some words here.\n', 'Some text here.\n']);
  });

  it.each(['input.fix', 'input.autofix', 'input.format', 'input.paste', 'input.drop', 'external-reload', 'merge'])(
    'never joins typing to a previous %s change',
    (userEvent) => {
      const c = open('ab\n');
      c.dispatch({ changes: { from: 1, insert: 'X' }, userEvent, ...at(1000) });
      c.dispatch({ changes: { from: 2, insert: 'y' }, userEvent: 'input.type', ...at(1001) });
      c.dispatch({ changes: { from: 3, insert: 'z' }, userEvent: 'input.type', ...at(1002) });
      expect(undoAll(c)).toEqual(['aXyzb\n', 'aXb\n', 'ab\n']);
    },
  );

  it('joins typing to a previous plain input change (Source Enter, WYSIWYG structure), like CodeMirror history()', () => {
    // Regression: a newline typed in Source mode (`input`, from insertNewlineAndIndent / insertNewlineContinueMarkup)
    // and the text typed after it became separate undo steps, so multi-line typing needed twice as many undos.
    const c = open('Intro\n');
    let time = 1000;
    const enter = (from: number) => c.dispatch({ changes: { from, insert: '\n' }, selection: { anchor: from + 1 }, userEvent: 'input', ...at(time++) });
    const typeAt = (from: number, s: string) => {
      for (let i = 0; i < s.length; i++) c.dispatch({ changes: { from: from + i, insert: s[i]! }, userEvent: 'input.type', ...at(time++) });
    };
    enter(5);
    typeAt(6, 'hello');
    enter(11);
    typeAt(12, 'world');
    expect(c.text).toBe('Intro\nhello\nworld\n');
    expect(undoAll(c)).toEqual(['Intro\nhello\nworld\n', 'Intro\nhello\n', 'Intro\n']);
  });

  it('never joins an IME composition to a previous fix', () => {
    const c = open('ab\n');
    c.dispatch({ changes: { from: 1, insert: 'X' }, userEvent: 'input.fix', ...at(1000) });
    c.dispatch({ changes: { from: 2, insert: 'ü' }, userEvent: 'input.type.compose', ...at(1001) });
    c.dispatch({ changes: { from: 3, insert: 'ß' }, userEvent: 'input.type.compose', ...at(1002) });
    expect(undoAll(c)).toEqual(['aXüßb\n', 'aXb\n', 'ab\n']);
  });

  it('starts a new undo step for an IME composition elsewhere, later (FR-EDIT-15)', () => {
    // Regression: every WYSIWYG composition change was `input.type.compose`, which always joins, so a composition
    // typed a minute later in another paragraph joined the earlier one and one undo removed both.
    const c = open('one\n\ntwo\n\nthree\n');
    c.dispatch({ changes: { from: 3, insert: '日' }, userEvent: 'input.type.compose.start', ...at(1000) });
    c.dispatch({ changes: { from: 4, insert: '本' }, userEvent: 'input.type.compose', ...at(1100) });
    const p3 = c.text.indexOf('three') + 5;
    c.dispatch({ changes: { from: p3, insert: '中' }, userEvent: 'input.type.compose.start', ...at(61000) });
    c.dispatch({ changes: { from: p3 + 1, insert: '文' }, userEvent: 'input.type.compose', ...at(61100) });
    expect(undoAll(c)).toEqual(['one日本\n\ntwo\n\nthree中文\n', 'one日本\n\ntwo\n\nthree\n', 'one\n\ntwo\n\nthree\n']);
  });

  it('joins the start of a composition to typing right before it at the same place', () => {
    const c = open('ab\n');
    c.dispatch({ changes: { from: 1, insert: 'x' }, userEvent: 'input.type', ...at(1000) });
    c.dispatch({ changes: { from: 2, insert: 'ü' }, userEvent: 'input.type.compose.start', ...at(1100) });
    c.dispatch({ changes: { from: 3, insert: 'ß' }, userEvent: 'input.type.compose', ...at(5000) });
    expect(undoAll(c)).toEqual(['axüßb\n', 'ab\n']);
  });

  it('keeps a fix right after typing as its own step, and typing after it as a third', () => {
    const c = open('ab\n');
    c.dispatch({ changes: { from: 1, insert: 'x' }, userEvent: 'input.type', ...at(1000) });
    c.dispatch({ changes: { from: 2, insert: 'y' }, userEvent: 'input.type', ...at(1001) });
    c.dispatch({ changes: { from: 1, to: 3, insert: 'XY' }, userEvent: 'input.fix', ...at(1002) });
    c.dispatch({ changes: { from: 3, insert: 'z' }, userEvent: 'input.type', ...at(1003) });
    expect(undoAll(c)).toEqual(['aXYzb\n', 'aXYb\n', 'axyb\n', 'ab\n']);
  });

  it('still groups typing, deleting and unlabelled changes as before', () => {
    const c = open('ab\n');
    c.dispatch({ changes: { from: 1, insert: 'x' }, userEvent: 'input.type', ...at(1000) });
    c.dispatch({ changes: { from: 2, insert: 'y' }, ...at(1001) });
    c.dispatch({ changes: { from: 2, to: 3, insert: '' }, userEvent: 'delete.backward', ...at(1002) });
    c.dispatch({ changes: { from: 2, insert: 'z' }, userEvent: 'input.type.compose', ...at(1003) });
    expect(c.text).toBe('axzb\n');
    expect(undoAll(c)).toEqual(['axzb\n', 'ab\n']);
  });
});
