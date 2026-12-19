import type { OpfsDirectoryHandle, OpfsFileData, OpfsFileHandle, OpfsWritable } from './opfs';

/**
 * A folder tree in memory behind the OPFS interfaces ({@link MemDir}): the web demo's working tree and `.git`, which
 * start over on every load and need no storage (`apps/web/src/repo/demo.ts`), and the OPFS stand-in of the tests
 * (`./testing`).
 */

const err = (name: string, message = name) => Object.assign(new Error(message), { name });

let clock = 0;
/** The time in milliseconds, always later than the last one handed out. */
const tick = () => (clock = Math.max(Date.now(), clock + 1));

/**
 * Faults and pauses for tests, shared by every handle under one {@link MemDir} root (`root.opts.hooks`): `write` runs
 * when a writable gets its bytes (throw to fail the write, await to let another call run in between), `read` before a
 * file's bytes are handed out (await to hold the reader), `move` before a file moves (throw to fail it).
 */
export interface MemHooks {
  write?(name: string): void | Promise<void>;
  read?(name: string): void | Promise<void>;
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
    await this.opts.hooks?.read?.(this.name);
    // `bytes` is replaced on every write, never changed in place: the snapshot needs no copy until it is read.
    const bytes = this.bytes;
    const data = (b: Uint8Array) => ({ arrayBuffer: async () => copy(b).buffer as ArrayBuffer });
    return { size: bytes.length, lastModified: this.lastModified, ...data(bytes), slice: (s?: number, e?: number) => data(bytes.subarray(s, e)) };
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

/**
 * A folder of the in-memory tree, with the browser's behaviour where it matters: `createWritable()` changes the file
 * only on `close()` (aborting keeps the old bytes), names are case-sensitive, `getFileHandle` on a folder and
 * `getDirectoryHandle` on a file fail with `TypeMismatchError`, `removeEntry` of a non-empty folder without
 * `recursive` fails with `InvalidModificationError`. Each write gets its own `lastModified`: the time, or one
 * millisecond after the last write when that is later (git compares file times to tell whether a file changed).
 */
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
