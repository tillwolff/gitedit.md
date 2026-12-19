// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel as NodeMessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import { startMermaidSandbox, type MermaidApi } from '../src/sandbox/index';
import { MERMAID_VERSION } from '../src/index';

/** Simulates the host page posting the connect message with a transferred port. */
function connect(origin: string, port: NodeMessagePort, source: unknown = window.parent): void {
  const ev = new Event('message');
  Object.defineProperties(ev, {
    origin: { value: origin },
    source: { value: source },
    data: { value: { type: 'gitedit:mermaid-connect' } },
    ports: { value: [port] },
  });
  window.dispatchEvent(ev);
}

function collect(port: NodeMessagePort): unknown[] {
  const out: unknown[] = [];
  port.on('message', (data) => out.push(data));
  return out;
}

function fakeMermaid(): MermaidApi & { initialize: ReturnType<typeof vi.fn<(config: Record<string, unknown>) => void>> } {
  return {
    initialize: vi.fn<(config: Record<string, unknown>) => void>(),
    async render(_id, text) {
      if (text.includes('remote'))
        return {
          svg: '<svg viewBox="0 0 10 10"><style>.n{fill:#fff} g{mask-image:url(https://tracker.example/p.png)}</style><image href="https://tracker.example/i.png"/><rect class="n" style="fill:url(https://tracker.example/q.svg#a)" width="1" height="1"/></svg>',
        };
      if (text.includes('bad'))
        throw Object.assign(new Error("Parse error on line 2:\n...\nExpecting 'SEMI', got 'EOF'"), {
          hash: { text: '', token: 'EOF', line: 1, loc: { first_line: 2, first_column: 0 }, expected: ["'SEMI'"] },
        });
      return {
        svg: '<svg viewBox="0 0 120.5 48" onload="alert(1)"><style>.n{fill:#fff}</style><script>alert(1)</script><rect class="n" width="10" height="10"/></svg>',
      };
    },
    async parse(text) {
      if (text.includes('bad')) throw new Error('Parsing failed:  Parse error on line 1, column 5: bad token.');
      return { diagramType: 'flowchart' };
    },
  };
}

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
});

describe('Mermaid sandbox page (NFR-07, D-16)', () => {
  it('accepts a port only from an allowed parent origin, then renders, sanitizes and reports errors', async () => {
    const mermaid = fakeMermaid();
    stop = startMermaidSandbox({ allowedOrigins: ['app://gitedit'], loadMermaid: async () => mermaid }).stop;

    const evil = new NodeMessageChannel();
    const evilReplies = collect(evil.port1);
    connect('https://evil.example', evil.port2 as never);
    connect('app://gitedit', evil.port2 as never, {});
    await new Promise((r) => setTimeout(r, 50));
    expect(evilReplies).toEqual([]);

    const ch = new NodeMessageChannel();
    const replies = collect(ch.port1);
    connect('app://gitedit', ch.port2 as never);
    await vi.waitFor(() => expect(replies[0]).toEqual({ type: 'ready', version: MERMAID_VERSION }));

    ch.port1.postMessage({ id: 1, type: 'render', source: 'flowchart LR\n  a --> b', theme: 'dark' });
    ch.port1.postMessage({ id: 2, type: 'render', source: 'flowchart LR\n  bad', theme: 'dark' });
    ch.port1.postMessage({ id: 3, type: 'eval', source: 'x' });
    ch.port1.postMessage({ id: 4, type: 'parse', source: 'pie bad' });
    await vi.waitFor(() => expect(replies).toHaveLength(4));
    const [, ok, err, parsed] = replies as Record<string, unknown>[];
    expect(ok).toMatchObject({ id: 1, ok: true, width: 121, height: 48, ariaLabel: 'Flowchart: a, then b.' });
    expect(String(ok!['svg'])).not.toMatch(/<script|onload/);
    expect(String(ok!['svg'])).toContain('<style>');
    expect(err).toEqual({ id: 2, ok: false, error: { line: 2, column: 1, message: 'Unexpected end of diagram; expected SEMI.' } });
    expect(parsed).toEqual({ id: 4, ok: false, error: { line: 1, column: 5, message: 'bad token.' } });
    // initialize runs with the strict config for the requested theme, once per theme.
    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
    expect(mermaid.initialize.mock.calls[0]![0]).toMatchObject({ securityLevel: 'strict', darkMode: true });
    ch.port1.close();
    evil.port1.close();
  });

  it('answers with an error when Mermaid fails to load, leaves no rejection unhandled and loads it again next time', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let attempts = 0;
      const load = async () => {
        // WebKit, when the frame goes away while Mermaid's modules load: "Importing a module script failed."
        if (++attempts === 1) throw new TypeError('Importing a module script failed.');
        return fakeMermaid();
      };
      stop = startMermaidSandbox({ allowedOrigins: ['app://gitedit'], loadMermaid: load }).stop;
      const ch = new NodeMessageChannel();
      const replies = collect(ch.port1);
      connect('app://gitedit', ch.port2 as never);
      await vi.waitFor(() => expect(replies[0]).toEqual({ type: 'ready', version: MERMAID_VERSION }));
      ch.port1.postMessage({ id: 1, type: 'render', source: 'flowchart LR\n  a --> b', theme: 'light' });
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      // The warm-up on connect failed; the request after it loads Mermaid again and renders.
      expect(attempts).toBe(2);
      expect(replies[1]).toMatchObject({ id: 1, ok: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      ch.port1.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('takes remote URLs out of the SVG and its CSS (NFR-08)', async () => {
    stop = startMermaidSandbox({ allowedOrigins: ['app://gitedit'], loadMermaid: async () => fakeMermaid() }).stop;
    const ch = new NodeMessageChannel();
    const replies = collect(ch.port1);
    connect('app://gitedit', ch.port2 as never);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    ch.port1.postMessage({ id: 1, type: 'render', source: 'flowchart LR\n  remote --> b', theme: 'light' });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    const svg = String((replies[1] as Record<string, unknown>)['svg']);
    expect(svg).not.toContain('tracker.example');
    expect(svg).toContain('.n{fill:#fff}');
    ch.port1.close();
  });
});
