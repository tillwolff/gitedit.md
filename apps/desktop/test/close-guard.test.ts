import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SAVING_CHANGES_BOX,
  UNSAVED_CHANGES_BOX,
  createCloseGuard,
  createWriteActivity,
  stopHostForQuit,
  type CloseGuard,
  type CloseGuardDeps,
} from '../src/main/close-guard';

/**
 * The close guard (NFR-05, D-36): before a window closes, the app quits or an update installs, the renderer writes its
 * pending edits (`before-close`) and answers with `setDocumentEdited`. Edits it could not write keep the window open
 * unless the user closes without saving; a renderer that never answers holds nothing up. Windows here are fakes whose
 * `close()` goes through the guard as Electron's `close` event does.
 */

const FLUSH_MS = 80;

// Fake timers (#188): the guard's waits are timers and `Date.now()`, so time passes exactly as each test says, without
// waiting for it in real time or depending on how busy the machine is.
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
/** Lets `ms` pass: due timers fire, and the promises they start settle. */
const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Lets time pass a millisecond at a time until `done`, failing after `maxMs`. */
async function waitFor(done: () => boolean, maxMs = 5000): Promise<void> {
  for (let waited = 0; !done(); waited++) {
    if (waited >= maxMs) throw new Error(`not done after ${maxMs} ms`);
    await vi.advanceTimersByTimeAsync(1);
  }
}
/** What `promise` settles to, letting time pass until it does. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  await waitFor(() => done);
  return promise;
}

interface FakeWindow {
  readonly id: number;
  /** What the renderer answers to `before-close` (`null`: never answers). */
  reply: boolean | null;
  /** How long the renderer takes to write before it answers (a slow disk: seconds). */
  replyAfterMs: number;
  /** Whether the host reports writes of this window running (or one that ended a moment ago). */
  writing: boolean;
  /** What the user picks in the message box (`true`: "Close without saving"); a promise while the box stays open. */
  choice: boolean | Promise<boolean>;
  destroyed: boolean;
  isDestroyed(): boolean;
  close(): void;
}

type WindowOptions = Partial<Pick<FakeWindow, 'reply' | 'choice' | 'replyAfterMs' | 'writing'>>;

function setup(o: Partial<Pick<CloseGuardDeps<FakeWindow>, 'showSaving' | 'savingBoxMs' | 'maxWaitMs'>> = {}): {
  guard: CloseGuard<FakeWindow>;
  window(o?: WindowOptions): FakeWindow;
  asked: number[];
  boxes: number[];
} {
  const asked: number[] = [];
  const boxes: number[] = [];
  let ids = 0;
  const guard: CloseGuard<FakeWindow> = createCloseGuard<FakeWindow>({
    hasRenderer: () => true,
    askToWrite: (w) => {
      asked.push(w.id);
      // The renderer writes, then answers.
      if (w.reply !== null) setTimeout(() => guard.answer(w, w.reply!), w.replyAfterMs);
    },
    confirmClose: async (w) => {
      boxes.push(w.id);
      return w.choice;
    },
    writing: (w) => w.writing,
    flushMs: FLUSH_MS,
    ...o,
  });
  const window = (w0: WindowOptions = {}): FakeWindow => {
    const w: FakeWindow = {
      id: ++ids,
      reply: w0.reply === undefined ? false : w0.reply,
      replyAfterMs: w0.replyAfterMs ?? 5,
      writing: w0.writing ?? false,
      choice: w0.choice ?? false,
      destroyed: false,
      isDestroyed: () => w.destroyed,
      close() {
        if (w.destroyed || guard.onClose(w)) return;
        w.destroyed = true;
        guard.closed(w.id);
      },
    };
    return w;
  };
  return { guard, window, asked, boxes };
}

describe('closing a window', () => {
  it('closes once the renderer wrote its edits', async () => {
    const { window, asked, boxes } = setup();
    const w = window();
    w.close();
    expect(w.destroyed).toBe(false);
    expect(asked).toEqual([w.id]);
    await waitFor(() => w.destroyed);
    expect(boxes).toEqual([]);
  });

  it('keeps the window open when edits could not be written and the user cancels; the next close asks again', async () => {
    const { window, asked, boxes } = setup();
    const w = window({ reply: true, choice: false });
    w.close();
    await waitFor(() => boxes.length === 1);
    // Longer than a renderer may take to answer: the window stays.
    await sleep(FLUSH_MS * 2);
    expect(w.destroyed).toBe(false);
    w.close();
    await waitFor(() => boxes.length === 2);
    expect(asked).toEqual([w.id, w.id]);
    expect(w.destroyed).toBe(false);
    // The write works now: the window goes.
    w.reply = false;
    w.close();
    await waitFor(() => w.destroyed);
    expect(boxes).toHaveLength(2);
  });

  it('closes without saving when the user chooses so', async () => {
    const { window, boxes } = setup();
    const w = window({ reply: true, choice: true });
    w.close();
    await waitFor(() => w.destroyed);
    expect(boxes).toEqual([w.id]);
  });

  it('a renderer that does not answer lets the window go after the wait', async () => {
    const { window } = setup();
    const w = window({ reply: null });
    w.close();
    await sleep(FLUSH_MS / 2);
    expect(w.destroyed).toBe(false);
    await waitFor(() => w.destroyed);
  });

  it('a renderer whose writes still run on a slow disk is waited for beyond the wait, then closes once it answers (regression)', async () => {
    const { window } = setup();
    // Each write takes seconds: the renderer answers long after FLUSH_MS, and the host reports its writes meanwhile.
    const w = window({ replyAfterMs: FLUSH_MS * 5, writing: true });
    w.close();
    await sleep(FLUSH_MS * 3);
    expect(w.destroyed).toBe(false);
    await waitFor(() => w.destroyed);
  });

  it('a renderer that stops writing without answering is let go a wait after its last write', async () => {
    const { window } = setup();
    const w = window({ reply: null, writing: true });
    w.close();
    await sleep(FLUSH_MS * 2);
    expect(w.destroyed).toBe(false);
    w.writing = false;
    await waitFor(() => w.destroyed);
  });

  it('shows "Saving your changes…" while it waits and closes it once the renderer answered', async () => {
    const shown: { id: number; signal: AbortSignal }[] = [];
    const { window } = setup({
      savingBoxMs: FLUSH_MS * 2,
      showSaving: (w, signal) => {
        shown.push({ id: w.id, signal });
        // The box stays until main closes it (the result is then ignored).
        return new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false)));
      },
    });
    const w = window({ replyAfterMs: FLUSH_MS * 4, writing: true });
    w.close();
    await waitFor(() => shown.length === 1);
    expect(shown[0]!.signal.aborted).toBe(false);
    await waitFor(() => w.destroyed);
    expect(shown[0]!.signal.aborted).toBe(true);
    expect(shown).toHaveLength(1);
  });

  it('"Close anyway" lets a window that still writes go; Cancel keeps it open', async () => {
    let choice = true;
    const { window } = setup({ savingBoxMs: FLUSH_MS, showSaving: async () => choice });
    const a = window({ reply: null, writing: true });
    a.close();
    await waitFor(() => a.destroyed);
    choice = false;
    const b = window({ reply: null, writing: true });
    b.close();
    await sleep(FLUSH_MS * 3);
    expect(b.destroyed).toBe(false);
  });

  it('still writing after the longest wait: asks "Some changes could not be saved" instead of closing silently', async () => {
    const signals: AbortSignal[] = [];
    const { window, boxes } = setup({
      maxWaitMs: FLUSH_MS * 4,
      savingBoxMs: FLUSH_MS,
      showSaving: (_w, signal) => {
        signals.push(signal);
        return new Promise<boolean>(() => {});
      },
    });
    const kept = window({ reply: null, writing: true, choice: false });
    kept.close();
    await sleep(FLUSH_MS * 3);
    expect([kept.destroyed, boxes]).toEqual([false, []]);
    await waitFor(() => boxes.length === 1);
    // The "Saving your changes…" box made way for the question; Cancel keeps the window open.
    expect(signals[0]!.aborted).toBe(true);
    await sleep(FLUSH_MS * 2);
    expect(kept.destroyed).toBe(false);
    const closed = window({ reply: null, writing: true, choice: true });
    closed.close();
    await waitFor(() => closed.destroyed);
    expect(boxes).toEqual([kept.id, closed.id]);
  });

  it('the saving box has Cancel as the default button and "Close anyway" second', () => {
    expect(SAVING_CHANGES_BOX).toMatchObject({ message: 'Saving your changes…', buttons: ['Cancel', 'Close anyway'], defaultId: 0, cancelId: 0 });
  });

  it('asks the user with Cancel as the default button and "Close without saving" second', () => {
    expect(UNSAVED_CHANGES_BOX).toMatchObject({
      message: 'Some changes could not be saved',
      buttons: ['Cancel', 'Close without saving'],
      defaultId: 0,
      cancelId: 0,
    });
  });
});

describe('quitting and installing an update (writeAll)', () => {
  it('goes ahead once every window wrote or did not answer; their close is not held again', async () => {
    const { guard, window, asked } = setup();
    const a = window();
    const b = window({ reply: null });
    expect(await settled(guard.writeAll([a, b]))).toBe(true);
    expect(asked).toEqual([a.id, b.id]);
    expect(guard.holds(a) || guard.holds(b)).toBe(false);
    // The quit closes them without asking again.
    a.close();
    b.close();
    expect(a.destroyed && b.destroyed).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it('stops when the user keeps a window with unwritten edits open; every window is held again', async () => {
    const { guard, window, boxes } = setup();
    const a = window();
    const b = window({ reply: true, choice: false });
    expect(await settled(guard.writeAll([a, b]))).toBe(false);
    expect(boxes).toEqual([b.id]);
    expect(guard.holds(a) && guard.holds(b)).toBe(true);
    // "Close without saving" lets the quit go on.
    b.choice = true;
    expect(await settled(guard.writeAll([a, b]))).toBe(true);
  });

  it('an update that did not install holds the windows again', async () => {
    const { guard, window } = setup();
    const a = window();
    expect(await settled(guard.writeAll([a]))).toBe(true);
    expect(guard.holds(a)).toBe(false);
    guard.holdAgain();
    expect(guard.holds(a)).toBe(true);
  });
});

describe("the host's writes per window (WriteActivity)", () => {
  it('counts a window as writing while writes run and for a moment after the last one ended', () => {
    let now = 1000;
    const a = createWriteActivity(() => now);
    expect(a.writing(1, 3000)).toBe(false);
    a.update(1, 1);
    a.update(2, 2);
    expect(a.inFlight()).toBe(3);
    now += 10_000;
    expect(a.writing(1, 3000)).toBe(true);
    a.update(1, 0);
    now += 2999;
    expect(a.writing(1, 3000)).toBe(true);
    now += 1;
    expect(a.writing(1, 3000)).toBe(false);
    expect(a.inFlight()).toBe(2);
    a.clear();
    expect([a.inFlight(), a.writing(2, 3000)]).toEqual([0, false]);
  });
});

describe('quitting (beforeQuit)', () => {
  it('holds the quit while the windows write, then quits; the quit that follows goes on to stop the host', async () => {
    const { guard, window } = setup();
    const w = window();
    let quits = 0;
    expect(guard.beforeQuit([w], () => quits++)).toBe(true);
    await waitFor(() => quits === 1);
    expect(guard.beforeQuit([w], () => quits++)).toBe(false);
  });

  it('a second quit while the user is being asked waits for the answer and never gets past the guard meanwhile', async () => {
    const { guard, window, asked, boxes } = setup();
    let choose: (closeAnyway: boolean) => void = () => {};
    const w = window({ reply: true, choice: new Promise<boolean>((r) => (choose = r)) });
    let quits = 0;
    const quit = () => quits++;
    expect(guard.beforeQuit([w], quit)).toBe(true);
    await waitFor(() => boxes.length === 1);
    // Cmd/Ctrl+Q again, Dock > Quit: held too (`false` would stop the host the window still writes through).
    expect(guard.beforeQuit([w], quit)).toBe(true);
    await sleep(FLUSH_MS * 2);
    expect(guard.beforeQuit([w], quit)).toBe(true);
    expect([asked.length, boxes.length, quits]).toEqual([1, 1, 0]);
    // Cancel: no quit, and the window is held again; the next quit asks again.
    choose(false);
    await sleep(FLUSH_MS);
    expect(quits).toBe(0);
    expect(guard.holds(w)).toBe(true);
    w.choice = true;
    expect(guard.beforeQuit([w], quit)).toBe(true);
    await waitFor(() => quits === 1);
    expect(boxes).toEqual([w.id, w.id]);
    expect(guard.beforeQuit([w], quit)).toBe(false);
  });
});

describe('stopping the host at the end of a quit (stopHostForQuit)', () => {
  /** A host that exits when killed (and, with `exitAfterMs`, by itself once asked to stop), and windows that log. */
  function quitSetup(o: { inFlight?: number; exitAfterMs?: number } = {}) {
    const log: string[] = [];
    let inFlight = o.inFlight ?? 0;
    let exitListener: (() => void) | null = null;
    const exit = () => {
      const l = exitListener;
      exitListener = null;
      l?.();
    };
    const win = (id: number, destroyed = false) => ({
      isDestroyed: () => destroyed,
      hide: () => void log.push(`hide ${id}`),
    });
    const stop = stopHostForQuit({
      host: {
        shutdown: () => {
          log.push('shutdown');
          if (o.exitAfterMs !== undefined) setTimeout(exit, o.exitAfterMs);
        },
        kill: () => {
          log.push('kill');
          exit();
        },
        onceExit: (l) => void (exitListener = l),
      },
      inFlight: () => inFlight,
      windows: () => [win(1), win(2, true), win(3)],
      quit: () => void log.push('quit'),
      drainMs: 400,
      stopMs: 60,
    });
    return {
      log,
      setInFlight(n: number) {
        inFlight = n;
        stop.writesChanged();
      },
    };
  }

  it('hides the windows before the host is asked to stop, and quits once when it exited (regression)', async () => {
    // Regression: after "Close anyway" the windows stayed on screen, usable and silent, while the host finished its
    // writes (up to half a minute on a slow disk).
    const { log } = quitSetup({ exitAfterMs: 10 });
    expect(log).toEqual(['hide 1', 'hide 3', 'shutdown']);
    await waitFor(() => log.includes('quit'));
    await sleep(100);
    expect(log).toEqual(['hide 1', 'hide 3', 'shutdown', 'kill', 'quit']);
  });

  it("waits while the host's writes run, then kills it a moment after they ended", async () => {
    const { log, setInFlight } = quitSetup({ inFlight: 1 });
    await sleep(150);
    expect(log).not.toContain('kill');
    setInFlight(0);
    await waitFor(() => log.includes('quit'));
    expect(log.slice(-2)).toEqual(['kill', 'quit']);
  });

  it('kills a host whose writes never end after the longest wait', async () => {
    const started = Date.now();
    const { log } = quitSetup({ inFlight: 1 });
    await waitFor(() => log.includes('quit'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(log.filter((e) => e === 'quit')).toHaveLength(1);
  });
});
