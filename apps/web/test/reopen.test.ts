import { describe, expect, it, vi } from 'vitest';
import { keepRepositoryAcrossReloads, OPEN_REPOSITORY_KEY, type ReopenDeps } from '../src/reopen';

/** A tab's `sessionStorage` and its repositories service, as the real services expose them. */
function tab(o: { saved?: string; open?: (absPath: string) => Promise<{ kind: string }>; hash?: string } = {}) {
  const store = new Map<string, string>(o.saved ? [[OPEN_REPOSITORY_KEY, o.saved]] : []);
  const listeners = new Set<(repo: { absPath: string } | null) => void>();
  const restore = vi.fn<(hash: string) => void>();
  const open = vi.fn(o.open ?? (async () => ({ kind: 'opened' })));
  const deps: ReopenDeps = {
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    repositories: { current: { subscribe: (l) => (listeners.add(l), () => listeners.delete(l)) }, open },
    hash: o.hash ?? '',
    isRepositoryScreen: (hash) => hash.startsWith('#/page') || hash.startsWith('#/folder'),
    restore,
  };
  const set = (repo: { absPath: string } | null) => listeners.forEach((l) => l(repo));
  return { deps, store, restore, open, set };
}

describe('a reload keeps the tab’s repository and screen (D-60)', () => {
  it('remembers the open repository for this tab, and forgets it when the tab closes the repository', async () => {
    const t = tab();
    await keepRepositoryAcrossReloads(t.deps);
    expect(t.open).not.toHaveBeenCalled();
    t.set({ absPath: '/repos/github.com+acme+platform' });
    expect(t.store.get(OPEN_REPOSITORY_KEY)).toBe('/repos/github.com+acme+platform');
    t.set(null);
    expect(t.store.has(OPEN_REPOSITORY_KEY)).toBe(false);
  });

  it('reopens it after a reload and returns to the page the tab showed', async () => {
    const t = tab({ saved: '/repos/p', hash: '#/page?path=docs%2FREADME.md' });
    await keepRepositoryAcrossReloads(t.deps);
    expect(t.open).toHaveBeenCalledWith('/repos/p');
    expect(t.restore).toHaveBeenCalledWith('#/page?path=docs%2FREADME.md');
  });

  it('stays on a screen that needs no repository (Settings), and forgets a repository that cannot be opened', async () => {
    const settings = tab({ saved: '/repos/p', hash: '#/settings?section=editing' });
    await keepRepositoryAcrossReloads(settings.deps);
    expect(settings.restore).not.toHaveBeenCalled();
    expect(settings.store.get(OPEN_REPOSITORY_KEY)).toBe('/repos/p');

    const removed = tab({ saved: '/repos/gone', hash: '#/page?path=a.md', open: async () => ({ kind: 'not-a-repository' }) });
    await keepRepositoryAcrossReloads(removed.deps);
    expect(removed.restore).not.toHaveBeenCalled();
    expect(removed.store.has(OPEN_REPOSITORY_KEY)).toBe(false);

    const failing = tab({ saved: '/repos/x', hash: '#/page?path=a.md', open: async () => Promise.reject(new Error('Storage is gone.')) });
    await keepRepositoryAcrossReloads(failing.deps);
    expect(failing.store.has(OPEN_REPOSITORY_KEY)).toBe(false);
  });
});
