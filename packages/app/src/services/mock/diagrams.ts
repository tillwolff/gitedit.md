import { diagramBaseName, runWriters } from '../real/diagrams';
import { GitEditError } from '@gitedit/platform';
import { diagramFormatOf, diagramMime, extractDiagramXml, normalizeDiagramSave, type DiagramFormat } from '@gitedit/drawio';
import { gitBlobOid } from '@gitedit/text';
import type { DiagramDiskChange, DiagramDraft, DiagramImagePage, DiagramService, WorkspaceService } from '../types';
import {
  conversionFormat,
  convertedFileName,
  createDiagramRendering,
  isPlainDiagramPath,
  withChosenPage,
  writeImageFields,
  type DiagramRendererLike,
} from '../diagramRendering';
import { createDiagramDrafts, memoryDiagramDraftBackend } from '../diagramDrafts';
import { AssetVersionStore } from '../assetVersions';

/**
 * The mock DiagramService (dev:web, tests): diagram files live in memory, saves run the real `DrawioNormalizer` (a save
 * that changed the file calls `written`, for the caller's Changes), and new diagrams go through the mock's
 * `insertAsset` / `createFile` plans. Diagram assets of the seed
 * (`overview.drawio.svg`) start as {@link SAMPLE_DIAGRAM_SVG}, plain `.drawio` ones as {@link SAMPLE_XML}. `assetUrl`
 * shows saved diagrams as `data:` URLs, so previews update after a save. Plain `.drawio` previews and conversions use
 * the real render instance when dev:web serves draw.io (`editorBase`; one origin with the app, so it shares the app's
 * process there), or `renderer` in tests; so do the images of the editor's writes (D-36). The open editor's writer
 * (D-36) is registered here and run by `flushWrites`, which rejects when it could not write. Recovery drafts kept by
 * earlier versions (NFR-05, D-28) live in memory (dev:web: `draftStorage`; seeded with {@link MockDiagrams.seedDraft}),
 * and {@link MockDiagrams.writeExternally} plays another app changing or deleting a diagram file while its editor is
 * open (FR-REPO-09).
 */
export interface MockDiagrams {
  readonly service: DiagramService;
  /** `pages.assetVersions`: diagrams written here or by another app ({@link MockDiagrams.writeExternally}). */
  readonly assetVersions: AssetVersionStore;
  /** `data:` URL of a diagram file the mock holds, `null` otherwise. */
  assetUrl(path: string): string | null;
  /** Writes a diagram file's bytes (the mock workspace's `createFile` / `convertDiagram`). */
  put(path: string, bytes: Uint8Array): void;
  /** A diagram file's bytes (seeded on first read), `null` when it does not exist. */
  bytes(path: string): Uint8Array | null;
  /** Moves a diagram file's bytes (mock `convertDiagram`, a renamed diagram); editors open on `from` hear it is gone. */
  move(from: string, to: string): void;
  /** Another app wrote (`bytes`) or deleted (`null`) a diagram file: open editors are told (FR-REPO-09). */
  writeExternally(path: string, bytes: Uint8Array | null): Promise<void>;
  /** Stores a diagram draft as an earlier version would have left it (seeding, tests); reads of the drafts wait for it. */
  seedDraft(draft: DiagramDraft | Promise<DiagramDraft>): void;
  /** The repository changed: read the kept drafts again. */
  refreshDrafts(): Promise<void>;
}

export function createMockDiagrams(o: {
  readonly editorBase: string | null;
  /**
   * `DiagramService.editorIsolated`: the editor's frame runs in a process of its own. Default `false`: dev:web serves
   * draw.io on the app's origin, so its frame boots on the page's main thread.
   */
  readonly editorIsolated?: boolean;
  readonly isAsset: (path: string) => boolean;
  readonly workspace: () => WorkspaceService;
  /** The user setting `diagramImagePage` (FR-DIO-07). */
  readonly imagePage?: () => DiagramImagePage;
  readonly call: <T>(method: string, fn: () => T | Promise<T>) => Promise<T>;
  /** Replaces the hidden draw.io render instance (tests). */
  readonly renderer?: DiagramRendererLike;
  /** Format of new diagrams (default `drawio.svg`). */
  readonly defaultFormat?: () => DiagramFormat;
  /** Where diagram drafts survive a reload (dev:web `sessionStorage`); default memory only. */
  readonly draftStorage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** The mock repository id (`null` while no repository is open). */
  readonly repoId?: () => string | null;
  /**
   * Called after a save that wrote a diagram file (not after an unchanged one), so the caller can list the file in its
   * Changes, as the real git state reads the status after the diagram editor's writes (FR-GIT-01, D-36). `existed`: the
   * file was there before (`M`, else `A`). Without it, nothing outside this service hears of the write.
   */
  readonly written?: (path: string, existed: boolean) => void;
}): MockDiagrams {
  const files = new Map<string, Uint8Array>();
  /** Diagram files deleted "by another app" (the seed would otherwise bring them back). */
  const deleted = new Set<string>();
  const draftBackend = memoryDiagramDraftBackend({ storage: o.draftStorage ?? null });
  const repoId = o.repoId ?? (() => 'mock');
  const drafts = createDiagramDrafts({ backend: draftBackend, repoId });
  /** The open diagram editor's pending write (D-36). */
  const writers = new Set<() => Promise<void>>();
  const trackers = new Map<string, Set<{ oid: string | null; onChange: (c: DiagramDiskChange) => void }>>();
  let seeding: Promise<unknown> = Promise.resolve();
  const pendingSeeds: DiagramDraft[] = [];
  const seedPending = () => {
    const id = repoId();
    if (id === null) return;
    for (const d of pendingSeeds.splice(0)) draftBackend.seed(id, d);
  };
  /** Asset URL tokens (`pages.assetVersions`): a diagram written here or by another app gets a new one. */
  const versions = new AssetVersionStore();
  const read = (path: string): Uint8Array => {
    const f = files.get(path);
    if (f) return f;
    if (deleted.has(path) || !o.isAsset(path)) throw new GitEditError('NOT_FOUND', `"${path}" does not exist.`, { details: { path } });
    const format = diagramFormatOf(path);
    const seeded =
      format === 'drawio.svg' ? new TextEncoder().encode(SAMPLE_DIAGRAM_SVG) : format === 'drawio' ? new TextEncoder().encode(SAMPLE_XML) : new Uint8Array();
    files.set(path, seeded);
    return seeded;
  };
  const defaultFormat = o.defaultFormat ?? (() => 'drawio.png' as const);
  const readXml = async (path: string) => {
    const format = diagramFormatOf(path);
    if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a draw.io diagram.`);
    const bytes = read(path);
    const xml = await extractDiagramXml(bytes, format);
    if (xml === null) throw new GitEditError('PARSE_ERROR', `"${path}" holds no diagram data.`);
    return { xml, oid: await gitBlobOid(bytes) };
  };
  const rendering = createDiagramRendering({
    editorBase: o.editorBase ?? (o.renderer ? 'mock:' : null),
    read: readXml,
    ...(o.renderer ? { createRenderer: () => o.renderer! } : {}),
  });
  const encode = async (format: DiagramFormat, seed: string, xml: string, image?: string | Uint8Array, imagePage?: number) =>
    (
      await normalizeDiagramSave({
        format,
        path: seed,
        baseline: null,
        xml,
        ...(image !== undefined ? { image } : {}),
        ...(imagePage !== undefined ? { imagePage } : {}),
      })
    ).bytes!;
  const exportPage = (): number | 'current' => (o.imagePage?.() === 'current' ? 'current' : 0);
  const service: DiagramService = {
    editorBase: o.editorBase,
    editorIsolated: o.editorBase !== null && o.editorIsolated === true,
    defaultFormat,
    exportPage,
    open: (path) =>
      o.call('diagrams.open', async () => {
        const format = diagramFormatOf(path);
        if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a draw.io diagram.`);
        const bytes = read(path);
        const xml = await extractDiagramXml(bytes, format);
        if (xml === null) throw new GitEditError('PARSE_ERROR', `"${path}" holds no diagram data.`);
        return { path, format, xml, oid: await gitBlobOid(bytes) };
      }),
    save: (request) =>
      o.call('diagrams.save', async () => {
        const format = diagramFormatOf(request.path);
        if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${request.path}" is not a draw.io diagram.`);
        let baseline: Uint8Array | null = null;
        try {
          baseline = read(request.path);
        } catch (err) {
          if (!(err instanceof GitEditError) || err.code !== 'NOT_FOUND') throw err;
        }
        const current = baseline ? await gitBlobOid(baseline) : null;
        const image = await writeImageFields(rendering, format, request.xml, withChosenPage(request), exportPage());
        const out = await normalizeDiagramSave({
          format,
          path: request.path,
          baseline,
          xml: request.xml,
          ...image.fields,
          ...(request.imagePageId !== undefined ? { imagePageId: request.imagePageId } : {}),
        });
        const downscaled = image.downscaled ? { imageDownscaled: true as const } : {};
        if (!out.bytes && current !== null) return { oid: current, unchanged: true, ...downscaled };
        if (current !== request.expectOid)
          throw new GitEditError(
            'CONFLICT',
            current === null ? `"${request.path}" was deleted on disk since it was opened.` : `"${request.path}" changed on disk since it was opened.`,
          );
        if (!out.bytes) throw new GitEditError('INTERNAL', 'The diagram could not be encoded.');
        deleted.delete(request.path);
        files.set(request.path, out.bytes);
        const oid = await gitBlobOid(out.bytes);
        versions.files([request.path], oid.slice(0, 12));
        o.written?.(request.path, current !== null);
        return { oid, unchanged: false, ...downscaled };
      }),
    create: (request) =>
      o.call('diagrams.create', async () => {
        const image = await writeImageFields(rendering, request.format, request.xml, request, exportPage());
        const out = await normalizeDiagramSave({ format: request.format, path: `${request.page}#diagram`, baseline: null, xml: request.xml, ...image.fields });
        const ws = o.workspace();
        const plan = await ws.plan({
          kind: 'insertAsset',
          page: request.page,
          fileName: `${diagramBaseName(request.name)}.${request.format}`,
          bytes: out.bytes!,
          mime: diagramMime(request.format),
          pasted: false,
        });
        if (!plan.asset) throw new GitEditError('INTERNAL', 'Could not add the diagram to the page.');
        const asset = plan.asset;
        try {
          request.check?.(asset.path);
        } catch (err) {
          await ws.discardPlan(plan.id).catch(() => {});
          throw err;
        }
        await ws.apply(plan.id);
        files.set(asset.path, out.bytes!);
        const oid = await gitBlobOid(out.bytes!);
        versions.files([asset.path], oid.slice(0, 12));
        return { path: asset.path, oid, markdown: asset.markdown };
      }),
    createAt: (request) =>
      o.call('diagrams.createAt', async () => {
        const format = diagramFormatOf(request.path);
        if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${request.path}" is not a draw.io diagram file name.`);
        const image = await writeImageFields(rendering, format, request.xml, request, exportPage());
        const bytes = await encode(format, request.path, request.xml, image.fields.image, image.fields.imagePage);
        const slash = request.path.lastIndexOf('/');
        const ws = o.workspace();
        const plan = await ws.plan({ kind: 'createFile', folder: request.path.slice(0, Math.max(0, slash)), fileName: request.path.slice(slash + 1), bytes });
        await ws.apply(plan.id);
        files.set(request.path, bytes);
        const oid = await gitBlobOid(bytes);
        versions.files([request.path], oid.slice(0, 12));
        return { path: request.path, oid };
      }),
    renderSvg: (xml, so) => rendering.renderSvg(xml, so),
    preview: (path, rev) => rendering.preview(path, rev),
    previews: rendering.previews,
    convertRequest: (path, wanted) =>
      o.call('diagrams.convertRequest', async () => {
        if (!isPlainDiagramPath(path)) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a plain .drawio file.`);
        const format = conversionFormat(defaultFormat(), wanted);
        const file = await readXml(path);
        const { image, xml } = await rendering.renderImage(file.xml, format);
        const newFileName = convertedFileName(path, format);
        const bytes = await encode(format, `${path.slice(0, path.lastIndexOf('/') + 1)}${newFileName}`, xml, image);
        return { kind: 'convertDiagram' as const, source: path, newFileName, bytes };
      }),
    track(path, oid, onChange) {
      const t = { oid, onChange };
      let set = trackers.get(path);
      if (!set) trackers.set(path, (set = new Set()));
      set.add(t);
      // Like the real service: the open file's preview waits until the editor lets go (D-36).
      const unhold = rendering.hold(path, { images: !isPlainDiagramPath(path) });
      return {
        update(next) {
          t.oid = next;
        },
        dispose() {
          unhold();
          trackers.get(path)?.delete(t);
        },
      };
    },
    drafts: drafts.drafts,
    listDrafts: () => o.call('diagrams.listDrafts', async () => (await seeding, drafts.list())),
    draft: (id) => o.call('diagrams.draft', async () => (await seeding, drafts.get(id))),
    discardDraft: (id) => o.call('diagrams.discardDraft', () => drafts.discard(id)),
    registerWriter(flush) {
      writers.add(flush);
      return () => void writers.delete(flush);
    },
    // Like the real service: rejects when the open editor's diagram is still not written (D-36).
    flushWrites: () => runWriters(writers),
  };
  return {
    service,
    assetVersions: versions,
    bytes(path) {
      try {
        return read(path);
      } catch {
        return null;
      }
    },
    put(path, bytes) {
      files.set(path, bytes);
    },
    async writeExternally(path, bytes) {
      if (bytes) {
        deleted.delete(path);
        files.set(path, bytes);
      } else {
        files.delete(path);
        deleted.add(path);
      }
      const oid = bytes ? await gitBlobOid(bytes) : null;
      versions.files([path]);
      for (const t of trackers.get(path) ?? []) {
        if (oid === null) {
          if (t.oid !== null) t.onChange({ kind: 'deleted' });
        } else if (oid !== t.oid) t.onChange({ kind: 'changed', diskOid: oid });
      }
    },
    refreshDrafts: () => {
      seedPending();
      return drafts.refresh();
    },
    seedDraft(draft) {
      seeding = Promise.all([seeding, draft]).then(([, d]) => {
        // dev:web starts on Welcome: a seed waits for the first open repository (`refreshDrafts` on repo change).
        pendingSeeds.push(d);
        seedPending();
        return drafts.refresh();
      });
    },
    move(from, to) {
      const bytes = files.get(from);
      files.delete(from);
      deleted.add(from);
      if (bytes) {
        deleted.delete(to);
        files.set(to, bytes);
      }
      // As the watcher reports it: the old name is gone (an editor open on it is told).
      for (const t of trackers.get(from) ?? []) if (t.oid !== null) t.onChange({ kind: 'deleted' });
    },
    assetUrl(path) {
      const format = diagramFormatOf(path);
      if (format === null || format === 'drawio' || deleted.has(path) || (!files.has(path) && !o.isAsset(path))) return null;
      const bytes = read(path);
      if (bytes.length === 0) return null;
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return `data:${diagramMime(format)};base64,${btoa(bin)}`;
    },
  };
}

/** The diagram of the seed's `overview.drawio.svg`; also what a plain `.drawio` file the mock does not hold yet contains. */
export const SAMPLE_XML = `<mxfile host="GitEdit">
  <diagram id="overview" name="Overview">
    <mxGraphModel grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" math="0" shadow="0">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <mxCell id="web" value="Web app" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
          <mxGeometry x="0" y="0" width="120" height="60" as="geometry" />
        </mxCell>
        <mxCell id="api" value="API" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
          <mxGeometry x="200" y="0" width="120" height="60" as="geometry" />
        </mxCell>
        <mxCell id="db" value="Database" style="shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;size=10;" vertex="1" parent="1">
          <mxGeometry x="400" y="0" width="120" height="60" as="geometry" />
        </mxCell>
        <mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="web" target="api">
          <mxGeometry relative="1" as="geometry" />
        </mxCell>
        <mxCell id="e2" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="api" target="db">
          <mxGeometry relative="1" as="geometry" />
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');

/** The seed's `docs/architecture/diagrams/overview.drawio.svg`: three boxes, editable (the XML is embedded). */
export const SAMPLE_DIAGRAM_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="522px" height="62px" viewBox="-0.5 -0.5 522 62" style="background: transparent; color-scheme: light;" content="${escapeAttr(SAMPLE_XML)}">` +
  '<g fill="#ffffff" stroke="#000000" font-family="Helvetica" font-size="12px">' +
  '<rect x="0" y="0" width="120" height="60" rx="9"/><rect x="200" y="0" width="120" height="60" rx="9"/>' +
  '<path d="M 400 10 C 400 -3 520 -3 520 10 L 520 50 C 520 63 400 63 400 50 Z"/><path d="M 400 10 C 400 23 520 23 520 10" fill="none"/>' +
  '<path d="M 120 30 L 193 30" fill="none"/><path d="M 199 30 L 191 34 L 193 30 L 191 26 Z" fill="#000000"/>' +
  '<path d="M 320 30 L 393 30" fill="none"/><path d="M 399 30 L 391 34 L 393 30 L 391 26 Z" fill="#000000"/>' +
  '</g><g fill="#000000" font-family="Helvetica" font-size="12px" text-anchor="middle">' +
  '<text x="60" y="34">Web app</text><text x="260" y="34">API</text><text x="460" y="38">Database</text></g></svg>\n';

/** The seed's overview diagram as kept in the mock's draft of an "earlier version" (`seedDrafts`, D-28): a fourth box. */
export const SAMPLE_DRAFT_XML = SAMPLE_XML.replace(
  '      </root>',
  '        <mxCell id="cache" value="Cache" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">\n' +
    '          <mxGeometry x="200" y="120" width="120" height="60" as="geometry" />\n        </mxCell>\n      </root>',
);

/** `seedDrafts` (dev:web `?drafts=1`, the gallery's recovery state): a draft of `overview.drawio.svg` an earlier version kept. */
export function seedDiagramDraft(diagrams: MockDiagrams): void {
  diagrams.seedDraft(
    gitBlobOid(new TextEncoder().encode(SAMPLE_DIAGRAM_SVG)).then((baseOid) => ({
      id: 'docs/architecture/diagrams/overview.drawio.svg',
      target: { kind: 'file' as const, path: 'docs/architecture/diagrams/overview.drawio.svg' },
      format: 'drawio.svg' as const,
      baseOid,
      savedAt: '2026-09-28T09:30:00Z',
      xml: SAMPLE_DRAFT_XML,
    })),
  );
}
