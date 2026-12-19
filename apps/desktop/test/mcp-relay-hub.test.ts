import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpHub } from '../src/host/mcp-hub';
import { endpointFile, lineReader, MCP_WIRE_VERSION, proofOf, type McpCatalog } from '../src/host/mcp-protocol';
import { Hub, SETTLE_MS } from '../src/mcp/hub';
import { tempDir } from './helpers';

/**
 * The relay's wait for the app before it answers `initialize` (FR-AI-35): it ends with the first connection attempt,
 * not after a fixed time. Beta PR 172: on a busy macOS runner the handshake took longer than the 1.5 s the relay used
 * to wait, so its instructions said GitEdit.md was not running although it was.
 */
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

const CATALOG: McpCatalog = {
  appVersion: '1.2.3',
  repositories: [{ name: 'acme/platform', absPath: 'C:/repos/platform', docsRoots: ['docs'], access: 'read', wholeRepository: false }],
};

async function userData(): Promise<string> {
  const t = await tempDir('grh-');
  cleanups.push(t.cleanup);
  return t.dir;
}

function pipeIn(dir: string): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\gitedit-mcp-test-${randomBytes(8).toString('hex')}` : join(dir, 'h.sock');
}

async function writeEndpoint(dir: string, pipe: string, token: string): Promise<void> {
  await mkdir(dirname(endpointFile(dir)), { recursive: true });
  await writeFile(endpointFile(dir), JSON.stringify({ v: 1, pipe, token, pid: process.pid, appVersion: '1.2.3' }));
}

/** A host that says hello only after `delayMs`, as a busy machine would, then completes the handshake. */
async function slowHost(dir: string, delayMs: number): Promise<void> {
  const token = randomBytes(32).toString('hex');
  const pipe = pipeIn(dir);
  const server: Server = createServer((socket) => {
    const nonce = randomBytes(16).toString('hex');
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on(
      'data',
      lineReader(
        (value) => {
          const m = value as { t: string; nonce?: string };
          if (m.t === 'auth' && typeof m.nonce === 'string')
            socket.write(`${JSON.stringify({ t: 'ready', proof: proofOf(token, 'host', nonce, m.nonce), catalog: CATALOG })}\n`);
        },
        () => socket.destroy(),
      ),
    );
    const timer = setTimeout(() => socket.write(`${JSON.stringify({ t: 'hello', v: MCP_WIRE_VERSION, nonce })}\n`), delayMs);
    socket.on('close', () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(pipe, resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await writeEndpoint(dir, pipe, token);
}

function relayHub(dir: string): Hub {
  const hub = new Hub(dir);
  cleanups.push(() => hub.stop());
  hub.start();
  return hub;
}

describe('the relay waiting for the app', () => {
  it('waits for a handshake that takes longer than a second', { timeout: 20_000 }, async () => {
    const dir = await userData();
    await slowHost(dir, 2000);
    const hub = relayHub(dir);
    await hub.settle(SETTLE_MS);
    expect(hub.catalog.repositories.map((r) => r.name)).toEqual(['acme/platform']);
  });

  it('connects to the app’s own hub', { timeout: 20_000 }, async () => {
    const dir = await userData();
    const host = createMcpHub({ userDataDir: dir, appVersion: '1.2.3', toWindow: { event: () => {}, request: () => {}, cancel: () => {} } });
    await host.start();
    cleanups.push(() => host.dispose());
    host.publish(1, {
      repository: { name: 'acme/platform', absPath: 'C:/repos/platform', docsRoots: ['docs'] },
      access: 'read',
      wholeRepository: false,
      approvals: [],
    });
    const hub = relayHub(dir);
    await hub.settle(SETTLE_MS);
    expect(hub.catalog.repositories.map((r) => r.name)).toEqual(['acme/platform']);
  });

  it('stops waiting at once when no app runs', { timeout: 20_000 }, async () => {
    const dir = await userData();
    const hub = relayHub(dir);
    const started = Date.now();
    await hub.settle(SETTLE_MS);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(hub.catalog.repositories).toEqual([]);
  });

  it('stops waiting at once when the app that wrote the endpoint is gone', { timeout: 20_000 }, async () => {
    const dir = await userData();
    await writeEndpoint(dir, pipeIn(dir), randomBytes(32).toString('hex'));
    const hub = relayHub(dir);
    const started = Date.now();
    await hub.settle(SETTLE_MS);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(hub.catalog.repositories).toEqual([]);
  });
});
