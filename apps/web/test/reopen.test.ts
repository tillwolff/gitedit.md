import { GitEditError } from '@gitedit/platform';
import { describe, expect, it, vi } from 'vitest';
import { isReload, keepRepositoryAcrossReloads, OPEN_REPOSITORY_KEY, type ReopenDeps } from '../src/reopen';

/** A tab's `sessionStorage` and its repositories service, as the real services expose them. */
function tab(o: { saved?: string; open?: (absPath: string) => Promise<{ kind: string }>; reloaded?: boolean } = {}) {
  const store = new Map<string, string>(o.saved ? [[OPEN_REPOSITORY_KEY, o.saved]] : []);
  const listeners = new Set<(repo: { absPath: string } | null) => void>();
  const open = vi.fn(o.open ?? (async () => ({ kind: 'opened' })));
  const deps: ReopenDeps = {
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    repositories: { current: { subscribe: (l) => (listeners.add(l), () => listeners.delete(l)) }, open },
    reloaded: o.reloaded ?? true,
  };
  const set = (repo: { absPath: string } | null) => listeners.forEach((l) => l(repo));
  return { deps, store, open, set };
}

describe('a reload keeps the tab’s repository (D-60)', () => {
  it('remembers the open repository for this tab, and forgets it when the tab closes the repository', async () => {
    const t = tab();
    await keepRepositoryAcrossReloads(t.deps);
    expect(t.open).not.toHaveBeenCalled();
    t.set({ absPath: '/repos/github.com+acme+platform' });
    expect(t.store.get(OPEN_REPOSITORY_KEY)).toBe('/repos/github.com+acme+platform');
    t.set(null);
    expect(t.store.has(OPEN_REPOSITORY_KEY)).toBe(false);
  });

  it('reopens it on a reload only, not when a link or an address leads to the app', async () => {
    const reload = tab({ saved: '/repos/p' });
    await keepRepositoryAcrossReloads(reload.deps);
    expect(reload.open).toHaveBeenCalledWith('/repos/p');
    const link = tab({ saved: '/repos/p', reloaded: false });
    await keepRepositoryAcrossReloads(link.deps);
    expect(link.open).not.toHaveBeenCalled();
  });

  it('forgets a repository that is gone from this browser, and keeps one that failed for a passing reason', async () => {
    const removed = tab({ saved: '/repos/gone', open: async () => ({ kind: 'not-a-repository' }) });
    await keepRepositoryAcrossReloads(removed.deps);
    expect(removed.store.has(OPEN_REPOSITORY_KEY)).toBe(false);
    const missing = tab({ saved: '/repos/gone', open: async () => Promise.reject(new GitEditError('NOT_A_REPOSITORY', 'Not a repository.')) });
    await keepRepositoryAcrossReloads(missing.deps);
    expect(missing.store.has(OPEN_REPOSITORY_KEY)).toBe(false);
    const busy = tab({ saved: '/repos/p', open: async () => Promise.reject(new GitEditError('IO_ERROR', 'Try again.', { retryable: true })) });
    await expect(keepRepositoryAcrossReloads(busy.deps)).resolves.toBeUndefined();
    expect(busy.store.get(OPEN_REPOSITORY_KEY)).toBe('/repos/p');
  });

  it('works without storage, and reads the navigation type', async () => {
    const blocked = tab({ saved: '/repos/p' });
    const throwing = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
      removeItem: () => {},
    };
    await expect(keepRepositoryAcrossReloads({ ...blocked.deps, storage: throwing })).resolves.toBeUndefined();
    expect(blocked.open).not.toHaveBeenCalled();
    expect(isReload({ getEntriesByType: () => [{ type: 'reload' }] as never })).toBe(true);
    expect(isReload({ getEntriesByType: () => [{ type: 'navigate' }] as never })).toBe(false);
    expect(isReload(undefined)).toBe(false);
  });
});
