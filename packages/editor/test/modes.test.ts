import { afterEach, describe, expect, it, vi } from 'vitest';
import { runScopeHandlers } from '@codemirror/view';
import { extractHeadings, parse } from '@gitedit/markdown';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { caretAt, open, press, type, type Opened } from './helpers';

/**
 * One canonical document behind both modes (FR-EDIT-01, FR-EDIT-15, FR-EDIT-16): edits in either mode land in the
 * same text and history; undo crosses mode switches; the bytes round-trip exactly (CRLF, BOM).
 */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

const PAGE = [
  '---',
  'title: Deploy to production',
  '---',
  '',
  '# Deploy to production',
  '',
  'This guide walks through shipping a release of the platform, from a',
  'merged pull request to production.',
  '',
  '> [!WARNING]',
  '> Deploys are frozen on Fridays.',
  '',
  '1. Tag the release from `main` and push the tag:',
  '',
  '   ```bash',
  '   git tag -a v2.14.0 -m "Release 2.14.0"',
  '   ```',
  '2. Watch the **deploy-staging** job in CI.',
  '',
  '!!! tip "Faster rollbacks"',
  '    Keep the previous image tag in the release notes.',
  '',
  '| Env | URL |',
  '| --- | --- |',
  '| staging | s.example.com |',
  '',
].join('\n');

function cmType(o: Opened, at: number, text: string): void {
  const v = o.ctl.cmView!;
  v.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent: 'input.type' });
}

describe('modes share one canonical document', () => {
  it('opens and saves byte-identically, including CRLF and a BOM (FR-EDIT-16)', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(PAGE.replace(/\n/g, '\r\n'))]);
    e = open('', { bytes });
    expect(e.doc.text).toBe(PAGE);
    expect(Array.from(e.doc.encodeBytes())).toEqual(Array.from(bytes));
    e.editor.setMode('source');
    e.editor.setMode('wysiwyg');
    expect(Array.from(e.doc.encodeBytes())).toEqual(Array.from(bytes));
    // An edit and its undo restore the exact bytes.
    caretAt(e.view, 'merged pull request');
    type(e.view, ' (squashed)');
    expect(new TextDecoder().decode(e.doc.encodeBytes())).toContain('merged pull request (squashed) to production.\r\n');
    e.editor.exec({ type: 'undo' });
    expect(Array.from(e.doc.encodeBytes())).toEqual(Array.from(bytes));
  });

  it('typing in WYSIWYG changes only the edited line (FR-EDIT-02)', () => {
    e = open(PAGE);
    caretAt(e.view, 'deploy-staging');
    type(e.view, '-eu');
    expect(e.doc.text).toBe(PAGE.replace('**deploy-staging**', '**deploy-staging-eu**'));
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('undo works across mode switches and restores the file (FR-EDIT-15)', () => {
    e = open(PAGE);
    caretAt(e.view, 'This guide');
    type(e.view, ' now');
    const afterWys = e.doc.text;
    e.editor.setMode('source');
    expect(e.editor.mode).toBe('source');
    expect(e.ctl.cmView!.state.doc.toString()).toBe(afterWys);
    const at = e.doc.text.indexOf('Deploys are frozen');
    cmType(e, at, 'NB: ');
    expect(e.doc.text).toBe(afterWys.replace('Deploys are frozen', 'NB: Deploys are frozen'));
    e.editor.setMode('wysiwyg');
    expect(e.view.state.doc).toBe(e.doc.projection.doc);
    assertProjectionInSync(e.doc.text, e.doc.projection);
    expect(e.view.state.doc.textContent).toContain('NB: Deploys are frozen');
    // Undo the Source edit from WYSIWYG, then the WYSIWYG edit from Source.
    expect(press(e.view, 'z', { mod: true })).toBe(true);
    expect(e.doc.text).toBe(afterWys);
    e.editor.setMode('source');
    expect(e.editor.exec({ type: 'undo' })).toBe(true);
    expect(e.doc.text).toBe(PAGE);
    expect(e.ctl.cmView!.state.doc.toString()).toBe(PAGE);
    e.editor.exec({ type: 'redo' });
    e.editor.exec({ type: 'redo' });
    expect(e.doc.text).toBe(afterWys.replace('Deploys are frozen', 'NB: Deploys are frozen'));
    e.editor.setMode('wysiwyg');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    expect(e.view.state.doc).toBe(e.doc.projection.doc);
  });

  it('keeps the caret across mode switches (FR-EDIT-01)', () => {
    e = open(PAGE);
    caretAt(e.view, 'Watch');
    const offset = PAGE.indexOf('Watch the ') + 'Watch'.length;
    expect(e.doc.selection.head).toBe(offset);
    e.editor.setMode('source');
    expect(e.ctl.cmView!.state.selection.main.head).toBe(offset);
    const line = PAGE.slice(0, offset).split('\n').length;
    expect(e.editor.state.get().cursor.line).toBe(line);
    // Move in Source, come back: the WYSIWYG caret maps through the source map.
    const target = PAGE.indexOf('frozen on');
    e.ctl.cmView!.dispatch({ selection: { anchor: target } });
    e.editor.setMode('wysiwyg');
    expect(e.doc.selection.head).toBe(target);
    expect(e.view.state.selection.$head.parent.textContent).toBe('Deploys are frozen on Fridays.');
    // Inside a raw block (an atom) the caret selects the block.
    e.editor.setMode('source');
    e.ctl.cmView!.dispatch({ selection: { anchor: PAGE.indexOf('previous image') } });
    e.editor.setMode('wysiwyg');
    expect((e.view.state.selection as { node?: { type: { name: string } } }).node?.type.name).toBe('raw_block');
    // A caret inside markup snaps to the nearest text position.
    const fence = PAGE.indexOf('```bash');
    e.editor.setMode('source');
    e.ctl.cmView!.dispatch({ selection: { anchor: fence + 1 } });
    e.editor.setMode('wysiwyg');
    expect(e.view.state.selection.$head.parent.type.name).toBe('code_block');
  });

  it('reports the 1-based cursor and dirty state', () => {
    e = open('# T\n\nab\n');
    caretAt(e.view, 'a');
    expect(e.editor.state.get().cursor).toEqual({ line: 3, column: 2 });
    expect(e.editor.state.get().dirty).toBe(false);
    type(e.view, 'x');
    expect(e.editor.state.get().dirty).toBe(true);
    expect(e.editor.state.get().cursor).toEqual({ line: 3, column: 3 });
    expect(e.editor.state.get().canUndo).toBe(true);
    e.doc.markSaved('new');
    e.editor.exec({ type: 'undo' });
    expect(e.editor.state.get().dirty).toBe(true);
  });

  it('emits change events with edits and the final selection', () => {
    e = open('Hello\n');
    const events: { edits: readonly unknown[]; head: number; origin: string }[] = [];
    e.editor.events.subscribe((ev) => {
      if (ev.type === 'change') events.push({ edits: ev.edits, head: ev.selection.head, origin: ev.origin });
    });
    caretAt(e.view, 'Hello');
    type(e.view, '!');
    expect(events).toEqual([{ edits: [{ from: 5, to: 5, insert: '!' }], head: 6, origin: 'wysiwyg' }]);
    e.editor.exec({ type: 'undo' });
    expect(events[1]!.origin).toBe('undo');
  });

  it('applies external text changes (link rewrites, reloads) to the visible view', () => {
    e = open('See [a](a.md).\n');
    e.doc.apply([{ from: 8, to: 12, insert: 'b.md' }], { userEvent: 'link-rewrite' });
    expect(e.view.state.doc).toBe(e.doc.projection.doc);
    expect(JSON.stringify(e.view.state.doc.toJSON())).toContain('b.md');
    e.editor.replaceText('Fresh text.\n');
    expect(e.view.state.doc.textContent).toBe('Fresh text.');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('See [a](b.md).\n');
  });

  it('Source mode: typing, Markdown continuation, LF-only text and undo through the canonical history', () => {
    e = open('- one\n', { mode: 'source' });
    const v = e.ctl.cmView!;
    v.dispatch({ changes: { from: 5, insert: '\r\n- two' }, userEvent: 'input.paste' });
    expect(e.doc.text).toBe('- one\n- two\n');
    expect(e.doc.text.includes('\r')).toBe(false);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('- one\n');
    expect(v.state.doc.toString()).toBe('- one\n');
  });

  it('Source mode: Enter and the text typed after it are one undo step (like CodeMirror history)', () => {
    // Regression: Enter (`input`) and the letters typed after it were separate undo steps in Source mode only.
    e = open('Intro\n', { mode: 'source' });
    const v = e.ctl.cmView!;
    const enter = (): void => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
      expect(runScopeHandlers(v, ev, 'editor')).toBe(true);
    };
    const typeCm = (s: string): void => {
      for (const ch of s) {
        const at = v.state.selection.main.head;
        v.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: 'input.type' });
      }
    };
    v.dispatch({ selection: { anchor: 5 } });
    enter();
    typeCm('hello');
    enter();
    typeCm('world');
    expect(e.doc.text).toBe('Intro\nhello\nworld\n');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('Intro\nhello\n');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('Intro\n');
  });

  it('WYSIWYG: each IME composition is its own undo step, the changes within one are a single step (FR-EDIT-15)', () => {
    // Regression: every composition change was labelled `input.type.compose`, which always joins the previous undo
    // step, so a composition typed a minute later in another paragraph was undone together with the first one.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      e = open('one\n\ntwo\n\nthree\n');
      const view = e.view;
      const compose = (needle: string, text: string, id: number): void => {
        for (let i = 0; i < text.length; i++) {
          const at = caretAt(view, needle) + i;
          view.dispatch(view.state.tr.insertText(text[i]!, at).setMeta('composition', id));
          vi.advanceTimersByTime(800); // slower than the typing group delay: only the composition keeps them together
        }
      };
      compose('one', '日本', 1);
      vi.advanceTimersByTime(60_000);
      compose('three', '中文', 2);
      expect(e.doc.text).toBe('one日本\n\ntwo\n\nthree中文\n');
      e.editor.exec({ type: 'undo' });
      expect(e.doc.text).toBe('one日本\n\ntwo\n\nthree\n');
      e.editor.exec({ type: 'undo' });
      expect(e.doc.text).toBe('one\n\ntwo\n\nthree\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('scroll anchoring API works in both modes (no layout in jsdom: offsets are clamped)', () => {
    e = open(PAGE);
    expect(e.editor.topVisibleOffset()).toBeGreaterThanOrEqual(0);
    e.editor.scrollToOffset(PAGE.indexOf('| Env'));
    e.editor.setMode('source');
    e.editor.scrollToOffset(PAGE.indexOf('| Env'));
    expect(e.editor.position().selection).toBeDefined();
    e.editor.setPosition({ selection: { anchor: 3, head: 3 } });
    expect(e.doc.selection.head).toBe(3);
  });

  it('offset 0 scrolls to the very top in both modes, front matter and padding included (FR-EDIT-01)', () => {
    e = open(PAGE);
    const scrolled = (el: HTMLElement) => {
      let top = 300;
      Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      return () => top;
    };
    const wysTop = scrolled(e.parent.querySelector<HTMLElement>('.ge-ed-scroller')!);
    e.editor.scrollToOffset(0);
    expect(wysTop()).toBe(0);
    e.editor.setMode('source');
    const srcTop = scrolled(e.ctl.cmView!.scrollDOM);
    e.editor.setPosition({ topOffset: 0 });
    expect(srcTop()).toBe(0);
  });

  it('reports offset 0 while Edit is scrolled to the very top, whatever block is under the top edge (FR-EDIT-01)', () => {
    e = open(PAGE);
    const scroller = e.parent.querySelector<HTMLElement>('.ge-ed-scroller')!;
    let top = 0;
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 0, right: 680, width: 680, height: 500, x: 0, y: 0, toJSON: () => ({}) });
    // The probe below the top edge lands in the heading after the front matter.
    const heading = PAGE.indexOf('# Deploy');
    const inHeading = e.view.state.doc.child(0).nodeSize + 1;
    e.view.posAtCoords = () => ({ pos: inHeading, inside: -1 });
    expect(e.editor.topVisibleOffset()).toBe(0);
    top = 120;
    expect(e.editor.topVisibleOffset()).toBeGreaterThanOrEqual(heading);
  });

  it('scrolls to a heading anchor and puts the caret there', () => {
    e = open('# One\n\ntext\n\n## Deploy steps\n\nmore\n');
    e.editor.scrollToHeading('deploy-steps');
    // The caret goes to the start of the heading's text.
    expect(e.doc.selection.head).toBe('# One\n\ntext\n\n## '.length);
  });

  it('follows a percent-encoded or differently cased heading anchor, as Read mode does', () => {
    // Regression: Ctrl+click on `[a](#%C3%BCber-uns)` (copied from an address bar) or `[b](#Deploy-Steps)` did nothing.
    const text = '# One\n\n## Über uns\n\n## Deploy steps\n\nmore\n';
    e = open(text);
    e.editor.scrollToHeading('#%C3%BCber-uns');
    expect(e.doc.selection.head).toBe(text.indexOf('Über'));
    e.editor.scrollToHeading('#Deploy-Steps');
    expect(e.doc.selection.head).toBe(text.indexOf('Deploy'));
    e.editor.scrollToHeading('#user-content-one');
    expect(e.doc.selection.head).toBe(2);
  });

  it('counts headings in quotes, list items and footnotes as Read, the outline and the link checker do', () => {
    // Regression: only top-level headings were slugged, so `#intro-1` did nothing and `#intro` went to the wrong heading.
    const quoted = '> ## Intro\n\n- ## Intro\n\n## Intro\n';
    e = open(quoted);
    expect(extractHeadings(parse(quoted)).map((h) => h.slug)).toEqual(['intro', 'intro-1', 'intro-2']);
    e.editor.scrollToHeading('#intro-2');
    expect(e.doc.selection.head).toBe(quoted.lastIndexOf('Intro'));
    e.editor.scrollToHeading('#intro');
    expect(e.doc.selection.head).toBe(quoted.indexOf('Intro'));
    e.editor.scrollToHeading('#intro-1');
    expect(e.doc.selection.head).toBe(quoted.indexOf('Intro', quoted.indexOf('- ')));
    e.destroy();
    // A heading in a footnote definition counts where it is written, though Read shows it at the end.
    const footnote = '## Setup\n\nSee[^n].\n\n[^n]: ## Setup\n\n## Setup\n';
    e = open(footnote);
    expect(extractHeadings(parse(footnote)).map((h) => h.slug)).toEqual(['setup', 'setup-1', 'setup-2']);
    e.editor.scrollToHeading('#setup-2');
    expect(e.doc.selection.head).toBe(footnote.lastIndexOf('Setup'));
    e.editor.scrollToHeading('#setup');
    expect(e.doc.selection.head).toBe(footnote.indexOf('Setup'));
    e.editor.scrollToHeading('#setup-1');
    expect(e.doc.selection.head).toBe(footnote.indexOf('Setup', footnote.indexOf('[^n]:')));
  });

  it('read-only blocks edits and undo', () => {
    e = open('abc\n');
    e.editor.setReadOnly(true);
    expect(e.view.editable).toBe(false);
    expect(e.editor.exec({ type: 'toggleMark', mark: 'bold' })).toBe(false);
    e.editor.setReadOnly(false);
    expect(e.view.editable).toBe(true);
  });
});

describe('slash menu (FR-EDIT-05, FR-EDIT-18)', () => {
  it('opens on "/" in an empty paragraph, filters, navigates and inserts', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '/');
    let s = e.editor.state.get().slashMenu;
    expect(s?.items).toHaveLength(15); // draw.io needs host.createDiagram
    expect(s?.activeIndex).toBe(0);
    press(e.view, 'ArrowDown');
    expect(e.editor.state.get().slashMenu?.activeIndex).toBe(1);
    press(e.view, 'ArrowRight');
    expect(e.editor.state.get().slashMenu?.items[e.editor.state.get().slashMenu!.activeIndex]!.group).toBe('Insert');
    type(e.view, 'quo');
    s = e.editor.state.get().slashMenu;
    expect(s?.query).toBe('quo');
    expect(s?.items.map((i) => i.id)).toEqual(['quote']);
    press(e.view, 'Enter');
    expect(e.editor.state.get().slashMenu).toBeNull();
    type(e.view, 'Cited');
    expect(e.doc.text).toBe('Para\n\n> Cited\n');
  });

  it('names the format new diagrams get in the draw.io item (FR-DIO-03/04)', async () => {
    // Regression: the item always said ".drawio.png", also in repositories that create `.drawio.svg` diagrams.
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
    const hint = async (host: Parameters<typeof open>[1]) => {
      e?.destroy();
      e = open('Para\n', host);
      caretAt(e.view, 'Para');
      press(e.view, 'Enter');
      type(e.view, '/draw');
      await frame();
      const item = e.editor.state.get().slashMenu?.items.find((i) => i.id === 'drawio');
      const option = e.parent.querySelector<HTMLElement>('[role="option"][id$="-drawio"]');
      return [item?.hint, option?.textContent?.includes(item?.hint ?? '?')];
    };
    const createDiagram = async () => null;
    expect(await hint({ host: { createDiagram, diagramFormat: () => 'drawio.svg' } })).toEqual(['.drawio.svg', true]);
    expect(await hint({ host: { createDiagram, diagramFormat: () => 'drawio' } })).toEqual(['.drawio', true]);
    expect(await hint({ host: { createDiagram } })).toEqual(['.drawio.png', true]);
  });

  it('hovering an option selects it without rebuilding the options (no re-render loop under a resting pointer)', async () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '/');
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
    await frame();
    const items = e.editor.state.get().slashMenu!.items;
    const option = (i: number) => e!.parent.querySelector<HTMLElement>(`[role="option"][id$="-${items[i]!.id}"]`)!;
    const hovered = option(2);
    let transactions = 0;
    const off = e.editor.state.subscribe(() => transactions++);
    hovered.dispatchEvent(new MouseEvent('mouseenter'));
    expect(e.editor.state.get().slashMenu?.activeIndex).toBe(2);
    await frame();
    // The same elements, only the active option moved: a rebuilt option under the pointer would fire mouseenter again.
    expect(option(2)).toBe(hovered);
    expect(hovered.getAttribute('aria-selected')).toBe('true');
    expect(hovered.classList.contains('is-active')).toBe(true);
    expect(option(0).getAttribute('aria-selected')).toBe('false');
    // Hovering the active option again changes nothing.
    const before = transactions;
    hovered.dispatchEvent(new MouseEvent('mouseenter'));
    await frame();
    expect(transactions).toBe(before);
    expect(option(2)).toBe(hovered);
    off();
    // Filtering changes the items: the options are rebuilt.
    type(e.view, 'quo');
    await frame();
    expect(e.parent.querySelectorAll('[role="option"]')).toHaveLength(1);
  });

  it('Esc closes and keeps the "/" as text', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '/h');
    // Prefix matches first, then substring matches (keywords too).
    expect(
      e.editor.state
        .get()
        .slashMenu?.items.map((i) => i.id)
        .slice(0, 3),
    ).toEqual(['h1', 'h2', 'h3']);
    press(e.view, 'Escape');
    expect(e.editor.state.get().slashMenu).toBeNull();
    expect(e.doc.text).toBe('Para\n\n/h\n');
  });

  it('inserts a table at the end of the page (one transaction: query removed + block inserted)', () => {
    e = open('Para\n\n- [x] Announce the rollback\n');
    caretAt(e.view, 'rollback');
    press(e.view, 'Enter');
    press(e.view, 'Enter');
    type(e.view, '/tab');
    expect(press(e.view, 'Enter')).toBe(true);
    expect(e.editor.state.get().slashMenu).toBeNull();
    type(e.view, 'Name');
    expect(e.doc.text).toMatch(/^Para\n\n- \[x\] Announce the rollback\n\n\| Name +\| Column 2 \|\n/);
    assertProjectionInSync(e.doc.text, e.doc.projection);
    e.editor.exec({ type: 'undo' });
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toMatch(/^Para\n\n- \[x\] Announce the rollback\n/);
  });

  it('does not open in the middle of text', () => {
    e = open('Para\n');
    caretAt(e.view, 'Pa');
    type(e.view, '/');
    expect(e.editor.state.get().slashMenu).toBeNull();
    expect(e.doc.text).toBe('Pa/ra\n');
  });

  it('renders an ARIA listbox controlled by the editor (combobox pattern)', () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '/');
    (e.ctl as unknown as { findTarget: { chrome: { layoutNow(): void } } }).findTarget.chrome.layoutNow();
    const box = e.parent.querySelector('[role="listbox"][aria-label="Insert block"]')!;
    expect(box).not.toBeNull();
    expect(box.querySelectorAll('[role="option"]')).toHaveLength(15);
    expect(e.view.dom.getAttribute('aria-expanded')).toBe('true');
    expect(e.view.dom.getAttribute('aria-controls')).toBe(box.id);
    expect(e.view.dom.getAttribute('aria-activedescendant')).toBe(box.querySelector('[aria-selected="true"]')!.id);
    expect(box.textContent).toContain('Heading 1');
    expect(box.textContent).toContain('Type to filter');
  });

  it('a code block from the slash menu prints a fence and opens the language picker', async () => {
    e = open('Para\n');
    caretAt(e.view, 'Para');
    press(e.view, 'Enter');
    type(e.view, '/code');
    press(e.view, 'Enter');
    await new Promise((r) => setTimeout(r, 10));
    expect(e.doc.text).toBe('Para\n\n```\n```\n');
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    expect(picker.hidden).toBe(false);
    const input = picker.querySelector('input')!;
    // `bash` is an alias of Shell, the first match: the picker writes that language's name.
    input.value = 'bash';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toBe('Para\n\n```shell\n```\n');
  });
});
