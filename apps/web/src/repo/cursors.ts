import { GitEditError } from '@gitedit/platform';

/** Items per page when the caller names no limit, and the most it may ask for (the desktop host's numbers). */
export const DEFAULT_PAGE = 2000;
export const MAX_PAGE = 10_000;
/** A listing nobody asked for in this long is dropped. */
export const CURSOR_IDLE_MS = 5 * 60_000;

interface Entry {
  readonly iter: AsyncIterator<unknown>;
  readonly owner: number;
  touched: number;
  peeked: IteratorResult<unknown> | null;
}

/**
 * The async iterators behind paged calls (`fsWalk`'s `cursor`), per connection, dropped when idle or when their
 * connection closes. A cursor is only valid on the connection that started it.
 */
export class Cursors {
  readonly #map = new Map<string, Entry>();
  readonly #now: () => number;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(o: { now?: () => number } = {}) {
    this.#now = o.now ?? Date.now;
    this.#timer = setInterval(() => this.sweep(), 30_000);
  }

  async page<T>(
    owner: number,
    cursor: string | null,
    start: () => AsyncIterable<T>,
    limit: number | undefined,
  ): Promise<{ items: T[]; cursor: string | null }> {
    const n = Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_PAGE)), MAX_PAGE);
    let id = cursor;
    let entry = id === null ? undefined : this.#map.get(id);
    if (id !== null && (!entry || entry.owner !== owner))
      throw new GitEditError('INVALID_ARGUMENT', 'This listing expired; start it again.', { details: { cursor: id } });
    if (!entry || id === null) {
      id = crypto.randomUUID();
      entry = { iter: start()[Symbol.asyncIterator](), owner, touched: this.#now(), peeked: null };
      this.#map.set(id, entry);
    }
    entry.touched = this.#now();
    const items: T[] = [];
    try {
      while (items.length < n) {
        const r = entry.peeked ?? (await entry.iter.next());
        entry.peeked = null;
        if (r.done) break;
        items.push(r.value as T);
      }
      // One look ahead, so the last page says it is the last.
      if (items.length === n) entry.peeked = await entry.iter.next();
    } catch (err) {
      this.drop(id);
      throw err;
    }
    if (items.length < n || entry.peeked?.done) {
      this.drop(id);
      return { items, cursor: null };
    }
    return { items, cursor: id };
  }

  /** Drops the listings idle for longer than {@link CURSOR_IDLE_MS}. */
  sweep(): void {
    const now = this.#now();
    for (const [id, e] of this.#map) if (now - e.touched > CURSOR_IDLE_MS) this.drop(id);
  }

  /** Drops every listing of a connection that closed. */
  dropOwner(owner: number): void {
    for (const [id, e] of this.#map) if (e.owner === owner) this.drop(id);
  }

  drop(id: string): void {
    const e = this.#map.get(id);
    if (!e) return;
    this.#map.delete(id);
    void e.iter.return?.()?.catch(() => {});
  }

  get size(): number {
    return this.#map.size;
  }

  dispose(): void {
    clearInterval(this.#timer);
    for (const id of this.#map.keys()) this.drop(id);
  }
}
