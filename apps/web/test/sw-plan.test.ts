import { describe, expect, it } from 'vitest';
import { cacheName, isSkipWaiting, planFetch, staleCaches } from '../src/sw-plan';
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

  it('answers built and precached files from the cache first', () => {
    expect(planFetch(req(`${ORIGIN}/assets/index-abc.js`), ORIGIN, PRECACHE)).toBe('cache-first');
    // Not precached (a Shiki language): cached on first use.
    expect(planFetch(req(`${ORIGIN}/assets/cpp-xyz.js`), ORIGIN, PRECACHE)).toBe('cache-first');
    expect(planFetch(req(`${ORIGIN}/manifest.webmanifest`), ORIGIN, PRECACHE)).toBe('cache-first');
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
  });
});

describe('isSkipWaiting ("Reload to update")', () => {
  it('takes only the page shell’s message', () => {
    expect(isSkipWaiting(SKIP_WAITING)).toBe(true);
    expect(isSkipWaiting({ type: 'skip-waiting' })).toBe(true);
    for (const other of [null, undefined, 'skip-waiting', {}, { type: 'other' }, []]) expect(isSkipWaiting(other)).toBe(false);
  });
});
