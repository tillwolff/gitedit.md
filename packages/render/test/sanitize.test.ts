import { describe, expect, it } from 'vitest';
import { GFM_TAGFILTER, GITHUB_SANITIZE_SCHEMA, tagfilter } from '../src/index';
import type { Element } from 'hast';
import { allElements, renderHtml, textOf, parseHtml, walkElements } from './helpers';

/**
 * FR-MD-09 / NFR-07: raw HTML is sanitized to GitHub's allow list. Every vector below must render without any
 * script-capable construct: no `<script>`/`<iframe>`/`<object>`/`<embed>`/`<style>` elements, no `on*` attributes, no
 * `style` attributes from content, no `javascript:`/`vbscript:`/`data:` URLs, no SVG/MathML smuggling, no form
 * elements, no `<base>`/`<meta>` and no unprefixed ids (DOM clobbering).
 */
const VECTORS: readonly string[] = [
  '<script>alert(1)</script>',
  '<SCRIPT SRC=//evil/x.js></SCRIPT>',
  '<img src=x onerror=alert(1)>',
  '<img src="javascript:alert(1)">',
  '<a href="javascript:alert(1)">js</a>',
  '<a href="JaVaScRiPt:alert(1)">js2</a>',
  '<a href="&#106;avascript:alert(1)">entity</a>',
  '<a href="java\nscript:alert(1)">split</a>',
  '<a href="vbscript:msgbox(1)">vb</a>',
  '<a href="data:text/html,<script>alert(1)</script>">data</a>',
  '[md link](javascript:alert(1))',
  '[md data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '![md img](javascript:alert(1))',
  '<iframe src="https://evil"></iframe>',
  '<object data="x.swf"></object>',
  '<embed src="x.swf">',
  '<svg onload=alert(1)><circle r=5 /></svg>',
  '<svg><script>alert(1)</script></svg>',
  '<svg><a xlink:href="javascript:alert(1)"><text y="20">x</text></a></svg>',
  '<svg><animate attributeName="href" to="javascript:alert(1)" /></svg>',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>',
  '<math href="javascript:alert(1)">m</math>',
  '<div style="background:url(javascript:alert(1))">styled</div>',
  '<p style="position:fixed;inset:0">overlay</p>',
  '<style>body{display:none}</style>',
  '<link rel=stylesheet href=//evil/x.css>',
  '<meta http-equiv="refresh" content="0;url=https://evil">',
  '<base href="https://evil/">',
  '<form action="https://evil"><input name="password"><button>go</button></form>',
  '<details open ontoggle=alert(1)><summary>s</summary>x</details>',
  '<div onclick="alert(1)" onmouseover="alert(1)">handlers</div>',
  '<input type="checkbox" onfocus=alert(1) autofocus>',
  '<textarea><script>alert(1)</script></textarea>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
  '<xmp><img src=x onerror=alert(1)></xmp>',
  '<plaintext><img src=x onerror=alert(1)>',
  '<!--><img src=x onerror=alert(1)>-->',
  '<img src="x" id="location" name="cookie">',
  '<a href="#" id="__proto__">proto</a>',
  '<template><img src=x onerror=alert(1)></template>',
  '<video><source onerror=alert(1)></video>',
  '<a href="https://ok.example" target="_top" rel="opener">ok</a>',
];

function collect(el: Element): Element[] {
  const out: Element[] = [];
  walkElements(el, (e) => out.push(e));
  return out;
}

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'style',
  'link',
  'meta',
  'base',
  'form',
  'button',
  'textarea',
  'template',
  'video',
  'svg',
  'math',
  'animate',
  'noscript',
  'xmp',
  'plaintext',
]);

/** Everything unsafe in rendered HTML (empty = safe). */
function problems(html: string): string[] {
  const out: string[] = [];
  // Our own icons (`svg.ge-*-icon`) are the only SVG allowed in the output.
  const elements = allElements(html);
  const ownIcons = new Set(
    elements.filter((e) => e.tagName === 'svg' && /ge-[w-]*icon/.test(String(e.properties['className'] ?? ''))).flatMap((e) => [e, ...collect(e)]),
  );
  for (const el of elements) {
    if (ownIcons.has(el)) continue;
    if (FORBIDDEN_TAGS.has(el.tagName)) out.push(`<${el.tagName}>`);
    for (const [k, v] of Object.entries(el.properties)) {
      const value = String(v);
      if (/^on/i.test(k)) out.push(`${k} on <${el.tagName}>`);
      if (k === 'style') out.push(`style on <${el.tagName}>`);
      if (URL_PROPS.has(k) && /^(javascript|vbscript|data):/.test(value.replace(/s/g, '').toLowerCase())) out.push(`${k}=${value}`);
      if ((k === 'id' || k === 'name') && !value.startsWith('user-content-')) out.push(`${k}=${value}`);
      if (k === 'target' && value === '_top') out.push('target=_top');
    }
  }
  return out;
}

const URL_PROPS = new Set(['href', 'src', 'srcSet', 'action', 'formAction', 'xLinkHref', 'data']);

describe('sanitizing (FR-MD-09, NFR-07)', () => {
  it('the schema is GitHub-like: extras allowed, style never allowed', () => {
    expect(GITHUB_SANITIZE_SCHEMA.tagNames).toEqual(expect.arrayContaining(['picture', 'source', 'details', 'summary', 'kbd', 'sub', 'sup', 'br']));
    expect(GITHUB_SANITIZE_SCHEMA.attributes?.['*']).not.toContain('style');
    expect(GITHUB_SANITIZE_SCHEMA.attributes?.['*']).toContain('align');
    expect(GITHUB_SANITIZE_SCHEMA.attributes?.['img']).toEqual(expect.arrayContaining(['width', 'height', 'align']));
    expect(GITHUB_SANITIZE_SCHEMA.clobberPrefix).toBe('user-content-');
    expect(GFM_TAGFILTER).toEqual(expect.arrayContaining(['script', 'iframe', 'style', 'textarea', 'plaintext', 'xmp', 'title', 'noembed', 'noframes']));
  });

  it.each(VECTORS)('neutralizes %s', async (vector) => {
    const html = await renderHtml(`Before\n\n${vector}\n\nAfter`);
    expect(problems(html)).toEqual([]);
    expect(html).toContain('Before');
    expect(html).toContain('After');
  });

  it('all vectors in one document (raw HTML spanning blocks) stay safe', async () => {
    expect(problems(await renderHtml(VECTORS.join('\n\n')))).toEqual([]);
    expect(problems(await renderHtml(VECTORS.join('\n')))).toEqual([]);
  });

  it('tag-filtered tags are shown as escaped text, like GitHub', async () => {
    const html = await renderHtml('<script>alert(1)</script>\n\n<iframe src="x"></iframe>');
    expect(textOf(parseHtml(html))).toContain('<script>alert(1)</script>');
    expect(textOf(parseHtml(html))).toContain('<iframe src="x"></iframe>');
    expect(tagfilter('<STYLE>x</style><scriptx>')).toBe('&lt;STYLE>x&lt;/style><scriptx>');
  });

  it('keeps the GitHub allow list: details/summary, kbd, sub/sup, br, picture/source, img sizes, align', async () => {
    const html = await renderHtml(
      [
        '<details open><summary>Sum</summary>',
        '',
        'Body **bold**',
        '',
        '</details>',
        '',
        '<kbd>Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup><br><img src="a.png" width="100" height="50" align="right" alt="A">',
        '',
        '<picture><source media="(prefers-color-scheme: dark)" srcset="d.png 2x"><img src="l.png" alt="x"></picture>',
        '',
        '<div align="center" id="bar" class="foo">div</div>',
      ].join('\n'),
    );
    const tags = allElements(html).map((e) => e.tagName);
    expect(tags).toEqual(expect.arrayContaining(['details', 'summary', 'strong', 'kbd', 'sub', 'sup', 'br', 'img', 'picture', 'source', 'div']));
    const img = allElements(html).find((e) => e.tagName === 'img' && e.properties['alt'] === 'A')!;
    expect(img.properties).toMatchObject({ width: 100, height: 50, align: 'right' });
    const div = allElements(html).find((e) => e.tagName === 'div' && e.properties['align'] === 'center')!;
    expect(div.properties['id']).toBe('user-content-bar');
    expect(div.properties['className']).toBeUndefined();
    // The paragraph between the details tags is nested inside, as on GitHub.
    const details = allElements(html).find((e) => e.tagName === 'details')!;
    expect(textOf(details)).toContain('Body bold');
    expect(details.properties['open']).toBe(true);
  });

  it('drops action and usemap from every element: they belong to form and map, which are not allowed (review round 3)', async () => {
    const names = (GITHUB_SANITIZE_SCHEMA.attributes?.['*'] ?? []).map((a) => (typeof a === 'string' ? a : a[0]));
    expect(names).not.toContain('action');
    expect(names).not.toContain('useMap');
    // The default list let both through without looking at the URL.
    const html = await renderHtml(
      [
        '<a href="https://ok.example" action="javascript:alert(1)" title="kept">a</a>',
        '',
        '<div action="https://evil.example/collect">d</div>',
        '',
        '<img src="a.png" alt="A" usemap="#m" ismap>',
        '',
        '<input type="checkbox" disabled action="javascript:alert(1)" formaction="javascript:alert(1)">',
      ].join('\n'),
    );
    for (const e of allElements(html)) {
      expect(Object.keys(e.properties)).not.toContain('action');
      expect(Object.keys(e.properties)).not.toContain('useMap');
      expect(Object.keys(e.properties)).not.toContain('formAction');
    }
    expect(html).not.toMatch(/action|usemap|javascript:/i);
    const a = allElements(html).find((e) => e.tagName === 'a' && e.properties['title'] === 'kept')!;
    expect(a.properties['href']).toBe('https://ok.example');
  });

  it('prefixes ids once (footnotes, raw HTML) and never twice', async () => {
    const html = await renderHtml('Note[^a]\n\n[^a]: Text\n\n<a name="user-content-x">x</a> <span id="y">y</span>');
    const ids = allElements(html).flatMap((e) => [e.properties['id'], e.properties['name']].filter((v) => v !== undefined).map(String));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id.startsWith('user-content-')).toBe(true);
      expect(id.startsWith('user-content-user-content-')).toBe(false);
    }
    expect(ids).toContain('user-content-fn-a');
    expect(ids).toContain('user-content-fnref-a');
  });

  it('cannot forge pipeline placeholders or trusted chrome from content', async () => {
    // A private-use marker without the per-render nonce is left as text.
    const html = await renderHtml('\uE000abc:0\uE000 and <button class="ge-code__copy">x</button> <a class="ge-anchor" href="#x">a</a>');
    expect(allElements(html).some((e) => e.tagName === 'button')).toBe(false);
    expect(allElements(html).some((e) => String(e.properties['className'] ?? '').includes('ge-anchor'))).toBe(false);
  });
});
