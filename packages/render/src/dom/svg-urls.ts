/**
 * No remote resources in Mermaid SVG (Q-28, NFR-08: with "Click to load", nothing on a page contacts another website
 * until the user presses a placeholder). Mermaid SVG ends up in a shadow root of the app's document, where the
 * renderer CSP allows `img-src https:`, so everything in it that could make the browser fetch goes:
 *
 * - CSS (`<style>` text, `style` attributes, presentation attributes such as `fill` or `mask`): `url()` / `src()`
 *   values other than `#fragment` references become `none`, `@import` rules and `image()` / `image-set()` /
 *   `cross-fade()` values are dropped. Detection runs on the text with CSS escapes decoded (`\75 rl(` is `url(`);
 *   CSS that still fetches after the rewrite is dropped whole (fails closed).
 * - Resource attributes (`href`, `xlink:href`, `src`, `srcset`, `background`, …) of anything but a link: only
 *   `#fragment` references stay (`<image>` and `<feImage>` may also keep a `data:image/` URL).
 *
 * Applied as DOMPurify hooks in the sandbox and again in the app realm (`purifySvg`); the page's own `%%{init}%%`
 * cannot replace the app's `themeCSS` either (`mermaidConfig` `secure`).
 */

/** Decodes CSS escapes (`\75`, `\u`, `\` + newline) so detection sees what the CSS parser sees. */
function decodeCssEscapes(css: string): string {
  if (!css.includes('\\')) return css;
  return css.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(\r\n|[\s\S]))/g, (_m, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '�' : String.fromCodePoint(cp);
    }
    return ch === '\n' || ch === '\r\n' || ch === '\r' || ch === '\f' ? '' : (ch ?? '');
  });
}

/** A `url()` / `src()` whose argument is not a `#fragment` reference. */
const REMOTE_URL_FN = /\b(?:url|src)\((?!\s*["']?\s*#)/i;
/** Other constructs that load a resource. */
const FETCH_CONSTRUCT = /@import|\b(?:-webkit-)?image-set\(|\bimage\(|\bcross-fade\(/i;

/** CSS that can make the browser fetch something (escapes decoded). */
export function cssFetches(css: string): boolean {
  if (!/[(@\\]/.test(css)) return false;
  const plain = decodeCssEscapes(css);
  return REMOTE_URL_FN.test(plain) || FETCH_CONSTRUCT.test(plain);
}

const URL_FN = /\b(?:url|src)\(\s*(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^)"']*)\s*\)/gi;
const IMPORT_RULE = /@import\b[^;{}]*;?/gi;
const IMAGE_FN = /(?:-webkit-)?(?:image-set|image|cross-fade)\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/gi;

/** `css` without anything that fetches a resource (`''` when that cannot be done precisely). */
export function scrubCss(css: string): string {
  if (!cssFetches(css)) return css;
  const out = css
    .replace(IMPORT_RULE, '')
    .replace(IMAGE_FN, 'none')
    .replace(URL_FN, (m) => (/^\w+\(\s*["']?\s*#/.test(m) ? m : 'none'));
  return cssFetches(out) ? '' : out;
}

/** Attributes that make an element load a resource by URL. */
const RESOURCE_ATTRS = ['href', 'xlink:href', 'src', 'srcset', 'background', 'poster', 'data', 'action', 'formaction'];

function isLocalRef(value: string, element: string): boolean {
  const v = value.trim();
  if (v.startsWith('#')) return true;
  return (element === 'image' || element === 'feimage') && /^data:image\//i.test(v);
}

/** DOMPurify `afterSanitizeAttributes` hook: scrubs one element's attributes. */
export function scrubSvgAttributes(node: Element): void {
  const name = node.localName.toLowerCase();
  if (name !== 'a') {
    for (const attr of RESOURCE_ATTRS) {
      const v = node.getAttribute(attr);
      if (v !== null && !isLocalRef(v, name)) node.removeAttribute(attr);
    }
  }
  for (const attr of Array.from(node.attributes)) {
    if (!cssFetches(attr.value)) continue;
    if (attr.name === 'style') {
      const css = scrubCss(attr.value);
      if (css.trim()) node.setAttribute('style', css);
      else node.removeAttribute('style');
    } else node.removeAttribute(attr.name);
  }
}

/** DOMPurify `afterSanitizeElements` hook: scrubs the text of `<style>` elements. */
export function scrubSvgStyle(node: Node): void {
  if (node.nodeName.toLowerCase() !== 'style') return;
  const css = node.textContent ?? '';
  const clean = scrubCss(css);
  if (clean !== css) node.textContent = clean;
}

/** The DOMPurify instance surface the hooks need (the sandbox and the app realm each have their own instance). */
interface PurifyHooks {
  addHook(entryPoint: 'afterSanitizeAttributes', hook: (node: Element) => void): void;
  addHook(entryPoint: 'afterSanitizeElements', hook: (node: Node) => void): void;
  removeHook(entryPoint: 'afterSanitizeAttributes', hook?: (node: Element) => void): unknown;
  removeHook(entryPoint: 'afterSanitizeElements', hook?: (node: Node) => void): unknown;
}

/** Runs `sanitize` with the URL hooks installed on `purify` (removed again afterwards, also when it throws). */
export function withoutRemoteUrls<T>(purify: PurifyHooks, sanitize: () => T): T {
  purify.addHook('afterSanitizeAttributes', scrubSvgAttributes);
  purify.addHook('afterSanitizeElements', scrubSvgStyle);
  try {
    return sanitize();
  } finally {
    purify.removeHook('afterSanitizeAttributes', scrubSvgAttributes);
    purify.removeHook('afterSanitizeElements', scrubSvgStyle);
  }
}
