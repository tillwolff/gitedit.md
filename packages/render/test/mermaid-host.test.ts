// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMermaidHost } from '../src/dom/index';
import { isAllowedSandboxUrl } from '../src/dom/host';
import { MERMAID_CONNECT, MERMAID_VERSION, type MermaidSandboxRequest } from '../src/mermaid';

const request = { source: 'flowchart LR\nA-->B', theme: 'light', startLine: 10, cacheKey: 'diagram' } as const;

// Keep the real frame, request queue, cache and SVG sanitizer. Drive just the other side of the channel (#188).
function connect(frame: HTMLIFrameElement) {
  const postMessage = vi.fn<(request: MermaidSandboxRequest) => void>();
  const port = Object.assign(new EventTarget(), { postMessage, start: vi.fn(), close: vi.fn() });
  const peer = {};
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = port;
      port2 = peer;
    },
  );
  const handshake = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {});
  frame.dispatchEvent(new Event('load'));
  expect(handshake).toHaveBeenCalledWith({ type: MERMAID_CONNECT }, 'gitedit-render://mermaid', [peer]);
  const reply = (data: unknown) => port.dispatchEvent(new MessageEvent('message', { data }));
  reply({ type: 'ready', version: MERMAID_VERSION });
  return { reply, postMessage };
}

describe('Mermaid sandbox host (#188)', () => {
  let host: ReturnType<typeof createMermaidHost>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = createMermaidHost({ url: 'gitedit-render://mermaid/index.html', timeoutMs: 100 });
  });
  afterEach(() => {
    host.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shares in-flight diagrams but keeps themes separate and sanitizes replies before caching', async () => {
    const first = host.render(request);
    const duplicate = host.render(request);
    const dark = host.render({ ...request, theme: 'dark' });
    const { reply, postMessage } = connect(host.frame!);
    await vi.advanceTimersByTimeAsync(0);
    expect(postMessage).toHaveBeenCalledTimes(2);
    const [lightId, darkId] = postMessage.mock.calls.map(([r]) => r.id);
    reply({ id: lightId, ok: true, svg: 42 }); // Invalid reply for a real request.
    reply({ id: darkId, ok: true, svg: '<svg><text>dark</text></svg>' });
    reply({ id: lightId, ok: true, svg: '<svg><text>light</text><script>bad</script></svg>' });
    expect((await dark).svg).toContain('dark');
    const result = await first;
    expect(result.svg).toContain('light');
    expect(result.svg).not.toContain('script');
    expect(await duplicate).toEqual(result);
    expect(await host.render(request)).toEqual(result);
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it('reports the line of each fence even for shared and cached syntax errors', async () => {
    const first = host.render(request);
    const second = host.render({ ...request, startLine: 30 });
    const { reply, postMessage } = connect(host.frame!);
    await vi.advanceTimersByTimeAsync(0);
    reply({ id: postMessage.mock.calls[0]![0].id, ok: false, error: { line: 2, column: 4, message: 'Unexpected token' } });
    expect((await first).error).toEqual({ line: 11, diagramLine: 2, column: 4, message: 'Unexpected token' });
    expect((await second).error?.line).toBe(31);
    expect((await host.render({ ...request, startLine: 50 })).error?.line).toBe(51);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('ignores a late reply after cancellation, even when the same diagram is already retrying', async () => {
    const controller = new AbortController();
    const pending = host.render(request, { signal: controller.signal });
    const { reply, postMessage } = connect(host.frame!);
    await vi.advanceTimersByTimeAsync(0);
    const original = postMessage.mock.calls[0]![0];
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });

    const retry = host.render(request);
    await vi.advanceTimersByTimeAsync(0);
    const next = postMessage.mock.calls[1]![0];
    reply({ id: original.id, ok: true, svg: '<svg><text>stale</text></svg>' });
    reply({ id: next.id, ok: true, svg: '<svg><text>current</text></svg>' });
    expect((await retry).svg).toContain('current');
    expect((await host.render(request)).svg).toContain('current');
  });

  it('removes a stalled frame and retries with a fresh one, then cancels pending work on disposal', async () => {
    const pending = host.render(request);
    const stalled = host.frame!;
    await Promise.all([expect(pending).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true }), vi.advanceTimersByTimeAsync(100)]);
    expect(stalled.isConnected).toBe(false);
    const retry = host.render(request);
    const { postMessage } = connect(host.frame!);
    await vi.advanceTimersByTimeAsync(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    host.dispose();
    await expect(retry).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(host.frame).toBeNull();
    await expect(host.render(request)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('loads only sandbox URLs on another origin into the frame (CodeQL js/xss, js/client-side-unvalidated-url-redirection)', async () => {
    expect(isAllowedSandboxUrl('gitedit-render://mermaid/index.html')).toBe(true);
    expect(isAllowedSandboxUrl('https://web-sandbox.example/mermaid/index.html')).toBe(true);
    expect(isAllowedSandboxUrl('http://127.0.0.1:5332/index.html')).toBe(true);
    for (const url of [
      'javascript:alert(1)//x',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://a.example/1',
      'https://user:pw@a.example/',
      'index.html',
      '',
    ])
      expect({ url, allowed: isAllowedSandboxUrl(url) }).toEqual({ url, allowed: false });

    const hosts = ['javascript:alert(1)//mermaid', `${location.origin}/mermaid/index.html`].map((url) => createMermaidHost({ url, timeoutMs: 100 }));
    for (const bad of hosts) {
      await expect(bad.render(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(bad.frame).toBeNull();
      expect(document.querySelector('iframe[src^="javascript:"]')).toBeNull();
      bad.dispose();
    }
  });
});
