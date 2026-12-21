import { resolveRelative } from '@gitedit/platform';
import type { RenderResult } from '@gitedit/render';
import { isPlainDiagramPath } from '../services/diagramRendering';
import type { AppServices, RepoPath } from '../services/types';

/**
 * Plain `.drawio` files referenced from pages (FR-DIO-06). They hold no image, so a page cannot show them as one:
 * Read mode and the WYSIWYG editor show the picture from `diagrams.preview` (the hidden render instance) instead,
 * and the page offers "Convert to .drawio.svg".
 */

/** Shown on the picture of a plain `.drawio` file (tooltip). */
export const PLAIN_DIAGRAM_HINT =
  'Plain .drawio file, rendered by GitEdit. GitHub and other viewers show no picture; convert it to keep it visible everywhere.';

/** A transparent 1×1 image, the placeholder while a plain diagram renders. */
export const PLACEHOLDER_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Repository paths of the plain `.drawio` files a rendered page shows as images, in order, without duplicates: the
 * pipeline marks them `data-drawio`; fixture HTML (mock renderer) has a relative `src`.
 */
export function plainDiagramRefs(result: RenderResult, pagePath: RepoPath): RepoPath[] {
  const out = new Set<RepoPath>();
  for (const b of result.blocks) {
    if (!b.html.includes('.drawio')) continue;
    for (const m of b.html.matchAll(/<img\b[^>]*>/gi)) {
      const tag = m[0];
      const marked = /\sdata-drawio="([^"]*)"/i.exec(tag)?.[1] ?? /\sdata-asset-path="([^"]*)"/i.exec(tag)?.[1];
      let path: string | null = marked !== undefined ? decodeAttr(marked) : null;
      if (path === null) {
        const src = /\ssrc="([^"]*)"/i.exec(tag)?.[1];
        if (src === undefined || /^[a-z][a-z\d+.-]*:/i.test(src) || src.startsWith('//')) continue;
        let file = decodeAttr(src).split(/[?#]/)[0]!;
        try {
          file = decodeURIComponent(file);
        } catch {
          /* keep as written */
        }
        path = resolveRelative(pagePath, file);
      }
      if (path && isPlainDiagramPath(path)) out.add(path);
    }
  }
  return [...out];
}

/**
 * The image URL of a plain `.drawio` file for views that need one synchronously (the WYSIWYG editor's `assetUrl`):
 * the rendered picture when it is ready, else a transparent placeholder while the render is requested (views
 * re-resolve their images when `diagrams.previews` changes).
 */
export function plainDiagramUrl(services: AppServices, path: RepoPath): string {
  const p = services.diagrams.previews.get().get(path);
  if (p?.status === 'ready') return p.url;
  if (!p) void services.diagrams.preview(path);
  return PLACEHOLDER_IMAGE;
}

/** An HTML attribute value with the entities the renderers write decoded (`&amp;`, `&quot;`, `&#39;`, `&lt;`, …). */
export function decodeAttr(s: string): string {
  return s.replace(/&(amp|quot|#39|#x27|lt|gt);/g, (_m, e: string) => ({ amp: '&', quot: '"', '#39': "'", '#x27': "'", lt: '<', gt: '>' })[e] ?? _m);
}
