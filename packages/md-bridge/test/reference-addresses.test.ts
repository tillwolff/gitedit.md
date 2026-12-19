import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { print, project } from './helpers';

/**
 * Addresses written with a character reference (`me&#64;example.org`, so that no program reads them out of the
 * page) in the editor (FR-EDIT-02; review of pull request 160, point 4). The parser's transform makes a link of such
 * an address and gives it no position; `@gitedit/markdown` finds its place in the source again. It did not read a
 * character reference, so the link got an empty place and the text after it the whole stretch up to the next link
 * that was found: typing next to it printed that stretch anew, with every `&#64;` written as `@`.
 */

/** Types `typed` behind the first `needle` of the editor's text; the edits and the text they give. */
function typeAfter(text: string, needle: string, typed = '!'): { edits: number; replaced: number; text: string } {
  const projection = project(text);
  const tr = EditorState.create({ doc: projection.doc }).tr;
  let at = -1;
  tr.doc.descendants((node, pos) => {
    if (at < 0 && node.isText) {
      const i = node.text!.indexOf(needle);
      if (i >= 0) at = pos + i + needle.length;
    }
    return at < 0;
  });
  expect(at).toBeGreaterThan(0);
  tr.insertText(typed, at);
  const printed = print(text, projection, tr.doc);
  return { edits: printed.result.edits.length, replaced: printed.result.edits.reduce((sum, edit) => sum + (edit.to - edit.from), 0), text: printed.text };
}

describe('typing next to an address that is written with a character reference', () => {
  it('inserts what was typed and keeps the address as written: two addresses in a paragraph', () => {
    // Before: `Mail me@x.org!, you@x.org or "www.a.org" today.` (also on develop).
    const text = 'Mail me&#64;x.org, you&#64;x.org or "www.a.org" today.\n';
    expect(project(text).doc.textContent).toBe('Mail me@x.org, you@x.org or "www.a.org" today.');
    expect(typeAfter(text, 'me@x.org')).toEqual({ edits: 1, replaced: 0, text: 'Mail me&#64;x.org!, you&#64;x.org or "www.a.org" today.\n' });
    expect(typeAfter(text, 'Mail')).toEqual({ edits: 1, replaced: 0, text: 'Mail! me&#64;x.org, you&#64;x.org or "www.a.org" today.\n' });
    expect(typeAfter(text, ' or')).toEqual({ edits: 1, replaced: 0, text: 'Mail me&#64;x.org, you&#64;x.org or! "www.a.org" today.\n' });
    expect(typeAfter(text, 'today')).toEqual({ edits: 1, replaced: 0, text: 'Mail me&#64;x.org, you&#64;x.org or "www.a.org" today!.\n' });
  });

  it('does so for every way the parser reads as the same address', () => {
    for (const address of ['me&#x40;x.org', 'me&commat;x.org', 'me\\@x&#46;org', 'me@x&period;org']) {
      const text = `Mail ${address}, ${address} or www.a.org/?a=1&amp;b=2 today.\n`;
      expect(typeAfter(text, 'me@x.org')).toEqual({ edits: 1, replaced: 0, text: text.replace(address, `${address}!`) });
      expect(typeAfter(text, ' or')).toEqual({ edits: 1, replaced: 0, text: text.replace(' or ', ' or! ') });
      expect(typeAfter(text, 'today')).toEqual({ edits: 1, replaced: 0, text: text.replace('today', 'today!') });
    }
  });

  it('does so when the same address stands before it where the parser makes no link of it', () => {
    // Second review of pull request 160: the link was placed at the first text that reads as its address, also
    // behind `/` or inside a word, where there is no link. Typing between the two wrote both with `@`.
    for (const text of [
      'See /me&#64;x.org or me&#64;x.org today.\n',
      'See docs/me&#64;x.org, a.me&#64;x.org1 or me&#64;x.org today.\n',
      'See xwww&#46;a.org or www&#46;a.org today.\n',
      'See 1http&colon;//a.org or http&colon;//a.org today.\n',
    ]) {
      for (const needle of ['See', ' or', 'today']) {
        const typed = typeAfter(text, needle);
        expect([text, needle, typed]).toEqual([text, needle, { edits: 1, replaced: 0, text: text.replace(needle, `${needle}!`) }]);
      }
    }
    // Inside the address that is no link (the review's place: both addresses were written with `@` then).
    const text = 'See /me&#64;x.org or me&#64;x.org today.\n';
    expect(typeAfter(text, '/me@x.or')).toEqual({ edits: 1, replaced: 0, text: 'See /me&#64;x.or!g or me&#64;x.org today.\n' });
  });

  it("inserts one character at the end of a paragraph of 200 such addresses (the review's paragraph)", () => {
    // With the first fix of R3-14, more such addresses than its search budget paid for took the place of the two
    // links behind them as well: one `!` replaced 3,129 characters of the paragraph and left no `&#64;` in it.
    const emails = Array.from({ length: 200 }, (_, i) => `u${i}&#64;x.org`).join(', ');
    const text = `Intro.\n\nContacts: ${emails}, see "www.site.org" and ,www.other.org now.\n\nLast paragraph.\n`;
    for (const needle of ['Contacts', 'u1@x.org', 'u199@x.org', 'see', ' now']) {
      const typed = typeAfter(text, needle);
      expect([needle, typed.edits, typed.replaced, typed.text.length, typed.text.split('&#64;').length - 1]).toEqual([needle, 1, 0, text.length + 1, 200]);
    }
  });
});
