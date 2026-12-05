import type { RelPath } from '@gitedit/platform';
import type { DefinitionRef, HeadingRef, LinkRef, SourceMap } from '@gitedit/markdown';
import type { Backlink, BrokenLink, LinkIndex, LinkTarget } from '../links';
import { anchorMatches, hrefOfRaw, targetPathOfRaw } from './href';
import { resolveHrefImpl, type ExistsAnswer } from './resolve';

/** One destination in an indexed file: an inline link or image, an HTML `src`/`href`/`srcset`, or a definition. */
export interface IndexedLink {
  readonly from: RelPath;
  /** For reference definitions a synthesized `LinkRef` (`kind: 'reference'`, `dest`/`destRange` of the definition). */
  readonly link: LinkRef;
  readonly definition?: DefinitionRef;
  /** The href (Markdown escapes resolved, percent-encoding kept). */
  readonly href: string;
  /** Resolved repository path, ignoring existence; `null` for external links, same-page anchors and escapes. */
  readonly target: RelPath | null;
}

export interface LinkIndexOptions {
  /** Docs root (or sparse scope): targets outside resolve to `{ kind: 'outside', path }`. Default: no scope. */
  readonly scope?: RelPath | null;
  /** Folder-page file names (case-insensitive): links to `foo/` count as backlinks of `foo/README.md`. */
  readonly folderPageFiles?: readonly string[];
}

/**
 * The link index as created by {@link createLinkIndexImpl}: the {@link LinkIndex} contract plus the inputs the
 * workspace feeds it (the repository file list for existence checks, the docs-root scope, completeness) and the
 * queries the planners use (links of one file, backlinks of a whole subtree).
 */
export interface WritableLinkIndex extends LinkIndex {
  /**
   * Every file that exists (pages, assets, other files), for existence checks. Until this is called, only indexed
   * pages are known and asset links are not checked (`filesKnown === false`).
   */
  setFiles(paths: Iterable<RelPath>): void;
  /** Incremental file-list changes (the applier reports its own moves, creates and deletes here). */
  updateFiles(change: { readonly added?: Iterable<RelPath>; readonly removed?: Iterable<RelPath> }): void;
  setScope(scope: RelPath | null): void;
  /** Marks the background cold index as complete (or restarted). */
  setComplete(complete: boolean): void;
  /** Whether `path` has been indexed (`update` was called for it). */
  has(path: RelPath): boolean;
  indexedPaths(): RelPath[];
  linksFrom(path: RelPath): readonly IndexedLink[];
  /** Backlinks of `prefix` itself and of everything below it (folder moves). Includes case-mismatched links. */
  backlinksUnder(prefix: RelPath): readonly Backlink[];
  /** Existence as the resolver sees it. */
  exists(path: RelPath): ExistsAnswer;
  readonly filesKnown: boolean;
  /** Increments on every change (cache key for derived reports). */
  readonly version: number;
}

interface FileEntry {
  readonly links: readonly IndexedLink[];
  readonly headings: readonly HeadingRef[];
  readonly slugs: ReadonlySet<string>;
}

const under = (p: RelPath, prefix: RelPath) => prefix === '' || p === prefix || p.startsWith(`${prefix}/`);
const parentOf = (p: RelPath) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const isMarkdown = (p: RelPath) => /\.(md|markdown)$/i.test(p);

function definitionLink(d: DefinitionRef, image: boolean): LinkRef {
  return {
    kind: 'reference',
    image,
    range: d.range,
    textRange: null,
    dest: d.dest,
    decodedDest: d.decodedDest,
    destRange: d.destRange,
    angle: d.angle,
    titleRange: d.titleRange,
    label: d.normalizedLabel,
    ...(d.labelRange ? { labelRange: d.labelRange } : {}),
  };
}

/** Extracts the indexed destinations of one file's source map. */
export function indexedLinksOf(path: RelPath, map: SourceMap): IndexedLink[] {
  const out: IndexedLink[] = [];
  for (const l of map.links) {
    if (l.dest === null || l.destRange === null || l.kind === 'autolink' || l.kind === 'literal') continue;
    const html = l.kind === 'html';
    out.push({ from: path, link: l, href: hrefOfRaw(l.dest, html), target: targetPathOfRaw(path, l.dest, html) });
  }
  for (const d of map.definitions) {
    const image = map.links.some((l) => l.image && l.label === d.normalizedLabel);
    out.push({ from: path, link: definitionLink(d, image), definition: d, href: hrefOfRaw(d.dest, false), target: targetPathOfRaw(path, d.dest, false) });
  }
  return out;
}

export function createLinkIndexImpl(options: LinkIndexOptions = {}): WritableLinkIndex {
  const entries = new Map<RelPath, FileEntry>();
  /** target path → files linking to it (exact) / lower-cased target → files. */
  const reverse = new Map<RelPath, Set<RelPath>>();
  const reverseLower = new Map<string, Set<RelPath>>();
  let files: Set<RelPath> | null = null;
  let scope: RelPath | null = options.scope ?? null;
  let complete = false;
  let version = 0;
  const folderPageFiles = new Set((options.folderPageFiles ?? ['README.md', 'index.md']).map((n) => n.toLowerCase()));

  // Derived existence tables, rebuilt lazily.
  let derived: { all: Set<RelPath>; dirs: Set<RelPath>; lower: Map<string, { path: RelPath; dir: boolean }> } | null = null;
  const tables = () => {
    if (derived) return derived;
    const all = new Set<RelPath>(files ?? []);
    for (const p of entries.keys()) all.add(p);
    const dirs = new Set<RelPath>(['']);
    const lower = new Map<string, { path: RelPath; dir: boolean }>();
    for (const p of all) {
      if (!lower.has(p.toLowerCase())) lower.set(p.toLowerCase(), { path: p, dir: false });
      for (let d = parentOf(p); ; d = parentOf(d)) {
        if (dirs.has(d)) break;
        dirs.add(d);
        if (!lower.has(d.toLowerCase())) lower.set(d.toLowerCase(), { path: d, dir: true });
        if (d === '') break;
      }
    }
    derived = { all, dirs, lower };
    return derived;
  };
  const changed = () => {
    derived = null;
    version++;
  };

  const addReverse = (from: RelPath, target: RelPath | null) => {
    if (target === null) return;
    let s = reverse.get(target);
    if (!s) reverse.set(target, (s = new Set()));
    s.add(from);
    const lk = target.toLowerCase();
    let l = reverseLower.get(lk);
    if (!l) reverseLower.set(lk, (l = new Set()));
    l.add(from);
  };
  const dropReverse = (from: RelPath, target: RelPath | null) => {
    if (target === null) return;
    reverse.get(target)?.delete(from);
    if (reverse.get(target)?.size === 0) reverse.delete(target);
    const lk = target.toLowerCase();
    reverseLower.get(lk)?.delete(from);
    if (reverseLower.get(lk)?.size === 0) reverseLower.delete(lk);
  };

  const exists = (p: RelPath): ExistsAnswer => {
    const t = tables();
    if (t.all.has(p)) return true;
    if (t.dirs.has(p)) return 'dir';
    const twin = t.lower.get(p.toLowerCase());
    if (twin) return twin.dir ? { caseMismatch: twin.path, dir: true } : { caseMismatch: twin.path };
    // Unknown files: optimistic until the file list is known (pages: until the cold index is complete).
    if (files === null && (!isMarkdown(p) || !complete)) return true;
    return false;
  };
  const slugsOf = (page: RelPath): readonly string[] | undefined => {
    const e = entries.get(page);
    return e ? [...e.slugs] : undefined;
  };

  const resolve = (from: RelPath, href: string): LinkTarget => {
    const t = resolveHrefImpl(from, href, exists, slugsOf);
    if (scope !== null && (t.kind === 'page' || t.kind === 'asset' || t.kind === 'folder') && !under(t.path, scope)) {
      return { kind: 'outside', path: t.path };
    }
    return t;
  };

  const isFolderPageFile = (p: RelPath) => folderPageFiles.has((p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p).toLowerCase());

  const collect = (match: (target: RelPath) => boolean, candidates: Iterable<RelPath>): Backlink[] => {
    const out: Backlink[] = [];
    const seen = new Set<RelPath>();
    for (const from of candidates) {
      if (seen.has(from)) continue;
      seen.add(from);
      for (const e of entries.get(from)?.links ?? []) if (e.target !== null && match(e.target)) out.push({ from, link: e.link });
    }
    return out;
  };

  /** `target` points at `path` exactly, or (case-insensitive file systems) only by a case difference. */
  const pointsAt = (target: RelPath, path: RelPath): boolean => {
    if (target === path) return true;
    if (target.toLowerCase() !== path.toLowerCase()) return false;
    return !tables().all.has(target) && !tables().dirs.has(target);
  };

  const index: WritableLinkIndex = {
    resolve,
    backlinks(path) {
      const dir = isFolderPageFile(path) ? parentOf(path) : null;
      const keys = dir !== null ? [path, dir] : [path];
      const candidates: RelPath[] = [];
      for (const k of keys) {
        for (const f of reverse.get(k) ?? []) candidates.push(f);
        for (const f of reverseLower.get(k.toLowerCase()) ?? []) candidates.push(f);
      }
      return collect((t) => pointsAt(t, path) || (dir !== null && pointsAt(t, dir)), candidates);
    },
    backlinksUnder(prefix) {
      const lp = prefix.toLowerCase();
      const candidates: RelPath[] = [];
      for (const [t, froms] of reverseLower) if (under(t, lp)) for (const f of froms) candidates.push(f);
      return collect((t) => under(t, prefix) || (under(t.toLowerCase(), lp) && !tables().all.has(t) && !tables().dirs.has(t)), candidates);
    },
    brokenLinks(scopePath) {
      const out: BrokenLink[] = [];
      for (const [from, e] of entries) {
        if (scopePath !== undefined && !under(from, scopePath)) continue;
        for (const l of e.links) {
          if (l.href.trim() === '') continue;
          const target = resolve(from, l.href);
          const reason = brokenReason(target);
          if (reason) out.push({ from, link: l.link, target, reason });
        }
      }
      return out;
    },
    headings(page) {
      return entries.get(page)?.headings ?? [];
    },
    update(path, map) {
      const prev = entries.get(path);
      for (const l of prev?.links ?? []) dropReverse(path, l.target);
      const links = indexedLinksOf(path, map);
      for (const l of links) addReverse(path, l.target);
      entries.set(path, { links, headings: map.headings, slugs: new Set(map.headings.map((h) => h.slug)) });
      if (!prev) changed();
      else version++;
    },
    remove(path) {
      const prev = entries.get(path);
      if (!prev) return;
      for (const l of prev.links) dropReverse(path, l.target);
      entries.delete(path);
      changed();
    },
    get complete() {
      return complete;
    },
    setFiles(paths) {
      files = new Set(paths);
      changed();
    },
    updateFiles(change) {
      files ??= new Set(entries.keys());
      for (const p of change.removed ?? []) files.delete(p);
      for (const p of change.added ?? []) files.add(p);
      changed();
    },
    setScope(s) {
      scope = s;
      version++;
    },
    setComplete(c) {
      complete = c;
      changed();
    },
    has(path) {
      return entries.has(path);
    },
    indexedPaths() {
      return [...entries.keys()];
    },
    linksFrom(path) {
      return entries.get(path)?.links ?? [];
    },
    exists,
    get filesKnown() {
      return files !== null;
    },
    get version() {
      return version;
    },
  };

  const brokenReason = (target: LinkTarget): BrokenLink['reason'] | null => {
    switch (target.kind) {
      case 'page':
        if (!target.exists) return target.caseMismatch ? 'case-mismatch' : 'missing-file';
        if (target.anchor !== null) {
          const slugs = slugsOf(target.path);
          if (slugs !== undefined && !anchorMatches(slugs, target.anchor)) return 'missing-anchor';
        }
        return null;
      case 'asset':
        if (target.exists) return null;
        return target.caseMismatch ? 'case-mismatch' : 'missing-file';
      case 'folder':
        if (target.exists) return null;
        return target.caseMismatch ? 'case-mismatch' : 'missing-file';
      case 'anchor':
        return target.slugExists ? null : 'missing-anchor';
      case 'outside':
        if (target.path === null) return 'outside-scope';
        return files !== null && exists(target.path) === false ? 'missing-file' : null;
      default:
        return null;
    }
  };

  return index;
}
