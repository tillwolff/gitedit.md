import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { DrawioRenderer, contentKey, drawioRequestTimeoutMs, svgDataUrl, type DrawioRendererClient } from '../src/dom/index';

/** A fake draw.io instance speaking the renderer's subset of the protocol (load, then export of what was loaded). */
function fakeClient(log: string[], o: { failLoad?: (xml: string) => boolean; slow?: () => Promise<void> } = {}) {
  let loaded = '';
  let disposed = false;
  const client: DrawioRendererClient & { readonly disposed: () => boolean } = {
    ready: async () => void log.push('ready'),
    load: async (xml) => {
      log.push(`load ${xml}`);
      if (o.slow) await o.slow();
      if (o.failLoad?.(xml)) throw new GitEditError('TIMEOUT', 'The diagram editor did not answer in time.');
      loaded = xml;
      return xml;
    },
    exportSvg: async (e) => {
      log.push(`svg ${e.theme ?? '-'} ${e.border ?? '-'}`);
      return { svg: `<svg data-xml="${loaded}"/>`, xml: loaded };
    },
    exportPng: async (e) => {
      log.push(`png ${e.scale ?? '-'}`);
      return { png: new Uint8Array([0x89, loaded.length]), xml: loaded };
    },
    dispose: () => {
      disposed = true;
      log.push('dispose');
    },
    disposed: () => disposed,
  };
  return client;
}

describe('DrawioRenderer: the hidden render instance (FR-DIO-06, IMPLEMENTATION 3.9)', () => {
  afterEach(() => vi.useRealTimers());

  it('boots lazily, renders the first page as SVG or PNG in the light theme, and caches by content', async () => {
    const log: string[] = [];
    let created = 0;
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => (created++, fakeClient(log)) });
    expect(created).toBe(0);
    const a = await r.renderSvg('<mxfile>a</mxfile>');
    expect(a).toEqual({ svg: '<svg data-xml="<mxfile>a</mxfile>"/>', xml: '<mxfile>a</mxfile>' });
    expect(log).toEqual(['ready', 'load <mxfile>a</mxfile>', 'svg light 0']);
    // same content: from the cache, no new load
    expect(await r.renderSvg('<mxfile>a</mxfile>')).toBe(a);
    expect(log).toHaveLength(3);
    const png = await r.renderPng('<mxfile>a</mxfile>', { scale: 2 });
    expect(png.png[0]).toBe(0x89);
    expect(log.slice(3)).toEqual(['ready', 'load <mxfile>a</mxfile>', 'png 2']);
    expect(created).toBe(1);
    r.dispose();
    expect(log.at(-1)).toBe('dispose');
  });

  it('runs one request at a time and shares identical requests in flight', async () => {
    const log: string[] = [];
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => fakeClient(log) });
    const [a, b, c] = await Promise.all([r.renderSvg('A'), r.renderSvg('B'), r.renderSvg('A')]);
    expect(a.xml).toBe('A');
    expect(b.xml).toBe('B');
    expect(c).toBe(a);
    // load/export pairs never interleave
    expect(log.filter((l) => l !== 'ready')).toEqual(['load A', 'svg light 0', 'load B', 'svg light 0']);
  });

  it('never reuses an instance that failed, and recycles after maxLoads', async () => {
    const log: string[] = [];
    const clients: ReturnType<typeof fakeClient>[] = [];
    const r = new DrawioRenderer({
      base: '/x/',
      idleMs: 0,
      maxLoads: 2,
      createClient: () => {
        const c = fakeClient(log, { failLoad: (xml) => xml === 'bad' });
        clients.push(c);
        return c;
      },
    });
    await expect(r.renderSvg('bad')).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(clients[0]!.disposed()).toBe(true);
    await r.renderSvg('one');
    await r.renderSvg('two');
    expect(clients).toHaveLength(2);
    await r.renderSvg('three');
    expect(clients).toHaveLength(3);
    expect(clients[1]!.disposed()).toBe(true);
  });

  it('disposes the instance after the idle time and starts a new one on the next request', async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let created = 0;
    const r = new DrawioRenderer({ base: '/x/', idleMs: 1000, createClient: () => (created++, fakeClient(log)) });
    await r.renderSvg('A');
    expect(r.running).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(r.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.running).toBe(false);
    expect(log.at(-1)).toBe('dispose');
    await r.renderSvg('B');
    expect(created).toBe(2);
  });

  it('rejects with CANCELLED when the caller aborts or the renderer is disposed', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => (release = res));
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => fakeClient([], { slow: () => gate }) });
    const ac = new AbortController();
    const p = r.renderSvg('A', { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    // the aborted render still finished and is cached for the next caller
    expect((await r.renderSvg('A')).xml).toBe('A');
    r.dispose();
    await expect(r.renderSvg('B')).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('draws the open page at 100 % and asks for another page by id with its own background, as the editor did (FR-DIO-07, D-36)', async () => {
    // The diagram editor's writes render their image here: the requests must give what the editor exported.
    const seen: unknown[] = [];
    const client: DrawioRendererClient = {
      ...fakeClient([]),
      exportSvg: async (o) => (seen.push(['svg', o]), { svg: '<svg/>', xml: '' }),
      exportPng: async (o) => (seen.push(['png', o]), { png: new Uint8Array([0x89]), xml: '' }),
    };
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => client });
    const xml =
      '<mxfile><diagram id="a" name="One"><mxGraphModel background="#ffffff"><root/></mxGraphModel></diagram><diagram id="b" name="Two"><mxGraphModel background="#ffeeee"><root/></mxGraphModel></diagram></mxfile>';
    await r.renderPng(xml);
    await r.renderPng(xml, { page: 1 });
    await r.renderSvg(xml, { page: 1 });
    await r.renderSvg(xml, { page: 7 });
    await r.renderSvg('not xml', { page: 1 });
    expect(seen).toEqual([
      ['png', { border: 0, scale: 1, page: 'first', background: '#ffffff', actualSize: true }],
      ['png', { border: 0, scale: 1, page: { id: 'b' }, background: '#ffeeee', actualSize: true }],
      ['svg', { theme: 'light', border: 0, page: { id: 'b' }, actualSize: true }],
      ['svg', { theme: 'light', border: 0, page: 'first', actualSize: true }],
      ['svg', { theme: 'light', border: 0, page: 'first', actualSize: true }],
    ]);
  });

  it('passes the export options of the repo config: transparent, SVG theme and border (FR-DIO-09)', async () => {
    const seen: unknown[] = [];
    const client: DrawioRendererClient = {
      ...fakeClient([]),
      exportSvg: async (o) => (seen.push(['svg', o]), { svg: '<svg/>', xml: '' }),
      exportPng: async (o) => (seen.push(['png', o]), { png: new Uint8Array([0x89]), xml: '' }),
    };
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => client });
    const xml =
      '<mxfile><diagram id="a" name="One"><mxGraphModel background="#ffffff"><root/></mxGraphModel></diagram><diagram id="b" name="Two"><mxGraphModel background="#ffeeee"><root/></mxGraphModel></diagram></mxfile>';
    await r.renderSvg(xml, { theme: 'auto', border: 8, transparent: true });
    await r.renderPng(xml, { page: 1, border: 4, transparent: true });
    // Another option is another image: not the cached one.
    await r.renderSvg(xml, { theme: 'auto', border: 8 });
    expect(seen).toEqual([
      ['svg', { theme: 'auto', border: 8, transparent: true, page: 'first', actualSize: true }],
      // A transparent image sends no background, not even the page's own.
      ['png', { border: 4, scale: 1, page: { id: 'b' }, transparent: true, actualSize: true }],
      ['svg', { theme: 'auto', border: 8, page: 'first', actualSize: true }],
    ]);
  });

  it('says when draw.io drew a PNG smaller than asked (64 megapixel canvas limit, B6)', async () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    const answers = [
      { png: png(800, 600), xml: '', scale: 1 },
      { png: png(8192, 8192), xml: '', scale: 0.7 },
      { png: png(16384, 900), xml: '' },
    ];
    const client: DrawioRendererClient = { ...fakeClient([]), exportPng: async () => answers.shift()! };
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => client });
    expect((await r.renderPng('<mxfile/>', { cache: false })).downscaled).toBeUndefined();
    expect((await r.renderPng('<mxfile/>', { cache: false })).downscaled).toBe(true);
    expect((await r.renderPng('<mxfile/>', { cache: false })).downscaled).toBe(true);
  });

  it('does not keep the image of a write in the cache (each write renders a new diagram once)', async () => {
    const log: string[] = [];
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: () => fakeClient(log) });
    await r.renderSvg('A', { cache: false });
    await r.renderSvg('A', { cache: false });
    await r.renderSvg('A');
    await r.renderSvg('A');
    expect(log.filter((l) => l.startsWith('load'))).toEqual(['load A', 'load A', 'load A']);
  });

  it('keepAlive starts the instance now and keeps it past the idle time until released (an open diagram editor, D-36)', async () => {
    vi.useFakeTimers();
    let created = 0;
    const r = new DrawioRenderer({ base: '/x/', idleMs: 1000, createClient: () => (created++, fakeClient([])) });
    const release = r.keepAlive();
    expect(created).toBe(1);
    expect(r.running).toBe(true);
    await r.renderSvg('A');
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.running).toBe(true);
    release();
    release();
    await vi.advanceTimersByTimeAsync(999);
    expect(r.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.running).toBe(false);
    expect(created).toBe(1);
    // `start: false` (dev:web, where it would share the editor's process): held, but not started before a render.
    const off = r.keepAlive({ start: false });
    expect(r.running).toBe(false);
    off();
  });

  it('gives a prepare the time a load of its XML may take and a reference 30 s; requestTimeoutMs overrides both (D-43)', async () => {
    const calls: [string, number | undefined][] = [];
    const aiClient = (): DrawioRendererClient => ({
      ...fakeClient([]),
      ai: async <T>(type: string, payload?: Readonly<Record<string, unknown>>, timeoutMs?: number) => {
        calls.push([type, timeoutMs]);
        return (type === 'prepare' ? payload?.['xml'] : '') as T;
      },
    });
    const xml = `<mxGraphModel><root>${'x'.repeat(1_000_000 - 42)}</root></mxGraphModel>`;
    expect(xml).toHaveLength(1_000_000);
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0, createClient: aiClient });
    expect(await r.aiPrepare(xml, null)).toBe(xml);
    await r.aiPrepare('<mxGraphModel/>', ['a']);
    await r.aiReference('xml');
    await r.aiConvert({ mermaid: 'flowchart TD\n  A --> B' });
    // 10 s plus 1 s per 10 000 characters, like the load and export of the same XML (drawioRequestTimeoutMs)
    expect(calls).toEqual([
      ['prepare', 110_000],
      ['prepare', drawioRequestTimeoutMs(15)],
      ['reference', 30_000],
      ['convert', 60_000],
    ]);
    calls.length = 0;
    const short = new DrawioRenderer({ base: '/x/', idleMs: 0, requestTimeoutMs: 5, createClient: aiClient });
    await short.aiPrepare(xml, null);
    await short.aiReference('style');
    expect(calls).toEqual([
      ['prepare', 5],
      ['reference', 5],
    ]);
  });

  it('recycles the instance when a prepare times out (a timed-out instance is never reused)', async () => {
    let created = 0;
    const r = new DrawioRenderer({
      base: '/x/',
      idleMs: 0,
      createClient: () => {
        created++;
        return {
          ...fakeClient([]),
          ai: async <T>(type: string, payload?: Readonly<Record<string, unknown>>): Promise<T> => {
            if (created === 1) throw new GitEditError('TIMEOUT', 'The diagram editor did not answer in time.', { retryable: true });
            return payload?.['xml'] as T;
          },
        };
      },
    });
    await expect(r.aiPrepare('<mxGraphModel/>', null)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(r.running).toBe(false);
    expect(await r.aiPrepare('<mxGraphModel/>', null)).toBe('<mxGraphModel/>');
    expect(created).toBe(2);
  });

  it('fails with UNSUPPORTED where there is no document to host the frame', async () => {
    const r = new DrawioRenderer({ base: '/x/', idleMs: 0 });
    await expect(r.renderSvg('A')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('content keys differ for different XML and svgDataUrl encodes UTF-8', () => {
    expect(contentKey('<a/>')).toBe(contentKey('<a/>'));
    expect(contentKey('<a/>')).not.toBe(contentKey('<b/>'));
    expect(contentKey('ab')).not.toBe(contentKey('ba'));
    const url = svgDataUrl('<svg>ä</svg>');
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(new TextDecoder().decode(Uint8Array.from(atob(url.split(',')[1]!), (c) => c.charCodeAt(0)))).toBe('<svg>ä</svg>');
  });
});
