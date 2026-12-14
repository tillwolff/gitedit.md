import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRelay, type RelayOptions } from '../../apps/relay/src/relay';
import { readFileSync } from 'node:fs';
import { checkRelay, DEFAULT_RELAY_URL, nginxSecurityHeaders, relayHandshake, WEB_SERVICES, webHeaderProblems } from '../lib/web-deploy.mjs';
import { NGINX_CONF_PATH, nginxSecurityHeaders as viteNginxSecurityHeaders, PREVIEW_DEFAULT_RELAY_URL } from '../../apps/web/vite.config';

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

  it('deploys each channel to its own services', () => {
    expect(WEB_SERVICES.production).toEqual({ web: 'web', relay: 'relay' });
    expect(WEB_SERVICES.beta).toEqual({ web: 'web-beta', relay: 'relay-beta' });
  });
});

describe('verify:web reads the same security headers and default relay as the web app (F58)', () => {
  it('matches apps/web/vite.config.ts', () => {
    const conf = readFileSync(NGINX_CONF_PATH, 'utf8');
    const env = { RELAY_ORIGIN: 'wss://relay.example' };
    expect(nginxSecurityHeaders(conf, env)).toEqual(viteNginxSecurityHeaders(conf, env));
    expect(nginxSecurityHeaders(conf, env).length).toBeGreaterThan(3);
    expect(DEFAULT_RELAY_URL).toBe(PREVIEW_DEFAULT_RELAY_URL);
  });
});
