import { describe, expect, it, vi } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import { createWebShell, SKIP_WAITING, type WebShellEnv } from '../src/web-shell';

function fakeEnv() {
  return { navigate: vi.fn<WebShellEnv['navigate']>(), reload: vi.fn(), session: { clear: vi.fn() } };
}

describe('createWebShell', () => {
  it('Start over clears the tab’s drafts and opens the demo again; leaving it opens the app', () => {
    const env = fakeEnv();
    const shell = createWebShell(true, env);
    expect(shell.demo).toBe(true);
    shell.startOverDemo();
    expect(env.session.clear).toHaveBeenCalledOnce();
    expect(env.navigate).toHaveBeenLastCalledWith('/demo', 'replace');
    shell.leaveDemo();
    expect(env.session.clear).toHaveBeenCalledTimes(2);
    expect(env.navigate).toHaveBeenLastCalledWith('/', 'assign');
    shell.openDemo();
    expect(env.session.clear).toHaveBeenCalledTimes(3);
    expect(env.navigate).toHaveBeenLastCalledWith('/demo', 'assign');
  });

  it('names the commit the build was made from, when it knows one (F58)', () => {
    expect(createWebShell(false, fakeEnv(), { sourceCommit: 'a'.repeat(40) }).sourceCommit).toBe('a'.repeat(40));
    expect('sourceCommit' in createWebShell(false, fakeEnv(), { sourceCommit: null })).toBe(false);
    // The browser's storage (NFR-05): passed on, never in the demo, which stores nothing.
    const storage = new ValueStore(null);
    expect(createWebShell(false, fakeEnv(), { storage }).storage).toBe(storage);
    expect('storage' in createWebShell(true, fakeEnv(), { storage })).toBe(false);
    expect('sourceCommit' in createWebShell(false, fakeEnv())).toBe(false);
  });

  it('works without session storage', () => {
    const env = { ...fakeEnv(), session: null };
    createWebShell(true, env).startOverDemo();
    expect(env.navigate).toHaveBeenCalledWith('/demo', 'replace');
  });

  it('an update waits: Reload to update asks the waiting worker to take over', () => {
    const env = fakeEnv();
    const shell = createWebShell(false, env);
    const seen: boolean[] = [];
    shell.updateReady.subscribe((v) => seen.push(v));
    expect(shell.updateReady.get()).toBe(false);
    const worker = { postMessage: vi.fn() };
    shell.updates.waiting(worker);
    expect(shell.updateReady.get()).toBe(true);
    shell.reloadToUpdate();
    expect(worker.postMessage).toHaveBeenCalledWith(SKIP_WAITING);
    expect(env.reload).not.toHaveBeenCalled();
    shell.updates.waiting(null);
    expect(seen).toEqual([true, false]);
  });

  it('with no waiting worker Reload to update just reloads', () => {
    const env = fakeEnv();
    createWebShell(false, env).reloadToUpdate();
    expect(env.reload).toHaveBeenCalledOnce();
  });

  it('another tab switched versions: this one is not reloaded, it offers the reload', () => {
    const env = fakeEnv();
    const shell = createWebShell(false, env);
    const worker = { postMessage: vi.fn() };
    shell.updates.waiting(worker);
    shell.updates.replaced();
    // The worker that waited is the one that runs now; it no longer waits.
    shell.updates.waiting(null);
    expect(shell.updateReady.get()).toBe(true);
    expect(shell.updates.asked()).toBe(false);
    expect(env.reload).not.toHaveBeenCalled();
    shell.reloadToUpdate();
    expect(env.reload).toHaveBeenCalledOnce();
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it('remembers that this tab asked, so it reloads itself when the new version takes over', () => {
    const shell = createWebShell(false, fakeEnv());
    shell.updates.waiting({ postMessage: vi.fn() });
    expect(shell.updates.asked()).toBe(false);
    shell.reloadToUpdate();
    expect(shell.updates.asked()).toBe(true);
  });
});
