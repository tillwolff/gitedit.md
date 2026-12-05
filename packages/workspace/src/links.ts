import { basename, relativeLink, type RelPath } from '@gitedit/platform';
import type { HeadingRef, LinkRef, SourceMap } from '@gitedit/markdown';
import type { TextEdit } from '@gitedit/text';
import { createLinkIndexImpl, type LinkIndexOptions, type WritableLinkIndex } from './links/linkIndex';
import { resolveHrefImpl } from './links/resolve';
import { encodeLike, mapPrefix, rewriteDestText } from './links/rewrite';

/**
 * Link index and resolver (FR-LINK-01..03, FR-MD-07, FR-TREE-09, IMPLEMENTATION 3.8).
 *
 * One resolver, `resolve(from, href)`, serves navigation, the broken-link checker, backlinks and rewriting. Like
 * GitHub it matches **case-sensitively** against the index and reports links that only work on case-insensitive
 * file systems (`caseMismatch`, Q-17 → warning with a fix action).
 */

export type LinkTarget =
  | { readonly kind: 'page'; readonly path: RelPath; readonly anchor: string | null; readonly exists: boolean; readonly caseMismatch?: RelPath }
  | { readonly kind: 'folder'; readonly path: RelPath; readonly exists: boolean; readonly caseMismatch?: RelPath }
  | { readonly kind: 'asset'; readonly path: RelPath; readonly exists: boolean; readonly caseMismatch?: RelPath }
  /** `#x` on the same page; `slugExists` is checked against the page's headings (also `user-content-x`). */
  | { readonly kind: 'anchor'; readonly anchor: string; readonly slugExists: boolean }
  /** `https:`, `mailto:` and other schemes: opened with OpenExternal (allow-list applies). */
  | { readonly kind: 'external'; readonly url: string }
  /** Outside the repository, or outside the docs root / sparse scope. */
  | { readonly kind: 'outside'; readonly path: RelPath | null }
  | { readonly kind: 'invalid'; readonly reason: string };

export interface Backlink {
  readonly from: RelPath;
  /** The destination occurrence; reference definitions appear as `kind: 'reference'` with their `dest`. */
  readonly link: LinkRef;
}

export interface BrokenLink {
  readonly from: RelPath;
  readonly link: LinkRef;
  readonly target: LinkTarget;
  readonly reason: 'missing-file' | 'missing-anchor' | 'case-mismatch' | 'outside-scope';
}

/**
 * Pure href resolution (no index): decodes `%20`, strips `?query`, splits `#anchor`, resolves against the folder
 * of `from` (root-relative `/x` resolves against the repo root, like GitHub). `exists` answers with the index:
 * `true` (file), `'dir'` (folder), `false`, or `{ caseMismatch }` for a differently-cased twin (reported with
 * `exists: false`, Q-17). `anchors` lists the heading slugs of a page (`undefined`: unknown, not checked).
 * `href` is the URL as a renderer sees it: Markdown backslash escapes resolved, percent-encoding kept.
 */
export function resolveHref(
  from: RelPath,
  href: string,
  exists: (p: RelPath) => boolean | 'dir' | { caseMismatch: RelPath; dir?: boolean },
  anchors?: (page: RelPath) => readonly string[] | undefined,
): LinkTarget {
  return resolveHrefImpl(from, href, exists, anchors);
}

export interface LinkIndex {
  resolve(from: RelPath, href: string): LinkTarget;
  /** Every link pointing at `path` (a page, folder page or asset). */
  backlinks(path: RelPath): readonly Backlink[];
  brokenLinks(scope?: RelPath): readonly BrokenLink[];
  headings(page: RelPath): readonly HeadingRef[];
  /** Update from a (re)parsed file. Cost: ~3 ms per 8 KB page; cold index runs in the background, cached by OID. */
  update(path: RelPath, map: SourceMap): void;
  remove(path: RelPath): void;
  /** `true` once the background cold index is complete (rewrites before that warn: links may be missed). */
  readonly complete: boolean;
}

/**
 * Creates the link index (FR-LINK-02/03). Feed it with `update(path, buildSourceMap(parse(text)))` per page,
 * `setFiles(listing)` for existence checks of assets and other files, and `setComplete(true)` after the cold index.
 * Before `setFiles`, asset links are assumed to exist; before `setComplete(true)`, unindexed pages too.
 */
export function createLinkIndex(options?: LinkIndexOptions): WritableLinkIndex {
  return createLinkIndexImpl(options);
}

/** `true` for indexes created by {@link createLinkIndex} (the planners use the subtree queries when available). */
export function isWritableLinkIndex(index: LinkIndex): index is WritableLinkIndex {
  return typeof (index as Partial<WritableLinkIndex>).backlinksUnder === 'function' && typeof (index as Partial<WritableLinkIndex>).linksFrom === 'function';
}

/**
 * Computes the destination splice for a link after its target moved, keeping the author's style: angle brackets,
 * `%20` vs raw spaces, `./` prefix, title, `#anchor` and `?query` are kept as found. Returns `null` if unchanged.
 * `oldTarget` may be a folder: links to anything below it follow. With `newFromFile`, the file containing the link
 * moves too and every relative link is rebased.
 */
export function rewriteDestination(link: LinkRef, fromFile: RelPath, oldTarget: RelPath, newTarget: RelPath, newFromFile?: RelPath): string | null {
  if (link.dest === null || link.kind === 'autolink' || link.kind === 'literal') return null;
  return rewriteDestText(link.dest, { angle: link.angle, html: link.kind === 'html' }, fromFile, newFromFile ?? fromFile, (p) =>
    mapPrefix(p, oldTarget, newTarget),
  );
}

/**
 * The Markdown destination for a link from `fromFile` to `target` ("Copy relative link", inserted links): relative,
 * POSIX, spaces as `%20` and parentheses escaped so it works on GitHub. Q-13: pass the folder page file
 * (`foo/README.md`) for folder pages.
 */
export function relativeLinkTo(fromFile: RelPath, target: RelPath): string {
  return encodeLike('', relativeLink(fromFile, target) || basename(target), { angle: false, html: false });
}

/** User-facing text for a broken link (page warnings and the repo report, FR-LINK-03). */
export function brokenLinkMessage(b: BrokenLink): string {
  const t = b.target;
  const what = b.link.image ? 'Image' : 'Link';
  switch (b.reason) {
    case 'missing-anchor':
      return t.kind === 'anchor'
        ? `${what} to "#${t.anchor}": there is no such heading on this page.`
        : `${what} to "${b.link.dest}": that page has no heading "#${t.kind === 'page' ? t.anchor : ''}".`;
    case 'case-mismatch': {
      const actual = t.kind === 'page' || t.kind === 'asset' || t.kind === 'folder' ? t.caseMismatch : undefined;
      const kind = t.kind === 'folder' ? 'folder' : 'file';
      return `${what} to "${b.link.dest}" only works on Windows and macOS: the ${kind} is "${actual ? basename(actual) : '?'}". It breaks on GitHub.`;
    }
    case 'outside-scope':
      return `${what} to "${b.link.dest}" points outside the repository.`;
    default:
      return `${what} to "${b.link.dest}": ${t.kind === 'folder' ? 'the folder' : t.kind === 'asset' ? 'the file' : 'the page'} does not exist.`;
  }
}

/** Q-17 fix action: the destination splice that corrects the case of a case-mismatched link (`null` otherwise). */
export function brokenLinkFix(b: BrokenLink): TextEdit | null {
  const t = b.target;
  if (b.reason !== 'case-mismatch' || (t.kind !== 'page' && t.kind !== 'asset' && t.kind !== 'folder') || !t.caseMismatch) return null;
  const { dest, destRange } = b.link;
  if (dest === null || destRange === null) return null;
  const actual = t.caseMismatch;
  const next = rewriteDestText(dest, { angle: b.link.angle, html: b.link.kind === 'html' }, b.from, b.from, (p) => (p === t.path ? actual : p));
  return next === null ? null : { from: destRange.from, to: destRange.to, insert: next };
}

export type { IndexedLink, LinkIndexOptions, WritableLinkIndex } from './links/linkIndex';
export type { ExistsAnswer } from './links/resolve';
export {
  linkEditsForFile,
  mapPrefix,
  rewriteDestText,
  encodeLike,
  splitRawDest,
  type DestStyle,
  type FileLinkEdits,
  type RewriteOptions,
} from './links/rewrite';
export { anchorMatches, hrefOfRaw, isExternalHref, splitHref, targetPathOfRaw, unescapeMarkdownDest } from './links/href';
