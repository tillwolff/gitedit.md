import { relativeLink, type RelPath } from '@gitedit/platform';
import type { SourceMap } from '@gitedit/markdown';
import type { TextEdit } from '@gitedit/text';
import { decodePath, hrefOfRaw, isExternalHref, resolvePathPart } from './href';

/**
 * Link rewriting as destination-only splices (FR-LINK-02, FR-TREE-09, IMPLEMENTATION 3.8 "Rewrites are splices of
 * the destination text only, preserving the author's style").
 *
 * Style rules, applied to the destination as written:
 * - Angle brackets, titles and everything outside `destRange` are never touched (they are outside the splice).
 * - `#anchor` and `?query` suffixes are kept byte for byte.
 * - Path segments that already appear in the old destination keep their spelling (`%20` vs raw spaces in `<…>`,
 *   `caf%C3%A9` vs `café`, backslash escapes); new segments are encoded in the style the old destination used.
 * - A `./` prefix is kept when the new path does not go up; a trailing `/` (folder links) is kept; root-relative
 *   links (`/docs/x.md`) stay root-relative and change only when their target moved.
 */

export interface DestStyle {
  /** Destination written as `<…>` (raw spaces allowed). */
  readonly angle: boolean;
  /** HTML attribute value (`src`, `href`, `srcset`): no backslash escapes. */
  readonly html: boolean;
}

export interface RewriteOptions {
  /**
   * On-disk spelling of a path that only matches case-insensitively (Q-17), so links that work on Windows/macOS
   * follow their target too. Return `null` when unknown.
   */
  readonly actualPath?: (p: RelPath) => RelPath | null;
}

/** Path mapping for one move: `oldTarget` itself or anything below it. */
export function mapPrefix(p: RelPath, from: RelPath, to: RelPath): RelPath {
  if (p === from) return to;
  if (from === '') return to === '' ? p : `${to}/${p}`;
  if (p.startsWith(`${from}/`)) return to === '' ? p.slice(from.length + 1) : to + p.slice(from.length);
  return p;
}

/** Splits a raw destination at the first unescaped `?` or `#`. */
export function splitRawDest(raw: string, html: boolean): { rawPath: string; rawSuffix: string } {
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (!html && c === '\\') {
      i++;
      continue;
    }
    if (c === '?' || c === '#') return { rawPath: raw.slice(0, i), rawSuffix: raw.slice(i) };
  }
  return { rawPath: raw, rawSuffix: '' };
}

/**
 * The new raw destination for a link in `fromFile` (moving to `newFromFile`) when paths move per `map`, or `null` when
 * the destination stays as written (external links, anchors, unaffected links, links escaping the repository).
 */
export function rewriteDestText(
  raw: string,
  style: DestStyle,
  fromFile: RelPath,
  newFromFile: RelPath,
  map: (p: RelPath) => RelPath,
  o: RewriteOptions = {},
): string | null {
  const { rawPath, rawSuffix } = splitRawDest(raw, style.html);
  if (rawPath === '') return null;
  const hrefPath = hrefOfRaw(rawPath, style.html);
  if (hrefPath.trim() !== hrefPath || isExternalHref(hrefPath)) return null;
  const decoded = decodePath(hrefPath);
  const resolved = resolvePathPart(fromFile, decoded);
  if (resolved === null) return null;
  const target = o.actualPath?.(resolved) ?? resolved;
  const mapped = map(target);
  const moved = mapped !== target;
  if (!moved && newFromFile === fromFile) return null;
  const rootRelative = decoded.startsWith('/');
  if (rootRelative && !moved) return null;
  // Minimal rewrites: a destination that still reaches the (moved) target from the file's new place stays as the
  // author wrote it (`../guides/b.md` inside `guides/` when the whole folder moves).
  if (!rootRelative && resolvePathPart(newFromFile, decoded) === mapped) return null;
  let next: string;
  if (rootRelative) {
    next = `/${mapped}`;
  } else {
    next = relativeLink(newFromFile, mapped);
    if (next === '') next = './';
    if (/^\.(\/|$)/.test(decoded) && !next.startsWith('../') && !next.startsWith('./')) next = `./${next}`;
  }
  // Folder links keep their trailing slash, unless the folder became a page (`foo/` → `foo.md`).
  if (decoded.endsWith('/') && !/\.(md|markdown)$/i.test(mapped)) {
    if (!next.endsWith('/')) next += '/';
  } else if (next.endsWith('/') && next.length > 1) next = next.slice(0, -1);
  const result = encodeLike(rawPath, next, style) + rawSuffix;
  return result === raw ? null : result;
}

/** Encodes `nextPath` (decoded, `/`-separated) in the style of `rawPath`, reusing the author's segment spellings. */
export function encodeLike(rawPath: string, nextPath: string, style: DestStyle): string {
  const known = new Map<string, string>();
  for (const seg of rawPath.split('/')) {
    const key = decodePath(hrefOfRaw(seg, style.html));
    if (!known.has(key)) known.set(key, seg);
  }
  const pct = /%[0-9A-Fa-f]{2}/.test(rawPath);
  const pctNonAscii = /%[89A-Fa-f][0-9A-Fa-f]/.test(rawPath);
  const rawSpaces = rawPath.includes(' ');
  const encodeSegment = (seg: string): string => {
    let s = '';
    for (const ch of seg) {
      const cp = ch.codePointAt(0)!;
      if (ch === '%') s += '%25';
      else if (ch === ' ') s += style.angle || (style.html && rawSpaces && !pct) ? ' ' : '%20';
      else if (ch === '#') s += '%23';
      else if (ch === '?') s += '%3F';
      else if (ch === '(' || ch === ')') {
        if (style.angle || style.html) s += ch;
        else s += pct ? (ch === '(' ? '%28' : '%29') : `\\${ch}`;
      } else if (ch === '<') s += '%3C';
      else if (ch === '>') s += '%3E';
      else if (ch === '&') s += '%26';
      else if (ch === '\\') s += style.html ? '%5C' : '\\\\';
      else if (style.html && (ch === '"' || ch === "'")) s += ch === '"' ? '%22' : '%27';
      // `=` and backticks end an unquoted attribute value (`<img src=a.png>`): encode them in HTML.
      else if (style.html && (ch === '=' || ch === '`')) s += ch === '=' ? '%3D' : '%60';
      else if (cp < 0x20 || cp === 0x7f) s += encodeURIComponent(ch);
      else if (cp > 0x7f && pctNonAscii) s += encodeURIComponent(ch);
      else s += ch;
    }
    return s;
  };
  return nextPath
    .split('/')
    .map((seg) => known.get(seg) ?? encodeSegment(seg))
    .join('/');
}

export interface FileLinkEdits {
  readonly edits: TextEdit[];
  /** Number of destinations rewritten. */
  readonly count: number;
}

/**
 * Destination splices for every link, image, HTML `src`/`href`/`srcset` and reference definition of one file when
 * paths move per `map` and the file itself moves from `fromFile` to `newFromFile`. Autolinks and literal URLs are
 * external and never change; reference-style usages change through their definition.
 */
export function linkEditsForFile(
  text: string,
  map: SourceMap,
  fromFile: RelPath,
  newFromFile: RelPath,
  mapPath: (p: RelPath) => RelPath,
  o: RewriteOptions = {},
): FileLinkEdits {
  const byRange = new Map<string, TextEdit>();
  const consider = (raw: string | null, range: { from: number; to: number } | null, style: DestStyle) => {
    if (raw === null || range === null || range.to <= range.from) return;
    if (text.slice(range.from, range.to) !== raw) return; // stale map: never splice blindly
    const next = rewriteDestText(raw, style, fromFile, newFromFile, mapPath, o);
    if (next === null) return;
    byRange.set(`${range.from}:${range.to}`, { from: range.from, to: range.to, insert: next });
  };
  for (const l of map.links) {
    if (l.kind === 'autolink' || l.kind === 'literal') continue;
    consider(l.dest, l.destRange, { angle: l.angle, html: l.kind === 'html' });
  }
  for (const d of map.definitions) consider(d.dest, d.destRange, { angle: d.angle, html: false });
  const edits = [...byRange.values()].sort((a, b) => a.from - b.from);
  return { edits, count: edits.length };
}
