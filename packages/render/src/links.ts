import { extname, resolveRelative, type RelPath } from '@gitedit/platform';
import type { RenderedLinkKind, RenderHooks } from './types';

/**
 * Link and asset helpers (FR-MD-07, FR-MD-08, IMPLEMENTATION 3.5 "Links" / "Images").
 *
 * Hrefs handed to {@link RenderHooks.classifyLink} are in their rendered form: `normalizeUri` encoding as done by
 * `mdast-util-to-hast` (spaces and non-ASCII percent-encoded, existing escapes kept), which is also what ends up in
 * the DOM and in `onNavigate`.
 */

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** `micromark-util-sanitize-uri` `normalizeUri`, so pre-walk keys and hast hrefs agree byte for byte. */
export function normalizeUri(value: string): string {
  const result: string[] = [];
  let index = -1;
  let start = 0;
  let skip = 0;
  while (++index < value.length) {
    const code = value.charCodeAt(index);
    let replace = '';
    if (code === 37 && isAlnum(value.charCodeAt(index + 1)) && isAlnum(value.charCodeAt(index + 2))) {
      skip = 2;
    } else if (code < 128) {
      if (!/[!#$&'()*+,\-./0-9:;=?@A-Z_a-z~]/.test(String.fromCharCode(code))) replace = String.fromCharCode(code);
    } else if (code > 55_295 && code < 57_344) {
      const next = value.charCodeAt(index + 1);
      if (code < 56_320 && next > 56_319 && next < 57_344) {
        replace = String.fromCharCode(code, next);
        skip = 1;
      } else {
        replace = '�';
      }
    } else {
      replace = String.fromCharCode(code);
    }
    if (replace) {
      result.push(value.slice(start, index), encodeURIComponent(replace));
      start = index + skip + 1;
      replace = '';
    }
    if (skip) {
      index += skip;
      skip = 0;
    }
  }
  return result.join('') + value.slice(start);
}

function isAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Splits `path?query#hash` into the path part and the rest. */
export function splitHref(href: string): { path: string; suffix: string; hash: string } {
  const q = href.search(/[?#]/);
  const path = q < 0 ? href : href.slice(0, q);
  const suffix = q < 0 ? '' : href.slice(q);
  const h = href.indexOf('#');
  return { path, suffix, hash: h < 0 ? '' : href.slice(h + 1) };
}

const PAGE_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx']);

/**
 * Classification without a link index (fragments, tests, the default when a caller has no index): anchors,
 * external URLs, relative pages (`.md`, folders) and assets. Never returns `broken` except for links escaping the
 * repository; existence checks belong to the workspace link index (FR-LINK-03).
 */
export function defaultClassifyLink(fromPage: RelPath, href: string): { kind: RenderedLinkKind; target: string | null } {
  if (href.startsWith('#')) return { kind: 'anchor', target: safeDecode(href.slice(1)) };
  if (SCHEME.test(href) || href.startsWith('//')) return { kind: 'external', target: null };
  const { path } = splitHref(href);
  if (path === '') return { kind: 'anchor', target: safeDecode(splitHref(href).hash) };
  const decoded = safeDecode(path);
  const resolved = resolveRelative(fromPage, decoded);
  if (resolved === null) return { kind: 'broken', target: null };
  if (decoded.endsWith('/') || PAGE_EXTENSIONS.has(extname(resolved)) || extname(resolved) === '') return { kind: 'internal-page', target: resolved };
  return { kind: 'internal-asset', target: resolved };
}

/** `gitedit-asset://<repoId>/<rev|worktree>/<path>` (desktop scheme, FR-MD-08); each path segment is URI-encoded. */
export function gitEditAssetUrl(repoId: string, rev: string | null, path: RelPath): string {
  const encoded = path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `gitedit-asset://${encodeURIComponent(repoId)}/${rev === null ? 'worktree' : encodeURIComponent(rev)}/${encoded}`;
}

/** `path: null` = an image from another website (`http(s)`); otherwise the repository file it shows. */
export type ResolvedAsset = { readonly url: string; readonly path: RelPath | null } | null;

/**
 * Images from other websites (Q-28, FR-ASSET-01, NFR-08): the pipeline writes an `http(s)` image URL into this
 * attribute instead of `src` (and a `<source>`'s `srcset` with such a URL into {@link REMOTE_SRCSET_ATTR}), so rendered
 * HTML never requests anything by itself. `@gitedit/render/dom` gives the URL back (setting "Load", like GitHub) or
 * shows a placeholder the user presses to load the image (setting "Click to load").
 */
export const REMOTE_SRC_ATTR = 'data-remote-src';
export const REMOTE_SRCSET_ATTR = 'data-remote-srcset';

/**
 * Resolves an image `src` for display: remote `http(s)` stays remote (`path: null`; the pipeline keeps it in
 * {@link REMOTE_SRC_ATTR}, Q-28), protocol-relative becomes `https:`, relative and root-relative paths go through
 * {@link RenderHooks.assetUrl} (against the page's folder, at `rev`). `null` when the path escapes the repository or
 * uses another scheme.
 */
export function resolveAssetSrc(hooks: RenderHooks, fromPage: RelPath, rev: string | null, src: string): ResolvedAsset {
  if (src === '' || src.startsWith('#')) return null;
  if (src.startsWith('//')) return { url: `https:${src}`, path: null };
  if (SCHEME.test(src)) return /^https?:/i.test(src) ? { url: src, path: null } : null;
  const { path } = splitHref(src);
  const resolved = resolveRelative(fromPage, safeDecode(path));
  if (resolved === null || resolved === '') return null;
  return { url: hooks.assetUrl(resolved, rev), path: resolved };
}

/** Rewrites every candidate URL of a `srcset` (`a.png 1x, b.png 2x`). */
export function rewriteSrcset(srcset: string, rewrite: (url: string) => string | null): string {
  return srcset
    .split(',')
    .map((candidate) => {
      const parts = candidate.trim().split(/\s+/);
      const url = parts[0];
      if (!url) return null;
      const next = rewrite(url);
      return next === null ? null : [next, ...parts.slice(1)].join(' ');
    })
    .filter((c): c is string => c !== null)
    .join(', ');
}
