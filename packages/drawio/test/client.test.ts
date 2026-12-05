// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrawioClient, DrawioRenderer, type DrawioClientEvent } from '../src/dom/index';

/**
 * DrawioClient against a frame that answers through test-dispatched `message` events (the JSON embed protocol is
 * tested in protocol.test.ts; the real frame in the Electron e2e).
 */
const ORIGIN = 'https://drawio.test';

function setup(o: { readonly autoFocus?: boolean } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const client = new DrawioClient({ url: `${ORIGIN}/app/gitedit.html`, container, ...o });
  const events: DrawioClientEvent[] = [];
  client.events.subscribe((e) => void events.push(e));
  return { client, events, ...attach(client.iframe) };
}

/** Stands in for the window of `iframe`: collects what is posted to it and sends draw.io's messages from it. */
function attach(iframe: HTMLIFrameElement) {
  const posted: Record<string, unknown>[] = [];
  // The frame's window (its page is not loaded here): what the client posts, and the source of draw.io's messages.
  const frame = {
    postMessage(data: unknown) {
      if (typeof data === 'string') posted.push(JSON.parse(data) as Record<string, unknown>);
    },
    focus() {},
  };
  Object.defineProperty(iframe, 'contentWindow', { value: frame });
  const send = (data: Record<string, unknown>) =>
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data), origin: ORIGIN, source: frame as unknown as Window }));
  return { posted, send };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('DrawioClient (IMPLEMENTATION 3.9, slow-disk audit D-36)', () => {
  it('a reply that never comes frees the request slot after a time that grows with the diagram, not after 30 s', async () => {
    const { client, posted, send } = setup();
    send({ event: 'init' });
    const xml = `<mxfile>${'x'.repeat(20_000 - 17)}</mxfile>`;
    expect(xml).toHaveLength(20_000);
    const loaded = client.load(xml);
    await vi.advanceTimersByTimeAsync(0);
    send({ event: 'load', xml });
    await loaded;
    // draw.io drops this export (its spinner guard, a crash): nothing answers.
    const lost = client.exportPng().catch((err: unknown) => err);
    const next = client.getXml();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(posted.map((m) => m['format'] ?? m['action'])).toEqual(['load', 'xmlpng']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await lost).toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(0);
    // The request behind it goes out now (12 s for a 20 000-character diagram, where it waited 30 s before).
    expect(posted.at(-1)).toMatchObject({ action: 'export', format: 'xml' });
    send({ event: 'export', format: 'xml', xml, message: { gitEditId: posted.at(-1)!['gitEditId'] } });
    await expect(next).resolves.toBe(xml);
    client.dispose();
  });

  it('change events carry the page that was open when draw.io changed the diagram', async () => {
    const { client, send, events } = setup();
    send({ event: 'init' });
    send({ event: 'autosave', xml: '<mxfile a="1"/>', currentPage: 1 });
    send({ event: 'autosave', xml: '<mxfile a="2"/>' });
    expect(events.filter((e) => e.type === 'change')).toEqual([
      { type: 'change', xml: '<mxfile a="1"/>', currentPage: 1 },
      { type: 'change', xml: '<mxfile a="2"/>' },
    ]);
    client.dispose();
  });

  it('the editor lets draw.io focus its frame after a load; a client asked not to configures draw.io never to', () => {
    const editor = setup();
    editor.send({ event: 'configure' });
    expect(editor.posted[0]).toMatchObject({ action: 'configure' });
    expect(editor.posted[0]!['config']).not.toHaveProperty('noAutoFocus');
    editor.client.dispose();
    const hidden = setup({ autoFocus: false });
    hidden.send({ event: 'configure' });
    expect(hidden.posted[0]!['config']).toMatchObject({ noAutoFocus: true });
    hidden.client.dispose();
  });

  it('the hidden render instance never takes focus from the open editor (draw.io focused it after every load: the label being typed and copy and paste stopped working after each write)', () => {
    const renderer = new DrawioRenderer({ base: `${ORIGIN}/render/` });
    // Started as an open diagram editor holds it (D-36).
    const release = renderer.keepAlive();
    const iframe = document.querySelector<HTMLIFrameElement>('.ge-drawio-renderer iframe');
    expect(iframe?.title).toBe('Diagram renderer');
    const { posted, send } = attach(iframe!);
    send({ event: 'configure' });
    expect(posted[0]).toMatchObject({ action: 'configure', config: { noAutoFocus: true } });
    release();
    renderer.dispose();
  });
});
