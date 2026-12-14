import type { AlertType } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';
import type { Element, ElementContent, Nodes as HastNodes, Parents, Root as HastRoot } from 'hast';
import { transformAlert } from './alerts';
import { PLACEHOLDER_CHAR, type Placeholder } from './convert';
import { replaceEmoji } from './emoji';
import { plainCodeHtml, type ShikiHighlighter } from './highlight';
import { defaultClassifyLink, resolveAssetSrc, rewriteSrcset } from './links';
import { mathErrorMessage } from './math';
import type { HeadingInfo, Plan } from './plan';
import type { CodeHighlighter, MathRenderer, RenderDiagnostic, RenderedLinkKind, RendererExtension, RenderHooks } from './types';

/**
 * Trusted transforms after sanitizing (IMPLEMENTATION 3.5): heading anchors, alerts, emoji, KaTeX, Shiki, code label +
 * copy button, link classification, asset URLs and `data-src-from/to` offsets. Offsets and Mermaid lines are written
 * **relative to the unit** (`data-src-from="@12"`) so cached HTML stays valid when the block moves; the pipeline makes
 * them absolute when it assembles the result.
 */
export interface CachedLink {
  readonly href: string;
  readonly kind: RenderedLinkKind;
  readonly target: string | null;
}

export interface RelDiagnostic {
  readonly severity: RenderDiagnostic['severity'];
  readonly code: RenderDiagnostic['code'];
  readonly message: string;
  readonly relFrom: number;
  readonly relTo: number;
  readonly relLine?: number;
  /** Segment the relative values refer to (footnotes section), else the unit. */
  readonly seg?: number;
}

export interface TransformContext {
  readonly path: RelPath;
  readonly rev: string | null;
  readonly hooks: RenderHooks;
  readonly plan: Plan;
  readonly math: MathRenderer;
  readonly code: CodeHighlighter | undefined;
  readonly extensions: readonly RendererExtension[];
  readonly nonce: string;
  readonly placeholders: readonly Placeholder[];
  readonly unitFrom: number;
  readonly unitTo: number;
  readonly unitLine: number;
  /** Offset segments of the unit (see `Unit.segments`). */
  readonly segments?: readonly { readonly from: number; readonly to: number; readonly line: number }[];
  readonly alertType?: AlertType;
  readonly links: CachedLink[];
  readonly diagnostics: RelDiagnostic[];
  /** Relative line of the first Mermaid fence when the unit is a top-level Mermaid block. */
  mermaid?: { source: string; relLine: number };
  /** Set when part of the unit fell back for a reason that may pass (a code grammar that did not load): not cached. */
  incomplete?: boolean;
}

const OFFSET_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'pre', 'table', 'tr', 'hr', 'dl', 'details', 'section']);
const DIR_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote']);
const NO_EMOJI = new Set(['code', 'pre', 'kbd', 'samp', 'tt', 'var']);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
/** hast names of `REMOTE_SRC_ATTR` / `REMOTE_SRCSET_ATTR` (`links.ts`). */
const REMOTE_SRC_PROP = 'dataRemoteSrc';
const REMOTE_SRCSET_PROP = 'dataRemoteSrcset';

const LINK_ICON =
  '<svg class="ge-anchor__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';
const COPY_ICON =
  '<svg class="ge-code__copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

export const MERMAID_CAPTION = 'mermaid · drag to pan · Ctrl + scroll to zoom';

function raw(value: string): ElementContent {
  return { type: 'raw', value };
}

function el(tagName: string, properties: Element['properties'], children: ElementContent[] = []): Element {
  return { type: 'element', tagName, properties, children };
}

/** Offset base for `offset`: the unit, or the segment (footnote definition) containing it. */
function base(ctx: TransformContext, offset: number | undefined): { seg: number | null; from: number; line: number } | null {
  if (offset === undefined) return null;
  if (ctx.segments) {
    const i = ctx.segments.findIndex((s) => offset >= s.from && offset <= s.to);
    return i < 0 ? null : { seg: i, from: ctx.segments[i]!.from, line: ctx.segments[i]!.line };
  }
  return offset < ctx.unitFrom || offset > ctx.unitTo ? null : { seg: null, from: ctx.unitFrom, line: ctx.unitLine };
}

/** Relative marker for cached HTML: `@12` (unit) or `@d2:12` (segment 2). */
function mark(seg: number | null, value: number): string {
  return seg === null ? `@${value}` : `@d${seg}:${value}`;
}

function setOffsets(ctx: TransformContext, node: Element, position: HastNodes['position'] | Placeholder['node']['position']): void {
  const start = position?.start.offset;
  const end = position?.end.offset;
  const b = base(ctx, start);
  if (!b || end === undefined || start === undefined) return;
  node.properties['dataSrcFrom'] = mark(b.seg, start - b.from);
  node.properties['dataSrcTo'] = mark(b.seg, end - b.from);
}

function placeholderIndex(ctx: TransformContext, node: Element): number | null {
  if (node.children.length !== 1) return null;
  const only = node.children[0]!;
  if (only.type !== 'text' || only.value.charAt(0) !== PLACEHOLDER_CHAR) return null;
  const m = /^\uE000([^:]+):(\d+)\uE000$/.exec(only.value);
  if (!m || m[1] !== ctx.nonce) return null;
  const index = Number(m[2]);
  return index < ctx.placeholders.length ? index : null;
}

function diag(
  ctx: TransformContext,
  d: Omit<RelDiagnostic, 'relFrom' | 'relTo' | 'relLine' | 'seg'>,
  position: Placeholder['node']['position'] | HastNodes['position'],
): void {
  const start = position?.start.offset;
  const b = base(ctx, start) ?? { seg: null, from: ctx.unitFrom, line: ctx.unitLine };
  const relFrom = start === undefined ? 0 : start - b.from;
  const relTo = position?.end.offset === undefined ? relFrom : position.end.offset - b.from;
  const line = position?.start.line;
  const seg = b.seg === null ? {} : { seg: b.seg };
  ctx.diagnostics.push(line === undefined ? { ...d, relFrom, relTo, ...seg } : { ...d, relFrom, relTo, relLine: line - b.line, ...seg });
}

function classify(ctx: TransformContext, href: string): { kind: RenderedLinkKind; target: string | null } {
  let c = ctx.plan.links.get(href);
  if (!c) {
    c = href.startsWith('#') ? defaultClassifyLink(ctx.path, href) : ctx.hooks.classifyLink(ctx.path, href);
    ctx.plan.links.set(href, c);
  }
  return c;
}

function asset(ctx: TransformContext, src: string) {
  if (!ctx.plan.assets.has(src)) ctx.plan.assets.set(src, resolveAssetSrc(ctx.hooks, ctx.path, ctx.rev, src));
  return ctx.plan.assets.get(src) ?? null;
}

function transformLink(ctx: TransformContext, node: Element): boolean {
  const props = node.properties;
  let href = typeof props['href'] === 'string' ? props['href'] : undefined;
  if (href === undefined) return props['id'] === undefined && props['name'] === undefined;
  // Our own heading permalinks are chrome, not document links.
  if (Array.isArray(props['className']) && props['className'].includes('ge-anchor')) return false;
  // Footnote links point at the real (prefixed) ids, so they also work without script (export).
  if ((props['dataFootnoteRef'] !== undefined || props['dataFootnoteBackref'] !== undefined) && href.startsWith('#') && !href.startsWith('#user-content-')) {
    href = `#user-content-${href.slice(1)}`;
    props['href'] = href;
  }
  const c = classify(ctx, href);
  props['dataLinkKind'] = c.kind;
  if (c.target !== null) props['dataLinkTarget'] = c.target;
  if (c.kind === 'external') props['rel'] = ['noopener', 'noreferrer', 'nofollow'];
  if (c.kind === 'broken')
    diag(ctx, { severity: 'warning', code: 'broken-link', message: `The link target "${safeDecode(href)}" does not exist.` }, node.position);
  ctx.links.push({ href, kind: c.kind, target: c.target });
  return false;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function transformImage(ctx: TransformContext, node: Element): void {
  const props = node.properties;
  const src = typeof props['src'] === 'string' ? props['src'] : undefined;
  if (src !== undefined) {
    const resolved = asset(ctx, src);
    const path = resolved?.path ?? null;
    if (resolved && path === null) {
      // An image from another website (Q-28, NFR-08): its URL never sits in `src`, so this HTML cannot make a request
      // by itself. The DOM commit gives it back (`load`) or shows a placeholder until the user presses it
      // (`click-to-load`, `dom/remote-images.ts`).
      delete props['src'];
      props[REMOTE_SRC_PROP] = resolved.url;
    } else if (resolved && path !== null) {
      props['src'] = resolved.url;
      props['dataAssetPath'] = path;
      // Plain `.drawio` files are not images; the diagram viewer mounts on `data-drawio` (FR-MD-08, later).
      if (/\.drawio$/i.test(path)) props['dataDrawio'] = path;
    } else {
      delete props['src'];
      diag(ctx, { severity: 'warning', code: 'missing-image', message: `The image "${safeDecode(src)}" cannot be shown.` }, node.position);
    }
  }
  props['loading'] = 'lazy';
  props['decoding'] = 'async';
}

function transformSource(ctx: TransformContext, node: Element): void {
  const srcset = node.properties['srcSet'];
  const value = Array.isArray(srcset) ? srcset.join(', ') : typeof srcset === 'string' ? srcset : undefined;
  if (value === undefined) return;
  let remote = false;
  const next = rewriteSrcset(value, (url) => {
    const resolved = asset(ctx, url);
    if (resolved && resolved.path === null) remote = true;
    return resolved?.url ?? null;
  });
  delete node.properties['srcSet'];
  if (next === '') return;
  // A `<picture>` source with an image from another website waits like an `<img>` does (Q-28).
  if (remote) node.properties[REMOTE_SRCSET_PROP] = next;
  else node.properties['srcSet'] = next;
}

function transformHeading(ctx: TransformContext, node: Element): void {
  const offset = node.position?.start.offset;
  const info: HeadingInfo | undefined = offset === undefined ? undefined : ctx.plan.headings.get(offset);
  if (!info) return;
  node.properties['id'] = `user-content-${info.slug}`;
  node.children.push(
    el(
      'a',
      { className: ['ge-anchor', 'anchor'], href: `#${info.slug}`, ariaLabel: `Permalink: ${info.text}`, dataLinkKind: 'anchor', dataLinkTarget: info.slug },
      [raw(LINK_ICON)],
    ),
  );
}

const CLOBBERED = ['id', 'name', 'ariaDescribedBy', 'ariaLabelledBy'] as const;
const DOUBLE_PREFIX = /^(?:user-content-){2,}/;

/** `user-content-` exactly once, also when the author already wrote it (`<a name="user-content-x">`). */
function onceClobbered(node: Element): void {
  const props = node.properties as Record<string, unknown>;
  for (const key of CLOBBERED) {
    const v = props[key];
    if (typeof v === 'string') {
      if (DOUBLE_PREFIX.test(v)) props[key] = v.replace(DOUBLE_PREFIX, 'user-content-');
    } else if (Array.isArray(v)) {
      props[key] = v.map((x) => (typeof x === 'string' ? x.replace(DOUBLE_PREFIX, 'user-content-') : x));
    }
  }
}

interface PendingPlaceholder {
  readonly parent: Parents;
  readonly index: number;
  readonly ph: Placeholder;
}

function walk(ctx: TransformContext, parent: Parents, emoji: boolean, pending: PendingPlaceholder[]): void {
  const children = parent.children;
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    if (node.type === 'text') {
      if (emoji) node.value = replaceEmoji(node.value);
      continue;
    }
    if (node.type !== 'element') continue;
    const ph = placeholderIndex(ctx, node);
    if (ph !== null) {
      pending.push({ parent, index: i, ph: ctx.placeholders[ph]! });
      continue;
    }
    const tag = node.tagName;
    onceClobbered(node);
    if (tag === 'a' && transformLink(ctx, node)) {
      // An `<a>` without href, id or name (e.g. its `javascript:` URL was removed): keep only the text, like GitHub.
      children.splice(i, 1, ...node.children);
      i--;
      continue;
    }
    if (tag === 'img') transformImage(ctx, node);
    else if (tag === 'source') transformSource(ctx, node);
    else if (tag === 'input' && node.properties['type'] === 'checkbox')
      node.properties['ariaLabel'] = node.properties['checked'] ? 'Completed task' : 'Incomplete task';
    if (HEADINGS.has(tag)) transformHeading(ctx, node);
    if (DIR_TAGS.has(tag) && node.properties['dir'] === undefined) node.properties['dir'] = 'auto';
    if (OFFSET_TAGS.has(tag)) setOffsets(ctx, node, node.position);
    walk(ctx, node, emoji && !NO_EMOJI.has(tag), pending);
  }
}

/**
 * MathJax's rendering of a formula KaTeX rejected (F26, `MathRenderer.renderFallback`), or `null` when there is no
 * fallback or MathJax rejects it too (the caller then shows KaTeX's error, which names the problem more precisely).
 */
async function mathFallback(ctx: TransformContext, tex: string, display: boolean): Promise<string | null> {
  if (!ctx.math.renderFallback) return null;
  try {
    return await ctx.math.renderFallback(tex, display);
  } catch {
    return null;
  }
}

async function renderPlaceholder(ctx: TransformContext, ph: Placeholder): Promise<Element> {
  switch (ph.kind) {
    case 'math-inline': {
      const node = await (async () => {
        try {
          return el('span', { className: ['ge-math', 'ge-math--inline'] }, [raw(ctx.math.renderInline(ph.value))]);
        } catch (err) {
          const fallback = await mathFallback(ctx, ph.value, false);
          if (fallback !== null) return el('span', { className: ['ge-math', 'ge-math--inline'] }, [raw(fallback)]);
          const message = mathErrorMessage(err);
          diag(ctx, { severity: 'error', code: 'math-syntax', message }, ph.node.position);
          return el('code', { className: ['ge-math-error'], title: `Math error: ${message}`, dataMathError: message }, [
            { type: 'text', value: `$${ph.value}$` },
          ]);
        }
      })();
      // Like display math: a formula's shown text is not its Markdown, so Read places a selection in it by these
      // offsets (the whole `$...$`; FR-AI-44).
      setOffsets(ctx, node, ph.node.position);
      return node;
    }
    case 'math-display': {
      const node = await (async () => {
        try {
          return el('div', { className: ['ge-math', 'ge-math--display'] }, [raw(ctx.math.renderDisplay(ph.value))]);
        } catch (err) {
          const fallback = await mathFallback(ctx, ph.value, true);
          if (fallback !== null) return el('div', { className: ['ge-math', 'ge-math--display'] }, [raw(fallback)]);
          const message = mathErrorMessage(err);
          diag(ctx, { severity: 'error', code: 'math-syntax', message }, ph.node.position);
          return el('div', { className: ['ge-math', 'ge-math--error'], dataMathError: message }, [
            el('pre', {}, [el('code', {}, [{ type: 'text', value: ph.value }])]),
            el('p', { className: ['ge-math__message'] }, [{ type: 'text', value: `Math error: ${message}` }]),
          ]);
        }
      })();
      setOffsets(ctx, node, ph.node.position);
      return node;
    }
    case 'mermaid': {
      const b = base(ctx, ph.node.position?.start.offset) ?? { seg: null, from: ctx.unitFrom, line: ctx.unitLine };
      const relLine = (ph.node.position?.start.line ?? b.line) + 1 - b.line;
      if (b.seg === null) ctx.mermaid ??= { source: ph.value, relLine };
      const figure = el('figure', { className: ['ge-mermaid'], ariaLabel: 'Mermaid diagram', dataMermaid: '', dataLine: mark(b.seg, relLine) }, [
        el('pre', { className: ['ge-mermaid__source'] }, [el('code', { className: ['language-mermaid'] }, [{ type: 'text', value: ph.value }])]),
        el('figcaption', { className: ['ge-mermaid__caption'] }, [{ type: 'text', value: MERMAID_CAPTION }]),
      ]);
      setOffsets(ctx, figure, ph.node.position);
      return figure;
    }
    case 'fence': {
      for (const ext of ctx.extensions) {
        const fence = ph.lang ? ext.fences?.[ph.lang] : undefined;
        if (!fence) continue;
        const out = await fence(ph.value, { lang: ph.lang!, info: ph.info });
        if (out) {
          const node = el('div', { className: ['ge-fence', `ge-fence--${ph.lang}`], dataExtension: ext.name }, [raw(out.html)]);
          setOffsets(ctx, node, ph.node.position);
          return node;
        }
      }
      return renderCode(ctx, ph);
    }
    case 'code':
      return renderCode(ctx, ph);
  }
}

async function renderCode(ctx: TransformContext, ph: Placeholder): Promise<Element> {
  const label = ph.info ? (ph.info.trim().split(/\s+/)[0] ?? '') : '';
  let html: string;
  const resolver = ctx.code as Partial<ShikiHighlighter> | undefined;
  const known = !ph.lang || !resolver?.resolveLanguage ? true : resolver.resolveLanguage(ph.lang) !== null || /^(text|txt|plain|plaintext|none)$/.test(ph.lang);
  if (ph.lang && !known) diag(ctx, { severity: 'info', code: 'unknown-language', message: `No syntax highlighting for "${label}".` }, ph.node.position);
  try {
    html = ctx.code ? await ctx.code.highlight(ph.value, ph.lang) : plainCodeHtml(ph.value);
  } catch {
    // Its grammar did not load (offline): plain now, highlighted once it loads, so the block is not cached.
    html = plainCodeHtml(ph.value);
    ctx.incomplete = true;
  }
  const header = el('div', { className: ['ge-code__header'] }, [
    el('span', { className: ['ge-code__lang'] }, label ? [{ type: 'text', value: label }] : []),
    el('button', { type: 'button', className: ['ge-code__copy'], ariaLabel: 'Copy code', dataHint: 'Press to copy the code' }, [
      raw(COPY_ICON),
      el('span', { className: ['ge-code__copy-label'] }, [{ type: 'text', value: 'Copy' }]),
    ]),
  ]);
  const node = el('div', label ? { className: ['ge-code'], dataLang: label } : { className: ['ge-code'] }, [header, raw(html)]);
  setOffsets(ctx, node, ph.node.position);
  return node;
}

export async function transformUnit(tree: HastRoot, ctx: TransformContext): Promise<void> {
  if (ctx.alertType) transformAlert(tree, ctx.alertType);
  const pending: PendingPlaceholder[] = [];
  walk(ctx, tree, true, pending);
  // Alerts: the wrapper div is new (no offsets yet).
  for (const child of tree.children) {
    if (child.type === 'element' && child.tagName === 'div' && child.properties['role'] === 'note') setOffsets(ctx, child, child.position);
  }
  const rendered = await Promise.all(pending.map((p) => renderPlaceholder(ctx, p.ph)));
  // Replace from the end so indices stay valid within the same parent.
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i]!;
    p.parent.children[p.index] = rendered[i]!;
  }
  for (const ext of ctx.extensions) ext.transform?.(tree, { path: ctx.path, rev: ctx.rev });
}
