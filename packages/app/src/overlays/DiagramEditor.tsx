import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog as AriaDialog, Heading, Modal as AriaModal, ModalOverlay } from 'react-aria-components';
import {
  canonicalDiagramXml,
  blankDiagramXml,
  diagramImagePageId,
  diagramPages,
  mergeDiagrams,
  type DiagramChoices,
  type DiagramFormat,
  type DiagramPageInfo,
} from '@gitedit/drawio';
import type { DrawioClient } from '@gitedit/drawio/dom';
import { basename, GitEditError, isAllowedExternalUrl, isGitEditError, type ErrorCode } from '@gitedit/platform';
import { Button, Icon, IconButton, Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger, Spinner, withHint } from '@gitedit/ui';
import { Button as AriaButton } from 'react-aria-components';
import { useLocation } from '../router';
import { useCommand } from '../shell/CommandLayer';
import { formatChord } from '../shell/commands';
import { useObservable, useServices } from '../services/context';
import type { DiagramDiskChange, DiagramFileView, DiagramTracking, EditPlanView, RepoPath } from '../services/types';
import { diagramEditorPool } from '../diagrams/editorPool';
import {
  closeDiagramEditor,
  createRequestedDiagram,
  diagramWriteMessage,
  flushUnsavedDiagram,
  keepUnsavedDiagram,
  showCreatedDiagram,
  showRenamedDiagram,
  useDiagramStore,
  type DiagramRequest,
  type UnsavedDiagram,
} from './diagramStore';
import { DiagramWriteQueue, diagramWriteTiming } from './diagramWrites';
import { DiagramConflictDialog, type DiagramConflictState } from './DiagramConflictDialog';
import { DiagramRenameDialog } from './DiagramRenameDialog';
import { ChatPanel } from '../ai/ChatPanel';
import { createDiagramEditorHandle } from '../ai/diagramHandle';
import { agentShown, useAgentCommand } from '../ai/entry';
import { toggleChat, useAiUiStore } from '../ai/store';
import './DiagramEditor.css';

/**
 * The diagram editor overlay (`overlay=diagram`; FR-DIO-01..05, IMPLEMENTATION 3.9 "UX inside GitEdit"): an almost
 * full-window modal dialog with a GitEdit header (file, write state, Close) above the bundled draw.io editor in its
 * sandboxed frame ({@link DrawioClient}).
 *
 * Every change is written to the file (D-36, Q-39), never to the page: diagram undo and writes are independent of the
 * Markdown editor.
 * - A write runs {@link diagramWriteTiming}`.idleMs` (1 s) after draw.io's last change (`autosave`), one at a time
 *   ({@link DiagramWriteQueue}), and writes the XML of that change when its canonical form differs from the file (the
 *   comparison runs once per write, not per change). Nothing is asked of draw.io for it: the image of a `.drawio.svg` /
 *   `.drawio.png` (the export page, FR-DIO-07) is rendered from that XML by the service in the hidden render instance,
 *   in its own process, so the open editor never stalls after a pause (slow-disk audit). `expectOid` is the blob last
 *   loaded or written. The pending write goes out at once on Ctrl/Cmd+S (draw.io passes the key through as `save`),
 *   when the editor goes (Close, Escape, Ctrl/Cmd+W, history back, a link: what draw.io shows is taken, the overlay
 *   closes at once and the write runs on, registered with `diagrams.flushWrites`; if it fails, the diagram is kept for
 *   this run with a notification, {@link keepUnsavedDiagram}; an editor opened on that file meanwhile loads it once that
 *   write is done, and the page's picture of it renders once, after it), and through `diagrams.flushWrites` (git operations,
 *   window close, quit), which tries a failed write again once and rejects when the diagram is still not written.
 *   There is no unsaved state and no Save button; "Saving…" shows once a write takes longer than `slowMs` and stays
 *   until nothing is left to write; a failed write shows "Not saved." with Try again, and the next change tries again.
 * - A new diagram (slash menu, tree "New diagram") is created by its first write: stored per the asset strategy with
 *   its Markdown inserted into the page, or at the tree's path. Closing an untouched new diagram creates nothing.
 * - Changes on disk while it is open (FR-REPO-09; `diagrams.track`, own writes echo-suppressed) load at once through
 *   draw.io's `merge` (the open page stays; else `load`) with the note "Reloaded: changed outside GitEdit.md". Changes
 *   not written yet are combined with them shape by shape (`mergeDiagrams`, D-38; the note says "Combined with a change
 *   made outside GitEdit.md") and written; where both changed the same shapes, connectors or page settings, nothing is
 *   written and the Two versions window asks which to keep ({@link DiagramConflictDialog}), again when the file changes
 *   once more at the chosen shapes. A write that finds a newer version (`CONFLICT`, also one written during its own slow
 *   write) takes it the same way. A version on disk that is not a readable diagram is not taken: the change stays and
 *   the header says "Not saved." with the reason. A file deleted on disk stops the writes until "Put it back". What the
 *   editor showed when it went is never written over a newer file: it is kept with "Open again", which combines both.
 * - Live AI edits (FR-AI-41) arrive as draw.io changes and are written like the user's; the header says "Changed by …"
 *   until the user's next edit (FR-AI-27).
 * - A recovery draft an earlier version kept (D-28) is restored by opening the editor with `request.draft`: the editor
 *   loads it, writes it at once and drops the draft after that write. Nothing writes drafts any more. A diagram kept
 *   after its last write failed (`request.xml`, "Open again") is loaded and written the same way.
 * - "Rename…" next to the file name renames the file while it is open ({@link DiagramRenameDialog}): what is not written
 *   yet is written first, then the workspace's `rename` edit moves the file and rewrites every link to it; writes wait
 *   for it and go to the new name, the editor's address and the watch follow the file, and its own move is no change on
 *   disk. Undo of the rename (its toast) moves the file back, and the editor follows it there.
 * - The rest of the app is inert while it is open; links in diagrams open in the browser only when allow-listed.
 */
export function DiagramEditorOverlay() {
  const { overlayParams } = useLocation();
  const stored = useDiagramStore((s) => s.request);
  const path = overlayParams['path'];
  const create = overlayParams['create'];
  const request: DiagramRequest | null =
    stored ?? (path ? { kind: 'edit', path } : create ? { kind: 'new-file', path: create, format: formatOfPath(create) } : null);
  if (!request) return null;
  return <DiagramEditor key={request.kind === 'new' ? `new:${request.page}:${request.token}` : `${request.kind}:${request.path}`} request={request} />;
}

type Phase = { readonly kind: 'starting' } | { readonly kind: 'ready' } | { readonly kind: 'failed'; readonly message: string };

/** The last write: none yet, written, or failed (with the reason). */
type WriteState = { readonly kind: 'idle' } | { readonly kind: 'written' } | { readonly kind: 'failed'; readonly code: ErrorCode; readonly message: string };

interface Target {
  readonly path: RepoPath | null;
  readonly format: DiagramFormat;
  /** The blob the editor loaded or wrote last; `null` for a new diagram or a file deleted on disk. */
  readonly oid: string | null;
}

function DiagramEditor(props: { readonly request: DiagramRequest }) {
  const services = useServices();
  const os = services.app.info.os;
  // One request per mount (the overlay is keyed by it).
  const [request] = useState(props.request);
  const slot = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const client = useRef<DrawioClient | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [target, setTargetState] = useState<Target>(() =>
    request.kind === 'edit' ? { path: request.path, format: formatOfPath(request.path), oid: null } : { path: null, format: request.format, oid: null },
  );
  const targetRef = useRef(target);
  const setTarget = (t: Target) => {
    targetRef.current = t;
    setTargetState(t);
  };
  /** The diagram loaded and shown: writes may run. */
  const ready = useRef(false);
  /** Canonical XML of the file as the editor last loaded or wrote it (a new diagram: the empty one). */
  const baseline = useRef<string | null>(null);
  /** That version as written: what changes not written yet were made from (the base of `mergeDiagrams`, D-38). */
  const baseXml = useRef<string | null>(null);
  /** The XML of draw.io's last change (or of the load): what a write writes (draw.io's `autosave` is its `getXml`). */
  const lastXml = useRef<string | null>(null);
  /** Index of the page open at draw.io's last change (the image's page with the `current` setting, FR-DIO-07). */
  const lastPage = useRef(0);
  /**
   * F22: the page chosen for this file's image (`gitedit-image-page`) as the user wants it now, and as the file on disk
   * has it (a difference is a change to write). `null`: none chosen, the settings' export page.
   */
  const imagePageId = useRef<string | null>(null);
  const diskImagePageId = useRef<string | null>(null);
  const [chosenPage, setChosenPage] = useState<string | null>(null);
  const setImagePage = (id: string | null) => {
    imagePageId.current = id;
    setChosenPage(id);
  };
  /**
   * The version on disk was taken: its image page counts, unless the user chose another one since the last write.
   * Resolves `true` when the user's choice differs from the file's (still to be written).
   */
  const takeDiskImagePage = (xml: string): boolean => {
    const was = diskImagePageId.current;
    diskImagePageId.current = diagramImagePageId(xml);
    if (imagePageId.current === was) setImagePage(diskImagePageId.current);
    return imagePageId.current !== diskImagePageId.current;
  };
  /** The diagram's pages at the load and after each write (the image page menu; parsed per write, never per change). */
  const [pages, setPages] = useState<readonly DiagramPageInfo[]>([]);
  /** draw.io is taking the version on disk (`merge` / `load`): the change it reports is no edit of the user's. */
  const echo = useRef(false);
  const [write, setWriteState] = useState<WriteState>({ kind: 'idle' });
  const writeRef = useRef<WriteState>(write);
  const setWrite = (w: WriteState) => {
    writeRef.current = w;
    setWriteState(w);
  };
  /**
   * The last write's PNG is smaller than the diagram (B6): over the browser's canvas limit (64 megapixels, 16,384 px
   * per side), draw.io drew it at a lower scale. The header warns until a write fits again.
   */
  const [downscaled, setDownscaled] = useState(false);
  /** A write took longer than `slowMs`: "Saving…" until nothing is left to write (the queue is idle again). */
  const [slow, setSlow] = useState(false);
  const writing = useRef(false);
  /** The file was deleted on disk: nothing is written until "Put it back". */
  const [deleted, setDeletedState] = useState(false);
  const deletedRef = useRef(false);
  const setDeleted = (d: boolean) => {
    deletedRef.current = d;
    setDeletedState(d);
  };
  const putBackWanted = useRef(false);
  /**
   * Until the user's next change: "Reloaded: changed outside GitEdit.md" (the version on disk taken), or "Combined with a
   * change made outside GitEdit.md" (taken together with the changes not written yet, D-38).
   */
  const [reloaded, setReloaded] = useState<'taken' | 'combined' | null>(null);
  /** Two versions to choose from (D-38): nothing is written until the user chose in the window. */
  const [conflict, setConflictState] = useState<DiagramConflictState | null>(null);
  const conflictRef = useRef<DiagramConflictState | null>(null);
  const setConflict = (c: DiagramConflictState | null) => {
    conflictRef.current = c;
    setConflictState(c);
  };
  /** The file changed on disk again while the user chooses: the window says so; the change is taken after the choice. */
  const changedAgain = useRef(false);
  /** The version the user chose last (canonical) and its round: a conflict of that version is a follow-up. */
  const resolved = useRef<{ readonly canonical: string; readonly round: number } | null>(null);
  const conflictKey = useRef(0);
  /** "Rename…" is open: Close, Escape and Ctrl/Cmd+W answer it first. */
  const [renaming, setRenamingState] = useState(false);
  const renamingRef = useRef(false);
  const setRenaming = (r: boolean) => {
    renamingRef.current = r;
    setRenamingState(r);
  };
  /** The rename is applied: writes wait for it (and then write the new file); its own move is no change on disk. */
  const moving = useRef<Promise<void> | null>(null);
  /** The rename applied last: its Undo (the toast) moves the file back, and the editor follows it there. */
  const renamed = useRef<{ readonly from: RepoPath; readonly to: RepoPath } | null>(null);
  // FR-AI-27: the AI made the last change while the diagram is still as that change left it.
  const aiXml = useRef<string | null>(null);
  const [aiBy, setAiBy] = useState<string | null>(null);
  const [booted, setBooted] = useState(false);
  const tracking = useRef<DiagramTracking | null>(null);
  /** A change on disk reported while writing or reloading; handled once that settled. */
  const queuedDisk = useRef<DiagramDiskChange | null>(null);
  const reloading = useRef<Promise<void> | null>(null);
  /** How often the version on disk was taken (or deleted): what draw.io showed before is not written over it (D-38). */
  const diskTaken = useRef(0);
  /** The legacy draft being restored (D-28, D-36): dropped after its first write. */
  const restoring = useRef<string | null>(null);
  const mounted = useRef(true);
  const closing = useRef(false);
  /** The write that runs on after the editor closed (D-36): the file stays tracked, and its preview held, until it settled. */
  const lastWrite = useRef<Promise<void> | null>(null);
  /** What that write kept when it failed ({@link keepUnsavedDiagram}). */
  const unsaved = useRef<UnsavedDiagram | null>(null);
  const theme = useObservable(services.app.theme);
  const editorBase = services.diagrams.editorBase;
  /** What the frame's and the watcher's events and the write queue call (always the latest render's functions). */
  const handlers = useRef<{
    change(xml: string, page: number | undefined): void;
    command(command: string): void;
    disk(change: DiagramDiskChange): void;
    write(shown?: Shown): Promise<void>;
    flushWrites(): Promise<void>;
    /** "Open again" of a diagram kept while its file changed: combined with `file`, or the window asks (D-38). */
    combine(file: DiagramFileView): Promise<'combined' | 'asked'>;
  } | null>(null);
  /** When writes run (one per frame the editor holds). */
  const queue = useRef<DiagramWriteQueue | null>(null);

  // Take draw.io (the warm instance, or a new one booting) and load the diagram (or the draft being restored). The
  // theme applies on the next open (Q-36). A layout effect: the frame must go back to the pool before the slot leaves
  // the document.
  useLayoutEffect(() => {
    const el = slot.current;
    const pool = diagramEditorPool(services);
    mounted.current = true;
    if (!el || !pool) return;
    let c: DrawioClient;
    try {
      c = pool.acquire(el, { dark: services.app.theme.get() === 'dark' });
    } catch (err) {
      setPhase({ kind: 'failed', message: messageOf(err, 'The diagram editor could not start.') });
      return;
    }
    client.current = c;
    const q = new DiagramWriteQueue({
      idleMs: diagramWriteTiming.idleMs,
      write: () => handlers.current?.write() ?? Promise.resolve(),
      // "Saving…" stays through back-to-back writes and goes once everything is written (or the run failed).
      onBusy: (busy) => {
        if (!busy) setSlow(false);
      },
    });
    queue.current = q;
    let disposed = false;
    // A reused instance may still report the previous diagram until this one is loaded.
    let live = false;
    const putTarget = (t: Target) => {
      targetRef.current = t;
      setTargetState(t);
    };
    const off = c.events.subscribe((e) => {
      if (!live) return;
      if (e.type === 'change') handlers.current?.change(e.xml, e.currentPage);
      else if (e.type === 'command') handlers.current?.command(e.command);
      else if (e.type === 'open-link' && isAllowedExternalUrl(e.href)) void services.system.openExternal(e.href).catch(() => {});
    });
    void (async () => {
      try {
        let file: DiagramFileView | null = null;
        let missing: unknown = null;
        // An earlier editor of this file closed while its last write runs: read the file once it is written, or this
        // editor loads the older version and takes that write for a change outside GitEdit.md (D-36). "Starting the
        // diagram editor…" shows meanwhile.
        const before = request.kind === 'new' ? undefined : lastWrites.get(request.path);
        if (before) await before;
        if (disposed) return;
        if (request.kind === 'edit') {
          try {
            file = await services.diagrams.open(request.path);
          } catch (err) {
            if (!isGitEditError(err) || err.code !== 'NOT_FOUND') throw err;
            missing = err;
          }
        }
        // "Restore" in "Recover unsaved changes" (D-28, D-36), or "Open again" of a diagram whose write failed after its
        // editor closed: loaded here and written below.
        const draft = request.draft !== undefined ? await services.diagrams.draft(request.draft).catch(() => null) : null;
        const kept = request.xml !== undefined ? { xml: request.xml, format: null, id: null } : draft;
        if (disposed) return;
        if (missing && !kept) throw missing;
        if (file) putTarget({ path: file.path, format: file.format, oid: file.oid });
        else if (request.kind === 'edit') putTarget({ path: request.path, format: kept?.format ?? formatOfPath(request.path), oid: null });
        const disk = file ? file.xml : blankDiagramXml();
        const loaded = await c.load(kept ? kept.xml : disk);
        if (disposed) return;
        live = true;
        ready.current = true;
        lastXml.current = loaded;
        baseXml.current = kept ? disk : loaded;
        baseline.current = await canonicalDiagramXml(kept ? disk : loaded);
        diskImagePageId.current = diagramImagePageId(disk);
        // "Open again" keeps the page the user had chosen (written below with the kept diagram).
        imagePageId.current = request.kind === 'edit' && request.imagePageId !== undefined ? request.imagePageId : diskImagePageId.current;
        setChosenPage(imagePageId.current);
        setPages(pagesOf(loaded));
        if (disposed) return;
        setPhase({ kind: 'ready' });
        setBooted(true);
        c.focus();
        if (kept) {
          const keptCanonical = await canonicalDiagramXml(loaded);
          // "Open again" of a diagram kept while its file changed outside GitEdit.md: that change is combined with it, or
          // the window asks which to keep (D-38), instead of writing over it.
          const from = request.kind === 'edit' && request.base !== undefined && file ? request.base : null;
          const changed = from !== null && (await canonicalDiagramXml(from).catch(() => null)) !== baseline.current;
          if (keptCanonical === baseline.current) {
            if (kept.id !== null) void services.diagrams.discardDraft(kept.id).catch(() => {});
            // Only the page chosen for the image was not written (F22).
            if (imagePageId.current !== diskImagePageId.current) void q.writeNow();
          } else if (changed && file) {
            baseXml.current = from;
            if ((await handlers.current?.combine(file)) === 'combined') void q.writeNow();
          } else {
            restoring.current = kept.id;
            void q.writeNow();
          }
        }
      } catch (err) {
        if (!disposed) setPhase({ kind: 'failed', message: messageOf(err, 'The diagram could not be opened.') });
      }
    })();
    return () => {
      disposed = true;
      mounted.current = false;
      // Gone (Close, Escape, Ctrl/Cmd+W, history back, a link, the repository closed): what is pending, or a write that
      // failed, is written now, or after the write that runs; the overlay does not wait for it (D-36). What draw.io
      // shows is asked for before the frame goes back to the pool (its requests are answered in order, before the next
      // diagram's `load`), so the write is still this diagram's; a version on disk taken meanwhile (a reload that runs)
      // replaces it.
      if (live) {
        const released = q.release(
          () => {
            const fallback = lastXml.current ?? '';
            const xml = c.getXml().catch(() => fallback);
            const shown: Shown = { xml, page: lastPage.current, taken: diskTaken.current, base: conflictRef.current?.base ?? baseXml.current };
            return () => handlers.current?.write(shown) ?? Promise.resolve();
          },
          // Also after a write that failed, or one that still runs (should it fail, nobody would see it): written again
          // after it, or nothing when the diagram is what it wrote.
          { always: (writeRef.current.kind === 'failed' || writing.current) && !deletedRef.current },
        );
        lastWrite.current = released;
        const file = targetRef.current.path ?? (request.kind === 'new-file' ? request.path : null);
        if (file !== null) {
          lastWrites.set(file, released);
          void released.then(() => {
            if (lastWrites.get(file) === released) lastWrites.delete(file);
          });
        }
        // Closing the window, quitting and git operations wait for this write, and learn when it failed: the diagram it
        // kept is tried once more and the flush rejects while it still fails (also a flush that began before it failed).
        const offWriter = services.diagrams.registerWriter(async () => {
          await released;
          const kept = unsaved.current;
          if (kept) await flushUnsavedDiagram(services, kept.id);
        });
        void released.then(() => {
          offWriter();
          // A new diagram that was never written: its page stops waiting (closed with Close, the editor settles it).
          if (request.kind === 'new') request.settle(null);
        });
      } else q.stop();
      if (queue.current === q) queue.current = null;
      ready.current = false;
      off();
      pool.release(c);
      client.current = null;
    };
  }, [services, request]);

  // D-36: `diagrams.flushWrites` (git operations, window close, quit) writes what is pending now.
  useEffect(() => services.diagrams.registerWriter(() => handlers.current?.flushWrites() ?? Promise.resolve()), [services]);

  // The app switched between light and dark while the editor is open: draw.io follows at once (Q-36, F24), keeping the
  // diagram, its undo history and the open page. Where it cannot, the theme applies on the next open as before.
  useEffect(() => {
    const c = client.current;
    const pool = diagramEditorPool(services);
    if (!c || !pool) return;
    void pool.setDark(c, theme === 'dark').catch(() => {});
  }, [services, theme]);
  // The browser shell may go away without asking (pagehide, a hidden tab): write now.
  useEffect(() => {
    const now = () => void queue.current?.flush();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') now();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', now);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', now);
    };
  }, []);

  // FR-REPO-09: watch the file while it is open (from the first load, or once a new diagram was created).
  useEffect(() => {
    if (!booted || target.path === null) return;
    const path = target.path;
    const t = services.diagrams.track(path, targetRef.current.oid, (change) => {
      // Closed: the write that runs on expects the blob it last wrote (a change on disk meanwhile fails it, `CONFLICT`).
      // Renamed: the old name going is the editor's own move.
      if (mounted.current && targetRef.current.path === path) handlers.current?.disk(change);
    });
    tracking.current = t;
    return () => {
      // Closed with a write that runs on: the file is let go once it is written, so the page renders its picture once,
      // at that version, and the render instance stays up for its image (D-36).
      const w = lastWrite.current;
      if (w) void w.then(() => t.dispose());
      else t.dispose();
      if (tracking.current === t) tracking.current = null;
    };
  }, [services, booted, target.path]);
  useEffect(() => {
    tracking.current?.update(target.oid);
  }, [target.oid]);

  // FR-AI-41: the chat reads and changes the open diagram live (one undo step in draw.io), while it is open here.
  const availability = useObservable(services.ai.availability);
  const chatOpen = useAiUiStore((s) => s.chatOpen);
  const agent = agentShown(availability);
  useAgentCommand();
  useEffect(() => {
    const c = client.current;
    // Only while the agent may read this repository: nothing asks draw.io for AI reads otherwise.
    if (!booted || !agent || !c || typeof c.ai !== 'function' || target.path === null) return;
    const onAiEdit = (by: string | undefined) => {
      void c
        .getXml()
        .then((xml) => {
          aiXml.current = xml;
          setAiBy(by ?? 'AI');
        })
        .catch(() => {});
    };
    const { handle, dispose } = createDiagramEditorHandle(target.path, c, onAiEdit);
    const detach = services.ai.attachDiagramEditor(handle);
    return () => {
      detach();
      dispose();
    };
  }, [services, booted, agent, target.path]);

  /**
   * draw.io changed the diagram (the user, or a live AI edit): write it shortly. Nothing here grows with the diagram
   * (no parse, no canonical form: the write compares once), so a large diagram costs nothing per change (slow-disk
   * audit, finding 25).
   */
  const onChange = (xml: string, page: number | undefined) => {
    // draw.io's report of the version on disk it is taking (a reload): no edit of the user's.
    if (echo.current) return;
    lastXml.current = xml;
    if (page !== undefined) lastPage.current = page;
    // An edit of the user's after the AI's: the header's "Changed by …" goes.
    if (aiXml.current !== null && xml !== aiXml.current) {
      aiXml.current = null;
      setAiBy(null);
    }
    setReloaded(null);
    // Deleted on disk: the change stays in the editor; "Put it back" writes it.
    if (!deletedRef.current) queue.current?.changed();
  };

  /**
   * One write of draw.io's last change, or of what draw.io showed when the editor let go of its frame (`shown`); the
   * queue runs one at a time. Nothing is asked of the open editor: the image of a `.drawio.svg` / `.drawio.png` is
   * rendered by the service in the hidden render instance (`imagePage`: the export page, FR-DIO-07).
   */
  const writeDiagram = async (shown?: Shown): Promise<void> => {
    const putBack = putBackWanted.current && deletedRef.current;
    putBackWanted.current = false;
    // While the user chooses between two versions nothing is written (D-38).
    if ((!shown && !ready.current) || (deletedRef.current && !putBack) || (!shown && conflictRef.current)) return;
    writing.current = true;
    const slowTimer = setTimeout(() => setSlow(true), diagramWriteTiming.slowMs);
    let xml: string | null = null;
    try {
      if (reloading.current) await reloading.current;
      if (moving.current) await moving.current;
      xml = shown ? await shown.xml : lastXml.current;
      if (xml === null) return;
      // What draw.io showed when the editor went, and a version on disk came after it (or the user had not chosen yet):
      // never written over that version; kept with "Open again", which combines both (FR-REPO-09, D-38).
      if (shown && (shown.taken !== diskTaken.current || conflictRef.current)) {
        if (shown.base !== null && (await canonicalDiagramXml(xml)) !== (await canonicalDiagramXml(shown.base).catch(() => null)))
          keepShown(shown, xml, 'CONFLICT', 'It was changed outside GitEdit.md while you were drawing.', false);
        return;
      }
      const canonical = await canonicalDiagramXml(xml);
      const chosen = imagePageId.current;
      if (canonical === baseline.current && !putBack && chosen === diskImagePageId.current) {
        // As last loaded or written (undone, also after a failed write, or the version on disk could not be read):
        // nothing of the user's is left to write.
        if (writeRef.current.kind === 'failed') setWrite({ kind: 'idle' });
        return;
      }
      const t = targetRef.current;
      const page =
        t.format === 'drawio'
          ? undefined
          : (chosenPageIndex(xml, chosen) ?? imagePageOf(services.diagrams.exportPage(), shown ? shown.page : lastPage.current));
      const extra = page !== undefined ? { imagePage: page } : {};
      if (t.path === null) {
        if (request.kind === 'edit') return;
        // The first write creates the new diagram (and inserts a slash-menu diagram into its page).
        const created = await createRequestedDiagram(services, request, { format: t.format, xml, ...extra });
        setTarget({ path: created.path, format: t.format, oid: created.oid });
        // From now on the overlay edits that file (a reload reopens it instead of a new diagram).
        if (mounted.current) showCreatedDiagram(request, created.path);
      } else {
        const r = await services.diagrams.save({ path: t.path, xml, expectOid: t.oid, ...extra, ...(t.format !== 'drawio' ? { imagePageId: chosen } : {}) });
        setTarget({ ...targetRef.current, oid: r.oid });
        // A chosen page that is gone was dropped from the file (D-54).
        if (t.format !== 'drawio') diskImagePageId.current = chosenPageIndex(xml, chosen) !== null ? chosen : null;
        if (mounted.current) {
          setDownscaled(r.imageDownscaled === true);
          if (t.format !== 'drawio') setPages(pagesOf(xml));
        }
      }
      baseline.current = canonical;
      baseXml.current = xml;
      if (putBack) setDeleted(false);
      setWrite({ kind: 'written' });
      const draft = restoring.current;
      restoring.current = null;
      if (draft !== null) void services.diagrams.discardDraft(draft).catch(() => {});
    } catch (err) {
      const conflict = isGitEditError(err) && err.code === 'CONFLICT';
      if (conflict && !shown && targetRef.current.path !== null) {
        // The file changed on disk first: taken and combined with this change, or the window asks (FR-REPO-09, D-38).
        // When the reload took none (the file is back at the blob this write expected), the change is not written:
        // "Not saved." with Try again.
        if ((await reloadFromDisk()) === 'unchanged') setWrite(failedWrite(err, diagramWriteMessage(err)));
      } else setWrite(failedWrite(err, diagramWriteMessage(err)));
      // The editor is gone: nobody sees "Not saved." The diagram is kept for this run, with a notification. A newer
      // version on disk is never written over on its own: "Open again" combines both (D-38).
      if (shown && xml !== null)
        keepShown(
          shown,
          xml,
          isGitEditError(err) ? err.code : 'INTERNAL',
          conflict ? 'It was changed outside GitEdit.md while your last changes were being written.' : diagramWriteMessage(err),
          !conflict,
        );
    } finally {
      clearTimeout(slowTimer);
      writing.current = false;
      const queued = queuedDisk.current;
      queuedDisk.current = null;
      if (queued) onDisk(queued);
    }
  };

  /** What draw.io showed when the editor went, not written ({@link keepUnsavedDiagram}): kept with "Open again". */
  const keepShown = (shown: Shown, xml: string, code: ErrorCode, message: string, retryLater: boolean) => {
    const t = targetRef.current;
    unsaved.current = keepUnsavedDiagram(
      services,
      {
        request,
        path: t.path,
        format: t.format,
        oid: t.oid,
        xml,
        base: shown.base,
        ...(t.format !== 'drawio'
          ? {
              imagePage: chosenPageIndex(xml, imagePageId.current) ?? imagePageOf(services.diagrams.exportPage(), shown.page),
              imagePageId: imagePageId.current,
            }
          : {}),
        code,
        message,
      },
      { retry: retryLater },
    );
  };

  /** The file is gone on disk: stop writing; the editor keeps the diagram for "Put it back". */
  const markDeleted = () => {
    queue.current?.cancel();
    diskTaken.current += 1;
    restoring.current = null;
    setTarget({ ...targetRef.current, oid: null });
    setDeleted(true);
    setReloaded(null);
  };

  /**
   * Takes the version on disk, keeping draw.io's open page (`merge`, else `load`). Changes not written yet are combined
   * with it, or the window asks which to keep ({@link combineWithDisk}, D-38). A version that cannot be read as a diagram
   * is not taken: the change stays, and the header says why it is not written ("Not saved."), since every write would
   * find that version (`CONFLICT`).
   */
  const reloadFromDisk = async (): Promise<'reloaded' | 'combined' | 'asked' | 'unchanged' | 'deleted' | 'unreadable'> => {
    const c = client.current;
    const t = targetRef.current;
    if (!c || t.path === null) return 'unchanged';
    let done = () => {};
    reloading.current = new Promise<void>((r) => (done = r));
    try {
      let file: DiagramFileView;
      let wanted: string;
      try {
        file = await services.diagrams.open(t.path);
        if (file.oid === targetRef.current.oid && !deletedRef.current) return 'unchanged';
        wanted = await canonicalDiagramXml(file.xml);
      } catch (err) {
        if (isGitEditError(err) && err.code === 'NOT_FOUND') {
          markDeleted();
          return 'deleted';
        }
        setWrite(failedWrite(err, readMessage(err), 'PARSE_ERROR'));
        return 'unreadable';
      }
      // draw.io reports a change a moment after it is made: an edit made just before the other program wrote is the
      // user's too, so what draw.io shows now counts (D-38; it was taken over by the version on disk before).
      if (mounted.current && client.current === c && !echo.current) {
        const now = await c.getXml().catch(() => null);
        if (now !== null && now !== lastXml.current && !echo.current) lastXml.current = now;
      }
      // What draw.io shows now: changes not written yet, when it differs from the version they were made from and from
      // the version on disk.
      const mine = lastXml.current;
      const mineCanonical = mine === null ? null : await canonicalDiagramXml(mine).catch(() => null);
      const pending = lastXml.current !== mine || (mine !== null && mineCanonical !== baseline.current && mineCanonical !== wanted);
      queue.current?.cancel();
      diskTaken.current += 1;
      restoring.current = null;
      setTarget({ ...targetRef.current, oid: file.oid });
      setDeleted(false);
      setWrite({ kind: 'idle' });
      if (pending && baseXml.current !== null) return await combineWithDisk(file, wanted);
      baseline.current = wanted;
      baseXml.current = file.xml;
      const choiceUnwritten = takeDiskImagePage(file.xml);
      setPages(pagesOf(file.xml));
      // Gone meanwhile: the frame is back in the pool (maybe showing another diagram now). The version on disk counts
      // as taken (what the editor showed is kept, not written over it); draw.io is not touched.
      if (!mounted.current || client.current !== c) return 'reloaded';
      const shown = await show(c, file.xml);
      if (shown !== null) {
        lastXml.current = shown;
        baseline.current = await canonicalDiagramXml(shown);
        baseXml.current = shown;
      }
      queue.current?.cancel();
      // The page the user chose for the image is not in the file yet: written although the drawing is the disk's.
      if (choiceUnwritten) queue.current?.changed();
      aiXml.current = null;
      setAiBy(null);
      setReloaded('taken');
      return 'reloaded';
    } finally {
      reloading.current = null;
      done();
      const queued = queuedDisk.current;
      if (queued && !writing.current) {
        queuedDisk.current = null;
        onDisk(queued);
      }
    }
  };

  /**
   * D-38: the changes not written yet (draw.io's last change, made from `baseXml`) and the version on disk `file`
   * (canonical `wanted`), combined shape by shape (`mergeDiagrams`): shown in draw.io and written, or, where both
   * changed the same shapes, connectors or settings, the window asks and nothing is written meanwhile. The editor takes
   * `file` as the disk's version either way (its blob is what the next write expects). A conflict of the version the user
   * just chose with a newer file is a follow-up (`round` + 1).
   */
  const combineWithDisk = async (file: DiagramFileView, wanted: string): Promise<'combined' | 'asked'> => {
    const c = client.current;
    let mine = lastXml.current ?? '';
    const base = baseXml.current ?? mine;
    let merge = await mergeDiagrams(base, mine, file.xml);
    // Drawn meanwhile: combined with that (a few times at most; the window covers the editor once it asks).
    for (let i = 0; i < 3 && lastXml.current !== null && lastXml.current !== mine; i++) {
      mine = lastXml.current;
      merge = await mergeDiagrams(base, mine, file.xml);
    }
    baseline.current = wanted;
    baseXml.current = file.xml;
    takeDiskImagePage(file.xml);
    if (merge.conflicts.length) {
      const mineCanonical = await canonicalDiagramXml(mine).catch(() => null);
      const last = resolved.current;
      changedAgain.current = false;
      conflictKey.current += 1;
      setConflict({
        merge,
        base,
        round: last !== null && last.canonical === mineCanonical ? last.round + 1 : 1,
        changedAgain: false,
        key: conflictKey.current,
      });
      return 'asked';
    }
    // Gone meanwhile: what the editor showed is kept with "Open again" (its write finds the newer version).
    if (!c || !mounted.current || client.current !== c) return 'combined';
    const shown = await show(c, merge.xml());
    if (shown !== null) lastXml.current = shown;
    aiXml.current = null;
    setAiBy(null);
    setReloaded('combined');
    queue.current?.changed();
    return 'combined';
  };

  /**
   * Shows `xml` in draw.io, keeping its open page (`merge`, else `load`): what draw.io reports for it is no edit of the
   * user's. Resolves with what draw.io shows then (`null` when it took nothing).
   */
  const show = async (c: DrawioClient, xml: string): Promise<string | null> => {
    const wanted = await canonicalDiagramXml(xml).catch(() => null);
    echo.current = true;
    try {
      await c.merge(xml);
      const now = await c.getXml();
      if ((await canonicalDiagramXml(now)) !== wanted) throw new Error('draw.io merged into something else');
      return now;
    } catch {
      return await c.load(xml).catch(() => null);
    } finally {
      echo.current = false;
    }
  };

  /**
   * "Save result" in the Two versions window (D-38): draw.io shows the result and it is written at once. When the file
   * changed again meanwhile, that change is taken first: combined, or the window asks again (a follow-up).
   */
  const resolveConflict = async (choices: DiagramChoices) => {
    const k = conflictRef.current;
    const c = client.current;
    if (!k || !c) return;
    const xml = k.merge.xml(choices);
    setConflict(null);
    const again = changedAgain.current;
    changedAgain.current = false;
    const shown = await show(c, xml);
    lastXml.current = shown ?? xml;
    resolved.current = { canonical: await canonicalDiagramXml(lastXml.current).catch(() => ''), round: k.round };
    aiXml.current = null;
    setAiBy(null);
    setReloaded(null);
    if (again && (await reloadFromDisk()) !== 'unchanged') return;
    await retry();
  };

  const onDisk = (change: DiagramDiskChange) => {
    // The rename moves the file: the old name going is no change of another program's.
    if (moving.current) return;
    // The user chooses between two versions: the window says the file changed again; it is taken after the choice.
    const open = conflictRef.current;
    if (open) {
      if (change.kind === 'changed' && change.diskOid === targetRef.current.oid) return;
      changedAgain.current = true;
      if (!open.changedAgain) setConflict({ ...open, changedAgain: true });
      return;
    }
    if (writing.current || reloading.current) {
      queuedDisk.current = change;
      return;
    }
    const t = targetRef.current;
    if (t.path === null) return;
    // Only the blob the editor loaded or wrote last is its own: the file put back to an earlier version (also one this
    // editor wrote) is a change on disk. A late echo of an earlier write re-reads the file and finds the editor's blob.
    if (change.kind === 'changed' && change.diskOid === t.oid) return;
    if (change.kind === 'deleted') {
      if (t.oid === null) return;
      const r = renamed.current;
      if (r !== null && r.to === t.path)
        void followUndoneRename(r).then((followed) => {
          if (!followed && mounted.current && targetRef.current.path === t.path) markDeleted();
        });
      else markDeleted();
      return;
    }
    void reloadFromDisk();
  };

  /** Writes what is pending now and waits for it (and for a write that runs). */
  const flush = () => queue.current?.flush() ?? Promise.resolve();
  /** Writes now even without a change since the last write (Try again, Put it back). */
  const retry = () => queue.current?.writeNow() ?? Promise.resolve();
  /** Ctrl/Cmd+S: writes what is pending now (after a failed write: tries it again). */
  const writeNow = () => (writeRef.current.kind === 'failed' ? retry() : flush());
  /**
   * `diagrams.flushWrites` (git operations, window close, quit; D-36): writes what is pending, tries once more when
   * that write (or the last one) failed, and rejects with the reason when the diagram is still not written, so the
   * caller can tell the user. While the user chooses between two versions (D-38) nothing is written: it rejects, so
   * closing the window asks first.
   */
  const flushWrites = async () => {
    if (conflictRef.current)
      throw new GitEditError(
        'CONFLICT',
        `${targetRef.current.path ?? 'The diagram'} is not saved. It changed outside GitEdit.md while you were drawing; choose which version to keep first.`,
      );
    // draw.io reports a change a moment after it is made: one made just before the window closes, the app quits or a git
    // operation runs is written too (draw.io is asked once for what it shows, as when the editor closes).
    const c = client.current;
    if (c && ready.current && !echo.current && !deletedRef.current) {
      const now = await c.getXml().catch(() => null);
      if (now !== null && now !== lastXml.current && !echo.current && !conflictRef.current) onChange(now, undefined);
    }
    await flush();
    if (writeRef.current.kind === 'failed') await retry();
    const w = writeRef.current;
    if (w.kind === 'failed') throw new GitEditError(w.code, `${targetRef.current.path ?? 'The new diagram'} is not saved. ${w.message}`);
  };

  const putBack = () => {
    putBackWanted.current = true;
    void retry();
  };

  /**
   * Close, Escape, Ctrl/Cmd+W: closes at once (D-36). What draw.io shows is taken as the editor lets go of its frame,
   * and the write of what is pending (or of a write that failed) runs on after the overlay closed, registered with
   * `diagrams.flushWrites`; if it fails, the diagram is kept with a notification ({@link keepUnsavedDiagram}).
   */
  const close = () => {
    // The Two versions window is answered first (it covers the editor; Escape and Ctrl/Cmd+W do not reach past it).
    if (closing.current || conflictRef.current || renamingRef.current) return;
    closing.current = true;
    // A new diagram's page waits for that write: the editor settles it once it is done.
    closeDiagramEditor({ settle: !ready.current });
  };

  /**
   * "Rename…": what is not written yet is written first, so the file moves as the editor shows it (a write that fails,
   * or a file deleted on disk, stops the rename with the reason).
   */
  const writeBeforeRename = async () => {
    await flush();
    if (deletedRef.current) throw new GitEditError('NOT_FOUND', 'The file was deleted outside GitEdit.md. Put it back first.');
    const w = writeRef.current;
    if (w.kind === 'failed') throw new GitEditError(w.code, `The diagram is not saved. ${w.message}`);
  };

  /** Plans renaming the open file to `fileName` (the workspace's `rename` edit: every link to it follows). */
  const planRename = async (fileName: string): Promise<EditPlanView> => {
    await writeBeforeRename();
    const path = targetRef.current.path;
    if (path === null) throw new GitEditError('NOT_FOUND', 'The new diagram has no file yet.');
    return services.workspace.plan({ kind: 'rename', target: path, newFileName: fileName, renameFile: true });
  };

  /**
   * Applies the rename and moves the editor to the new file: writes wait meanwhile and then write the new file (the
   * move keeps the blob, so `oid` stays), the watch follows it and the overlay's address too ({@link showRenamedDiagram}).
   */
  const applyRename = async (plan: EditPlanView): Promise<void> => {
    await writeBeforeRename();
    const from = targetRef.current.path;
    let done = () => {};
    moving.current = new Promise<void>((r) => (done = r));
    try {
      const applied = await services.workspace.apply(plan.id);
      const to = applied.resultPath ?? plan.resultPath;
      if (from !== null && to !== null && to !== from) {
        renamed.current = { from, to };
        setTarget({ ...targetRef.current, path: to });
        if (mounted.current) showRenamedDiagram(request, from, to);
      }
    } finally {
      moving.current = null;
      done();
    }
  };

  /**
   * The renamed file went: when the old name holds it again (the rename's Undo moved it back, the blob the editor wrote
   * last), the editor follows it there like a rename; otherwise it was deleted. Writes wait meanwhile.
   */
  const followUndoneRename = async (r: { readonly from: RepoPath; readonly to: RepoPath }): Promise<boolean> => {
    let done = () => {};
    moving.current = new Promise<void>((resolve) => (done = resolve));
    try {
      const file = await services.diagrams.open(r.from).catch(() => null);
      if (!file || file.oid !== targetRef.current.oid || targetRef.current.path !== r.to) return false;
      renamed.current = null;
      setTarget({ ...targetRef.current, path: r.from });
      if (mounted.current) showRenamedDiagram(request, r.to, r.from);
      return true;
    } finally {
      moving.current = null;
      done();
    }
  };

  const onCommand = (command: string) => {
    if (command === 'save') void writeNow();
    else if (command === 'close') close();
    else if (command === 'focusHeader') header.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
  };
  useEffect(() => {
    handlers.current = {
      change: onChange,
      command: onCommand,
      disk: onDisk,
      write: writeDiagram,
      flushWrites,
      combine: (file) => combineWithDisk(file, baseline.current ?? ''),
    };
  });

  // Keys pressed while focus is in the GitEdit header (the canvas passes Ctrl/Cmd+S and +W through as commands).
  useCommand({ id: 'diagram.write', title: 'Write the diagram to disk now', keys: ['Mod+S'], priority: 300, run: () => void writeNow() });
  useCommand({ id: 'diagram.close', title: 'Close diagram editor', keys: ['Escape', 'Mod+W'], priority: 300, run: close });
  // Nothing behind the editor may react while it is open (quick open would replace it, tree keys act on hidden rows).
  useCommand({ id: 'diagram.swallow', title: 'Nothing', hidden: true, keys: SWALLOWED, priority: 300, run: () => {} });

  const name = target.path ? basename(target.path) : 'New diagram';
  const where =
    target.path ??
    (request.kind === 'new' ? `New .${target.format} file for ${basename(request.page)}` : request.kind === 'new-file' ? `New file ${request.path}` : '');
  const status = deleted ? (
    <span className="ge-diagram__warning" data-testid="diagram-deleted">
      <Icon name="alert-triangle" size={14} />
      <span>Deleted outside GitEdit.md</span>
      <Button size={30} onPress={putBack} hint="Press to write the diagram as you see it back to disk">
        Put it back
      </Button>
    </span>
  ) : slow ? (
    <span className="ge-diagram__written" data-testid="diagram-writing">
      {/* Still: it shows while the user draws, and an animation would delay every frame of the drawing (D-36). */}
      <Spinner size={13} label="Saving" still />
      Saving…
    </span>
  ) : write.kind === 'failed' ? (
    <span className="ge-diagram__error" role="alert" data-testid="diagram-write-error">
      <span className="ge-diagram__error-text" title={write.message}>
        <strong>Not saved.</strong> {write.message}
      </span>
      <Button size={30} onPress={() => void retry()} hint="Press to write the diagram to disk again">
        Try again
      </Button>
    </span>
  ) : write.kind === 'written' ? (
    <span className="ge-diagram__written" data-testid="diagram-written">
      <Icon name="check" size={13} strokeWidth={2.2} />
      {request.kind === 'new' ? 'Saved and added to the page' : 'Saved to working tree'}
    </span>
  ) : null;
  // B6: shown next to "Saved to working tree" (the file is written; only its picture is smaller).
  const smaller =
    downscaled && !deleted ? (
      <span
        className="ge-diagram__warning"
        data-testid="diagram-downscaled"
        title="The diagram is larger than a PNG image can be drawn here (64 megapixels, or 16,384 pixels on a side), so its picture was made smaller. The diagram itself is complete. Save it as .drawio.svg to keep every detail."
      >
        <Icon name="alert-triangle" size={14} />
        <span>Image made smaller</span>
      </span>
    ) : null;
  return (
    <ModalOverlay className="ge-diagram-scrim" isOpen isDismissable={false} isKeyboardDismissDisabled>
      <AriaModal className="ge-diagram-modal">
        <AriaDialog className="ge-diagram" aria-label={`Diagram editor: ${name}`} data-testid="diagram-editor">
          <header ref={header} className="ge-diagram__header">
            <Icon name="shapes" size={18} />
            <div className="ge-diagram__titles">
              <Heading slot="title" level={2} className="ge-diagram__title">
                {name}
              </Heading>
              <span className="ge-diagram__path" title={where}>
                {where}
              </span>
            </div>
            {target.path !== null && phase.kind === 'ready' && !deleted ? (
              <IconButton
                icon="pencil"
                size={28}
                iconSize={14}
                label="Rename file"
                hint="Press to rename the diagram file; links to it are updated"
                onPress={() => setRenaming(true)}
                data-testid="diagram-rename-button"
              />
            ) : null}
            {target.path !== null && target.format !== 'drawio' && phase.kind === 'ready' && !deleted && pages.length > 1 ? (
              <ImagePageMenu
                pages={pages}
                chosen={chosenPage}
                setting={services.diagrams.exportPage()}
                onChoose={(id) => {
                  if (id === imagePageId.current) return;
                  setImagePage(id);
                  void retry();
                }}
              />
            ) : null}
            <div className="ge-diagram__state" aria-live="polite">
              {aiBy !== null && !deleted ? (
                <span
                  className="ge-diagram__note"
                  data-testid="diagram-ai-note"
                  title={`Changed by ${aiBy}; written to the working tree like your own changes`}
                >
                  <span className="ge-diagram__dot is-ai" aria-hidden="true" />
                  Changed by {aiBy}
                </span>
              ) : null}
              {reloaded && !deleted ? (
                <span className="ge-diagram__note" data-testid="diagram-disk-note">
                  <span>{reloaded === 'combined' ? 'Combined with a change made outside GitEdit.md' : 'Reloaded: changed outside GitEdit.md'}</span>
                </span>
              ) : null}
              {smaller}
              {status}
            </div>
            {agent && target.path !== null ? (
              <IconButton
                icon="chat"
                size={32}
                iconSize={17}
                strokeWidth={1.75}
                label={chatOpen ? 'Close the agent' : 'Agent'}
                pressed={chatOpen}
                aria-pressed={chatOpen}
                hint={
                  chatOpen
                    ? `Press to close the agent (${formatChord(os, 'Mod+L')})`
                    : `Press to open the agent about this diagram (${formatChord(os, 'Mod+L')})`
                }
                onPress={() => toggleChat({ messageBox: availability.chat === 'ready' })}
                data-testid="diagram-agent-button"
              />
            ) : null}
            <Button size={32} onPress={() => void close()} hint="Press to close the diagram editor; your changes are written to the file">
              Close
            </Button>
          </header>
          <div className={chatOpen && agent && target.path !== null ? 'ge-diagram__body has-chat' : 'ge-diagram__body'}>
            <div ref={slot} className={`ge-diagram__frame${phase.kind === 'starting' || phase.kind === 'failed' ? ' is-hidden' : ''}`} data-theme={theme} />
            {!editorBase ? (
              <div className="ge-diagram__message">The diagram editor is not available here.</div>
            ) : phase.kind === 'failed' ? (
              <div className="ge-diagram__message" role="alert">
                {phase.message}
              </div>
            ) : phase.kind === 'starting' ? (
              <div className="ge-diagram__message">
                <Spinner size={16} label="Starting the diagram editor" />
                <span>Starting the diagram editor…</span>
              </div>
            ) : null}
            {chatOpen && agent && target.path !== null ? (
              <div className="ge-diagram__chat">
                <ChatPanel variant="diagram" />
              </div>
            ) : null}
          </div>
          {renaming && target.path !== null ? (
            <DiagramRenameDialog path={target.path} format={target.format} plan={planRename} apply={applyRename} onClose={() => setRenaming(false)} />
          ) : null}
          {conflict ? (
            <DiagramConflictDialog key={conflict.key} conflict={conflict} name={name} path={where} onResolve={(choices) => void resolveConflict(choices)} />
          ) : null}
        </AriaDialog>
      </AriaModal>
    </ModalOverlay>
  );
}

/**
 * The last write of each closed editor that still runs, by file (D-36): an editor opened on the same file meanwhile
 * reads it once that write is done. Never rejects.
 */
const lastWrites = new Map<RepoPath, Promise<void>>();

/** What draw.io showed when the editor let go of its frame: written after it closed (D-36). */
interface Shown {
  /** draw.io's answer to `getXml`, asked for before the frame went back to the pool (else its last change). */
  readonly xml: Promise<string>;
  /** Index of the page open at its last change. */
  readonly page: number;
  /** How often the version on disk had been taken by then (not written after another). */
  readonly taken: number;
  /** The version it was made from: kept with it when a newer file came meanwhile ("Open again" combines both, D-38). */
  readonly base: string | null;
}

/**
 * The page the image of a write shows (FR-DIO-07): the export page from `diagrams.exportPage()` (by default the first
 * page, whichever page is open), or with `current` the page open at draw.io's last change.
 */
function imagePageOf(setting: number | 'current', openPage: number): number {
  return setting === 'current' ? openPage : setting;
}

/**
 * F22 (FR-DIO-07): which page the image of a multi-page `.drawio.svg` / `.drawio.png` shows, for this file. Choosing
 * writes the file at once (the image of that page, the choice stored in it, `gitedit-image-page`); "Like other
 * diagrams" goes back to the settings' export page (the repo's `diagrams.exportPage`, or the page open when saving).
 */
function ImagePageMenu(props: {
  readonly pages: readonly DiagramPageInfo[];
  readonly chosen: string | null;
  readonly setting: number | 'current';
  readonly onChoose: (id: string | null) => void;
}) {
  const { pages, chosen, setting } = props;
  const name = (i: number) => pages[i]?.name || `Page-${i + 1}`;
  const chosenIndex = chosen === null ? -1 : pages.findIndex((p) => p.id === chosen);
  const settingIndex = setting === 'current' ? -1 : setting < pages.length ? setting : 0;
  const shownIndex = chosenIndex >= 0 ? chosenIndex : settingIndex;
  const label = shownIndex >= 0 ? name(shownIndex) : 'The page open when saving';
  return (
    <MenuTrigger>
      {withHint(
        <AriaButton className="ge-diagram__image-page" aria-label={`Image shows: ${label}`} data-testid="diagram-image-page">
          <Icon name="image" size={14} strokeWidth={1.9} />
          <span className="ge-diagram__image-page-label">{label}</span>
          <Icon name="chevron-down" size={11} strokeWidth={2.2} />
        </AriaButton>,
        'Press to choose which page the image of this diagram shows, in pages and on GitHub',
        'bottom',
      )}
      <Menu
        aria-label="Image shows"
        width={280}
        placement="bottom start"
        onAction={(key) => {
          const k = String(key);
          props.onChoose(k === 'default' ? null : k.slice('page:'.length));
        }}
      >
        <MenuSection title="Image shows" selectionMode="single" selectedKeys={chosenIndex >= 0 ? [`page:${chosen}`] : []}>
          {pages.map((p, i) =>
            p.id !== null ? (
              <MenuItem key={p.id} id={`page:${p.id}`} textValue={name(i)}>
                {name(i)}
              </MenuItem>
            ) : null,
          )}
        </MenuSection>
        <MenuSeparator />
        <MenuSection aria-label="Default" selectionMode="single" selectedKeys={chosenIndex < 0 ? ['default'] : []}>
          <MenuItem
            id="default"
            textValue="Like other diagrams"
            description={settingIndex >= 0 ? `${name(settingIndex)}, as set for this repository` : 'The page open when saving, as in your settings'}
          >
            Like other diagrams
          </MenuItem>
        </MenuSection>
      </Menu>
    </MenuTrigger>
  );
}

/**
 * The index of the page chosen for the image (F22) in `xml`; `null` when none is chosen or the page is gone (the
 * settings' export page then). Parses only when a page is chosen.
 */
function chosenPageIndex(xml: string, id: string | null): number | null {
  if (id === null) return null;
  const i = pagesOf(xml).findIndex((p) => p.id === id);
  return i < 0 ? null : i;
}

function pagesOf(xml: string): readonly DiagramPageInfo[] {
  try {
    return diagramPages(xml);
  } catch {
    return [];
  }
}

const SWALLOWED = ['Mod+P', 'Mod+Shift+P', 'Mod+Shift+F', 'Mod+B', 'Mod+/', 'Mod+D', 'Mod+Z', 'Mod+Shift+Z', 'Delete', 'F2'];

function formatOfPath(path: RepoPath): DiagramFormat {
  const p = path.toLowerCase();
  return p.endsWith('.drawio.png') ? 'drawio.png' : p.endsWith('.drawio') ? 'drawio' : 'drawio.svg';
}

function messageOf(err: unknown, fallback: string): string {
  return isGitEditError(err) || err instanceof Error ? err.message : fallback;
}

/** Why the version on disk could not be loaded: not a readable diagram (`PARSE_ERROR`), else the read's error. */
function readMessage(err: unknown): string {
  return isGitEditError(err) && err.code !== 'PARSE_ERROR'
    ? diagramWriteMessage(err)
    : 'The file was changed outside GitEdit.md and is not a readable diagram any more.';
}

/** The failed write state for `err`, with `code` when it is no `GitEditError`. */
function failedWrite(err: unknown, message: string, code: ErrorCode = 'INTERNAL'): WriteState {
  return { kind: 'failed', code: isGitEditError(err) ? err.code : code, message };
}
