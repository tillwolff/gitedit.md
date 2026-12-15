import { describe, expect, it, vi } from 'vitest';
import { isTabMessage, openTabChannel, TAB_CHANNEL, type TabMessage } from '../src/channel';
import { requestWriterLock, writerLockName, type LockManagerLike } from '../src/locks';
import { ensurePersistentStorage } from '../src/storage';
import { memoryBroadcast, memoryLocks } from '../src/testing';

describe('requestWriterLock (one writer per repository across tabs)', () => {
  it('gives the lock to one tab; another gets null or waits until it is released', async () => {
    const locks = memoryLocks();
    const first = await requestWriterLock('acme/platform', { locks });
    expect(first?.name).toBe(writerLockName('acme/platform'));
    expect(await requestWriterLock('acme/platform', { locks })).toBeNull();
    expect(await requestWriterLock('acme/other', { locks })).not.toBeNull();
    const waiting = requestWriterLock('acme/platform', { locks, wait: true });
    first!.release();
    first!.release();
    expect((await waiting)?.name).toBe(writerLockName('acme/platform'));
  });

  it('stops waiting when cancelled', async () => {
    const locks = memoryLocks();
    await requestWriterLock('r', { locks });
    const ctl = new AbortController();
    const waiting = requestWriterLock('r', { locks, wait: true, signal: ctl.signal });
    ctl.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('is UNSUPPORTED without Web Locks', async () => {
    // Regression: `locks: undefined` fell back to Node 24's own `navigator.locks`, so the lock was granted there.
    await expect(requestWriterLock('r', { locks: null })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('uses the runtime’s Web Locks when none are given, and is UNSUPPORTED when it has none', async () => {
    try {
      const locks = memoryLocks();
      vi.stubGlobal('navigator', { locks });
      const lock = await requestWriterLock('default-locks');
      expect(lock?.name).toBe(writerLockName('default-locks'));
      // The runtime's manager holds it: another request for it gets null.
      expect(await requestWriterLock('default-locks', { locks })).toBeNull();
      lock?.release();
      vi.stubGlobal('navigator', {});
      await expect(requestWriterLock('default-locks')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** An array of `n` holes, as structured clone keeps them (no elements at all, not `undefined`s). */
const sparse = (n: number): unknown[] => {
  const a: unknown[] = [];
  a.length = n;
  return a;
};

describe('openTabChannel', () => {
  /** Channels of one name in one origin: a message reaches every other instance, never the sender. */
  it('delivers the other tabs messages and drops anything else', () => {
    const create = memoryBroadcast();
    const a = openTabChannel(create);
    const b = openTabChannel(create);
    const got: TabMessage[] = [];
    const off = b.subscribe((m) => got.push(m));
    a.post({ type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: 'docs/a.md' }] });
    a.post({ type: 'app-data-changed', key: 'settings' });
    a.post({ type: 'accounts-changed' });
    create(TAB_CHANNEL).postMessage({ type: 'fs-changed', repoId: 1 });
    off();
    a.post({ type: 'app-data-changed', key: 'late' });
    expect(got).toEqual([
      { type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: 'docs/a.md' }] },
      { type: 'app-data-changed', key: 'settings' },
      { type: 'accounts-changed' },
    ]);
    expect(isTabMessage({ type: 'fs-changed', repoId: 'r', events: 'docs/a.md' })).toBe(false);
    expect(isTabMessage({ type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: '.git/config' }] })).toBe(false);
    expect(isTabMessage({ type: 'fs-changed', repoId: 'r', events: sparse(1) })).toBe(false);
    a.close();
    b.close();
  });

  it('takes only working-tree paths from other tabs: any other batch becomes a rescan (F58 security review, S8)', () => {
    const create = memoryBroadcast();
    const a = openTabChannel(create);
    const b = openTabChannel(create);
    const got: TabMessage[] = [];
    b.subscribe((m) => got.push(m));
    for (const path of ['.git/config', 'docs/.GIT /x', '../x', '/abs', 'a//b', 'cafe\u0301.md'])
      create(TAB_CHANNEL).postMessage({
        type: 'fs-changed',
        repoId: 'r',
        events: [
          { type: 'update', path: 'docs/a.md' },
          { type: 'update', path },
        ],
      });
    create(TAB_CHANNEL).postMessage({ type: 'fs-changed', repoId: 'r', events: [{ type: 'moved', path: 'a' }] });
    // A sparse array: its holes are no events.
    create(TAB_CHANNEL).postMessage({ type: 'fs-changed', repoId: 'r', events: sparse(2) });
    create(TAB_CHANNEL).postMessage({ type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: 'docs/.. /x' }] });
    a.post({ type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: 'docs/b.md' }] });
    expect(got).toEqual([
      ...Array.from({ length: 9 }, () => ({ type: 'fs-changed', repoId: 'r', events: [{ type: 'overflow' }] })),
      { type: 'fs-changed', repoId: 'r', events: [{ type: 'update', path: 'docs/b.md' }] },
    ]);
    a.close();
    b.close();
  });
});

describe('ensurePersistentStorage', () => {
  it('asks once and reports usage; never rejects', async () => {
    let asked = 0;
    expect(
      await ensurePersistentStorage({ persisted: async () => false, persist: async () => (asked++, true), estimate: async () => ({ usage: 10, quota: 100 }) }),
    ).toEqual({ persisted: true, usage: 10, quota: 100 });
    expect(asked).toBe(1);
    expect(await ensurePersistentStorage({ persisted: async () => true, persist: async () => (asked++, true) })).toMatchObject({ persisted: true });
    expect(asked).toBe(1);
    expect(await ensurePersistentStorage({ persist: () => Promise.reject(new Error('no')) })).toEqual({ persisted: false, usage: null, quota: null });
    expect(await ensurePersistentStorage(undefined)).toEqual({ persisted: false, usage: null, quota: null });
  });
});
