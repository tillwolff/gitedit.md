import { useEffect, useRef } from 'react';
import { isAllowedExternalUrl, resolveRelative } from '@gitedit/platform';
import type { AlertType } from '@gitedit/markdown';
import type { RenderedLinkKind, RenderResult } from '@gitedit/render';
import { commitBlocks, type CommitHandle, type RemoteImageGate } from '@gitedit/render/dom';
import { useServices } from '../services/context';
import type { AppServices, DiagramPreview, RepoPath } from '../services/types';
import { navigate } from '../router';
import { openDiagramViewer } from '../overlays/diagramStore';
import { warmDiagramEditorOnIntent } from '../diagrams/useWarmDiagramEditor';
import { PLACEHOLDER_IMAGE, PLAIN_DIAGRAM_HINT } from '../diagrams/plainDiagrams';
import { isPlainDiagramPath } from '../services/diagramRendering';
import { assetChanged } from '../services/assetVersions';
import { useRemoteImageGate } from './remoteImages';

/**
 * Rendered Markdown (FR-MD-01..10): commits the sanitized `RenderedBlock` HTML of a {@link RenderResult} with
 * `@gitedit/render/dom` `commitBlocks` — keyed per-block DOM reconciliation through the one `gitedit-html` Trusted
 * Types policy (NFR-07), viewport first (NFR-03). This component owns no other HTML sink.
 *
 * Behaviour wired here:
 * - Mermaid figures (FR-MD-04): SVG from `services.pages.renderMermaid` (sandbox on desktop), zoom toolbar, drag to
 *   pan, Ctrl/Cmd + wheel, pinch, fit to width, full screen (render's `mountMermaidFigure` / `attachDiagramZoom`).
 * - Code blocks (FR-MD-06): language label + Copy through `services.system.copyText`.
 * - Links (FR-MD-07): `#anchor` scrolls inside the page; everything else is classified by
 *   `services.pages.resolveLink`: pages and folders navigate in-app, external `https:`/`mailto:` links open in the
 *   system browser (`services.system.openExternal`), other files open on the File screen (diagrams in the diagram
 *   viewer; D-40), broken links do nothing.
 * - Images (FR-MD-08): the pipeline resolves them through the same asset scheme as `services.pages.assetUrl`.
 *   Images whose file changed while the window is open (a diagram saved here, FR-DIO-05; a file changed on disk or by
 *   git, FR-REPO-09) are re-pointed at their versioned URL (`pages.assetVersions`), so the page shows the new picture;
 *   with `viewDiagrams`, a click on a draw.io image opens the read-only diagram viewer
 *   (its "Edit diagram" leads on to the editor). Plain
 *   `.drawio` files show the picture from `diagrams.preview` (the hidden render instance, FR-DIO-06) with a hint.
 * - Images from other websites (Q-28, NFR-08): the page's {@link useRemoteImageGate} decides whether they load; with
 *   "Click to load" each waits behind a placeholder until pressed, and a changed setting or an image loaded in another
 *   view of the page applies at once.
 *
 * React must not render children into the container (commitBlocks owns it). `target` scrolls to an anchor or a
 * canonical offset once per new object, and again after a new result is committed until the user scrolls, clicks or
 * types (the page top, offset 0, only once); `onCommit` hands out the handle (scroll-spy, offsets, scroll sync).
 */
export interface RenderedProps {
  readonly result: RenderResult;
  /** Extra class on the `.ge-markdown` container (`ge-markdown--preview` for the Source split preview). */
  readonly className?: string;
  /** Page that links and relative images resolve against. Default: `result.path`. */
  readonly path?: RepoPath;
  /** Revision for image URLs (time travel); `null`/absent = working tree. */
  readonly rev?: string | null;
  /**
   * Scroll target, applied once per new object after the blocks are committed (again after a new result, until the user
   * scrolls; the page top only once).
   */
  readonly target?: { readonly anchor?: string; readonly topOffset?: number } | null;
  /** After every commit. */
  readonly onCommit?: (handle: CommitHandle, container: HTMLElement) => void;
  /** After an in-page anchor scroll (outline highlight). */
  readonly onAnchor?: (id: string) => void;
  /** A click on an embedded draw.io diagram opens the read-only diagram viewer (Read mode, old versions; FR-DIO-05). */
  readonly viewDiagrams?: boolean;
  /** Replaces the page's gate for images from other websites (the chat, where they never load; FR-AI-30). */
  readonly remoteImages?: RemoteImageGate;
}

export function Rendered(props: RenderedProps) {
  const services = useServices();
  const ref = useRef<HTMLDivElement>(null);
  const handle = useRef<CommitHandle | null>(null);
  // The target applied last, for which result, and whether it is still wanted: see the target effect below.
  const applied = useRef<{ readonly target: NonNullable<RenderedProps['target']>; readonly result: RenderResult; wanted: boolean } | null>(null);
  const { result, target } = props;
  const path = props.path ?? result.path;
  const rev = props.rev ?? null;
  const pageGate = useRemoteImageGate(path);
  const remoteImages = props.remoteImages ?? pageGate;
  const latest = useRef(props);
  const latestGate = useRef(remoteImages);
  useEffect(() => {
    latest.current = props;
    latestGate.current = remoteImages;
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const normalized = normalizeRenderResult(result, { path, assetUrl: (p) => services.pages.assetUrl(p, rev) });
    const h = commitBlocks(el, normalized, {
      mermaid: { render: (req) => services.pages.renderMermaid(req) },
      copyText: (text) => services.system.copyText(text),
      onNavigate: (href, kind, _target, event) => {
        void followRenderedLink(services, { fromPage: path, href, kind, ...(event ? { event } : {}), scrollToAnchor: (id) => h.scrollToAnchor(id) });
      },
      onAnchor: (id) => latest.current.onAnchor?.(id),
      remoteImages: latestGate.current,
    });
    handle.current = h;
    latest.current.onCommit?.(h, el);
  }, [services, result, path, rev]);

  // The setting changed, or an image of this page was loaded here or in another view (Q-28).
  useEffect(() => {
    handle.current?.setRemoteImages(remoteImages);
  }, [remoteImages]);

  // After the commit above (same render): a target that arrived before its blocks applies once they are there. A later
  // commit can replace the blocks it scrolled to (the page view is read again right after a navigation), which drops
  // the scroll position to the top: until the user scrolls, clicks or types, the target applies again after every
  // commit of a new result (FR-MD-07, FR-LINK-01). The page top applies once: a new result cannot move it, and scrolling
  // to the first block again would hide what the caller shows above it (Read's properties row; FR-EDIT-01).
  useEffect(() => {
    const h = handle.current;
    if (!h || !target || result.blocks.length === 0) return;
    const last = applied.current;
    if (last?.target === target && (last.result === result || !last.wanted || isPageTop(target))) return;
    applied.current = { target, result, wanted: true };
    applyTarget(h, target);
  }, [target, result]);
  useEffect(() => {
    const doc = ref.current?.ownerDocument;
    if (!doc) return;
    const takeOver = () => {
      if (applied.current) applied.current.wanted = false;
    };
    for (const type of USER_SCROLL_EVENTS) doc.addEventListener(type, takeOver, { capture: true, passive: true });
    return () => {
      for (const type of USER_SCROLL_EVENTS) doc.removeEventListener(type, takeOver, { capture: true });
    };
  }, []);

  useEffect(
    () => () => {
      handle.current?.dispose();
      handle.current = null;
    },
    [],
  );

  // Files that changed while the window is open (a diagram saved here, FR-DIO-05; an image changed on disk or by git,
  // FR-REPO-09), and assets at a revision that moved (the index or HEAD side of a diff): the rendered blocks keep the
  // plain asset URL, under which the browser keeps the picture it loaded first, so each image gets the URL
  // `pages.assetUrl` gives now, with its cache-busting token. Blocks the text did not change stay in the DOM, so this
  // also runs whenever the tokens change.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      for (const img of el.querySelectorAll<HTMLImageElement>('img[data-asset-path]')) {
        const p = img.dataset['assetPath'];
        // Plain .drawio files show their rendered picture (the effects below).
        if (!p || isPlainDiagramPath(p)) continue;
        const url = services.pages.assetUrl(p, rev);
        if (url && img.getAttribute('src') !== url) img.setAttribute('src', url);
      }
    };
    apply();
    const off = services.pages.assetVersions.subscribe(apply);
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(apply);
    observer?.observe(el, { childList: true, subtree: true });
    return () => {
      off();
      observer?.disconnect();
    };
  }, [services, rev]);

  // Plain .drawio files at a revision (the old side of a diff): the picture of that version, rendered once per blob.
  useEffect(() => {
    const el = ref.current;
    if (!el || rev === null) return;
    const pictures = new Map<string, DiagramPreview | null>();
    let live = true;
    const apply = () => {
      for (const img of el.querySelectorAll<HTMLImageElement>('img[data-asset-path]')) {
        const p = img.dataset['assetPath'];
        if (!p || !isPlainDiagramPath(p)) continue;
        img.classList.add('ge-plain-diagram');
        if (!pictures.has(p)) {
          pictures.set(p, null);
          void services.diagrams.preview(p, rev).then((preview) => {
            if (!live) return;
            pictures.set(p, preview);
            apply();
          });
        }
        const preview = pictures.get(p) ?? null;
        const src = preview?.status === 'ready' ? preview.url : PLACEHOLDER_IMAGE;
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        img.classList.toggle('is-rendering', preview === null);
        img.classList.toggle('is-failed', preview?.status === 'error');
        img.title = preview?.status === 'error' ? `${preview.message} (${p.slice(p.lastIndexOf('/') + 1)})` : PLAIN_DIAGRAM_HINT;
      }
    };
    apply();
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(apply);
    observer?.observe(el, { childList: true, subtree: true });
    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [services, rev]);

  // Plain .drawio files hold no image (FR-DIO-06): show the rendered picture (working tree).
  useEffect(() => {
    const el = ref.current;
    if (!el || rev !== null) return;
    const requested = new Set<string>();
    const apply = () => {
      const previews = services.diagrams.previews.get();
      for (const img of el.querySelectorAll<HTMLImageElement>('img[data-asset-path]')) {
        const p = img.dataset['assetPath'];
        if (!p || !isPlainDiagramPath(p)) continue;
        img.classList.add('ge-plain-diagram');
        if (!requested.has(p)) {
          requested.add(p);
          void services.diagrams.preview(p);
        }
        const preview = previews.get(p);
        const src = preview?.status === 'ready' ? preview.url : PLACEHOLDER_IMAGE;
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        img.classList.toggle('is-rendering', !preview || preview.status === 'rendering');
        img.classList.toggle('is-failed', preview?.status === 'error');
        img.title = preview?.status === 'error' ? `${preview.message} (${p.slice(p.lastIndexOf('/') + 1)})` : PLAIN_DIAGRAM_HINT;
      }
    };
    apply();
    const off = services.diagrams.previews.subscribe(apply);
    // A diagram written by the editor or changed on disk renders again: only the ones whose version changed (D-36: the
    // open diagram editor writes about once a second; the one it holds open waits until it closes, `diagrams.preview`).
    let seen = services.pages.assetVersions.get();
    const offVersions = services.pages.assetVersions.subscribe((next) => {
      let changed = false;
      for (const p of requested) if (assetChanged(seen, next, p) && requested.delete(p)) changed = true;
      seen = next;
      if (changed) apply();
    });
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(apply);
    observer?.observe(el, { childList: true, subtree: true });
    return () => {
      off();
      offVersions();
      observer?.disconnect();
    };
  }, [services, rev]);

  // Read mode and old versions: a click on a diagram opens the read-only viewer (FR-DIO-05). Plain .drawio files show
  // a picture only in the working tree. The pointer on a diagram of the working tree starts the diagram editor where
  // it boots on intent (T26, the web), as the viewer's "Edit diagram" leads there.
  const viewDiagrams = props.viewDiagrams === true;
  useEffect(() => {
    const el = ref.current;
    if (!el || !viewDiagrams) return;
    const diagramAt = (target: EventTarget | null) => {
      const img = (target as Element | null)?.closest?.('img[data-asset-path]');
      const p = img instanceof HTMLElement ? img.dataset['assetPath'] : undefined;
      return p && isDiagramAsset(p) && !(rev !== null && isPlainDiagramPath(p)) ? p : null;
    };
    const onClick = (e: MouseEvent) => {
      const p = diagramAt(e.target);
      if (!p || e.button !== 0) return;
      e.preventDefault();
      openDiagramViewer(p, rev);
    };
    const onOver = (e: PointerEvent) => {
      if (rev === null && e.pointerType !== 'touch' && diagramAt(e.target) !== null) warmDiagramEditorOnIntent(services);
    };
    el.addEventListener('click', onClick);
    el.addEventListener('pointerover', onOver);
    return () => {
      el.removeEventListener('click', onClick);
      el.removeEventListener('pointerover', onOver);
    };
  }, [viewDiagrams, rev, services]);

  const className = ['ge-markdown', props.className, viewDiagrams ? 'ge-markdown--view-diagrams' : null, rev !== null ? 'ge-markdown--old' : null]
    .filter(Boolean)
    .join(' ');
  return <div ref={ref} className={className} />;
}

/** Input with which the user takes over the scroll position from a scroll target. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

function isDiagramAsset(path: string): boolean {
  return /\.drawio(\.(svg|png))?$/i.test(path);
}

/** Offset 0 without an anchor: the top of the page, above its first block (front matter is not a block). */
function isPageTop(t: NonNullable<RenderedProps['target']>): boolean {
  return !t.anchor && t.topOffset === 0;
}

function applyTarget(h: CommitHandle, t: NonNullable<RenderedProps['target']>): void {
  if (t.anchor && h.scrollToAnchor(t.anchor)) return;
  if (t.topOffset !== undefined) h.elementAtOffset(t.topOffset)?.scrollIntoView?.({ block: 'start' });
}

/**
 * FR-MD-07 link activation for rendered content (Read, previews, time travel). Anchors scroll in place; pages and
 * folders navigate in-app (Read mode); external links open in the system browser when allow-listed (`https:`,
 * `mailto:`); other files open read-only in the app (the File screen, diagrams in the diagram viewer; D-40); broken
 * links do nothing. A middle click only opens external links.
 */
export async function followRenderedLink(
  services: AppServices,
  o: {
    readonly fromPage: RepoPath;
    readonly href: string;
    readonly kind: RenderedLinkKind | string;
    readonly event?: MouseEvent;
    scrollToAnchor(id: string): boolean | void;
  },
): Promise<void> {
  if (o.kind === 'broken') return;
  if (o.href.startsWith('#')) {
    o.scrollToAnchor(o.href);
    return;
  }
  const secondary = o.event !== undefined && o.event.button === 1;
  let target;
  try {
    target = await services.pages.resolveLink(o.fromPage, o.href);
  } catch {
    return;
  }
  switch (target.kind) {
    case 'anchor':
      o.scrollToAnchor(target.anchor);
      return;
    case 'page':
      if (!secondary) navigate({ screen: 'page', path: target.path, ...(target.anchor ? { anchor: target.anchor } : {}) });
      return;
    case 'folder':
      if (!secondary) navigate({ screen: 'folder', path: target.path.replace(/\/+$/, '') });
      return;
    case 'asset':
      // Files open read-only in the app (FR-ASSET-12, D-40): diagrams in the diagram viewer, everything else on the File screen.
      if (!secondary) navigate(isDiagramAsset(target.path) ? { screen: 'diagram', path: target.path } : { screen: 'file', path: target.path });
      return;
    case 'external':
      if (isAllowedExternalUrl(target.url)) await services.system.openExternal(target.url).catch(() => {});
      return;
    case 'broken':
      return;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Compatibility with renderers that are not the @gitedit/render pipeline (the mock's fixture renderer). The pipeline
// already emits everything below; for its output these are no-ops. Only constant markup, escaped text and escaped
// URLs from `assetUrl` are added, so the trust level of the HTML does not change.
// ---------------------------------------------------------------------------------------------------------------

const MERMAID_CAPTION = 'mermaid · drag to pan · Ctrl + scroll to zoom';
const COPY_ICON =
  '<svg class="ge-code__copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const ALERT_ICON_PATHS: Readonly<Record<AlertType, string>> = {
  NOTE: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  TIP: '<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2V17h5v-1.2c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3z"/>',
  IMPORTANT: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v4"/><path d="M12 14h.01"/>',
  WARNING: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  CAUTION: '<path d="M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
};

const PRE_CODE = /<pre><code(?: class="language-([\w+#.-]+)")?>([\s\S]*?)<\/code><\/pre>/g;
const IMG = /<img\b([^>]*?)\ssrc="([^"]*)"([^>]*)>/g;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function decodeAttr(s: string): string {
  return s.replace(/&(amp|quot|#39|#x27|lt|gt);/g, (_m, e: string) => ({ amp: '&', quot: '"', '#39': "'", '#x27': "'", lt: '<', gt: '>' })[e] ?? _m);
}

function codeBlock(lang: string | undefined, inner: string): string {
  const label = lang ? escapeHtml(lang) : '';
  return (
    `<div class="ge-code"${label ? ` data-lang="${label}"` : ''}><div class="ge-code__header"><span class="ge-code__lang">${label}</span>` +
    `<button type="button" class="ge-code__copy" aria-label="Copy code" data-hint="Press to copy the code">${COPY_ICON}<span class="ge-code__copy-label">Copy</span></button></div>` +
    `<pre><code${lang ? ` class="language-${label}"` : ''}>${inner}</code></pre></div>`
  );
}

/**
 * Brings fixture HTML up to the pipeline's markup contract (render/styles.css): Mermaid figures (`figure[data-mermaid]`
 * with source and caption), code blocks with label and Copy, alert title icons, and relative image `src`s resolved
 * through `assetUrl` (against the page's folder). Returns the same object when nothing changes.
 */
export function normalizeRenderResult(result: RenderResult, o: { readonly path: RepoPath; assetUrl(path: RepoPath): string }): RenderResult {
  let changed = false;
  const blocks = result.blocks.map((b) => {
    let html = b.html;
    if (b.mermaid && !html.includes('data-mermaid')) {
      html =
        `<figure class="ge-mermaid" aria-label="Mermaid diagram" data-mermaid="" data-line="${b.mermaid.startLine}">` +
        `<pre class="ge-mermaid__source"><code class="language-mermaid">${escapeHtml(b.mermaid.source)}</code></pre>` +
        `<figcaption class="ge-mermaid__caption">${MERMAID_CAPTION}</figcaption></figure>`;
    } else if (!b.mermaid) {
      if (html.includes('<pre><code') && !html.includes('ge-code'))
        html = html.replace(PRE_CODE, (_m, lang: string | undefined, inner: string) => codeBlock(lang, inner));
      if (b.alertType && html.includes('class="ge-alert__title">') && !/class="ge-alert__title">\s*<svg/.test(html)) {
        const icon = `<svg class="ge-alert__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ALERT_ICON_PATHS[b.alertType]}</svg>`;
        html = html.replace('class="ge-alert__title">', `class="ge-alert__title">${icon}`);
      }
      if (html.includes('<img')) {
        html = html.replace(IMG, (m, before: string, src: string, after: string) => {
          if (m.includes('data-asset-path')) return m;
          const raw = decodeAttr(src);
          if (raw === '' || raw.startsWith('#') || raw.startsWith('//') || SCHEME.test(raw)) return m;
          const q = raw.search(/[?#]/);
          let file = q < 0 ? raw : raw.slice(0, q);
          try {
            file = decodeURIComponent(file);
          } catch {
            /* keep as written */
          }
          const resolved = resolveRelative(o.path, file);
          if (resolved === null || resolved === '') return m;
          return `<img${before} src="${escapeHtml(o.assetUrl(resolved))}" data-asset-path="${escapeHtml(resolved)}"${after}>`;
        });
      }
    }
    if (html === b.html) return b;
    changed = true;
    return { ...b, html };
  });
  return changed ? { ...result, blocks } : result;
}
