/**
 * A tiny fixture renderer for the mock services: `@gitedit/markdown` parse → mdast-util-to-hast → HTML per block.
 * NOT the real pipeline (no sanitizing, no Shiki/KaTeX, no link classification) — fixtures are trusted. The real
 * pipeline is `@gitedit/render` in the markdown worker. git's conflict regions show as the pipeline shows them (the
 * checks' `scanConflicts`, render's `conflictHtml`; FR-GIT-03, FR-GIT-07).
 */
import GithubSlugger from 'github-slugger';
import { toHast } from 'mdast-util-to-hast';
import { toHtml } from 'hast-util-to-html';
import type { Root as HastRoot, RootContent as HastContent } from 'hast';
import type { Root, RootContent, PhrasingContent } from 'mdast';
import { scanConflicts } from '@gitedit/checks';
import { parse } from '@gitedit/markdown';
import {
  conflictHtml,
  insideConflict,
  parseAroundConflicts,
  shownConflicts,
  type ConflictNote,
  type FrontMatterView,
  type OutlineItem,
  type PropertyView,
  type RenderedBlock,
  type RenderResult,
} from '@gitedit/render';

function plainText(nodes: readonly (RootContent | PhrasingContent)[]): string {
  let s = '';
  for (const n of nodes) {
    if ('value' in n && typeof n.value === 'string' && n.type !== 'html') s += n.value;
    else if ('children' in n) s += plainText(n.children as (RootContent | PhrasingContent)[]);
  }
  return s;
}

function propertyView(key: string, value: unknown): PropertyView {
  if (Array.isArray(value)) return { key, value, kind: 'list', display: value.map(String).join(', ') };
  if (value === null || value === undefined) return { key, value: null, kind: 'null', display: '' };
  if (typeof value === 'number') return { key, value, kind: 'number', display: String(value) };
  if (typeof value === 'boolean') return { key, value, kind: 'boolean', display: value ? 'true' : 'false' };
  if (typeof value === 'object') return { key, value, kind: 'object', display: JSON.stringify(value) };
  const s = String(value);
  return { key, value, kind: /^\d{4}-\d{2}-\d{2}$/.test(s) ? 'date' : 'string', display: s };
}

const ALERT_TITLES: Record<string, string> = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

/**
 * `note`: what a conflict region's note says (`old` for a version in History: no way to choose there).
 * `markerSize`: the page's `conflict-marker-size` when `.gitattributes` sets one (as the real render request carries it);
 * `conflicted`: git reports the file as conflicted, so its lone or unclosed marker lines are git's too (FR-GIT-03).
 */
export function renderMock(path: string, text: string, note: ConflictNote = 'page', markerSize?: number, conflicted = false): RenderResult {
  const started = Date.now();
  const page = parse(text);
  const regions = shownConflicts(page, scanConflicts(text, markerSize, { conflicted }));
  const doc = parseAroundConflicts(page, regions);
  const slugger = new GithubSlugger();
  const outline: OutlineItem[] = [];
  let title: string | null = null;

  // Heading ids first (whole document, GitHub duplicate suffixes).
  const ids = new Map<RootContent, string>();
  for (const b of doc.blocks) {
    if (b.node.type === 'heading') {
      const t = plainText(b.node.children);
      const id = slugger.slug(t);
      ids.set(b.node, id);
      if (b.node.depth === 1 && title === null) title = t;
      outline.push({ id, text: t, level: b.node.depth as OutlineItem['level'], from: b.range.from });
    }
  }

  const rootForHast: Root = { type: 'root', children: doc.mdast.children.filter((n) => n.type !== 'yaml') };
  const hast = toHast(rootForHast, { allowDangerousHtml: false }) as HastRoot;
  const byOffset = new Map<number, HastContent>();
  for (const child of hast.children) {
    const off = child.position?.start.offset;
    if (off !== undefined) byOffset.set(off, child);
  }

  const blocks: RenderedBlock[] = [];
  let pending = 0;
  const flushConflicts = (offset: number) => {
    for (; pending < regions.length && regions[pending]!.from <= offset; pending++) {
      const r = regions[pending]!;
      blocks.push({
        key: `conflict:${r.from}:${text.length}`,
        kind: 'conflict',
        from: r.from,
        to: r.to,
        html: conflictHtml(text, r, { note, offsets: 'absolute' }),
      });
    }
  };
  for (const b of doc.blocks) {
    if (b.kind === 'frontmatter' || regions.some((r) => insideConflict(r, b.range.from, b.range.to))) continue;
    flushConflicts(b.range.from);
    const key = `${b.kind}:${b.range.from}:${text.length}`;
    const h = byOffset.get(b.range.from);
    let html = h ? toHtml(h) : '';
    if (b.kind === 'heading') html = html.replace(/^<h(\d)>/, (_m, d) => `<h${d} id="${ids.get(b.node) ?? ''}">`);
    if (b.kind === 'alert' && b.alertType) {
      const label = ALERT_TITLES[b.alertType] ?? b.alertType;
      html = html
        .replace(
          /^<blockquote>\s*<p>\[!\w+\]\s*/i,
          `<div class="ge-alert ge-alert--${b.alertType.toLowerCase()}" role="note"><p class="ge-alert__title">${label}</p><p>`,
        )
        .replace(/<\/blockquote>$/, '</div>');
    }
    if (b.kind === 'mermaid' && b.node.type === 'code') {
      const line = (b.node.position?.start.line ?? 1) + 1;
      blocks.push({
        key,
        kind: 'mermaid',
        from: b.range.from,
        to: b.range.to,
        html: '<figure class="ge-mermaid" aria-label="Mermaid diagram"></figure>',
        mermaid: { source: b.node.value, startLine: line },
      });
      continue;
    }
    const block: RenderedBlock = b.alertType
      ? { key, kind: b.kind, from: b.range.from, to: b.range.to, html, alertType: b.alertType }
      : { key, kind: b.kind, from: b.range.from, to: b.range.to, html };
    blocks.push(block);
  }
  flushConflicts(Infinity);

  let frontMatter: FrontMatterView | null = null;
  if (doc.frontMatter) {
    const properties = Object.entries(doc.frontMatter.data ?? {}).map(([k, v]) => propertyView(k, v));
    frontMatter = { properties, pills: properties.filter((p) => p.key !== 'title' && p.key !== 'description'), error: doc.frontMatter.error ?? null };
    const fmTitle = doc.frontMatter.data?.['title'];
    if (typeof fmTitle === 'string') title = fmTitle;
  }

  return {
    path,
    title: title ?? path.split('/').pop()!.replace(/\.md$/i, ''),
    blocks,
    outline,
    frontMatter,
    links: [],
    diagnostics: [],
    durationMs: Date.now() - started,
  };
}

/** Page title by the FR-TREE-03 rule (front matter title → first H1 → file name). */
export function mockTitle(path: string, text: string): string {
  const doc = parse(text);
  const fm = doc.frontMatter?.data?.['title'];
  if (typeof fm === 'string') return fm;
  const h1 = doc.blocks.find((b) => b.node.type === 'heading' && b.node.depth === 1);
  if (h1 && h1.node.type === 'heading') return plainText(h1.node.children);
  return path.split('/').pop()!.replace(/\.md$/i, '');
}

/** Headings (level ≥ 2) with GitHub slugs, for quick open. */
export function mockHeadings(text: string): { text: string; anchor: string; level: number }[] {
  const doc = parse(text);
  const slugger = new GithubSlugger();
  const out: { text: string; anchor: string; level: number }[] = [];
  for (const b of doc.blocks) {
    if (b.node.type !== 'heading') continue;
    const t = plainText(b.node.children);
    const anchor = slugger.slug(t);
    if (b.node.depth >= 2) out.push({ text: t, anchor, level: b.node.depth });
  }
  return out;
}

export function mockDescription(text: string): string | null {
  const d = parse(text).frontMatter?.data?.['description'];
  return typeof d === 'string' ? d : null;
}

/** A small monochrome SVG standing in for the Mermaid sandbox (lists the node labels in a row). */
export function mockMermaidSvg(source: string): { svg: string; width: number; height: number; ariaLabel: string } {
  const labels = [...source.matchAll(/[[{(]([^\]})]+)[\]})]/g)].map((m) => m[1]!.trim());
  const unique = [...new Set(labels)].slice(0, 6);
  const w = 110;
  const width = Math.max(1, unique.length) * (w + 20);
  const nodes = unique
    .map((l, i) => {
      const x = i * (w + 20) + 1;
      const esc = l.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      return `<rect x="${x}" y="20" width="${w}" height="40" rx="8" fill="#FFFFFF" stroke="#0A0A0A" stroke-width="1.5"/><text x="${x + w / 2}" y="45" text-anchor="middle" font-family="Geist, system-ui, sans-serif" font-size="12.5" font-weight="500" fill="#0A0A0A">${esc}</text>`;
    })
    .join('');
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="80" viewBox="0 0 ${width} 80">${nodes}</svg>`,
    width,
    height: 80,
    ariaLabel: `Flowchart: ${unique.join(', then ')}.`,
  };
}
