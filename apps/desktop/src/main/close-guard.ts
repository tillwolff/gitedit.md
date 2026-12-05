/**
 * The close guard (NFR-05, D-36). Owner: desktop. Electron-free: main passes its windows, the `before-close` event and
 * the native message box (`test/close-guard.test.ts` passes fakes).
 *
 * Before a window closes, the app quits or "Restart to update" installs, main asks the window's renderer to write what
 * its open pages and diagram editor have pending (`before-close`). The renderer answers with
 * `MainApi.setDocumentEdited`: `false` when everything is written, `true` when edits are left that could not be written
 * (a locked file, no permission, a full disk). Main then asks the user ({@link UNSAVED_CHANGES_BOX}): Cancel keeps the
 * window open and stops the quit or the update, "Close without saving" lets the window go.
 *
 * A slow disk (an old laptop, another program writing a lot) can make each write take seconds, and the renderer answers
 * only once its last edits are written (slow-disk audit, D-36). Main sees the window's writes on the host
 * ({@link WriteActivity}): while they still run or ended a moment ago, main keeps waiting and shows
 * {@link SAVING_CHANGES_BOX} after {@link CLOSE_SAVING_BOX_MS} ("Close anyway" or Cancel). Still writing after
 * {@link CLOSE_MAX_WAIT_MS}, the window's last edits count as not written: main asks with {@link UNSAVED_CHANGES_BOX}.
 * A renderer that neither answers nor writes holds nothing up after {@link CLOSE_FLUSH_MS} (it hangs, or has nothing
 * left to write).
 */

/** How long main waits for a renderer's answer to `before-close` while the window has no writes running. */
export const CLOSE_FLUSH_MS = 3000;
/** Waiting longer than this for a renderer that still writes shows {@link SAVING_CHANGES_BOX}. */
export const CLOSE_SAVING_BOX_MS = 5000;
/** The longest main waits for a renderer that still writes; then it asks with {@link UNSAVED_CHANGES_BOX}. */
export const CLOSE_MAX_WAIT_MS = 60_000;

/**
 * The message box while a closing window's last edits are still being written (a slow disk); button 1 closes anyway.
 * It closes by itself once they are written.
 */
export const SAVING_CHANGES_BOX = {
  type: 'info',
  title: 'GitEdit.md',
  message: 'Saving your changes…',
  detail:
    'Your last edits are still being written to their files. This takes longer while the disk is busy. The window closes as soon as they are saved.\n\nIf you close anyway, the edits that are not written yet are lost. Cancel keeps the window open.',
  buttons: ['Cancel', 'Close anyway'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
} as const;

/** The message box for a window whose renderer could not write some edits; button 1 closes anyway. */
export const UNSAVED_CHANGES_BOX = {
  type: 'warning',
  title: 'GitEdit.md',
  message: 'Some changes could not be saved',
  detail:
    'Some of your edits could not be written to their files, for example because a file is locked or read-only. If you close now, these edits are lost.\n\nCancel keeps the window open, so you can try again.',
  buttons: ['Cancel', 'Close without saving'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
} as const;

/** The part of a `BrowserWindow` the guard uses. */
export interface GuardedWindow {
  readonly id: number;
  isDestroyed(): boolean;
  close(): void;
}

export interface CloseGuardDeps<W extends GuardedWindow> {
  /** Whether the window has a renderer to ask (a connected `MainApi`). */
  hasRenderer(win: W): boolean;
  /** Sends `before-close` to the window's renderer. */
  askToWrite(win: W): void;
  /** Shows {@link UNSAVED_CHANGES_BOX} for the window; `true` for "Close without saving". */
  confirmClose(win: W): Promise<boolean>;
  /**
   * Whether the window's renderer still writes: the host has writes of the window running, or one ended within
   * `flushMs` ({@link WriteActivity.writing}). Default: never (a renderer that does not answer goes after `flushMs`).
   */
  writing?(win: W): boolean;
  /**
   * Shows {@link SAVING_CHANGES_BOX} for the window; `true` for "Close anyway", `false` for Cancel. Main closes it
   * through `signal` when the renderer answers or the wait ends; its result is then ignored.
   */
  showSaving?(win: W, signal: AbortSignal): Promise<boolean>;
  /** Default {@link CLOSE_FLUSH_MS}. */
  readonly flushMs?: number;
  /** Default {@link CLOSE_SAVING_BOX_MS}. */
  readonly savingBoxMs?: number;
  /** Default {@link CLOSE_MAX_WAIT_MS}. */
  readonly maxWaitMs?: number;
}

export interface CloseGuard<W extends GuardedWindow> {
  /** Whether closing the window waits for its renderer (it has one, and it was not let go yet). */
  holds(win: W): boolean;
  /**
   * The window's `close` event: `true` when main holds the close (`event.preventDefault()`). The window closes once its
   * renderer wrote its edits, or stopped writing without answering, or the user chose "Close without saving" or
   * "Close anyway".
   */
  onClose(win: W): boolean;
  /** The renderer's answer to `before-close` (`MainApi.setDocumentEdited`; `true`: some edits could not be written). */
  answer(win: W, edited: boolean): void;
  /**
   * Before quitting or installing an update: asks each window that {@link holds} to write, and waits for each (while it
   * writes; after `maxWaitMs` the user is asked). Resolves `false` when the user kept a window open (Cancel); every
   * window is then held again on its next close.
   */
  writeAll(wins: readonly W[]): Promise<boolean>;
  /**
   * The app's `before-quit`: `true` when main holds the quit (`event.preventDefault()`) while the windows that
   * {@link holds} write (`writeAll`). `quit` runs once they did, or the user chose "Close without saving"; Cancel ends
   * the quit. Another quit meanwhile (Cmd/Ctrl+Q again, Dock > Quit) is held too and waits for that answer: it never
   * gets past the guard, which would stop the host the windows still write through.
   */
  beforeQuit(wins: readonly W[], quit: () => void): boolean;
  /** An update that did not install after all: every window is held again on its next close. */
  holdAgain(): void;
  /** The window is gone (by id: a destroyed window has none). */
  closed(id: number): void;
}

export function createCloseGuard<W extends GuardedWindow>(deps: CloseGuardDeps<W>): CloseGuard<W> {
  const flushMs = deps.flushMs ?? CLOSE_FLUSH_MS;
  const savingBoxMs = deps.savingBoxMs ?? CLOSE_SAVING_BOX_MS;
  const maxWaitMs = deps.maxWaitMs ?? CLOSE_MAX_WAIT_MS;
  /** How often main looks again while the renderer still writes. */
  const tickMs = Math.max(1, Math.round(flushMs / 6));
  /** Windows whose renderer wrote for closing or quitting (or the user closed anyway): their `close` is not held. */
  const letGo = new Set<number>();
  /** Windows asked to write: the answer, at most one round per window (a close and a quit share it). */
  const rounds = new Map<number, { readonly result: Promise<boolean>; readonly answer: (edited: boolean) => void }>();

  /** Asks the window's renderer to write; resolves `true` when the window may go, `false` when the user kept it open. */
  const writeOne = (win: W): Promise<boolean> => {
    const id = win.id;
    const running = rounds.get(id);
    if (running) return running.result;
    let answer: (edited: boolean) => void = () => {};
    const result = new Promise<boolean>((done) => {
      let answered = false;
      const started = Date.now();
      /** Closes the "Saving your changes…" box once the round is decided. */
      const box = new AbortController();
      let boxShown = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        answered = true;
        clearTimeout(timer);
        box.abort();
      };
      const giveUp = (ok: boolean) => {
        if (answered) return;
        settle();
        done(ok);
      };
      // Edits are left that could not be written: the user decides, for as long as it takes.
      const ask = () => {
        settle();
        deps.confirmClose(win).then(done, () => done(false));
      };
      // No answer yet. A renderer that writes nothing (it hangs, or its edits are all written) holds nothing up; one that
      // still writes (a slow disk) is waited for, with the box after a while, up to `maxWaitMs`.
      const check = () => {
        if (answered) return;
        const waited = Date.now() - started;
        if (win.isDestroyed() || !deps.writing?.(win)) return giveUp(true);
        // Still writing after the longest wait: what is not written yet would be lost, so the user decides.
        if (waited >= maxWaitMs) return ask();
        if (!boxShown && waited >= savingBoxMs && deps.showSaving) {
          boxShown = true;
          deps.showSaving(win, box.signal).then(
            (closeAnyway) => {
              if (!box.signal.aborted) giveUp(closeAnyway);
            },
            () => {},
          );
        }
        timer = setTimeout(check, tickMs);
      };
      timer = setTimeout(check, flushMs);
      answer = (edited) => {
        if (answered) return;
        if (edited && !win.isDestroyed()) return ask();
        settle();
        done(true);
      };
    }).then((ok) => {
      rounds.delete(id);
      if (ok && !win.isDestroyed()) letGo.add(id);
      return ok;
    });
    rounds.set(id, { result, answer: (edited) => answer(edited) });
    deps.askToWrite(win);
    return result;
  };

  const holds = (win: W) => !letGo.has(win.id) && deps.hasRenderer(win);

  const writeAll = async (wins: readonly W[]): Promise<boolean> => {
    const asked = wins.filter(holds);
    const ids = asked.map((w) => w.id);
    const oks = await Promise.all(asked.map(writeOne));
    if (oks.every(Boolean)) return true;
    for (const id of ids) letGo.delete(id);
    return false;
  };

  /** The quit held until the windows wrote (or the user answered). */
  let quitting: Promise<void> | null = null;

  return {
    holds,
    onClose(win) {
      if (!holds(win)) return false;
      if (!rounds.has(win.id)) {
        void writeOne(win).then((ok) => {
          if (ok && !win.isDestroyed()) win.close();
        });
      }
      return true;
    },
    answer(win, edited) {
      rounds.get(win.id)?.answer(edited);
    },
    writeAll,
    beforeQuit(wins, quit) {
      if (quitting) return true;
      const open = wins.filter(holds);
      if (!open.length) return false;
      quitting = writeAll(open).then((ok) => {
        quitting = null;
        if (ok) quit();
      });
      return true;
    },
    holdAgain() {
      letGo.clear();
    },
    closed(id) {
      letGo.delete(id);
      rounds.get(id)?.answer(false);
    },
  };
}

/**
 * The host's file writes per window, as the host reports them (`gitedit:writes`): main's measure of a renderer that
 * still writes (the close guard) and of writes a quit must wait for (slow-disk audit, D-36).
 */
export interface WriteActivity {
  /** The host's report: the window's connections have `inFlight` writes running. */
  update(windowId: number, inFlight: number): void;
  /** Whether the window has writes running, or one ended less than `withinMs` ago. */
  writing(windowId: number, withinMs: number): boolean;
  /** Writes running over all windows. */
  inFlight(): number;
  /** The host stopped: nothing runs any more. */
  clear(): void;
}

export function createWriteActivity(now: () => number = Date.now): WriteActivity {
  const windows = new Map<number, { inFlight: number; at: number }>();
  return {
    update(windowId, inFlight) {
      windows.set(windowId, { inFlight: Math.max(0, inFlight), at: now() });
    },
    writing(windowId, withinMs) {
      const w = windows.get(windowId);
      return w !== undefined && (w.inFlight > 0 || now() - w.at < withinMs);
    },
    inFlight() {
      let n = 0;
      for (const w of windows.values()) n += w.inFlight;
      return n;
    },
    clear() {
      windows.clear();
    },
  };
}

/** How long a quit waits for the host's running file writes (the host's own limit: `host-api.ts` `writeDrainMs`). */
export const QUIT_WRITE_DRAIN_MS = 30_000;
/** How long the host has to stop its git children and exit once its writes ended. */
export const QUIT_HOST_STOP_MS = 2000;

/** The part of the host `utilityProcess` a quit stops. */
export interface StoppableHost {
  /** Asks the host to finish its running writes and stop (`gitedit:shutdown`). */
  shutdown(): void;
  /** Ends the host now. */
  kill(): void;
  /** Runs `listener` once, when the host exited. */
  onceExit(listener: () => void): void;
}

export interface HostStopDeps {
  readonly host: StoppableHost;
  /** The host's writes running over all windows ({@link WriteActivity.inFlight}). */
  inFlight(): number;
  /** The app's windows: hidden while the host finishes. */
  windows(): readonly { isDestroyed(): boolean; hide(): void }[];
  /** Goes on with the quit, once the host is gone. */
  quit(): void;
  /** Default {@link QUIT_WRITE_DRAIN_MS}. */
  readonly drainMs?: number;
  /** Default {@link QUIT_HOST_STOP_MS}. */
  readonly stopMs?: number;
}

/**
 * The last step of a quit, once every window wrote its edits or was let go (NFR-05, D-36): the host finishes the file
 * writes that reached it (a page's last edits on a slow disk; it waits for them itself for up to `drainMs`), stops its
 * git children and exits. It is killed `stopMs` after its writes ended, and after `drainMs + stopMs` at most.
 *
 * The windows are hidden first: the user asked to quit (perhaps with "Close anyway"), and nothing a window shows can
 * change what is written any more, so the app does not sit there for up to half a minute looking as if it ignored the
 * quit (slow-disk audit). Their renderers stay alive until the quit ends. `writesChanged` re-arms the kill timer when
 * the host reports its writes.
 */
export function stopHostForQuit(deps: HostStopDeps): { writesChanged(): void } {
  const drainMs = deps.drainMs ?? QUIT_WRITE_DRAIN_MS;
  const stopMs = deps.stopMs ?? QUIT_HOST_STOP_MS;
  const deadline = Date.now() + drainMs + stopMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const done = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    deps.host.kill();
    deps.quit();
  };
  const arm = () => {
    if (stopped) return;
    clearTimeout(timer);
    const left = deadline - Date.now();
    timer = setTimeout(done, deps.inFlight() > 0 ? left : Math.min(stopMs, left));
  };
  for (const w of deps.windows()) if (!w.isDestroyed()) w.hide();
  arm();
  deps.host.onceExit(done);
  deps.host.shutdown();
  return { writesChanged: arm };
}
