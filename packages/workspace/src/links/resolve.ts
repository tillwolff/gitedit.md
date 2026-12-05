import type { RelPath } from '@gitedit/platform';
import type { LinkTarget } from '../links';
import { anchorMatches, decodePath, isExternalHref, resolvePathPart, splitHref } from './href';

/** What an existence callback may answer: a file (`true`), a folder (`'dir'`), nothing, or a differently-cased twin. */
export type ExistsAnswer = boolean | 'dir' | { readonly caseMismatch: RelPath; readonly dir?: boolean };

const isMarkdown = (p: RelPath) => /\.(md|markdown)$/i.test(p);

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return true;
  return false;
}

/**
 * Pure href resolution (IMPLEMENTATION 3.8, FR-MD-07, FR-LINK-03, Q-17). `href` is the URL as a renderer sees it
 * (Markdown escapes resolved, percent-encoding kept). Matching is case-sensitive like GitHub; a differently-cased
 * twin is reported as `caseMismatch` with `exists: false`.
 */
export function resolveHrefImpl(
  from: RelPath,
  href: string,
  exists: (p: RelPath) => ExistsAnswer,
  anchors?: (page: RelPath) => readonly string[] | undefined,
): LinkTarget {
  const h = href.trim();
  if (h === '') return { kind: 'page', path: from, anchor: null, exists: true };
  if (isExternalHref(h)) return { kind: 'external', url: h };
  if (hasControlChar(h)) return { kind: 'invalid', reason: 'The link contains control characters.' };
  const { path, anchor } = splitHref(h);
  const decodedAnchor = anchor === null ? null : decodePath(anchor);
  if (path === '') {
    if (decodedAnchor === null) return { kind: 'page', path: from, anchor: null, exists: true };
    const slugs = anchors?.(from);
    return { kind: 'anchor', anchor: decodedAnchor, slugExists: slugs === undefined ? true : anchorMatches(slugs, decodedAnchor) };
  }
  const decoded = decodePath(path);
  const target = resolvePathPart(from, decoded);
  if (target === null) return { kind: 'outside', path: null };
  const folderish = decoded.endsWith('/') || target === '';
  const answer = exists(target);
  const mismatch = typeof answer === 'object' ? answer : null;
  if (folderish || answer === 'dir' || mismatch?.dir) {
    return { kind: 'folder', path: target, exists: answer === 'dir' || answer === true, ...(mismatch?.dir ? { caseMismatch: mismatch.caseMismatch } : {}) };
  }
  if (isMarkdown(target)) {
    return {
      kind: 'page',
      path: target,
      anchor: decodedAnchor === '' ? null : decodedAnchor,
      exists: answer === true,
      ...(mismatch ? { caseMismatch: mismatch.caseMismatch } : {}),
    };
  }
  return { kind: 'asset', path: target, exists: answer === true, ...(mismatch ? { caseMismatch: mismatch.caseMismatch } : {}) };
}
