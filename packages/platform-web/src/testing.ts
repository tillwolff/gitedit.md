import type { BroadcastChannelLike } from './channel';
import type { LockManagerLike } from './locks';
import type { OpfsDirectoryHandle, OpfsFileData, OpfsFileHandle, OpfsWritable } from './opfs';

/**
 * In-memory stand-ins for the browser APIs this package wraps, for tests here and in the web app (`@gitedit/platform-web/testing`):
 * OPFS ({@link MemDir}), Web Locks ({@link memoryLocks}) and BroadcastChannel ({@link memoryBroadcast}). Not for production.
 */

/**
 * An in-memory stand-in for OPFS with the browser's behaviour where it matters: `createWritable()` changes the file
 * only on `close()` (aborting keeps the old bytes), names are case-sensitive, `getFileHandle` on a folder and
 * `getDirectoryHandle` on a file fail with `TypeMismatchError`, `removeEntry` of a non-empty folder without
 * `recursive` fails with `InvalidModificationError`. A clock gives each write its own `lastModified`.
 */
const err = (name: string, message = name) => Object.assign(new Error(message), { name });

let clock = 1_000;
const tick = () => ++clock;

/**
 * Faults and pauses for tests, shared by every handle under one {@link MemDir} root (`root.opts.hooks`): `write` runs
 * when a writable gets its bytes (throw to fail the write, await to let another call run in between), `move` before a
 * file moves (throw to fail it).
 */
export interface MemHooks {
  write?(name: string): void | Promise<void>;
  move?(name: string, to: string): void | Promise<void>;
}

export interface MemOptions {
  readonly move: boolean;
  hooks?: MemHooks;
}

/** A copy in a buffer of its own: Node's `Buffer#slice` is a view, often into a shared pool (isomorphic-git writes Buffers). */
function copy(b: Uint8Array): Uint8Array<ArrayBuffer> {
  const c = new Uint8Array(b.byteLength);
  c.set(b);
  return c;
}

class MemFile implements OpfsFileHandle {
  readonly kind = 'file' as const;
  bytes = new Uint8Array();
  lastModified = tick();
  constructor(
    public name: string,
    public parent: MemDir,
    readonly opts: MemOptions,
  ) {
    if (!opts.move) (this as { move?: unknown }).move = undefined;
  }
  async getFile(): Promise<OpfsFileData> {
    const bytes = copy(this.bytes);
    const data = (b: Uint8Array) => ({ arrayBuffer: async () => copy(b).buffer as ArrayBuffer });
    return { size: bytes.length, lastModified: this.lastModified, ...data(bytes), slice: (s?: number, e?: number) => data(bytes.slice(s, e)) };
  }
  async createWritable(): Promise<OpfsWritable> {
    let pending = new Uint8Array();
    let open = true;
    return {
      write: async (d) => {
        if (!open) throw err('TypeError');
        await this.opts.hooks?.write?.(this.name);
        pending = copy(d);
      },
      close: async () => {
        if (!open) throw err('TypeError');
        open = false;
        this.bytes = pending;
        this.lastModified = tick();
      },
      abort: async () => {
        open = false;
      },
    };
  }
  async move(dir: OpfsDirectoryHandle, name: string): Promise<void> {
    const to = dir as MemDir;
    await this.opts.hooks?.move?.(this.name, name);
    if (to.children.get(name)?.kind === 'directory') throw err('InvalidModificationError');
    this.parent.children.delete(this.name);
    this.name = name;
    this.parent = to;
    to.children.set(name, this);
  }
}

export class MemDir implements OpfsDirectoryHandle {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, MemFile | MemDir>();
  constructor(
    readonly name = '',
    readonly opts: MemOptions = { move: true },
  ) {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MemDir> {
    if (name === '' || name === '.' || name === '..' || name.includes('/')) throw err('TypeError');
    const c = this.children.get(name);
    if (c?.kind === 'file') throw err('TypeMismatchError');
    if (c) return c;
    if (!o?.create) throw err('NotFoundError');
    const d = new MemDir(name, this.opts);
    this.children.set(name, d);
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<MemFile> {
    if (name === '' || name === '.' || name === '..' || name.includes('/')) throw err('TypeError');
    const c = this.children.get(name);
    if (c?.kind === 'directory') throw err('TypeMismatchError');
    if (c) return c;
    if (!o?.create) throw err('NotFoundError');
    const f = new MemFile(name, this, this.opts);
    this.children.set(name, f);
    return f;
  }
  async removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> {
    const c = this.children.get(name);
    if (!c) throw err('NotFoundError');
    if (c.kind === 'directory' && c.children.size > 0 && !o?.recursive) throw err('InvalidModificationError');
    this.children.delete(name);
  }
  async *entries(): AsyncIterable<[string, MemFile | MemDir]> {
    // Like the browsers: no particular order.
    for (const e of [...this.children.entries()].reverse()) yield e;
  }
}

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
