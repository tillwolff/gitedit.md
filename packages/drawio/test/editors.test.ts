import { describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { DrawioEditorPool, type DrawioClientState, type DrawioEditorPoolClient } from '../src/dom/index';

/**
 * A just-big-enough DOM: elements with a parent, `isConnected`, `appendChild`, `remove` and (optionally)
 * `moveBefore`, which keeps the moved frame's document; a plain re-insertion would "reload" it (counted).
 */
class El {
  parentNode: El | null = null;
  readonly children: El[] = [];
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners: string[] = [];
  inert = false;
  className = '';
  reloads = 0;
  readonly moveBefore?: (n: El) => void;
  constructor(readonly doc: FakeDoc) {
    if (doc.movable) {
      this.moveBefore = (n: El) => {
        if (!this.isConnected || !n.isConnected) throw new Error('HierarchyRequestError');
        n.remove();
        this.#adopt(n);
      };
    }
  }
  get isConnected(): boolean {
    return this === this.doc.documentElement || (this.parentNode?.isConnected ?? false);
  }
  addEventListener(type: string) {
    this.listeners.push(type);
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
  }
  appendChild(c: El) {
    if (c.parentNode) c.reloads++;
    c.remove();
    this.#adopt(c);
    return c;
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    p.children.splice(p.children.indexOf(this), 1);
    this.parentNode = null;
  }
  #adopt(c: El) {
    c.parentNode = this;
    this.children.push(c);
  }
}

class FakeDoc {
  readonly documentElement: El;
  readonly body: El;
  constructor(readonly movable: boolean) {
    this.documentElement = new El(this);
    this.body = this.documentElement.appendChild(new El(this));
  }
  createElement(): El {
    return new El(this);
  }
}

interface FakeClient extends DrawioEditorPoolClient {
  readonly url: string;
  state: DrawioClientState;
  disposed: boolean;
  /** Themes the instance was switched to (F24). */
  switched: boolean[];
}

function setup(o: { movable?: boolean; maxUses?: number } = {}) {
  const doc = new FakeDoc(o.movable ?? true);
  const created: FakeClient[] = [];
  const pool = new DrawioEditorPool<FakeClient>({
    base: '/x/',
    document: doc as unknown as Document,
    ...(o.maxUses !== undefined ? { maxUses: o.maxUses } : {}),
    createClient: ({ url, container }) => {
      const iframe = doc.createElement();
      (container as unknown as El).appendChild(iframe);
      const c: FakeClient = {
        url,
        iframe: iframe as unknown as HTMLIFrameElement,
        state: 'idle',
        disposed: false,
        switched: [],
        setDark: async (dark) => {
          await Promise.resolve();
          c.switched.push(dark);
        },
        dispose: () => {
          c.disposed = true;
          c.state = 'disposed';
          iframe.remove();
        },
      };
      created.push(c);
      return c;
    },
  });
  const slot = () => doc.body.appendChild(doc.createElement());
  const frame = (c: FakeClient) => c.iframe as unknown as El;
  return { doc, pool, created, slot, frame };
}

describe('DrawioEditorPool: the warm editor instance (IMPLEMENTATION 3.9 "Lifecycle")', () => {
  it('keeps the instance after an open: the next open reuses it without reloading the frame', () => {
    const { pool, created, slot, frame } = setup();
    const a = slot();
    const c = pool.acquire(a as unknown as HTMLElement, { dark: false });
    expect(created).toHaveLength(1);
    expect(frame(c).parentNode).toBe(a);
    expect(c.url).toContain('dark=0');

    pool.release(c);
    expect(c.disposed).toBe(false);
    expect(pool.warm).toBe(true);
    const parking = frame(c).parentNode!;
    expect(parking).not.toBe(a);
    expect(parking.inert).toBe(true);
    expect(parking.attributes.get('aria-hidden')).toBe('true');
    expect(parking.style['visibility']).toBe('hidden');
    expect(parking.listeners).toEqual(['focusin']);
    a.remove();

    const b = slot();
    const again = pool.acquire(b as unknown as HTMLElement, { dark: false });
    expect(again).toBe(c);
    expect(created).toHaveLength(1);
    expect(frame(c).parentNode).toBe(b);
    expect(frame(c).reloads).toBe(0);
    expect(pool.warm).toBe(false);
  });

  it('warmUp boots an instance in the background that the first open takes', () => {
    const { pool, created, slot, frame } = setup();
    pool.warmUp({ dark: true });
    pool.warmUp({ dark: true });
    expect(created).toHaveLength(1);
    expect(pool.warm).toBe(true);
    expect(pool.used).toBe(false);
    const a = slot();
    const c = pool.acquire(a as unknown as HTMLElement, { dark: true });
    expect(c).toBe(created[0]);
    expect(c.url).toContain('dark=1');
    expect(frame(c).parentNode).toBe(a);
    // Nothing is booted while an editor is open.
    pool.warmUp({ dark: true });
    expect(created).toHaveLength(1);
  });

  it('a kept instance with the other theme is replaced, by warmUp or on open', () => {
    const { pool, created, slot } = setup();
    pool.warmUp({ dark: false });
    pool.warmUp({ dark: true });
    expect(created).toHaveLength(2);
    expect(created[0]!.disposed).toBe(true);
    const c = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    expect(created).toHaveLength(3);
    expect(created[1]!.disposed).toBe(true);
    expect(c.url).toContain('dark=0');
  });

  it('never hands out a crashed instance, and never keeps one', () => {
    const { pool, created, slot } = setup();
    pool.warmUp({ dark: false });
    created[0]!.state = 'crashed';
    const c = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    expect(c).toBe(created[1]);
    expect(created[0]!.disposed).toBe(true);
    c.state = 'crashed';
    pool.release(c);
    expect(c.disposed).toBe(true);
    expect(pool.warm).toBe(false);
  });

  it('replaces an instance after maxUses opens', () => {
    const { pool, created, slot } = setup({ maxUses: 2 });
    const a = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    pool.release(a);
    expect(pool.acquire(slot() as unknown as HTMLElement, { dark: false })).toBe(a);
    pool.release(a);
    expect(a.disposed).toBe(true);
    expect(pool.warm).toBe(false);
    expect(pool.acquire(slot() as unknown as HTMLElement, { dark: false })).toBe(created[1]);
  });

  it('coolDown drops a preloaded instance that was never used, but keeps one the user opened', () => {
    const { pool, created, slot } = setup();
    pool.warmUp({ dark: false });
    pool.coolDown();
    expect(created[0]!.disposed).toBe(true);
    expect(pool.warm).toBe(false);

    const c = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    pool.release(c);
    pool.coolDown();
    expect(c.disposed).toBe(false);
    expect(pool.warm).toBe(true);
    pool.dispose();
    expect(c.disposed).toBe(true);
  });

  it('without Element.moveBefore nothing is kept: every open boots, every close disposes', () => {
    const { pool, created, slot } = setup({ movable: false });
    expect(pool.canKeepWarm).toBe(false);
    pool.warmUp({ dark: false });
    expect(created).toHaveLength(0);
    const a = slot();
    const c = pool.acquire(a as unknown as HTMLElement, { dark: false });
    expect((c.iframe as unknown as El).parentNode).toBe(a);
    pool.release(c);
    expect(c.disposed).toBe(true);
    expect(pool.warm).toBe(false);
    expect(pool.acquire(slot() as unknown as HTMLElement, { dark: false })).toBe(created[1]);
  });
  it('switches an open editor between light and dark at once, and the next open with that theme takes it (F24, Q-36)', async () => {
    const { pool, created, slot } = setup();
    const c = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    // Back and forth quickly: the switches run in order and end with the last theme asked for.
    const a = pool.setDark(c, true);
    const b = pool.setDark(c, false);
    const d = pool.setDark(c, true);
    await Promise.all([a, b, d]);
    expect(c.switched).toEqual([true, false, true]);
    await pool.setDark(c, true); // already dark: nothing is sent
    expect(c.switched).toEqual([true, false, true]);
    pool.release(c);
    expect(pool.acquire(slot() as unknown as HTMLElement, { dark: true })).toBe(c);
    expect(created).toHaveLength(1);
  });

  it('keeps the theme when the instance cannot switch: the next open with the other theme boots a new one', async () => {
    const { pool, created, slot } = setup();
    const c = pool.acquire(slot() as unknown as HTMLElement, { dark: false });
    c.setDark = () => Promise.reject(new GitEditError('UNSUPPORTED', 'no'));
    await expect(pool.setDark(c, true)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    pool.release(c);
    expect(pool.acquire(slot() as unknown as HTMLElement, { dark: true })).not.toBe(c);
    expect(created).toHaveLength(2);
  });
});
