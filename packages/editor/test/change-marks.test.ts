import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '@gitedit/md-bridge';
import { applyEdits, mapOffset, type TextEdit } from '@gitedit/text';
import { DecorationSet } from 'prosemirror-view';
import type { EditorChangeMark, EditorEvent } from '../src/index';
import { changeMarkNote, changeMarkTitle, mapChangeMarks } from '../src/internal/change-marks';
import { caretAt, open, press, selectText, type, type Opened } from './helpers';

/**
 * Change marks and AI in the editor (FR-AI-27, FR-AI-32, D-36): the app's marks become a bar beside the changed blocks
 * in WYSIWYG and the changed lines in Source (solid purple for AI, dashed for changes outside GitEdit.md), and follow
 * the list the app sends; "Agent" at the end of the selection toolbar reports the canonical selection.
 */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

const MD = ['# Deploy', '', 'First paragraph.', '', 'Second paragraph, changed by AI.', '', 'Third paragraph.', ''].join('\n');
const changed = () => {
  const from = MD.indexOf('Second');
  return { id: 'm1', kind: 'ai' as const, from, to: from + 'Second paragraph, changed by AI.'.length, by: 'Claude Code', at: '2026-10-15T10:51:00.000Z' };
};
const outside = () => {
  const from = MD.indexOf('Third');
  return { id: 'm2', kind: 'external' as const, from, to: from + 'Third paragraph.'.length, by: 'outside GitEdit.md', at: '2026-10-15T10:52:00.000Z' };
};
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
/** The app's list is taken in a microtask; the shown view rebuilds its bars at the next frame. */
const flush = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await frame();
};
const microtask = () => new Promise<void>((r) => queueMicrotask(r));

/**
 * The app's side of the marks of an open page (the session's `FileMarks`): moves them through every change of the
 * document and sends the whole list again, as a new array, whenever a mark moved or went. A change the session applies
 * itself (an outside change, an AI edit) is marked and sent before the document takes it, as `RealPageSession` does.
 */
class AppMarks {
  marks: readonly EditorChangeMark[] = [];
  send: (marks: readonly EditorChangeMark[]) => void = () => {};
  #text: string;
  #next = 1;
  readonly #doc: CanonicalDocument;
  constructor(doc: CanonicalDocument) {
    this.#doc = doc;
    this.#text = doc.text;
    doc.changes.subscribe((c) => {
      // The session's own change comes back from the editor: its marks were sent already.
      if (c.text === this.#text) return;
      this.#text = c.text;
      const next = this.#mapped(c.edits, true);
      if (next.length === this.marks.length && next.every((m, i) => m === this.marks[i])) return;
      this.marks = next;
      this.send(next);
    });
  }

  /** The session applies a change by `kind` (sorted `edits`): marks it, sends the list, then the editor takes it. */
  apply(edits: readonly TextEdit[], kind: EditorChangeMark['kind']): void {
    const moved = this.#mapped(edits, false);
    let delta = 0;
    const added: EditorChangeMark[] = [];
    for (const x of edits) {
      const from = x.from + delta;
      delta += x.insert.length - (x.to - x.from);
      if (x.insert.length)
        added.push({ id: `app${this.#next++}`, kind, from, to: from + x.insert.length, by: kind, at: `2026-10-15T11:0${this.#next}:00.000Z` });
    }
    this.#text = applyEdits(this.#text, edits);
    this.marks = [...moved, ...added].sort((a, b) => a.from - b.from);
    this.send(this.marks);
    this.#doc.apply(edits, kind === 'ai' ? { userEvent: 'input.ai' } : { userEvent: 'external-reload', addToHistory: false });
  }

  #mapped(edits: readonly TextEdit[], dropReplaced: boolean): EditorChangeMark[] {
    const out: EditorChangeMark[] = [];
    for (const m of this.marks) {
      if (dropReplaced && m.to > m.from && edits.some((x) => x.from <= m.from && x.to >= m.to && x.to > x.from)) continue;
      const from = mapOffset(edits, m.from, 1);
      const to = Math.max(from, mapOffset(edits, m.to, -1));
      if (to === from) continue;
      out.push(from === m.from && to === m.to ? m : { ...m, from, to });
    }
    return out;
  }
}

/** Opens `text` with the app's marks wired like the page editor (the session hears every change first, D-36). */
function openWithMarks(text: string, o: { appFirst?: boolean } = {}): { e: Opened; app: AppMarks } {
  let app: AppMarks | null = null;
  const opened = open(text, o.appFirst === false ? {} : { beforeEditor: (doc) => (app = new AppMarks(doc)) });
  app ??= new AppMarks(opened.doc);
  app.send = (m) => opened.editor.setChangeMarks(m);
  return { e: opened, app };
}

/** Whole-block marks on the paragraphs of `text` that start with `prefix`. */
function blockMarks(text: string, prefix: string, kind: EditorChangeMark['kind'] = 'external'): EditorChangeMark[] {
  const out: EditorChangeMark[] = [];
  let at = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith(prefix))
      out.push({ id: `m${out.length}`, kind, from: at, to: at + line.length, by: 'outside GitEdit.md', at: '2026-10-15T10:52:00.000Z' });
    at += line.length + 1;
  }
  return out;
}

const markedTexts = (o: Opened) => [...o.parent.querySelectorAll('.ge-ed-article .ge-ed-changed')].map((n) => n.textContent);

/** A large page: headings, paragraphs with inline syntax, lists and quotes (about 50 KB, 1,800 blocks). */
function bigPage(sections = 360): string {
  const parts: string[] = [];
  for (let i = 0; i < sections; i++)
    parts.push(
      `## Section ${i}`,
      '',
      `Paragraph ${i} explains the **step**, its _options_, the \`flag-${i}\` and [the guide](guide-${i}.md).`,
      '',
      `- First item of list ${i}`,
      `- Second item of list ${i}`,
      '',
      `> Note ${i}: keep this in mind.`,
      '',
      `Closing ${i} of the section.`,
      '',
    );
  return parts.join('\n');
}

describe('change marks (FR-AI-27, D-36)', () => {
  it('marks the changed blocks in WYSIWYG by kind and drops the marks when the app does', async () => {
    e = open(MD);
    e.editor.setChangeMarks([changed(), outside()]);
    await flush();
    expect([...e.parent.querySelectorAll('.ge-ed-changed.is-ai')].map((n) => n.textContent)).toEqual(['Second paragraph, changed by AI.']);
    expect([...e.parent.querySelectorAll('.ge-ed-changed.is-external')].map((n) => n.textContent)).toEqual(['Third paragraph.']);
    e.editor.setChangeMarks([]);
    await flush();
    expect(e.parent.querySelectorAll('.ge-ed-changed')).toHaveLength(0);
  });

  it('draws a bar in the Source gutter for each changed line, named for screen readers', async () => {
    e = open(MD, { mode: 'source' });
    e.editor.setChangeMarks([changed(), outside()]);
    await flush();
    const ai = [...e.parent.querySelectorAll('.ge-ed-change-gutter .ge-ed-change-bar.is-ai[aria-label^="Changed"]')];
    expect(ai).toHaveLength(1);
    expect(ai[0]!.getAttribute('aria-label')).toContain('Changed by Claude Code');
    expect(ai[0]!.getAttribute('aria-label')).toContain('Marked until you commit');
    const ext = [...e.parent.querySelectorAll('.ge-ed-change-gutter .ge-ed-change-bar.is-external[aria-label^="Changed"]')];
    expect(ext).toHaveLength(1);
    expect(ext[0]!.getAttribute('aria-label')).toContain('Changed outside GitEdit.md');
  });

  it('typing above many marks on a large page moves the bars without rebuilding them (D-36)', async () => {
    const page = bigPage();
    const { e: o, app } = openWithMarks(page);
    e = o;
    const builds = vi.spyOn(DecorationSet, 'create');
    const markBuilds = () => builds.mock.calls.filter(([, decos]) => decos.some((d) => (d as { spec?: { mark?: string } }).spec?.mark)).length;
    caretAt(o.view, 'Paragraph 0 explains', { before: true });
    const typeKeys = async (keys: string): Promise<void> => {
      for (const ch of keys) {
        type(o.view, ch);
        await microtask();
      }
    };
    await typeKeys('typed first ');
    // 50 whole-block marks at the end of the page, then typing above them.
    app.marks = blockMarks(o.doc.text, 'Closing ').slice(-50);
    o.editor.setChangeMarks(app.marks);
    await flush();
    expect(markedTexts(o)).toHaveLength(50);
    const before = markBuilds();
    const expected = markedTexts(o);
    await typeKeys('typed above the marks ');
    await flush();
    // No rebuild: the app's lists only moved the marks, and the view mapped its bars with the text.
    expect(markBuilds() - before).toBe(0);
    expect(markedTexts(o)).toEqual(expected);
    expect(app.marks.map((m) => o.doc.text.slice(m.from, m.to))).toEqual(expected);
    // Typing inside a marked block: the edit touches the mark, but no block changed, so the bars stay as they are.
    caretAt(o.view, 'Closing 359 of');
    const inside = markBuilds();
    await typeKeys(' and more');
    await flush();
    expect(markBuilds() - inside).toBe(0);
    expect(markedTexts(o).at(-1)).toBe('Closing 359 of and more the section.');
    expect(app.marks.map((m) => o.doc.text.slice(m.from, m.to))).toEqual(markedTexts(o));
    builds.mockRestore();
  });

  it('rebuilds the bars when an edit touches a mark: Enter inside it marks both halves', async () => {
    const { e: o, app } = openWithMarks(MD);
    e = o;
    app.marks = [changed()];
    o.editor.setChangeMarks(app.marks);
    await flush();
    caretAt(o.view, 'Second paragraph');
    type(o.view, ' now');
    await flush();
    expect(markedTexts(o)).toEqual(['Second paragraph now, changed by AI.']);
    press(o.view, 'Enter');
    await flush();
    expect(markedTexts(o)).toEqual(['Second paragraph now', ', changed by AI.']);
  });

  for (const appFirst of [true, false])
    it(`keeps the bars on their blocks when the views take a change from the text (${appFirst ? 'the app' : 'the editor'} hears it first)`, async () => {
      const text = ['# Notes', '', 'Alpha paragraph.', '', 'Beta paragraph.', '', 'Gamma paragraph.', '', 'Delta paragraph.', ''].join('\n');
      const { e: o, app } = openWithMarks(text, { appFirst });
      e = o;
      app.marks = blockMarks(text, 'Gamma');
      o.editor.setChangeMarks(app.marks);
      await flush();
      expect(markedTexts(o)).toEqual(['Gamma paragraph.']);
      caretAt(o.view, 'Alpha');
      type(o.view, ' and a much longer first sentence');
      await flush();
      // A change from the text side (an outside change, undo) re-projects: the bars are built again from the store.
      o.doc.apply([{ from: 0, to: 0, insert: 'Intro written by another program.\n\n' }], { userEvent: 'external-reload', addToHistory: false });
      expect(markedTexts(o)).toEqual(['Gamma paragraph.']);
      await flush();
      expect(markedTexts(o)).toEqual(['Gamma paragraph.']);
      o.doc.undo();
      expect(markedTexts(o)).toEqual(['Gamma paragraph.']);
      await flush();
      expect(markedTexts(o)).toEqual(['Gamma paragraph.']);
      expect(o.doc.text.slice(app.marks[0]!.from, app.marks[0]!.to)).toBe('Gamma paragraph.');
    });

  const NOTES = ['# Notes', '', 'Alpha paragraph.', '', 'Beta paragraph.', '', 'Gamma paragraph.', '', 'Delta paragraph.', ''].join('\n');

  it('puts the bar of an outside change on its text when the session sends the marks before the editor takes it', async () => {
    const { e: o, app } = openWithMarks(NOTES);
    e = o;
    // RealPageSession.#takeDiskFile: the marks (relative to the new text) are sent first, then the editor applies.
    app.apply([{ from: 0, to: 0, insert: 'Intro written by another program.\n\n' }], 'external');
    await flush();
    expect(markedTexts(o)).toEqual(['Intro written by another program.']);
    // Typing below the mark sends nothing (no mark moved): the bar stays where it is.
    caretAt(o.view, 'Delta paragraph');
    type(o.view, ' more');
    await flush();
    expect(markedTexts(o)).toEqual(['Intro written by another program.']);
    expect(app.marks.map((m) => o.doc.text.slice(m.from, m.to))).toEqual(['Intro written by another program.\n\n']);
  });

  it('keeps an earlier mark on its block when an AI edit above it is marked before the editor takes it', async () => {
    const { e: o, app } = openWithMarks(NOTES);
    e = o;
    const g = NOTES.indexOf('Gamma');
    app.apply([{ from: g, to: g + 5, insert: 'GAMMA' }], 'external');
    await flush();
    expect(markedTexts(o)).toEqual(['GAMMA paragraph.']);
    const a = o.doc.text.indexOf('Alpha');
    app.apply([{ from: a, to: a, insert: 'New AI paragraph.\n\n' }], 'ai');
    await flush();
    expect(markedTexts(o)).toEqual(['New AI paragraph.', 'GAMMA paragraph.']);
    expect([...o.parent.querySelectorAll('.ge-ed-changed.is-ai')].map((n) => n.textContent)).toEqual(['New AI paragraph.']);
  });

  for (const how of ['delete', 'type over'] as const)
    it(`removes the bar when the user ${how === 'delete' ? 'deletes' : 'types over'} the marked text (the mark goes)`, async () => {
      const text = ['# Notes', '', 'Alpha paragraph.', '', 'Beta paragraph with production here.', '', 'Gamma paragraph.', ''].join('\n');
      const { e: o, app } = openWithMarks(text);
      e = o;
      // Another program replaced one word: its mark covers that word.
      const from = text.indexOf('production');
      app.marks = [{ id: 'm1', kind: 'external', from, to: from + 'production'.length, by: 'outside GitEdit.md', at: '2026-10-15T10:52:00.000Z' }];
      o.editor.setChangeMarks(app.marks);
      await flush();
      expect(markedTexts(o)).toEqual(['Beta paragraph with production here.']);
      selectText(o.view, 'production');
      if (how === 'delete') press(o.view, 'Backspace');
      else type(o.view, 'staging');
      await flush();
      expect(app.marks).toEqual([]);
      expect(markedTexts(o)).toEqual([]);
    });

  it('rebuilds the hidden Source gutter only when Source is shown', async () => {
    e = open(MD);
    e.editor.setMode('source');
    e.editor.setMode('wysiwyg');
    const bars = () => e!.parent.querySelectorAll('.ge-ed-change-gutter .ge-ed-change-bar[aria-label^="Changed"]');
    e.editor.setChangeMarks([changed(), outside()]);
    await flush();
    expect(markedTexts(e)).toEqual(['Second paragraph, changed by AI.', 'Third paragraph.']);
    expect(bars()).toHaveLength(0);
    e.editor.setMode('source');
    expect(bars()).toHaveLength(2);
  });

  it('moves marks like the app: the same list when nothing moved, touched when an edit reaches one', () => {
    const marks = [changed(), outside()];
    const after = mapChangeMarks(marks, [{ from: MD.length, to: MD.length, insert: 'More.' }]);
    expect(after).toEqual({ marks, touched: false });
    expect(after.marks).toBe(marks);
    const above = mapChangeMarks(marks, [{ from: 0, to: 0, insert: 'xx' }]);
    expect(above.touched).toBe(false);
    expect(above.marks.map((m) => m.from)).toEqual(marks.map((m) => m.from + 2));
    const inside = mapChangeMarks(marks, [{ from: marks[0]!.from + 3, to: marks[0]!.from + 3, insert: '\n\n' }]);
    expect(inside.touched).toBe(true);
    expect(inside.marks[0]!.to).toBe(marks[0]!.to + 2);
    // Replacing all of a mark's text (Undo of the AI edit) takes the mark away.
    expect(mapChangeMarks(marks, [{ from: marks[1]!.from, to: marks[1]!.to, insert: 'Other.' }]).marks.map((m) => m.id)).toEqual(['m1']);
  });

  it('names who changed a block and when', () => {
    expect(changeMarkTitle({ kind: 'ai', by: 'Chat', at: 'not a date' })).toBe('Changed by Chat');
    expect(changeMarkTitle({ kind: 'ai', by: 'Chat', at: '2026-10-15T10:51:00.000Z' })).toMatch(/^Changed by Chat · \d\d:\d\d$/);
    expect(changeMarkTitle({ kind: 'external', by: 'outside GitEdit.md', at: '2026-10-15T10:51:00.000Z' })).toMatch(
      /^Changed outside GitEdit\.md · \d\d:\d\d$/,
    );
    expect(changeMarkNote({ kind: 'external' })).toContain('Another program changed this');
  });
});

describe('selection actions (FR-AI-32)', () => {
  it('adds Agent to the selection toolbar and reports the canonical selection', () => {
    e = open(MD);
    const events: EditorEvent[] = [];
    e.editor.events.subscribe((ev) => events.push(ev));
    e.editor.setSelectionActions([{ id: 'agent', label: 'Agent', hint: 'Press to let the agent rewrite the selection', icon: 'chat', popup: true }]);
    const from = MD.indexOf('First');
    e.editor.setPosition({ selection: { anchor: from, head: from + 5 } });
    const button = e.parent.querySelector<HTMLButtonElement>('.ge-ed-toolbar [data-action="agent"]')!;
    expect(button.textContent).toBe('Agent');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    button.click();
    const ev = events.find((x) => x.type === 'selection-action');
    expect(ev).toMatchObject({ type: 'selection-action', id: 'agent', selection: { from, to: from + 5 } });
    e.editor.setSelectionActions([]);
    expect(e.parent.querySelector('.ge-ed-toolbar [data-action="agent"]')).toBeNull();
  });

  it('offers the same buttons in Source mode, alone, and reports the source selection (F12)', () => {
    e = open(MD, { mode: 'source' });
    const events: EditorEvent[] = [];
    e.editor.events.subscribe((ev) => events.push(ev));
    e.editor.setSelectionActions([{ id: 'agent', label: 'Agent', hint: 'Press to let the agent rewrite the selection', icon: 'chat', popup: true }]);
    const from = MD.indexOf('First');
    e.editor.setPosition({ selection: { anchor: from + 5, head: from } });
    const toolbar = e.parent.querySelector<HTMLElement>('.ge-ed-toolbar')!;
    const button = toolbar.querySelector<HTMLButtonElement>('[data-action="agent"]')!;
    button.click();
    expect(events.find((x) => x.type === 'selection-action')).toMatchObject({ id: 'agent', selection: { from, to: from + 5 } });
    // The formatting buttons are WYSIWYG's: in Source the toolbar holds the app's buttons alone.
    expect(toolbar.dataset['kind']).toBe('actions');
    expect(toolbar.getAttribute('aria-label')).toBe('Selection');
    const shown = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
      .filter((b) => !b.hidden)
      .map((b) => b.dataset['action'] ?? b.getAttribute('aria-label'));
    expect(shown).toEqual(['agent']);
    e.editor.setMode('wysiwyg');
    expect(toolbar.dataset['kind']).toBe('formatting');
    expect(toolbar.querySelector<HTMLButtonElement>('[aria-label="Bold"]')!.hidden).toBe(false);
  });
});
