import GithubSlugger from 'github-slugger';
import { headingSlugText, type AlertType, type BlockKind, type ParsedDocument } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';
import type { Definition, FootnoteDefinition, FootnoteReference, Heading, Nodes, RootContent } from 'mdast';
import { insideConflict, type ConflictNote, type ConflictRegion } from './conflicts';
import { replaceEmoji } from './emoji';
import { hashString } from './hash';
import { defaultClassifyLink, normalizeUri, resolveAssetSrc, type ResolvedAsset } from './links';
import { firstWord } from './convert';
import { GFM_TAGFILTER } from './sanitize';
import type { OutlineItem, RenderedLinkKind, RenderHooks } from './types';

/**
 * Document-wide pre-walk (cheap, runs on every render): render units, heading slugs (GitHub duplicate suffixes need the
 * whole document), footnote numbers, link classifications and asset URLs. Everything that influences a unit's HTML is
 * folded into its content key, so a cached unit can be reused exactly when its HTML would be the same (NFR-03).
 */
export const RENDER_VERSION = 'render-5';

export interface Unit {
  /** `conflict`: a region between the conflict markers, shown as its lines (`conflicts.ts`). */
  readonly kind: BlockKind | 'conflict';
  readonly nodes: readonly RootContent[];
  readonly from: number;
  readonly to: number;
  /** 1-based line of `from`. */
  readonly line: number;
  readonly hasHtml: boolean;
  readonly alertType?: AlertType;
  /** The synthetic footnotes section (GitHub renders definitions at the end, in reference order). */
  readonly footnotes?: { readonly refs: readonly FootnoteReference[]; readonly definitions: readonly FootnoteDefinition[] };
  /**
   * Offset bases inside the unit (the footnotes section: one per used definition, in document order). Offsets in
   * the cached HTML are relative to their segment, so the section stays cached when text between definitions changes.
   */
  readonly segments?: readonly { readonly from: number; readonly to: number; readonly line: number }[];
  /** The region of a `conflict` unit. */
  readonly conflict?: ConflictRegion;
  readonly contentKey: string;
  /** Unique within the result (`contentKey` plus `~n` for repeated identical blocks). */
  readonly key: string;
}

export interface HeadingInfo {
  readonly slug: string;
  /** Text for the anchor's aria-label and the outline (emoji substituted). */
  readonly text: string;
}

export interface Plan {
  readonly units: readonly Unit[];
  readonly outline: readonly OutlineItem[];
  readonly firstH1: string | null;
  /** Heading start offset → slug and text. */
  readonly headings: ReadonlyMap<number, HeadingInfo>;
  readonly footnoteNumbers: ReadonlyMap<FootnoteReference, { counter: number; reuse: number }>;
  readonly definitions: readonly Definition[];
  readonly links: Map<string, { kind: RenderedLinkKind; target: string | null }>;
  readonly assets: Map<string, ResolvedAsset>;
}

export interface PlanOptions {
  readonly path: RelPath;
  readonly rev: string | null;
  readonly hooks: RenderHooks;
  /** `name@version` of active extensions (part of every key). */
  readonly extensionsSig: string;
  readonly parserVersion: string;
  /**
   * Regions between the conflict markers shown as their lines (`conflicts.ts`): `doc` is the page parsed with them
   * blanked, `text` the page itself. Each region is one unit in its place; blocks inside it are dropped, and raw HTML
   * left open before it does not take in what follows it.
   */
  readonly conflicts?: { readonly regions: readonly ConflictRegion[]; readonly text: string; readonly note: ConflictNote };
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*?(\/?)>/g;
const URL_ATTR_RE = /\s(href|src|srcset)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

/** Open-minus-close count of non-void tags in raw HTML (comments ignored). Positive = leaves elements open. */
export function htmlBalance(html: string): number {
  const s = withoutComments(html);
  let depth = 0;
  for (const m of s.matchAll(TAG_RE)) {
    const name = m[2]!.toLowerCase();
    if (VOID.has(name) || m[3] === '/' || GFM_TAGFILTER.includes(name)) continue;
    depth += m[1] ? -1 : 1;
  }
  return depth;
}

/**
 * `html` without its complete `<!-- … -->` comments (an unclosed one stays), for counting tags; not a sanitizer. One
 * `indexOf` pass: the lazy regex `/<!--[\s\S]*?-->/g` takes quadratic time on many unclosed `<!--`.
 */
function withoutComments(html: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = html.indexOf('<!--', from);
    if (open < 0) break;
    const close = html.indexOf('-->', open + 4);
    if (close < 0) break;
    out += html.slice(from, open);
    from = close + 3;
  }
  return from === 0 ? html : out + html.slice(from);
}

/** Plain text of a heading for slugs: text, inline code and math values; alt text of images; no HTML. */
export function headingText(node: Nodes): string {
  let s = '';
  const walk = (n: Nodes): void => {
    if (n.type === 'text' || n.type === 'inlineCode' || (n.type as string) === 'inlineMath') s += (n as { value: string }).value;
    else if (n.type === 'image') s += n.alt ?? '';
    else if ('children' in n) for (const c of n.children) walk(c as Nodes);
  };
  walk(node);
  return s;
}

function normalizeLabel(id: string): string {
  return id.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function buildPlan(doc: ParsedDocument, o: PlanOptions): Plan {
  const text = doc.text;
  const slugger = new GithubSlugger();
  const headings = new Map<number, HeadingInfo>();
  const outline: OutlineItem[] = [];
  let firstH1: string | null = null;
  const footnoteNumbers = new Map<FootnoteReference, { counter: number; reuse: number }>();
  const footnoteOrder: string[] = [];
  const footnoteCounts = new Map<string, number>();
  const orderedRefs: FootnoteReference[] = [];
  const definitions: Definition[] = [];
  const definitionById = new Map<string, Definition>();
  const footnoteDefinitions: FootnoteDefinition[] = [];
  const links = new Map<string, { kind: RenderedLinkKind; target: string | null }>();
  const assets = new Map<string, ResolvedAsset>();

  // Definitions may sit anywhere (lists, quotes); collect them first so references in earlier blocks resolve.
  const collect = (n: Nodes): void => {
    if (n.type === 'definition') {
      definitions.push(n);
      const id = normalizeLabel(n.identifier);
      if (!definitionById.has(id)) definitionById.set(id, n);
    } else if (n.type === 'footnoteDefinition') footnoteDefinitions.push(n);
    if ('children' in n) for (const c of n.children) collect(c as Nodes);
  };
  for (const b of doc.blocks) collect(b.node as Nodes);

  // Heading slugs in source order and from the same text as the link checker, quick open and the editor
  // (`headingSlugText`: no image alt text), so an anchor that works there works here too; footnote definitions
  // count where they are written, though they render at the end.
  const slugAt = new Map<number, string>();
  const slugAll = (n: Nodes): void => {
    if (n.type === 'heading') {
      const from = n.position?.start.offset;
      if (from !== undefined) slugAt.set(from, slugger.slug(headingSlugText(n)));
      return;
    }
    if ('children' in n) for (const c of n.children) slugAll(c as Nodes);
  };
  slugAll(doc.mdast as Nodes);

  const classify = (href: string) => {
    let c = links.get(href);
    if (!c) {
      c = href.startsWith('#') ? defaultClassifyLink(o.path, href) : o.hooks.classifyLink(o.path, href);
      links.set(href, c);
    }
    return c;
  };
  const asset = (src: string) => {
    if (!assets.has(src)) assets.set(src, resolveAssetSrc(o.hooks, o.path, o.rev, src));
    return assets.get(src) ?? null;
  };

  /** Walks a unit's nodes: collects everything that changes its HTML into `sig`. */
  const sign = (n: Nodes, sig: string[], inFootnoteDef: boolean): void => {
    switch (n.type) {
      case 'heading': {
        const raw = headingText(n);
        const at = n.position?.start.offset;
        const slug = (at !== undefined ? slugAt.get(at) : undefined) ?? slugger.slug(headingSlugText(n as Heading));
        const shown = replaceEmoji(raw);
        const from = n.position?.start.offset;
        if (from !== undefined) headings.set(from, { slug, text: shown });
        sig.push(`H${slug}`);
        if (!inFootnoteDef && from !== undefined) {
          outline.push({ id: slug, text: shown, level: (n as Heading).depth, from });
          if ((n as Heading).depth === 1 && firstH1 === null) firstH1 = shown;
        }
        break;
      }
      case 'link': {
        const href = normalizeUri(n.url);
        const c = classify(href);
        sig.push(`L${href}\u0001${c.kind}\u0001${c.target ?? ''}`);
        break;
      }
      case 'image': {
        const src = normalizeUri(n.url);
        sig.push(`I${src}\u0001${asset(src)?.url ?? ''}`);
        break;
      }
      case 'linkReference':
      case 'imageReference': {
        const def = definitionById.get(normalizeLabel(n.identifier));
        if (def) {
          const url = normalizeUri(def.url);
          const resolved = n.type === 'linkReference' ? JSON.stringify(classify(url)) : (asset(url)?.url ?? '');
          sig.push(`R${n.identifier}\u0001${def.url}\u0001${def.title ?? ''}\u0001${resolved}`);
        } else sig.push(`R${n.identifier}\u0001-`);
        break;
      }
      case 'footnoteReference': {
        if (inFootnoteDef) break;
        const id = String(n.identifier).toUpperCase();
        let index = footnoteOrder.indexOf(id);
        if (index < 0) index = footnoteOrder.push(id) - 1;
        const reuse = (footnoteCounts.get(id) ?? 0) + 1;
        footnoteCounts.set(id, reuse);
        footnoteNumbers.set(n, { counter: index + 1, reuse });
        orderedRefs.push(n);
        sig.push(`F${id}\u0001${index + 1}\u0001${reuse}`);
        break;
      }
      case 'html': {
        for (const m of n.value.matchAll(URL_ATTR_RE)) {
          const value = m[2]!.replace(/^["']|["']$/g, '');
          if (m[1]!.toLowerCase() === 'href') {
            const c = classify(value);
            sig.push(`L${value}\u0001${c.kind}\u0001${c.target ?? ''}`);
          } else {
            for (const part of value.split(',')) {
              const url = part.trim().split(/\s+/)[0];
              if (url) sig.push(`I${url}\u0001${asset(url)?.url ?? ''}`);
            }
          }
        }
        break;
      }
      case 'footnoteDefinition':
        // Rendered in the footnotes section, not in place.
        if (!inFootnoteDef) return;
        break;
      case 'code':
        sig.push(`C${firstWord(n.lang) ?? ''}`);
        break;
      default:
        break;
    }
    if ('children' in n) for (const c of n.children) sign(c as Nodes, sig, inFootnoteDef);
  };

  const units: Unit[] = [];
  const seen = new Map<string, number>();
  const base = `${RENDER_VERSION}\u0002${o.parserVersion}\u0002${o.extensionsSig}\u0002`;
  const pushUnit = (u: Omit<Unit, 'key' | 'contentKey'>, sig: string[]) => {
    // The footnotes section spans from the first to the last definition; its content is the definitions only (in sig).
    const slice = u.footnotes ? '' : text.slice(u.from, u.to);
    const contentKey = hashString(`${base}${u.kind}\u0002${slice}\u0002${sig.join('\u0003')}`);
    const n = (seen.get(contentKey) ?? 0) + 1;
    seen.set(contentKey, n);
    units.push({ ...u, contentKey, key: n === 1 ? contentKey : `${contentKey}~${n}` });
  };

  const regions = o.conflicts?.regions ?? [];
  let pending = 0;
  // The conflict regions that start before or at `offset`, each a unit of its own.
  const flushConflicts = (offset: number) => {
    for (; pending < regions.length && regions[pending]!.from <= offset; pending++) {
      const g = regions[pending]!;
      const markers = g.markers.others.map((m) => `${m.kind}:${m.line.from - g.from}:${m.line.to - g.from}`).join(',');
      const sig = [`K${o.conflicts!.text.slice(g.from, g.to)}`, `M${g.markers.first.to - g.from}:${markers}`, `N${o.conflicts!.note}`];
      pushUnit({ kind: 'conflict', nodes: [], from: g.from, to: g.to, line: g.line, hasHtml: false, conflict: g }, sig);
    }
  };

  const blocks = doc.blocks.filter(
    (b) =>
      b.kind !== 'frontmatter' &&
      b.node.type !== 'definition' &&
      b.node.type !== 'footnoteDefinition' &&
      b.node.type !== 'yaml' &&
      !regions.some((g) => insideConflict(g, b.range.from, b.range.to)),
  );
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    flushConflicts(b.range.from);
    const nodes: RootContent[] = [b.node];
    let to = b.range.to;
    let hasHtml = containsHtml(b.node as Nodes);
    // Raw HTML that leaves elements open (`<details>` ... blank line ... `</details>`) groups the following blocks
    // into one unit, so the HTML parser nests them the way GitHub does; not past a conflict region (a unit of its own).
    if (b.node.type === 'html') {
      let depth = htmlBalance(b.node.value);
      while (depth > 0 && i + 1 < blocks.length && (regions[pending]?.from ?? Infinity) > blocks[i + 1]!.range.from) {
        const next = blocks[i + 1]!;
        i++;
        nodes.push(next.node);
        to = next.range.to;
        if (containsHtml(next.node as Nodes)) {
          hasHtml = true;
          depth += htmlDepthOf(next.node as Nodes);
        }
      }
    }
    const sig: string[] = [];
    for (const n of nodes) sign(n as Nodes, sig, false);
    const line = b.node.position?.start.line ?? 1;
    const unit: Omit<Unit, 'key' | 'contentKey'> =
      b.kind === 'alert' && b.alertType && nodes.length === 1
        ? { kind: b.kind, nodes, from: b.range.from, to, line, hasHtml, alertType: b.alertType }
        : { kind: nodes.length > 1 ? 'html' : b.kind, nodes, from: b.range.from, to, line, hasHtml };
    pushUnit(unit, sig);
  }
  flushConflicts(Infinity);

  // Footnotes section: definitions in first-reference order (mdast-util-to-hast's footer), after the content.
  if (orderedRefs.length > 0) {
    const used = footnoteDefinitions.filter((d) => footnoteOrder.includes(String(d.identifier).toUpperCase()));
    if (used.length > 0) {
      const sig: string[] = [`O${footnoteOrder.map((id) => `${id}:${footnoteCounts.get(id)}`).join(',')}`];
      for (const d of used) sign(d, sig, true);
      const from = Math.min(...used.map((d) => d.position?.start.offset ?? text.length));
      const to = Math.max(...used.map((d) => d.position?.end.offset ?? text.length));
      const line = Math.min(...used.map((d) => d.position?.start.line ?? 1));
      const slices = used.map((d) => text.slice(d.position?.start.offset ?? 0, d.position?.end.offset ?? 0)).join('\u0004');
      sig.push(`S${slices}`);
      pushUnit(
        {
          kind: 'footnoteDefinition',
          nodes: [],
          from,
          to,
          line,
          hasHtml: used.some((d) => containsHtml(d)),
          footnotes: { refs: orderedRefs, definitions: footnoteDefinitions },
          segments: used.map((d) => ({ from: d.position?.start.offset ?? 0, to: d.position?.end.offset ?? 0, line: d.position?.start.line ?? 1 })),
        },
        sig,
      );
    }
  }

  return { units, outline, firstH1, headings, footnoteNumbers, definitions, links, assets };
}

function containsHtml(n: Nodes): boolean {
  if (n.type === 'html') return true;
  if ('children' in n) for (const c of n.children) if (containsHtml(c as Nodes)) return true;
  return false;
}

function htmlDepthOf(n: Nodes): number {
  if (n.type === 'html') return htmlBalance(n.value);
  let d = 0;
  if ('children' in n) for (const c of n.children) d += htmlDepthOf(c as Nodes);
  return d;
}
