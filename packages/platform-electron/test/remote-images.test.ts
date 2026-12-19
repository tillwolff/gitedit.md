import { describe, expect, it } from 'vitest';
import { createRemoteImageBackstop, isRemoteImageRequest, REMOTE_IMAGE_WAIT_MS, remoteImageHostKey } from '../src/main/index';

/**
 * B7: the network-level backstop of "Images from other websites: Click to load" (Q-28, NFR-08). Main lets an `https:`
 * image of the app through only with the setting "Load", from a host the user loaded an image from, or as the
 * redirect of an allowed request; anything else waits for the app's word and is cancelled after a while.
 */
function harness() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const backstop = createRemoteImageBackstop({
    setTimeout: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const answers = new Map<number, boolean>();
  let next = 1;
  const ask = (url: string, id = next++, windowId?: number) => {
    backstop.decide(windowId === undefined ? { id, url } : { id, url, windowId }, (allow) => {
      expect(answers.has(id)).toBe(false);
      answers.set(id, allow);
    });
    return id;
  };
  const elapse = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  };
  return { backstop, answers, ask, elapse, timers };
}

describe('remote image backstop (B7)', () => {
  it('lets every image through with "Load"', () => {
    const h = harness();
    h.backstop.setMode(1, 'load');
    const id = h.ask('https://cdn.example/a.png');
    expect(h.answers.get(id)).toBe(true);
  });

  it('holds images until the mode is known, then follows it', () => {
    const h = harness();
    expect(h.backstop.modeOf()).toBeNull();
    const a = h.ask('https://cdn.example/a.png');
    expect(h.answers.has(a)).toBe(false);
    h.backstop.setMode(1, 'load');
    expect(h.answers.get(a)).toBe(true);
    expect(h.timers[0]?.cleared).toBe(true);
  });

  it('with "Click to load" cancels an image from a host the user never loaded from, after the wait', () => {
    const h = harness();
    h.backstop.setMode(1, 'click-to-load');
    const id = h.ask('https://tracker.example/pixel.gif');
    expect(h.answers.has(id)).toBe(false);
    expect(h.timers[0]?.ms).toBe(REMOTE_IMAGE_WAIT_MS);
    h.elapse();
    expect(h.answers.get(id)).toBe(false);
  });

  it('lets a pressed image through, also when the press reaches main after the request', () => {
    const h = harness();
    h.backstop.setMode(1, 'click-to-load');
    const id = h.ask('https://cdn.example/a.png');
    const other = h.ask('https://other.example/b.png');
    h.backstop.allow(['https://cdn.example/a.png']);
    expect(h.answers.get(id)).toBe(true);
    expect(h.answers.has(other)).toBe(false);
    // The host is allowed from now on: a srcset or <picture> source there loads with the pressed image.
    expect(h.answers.get(h.ask('https://CDN.example/a@2x.png'))).toBe(true);
    // Another port is another host.
    const port = h.ask('https://cdn.example:8443/a.png');
    h.elapse();
    expect(h.answers.get(port)).toBe(false);
    expect(h.answers.get(other)).toBe(false);
  });

  it('follows the redirects of an allowed request, and only those', () => {
    const h = harness();
    h.backstop.setMode(1, 'click-to-load');
    h.backstop.allow(['https://github.com/o/r/raw/main/a.png']);
    const id = h.ask('https://github.com/o/r/raw/main/a.png');
    expect(h.answers.get(id)).toBe(true);
    h.backstop.redirected({ id, url: 'https://github.com/o/r/raw/main/a.png', redirectUrl: 'https://raw.githubusercontent.com/o/r/main/a.png#x' });
    // The same request id after the redirect, and the exact address it moved to.
    expect(h.answers.get(h.ask('https://raw.githubusercontent.com/o/r/main/a.png', 99))).toBe(true);
    expect(h.answers.get(h.ask('https://raw.githubusercontent.com/o/r/main/a.png'))).toBe(true);
    // A redirect of a request that was not allowed allows nothing.
    h.backstop.redirected({ id: 12345, url: 'https://x.example/', redirectUrl: 'https://y.example/a.png' });
    const y = h.ask('https://y.example/a.png');
    const other = h.ask('https://raw.githubusercontent.com/o/r/main/b.png');
    h.elapse();
    expect(h.answers.get(y)).toBe(false);
    expect(h.answers.get(other)).toBe(false);
  });

  it('switching back to "Click to load" keeps what the user loaded, and holds the rest again', () => {
    const h = harness();
    h.backstop.setMode(1, 'click-to-load');
    h.backstop.allow(['https://cdn.example/a.png', 'not a url', 'ftp://cdn.example/x']);
    h.backstop.setMode(1, 'load');
    expect(h.answers.get(h.ask('https://any.example/a.png'))).toBe(true);
    h.backstop.setMode(1, 'click-to-load');
    expect(h.answers.get(h.ask('https://cdn.example/b.png'))).toBe(true);
    const any = h.ask('https://any.example/b.png');
    h.elapse();
    expect(h.answers.get(any)).toBe(false);
  });

  it('follows the mode of the window that asks; one without a window gets the strictest mode', () => {
    const h = harness();
    h.backstop.setMode(1, 'load');
    h.backstop.setMode(2, 'click-to-load');
    expect(h.answers.get(h.ask('https://any.example/a.png', undefined, 1))).toBe(true);
    const fromTwo = h.ask('https://any.example/b.png', undefined, 2);
    const noWindow = h.ask('https://any.example/c.png');
    const unknown = h.ask('https://any.example/d.png', undefined, 3);
    expect(h.backstop.modeOf()).toBe('click-to-load');
    h.backstop.setMode(3, 'load');
    expect(h.answers.get(unknown)).toBe(true);
    h.elapse();
    expect(h.answers.get(fromTwo)).toBe(false);
    expect(h.answers.get(noWindow)).toBe(false);
    h.backstop.forget(2);
    expect(h.backstop.modeOf()).toBe('load');
    expect(h.backstop.modeOf(2)).toBeNull();
  });

  it('decides only on https images of the app itself', () => {
    expect(isRemoteImageRequest({ url: 'https://cdn.example/a.png', frameOrigin: 'app://gitedit', resourceType: 'image' })).toBe(true);
    expect(isRemoteImageRequest({ url: 'gitedit-asset://r/worktree/a.png', frameOrigin: 'app://gitedit', resourceType: 'image' })).toBe(false);
    expect(isRemoteImageRequest({ url: 'https://cdn.example/a.png', frameOrigin: 'gitedit-render://mermaid', resourceType: 'image' })).toBe(false);
    expect(isRemoteImageRequest({ url: 'https://api.example/', frameOrigin: 'app://gitedit', resourceType: 'xhr' })).toBe(false);
    expect(remoteImageHostKey('https://Cdn.Example:443/a.png')).toBe('cdn.example');
    expect(remoteImageHostKey('data:image/png;base64,AA')).toBeNull();
  });
});
