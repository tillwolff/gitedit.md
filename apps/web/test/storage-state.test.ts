import { describe, expect, it } from 'vitest';
import { LOW_BYTES, MEASURE_EVERY_MS, storageView, watchStorage, type StorageWatchEnv } from '../src/storage-state';
import { hasFileStorage } from '../src/support';

const GB = 1024 ** 3;
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const chrome = { userAgent: CHROME, standalone: false };

describe('storageView (NFR-05: warn before the storage quota is reached)', () => {
  it('is nearly full from 90% of the quota, or under 500 MB left of a quota of 2 GB or more', () => {
    expect(storageView({ usage: 1 * GB, quota: 10 * GB }, chrome)).toEqual({ usage: GB, quota: 10 * GB, nearlyFull: false, clearsAfterIdleDays: null });
    expect(storageView({ usage: 9 * GB, quota: 10 * GB }, chrome).nearlyFull).toBe(true);
    expect(storageView({ usage: 8.9 * GB, quota: 10 * GB }, chrome).nearlyFull).toBe(false);
    expect(storageView({ usage: 100 * GB - LOW_BYTES + 1, quota: 100 * GB }, chrome).nearlyFull).toBe(true);
    // A small quota (a private window's) is not nearly full from its first byte.
    expect(storageView({ usage: 1024 * 1024, quota: 400 * 1024 * 1024 }, chrome).nearlyFull).toBe(false);
    expect(storageView({ usage: 361 * 1024 * 1024, quota: 400 * 1024 * 1024 }, chrome).nearlyFull).toBe(true);
    expect(storageView({ usage: 1.6 * GB, quota: 2 * GB }, chrome).nearlyFull).toBe(true);
    expect(storageView({ usage: 1.4 * GB, quota: 2 * GB }, chrome).nearlyFull).toBe(false);
  });

  it('is never nearly full when the browser does not say', () => {
    expect(storageView(null, chrome)).toEqual({ usage: null, quota: null, nearlyFull: false, clearsAfterIdleDays: null });
    expect(storageView({ usage: 5 }, chrome).nearlyFull).toBe(false);
    expect(storageView({ usage: 5, quota: 0 }, chrome)).toMatchObject({ quota: null, nearlyFull: false });
  });

  it('says that Safari clears the site after 7 days without a visit, except in a web app', () => {
    expect(storageView({ usage: 1, quota: 10 * GB }, { userAgent: SAFARI, standalone: false }).clearsAfterIdleDays).toBe(7);
    expect(storageView({ usage: 1, quota: 10 * GB }, { userAgent: SAFARI, standalone: true }).clearsAfterIdleDays).toBeNull();
  });
});

describe('watchStorage', () => {
  function env(estimates: ({ usage: number; quota: number } | Error)[]) {
    const timers: (() => void)[] = [];
    const visibleListeners: (() => void)[] = [];
    let visible = true;
    let calls = 0;
    const e: StorageWatchEnv = {
      storage: {
        estimate: async () => {
          const next = estimates[Math.min(calls++, estimates.length - 1)]!;
          if (next instanceof Error) throw next;
          return next;
        },
      },
      userAgent: CHROME,
      standalone: false,
      visible: () => visible,
      onVisible: (l) => void visibleListeners.push(l),
      setInterval: (fn, ms) => {
        expect(ms).toBe(MEASURE_EVERY_MS);
        timers.push(fn);
      },
    };
    return { e, tick: () => timers.forEach((t) => t()), show: () => visibleListeners.forEach((l) => l()), hide: () => (visible = false), calls: () => calls };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('measures from start() on: at once, on the timer while visible, when shown again and on refresh; a failure keeps the last view', async () => {
    const t = env([{ usage: GB, quota: 10 * GB }, { usage: 9.5 * GB, quota: 10 * GB }, new Error('gone'), { usage: 2 * GB, quota: 10 * GB }]);
    const w = watchStorage(t.e);
    w.refresh();
    await settle();
    expect(t.calls()).toBe(0);
    w.start();
    w.start();
    await settle();
    expect(w.view.get()).toMatchObject({ usage: GB, nearlyFull: false });
    t.tick();
    await settle();
    expect(w.view.get()).toMatchObject({ usage: 9.5 * GB, nearlyFull: true });
    w.refresh();
    await settle();
    expect(w.view.get()).toMatchObject({ usage: 9.5 * GB, nearlyFull: true });
    t.hide();
    t.tick();
    await settle();
    expect(t.calls()).toBe(3);
    t.show();
    await settle();
    expect(w.view.get()).toMatchObject({ usage: 2 * GB, nearlyFull: false });
  });

  it('measures once more when asked while measuring, not once per ask', async () => {
    const t = env([{ usage: GB, quota: 10 * GB }]);
    const w = watchStorage(t.e);
    w.start();
    w.refresh();
    w.refresh();
    await settle();
    await settle();
    expect(t.calls()).toBe(2);
    expect(w.view.get()).not.toBeNull();
  });
});

describe('hasFileStorage (private windows give no file storage)', () => {
  it('is true when the browser hands out the folder, false when it refuses or has none', async () => {
    expect(await hasFileStorage({ getDirectory: async () => ({}) })).toBe(true);
    expect(await hasFileStorage({ getDirectory: () => Promise.reject(new DOMException('no', 'SecurityError')) })).toBe(false);
    expect(await hasFileStorage({})).toBe(false);
    expect(await hasFileStorage(undefined)).toBe(false);
  });
});
