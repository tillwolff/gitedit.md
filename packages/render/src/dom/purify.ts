import DOMPurify, { type Config } from 'dompurify';
import { MERMAID_SVG_ADD_ATTR, MERMAID_SVG_ALLOWED_TAGS } from '../mermaid';
import { htmlPolicy } from './policy';
import { withoutRemoteUrls } from './svg-urls';

/**
 * DOMPurify 3, the second sanitizing pass (IMPLEMENTATION 3.11): over blocks that contain raw HTML from the document
 * and over Mermaid SVG returned by the sandbox. DOMPurify parses through our `gitedit-html` policy
 * (`TRUSTED_TYPES_POLICY`), so it never tries to create its own `dompurify` policy, which the CSP would refuse.
 * The URI allow-list adds the repository asset scheme (`gitedit-asset:`) to DOMPurify's default.
 */
export const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|xmpp|gitedit-asset):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

function baseConfig(): Config {
  const policy = htmlPolicy().trustedTypesPolicy;
  return {
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    // Our own markup carries these; DOMPurify's defaults keep data-* and aria-* already.
    ADD_ATTR: ['target', 'loading', 'decoding', 'tabindex'],
    FORBID_TAGS: ['style', 'form'],
    ...(policy ? { TRUSTED_TYPES_POLICY: policy as unknown as Config['TRUSTED_TYPES_POLICY'] } : {}),
  };
}

/** Sanitizes block HTML into a fragment (no Trusted Types sink needed to insert it). Fails closed (text only). */
export function purifyToFragment(html: string, doc: Document = document): DocumentFragment {
  if (!DOMPurify.isSupported) {
    const f = doc.createDocumentFragment();
    f.append(doc.createTextNode(html));
    return f;
  }
  return DOMPurify.sanitize(html, { ...baseConfig(), RETURN_DOM_FRAGMENT: true }) as DocumentFragment;
}

/** Where a diagram's link keeps its address once it can no longer navigate by itself ({@link parkSvgLink}). */
export const SVG_LINK_ATTR = 'data-ge-href';

/**
 * DOMPurify `afterSanitizeAttributes` hook for Mermaid SVG (F58 security review, part 2): a diagram's link (`click A
 * "https://…"`) would navigate the app's own tab, and the click is retargeted out of the shadow root, so the page's
 * link handling never sees it. The address moves to `data-ge-href` when it is an https or mailto link (the rendered
 * page opens it like any other external link, `commit.ts`) and is dropped otherwise; `#fragment` references stay.
 */
export function parkSvgLink(node: Element): void {
  if (node.localName.toLowerCase() !== 'a') return;
  for (const attr of ['href', 'xlink:href']) {
    const value = node.getAttribute(attr);
    if (value === null) continue;
    const v = value.trim();
    if (v.startsWith('#')) continue;
    node.removeAttribute(attr);
    if (/^(?:https:\/\/|mailto:)/i.test(v) && !node.hasAttribute(SVG_LINK_ATTR)) node.setAttribute(SVG_LINK_ATTR, v);
  }
  node.removeAttribute('target');
}

/**
 * Sanitizes Mermaid SVG (GitHub's viewscreen settings). Returns markup for the shadow root. Nothing in it loads a
 * remote resource, not even through CSS (`svg-urls.ts`, Q-28, NFR-08): the shadow root is part of the app's document.
 * Its links cannot navigate by themselves ({@link parkSvgLink}).
 */
export function purifySvg(svg: string): string {
  if (!DOMPurify.isSupported) return '';
  const policy = htmlPolicy().trustedTypesPolicy;
  DOMPurify.addHook('afterSanitizeAttributes', parkSvgLink);
  try {
    const out = withoutRemoteUrls(DOMPurify, () =>
      DOMPurify.sanitize(svg, {
        ALLOWED_TAGS: [...MERMAID_SVG_ALLOWED_TAGS],
        ADD_ATTR: [...MERMAID_SVG_ADD_ATTR],
        HTML_INTEGRATION_POINTS: { foreignobject: true },
        ALLOWED_URI_REGEXP: ALLOWED_URI,
        ...(policy ? { TRUSTED_TYPES_POLICY: policy as unknown as Config['TRUSTED_TYPES_POLICY'] } : {}),
      }),
    );
    return String(out);
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', parkSvgLink);
  }
}
