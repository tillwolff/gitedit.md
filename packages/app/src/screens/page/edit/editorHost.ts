import { GitEditError } from '@gitedit/platform';
import { mermaidPreviewFrom, type EditorHost } from '@gitedit/editor';
import type { MathRenderer } from '@gitedit/render';
import type { AppServices, RepoPath } from '../../../services/types';
import { trustedHtml } from '../../../lib/trusted';
import { createDiagramInEditor } from '../../../overlays/diagramStore';
import { plainDiagramUrl } from '../../../diagrams/plainDiagrams';
import { isPlainDiagramPath } from '../../../services/diagramRendering';
import { remoteImageGate } from '../../../components/remoteImages';

/**
 * The {@link EditorHost} of a page (Edit.md, FR-EDIT-07, 08, 10, 12): everything the editor asks the app for goes
 * through `AppServices`, so the editor never touches files, workers or the network itself.
 *
 * - Link picker (FR-EDIT-10): `search.quickOpen` (pages + headings), hrefs relative to the page through
 *   `workspace.relativeLink` (`#anchor` for headings of the page itself).
 * - Paste, drop and "Image or file" (FR-EDIT-12, FR-ASSET-01..03, 10): `workspace.plan({ kind: 'insertAsset' })` then
 *   `workspace.apply`; the plan's Markdown is inserted at the caret.
 * - Mermaid preview (FR-EDIT-07): `pages.renderMermaid` (the sandbox) in the app's effective theme.
 * - Math preview (FR-EDIT-08): KaTeX from `@gitedit/render`, loaded lazily on first use of the editor; an editor made
 *   before it loaded renders its formulas again once it has (`whenMathLoaded`, `usePageEditor`). A formula KaTeX
 *   rejects is rendered with MathJax in the background (F26, as Read does); until then it shows KaTeX's error, and
 *   editors render their formulas again once MathJax's picture is there (`onMathFallback`, `usePageEditor`).
 * - "draw.io diagram" (FR-DIO-03/04, only where `diagrams.editorBase` exists): opens the diagram editor on a new
 *   diagram; its first Save stores the file per the asset strategy and the returned Markdown is inserted at the caret.
 * - Plain `.drawio` images (FR-DIO-06): the picture rendered by `diagrams.preview` (a placeholder until it is ready;
 *   the page editor refreshes the image when the preview changes).
 * - Images from other websites (Q-28, NFR-08): the page's gate from `components/remoteImages.ts`, shared with Read
 *   mode, the preview and diffs (setting "Images from other websites"; `usePageEditor` refreshes the images when it
 *   changes). "Download into repo" (F15) through `pages.downloadImage`, which stores the copy as an asset of the page.
 * - Trusted renderer HTML through the `gitedit-html` Trusted Types policy; Copy through `system.copyText`.
 */
export function createPageEditorHost(services: AppServices, path: RepoPath): EditorHost {
  const docsRoot = services.repositories.current.get()?.docsRoot ?? '';
  const display = (p: RepoPath) => (docsRoot && p.startsWith(`${docsRoot}/`) ? p.slice(docsRoot.length + 1) : p);
  const link = async (target: RepoPath, anchor?: string) => {
    if (target === path) return anchor ? `#${anchor}` : '#';
    const rel = await services.workspace.relativeLink(path, target);
    return anchor ? `${rel}#${anchor}` : rel;
  };
  loadMath().catch(() => {});
  return {
    async suggestLinks(query) {
      const r = await services.search.quickOpen(query, { currentPage: path });
      const pages = await Promise.all(r.pages.map(async (p) => ({ label: p.title, detail: display(p.path), href: await link(p.path) })));
      const headings = await Promise.all(
        r.headings.map(async (h) => ({
          label: h.text,
          detail: h.pagePath === path ? 'Heading on this page' : `Heading in ${h.pageTitle}`,
          href: await link(h.pagePath, h.anchor),
        })),
      );
      return [...pages, ...headings];
    },
    async insertAsset(file) {
      const plan = await services.workspace.plan({
        kind: 'insertAsset',
        page: path,
        fileName: file.name,
        bytes: file.bytes,
        mime: file.mime,
        pasted: file.pasted,
      });
      if (!plan.asset) {
        await services.workspace.discardPlan(plan.id).catch(() => {});
        throw new GitEditError('INTERNAL', `Could not add ${file.name} to the page.`);
      }
      const asset = plan.asset;
      await services.workspace.apply(plan.id);
      return { markdown: asset.markdown };
    },
    ...(services.diagrams.editorBase !== null
      ? { createDiagram: () => createDiagramInEditor(path, services.diagrams.defaultFormat()), diagramFormat: () => services.diagrams.defaultFormat() }
      : {}),
    renderMermaidPreview: mermaidPreviewFrom({ render: (req) => services.pages.renderMermaid(req) }, { theme: () => services.app.theme.get() }),
    renderMathPreview(tex, displayMode) {
      if (!math) throw new Error('The math preview is loading.');
      try {
        return displayMode ? math.renderDisplay(tex) : math.renderInline(tex);
      } catch (err) {
        const html = mathFallback(math, tex, displayMode);
        if (html === null) throw err;
        return html;
      }
    },
    assetUrl: (p) => (isPlainDiagramPath(p) ? plainDiagramUrl(services, p) : services.pages.assetUrl(p)),
    remoteImages: () => remoteImageGate(services, path),
    // "Download into repo" (F15): the copy is stored like a picked file; the editor points the page at it.
    async downloadImage(url, o) {
      const { link } = await services.pages.downloadImage(path, url, { alt: o.alt, ...(o.signal ? { signal: o.signal } : {}) });
      return { src: link };
    },
    trustedHtml: (html) => trustedHtml(html),
    copyText: (text) => services.system.copyText(text),
  };
}

let math: MathRenderer | null = null;
let mathLoad: Promise<void> | null = null;

/** KaTeX is only needed once someone edits math; load the renderer in the background (FR-EDIT-08). */
function loadMath(): Promise<void> {
  mathLoad ??= import('@gitedit/render').then(
    (m) => {
      math = m.createKatexRenderer();
    },
    (err: unknown) => {
      // The next editor tries again.
      mathLoad = null;
      throw err;
    },
  );
  return mathLoad;
}

/**
 * Resolves once the math renderer of {@link createPageEditorHost} has loaded; `null` when it already has. An editor
 * created before shows its formulas as errors until `refreshMath()` (FR-EDIT-08).
 */
export function whenMathLoaded(): Promise<void> | null {
  return math ? null : loadMath();
}

/** MathJax results of formulas KaTeX rejected (F26): the HTML, or `PENDING` while MathJax works on it. */
const PENDING = Symbol('pending');
const fallbacks = new Map<string, string | typeof PENDING>();
/** Typing a formula passes through many states; the map is cleared rather than grown without bound. */
const MAX_FALLBACKS = 500;
const fallbackListeners = new Set<() => void>();

/**
 * MathJax's picture of a formula KaTeX rejected, when it is there; otherwise `null`, and MathJax starts on it in the
 * background (the renderer memoizes its verdicts, so asking again is cheap). Listeners of {@link onMathFallback} hear
 * when a picture arrives; a formula MathJax rejects too keeps KaTeX's error.
 */
function mathFallback(renderer: MathRenderer, tex: string, display: boolean): string | null {
  const key = (display ? 'D' : 'I') + tex;
  const done = fallbacks.get(key);
  if (done !== undefined) return done === PENDING ? null : done;
  if (!renderer.renderFallback) return null;
  if (fallbacks.size >= MAX_FALLBACKS) fallbacks.clear();
  fallbacks.set(key, PENDING);
  renderer.renderFallback(tex, display).then(
    (html) => {
      fallbacks.set(key, html);
      for (const listener of fallbackListeners) listener();
    },
    () => {
      fallbacks.delete(key);
    },
  );
  return null;
}

/** Calls `listener` whenever MathJax finished a formula the editor showed as an error (F26); returns the unsubscribe. */
export function onMathFallback(listener: () => void): () => void {
  fallbackListeners.add(listener);
  return () => {
    fallbackListeners.delete(listener);
  };
}
