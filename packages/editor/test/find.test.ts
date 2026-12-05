import { afterEach, describe, expect, it } from 'vitest';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { open, press, type Opened } from './helpers';

/** Find and replace (FR-EDIT-17): prosemirror-search in WYSIWYG (replacements printed), @codemirror/search in Source. */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

const MD = '# Deploy\n\nDeploy to *staging*, then deploy to prod.\n\n- deploy again\n';

describe('find and replace', () => {
  it('counts and walks matches in WYSIWYG', () => {
    e = open(MD);
    e.editor.find.setQuery('deploy');
    expect(e.editor.find.state.get()).toMatchObject({ query: 'deploy', matches: 4, open: true });
    e.editor.find.next();
    expect(e.editor.find.state.get().current).toBe(1);
    e.editor.find.next();
    expect(e.editor.find.state.get().current).toBe(2);
    e.editor.find.previous();
    expect(e.editor.find.state.get().current).toBe(1);
    e.editor.find.setQuery('deploy', { caseSensitive: true });
    expect(e.editor.find.state.get().matches).toBe(2);
    e.editor.find.setQuery('dep.oy', { caseSensitive: false, regexp: true });
    expect(e.editor.find.state.get().matches).toBe(4);
  });

  it('replacements go through the printer (only the matched text changes)', () => {
    e = open(MD);
    e.editor.find.setQuery('deploy', { caseSensitive: true, regexp: false });
    e.editor.find.next();
    e.editor.find.replace('ship');
    expect(e.doc.text).toBe('# Deploy\n\nDeploy to *staging*, then ship to prod.\n\n- deploy again\n');
    e.editor.find.replaceAll('ship');
    expect(e.doc.text).toBe('# Deploy\n\nDeploy to *staging*, then ship to prod.\n\n- ship again\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    e.editor.exec({ type: 'undo' });
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
  });

  // Regression: prosemirror-search marks the replacement with `marksAcross`, which drops the link (not inclusive) when
  // the text after the match is not linked: "Visit [Acme](…) today." became "Visit Contoso today.".
  it.each([
    ['a whole link text', 'Visit [Acme](https://acme.example) today.\n', 'Acme', 'Contoso', 'Visit [Contoso](https://acme.example) today.\n'],
    ['the end of a link text', 'See [Install the CLI](cli.md) first.\n', 'CLI', 'tool', 'See [Install the tool](cli.md) first.\n'],
    [
      'the end of a reference link text',
      'See [Acme docs][a].\n\n[a]: https://acme.example\n',
      'docs',
      'guide',
      'See [Acme guide][a].\n\n[a]: https://acme.example\n',
    ],
    ['the middle of a link text', 'See [the Acme docs](d.md) now.\n', 'Acme', 'Contoso', 'See [the Contoso docs](d.md) now.\n'],
    ['text ending where a link starts', 'Visit Acme[site](s.md).\n', 'Acme', 'Contoso', 'Visit Contoso[site](s.md).\n'],
  ])('replacing %s keeps the link (and links nothing more)', (_name, text, query, replacement, expected) => {
    for (const all of [false, true]) {
      e = open(text);
      e.editor.find.setQuery(query, { caseSensitive: true, regexp: false });
      if (all) e.editor.find.replaceAll(replacement);
      else {
        e.editor.find.next();
        e.editor.find.replace(replacement);
      }
      expect(e.doc.text, `${all ? 'replace all' : 'replace'}`).toBe(expected);
      assertProjectionInSync(e.doc.text, e.doc.projection);
      e.destroy();
      e = null;
    }
  });

  // Regression: replacing the whole text of `[Acme][a]` wrote the inline link `[Contoso](https://acme.example)` and left
  // the definition unused.
  it.each([
    ['See [Acme][a].\n\n[a]: https://acme.example\n', 'See [Contoso][a].\n\n[a]: https://acme.example\n'],
    ['See [Acme][a] and [Acme][a].\n\n[a]: https://acme.example\n', 'See [Contoso][a] and [Contoso][a].\n\n[a]: https://acme.example\n'],
    ['See [Acme][Docs A].\n\n[docs a]: https://acme.example "Acme"\n', 'See [Contoso][Docs A].\n\n[docs a]: https://acme.example "Acme"\n'],
  ])('replacing the whole text of a reference link keeps the reference: %j', (text, expected) => {
    for (const all of [false, true]) {
      e = open(text);
      e.editor.find.setQuery('Acme', { caseSensitive: true, regexp: false });
      if (all) e.editor.find.replaceAll('Contoso');
      else {
        e.editor.find.next();
        e.editor.find.replace('Contoso');
      }
      expect(e.doc.text, `${all ? 'replace all' : 'replace'}`).toBe(all ? expected : expected.replace(' and [Contoso]', ' and [Acme]'));
      let href: unknown = null;
      e.view.state.doc.descendants((n) => {
        if (n.isText && n.text === 'Contoso') href = n.marks.find((m) => m.type.name === 'link')?.attrs['href'];
        return true;
      });
      expect(href).toBe('https://acme.example');
      assertProjectionInSync(e.doc.text, e.doc.projection);
      e.destroy();
      e = null;
    }
  });

  it('works in Source mode too (searches the Markdown)', () => {
    e = open(MD, { mode: 'source' });
    e.editor.find.setQuery('*staging*');
    expect(e.editor.find.state.get().matches).toBe(1);
    e.editor.find.next();
    e.editor.find.replace('_staging_');
    expect(e.doc.text).toBe(MD.replace('*staging*', '_staging_'));
    e.editor.find.setQuery('deploy');
    e.editor.find.replaceAll('ship');
    expect(e.doc.text.match(/ship/g)).toHaveLength(4);
  });

  it('Mod-F opens the find bar; Escape closes it and clears highlights', () => {
    e = open(MD);
    expect(press(e.view, 'f', { mod: true })).toBe(true);
    const bar = e.parent.querySelector('[role="search"][aria-label="Find in page"]') as HTMLElement;
    expect(bar.hidden).toBe(false);
    const input = bar.querySelector('input')!;
    input.value = 'prod';
    input.dispatchEvent(new Event('input'));
    expect(e.editor.find.state.get().matches).toBe(1);
    expect(bar.textContent).toContain('of 1');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(bar.hidden).toBe(true);
    expect(e.editor.find.state.get().open).toBe(false);
  });

  // Regression (NFR-11): only the two fields listened for Escape, so with the focus on a button of the bar (clicked or
  // reached with Tab) Escape left the bar open.
  it.each(['Previous match', 'Next match', 'Match case', 'Regular expression', 'Toggle replace', 'Replace'])(
    'Escape with the focus on "%s" closes the find bar and returns the focus to the editor',
    (name) => {
      e = open(MD);
      press(e.view, 'f', { mod: true });
      const bar = e.parent.querySelector('[role="search"][aria-label="Find in page"]') as HTMLElement;
      const input = bar.querySelector('input[aria-label="Find"]') as HTMLInputElement;
      input.value = 'deploy';
      input.dispatchEvent(new Event('input'));
      if (name === 'Replace') (bar.querySelector('button[aria-label="Toggle replace"]') as HTMLButtonElement).click();
      const btn = bar.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement;
      btn.focus();
      expect(document.activeElement).toBe(btn);
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      btn.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(e.editor.find.state.get().open).toBe(false);
      expect(bar.hidden).toBe(true);
      expect(e.view.dom.contains(document.activeElement)).toBe(true);
    },
  );
});
