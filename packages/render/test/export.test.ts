// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { buildExportDocument, exportCss, exportCssFonts, exportCsp, resolveLightDark, type ExportHooks, type ExportPage } from '../src/dom/index';
import type { MermaidRenderResult } from '../src/index';
import { renderer } from './helpers';

/** Print and export (FR-MD-13): rendered pages as one self-contained HTML file. */

const GUIDE = `# Deploy guide

Intro with [setup](setup.md), [install](setup.md#install), [site](https://example.com), [down](#steps) and a note[^1].

![Diagram](images/flow.png)

![Remote](https://cdn.example/logo.png)

## Steps

\`\`\`ts
const x = 1;
\`\`\`

\`\`\`mermaid
graph TD; A-->B
\`\`\`

<script>alert(1)</script>

[^1]: The note.
`;

const SETUP = `# Setup

## Install

Back to [the guide](guide.md#steps).
`;

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" id="ge-mmd-1" viewBox="0 0 10 10"><style>#ge-mmd-1 rect{fill:red}</style><rect width="10" height="10"/><a href="https://example.com/docs"><text>Docs</text></a></svg>';

async function page(path: string, text: string, title: string, depth = 0): Promise<ExportPage> {
  const r = await renderer().render({ path, text, rev: null, theme: 'light' });
  return { path, title, blocks: r.blocks, depth };
}

function hooks(o: Partial<ExportHooks> = {}): ExportHooks {
  return {
    image: async () => PNG,
    mermaid: async (): Promise<MermaidRenderResult> => ({ svg: SVG, width: 10, height: 10, ariaLabel: 'Flowchart' }),
    remoteImage: () => false,
    ...o,
  };
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('buildExportDocument (FR-MD-13)', () => {
  it('is one self-contained file: no script, no app chrome, pictures inline, only local requests', async () => {
    const image = vi.fn(async () => PNG);
    const out = await buildExportDocument({
      title: 'Deploy guide',
      pages: [await page('docs/guide.md', GUIDE, 'Deploy guide')],
      css: '.x{}',
      hooks: hooks({ image }),
    });
    expect(out.html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(out.html).not.toMatch(/<script/i);
    expect(out.html).not.toContain('gitedit-asset:');
    expect(out.html).not.toContain('data-src-from');
    expect(out.remoteImages).toBe(false);
    const doc = parse(out.html);
    expect(doc.title).toBe('Deploy guide');
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toBe(exportCsp());
    expect(doc.querySelector('style')?.textContent).toBe('.x{}');
    // Permalinks and Copy buttons are app chrome; the code block keeps its language label.
    expect(doc.querySelector('.ge-anchor')).toBeNull();
    expect(doc.querySelector('.ge-code__copy')).toBeNull();
    expect(doc.querySelector('.ge-code__lang')?.textContent).toBe('ts');
    // The repository picture is inline; the hook got its repository path.
    expect(doc.querySelector('img[alt="Diagram"]')?.getAttribute('src')).toBe(PNG);
    expect(image).toHaveBeenCalledWith(expect.objectContaining({ assetPath: 'docs/images/flow.png', page: 'docs/guide.md' }));
    expect(doc.querySelector('img[loading]')).toBeNull();
    // The script in the page is text at most (sanitized), never an element.
    expect(doc.querySelector('script')).toBeNull();
  });

  it('turns an image from another website into a link unless the user lets it load', async () => {
    const pages = [await page('docs/guide.md', GUIDE, 'Deploy guide')];
    const held = parse((await buildExportDocument({ title: 'G', pages, css: '', hooks: hooks() })).html);
    expect(held.querySelector('img[alt="Remote"]')).toBeNull();
    const link = held.querySelector<HTMLAnchorElement>('a.ge-export-image-link');
    expect(link?.getAttribute('href')).toBe('https://cdn.example/logo.png');
    expect(link?.textContent).toBe('Remote (image from cdn.example)');
    const loaded = await buildExportDocument({ title: 'G', pages, css: '', hooks: hooks({ remoteImage: (url) => url === 'https://cdn.example/logo.png' }) });
    expect(loaded.remoteImages).toBe(true);
    const doc = parse(loaded.html);
    expect(doc.querySelector('img[alt="Remote"]')?.getAttribute('src')).toBe('https://cdn.example/logo.png');
    // Only that website's pictures may load.
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain('img-src data: https://cdn.example;');
  });

  it('never keeps a picture over plain http (the app does not show those either)', async () => {
    const out = await buildExportDocument({
      title: 'G',
      pages: [await page('docs/a.md', '![Old](http://old.example/x.png)\n', 'G')],
      css: '',
      hooks: hooks({ remoteImage: () => true }),
    });
    expect(out.remoteImages).toBe(false);
    const doc = parse(out.html);
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.querySelector('a.ge-export-image-link')?.getAttribute('href')).toBe('http://old.example/x.png');
  });

  it('shows the alt text for a picture it cannot read', async () => {
    const out = await buildExportDocument({
      title: 'G',
      pages: [await page('docs/guide.md', GUIDE, 'G')],
      css: '',
      hooks: hooks({
        image: async () => {
          throw new Error('gone');
        },
      }),
    });
    const doc = parse(out.html);
    expect(doc.querySelector('img[alt="Diagram"]')).toBeNull();
    expect(doc.querySelector('.ge-export-missing-image')?.textContent).toBe('[Diagram]');
  });

  it('puts Mermaid diagrams in as SVG in a shadow root of their own, or their source and the error', async () => {
    const pages = [await page('docs/guide.md', GUIDE, 'G')];
    const out = await buildExportDocument({ title: 'G', pages, css: '', hooks: hooks() });
    expect(out.html).toContain('<template shadowrootmode="open"><style>');
    expect(out.html).toContain('<svg');
    // A diagram's link is a link again in the saved file (the app parks it, F58 security review part 2).
    expect(out.html).toContain('<a href="https://example.com/docs">');
    expect(out.html).not.toContain('data-ge-href');
    const doc = parse(out.html);
    expect(doc.querySelector('figure[data-mermaid]')).toBeNull();
    expect(doc.querySelector('.ge-export-diagram')?.getAttribute('aria-label')).toBe('Flowchart');
    expect(doc.querySelector('.ge-mermaid__toolbar, .ge-mermaid__caption')).toBeNull();

    const failed = parse(
      (
        await buildExportDocument({
          title: 'G',
          pages,
          css: '',
          hooks: hooks({ mermaid: async () => ({ width: 0, height: 0, ariaLabel: '', error: { message: 'Parse error', line: 18 } }) }),
        })
      ).html,
    );
    expect(failed.querySelector('.ge-export-diagram--source pre')?.textContent).toContain('graph TD; A-->B');
    expect(failed.querySelector('.ge-mermaid__error')?.textContent).toBe('Line 18: Parse error');
  });

  it('keeps links that work in the file and unlinks pages, files and anchors that are not in it', async () => {
    const doc = parse((await buildExportDocument({ title: 'G', pages: [await page('docs/guide.md', GUIDE, 'G')], css: '', hooks: hooks() })).html);
    const byText = (t: string) => Array.from(doc.querySelectorAll('a')).find((a) => a.textContent === t)!;
    expect(byText('site').getAttribute('href')).toBe('https://example.com');
    expect(byText('down').getAttribute('href')).toBe('#user-content-steps');
    expect(doc.getElementById('user-content-steps')?.textContent).toBe('Steps');
    // The other page is not part of this export: its text stays, without a link.
    expect(byText('setup').hasAttribute('href')).toBe(false);
    expect(byText('setup').classList.contains('ge-export-unlinked')).toBe(true);
    // Footnotes work in the file.
    const ref = doc.querySelector<HTMLAnchorElement>('a[data-footnote-ref]');
    const target = ref?.getAttribute('href')?.slice(1) ?? '';
    expect(doc.getElementById(target)).not.toBeNull();
    expect(doc.querySelector('[data-link-kind]')).toBeNull();
  });

  it('finds anchors as Read mode does: encoded footnote labels and headings in another case', async () => {
    const text = '# Über\n\nNote[^über] and [up](#ÜBER) and [down](#Export-Check).\n\n## Export check\n\n[^über]: Unten.\n';
    for (const pages of [[await page('docs/a.md', text, 'A')], [await page('docs/a.md', text, 'A'), await page('docs/b.md', SETUP, 'B')]]) {
      const doc = parse((await buildExportDocument({ title: 'G', pages, css: '', hooks: hooks() })).html);
      const links = Array.from(doc.querySelectorAll<HTMLAnchorElement>('section#page-1 a'));
      expect(links.filter((a) => !a.hasAttribute('href')).map((a) => a.textContent)).toEqual([]);
      // Every link lands on an element of the file.
      expect(links.filter((a) => !doc.getElementById(a.getAttribute('href')!.slice(1))).map((a) => a.textContent)).toEqual([]);
    }
  });

  it('exports a folder: contents first, ids per page, links between the pages point inside the file', async () => {
    const out = await buildExportDocument({
      title: 'Guides',
      pages: [await page('docs/guide.md', GUIDE, 'Deploy guide'), await page('docs/setup.md', SETUP, 'Setup', 1)],
      css: '',
      hooks: hooks(),
    });
    const doc = parse(out.html);
    const toc = doc.querySelector('nav.ge-export-toc');
    expect(toc?.querySelector('h1')?.textContent).toBe('Guides');
    expect(Array.from(toc?.querySelectorAll('a') ?? []).map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Deploy guide', '#page-1'],
      ['Setup', '#page-2'],
    ]);
    expect(toc?.querySelectorAll('li')[1]?.getAttribute('style')).toContain('--ge-export-depth: 1');
    expect(doc.querySelectorAll('section.ge-export-page')).toHaveLength(2);
    // Both pages have a "# …" heading; ids are per page.
    expect(doc.getElementById('p1-user-content-steps')).not.toBeNull();
    expect(doc.getElementById('p2-user-content-install')).not.toBeNull();
    const byText = (t: string) => Array.from(doc.querySelectorAll('a')).find((a) => a.textContent === t)!;
    expect(byText('setup').getAttribute('href')).toBe('#page-2');
    expect(byText('install').getAttribute('href')).toBe('#p2-user-content-install');
    expect(byText('down').getAttribute('href')).toBe('#p1-user-content-steps');
    expect(byText('the guide').getAttribute('href')).toBe('#p1-user-content-steps');
    // Footnote references still find their notes.
    const ref = doc.querySelector<HTMLAnchorElement>('a[data-footnote-ref]');
    expect(ref?.getAttribute('href')?.startsWith('#p1-')).toBe(true);
    expect(doc.getElementById(ref?.getAttribute('href')?.slice(1) ?? '')).not.toBeNull();
  });

  it('stops when the signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(
      buildExportDocument({ title: 'G', pages: [await page('docs/guide.md', GUIDE, 'G')], css: '', hooks: hooks(), signal: controller.signal }),
    ).rejects.toThrow('stop');
  });
});

describe('exportCss (FR-MD-13)', () => {
  it('resolves light-dark() to the light value, also nested and with commas inside', () => {
    expect(resolveLightDark('a{color:light-dark(#111, #eee);b:light-dark(rgb(1, 2, 3), rgb(4,5,6))}')).toBe('a{color:#111;b:rgb(1, 2, 3)}');
    expect(resolveLightDark('x{c:light-dark(light-dark(red, blue), green)}')).toBe('x{c:red}');
    expect(resolveLightDark('no change')).toBe('no change');
  });

  it('drops @imports and URLs that would load, and embeds the WOFF2 fonts it is given', () => {
    const css =
      "@import 'katex/dist/katex.min.css';\n" +
      '@font-face{font-family:KaTeX_Main;src:url(/assets/KaTeX_Main.woff2) format("woff2"),url(/assets/KaTeX_Main.woff) format("woff"),url(/assets/KaTeX_Main.ttf) format("truetype")}\n' +
      '@font-face{font-family:KaTeX_AMS;src:url(/assets/KaTeX_AMS.woff2) format("woff2")}\n' +
      '.a{background:url("https://x.example/y.png")} .b{mask:url(#m)}';
    expect(exportCssFonts(css)).toEqual(['/assets/KaTeX_Main.woff2', '/assets/KaTeX_AMS.woff2']);
    const out = exportCss(css, new Map([['/assets/KaTeX_Main.woff2', 'data:font/woff2;base64,AAAA']]));
    expect(out).not.toContain('@import');
    expect(out).toContain('@font-face{font-family:KaTeX_Main;src:url(data:font/woff2;base64,AAAA) format("woff2")}');
    // A font that could not be read: its face is left out rather than loaded.
    expect(out).not.toContain('KaTeX_AMS');
    expect(out).not.toContain('https://x.example');
    expect(out).toContain('.b{mask:url(#m)}');
  });

  it('reads long or broken stylesheets in one pass (no backtracking regular expressions)', () => {
    const broken = ['@font-face{{'.repeat(20_000), `url(${'\t'.repeat(100_000)}`, '@import\t'.repeat(20_000), `@font-face{src:${'url(a),'.repeat(20_000)}`];
    const started = performance.now();
    for (const css of broken) {
      expect(typeof exportCss(css)).toBe('string');
      expect(Array.isArray(exportCssFonts(css))).toBe(true);
    }
    // Quadratic scanning of these takes minutes; one pass takes milliseconds.
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
