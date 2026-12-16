import { describe, expect, it } from 'vitest';
import { cacheName, isAppCache, isSkipWaiting, planFetch, staleCaches } from '../src/sw-plan';
import { SKIP_WAITING } from '../src/web-shell';

const ORIGIN = 'https://app.gitedit.md';
const PRECACHE = new Set(['/index.html', '/manifest.webmanifest', '/assets/index-abc.js']);
const req = (url: string, o: { method?: string; mode?: string } = {}) => ({ url, method: o.method ?? 'GET', mode: o.mode ?? 'cors' });

describe('planFetch (the service worker, offline after one visit)', () => {
  it('answers navigations from the network first, with the cached shell offline', () => {
    expect(planFetch(req(`${ORIGIN}/`, { mode: 'navigate' }), ORIGIN, PRECACHE)).toBe('shell');
    expect(planFetch(req(`${ORIGIN}/demo`, { mode: 'navigate' }), ORIGIN, PRECACHE)).toBe('shell');
  });

  it('leaves the licence texts to the server, so offline they never open as the app (F58)', () => {
    expect(planFetch(req(`${ORIGIN}/licenses/THIRD-PARTY-NOTICES.txt`, { mode: 'navigate' }), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/licenses/LICENSE.txt`), ORIGIN, PRECACHE)).toBe('passthrough');
  });

  it('leaves the spelling dictionaries to the server and the repo worker: never cached, never the app (F57)', () => {
    expect(planFetch(req(`${ORIGIN}/dictionaries/dictionary-de@3.0.0/index.dic`), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/dictionaries/dictionary-de@3.0.0/license`, { mode: 'navigate' }), ORIGIN, PRECACHE)).toBe('passthrough');
  });

  it('answers built and precached files from the cache first', () => {
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js`), ORIGIN, PRECACHE)).toBe('cache-first');
    // Not precached (a Shiki language): cached on first use.
    expect(planFetch(req(`${ORIGIN}/assets/cpp-xyz.js`), ORIGIN, PRECACHE)).toBe('cache-first');
    expect(planFetch(req(`${ORIGIN}/manifest.webmanifest`), ORIGIN, PRECACHE)).toBe('cache-first');
  });

  it('never caches a URL with a query: a document could fill the storage with ?1, ?2, … (F58 review, W1)', () => {
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js?1`), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/manifest.webmanifest?x`), ORIGIN, PRECACHE)).toBe('passthrough');
    // A bare `?` is an empty query to the URL parser, but another key to the Cache API.
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js?`), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js#x`), ORIGIN, PRECACHE)).toBe('cache-first');
  });

  it('leaves other origins, other methods and unknown paths to the browser', () => {
    expect(planFetch(req('https://api.github.com/user'), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req('https://example.com/', { mode: 'navigate' }), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js`, { method: 'POST' }), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req(`${ORIGIN}/sw.js`), ORIGIN, PRECACHE)).toBe('passthrough');
    expect(planFetch(req('not a url'), ORIGIN, PRECACHE)).toBe('passthrough');
  });
});

describe('staleCaches', () => {
  it('deletes only the web app caches of other versions', () => {
    const current = cacheName('v2');
    expect(staleCaches([cacheName('v1'), current, 'other-cache', cacheName('v0')], current)).toEqual([cacheName('v1'), cacheName('v0')]);
    expect(staleCaches([cacheName('v1'), current], current, 1)).toEqual([cacheName('v1')]);
  });

  it('keeps only the newest older one while other tabs are open, which may still run it (W3)', () => {
    expect(staleCaches([cacheName('v1'), cacheName('v2')], cacheName('v2'), 2)).toEqual([]);
    expect(staleCaches([cacheName('v0'), 'other', cacheName('v1'), cacheName('v2')], cacheName('v2'), 3)).toEqual([cacheName('v0')]);
    expect(isAppCache(cacheName('v1'))).toBe(true);
    expect(isAppCache('other-cache')).toBe(false);
  });
});

describe('isSkipWaiting ("Reload to update")', () => {
  it('takes only the page shell’s message', () => {
    expect(isSkipWaiting(SKIP_WAITING)).toBe(true);
    expect(isSkipWaiting({ type: 'skip-waiting' })).toBe(true);
    for (const other of [null, undefined, 'skip-waiting', {}, { type: 'other' }, []]) expect(isSkipWaiting(other)).toBe(false);
  });
});
