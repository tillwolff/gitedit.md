import { create } from 'zustand';
import type { DiagramFormat } from '@gitedit/drawio';
import { GitEditError, isGitEditError, type ErrorCode } from '@gitedit/platform';
import { navigate, parseLocation, setOverlay } from '../router';
import { describeError } from '../services/errors';
import type { AppServices, RepoPath } from '../services/types';
import { structureToasts } from '../dialogs/structure/flow';

/**
 * What the diagram editor overlay (`overlay=diagram`) works on (FR-DIO-01/03/05). The URL carries the path
 * (`o.path`), so an open editor has an address; a new diagram also carries the promise the page editor waits on.
 * `draft`: a recovery draft an earlier version kept (D-28), restored from "Recover unsaved changes": the editor loads
 * it instead of the file and writes it (D-36), then the draft is gone. `xml`: a diagram whose write failed after its
 * editor closed ({@link UnsavedDiagram}), opened again from its notification: loaded instead of the file and written;
 * with `base` (the version it was made from) a file that changed since is combined with it, or the editor asks (D-38).
 */
export type DiagramRequest =
  | {
      readonly kind: 'edit';
      readonly path: RepoPath;
      readonly draft?: string;
      readonly xml?: string;
      readonly base?: string;
      /** "Open again": the page the user chose for the image (F22, D-54) when the editor closed; `null`: none chosen. */
      readonly imagePageId?: string | null;
    }
  | {
      readonly kind: 'new';
      /** The page the diagram is created for (asset strategy, relative link). */
      readonly page: RepoPath;
      readonly format: DiagramFormat;
      /** Tells this new diagram apart from other new diagrams of the page (the overlay's identity). */
      readonly token: string;
      /** Settles once: the Markdown to insert after the first write, or `null` when the editor closed without one. */
      readonly settle: (result: { readonly markdown: string } | null) => void;
      readonly draft?: string;
      readonly xml?: string;
    }
  | {
      readonly kind: 'new-file';
      /** Where the diagram is created by its first write ("New diagram" from the page tree, FR-DIO-03). */
      readonly path: RepoPath;
      readonly format: DiagramFormat;
      readonly draft?: string;
      readonly xml?: string;
    };

/**
 * A diagram whose last write failed after its editor closed (D-36): Close, Escape and Ctrl/Cmd+W close at once and
 * the write finishes in the background, so a failure there has no editor to show it. What draw.io showed is kept in
 * memory for this run, a notification says "<file> is not saved." with the reason and "Open again", and
 * `diagrams.flushWrites` (git operations, closing the window, quitting) tries the write once more and rejects while it
 * still fails, so the window asks before it is lost. It goes once it is written, or when it is opened again (the editor
 * writes it from there). One whose file changed outside GitEdit.md meanwhile is never written over that change on its own
 * (`retry: false`): "Open again" combines both with `base`, or asks which to keep (D-38).
 */
export interface UnsavedDiagram {
  readonly id: string;
  /** The repository it belongs to: written, and opened again, only while that one is open. */
  readonly repoId: string | null;
  /** What the editor worked on (a new diagram's page gets its Markdown queued, as for a restored draft). */
  readonly request: DiagramRequest;
  /** The file, or `null` for a new diagram whose first write failed. */
  readonly path: RepoPath | null;
  readonly format: DiagramFormat;
  /** The blob the write expected (`null`: none yet, or deleted on disk). */
  readonly oid: string | null;
  /** draw.io's `mxfile` XML as the editor last showed it. */
  readonly xml: string;
  /** The version `xml` was made from (what the editor last loaded or wrote; `null`: a new diagram). */
  readonly base: string | null;
  readonly imagePage?: number;
  /** The page chosen for the image (F22, D-54; `null`: none), written into the file with it. Image formats only. */
  readonly imagePageId?: string | null;
  readonly code: ErrorCode;
  /** Why it is not written, in the app's words. */
  readonly message: string;
}

interface DiagramStore {
  readonly request: DiagramRequest | null;
  /**
   * Markdown of restored slash-menu diagrams written for the first time (NFR-05, D-28, D-36): the page editor that asked
   * for them is gone (an earlier run), so the page's next editor inserts them at its caret ({@link takeDiagramInserts}).
   */
  readonly inserts: readonly { readonly page: RepoPath; readonly markdown: string }[];
  /** {@link UnsavedDiagram}s of this run, oldest first. */
  readonly unsaved: readonly UnsavedDiagram[];
}

export const useDiagramStore = create<DiagramStore>()(() => ({ request: null, inserts: [], unsaved: [] }));

/**
 * Opens the read-only diagram viewer on a file (`overlay=diagram-view`; a click on a diagram in Read mode or in an old
 * version, FR-DIO-05). `rev` shows the file at that revision; the viewer offers "Edit diagram" only without it.
 */
export function openDiagramViewer(path: RepoPath, rev: string | null = null): void {
  setOverlay('diagram-view', { path, ...(rev !== null ? { rev } : {}) });
}

/**
 * Opens the diagram editor on an existing file ("Edit diagram", FR-DIO-05). `replace`: in place of the viewer. `draft`:
 * restore that kept draft into the file (D-36; the recovery dialog's Restore).
 */
export function openDiagramEditor(
  path: RepoPath,
  o: { readonly replace?: boolean; readonly draft?: string; readonly xml?: string; readonly base?: string; readonly imagePageId?: string | null } = {},
): void {
  settlePending();
  useDiagramStore.setState({
    request: {
      kind: 'edit',
      path,
      ...(o.draft !== undefined ? { draft: o.draft } : {}),
      ...(o.xml !== undefined ? { xml: o.xml } : {}),
      ...(o.base !== undefined ? { base: o.base } : {}),
      ...(o.imagePageId !== undefined ? { imagePageId: o.imagePageId } : {}),
    },
  });
  setOverlay('diagram', { path }, o.replace ? { replace: true } : {});
}

/**
 * Opens the editor on a new, empty diagram for `page` (slash menu "draw.io diagram", FR-DIO-03/04). Nothing is
 * written until the first change, whose write stores the file per the asset strategy and resolves with its Markdown
 * (D-36). Closing an untouched diagram resolves `null`, so the page stays untouched.
 */
export function createDiagramInEditor(page: RepoPath, format: DiagramFormat): Promise<{ readonly markdown: string } | null> {
  settlePending();
  return new Promise((resolve) => {
    let settled = false;
    const settle = (r: { readonly markdown: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    useDiagramStore.setState({ request: { kind: 'new', page, format, token: newToken(), settle } });
    setOverlay('diagram', { page, new: '1' });
  });
}

/**
 * "Restore" of a draft an earlier version kept of a slash-menu diagram (NFR-05, D-28, D-36): opens `page` in Edit with
 * the editor on the draft (`draft`, the draft's id). The editor writes it at once, which stores the file per the asset
 * strategy, and the page's editor inserts the Markdown at its caret ({@link takeDiagramInserts}).
 */
export function restoreNewDiagram(page: RepoPath, format: DiagramFormat, token: string, draft: string): void {
  openNewDiagramOnPage(page, format, token, { draft });
}

/** The page in Edit with the editor on a new diagram whose first write queues its Markdown for the page (`draft` or `xml`). */
function openNewDiagramOnPage(page: RepoPath, format: DiagramFormat, token: string, restore: { readonly draft: string } | { readonly xml: string }): void {
  settlePending();
  useDiagramStore.setState({ request: { kind: 'new', page, format, token, settle: insertOnPage(page), ...restore } });
  navigate({ screen: 'page', path: page, mode: 'edit' }, { overlay: 'diagram', overlayParams: { page, new: '1' } });
}

/** A new diagram's `settle` that queues its Markdown for `page`'s editor ({@link takeDiagramInserts}). */
function insertOnPage(page: RepoPath): (r: { readonly markdown: string } | null) => void {
  return (r) => {
    if (r) useDiagramStore.setState((s) => ({ inserts: [...s.inserts, { page, markdown: r.markdown }] }));
  };
}

/** The Markdown of restored diagrams waiting for `page`'s editor (removed from the queue). */
export function takeDiagramInserts(page: RepoPath): readonly string[] {
  const all = useDiagramStore.getState().inserts;
  const mine = all.filter((i) => i.page === page);
  if (mine.length) useDiagramStore.setState({ inserts: all.filter((i) => i.page !== page) });
  return mine.map((i) => i.markdown);
}

function newToken(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 0x100000)
    .toString(36)
    .padStart(4, '0')}`;
}

/**
 * Opens the editor on a new, empty diagram that becomes the file `path` with its first write ("New diagram" from the
 * page tree, FR-DIO-03; `o.create=<path>`; D-36: the first change). Nothing is written before that; a taken name fails
 * the write, it never overwrites. `draft`: restore that kept draft (the recovery dialog's Restore).
 */
export function createDiagramFile(path: RepoPath, format: DiagramFormat, o: { readonly draft?: string; readonly xml?: string } = {}): void {
  settlePending();
  useDiagramStore.setState({
    request: { kind: 'new-file', path, format, ...(o.draft !== undefined ? { draft: o.draft } : {}), ...(o.xml !== undefined ? { xml: o.xml } : {}) },
  });
  setOverlay('diagram', { create: path });
}

/**
 * First write of a new diagram (FR-DIO-03/04, D-36): stores it where the request says (next to the page per the asset
 * strategy, settling the page's promise with the Markdown to insert; or at the tree's chosen path) and returns the
 * created file.
 */
export async function createRequestedDiagram(
  services: AppServices,
  request: Exclude<DiagramRequest, { kind: 'edit' }>,
  input: { readonly format: DiagramFormat; readonly xml: string; readonly image?: string | Uint8Array; readonly imagePage?: number },
): Promise<{ readonly path: RepoPath; readonly oid: string }> {
  const image = {
    ...(input.image !== undefined ? { image: input.image } : {}),
    ...(input.imagePage !== undefined ? { imagePage: input.imagePage } : {}),
  };
  if (request.kind === 'new-file') return services.diagrams.createAt({ path: request.path, xml: input.xml, ...image });
  const created = await services.diagrams.create({ page: request.page, format: input.format, xml: input.xml, ...image });
  request.settle({ markdown: created.markdown });
  return created;
}

/**
 * After the first write the overlay edits the created file (a reload reopens it instead of a new diagram). A diagram
 * created from the tree also becomes the screen behind the editor (the diagram viewer, selected in the tree), so
 * closing the editor shows it.
 */
export function showCreatedDiagram(request: Exclude<DiagramRequest, { kind: 'edit' }>, path: RepoPath): void {
  if (request.kind === 'new-file') navigate({ screen: 'diagram', path }, { overlay: 'diagram', overlayParams: { path }, replace: true });
  else setOverlay('diagram', { path }, { replace: true });
}

/**
 * The open editor's file was renamed ("Rename…" in its header): the overlay stays that editor (it is keyed by its
 * request, kept here also when the URL opened it) and its address follows the file; so does the diagram viewer of the
 * file behind it. Pages stay where they are.
 */
export function showRenamedDiagram(request: DiagramRequest, from: RepoPath, to: RepoPath): void {
  if (useDiagramStore.getState().request === null) useDiagramStore.setState({ request });
  const { route } = parseLocation(typeof location === 'undefined' ? '' : location.hash);
  if (route.screen === 'diagram' && route.path === from)
    navigate({ screen: 'diagram', path: to }, { overlay: 'diagram', overlayParams: { path: to }, replace: true });
  else setOverlay('diagram', { path: to }, { replace: true });
}

/**
 * Closes the overlay; a new diagram that was never written settles with `null`. `settle: false` (the editor's Close):
 * the editor settles it itself once its last write, which runs on after the overlay closed, is done (D-36).
 */
export function closeDiagramEditor(o: { readonly settle?: boolean } = {}): void {
  if (o.settle !== false) settlePending();
  useDiagramStore.setState({ request: null });
  setOverlay(null);
}

// --- diagrams not written after their editor closed (D-36) ---------------------------------------------------------------

/** Writers of {@link UnsavedDiagram}s registered with `diagrams.flushWrites`, and their notifications, by id. */
const unsavedWriters = new Map<string, () => void>();
const unsavedToasts = new Map<string, string>();

/**
 * The last write of a closed editor failed ({@link UnsavedDiagram}): keeps what draw.io showed, says so with "Open
 * again", and (unless the version on disk won, `retry: false`) lets `diagrams.flushWrites` try it once more.
 */
export function keepUnsavedDiagram(services: AppServices, diagram: Omit<UnsavedDiagram, 'id' | 'repoId'>, o: { readonly retry: boolean }): UnsavedDiagram {
  const request = diagram.request;
  // A new slash-menu diagram's page stops waiting; written later, its Markdown is queued for the page's editor.
  if (request.kind === 'new') request.settle(null);
  const kept: UnsavedDiagram = {
    ...diagram,
    id: newToken(),
    repoId: repoOf(services),
    request: request.kind === 'new' ? { ...request, settle: insertOnPage(request.page) } : request,
  };
  // A later editor of the same diagram replaces what an earlier one kept (it is what the user did last).
  for (const u of useDiagramStore.getState().unsaved) if (targetOf(u) === targetOf(kept)) dropUnsavedDiagram(u.id);
  useDiagramStore.setState((s) => ({ unsaved: [...s.unsaved, kept] }));
  const name = nameOf(kept);
  const toast = structureToasts.show({
    title: `${name} is not saved.`,
    description: kept.message,
    tone: 'error',
    action: { label: 'Open again', onAction: () => openUnsavedDiagram(kept.id, services) },
  });
  unsavedToasts.set(kept.id, toast);
  if (o.retry)
    unsavedWriters.set(
      kept.id,
      services.diagrams.registerWriter(() => writeUnsavedDiagram(services, kept)),
    );
  return kept;
}

/**
 * Tries a kept diagram's write once more now ({@link UnsavedDiagram}; what `diagrams.flushWrites` runs for it): resolves
 * once it is written, or when it is gone or not written on its own (the version on disk won), and rejects with "<file>
 * is not saved. <reason>" while it still fails. The closed editor's own writer calls it, so a `flushWrites` that began
 * while that last write ran learns that it failed (D-36).
 */
export function flushUnsavedDiagram(services: AppServices, id: string): Promise<void> {
  const kept = useDiagramStore.getState().unsaved.find((u) => u.id === id);
  return kept && unsavedWriters.has(id) ? writeUnsavedDiagram(services, kept) : Promise.resolve();
}

/**
 * "Open again": the editor on the diagram as it was shown; it writes it at once (and shows why when that fails), or,
 * when the file changed since, combines both or asks which to keep (D-38).
 */
export function openUnsavedDiagram(id: string, services: AppServices): void {
  const kept = useDiagramStore.getState().unsaved.find((u) => u.id === id);
  if (!kept || kept.repoId !== repoOf(services)) return;
  dropUnsavedDiagram(id);
  const r = kept.request;
  if (r.kind === 'new') openNewDiagramOnPage(r.page, r.format, newToken(), { xml: kept.xml });
  else if (kept.path === null) createDiagramFile(r.path, kept.format, { xml: kept.xml });
  else
    openDiagramEditor(kept.path, {
      xml: kept.xml,
      ...(kept.base !== null ? { base: kept.base } : {}),
      ...(kept.imagePageId !== undefined ? { imagePageId: kept.imagePageId } : {}),
    });
}

function dropUnsavedDiagram(id: string): void {
  unsavedWriters.get(id)?.();
  unsavedWriters.delete(id);
  const toast = unsavedToasts.get(id);
  unsavedToasts.delete(id);
  if (toast !== undefined) structureToasts.close(toast);
  useDiagramStore.setState((s) => ({ unsaved: s.unsaved.filter((u) => u.id !== id) }));
}

/**
 * `diagrams.flushWrites` for a kept diagram: written now, or rejected with why it still is not. A version on disk
 * newer than the one the write expected (`CONFLICT`) is not written over: the diagram stays kept for "Open again",
 * which combines both (FR-REPO-09, D-38), and the flush lets git operations and quitting go on.
 */
async function writeUnsavedDiagram(services: AppServices, kept: UnsavedDiagram): Promise<void> {
  if (!useDiagramStore.getState().unsaved.some((u) => u.id === kept.id) || kept.repoId !== repoOf(services)) return;
  const page = kept.imagePage !== undefined ? { imagePage: kept.imagePage } : {};
  const chosen = kept.imagePageId !== undefined ? { imagePageId: kept.imagePageId } : {};
  try {
    if (kept.path !== null) await services.diagrams.save({ path: kept.path, xml: kept.xml, expectOid: kept.oid, ...page, ...chosen });
    else if (kept.request.kind !== 'edit') await createRequestedDiagram(services, kept.request, { format: kept.format, xml: kept.xml, ...page });
  } catch (err) {
    if (isGitEditError(err) && err.code === 'CONFLICT') {
      unsavedWriters.get(kept.id)?.();
      unsavedWriters.delete(kept.id);
      return;
    }
    throw new GitEditError(isGitEditError(err) ? err.code : kept.code, `${nameOf(kept)} is not saved. ${diagramWriteMessage(err)}`);
  }
  dropUnsavedDiagram(kept.id);
}

/** Why a diagram write failed, in the app's words (`LOCKED`, `PERMISSION_DENIED`, a full disk, a taken name). */
export function diagramWriteMessage(err: unknown): string {
  if (!isGitEditError(err)) return err instanceof Error ? err.message : 'The diagram could not be written.';
  const g = describeError(err);
  return g.title === 'Something went wrong' ? g.message : `${g.title}. ${g.message}`;
}

function repoOf(services: AppServices): string | null {
  return services.repositories.current.get()?.id ?? null;
}

/** The file (or new diagram) a kept diagram is for. */
function targetOf(d: UnsavedDiagram): string {
  const r = d.request;
  return d.path ?? (r.kind === 'new' ? `new:${r.page}:${r.token}` : `${r.kind}:${r.path}`);
}

function nameOf(d: UnsavedDiagram): string {
  const p = d.path ?? (d.request.kind === 'new-file' ? d.request.path : null);
  return p ? p.slice(p.lastIndexOf('/') + 1) : 'The new diagram';
}

function settlePending(): void {
  const r = useDiagramStore.getState().request;
  if (r?.kind === 'new') r.settle(null);
}
