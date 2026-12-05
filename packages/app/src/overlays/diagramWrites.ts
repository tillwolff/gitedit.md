/**
 * The diagram editor's write timing (D-36): a write starts `idleMs` after draw.io's last change; one that takes longer
 * than `slowMs` shows "Saving…" in the header until nothing is left to write ({@link DiagramWriteQueue.busy}). Tests
 * shorten them.
 */
export const diagramWriteTiming = { idleMs: 1000, slowMs: 400 };

/**
 * When the diagram editor writes (D-36 "Diagrams", Q-39): `idleMs` after draw.io's last change, one write at a time (a
 * change that arrives while a write runs is written next, after its own idle time), and at once on {@link flush}
 * (Ctrl/Cmd+S, Close, window close, quit, git operations). What a write does is the editor's business (`write`); it
 * reports its own failures, so a failed write only ends the run: the next change (or Try again) writes again.
 *
 * The idle time is the debounce the docToolchain experience asked for (IMPLEMENTATION 3.9: writing on every autosave
 * caused problems); the normalizer writes only when the canonical XML changed.
 */
export class DiagramWriteQueue {
  readonly #idleMs: number;
  readonly #write: () => Promise<void>;
  readonly #onBusy: ((busy: boolean) => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** A change that is not written yet. */
  #pending = false;
  #running: Promise<void> | null = null;
  #stopped = false;
  #busy = false;

  /** `onBusy`: {@link DiagramWriteQueue.busy} changed (the header keeps "Saving…" while it is true, finding 26). */
  constructor(o: { readonly idleMs: number; readonly write: () => Promise<void>; readonly onBusy?: (busy: boolean) => void }) {
    this.#idleMs = o.idleMs;
    this.#write = o.write;
    this.#onBusy = o.onBusy;
  }

  /**
   * A write runs or a change waits to be written. Back-to-back writes (a change made while one ran) keep it `true`
   * from the first change until everything is written or the run ended with a failure.
   */
  get busy(): boolean {
    return this.#busy;
  }

  /** The diagram changed: write it `idleMs` after the last change. */
  changed(): void {
    if (this.#stopped) return;
    this.#pending = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#kick();
    }, this.#idleMs);
    this.#update();
  }

  /** Drops the change that is not written yet (the version on disk replaced it, or it was undone). */
  cancel(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#pending = false;
    this.#update();
  }

  /**
   * Writes what is pending now and resolves once nothing is pending and no write runs (a write that is running is
   * waited for; a change made meanwhile is written right after it).
   */
  async flush(): Promise<void> {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    for (;;) {
      if (this.#running) {
        await this.#running;
        continue;
      }
      if (!this.#pending || this.#stopped) return;
      this.#kick();
    }
  }

  /** Writes now even without a change (Try again, Put it back, a restored draft). */
  writeNow(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#pending = true;
    return this.flush();
  }

  /** The editor let go of its frame: nothing more is scheduled (a write that runs finishes). */
  stop(): void {
    this.cancel();
    this.#stopped = true;
  }

  /**
   * The editor lets go of its frame (Close, Escape, Ctrl/Cmd+W, history back, a link, the repository closed): nothing
   * more is scheduled, but a pending change is still written, also while a write runs (D-36). `capture` is called at
   * once, while draw.io still shows this diagram (its requests must leave before the frame goes back to the pool); the
   * write it returns runs now, or right after the write that runs. `always`: write even without a pending change (the
   * last write failed). Resolves when that write settled (or at once when nothing is pending); never rejects.
   */
  release(capture: () => () => Promise<void>, o: { readonly always?: boolean } = {}): Promise<void> {
    const pending = (this.#pending || o.always === true) && !this.#stopped;
    this.stop();
    if (!pending) return this.#running ?? Promise.resolve();
    const write = capture();
    const run = (this.#running ?? Promise.resolve()).then(write).catch(() => {
      // The write shows its own failure.
    });
    this.#running = run;
    this.#update();
    void run.then(() => {
      if (this.#running === run) this.#running = null;
      this.#update();
    });
    return run;
  }

  #kick(): void {
    if (this.#running || !this.#pending || this.#stopped) return;
    this.#pending = false;
    const run = (async () => {
      try {
        await this.#write();
      } catch {
        // The write shows its own failure; the next change writes again.
      }
    })();
    this.#running = run;
    this.#update();
    void run.then(() => {
      // `release` may have queued the last write behind this one.
      if (this.#running === run) this.#running = null;
      // A change during the write whose idle time is already over: written next.
      if (this.#pending && this.#timer === null) this.#kick();
      this.#update();
    });
  }

  #update(): void {
    const busy = this.#running !== null || this.#pending;
    if (busy === this.#busy) return;
    this.#busy = busy;
    this.#onBusy?.(busy);
  }
}
