import type { BroadcastChannelLike } from './channel';
import type { LockManagerLike } from './locks';

/**
 * In-memory stand-ins for the browser APIs this package wraps, for tests here and in the web app (`@gitedit/platform-web/testing`):
 * OPFS ({@link MemDir}, from `./memory`), Web Locks ({@link memoryLocks}) and BroadcastChannel ({@link memoryBroadcast}).
 * Not for production (`MemDir` is: the package exports it too).
 */
export { MemDir, type MemHooks, type MemOptions } from './memory';

/** Web Locks for one origin: exclusive locks, queued in order, `ifAvailable` answers `null` when taken. */
export function memoryLocks(): LockManagerLike {
  const queues = new Map<string, (() => void)[]>();
  const held = new Set<string>();
  return {
    async request(name, options, callback) {
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        await new Promise<void>((resolve, reject) => {
          const q = queues.get(name) ?? [];
          q.push(resolve);
          queues.set(name, q);
          options.signal?.addEventListener('abort', () => {
            q.splice(q.indexOf(resolve), 1);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        // Hand the lock straight to the next in line, so an `ifAvailable` request in between does not get it too.
        const next = queues.get(name)?.shift();
        if (next) next();
        else held.delete(name);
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
