import { parse, PARSER_VERSION, type ParsedDocument } from '@gitedit/markdown';
import { stem, throwIfAborted, toRelPath, type RelPath } from '@gitedit/platform';
import { toHtml } from 'hast-util-to-html';
import type { FootnoteReference, Paragraph, RootContent } from 'mdast';
import { conflictHtml, parseAroundConflicts, shownConflicts, type ConflictFinder, type ConflictNote, type ConflictRegion } from './conflicts';
import { convertUnit, type ConvertContext, type Placeholder } from './convert';
import { frontMatterView } from './frontmatter';
import { LruCache } from './hash';
import { createShikiHighlighter, type ShikiHighlighter } from './highlight';
import { createKatexRenderer } from './math';
import { buildPlan, type Plan, type Unit } from './plan';
import { transformUnit, type CachedLink, type RelDiagnostic, type TransformContext } from './transform';
import type {
  CodeHighlighter,
  MathRenderer,
  RenderDiagnostic,
  RenderedBlock,
  RenderedLink,
  RendererExtension,
  RenderHooks,
  RenderRequest,
  RenderResult,
} from './types';

/**
 * Worker-side renderer (DOM-free: this module must not touch `document`/`window`). Maintains the per-block cache
 * keyed by block hash; heading slugs are computed across the whole document (duplicate headings get `-1`, `-2`).
 *
 * Flow per render (IMPLEMENTATION 3.5, NFR-03): parse (or reuse `request.parsed`) → document pre-walk (units, slugs,
 * footnote numbers, link classes, asset URLs; see `plan.ts`) → for every unit whose content key is not cached:
 * mdast → hast → [raw] → tagfilter → sanitize → trusted transforms → HTML → cache → assemble (relative offsets made
 * absolute). Unchanged blocks cost a hash and a cache lookup.
 */
export interface PageRenderer {
  render(req: RenderRequest, o?: { signal?: AbortSignal }): Promise<RenderResult>;
  /** Renders a Markdown fragment (merge panes, diff cells, conflict regions). */
  renderFragment(markdown: string, context: { path: string; rev: string | null; theme: 'light' | 'dark' }): Promise<string>;
  /** Drops cached blocks (theme change, extension set change, link index change). */
  clearCache(): void;
  /**
   * Warms the worker before the first page (call when idle after start): Shiki core and the given grammars
   * (default: common documentation languages), KaTeX and the pipeline itself. The first real render then costs about
   * what a page switch costs (NFR-03).
   */
  prewarm(o?: { languages?: readonly string[] }): Promise<void>;
  /** Cache statistics of the last render (tests, benchmarks). */
  readonly stats: { readonly hits: number; readonly misses: number; readonly cached: number; readonly rendered: readonly string[] };
}

export interface PageRendererOptions {
  readonly hooks: RenderHooks;
  readonly math?: MathRenderer;
  /** Default: `createShikiHighlighter()` (monochrome palette, lazy grammars). Pass `null` for no highlighting. */
  readonly code?: CodeHighlighter | null;
  /** Max cached blocks (LRU). Default 5,000. */
  readonly cacheSize?: number;
  /** Built-in renderer extensions (FR-MD-12). */
  readonly extensions?: readonly RendererExtension[];
  /**
   * Finds git's conflict markers in a page (the app: the checks' `scanConflicts`). `render` then shows each region
   * between them as its lines, framed as the two versions, instead of as Markdown (`conflicts.ts`). Without it the
   * markers render as Markdown, like on GitHub.
   */
  readonly conflicts?: ConflictFinder;
}

/** The conflict regions of a render, the page's own text and what their note says. */
interface ShownConflicts {
  readonly regions: readonly ConflictRegion[];
  readonly text: string;
  readonly note: ConflictNote;
}

interface CachedBlock {
  readonly html: string;
  readonly links: readonly CachedLink[];
  readonly diagnostics: readonly RelDiagnostic[];
  readonly mermaid?: { readonly source: string; readonly relLine: number };
  readonly rawHtml: boolean;
  /** Rendered with a fallback that may pass (`TransformContext.incomplete`): never cached. */
  readonly incomplete?: boolean;
}

/** Relative offsets/lines in cached HTML: `@12` (unit base) or `@d2:12` (segment 2 base, footnotes section). */
const REL_ATTR = / data-(src-from|src-to|line)="@(?:d(\d+):)?(-?\d+)"/g;

function randomNonce(): string {
  const c = (globalThis as { crypto?: { getRandomValues?(a: Uint32Array): Uint32Array } }).crypto;
  if (c?.getRandomValues) {
    const a = c.getRandomValues(new Uint32Array(2));
    return a[0]!.toString(36) + a[1]!.toString(36);
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function now(): number {
  return globalThis.performance?.now() ?? Date.now();
}

export function createPageRenderer(options: PageRendererOptions): PageRenderer {
  const cache = new LruCache<string, CachedBlock>(options.cacheSize ?? 5000);
  const math = options.math ?? createKatexRenderer();
  const code: CodeHighlighter | undefined = options.code === null ? undefined : (options.code ?? createShikiHighlighter());
  const extensions = options.extensions ?? [];
  const extensionsSig = extensions.map((e) => `${e.name}@${e.version}`).join(',');
  const fenceLangs = new Set(extensions.flatMap((e) => Object.keys(e.fences ?? {}).map((k) => k.toLowerCase())));
  const stats = { hits: 0, misses: 0, cached: 0, rendered: [] as string[] };

  async function renderUnit(unit: Unit, plan: Plan, path: RelPath, rev: string | null, conflicts?: ShownConflicts): Promise<CachedBlock> {
    if (unit.conflict && conflicts) {
      return { html: conflictHtml(conflicts.text, unit.conflict, { note: conflicts.note, offsets: 'relative' }), links: [], diagnostics: [], rawHtml: false };
    }
    const nonce = randomNonce();
    const placeholders: Placeholder[] = [];
    const cctx: ConvertContext = { nonce, placeholders, footnoteNumbers: plan.footnoteNumbers, fenceLangs };
    let tree;
    if (unit.footnotes) {
      const refs: RootContent[] = unit.footnotes.refs.map((r: FootnoteReference) => ({ type: 'paragraph', children: [r] }) as Paragraph);
      tree = convertUnit([...refs, ...unit.footnotes.definitions], plan.definitions, cctx, { hasHtml: unit.hasHtml, footnotes: true });
    } else {
      tree = convertUnit(unit.nodes, plan.definitions, cctx, { hasHtml: unit.hasHtml });
    }
    const tctx: TransformContext = {
      path,
      rev,
      hooks: options.hooks,
      plan,
      math,
      code,
      extensions,
      nonce,
      placeholders,
      unitFrom: unit.from,
      unitTo: unit.to,
      unitLine: unit.line,
      ...(unit.segments ? { segments: unit.segments } : {}),
      ...(unit.alertType ? { alertType: unit.alertType } : {}),
      links: [],
      diagnostics: [],
    };
    await transformUnit(tree, tctx);
    const html = toHtml(tree, { allowDangerousHtml: true });
    const block: CachedBlock = {
      html,
      links: tctx.links,
      diagnostics: tctx.diagnostics,
      rawHtml: unit.hasHtml,
      ...(tctx.mermaid ? { mermaid: tctx.mermaid } : {}),
      ...(tctx.incomplete ? { incomplete: true } : {}),
    };
    return block;
  }

  async function renderDoc(doc: ParsedDocument, path: RelPath, rev: string | null, sourceOffsets: boolean, signal?: AbortSignal, conflicts?: ShownConflicts) {
    const plan = buildPlan(doc, {
      path,
      rev,
      hooks: options.hooks,
      extensionsSig,
      parserVersion: doc.parserVersion ?? PARSER_VERSION,
      ...(conflicts ? { conflicts } : {}),
    });
    if (code && 'load' in code) {
      const langs = new Set<string>();
      for (const u of plan.units) for (const n of u.nodes) collectLangs(n, langs);
      await (code as ShikiHighlighter).load([...langs]);
    }
    const blocks: RenderedBlock[] = [];
    const links: RenderedLink[] = [];
    const diagnostics: RenderDiagnostic[] = [];
    let hits = 0;
    let misses = 0;
    const rendered: string[] = [];
    for (const unit of plan.units) {
      throwIfAborted(signal);
      let cached = cache.get(unit.contentKey);
      if (cached) hits++;
      else {
        misses++;
        rendered.push(unit.key);
        cached = await renderUnit(unit, plan, path, rev, conflicts);
        if (!cached.incomplete) cache.set(unit.contentKey, cached);
      }
      const baseOf = (seg: string | undefined) => (seg === undefined ? unit : (unit.segments?.[Number(seg)] ?? unit));
      const html = cached.html.replace(REL_ATTR, (_m, attr: string, seg: string | undefined, n: string) =>
        attr === 'line' ? ` data-line="${baseOf(seg).line + Number(n)}"` : sourceOffsets ? ` data-${attr}="${baseOf(seg).from + Number(n)}"` : '',
      );
      const top =
        unit.kind === 'mermaid' && cached.mermaid ? { mermaid: { source: cached.mermaid.source, startLine: unit.line + cached.mermaid.relLine } } : {};
      blocks.push({
        key: unit.key,
        kind: unit.kind,
        from: unit.from,
        to: unit.to,
        html,
        line: unit.line,
        ...top,
        ...(unit.alertType ? { alertType: unit.alertType } : {}),
        ...(cached.rawHtml ? { rawHtml: true } : {}),
      });
      for (const l of cached.links) links.push({ href: l.href, kind: l.kind, target: l.target, blockKey: unit.key });
      for (const d of cached.diagnostics) {
        const b = d.seg === undefined ? unit : (unit.segments?.[d.seg] ?? unit);
        const base = { severity: d.severity, code: d.code, message: d.message, from: b.from + d.relFrom, to: b.from + d.relTo };
        diagnostics.push(d.relLine === undefined ? base : { ...base, line: b.line + d.relLine });
      }
    }
    stats.hits = hits;
    stats.misses = misses;
    stats.cached = cache.size;
    stats.rendered = rendered;
    return { plan, blocks, links, diagnostics };
  }

  return {
    stats,
    async render(req, o = {}) {
      const started = now();
      throwIfAborted(o.signal);
      const doc = req.parsed && req.parsed.text === req.text ? req.parsed : parse(req.text);
      const path = toRelPath(req.path);
      // git's conflict regions: the page parsed around them, each shown as its lines (`conflicts.ts`).
      const regions = options.conflicts ? shownConflicts(doc, options.conflicts(req.text, req.conflictMarkerSize, req.conflicted)) : [];
      const conflicts: ShownConflicts | undefined = regions.length > 0 ? { regions, text: req.text, note: req.rev === null ? 'page' : 'old' } : undefined;
      const shown = conflicts ? parseAroundConflicts(doc, regions) : doc;
      const { plan, blocks, links, diagnostics } = await renderDoc(shown, path, req.rev, req.sourceOffsets !== false, o.signal, conflicts);
      const fmTitle = doc.frontMatter?.data?.['title'];
      const title = typeof fmTitle === 'string' && fmTitle.trim() !== '' ? fmTitle : (plan.firstH1 ?? stem(path));
      return {
        path,
        title,
        blocks,
        outline: plan.outline,
        frontMatter: frontMatterView(doc.frontMatter),
        links,
        diagnostics,
        durationMs: now() - started,
      };
    },
    async renderFragment(markdown, context) {
      const { blocks } = await renderDoc(parse(markdown), toRelPath(context.path), context.rev, false);
      return blocks.map((b) => b.html).join('\n');
    },
    clearCache() {
      cache.clear();
    },
    async prewarm(o = {}) {
      const langs = o.languages ?? PREWARM_LANGUAGES;
      const sample = [
        '# Warm up',
        '',
        'Text with **bold**, a [link](a.md), :tada:, $x^2$ and a footnote[^1].',
        '',
        '> [!NOTE]',
        '> Note.',
        '',
        ...langs.flatMap((l) => ['```' + l, 'const a = "b" // c', '```', '']),
        '$$',
        '\\sum_{i=1}^n i',
        '$$',
        '',
        '[^1]: Footnote.',
      ].join('\n');
      const throwaway = createPageRenderer({ ...options, math, ...(code ? { code } : { code: null }), cacheSize: 50 });
      await throwaway.render({ path: toRelPath('prewarm.md'), text: sample, rev: null, theme: 'light' });
    },
  };
}

const PREWARM_LANGUAGES: readonly string[] = ['ts', 'js', 'bash', 'json', 'yaml', 'python'];

function collectLangs(n: RootContent, out: Set<string>): void {
  if (n.type === 'code' && n.lang) out.add(n.lang);
  if ('children' in n) for (const c of n.children) collectLangs(c as RootContent, out);
}

export { createKatexRenderer } from './math';
export { createShikiHighlighter } from './highlight';
