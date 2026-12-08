import { liteAdaptor } from '@mathjax/src/js/adaptors/liteAdaptor.js';
import { describe, expect, it } from 'vitest';
import { createKatexRenderer } from '../src/index';
import { EX_IN_EM, fontRangeOf, MathJaxRejection, MATHJAX_PACKAGES, renderMathJax, serialize } from '../src/mathjax';
import { allElements, renderer, textOf } from './helpers';

const classOf = (e: { properties: Record<string, unknown> }) => String(e.properties['className'] ?? '').split(/[\s,]+/);

/** Everything a formula's markup must never hold (NFR-08, FR-MD-09): scripts, links, ids, remote resources. */
function expectInert(markup: string): void {
  // The TeX annotation is text (escaped), never markup or a resource.
  const html = markup.replace(/<annotation encoding="application\/x-tex">[^<]*<\/annotation>/g, '');
  expect(html).not.toMatch(/<(script|style|a|foreignObject|image|use|iframe)\b/i);
  expect(html).not.toMatch(/\s(on\w+|href|xlink:href|src|id|data-[\w-]+)=/i);
  expect(html).not.toMatch(/url\s*\(|javascript:|e\.example/i);
}

describe('MathJax fallback for formulas KaTeX rejects (F26, FR-MD-05)', () => {
  it('renders inline, $$ and ```math formulas KaTeX rejects with MathJax: SVG plus MathML, no error', async () => {
    const text = 'Boxed $\\bbox[5px]{x}$ here.\n\n$$\n\\cancelto{0}{x}\n$$\n\n```math\n\\begin{eqnarray}a&=&b\\end{eqnarray}\n```\n';
    const k = createKatexRenderer();
    for (const tex of ['\\bbox[5px]{x}', '\\cancelto{0}{x}', '\\begin{eqnarray}a&=&b\\end{eqnarray}'])
      expect(() => k.renderDisplay(tex)).toThrow(/KaTeX parse error/);
    const res = await renderer().render({ path: 'docs/m.md', text, rev: null, theme: 'light' });
    expect(res.diagnostics).toEqual([]);
    const html = res.blocks.map((b) => b.html).join('\n');
    const els = allElements(html);
    const formulas = els.filter((e) => classOf(e).includes('ge-math'));
    expect(formulas.map((e) => classOf(e).find((c) => c.startsWith('ge-math--')))).toEqual(['ge-math--inline', 'ge-math--display', 'ge-math--display']);
    // Each keeps the offsets of its Markdown (Read selections, FR-AI-44).
    expect(formulas.map((e) => text.slice(Number(e.properties['dataSrcFrom']), Number(e.properties['dataSrcTo'])))).toEqual([
      '$\\bbox[5px]{x}$',
      '$$\n\\cancelto{0}{x}\n$$',
      '```math\n\\begin{eqnarray}a&=&b\\end{eqnarray}\n```',
    ]);
    const mathjax = els.filter((e) => classOf(e).includes('ge-mathjax'));
    expect(mathjax.map((e) => classOf(e).includes('ge-mathjax--display'))).toEqual([false, true, true]);
    for (const m of mathjax) {
      const svg = m.children.find((c) => c.type === 'element' && c.tagName === 'svg');
      expect(svg).toBeDefined();
      expect(svg!.type === 'element' && svg!.properties['ariaHidden']).toBe('true');
    }
    // The MathML (for screen readers) carries the TeX as annotation, like KaTeX's.
    expect(els.filter((e) => e.tagName === 'annotation').map((e) => textOf(e))).toEqual([
      '\\bbox[5px]{x}',
      '\\cancelto{0}{x}',
      '\\begin{eqnarray}a&=&b\\end{eqnarray}',
    ]);
    expect(els.filter((e) => classOf(e).includes('ge-mathjax__mathml'))).toHaveLength(3);
    expect(html).not.toContain('ge-math-error');
    expectInert(html.replace(/ data-src-(from|to)="[^"]*"/g, ''));
  });

  it('keeps KaTeX for what KaTeX renders (MathJax is not even loaded for it)', async () => {
    const html = (await renderer().render({ path: 'p.md', text: 'Plain $x^2$.\n', rev: null, theme: 'light' })).blocks[0]!.html;
    expect(html).toContain('katex');
    expect(html).not.toContain('ge-mathjax');
  });

  it("shows KaTeX's error when MathJax rejects the formula too, and without the fallback", async () => {
    const text = 'Bad $\\frac{1}{$ and $\\undefinedmacro$.\n\nBoxed $\\bbox[5px]{x}$.\n';
    const res = await renderer().render({ path: 'p.md', text, rev: null, theme: 'light' });
    expect(res.diagnostics.map((d) => [d.code, d.line])).toEqual([
      ['math-syntax', 1],
      ['math-syntax', 1],
    ]);
    expect(res.diagnostics.map((d) => d.message).join(' ')).toMatch(/Undefined control sequence: \\undefinedmacro/);
    const without = await renderer({ math: createKatexRenderer({ fallback: false }) }).render({ path: 'p.md', text, rev: null, theme: 'light' });
    expect(without.diagnostics.map((d) => [d.code, d.line])).toEqual([
      ['math-syntax', 1],
      ['math-syntax', 1],
      ['math-syntax', 3],
    ]);
    expect(createKatexRenderer({ fallback: false }).renderFallback).toBeUndefined();
  });

  it('memoizes MathJax results per formula and mode', async () => {
    const k = createKatexRenderer();
    const a = k.renderFallback!('\\enclose{circle}{x}', false);
    expect(k.renderFallback!('\\enclose{circle}{x}', false)).toBe(a);
    expect(k.renderFallback!('\\enclose{circle}{x}', true)).not.toBe(a);
    expect(await a).toContain('<svg');
  });

  it('loads the font ranges it needs from the bundle only', async () => {
    // Fraktur is outside the font's core: MathJax loads that range on demand.
    expect(await renderMathJax('\\bbox[2px]{\\mathfrak{A}}', false)).toMatch(/<path d="M/);
    expect(fontRangeOf('@mathjax/mathjax-newcm-font/js/svg/dynamic/fraktur.js')).toBe('fraktur');
    expect(fontRangeOf('@mathjax/mathjax-newcm-font/js/svg/dynamic/../../../evil.js')).toBeNull();
    expect(fontRangeOf('https://cdn.example/fraktur.js')).toBeNull();
    expect(fontRangeOf('[tex]/html')).toBeNull();
  });

  it('renders like trust: false: no links, classes, styles, ids, raw HTML or package loading', async () => {
    for (const tex of [
      '\\href{javascript:alert(1)}{x}',
      '\\class{evil}{x}',
      '\\style{color:red}{x}',
      '\\cssId{evil}{x}',
      '\\require{html}',
      '\\toggle{a}{b}\\endtoggle',
    ]) {
      await expect(renderMathJax(tex, false)).rejects.toThrow(/Undefined control sequence/);
    }
    expect(MATHJAX_PACKAGES).toContain('bbox');
    expect(MATHJAX_PACKAGES).not.toContain('html');
    expect(MATHJAX_PACKAGES).not.toContain('texhtml');
    expect(MATHJAX_PACKAGES).not.toContain('require');
    expect(MATHJAX_PACKAGES).not.toContain('setoptions');
  });

  it('never writes a value that loads something (\\bbox styles, colours) and keeps only allow-listed markup', async () => {
    const out = await Promise.all([
      renderMathJax('\\bbox[red,5px,border:2px solid red; background:url(https://e.example/x.png)]{x}', true),
      renderMathJax('\\bbox[background-image: image-set("https://e.example/x.png" 1x)]{x}', true),
      renderMathJax('\\color{url(https://e.example/#f)}{x}\\enclose{circle}{y}', true).catch(() => ''),
      renderMathJax('\\unicode[sans-serif]{x263A} \\ce{H2O}', false),
    ]);
    for (const html of out) expectInert(html);
    expect(out[0]).toContain('fill="red"');
    expect(out[3]).toContain('☺');
  });

  it('stops macro bombs and formulas too large to show', async () => {
    await expect(renderMathJax('\\newcommand{\\a}{\\a}\\a\\bbox{x}', false)).rejects.toThrow(/macro/i);
    const bomb =
      '\\def\\a{xxxxxxxxxx}\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}\\def\\d{\\c\\c\\c\\c\\c\\c\\c\\c\\c\\c}\\d\\bbox{x}';
    await expect(renderMathJax(bomb, false)).rejects.toThrow(/macro/i);
    await expect(renderMathJax('\\bbox[4000ex]{x}', true)).rejects.toThrow(/too large/);
  });

  it('sizes the picture in em, as KaTeX does (the page font has another x-height)', async () => {
    expect(EX_IN_EM).toBeCloseTo(0.442, 3);
    const html = await renderMathJax('\\bbox[2px]{x}', false);
    expect(html).toMatch(
      /^<span class="ge-mathjax"><svg xmlns="http:\/\/www.w3.org\/2000\/svg" style="vertical-align: -?[\d.]+em" width="[\d.]+em" height="[\d.]+em" viewBox="/,
    );
    expect(html).not.toMatch(/\d+ex\b/);
  });

  it('renders each formula on its own: labels and macros do not carry over to the next one (any page)', async () => {
    // Regression: a shared TeX input kept `\\label`s, so a labelled equation failed its second time ("multiply
    // defined"), and `\\def` / `\\newcommand` changed formulas rendered after it.
    const labelled = '\\begin{equation}x\\label{b}\\end{equation}';
    expect(await renderMathJax(labelled, true)).toContain('<svg');
    expect(await renderMathJax(labelled.replace('x', 'x+1'), true)).toContain('<svg');
    const plain = await renderMathJax('\\bbox{\\frac12}', false);
    await renderMathJax('\\def\\frac#1#2{ZZ}\\newcommand{\\foo}{y}\\bbox{\\frac12 \\foo}', false);
    expect(await renderMathJax('\\bbox{\\frac12}', false)).toBe(plain);
    await expect(renderMathJax('\\bbox{\\foo}', false)).rejects.toThrow(/Undefined control sequence \\foo/);
  });

  it("rejects with MathJax's verdict as a MathJaxRejection (memoized), and keeps a link's text without the link", async () => {
    await expect(renderMathJax('\\frac{1}{', false)).rejects.toBeInstanceOf(MathJaxRejection);
    await expect(renderMathJax('\\bbox[4000ex]{x}', true)).rejects.toBeInstanceOf(MathJaxRejection);
    const eqref = await renderMathJax('\\eqref{a}', false);
    expect(eqref).toMatch(/<path d="M/);
    expectInert(eqref);
  });

  it('draws rules in the text colour, as KaTeX does (dark theme)', async () => {
    const html = await renderMathJax('\\bbox{x}\\rule{1em}{0.5em}', false);
    expect(html).toMatch(/<rect fill="currentColor"/);
    expect(html).not.toContain('fill="black"');
  });

  it('writes only allow-listed elements and attributes from whatever MathJax returns', () => {
    const a = liteAdaptor();
    const container = a.node('mjx-container', { class: 'MathJax', style: 'position: relative' }, [
      a.node(
        'svg',
        { width: '2ex', height: '1ex', viewBox: '0 0 10 10', onload: 'alert(1)', id: 'x', style: 'vertical-align: -1ex; background: url(https://e.example/x)' },
        [
          a.node('a', { href: 'javascript:alert(1)' }, [a.node('path', { d: 'M0 0', 'data-latex': 'x' })]),
          a.node('foreignObject', {}, [a.node('div', {}, [a.text('<b>html</b>')])]),
          a.node('script', {}, [a.text('alert(1)')]),
          a.node('use', { href: 'https://e.example/s.svg#g' }),
          a.node('g', { fill: 'url(https://e.example/#p)', transform: 'scale(1,-1)', class: 'evil' }, [
            a.node('text', { 'font-size': '10px' }, [a.text('a<b')]),
          ]),
          a.node('unknown-thing', {}, [a.node('rect', { width: '1', height: '1' })]),
        ],
      ),
      a.node('mjx-assistive-mml', {}, [
        a.node('math', { display: 'block', href: 'javascript:alert(1)' }, [
          a.node('mi', { mathcolor: 'red', href: 'https://e.example', onclick: 'x' }, [a.text('x')]),
          a.node('annotation-xml', { encoding: 'text/html' }, [a.node('img', { src: 'https://e.example/x.png' })]),
          a.node('maction', { actiontype: 'toggle' }, [a.node('mn', {}, [a.text('1')])]),
        ]),
      ]),
    ]);
    const html = serialize(a, container, 'a<b', true);
    expect(html).toBe(
      // The root's ex (the math font's x-height) in em: 2ex = 0.884em, 1ex = 0.442em.
      '<span class="ge-mathjax ge-mathjax--display"><svg xmlns="http://www.w3.org/2000/svg" width="0.884em" height="0.442em" viewBox="0 0 10 10" style="vertical-align: -0.442em" aria-hidden="true" focusable="false">' +
        '<path d="M0 0"></path><g transform="scale(1,-1)"><text font-size="10px">a&lt;b</text></g><rect width="1" height="1"></rect></svg>' +
        '<span class="ge-mathjax__mathml"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi mathcolor="red">x</mi><mn>1</mn></mrow>' +
        '<annotation encoding="application/x-tex">a&lt;b</annotation></semantics></math></span></span>',
    );
  });
});
