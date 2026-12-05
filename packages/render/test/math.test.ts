import { describe, expect, it } from 'vitest';
import { createKatexRenderer, mathErrorMessage } from '../src/index';
import { allElements, renderer, textOf } from './helpers';

describe('math (FR-MD-05)', () => {
  it('renders inline, display, $$ paragraphs and ```math fences with KaTeX (HTML + MathML)', async () => {
    const r = renderer();
    const res = await r.render({
      path: 'docs/m.md',
      text: 'Inline $x^2$ and $`\\sqrt{3}`$.\n\n$$\n\\int_0^1 f(x)\\,dx\n$$\n\n```math\nE = mc^2\n```\n',
      rev: null,
      theme: 'light',
    });
    const html = res.blocks.map((b) => b.html).join('\n');
    const els = allElements(html);
    const inline = els.filter((e) => String(e.properties['className'] ?? '').includes('ge-math--inline'));
    const display = els.filter((e) => String(e.properties['className'] ?? '').includes('ge-math--display'));
    expect(inline).toHaveLength(2);
    expect(display).toHaveLength(2);
    // MathML for screen readers, with the TeX as annotation.
    const annotations = els.filter((e) => e.tagName === 'annotation').map((e) => textOf(e));
    expect(annotations).toEqual(['x^2', '\\sqrt{3}', '\\int_0^1 f(x)\\,dx', 'E = mc^2']);
    expect(els.some((e) => e.tagName === 'math')).toBe(true);
    expect(res.diagnostics).toEqual([]);
    // Display math blocks carry source offsets.
    expect(display[0]!.properties['dataSrcFrom']).toBeDefined();
  });

  it('gives every formula the source offsets of its Markdown, inline ones too (a Read selection places it whole)', async () => {
    const text = '# T\n\nInline $x^2$ and $`\\sqrt{3}`$, bad $\\frac{1}{$.\n\n$$\nx+1\n$$\n';
    const res = await renderer().render({ path: 'docs/m.md', text, rev: null, theme: 'light' });
    const els = allElements(res.blocks.map((b) => b.html).join('\n'));
    const sources = els
      .filter((e) =>
        String(e.properties['className'] ?? '')
          .split(/[\s,]+/)
          .some((c) => c === 'ge-math' || c === 'ge-math-error'),
      )
      .map((e) => text.slice(Number(e.properties['dataSrcFrom']), Number(e.properties['dataSrcTo'])));
    expect(sources).toEqual(['$x^2$', '$`\\sqrt{3}`$', '$\\frac{1}{$', '$$\nx+1\n$$']);
  });

  it('GitHub delimiter rules: prices and spaced dollars stay text', async () => {
    const res = await renderer().render({ path: 'p.md', text: 'It costs $5 and $10 here.\n\nSpace after $ x$ and $x $ close.\n', rev: null, theme: 'light' });
    const html = res.blocks.map((b) => b.html).join('\n');
    expect(html).not.toContain('katex');
    expect(textOf(allElements(html)[0]!)).toBe('It costs $5 and $10 here.');
  });

  it('shows invalid TeX inline with a math-syntax diagnostic carrying the page line', async () => {
    const res = await renderer().render({ path: 'p.md', text: '# T\n\nBad $\\frac{1}{$ here.\n\n$$\n\\begin{matrix} a\n$$\n', rev: null, theme: 'light' });
    const html = res.blocks.map((b) => b.html).join('\n');
    const els = allElements(html);
    const inlineErr = els.find((e) => String(e.properties['className'] ?? '').includes('ge-math-error'))!;
    expect(textOf(inlineErr)).toBe('$\\frac{1}{$');
    expect(String(inlineErr.properties['title'])).toMatch(/^Math error: /);
    const displayErr = els.find((e) => String(e.properties['className'] ?? '').includes('ge-math--error'))!;
    expect(textOf(displayErr)).toContain('\\begin{matrix} a');
    expect(textOf(displayErr)).toMatch(/Math error: /);
    expect(res.diagnostics.map((d) => [d.code, d.severity, d.line])).toEqual([
      ['math-syntax', 'error', 3],
      ['math-syntax', 'error', 5],
    ]);
    expect(res.diagnostics[0]!.message).not.toMatch(/^KaTeX parse error/);
  });

  it('runs with trust: false (no \\href / \\htmlClass) and a macro expansion limit', () => {
    const k = createKatexRenderer();
    const attempt = (tex: string) => {
      try {
        return k.renderInline(tex);
      } catch {
        return '';
      }
    };
    // The TeX source stays visible as text (annotation), but no link is created.
    expect(attempt('\\href{javascript:alert(1)}{x}')).not.toMatch(/<a |href=/);
    expect(attempt('\\url{https://evil.example}')).not.toMatch(/<a /);
    expect(attempt('\\htmlClass{evil}{x}')).not.toContain('evil"');
    expect(attempt('\\includegraphics{x.png}')).not.toContain('<img');
    // Exponential macro expansion is cut off by maxExpand.
    const bomb =
      '\\def\\a{xxxxxxxxxx}\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}\\def\\d{\\c\\c\\c\\c\\c\\c\\c\\c\\c\\c}\\d';
    expect(() => k.renderInline(bomb)).toThrow(/expansion/i);
    expect(mathErrorMessage(new Error('KaTeX parse error: Expected EOF'))).toBe('Expected EOF');
  });

  it('memoizes expressions', () => {
    const k = createKatexRenderer();
    expect(k.renderDisplay('a^2')).toBe(k.renderDisplay('a^2'));
  });
});
