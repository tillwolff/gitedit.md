import { scanConflicts } from '@gitedit/checks';
import { createCanonicalDocument, DEFAULT_REPO_STYLE, type CanonicalDocument, type ConflictOptions, type RepoStyle } from '@gitedit/md-bridge';
import { shownConflicts } from '@gitedit/render/conflicts';
import type { EditorController, EditorPosition } from '@gitedit/editor';
import { applyEdits, mapOffset, normalizeEdits, type TextEdit } from '@gitedit/text';
import type { PageEditSession, WorkspaceConfigView } from '../../../services/types';
import type { PagePosition } from '../../../shell/pageModes';

/**
 * One editor per edit session, shared by the Edit and Source views (FR-EDIT-01, FR-EDIT-15).
 *
 * The page screen mounts a new view per mode (`key={mode}`), but the editor must not be rebuilt on a mode switch:
 * the canonical document (md-bridge) holds the only undo history, and `EditorController.setMode` keeps the caret and
 * the top visible block. So the document, the controller and the element it lives in are kept here, keyed by the
 * session object, and moved between the views' slots:
 *
 * - `attach` puts the editor element into a view's slot and cancels a pending teardown;
 * - `detach` remembers where the user was (selection + top visible offset, measured while still laid out) and takes
 *   the element out; the controller is destroyed one task later unless another view attached it again (Edit ↔
 *   Source in the same commit, React StrictMode double effects);
 * - the canonical document lives as long as the session (Read keeps the session, so undo survives Edit → Read →
 *   Edit). Changes the session takes without user input (`incoming`: a change made on disk, link rewrites, restores,
 *   fixes, AI edits) go into the document as their exact edits, also while no view shows it.
 *
 * Every canonical change is mirrored to the session (`session.update`, synchronous and cheap); the session writes it
 * to the working tree shortly after (D-36).
 *
 * Checks fixes (FR-CHECK-08) reach the text in exactly one way, through the Checks service, so its problem list knows
 * which problem a change fixed (the problem leaves the list, the page is not "out of date"):
 * - the service applies a fix of an open page as a session `incoming` change with reason `fix`; it is applied here as
 *   one undo step (`input.fix`), byte-minimal;
 * - the editor's problem card applies a fix itself (`ProblemsController.applyFix`: `document.apply` with
 *   `userEvent: 'input.fix'`, then the `problem-fix` event). While a fix route is open ({@link openFixRoute}, the page's
 *   problems hook), that apply is held back ({@link takeHeldFix}) and the hook asks the service to apply the fix
 *   instead; a fix nobody claims in the same task, or one the service refuses while the text is unchanged, is applied
 *   here as it was asked ({@link applyHeldFix});
 * - a fix the service applies while no view is attached (Read keeps the session) still goes into the document as its
 *   own undo step, so it can be undone back in Edit.
 */
export interface SharedEditor {
  readonly session: PageEditSession;
  readonly doc: CanonicalDocument;
  /** The editor's parent; moved between the Edit and Source slots. */
  readonly element: HTMLDivElement;
  readonly controller: EditorController | null;
  /** Where the user was when the last view detached (applied by the next view of the same controller). */
  readonly stash: EditorPosition | null;
  /** The last position reported to the page screen (a target equal to it is the echo of a mode switch). */
  readonly lastReported: PagePosition | null;
  /** `session.initial.selection` is applied once, by the first controller. */
  readonly initialApplied: boolean;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type ApplyOptions = NonNullable<Parameters<CanonicalDocument['apply']>[1]>;

/** A fix the editor's problem card asked to apply, held back for the Checks service (see the module doc). */
export interface HeldFix {
  readonly edits: readonly TextEdit[];
  readonly options: ApplyOptions;
  /** The canonical text the edits apply to. */
  readonly text: string;
}

interface Internal extends Mutable<SharedEditor> {
  teardown: ReturnType<typeof setTimeout> | null;
  offIncoming: (() => void) | null;
  /** The keyboard focus was inside the editor when the last view detached (Mod+/ mode switch). */
  hadFocus: boolean;
  /** Open fix routes (the page's problems hook; two while React StrictMode re-runs effects). */
  fixRoutes: number;
  held: HeldFix | null;
  /** The document's own `apply` (the instance's is wrapped to hold back the editor's fixes). */
  apply: CanonicalDocument['apply'];
  /** A fix is being applied here: `input.fix` passes through. */
  applying: boolean;
}

const editors = new WeakMap<PageEditSession, Internal>();

/** The user event of fixes (`ProblemsController.applyFix`, and fixes the service applies through `incoming`). */
export const FIX_USER_EVENT = 'input.fix';

/** The user event of AI edits (FR-AI-22): their own undo step, never joined with the user's typing (md-bridge history). */
export const AI_USER_EVENT = 'input.ai';

/**
 * git's conflict regions for the editor (FR-GIT-03, FR-GIT-07): the regions Read shows, found by the same finder (the
 * checks' `scanConflicts` with the page's marker length, and lone or unclosed marker lines while git reports the file as
 * conflicted) and kept by render's `shownConflicts`, so each becomes one atomic block in Edit.
 */
export function conflictOptions(markers: NonNullable<PageEditSession['conflictMarkers']>): ConflictOptions {
  const o = { conflicted: markers.conflicted };
  return {
    markerSize: markers.size ?? GIT_MARKER_SIZE,
    conflicted: markers.conflicted,
    regions: (doc) => shownConflicts(doc, scanConflicts(doc.text, markers.size, o)),
  };
}

/** git's default conflict marker length (`conflict-marker-size` unset). */
const GIT_MARKER_SIZE = 7;

/** The shared editor state of `session`, created on first use from `session.initial`. */
export function sharedEditorFor(session: PageEditSession): SharedEditor {
  let e = editors.get(session);
  if (e) return e;
  const init = session.initial;
  const doc = createCanonicalDocument({
    text: init.text,
    encoding: init.encoding,
    baseBlobOid: init.baseOid,
    ...(init.selection ? { selection: init.selection } : {}),
    ...(session.conflictMarkers ? { conflicts: conflictOptions(session.conflictMarkers) } : {}),
  });
  const element = document.createElement('div');
  element.className = 'ge-pageeditor__host';
  const entry: Internal = {
    session,
    doc,
    element,
    controller: null,
    stash: null,
    lastReported: null,
    initialApplied: false,
    teardown: null,
    offIncoming: null,
    hadFocus: false,
    fixRoutes: 0,
    held: null,
    apply: doc.apply.bind(doc),
    applying: false,
  };
  // The editor's own fixes go through the Checks service while a fix route is open (see the module doc).
  doc.apply = (edits, o) => {
    if (o?.userEvent !== FIX_USER_EVENT || entry.fixRoutes === 0 || entry.applying) return entry.apply(edits, o);
    const held: HeldFix = { edits: [...edits], options: { ...o }, text: doc.text };
    entry.held = held;
    // Not claimed by a `problem-fix` in this task (an API call, not the card): apply it as asked.
    queueMicrotask(() => {
      if (entry.held === held) applyHeldFix(entry, takeHeldFix(entry)!);
    });
  };
  // A change while no view shows the editor (Read keeps the session): applied to the document as it would be with a
  // view, so Mod+Z undoes a fix or an AI edit back in Edit. While a view is attached, its subscription handles it.
  session.incoming.subscribe((ev) => {
    if (entry.offIncoming) return;
    applyIncoming(entry, ev);
  });
  // git's conflict facts changed while the page is open (FR-GIT-03, FR-GIT-07): the page is projected with them again.
  session.conflictMarkersChanged?.subscribe(() => {
    const m = session.conflictMarkers;
    if (doc.setConflicts(m ? conflictOptions(m) : null)) entry.controller?.syncProjection();
  });
  doc.changes.subscribe((c) => {
    const s = doc.selection;
    session.update({ edits: c.edits, text: c.text, selection: { anchor: s.anchor, head: s.head } });
  });
  editors.set(session, entry);
  return entry;
}

/** Puts the editor into `slot`. `currentText` is the session's latest text (it wins over a stale document). */
export function attachEditor(shared: SharedEditor, slot: HTMLElement, currentText: string): void {
  const e = shared as Internal;
  if (e.teardown) {
    clearTimeout(e.teardown);
    e.teardown = null;
  }
  if (e.doc.text !== currentText) e.doc.reload(currentText, { addToHistory: false });
  if (!e.offIncoming) e.offIncoming = e.session.incoming.subscribe((ev) => applyIncoming(e, ev));
  if (e.element.parentElement !== slot) slot.append(e.element);
  lastAttached = e;
}

/** Takes the editor out of its slot; the controller goes away unless a view attaches it again right away. */
export function detachEditor(shared: SharedEditor): void {
  const e = shared as Internal;
  const ctl = e.controller;
  if (ctl && e.element.isConnected) e.stash = ctl.position();
  e.hadFocus = e.element.contains(document.activeElement);
  e.element.remove();
  if (e.teardown) clearTimeout(e.teardown);
  e.teardown = setTimeout(() => {
    e.teardown = null;
    e.offIncoming?.();
    e.offIncoming = null;
    e.controller?.destroy();
    e.controller = null;
  }, 0);
}

/**
 * Whether the keyboard focus was in the editor when the previous view detached; reading it clears it. Moving the
 * element between the Edit and Source slots drops the focus, so the next view gives it back (FR-EDIT-01: a Mod+/
 * switch keeps typing and Mod+Z working in the new mode).
 */
export function takeFocus(shared: SharedEditor): boolean {
  const e = shared as Internal;
  const had = e.hadFocus;
  e.hadFocus = false;
  return had;
}

/** The view created the controller for this session (it is shared from now on). */
export function adoptController(shared: SharedEditor, controller: EditorController): void {
  const e = shared as Internal;
  e.controller = controller;
  e.initialApplied = true;
}

/** Remembers what the view reported last (see {@link samePosition}). */
export function rememberReported(shared: SharedEditor, position: PagePosition): void {
  (shared as Internal).lastReported = position;
}

/**
 * Holds back the editor's own fixes from now on (FR-CHECK-08): the problems hook asks the Checks service to apply them
 * (see the module doc). Returns the function that closes the route again.
 */
export function openFixRoute(shared: SharedEditor): () => void {
  const e = shared as Internal;
  e.fixRoutes++;
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    e.fixRoutes--;
  };
}

/** The fix the editor's problem card just asked to apply (held back for the service), or `null`; it is now yours. */
export function takeHeldFix(shared: SharedEditor): HeldFix | null {
  const e = shared as Internal;
  const held = e.held;
  e.held = null;
  return held;
}

/**
 * Applies a held fix as the editor asked (one undo step, its caret placement), when the text is still the one it
 * was planned on. Returns whether it was applied.
 */
export function applyHeldFix(shared: SharedEditor, held: HeldFix): boolean {
  const e = shared as Internal;
  if (e.doc.text !== held.text) return false;
  e.applying = true;
  try {
    e.apply(held.edits, held.options);
    return true;
  } catch {
    return false;
  } finally {
    e.applying = false;
  }
}

/**
 * A change the session took without user input (`incoming`), as its exact edits: changes made on disk (FR-REPO-09,
 * D-36; not an undo step unless they replaced edits not yet written), link rewrites and restores, fixes of the Checks
 * service (FR-CHECK-08, `input.fix`) and AI edits (FR-AI-22, `input.ai`: their own undo step, so Mod+Z undoes the AI
 * change only). Edits that do not fit the document reload it to the session's text.
 */
function applyIncoming(e: Internal, ev: Parameters<Parameters<PageEditSession['incoming']['subscribe']>[0]>[0]): void {
  if (ev.text === e.doc.text) return;
  // R3-15, #186: the session found the new text too complex for the Markdown parser (a pull brought it) and says so
  // before it hands it over: the visual editor would parse it on this thread at once, Source does not parse it. The
  // page screen then keeps the editor in Source.
  if (e.session.state.get().tooComplex && e.controller && e.controller.mode !== 'source') e.controller.setMode('source');
  const userEvent = ev.reason === 'fix' ? FIX_USER_EVENT : ev.reason === 'ai' ? AI_USER_EVENT : ev.reason;
  if (!applyIncomingFix(e, ev.edits, ev.text, ev.addToHistory, userEvent)) e.doc.reload(ev.text, { addToHistory: ev.addToHistory });
}

/**
 * Applies `edits` as one change (`userEvent`), when they turn the current text into `text`. A caret or selection at a
 * changed range goes to the end of the new text, as with the problem card's own fixes. Returns `false` when the edits
 * do not fit (the caller reloads).
 */
function applyIncomingFix(e: Internal, edits: readonly TextEdit[], text: string, addToHistory: boolean, userEvent: string): boolean {
  let sorted: TextEdit[];
  try {
    sorted = normalizeEdits(edits, e.doc.text.length);
    if (sorted.length === 0 || applyEdits(e.doc.text, sorted) !== text) return false;
  } catch {
    return false;
  }
  const sel = e.doc.selection;
  const selFrom = Math.min(sel.anchor, sel.head);
  const selTo = Math.max(sel.anchor, sel.head);
  let at: number | null = null;
  for (const edit of sorted) if (selTo >= edit.from && selFrom <= edit.to) at = Math.max(at ?? 0, mapOffset(sorted, edit.to, 1));
  e.applying = true;
  try {
    e.apply(sorted, { userEvent, ...(addToHistory ? {} : { addToHistory: false }), ...(at !== null ? { selection: { anchor: at } } : {}) });
    return true;
  } catch {
    return false;
  } finally {
    e.applying = false;
  }
}

/** The repo style for new content (FR-EDIT-03) from the workspace configuration. */
export function repoStyleOf(config: WorkspaceConfigView | null): RepoStyle {
  if (!config) return DEFAULT_REPO_STYLE;
  const m = config.markdown;
  return { ...DEFAULT_REPO_STYLE, bullet: m.bullet, emphasis: m.emphasis, strong: m.strong, headingStyle: m.headingStyle, lineWrap: m.lineWrap };
}

/** Same place (value equality): a mode-switch target is the echo of what the view reported last. */
export function samePosition(a: PagePosition | null, b: PagePosition | null): boolean {
  if (!a || !b) return a === b;
  return a.anchor === b.anchor && a.topOffset === b.topOffset && a.selection?.anchor === b.selection?.anchor && a.selection?.head === b.selection?.head;
}

let lastAttached: Internal | null = null;

/** Test hook: the controller of the editor attached last (unit tests drive it; the DOM test environment cannot type). */
export function activePageEditor(): EditorController | null {
  return lastAttached?.element.isConnected ? lastAttached.controller : null;
}
