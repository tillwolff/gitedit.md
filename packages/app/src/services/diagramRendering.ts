import { GitEditError, ValueStore, isGitEditError, type Observable } from '@gitedit/platform';
import type { ShapeInfo } from '@gitedit/ai';
import {
  DRAWIO_PNG_SCALE,
  diagramModelPages,
  diagramPages,
  drawioRenderBase,
  mxfileOf,
  searchShapeIndex,
  type DiagramFormat,
  type ShapeIndexEntry,
} from '@gitedit/drawio';
import { DrawioRenderer, svgDataUrl } from '@gitedit/drawio/dom';
import type { DiagramPreview, RepoPath } from './types';

/**
 * Rendering shared by the real and the mock `DiagramService` (FR-DIO-06): one lazily created {@link DrawioRenderer}
 * (the hidden, sandboxed render instance; on the desktop on its own host, so in its own process: `drawioRenderBase`)
 * per services instance, previews of plain `.drawio` files keyed by path and blob oid, the image of a conversion, and
 * the image of each write of the diagram editor (D-36). Without draw.io (`editorBase` is `null`) everything fails with
 * `UNSUPPORTED`, which the views show as a message.
 */
export interface DiagramRendering {
  renderSvg(xml: string, o?: { readonly signal?: AbortSignal }): Promise<string>;
  /**
   * The image a conversion stores (`xmlsvg` / `xmlpng` of the first page, with the repo's export options) and the XML
   * draw.io embedded in it.
   */
  renderImage(xml: string, format: 'drawio.svg' | 'drawio.png'): Promise<{ readonly image: string | Uint8Array; readonly xml: string }>;
  /**
   * The image a write of a `.drawio.svg` / `.drawio.png` stores (D-36, FR-DIO-07): page `page` (an index past the
   * last page shows the first) of the editor's XML, drawn at 100 % in the render instance, which gives byte for byte
   * what the editor exported before, with the repo's export options (FR-DIO-09). The open editor's frame never exports
   * (slow-disk audit: an export there blocked draw.io for 0.1–0.7 s after every pause). Not cached: every write renders
   * a new diagram once. `downscaled`: draw.io drew a PNG smaller than the diagram, which is over the browser's canvas
   * limit (B6).
   */
  writeImage(xml: string, format: 'drawio.svg' | 'drawio.png', page: number): Promise<WrittenImage>;
  /**
   * The picture of a plain `.drawio` file, kept in {@link DiagramRendering.previews} and rendered again only when its
   * blob changed. One read and render runs per path; a call meanwhile reads the file again after it (at most one
   * waits), so the picture ends at the newest version. `rev`: the file at that revision (diffs), not kept.
   */
  preview(path: RepoPath, rev?: string | null): Promise<DiagramPreview>;
  readonly previews: Observable<ReadonlyMap<RepoPath, DiagramPreview>>;
  /**
   * The diagram editor has `path` open (`diagrams.track`, D-36): its writes change the file about once a second, so a
   * preview already shown for it is not rendered again (a `preview` call returns it as it is) until the returned
   * function lets go; then it is rendered once if it was asked for meanwhile. A file with an image (`.drawio.svg` /
   * `.drawio.png`) also keeps the render instance running while it is open (`images`), so its writes never wait for
   * draw.io to boot; on its own host (desktop) it is started now.
   */
  hold(path: RepoPath, o?: { readonly images?: boolean }): () => void;
  /** Forgets every preview (repository closed or switched). */
  reset(): void;
  /**
   * draw.io for AI (FR-AI-26, FR-AI-42, FR-AI-43), in the same hidden render instance: the bundled references, the
   * shape index, Mermaid and CSV conversion, and what a save writes for new XML. `UNSUPPORTED` without draw.io.
   */
  readonly ai: {
    reference(topic: 'xml' | 'style' | 'mermaid' | 'csv'): Promise<string>;
    searchShapes(query: string, limit: number): Promise<readonly ShapeInfo[]>;
    convert(source: { readonly mermaid: string } | { readonly csv: string }): Promise<string>;
    prepare(modelXml: string, cells: readonly string[] | null): Promise<string>;
    layout(modelXml: string, specs: readonly string[]): Promise<string>;
    render(xml: string, format: DiagramFormat, imagePage: number): Promise<{ readonly xml: string; readonly image?: string | Uint8Array }>;
  };
}

/** The image of a diagram write ({@link DiagramRendering.writeImage}). */
export interface WrittenImage {
  readonly image: string | Uint8Array;
  /** The PNG is smaller than the diagram: over the browser's 64 megapixel canvas limit, draw.io lowered the scale (B6). */
  readonly downscaled?: true;
}

/**
 * The export options of images GitEdit.md stores (FR-DIO-09, repo config `diagrams.transparent`, `svgTheme`,
 * `border`). Missing values are draw.io's defaults as GitEdit always used them: a background, light, no border.
 */
export interface DiagramImageOptions {
  readonly transparent?: boolean;
  readonly svgTheme?: 'light' | 'dark' | 'auto';
  readonly border?: number;
}

/** The part of {@link DrawioRenderer} the services use (tests pass a fake; the AI methods and `keepAlive` are optional there). */
export type DiagramRendererLike = Pick<DrawioRenderer, 'renderSvg' | 'renderPng' | 'dispose'> &
  Partial<Pick<DrawioRenderer, 'aiReference' | 'aiShapes' | 'aiConvert' | 'aiPrepare' | 'exportXml' | 'layout' | 'keepAlive'>>;

export function createDiagramRendering(o: {
  readonly editorBase: string | null;
  /** Reads the diagram XML and blob oid of a file (worker / mock). */
  readonly read: (path: RepoPath) => Promise<{ readonly xml: string; readonly oid: string }>;
  /** Reads them at a revision (default: {@link read}, for shells without history). */
  readonly readAt?: (path: RepoPath, rev: string) => Promise<{ readonly xml: string; readonly oid: string }>;
  /**
   * Creates the render instance (default: a {@link DrawioRenderer} on `drawioRenderBase(editorBase)`: on the desktop
   * its own host, so its own process; dev:web keeps the editor's origin and shares the app's process).
   */
  readonly createRenderer?: (base: string) => DiagramRendererLike;
  /** The export options of stored images (repo config, read at every render; default: none). */
  readonly imageOptions?: () => DiagramImageOptions;
}): DiagramRendering {
  let renderer: DiagramRendererLike | null = null;
  /** Paths an open diagram editor holds ({@link DiagramRendering.hold}): how many holds, and whether a preview was asked for meanwhile. */
  const held = new Map<RepoPath, { count: number; asked: boolean }>();
  /** The shape index of the bundled draw.io (built once per services instance, FR-AI-42). */
  let shapes: Promise<readonly ShapeIndexEntry[]> | null = null;
  const previews = new ValueStore<ReadonlyMap<RepoPath, DiagramPreview>>(new Map());
  const running = new Map<RepoPath, Promise<DiagramPreview>>();
  /** A preview asked for while one runs: read again once that one is done (at most one waits per path). */
  const again = new Map<RepoPath, Promise<DiagramPreview>>();
  const setPreview = (path: RepoPath, p: DiagramPreview) => previews.set(new Map(previews.get()).set(path, p));
  /** Pictures of files at a revision by blob oid (a moving rev like `HEAD` is read again, rendered once per blob). */
  const atRev = new Map<string, Promise<DiagramPreview>>();
  const renderBase = o.editorBase === null ? null : drawioRenderBase(o.editorBase);
  const instance = (): DiagramRendererLike => {
    if (renderBase === null) throw new GitEditError('UNSUPPORTED', 'Diagrams cannot be rendered here: the diagram editor is not available.');
    renderer ??= o.createRenderer ? o.createRenderer(renderBase) : new DrawioRenderer({ base: renderBase });
    return renderer;
  };
  /** The renderer's options for a stored image of `format` (FR-DIO-09); PNGs have no theme. */
  const stored = (format: 'drawio.svg' | 'drawio.png') => {
    const io = o.imageOptions?.() ?? {};
    return {
      ...(io.transparent ? { transparent: true } : {}),
      ...(io.border ? { border: io.border } : {}),
      ...(format === 'drawio.svg' && io.svgTheme && io.svgTheme !== 'light' ? { theme: io.svgTheme } : {}),
    };
  };
  const renderSvg = async (xml: string, so: { readonly signal?: AbortSignal } = {}) =>
    (await instance().renderSvg(xml, so.signal ? { signal: so.signal } : {})).svg;
  const previewAt = async (path: RepoPath, rev: string): Promise<DiagramPreview> => {
    try {
      const file = await (o.readAt ?? ((p) => o.read(p)))(path, rev);
      let picture = atRev.get(file.oid);
      if (!picture) {
        picture = renderSvg(file.xml).then((svg): DiagramPreview => ({ status: 'ready', url: svgDataUrl(svg), oid: file.oid }));
        atRev.set(file.oid, picture);
        picture.catch(() => atRev.delete(file.oid));
        // Only a few revisions are on screen at a time.
        if (atRev.size > 32) atRev.delete(atRev.keys().next().value!);
      }
      return await picture;
    } catch (err) {
      return failedPreview(err);
    }
  };

  const api: DiagramRendering = {
    renderSvg,
    async renderImage(xml, format) {
      if (format === 'drawio.png') {
        const r = await instance().renderPng(xml, stored(format));
        return { image: r.png, xml: r.xml };
      }
      const r = await instance().renderSvg(xml, stored(format));
      return { image: r.svg, xml: r.xml };
    },
    async writeImage(xml, format, page) {
      if (format === 'drawio.png') {
        const r = await instance().renderPng(xml, { ...stored(format), page, scale: DRAWIO_PNG_SCALE, cache: false });
        return { image: r.png, ...(r.downscaled ? { downscaled: true as const } : {}) };
      }
      return { image: (await instance().renderSvg(xml, { ...stored(format), page, cache: false })).svg };
    },
    preview(path, rev) {
      if (rev != null) return previewAt(path, rev);
      const busy = running.get(path);
      if (busy) {
        // The file may have changed after that run read it (the diagram editor's last write lands after it closed,
        // D-36): read once more when it is done, an unchanged blob renders nothing. One runs and one waits, however
        // often it is asked for meanwhile.
        let next = again.get(path);
        if (!next) {
          const waiting: Promise<DiagramPreview> = busy.then(() => {
            // Forgotten meanwhile (the repository closed or switched).
            if (again.get(path) !== waiting) return busy;
            again.delete(path);
            return api.preview(path);
          });
          next = waiting;
          again.set(path, next);
        }
        return next;
      }
      // Written by the open diagram editor about once a second: the picture shown stays until it lets go (D-36).
      const hold = held.get(path);
      const shown = previews.get().get(path);
      if (hold && shown) {
        hold.asked = true;
        return Promise.resolve(shown);
      }
      const run = (async (): Promise<DiagramPreview> => {
        try {
          const file = await o.read(path);
          const known = previews.get().get(path);
          if (known?.status === 'ready' && known.oid === file.oid) return known;
          if (!known || known.status !== 'ready') setPreview(path, { status: 'rendering' });
          const svg = await renderSvg(file.xml);
          const ready: DiagramPreview = { status: 'ready', url: svgDataUrl(svg), oid: file.oid };
          setPreview(path, ready);
          return ready;
        } catch (err) {
          const failed = failedPreview(err);
          setPreview(path, failed);
          return failed;
        } finally {
          running.delete(path);
        }
      })();
      running.set(path, run);
      return run;
    },
    previews,
    hold(path, ho = {}) {
      const h = held.get(path) ?? { count: 0, asked: false };
      h.count++;
      held.set(path, h);
      let keep: (() => void) | null = null;
      if (ho.images && renderBase !== null) {
        try {
          // Started now only where it has its own process; in dev:web it would share the editor's.
          keep = instance().keepAlive?.({ start: renderBase !== o.editorBase }) ?? null;
        } catch {
          keep = null;
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        keep?.();
        h.count--;
        if (h.count > 0 || held.get(path) !== h) return;
        held.delete(path);
        if (h.asked) void api.preview(path);
      };
    },
    ai: {
      async reference(topic) {
        const r = instance();
        if (!r.aiReference) throw new GitEditError('UNSUPPORTED', 'The draw.io reference is not available here.');
        return r.aiReference(topic);
      },
      async searchShapes(query, limit) {
        const r = instance();
        if (!r.aiShapes) throw new GitEditError('UNSUPPORTED', 'The draw.io shape search is not available here.');
        shapes ??= r.aiShapes().catch((err: unknown) => {
          shapes = null;
          throw err;
        });
        return searchShapeIndex(await shapes, query, limit);
      },
      async convert(source) {
        const r = instance();
        if (!r.aiConvert) throw new GitEditError('UNSUPPORTED', 'Converting Mermaid or CSV is not available here.');
        return r.aiConvert(source);
      },
      async prepare(modelXml, cells) {
        const r = instance();
        // Without draw.io (tests) the XML is used as it came.
        return r.aiPrepare ? r.aiPrepare(modelXml, cells) : modelXml;
      },
      async layout(modelXml, specs) {
        const r = instance();
        if (!r.layout) throw new GitEditError('UNSUPPORTED', 'Layouts are not available here.');
        const out = await r.layout(mxfileOf([{ id: 'ai-layout', name: 'Page-1', xml: modelXml }]), specs);
        const pages = await diagramModelPages(out);
        if (!pages[0]) throw new GitEditError('INTERNAL', 'The layout returned no diagram.');
        return pages[0].xml;
      },
      async render(xml, format, imagePage) {
        const r = instance();
        if (format === 'drawio') {
          if (!r.exportXml) return { xml };
          return { xml: await r.exportXml(xml) };
        }
        if (format === 'drawio.png') {
          const out = await r.renderPng(xml, { ...stored(format), page: imagePage });
          return { xml: out.xml, image: out.png };
        }
        const out = await r.renderSvg(xml, { ...stored(format), page: imagePage });
        return { xml: out.xml, image: out.svg };
      },
    },
    reset() {
      running.clear();
      again.clear();
      atRev.clear();
      held.clear();
      if (previews.get().size) previews.set(new Map());
      renderer?.dispose();
      renderer = null;
    },
  };
  return api;
}

/**
 * The image fields of a diagram write (`DiagramService.save`, `create`, `createAt`; FR-DIO-02, FR-DIO-07, D-36): the
 * image given (conversions, AI writes, recovery), else for `.drawio.svg` / `.drawio.png` page `imagePage` (default
 * the export page; `current` without a page: the first) rendered from `xml` in the render instance
 * ({@link DiagramRendering.writeImage}). Plain `.drawio` files have no image. `downscaled` when that render is a PNG
 * smaller than the diagram (B6).
 */
export async function writeImageFields(
  rendering: Pick<DiagramRendering, 'writeImage'>,
  format: DiagramFormat,
  xml: string,
  r: { readonly image?: string | Uint8Array; readonly imagePage?: number },
  exportPage: number | 'current',
): Promise<{ readonly fields: { readonly image?: string | Uint8Array; readonly imagePage?: number }; readonly downscaled?: true }> {
  const given = r.imagePage !== undefined ? { imagePage: r.imagePage } : {};
  if (r.image !== undefined) return { fields: { image: r.image, ...given } };
  if (format === 'drawio') return { fields: given };
  const page = r.imagePage ?? (exportPage === 'current' ? 0 : exportPage);
  const w = await rendering.writeImage(xml, format, page);
  return { fields: { image: w.image, imagePage: page }, ...(w.downscaled ? { downscaled: true as const } : {}) };
}

/**
 * A save request whose image shows the page chosen for it (F22, `imagePageId`) when it names no `imagePage` itself:
 * that page's index in its XML (a page that is not there: the export page as before).
 */
export function withChosenPage<R extends { readonly xml: string; readonly imagePage?: number; readonly imagePageId?: string | null }>(r: R): R {
  if (r.imagePage !== undefined || typeof r.imagePageId !== 'string') return r;
  let index = -1;
  try {
    index = diagramPages(r.xml).findIndex((p) => p.id === r.imagePageId);
  } catch {
    index = -1;
  }
  return index < 0 ? r : { ...r, imagePage: index };
}

function failedPreview(err: unknown): DiagramPreview {
  return {
    status: 'error',
    code: isGitEditError(err) ? err.code : 'INTERNAL',
    message: isGitEditError(err) || err instanceof Error ? err.message : 'The diagram could not be rendered.',
  };
}

/** The image format a plain `.drawio` file converts to: the configured default when it is an image, else `.drawio.svg`. */
export function conversionFormat(defaultFormat: DiagramFormat, wanted?: DiagramFormat): 'drawio.svg' | 'drawio.png' {
  const f = wanted ?? defaultFormat;
  return f === 'drawio.png' ? 'drawio.png' : 'drawio.svg';
}

/** `docs/a/overview.drawio` → `overview.drawio.svg` (the new name next to the old file, FR-DIO-06). */
export function convertedFileName(path: RepoPath, format: 'drawio.svg' | 'drawio.png'): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return `${name.replace(/\.drawio$/i, '')}.${format}`;
}

/** `true` for plain `.drawio` files (no embedded image; rendered in-app, FR-DIO-06). */
export function isPlainDiagramPath(path: string): boolean {
  return /\.drawio$/i.test(path);
}
