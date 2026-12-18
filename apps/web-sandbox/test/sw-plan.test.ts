import { describe, expect, it } from 'vitest';
import { canonicalPath, isSandboxCache, keepable, pageCacheKey, planSandboxFetch, precacheGently, sandboxCacheName, staleSandboxCaches } from '../src/sw-plan';

const ORIGIN = 'https://sandbox.example';
const get = (path: string, method = 'GET', mode = 'cors') => ({ method, mode, url: `${ORIGIN}${path}` });
const open = (path: string) => get(path, 'GET', 'navigate');

describe("the sandbox origin's service worker (D-60, offline)", () => {
  it('answers the hashed files of Mermaid and the viewer from the cache, everything else of the pages from the network first', () => {
    expect(planSandboxFetch(get('/mermaid/assets/flowchart-abc123.js'), ORIGIN)).toBe('cache-first');
    expect(planSandboxFetch(get('/office/assets/index-def456.css'), ORIGIN)).toBe('cache-first');
    for (const path of ['/mermaid/index.html', '/office/index.html', '/drawio/', '/drawio/gitedit.html', '/drawio/js/app.min.js', '/drawio/assets/x.js'])
      expect({ path, plan: planSandboxFetch(get(path), ORIGIN) }).toEqual({ path, plan: 'network-first' });
  });

  it('leaves alone other origins, other methods, queries, the worker, the offline page and anything else', () => {
    expect(planSandboxFetch({ method: 'GET', mode: 'cors', url: 'https://web.example/mermaid/index.html' }, ORIGIN)).toBe('passthrough');
    expect(planSandboxFetch(get('/mermaid/index.html', 'POST'), ORIGIN)).toBe('passthrough');
    expect(planSandboxFetch(get('/mermaid/index.html', 'HEAD'), ORIGIN)).toBe('passthrough');
    // A document must not fill the cache with `?1`, `?2`, … (a bare `?` too: the Cache API keys it apart).
    for (const path of ['/drawio/img/x.png?1', '/mermaid/assets/a.js?', '/drawio/?v=2'])
      expect({ path, plan: planSandboxFetch(get(path), ORIGIN) }).toEqual({ path, plan: 'passthrough' });
    for (const path of ['/sw.js', '/offline/index.html', '/offline/register.js', '/healthz', '/', '/assets/x.js', '/mermaidx/index.html'])
      expect({ path, plan: planSandboxFetch(get(path), ORIGIN) }).toEqual({ path, plan: 'passthrough' });
    // Other spellings of a file the server answers the same (nginx merges slashes and decodes): one key per file, so
    // none of them is kept, and a document cannot fill the cache with them (F58 review W1).
    for (const path of [
      '/drawio/%2e%2e/sw.js',
      '/drawio/..%2fsw.js',
      '/drawio/a%5cb',
      '/drawio//js/app.min.js',
      '/drawio///img/x.png',
      '/drawio/%6As/x.js',
      '/mermaid//assets/a.js',
    ])
      expect({ path, plan: planSandboxFetch(get(path), ORIGIN) }).toEqual({ path, plan: 'passthrough' });
    expect(planSandboxFetch(get('/drawio/js/app.min.js'), ORIGIN)).toBe('network-first');
    expect([canonicalPath('/drawio/js/app.min.js'), canonicalPath('/drawio//js'), canonicalPath('/drawio/a%20b'), canonicalPath('/a\\b')]).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(planSandboxFetch({ method: 'GET', mode: 'cors', url: 'not a url' }, ORIGIN)).toBe('passthrough');
  });

  it('opens the pages in frames from the network first, kept once per page whatever the query', () => {
    const drawio = '/drawio/gitedit.html?embed=1&proto=json&ui=simple&lang=en';
    expect(planSandboxFetch(open(drawio), ORIGIN)).toBe('page');
    expect(planSandboxFetch(open('/mermaid/index.html'), ORIGIN)).toBe('page');
    expect(pageCacheKey(`${ORIGIN}${drawio}#x`)).toBe(`${ORIGIN}/drawio/gitedit.html`);
    expect(pageCacheKey(`${ORIGIN}/mermaid/index.html`)).toBe(`${ORIGIN}/mermaid/index.html`);
    for (const path of ['/offline/index.html', '/sw.js', '/', '/drawio/%2e%2e/offline/index.html', '/drawio//gitedit.html?embed=1', '/drawio/gitedit%2ehtml'])
      expect({ path, plan: planSandboxFetch(open(path), ORIGIN) }).toEqual({ path, plan: 'passthrough' });
  });

  it('keeps the version before the current one and deletes older ones, never caches of others', () => {
    const current = sandboxCacheName('c');
    expect(current).toBe('gitedit-sandbox-c');
    expect(isSandboxCache(current)).toBe(true);
    expect(isSandboxCache('gitedit-web-c')).toBe(false);
    expect(staleSandboxCaches([sandboxCacheName('a'), 'other', sandboxCacheName('b'), current], current)).toEqual([sandboxCacheName('a')]);
    expect(staleSandboxCaches([sandboxCacheName('b'), current], current)).toEqual([]);
    expect(staleSandboxCaches([current], current)).toEqual([]);
  });

  it('keeps only whole, good answers of its own origin', () => {
    expect(keepable({ status: 200, type: 'basic', redirected: false })).toBe(true);
    for (const answer of [
      { status: 206, type: 'basic', redirected: false },
      { status: 404, type: 'basic', redirected: false },
      { status: 200, type: 'opaque', redirected: false },
      { status: 0, type: 'opaqueredirect', redirected: false },
      { status: 200, type: 'cors', redirected: false },
      // A navigation that later got it from the cache would fail.
      { status: 200, type: 'basic', redirected: true },
    ])
      expect({ answer, keep: keepable(answer) }).toEqual({ answer, keep: false });
  });

  it('precaches a few files at a time, not all at once, so frames opened meanwhile get their files (Firefox, beta checks)', async () => {
    const paths = Array.from({ length: 9 }, (_, i) => `/mermaid/assets/f${i}.js`);
    let inFlight = 0;
    let most = 0;
    const kept: string[] = [];
    await precacheGently(
      paths,
      async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return { status: 200, type: 'basic', redirected: false } as Response;
      },
      async (path) => void kept.push(path),
    );
    expect(most).toBe(2);
    expect(kept.sort()).toEqual([...paths].sort());
  });

  it('fails the install like addAll when a file cannot be kept', async () => {
    const answer = (status: number) => ({ status, type: 'basic', redirected: false }) as Response;
    await expect(
      precacheGently(
        ['/a', '/b'],
        async (p) => answer(p === '/b' ? 404 : 200),
        async () => {},
      ),
    ).rejects.toThrow('/b: 404');
    await expect(
      precacheGently(
        [],
        async () => answer(200),
        async () => {},
      ),
    ).resolves.toBeUndefined();
  });
});
