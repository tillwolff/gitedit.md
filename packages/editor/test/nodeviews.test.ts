import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { fromHtml } from 'hast-util-from-html';
import { EditorView as CMView } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { NodeSelection } from 'prosemirror-state';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { createShikiHighlighter } from '@gitedit/render';
import { setImgWidth, type RemoteImageGate } from '../src/index';
import { codeHighlight, findLanguage, languageList, matchLanguages } from '../src/internal/cm';
import { ImageView, setImgAttr } from '../src/internal/nodeviews';
import { caretAt, open, press, type, type Opened } from './helpers';

/** Node views (FR-EDIT-07/08/09/14/19, FR-MD-06, FR-EDIT-18). */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

function blockPos(o: Opened, name: string): number {
  let at = -1;
  o.view.state.doc.descendants((n, pos) => {
    if (at < 0 && n.type.name === name) at = pos;
    return at < 0;
  });
  if (at < 0) throw new Error(`no ${name}`);
  return at;
}

function nestedCm(o: Opened, pos: number): CMView {
  const dom = o.view.nodeDOM(pos) as HTMLElement;
  const cm = CMView.findFromDOM(dom.querySelector('.cm-editor') as HTMLElement);
  if (!cm) throw new Error('no nested editor');
  return cm;
}

function cmTypeAt(cm: CMView, at: number, text: string): void {
  cm.focus();
  Object.defineProperty(cm, 'hasFocus', { configurable: true, get: () => true });
  cm.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent: 'input.type' });
}

describe('code blocks (FR-EDIT-09)', () => {
  const MD = 'Intro\n\n```bash\ngit tag -a v1\n```\n\nEnd\n';

  it('colours code with the --ge-syntax-* tokens once the grammar has loaded (FR-MD-06)', async () => {
    const rule = (tag: Parameters<typeof codeHighlight.style>[0][number]): string => {
      const cls = codeHighlight.style([tag])!;
      return (
        codeHighlight
          .module!.getRules()
          .split('\n')
          .find((r) => r.includes(`.${cls}`)) ?? ''
      );
    };
    expect(rule(tags.keyword)).toContain('var(--ge-syntax-keyword');
    expect(rule(tags.string)).toContain('var(--ge-syntax-string');
    expect(rule(tags.comment)).toContain('var(--ge-syntax-comment');
    e = open('```js\nconst a = "s" // c\n```\n');
    const cm = nestedCm(e, blockPos(e, 'code_block'));
    const keyword = codeHighlight.style([tags.keyword])!;
    await vi.waitFor(() => expect(cm.contentDOM.querySelector(`.${keyword}`)?.textContent).toBe('const'));
  });

  it('edits through the nested CodeMirror are printed into the fence', () => {
    e = open(MD);
    const pos = blockPos(e, 'code_block');
    const cm = nestedCm(e, pos);
    expect(cm.state.doc.toString()).toBe('git tag -a v1');
    cmTypeAt(cm, cm.state.doc.length, '\ngit push origin v1');
    expect(e.doc.text).toBe('Intro\n\n```bash\ngit tag -a v1\ngit push origin v1\n```\n\nEnd\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    // Undo from inside the nested editor goes to the canonical history (FR-EDIT-15) and updates the editor.
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(nestedCm(e, blockPos(e, 'code_block')).state.doc.toString()).toBe('git tag -a v1');
  });

  it('shows a language button and Copy, and sets the language', () => {
    e = open(MD);
    const pos = blockPos(e, 'code_block');
    const dom = e.view.nodeDOM(pos) as HTMLElement;
    const lang = dom.querySelector('.ge-ed-code__lang') as HTMLButtonElement;
    expect(lang.getAttribute('aria-label')).toBe('Code language: bash');
    expect(lang.getAttribute('aria-haspopup')).toBe('listbox');
    expect(dom.textContent).toContain('Copy');
    const id = String(e.view.state.doc.nodeAt(pos)!.attrs['blockId']);
    e.editor.exec({ type: 'setCodeLanguage', blockId: id, language: 'sh' });
    expect(e.doc.text).toBe(MD.replace('```bash', '```sh'));
    expect((e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector('.ge-ed-code__lang')!.getAttribute('aria-label')).toBe('Code language: sh');
    e.editor.exec({ type: 'setCodeLanguage', blockId: id, language: 'mermaid' });
    expect(e.view.state.doc.child(1).type.name).toBe('mermaid');
    expect(e.doc.text).toBe(MD.replace('```bash', '```mermaid'));
  });

  it('the language picker filters languages and is keyboard operable', () => {
    e = open(MD);
    const pos = blockPos(e, 'code_block');
    const button = (e.view.nodeDOM(pos) as HTMLElement).querySelector('.ge-ed-code__lang') as HTMLButtonElement;
    button.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    expect(picker.hidden).toBe(false);
    const input = picker.querySelector('input')!;
    input.value = 'pyth';
    input.dispatchEvent(new Event('input'));
    const options = Array.from(picker.querySelectorAll('[role="option"]')).map((o) => o.textContent);
    expect(options.some((t) => t?.startsWith('Python'))).toBe(true);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toMatch(/^Intro\n\n```python\n/);
  });

  // Regression (FR-EDIT-18, NFR-11): the active option was clamped to the languages, so "Plain text (no language)",
  // the only way to remove the language, could be chosen with the mouse only.
  it('ArrowUp from the first language reaches "Plain text (no language)"; Enter removes the language', () => {
    e = open(MD);
    const button = (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector('.ge-ed-code__lang') as HTMLButtonElement;
    button.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    const input = picker.querySelector('input')!;
    const key = (k: string) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, cancelable: true }));
    input.value = 'py';
    input.dispatchEvent(new Event('input'));
    const none = () => picker.querySelector('[role="option"][id$="-none"]') as HTMLElement;
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-0$/);
    key('ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(none().id);
    expect(none().getAttribute('aria-selected')).toBe('true');
    expect(none().classList.contains('is-active')).toBe(true);
    // ArrowUp stays on it; ArrowDown goes back to the first language.
    key('ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(none().id);
    key('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-0$/);
    expect(none().getAttribute('aria-selected')).toBe('false');
    key('ArrowUp');
    key('Enter');
    expect(e.doc.text).toBe('Intro\n\n```\ngit tag -a v1\n```\n\nEnd\n');
  });

  // Regression: languages without an alias whose name has a space (MS SQL, Web IDL, …) were written as two words, and an
  // info string's language is its first word (`ms`).
  it('every language of the picker is written as one word that reads back as the same language', () => {
    const list = languageList().filter((l) => l.id !== 'mermaid' && l.id !== 'text');
    expect(list.length).toBeGreaterThan(100);
    expect(list.filter((l) => /\s/.test(l.id)).map((l) => l.label)).toEqual([]);
    expect(list.filter((l) => findLanguage(l.id)?.name !== l.label).map((l) => l.id)).toEqual([]);
    expect(list.find((l) => l.label === 'MS SQL')?.id).toBe('ms-sql');
    expect(list.find((l) => l.label === 'Closure Stylesheets (GSS)')?.id).toBe('closure-stylesheets');
  });

  // Regression: the picker wrote a language's first alias (```ecmascript, ```xhtml, ```jruby, ```rss, ```rscript,
  // ```json5), which Read mode's highlighter (Shiki, @gitedit/render) does not know, so the block rendered plain there,
  // or knew as another language (JSON5 for JSON). Then it wrote CQL as ```cql, which Read mode highlights as Cypher, and
  // JSON-LD as ```json-ld, which GitHub does not know (it has ```jsonld).
  it('every language of the picker is written as a name Read mode highlights as that language', () => {
    const shiki = createShikiHighlighter();
    const list = languageList().filter((l) => l.id !== 'mermaid' && l.id !== 'text');
    // Read mode's language for an info string is another one when the editor knows its id by another name (`cql` is
    // Cypher's alias there).
    const other = (id: string | null, label: string) => {
      const name = id === null ? null : (findLanguage(id)?.name ?? null);
      return name !== null && name !== label;
    };
    const wrong = list.filter((l) => {
      const desc = findLanguage(l.id)!;
      // The language Read mode knows by the language's name or one of its aliases, if any.
      const known = [desc.name.toLowerCase(), ...desc.alias].map((n) => shiki.resolveLanguage(n)).find((id) => id !== null && !other(id, l.label)) ?? null;
      return known !== null && shiki.resolveLanguage(l.id) !== known;
    });
    expect(wrong.map((l) => `${l.label}: ${l.id}`)).toEqual([]);
    expect(list.filter((l) => other(shiki.resolveLanguage(l.id), l.label)).map((l) => `${l.label}: ${l.id} (${shiki.resolveLanguage(l.id)})`)).toEqual([]);
    const names = ['JavaScript', 'HTML', 'Ruby', 'XML', 'R', 'JSON', 'Common Lisp', 'CQL', 'JSON-LD'];
    const ids = Object.fromEntries(names.map((n) => [n, list.find((l) => l.label === n)?.id]));
    expect(ids).toEqual({
      JavaScript: 'javascript',
      HTML: 'html',
      Ruby: 'ruby',
      XML: 'xml',
      R: 'r',
      JSON: 'json',
      'Common Lisp': 'lisp',
      CQL: 'cassandra',
      'JSON-LD': 'jsonld',
    });
  });

  // Regression: the filter matched the label or id anywhere, in alphabetical order, and Enter took the first: a short
  // name picked another language (`ts` Closure Stylesheets, `js` JSON5, `sh` C#, `xml` HXML), and aliases and file
  // extensions did not match at all. Then a file extension ranked with the names: `text`, one of LaTeX's, picked LaTeX.
  it.each([
    ['ts', 'TypeScript'],
    ['js', 'JavaScript'],
    ['sh', 'Shell'],
    ['bash', 'Shell'],
    ['xml', 'XML'],
    ['py', 'Python'],
    ['yml', 'YAML'],
    ['rb', 'Ruby'],
    ['c++', 'C++'],
    ['md', 'Markdown'],
    ['type', 'TypeScript'],
    ['text', 'Plain text'],
    ['tex', 'LaTeX'],
  ])('typing %j in the language picker and Enter picks %s', (q, name) => {
    e = open('Intro\n\n```\nx\n```\n');
    const button = (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector('.ge-ed-code__lang') as HTMLButtonElement;
    button.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    const input = picker.querySelector('input')!;
    input.value = q;
    input.dispatchEvent(new Event('input'));
    expect(picker.querySelector('.ge-ed-picker__opt.is-active span')?.textContent).toBe(name);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    const info = /```(\S*)/.exec(e.doc.text)![1]!;
    expect(languageList().find((l) => l.id === info)?.label).toBe(name);
  });

  it('a name ranks before a file extension, then names and extensions starting with the query, then containing it', () => {
    const all = [
      { id: 'a', label: 'Alpha', aliases: ['alpha'], extensions: ['x'] },
      { id: 'b', label: 'Beta', aliases: ['beta', 'x'], extensions: ['bx'] },
      { id: 'c', label: 'Gamma', aliases: ['gamma'], extensions: ['xc'] },
      { id: 'd', label: 'Delta', aliases: ['delta'], extensions: ['dxd'] },
    ];
    expect(matchLanguages(all, 'x').map((l) => l.id)).toEqual(['b', 'a', 'c', 'd']);
  });

  it('choosing "MS SQL" in the picker writes ```ms-sql, and the block reads it back as that language', () => {
    e = open('Intro\n\n```\nselect 1\n```\n\nEnd\n');
    const button = (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector('.ge-ed-code__lang') as HTMLButtonElement;
    button.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    const input = picker.querySelector('input')!;
    input.value = 'ms sql';
    input.dispatchEvent(new Event('input'));
    expect(picker.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe('MS SQLms-sql');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    expect(e.doc.text).toBe('Intro\n\n```ms-sql\nselect 1\n```\n\nEnd\n');
    const lang = (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector('.ge-ed-code__lang')!;
    expect(lang.getAttribute('aria-label')).toBe('Code language: ms-sql');
  });

  // Regression: the picker found the block's language by its id only, so a block written another way than the picker
  // writes it (```bash for `shell`, ```ts, ```yml, ```csharp, ```js) opened with no language current and the first one,
  // Angular Template, active: Enter right away rewrote the block to ```angular-template.
  it.each([
    ['bash', 'Shell'],
    ['ts', 'TypeScript'],
    ['yml', 'YAML'],
    ['csharp', 'C#'],
    ['js', 'JavaScript'],
    ['Python', 'Python'],
    ['py', 'Python'],
    ['text', 'Plain text'],
  ])('a ```%s block opens the picker with %s current and active; Enter keeps the block as written', (lang, label) => {
    const text = `Intro\n\n\`\`\`${lang} title\nx\n\`\`\`\n`;
    e = open(text);
    (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector<HTMLButtonElement>('.ge-ed-code__lang')!.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    const names = (sel: string) => Array.from(picker.querySelectorAll(`.ge-ed-picker__opt${sel} span:first-child`)).map((s) => s.textContent);
    expect({ current: names('.is-current'), active: names('.is-active') }).toEqual({ current: [label], active: [label] });
    picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    expect(picker.hidden).toBe(true);
    expect(e.doc.text).toBe(text);
  });

  it('choosing another language on a ```bash block still writes it', () => {
    e = open('Intro\n\n```bash\nx\n```\n');
    (e.view.nodeDOM(blockPos(e, 'code_block')) as HTMLElement).querySelector<HTMLButtonElement>('.ge-ed-code__lang')!.click();
    const picker = e.parent.querySelector('[role="dialog"][aria-label="Code language"]') as HTMLElement;
    const key = (k: string) => picker.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, cancelable: true }));
    key('ArrowDown');
    key('Enter');
    expect(e.doc.text).toBe(`Intro\n\n\`\`\`${languageList()[languageList().findIndex((l) => l.label === 'Shell') + 1]!.id}\nx\n\`\`\`\n`);
  });

  it('Escape leaves the nested editor by selecting the block; Enter goes back in', () => {
    e = open(MD);
    const pos = blockPos(e, 'code_block');
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const cm = nestedCm(e, pos);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    cm.contentDOM.dispatchEvent(esc);
    expect(e.view.state.selection instanceof NodeSelection).toBe(true);
    expect(e.view.state.selection.from).toBe(pos);
  });
});

describe('Mermaid and math (FR-EDIT-07, FR-EDIT-08)', () => {
  it('renders the Mermaid preview through the host, with errors as "Line N: message"', async () => {
    const calls: string[] = [];
    e = open('```mermaid\nflowchart LR\n  A --> B\n```\n', {
      host: {
        renderMermaidPreview: async (src) => {
          calls.push(src);
          return src.includes('???') ? { error: { message: 'Parse error', line: 2 } } : { svg: '<svg data-ok="1"></svg>', ariaLabel: 'Flowchart' };
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const dom = e.view.nodeDOM(0) as HTMLElement;
    expect(calls).toEqual(['flowchart LR\n  A --> B']);
    expect(dom.querySelector('figure')!.innerHTML).toContain('data-ok');
    expect(dom.querySelector('figure')!.getAttribute('aria-label')).toBe('Flowchart');
    const cm = nestedCm(e, 0);
    cmTypeAt(cm, cm.state.doc.length, '\n  ???');
    await new Promise((r) => setTimeout(r, 400));
    expect(dom.querySelector('.ge-ed-preview-error')!.textContent).toBe('Line 2: Parse error');
    expect(e.doc.text).toBe('```mermaid\nflowchart LR\n  A --> B\n  ???\n```\n');
  });

  it('starter templates replace the diagram source', () => {
    e = open('```mermaid\ngraph TD\n```\n');
    const select = (e.view.nodeDOM(0) as HTMLElement).querySelector('select') as HTMLSelectElement;
    select.value = 'gantt';
    select.dispatchEvent(new Event('change'));
    expect(e.doc.text).toMatch(/^```mermaid\ngantt\n/);
  });

  it('display math shows a KaTeX preview from the host', async () => {
    e = open('$$\nx^2\n$$\n', { host: { renderMathPreview: (tex, display) => `<span class="k" data-d="${display}">${tex}</span>` } });
    const dom = e.view.nodeDOM(0) as HTMLElement;
    expect(dom.querySelector('.ge-ed-math__preview')!.innerHTML).toContain('data-d="true"');
    const cm = nestedCm(e, 0);
    cmTypeAt(cm, cm.state.doc.length, '+1');
    expect(e.doc.text).toBe('$$\nx^2+1\n$$\n');
    await new Promise((r) => setTimeout(r, 200));
    expect(dom.querySelector('.ge-ed-math__preview')!.textContent).toBe('x^2+1');
  });

  it('refreshMath renders the formulas again once the host renderer has loaded', () => {
    // Regression: the first editor of a session was made while KaTeX was still loading; its inline formulas stayed red
    // error source until the page was opened again.
    let ready = false;
    const renderMathPreview = (tex: string, display: boolean) => {
      if (!ready) throw new Error('The math preview is loading.');
      return `<b data-d="${display}">${tex}</b>`;
    };
    e = open('Energy $E=mc^2$ here.\n\n$$\nx^2\n$$\n', { host: { renderMathPreview } });
    const inline = e.parent.querySelector<HTMLElement>('.ge-ed-math-inline')!;
    const preview = e.parent.querySelector<HTMLElement>('.ge-ed-math__preview')!;
    expect([inline.classList.contains('is-error'), inline.textContent]).toEqual([true, '$E=mc^2$']);
    expect(preview.querySelector('b')).toBeNull();
    ready = true;
    e.editor.refreshMath();
    expect([inline.classList.contains('is-error'), inline.innerHTML]).toEqual([false, '<b data-d="false">E=mc^2</b>']);
    expect(preview.innerHTML).toBe('<b data-d="true">x^2</b>');
    expect(e.parent.querySelector('.ge-ed-preview-error')!.textContent).toBe('');
  });

  it('inline math is edited in a popover', () => {
    e = open('Energy $E=mc^2$ here.\n', { host: { renderMathPreview: (tex) => `<b>${tex}</b>` } });
    let pos = -1;
    e.view.state.doc.descendants((n, p) => {
      if (n.type.name === 'math_inline') pos = p;
      return true;
    });
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const pop = e.parent.querySelector('[role="dialog"][aria-label="Edit formula"]') as HTMLElement;
    expect(pop.hidden).toBe(false);
    const area = pop.querySelector('textarea')!;
    expect(area.value).toBe('E=mc^2');
    area.value = 'E=mc^3';
    area.dispatchEvent(new Event('input'));
    expect(pop.querySelector('.ge-ed-mathpop__preview')!.textContent).toBe('E=mc^3');
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toBe('Energy $E=mc^3$ here.\n');
  });

  it('refreshMath renders the open formula popover again (a formula the host finishes later, F26)', () => {
    // The app renders a formula KaTeX rejects with MathJax in the background and then calls refreshMath.
    const done = new Set<string>();
    const renderMathPreview = (tex: string) => {
      if (!done.has(tex)) throw new Error(`Undefined control sequence: ${tex}`);
      return `<b>${tex}</b>`;
    };
    e = open('Boxed $\\bbox{x}$ here.\n', { host: { renderMathPreview } });
    let pos = -1;
    e.view.state.doc.descendants((n, p) => {
      if (n.type.name === 'math_inline') pos = p;
      return true;
    });
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const pop = e.parent.querySelector('[role="dialog"][aria-label="Edit formula"]') as HTMLElement;
    const preview = pop.querySelector('.ge-ed-mathpop__preview')!;
    const error = pop.querySelector('.ge-ed-preview-error')!;
    const inline = e.parent.querySelector<HTMLElement>('.ge-ed-math-inline')!;
    expect([error.textContent, inline.classList.contains('is-error')]).toEqual(['Undefined control sequence: \\bbox{x}', true]);
    done.add('\\bbox{x}');
    e.editor.refreshMath();
    expect([preview.innerHTML, error.textContent, inline.innerHTML]).toEqual(['<b>\\bbox{x}</b>', '', '<b>\\bbox{x}</b>']);
    // Closed, the popover's preview leaves the registry: a later refresh does not touch it.
    pop.querySelector<HTMLButtonElement>('button')!.click();
    expect(pop.hidden).toBe(true);
    preview.innerHTML = '';
    e.editor.refreshMath();
    expect(preview.innerHTML).toBe('');
  });
});

describe('raw blocks (FR-EDIT-14)', () => {
  const MD = 'Before\n\n!!! tip "Faster rollbacks"\n    Keep the previous image tag.\n\nAfter\n';

  it('render verbatim with the design label and round-trip byte-identically', () => {
    e = open(MD);
    const pos = blockPos(e, 'raw_block');
    const dom = e.view.nodeDOM(pos) as HTMLElement;
    expect(dom.textContent).toContain('Raw Markdown · not standard GFM, so it is kept exactly as written');
    expect(dom.querySelector('pre')!.textContent).toBe('!!! tip "Faster rollbacks"\n    Keep the previous image tag.');
    expect(dom.querySelector('button')!.textContent).toBe('Edit source');
    expect(e.doc.text).toBe(MD);
  });

  it('"Edit source" opens a CodeMirror box; leaving writes the source verbatim', () => {
    e = open(MD);
    const pos = blockPos(e, 'raw_block');
    const dom = e.view.nodeDOM(pos) as HTMLElement;
    (dom.querySelector('button') as HTMLButtonElement).click();
    const cm = CMView.findFromDOM(dom.querySelector('.cm-editor') as HTMLElement)!;
    expect(cm.state.doc.toString()).toBe('!!! tip "Faster rollbacks"\n    Keep the previous image tag.');
    cm.dispatch({ changes: { from: cm.state.doc.length, insert: '\n    And the digest.' } });
    // Nothing is written while editing.
    expect(e.doc.text).toBe(MD);
    cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(e.doc.text).toBe('Before\n\n!!! tip "Faster rollbacks"\n    Keep the previous image tag.\n    And the digest.\n\nAfter\n');
    expect(e.view.state.selection instanceof NodeSelection).toBe(true);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
  });

  it('Enter on a selected raw block opens its editor (keyboard only)', () => {
    e = open(MD);
    const pos = blockPos(e, 'raw_block');
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    expect((e.view.nodeDOM(pos) as HTMLElement).querySelector('.cm-editor')).not.toBeNull();
  });

  it('HTML blocks are raw blocks too', () => {
    e = open('<div align="center">\n  <b>Hi</b>\n</div>\n');
    const dom = e.view.nodeDOM(0) as HTMLElement;
    expect(dom.textContent).toContain('HTML');
    expect(dom.querySelector('pre')!.textContent).toBe('<div align="center">\n  <b>Hi</b>\n</div>');
  });
});

describe('images (FR-EDIT-19)', () => {
  it('shows page-relative images through the host URL and writes <img width> only after a resize', () => {
    e = open('Look: ![Pipeline](../assets/pipeline.png) here.\n');
    let pos = -1;
    e.view.state.doc.descendants((n, p) => {
      if (n.type.name === 'image') pos = p;
      return true;
    });
    const img = (e.view.nodeDOM(pos) as HTMLElement).querySelector('img')!;
    expect(img.getAttribute('src')).toBe('asset://docs/assets/pipeline.png');
    expect(img.alt).toBe('Pipeline');
    expect(e.doc.text).toBe('Look: ![Pipeline](../assets/pipeline.png) here.\n');
    const nv = (e.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys.nodeViewAt(pos);
    expect(nv instanceof ImageView).toBe(true);
    (nv as ImageView).resizeTo(320.4);
    expect(e.doc.text).toBe('Look: <img src="../assets/pipeline.png" alt="Pipeline" width="320"> here.\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('a draw.io diagram opens the diagram editor on click or "Edit diagram"; plain images do not (FR-DIO-05)', () => {
    e = open('![Overview](../architecture/overview.drawio.svg) and ![Shot](shot.png)\n');
    const requests: string[] = [];
    e.editor.events.subscribe((ev) => {
      if (ev.type === 'diagram-edit-request') requests.push(ev.assetPath);
    });
    const [diagram, plain] = Array.from(e.parent.querySelectorAll<HTMLElement>('.ge-ed-img'));
    expect(diagram!.classList.contains('ge-ed-img--diagram')).toBe(true);
    expect(plain!.classList.contains('ge-ed-img--diagram')).toBe(false);
    const edit = diagram!.querySelector<HTMLButtonElement>('.ge-ed-img__edit')!;
    expect(edit.hidden).toBe(false);
    expect(edit.getAttribute('aria-label')).toBe('Edit diagram');
    expect(plain!.querySelector<HTMLButtonElement>('.ge-ed-img__edit')!.hidden).toBe(true);
    diagram!.querySelector('img')!.click();
    edit.click();
    plain!.querySelector('img')!.click();
    expect(requests).toEqual(['docs/architecture/overview.drawio.svg', 'docs/architecture/overview.drawio.svg']);
    // Clicking does not change the page.
    expect(e.doc.text).toBe('![Overview](../architecture/overview.drawio.svg) and ![Shot](shot.png)\n');
  });

  it('tells the app when the pointer reaches a diagram or its "Edit diagram" gets the focus, so the editor can start (T26)', () => {
    e = open('![Overview](../architecture/overview.drawio.svg) and ![Shot](shot.png)\n');
    const intents: string[] = [];
    e.editor.events.subscribe((ev) => {
      if (ev.type === 'diagram-edit-intent') intents.push(ev.assetPath);
    });
    const [diagram, plain] = Array.from(e.parent.querySelectorAll<HTMLElement>('.ge-ed-img'));
    const enter = (el: HTMLElement, pointerType: string) => {
      const ev = new MouseEvent('pointerenter', { bubbles: false });
      Object.defineProperty(ev, 'pointerType', { value: pointerType });
      el.dispatchEvent(ev);
    };
    enter(plain!, 'mouse');
    enter(diagram!, 'touch');
    expect(intents).toEqual([]);
    enter(diagram!, 'mouse');
    diagram!.querySelector<HTMLButtonElement>('.ge-ed-img__edit')!.dispatchEvent(new FocusEvent('focus'));
    expect(intents).toEqual(['docs/architecture/overview.drawio.svg', 'docs/architecture/overview.drawio.svg']);
  });

  it('refreshImages re-resolves the URLs of the given assets (a saved diagram, FR-DIO-05)', () => {
    let version = 'a';
    e = open('![Overview](overview.drawio.svg) ![Shot](shot.png)\n', { host: { assetUrl: (p) => `asset://${p}?v=${version}` } });
    const [diagram, plain] = Array.from(e.parent.querySelectorAll('.ge-ed-img img'));
    expect(diagram!.getAttribute('src')).toBe('asset://docs/guides/overview.drawio.svg?v=a');
    version = 'b';
    e.editor.refreshImages(['docs/guides/overview.drawio.svg']);
    expect(diagram!.getAttribute('src')).toBe('asset://docs/guides/overview.drawio.svg?v=b');
    expect(plain!.getAttribute('src')).toBe('asset://docs/guides/shot.png?v=a');
    e.editor.refreshImages();
    expect(plain!.getAttribute('src')).toBe('asset://docs/guides/shot.png?v=b');
  });

  it('an existing <img> tag gets only its width attribute spliced', () => {
    expect(setImgWidth('<img src="a.png" width="100" alt="x">', 240)).toBe('<img src="a.png" width="240" alt="x">');
    expect(setImgWidth('<img src="a.png">', 50)).toBe('<img width="50" src="a.png">');
    e = open('A <img src="a.png" alt="x" width="100"> b\n');
    let pos = -1;
    e.view.state.doc.descendants((n, p) => {
      if (n.type.name === 'raw_inline') pos = p;
      return true;
    });
    const nv = (e.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys.nodeViewAt(pos);
    expect(nv instanceof ImageView).toBe(true);
    (nv as ImageView).resizeTo(200);
    expect(e.doc.text).toBe('A <img src="a.png" alt="x" width="200"> b\n');
  });

  it('an image alone in its paragraph stays an image after a resize, and can be resized and described again', () => {
    // Regression: the resized image prints as an `<img>` tag alone on its line, which is an HTML block: the editor
    // showed it as raw "HTML · kept exactly as written" source instead of the image.
    e = open('Intro.\n\n![Heading levels](writing.assets/heading-levels.png)\n\nOutro.\n');
    const wys = (e.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys;
    (wys.nodeViewAt(blockPos(e, 'image')) as ImageView).resizeTo(157);
    expect(e.doc.text).toBe('Intro.\n\n<img src="writing.assets/heading-levels.png" alt="Heading levels" width="157">\n\nOutro.\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    expect(e.parent.querySelector('.ge-ed-raw')).toBeNull();
    const pos = blockPos(e, 'raw_block');
    const nv = wys.nodeViewAt(pos);
    expect(nv instanceof ImageView).toBe(true);
    const img = e.parent.querySelector<HTMLImageElement>('.ge-ed-img--block img')!;
    expect(img.getAttribute('src')).toBe('asset://docs/guides/writing.assets/heading-levels.png');
    expect([img.alt, img.style.width]).toEqual(['Heading levels', '157px']);
    // Resized again: only the width changes.
    (nv as ImageView).resizeTo(200);
    expect(e.doc.text).toBe('Intro.\n\n<img src="writing.assets/heading-levels.png" alt="Heading levels" width="200">\n\nOutro.\n');
    expect(wys.nodeViewAt(pos)).toBe(nv);
    // The alt text popover (Enter on the selected image) writes the tag's alt attribute.
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const pop = e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])') as HTMLElement;
    const input = pop.querySelector('input')!;
    expect(input.value).toBe('Heading levels');
    input.value = 'Levels "1" & 2';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toBe('Intro.\n\n<img src="writing.assets/heading-levels.png" alt="Levels &quot;1&quot; &amp; 2" width="200">\n\nOutro.\n');
    expect(img.alt).toBe('Levels "1" & 2');
    // "Original size" removes the width.
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const reset = Array.from(e.parent.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="Image"]:not([hidden]) button')).find(
      (b) => b.textContent === 'Original size',
    )!;
    reset.click();
    expect(e.doc.text).toBe('Intro.\n\n<img src="writing.assets/heading-levels.png" alt="Levels &quot;1&quot; &amp; 2">\n\nOutro.\n');
  });

  it('setImgAttr sets, adds and removes one attribute of an <img> tag', () => {
    expect(setImgAttr('<img src="a.png" alt=\'old\'>', 'alt', 'A & "B"')).toBe('<img src="a.png" alt="A &amp; &quot;B&quot;">');
    expect(setImgAttr('<img src="a.png">', 'alt', 'x')).toBe('<img alt="x" src="a.png">');
    expect(setImgAttr('<img src="a.png" width=120 alt="x">', 'width', null)).toBe('<img src="a.png" alt="x">');
    expect(setImgAttr('<img src="a.png" data-width="1" width="120"/>', 'width', null)).toBe('<img src="a.png" data-width="1"/>');
    expect(setImgAttr('<img src="a.png">', 'height', null)).toBe('<img src="a.png">');
  });

  it('setImgAttr finds attributes only where they start, never inside another attribute value', () => {
    // Regression: "Original size" cut the word "width" out of the alt text and kept the width; setting the alt text
    // wrote into a title that contained `alt=`, and a resize into an alt that contained `width=`.
    expect(setImgAttr(setImgAttr('<img src="b.png" alt="Full width banner" width="300" height="100">', 'width', null), 'height', null)).toBe(
      '<img src="b.png" alt="Full width banner">',
    );
    expect(setImgAttr('<img src="a.png" title="see alt=x" alt="real">', 'alt', 'new')).toBe('<img src="a.png" title="see alt=x" alt="new">');
    expect(setImgWidth('<img src="a.png" alt="the width=5 one">', 240)).toBe('<img width="240" src="a.png" alt="the width=5 one">');
    expect(setImgAttr('<img alt=\'a "width" b\' WIDTH=12 src=x/y.png>', 'width', null)).toBe('<img alt=\'a "width" b\' src=x/y.png>');
    expect(setImgAttr('<img width="1" src="a.png" width="2">', 'width', null)).toBe('<img src="a.png">');
    // The slash of `/>` must not run into an unquoted value before the removed attribute.
    expect(setImgAttr('<img src=v alt=""/>', 'alt', null)).toBe('<img src=v />');
    expect(setImgAttr('<img src="v" alt=""/>', 'alt', null)).toBe('<img src="v"/>');
  });

  it('setImgAttr writes dollar signs in a new alt text as typed, and keeps the tag name as written', () => {
    // Regression: a resized image without alt text has no alt attribute; adding one read `$$`, `$&`, `$'` and `` $` ``
    // in the alt text as replacement patterns (`Plans: $, $ and $$`, `R<imgamp;D costs`, a broken tag).
    for (const alt of ['Plans: $, $$ and $$$', 'R$&D costs', "the $' sign", 'a $` b', '$1 $<x>']) {
      expect(setImgAttr('<img src="a.png" width="157">', 'alt', alt)).toBe(`<img alt="${alt.replace(/&/g, '&amp;')}" src="a.png" width="157">`);
    }
    expect(setImgAttr('<IMG SRC="a.png">', 'alt', 'x')).toBe('<IMG alt="x" SRC="a.png">');
  });

  it('setImgAttr: an HTML parser reads the new value back and every other attribute as before (property)', () => {
    const read = (tag: string): Record<string, unknown> | null => {
      const el = fromHtml(tag, { fragment: true }).children.find((c) => c.type === 'element');
      return el?.type === 'element' ? { ...el.properties } : null;
    };
    // `$` sequences: what `String.prototype.replace` would read as replacement patterns.
    const dollars = ['$', '$$', '$&', "$'", '$`'];
    const word = fc.constantFrom('width', 'height', 'alt', 'title', 'src', '=', '"', "'", '/', '&', 'a', ' ', 'width=1', 'alt="x"', ...dollars);
    const text = fc.array(word, { maxLength: 6 }).map((w) => w.join(''));
    const attr = fc
      .tuple(fc.constantFrom('src', 'alt', 'ALT', 'title', 'width', 'Width', 'height', 'data-width', 'class'), text, fc.constantFrom('"', "'", '', null))
      .map(([name, value, quote]) => {
        if (quote === null) return name;
        if (quote === '') return `${name}=${value.replace(/[\s"'=<>`]/g, '') || 'v'}`;
        return `${name}=${quote}${value.split(quote).join('')}${quote}`;
      });
    const tag = fc
      .tuple(fc.array(fc.tuple(fc.constantFrom(' ', '\n', '  ', '/', ' / '), attr), { maxLength: 6 }), fc.constantFrom('>', '/>', ' />'))
      .map(([attrs, end]) => `<img${attrs.map(([sep, a]) => sep + a).join('')}${end}`);
    const change = fc.oneof(
      fc.tuple(fc.constant('alt' as const), fc.option(text, { nil: null })),
      fc.tuple(fc.constantFrom('width' as const, 'height' as const), fc.option(fc.integer({ min: 1, max: 4000 }).map(String), { nil: null })),
    );
    fc.assert(
      fc.property(tag, change, (source, [name, value]) => {
        const before = read(source);
        // A quote that a slash-joined unquoted value opened and never closed: no tag at all for an HTML parser.
        fc.pre(before !== null);
        const after = read(setImgAttr(source, name, value));
        if (!after) throw new Error('the tag no longer parses');
        const expected = value === null ? undefined : name === 'alt' ? value : Number(value);
        expect(after[name]).toEqual(expected);
        delete before[name];
        delete after[name];
        expect(after).toEqual(before);
      }),
      { numRuns: 500 },
    );
  });

  it('"Original size" on an <img> tag keeps the alt text and removes the size', () => {
    e = open('Intro.\n\n<img src="banner.png" alt="Full width banner" width="300" height="100">\n\nOutro.\n');
    const pos = blockPos(e, 'raw_block');
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, pos)));
    expect(press(e.view, 'Enter')).toBe(true);
    const reset = Array.from(e.parent.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="Image"]:not([hidden]) button')).find(
      (b) => b.textContent === 'Original size',
    )!;
    reset.click();
    expect(e.doc.text).toBe('Intro.\n\n<img src="banner.png" alt="Full width banner">\n\nOutro.\n');
  });

  /** Is the raw HTML node at `pos` shown as an image (not as "HTML · kept exactly as written" source)? */
  const shownAsImage = (o: Opened, pos: number): boolean =>
    (o.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys.nodeViewAt(pos) instanceof ImageView;

  it('an <img> tag whose alt text contains ">" stays an image after the alt text popover', () => {
    // Regression: the tag was recognised with `[^>]*`, so a `>` inside the quoted alt text turned the image into raw
    // HTML source.
    e = open('Intro.\n\n<img src="banner.png" alt="Banner" width="300">\n\nOutro.\n');
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, blockPos(e, 'raw_block'))));
    expect(press(e.view, 'Enter')).toBe(true);
    const input = e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden]) input') as HTMLInputElement;
    input.value = 'Sales > costs';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toBe('Intro.\n\n<img src="banner.png" alt="Sales > costs" width="300">\n\nOutro.\n');
    expect(e.parent.querySelector('.ge-ed-raw')).toBeNull();
    expect(shownAsImage(e, blockPos(e, 'raw_block'))).toBe(true);
    expect(e.parent.querySelector<HTMLImageElement>('.ge-ed-img--block img')!.alt).toBe('Sales > costs');
  });

  it('resizing an image whose alt text contains ">" keeps it an image', () => {
    e = open('Intro.\n\n![Sales > costs](plans.png)\n\nOutro.\n');
    const wys = (e.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys;
    (wys.nodeViewAt(blockPos(e, 'image')) as ImageView).resizeTo(157);
    expect(e.doc.text).toBe('Intro.\n\n<img src="plans.png" alt="Sales > costs" width="157">\n\nOutro.\n');
    expect(e.parent.querySelector('.ge-ed-raw')).toBeNull();
    expect(shownAsImage(e, blockPos(e, 'raw_block'))).toBe(true);
    expect(e.parent.querySelector<HTMLImageElement>('.ge-ed-img--block img')!.alt).toBe('Sales > costs');
  });

  it('a raw HTML node is shown as an image only when it is one complete <img> tag', () => {
    e = open(
      [
        'A <img src="a.png" alt="a > b" title=\'<c>\' width="10"> b <IMG SRC="a.png"/> c',
        '<img src="a.png">\n<img src="b.png">',
        '<img-x src="c.png">',
        '<img src="d.png" alt=">">\ntext after the tag',
        '<img\tsrc="e.png" alt=\'>\'>',
      ].join('\n\n') + '\n',
    );
    const shown: [string, boolean][] = [];
    e.view.state.doc.descendants((n, pos) => {
      if (n.type.name === 'raw_inline' || n.type.name === 'raw_block') shown.push([String(n.attrs['source']), shownAsImage(e!, pos)]);
      return true;
    });
    expect(shown).toEqual([
      ['<img src="a.png" alt="a > b" title=\'<c>\' width="10">', true],
      ['<IMG SRC="a.png"/>', true],
      ['<img src="a.png">\n<img src="b.png">', false],
      ['<img-x src="c.png">', false],
      ['<img src="d.png" alt=">">\ntext after the tag', false],
      ['<img\tsrc="e.png" alt=\'>\'>', true],
    ]);
  });

  it('alt text is edited in a popover (Enter on the selected image)', () => {
    e = open('![old](a.png)\n');
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, 1)));
    expect(press(e.view, 'Enter')).toBe(true);
    const pop = e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])') as HTMLElement;
    const input = pop.querySelector('input')!;
    input.value = 'Deploy pipeline';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(e.doc.text).toBe('![Deploy pipeline](a.png)\n');
  });
});

describe('images from other websites (Q-28, NFR-08)', () => {
  /** The app's gate: a mode and the URLs loaded on the page (`*`: all), recording `load` calls. */
  function gateHost(mode: RemoteImageGate['mode'], loaded: string[] = []) {
    const calls: (string | null)[] = [];
    const state = { mode, loaded };
    const remoteImages = (): RemoteImageGate => ({
      mode: state.mode,
      isLoaded: (url) => state.loaded.includes('*') || state.loaded.includes(url),
      load: (url) => void calls.push(url),
    });
    return { calls, state, host: { remoteImages } };
  }
  const TEXT =
    'A ![Logo](https://cdn.example/logo.png) b ![](http://img.example:8080/b.svg) c ![Local](pic.png)\n\n[![Logo](https://cdn.example/logo.png)](https://ci.example)\n';
  const nodes = (o: Opened) => Array.from(o.parent.querySelectorAll<HTMLElement>('.ge-ed-img'));
  const imgOf = (n: HTMLElement) => n.querySelector('img')!;
  const loadButton = (n: HTMLElement) => n.querySelector<HTMLButtonElement>('.ge-ed-img__remote-load')!;
  const allButton = (n: HTMLElement) => n.querySelector<HTMLButtonElement>('.ge-ed-img__remote-all')!;
  const flush = () => Promise.resolve();

  it('loads remote images when the host does not ask to wait (default "Load")', () => {
    e = open(TEXT);
    expect(nodes(e).map((n) => imgOf(n).getAttribute('src'))).toEqual([
      'https://cdn.example/logo.png',
      'http://img.example:8080/b.svg',
      'asset://docs/guides/pic.png',
      'https://cdn.example/logo.png',
    ]);
    expect(nodes(e).every((n) => n.querySelector<HTMLElement>('.ge-ed-img__remote')!.hidden)).toBe(true);
    e.destroy();
    e = open(TEXT, { host: gateHost('load').host });
    expect(nodes(e).filter((n) => imgOf(n).getAttribute('src')?.startsWith('http'))).toHaveLength(3);
  });

  it('never loads an image on the app’s own origin (F58 review: a document must not reach the app’s files)', () => {
    e = open(`A ![Own](${location.origin}/assets/big.wasm?1) b ![Upper](${location.origin.toUpperCase()}/x.png)\n`);
    expect(nodes(e).map((n) => imgOf(n).getAttribute('src'))).toEqual([null, null]);
  });

  it('with "Click to load" shows a placeholder, makes no request, and a press loads every image with that URL', async () => {
    const g = gateHost('click-to-load');
    e = open(TEXT, { host: g.host });
    const [logo, badge, local, linked] = nodes(e) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    for (const n of [logo, badge, linked]) {
      expect(imgOf(n).hasAttribute('src')).toBe(false);
      expect(imgOf(n).hidden).toBe(true);
      expect(n.classList.contains('ge-ed-img--waiting')).toBe(true);
      expect(n.querySelector<HTMLElement>('.ge-ed-img__remote')!.hidden).toBe(false);
    }
    expect(imgOf(local).getAttribute('src')).toBe('asset://docs/guides/pic.png');
    expect(local.querySelector<HTMLElement>('.ge-ed-img__remote')!.hidden).toBe(true);
    expect(loadButton(logo).type).toBe('button');
    expect(loadButton(logo).getAttribute('aria-label')).toBe('Logo. Image from cdn.example. Press to load');
    expect(loadButton(logo).title).toBe('Press to load this image from cdn.example');
    expect(loadButton(logo).textContent).toBe('LogoImage from cdn.example. Press to load');
    expect(loadButton(badge).getAttribute('aria-label')).toBe('Image from img.example:8080. Press to load');
    expect(badge.querySelector<HTMLElement>('.ge-ed-img__remote-alt')!.hidden).toBe(true);
    // "Load all images on this page" once, on the first waiting image (placed after the views settle).
    await flush();
    expect([logo, badge, linked].map((n) => allButton(n).hidden)).toEqual([false, true, true]);
    expect(allButton(logo).textContent).toBe('Load all images on this page');
    // ProseMirror leaves the placeholder's events alone; a pointer press keeps the editor's selection.
    let imagePos = -1;
    e.view.state.doc.descendants((n, p) => {
      if (imagePos < 0 && n.type.name === 'image') imagePos = p;
      return imagePos < 0;
    });
    const nv = (e.ctl as unknown as { findTarget: { wys: { nodeViewAt(p: number): unknown } } }).findTarget.wys.nodeViewAt(imagePos) as ImageView;
    expect(nv).toBeInstanceOf(ImageView);
    expect(nv.waiting).toBe(true);
    expect(nv.stopEvent({ target: loadButton(logo) } as unknown as Event)).toBe(true);
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    loadButton(linked).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);

    loadButton(linked).click();
    expect(g.calls).toEqual(['https://cdn.example/logo.png']);
    expect([logo, linked].map((n) => imgOf(n).getAttribute('src'))).toEqual(['https://cdn.example/logo.png', 'https://cdn.example/logo.png']);
    expect(logo.classList.contains('ge-ed-img--waiting')).toBe(false);
    expect(imgOf(badge).hasAttribute('src')).toBe(false);
    await flush();
    // One image waits now: no "Load all".
    expect(allButton(badge).hidden).toBe(true);
    // Loading changes nothing in the page.
    expect(e.doc.text).toBe(TEXT);
  });

  it('"Load all images on this page" loads every waiting image and tells the host', async () => {
    const g = gateHost('click-to-load');
    e = open(TEXT, { host: g.host });
    await flush();
    allButton(nodes(e)[0]!).click();
    expect(g.calls).toEqual([null]);
    expect(nodes(e).filter((n) => imgOf(n).getAttribute('src')?.startsWith('http'))).toHaveLength(3);
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(0);
  });

  it('Enter on the selected waiting image loads it (also read-only); Enter again edits the alt text', () => {
    const g = gateHost('click-to-load');
    e = open('![Logo](https://cdn.example/logo.png)\n', { host: g.host, options: { readOnly: true } });
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, 1)));
    expect(press(e.view, 'Enter')).toBe(true);
    expect(g.calls).toEqual(['https://cdn.example/logo.png']);
    expect(imgOf(nodes(e)[0]!).getAttribute('src')).toBe('https://cdn.example/logo.png');
    expect(e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])')).toBeNull();
    e.destroy();
    e = open('![Logo](https://cdn.example/logo.png)\n', { host: gateHost('click-to-load').host });
    e.view.dispatch(e.view.state.tr.setSelection(NodeSelection.create(e.view.state.doc, 1)));
    expect(press(e.view, 'Enter')).toBe(true);
    expect(e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])')).toBeNull();
    expect(press(e.view, 'Enter')).toBe(true);
    expect(e.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])')).not.toBeNull();
  });

  it('a keyboard press on the placeholder selects the image and keeps the focus in the editor', () => {
    e = open('Text ![Logo](https://cdn.example/logo.png)\n', { host: gateHost('click-to-load').host });
    const button = loadButton(nodes(e)[0]!);
    button.focus();
    expect(document.activeElement).toBe(button);
    button.click();
    const sel = e.view.state.selection;
    expect(sel instanceof NodeSelection && sel.node.type.name === 'image').toBe(true);
    expect(e.view.dom.contains(document.activeElement) || document.activeElement === e.view.dom).toBe(true);
  });

  it('refreshImages applies a changed setting and images loaded elsewhere (Read mode) at once', () => {
    const g = gateHost('click-to-load');
    e = open(TEXT, { host: g.host });
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(3);
    // Loaded in Read mode: the gate remembers the URL.
    g.state.loaded = ['http://img.example:8080/b.svg'];
    e.editor.refreshImages();
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(2);
    // The setting switches to "Load", and back.
    g.state.mode = 'load';
    e.editor.refreshImages();
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(0);
    expect(nodes(e).map((n) => imgOf(n).getAttribute('src'))).toEqual([
      'https://cdn.example/logo.png',
      'http://img.example:8080/b.svg',
      'asset://docs/guides/pic.png',
      'https://cdn.example/logo.png',
    ]);
    g.state.mode = 'click-to-load';
    e.editor.refreshImages();
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(2);
    expect(imgOf(nodes(e)[0]!).hasAttribute('src')).toBe(false);
    // Only the paths given: remote images are not asked again.
    g.state.mode = 'load';
    e.editor.refreshImages(['docs/guides/pic.png' as never]);
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(2);
  });

  it('decides "from another website" the way the browser resolves the URL (https:host, https:/host, backslashes)', () => {
    // Regression: only `http(s)://` counted as remote, but the browser loads `https:host/x`, `https:/host/x` and
    // `https:\host\x` from https://host/x too, so these images skipped the placeholder in Edit (Read held them back).
    const g = gateHost('click-to-load');
    e = open(
      [
        'A ![a](https:cdn.example/a.png) B ![b](https:/cdn.example/b.png) C ![c](//cdn.example/c.png)',
        'D <img src="HTTPS:\\cdn.example\\d.png" alt="d"> E <img src="https:\\\\cdn.example\\e.png" alt="e">',
        'F <img src="https:tracker.example/p.png" alt="p"> G ![g](HTTPS:\\cdn.example\\g.png)',
        '',
      ].join('\n'),
      { host: g.host },
    );
    const all = nodes(e);
    expect(all.map((n) => imgOf(n).alt)).toEqual(['a', 'b', 'c', 'd', 'e', 'p', 'g']);
    // None of them has a URL, whatever the spelling.
    expect(all.filter((n) => imgOf(n).hasAttribute('src'))).toEqual([]);
    // All but the last wait behind a placeholder naming the host the browser would contact.
    const waiting = all.slice(0, 6);
    expect(waiting.filter((n) => !n.classList.contains('ge-ed-img--waiting')).map((n) => imgOf(n).alt)).toEqual([]);
    expect(waiting.map((n) => loadButton(n).getAttribute('aria-label'))).toEqual([
      'a. Image from cdn.example. Press to load',
      'b. Image from cdn.example. Press to load',
      'c. Image from cdn.example. Press to load',
      'd. Image from cdn.example. Press to load',
      'e. Image from cdn.example. Press to load',
      'p. Image from tracker.example. Press to load',
    ]);
    // A Markdown URL with backslashes is no valid URL once encoded like Read mode encodes it: never loaded.
    expect(all[6]!.classList.contains('ge-ed-img--waiting')).toBe(false);
    // Pressing loads the URL the browser resolves (also the gate's key, the same as Read mode's).
    loadButton(all[0]!).click();
    loadButton(all[3]!).click();
    expect(g.calls).toEqual(['https://cdn.example/a.png', 'https://cdn.example/d.png']);
    expect(imgOf(all[0]!).getAttribute('src')).toBe('https://cdn.example/a.png');
    expect(imgOf(all[3]!).getAttribute('src')).toBe('https://cdn.example/d.png');
    expect(imgOf(all[1]!).hasAttribute('src')).toBe(false);
  });

  it('asks the gate with the URL as Read mode does (encoded non-ASCII and spaces, decoded HTML entities)', () => {
    // Regression: Edit used the raw Markdown URL as the key and Read the encoded one, so an image loaded in one
    // view still waited in the other.
    const md = '![x](https://example.de/bilder/übersicht.png) ![y](<https://example.com/a b.png>) <img src="https://example.com/q.png?a=1&amp;b=2" alt="q">\n';
    const keys = ['https://example.de/bilder/%C3%BCbersicht.png', 'https://example.com/a%20b.png', 'https://example.com/q.png?a=1&b=2'];
    const g = gateHost('click-to-load');
    e = open(md, { host: g.host });
    for (const n of nodes(e)) loadButton(n).click();
    expect(g.calls).toEqual(keys);
    expect(nodes(e).map((n) => imgOf(n).getAttribute('src'))).toEqual(keys);
    e.destroy();
    // Loaded elsewhere (Read mode tells the gate the same keys): nothing waits.
    e = open(md, { host: gateHost('click-to-load', keys).host });
    expect(e.parent.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(0);
    expect(nodes(e).map((n) => imgOf(n).getAttribute('src'))).toEqual(keys);
  });

  it('an <img> tag from another website waits too; a typed image waits from the start', () => {
    const g = gateHost('click-to-load');
    e = open('A <img src="https://cdn.example/raw.png" alt="Raw" width="80"> b\n', { host: g.host });
    const raw = nodes(e)[0]!;
    expect(imgOf(raw).hasAttribute('src')).toBe(false);
    expect(loadButton(raw).getAttribute('aria-label')).toBe('Raw. Image from cdn.example. Press to load');
    e.editor.exec({ type: 'insertMarkdown', markdown: '![New](https://other.example/new.png)' });
    const added = nodes(e).find((n) => imgOf(n).alt === 'New')!;
    expect(imgOf(added).hasAttribute('src')).toBe(false);
    expect(added.classList.contains('ge-ed-img--waiting')).toBe(true);
  });
});

describe('"Download into repo" (F15, FR-ASSET-01)', () => {
  const popover = (o: Opened) => o.parent.querySelector('[role="dialog"][aria-label="Image"]:not([hidden])') as HTMLElement | null;
  const downloadButton = (o: Opened) => popover(o)?.querySelector<HTMLButtonElement>('.ge-ed-altpop__download') ?? null;
  /** Opens the image popover of the image at `pos` (Enter on the selected image). */
  function openPopover(o: Opened, pos: number): HTMLElement {
    o.view.dispatch(o.view.state.tr.setSelection(NodeSelection.create(o.view.state.doc, pos)));
    expect(press(o.view, 'Enter')).toBe(true);
    return popover(o)!;
  }
  function imagePos(o: Opened, src: string): number {
    let at = -1;
    o.view.state.doc.descendants((n, p) => {
      if (at < 0 && n.type.name === 'image' && n.attrs['src'] === src) at = p;
      return at < 0;
    });
    return at;
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('offers the download for an image from another website only, and only when the host can download', () => {
    const downloadImage = vi.fn(async () => ({ src: 'deploy.assets/logo.png' }));
    e = open('![Logo](https://cdn.example/logo.png) ![Local](pic.png)\n', { host: { downloadImage } });
    const pop = openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    expect(pop.querySelector('.ge-ed-altpop__remote')?.textContent).toBe('Image from cdn.exampleDownload into repo');
    expect(downloadButton(e)!.title).toBe('Press to save a copy of this image from cdn.example in the repository and use it');
    pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(popover(e)).toBeNull();
    // A local image has nothing to download.
    openPopover(e, imagePos(e, 'pic.png'));
    expect(downloadButton(e)).toBeNull();
    e.destroy();
    e = open('![Logo](https://cdn.example/logo.png)\n');
    openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    expect(popover(e)).not.toBeNull();
    expect(downloadButton(e)).toBeNull();
    expect(downloadImage).not.toHaveBeenCalled();
  });

  it('points every image that loads the address at the copy, as one undo step, keeping the alt text typed', async () => {
    const downloadImage = vi.fn(async (_url: string, _o: { alt: string; signal?: AbortSignal }) => ({ src: 'deploy.assets/logo.png' }));
    const TEXT =
      'A ![Logo](https://cdn.example/logo.png "Our logo") b ![Other](https://cdn.example/other.png)\n\n' +
      '<img src="https:&#x2F;&#x2F;cdn.example/logo.png" alt="Tag" width="80">\n\n' +
      'C ![Ref][logo]\n\n[logo]: https://cdn.example/logo.png\n';
    e = open(TEXT, { host: { downloadImage } });
    const pop = openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    pop.querySelector('input')!.value = 'Company logo';
    downloadButton(e)!.click();
    expect(downloadButton(e)!.disabled).toBe(true);
    expect(downloadButton(e)!.textContent).toBe('Downloading…');
    expect(downloadButton(e)!.getAttribute('aria-busy')).toBe('true');
    // Pressed again while it runs: nothing more.
    downloadButton(e)!.click();
    await settle();
    expect(downloadImage.mock.calls).toEqual([['https://cdn.example/logo.png', { alt: 'Company logo', signal: expect.any(AbortSignal) }]]);
    expect(popover(e)).toBeNull();
    expect(e.doc.text).toBe(
      'A ![Company logo](deploy.assets/logo.png "Our logo") b ![Other](https://cdn.example/other.png)\n\n' +
        '<img src="deploy.assets/logo.png" alt="Tag" width="80">\n\n' +
        'C ![Ref](deploy.assets/logo.png)\n\n[logo]: https://cdn.example/logo.png\n',
    );
    // The alt text is its own step; the download one undo step.
    e.ctl.exec({ type: 'undo' });
    expect(e.doc.text).toContain('![Logo](deploy.assets/logo.png "Our logo")');
    e.ctl.exec({ type: 'undo' });
    expect(e.doc.text).toBe(TEXT);
  });

  it('shows why a download failed and lets the user try again', async () => {
    let fail = true;
    const downloadImage = vi.fn(async () => {
      if (fail) throw new Error('cdn.example answered with status 404.');
      return { src: 'deploy.assets/logo.png' };
    });
    e = open('![Logo](https://cdn.example/logo.png)\n', { host: { downloadImage } });
    const errors: string[] = [];
    e.ctl.events.subscribe((ev) => {
      if (ev.type === 'error') errors.push(ev.message);
    });
    const pop = openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    downloadButton(e)!.click();
    await settle();
    const error = pop.querySelector<HTMLElement>('.ge-ed-altpop__error')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toBe('Could not download the image: cdn.example answered with status 404.');
    expect(errors).toEqual([error.textContent]);
    expect(downloadButton(e)!.disabled).toBe(false);
    expect(downloadButton(e)!.textContent).toBe('Download into repo');
    expect(e.doc.text).toBe('![Logo](https://cdn.example/logo.png)\n');
    fail = false;
    downloadButton(e)!.click();
    expect(error.textContent).toBe('');
    await settle();
    expect(e.doc.text).toBe('![Logo](deploy.assets/logo.png)\n');
  });

  it('closing the popover cancels the download quietly', async () => {
    let signal: AbortSignal | undefined;
    const downloadImage = vi.fn(
      (_url: string, o: { alt: string; signal?: AbortSignal }) =>
        new Promise<{ src: string }>((_resolve, reject) => {
          signal = o.signal;
          o.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The download was cancelled.'), { code: 'CANCELLED' })));
        }),
    );
    e = open('![Logo](https://cdn.example/logo.png)\n', { host: { downloadImage } });
    const errors: string[] = [];
    e.ctl.events.subscribe((ev) => {
      if (ev.type === 'error') errors.push(ev.message);
    });
    const pop = openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    downloadButton(e)!.click();
    expect(signal?.aborted).toBe(false);
    pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(signal?.aborted).toBe(true);
    await settle();
    expect(errors).toEqual([]);
    expect(e.doc.text).toBe('![Logo](https://cdn.example/logo.png)\n');
  });

  it('a copy that arrives after the image moved is still used, but the alt text is not written elsewhere', async () => {
    let finish: (v: { src: string }) => void = () => {};
    const downloadImage = vi.fn(() => new Promise<{ src: string }>((r) => (finish = r)));
    e = open('![Logo](https://cdn.example/logo.png)\n', { host: { downloadImage } });
    const pop = openPopover(e, imagePos(e, 'https://cdn.example/logo.png'));
    pop.querySelector('input')!.value = 'Typed';
    downloadButton(e)!.click();
    // Text typed before the image (another view, an AI edit) moves it.
    e.view.dispatch(e.view.state.tr.insertText('Intro ', 1));
    finish({ src: 'deploy.assets/logo.png' });
    await settle();
    expect(e.doc.text).toBe('Intro ![Logo](deploy.assets/logo.png)\n');
    expect(popover(e)).toBeNull();
  });
});

describe('task items, alerts, details, front matter', () => {
  it('a checkbox toggles the task', () => {
    e = open('- [ ] ship it\n');
    const box = e.parent.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.getAttribute('aria-label')).toBe('Done: ship it');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(e.doc.text).toBe('- [x] ship it\n');
  });

  // Regression (NFR-11): every checkbox was named "Done", so a screen reader could not tell which task it checks.
  it('each checkbox is named after its own task, and the name follows edits', () => {
    e = open('- [ ] one\n- [x] two\n  - [ ] sub\n');
    const names = () => Array.from(e!.parent.querySelectorAll('input[type="checkbox"]')).map((b) => b.getAttribute('aria-label'));
    expect(names()).toEqual(['Done: one', 'Done: two', 'Done: sub']);
    caretAt(e.view, 'one');
    type(e.view, ' more');
    expect(names()[0]).toBe('Done: one more');
    const from = caretAt(e.view, 'one more', { before: true });
    e.view.dispatch(e.view.state.tr.delete(from, from + 'one more'.length));
    expect(names()[0]).toBe('Done');
    expect((e.parent.querySelector('input[type="checkbox"]') as HTMLInputElement).title).toMatch(/\(Ctrl Enter\)$/);
  });

  // Regression (NFR-11): the name was the task's text content, which glues the words around a line break and leaves out
  // inline math and images; then it left out an image written as an `<img>` tag (what resizing one writes, shown as an
  // image) and a wiki link (shown as its source).
  it.each([
    ['- [ ] first\\\n  second\n', 'Done: first second'],
    ['- [ ] Compute $x^2$ now\n', 'Done: Compute x^2 now'],
    ['- [ ] Ship ![the logo](logo.png) today\n', 'Done: Ship the logo today'],
    ['- [ ] Ship <img src="logo.png" alt="the logo" width="40"> today\n', 'Done: Ship the logo today'],
    ['- [ ] <img src="logo.png" alt="the logo" width="40">\n', 'Done: the logo'],
    ['- [ ] Read [[Setup guide]] first\n', 'Done: Read [[Setup guide]] first'],
    ['- [ ] Press <kbd>Ctrl</kbd> now\n', 'Done: Press Ctrl now'],
  ])('a checkbox name reads %j as its task', (text, name) => {
    e = open(text);
    expect((e.parent.querySelector('input[type="checkbox"]') as HTMLInputElement).getAttribute('aria-label')).toBe(name);
  });

  it('a task whose image was resized keeps its alt text in the checkbox name, also after reopening', () => {
    e = open('- [ ] Ship ![the logo](logo.png) today\n');
    const at = blockPos(e, 'image');
    e.view.dispatch(e.view.state.tr.setNodeMarkup(at, undefined, { ...e.view.state.doc.nodeAt(at)!.attrs, width: '40' }));
    const written = e.doc.text;
    expect(written).toBe('- [ ] Ship <img src="logo.png" alt="the logo" width="40"> today\n');
    e.destroy();
    e = open(written);
    expect((e.parent.querySelector('input[type="checkbox"]') as HTMLInputElement).getAttribute('aria-label')).toBe('Done: Ship the logo today');
  });

  it('a task paragraph has no top margin, so its text sits on the checkbox line', () => {
    // Regression: only `li > p` lost the paragraph margin; a task's paragraph sits in `.ge-ed-task__body`, kept the
    // 14px top margin and started a line below its checkbox.
    e = open('Intro.\n\nMore.\n\n- [ ] ship it\n\n* plain item\n');
    const p = (text: string) => Array.from(e!.parent.querySelectorAll('p')).find((x) => x.textContent === text)!;
    // The editor's stylesheet is in the document: a paragraph between blocks keeps its margin.
    expect(getComputedStyle(p('More.')).marginTop).toBe('14px');
    expect(p('ship it').parentElement!.classList.contains('ge-ed-task__body')).toBe(true);
    expect(getComputedStyle(p('ship it')).marginTop).toBe('0px');
    expect(getComputedStyle(p('plain item')).marginTop).toBe('0px');
  });

  it('the alert type select changes the marker', () => {
    e = open('> [!NOTE]\n> Read this.\n');
    const select = e.parent.querySelector('select[aria-label="Alert type"]') as HTMLSelectElement;
    select.value = 'WARNING';
    select.dispatchEvent(new Event('change'));
    expect(e.doc.text).toBe('> [!WARNING]\n> Read this.\n');
  });

  it('details summaries are editable', () => {
    e = open('<details>\n<summary>More</summary>\n\nBody\n\n</details>\n');
    const input = e.parent.querySelector('input[aria-label="Summary"]') as HTMLInputElement;
    expect(input.value).toBe('More');
    input.value = 'More info';
    input.dispatchEvent(new Event('change'));
    expect(e.doc.text).toBe('<details>\n<summary>More info</summary>\n\nBody\n\n</details>\n');
  });

  it('front matter is shown read-only and kept', () => {
    e = open('---\ntitle: X\n---\n\n# X\n');
    const fm = e.parent.querySelector('.ge-ed-fm') as HTMLElement;
    expect(fm.textContent).toContain('title: X');
    expect(fm.getAttribute('contenteditable')).toBe('false');
  });
});
