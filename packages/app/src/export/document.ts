import type { TreeNode, TreeSnapshot, TreeNodeId } from '@gitedit/workspace';
import { buildExportDocument, exportCss, exportCssFonts, remoteImageKey, type ExportPage } from '@gitedit/render/dom';
import type { AppServices, ExportDocumentView, RepoPath, TreeLabelMode } from '../services/types';
import { isPlainDiagramPath } from '../services/diagramRendering';
import { normalizeRenderResult } from '../components/Rendered';
import { remoteImageGate } from '../components/remoteImages';

/**
 * Print and export (FR-MD-13): the pages of an export and the document built from them. The text is the page as the
 * app shows it (`pages.markdown`: the open editor's text, so a change not written yet is in it too), rendered like Read
 * mode; `@gitedit/render/dom` turns the result into one self-contained HTML file.
 */
export interface ExportPageRef {
  readonly path: RepoPath;
  readonly title: string;
  /** Depth below the exported node (table of contents). */
  readonly depth: number;
}

/**
 * The pages a tree node exports, in the order the tree shows them: its own page, then every page below it (folder pages
 * and pages of plain folders, depth first). Assets and diagram files are not pages; they come in as pictures.
 */
export function pagesOfNode(tree: TreeSnapshot, node: TreeNode, labels: TreeLabelMode = 'title'): ExportPageRef[] {
  const out: ExportPageRef[] = [];
  const visit = (n: TreeNode, depth: number) => {
    if (n.kind === 'asset' || n.kind === 'assetFolder') return;
    if (n.pagePath) out.push({ path: n.pagePath, title: n.title, depth });
    const children: readonly TreeNodeId[] = labels === 'title' ? n.children.title : n.children.filename;
    for (const id of children) {
      const child = tree.nodes.get(id);
      if (child) visit(child, n.pagePath ? depth + 1 : depth);
    }
  };
  visit(node, 0);
  return out;
}

/** The page styles (tokens, rendered Markdown, paper) as the exported file carries them. */
async function stylesheet(withMath: boolean, signal: AbortSignal | undefined): Promise<string> {
  const { EXPORT_STYLES } = await import('./styles');
  if (!withMath) return exportCss(EXPORT_STYLES);
  // KaTeX's fonts, embedded (the formulas need them); a font that cannot be read leaves its face out.
  const fonts = new Map<string, string>();
  await Promise.all(
    exportCssFonts(EXPORT_STYLES).map(async (url) => {
      try {
        const res = await fetch(new URL(url, document.baseURI), signal ? { signal } : {});
        if (res.ok) fonts.set(url, await dataUrl(await res.blob(), 'font/woff2'));
      } catch {
        /* left out */
      }
    }),
  );
  return exportCss(EXPORT_STYLES, fonts);
}

const MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

function mimeOf(path: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (ext && MIME[ext]) ?? null;
}

/** A `data:` URL of `blob` (its own type, else `fallback`). */
export async function dataUrl(blob: Blob, fallback: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type || fallback};base64,${btoa(binary)}`;
}

/**
 * The self-contained HTML of `pages` (one page, or a folder with a table of contents). `title` names the document.
 * Rejects `CANCELLED`-like with `signal`'s reason when aborted; a page that cannot be read rejects (`NOT_FOUND`).
 */
export async function buildPagesDocument(
  services: AppServices,
  o: { readonly title: string; readonly pages: readonly ExportPageRef[]; readonly signal?: AbortSignal },
): Promise<ExportDocumentView> {
  const rendered: ExportPage[] = [];
  for (const ref of o.pages) {
    const text = await services.pages.markdown(ref.path);
    const result = await services.pages.render({ path: ref.path, text, variant: 'page', ...(o.signal ? { signal: o.signal } : {}) });
    const normalized = normalizeRenderResult(result, { path: ref.path, assetUrl: (p) => services.pages.assetUrl(p) });
    rendered.push({ path: ref.path, title: ref.title || result.title, blocks: normalized.blocks, depth: ref.depth });
  }
  const withMath = rendered.some((p) => p.blocks.some((b) => b.html.includes('class="katex')));
  const css = await stylesheet(withMath, o.signal);
  return buildExportDocument({
    title: o.title,
    pages: rendered,
    css,
    ...(o.signal ? { signal: o.signal } : {}),
    hooks: {
      async image({ src, assetPath }) {
        if (!assetPath) return src.startsWith('data:') ? src : null;
        if (isPlainDiagramPath(assetPath)) {
          // Plain .drawio files hold no picture: the one the app renders for them (FR-DIO-06).
          const preview = await services.diagrams.preview(assetPath);
          return preview.status === 'ready' && preview.url.startsWith('data:') ? preview.url : null;
        }
        const mime = mimeOf(assetPath);
        if (!mime) return null;
        const bytes = await services.pages.assetBytes(assetPath, o.signal ? { signal: o.signal } : undefined);
        return bytes ? dataUrl(new Blob([bytes as Uint8Array<ArrayBuffer>]), mime) : null;
      },
      mermaid: ({ source, startLine }) => services.pages.renderMermaid({ source, theme: 'light', startLine, cacheKey: '' }),
      remoteImage(url, page) {
        // As Read mode shows the page (Q-28): with "Click to load", only the images the user loaded stay pictures.
        const gate = remoteImageGate(services, page);
        const key = remoteImageKey(url, document) ?? url;
        return gate.isLoaded(key) || (gate.mode === 'load' && !gate.held?.(key));
      },
    },
  });
}
