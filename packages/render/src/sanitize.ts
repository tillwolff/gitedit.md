import { defaultSchema, sanitize, type Schema } from 'hast-util-sanitize';
import type { Nodes as HastNodes, Root as HastRoot } from 'hast';

/**
 * The GitHub-like sanitize schema (FR-MD-09, IMPLEMENTATION 3.5 "Sanitizing"): `hast-util-sanitize`'s default
 * (itself modelled on GitHub) plus `picture`/`source`, `img[width,height,align]`, `[align]`, `details`/`summary`,
 * `kbd`, `sub`, `sup`, `br`; minus `style`, and minus `action` and `usemap`, which the default list lets through on
 * every element without a check of their URL: they only do something on `<form>` and with `<map>`, which are not
 * allowed, so nothing is lost and no `action="javascript:…"` stays in the HTML (review round 3). `id`s and `name`s
 * get the `user-content-` prefix exactly once (the
 * pipeline converts mdast with an empty clobber prefix, so only this pass adds it). Tag-filtered tags (`<script>`,
 * `<iframe>`, `<style>`, ...) are shown as escaped text, as GitHub does (the GFM tagfilter runs before sanitize).
 * DOMPurify 3 is a second pass over raw HTML blocks and Mermaid SVG (`render/dom`).
 *
 * Everything the pipeline adds after this pass (heading anchors, alerts, code chrome, KaTeX, Shiki, link and offset
 * attributes) is produced by our own trusted transforms, never from document content.
 */
/** Left out of the default list of attributes every element may have (hast property names). */
const NEVER: ReadonlySet<string> = new Set(['style', 'action', 'useMap']);

export const GITHUB_SANITIZE_SCHEMA: Schema = {
  ...defaultSchema,
  tagNames: [...new Set([...(defaultSchema.tagNames ?? []), 'picture', 'source', 'details', 'summary', 'kbd', 'sub', 'sup', 'br'])],
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] ?? []).filter((a) => !NEVER.has(typeof a === 'string' ? a : a[0])), 'align'],
    img: [...(defaultSchema.attributes?.['img'] ?? []), 'width', 'height', 'align', 'loading'],
    source: ['srcSet', 'media', 'type', 'width', 'height'],
    picture: [],
    details: ['open'],
  },
  clobberPrefix: 'user-content-',
};

/** GFM tagfilter: these tags are rendered as escaped text (GitHub behaviour). */
export const GFM_TAGFILTER: readonly string[] = ['title', 'textarea', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'script', 'plaintext'];

const TAGFILTER_RE = new RegExp(`<(/?)(${GFM_TAGFILTER.join('|')})(?=[\\s/>]|$)`, 'gi');

/**
 * The GFM tagfilter on raw HTML (cmark-gfm semantics): the `<` of a filtered tag becomes `&lt;`, so the browser-side
 * HTML parser (here `hast-util-raw`) sees text. `<script>alert(1)</script>` renders as the literal text.
 */
export function tagfilter(html: string): string {
  return html.replace(TAGFILTER_RE, '&lt;$1$2');
}

/** Converts any element that is still a filtered tag (defence in depth after `hast-util-raw`) into its text. */
export function tagfilterTree(tree: HastRoot): void {
  const walk = (node: HastNodes): void => {
    if (!('children' in node)) return;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i]!;
      if (child.type === 'element' && GFM_TAGFILTER.includes(child.tagName)) {
        node.children[i] = { type: 'text', value: `<${child.tagName}>` };
        continue;
      }
      walk(child as HastNodes);
    }
  };
  walk(tree);
}

/** `hast-util-sanitize` with {@link GITHUB_SANITIZE_SCHEMA}. */
export function sanitizeTree(tree: HastRoot, schema: Schema = GITHUB_SANITIZE_SCHEMA): HastRoot {
  return sanitize(tree, schema) as HastRoot;
}
