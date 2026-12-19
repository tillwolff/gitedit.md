import { GitEditError } from '@gitedit/platform';
import { diagramFormatOf, diagramMime, extractDiagramXml } from '@gitedit/drawio';
import { gitBlobOid } from '@gitedit/text';
import type { DiagramDiskChange, DiagramService, WorkspaceService } from '../types';
import {
  conversionFormat,
  convertedFileName,
  createDiagramRendering,
  isPlainDiagramPath,
  withChosenPage,
  writeImageFields,
  type DiagramRendering,
} from '../diagramRendering';
import { appDataDiagramDraftBackend, createDiagramDrafts } from '../diagramDrafts';
import type { RealContext } from './context';
import { gitHostOf } from './gitHost';

/**
 * Diagrams (FR-DIO-01..05, IMPLEMENTATION 3.9) over the workspace worker: reading the embedded `mxfile` XML,
 * saving through the `DrawioNormalizer` (worker side, checked atomic write with `expectOid`), and new diagrams as
 * planned `insertAsset` edits (asset strategy, collision-free names, undoable), diagrams created in a folder of the
 * tree as `createFile` edits, and plain `.drawio` files rendered by the hidden render instance and converted with a
 * `convertDiagram` edit (FR-DIO-06). The editor itself is the bundled webapp at `deps.drawioBase` (desktop:
 * `gitedit-drawio://app/<version>/`).
 *
 * D-36: the open diagram editor writes every change itself (`save`, 1 s after draw.io's last change); its pending
 * write is registered here (`registerWriter`) and runs on `flushWrites`, which the context's flush hook calls before git
 * operations, when a window closes, on quit and before the repository closes. A write of a `.drawio.svg` /
 * `.drawio.png` without an image (the editor's) gets its image from the hidden render instance (`writeImageFields`), never
 * from the open editor's frame; while the editor has the file open (`track`) the render instance stays up and the
 * file's preview is not rendered again after every write (slow-disk audit). A write that changed the file emits a
 * `page` invalidation of its path, so Changes shows the diagram and its line counts (FR-GIT-01): the worker drops the
 * write's watcher echo and sends no event for it, and patches the tree only when the file's status letter changes (the
 * first write of a committed diagram; `create` / `createAt` are workspace edits, which send their own). `flushWrites`
 * rejects when the diagram is still not written (the editor tried a failed write again once). Recovery drafts kept by
 * earlier versions (D-28, NFR-05) are only listed, read and deleted (`diagram-drafts/<repoId>/…` in the app data
 * store). The file an editor has open is tracked by the workspace worker's watch pipeline (`trackOpen`, `open-file`
 * events, own writes echo-suppressed; FR-REPO-09).
 */
export function createDiagramService(ctx: RealContext, workspace: WorkspaceService): DiagramService & { readonly ai: DiagramRendering['ai'] } {
  const ws = ctx.workspaceWorker;
  // A diagram written here gets its blob id as its asset URL's token (FR-DIO-05: saving refreshes the page preview).
  const saved = (path: string, oid: string) => ctx.assetVersions.files([path], oid.slice(0, 12));
  const defaultFormat = () => ctx.config.get()?.repo.diagrams.defaultFormat ?? 'drawio.png';
  const rendering = createDiagramRendering({
    editorBase: ctx.deps.drawioBase ?? null,
    // FR-DIO-09: the repo's export options, read at every render (a config change applies to the next write).
    imageOptions: () => {
      const d = ctx.config.get()?.repo.diagrams;
      return d ? { transparent: d.transparent, svgTheme: d.svgTheme, border: d.border } : {};
    },
    read: async (path) => {
      await ctx.ready();
      return ws.diagramRead(path);
    },
    readAt: async (path, rev) => {
      await ctx.ready();
      const repoId = ctx.repo.get()?.repoId;
      if (!repoId) throw new GitEditError('NOT_FOUND', 'No repository is open.');
      const { oid, bytes } = await gitHostOf(ctx).gitReadBlob(repoId, rev, path);
      const xml = await extractDiagramXml(bytes, 'drawio');
      if (xml === null) throw new GitEditError('PARSE_ERROR', `"${path}" holds no diagram data at this version.`, { details: { path, rev } });
      return { xml, oid };
    },
  });
  const drafts = createDiagramDrafts({
    backend: appDataDiagramDraftBackend(ctx.appData),
    repoId: () => ctx.repo.get()?.repoId ?? null,
    onError: ctx.onError,
  });
  let openRepo: string | null = null;
  ctx.repo.subscribe((r) => {
    if ((r?.repoId ?? null) !== openRepo) {
      rendering.reset();
      void drafts.refresh();
    }
    openRepo = r?.repoId ?? null;
  });
  // D-36: the diagram editor's pending write goes out before git operations, window close, quit and repository close
  // (the context's own `beforeClose` hook runs this flush, before the modules' hooks close the page sessions).
  const writers = new Set<() => Promise<void>>();
  const flushWrites = () => runWriters(writers);
  ctx.hooks.flush.add(flushWrites);

  // FR-REPO-09: the files open in a diagram editor, watched by the workspace worker.
  const trackers = new Map<string, Set<{ oid: string | null; onChange: (c: DiagramDiskChange) => void }>>();
  ctx.onWorkspaceEvent('open-file', (r) => {
    for (const t of trackers.get(r.path) ?? []) {
      if (r.kind === 'deleted') {
        if (t.oid !== null) t.onChange({ kind: 'deleted' });
      } else if (r.diskOid !== t.oid) t.onChange({ kind: 'changed', diskOid: r.diskOid });
    }
  });
  const exportPage = () => (ctx.settings.get().diagramImagePage === 'current' ? 'current' : (ctx.config.get()?.repo.diagrams.exportPage ?? 0));
  const trackOpen = (path: string, oid: string | null) =>
    void ctx
      .ready()
      .then(() => ws.trackOpen(path, { oid }))
      .catch(() => {});
  return {
    ai: rendering.ai,
    editorBase: ctx.deps.drawioBase ?? null,
    editorIsolated: ctx.deps.drawioBase !== undefined && ctx.deps.drawioIsolated === true,
    defaultFormat,
    exportPage,
    async open(path) {
      const format = diagramFormatOf(path);
      if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a draw.io diagram.`, { details: { path } });
      await ctx.ready();
      const r = await ws.diagramRead(path);
      return { path, format, xml: r.xml, oid: r.oid };
    },
    async save(request) {
      const format = diagramFormatOf(request.path);
      if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${request.path}" is not a draw.io diagram.`, { details: { path: request.path } });
      const image = await writeImageFields(rendering, format, request.xml, withChosenPage(request), exportPage());
      await ctx.ready();
      const r = await ws.diagramSave(request.path, {
        xml: request.xml,
        expectOid: request.expectOid,
        ...image.fields,
        ...(request.imagePageId !== undefined ? { imagePageId: request.imagePageId } : {}),
      });
      if (!r.unchanged) {
        saved(request.path, r.oid);
        // The worker drops the write's watcher echo and patches the tree only when the status letter changes: this tells
        // the git state, which reads the status again for Changes and the line counts (FR-GIT-01, D-36). No page view
        // reads a diagram's path.
        ctx.invalidations.emit({ scope: 'page', path: request.path });
      }
      return { oid: r.oid, unchanged: r.unchanged, ...(image.downscaled ? { imageDownscaled: true as const } : {}) };
    },
    async create(request) {
      const image = await writeImageFields(rendering, request.format, request.xml, request, exportPage());
      await ctx.ready();
      const bytes = await ws.diagramEncode({ format: request.format, seed: `${request.page}#diagram`, xml: request.xml, ...image.fields });
      const plan = await workspace.plan({
        kind: 'insertAsset',
        page: request.page,
        fileName: `${diagramBaseName(request.name)}.${request.format}`,
        bytes,
        mime: diagramMime(request.format),
        pasted: false,
        alt: 'Diagram',
      });
      if (!plan.asset) {
        await workspace.discardPlan(plan.id).catch(() => {});
        throw new GitEditError('INTERNAL', 'Could not add the diagram to the page.');
      }
      const asset = plan.asset;
      try {
        // Before the write (FR-AI-10): a refused file outside the docs could not be deleted again from the tree.
        request.check?.(asset.path);
      } catch (err) {
        await workspace.discardPlan(plan.id).catch(() => {});
        throw err;
      }
      await workspace.apply(plan.id);
      return { path: asset.path, oid: await gitBlobOid(bytes), markdown: asset.markdown };
    },
    async createAt(request) {
      const format = diagramFormatOf(request.path);
      if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${request.path}" is not a draw.io diagram file name.`, { details: { path: request.path } });
      const image = await writeImageFields(rendering, format, request.xml, request, exportPage());
      await ctx.ready();
      const bytes = await ws.diagramEncode({ format, seed: request.path, xml: request.xml, ...image.fields });
      const slash = request.path.lastIndexOf('/');
      const plan = await workspace.plan({
        kind: 'createFile',
        folder: slash < 0 ? '' : request.path.slice(0, slash),
        fileName: request.path.slice(slash + 1),
        bytes,
      });
      const applied = await workspace.apply(plan.id);
      const path = applied.resultPath ?? request.path;
      const oid = await gitBlobOid(bytes);
      saved(path, oid);
      return { path, oid };
    },
    renderSvg: (xml, o) => rendering.renderSvg(xml, o),
    preview: (path, rev) => rendering.preview(path, rev),
    previews: rendering.previews,
    async convertRequest(path, wanted) {
      if (!isPlainDiagramPath(path)) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a plain .drawio file.`, { details: { path } });
      const format = conversionFormat(defaultFormat(), wanted);
      await ctx.ready();
      const file = await ws.diagramRead(path);
      const { image, xml } = await rendering.renderImage(file.xml, format);
      const newFileName = convertedFileName(path, format);
      const bytes = await ws.diagramEncode({ format, seed: `${path.slice(0, path.lastIndexOf('/') + 1)}${newFileName}`, xml, image });
      return { kind: 'convertDiagram', source: path, newFileName, bytes };
    },
    track(path, oid, onChange) {
      const t = { oid, onChange };
      let set = trackers.get(path);
      if (!set) trackers.set(path, (set = new Set()));
      set.add(t);
      trackOpen(path, oid);
      // Written about once a second while open: its preview waits, its images render without a boot (D-36).
      const unhold = rendering.hold(path, { images: !isPlainDiagramPath(path) });
      let disposed = false;
      return {
        update(next) {
          if (disposed) return;
          t.oid = next;
          trackOpen(path, next);
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          unhold();
          const s = trackers.get(path);
          s?.delete(t);
          if (s && s.size === 0) {
            trackers.delete(path);
            void ws.untrackOpen(path).catch(() => {});
          }
        },
      };
    },
    drafts: drafts.drafts,
    listDrafts: () => drafts.list(),
    draft: (id) => drafts.get(id),
    discardDraft: (id) => drafts.discard(id),
    registerWriter(flush) {
      writers.add(flush);
      return () => void writers.delete(flush);
    },
    flushWrites,
  };
}

/**
 * Runs the open diagram editors' writers (D-36) and waits for all of them; rejects with the first failure, so the
 * caller (the close guard, a git operation) learns that a diagram is not written.
 */
export async function runWriters(writers: Iterable<() => Promise<void>>): Promise<void> {
  const results = await Promise.allSettled([...writers].map((w) => w()));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/** The file name of a new diagram without its extension: the name asked for, made safe, or `diagram`. */
export function diagramBaseName(name: string | undefined): string {
  // Control characters become `-` like the characters file systems refuse.
  const plain = Array.from(name ?? '', (c) => (c.charCodeAt(0) < 32 ? '-' : c)).join('');
  const safe = plain
    .replace(/\.drawio(\.(svg|png))?$/i, '')
    .replace(/[/:*?"<>|]+/g, '-')
    .replace(/-{2,}/g, '-')
    .trim()
    .replace(/^[.-]+|[.-]+$/g, '');
  return safe || 'diagram';
}
