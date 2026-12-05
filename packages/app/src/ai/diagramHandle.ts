import { diagramModelPages } from '@gitedit/drawio';
import { drawioRequestTimeoutMs, type DrawioClient } from '@gitedit/drawio/dom';
import { ValueStore } from '@gitedit/platform';
import type { AiDiagramEditorHandle, RepoPath } from '../services/types';

/** What the draw.io shim's `read` answers (`packages/drawio/webapp/gitedit/ai.js`). */
interface ShimRead {
  readonly xml: string;
  readonly currentPage: string | null;
  readonly selection: readonly { readonly id: string; readonly label: string; readonly edge: boolean }[];
  readonly editing: boolean;
}

/** What the shim's `patch` answers. */
interface ShimPatch {
  readonly inserted: number;
  readonly updated: number;
  readonly removed: number;
  readonly selected: number;
}

/**
 * The open diagram editor as the AI sees it (FR-AI-41): every page as the editor shows it, the page shown and the
 * selection, read through the bundled draw.io (`DrawioClient.ai`); live changes applied by draw.io itself
 * (`diffCells` + `patchPage`: one undo step that keeps the user's own edits, the changed cells selected); Mermaid and
 * CSV converted on this computer (FR-AI-43); a page an AI wrote prepared as draw.io's MCP servers prepare theirs, in
 * this editor's draw.io (D-43). The page shown and the selection count follow draw.io's `view` events (the context
 * chips). A live change reaches the editor as draw.io's autosave, so the editor writes it like the user's own (D-36).
 * `onAiEdit` runs after each AI change that changed shapes, with who asked for it (the header's "Changed by …",
 * FR-AI-27).
 */
export function createDiagramEditorHandle(
  path: RepoPath,
  client: DrawioClient,
  onAiEdit: (by: string | undefined) => void = () => {},
): { readonly handle: AiDiagramEditorHandle; dispose(): void } {
  const view = new ValueStore<{ readonly pageName: string | null; readonly selected: number }>({ pageName: null, selected: 0 });
  const off = client.events.subscribe((e) => {
    if (e.type === 'view') view.set({ pageName: e.pageName, selected: e.selected });
  });
  const handle: AiDiagramEditorHandle = {
    path,
    view,
    async read() {
      const r = await client.ai<ShimRead>('read');
      const pages = await diagramModelPages(r.xml);
      return {
        pages,
        currentPage: r.currentPage,
        selection: r.selection.map((s) => ({ id: s.id, label: s.label })),
      };
    },
    async patch(request) {
      const r = await client.ai<ShimPatch>('patch', { pageId: request.pageId, base: request.base, xml: request.xml });
      if (r.inserted + r.updated + r.removed > 0) onAiEdit(request.by);
      return { changed: r.inserted + r.updated, removed: r.removed };
    },
    convert(source) {
      return client.ai<string>('convert', 'mermaid' in source ? { mermaid: source.mermaid } : { csv: source.csv }, 60_000);
    },
    // The shim's `prepare` (D-43) in this editor's frame, given the time a load of the page may take. `live`: edge
    // parents and containers stay, `patch` sets them on the page as it is then, which the user may have changed since
    // the agent read it.
    prepare(modelXml, cells) {
      return client.ai<string>('prepare', { xml: modelXml, cells, live: true }, drawioRequestTimeoutMs(modelXml.length));
    },
  };
  // The page and selection the editor shows when it opens (draw.io pushes changes from then on).
  void client
    .ai<ShimRead>('read')
    .then(async (r) => {
      const pages = await diagramModelPages(r.xml);
      const page = pages.find((p) => p.id === r.currentPage) ?? pages[0];
      view.set({ pageName: page?.name ?? null, selected: r.selection.length });
    })
    .catch(() => {});
  return { handle, dispose: off };
}
