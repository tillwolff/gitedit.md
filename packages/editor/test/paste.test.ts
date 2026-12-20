import { afterEach, describe, expect, it, vi } from 'vitest';
import { GapCursor } from 'prosemirror-gapcursor';
import type { Node as PMNode } from 'prosemirror-model';
import { AllSelection, NodeSelection, TextSelection } from 'prosemirror-state';
import { CellSelection } from 'prosemirror-tables';
import type { EditorView } from 'prosemirror-view';
import { assertProjectionInSync, createSchema, DEFAULT_REPO_STYLE, pmToOffset } from '@gitedit/md-bridge';
import { clipboardToMdast, createEditor, detectPasteSource, looksLikeMarkdown, mdastToSlice, type EditorHost } from '../src/index';
import type { Controller } from '../src/internal/controller';
import { placeToOffsets } from '../src/internal/file-places';
import { caretAt, open, press, selectText, testHost, type, type Opened } from './helpers';

/** Rich paste (FR-EDIT-11), images and files (FR-EDIT-12), URL over selection (FR-EDIT-10). */

// Counted (and called through) by the typing cost test: converting a view position into canonical offsets is O(blocks).
vi.mock('@gitedit/md-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gitedit/md-bridge')>();
  return { ...actual, pmToOffset: vi.fn(actual.pmToOffset) };
});
vi.mock('../src/internal/file-places', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/internal/file-places')>();
  return { ...actual, placeToOffsets: vi.fn(actual.placeToOffsets) };
});

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

function md(html: string, plain: string | null = null): string {
  const tree = clipboardToMdast({ html, plain });
  return JSON.stringify(tree, (k, v) => (k === 'position' ? undefined : v));
}

interface FakeData {
  html?: string;
  plain?: string;
  files?: File[];
}

/**
 * Waits until `check` passes. Pasted files land a few microtasks after their write resolves, so this polls every 1 ms
 * rather than `vi.waitFor`'s 50 ms, which cost 50 ms per wait for nothing (#188).
 */
const settled = (check: () => void) => vi.waitFor(check, { interval: 1 });
const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const image = (name: string) => `![${name}](assets/${name})`;

/** A gap cursor (a place between blocks) at `pos`. */
function gapAt(o: Opened, pos: number): void {
  o.view.dispatch(o.view.state.tr.setSelection(new GapCursor(o.view.state.doc.resolve(pos))));
}

/** The ProseMirror position right after the first occurrence of `needle`. */
function posAfter(o: Opened, needle: string): number {
  let at = -1;
  o.view.state.doc.descendants((n, pos) => {
    if (at < 0 && n.isText && n.text!.includes(needle)) at = pos + n.text!.indexOf(needle) + needle.length;
    return at < 0;
  });
  return at;
}

function paste(o: Opened, data: FakeData): boolean {
  const clipboardData = {
    getData: (t: string) => (t === 'text/html' ? (data.html ?? '') : t === 'text/plain' ? (data.plain ?? '') : ''),
    files: data.files ?? [],
    types: [...(data.html ? ['text/html'] : []), ...(data.plain ? ['text/plain'] : [])],
  };
  const ev = Object.assign(new Event('paste', { cancelable: true }), { clipboardData }) as unknown as ClipboardEvent;
  return o.view.someProp('handlePaste', (f) => f(o.view, ev, o.view.state.doc.slice(0, 0))) === true;
}

describe('clipboard → mdast cleanup rules', () => {
  it('detects source applications', () => {
    expect(detectPasteSource('<b id="docs-internal-guid-1">x</b>', 'x')).toBe('google-docs');
    expect(detectPasteSource('<p class=MsoNormal style="mso-list:l0">x</p>', 'x')).toBe('word');
    expect(detectPasteSource('<html xmlns:x="urn:schemas-microsoft-com:office:excel"><table><tr><td>a</td></tr></table>', 'a')).toBe('spreadsheet');
    expect(detectPasteSource('<div class="confluence-information-macro">x</div>', 'x')).toBe('confluence');
    expect(detectPasteSource('<div class="notion-text-block">x</div>', 'x')).toBe('notion');
    expect(detectPasteSource('<table><tr><td>a</td><td>b</td></tr></table>', 'a\tb')).toBe('spreadsheet');
    expect(detectPasteSource('<p>x</p>', 'x')).toBe('browser');
    expect(detectPasteSource(null, 'x')).toBe('plain');
  });

  it('Google Docs: unwraps the guid wrapper and turns style spans into marks', () => {
    const html =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-abc"><p dir="ltr"><span style="font-weight:700">Bold</span><span> and </span><span style="font-style:italic">it</span></p><ul><li dir="ltr"><p dir="ltr"><span>one</span></p></li><li><p><span>two</span></p></li></ul></b>';
    const tree = md(html);
    expect(tree).toContain('"type":"strong"');
    expect(tree).toContain('"type":"emphasis"');
    expect(tree).toContain('"spread":false');
    expect(tree).not.toContain('docs-internal');
  });

  it('Word: mso-list paragraphs become lists without the bullet glyphs; o:p is dropped', () => {
    const html =
      '<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">1.<span>&nbsp;</span></span>First<o:p></o:p></p><p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">2.</span>Second</p><p class=MsoNormal>After<o:p></o:p></p></body></html>';
    const tree = clipboardToMdast({ html, plain: null });
    const list = tree.children[0] as { type: string; ordered: boolean; children: unknown[] };
    expect(list.type).toBe('list');
    expect(list.ordered).toBe(true);
    expect(list.children).toHaveLength(2);
    expect(JSON.stringify(tree)).not.toContain('1.');
    expect(tree.children[1]!.type).toBe('paragraph');
  });

  it('Confluence: syntax-highlighter panels become fenced code with the language', () => {
    const html =
      '<div class="code panel"><div class="codeContent"><pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: java; gutter: false">int x = 1;</pre></div></div>';
    const tree = clipboardToMdast({ html, plain: null });
    expect(tree.children[0]).toMatchObject({ type: 'code', lang: 'java', value: 'int x = 1;' });
  });

  it('Notion: to-do lists become task items', () => {
    const html =
      '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">Done</span></li><li><div class="checkbox checkbox-off"></div><span>Open</span></li></ul>';
    const tree = clipboardToMdast({ html, plain: null });
    const list = tree.children[0] as { children: { checked: boolean | null }[] };
    expect(list.children.map((i) => i.checked)).toEqual([true, false]);
  });

  it('drops scripts, styles, unsafe links and data: images', () => {
    const tree = md('<style>p{}</style><script>alert(1)</script><p><a href="javascript:alert(1)">x</a> <img src="data:image/png;base64,AAAA"> ok</p>');
    expect(tree).not.toContain('alert');
    expect(tree).not.toContain('javascript');
    expect(tree).not.toContain('data:image');
    expect(tree).toContain('ok');
  });

  it('spreadsheets: HTML tables and TSV become GFM tables', () => {
    const fromHtml = clipboardToMdast({
      html: '<table><tr><td>Env</td><td>URL</td></tr><tr><td>prod</td><td>p.example.com</td></tr></table>',
      plain: 'Env\tURL\nprod\tp.example.com',
    });
    expect(fromHtml.children[0]!.type).toBe('table');
    const tsv = clipboardToMdast({ html: null, plain: 'a\tb\n1\t2\n' });
    expect(tsv.children[0]!.type).toBe('table');
  });

  it('looks like Markdown?', () => {
    expect(looksLikeMarkdown('# Title\n\nText')).toBe(true);
    expect(looksLikeMarkdown('- one\n- two')).toBe(true);
    expect(looksLikeMarkdown('See [docs](a.md) now')).toBe(true);
    expect(looksLikeMarkdown('```js\nx\n```')).toBe(true);
    expect(looksLikeMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |')).toBe(true);
    expect(looksLikeMarkdown('Just a sentence, nothing else.')).toBe(false);
    expect(looksLikeMarkdown('2 * 3 * 4 = 24')).toBe(false);
    expect(looksLikeMarkdown('snake_case_name and more_words')).toBe(false);
  });

  // Regression: the blocks in a cell were joined without a space (`<p>Deploy</p><p>staging</p>` → `Deploystaging`).
  it('HTML table cells with several paragraphs, divs or list items keep their words apart', () => {
    const schema = createSchema();
    const slice = mdastToSlice(
      clipboardToMdast({
        html:
          '<table><tr><th><p>Step</p><p>name</p></th><th>Notes</th></tr>' +
          '<tr><td><div>Build</div><div>the <b>site</b></div></td><td><ul><li>fast</li><li>cached</li></ul></td></tr>' +
          '<tr><td><p>Deploy</p></td><td><ol><li><p>one</p><p>two</p></li><li>three</li></ol><p>done</p></td></tr></table>',
        plain: null,
      }),
      schema,
    );
    const cells: string[] = [];
    slice.content.descendants((n) => {
      if (n.type.spec['tableRole'] === 'cell' || n.type.spec['tableRole'] === 'header_cell') cells.push(n.textContent);
      return true;
    });
    expect(cells).toEqual(['Step name', 'Notes', 'Build the site', 'fast cached', 'Deploy', 'one two three done']);
    let bold = '';
    slice.content.descendants((n) => {
      if (n.isText && n.marks.some((m) => m.type.name === 'strong')) bold += n.text;
    });
    expect(bold).toBe('site');
  });

  it('mdast → slice: one paragraph is open, blocks are closed', () => {
    const schema = createSchema();
    const inline = mdastToSlice(clipboardToMdast({ html: '<p>Hello <b>world</b></p>', plain: null }), schema);
    expect(inline.openStart).toBe(1);
    const blocks = mdastToSlice(clipboardToMdast({ html: '<h2>Head</h2><p>Para</p>', plain: null }), schema);
    expect(blocks.openStart).toBe(0);
    expect(blocks.content.childCount).toBe(2);
  });
});

describe('paste into the editor', () => {
  it('rich HTML pastes as clean Markdown in the repo style', () => {
    e = open('Start\n\nEnd\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    expect(
      paste(e, {
        html: '<h2>Steps</h2><ul><li>Build <strong>it</strong></li><li>Ship</li></ul><p>Then <a href="https://x.dev">read</a>.</p>',
        plain: 'Steps\nBuild it\nShip',
      }),
    ).toBe(true);
    expect(e.doc.text).toBe('Start\n\n## Steps\n\n- Build **it**\n- Ship\n\nThen [read](https://x.dev).\n\nEnd\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe('Start\n\nEnd\n');
  });

  it('spaces at the edges of bold, italic and link text stay between the words', () => {
    e = open('Start\n\nEnd\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    paste(e, {
      html: '<p><b>Bold </b>text<i> italic</i> and <a href="https://x.dev">link </a>end <b>a <i>b</i> </b>c</p>',
      plain: 'Bold text italic and link end a b c',
    });
    expect(e.doc.text).toBe('Start\n\n**Bold** text _italic_ and [link](https://x.dev) end **a _b_** c\n\nEnd\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  // Regression: the space stayed inside the link (`word [**Link** ](https://x.dev)word`), or became a link of its own.
  it.each([
    ['<p>word<a href="https://x.dev"> <b>Link</b> </a>word</p>', 'word [**Link**](https://x.dev) word'],
    ['<p>a <a href="https://x.dev"><b>x</b> </a>y</p>', 'a [**x**](https://x.dev) y'],
    ['<p>see <a href="https://x.dev">\n  <b>Docs</b>\n</a> now</p>', 'see [**Docs**](https://x.dev) now'],
    ['<p>a <b>x</b><a href="https://x.dev"><b>y</b> </a>z</p>', 'a **x[y](https://x.dev)** z'],
  ])('a space of its own at the end of formatted link text moves out of the link: %s', (html, markdown) => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    paste(e, { html });
    expect(e.doc.text).toBe(`Start\n\n${markdown}\n`);
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('plain text that looks like Markdown is parsed as Markdown', () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    expect(paste(e, { plain: '## Notes\n\n* first\n* second\n' })).toBe(true);
    expect(e.doc.text).toBe('Start\n\n## Notes\n\n- first\n- second\n');
  });

  it('text in a paragraph is escaped by the printer, not interpreted', () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    paste(e, { html: '<p>Use *stars* and 1. numbers</p>', plain: 'Use *stars* and 1. numbers' });
    expect(e.doc.text).toBe('StartUse \\*stars\\* and 1. numbers\n');
  });

  it('a URL pasted over a selection makes a link (FR-EDIT-10)', () => {
    e = open('Read the guide.\n');
    selectText(e.view, 'guide');
    expect(paste(e, { plain: 'https://example.com/guide' })).toBe(true);
    expect(e.doc.text).toBe('Read the [guide](https://example.com/guide).\n');
  });

  it('Mod-Shift-V pastes plain text', () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    e.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(paste(e, { html: '<p><b>Bold</b></p>', plain: '**Bold**' })).toBe(true);
    expect(e.doc.text).toBe('Start\\*\\*Bold\\*\\*\n');
  });

  it('spreadsheet cells paste as a table', () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    paste(e, {
      html: '<meta name=ProgId content=Excel.Sheet><table><tr><td>Env</td><td>URL</td></tr><tr><td>prod</td><td>p</td></tr></table>',
      plain: 'Env\tURL\nprod\tp',
    });
    expect(e.doc.text).toMatch(/^Start\n\n\| Env +\| URL \|\n\| -+ \| -+ \|\n\| prod \| p +\|\n$/);
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('an HTML table whose cells hold paragraphs and lists pastes with the words of each cell apart', () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    press(e.view, 'Enter');
    paste(e, {
      html: '<table><tr><th>Step</th><th>Notes</th></tr><tr><td><p>Deploy</p><p>staging</p></td><td><ul><li>fast</li><li>cached</li></ul></td></tr></table>',
      plain: 'Step\tNotes\nDeploy staging\tfast cached',
    });
    expect(e.doc.text).toMatch(/^Start\n\n\| Step +\| Notes +\|\n\| -+ \| -+ \|\n\| Deploy staging \| fast cached \|\n$/);
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('pasted image files go through the host asset strategy (FR-EDIT-12)', async () => {
    e = open('Start\n');
    caretAt(e.view, 'Start');
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'screenshot.png', { type: 'image/png' });
    expect(paste(e, { files: [file] })).toBe(true);
    await settled(() => expect(e!.doc.text).toContain('screenshot.png'));
    expect(e.host.inserted).toEqual(['screenshot.png']);
    expect(e.doc.text).toBe('Start![screenshot.png](assets/screenshot.png)\n');
  });
});

describe('pasted files on a slow disk (FR-EDIT-12, D-36)', () => {
  /** Opens `text` with asset writes that wait until released, one by one (a slow disk). */
  function openHeld(text: string): { written: (() => void)[]; names: string[] } {
    const written: (() => void)[] = [];
    const names: string[] = [];
    e = open(text, {
      host: {
        insertAsset: (file) =>
          new Promise((resolve) => {
            names.push(file.name);
            written.push(() => resolve({ markdown: `![${file.name}](assets/${file.name})` }));
          }),
      },
    });
    return { written, names };
  }
  const selected = (o: Opened) => o.view.state.doc.textBetween(o.view.state.selection.from, o.view.state.selection.to);

  /** Another editor in Edit on the page's document (opened again, or a second one), whose writes are held like `held`'s. */
  function openAnother(held: { written: (() => void)[]; names: string[] }): { view: EditorView; destroy(): void } {
    const parent = document.createElement('div');
    document.body.append(parent);
    const host: Partial<EditorHost> = {
      insertAsset: (file) =>
        new Promise((resolve) => {
          held.names.push(file.name);
          held.written.push(() => resolve({ markdown: image(file.name) }));
        }),
    };
    const editor = createEditor({
      parent,
      document: e!.doc,
      mode: 'wysiwyg',
      path: 'docs/guides/deploy.md' as never,
      style: DEFAULT_REPO_STYLE,
      host: testHost(host),
    });
    return {
      view: (editor as unknown as Controller).pmView!,
      destroy: () => {
        editor.destroy();
        parent.remove();
      },
    };
  }

  it('the image lands where it was pasted, not where the caret went while it was written, and a selection made meanwhile stays', async () => {
    const { written } = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'First');
    expect(paste(e!, { files: [png('a.png')] })).toBe(true);
    await settled(() => expect(written).toHaveLength(1));
    // While the file is written: the user types on at the caret, then selects other text.
    type(e!.view, ' typed');
    selectText(e!.view, 'Second');
    written[0]!();
    await settled(() => expect(e!.doc.text).toContain('a.png'));
    // Before what was typed after the paste; the selection is neither replaced nor moved.
    expect(e!.doc.text).toBe('First![a.png](assets/a.png) typed paragraph.\n\nSecond paragraph.\n');
    expect(selected(e!)).toBe('Second');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('a paste position deleted meanwhile takes the image where the deleted text was', async () => {
    const { written } = openHeld('First paragraph.\n\nSecond paragraph here.\n');
    caretAt(e!.view, 'Second para');
    paste(e!, { files: [png('b.png')] });
    await settled(() => expect(written).toHaveLength(1));
    selectText(e!.view, 'paragraph here');
    e!.view.dispatch(e!.view.state.tr.deleteSelection());
    caretAt(e!.view, 'First');
    written[0]!();
    await settled(() => expect(e!.doc.text).toContain('b.png'));
    expect(e!.doc.text).toBe('First paragraph.\n\nSecond ![b.png](assets/b.png).\n');
  });

  it('a paste over a selection replaces it once written, also after changes elsewhere; several files keep their order', async () => {
    const { written } = openHeld('First paragraph.\n\nSecond paragraph.\n');
    selectText(e!.view, 'paragraph');
    paste(e!, { files: [png('a.png'), png('b.png')] });
    await settled(() => expect(written).toHaveLength(1));
    // A change outside this view above the paste (an AI edit, a change on disk), and the user typing elsewhere.
    e!.doc.apply([{ from: 0, to: 0, insert: 'Intro.\n\n' }]);
    caretAt(e!.view, 'Second paragraph');
    type(e!.view, ' typed');
    written[0]!();
    await settled(() => expect(written).toHaveLength(2));
    expect(e!.doc.text).toBe('Intro.\n\nFirst ![a.png](assets/a.png).\n\nSecond paragraph typed.\n');
    type(e!.view, ' more');
    written[1]!();
    await settled(() => expect(e!.doc.text).toContain('b.png'));
    expect(e!.doc.text).toBe('Intro.\n\nFirst ![a.png](assets/a.png)![b.png](assets/b.png).\n\nSecond paragraph typed more.\n');
    // The caret stayed where the user typed.
    type(e!.view, '!');
    expect(e!.doc.text).toContain('Second paragraph typed more!');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('lands in place when the user switched to Source and typed there while it was written', async () => {
    const { written } = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    await settled(() => expect(written).toHaveLength(1));
    e!.editor.setMode('source');
    const cm = e!.ctl.cmView!;
    cm.dispatch({ changes: { from: 0, insert: 'Intro. ' }, selection: { anchor: 7 }, userEvent: 'input.type' });
    written[0]!();
    await settled(() => expect(e!.doc.text).toContain('a.png'));
    expect(e!.doc.text).toBe('Intro. First![a.png](assets/a.png) paragraph.\n\nSecond paragraph.\n');
    expect(cm.state.doc.toString()).toBe(e!.doc.text);
    e!.editor.setMode('wysiwyg');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
    expect(e!.view.state.doc.eq(e!.doc.projection.doc)).toBe(true);
  });

  /** Lets the write of `name` finish and waits until its image is in the page. */
  async function land(held: { written: (() => void)[]; names: string[] }, name: string): Promise<void> {
    await settled(() => expect(held.names).toContain(name));
    held.written[held.names.indexOf(name)]!();
    await settled(() => expect(e!.doc.text).toContain(name));
  }

  it('two pastes at the same caret, written in order, keep their order', async () => {
    const held = openHeld('First paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    paste(e!, { files: [png('b.png')] });
    await land(held, 'a.png');
    await land(held, 'b.png');
    expect(e!.doc.text).toBe('First![a.png](assets/a.png)![b.png](assets/b.png) paragraph.\n');
    // The caret follows the last image, as after any paste.
    type(e!.view, '!');
    expect(e!.doc.text).toBe('First![a.png](assets/a.png)![b.png](assets/b.png)! paragraph.\n');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('pastes at the same caret keep their paste order, whichever file is written first', async () => {
    const orders = [
      ['a', 'b', 'c'],
      ['b', 'a', 'c'],
      ['b', 'c', 'a'],
      ['c', 'b', 'a'],
      ['a', 'c', 'b'],
      ['c', 'a', 'b'],
    ];
    for (const order of orders) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      caretAt(e!.view, 'First');
      for (const n of ['a', 'b', 'c']) paste(e!, { files: [png(`${n}.png`)] });
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(
        'First![a.png](assets/a.png)![b.png](assets/b.png)![c.png](assets/c.png) paragraph.\n',
      );
      type(e!.view, '!');
      expect(e!.doc.text).toContain('![c.png](assets/c.png)! paragraph.');
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('several files pasted in front of an image keep their order (the printed change starts inside the image)', async () => {
    // Inserting "![a.png]…" in front of "![z.png]…" is printed as a change after the shared "![".
    const held = openHeld('First![z.png](z.png) paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png'), png('b.png')] });
    await land(held, 'a.png');
    type(e!.view, 'x'); // the user typed after the first image
    await land(held, 'b.png');
    expect(e!.doc.text).toBe('First![a.png](assets/a.png)![b.png](assets/b.png)x![z.png](z.png) paragraph.\n');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('a paste of several files and a paste after it at the same caret land in paste order', async () => {
    const held = openHeld('First paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a1.png'), png('a2.png')] });
    paste(e!, { files: [png('b.png')] });
    // a2's write starts once a1's is done, so b's is written before it.
    await land(held, 'a1.png');
    await land(held, 'b.png');
    await land(held, 'a2.png');
    expect(e!.doc.text).toBe('First![a1.png](assets/a1.png)![a2.png](assets/a2.png)![b.png](assets/b.png) paragraph.\n');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  // Regression tests (review of the first slow-disk version).

  it('a file pasted at a gap between blocks lands there in its own paragraph after the caret moved away; no code block is split', async () => {
    const held = openHeld('Intro.\n\n```\none\n```\n\n```\ntwo\n```\n');
    const doc = e!.view.state.doc;
    gapAt(e!, doc.child(0).nodeSize + doc.child(1).nodeSize);
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'Intro');
    type(e!.view, ' typed');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`Intro typed.\n\n\`\`\`\none\n\`\`\`\n\n${image('a.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`);
    // The caret stayed where the user typed.
    type(e!.view, '!');
    expect(e!.doc.text).toContain('Intro typed!.');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('a file pasted in a new empty paragraph lands in it, in front of what was typed there meanwhile', async () => {
    const held = openHeld('First.\n\nSecond.\n');
    caretAt(e!.view, 'First.');
    press(e!.view, 'Enter');
    paste(e!, { files: [png('a.png')] });
    type(e!.view, 'Caption');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`First.\n\n${image('a.png')}Caption\n\nSecond.\n`);
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('never lands in a code block: the paragraph it was pasted in became one in Source mode, so it goes after it', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    e!.editor.setMode('source');
    const cm = e!.ctl.cmView!;
    cm.dispatch({
      changes: [
        { from: 0, insert: '```\n' },
        { from: 16, insert: '\n```' },
      ],
      userEvent: 'input.type',
    });
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`\`\`\`\nFirst paragraph.\n\`\`\`\n\n${image('a.png')}\n\nSecond paragraph.\n`);
    expect(cm.state.doc.toString()).toBe(e!.doc.text);
    e!.editor.setMode('wysiwyg');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
    expect(e!.view.state.doc.eq(e!.doc.projection.doc)).toBe(true);
  });

  it('never lands in a code block: an edit from outside made its paragraph one while Edit was shown', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    e!.doc.apply([
      { from: 0, to: 0, insert: '```\n' },
      { from: 16, to: 16, insert: '\n```' },
    ]);
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`\`\`\`\nFirst paragraph.\n\`\`\`\n\n${image('a.png')}\n\nSecond paragraph.\n`);
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('pastes at a place that became a code block land after it in one paragraph, in paste order, whichever is written first', async () => {
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      paste(e!, { files: [png('b.png')] });
      e!.doc.apply([
        { from: 0, to: 0, insert: '```\n' },
        { from: 16, to: 16, insert: '\n```' },
      ]);
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(
        `\`\`\`\nFirst paragraph.\n\`\`\`\n\n${image('a.png')}${image('b.png')}\n\nSecond paragraph.\n`,
      );
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('text typed inside a selection the file was pasted over is not replaced: the file goes in front of it', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    selectText(e!.view, 'paragraph');
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'First para');
    type(e!.view, 'XYZ');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`First ${image('a.png')}paraXYZgraph.\n\nSecond paragraph.\n`);
    // The caret stayed where the user typed.
    type(e!.view, '!');
    expect(e!.doc.text).toContain('paraXYZ!graph.');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('a file pasted inside a selection another file was pasted over is never replaced, whichever is written first', async () => {
    for (const order of [
      ['b', 'a'],
      ['a', 'b'],
    ]) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      selectText(e!.view, 'paragraph');
      paste(e!, { files: [png('a.png')] });
      caretAt(e!.view, 'First para');
      paste(e!, { files: [png('b.png')] });
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(`First ${image('a.png')}para${image('b.png')}graph.\n`);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('a caret at the start of a selection a file was pasted over is a place in front of it, whichever is written first', async () => {
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      selectText(e!.view, 'paragraph');
      paste(e!, { files: [png('a.png')] });
      caretAt(e!.view, 'paragraph', { before: true });
      paste(e!, { files: [png('b.png')] });
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(`First ${image('b.png')}${image('a.png')}.\n`);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('still lands when the editor was closed while the file was written (the page stays open), also after the page changed', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    const listeners = () => (e!.doc.changes as unknown as { listenerCount: number }).listenerCount;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      await settled(() => expect(held.written).toHaveLength(1));
      // The user leaves Edit: the editor goes, the page's document (and its writes) stay.
      e!.editor.destroy();
      e!.doc.apply([{ from: 0, to: 0, insert: 'Intro. ' }], { userEvent: 'input.type' });
      held.written[0]!();
      await settled(() => expect(e!.doc.text).toContain('a.png'));
      expect(e!.doc.text).toBe(`Intro. First${image('a.png')} paragraph.\n\nSecond paragraph.\n`);
      expect(errors).not.toHaveBeenCalled();
      // Nothing of the editor listens to the document any more.
      expect(listeners()).toBe(0);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    } finally {
      errors.mockRestore();
    }
  });

  it('lands in place after an edit from outside above it and a switch to Source (the edit moves it once)', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'Second');
    paste(e!, { files: [png('a.png')] });
    e!.doc.apply([{ from: 0, to: 0, insert: 'Intro.\n\n' }]);
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`Intro.\n\nFirst paragraph.\n\nSecond${image('a.png')} paragraph.\n`);
  });

  it('files pasted at a gap between blocks land there in one paragraph also while Source is shown', async () => {
    const held = openHeld('```\none\n```\n\n```\ntwo\n```\n');
    gapAt(e!, e!.view.state.doc.child(0).nodeSize);
    paste(e!, { files: [png('a.png'), png('b.png')] });
    e!.editor.setMode('source');
    await land(held, 'a.png');
    await land(held, 'b.png');
    expect(e!.doc.text).toBe(`\`\`\`\none\n\`\`\`\n\n${image('a.png')}${image('b.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`);
    e!.editor.setMode('wysiwyg');
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
  });

  it('pastes at the same gap between blocks land in one paragraph in paste order, whichever is written first', async () => {
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld('```\none\n```\n\n```\ntwo\n```\n');
      gapAt(e!, e!.view.state.doc.child(0).nodeSize);
      paste(e!, { files: [png('a.png')] });
      paste(e!, { files: [png('b.png')] });
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(
        `\`\`\`\none\n\`\`\`\n\n${image('a.png')}${image('b.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`,
      );
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('lands in the Markdown while Source is shown; the caret stays where the user put it there', async () => {
    const held = openHeld('First paragraph.\n\nSecond paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    e!.editor.setMode('source');
    const cm = e!.ctl.cmView!;
    cm.dispatch({ selection: { anchor: 24 } }); // after "Second"
    const changed: { anchor: number; head: number }[] = [];
    e!.editor.events.subscribe((ev) => {
      if (ev.type === 'change') changed.push(ev.selection);
    });
    await land(held, 'a.png');
    const caret = 24 + image('a.png').length;
    expect(e!.doc.text).toBe(`First${image('a.png')} paragraph.\n\nSecond paragraph.\n`);
    expect(cm.state.doc.toString()).toBe(e!.doc.text);
    expect(e!.doc.selection).toEqual({ anchor: caret, head: caret });
    expect(cm.state.selection.main.head).toBe(caret);
    expect(e!.editor.position().selection).toEqual({ anchor: caret, head: caret });
    expect(changed).toEqual([{ anchor: caret, head: caret }]);
    e!.editor.setMode('wysiwyg');
    expect(e!.view.state.selection.head).toBe(posAfter(e!, 'Second'));
    assertProjectionInSync(e!.doc.text, e!.doc.projection);
    expect(e!.view.state.doc.eq(e!.doc.projection.doc)).toBe(true);
  });

  // Regression tests (review of the second slow-disk version).

  it('pastes at the same gap between blocks land in one paragraph in paste order when the mode changes before each write', async () => {
    const orders = [
      ['a', 'b', 'c'],
      ['b', 'a', 'c'],
      ['b', 'c', 'a'],
      ['c', 'b', 'a'],
      ['a', 'c', 'b'],
      ['c', 'a', 'b'],
    ];
    const modes = [
      ['source', 'wysiwyg', 'source'],
      ['wysiwyg', 'source', 'wysiwyg'],
    ] as const;
    for (const mode of modes)
      for (const order of orders) {
        e?.destroy();
        const held = openHeld('```\none\n```\n\n```\ntwo\n```\n');
        gapAt(e!, e!.view.state.doc.child(0).nodeSize);
        for (const n of ['a', 'b', 'c']) paste(e!, { files: [png(`${n}.png`)] });
        for (const [i, n] of order.entries()) {
          e!.editor.setMode(mode[i]!);
          await land(held, `${n}.png`);
        }
        e!.editor.setMode('wysiwyg');
        expect(e!.doc.text, `written in the order ${order.join(', ')}, modes ${mode.join(', ')}`).toBe(
          `\`\`\`\none\n\`\`\`\n\n${image('a.png')}${image('b.png')}${image('c.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`,
        );
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
  });

  it('a paragraph deleted meanwhile takes the file in a new paragraph where it was, not in the table or code block after it', async () => {
    for (const [after, how] of [
      ['| a | b |\n| - | - |\n| 1 | 2 |\n', 'edit'],
      ['```\ncode\n```\n', 'edit'],
      ['| a | b |\n| - | - |\n| 1 | 2 |\n', 'source'],
      ['```\ncode\n```\n', 'source'],
    ] as const) {
      e?.destroy();
      const held = openHeld(`Intro\n\nFirst paragraph.\n\n${after}`);
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      // "First paragraph.\n\n": deleted by an edit from outside while Edit is shown, or by the user in Source.
      if (how === 'edit') e!.doc.apply([{ from: 7, to: 25, insert: '' }]);
      else {
        e!.editor.setMode('source');
        e!.ctl.cmView!.dispatch({ changes: { from: 7, to: 25 }, userEvent: 'delete' });
      }
      await land(held, 'a.png');
      expect(e!.doc.text, `${how}: ${after}`).toBe(`Intro\n\n${image('a.png')}\n\n${after}`);
      e!.editor.setMode('wysiwyg');
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('lands in the Markdown while Source is shown without moving the caret in the image markup after it', async () => {
    // Inserting "![a.png]…" in front of "![z.png]…" can be printed after the shared "![": the caret in z's markup stays there.
    const held = openHeld('First![z.png](z.png) paragraph.\n');
    caretAt(e!.view, 'First');
    paste(e!, { files: [png('a.png')] });
    e!.editor.setMode('source');
    const cm = e!.ctl.cmView!;
    cm.dispatch({ selection: { anchor: 7 } }); // "![|z.png"
    await land(held, 'a.png');
    const caret = 7 + image('a.png').length;
    expect(e!.doc.text).toBe(`First${image('a.png')}![z.png](z.png) paragraph.\n`);
    expect(e!.doc.selection).toEqual({ anchor: caret, head: caret });
    expect(cm.state.selection.main.head).toBe(caret);
    expect(e!.editor.position().selection).toEqual({ anchor: caret, head: caret });
  });

  it('a selection made next to where the file lands keeps what it held, in either direction', async () => {
    for (const backward of [false, true]) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      const at = caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      // "First", ending where the file lands.
      e!.view.dispatch(e!.view.state.tr.setSelection(TextSelection.create(e!.view.state.doc, backward ? at : 1, backward ? 1 : at)));
      await land(held, 'a.png');
      expect(e!.doc.text).toBe(`First${image('a.png')} paragraph.\n`);
      expect(selected(e!), `${backward ? 'backward' : 'forward'} selection`).toBe('First');
      expect(e!.doc.selection).toEqual(backward ? { anchor: 5, head: 0 } : { anchor: 0, head: 5 });
    }
  });

  it('a file pasted over selected table cells and written after the caret moved on goes to the start of the top-left cell', async () => {
    const table = (first: string) => `| a | b |\n| - | - |\n| ${first} | 2 |\n`;
    for (const backward of [false, true]) {
      e?.destroy();
      const held = openHeld(table('1'));
      const cells: number[] = [];
      e!.view.state.doc.descendants((n, pos) => {
        if (n.type.spec['tableRole'] === 'cell' && (n.textContent === '1' || n.textContent === '2')) cells.push(pos);
        return true;
      });
      const [one, two] = cells as [number, number];
      e!.view.dispatch(e!.view.state.tr.setSelection(CellSelection.create(e!.view.state.doc, backward ? two : one, backward ? one : two)));
      paste(e!, { files: [png('a.png')] });
      caretAt(e!.view, 'a');
      await land(held, 'a.png');
      expect(e!.doc.text, `${backward ? 'backward' : 'forward'} cell selection`).toBe(table(`${image('a.png')}1`));
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('files pasted over overlapping or equal selections land the same whichever is written first; nothing is replaced twice', async () => {
    const cases = [
      { second: 'graph here', expected: `First ${image('a.png')}para${image('b.png')}graph here.\n` },
      { second: 'paragraph', expected: `First ${image('a.png')}${image('b.png')} here.\n` },
    ];
    for (const c of cases)
      for (const order of [
        ['a', 'b'],
        ['b', 'a'],
      ]) {
        e?.destroy();
        const held = openHeld('First paragraph here.\n');
        selectText(e!.view, 'paragraph');
        paste(e!, { files: [png('a.png')] });
        selectText(e!.view, c.second);
        paste(e!, { files: [png('b.png')] });
        for (const n of order) await land(held, `${n}.png`);
        expect(e!.doc.text, `"${c.second}", written in the order ${order.join(', ')}`).toBe(c.expected);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
  });

  // Regression tests (review of the third slow-disk version).

  it('a caret in a table cell never clears the cells the user selected meanwhile: the file goes into that cell', async () => {
    const table = (one: string) => `| a | b |\n| - | - |\n| ${one} | 2 |\n`;
    for (const one of ['1', '']) {
      e?.destroy();
      const held = openHeld(table(one));
      const cells: number[] = [];
      e!.view.state.doc.descendants((n, pos) => {
        if (n.type.spec['tableRole'] === 'cell' && (n.textContent === one || n.textContent === '2')) cells.push(pos);
        return true;
      });
      const [first, second] = cells as [number, number];
      // The caret at the start of the first cell's text, then the user selects both cells while the file is written.
      e!.view.dispatch(e!.view.state.tr.setSelection(TextSelection.create(e!.view.state.doc, first + 1)));
      paste(e!, { files: [png('a.png')] });
      e!.view.dispatch(e!.view.state.tr.setSelection(CellSelection.create(e!.view.state.doc, first, second)));
      await land(held, 'a.png');
      expect(e!.doc.text, `cell "${one}"`).toBe(table(`${image('a.png')}${one}`));
      expect(e!.view.state.selection).toBeInstanceOf(CellSelection);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('selected table cells still selected when the files are written are replaced as on a fast disk, whichever is written first', async () => {
    const text = '| a | b |\n| - | - |\n| 1 | 2 |\n';
    const selectCells = (o: Opened) => {
      const cells: number[] = [];
      o.view.state.doc.descendants((n, pos) => {
        if (n.type.spec['tableRole'] === 'cell' && (n.textContent === '1' || n.textContent === '2')) cells.push(pos);
        return true;
      });
      o.view.dispatch(o.view.state.tr.setSelection(CellSelection.create(o.view.state.doc, cells[0]!, cells[1]!)));
    };
    e = open(text);
    selectCells(e);
    paste(e, { files: [png('a.png')] });
    paste(e, { files: [png('b.png')] });
    await settled(() => expect(e!.doc.text).toContain('b.png'));
    const fast = e.doc.text;
    expect(fast).not.toContain('| 1 |');
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld(text);
      selectCells(e!);
      paste(e!, { files: [png('a.png')] });
      paste(e!, { files: [png('b.png')] });
      for (const n of order) await land(held, `${n}.png`);
      expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(fast);
    }
  });

  it('files pasted over the same selection in a list item, quote or task land in paste order in Source or after closing the editor', async () => {
    const cases = [
      { text: '- item\n', select: 'item', expected: `- ${image('a.png')}${image('b.png')}\n` },
      { text: '> quote\n', select: 'quote', expected: `> ${image('a.png')}${image('b.png')}\n` },
      { text: '- [ ] task\n', select: 'task', expected: `- [ ] ${image('a.png')}${image('b.png')}\n` },
      // Overlapping selections: "para" is replaced, "paragraph" is not (each file goes in front of its own).
      { text: '- First paragraph here.\n', select: 'paragraph', second: 'para', expected: `- First ${image('a.png')}${image('b.png')}graph here.\n` },
    ];
    for (const c of cases)
      for (const how of ['source', 'destroy'] as const) {
        e?.destroy();
        const held = openHeld(c.text);
        selectText(e!.view, c.select);
        paste(e!, { files: [png('a.png')] });
        selectText(e!.view, c.second ?? c.select);
        paste(e!, { files: [png('b.png')] });
        if (how === 'source') e!.editor.setMode('source');
        else e!.editor.destroy();
        await land(held, 'b.png');
        await land(held, 'a.png');
        expect(e!.doc.text, `${JSON.stringify(c.text)}, ${how}`).toBe(c.expected);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
  });

  it('files pasted over a selected block land in one paragraph in paste order, whichever is written first', async () => {
    const cases = [
      { text: 'Zed.\n\n---\n\nAfter.\n', block: 1 },
      { text: 'Zed.\n\n# Head\n\nAfter.\n', block: 1 },
      { text: 'Zed.\n\n```\ncode\n```\n\nAfter.\n', block: 1 },
    ];
    for (const c of cases)
      for (const how of ['stay', 'away', 'source'] as const) {
        e?.destroy();
        const held = openHeld(c.text);
        const doc = e!.view.state.doc;
        e!.view.dispatch(e!.view.state.tr.setSelection(NodeSelection.create(doc, doc.child(0).nodeSize)));
        paste(e!, { files: [png('a.png')] });
        paste(e!, { files: [png('b.png')] });
        if (how === 'away') caretAt(e!.view, 'Zed');
        if (how === 'source') e!.editor.setMode('source');
        await land(held, 'b.png');
        await land(held, 'a.png');
        e!.editor.setMode('wysiwyg');
        expect(e!.doc.text, `${JSON.stringify(c.text)}, ${how}`).toBe(`Zed.\n\n${image('a.png')}${image('b.png')}\n\nAfter.\n`);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
  });

  // Paragraphs, and the same pastes inside one long list or table (a top-level block of their own).
  const shapes = [
    { name: 'paragraphs', word: 'Paragraph', page: (n: number) => Array.from({ length: n }, (_, i) => `Paragraph ${i} text.`).join('\n\n') },
    { name: 'one list', word: 'Item', page: (n: number) => Array.from({ length: n }, (_, i) => `- Item ${i} text.`).join('\n') },
    {
      name: 'one table',
      word: 'Row',
      page: (n: number) => ['| A | B |', '| - | - |', ...Array.from({ length: n }, (_, i) => `| Row ${i} text. | x |`)].join('\n'),
    },
  ];
  for (const { name, word, page } of shapes) {
    it(`typing away from files being written converts no place to canonical offsets: a keystroke costs the same as without them (${name})`, async () => {
      const held = openHeld(`${page(60)}\n\n\`\`\`\none\n\`\`\`\n\n\`\`\`\ntwo\n\`\`\`\n`);
      const toOffset = vi.mocked(pmToOffset);
      const toOffsets = vi.mocked(placeToOffsets);
      const keystrokes = () => {
        toOffset.mockClear();
        toOffsets.mockClear();
        type(e!.view, 'abcdefgh');
        return { toOffset: toOffset.mock.calls.length, toOffsets: toOffsets.mock.calls.length };
      };
      caretAt(e!.view, `${word} 1 text`);
      const none = keystrokes();
      // Pending pastes near the end: carets, a selection, a gap between the code blocks.
      for (const i of [50, 52, 54]) {
        caretAt(e!.view, `${word} ${i} text`);
        paste(e!, { files: [png(`p${i}.png`)] });
      }
      selectText(e!.view, `${word} 56`);
      paste(e!, { files: [png('p56.png')] });
      const doc = e!.view.state.doc;
      gapAt(e!, doc.content.size - doc.lastChild!.nodeSize);
      paste(e!, { files: [png('gap.png')] });
      caretAt(e!.view, `${word} 1 text`);
      expect(keystrokes()).toEqual({ toOffset: none.toOffset, toOffsets: 0 });
      // Typing at a place does convert it again (it decides on which side of the typed text the file goes).
      caretAt(e!.view, `${word} 50 text`);
      expect(keystrokes().toOffsets).toBeGreaterThan(0);
      for (const n of ['p50.png', 'p52.png', 'p54.png', 'p56.png', 'gap.png']) await land(held, n);
      expect(e!.doc.text).toContain(`${word} 1 textabcdefghabcdefgh.`);
      expect(e!.doc.text).toContain(`${word} 50 text${image('p50.png')}abcdefgh.`);
      expect(e!.doc.text).toContain(`${word} 52 text${image('p52.png')}.`);
      expect(e!.doc.text).toContain(`${word} 54 text${image('p54.png')}.`);
      expect(e!.doc.text).toContain(`${image('p56.png')} text.`);
      expect(e!.doc.text).toContain(`\`\`\`\none\n\`\`\`\n\n${image('gap.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    });
  }

  it('typing next to a caret target in the same paragraph keeps the file where it was pasted (runs of equal characters)', async () => {
    // The printer's splice for an "l" typed in front of "ll" starts after them; only the view's place says where the file goes.
    const held = openHeld('Hello world.\n');
    const at = caretAt(e!.view, 'Hel');
    paste(e!, { files: [png('a.png')] });
    e!.view.dispatch(e!.view.state.tr.setSelection(TextSelection.create(e!.view.state.doc, at - 1)));
    type(e!.view, 'l');
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`Hell${image('a.png')}lo world.\n`);
  });

  it('a block typed in front of a caret target at the start of a paragraph keeps the file at that start', async () => {
    const held = openHeld('First.\n\nSecond.\n');
    caretAt(e!.view, 'Second', { before: true });
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'First.');
    press(e!.view, 'Enter');
    type(e!.view, 'New');
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`First.\n\nNew\n\n${image('a.png')}Second.\n`);
  });

  it('a file undone and redone while the next file of the paste is written stays in front of it', async () => {
    for (const mode of ['wysiwyg', 'source'] as const) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png'), png('b.png')] });
      e!.editor.setMode(mode);
      await land(held, 'a.png');
      e!.editor.exec({ type: 'undo' });
      expect(e!.doc.text).toBe('First paragraph.\n');
      e!.editor.exec({ type: 'redo' });
      await land(held, 'b.png');
      expect(e!.doc.text, `${mode}`).toBe(`First${image('a.png')}${image('b.png')} paragraph.\n`);
      e!.editor.setMode('wysiwyg');
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('files pasted at the same caret before and after the editor was closed and opened again land in paste order', async () => {
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      await settled(() => expect(held.names).toContain('a.png'));
      e!.editor.destroy();
      // The page opens in Edit again: a new editor on the same document, whose writes are slow too.
      const second = openAnother(held);
      try {
        caretAt(second.view, 'First');
        paste(second as unknown as Opened, { files: [png('b.png')] });
        for (const n of order) await land(held, `${n}.png`);
        expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(`First${image('a.png')}${image('b.png')} paragraph.\n`);
        expect(second.view.state.doc.eq(e!.doc.projection.doc)).toBe(true);
      } finally {
        second.destroy();
      }
    }
  });

  it('a file pasted in front of the front matter goes just after it', async () => {
    const text = '---\ntitle: x\n---\n\nBody.\n';
    const expected = `---\ntitle: x\n---\n\n${image('a.png')}\n\nBody.\n`;
    e = open(text);
    gapAt(e, 0);
    paste(e, { files: [png('a.png')] });
    await settled(() => expect(e!.doc.text).toContain('a.png'));
    expect(e.doc.text).toBe(expected);
    for (const how of ['away', 'source'] as const) {
      e.destroy();
      const held = openHeld(text);
      gapAt(e!, 0);
      paste(e!, { files: [png('a.png')] });
      if (how === 'away') caretAt(e!.view, 'Body');
      else e!.editor.setMode('source');
      await land(held, 'a.png');
      expect(e!.doc.text, `${how}`).toBe(expected);
    }
  });

  it('two files pasted over a selected list item that holds several blocks, or over a nested list, land next to each other', async () => {
    const nested = '- a\n  - nested\n- b\n\n3. three\n';
    const cases = [
      {
        text: 'Zed.\n\n- item\n\n  ```\n  code\n  ```\n- two\n',
        at: (doc: PMNode) => doc.child(0).nodeSize + 1,
        expected: `Zed.\n\n${image('a.png')}${image('b.png')}\n\n- two\n`,
      },
      // The nested list, and its item: the list becomes loose, which the view adopts after the first file.
      { text: nested, at: () => 5, expected: `- a\n\n  ${image('a.png')}${image('b.png')}\n- b\n\n3. three\n` },
      { text: nested, at: () => 6, expected: `- a\n\n  ${image('a.png')}${image('b.png')}\n- b\n\n3. three\n` },
    ];
    for (const c of cases) {
      e?.destroy();
      e = open(c.text);
      e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, c.at(e.view.state.doc))));
      paste(e, { files: [png('a.png'), png('b.png')] });
      await settled(() => expect(e!.doc.text).toContain('b.png'));
      expect(e.doc.text, `${JSON.stringify(c.text)}`).toBe(c.expected);
      assertProjectionInSync(e.doc.text, e.doc.projection);
    }
  });

  // Regression tests (review of the fourth slow-disk version).

  it('select all and paste replaces the whole page, front matter too, as on a fast disk; files pasted one after another stay in order', async () => {
    const text = '---\ntitle: x\n---\n\nBody.\n';
    const cases = [
      {
        where: 'all',
        select: (o: Opened) => o.view.dispatch(o.view.state.tr.setSelection(new AllSelection(o.view.state.doc))),
        expected: `${image('a.png')}${image('b.png')}\n`,
      },
      {
        where: 'gap in front of the front matter',
        select: (o: Opened) => gapAt(o, 0),
        expected: `---\ntitle: x\n---\n\n${image('a.png')}${image('b.png')}\n\nBody.\n`,
      },
    ];
    const shown = (name: string) => settled(() => expect(e!.doc.text).toContain(name));
    for (const c of cases)
      for (const how of ['in one paste', 'one after another', 'written the other way round'] as const) {
        e?.destroy();
        if (how === 'written the other way round') {
          const held = openHeld(text);
          c.select(e!);
          paste(e!, { files: [png('a.png')] });
          paste(e!, { files: [png('b.png')] });
          await land(held, 'b.png');
          await land(held, 'a.png');
        } else {
          e = open(text);
          c.select(e);
          if (how === 'in one paste') paste(e, { files: [png('a.png'), png('b.png')] });
          else {
            paste(e, { files: [png('a.png')] });
            await shown('a.png');
            // At the caret the first paste left: after its file.
            paste(e, { files: [png('b.png')] });
          }
          await shown('b.png');
        }
        expect(e!.doc.text, `${c.where}, ${how}`).toBe(c.expected);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
  });

  it('select all and paste replaces the whole page also when the user moved on, switched to Source or closed the editor; typing meanwhile keeps the page', async () => {
    // Before: the whole page became a text selection between its first and last text, so a page starting or ending with
    // a table, list, quote or code block was replaced only in part (half a table left) or not at all.
    const pages = [
      'Intro.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nText.\n',
      '| a | b |\n| - | - |\n| 1 | 2 |\n\nText.\n',
      '- one\n- two\n',
      '> quote\n\nText.\n',
      '```\ncode\n```\n\nText.\n',
    ];
    const moves = {
      'clicked elsewhere': (o: Opened) => o.view.dispatch(o.view.state.tr.setSelection(TextSelection.atEnd(o.view.state.doc))),
      'switched to Source': (o: Opened) => o.editor.setMode('source'),
      'closed the editor': (o: Opened) => o.editor.destroy(),
      'kept the selection': () => {},
    };
    for (const text of pages)
      for (const [how, move] of Object.entries(moves)) {
        e?.destroy();
        const held = openHeld(text);
        e!.view.dispatch(e!.view.state.tr.setSelection(new AllSelection(e!.view.state.doc)));
        paste(e!, { files: [png('a.png')] });
        move(e!);
        await land(held, 'a.png');
        expect(e!.doc.text, `${JSON.stringify(text)}, ${how}`).toBe(`${image('a.png')}\n`);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      }
    // Text typed while the file is written is never replaced: the file goes in front of the page.
    const held = openHeld('| a | b |\n| - | - |\n| 1 | 2 |\n\nText.\n');
    e!.view.dispatch(e!.view.state.tr.setSelection(new AllSelection(e!.view.state.doc)));
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'Text.');
    type(e!.view, ' More.');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`${image('a.png')}\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nText. More.\n`);
  });

  it('a list item typed or deleted in front of an equal one keeps the file in the item it was pasted in', async () => {
    // A new "- B" in front of "- B" is printed after it, and deleting the first of equal items deletes the last one in
    // the text: the printed edit can be made elsewhere than in the item the user changed.
    let held = openHeld('- A\n- B\n');
    caretAt(e!.view, 'B', { before: true });
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'A');
    press(e!.view, 'Enter');
    type(e!.view, 'B');
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`- A\n- B\n- ${image('a.png')}B\n`);
    e!.destroy();
    held = openHeld('- B\n- B\n- B\n');
    const doc = e!.view.state.doc;
    // The start of the second item's text.
    e!.view.dispatch(e!.view.state.tr.setSelection(TextSelection.create(doc, 1 + doc.child(0).child(0).nodeSize + 2)));
    paste(e!, { files: [png('a.png')] });
    e!.view.dispatch(e!.view.state.tr.setSelection(NodeSelection.create(e!.view.state.doc, 1)).deleteSelection());
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`- ${image('a.png')}B\n- B\n`);
  });

  it('text typed in a table cell in front of a caret target keeps the file where it was pasted (the printed edit changes the padding too)', async () => {
    // An "a" typed at the start of "aab" is printed after "aa", together with one padding space less.
    const held = openHeld('| aab  | x |\n| ---- | - |\n| 1    | 2 |\n');
    caretAt(e!.view, 'a');
    paste(e!, { files: [png('a.png')] });
    caretAt(e!.view, 'aab', { before: true });
    type(e!.view, 'a');
    e!.editor.setMode('source');
    await land(held, 'a.png');
    expect(e!.doc.text).toBe(`| aa${image('a.png')}ab | x |\n| ---- | - |\n| 1    | 2 |\n`);
  });

  it('text deleted up to a caret target comes back in front of the file when undone, in Source and in Edit', async () => {
    const cases = [
      { mode: 'source', between: false, steps: ['undo', 'redo', 'undo'] },
      { mode: 'wysiwyg', between: false, steps: ['undo', 'redo', 'undo'] },
      // A "Z" put at the caret target after the deletion, as an undo step of its own, is undone first.
      { mode: 'source', between: true, steps: ['undo', 'undo'] },
    ] as const;
    for (const c of cases) {
      e?.destroy();
      const held = openHeld('First paragraph.\n');
      caretAt(e!.view, 'First');
      paste(e!, { files: [png('a.png')] });
      if (c.mode === 'source') {
        e!.editor.setMode('source');
        e!.ctl.cmView!.dispatch({ changes: { from: 4, to: 5 }, userEvent: 'delete.backward' }); // Backspace after "First"
        if (c.between) e!.ctl.cmView!.dispatch({ changes: { from: 4, insert: 'Z' }, userEvent: 'input' });
      } else {
        selectText(e!.view, 'rst');
        e!.view.dispatch(e!.view.state.tr.deleteSelection());
      }
      for (const step of c.steps) e!.editor.exec({ type: step });
      expect(e!.doc.text).toBe('First paragraph.\n');
      await land(held, 'a.png');
      expect(e!.doc.text, `${JSON.stringify(c)}`).toBe(`First${image('a.png')} paragraph.\n`);
      e!.editor.setMode('wysiwyg');
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('a block deleted in front of a gap the file was pasted at comes back in front of it when undone, in Edit and in Source', async () => {
    for (const mode of ['wysiwyg', 'source'] as const) {
      e?.destroy();
      const held = openHeld('```\none\n```\n\n```\ntwo\n```\n\n```\nthree\n```\n');
      const doc = e!.view.state.doc;
      gapAt(e!, doc.child(0).nodeSize + doc.child(1).nodeSize);
      paste(e!, { files: [png('a.png')] });
      // Code block "two" deleted, and the deletion undone (in Source, the view takes it once Edit is shown again).
      e!.view.dispatch(e!.view.state.tr.setSelection(NodeSelection.create(e!.view.state.doc, doc.child(0).nodeSize)).deleteSelection());
      e!.editor.setMode(mode);
      e!.editor.exec({ type: 'undo' });
      e!.editor.setMode('wysiwyg');
      await land(held, 'a.png');
      expect(e!.doc.text, `${mode}`).toBe(`\`\`\`\none\n\`\`\`\n\n\`\`\`\ntwo\n\`\`\`\n\n${image('a.png')}\n\n\`\`\`\nthree\n\`\`\`\n`);
      assertProjectionInSync(e!.doc.text, e!.doc.projection);
    }
  });

  it('files pasted at the same gap in two editors on the page land in one paragraph in paste order, whichever is written first', async () => {
    for (const order of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      e?.destroy();
      const held = openHeld('```\none\n```\n\n```\ntwo\n```\n');
      const second = openAnother(held);
      try {
        gapAt(e!, e!.view.state.doc.child(0).nodeSize);
        paste(e!, { files: [png('a.png')] });
        gapAt(second as unknown as Opened, second.view.state.doc.child(0).nodeSize);
        paste(second as unknown as Opened, { files: [png('b.png')] });
        for (const n of order) await land(held, `${n}.png`);
        expect(e!.doc.text, `written in the order ${order.join(', ')}`).toBe(
          `\`\`\`\none\n\`\`\`\n\n${image('a.png')}${image('b.png')}\n\n\`\`\`\ntwo\n\`\`\`\n`,
        );
        expect(second.view.state.doc.eq(e!.doc.projection.doc)).toBe(true);
        assertProjectionInSync(e!.doc.text, e!.doc.projection);
      } finally {
        second.destroy();
      }
    }
  });
});

describe('pasted files at a gap between blocks (FR-EDIT-12)', () => {
  /** What the page was after the original landing: each file's Markdown inserted at the selection, one after the other. */
  function insertedAtSelection(text: string, gap: (doc: PMNode) => number, names: readonly string[]): string {
    const o = open(text);
    try {
      gapAt(o, gap(o.view.state.doc));
      for (const n of names) o.editor.exec({ type: 'insertMarkdown', markdown: image(n) });
      return o.doc.text;
    } finally {
      o.destroy();
    }
  }

  const cases: { where: string; text: string; gap: (doc: PMNode) => number }[] = [
    { where: 'between two code blocks', text: '```\none\n```\n\n```\ntwo\n```\n', gap: (doc) => doc.child(0).nodeSize },
    { where: 'in front of a table', text: '```\none\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n', gap: (doc) => doc.child(0).nodeSize },
    { where: 'after a final code block', text: 'Intro.\n\n```\none\n```\n', gap: (doc) => doc.content.size },
  ];
  for (const c of cases) {
    it(`two files pasted ${c.where} land in a new paragraph there, in order, as when each was inserted at the selection`, async () => {
      const expected = insertedAtSelection(c.text, c.gap, ['a.png', 'b.png']);
      expect(expected).toContain(`\n\n${image('a.png')}${image('b.png')}\n`);
      e = open(c.text);
      gapAt(e, c.gap(e.view.state.doc));
      expect(paste(e, { files: [png('a.png'), png('b.png')] })).toBe(true);
      await settled(() => expect(e!.doc.text).toContain('b.png'));
      expect(e.doc.text).toBe(expected);
      assertProjectionInSync(e.doc.text, e.doc.projection);
    });
  }
});
