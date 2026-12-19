import { describe, expect, it } from 'vitest';
import { browserName, checkSupport, isPhoneOrTablet, type SupportEnv } from '../src/support';

/** User agents as the browsers send them (December 2026). */
const UA = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
  safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  other: 'Mozilla/5.0 (X11; Linux x86_64) SomeBrowser/1.0',
};

const env = (userAgent: string, o: Partial<SupportEnv> = {}): SupportEnv => ({
  userAgent,
  maxTouchPoints: 0,
  trustedTypes: true,
  opfs: true,
  createWritable: true,
  ...o,
});

describe('browserName', () => {
  it('names the browser for its update help (Edge’s user agent also names Chrome and Safari)', () => {
    expect(browserName(UA.chrome)).toBe('Chrome');
    expect(browserName(UA.edge)).toBe('Edge');
    expect(browserName(UA.firefox)).toBe('Firefox');
    expect(browserName(UA.safari)).toBe('Safari');
    expect(browserName(UA.other)).toBe('browser');
  });
});

describe('isPhoneOrTablet', () => {
  it('knows phones, Android tablets, and an iPad that says it is a Mac', () => {
    expect(isPhoneOrTablet(env(UA.iphone))).toBe(true);
    expect(isPhoneOrTablet(env(UA.android))).toBe(true);
    expect(isPhoneOrTablet(env(UA.chrome, { mobile: true }))).toBe(true);
    expect(isPhoneOrTablet(env(UA.safari, { maxTouchPoints: 5 }))).toBe(true);
    expect(isPhoneOrTablet(env(UA.safari, { maxTouchPoints: 0 }))).toBe(false);
    // A Windows laptop with a touch screen is a computer.
    expect(isPhoneOrTablet(env(UA.chrome, { maxTouchPoints: 10, mobile: false }))).toBe(false);
  });
});

describe('checkSupport (WebUnsupported, WebUnsupportedBrowser)', () => {
  it('runs the app in a current browser on a computer', () => {
    for (const ua of [UA.chrome, UA.edge, UA.firefox, UA.safari]) expect(checkSupport(env(ua), { demo: false })).toEqual({ kind: 'ok' });
  });

  it('sends phones and tablets to a computer, the demo too', () => {
    expect(checkSupport(env(UA.iphone), { demo: false })).toEqual({ kind: 'phone' });
    expect(checkSupport(env(UA.android), { demo: true })).toEqual({ kind: 'phone' });
  });

  it('asks to update a browser without Trusted Types, OPFS or createWritable, naming it', () => {
    expect(checkSupport(env(UA.safari, { trustedTypes: false }), { demo: false })).toEqual({ kind: 'old-browser', browser: 'Safari' });
    expect(checkSupport(env(UA.firefox, { opfs: false }), { demo: false })).toEqual({ kind: 'old-browser', browser: 'Firefox' });
    expect(checkSupport(env(UA.other, { createWritable: false }), { demo: false })).toEqual({ kind: 'old-browser', browser: 'browser' });
  });

  it('runs the demo in an older browser: it needs no sign-in and no storage', () => {
    expect(checkSupport(env(UA.safari, { trustedTypes: false, opfs: false, createWritable: false }), { demo: true })).toEqual({ kind: 'ok' });
  });
});
