import type { Nodes } from 'mdast';
import type { RelPath } from '@gitedit/platform';
import { normalizeLabel, type DefinitionRef, type LinkRef, type Range } from '@gitedit/markdown';
import type { TextEdit } from '@gitedit/text';
import { anchorMatches, brokenLinkFix, hrefOfRaw, isExternalHref, resolveHref, rewriteDestText, splitRawDest, type LinkTarget } from '@gitedit/workspace';
import { QUOTE_CONTEXT } from '../anchor';
import type { ExternalLinkResult } from '../context';
import type { Fix } from '../types';
import { closestFile, existsIn, fileTables, type FileTables } from './files';
import type { Finding, PageContext } from './page';
import { basenameOf, DEFAULT_ACTIONS, editDistance, extOf, isFolderPageFile } from './util';

/**
 * Link rules (FR-CHECK-10, FR-CHECK-11, FR-LINK-03, FR-LINK-04). Every destination is resolved with the workspace
 * resolver (`resolveHref`: case-sensitive like GitHub, `caseMismatch` for twins, Q-17) against the repository file
 * list; anchors against the heading slugs of the target page (this page: its own headings, HTML ids and footnotes).
 * Reference-style links are checked through their definitions.
 */

/** A destination to check: an inline link/image, an HTML `href`/`src`, or a definition. */
interface Dest {
  readonly link: LinkRef;
  readonly html: boolean;
  /** Reference definitions: the definition (problems are reported on it). */
  readonly definition?: DefinitionRef;
}

const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|file:)/i;
const HOME_PATH = /^\/(?:Users|home)\//;

/** Normalized key of an external URL (`externalUrlsOf` and the result lookup): http(s) only, no fragment. */
export function externalKey(href: string): string | null {
  let h = href.trim();
  if (h.startsWith('//')) h = `https:${h}`;
  if (!/^https?:\/\//i.test(h)) return null;
  const hash = h.indexOf('#');
  if (hash >= 0) h = h.slice(0, hash);
  try {
    const u = new URL(h);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null; // credentials in a URL are never sent anywhere
  } catch {
    return null;
  }
  return h;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function domainIgnored(url: string, ignoreDomains: readonly string[]): boolean {
  const host = hostOf(url);
  return ignoreDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

/** The URL key of an autolink or GFM literal (`www.x.com` → `http://www.x.com`), `null` for emails. */
export function literalUrl(link: LinkRef): string | null {
  const dest = link.dest ?? '';
  if (/^www\./i.test(dest)) return externalKey(`http://${dest}`);
  return externalKey(dest);
}

function definitionLink(d: DefinitionRef): LinkRef {
  return {
    kind: 'reference',
    image: false,
    range: d.range,
    textRange: null,
    dest: d.dest,
    decodedDest: d.decodedDest,
    destRange: d.destRange,
    angle: d.angle,
    titleRange: d.titleRange,
    label: d.normalizedLabel,
  };
}

/** Anchors that exist on a page besides heading slugs: HTML `id`/`name` attributes and footnotes. */
export function extraAnchors(root: Nodes): string[] {
  const out: string[] = [];
  const visit = (n: Nodes): void => {
    if (n.type === 'html') {
      const re = /\s(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
      for (let m = re.exec(n.value); m; m = re.exec(n.value)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
      return;
    }
    if (n.type === 'footnoteDefinition' || n.type === 'footnoteReference') {
      const id = n.identifier.toLowerCase();
      out.push(`fn-${id}`, `fnref-${id}`, `fn${id}`, `fnref${id}`);
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(root);
  return out.filter(Boolean);
}

/** The closest slug for a missing anchor (unique best within the distance limit), or `null`. */
function closestSlug(slugs: readonly string[], anchor: string): string | null {
  const a = anchor.toLowerCase().replace(/^user-content-/, '');
  const limit = a.length >= 10 ? 3 : 2;
  let best: string | null = null;
  let bestD = limit + 1;
  let tie = false;
  for (const s of new Set(slugs)) {
    if (s === '') continue;
    const d = editDistance(s, a, limit);
    if (d < bestD) {
      best = s;
      bestD = d;
      tie = false;
    } else if (d === bestD) tie = true;
  }
  return best !== null && !tie && bestD <= limit ? best : null;
}

/** Edit replacing the `#anchor` part of a destination. */
function anchorEdit(link: LinkRef, html: boolean, slug: string): TextEdit | null {
  if (link.dest === null || link.destRange === null) return null;
  const { rawSuffix } = splitRawDest(link.dest, html);
  const hash = rawSuffix.indexOf('#');
  if (hash < 0) return null;
  const at = link.destRange.from + (link.dest.length - rawSuffix.length) + hash + 1;
  return { from: at, to: link.destRange.to, insert: slug };
}

/** "Remove link" for `[text](dest)`: keep the text, drop the brackets and destination. */
function removeLinkFix(link: LinkRef): Fix | null {
  if (link.kind !== 'inline' || link.image || !link.textRange) return null;
  return {
    label: 'Remove link',
    edits: [
      { from: link.range.from, to: link.textRange.from, insert: '' },
      { from: link.textRange.to, to: link.range.to, insert: '' },
    ],
    autofix: false,
  };
}

/**
 * The `#fragment` of a destination as written (`''` when it has none), kept in its source form so it stays valid where
 * it is written. An escaped `\#` still starts the fragment of the URL (the escape only keeps Markdown from reading it).
 */
function rawFragment(d: Dest): string {
  const raw = d.link.dest ?? '';
  const hash = raw.indexOf('#');
  return hash < 0 ? '' : raw.slice(hash);
}

function externalFinding(pc: PageContext, d: Dest, url: string, r: ExternalLinkResult, range: Range): Finding | null {
  const href = d.link.dest ?? url;
  const data = { href, target: url };
  const host = hostOf(url);
  switch (r.status) {
    case 'broken': {
      if (!pc.enabled('link/external-broken')) return null;
      const message =
        r.code !== undefined ? `This link to ${host} is broken: the website answered ${r.code}.` : `This link to ${host} is broken: the website was not found.`;
      return { rule: 'link/external-broken', ...range, message, actions: DEFAULT_ACTIONS, data };
    }
    case 'timeout':
      if (!pc.enabled('link/external-broken')) return null;
      return {
        rule: 'link/external-broken',
        ...range,
        message: `This link to ${host} did not answer within ${pc.config.externalLinks.timeoutSeconds} seconds.`,
        actions: DEFAULT_ACTIONS,
        data,
        demote: true,
      };
    case 'error':
      // Not requested on purpose (private network, or a redirect to an ignored domain): nothing to report.
      if (r.notChecked !== undefined || !pc.enabled('link/external-broken')) return null;
      return { rule: 'link/external-broken', ...range, message: `This link to ${host} could not be checked.`, actions: DEFAULT_ACTIONS, data, demote: true };
    case 'redirect': {
      if (!pc.enabled('link/external-redirect') || !r.location) return null;
      if (r.code !== undefined && r.code !== 301 && r.code !== 308) return null;
      const location = r.location;
      const fixes: Fix[] = [];
      const dr = d.link.destRange;
      const literal = d.link.kind === 'literal';
      // Only URLs that stay valid where they are written: no spaces, brackets or quotes; literals stay literals.
      const safe = /^https?:\/\/[^\s<>()"'`\\]+$/i.test(location) && (!literal || /^https?:\/\//i.test(d.link.dest ?? ''));
      // The redirect is for the address without its #fragment: like a browser, keep the link's fragment unless the
      // new address brings its own (`…/old#install` → `…/new#install`).
      const target = location.includes('#') ? location : location + rawFragment(d);
      if (dr && safe) fixes.push({ label: `Change to ${target}`, edits: [{ from: dr.from, to: dr.to, insert: target }], autofix: true });
      return { rule: 'link/external-redirect', ...range, message: `This link moved permanently to ${location}.`, fixes, actions: DEFAULT_ACTIONS, data };
    }
    default:
      return null;
  }
}

/**
 * `link/case-mismatch` (Q-17): a page, file or folder link that differs from the target only in letter case, with the
 * autofix "Change to …" (the destination's path in the right case; anchor, query, trailing slash and style kept).
 */
function caseMismatchFinding(
  pc: PageContext,
  l: LinkRef,
  target: Extract<LinkTarget, { kind: 'page' | 'asset' | 'folder' }>,
  actual: RelPath,
  range: Range,
  what: string,
  href: string,
): Finding {
  const edit = brokenLinkFix({ from: pc.page, link: l, target, reason: 'case-mismatch' });
  const slash = target.kind === 'folder' ? '/' : '';
  const sameBase = basenameOf(actual) === basenameOf(target.path);
  const shown = sameBase ? `${actual}${slash}, not ${target.path}${slash}` : `${basenameOf(actual)}${slash}, not ${basenameOf(target.path)}${slash}`;
  const fixes: Fix[] = edit ? [{ label: `Change to ${edit.insert}`, edits: [edit], autofix: true }] : [];
  return {
    rule: 'link/case-mismatch',
    ...range,
    message: `This ${what} only works on Windows and macOS: the ${target.kind === 'folder' ? 'folder' : 'file'} is ${shown}.`,
    fixes,
    actions: DEFAULT_ACTIONS,
    data: { href, target: actual },
  };
}

export function checkLinks(pc: PageContext): Finding[] {
  const out: Finding[] = [];
  const map = pc.sourceMap;
  const tables = fileTables(pc.ctx.files);
  const exists = existsIn(tables, pc.page);
  let own: string[] | undefined;
  const ownSlugs = (): string[] => (own ??= [...map.headings.map((h) => h.slug), ...extraAnchors(pc.doc.mdast)]);
  const anchors = (p: RelPath): readonly string[] | undefined => (p === pc.page ? ownSlugs() : pc.ctx.headings(p));
  const external = pc.ctx.external;

  const dests: Dest[] = [];
  for (const l of map.links) {
    if (l.kind === 'inline' || l.kind === 'html') dests.push({ link: l, html: l.kind === 'html' });
    else if ((l.kind === 'autolink' || l.kind === 'literal') && external) {
      const url = literalUrl(l);
      const r = url ? external.get(url) : undefined;
      if (url && r && !domainIgnored(url, pc.config.externalLinks.ignoreDomains)) {
        const f = externalFinding(pc, { link: l, html: false }, url, r, l.range);
        if (f) out.push(f);
      }
    }
  }
  for (const d of map.definitions) dests.push({ link: definitionLink(d), html: false, definition: d });

  for (const d of dests) {
    const l = d.link;
    if (l.dest === null || l.destRange === null) continue;
    const range = d.definition ? d.definition.range : l.range;
    const href = hrefOfRaw(l.dest, d.html).trim();
    // Empty links and templated destinations (`{{< ref "x" >}}`, `{% link x %}`) are resolved by a site generator.
    if (href === '' || /\{\{|\{%/.test(href)) continue;
    const what = l.image ? 'image' : 'link';

    if (LOCAL_PATH.test(href) || (HOME_PATH.test(href) && exists(href.replace(/^\/+/, '').split(/[?#]/)[0]!) === false)) {
      if (pc.enabled('link/local-path'))
        out.push({
          rule: 'link/local-path',
          ...range,
          message: `This ${what} points to a file on one computer (${href}), which readers can’t open.`,
          actions: DEFAULT_ACTIONS,
          data: { href },
        });
      continue;
    }
    if (isExternalHref(href)) {
      const url = externalKey(href);
      const r = url && external ? external.get(url) : undefined;
      if (url && r && !domainIgnored(url, pc.config.externalLinks.ignoreDomains)) {
        const f = externalFinding(pc, d, url, r, range);
        if (f) out.push(f);
      }
      continue;
    }

    const target: LinkTarget = resolveHref(pc.page, href, exists, anchors);
    const data = { href, ...('path' in target && target.path !== null ? { target: target.path } : {}) };
    switch (target.kind) {
      case 'outside':
        if (pc.enabled('link/outside-repo'))
          out.push({
            rule: 'link/outside-repo',
            ...range,
            message: `This ${what} points outside the repository (${href}), so it breaks on GitHub.`,
            actions: DEFAULT_ACTIONS,
            data,
          });
        break;
      case 'invalid':
        if (pc.enabled('link/broken-internal'))
          out.push({ rule: 'link/broken-internal', ...range, message: `This ${what} cannot work: ${target.reason}`, actions: DEFAULT_ACTIONS, data });
        break;
      case 'folder':
        if (target.caseMismatch) {
          if (pc.enabled('link/case-mismatch')) out.push(caseMismatchFinding(pc, l, target, target.caseMismatch, range, what, href));
          break;
        }
        if (!target.exists && pc.enabled('link/broken-internal'))
          out.push({
            rule: 'link/broken-internal',
            ...range,
            message: `This ${what} points to the folder ${target.path}/, which doesn’t exist.`,
            fixes: [removeLinkFix(l)].filter((f): f is Fix => f !== null),
            actions: DEFAULT_ACTIONS,
            data,
          });
        break;
      case 'anchor':
        // `#` and `#top` scroll to the top of the page in every browser.
        if (target.anchor === '' || target.anchor.toLowerCase() === 'top') break;
        if (!target.slugExists && pc.enabled('link/broken-anchor')) {
          const fixes: Fix[] = [];
          const slug = closestSlug(ownSlugs(), target.anchor);
          const edit = slug ? anchorEdit(l, d.html, slug) : null;
          if (slug && edit) fixes.push({ label: `Change to #${slug}`, edits: [edit], autofix: false });
          out.push({ rule: 'link/broken-anchor', ...range, message: `This page has no heading “${target.anchor}”.`, fixes, actions: DEFAULT_ACTIONS, data });
        }
        break;
      case 'page':
      case 'asset': {
        if (target.caseMismatch) {
          if (pc.enabled('link/case-mismatch')) out.push(caseMismatchFinding(pc, l, target, target.caseMismatch, range, what, href));
          break;
        }
        if (!target.exists) {
          // Images and files with an extension are "missing image or file"; pages and extension-less paths (site
          // routes such as `/docs/intro`) are broken links.
          const isFile = l.image || (target.kind === 'asset' && extOf(target.path) !== '');
          const rule = isFile ? 'link/missing-image' : 'link/broken-internal';
          if (!pc.enabled(rule)) break;
          const fixes: Fix[] = [];
          const candidate = extOf(target.path) === '' ? pageForRoute(tables, target.path) : closestFile(tables, target.path);
          if (candidate) {
            const next = rewriteDestText(l.dest, { angle: l.angle, html: d.html }, pc.page, pc.page, (p) => (p === target.path ? candidate : p));
            if (next !== null)
              fixes.push({ label: `Change to ${candidate}`, edits: [{ from: l.destRange.from, to: l.destRange.to, insert: next }], autofix: false });
          }
          const remove = d.definition ? null : removeLinkFix(l);
          if (remove) fixes.push(remove);
          out.push({ rule, ...range, message: `This ${what} points to ${target.path}, which doesn’t exist.`, fixes, actions: DEFAULT_ACTIONS, data });
          break;
        }
        if (target.kind === 'page' && target.anchor !== null && pc.enabled('link/broken-anchor')) {
          const slugs = anchors(target.path);
          if (slugs !== undefined && !anchorMatches(slugs, target.anchor)) {
            const fixes: Fix[] = [];
            const slug = closestSlug(slugs, target.anchor);
            const edit = slug ? anchorEdit(l, d.html, slug) : null;
            if (slug && edit) fixes.push({ label: `Change to #${slug}`, edits: [edit], autofix: false });
            const where = target.path === pc.page ? 'This page' : pc.ctx.pageTitle?.(target.path)?.trim() || target.path;
            out.push({ rule: 'link/broken-anchor', ...range, message: `${where} has no heading “${target.anchor}”.`, fixes, actions: DEFAULT_ACTIONS, data });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  if (pc.enabled('link/unused-definition') || pc.enabled('link/undefined-reference')) referenceFindings(pc, out);
  if (pc.ctx.inbound && pc.enabled('link/orphan-page') && isOrphan(pc)) {
    out.push({ rule: 'link/orphan-page', from: 0, to: 0, message: 'No other page links to this page.', actions: DEFAULT_ACTIONS });
  }
  return out;
}

/** The page a site route means (`docs/intro` → `docs/intro.md`, `docs/intro/README.md`, `docs/intro/index.md`). */
function pageForRoute(t: FileTables, route: RelPath): RelPath | null {
  for (const p of [`${route}.md`, `${route}/README.md`, `${route}/index.md`]) if (t.all.has(p)) return p;
  return null;
}

function isOrphan(pc: PageContext): boolean {
  const base = basenameOf(pc.page);
  if (isFolderPageFile(pc.page) || /^summary\.md$/i.test(base)) return false;
  return (pc.ctx.inbound?.(pc.page) ?? 1) === 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Reference links

/** Inline nodes whose source is not literal text (masked before scanning for `[text][ref]`). */
const MASK = new Set(['inlineCode', 'inlineMath', 'html', 'link', 'image', 'linkReference', 'imageReference', 'footnoteReference', 'break']);
/** Links are masked with this character instead of spaces: brackets around a link are never link text (no links in links). */
const LINK_MASK = '\u0001';
const UNDEFINED_REF = /\[((?:[^[\]\\\n]|\\.)+)\]\[((?:[^[\]\\\n]|\\.)*)\]/g;
const CHECKBOX = /^[ xX]$/;
const WORD_BEFORE = /[\p{L}\p{N}_]/u;

/**
 * The edit of "Remove definition" for a definition at `range`, keeping the structure around it. A definition alone on
 * its lines goes with them (and their indentation). Inside a container (`> `, `- `, `1. `, or nested), the next line of
 * the same container moves up into its place (`> [x]: a.md⏎> more` → `> more`, `- [x]: a.md⏎  more` → `- more`);
 * when no such line follows, the whole line goes, container prefix included, so no prefix is left to join the next
 * line (which would nest a quote in a quote). `null` when the edit would reach further than the quote context
 * (`planFix` verifies every character it touches against it).
 */
function removeDefinitionEdit(text: string, range: { readonly from: number; readonly to: number }): TextEdit | null {
  const lineStart = text.lastIndexOf('\n', range.from - 1) + 1;
  const lead = text.slice(lineStart, range.from);
  const end = text[range.to] === '\n' ? range.to + 1 : range.to;
  // The prefix of the container's next line: list markers become spaces (`- ` → two spaces, `> - ` → `>   `).
  const cont = lead.replace(/[-+*]|\d{1,9}[.)]/g, (m) => ' '.repeat(m.length));
  const nextEnd = text.indexOf('\n', end) < 0 ? text.length : text.indexOf('\n', end);
  const joins = lead.trim() !== '' && end > range.to && text.startsWith(cont, end) && /\S/.test(text.slice(end + cont.length, nextEnd));
  const edit = joins ? { from: range.from, to: end + cont.length, insert: '' } : { from: lineStart, to: end, insert: '' };
  return range.from - edit.from <= QUOTE_CONTEXT && edit.to - range.to <= QUOTE_CONTEXT ? edit : null;
}

function referenceFindings(pc: PageContext, out: Finding[]): void {
  const map = pc.sourceMap;
  const defined = new Set(map.definitions.map((d) => d.normalizedLabel));
  if (pc.enabled('link/unused-definition')) {
    const used = new Set(map.links.filter((l) => l.label !== undefined).map((l) => l.label!));
    const seen = new Set<string>();
    for (const d of map.definitions) {
      // A repeated definition is unused: only the first one counts (CommonMark).
      const repeated = seen.has(d.normalizedLabel);
      seen.add(d.normalizedLabel);
      if (used.has(d.normalizedLabel) && !repeated) continue;
      const remove = removeDefinitionEdit(pc.text, d.range);
      out.push({
        rule: 'link/unused-definition',
        ...d.range,
        message: repeated
          ? `The link definition “[${d.label}]” repeats an earlier one, so it is never used.`
          : `The link definition “[${d.label}]” is not used on this page.`,
        fixes: remove ? [{ label: 'Remove definition', edits: [remove], autofix: false }] : [],
        actions: DEFAULT_ACTIONS,
      });
    }
  }
  if (!pc.enabled('link/undefined-reference')) return;
  const raw = pc.doc.raw ?? [];
  const inRaw = (from: number, to: number) => raw.some((r) => r.range.from < to && from < r.range.to);
  const text = pc.text;
  /** Scans one text block; `itemStart`: the block is the first paragraph of a list item (`[ ]`/`[x]` checkbox position). */
  const scan = (block: Nodes, itemStart: boolean): void => {
    const from = block.position?.start.offset;
    const to = block.position?.end.offset;
    if (from === undefined || to === undefined || !('children' in block)) return;
    const chars = text.slice(from, to).split('');
    const mask = (n: Nodes): void => {
      if (MASK.has(n.type)) {
        const a = n.position?.start.offset;
        const b = n.position?.end.offset;
        const fill = n.type === 'link' || n.type === 'linkReference' ? LINK_MASK : ' ';
        if (a !== undefined && b !== undefined) for (let i = a; i < b; i++) if (chars[i - from] !== '\n') chars[i - from] = fill;
        return;
      }
      if ('children' in n) for (const c of n.children as Nodes[]) mask(c);
    };
    for (const c of block.children as Nodes[]) mask(c);
    const masked = chars.join('');
    UNDEFINED_REF.lastIndex = 0;
    for (let m = UNDEFINED_REF.exec(masked); m; m = UNDEFINED_REF.exec(masked)) {
      const first = m[1]!;
      // A task-list checkbox (`- [x][ref]`, `- [ ][ref]`) or brackets around a link (`[[text](url)][ref]`) are not
      // link text: look again from the second bracket pair, which may be a reference of its own.
      if ((itemStart && m.index === 0 && CHECKBOX.test(first)) || first.includes(LINK_MASK)) {
        UNDEFINED_REF.lastIndex = m.index + first.length + 2;
        continue;
      }
      // Escaped brackets, and indexing written as text (`matrix[i][j]`) rather than a link.
      if (m.index > 0 && (masked[m.index - 1] === '\\' || WORD_BEFORE.test(masked[m.index - 1]!))) continue;
      const start = from + m.index;
      const end = start + m[0].length;
      // The source of both bracket pairs (masking keeps offsets). A label holding code, HTML, an image or a link is no
      // link label; masked link text (`[`code`][ref]`, an image) is fine and shown as written.
      const firstSource = text.slice(start + 1, start + 1 + first.length);
      const labelSource = text.slice(start + first.length + 3, end - 1);
      if (labelSource !== m[2]) continue;
      const label = labelSource.trim() === '' ? firstSource : labelSource;
      if (first.startsWith('^') || label.startsWith('^') || label.startsWith('!')) continue;
      if (inRaw(start, end) || defined.has(normalizeLabel(label))) continue;
      out.push({
        rule: 'link/undefined-reference',
        from: start,
        to: end,
        message: `The reference “[${label}]” has no link definition, so it shows as plain text.`,
        actions: DEFAULT_ACTIONS,
      });
    }
  };
  const visit = (n: Nodes, itemStart: boolean): void => {
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'tableCell') {
      scan(n, itemStart);
      return;
    }
    if (n.type === 'code' || n.type === 'math' || n.type === 'html' || n.type === 'yaml') return;
    if ('children' in n) (n.children as Nodes[]).forEach((c, i) => visit(c, n.type === 'listItem' && i === 0));
  };
  visit(pc.doc.mdast, false);
}
