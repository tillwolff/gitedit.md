import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemDir, memoryLocks } from '@gitedit/platform-web/testing';
import type { DictionaryInfo } from '@gitedit/spell/catalogue';
import { createWebDictionaries, DICTIONARIES_DIR } from '../src/repo/dictionaries';

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const AFF = enc('SET UTF-8\n');
const DIC = enc('2\nHaus\nTür\n');
const file = (name: string, bytes: Uint8Array) => ({
  url: `https://cdn.jsdelivr.net/npm/dictionary-de@3.0.0/${name}`,
  bytes: bytes.byteLength,
  sha256: sha(bytes),
});
const DE: DictionaryInfo = {
  lang: 'de-DE',
  name: 'German (Germany)',
  package: 'dictionary-de',
  version: '3.0.0',
  license: 'GPL-2.0-or-later OR GPL-3.0-or-later',
  licenseUrl: 'https://cdn.jsdelivr.net/npm/dictionary-de@3.0.0/license',
  licenseFile: file('license', enc('GPL')),
  aff: file('index.aff', AFF),
  dic: file('index.dic', DIC),
};
const EN: DictionaryInfo = { ...DE, lang: 'en-US', name: 'English (US)', bundled: true };

/** A CDN that serves the pinned files (or other bytes, or fails), counting requests. */
function cdn(o: { bytes?: (url: string) => Uint8Array; status?: number; gate?: Promise<void> } = {}) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ url, init });
    await o.gate;
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const body = o.bytes?.(url) ?? (url.endsWith('index.aff') ? AFF : DIC);
    return new Response(o.status && o.status !== 200 ? null : (body as Uint8Array<ArrayBuffer>), { status: o.status ?? 200 });
  };
  return { fetch, requests };
}

const never = () => new AbortController().signal;
/** The app's origin, which serves the dictionaries (hosted-dictionaries.ts). */
const ORIGIN = 'https://app.example';

describe('web dictionaries (F57, FR-CHECK-13)', () => {
  it('lists English (US) as built in and the rest as not installed, installs one from its pinned URL, reads and removes it', async () => {
    const root = new MemDir();
    const net = cdn();
    const d = createWebDictionaries({ origin: ORIGIN, root, fetch: net.fetch, locks: memoryLocks(), catalogue: [EN, DE] });
    expect(await d.list()).toEqual([
      { lang: 'en-US', installed: true, bundled: true, bytes: AFF.byteLength + DIC.byteLength },
      { lang: 'de-DE', installed: false, bundled: false, bytes: AFF.byteLength + DIC.byteLength },
    ]);
    await expect(d.read('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const progress: (number | undefined)[] = [];
    await d.install('de-DE', never(), (p) => progress.push(p.fraction));
    // From the app's own origin, not the CDN the catalogue names (no third party sees who adds which language).
    expect(net.requests.map((r) => r.url)).toEqual([
      `${ORIGIN}/dictionaries/dictionary-de@3.0.0/index.aff`,
      `${ORIGIN}/dictionaries/dictionary-de@3.0.0/index.dic`,
    ]);
    // No cookies or referrer.
    expect(net.requests[0]!.init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect((await d.list())[1]!.installed).toBe(true);
    const read = await d.read('de-DE');
    expect([...read.aff]).toEqual([...AFF]);
    expect([...read.dic]).toEqual([...DIC]);

    // Installing again downloads nothing.
    await d.install('de-DE', never(), () => {});
    expect(net.requests).toHaveLength(2);

    await d.remove('de-DE');
    expect((await d.list())[1]!.installed).toBe(false);
    await expect(d.read('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Removing what is not there is fine; English (US) is never removed.
    await d.remove('de-DE');
    await d.remove('en-US');
  });

  it('refuses a language outside the catalogue, so no other folder name is ever used', async () => {
    const d = createWebDictionaries({ origin: ORIGIN, root: new MemDir(), fetch: cdn().fetch, locks: memoryLocks(), catalogue: [EN, DE] });
    for (const bad of ['../repos', 'xx', '']) {
      await expect(d.install(bad, never(), () => {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(d.read(bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(d.remove(bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('installs nothing when a file does not match its pinned size or hash, or the server fails', async () => {
    const root = new MemDir();
    const tampered = createWebDictionaries({
      origin: ORIGIN,
      root,
      fetch: cdn({ bytes: (u) => (u.endsWith('.dic') ? enc('2\nHaus\nTuer\n') : AFF) }).fetch,
      locks: memoryLocks(),
      catalogue: [DE],
    });
    await expect(tampered.install('de-DE', never(), () => {})).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/checksum/) });
    expect((await tampered.list())[0]!.installed).toBe(false);
    const longer = createWebDictionaries({
      origin: ORIGIN,
      root,
      fetch: cdn({ bytes: () => enc('much longer than the pinned file') }).fetch,
      locks: memoryLocks(),
      catalogue: [DE],
    });
    await expect(longer.install('de-DE', never(), () => {})).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/size/) });
    const down = createWebDictionaries({ origin: ORIGIN, root, fetch: cdn({ status: 503 }).fetch, locks: memoryLocks(), catalogue: [DE] });
    await expect(down.install('de-DE', never(), () => {})).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    expect((await down.list())[0]!.installed).toBe(false);
  });

  it('cancels a download and keeps nothing', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const d = createWebDictionaries({ origin: ORIGIN, root: new MemDir(), fetch: cdn({ gate }).fetch, locks: memoryLocks(), catalogue: [DE] });
    const ac = new AbortController();
    const install = d.install('de-DE', ac.signal, () => {});
    ac.abort();
    open();
    await expect(install).rejects.toMatchObject({ code: 'CANCELLED' });
    expect((await d.list())[0]!.installed).toBe(false);
  });

  it('reads a damaged copy as damaged and a half-written one as not installed', async () => {
    const root = new MemDir();
    const d = createWebDictionaries({ origin: ORIGIN, root, fetch: cdn().fetch, locks: memoryLocks(), catalogue: [DE] });
    await d.install('de-DE', never(), () => {});
    const dir = await (await root.getDirectoryHandle(DICTIONARIES_DIR)).getDirectoryHandle('de-DE');
    // Same size, other bytes: only the hash finds it.
    const w = await (await dir.getFileHandle('index.dic')).createWritable();
    await w.write(enc('2\nHaus\nTuer\n'));
    await w.close();
    await expect(d.read('de-DE')).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/damaged/) });
    // Found damaged, it reads as not installed, so Settings offers the download again, which repairs it.
    expect((await d.list())[0]!.installed).toBe(false);
    await d.install('de-DE', never(), () => {});
    expect((await d.read('de-DE')).dic.byteLength).toBe(DIC.byteLength);
    await dir.removeEntry('meta.json');
    expect((await d.list())[0]!.installed).toBe(false);
  });

  it('stops waiting for another tab that installs the same language when cancelled', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const root = new MemDir();
    const locks = memoryLocks();
    const slow = cdn({ gate });
    const first = createWebDictionaries({ origin: ORIGIN, root, fetch: slow.fetch, locks, catalogue: [DE] });
    const second = createWebDictionaries({ origin: ORIGIN, root, fetch: cdn().fetch, locks, catalogue: [DE] });
    const running = first.install('de-DE', never(), () => {});
    // The first tab holds the lock and downloads.
    await vi.waitFor(() => expect(slow.requests).toHaveLength(1));
    const ac = new AbortController();
    const waiting = second.install('de-DE', ac.signal, () => {});
    // It is in the lock's queue by now (the first tab's download waits on `gate`).
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED', message: 'The download was cancelled.' });
    open();
    await running;
    expect((await second.list())[0]!.installed).toBe(true);
  });

  it('installs a language once when two tabs ask at the same time', async () => {
    const root = new MemDir();
    const locks = memoryLocks();
    const net = cdn();
    const a = createWebDictionaries({ origin: ORIGIN, root, fetch: net.fetch, locks, catalogue: [DE] });
    const b = createWebDictionaries({ origin: ORIGIN, root, fetch: net.fetch, locks, catalogue: [DE] });
    await Promise.all([a.install('de-DE', never(), () => {}), b.install('de-DE', never(), () => {})]);
    expect(net.requests).toHaveLength(2);
    expect((await b.read('de-DE')).dic.byteLength).toBe(DIC.byteLength);
  });
});
