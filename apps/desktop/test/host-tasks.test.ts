import { afterEach, describe, expect, it } from 'vitest';
import type { HostCore } from '../src/host/host-api';
import { connect, connectMain, makeCore, tempDir } from './helpers';

/**
 * Long host tasks across connections (#188): a task id runs once at a time, only its own window (or main) cancels it,
 * a signal cancelled before the call arrives never starts it, and a window that goes away cancels what it started.
 * A dictionary download stands for every task (`runHostTask`); its fetch never answers until it is aborted, so no
 * network is used and nothing waits on time.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

/** A host whose downloads hang until aborted; `next()` resolves with the signal of the next download that starts. */
async function hangingHost() {
  const waiting: ((s: AbortSignal) => void)[] = [];
  const started: AbortSignal[] = [];
  const fetch = (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    started.push(signal);
    waiting.shift()?.(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const t = await tempDir('gtk-');
  const core: HostCore = makeCore(t.dir, { askpass: false, fetch });
  await core.ready;
  cleanups.push(async () => {
    await core.dispose();
    await t.cleanup();
  });
  const client = (windowId: number) => {
    const c = connect(core, { purpose: 'host:checks-worker', windowId });
    cleanups.push(() => c.close());
    return c;
  };
  return { core, client, started, next: () => new Promise<AbortSignal>((resolve) => waiting.push(resolve)) };
}

describe('host tasks across windows (runHostTask, NFR-07)', () => {
  it('runs a task id once at a time, lets only its window or main cancel it, and frees the id afterwards', async () => {
    const h = await hangingHost();
    const one = h.client(1);
    const two = h.client(2);
    const main = connectMain(h.core, { trashItem: async () => {} });
    cleanups.push(() => main.close());

    const download = h.next();
    const first = one.remote.dictionaryInstall('de-DE', 'dl');
    const signal = await download;
    await expect(one.remote.dictionaryInstall('en-US', 'dl')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    // Another window's renderer cannot cancel it (it named the id of a task it does not own).
    await two.remote.taskCancel('dl');
    expect(signal.aborted).toBe(false);
    // Main can (a window's cancel button goes through its own connection or main).
    await main.remote.taskCancel('dl');
    expect(signal.aborted).toBe(true);
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });

    // The id is free again, and the window's own cancel stops it too.
    const again = h.next();
    const second = one.remote.dictionaryInstall('de-DE', 'dl');
    const signal2 = await again;
    await one.remote.taskCancel('dl');
    expect(signal2.aborted).toBe(true);
    await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
    // Cancelling a task that is not running is nothing.
    await one.remote.taskCancel('no-such-task');
  });

  it('cancels at once a task whose signal was cancelled before the call reached the host', async () => {
    const h = await hangingHost();
    const one = h.client(1);
    const controller = new AbortController();
    controller.abort();
    await expect(one.remote.dictionaryInstall('de-DE', 'early', controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    // Nothing goes out: a download that starts at all has an aborted signal from the beginning.
    expect(h.started.every((s) => s.aborted)).toBe(true);
  });

  it('cancels the tasks of a window that goes away, not those of the others', async () => {
    const h = await hangingHost();
    const one = h.client(1);
    const two = h.client(2);
    const d1 = h.next();
    const p1 = one.remote.dictionaryInstall('de-DE', 'w1');
    const s1 = await d1;
    const d2 = h.next();
    const p2 = two.remote.dictionaryInstall('en-GB', 'w2');
    const s2 = await d2;
    void p1.catch(() => {});
    const aborted = new Promise<void>((resolve) => s1.addEventListener('abort', () => resolve(), { once: true }));
    one.close();
    await aborted;
    expect(s2.aborted).toBe(false);
    await two.remote.taskCancel('w2');
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
