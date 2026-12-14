import { describe, expect, it, vi } from 'vitest';
import { watchForUpdates, type UpdateListener } from '../src/register-sw';

/** A fake ServiceWorker whose state the test moves on. */
function worker(state: ServiceWorkerState) {
  const listeners: (() => void)[] = [];
  return {
    state,
    addEventListener: (_type: 'statechange', fn: () => void) => listeners.push(fn),
    postMessage: vi.fn(),
    moveTo(next: ServiceWorkerState) {
      this.state = next;
      for (const fn of listeners) fn();
    },
  };
}
type FakeWorker = ReturnType<typeof worker>;

function setup(o: { waiting?: FakeWorker | null; installing?: FakeWorker | null; controller?: FakeWorker | null }) {
  const reg = {
    waiting: (o.waiting ?? null) as unknown as ServiceWorker | null,
    installing: (o.installing ?? null) as unknown as ServiceWorker | null,
    addEventListener: vi.fn(),
    update: vi.fn(async () => undefined),
  };
  const container = { controller: (o.controller ?? null) as unknown as ServiceWorker | null };
  const listener: UpdateListener = { waiting: vi.fn(), replaced: vi.fn(), asked: () => false };
  const diag: DOMStringMap = {};
  vi.useFakeTimers();
  watchForUpdates(reg as never, container as never, listener, diag);
  vi.useRealTimers();
  return { reg, container, listener, diag };
}

describe('watchForUpdates ("Reload to update", F58)', () => {
  it('a new worker waiting next to the one in control is an update', () => {
    const running = worker('activated');
    const next = worker('installed');
    const { listener, diag } = setup({ waiting: next, controller: running });
    expect(listener.waiting).toHaveBeenLastCalledWith(next);
    expect(diag['swUpdate']).toBe('waiting');
  });

  it('the first install is no update, even when WebKit already made it the controller before it reported "installed"', () => {
    const first = worker('installing');
    const { reg, container, listener, diag } = setup({ installing: first });
    expect(listener.waiting).toHaveBeenLastCalledWith(null);
    // WebKit's order: clients.claim() made it the controller while the registration still lists it as waiting.
    reg.waiting = first as unknown as ServiceWorker;
    container.controller = first as unknown as ServiceWorker;
    first.moveTo('installed');
    expect(listener.waiting).toHaveBeenLastCalledWith(null);
    expect(diag['swUpdate']).toBeUndefined();
    reg.waiting = null;
    first.moveTo('activated');
    expect(listener.waiting).toHaveBeenLastCalledWith(null);
  });

  it('clears the prompt once the waiting worker runs', () => {
    const running = worker('activated');
    const next = worker('installed');
    const { reg, container, listener, diag } = setup({ waiting: next, controller: running, installing: null });
    expect(diag['swUpdate']).toBe('waiting');
    // It was followed from `installing` in the browser; here the test follows it through the registration's listener.
    const [, onUpdateFound] = reg.addEventListener.mock.calls[0] as [string, () => void];
    reg.installing = next as unknown as ServiceWorker;
    onUpdateFound();
    reg.waiting = null;
    container.controller = next as unknown as ServiceWorker;
    next.moveTo('activated');
    expect(listener.waiting).toHaveBeenLastCalledWith(null);
    expect(diag['swUpdate']).toBeUndefined();
  });
});
