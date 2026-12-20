// @vitest-environment-options {"settings":{"disableIframePageLoading":true,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}
// The test DOM loads no frame pages (it says so on its console for each frame): the test plays the viewer page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OFFICE_VIEWER_CONNECT, type ViewerEvent, type ViewerRequest } from '@gitedit/preview/viewer';
import { createOfficeViewerHost, MAX_IDLE_FRAMES, officeViewerHost, type OfficeHandlers, type OfficeViewerHost } from './host';

/**
 * The app side of the sandboxed Word and PowerPoint viewer (D-40, #188): one port per frame handed to its exact
 * origin, every event validated, requests queued until the frame is ready, events of an older document dropped,
 * a pool of at most {@link MAX_IDLE_FRAMES} idle frames, and nothing left behind on dispose. The test plays the frame
 * on the other end of the port.
 */

const VIEWER_URL = 'https://sandbox.example/office/index.html';

/** One frame of the pool as the viewer page inside it sees it. */
interface Viewer {
  readonly el: HTMLIFrameElement;
  /** Every `postMessage` the app made to the frame's window: the connect message, its target origin and transfer. */
  readonly connects: { message: unknown; origin: string; transfer: Transferable[] }[];
  /** The requests that reached the frame on its port, in order. */
  readonly requests: ViewerRequest[];
  /** The frame (re)loads: the app connects and the viewer takes the newest port. */
  load(): void;
  /** Sends an event (or anything else) to the app on the newest port. */
  send(e: ViewerEvent | unknown): void;
}

const viewers = new Map<HTMLIFrameElement, Viewer>();

/** The viewer for frame `el` (stubbing its window the first time). */
function viewer(el: HTMLIFrameElement): Viewer {
  let v = viewers.get(el);
  if (v) return v;
  const connects: Viewer['connects'] = [];
  const requests: ViewerRequest[] = [];
  let port: MessagePort | null = null;
  Object.defineProperty(el, 'contentWindow', {
    configurable: true,
    value: {
      postMessage: (message: unknown, origin: string, transfer: Transferable[]) => {
        connects.push({ message, origin, transfer });
        port = transfer[0] as MessagePort;
        port.addEventListener('message', (e: MessageEvent<ViewerRequest>) => void requests.push(e.data));
        port.start();
      },
    },
  });
  v = {
    el,
    connects,
    requests,
    load: () => el.dispatchEvent(new Event('load')),
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort, not a window
    send: (e) => port!.postMessage(e),
  };
  viewers.set(el, v);
  return v;
}

const frames = () => [...document.querySelectorAll<HTMLIFrameElement>('iframe.ge-office-frame')];

/** Waits (event loop turns, no clock) until `check` passes: messages on a port arrive in a later turn. */
async function until(check: () => void): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      check();
      return;
    } catch (err) {
      if (i > 200) throw err;
      await new Promise((r) => setImmediate(r));
    }
  }
}

function handlers() {
  return {
    onProgress: vi.fn<OfficeHandlers['onProgress']>(),
    onShown: vi.fn<OfficeHandlers['onShown']>(),
    onFailed: vi.fn<OfficeHandlers['onFailed']>(),
    onScrolled: vi.fn<(ratio: number) => void>(),
    onLink: vi.fn<OfficeHandlers['onLink']>(),
  };
}

const doc = (key: string, bytes = [1, 2, 3]) => ({ format: 'docx' as const, key, name: `${key}.docx`, data: new Uint8Array(bytes) });

const hosts: OfficeViewerHost[] = [];
function host(url = VIEWER_URL) {
  const h = createOfficeViewerHost(url);
  hosts.push(h);
  return h;
}
function slotParent() {
  const p = document.createElement('div');
  document.body.append(p);
  return p;
}

afterEach(() => {
  for (const h of hosts.splice(0)) h.dispose();
  viewers.clear();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('the Office viewer frames (D-40, #188)', () => {
  it('lends a sandboxed frame without referrer and connects to its exact origin, never to any', async () => {
    const parent = slotParent();
    host().acquire(parent, 'k1');
    const [el] = frames();
    expect(el?.parentElement).toBe(parent);
    expect(el?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(el?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(el?.src).toBe(VIEWER_URL);
    const v = viewer(el!);
    v.load();
    expect(v.connects).toHaveLength(1);
    expect(v.connects[0]).toMatchObject({ message: { type: OFFICE_VIEWER_CONNECT }, origin: 'https://sandbox.example' });
    expect(v.connects[0]?.transfer).toHaveLength(1);
  });

  it('connects to the desktop viewer’s custom scheme by its scheme and host', () => {
    host('gitedit-render://office/index.html').acquire(slotParent(), 'k1');
    const v = viewer(frames()[0]!);
    v.load();
    expect(v.connects[0]?.origin).toBe('gitedit-render://office');
  });

  it('holds requests until the frame is ready, then sends them in order with a copy of the bytes', async () => {
    const slot = host().acquire(slotParent(), 'k1');
    const v = viewer(frames()[0]!);
    const h = handlers();
    const req = doc('k1');
    slot.show(req, h);
    slot.zoom({ mode: 'percent', percent: 150 });
    slot.scroll(7);
    slot.scroll(-1);
    expect(h.onProgress).toHaveBeenCalledWith({ stage: 'starting', done: null, total: null });
    v.load();
    // Not before `ready`: the frame may still be loading its scripts.
    await new Promise((r) => setImmediate(r));
    expect(v.requests).toEqual([]);
    v.send({ type: 'ready', version: '1' });
    await until(() => expect(v.requests).toHaveLength(4));
    const [show, zoom, scroll1, scroll2] = v.requests;
    expect(show).toMatchObject({ type: 'show', format: 'docx', key: 'k1', name: 'k1.docx' });
    expect([...new Uint8Array((show as { data: ArrayBuffer }).data)]).toEqual([1, 2, 3]);
    // The view keeps its own bytes.
    expect([...req.data]).toEqual([1, 2, 3]);
    expect(zoom).toEqual({ type: 'zoom', zoom: { mode: 'percent', percent: 150 } });
    expect([scroll1, scroll2]).toEqual([
      { type: 'scroll', ratio: 1 },
      { type: 'scroll', ratio: 0 },
    ]);
  });

  it('passes on what the frame says about the shown document, and ignores malformed events and older documents', async () => {
    const slot = host().acquire(slotParent(), 'k1');
    const v = viewer(frames()[0]!);
    v.load();
    v.send({ type: 'ready', version: '1' });
    // Asked before `ready` arrived: the frame is starting; it gets the request once ready.
    const h = handlers();
    slot.show(doc('k1'), h);
    await until(() => expect(v.requests).toHaveLength(1));
    const id = (v.requests[0] as { id: number }).id;
    const old = handlers();
    // Malformed or unknown: dropped without a word.
    for (const bad of [
      null,
      'shown',
      { type: 'shown', id, key: 'k1', pages: -1, kept: [] },
      { type: 'link', url: 7 },
      { type: 'evil', id },
      { type: 'scrolled', ratio: 2 },
    ])
      v.send(bad);
    // An older document's events (another id) do not reach this view.
    v.send({ type: 'progress', id: id + 100, stage: 'rendering', done: 1, total: 9 });
    v.send({ type: 'failed', id: id + 100, message: 'old' });
    v.send({ type: 'progress', id, stage: 'rendering', done: 2, total: 5 });
    v.send({ type: 'link', url: 'https://example.com/' });
    v.send({ type: 'scrolled', ratio: 0.5 });
    v.send({ type: 'shown', id, key: 'k1', pages: 5, kept: ['k1'] });
    await until(() => expect(h.onShown).toHaveBeenCalledOnce());
    expect(h.onShown).toHaveBeenCalledWith({ pages: 5 });
    expect(h.onProgress.mock.calls.map((c) => c[0])).toEqual([
      { stage: 'starting', done: null, total: null },
      { stage: 'rendering', done: 2, total: 5 },
    ]);
    expect(h.onLink).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    expect(h.onScrolled).toHaveBeenCalledExactlyOnceWith(0.5);
    expect(h.onFailed).not.toHaveBeenCalled();
    expect(old.onShown).not.toHaveBeenCalled();
    v.send({ type: 'failed', id, message: 'The file is damaged.' });
    await until(() => expect(h.onFailed).toHaveBeenCalledExactlyOnceWith('The file is damaged.'));
  });

  it('sends a kept document without its bytes, and the bytes when the frame let it go', async () => {
    const h0 = host();
    const parent = slotParent();
    const first = h0.acquire(parent, 'k1');
    const v = viewer(frames()[0]!);
    v.load();
    v.send({ type: 'ready', version: '1' });
    first.show(doc('k1'), handlers());
    await until(() => expect(v.requests).toHaveLength(1));
    v.send({ type: 'shown', id: (v.requests[0] as { id: number }).id, key: 'k1', pages: 1, kept: ['k1'] });
    await new Promise((r) => setImmediate(r));
    first.release();
    // Without `moveBefore` (this DOM) a moved frame reloads and has kept nothing: the app reconnects on its load.
    v.load();
    v.send({ type: 'ready', version: '1' });
    v.send({ type: 'shown', id: 1, key: 'k1', pages: 1, kept: ['k1'] });
    await until(() => expect(v.connects).toHaveLength(2));
    await new Promise((r) => setImmediate(r));

    const again = h0.acquire(parent, 'k1');
    expect(frames()).toHaveLength(1);
    v.load();
    v.send({ type: 'ready', version: '1' });
    const h = handlers();
    again.show(doc('k1'), h);
    await until(() => expect(v.requests.filter((r) => r.type === 'show')).toHaveLength(2));
    const show = v.requests.findLast((r) => r.type === 'show') as Extract<ViewerRequest, { type: 'show' }>;
    // The reload forgot what it kept, so the bytes go along.
    expect(show.data).not.toBeNull();
    v.send({ type: 'missing', id: show.id, key: 'k1' });
    await until(() => expect(v.requests.filter((r) => r.type === 'show')).toHaveLength(3));
    expect((v.requests.at(-1) as { data: ArrayBuffer | null }).data).toBeInstanceOf(ArrayBuffer);
  });

  it('a frame that has the document is lent again without the bytes', async () => {
    const h0 = host();
    const parent = slotParent();
    // A DOM with `moveBefore`, as Chromium has: the frame keeps its document when it moves.
    const moves: Node[] = [];
    const moveBefore = function (this: ParentNode, node: Node, child: Node | null) {
      moves.push(node);
      this.insertBefore(node, child);
    };
    Object.defineProperty(HTMLElement.prototype, 'moveBefore', { configurable: true, value: moveBefore });
    try {
      const first = h0.acquire(parent, 'k1');
      const v = viewer(frames()[0]!);
      v.load();
      v.send({ type: 'ready', version: '1' });
      first.show(doc('k1'), handlers());
      await until(() => expect(v.requests).toHaveLength(1));
      v.send({ type: 'shown', id: (v.requests[0] as { id: number }).id, key: 'k1', pages: 1, kept: ['k1'] });
      await new Promise((r) => setImmediate(r));
      first.release();
      await until(() => expect(v.requests.at(-1)).toEqual({ type: 'hide' }));
      const again = h0.acquire(parent, 'k1');
      const h = handlers();
      again.show(doc('k1'), h);
      // Connected all along: the frame reads at once.
      expect(h.onProgress).toHaveBeenCalledWith({ stage: 'reading', done: null, total: null });
      await until(() => expect(v.requests.filter((r) => r.type === 'show')).toHaveLength(2));
      expect(v.requests.at(-1)).toMatchObject({ type: 'show', key: 'k1', data: null });
      expect(moves.length).toBeGreaterThanOrEqual(2);
      expect(v.connects).toHaveLength(1);
    } finally {
      delete (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore;
    }
  });

  it('says so when the frame does not start in time, but not when it did', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h0 = host();
    const stuck = h0.acquire(slotParent(), 'k1');
    const late = handlers();
    stuck.show(doc('k1'), late);
    const started = h0.acquire(slotParent(), 'k2');
    const fine = handlers();
    started.show(doc('k2'), fine);
    const v = viewer(frames()[1]!);
    v.load();
    v.send({ type: 'ready', version: '1' });
    await until(() => expect(v.requests).toHaveLength(1));
    vi.advanceTimersByTime(19_999);
    expect(late.onFailed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(late.onFailed).toHaveBeenCalledExactlyOnceWith('The document viewer did not start.');
    expect(fine.onFailed).not.toHaveBeenCalled();
  });

  it('a frame that reloads after a move and never says ready ends in "did not start", one that does is fine (#188)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h0 = host();
    // Without `moveBefore` (Firefox, Safari: the web app) every move reloads the frame.
    const first = h0.acquire(slotParent(), 'k1');
    const v = viewer(frames()[0]!);
    v.load();
    v.send({ type: 'ready', version: '1' });
    first.show(doc('k1'), handlers());
    await until(() => expect(v.requests).toHaveLength(1));
    first.release();
    vi.advanceTimersByTime(30_000);

    // Lent again: the frame reloads, and this time its page never says ready.
    const again = h0.acquire(slotParent(), 'k1');
    const stuck = handlers();
    again.show(doc('k1'), stuck);
    expect(stuck.onProgress).toHaveBeenCalledWith({ stage: 'starting', done: null, total: null });
    vi.advanceTimersByTime(19_999);
    expect(stuck.onFailed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stuck.onFailed).toHaveBeenCalledExactlyOnceWith('The document viewer did not start.');

    // Lent once more: the reload says ready, so no failure comes.
    again.release();
    const third = h0.acquire(slotParent(), 'k1');
    const fine = handlers();
    third.show(doc('k1'), fine);
    v.load();
    v.send({ type: 'ready', version: '1' });
    // What waited for the connection goes out once it is ready: the stuck view's show, then this one's.
    await until(() => expect(v.requests.filter((r) => r.type === 'show')).toHaveLength(3));
    vi.advanceTimersByTime(30_000);
    expect(fine.onFailed).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(1);
  });

  it('after release a view reaches the frame no more, and the frame’s events reach the view no more', async () => {
    const slot = host().acquire(slotParent(), 'k1');
    const v = viewer(frames()[0]!);
    v.load();
    v.send({ type: 'ready', version: '1' });
    const h = handlers();
    slot.show(doc('k1'), h);
    await until(() => expect(v.requests).toHaveLength(1));
    const id = (v.requests[0] as { id: number }).id;
    slot.release();
    slot.release();
    slot.show(doc('k2'), h);
    slot.zoom({ mode: 'fit' });
    slot.scroll(0.5);
    v.send({ type: 'shown', id, key: 'k1', pages: 1, kept: ['k1'] });
    v.send({ type: 'link', url: 'https://example.com/' });
    await until(() => expect(v.requests).toEqual([expect.objectContaining({ type: 'show' }), { type: 'hide' }]));
    await new Promise((r) => setImmediate(r));
    expect(h.onShown).not.toHaveBeenCalled();
    expect(h.onLink).not.toHaveBeenCalled();
  });

  it(`keeps at most ${MAX_IDLE_FRAMES} idle frames, dropping the least recently used`, () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h0 = host();
    const slots = ['a', 'b', 'c', 'd', 'e'].map((k) => h0.acquire(slotParent(), k));
    const els = frames();
    expect(els).toHaveLength(5);
    for (const s of slots) {
      vi.advanceTimersByTime(10);
      s.release();
    }
    // `a` and `b` were given back first.
    expect(frames()).toEqual(els.slice(2));
    expect(document.querySelector('.ge-office-parking')?.children).toHaveLength(MAX_IDLE_FRAMES);
    // A new view takes an idle frame (the least recently used) instead of making one.
    h0.acquire(slotParent(), 'z');
    expect(frames()).toHaveLength(MAX_IDLE_FRAMES);
  });

  it('dispose removes every frame and the parking spot, and a frame loading late does not connect', () => {
    const h0 = host();
    h0.acquire(slotParent(), 'a');
    h0.acquire(slotParent(), 'b').release();
    const els = frames();
    const v = viewer(els[0]!);
    h0.dispose();
    expect(frames()).toEqual([]);
    expect(document.querySelector('.ge-office-parking')).toBeNull();
    v.load();
    expect(v.connects).toEqual([]);
  });

  it('is one pool per viewer URL for the window', () => {
    const a = officeViewerHost('https://one.example/office/index.html');
    expect(officeViewerHost('https://one.example/office/index.html')).toBe(a);
    expect(officeViewerHost('https://two.example/office/index.html')).not.toBe(a);
  });
});
