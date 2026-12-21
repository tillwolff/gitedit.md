import { extname, resolveRelative, type RelPath } from '@gitedit/platform';
import type { RenderedLinkKind, RenderHooks } from './types';

/**
 * Link and asset helpers (FR-MD-07, FR-MD-08).
 *
 * Hrefs handed to {@link RenderHooks.classifyLink} are in their rendered form: `normalizeUri` encoding as done by
 * `mdast-util-to-hast` (spaces and non-ASCII percent-encoded, existing escapes kept), which is also what ends up in
 * the DOM and in `onNavigate`.
 */

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** `decodeURIComponent`, or `s` itself when it holds a malformed escape. */
export function safeDecode(s: string): string {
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
