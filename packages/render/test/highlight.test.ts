import { describe, expect, it } from 'vitest';
import { createShikiHighlighter, plainCodeHtml } from '../src/index';
import { allElements, renderer, textOf } from './helpers';

describe('code highlighting (FR-MD-06)', () => {
  it('loads grammars lazily, on first use only', async () => {
    const hl = createShikiHighlighter();
    expect(hl.loadedLanguages()).toEqual([]);
    const ts = await hl.highlight('const x: number = 1 // note', 'ts');
    expect(hl.loadedLanguages()).toEqual(['typescript']);
    expect(ts).toContain('class="shiki');
    expect(ts).toMatch(/color:var\(--ge-syntax-keyword\)[^>]*>const</);
    await hl.highlight('echo "hi"', 'sh');
    expect(hl.loadedLanguages()).toEqual(['typescript', 'shellscript']);
    // A second use does not load again.
    await hl.highlight('let y = 2', 'typescript');
    expect(hl.loadedLanguages()).toEqual(['typescript', 'shellscript']);
  });

  it('resolves aliases, keeps plain text and unknown languages unhighlighted', async () => {
    const hl = createShikiHighlighter();
    expect(hl.resolveLanguage('JS')).toBe('javascript');
    expect(hl.resolveLanguage('bash {1,3}')).toBe('shellscript');
    expect(hl.resolveLanguage('text')).toBeNull();
    expect(hl.resolveLanguage('no-such-lang')).toBeNull();
    expect(await hl.highlight('<b>x</b>', 'no-such-lang')).toBe(plainCodeHtml('<b>x</b>'));
    expect(plainCodeHtml('<b>&</b>')).toContain('&lt;b&gt;&amp;&lt;/b&gt;');
    expect(hl.languages().find((l) => l.id === 'typescript')).toMatchObject({ label: 'TypeScript', aliases: expect.arrayContaining(['ts']) });
    expect(hl.loadedLanguages()).toEqual([]);
  });

  it('colours code with the --ge-syntax-* tokens by default (theme-independent HTML)', async () => {
    const html = await createShikiHighlighter().highlight('const a = "s" // c\nfunction f() { return 1 }', 'js');
    expect(html).toContain('class="shiki gitedit-color"');
    expect(html).toMatch(/color:var\(--ge-syntax-keyword\)[^>]*>const</);
    expect(html).toMatch(/color:var\(--ge-syntax-string\)[^>]*> ?"s"</);
    expect(html).toMatch(/color:var\(--ge-syntax-comment\)[^>]*> ?\/\/ c</);
    expect(html).toMatch(/color:var\(--ge-syntax-entity\)[^>]*> ?f</);
    expect(html).toMatch(/color:var\(--ge-syntax-constant\)[^>]*> ?1</);
    // No literal colours: light and dark both come from the tokens.
    expect(html).not.toMatch(/#[0-9a-f]{6}/i);
    expect(html).not.toContain('light-dark(');
    const diff = await createShikiHighlighter().highlight('-old\n+new', 'diff');
    expect(diff).toMatch(/--ge-syntax-deleted[^>]*>-old</);
    expect(diff).toMatch(/--ge-syntax-inserted[^>]*>\+new</);
  });

  it('emits both themes through light-dark() and CSS variables for the mono and github palettes', async () => {
    const mono = await createShikiHighlighter({ palette: 'mono' }).highlight('const a = "s" // c', 'js');
    expect(mono).toContain('gitedit-mono-light gitedit-mono-dark');
    expect(mono).toMatch(/color:light-dark\(#595959, #A3A3A3\)[^>]*>"s"</);
    expect(mono).toMatch(/--shiki-light-font-style:italic[^>]*> \/\/ c</);
    const github = await createShikiHighlighter({ palette: 'github' }).highlight('const a = 1', 'js');
    expect(github).toContain('shiki-themes github-light github-dark');
    expect(github).toContain('--shiki-dark:');
    const single = await createShikiHighlighter({ theme: 'github-dark' }).highlight('const a = 1', 'js');
    expect(single).not.toContain('light-dark(');
  });

  it('the pipeline wraps code with the language label and a Copy button; unknown languages get an info diagnostic', async () => {
    const res = await renderer().render({
      path: 'a.md',
      text: '```py\nprint("x")\n```\n\n```klingon\nqapla\n```\n\n```\nplain\n```\n',
      rev: null,
      theme: 'light',
    });
    const [py, kl, plain] = res.blocks.map((b) => allElements(b.html));
    expect(textOf(py!.find((e) => String(e.properties['className']).includes('ge-code__lang'))!)).toBe('py');
    expect(py!.some((e) => e.tagName === 'span' && String(e.properties['style'] ?? '').includes('--ge-syntax-'))).toBe(true);
    expect(textOf(kl!.find((e) => e.tagName === 'pre')!)).toBe('qapla');
    expect(textOf(plain!.find((e) => String(e.properties['className']).includes('ge-code__lang'))!)).toBe('');
    expect(plain!.some((e) => e.tagName === 'button')).toBe(true);
    expect(res.diagnostics).toEqual([expect.objectContaining({ code: 'unknown-language', severity: 'info', line: 5 })]);
  });

  it('can run without a highlighter', async () => {
    const r = renderer({ code: null });
    const res = await r.render({ path: 'a.md', text: '```ts\nconst a = 1\n```', rev: null, theme: 'light' });
    expect(res.blocks[0]!.html).toContain('ge-code__plain');
  });
});
