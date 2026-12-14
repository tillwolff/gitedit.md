import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRelay, type RelayOptions } from '../../apps/relay/src/relay';
import { checkRelay, cspSources, relayHandshake, sandboxProblems, WEB_SERVICES, webHeaderProblems } from '../lib/web-deploy.mjs';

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
  const PAGES = ['/mermaid/index.html', '/office/index.html', '/drawio/1.2.3/gitedit.html'];
  const all = (ancestors: string) => Object.fromEntries(PAGES.map((p) => [p, ancestors]));

  it('passes when every page answers, framed only by the web app', async () => {
    expect(await sandboxProblems(SANDBOX, WEB, '1.2.3', fakeFetch(all(WEB)))).toEqual([]);
  });

  it('reports a page framed by another site, by any site, or missing, and a root that answers', async () => {
    expect(await sandboxProblems(SANDBOX, WEB, '1.2.3', fakeFetch(all('https://other.example')))).toHaveLength(3);
    expect(await sandboxProblems(SANDBOX, WEB, '1.2.3', fakeFetch(all(`${WEB} *`)))).toEqual([
      '/mermaid/index.html may be framed by any site',
      '/office/index.html may be framed by any site',
      '/drawio/1.2.3/gitedit.html may be framed by any site',
    ]);
    expect(await sandboxProblems(SANDBOX, WEB, '9.9.9', fakeFetch(all(WEB)))).toEqual(['/drawio/9.9.9/gitedit.html answered 404']);
    expect(await sandboxProblems(SANDBOX, WEB, '1.2.3', fakeFetch(all(WEB), { root: 200, health: 'no' }))).toEqual([
      '/healthz answered 200 "no" instead of "ok"',
      '/ answered 200 instead of 404',
    ]);
  });
});
