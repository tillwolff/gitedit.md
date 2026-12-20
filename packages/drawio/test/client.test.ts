// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrawioClient, DrawioRenderer, type DrawioClientEvent } from '../src/dom/index';
import { MAX_MESSAGE_LENGTH } from '../src/protocol';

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

/** A client with a stand-in frame window that records every message with its target origin (#188). */
function setupWire(o: { readonly bootTimeoutMs?: number; readonly requestTimeoutMs?: number } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const client = new DrawioClient({ url: `${ORIGIN}/app/gitedit.html`, container, ...o });
  const events: DrawioClientEvent[] = [];
  client.events.subscribe((e) => void events.push(e));
  const wire: { data: unknown; origin: string }[] = [];
  const frame = { postMessage: (data: unknown, origin: string) => void wire.push({ data, origin }), focus: vi.fn() };
  Object.defineProperty(client.iframe, 'contentWindow', { value: frame });
  const raw = (data: unknown, from: { origin?: string; source?: unknown } = {}) =>
    window.dispatchEvent(
      new MessageEvent('message', { data, origin: from.origin ?? ORIGIN, source: (from.source === undefined ? frame : from.source) as Window | null }),
    );
  const send = (data: Record<string, unknown>) => raw(JSON.stringify(data));
  /** The embed-protocol messages the client sent (JSON strings), parsed. */
  const actions = () => wire.filter((w) => typeof w.data === 'string').map((w) => JSON.parse(w.data as string) as Record<string, unknown>);
  /** The AI shim's requests (plain objects). */
  const ai = () => wire.filter((w) => typeof w.data === 'object').map((w) => w.data as Record<string, unknown>);
  return { client, events, wire, frame, raw, send, actions, ai };
}

describe('DrawioClient message boundary and request matching (D-16, D-17, #188)', () => {
  it('accepts messages only from its own frame at the draw.io origin, and only well-formed ones', async () => {
    const { client, events, raw, send } = setupWire();
    const init = JSON.stringify({ event: 'init' });
    raw(init, { origin: 'https://evil.example' });
    raw(init, { source: { postMessage() {} } });
    raw(init, { source: null });
    raw('{not json');
    raw(JSON.stringify({ event: 'unknown' }));
    raw({ event: 'init' });
    raw(JSON.stringify({ event: 'autosave', xml: 1 }));
    raw(JSON.stringify({ event: 'openLink' }));
    // Over the size limit: not even parsed.
    raw(`{"event":"autosave","xml":"${'x'.repeat(MAX_MESSAGE_LENGTH)}"}`);
    // An AI shim message from elsewhere is dropped too.
    raw({ gitedit: 1, event: 'view', view: { pageId: 'p', pageName: 'P', selected: 1 } }, { origin: 'https://evil.example' });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.state).toBe('booting');
    expect(events).toEqual([]);
    send({ event: 'init' });
    await expect(client.ready()).resolves.toBeUndefined();
    expect(client.state).toBe('idle');
    client.dispose();
  });

  it('a frame that never starts crashes the client after the boot timeout, and its requests fail', async () => {
    const { client, events } = setupWire({ bootTimeoutMs: 5000 });
    const loading = client.load('<mxfile/>').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4999);
    expect(client.state).toBe('booting');
    await vi.advanceTimersByTimeAsync(1);
    expect(client.state).toBe('crashed');
    expect(events).toEqual([{ type: 'state', state: 'crashed' }]);
    await expect(client.ready()).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(await loading).toMatchObject({ code: 'TIMEOUT' });
    client.dispose();
  });

  it('stays crashed when draw.io says init after the boot timeout; a new client boots as usual (#188)', async () => {
    const { client, events, send } = setupWire({ bootTimeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.state).toBe('crashed');
    send({ event: 'init' });
    expect(client.state).toBe('crashed');
    expect(events).toEqual([{ type: 'state', state: 'crashed' }]);
    await expect(client.ready()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(client.load('<mxfile/>')).rejects.toMatchObject({ code: 'TIMEOUT' });
    client.dispose();
    // Recovering from a crash means a new client (editors.ts, renderer.ts never reuse a crashed one).
    const fresh = setupWire({ bootTimeoutMs: 5000 });
    fresh.send({ event: 'init' });
    await expect(fresh.client.ready()).resolves.toBeUndefined();
    expect(fresh.client.state).toBe('idle');
    fresh.client.dispose();
  });

  it('loads a diagram, refitting a view that loaded into no height, and returns the XML draw.io loaded', async () => {
    const { client, send, actions, events } = setupWire();
    send({ event: 'init' });
    const loaded = client.load('<mxfile a="1"/>');
    await vi.advanceTimersByTimeAsync(0);
    expect(actions().at(-1)).toEqual({ action: 'load', xml: '<mxfile a="1"/>', autosave: 1 });
    send({ event: 'load', xml: '<mxfile a="1" normalised="1"/>', containerSize: { height: 0 } });
    await vi.advanceTimersByTimeAsync(100);
    expect(actions().at(-1)).toEqual({ action: 'fit', maxScale: 1 });
    send({ event: 'fit' });
    await expect(loaded).resolves.toBe('<mxfile a="1" normalised="1"/>');
    expect(events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state)).toEqual(['idle', 'loading', 'ready']);
    // Without XML in the answer, the loaded diagram is the one sent.
    const again = client.load('<mxfile a="2"/>');
    await vi.advanceTimersByTimeAsync(0);
    send({ event: 'load', containerSize: { height: 600 } });
    await expect(again).resolves.toBe('<mxfile a="2"/>');
    client.dispose();
  });

  it('merges a new version, and says CONFLICT when draw.io cannot', async () => {
    const { client, send, actions } = setupWire();
    send({ event: 'init' });
    const ok = client.merge('<mxfile v="2"/>');
    await vi.advanceTimersByTimeAsync(0);
    expect(actions().at(-1)).toEqual({ action: 'merge', xml: '<mxfile v="2"/>' });
    send({ event: 'merge' });
    await expect(ok).resolves.toBeUndefined();
    const conflict = client.merge('<mxfile v="3"/>');
    await vi.advanceTimersByTimeAsync(0);
    send({ event: 'merge', error: 'different pages' });
    await expect(conflict).rejects.toMatchObject({ code: 'CONFLICT' });
    const layout = client.layout('verticalFlow');
    await vi.advanceTimersByTimeAsync(0);
    expect(actions().at(-1)).toEqual({ action: 'layout', layouts: 'verticalFlow' });
    send({ event: 'layout' });
    await expect(layout).resolves.toBeUndefined();
    client.dispose();
  });

  it('matches an export by its own id: a late answer to an earlier export never answers the next one', async () => {
    const { client, send, actions } = setupWire({ requestTimeoutMs: 1000 });
    send({ event: 'init' });
    const lost = client.getXml().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const firstId = actions().at(-1)!['gitEditId'];
    await vi.advanceTimersByTimeAsync(1000);
    expect(await lost).toMatchObject({ code: 'TIMEOUT' });
    const next = client.exportSvg({ page: 'first' });
    await vi.advanceTimersByTimeAsync(0);
    const nextId = actions().at(-1)!['gitEditId'];
    expect(nextId).not.toBe(firstId);
    send({ event: 'export', format: 'xml', xml: '<mxfile stale="1"/>', message: { gitEditId: firstId } });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    send({
      event: 'export',
      format: 'xmlsvg',
      data: `data:image/svg+xml;base64,${btoa(svg)}`,
      xml: '<mxfile/>',
      currentPage: 2,
      message: { gitEditId: nextId },
    });
    await expect(next).resolves.toEqual({ svg, xml: '<mxfile/>', currentPage: 2 });
    client.dispose();
  });

  it('exports a PNG with the scale draw.io drew it at, and fails INTERNAL for an answer without image or diagram', async () => {
    const { client, send, actions } = setupWire();
    send({ event: 'init' });
    const answer = async <T>(p: Promise<T>, reply: Record<string, unknown>) => {
      await vi.advanceTimersByTimeAsync(0);
      send({ event: 'export', ...reply, message: { gitEditId: actions().at(-1)!['gitEditId'], ...(reply['message'] as object) } });
      return p;
    };
    const png = await answer(client.exportPng(), {
      format: 'xmlpng',
      data: `data:image/png;base64,${btoa('\x89PNG')}`,
      xml: '<mxfile/>',
      message: { scale: 1.5 },
    });
    expect(png).toEqual({ png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), xml: '<mxfile/>', scale: 1.5 });
    await expect(
      answer(
        client.exportPng().catch((e: unknown) => e),
        { format: 'xmlpng', xml: '<mxfile/>' },
      ),
    ).resolves.toMatchObject({ code: 'INTERNAL' });
    await expect(
      answer(
        client.exportSvg().catch((e: unknown) => e),
        { format: 'xmlsvg', data: 'data:image/svg+xml,%3Csvg%2F%3E' },
      ),
    ).resolves.toMatchObject({
      code: 'INTERNAL',
    });
    await expect(
      answer(
        client.getXml().catch((e: unknown) => e),
        { format: 'xml' },
      ),
    ).resolves.toMatchObject({ code: 'INTERNAL' });
    // An image that is not a PNG is refused, not passed on.
    await expect(
      answer(
        client.exportPng().catch((e: unknown) => e),
        { format: 'xmlpng', data: 'data:text/html,<script>', xml: '<mxfile/>' },
      ),
    ).resolves.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    client.dispose();
  });

  it("passes draw.io's own requests on as commands, links and changes", async () => {
    const { client, send, events } = setupWire();
    send({ event: 'init' });
    send({ event: 'save', xml: '<mxfile/>' });
    send({ event: 'exit', modified: true });
    send({ event: 'shortcut', command: 'find' });
    send({ event: 'openLink', href: 'https://example.com/', target: '_blank' });
    send({ event: 'openLink', href: 'https://example.org/' });
    send({ event: 'fit' });
    expect(events.filter((e) => e.type !== 'state')).toEqual([
      { type: 'command', command: 'save' },
      { type: 'command', command: 'close' },
      { type: 'command', command: 'find' },
      { type: 'open-link', href: 'https://example.com/', target: '_blank' },
      { type: 'open-link', href: 'https://example.org/' },
    ]);
    client.dispose();
  });

  it("talks to the AI shim by id: answers, the shim's error codes, unknown ids, view changes and timeouts", async () => {
    const { client, send, raw, ai, wire, events } = setupWire();
    send({ event: 'init' });
    const read = client.ai<{ cells: number }>('read', { page: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ai().at(-1)).toEqual({ page: 1, gitedit: 1, id: 'ai-1', type: 'read' });
    expect(wire.every((w) => w.origin === ORIGIN)).toBe(true);
    raw({ gitedit: 1, id: 'ai-99', ok: true, result: { cells: 0 } });
    raw({ gitedit: 2, id: 'ai-1', ok: true, result: { cells: 0 } });
    raw({ gitedit: 1, id: 'ai-1', ok: true, result: { cells: 3 } });
    await expect(read).resolves.toEqual({ cells: 3 });

    const errors: { code: string; retryable: boolean }[] = [];
    for (const code of ['BUSY', 'NOT_FOUND', 'PARSE_ERROR', 'UNSUPPORTED', 'INVALID_ARGUMENT', 'TIMEOUT', 'EXPLODED']) {
      const p = client.ai('patch').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      raw({ gitedit: 1, id: ai().at(-1)!['id'], ok: false, error: { code, message: `${code} happened` } });
      errors.push((await p) as { code: string; retryable: boolean });
    }
    expect(errors.map((e) => e.code)).toEqual(['CONFLICT', 'NOT_FOUND', 'PARSE_ERROR', 'UNSUPPORTED', 'INVALID_ARGUMENT', 'TIMEOUT', 'INTERNAL']);
    expect(errors.map((e) => e.retryable)).toEqual([true, false, false, false, false, false, false]);
    const shapeless = client.ai('patch').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    raw({ gitedit: 1, id: ai().at(-1)!['id'], ok: false, error: 'nope' });
    expect(await shapeless).toMatchObject({ code: 'INTERNAL', message: 'draw.io failed.' });

    raw({ gitedit: 1, event: 'view', view: { pageId: 'p2', pageName: 'Second', selected: 2 } });
    expect(events.at(-1)).toEqual({ type: 'view', pageId: 'p2', pageName: 'Second', selected: 2 });

    const slow = client.ai('convert', {}, 2000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await slow).toMatchObject({ code: 'TIMEOUT', retryable: true });
    // A late answer to it is dropped.
    raw({ gitedit: 1, id: ai().at(-1)!['id'], ok: true, result: 1 });

    const dark = client.setDark(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ai().at(-1)).toMatchObject({ dark: true, type: 'theme' });
    raw({ gitedit: 1, id: ai().at(-1)!['id'], ok: true });
    await expect(dark).resolves.toBeUndefined();
    client.dispose();
  });

  it('dispose cancels what is waiting, stops listening, removes the frame, and refuses what comes after', async () => {
    const { client, send, raw, events, frame } = setupWire();
    send({ event: 'init' });
    client.focus();
    expect(frame.focus).toHaveBeenCalledOnce();
    const exporting = client.getXml().catch((e: unknown) => e);
    const asking = client.ai('read').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    client.dispose();
    client.dispose();
    expect(await exporting).toMatchObject({ code: 'CANCELLED' });
    expect(await asking).toMatchObject({ code: 'CANCELLED' });
    expect(client.state).toBe('disposed');
    expect(client.iframe.isConnected).toBe(false);
    const before = events.length;
    send({ event: 'autosave', xml: '<mxfile/>' });
    raw({ gitedit: 1, event: 'view', view: {} });
    expect(events).toHaveLength(before);
    await expect(client.load('<mxfile/>')).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(client.ai('read')).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('a client closed while draw.io still starts rejects its ready() as cancelled', async () => {
    const { client } = setupWire();
    const ready = client.ready().catch((e: unknown) => e);
    client.dispose();
    expect(await ready).toMatchObject({ code: 'CANCELLED' });
  });
});
