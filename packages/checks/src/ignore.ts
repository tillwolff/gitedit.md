import type { Nodes } from 'mdast';
import type { ParsedDocument } from '@gitedit/markdown';
import type { Range } from '@gitedit/markdown';

/**
 * Inline exceptions (FR-CHECK-19): `<!-- gitedit-ignore -->` … `<!-- gitedit-ignore-end -->` regions in HTML
 * comments. The opening comment may name what to ignore: categories (`spelling`, `links`, …), rule ids
 * (`spelling/repeated-word`) or rule-id prefixes (`link`, `a11y`), separated by spaces or commas. Without names
 * every rule is ignored. A region without an end comment runs to the end of the page. Comments inside code are
 * not comments, so only HTML nodes of the parsed document count.
 */
export interface IgnoreRegion {
  readonly range: Range;
  /** Lower-cased targets; `null` = every rule. */
  readonly targets: readonly string[] | null;
}

const OPEN_RE = /<!--\s*gitedit-ignore(?![-\w])([^>]*?)\s*-->/g;
const END_RE = /<!--\s*gitedit-ignore-end\s*-->/g;

interface Marker {
  readonly at: number;
  readonly end: number;
  readonly kind: 'open' | 'end';
  readonly targets: readonly string[] | null;
}

/** The ignore regions of a page in document order. */
export function findIgnoreRegions(doc: ParsedDocument): IgnoreRegion[] {
  if (doc.text.indexOf('gitedit-ignore') < 0) return [];
  const markers: Marker[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'html') {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return;
      const source = doc.text.slice(from, to);
      if (source.indexOf('gitedit-ignore') < 0) return;
      OPEN_RE.lastIndex = 0;
      for (let m = OPEN_RE.exec(source); m; m = OPEN_RE.exec(source)) {
        const names = m[1]!
          .split(/[\s,]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        markers.push({ at: from + m.index, end: from + m.index + m[0].length, kind: 'open', targets: names.length > 0 ? names : null });
      }
      END_RE.lastIndex = 0;
      for (let m = END_RE.exec(source); m; m = END_RE.exec(source))
        markers.push({ at: from + m.index, end: from + m.index + m[0].length, kind: 'end', targets: null });
      return;
    }
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'math' || node.type === 'inlineMath' || node.type === 'yaml') return;
    if ('children' in node) for (const c of node.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  markers.sort((a, b) => a.at - b.at);
  const out: IgnoreRegion[] = [];
  let open: Marker | null = null;
  for (const m of markers) {
    if (m.kind === 'open') {
      if (open) out.push({ range: { from: open.at, to: m.at }, targets: open.targets });
      open = m;
    } else if (open) {
      out.push({ range: { from: open.at, to: m.end }, targets: open.targets });
      open = null;
    }
  }
  if (open) out.push({ range: { from: open.at, to: doc.text.length }, targets: open.targets });
  return out;
}

/** Whether a region's targets cover a rule (by id, id prefix before `/`, or category). */
export function regionCovers(region: IgnoreRegion, rule: string, category: string): boolean {
  if (region.targets === null) return true;
  const prefix = rule.slice(0, rule.indexOf('/'));
  return region.targets.some((t) => t === rule || t === prefix || t === category || t === 'all');
}
