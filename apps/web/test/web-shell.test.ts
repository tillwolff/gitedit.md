import { describe, expect, it, vi } from 'vitest';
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
    shell.setWaiting(worker);
    expect(shell.updateReady.get()).toBe(true);
    shell.reloadToUpdate();
    expect(worker.postMessage).toHaveBeenCalledWith(SKIP_WAITING);
    expect(env.reload).not.toHaveBeenCalled();
    shell.setWaiting(null);
    expect(seen).toEqual([true, false]);
  });

  it('with no waiting worker (another tab updated) Reload to update just reloads', () => {
    const env = fakeEnv();
    createWebShell(false, env).reloadToUpdate();
    expect(env.reload).toHaveBeenCalledOnce();
  });
});
