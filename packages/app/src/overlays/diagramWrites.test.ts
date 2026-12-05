import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiagramWriteQueue, diagramWriteTiming } from './diagramWrites';

/** When the diagram editor writes (D-36 "Diagrams"): debounce, one write at a time, flush. */
function setup(o: { readonly ms?: number; readonly fail?: () => boolean } = {}) {
  const log: string[] = [];
  let n = 0;
  let release: (() => void) | null = null;
  let hold = false;
  const queue = new DiagramWriteQueue({
    idleMs: 1000,
    write: async () => {
      const i = ++n;
      log.push(`start ${i}`);
      if (hold) await new Promise<void>((r) => (release = r));
      else if (o.ms) await new Promise((r) => setTimeout(r, o.ms));
      if (o.fail?.()) {
        log.push(`fail ${i}`);
        throw new Error('disk full');
      }
      log.push(`end ${i}`);
    },
  });
  return {
    queue,
    log,
    holdWrites: () => (hold = true),
    finishWrite: () => {
      hold = false;
      const r = release;
      release = null;
      r?.();
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('DiagramWriteQueue (D-36)', () => {
  it('the editor writes 1 s after draw.io’s last change and shows a write that takes longer than 400 ms', () => {
    expect(diagramWriteTiming).toEqual({ idleMs: 1000, slowMs: 400 });
  });

  it('writes once, 1 s after the last of several changes', async () => {
    const { queue, log } = setup();
    queue.changed();
    await vi.advanceTimersByTimeAsync(600);
    queue.changed();
    await vi.advanceTimersByTimeAsync(600);
    queue.changed();
    await vi.advanceTimersByTimeAsync(999);
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toEqual(['start 1', 'end 1']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(log).toEqual(['start 1', 'end 1']);
  });

  it('runs one write at a time: a change during a write is written after it, once its idle time is over', async () => {
    const { queue, log, holdWrites, finishWrite } = setup();
    holdWrites();
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['start 1']);
    queue.changed();
    await vi.advanceTimersByTimeAsync(1500);
    // The idle time is over, but the first write still runs.
    expect(log).toEqual(['start 1']);
    finishWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('a change during a write whose idle time is not over yet waits for it', async () => {
    const { queue, log } = setup({ ms: 300 });
    queue.changed();
    await vi.advanceTimersByTimeAsync(1100);
    queue.changed();
    await vi.advanceTimersByTimeAsync(200);
    expect(log).toEqual(['start 1', 'end 1']);
    await vi.advanceTimersByTimeAsync(800);
    expect(log).toEqual(['start 1', 'end 1', 'start 2']);
    await vi.advanceTimersByTimeAsync(300);
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('flush writes what is pending at once and waits for a running write and what changed meanwhile', async () => {
    const { queue, log, holdWrites, finishWrite } = setup();
    queue.changed();
    const flushed = queue.flush();
    // The write starts in the same tick (the editor's requests to draw.io leave before it lets go of the frame).
    expect(log[0]).toBe('start 1');
    await flushed;
    expect(log).toEqual(['start 1', 'end 1']);

    holdWrites();
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    queue.changed();
    let done = false;
    const second = queue.flush().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    finishWrite();
    await second;
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
    // Nothing pending: flush writes nothing.
    await queue.flush();
    expect(log).toHaveLength(6);
  });

  it('cancel drops a change that is not written yet (the disk version won, or it was undone)', async () => {
    const { queue, log } = setup();
    queue.changed();
    queue.cancel();
    await vi.advanceTimersByTimeAsync(2000);
    await queue.flush();
    expect(log).toEqual([]);
  });

  it('a failed write ends the run; the next change and writeNow (Try again) write again', async () => {
    let failing = true;
    const { queue, log } = setup({ fail: () => failing });
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['start 1', 'fail 1']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(log).toHaveLength(2);
    await queue.writeNow();
    expect(log).toEqual(['start 1', 'fail 1', 'start 2', 'fail 2']);
    failing = false;
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(log.slice(-2)).toEqual(['start 3', 'end 3']);
  });

  it('after stop nothing is scheduled any more (the editor let go of its frame); a running write finishes', async () => {
    const { queue, log, holdWrites, finishWrite } = setup();
    holdWrites();
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    queue.changed();
    queue.stop();
    queue.changed();
    await queue.writeNow();
    finishWrite();
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toEqual(['start 1', 'end 1']);
  });

  it('release (gone without Close) captures a change made during a running write at once and writes it after that write', async () => {
    // Regression: flush then stop dropped the pending change while a write ran.
    const { queue, log, holdWrites, finishWrite } = setup();
    holdWrites();
    queue.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['start 1']);
    queue.changed();
    queue.release(() => {
      // While the frame is still there.
      log.push('capture');
      return async () => void log.push('last');
    });
    expect(log).toEqual(['start 1', 'capture']);
    queue.changed();
    finishWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['start 1', 'capture', 'end 1', 'last']);
    await vi.advanceTimersByTimeAsync(5000);
    await queue.flush();
    expect(log).toHaveLength(4);
  });

  it('release writes a pending change at once when no write runs, and captures nothing without one', async () => {
    const { queue, log } = setup();
    queue.changed();
    queue.release(() => {
      log.push('capture');
      return async () => void log.push('last');
    });
    expect(log).toEqual(['capture']);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['capture', 'last']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toHaveLength(2);

    const other = setup();
    other.queue.release(() => {
      other.log.push('capture');
      return async () => {};
    });
    other.queue.changed();
    await vi.advanceTimersByTimeAsync(2000);
    expect(other.log).toEqual([]);
  });

  it('is busy from the first change until nothing is left to write, through back-to-back writes ("Saving…", finding 26)', async () => {
    const states: boolean[] = [];
    const queue = new DiagramWriteQueue({
      idleMs: 1000,
      write: () => new Promise((r) => setTimeout(r, 1500)),
      onBusy: (busy) => void states.push(busy),
    });
    queue.changed();
    expect(queue.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    // A change while the first write runs: written right after it, without a moment of "nothing to write".
    queue.changed();
    await vi.advanceTimersByTimeAsync(1500);
    queue.changed();
    await vi.advanceTimersByTimeAsync(2000);
    // The third write runs (4.0 s to 5.5 s).
    expect(queue.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(queue.busy).toBe(false);
    expect(states).toEqual([true, false]);
    // A change undone before its write (cancel): not busy any more.
    queue.changed();
    queue.cancel();
    expect(states).toEqual([true, false, true, false]);
  });

  it('release with `always` writes even without a pending change (the last write failed; Close tries it again)', async () => {
    const { queue, log } = setup();
    queue.release(
      () => {
        log.push('capture');
        return async () => void log.push('last');
      },
      { always: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['capture', 'last']);
  });
});
