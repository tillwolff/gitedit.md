import type { BroadcastChannelLike } from './channel';
import type { LockManagerLike } from './locks';

/**
 * In-memory stand-ins for the browser APIs this package wraps, for tests here and in the web app (`@gitedit/platform-web/testing`):
 * OPFS ({@link MemDir}, from `./memory`), Web Locks ({@link memoryLocks}) and BroadcastChannel ({@link memoryBroadcast}).
 * Not for production (`MemDir` is: the package exports it too).
 */
export { MemDir, type MemHooks, type MemOptions } from './memory';

/**
 * Web Locks for one origin: exclusive and shared locks, queued in order (a request waits behind earlier ones, as in
 * browsers), `ifAvailable` answers `null` when the lock cannot be granted at once.
 */
export function memoryLocks(): LockManagerLike {
  interface Waiter {
    readonly shared: boolean;
    readonly grant: () => void;
  }
  const states = new Map<string, { exclusive: boolean; shared: number; queue: Waiter[] }>();
  const state = (name: string) => {
    let st = states.get(name);
    if (!st) states.set(name, (st = { exclusive: false, shared: 0, queue: [] }));
    return st;
  };
  const grantable = (st: { exclusive: boolean; shared: number; queue: Waiter[] }, shared: boolean) =>
    st.queue.length === 0 && !st.exclusive && (shared || st.shared === 0);
  const take = (st: { exclusive: boolean; shared: number }, shared: boolean) => {
    if (shared) st.shared++;
    else st.exclusive = true;
  };
  /** Hands the lock to the next in line: one exclusive request, or every shared one at the head of the queue. */
  const pump = (st: { exclusive: boolean; shared: number; queue: Waiter[] }) => {
    while (st.queue.length > 0 && !st.exclusive) {
      const head = st.queue[0]!;
      if (!head.shared && st.shared > 0) return;
      st.queue.shift();
      take(st, head.shared);
      head.grant();
      if (!head.shared) return;
    }
  };
  return {
    async request(name, options, callback) {
      const st = state(name);
      const shared = options.mode === 'shared';
      if (grantable(st, shared)) take(st, shared);
      else {
        if (options.ifAvailable) return callback(null);
        await new Promise<void>((resolve, reject) => {
          const waiter: Waiter = { shared, grant: resolve };
          st.queue.push(waiter);
          options.signal?.addEventListener('abort', () => {
            const i = st.queue.indexOf(waiter);
            if (i < 0) return;
            st.queue.splice(i, 1);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      try {
        return await callback({ name, mode: shared ? 'shared' : 'exclusive' });
      } finally {
        if (shared) st.shared--;
        else st.exclusive = false;
        pump(st);
      }
    },
  };
}

/** BroadcastChannel for one origin: every channel made by the returned factory hears the others' messages (cloned). */
export function memoryBroadcast(): (name: string) => BroadcastChannelLike {
  const members = new Set<{ name: string; listeners: Set<(e: { data: unknown }) => void> }>();
  return (name) => {
    const me = { name, listeners: new Set<(e: { data: unknown }) => void>() };
    members.add(me);
    return {
      postMessage: (data) => {
        for (const m of members) if (m !== me && m.name === name) for (const l of m.listeners) l({ data: structuredClone(data) });
      },
      addEventListener: (_t, l) => me.listeners.add(l),
      removeEventListener: (_t, l) => me.listeners.delete(l),
      close: () => members.delete(me),
    };
  };
}
