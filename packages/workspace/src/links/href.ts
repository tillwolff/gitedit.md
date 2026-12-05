import { toRelPath, type RelPath } from '@gitedit/platform';
import { decodeCharacterReferences, percentDecode } from '@gitedit/markdown';

/**
 * Href helpers shared by the resolver, the link index and the rewriter (IMPLEMENTATION 3.8 "One resolver").
 *
 * Terms:
 * - **raw dest**: the destination exactly as written in the source (`destRange` of a source map entry).
 * - **href**: the URL the link means, still percent-encoded: Markdown backslash escapes and character references
 *   are resolved (that is what a renderer puts into `href`/`src`).
 * - **path**: the percent-decoded path part of an href (without `?query` and `#anchor`).
 */

/** `https:`, `mailto:`, `data:` … and protocol-relative `//host`. Windows drive paths (`C:\x`) are not schemes. */
export function isExternalHref(href: string): boolean {
  if (href.startsWith('//')) return true;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href);
  return m !== null && m[1]!.length > 1;
}

/** Splits an href at the first `?` or `#`: path, query (without `?`), anchor (without `#`, still encoded). */
export function splitHref(href: string): { path: string; query: string | null; anchor: string | null } {
  const q = href.indexOf('?');
  const h = href.indexOf('#');
  if (h >= 0 && (q < 0 || h < q)) return { path: href.slice(0, h), query: null, anchor: href.slice(h + 1) };
  if (q >= 0) {
    const rest = href.slice(q + 1);
    const h2 = rest.indexOf('#');
    return { path: href.slice(0, q), query: h2 < 0 ? rest : rest.slice(0, h2), anchor: h2 < 0 ? null : rest.slice(h2 + 1) };
  }
  return { path: href, query: null, anchor: null };
}

const ESCAPABLE = /\\([!-/:-@[-`{-~])/g;

/** Resolves CommonMark backslash escapes and character references of a raw destination (not percent-encoding). */
export function unescapeMarkdownDest(raw: string): string {
  const s = raw.indexOf('\\') >= 0 ? raw.replace(ESCAPABLE, '$1') : raw;
  return decodeCharacterReferences(s);
}

/** The href a raw destination means: Markdown unescaping, or (HTML attributes) character references only. */
export function hrefOfRaw(raw: string, html: boolean): string {
  return html ? decodeCharacterReferences(raw) : unescapeMarkdownDest(raw);
}

/** Percent-decoding that keeps malformed sequences (`100%` stays `100%`). */
export function decodePath(path: string): string {
  return percentDecode(path);
}

/**
 * The repository path an href's path part points at, or `null` when it escapes the repository. Root-relative paths
 * (`/docs/x.md`) resolve against the repository root, like GitHub. `''` path means "this file".
 */
export function resolvePathPart(from: RelPath, decodedPath: string): RelPath | null {
  if (decodedPath === '') return from;
  try {
    if (decodedPath.startsWith('/')) return toRelPath(decodedPath.replace(/^\/+/, ''));
    const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    return toRelPath(dir === '' ? decodedPath : `${dir}/${decodedPath}`);
  } catch {
    return null;
  }
}

/**
 * The target path of a raw destination without consulting any index: `null` for external links, same-page anchors,
 * query-only links and paths that escape the repository.
 */
export function targetPathOfRaw(from: RelPath, raw: string, html: boolean): RelPath | null {
  const href = hrefOfRaw(raw, html).trim();
  if (href === '' || isExternalHref(href)) return null;
  const { path } = splitHref(href);
  if (path === '') return null;
  return resolvePathPart(from, decodePath(path));
}

/** Does `anchor` (decoded) match one of the page's heading slugs? GitHub prefixes ids with `user-content-` and its
 * anchor navigation falls back to a case-insensitive match. */
export function anchorMatches(slugs: readonly string[] | ReadonlySet<string>, anchor: string): boolean {
  const a = anchor.startsWith('user-content-') ? anchor.slice('user-content-'.length) : anchor;
  const has = (s: string) => (Array.isArray(slugs) ? (slugs as readonly string[]).includes(s) : (slugs as ReadonlySet<string>).has(s));
  if (has(a)) return true;
  const lower = a.toLowerCase();
  if (lower !== a && has(lower)) return true;
  for (const s of slugs as Iterable<string>) if (s.toLowerCase() === lower) return true;
  return false;
}
