import { describeMermaid } from '../mermaid';
import { REMOTE_SRC_ATTR, REMOTE_SRCSET_ATTR } from '../links';
import type { MermaidRenderResult, RenderedBlock } from '../types';
import { findAnchorTarget } from './anchors';
import { htmlPolicy } from './policy';
import { purifySvg, purifyToFragment, safeDiagramLink, SVG_LINK_ATTR } from './purify';
import { holdRemoteImages, remoteImageHost } from './remote-images';

/**
 * Print and export (FR-MD-13, IMPLEMENTATION 3.5 "Export"): one or more rendered pages as one self-contained HTML
 * document. No JavaScript, nothing loaded from elsewhere: repository images become `data:` URLs, Mermaid diagrams are
 * their sanitized SVG (each in a declarative shadow root, so its `<style>` stays inside it), the page styles come
 * inline. Images from other websites stay only where the user lets them load ({@link ExportHooks.remoteImage});
 * otherwise they become a link to the image. The same document is what the desktop prints and turns into a PDF.
 *
 * The pages are rendered blocks (`RenderedBlock.html`, sanitized pipeline output; raw HTML gets the DOMPurify pass as
 * in the DOM commit). Everything is built in an inert document (`createHTMLDocument`), so no image or font is
 * requested while the export is assembled. What is app-only goes: heading permalinks, Copy buttons, the diagram
 * toolbar, source offsets. Links between exported pages point at the page (or the heading) inside the document; links
 * to pages, files and anchors that are not in it keep their text without a link. With more than one page, a table of
 * contents comes first, each page starts on a new sheet when printed, and ids are prefixed per page (`p2-…`) so two
 * pages can have the same heading.
 */
export interface ExportPage {
  /** Repository path of the page (links between exported pages are matched by it). */
  readonly path: string;
  readonly title: string;
  readonly blocks: readonly RenderedBlock[];
  /** Depth below the exported folder (indentation in the table of contents). Default 0. */
  readonly depth?: number;
}

export interface ExportHooks {
  /**
   * The picture of a repository image as a `data:` URL: `src` as rendered (`gitedit-asset://…`), `assetPath` its
   * repository path when the pipeline resolved one. `null` shows the image's alt text instead.
   */
  image(img: { readonly src: string; readonly assetPath: string | null; readonly page: string }): Promise<string | null>;
  /** Mermaid in the sandbox (light theme, for paper). Absent: diagrams show their source. */
  mermaid?(req: { readonly source: string; readonly startLine: number }): Promise<MermaidRenderResult>;
  /**
   * Whether an image from another website stays an image (it loads whenever the file is opened) or becomes a link to it
   * (setting "Images from other websites", Q-28).
   */
  remoteImage(url: string, page: string): boolean;
}

export interface ExportOptions {
  /** The document title (`<title>`, the table of contents heading). */
  readonly title: string;
  readonly pages: readonly ExportPage[];
  /** The stylesheet, inlined into `<head>` ({@link exportCss} prepares it). */
  readonly css: string;
  readonly hooks: ExportHooks;
  readonly signal?: AbortSignal;
}

export interface ExportedDocument {
  /** The whole file, starting with `<!DOCTYPE html>`. */
  readonly html: string;
  readonly title: string;
  /** Some image from another website stayed an image (the PDF renderer may then load it, `https:` only). */
  readonly remoteImages: boolean;
}

/** Class of a link whose target is not in the export (kept as text). */
export const EXPORT_UNLINKED_CLASS = 'ge-export-unlinked';

const OFFSET_ATTRS = ['data-src-from', 'data-src-to', 'data-src'];
const CHROME_SELECTOR = '.ge-anchor, .ge-code__copy, .ge-mermaid__toolbar, .ge-mermaid__caption';
const DIAGRAM_CSS = ':host{display:block}svg{display:block;max-width:100%;height:auto;margin:0 auto}';

function aborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The export was cancelled.', 'AbortError');
}

/**
 * CSP of the exported file: no scripts, no requests except the pictures from other websites that stayed in it
 * (`remoteOrigins`: their `https:` origins, nothing else on those sites).
 */
export function exportCsp(remoteOrigins: readonly string[] = []): string {
  const img = ['data:', ...remoteOrigins].join(' ');
  return `default-src 'none'; style-src 'unsafe-inline'; img-src ${img}; font-src data:; base-uri 'none'; form-action 'none'`;
}

/** Builds the self-contained HTML of {@link ExportOptions.pages}. */
export async function buildExportDocument(o: ExportOptions): Promise<ExportedDocument> {
  const out = document.implementation.createHTMLDocument(o.title);
  const policy = htmlPolicy();
  const multi = o.pages.length > 1;
  const main = out.createElement('main');
  main.className = 'ge-export';
  const remoteOrigins = new Set<string>();

  const pageIndex = new Map<string, number>();
  o.pages.forEach((p, i) => pageIndex.set(p.path, i));
  const prefixOf = (i: number) => (multi ? `p${i + 1}-` : '');
  const sectionId = (i: number) => `page-${i + 1}`;

  if (multi) {
    const nav = out.createElement('nav');
    nav.className = 'ge-export-toc ge-markdown';
    nav.setAttribute('aria-label', 'Contents');
    const h = out.createElement('h1');
    h.textContent = o.title;
    const list = out.createElement('ol');
    o.pages.forEach((p, i) => {
      const li = out.createElement('li');
      if (p.depth) li.style.setProperty('--ge-export-depth', String(Math.min(p.depth, 8)));
      const a = out.createElement('a');
      a.href = `#${sectionId(i)}`;
      a.textContent = p.title;
      li.append(a);
      list.append(li);
    });
    nav.append(h, list);
    main.append(nav);
  }

  const sections: HTMLElement[] = [];
  for (const [i, page] of o.pages.entries()) {
    aborted(o.signal);
    const section = out.createElement('section');
    section.className = 'ge-export-page ge-markdown';
    section.id = sectionId(i);
    section.setAttribute('aria-label', page.title);
    for (const b of page.blocks) {
      let content: DocumentFragment;
      if (b.rawHtml) content = out.importNode(purifyToFragment(b.html, out), true);
      else {
        const template = out.createElement('template');
        template.innerHTML = policy.createHTML(b.html);
        content = template.content;
      }
      holdRemoteImages(content, out);
      section.append(content);
    }
    for (const el of section.querySelectorAll(CHROME_SELECTOR)) el.remove();
    for (const el of section.querySelectorAll(OFFSET_ATTRS.map((a) => `[${a}]`).join(','))) for (const a of OFFSET_ATTRS) el.removeAttribute(a);
    for (const origin of await images(section, page.path, o.hooks, out, o.signal)) remoteOrigins.add(origin);
    await diagrams(section, o.hooks, out, o.signal);
    sections.push(section);
    main.append(section);
  }

  // Links, once every page is in place (a link may point at a heading of a later page). Targets are found as Read
  // mode finds them (`findAnchorTarget`: encoded footnote labels, GitHub's case-insensitive headings) before ids are
  // prefixed, and the link gets the target's final id.
  const targetOf = (j: number, hash: string): Element | null => {
    const section = sections[j];
    return section && hash ? findAnchorTarget(section, hash) : null;
  };
  const rewrites: { readonly a: HTMLAnchorElement; readonly target: Element | 'page' | null; readonly page: number }[] = [];
  sections.forEach((section, i) => {
    for (const a of section.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const kind = a.getAttribute('data-link-kind');
      const href = a.getAttribute('href') ?? '';
      const hash = href.includes('#') ? href.slice(href.indexOf('#') + 1) : '';
      const linkTarget = a.getAttribute('data-link-target') ?? '';
      a.removeAttribute('data-link-kind');
      a.removeAttribute('data-link-target');
      if (kind === 'anchor' || (kind === null && href.startsWith('#'))) rewrites.push({ a, target: targetOf(i, hash), page: i });
      else if (kind === 'internal-page') {
        const j = pageIndex.get(linkTarget);
        rewrites.push({ a, target: j === undefined ? null : (targetOf(j, hash) ?? 'page'), page: j ?? -1 });
      } else if (kind === 'internal-asset' || kind === 'broken') rewrites.push({ a, target: null, page: -1 });
    }
  });

  sections.forEach((section, i) => {
    // Ids (and what refers to them) are prefixed per page, so two pages may share a heading.
    const prefix = prefixOf(i);
    if (prefix) {
      for (const el of section.querySelectorAll('[id]')) el.id = prefix + el.id;
      for (const el of section.querySelectorAll('[name]')) if (el.localName === 'a') el.setAttribute('name', prefix + (el.getAttribute('name') ?? ''));
      for (const attr of ['aria-describedby', 'aria-labelledby'])
        for (const el of section.querySelectorAll(`[${attr}]`))
          el.setAttribute(
            attr,
            (el.getAttribute(attr) ?? '')
              .split(/\s+/)
              .filter(Boolean)
              .map((id) => prefix + id)
              .join(' '),
          );
    }
  });
  for (const r of rewrites) {
    const id = r.target === 'page' ? sectionId(r.page) : r.target ? r.target.id || r.target.getAttribute('name') : null;
    if (id) r.a.setAttribute('href', `#${id}`);
    else {
      r.a.removeAttribute('href');
      r.a.classList.add(EXPORT_UNLINKED_CLASS);
    }
  }

  const head = out.head;
  const charset = out.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const csp = out.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = exportCsp([...remoteOrigins]);
  const viewport = out.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  const generator = out.createElement('meta');
  generator.name = 'generator';
  generator.content = 'GitEdit.md';
  const style = out.createElement('style');
  style.textContent = o.css;
  // `createHTMLDocument(title)` makes the `<title>` in browsers, not in every DOM implementation.
  const title = head.querySelector('title') ?? out.createElement('title');
  title.textContent = o.title;
  head.replaceChildren(charset, csp, viewport, generator, title, style);
  out.body.replaceChildren(main);
  return { html: `<!DOCTYPE html>\n${out.documentElement.outerHTML}\n`, title: o.title, remoteImages: remoteOrigins.size > 0 };
}

/**
 * Repository images inline as `data:` URLs; images from other websites per the hook, and only over `https:` (as the
 * app shows them). Returns the origins of the ones that stayed images.
 */
async function images(section: HTMLElement, page: string, hooks: ExportHooks, out: Document, signal: AbortSignal | undefined): Promise<string[]> {
  const origins: string[] = [];
  // Pictures: the `<img>` inside is what the export keeps (its `<source>`s would need every candidate inlined).
  for (const source of section.querySelectorAll('picture > source')) source.remove();
  const cache = new Map<string, Promise<string | null>>();
  for (const img of Array.from(section.querySelectorAll<HTMLImageElement>('img'))) {
    aborted(signal);
    img.removeAttribute('loading');
    img.removeAttribute('srcset');
    img.removeAttribute(REMOTE_SRCSET_ATTR);
    const remoteUrl = img.getAttribute(REMOTE_SRC_ATTR);
    if (remoteUrl !== null) {
      img.removeAttribute(REMOTE_SRC_ATTR);
      const origin = httpsOrigin(remoteUrl);
      if (origin && hooks.remoteImage(remoteUrl, page)) {
        img.setAttribute('src', remoteUrl);
        origins.push(origin);
      } else {
        const link = out.createElement('a');
        link.href = remoteUrl;
        link.className = 'ge-export-image-link';
        const alt = img.getAttribute('alt') ?? '';
        link.textContent = alt ? `${alt} (image from ${remoteImageHost(remoteUrl)})` : `Image from ${remoteImageHost(remoteUrl)}`;
        img.replaceWith(link);
      }
      continue;
    }
    const src = img.getAttribute('src') ?? '';
    const assetPath = img.getAttribute('data-asset-path');
    img.removeAttribute('data-asset-path');
    img.removeAttribute('data-drawio');
    if (src.startsWith('data:') && !assetPath) continue;
    const key = assetPath ?? src;
    let pending = cache.get(key);
    if (!pending) {
      pending = hooks.image({ src, assetPath, page }).catch(() => null);
      cache.set(key, pending);
    }
    const data = await pending;
    if (data && data.startsWith('data:')) img.setAttribute('src', data);
    else {
      const alt = img.getAttribute('alt') ?? '';
      const missing = out.createElement('span');
      missing.className = 'ge-export-missing-image';
      missing.textContent = alt ? `[${alt}]` : '[image]';
      img.replaceWith(missing);
    }
  }
  return origins;
}

function httpsOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Mermaid figures as their SVG (or their source and the error, as Read mode shows a diagram that fails). */
async function diagrams(section: HTMLElement, hooks: ExportHooks, out: Document, signal: AbortSignal | undefined): Promise<void> {
  const policy = htmlPolicy();
  for (const figure of Array.from(section.querySelectorAll<HTMLElement>('figure[data-mermaid]'))) {
    aborted(signal);
    const sourceEl = figure.querySelector('.ge-mermaid__source');
    const source = sourceEl?.textContent ?? '';
    const startLine = Number(figure.getAttribute('data-line')) || 1;
    let result: MermaidRenderResult | null = null;
    if (hooks.mermaid) {
      try {
        result = await hooks.mermaid({ source, startLine });
      } catch (error) {
        result = {
          width: 0,
          height: 0,
          ariaLabel: '',
          error: { message: error instanceof Error ? error.message : 'The diagram could not be rendered.', line: startLine },
        };
      }
    }
    const svg = result?.svg && !result.error ? purifySvg(result.svg) : '';
    const next = out.createElement('figure');
    next.className = 'ge-export-diagram';
    if (svg) {
      next.setAttribute('role', 'img');
      next.setAttribute('aria-label', result?.ariaLabel || describeMermaid(source));
      const host = out.createElement('div');
      const template = out.createElement('template');
      template.setAttribute('shadowrootmode', 'open');
      template.innerHTML = policy.createHTML(svg);
      // In a saved file a diagram's link is a link again (the app keeps it from navigating its own tab, `parkSvgLink`).
      for (const a of template.content.querySelectorAll(`a[${SVG_LINK_ATTR}]`)) {
        const href = safeDiagramLink(a.getAttribute(SVG_LINK_ATTR) ?? '');
        if (href !== null) a.setAttribute('href', href);
        for (const attr of [SVG_LINK_ATTR, 'tabindex', 'role']) a.removeAttribute(attr);
      }
      const style = out.createElement('style');
      style.textContent = DIAGRAM_CSS;
      template.content.prepend(style);
      host.append(template);
      next.append(host);
    } else {
      next.classList.add('ge-export-diagram--source');
      if (sourceEl) {
        sourceEl.removeAttribute('hidden');
        next.append(sourceEl);
      }
      if (result?.error) {
        const error = out.createElement('p');
        error.className = 'ge-mermaid__error';
        error.textContent = `Line ${result.error.line}: ${result.error.message}`;
        next.append(error);
      }
    }
    figure.replaceWith(next);
  }
}

/**
 * The export's stylesheet from the app's: `light-dark(a, b)` becomes `a` (paper is light, and browsers without
 * `light-dark()` still get colours), `@import`s go (they would load), and fonts in `url(…)`s are either embedded
 * (`fonts`: URL → `data:` URL, for the ones given) or their `@font-face` rules dropped. Font sources other than WOFF2
 * are dropped first, so each face embeds once.
 */
export function exportCss(css: string, fonts: ReadonlyMap<string, string> = new Map()): string {
  let out = removeImports(css);
  out = resolveLightDark(out);
  out = replaceFontFaces(out, (body) => {
    let missing = false;
    const embedded = replaceUrls(woff2Only(body), (url, whole) => {
      if (url.startsWith('data:')) return whole;
      const data = fonts.get(url);
      if (!data) missing = true;
      return data ? `url(${data})` : whole;
    });
    return missing ? null : embedded;
  });
  // Any other URL (a background picture) would be a request: none of the page styles need one on paper.
  return replaceUrls(out, (url, whole) => (url.startsWith('data:') || url.startsWith('#') ? whole : 'none'));
}

/** Font URLs the `@font-face` rules of `css` use (WOFF2 sources only), to fetch and pass to {@link exportCss}. */
export function exportCssFonts(css: string): string[] {
  const urls = new Set<string>();
  replaceFontFaces(css, (body) => {
    for (const source of srcOf(body)) {
      if (formatOf(source) !== 'woff2') continue;
      replaceUrls(source, (url, whole) => {
        if (!url.startsWith('data:')) urls.add(url);
        return whole;
      });
    }
    return body;
  });
  return [...urls];
}

// The scanners below read the stylesheet once, left to right, without regular expressions that could backtrack on
// long input (CodeQL js/polynomial-redos); the input is the app's own bundled CSS.

/** `css` without its `@import …;` rules. */
function removeImports(css: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const at = css.indexOf('@import', i);
    if (at < 0) return out + css.slice(i);
    out += css.slice(i, at);
    const end = css.indexOf(';', at);
    if (end < 0) return out;
    i = end + 1;
  }
}

/** Every `@font-face { body }` rule given to `replace`: its new body, or `null` to drop the rule. */
function replaceFontFaces(css: string, replace: (body: string) => string | null): string {
  let out = '';
  let i = 0;
  for (;;) {
    const at = css.indexOf('@font-face', i);
    const open = at < 0 ? -1 : css.indexOf('{', at);
    const close = open < 0 ? -1 : css.indexOf('}', open);
    if (close < 0) return out + css.slice(i);
    const body = replace(css.slice(open + 1, close));
    out += css.slice(i, at) + (body === null ? '' : `${css.slice(at, open)}{${body}}`);
    i = close + 1;
  }
}

/**
 * Every `url(…)` of `css` given to `replace` with its URL (quotes and spaces trimmed) and the whole `url(…)`; its
 * answer stands in for it.
 */
function replaceUrls(css: string, replace: (url: string, whole: string) => string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const at = css.indexOf('url(', i);
    if (at < 0) return out + css.slice(i);
    let j = at + 4;
    while (j < css.length && isSpace(css[j]!)) j++;
    const quote = css[j];
    let url: string;
    let end: number;
    if (quote === '"' || quote === "'") {
      const closeQuote = css.indexOf(quote, j + 1);
      url = closeQuote < 0 ? '' : css.slice(j + 1, closeQuote);
      end = closeQuote < 0 ? -1 : css.indexOf(')', closeQuote + 1);
    } else {
      end = css.indexOf(')', j);
      url = end < 0 ? '' : css.slice(j, end).trim();
    }
    if (end < 0) return out + css.slice(i);
    out += css.slice(i, at) + replace(url, css.slice(at, end + 1));
    i = end + 1;
  }
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
}

/** `s` split at `sep` where it is outside parentheses and quotes (a `data:` URL holds `;` and `,`). */
function splitTopLevel(s: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** The `src` declaration of a `@font-face` body: its value split into sources, `[]` without one. */
function srcOf(body: string): string[] {
  for (const decl of splitTopLevel(body, ';')) {
    const colon = decl.indexOf(':');
    if (colon > 0 && decl.slice(0, colon).trim().toLowerCase() === 'src') return splitTopLevel(decl.slice(colon + 1), ',');
  }
  return [];
}

/** The `format(…)` a font source names, lower case (`woff2`), or `''`. */
function formatOf(source: string): string {
  const at = source.indexOf('format(');
  if (at < 0) return '';
  const end = source.indexOf(')', at);
  return source
    .slice(at + 7, end < 0 ? undefined : end)
    .replace(/["']/g, '')
    .trim()
    .toLowerCase();
}

const OTHER_FONT_FORMATS = new Set(['woff', 'truetype', 'opentype', 'embedded-opentype', 'svg']);

/** A `@font-face` body whose `src` keeps only sources that are not another format than WOFF2. */
function woff2Only(body: string): string {
  const decls = splitTopLevel(body, ';');
  return decls
    .map((decl) => {
      const colon = decl.indexOf(':');
      if (colon <= 0 || decl.slice(0, colon).trim().toLowerCase() !== 'src') return decl;
      const kept = splitTopLevel(decl.slice(colon + 1), ',').filter((source) => !OTHER_FONT_FORMATS.has(formatOf(source)));
      return `${decl.slice(0, colon + 1)}${kept.join(',')}`;
    })
    .join(';');
}

/** Replaces every `light-dark(a, b)` with `a` (nested parentheses and commas inside `a` are kept). */
export function resolveLightDark(css: string): string {
  const token = 'light-dark(';
  let out = '';
  let i = 0;
  for (;;) {
    const at = css.indexOf(token, i);
    if (at < 0) return out + css.slice(i);
    out += css.slice(i, at);
    let depth = 1;
    let j = at + token.length;
    let comma = -1;
    for (; j < css.length && depth > 0; j++) {
      const c = css[j];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === ',' && depth === 1 && comma < 0) comma = j;
    }
    const inner = css.slice(at + token.length, comma < 0 ? j - 1 : comma);
    // The light value may itself use light-dark().
    out += resolveLightDark(inner.trim());
    i = j;
  }
}
