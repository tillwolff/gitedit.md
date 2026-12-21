import { basename, Emitter, GitEditError, ValueStore, type RelPath } from '@gitedit/platform';
import { applyResolutions, mergeTexts, type MergeDocument, type Resolution } from '@gitedit/diff';
import { applyEdits, describeEncoding, diffToEdit, mapEncoding, type FileEncoding, type TextEdit } from '@gitedit/text';
import { diffTextEdits } from '@gitedit/workspace';
import { markdownRefusalMessage } from '@gitedit/markdown';
import { takeDiskText, type DiskFile, type DiskTake, type PageFile } from '../../workers/api';
import { toAppErrorView } from '../errors';
import type { FileMarks } from '../changeMarks';
import type { DiskConflictView, EditSessionState, FileInfo, PageEditSession } from '../types';
import type { RealContext } from './context';

/**
 * One open editor session (FR-EDIT-15, FR-REPO-09, D-36). The editor owns the canonical document (md-bridge
 * `CanonicalDocument`); this session mirrors its text through `update` and:
 * - keeps the file's encoding mapped through every edit (`mapEncoding`), so a write restores EOL, BOM and charset
 *   through `@gitedit/text` `encode` (untouched bytes never change, FR-EDIT-02);
 * - writes the text to the working tree 500 ms after the last change (at the latest 2 s after the first change not
 *   written), one write at a time, through the workspace worker: atomic write, `expectOid` conflict check, echo
 *   suppression; at once on `flush` and `close`, which write the text as it is when they are called (typing that goes on
 *   meanwhile keeps its own schedule, so a slow disk never keeps a flush waiting for as long as the user types);
 * - stays open while its close writes the last change: a page opened again meanwhile gets it back (its text, its
 *   tracking of the file), instead of reading the file before that write lands;
 * - reacts to disk changes: the change is taken at once and marked "changed outside GitEdit.md" (not when GitEdit's own
 *   git operation made it); edits not written yet are combined with it (git's line merge, then word by word), merged and
 *   diffed by the workspace worker so a large page that another program keeps rewriting never holds up typing
 *   ({@link DISK_CHANGE_RETRIES}); where both changed the same words, the editor keeps the user's version, nothing is
 *   written, and the page asks which to keep (`conflict`, D-37; {@link resolveConflict}); structural edits (link
 *   rewrites, restores, fixes) meet edits not written yet the same way ({@link applyStructuralEdits});
 * - keeps the page's change marks ({@link FileMarks}, FR-AI-27) in step with its text;
 * - ends when its file moves ({@link RealPageSession.movedTo}) and says where it went, and what it could not write
 *   there goes on in a session at the new path ({@link UnwrittenMove}).
 */
export interface SessionDeps {
  readonly ctx: RealContext;
  readonly onClosed: (session: RealPageSession) => void;
  /**
   * Every change of the session's text, synchronously (typing, reloads, structural edits, fixes): `edits` lead from
   * `prev` to `session.text` (the checks re-anchor their problems through them, FR-CHECK-03). Keep it cheap: it runs
   * on the typing path.
   */
  readonly onTextChange?: (session: RealPageSession, prev: string, edits: readonly TextEdit[]) => void;
}

export interface SessionOpenInput {
  readonly path: RelPath;
  /** The file (the base of the first write). */
  readonly disk: PageFile;
  /** What the session starts from instead of the file's text: the edits of a page that moved here ({@link UnwrittenMove}). */
  readonly carried?: CarriedEdits;
}

/**
 * The edits of a page that the session at its file's new path takes over (D-36): its text not written yet, why the last
 * write failed (`null`: none failed), and the choice between two versions it was waiting for (D-37).
 */
export interface CarriedEdits {
  readonly text: string;
  readonly encoding: FileEncoding;
  readonly error: EditSessionState['error'];
  readonly conflict: {
    readonly doc: MergeDocument;
    readonly ours: string;
    readonly own: boolean;
    readonly changedAgainOwn: boolean | null;
    readonly view: DiskConflictView;
  } | null;
}

/**
 * What a page whose file moved could not write at the new path ({@link RealPageSession.movedTo}): the file as the page
 * knew it there (a move keeps the blob) and its edits, for a session there to go on with.
 */
export interface UnwrittenMove {
  readonly disk: PageFile;
  readonly carried: CarriedEdits;
}

type Incoming = {
  readonly edits: readonly TextEdit[];
  readonly text: string;
  readonly reason: 'external-reload' | 'link-rewrite' | 'restore' | 'fix' | 'ai';
  readonly addToHistory: boolean;
};

/** Who changed a range marked `external` (FR-AI-27, D-36). */
export const OUTSIDE_GITEDIT = 'outside GitEdit.md';

/** Idle time after the last change before the page is written (D-36). */
export const WRITE_DELAY_MS = 500;
/** Longest wait from the first change not written, while changes keep coming (D-36). */
export const WRITE_MAX_WAIT_MS = 2000;
/** Conflicting writes in a row (the file keeps changing on disk) before the session gives up until the next change. */
const MAX_CONFLICT_RETRIES = 3;
/**
 * Times the workspace worker computes a change on disk again because the user typed at it meanwhile, before the
 * session merges on the main thread itself (D-36 "Slow disks never hold up the editors").
 */
export const DISK_CHANGE_RETRIES = 3;

export class RealPageSession {
  readonly id: string;
  path: RelPath;
  readonly state: ValueStore<EditSessionState>;
  readonly incoming = new Emitter<Incoming>();
  readonly api: PageEditSession;
  /** What is on disk as far as this session knows (the base of the next write). `oid: null` = the file does not exist. */
  disk: { text: string; oid: string | null; encoding: FileEncoding };
  text: string;
  encoding: FileEncoding;
  closed = false;
  /**
   * Holders of the session: every `openEditor` of the page adds one (the page screen, an AI edit of a page; FR-AI-22);
   * `close()` lets go of one and the session ends when none is left.
   */
  holders = 1;
  /** The page's change marks (FR-AI-27, D-36); they outlive the session. */
  marks: FileMarks;
  /**
   * git's conflict markers in the page (FR-GIT-03, FR-GIT-07) as Read finds them: its `conflict-marker-size` and whether
   * git reports the file as conflicted; set by `openEditor` every time an editor opens the page, and when git's
   * conflicted files change ({@link setConflictMarkers}).
   */
  conflictMarkers: PageEditSession['conflictMarkers'] = undefined;
  readonly conflictMarkersChanged = new Emitter<void>();
  /** The next `update` whose text equals this was caused by us (reload, AI edit, fix): its encoding is already mapped. */
  #expect: { text: string; encoding: FileEncoding } | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** When the oldest change not written yet was made (`null`: everything is written). */
  #pendingSince: number | null = null;
  #writing: Promise<void> | null = null;
  /** Changes of the text so far (D-36): a flush writes at least the generation it was called at. */
  #gen = 0;
  /** The generation the last successful write put on disk. */
  #writtenGen = 0;
  /** The highest generation a running flush or close waits for; the write loop goes on until it is on disk. */
  #flushTarget = 0;
  /** Counts `close` and {@link revive}: only the latest close ends the session. */
  #closeEpoch = 0;
  /** Disk reactions run one at a time, after a write in flight. */
  #diskQueue: Promise<void> = Promise.resolve();
  /**
   * The last change taken from disk as made outside GitEdit.md: its blob and the marks it added. A structural edit
   * that turns out to be that change (a write met it as a conflict while the edit ran) takes the marks away again.
   */
  #takenOutside: { readonly oid: string; readonly ids: ReadonlySet<string> } | null = null;
  /**
   * The two versions waiting for the user's choice (D-37; `state.conflict` shows them): the merge document, the user's
   * text it was made from, and whether GitEdit's own git operation made the change on disk (no marks then).
   */
  #conflict: { readonly doc: MergeDocument; readonly ours: string; readonly own: boolean } | null = null;
  /** Whether every change on disk that came while the user chose was GitEdit's own (`null`: none came). */
  #changedAgainOwn: boolean | null = null;
  /** The version the user chose last and its round: a conflict of that text with a newer file is a follow-up. */
  #resolved: { readonly text: string; readonly round: number } | null = null;
  #deps: SessionDeps;

  constructor(deps: SessionDeps, input: SessionOpenInput) {
    this.#deps = deps;
    const { ctx } = deps;
    this.id = ctx.nextId('session');
    this.path = input.path;
    const d = input.disk;
    const c = input.carried;
    this.disk = { text: d.text, oid: d.oid, encoding: d.encoding };
    this.text = c?.text ?? d.text;
    this.encoding = c?.encoding ?? d.encoding;
    this.marks = ctx.marks.for(this.path, this.text);
    if (c?.conflict) {
      this.#conflict = { doc: c.conflict.doc, ours: c.conflict.ours, own: c.conflict.own };
      this.#changedAgainOwn = c.conflict.changedAgainOwn;
    }
    this.state = new ValueStore<EditSessionState>({
      writing: false,
      lastWrittenAt: null,
      deleted: false,
      conflict: c?.conflict?.view ?? null,
      readOnlyReason: d.readOnlyReason,
      error: c?.error ?? null,
      movedTo: null,
    });

    const startText = this.text;
    const initial: PageEditSession['initial'] = { text: this.text, encoding: this.encoding, baseOid: d.oid };
    const api: Omit<PageEditSession, 'path' | 'changeMarks'> = {
      id: this.id,
      initial,
      fileInfo: fileInfoOf(this.encoding),
      state: this.state,
      update: (change) => this.update(change),
      flush: () => this.flush(),
      putBack: () => this.putBack(),
      resolveConflict: (r) => this.resolveConflict(r),
      checkMarkdown: () => this.checkMarkdown(),
      incoming: this.incoming,
      conflictMarkersChanged: this.conflictMarkersChanged,
      applyAiEdit: (edits, o) => this.applyAiEdit(edits, o.by, o.expect, o.created),
      close: () => this.close(),
    };
    // `path` and the marks follow the session (a move re-points both).
    Object.defineProperty(api, 'path', { get: () => this.path, enumerable: true });
    Object.defineProperty(api, 'changeMarks', { get: () => this.marks.value, enumerable: true });
    Object.defineProperty(api, 'conflictMarkers', { get: () => this.conflictMarkers, enumerable: true });
    // An editor that opens after the text changed without one (an AI edit while only Read had the page) starts from the
    // current text.
    Object.defineProperty(api, 'initial', {
      get: () => (this.text === startText ? initial : { text: this.text, encoding: this.encoding, baseOid: this.disk.oid }),
      enumerable: true,
    });
    this.api = api as PageEditSession;
  }

  /** The text differs from the file as last written or read: a write is due. */
  get pending(): boolean {
    return this.text !== this.disk.text;
  }

  // --- typing path (synchronous, cheap) ------------------------------------------------------------------------------
  /** Sets {@link conflictMarkers}; the open editor follows when they changed. */
  setConflictMarkers(markers: PageEditSession['conflictMarkers']): void {
    const was = this.conflictMarkers;
    this.conflictMarkers = markers;
    if (was?.size !== markers?.size || was?.conflicted !== markers?.conflicted) this.conflictMarkersChanged.emit();
  }

  update(change: {
    readonly edits: readonly TextEdit[];
    readonly text: string;
    readonly selection?: { readonly anchor: number; readonly head: number };
  }): void {
    if (this.closed) {
      // Typed into a page whose session ended (its file moved): not written, and the page says so.
      if (this.closedForGood && change.text !== this.text) this.#ended();
      return;
    }
    const exp = this.#expect;
    const echo = exp !== null && change.text === exp.text;
    if (echo) {
      this.encoding = exp.encoding;
      this.#expect = null;
    } else if (change.edits.length) {
      this.encoding = mapEncoding(this.encoding, change.edits);
    }
    if (change.text !== this.text && !change.edits.length && !echo) {
      // A full-text update without edits (should not happen): keep the encoding consistent with the text.
      this.encoding = mapEncoding(this.encoding, diffToEdit(this.text, change.text));
    }
    const prev = this.text;
    this.text = change.text;
    if (prev === this.text) return;
    this.#textChanged(prev, change.edits.length ? change.edits : null, null);
    this.#schedule();
  }

  /**
   * An AI edit (FR-AI-22): edits relative to the current text, as one undoable change in the editor (`incoming`, reason
   * `ai`, its own undo step) or, without an editor, straight into the session. Marked (FR-AI-27) and written like the
   * user's edits. `created`: a page the AI just created, marked as its change also when the edits leave its text as the
   * new page has it (a title only).
   */
  applyAiEdit(edits: readonly TextEdit[], by: string, expect?: string, created = false): void {
    if (this.closed) throw new GitEditError('CONFLICT', `${basename(this.path)} is no longer open.`, { details: { path: this.path } });
    this.#refuseWhileChoosing();
    if (expect !== undefined && expect !== this.text)
      throw new GitEditError('CONFLICT', `${basename(this.path)} changed meanwhile. Read it again.`, { details: { path: this.path } });
    if (created && applyEdits(this.text, edits) === this.text) return this.marks.add(edits, this.text, 'ai', by, this.#deps.ctx.now().toISOString());
    this.#applyOwn(edits, 'ai', { kind: 'ai', by });
  }

  /**
   * Applies fix edits (relative to the current text) as one undoable change in the editor (FR-CHECK-08): the editor
   * takes them through `incoming` (reason `fix`, added to its history) and mirrors them back through `update`.
   */
  applyFix(edits: readonly TextEdit[]): void {
    if (this.closed) throw new GitEditError('CONFLICT', `${basename(this.path)} is no longer open.`, { details: { path: this.path } });
    this.#refuseWhileChoosing();
    this.#applyOwn(edits, 'fix', null);
  }

  /** Replaces the text as one undoable change (recovery "Restore" of a draft kept by an earlier version, D-36). */
  replaceText(text: string): void {
    if (this.closed) throw new GitEditError('CONFLICT', `${basename(this.path)} is no longer open.`, { details: { path: this.path } });
    this.#refuseWhileChoosing();
    this.#applyOwn(diffTextEdits(this.text, text), 'restore', null);
  }

  /** While the user chooses between two versions (D-37) nothing else changes the page: their choice would drop it. */
  #refuseWhileChoosing(): void {
    if (this.#conflict)
      throw new GitEditError('CONFLICT', `${basename(this.path)} changed outside GitEdit.md while it was edited. Choose which version to keep first.`, {
        details: { path: this.path },
      });
  }

  #applyOwn(edits: readonly TextEdit[], reason: 'ai' | 'fix' | 'restore', mark: { kind: 'ai' | 'external'; by: string } | null): void {
    const prev = this.text;
    const next = applyEdits(prev, edits);
    if (next === prev) return;
    const encoding = mapEncoding(this.encoding, edits);
    this.#expect = { text: next, encoding };
    this.text = next;
    this.encoding = encoding;
    this.#textChanged(prev, edits, mark);
    this.incoming.emit({ edits, text: next, reason, addToHistory: true });
    this.#schedule();
  }

  /** Tells the deps about a text change (`edits` from `prev`, computed when unknown) and moves or adds the marks. */
  #textChanged(prev: string, edits: readonly TextEdit[] | null, mark: { kind: 'ai' | 'external'; by: string } | null): void {
    if (prev === this.text) return;
    this.#gen++;
    const known = edits ?? diffTextEdits(prev, this.text);
    if (mark) this.marks.add(known, this.text, mark.kind, mark.by, this.#deps.ctx.now().toISOString());
    else this.marks.map(known, this.text);
    this.#deps.onTextChange?.(this, prev, known);
  }

  // --- writing (D-36) ------------------------------------------------------------------------------------------------
  /** A change is waiting: (re)starts the write timer. */
  #schedule(): void {
    if (this.closed || this.state.get().deleted || this.#conflict) return;
    if (!this.pending) {
      if (this.#timer) clearTimeout(this.#timer);
      this.#timer = null;
      this.#pendingSince = null;
      if (!this.#writing) this.#setWriting(false);
      // The file has the text again (Undo back to it, a change on disk): a failed write no longer matters.
      if (this.state.get().error) this.state.update((s) => ({ ...s, error: null }));
      return;
    }
    const { deps } = this.#deps.ctx;
    const now = Date.now();
    this.#pendingSince ??= now;
    const delay = Math.max(0, Math.min(deps.writeDelayMs ?? WRITE_DELAY_MS, this.#pendingSince + (deps.writeMaxWaitMs ?? WRITE_MAX_WAIT_MS) - now));
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#kick();
    }, delay);
    this.#setWriting(true);
  }

  #setWriting(writing: boolean): void {
    if (this.state.get().writing !== writing) this.state.update((s) => ({ ...s, writing }));
  }

  /**
   * Writes a pending change now and resolves when the file has the text as it was when `flush` was called (or a later
   * one). Rejects with a `GitEditError` when it does not: `NOT_FOUND` (the file was deleted on disk; nothing is written
   * until "Put it back"), `CONFLICT` (the user's edits and a change on disk changed the same words: nothing is written
   * until the user chose, `state.conflict`), or the code of the failed write (`state.error`). Typing that goes on
   * meanwhile is written on its own schedule: a flush does not wait for it (D-36; with slow writes the caller would
   * otherwise wait for as long as the user types).
   */
  async flush(): Promise<void> {
    if (this.#lost) throw this.#ended();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#writeUpTo(this.#gen);
    const s = this.state.get();
    const name = basename(this.path);
    const details = { details: { path: this.path } };
    if (s.deleted) throw new GitEditError('NOT_FOUND', `${name} was deleted on disk. Nothing is written until it is put back.`, details);
    if (s.conflict)
      throw new GitEditError(
        'CONFLICT',
        `${name} changed outside GitEdit.md while it was edited. Nothing is written until you choose which version to keep.`,
        details,
      );
    if (s.error) throw new GitEditError(s.error.code, s.error.message, details);
  }

  #kick(): Promise<void> {
    if (!this.#writing) this.#writing = this.#writeLoop().finally(() => (this.#writing = null));
    return this.#writing;
  }

  /** Writes until generation `target` (or a later text) is on disk, nothing is pending, or the write failed. */
  async #writeUpTo(target: number): Promise<void> {
    if (target > this.#flushTarget) this.#flushTarget = target;
    // A run that was just ending when this came did not see the target: one more run then.
    do await this.#kick();
    while (this.pending && this.#writtenGen < target && !this.state.get().deleted && !this.#conflict && !this.closedForGood && !this.state.get().error);
  }

  async #writeLoop(): Promise<void> {
    let conflicts = 0;
    try {
      while (this.pending && !this.state.get().deleted && !this.#conflict && !this.closedForGood) {
        // A change made during the last write has its own timer, once what a flush or close asked for is written.
        if (this.#timer && this.#writtenGen >= this.#flushTarget) return;
        const r = await this.#writeOnce();
        if (r === 'failed') return;
        if (r === 'conflict' && ++conflicts > MAX_CONFLICT_RETRIES) {
          // Not written; the next change (or Try again) tries again.
          this.state.update((s) => ({ ...s, error: { code: 'CONFLICT', message: 'Another program keeps changing the file.' } }));
          return;
        }
      }
    } finally {
      if (!this.#timer) this.#setWriting(false);
      // A write that failed after the text went back to the file's (Undo during the write) leaves nothing unsaved.
      if (!this.pending && this.state.get().error) this.state.update((s) => ({ ...s, error: null }));
    }
  }

  /** Set once the session is detached (no writes after that). */
  closedForGood = false;
  /**
   * Set as soon as the file moved ({@link movedTo}), while the session still finishes its write in flight before it
   * ends: no page gets it again (one opened at the new path is a new session, NFR-10 for a case-only rename).
   */
  movedAway = false;
  /** Something was typed, put back or chosen after the session ended: it was not written, and `flush` says so. */
  #lost = false;

  /**
   * Input that reached the session after it ended (the page still showed it): nothing of it is written, so the page
   * says so instead of "saved" (`error`, D-36), and where the file went. Returns the error for the caller to throw.
   */
  #ended(): GitEditError {
    this.#lost = true;
    const name = basename(this.path);
    const to = this.state.get().movedTo;
    const message = to
      ? `${name} moved to ${to}. What you typed here was not saved: open the page there to go on.`
      : `${name} is no longer open. What you typed here was not saved: open the page again to go on.`;
    const s = this.state.get();
    if (s.error?.message !== message || s.deleted || s.conflict || s.writing)
      this.state.update((st) => ({ ...st, writing: false, deleted: false, conflict: null, error: { code: 'NOT_FOUND', message } }));
    return new GitEditError('NOT_FOUND', message, { details: { path: this.path, ...(to ? { movedTo: to } : {}) } });
  }

  async #writeOnce(): Promise<'written' | 'conflict' | 'failed'> {
    const { ctx } = this.#deps;
    const text = this.text;
    const gen = this.#gen;
    const encoding = text === this.disk.text ? this.disk.encoding : this.encoding;
    this.#pendingSince = null;
    ctx.notePageWrite();
    try {
      const r = await ctx.workspaceWorker.savePage(this.path, text, { encoding, expectOid: this.disk.oid });
      this.disk = { text, oid: r.oid, encoding };
      if (gen > this.#writtenGen) this.#writtenGen = gen;
      // One state change per write (the page screen and the editor follow it): `writing` ends with it when nothing is
      // left to write.
      const done = !this.pending && !this.#timer;
      const s = this.state.get();
      if (s.error !== null || !r.unchanged || (done && s.writing))
        this.state.update((st) => ({
          ...st,
          error: null,
          ...(r.unchanged ? {} : { lastWrittenAt: ctx.now().toISOString() }),
          ...(done ? { writing: false } : {}),
        }));
      if (!r.unchanged) ctx.invalidations.emit({ scope: 'page', path: this.path });
      return 'written';
    } catch (err) {
      const e = toAppErrorView(err);
      if (e.code === 'CONFLICT') {
        // The file changed on disk since the last write (another app was faster than the watcher): take that change
        // first (merged with what is not written), then write again.
        await this.#takeDisk(ctx.ownOperationRunning());
        return 'conflict';
      }
      this.state.update((s) => ({ ...s, error: { code: e.code, message: e.message } }));
      return 'failed';
    }
  }

  /** "Put it back" after the file was deleted on disk: writes the editor's text as the file again. */
  async putBack(): Promise<void> {
    if (this.closedForGood) throw this.#ended();
    if (this.closed || !this.state.get().deleted) return;
    this.disk = { text: '', oid: null, encoding: this.disk.encoding };
    this.state.update((s) => ({ ...s, deleted: false }));
    void this.#deps.ctx.workspaceWorker.trackOpen(this.path, { oid: null }).catch(() => {});
    await this.flush();
  }

  /** One more holder ({@link holders}). */
  retain(): void {
    this.holders++;
  }

  /**
   * Opened again while its close still writes the last change (Back right after following a link, the AI opening the
   * page the user just left; D-36): the session stays, with its text and its tracking of the file, instead of a new one
   * that would read the file before that write lands (and take the user's own edit as a change made outside GitEdit.md).
   */
  revive(): void {
    this.#closeEpoch++;
    this.closed = false;
    this.holders = 1;
    if (this.pending && !this.#writing) this.#schedule();
  }

  /**
   * Lets go of one holder; the session ends when none is left (writing what is pending first), or at once with `force`.
   * `keep`: the edits a page took over from a move ({@link CarriedEdits}) stay when they cannot be written either: the
   * session stays, a notification opens the page, and the page opened again gets them back ({@link revive}).
   */
  async close(o: { readonly force?: boolean; readonly keep?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (!o.force && --this.holders > 0) return;
    const { ctx } = this.#deps;
    this.closed = true;
    const epoch = ++this.#closeEpoch;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.pending && !this.state.get().deleted && !this.#conflict) {
      await this.#writeUpTo(this.#gen).catch(ctx.onError);
      // Opened again meanwhile ({@link revive}): the page shows the failure itself.
      if (this.#closeEpoch !== epoch) return;
      const failed = this.state.get().error;
      if (failed && this.pending) {
        const keep = o.keep === true && !o.force;
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'error',
          message: `${basename(this.path)} could not be written: ${failed.message}${keep ? ' Your last edits are kept: open the page to try again.' : ''}`,
          error: toAppErrorView(new GitEditError(failed.code, failed.message, { details: { path: this.path } })),
          ...(keep ? { action: { label: 'Open page', kind: 'open-page', targetId: this.path } as const } : {}),
        });
        if (keep) return;
      }
    } else await this.#writing?.catch(() => {});
    if (this.#closeEpoch !== epoch) return;
    if (this.#conflict) {
      const name = basename(this.path);
      if (!o.force) {
        // D-37: the user's version waits for their choice (also when the close's own write met the change). The session
        // stays: the page opened again gets it back with the choice ({@link revive}), and closing the window asks first
        // (`pending`).
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'warning',
          message: `${name} changed outside GitEdit.md while you were editing it. Your last edits are not saved until you choose which version to keep.`,
          action: { label: 'Open page', kind: 'open-page', targetId: this.path },
        });
        return;
      }
      ctx.notifications.emit({
        id: ctx.nextId('n'),
        kind: 'error',
        message: `${name}: your last edits were not saved. The file changed outside GitEdit.md at the same place, and no version was chosen.`,
      });
    }
    // The worker stops watching the file before the session leaves the table: a page opened from now on reads the file
    // and tracks it anew, after this on the worker's port (one registration per path).
    const untracked = ctx.workspaceWorker.untrackOpen(this.path).catch(() => {});
    // Text that never reached the file (the write failed) leaves with the session: Read showed it while the session was
    // open (`pages.view`), so it reads the file again (the notification above says why the edit is not in it).
    const unwritten = this.pending;
    this.#detach();
    if (unwritten) ctx.invalidations.emit({ scope: 'page', path: this.path });
    await untracked;
  }

  /** Leaves the session table (no more writes). */
  #detach(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.closed = true;
    this.closedForGood = true;
    this.#deps.onClosed(this);
  }

  // --- the parser's limits (R3-15, #186) -----------------------------------------------------------------------------
  /**
   * Whether the Markdown parser may be given `text` (by default the session's text): the main thread's parse guard
   * answers, and `state.tooComplex` says why not. The editor then shows the page in Source only. A guard that fails
   * for another reason (not the page's) leaves the page as it was.
   */
  async checkMarkdown(text: string = this.text): Promise<void> {
    let reason: string | null;
    try {
      const refusal = await this.#deps.ctx.pages.check(text);
      reason = refusal ? markdownRefusalMessage(refusal) : null;
    } catch (err) {
      this.#deps.ctx.onError(err);
      return;
    }
    if ((this.state.get().tooComplex ?? null) !== reason) this.state.update((s) => ({ ...s, tooComplex: reason }));
  }

  // --- disk changes ------------------------------------------------------------------------------------------------
  /**
   * FR-REPO-09, D-36: the file changed or was deleted on disk (not by this session). `own`: GitEdit's own git operation
   * made the change (no marks).
   */
  onDiskChanged(kind: 'changed' | 'deleted', diskOid: string | null, own: boolean): Promise<void> {
    const run = async () => {
      if (this.closedForGood) return;
      // A write in flight finishes first (it may meet the change as a conflict and take it already).
      await this.#writing?.catch(() => {});
      if (this.closedForGood) return;
      if (this.#conflict) {
        if (kind === 'changed' && diskOid === this.disk.oid) return;
        this.#changedAgain(own);
        return;
      }
      // Deleted: gone, or back already (removed and written again), which the read tells.
      if (kind === 'deleted' && this.disk.oid === null) return;
      if (kind === 'changed' && diskOid !== null && diskOid === this.disk.oid && !this.state.get().deleted) return;
      await this.#takeDisk(own);
    };
    this.#diskQueue = this.#diskQueue.then(run, run);
    return this.#diskQueue;
  }

  /**
   * Takes the file's version on disk ({@link #applyDiskTake}). The workspace worker reads the file and does the merge
   * and the diff (`diskChange`), so a large page another program keeps rewriting never holds up typing (D-36 "Slow
   * disks never hold up the editors"). Its answer is taken only for the disk state and the texts it was computed from:
   * - a write or another change taken meanwhile (a write that meets the change as a conflict takes it itself) makes any
   *   answer stale, "missing" too: the worker is asked again (each such round follows a write or a take, so this ends);
   * - typing meanwhile that stays away from the change is carried over ({@link rebaseDiskTake});
   * - otherwise (typing at the change, or an answer that asks the user to choose, which must show what they typed) the
   *   worker computes again with the current text, at most {@link DISK_CHANGE_RETRIES} times, and then the session
   *   merges the file it read last itself (read for the disk state the session still has, so never over a newer write);
   * - while the user chooses between two versions nothing is taken: the newer change waits for their choice.
   */
  async #takeDisk(own: boolean): Promise<void> {
    const ws = this.#deps.ctx.workspaceWorker;
    for (let retries = 0; ;) {
      const disk = this.disk;
      const ours = this.text;
      const deleted = this.state.get().deleted;
      const r = await ws.diskChange(this.path, { ours, ...(ours !== disk.text ? { base: disk.text } : {}), ...(deleted ? {} : { knownOid: disk.oid }) });
      // Closed or moved while reading: the worker no longer tracks the page, and nothing is shown any more.
      if (this.closedForGood || this.#conflict) return;
      // The file is what the session had when it was read: nothing to take (a later change is reported again; a write
      // or a take meanwhile is newer).
      if (r.kind === 'same') return;
      if (this.disk !== disk || this.state.get().deleted !== deleted) continue;
      if (r.kind === 'missing') {
        if (this.disk.oid !== null) this.#markDeleted();
        return;
      }
      const take: DiskTake = { next: r.conflict ? ours : (r.merged ?? r.file.text), edits: r.edits, conflict: r.conflict };
      // A page that arrives too complex for the Markdown parser (a pull brought it, R3-15) goes to the editor only after
      // the session says so: the editor then shows it in Source before it gets the text, never in the visual editor.
      await this.checkMarkdown(take.next);
      if (this.closedForGood || this.#conflict) return;
      if (this.disk !== disk || this.state.get().deleted !== deleted) continue;
      if (this.text === ours) return this.#applyDiskTake(r.file, take, own);
      const carried = rebaseDiskTake(ours, this.text, take);
      if (carried) return this.#applyDiskTake(r.file, carried, own);
      if (retries++ >= DISK_CHANGE_RETRIES) return this.#takeDiskFile(r.file, own);
    }
  }

  /**
   * The file is gone on disk: writes stop until "Put it back". The worker then tracks the page as missing, so a file
   * that comes back (also with the same content) is reported as a change and taken ({@link onDiskChanged}).
   */
  #markDeleted(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#pendingSince = null;
    this.state.update((s) => ({ ...s, deleted: true, writing: false }));
    void this.#deps.ctx.workspaceWorker.trackOpen(this.path, { oid: null }).catch(() => {});
  }

  /**
   * The fallback of {@link #takeDisk}: the session merges `disk` with its texts itself, on the main thread
   * ({@link takeDiskText}, the worker's computation).
   */
  #takeDiskFile(disk: DiskFile, own: boolean): void {
    if (disk.oid === this.disk.oid && !this.state.get().deleted) return;
    this.#applyDiskTake(disk, takeDiskText(this.path, this.disk.text, this.text, disk.text), own);
  }

  /**
   * Takes the file's version on disk (`take` leads from the current text to the editor's next one): edits not written
   * yet are combined with it (against the last written text); where both changed the same words, the user chooses
   * ({@link #enterConflict}). The same holds for a file that comes back after it was deleted (the edits made meanwhile
   * were not written).
   */
  #applyDiskTake(disk: DiskFile, take: DiskTake, own: boolean): void {
    if (take.conflict) return this.#enterConflict(disk, take.conflict, own);
    const ours = this.text;
    const theirs = disk.text;
    const { next, edits } = take;
    this.disk = { text: theirs, oid: disk.oid, encoding: disk.encoding };
    const encoding = next === theirs ? disk.encoding : mapEncoding(this.encoding, edits);
    void this.#deps.ctx.workspaceWorker.trackOpen(this.path, { oid: disk.oid }).catch(() => {});
    if (this.state.get().deleted) this.state.update((s) => ({ ...s, deleted: false }));
    this.#takenOutside = null;
    if (next !== ours) {
      this.#expect = { text: next, encoding };
      this.text = next;
      this.encoding = encoding;
      this.#textChangedOnDisk(ours, edits, own, disk.oid);
      this.incoming.emit({ edits, text: next, reason: 'external-reload', addToHistory: false });
    } else this.encoding = encoding;
    this.#schedule();
  }

  /** A change on disk reached the text: marked "changed outside GitEdit.md" unless GitEdit made it (`own`). */
  #textChangedOnDisk(prev: string, edits: readonly TextEdit[] | null, own: boolean, oid: string): void {
    if (own) return this.#textChanged(prev, edits, null);
    const before = new Set(this.marks.value.get().map((m) => m.id));
    this.#textChanged(prev, edits, { kind: 'external', by: OUTSIDE_GITEDIT });
    this.#takenOutside = { oid, ids: new Set(this.marks.value.get().flatMap((m) => (before.has(m.id) ? [] : [m.id]))) };
  }

  /**
   * D-37: the edits not written yet and the change on disk changed the same words. The editor keeps the user's version
   * (nothing jumps, nothing is lost), the session takes the file's as the disk's (the next write is checked against it)
   * and writes nothing until the user chose ({@link resolveConflict}). A conflict of the version the user just chose
   * with a newer file is a follow-up (`round` + 1).
   */
  #enterConflict(disk: RealPageSession['disk'], doc: MergeDocument, own: boolean): void {
    this.disk = { text: disk.text, oid: disk.oid, encoding: disk.encoding };
    void this.#deps.ctx.workspaceWorker.trackOpen(this.path, { oid: disk.oid }).catch(() => {});
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#pendingSince = null;
    this.#takenOutside = null;
    this.#changedAgainOwn = null;
    this.#conflict = { doc, ours: this.text, own };
    const round = this.#resolved?.text === this.text ? this.#resolved.round + 1 : 1;
    this.state.update((s) => ({
      ...s,
      deleted: false,
      writing: false,
      conflict: { at: this.#deps.ctx.now().toISOString(), doc, round, changedAgain: false },
    }));
  }

  /** The file changed on disk again while the user chooses: the window says so, the change waits for their choice. */
  #changedAgain(own: boolean): void {
    this.#changedAgainOwn = own && (this.#changedAgainOwn ?? true);
    this.state.update((s) => (s.conflict && !s.conflict.changedAgain ? { ...s, conflict: { ...s.conflict, changedAgain: true } } : s));
  }

  /**
   * The user chose what to keep (D-37; {@link PageEditSession.resolveConflict}): the result is applied as one undoable
   * change, the parts that came from the file marked "changed outside GitEdit.md" (what the user wrote in the window is
   * theirs), and written at once. When the file changed again meanwhile, that change is taken first (combined, or the
   * page asks again, a follow-up); otherwise the write meets any later change itself.
   */
  resolveConflict(resolutions: Readonly<Record<string, Resolution | null>>): void {
    if (this.closedForGood) {
      this.#ended();
      return;
    }
    const c = this.#conflict;
    if (!c) return;
    const chosen: Record<string, Resolution> = {};
    const fromDisk: Record<string, Resolution> = {};
    for (const r of c.doc.regions) {
      const res = resolutions[r.id] ?? { kind: 'mine' };
      chosen[r.id] = res;
      fromDisk[r.id] = res.kind === 'edited' ? { kind: 'mine' } : res;
    }
    const prev = this.text;
    let result = applyResolutions(c.doc, chosen).text;
    let steps = [applyResolutions(c.doc, fromDisk).text, result];
    // Typed while the window was open (it covers the editor, so only in a race): kept where it combines with the choice.
    if (prev !== c.ours) {
      result = mergeTexts(c.ours, prev, result) ?? result;
      steps = [result];
    }
    const againOwn = this.#changedAgainOwn;
    const round = this.state.get().conflict?.round ?? 1;
    this.#conflict = null;
    this.#changedAgainOwn = null;
    this.#resolved = { text: result, round };
    this.state.update((s) => ({ ...s, conflict: null }));
    if (result !== prev) {
      const edits = diffTextEdits(prev, result);
      const encoding = mapEncoding(this.encoding, edits);
      this.#expect = { text: result, encoding };
      this.encoding = encoding;
      let from = prev;
      steps.forEach((step, i) => {
        if (step === from) return;
        this.text = step;
        if (i === 0 && !c.own) this.#textChangedOnDisk(from, null, false, this.disk.oid ?? '');
        else this.#textChanged(from, null, null);
        from = step;
      });
      this.incoming.emit({ edits, text: result, reason: 'external-reload', addToHistory: true });
    }
    const takeAgain = againOwn === null ? Promise.resolve() : this.onDiskChanged('changed', null, againOwn);
    void takeAgain.then(() => this.flush()).catch(() => {});
  }

  /**
   * A structural edit changed this file on disk (`edits` against the disk text, ending at blob `toOid`): link
   * rewrites, restores, fixes of the Checks service applied as a workspace edit (`fix`: the page opened while the fix
   * was written, or the fix's Undo). The editor takes them as one undoable change. Edits not written yet are combined
   * with them like a change made on disk ({@link takeDiskText}: lines, then words); where both changed the same words,
   * the user chooses (D-37), without "changed outside GitEdit.md" marks since GitEdit made the edit.
   *
   * `fromOid`: the blob the edits were made against (`null` or absent: not known). A write of this session can meet
   * the edit on disk before it reaches here (a conflict while the edit runs), and the session takes it as a change
   * made outside GitEdit.md: then the text has it already (it is not applied twice) and its marks go, since GitEdit
   * made it. When the session's disk is another blob than `fromOid`, the offsets do not fit it: the session takes the
   * file as GitEdit's own change instead.
   */
  applyStructuralEdits(
    edits: readonly TextEdit[],
    toOid: string | null,
    reason: 'link-rewrite' | 'restore' | 'fix',
    fromOid?: string | null,
    /** The AI caller whose change it is (a page it moved rewrote these links): the edits are marked as its change. */
    by?: string | null,
  ): void {
    if (this.closedForGood) return;
    // The user chooses between two versions (D-37): the edit changed the file, so it is combined after their choice.
    if (this.#conflict) {
      if (toOid !== this.disk.oid) this.#changedAgain(true);
      return;
    }
    if (toOid !== null && this.disk.oid === toOid) {
      this.#unmarkTakenOutside(toOid);
      return;
    }
    if (fromOid != null && this.disk.oid !== fromOid) {
      // A write met the edit on disk and took it as a change outside GitEdit.md (and may have written again since). Only
      // then is a change taken with the same blob this edit: one taken before, on the edit's own base, is applied below.
      if (toOid !== null) this.#unmarkTakenOutside(toOid);
      void this.onDiskChanged('changed', toOid, true).catch(this.#deps.ctx.onError);
      return;
    }
    this.#takenOutside = null;
    const base = this.disk.text;
    const nextDisk = applyEdits(base, edits);
    const diskEncoding = mapEncoding(this.disk.encoding, edits);
    const ours = this.text;
    const take = this.pending ? takeDiskText(this.path, base, ours, nextDisk) : null;
    if (take?.conflict) return this.#enterConflict({ text: nextDisk, oid: toOid, encoding: diskEncoding }, take.conflict, true);
    const next = take?.next ?? nextDisk;
    this.disk = { text: nextDisk, oid: toOid, encoding: diskEncoding };
    void this.#deps.ctx.workspaceWorker.trackOpen(this.path, { oid: toOid }).catch(() => {});
    const bufEdits = take?.edits ?? edits;
    const encoding = next === nextDisk ? diskEncoding : mapEncoding(this.encoding, bufEdits);
    if (next !== ours) {
      this.#expect = { text: next, encoding };
      this.text = next;
      this.encoding = encoding;
      this.#textChanged(ours, bufEdits, by ? { kind: 'ai', by } : null);
      this.incoming.emit({ edits: bufEdits, text: next, reason, addToHistory: true });
    }
    this.#schedule();
  }

  /** The change taken from disk as `oid` was GitEdit's own edit: the "changed outside GitEdit.md" marks it added go. */
  #unmarkTakenOutside(oid: string): void {
    const taken = this.#takenOutside;
    this.#takenOutside = null;
    if (taken?.oid !== oid) return;
    // A change that replaces a mark's whole text takes the mark away (FileMarks.map); this one keeps the text as it is.
    const drop = this.marks.value
      .get()
      .filter((m) => taken.ids.has(m.id) && m.to > m.from)
      .map((m) => ({ from: m.from, to: m.to, insert: this.text.slice(m.from, m.to) }));
    if (drop.length) this.marks.map(drop, this.text);
  }

  /**
   * The file moved (rename / move with the page open; its edits were applied first, {@link applyStructuralEdits}): the
   * marks follow, an edit made while the move ran is written at the new path, and this session ends. `state.movedTo`
   * says so at once: the page screen follows the move and opens the new path (also for a move it did not start: the AI's,
   * the Undo of one).
   *
   * Resolves with what could not be written there (the write failed, or the user still has to choose between two
   * versions, D-37), for a session at the new path to go on with (`null`: nothing is left).
   */
  async movedTo(newPath: RelPath): Promise<UnwrittenMove | null> {
    this.movedAway = true;
    this.state.update((s) => ({ ...s, movedTo: newPath }));
    const { ctx } = this.#deps;
    const oldPath = this.path;
    ctx.marks.move(oldPath, newPath);
    await this.#writing?.catch(() => {});
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    // The page as the session ends (nothing changes it after that).
    const view = this.state.get();
    const c = this.#conflict;
    const disk = this.disk;
    const carried: CarriedEdits = {
      text: this.text,
      encoding: this.encoding,
      error: view.error,
      conflict: c && view.conflict ? { ...c, changedAgainOwn: this.#changedAgainOwn, view: view.conflict } : null,
    };
    this.#detach();
    await ctx.workspaceWorker.untrackOpen(oldPath).catch(() => {});
    if (carried.text === disk.text || disk.oid === null) return null;
    const file: PageFile = {
      path: newPath,
      text: disk.text,
      encoding: disk.encoding,
      oid: disk.oid,
      mtimeMs: 0,
      readOnlyReason: view.readOnlyReason,
      undecodable: false,
    };
    if (carried.conflict) return { disk: file, carried };
    try {
      await ctx.workspaceWorker.savePage(newPath, carried.text, { encoding: carried.encoding, expectOid: disk.oid });
      ctx.invalidations.emit({ scope: 'page', path: newPath });
      return null;
    } catch (err) {
      const e = toAppErrorView(err);
      return { disk: file, carried: { ...carried, error: { code: e.code, message: e.message } } };
    }
  }
}

export function fileInfoOf(encoding: FileEncoding): FileInfo {
  const d = describeEncoding(encoding);
  return { eolLabel: d.eolLabel, encodingLabel: d.encodingLabel, language: 'Markdown' };
}

/**
 * A change on disk the worker worked out for the text `ours` (`take`, combined with the edits not written yet),
 * carried over the typing that came meanwhile (`ours` → `now`), D-36, so the session does not wait for the worker
 * again: when the typing stays at least a line away from every region the change touches, both are kept, as a merge
 * with `now` would keep them; `null` when the typing came near the change (the worker's merge decides then), and for
 * an answer that asks the user (`conflict`): their window must show what they typed.
 *
 * Cheap on the main thread: one scan of the texts' common start and end, no line diff, no merge.
 */
export function rebaseDiskTake(ours: string, now: string, take: DiskTake): DiskTake | null {
  const [typed] = diffToEdit(ours, now);
  if (!typed) return take;
  if (take.conflict) return null;
  const delta = typed.insert.length - (typed.to - typed.from);
  const edits: TextEdit[] = [];
  for (const e of take.edits) {
    if (typed.from <= lineAfterEnd(ours, e.to) && typed.to >= lineBeforeStart(ours, e.from)) return null;
    edits.push(e.to < typed.from ? e : { from: e.from + delta, to: e.to + delta, insert: e.insert });
  }
  return { next: applyEdits(now, edits), edits, conflict: null };
}

/** Start of the line before the line holding `offset` (0 at the top). */
function lineBeforeStart(text: string, offset: number): number {
  const start = offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
  return start <= 1 ? 0 : text.lastIndexOf('\n', start - 2) + 1;
}

/** End of the line after the line holding `offset`, past its line break (the text's end at the bottom). */
function lineAfterEnd(text: string, offset: number): number {
  const end = text.indexOf('\n', offset);
  const next = end < 0 ? -1 : text.indexOf('\n', end + 1);
  return next < 0 ? text.length : next + 1;
}
