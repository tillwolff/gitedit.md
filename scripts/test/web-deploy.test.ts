import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRelay, type RelayOptions } from '../../apps/relay/src/relay';
import { readFileSync } from 'node:fs';
import {
  checkRelay,
  contentTypeProblem,
  cspSources,
  DEFAULT_RELAY_URL,
  headerProblems,
  nginxSecurityHeaders,
  relayHandshake,
  SANDBOX_PAGES,
  sandboxFrameSource,
  sandboxProblems,
  WEB_SERVICES,
  webHeaderProblems,
} from '../lib/web-deploy.mjs';
import { NGINX_CONF_PATH, nginxSecurityHeaders as viteNginxSecurityHeaders, PREVIEW_DEFAULT_RELAY_URL, previewSandboxOrigin } from '../../apps/web/vite.config';

/**
 * `pnpm ship:web`'s smoke tests (D-60, F54): run here against a local relay, so a deploy cannot pass with a relay that
 * refuses the web app or accepts every origin.
 */

const { WebSocket } = createRequire(join(import.meta.dirname, '../../apps/relay/package.json'))('ws') as typeof import('ws');
const WEB_ORIGIN = 'https://web.test';

let gitHost: Server;
let gitPort: number;

beforeAll(async () => {
  // Stands in for github.com:443: the relay only has to connect.
  gitHost = createServer((socket) => socket.resume());
  await new Promise<void>((resolve) => gitHost.listen(0, '127.0.0.1', resolve));
  gitPort = (gitHost.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => gitHost.close(() => resolve()));
});

async function withRelay(overrides: Partial<RelayOptions>, run: (url: string) => Promise<void>): Promise<void> {
  const relay = createRelay({
    allowedHosts: ['git.test'],
    privateHosts: ['git.test'],
    allowedPorts: [gitPort],
    allowedOrigins: [WEB_ORIGIN],
    allowLoopback: true,
    lookup: () => Promise.resolve(['127.0.0.1']),
    ...overrides,
  });
  await new Promise<void>((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`ws://127.0.0.1:${(relay.server.address() as AddressInfo).port}`);
  } finally {
    await relay.close();
  }
}

const target = () => ({ host: 'git.test', port: gitPort, timeoutMs: 5_000 });

describe('the relay smoke test of pnpm ship:web', () => {
  it('passes for a relay that accepts the web app and refuses other origins', async () => {
    await withRelay({}, async (url) => {
      expect(await checkRelay(WebSocket, url, WEB_ORIGIN, target())).toBe('open');
    });
  });

  it('solves a proof-of-work challenge and still needs the connection to the host', async () => {
    await withRelay({ proofOfWorkBits: 8 }, async (url) => {
      expect(await checkRelay(WebSocket, url, WEB_ORIGIN, target())).toBe('open');
    });
    await withRelay({ proofOfWorkBits: 8, allowedHosts: [] }, async (url) => {
      await expect(checkRelay(WebSocket, url, WEB_ORIGIN, target())).rejects.toThrow(/host-not-allowed/);
    });
  });

  it('fails, saying what to do, when the relay refuses the web app', async () => {
    await withRelay({ allowedOrigins: ['https://'] }, async (url) => {
      await expect(checkRelay(WebSocket, url, WEB_ORIGIN, target())).rejects.toThrow(/RELAY_ALLOWED_ORIGINS/);
    });
  });

  it('fails, naming the setting, when the relay does not get the client address (round 3 review, R3-1)', async () => {
    // Deployed, the relay takes the address from the proxy's header; here no proxy sets it.
    await withRelay({ clientAddressHeader: 'x-real-ip' }, async (url) => {
      expect(await relayHandshake(WebSocket, url, WEB_ORIGIN, target())).toBe('bad-request');
      await expect(checkRelay(WebSocket, url, WEB_ORIGIN, target())).rejects.toThrow(/RELAY_CLIENT_ADDRESS_HEADER/);
    });
  });

  it('fails when the relay accepts any origin', async () => {
    await withRelay({ allowedOrigins: [WEB_ORIGIN, 'https://smoke-test.invalid'] }, async (url) => {
      await expect(checkRelay(WebSocket, url, WEB_ORIGIN, target())).rejects.toThrow(/any origin/);
    });
  });

  it('reports a host the relay does not reach', async () => {
    await withRelay({ allowedHosts: [] }, async (url) => {
      expect(await relayHandshake(WebSocket, url, WEB_ORIGIN, target())).toBe('host-not-allowed');
      await expect(checkRelay(WebSocket, url, WEB_ORIGIN, target())).rejects.toThrow(/host-not-allowed/);
    });
  });
});

describe('the web app smoke test', () => {
  it('needs the CSP with Trusted Types, frame-ancestors and HSTS', () => {
    const good = new Headers({
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'",
      'strict-transport-security': 'max-age=31536000',
    });
    expect(webHeaderProblems(good)).toEqual([]);
    expect(webHeaderProblems(new Headers())).toHaveLength(3);
  });

  it('needs the relay in connect-src, as an exact source', () => {
    const relay = 'wss://relay-beta.example.app';
    const csp = (connect: string) =>
      new Headers({
        'content-security-policy': `default-src 'self'; connect-src ${connect}; frame-ancestors 'none'; require-trusted-types-for 'script'`,
        'strict-transport-security': 'max-age=31536000',
      });
    expect(webHeaderProblems(csp(`'self' ${relay}`), relay)).toEqual([]);
    expect(webHeaderProblems(csp("'self'"), relay)).toEqual([expect.stringMatching(/connect-src does not list the relay/)]);
    expect(webHeaderProblems(csp(`'self' ${relay}.evil.example`), relay)).toHaveLength(1);
  });

  it('needs exactly the sandbox origin in frame-src', () => {
    const sandbox = 'https://web-beta-sandbox.example.app';
    const csp = (frames: string) =>
      new Headers({
        'content-security-policy': `default-src 'self'; frame-src ${frames}; frame-ancestors 'none'; require-trusted-types-for 'script'`,
        'strict-transport-security': 'max-age=31536000',
      });
    expect(webHeaderProblems(csp(sandbox), undefined, sandbox)).toEqual([]);
    expect(webHeaderProblems(csp("'none'"), undefined, sandbox)).toEqual([expect.stringMatching(/frame-src is "'none'", not the sandbox origin/)]);
    expect(webHeaderProblems(csp(`${sandbox} https:`), undefined, sandbox)).toHaveLength(1);
    expect(cspSources("script-src-elem 'none'; script-src 'self'", 'script-src')).toEqual(["'self'"]);
  });

  it('deploys each channel to its own services', () => {
    expect(WEB_SERVICES.production).toEqual({ web: 'web', relay: 'relay', sandbox: 'web-sandbox' });
    expect(WEB_SERVICES.beta).toEqual({ web: 'web-beta', relay: 'relay-beta', sandbox: 'web-beta-sandbox' });
  });
});

describe('the sandbox smoke test', () => {
  const WEB = 'https://web.example.app';
  const SANDBOX = 'https://web-sandbox.example.app';
  /** A sandbox that answers `pages` (path -> frame-ancestors) and 404 elsewhere. */
  const fakeFetch =
    (pages: Record<string, string>, o: { health?: string; root?: number } = {}) =>
    async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === '/healthz') return new Response(o.health ?? 'ok');
      if (path === '/') return new Response(null, { status: o.root ?? 404 });
      const ancestors = pages[path];
      if (ancestors === undefined) return new Response(null, { status: 404 });
      return new Response('<!doctype html>', { headers: { 'content-security-policy': `default-src 'self'; frame-ancestors ${ancestors}` } });
    };
  const all = (ancestors: string) => Object.fromEntries(SANDBOX_PAGES.map((p) => [p, ancestors]));

  it('passes when every page answers, framed exactly by the web app', async () => {
    expect(await sandboxProblems(SANDBOX, [WEB], fakeFetch(all(WEB)))).toEqual([]);
    expect(await sandboxProblems(SANDBOX, [WEB, 'https://app.example'], fakeFetch(all(`https://app.example ${WEB}`)))).toEqual([]);
  });

  it('reports a page framed by another site, by any site or by more, a missing page, and a root that answers', async () => {
    for (const ancestors of ['https://other.example', `${WEB} *`, `${WEB} https://*.example.app`, "'none'"])
      expect(await sandboxProblems(SANDBOX, [WEB], fakeFetch(all(ancestors)))).toHaveLength(SANDBOX_PAGES.length);
    const { '/drawio/gitedit.html': _drawio, ...withoutDrawio } = all(WEB);
    expect(await sandboxProblems(SANDBOX, [WEB], fakeFetch(withoutDrawio))).toEqual(['/drawio/gitedit.html answered 404']);
    expect(await sandboxProblems(SANDBOX, [WEB], fakeFetch(all(WEB), { root: 200, health: 'no' }))).toEqual([
      '/healthz answered 200 "no" instead of "ok"',
      '/ answered 200 instead of 404',
    ]);
  });
});

describe('verify:web reads the same security headers and default relay as the web app (F58)', () => {
  it('matches apps/web/vite.config.ts', () => {
    const conf = readFileSync(NGINX_CONF_PATH, 'utf8');
    const env = { RELAY_ORIGIN: 'wss://relay.example', SANDBOX_ORIGIN: 'https://web-sandbox.example' };
    expect(nginxSecurityHeaders(conf, env)).toEqual(viteNginxSecurityHeaders(conf, env));
    expect(nginxSecurityHeaders(conf, env).length).toBeGreaterThan(3);
    expect(new Map(nginxSecurityHeaders(conf, env)).get('Content-Security-Policy')).toContain('; frame-src https://web-sandbox.example;');
    expect(DEFAULT_RELAY_URL).toBe(PREVIEW_DEFAULT_RELAY_URL);
  });

  it("fills in the sandbox origin as the preview does ('none' for anything but an origin)", () => {
    for (const value of [
      undefined,
      null,
      '',
      'https://web-sandbox.example',
      'http://localhost:5321',
      'https://x.example/',
      'https://x.example; script-src *',
      'x',
    ])
      expect(sandboxFrameSource(value)).toBe(previewSandboxOrigin(value ?? undefined));
  });
});

describe('verify:web checks what every answer is served as (F58 review part 2)', () => {
  it('needs the media type of each kind of file, with or without a charset', () => {
    expect(contentTypeProblem('/index.html', 'text/html; charset=utf-8')).toBeNull();
    expect(contentTypeProblem('/assets/index-abc.js', 'application/javascript')).toBeNull();
    expect(contentTypeProblem('/assets/pdf.worker-abc.mjs', 'text/javascript; charset=utf-8')).toBeNull();
    expect(contentTypeProblem('/manifest.webmanifest', 'application/manifest+json')).toBeNull();
    expect(contentTypeProblem('/assets/tls-abc.wasm', 'application/wasm')).toBeNull();
    expect(contentTypeProblem('/assets/index-abc.js', 'text/plain')).toBe(
      '/assets/index-abc.js is served as "text/plain", not text/javascript or application/javascript',
    );
    expect(contentTypeProblem('/assets/tls-abc.wasm', null)).toBe('/assets/tls-abc.wasm is served as "", not application/wasm');
  });

  it('refuses a document type that the file name does not say', () => {
    expect(contentTypeProblem('/licenses/dictionary-en.dic', 'application/octet-stream')).toBeNull();
    expect(contentTypeProblem('/assets/font-abc.ttf', 'font/ttf')).toBeNull();
    expect(contentTypeProblem('/assets/en-abc.dic', 'text/html')).toBe('/assets/en-abc.dic is served as "text/html", a document type its name does not say');
    expect(contentTypeProblem('/assets/logo.png', 'image/svg+xml')).toBe('/assets/logo.png is served as "image/svg+xml", not image/png');
    // Any XML type is a document a browser runs scripts in.
    expect(contentTypeProblem('/assets/a.bin', 'application/rss+xml')).toBe(
      '/assets/a.bin is served as "application/rss+xml", a document type its name does not say',
    );
  });

  it('names every header that is missing or has another value', () => {
    const headers = new Headers({ 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    const expected: [string, string][] = [
      ['X-Frame-Options', 'DENY'],
      ['Referrer-Policy', 'strict-origin-when-cross-origin'],
      ['X-Content-Type-Options', 'nosniff'],
    ];
    expect(headerProblems('/assets/a.js', headers, expected, 'apps/web/nginx.conf')).toEqual([
      '/assets/a.js: the Referrer-Policy header is "no-referrer", not "strict-origin-when-cross-origin" (apps/web/nginx.conf)',
      '/assets/a.js: the X-Content-Type-Options header is null, not "nosniff" (apps/web/nginx.conf)',
    ]);
  });
});
