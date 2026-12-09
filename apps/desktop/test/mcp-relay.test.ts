import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpHub, type HubRequest } from '../src/host/mcp-hub';
import { tempDir, waitFor } from './helpers';

/**
 * The `--mcp` relay end to end (FR-AI-35, FR-AI-37, FR-AI-38): Electron with the built `dist/mcp` bundle, an MCP client
 * on its stdio, and the host's hub in this process. Runs once the desktop app is built (`pnpm e2e` builds it first).
 *
 * `GITEDIT_PACKAGED_APP`: the executable of a packaged or installed app to run as the relay instead (T15, T16: the
 * installer's per-user and all-users installs on Windows x64 and arm64, the packaged macOS and Linux builds; the live
 * AI checks workflow). Its fuses and app.asar are the shipped ones, so this checks what AI tools really start.
 */
const appDir = resolve(import.meta.dirname, '..');
const packaged = process.env['GITEDIT_PACKAGED_APP']?.trim() || null;
const built = packaged !== null || (existsSync(join(appDir, 'dist/mcp/index.mjs')) && existsSync(join(appDir, 'dist/main/index.mjs')));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

function mcpClient(child: ChildProcessWithoutNullStreams) {
  let buf = '';
  let next = 1;
  const pending = new Map<number, (m: { result?: unknown; error?: unknown }) => void>();
  const notifications: { method: string }[] = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      const m = JSON.parse(line) as { id?: number; method?: string; result?: unknown; error?: unknown };
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)!(m);
        pending.delete(m.id);
      } else if (m.method) notifications.push({ method: m.method });
    }
  });
  const request = <T>(method: string, params: object = {}) =>
    new Promise<T>((res, rej) => {
      const id = next++;
      pending.set(id, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result as T)));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const notify = (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  return { request, notify, notifications };
}

describe.skipIf(!built)('MCP relay (built app)', () => {
  it('offers the open repository’s tools and answers a tool call through the window', { timeout: 60_000 }, async () => {
    const t = await tempDir('grel-');
    cleanups.push(t.cleanup);
    const requests: { connId: number; requestId: string; request: HubRequest }[] = [];
    const hub = createMcpHub({
      userDataDir: t.dir,
      appVersion: '1.2.3',
      toWindow: { event: () => {}, request: (connId, requestId, request) => requests.push({ connId, requestId, request }), cancel: () => {} },
    });
    await hub.start();
    cleanups.push(() => hub.dispose());
    hub.publish(5, {
      repository: { name: 'acme/platform', absPath: 'C:/repos/platform', docsRoots: ['docs'] },
      access: 'read',
      wholeRepository: false,
      approvals: ['relay-test'],
    });

    const [command, args] = packaged
      ? [packaged, ['--mcp', `--user-data-dir=${t.dir}`]]
      : [createRequire(join(appDir, 'package.json'))('electron') as string, [appDir, '--mcp', `--user-data-dir=${t.dir}`]];
    expect(existsSync(command), `${command} exists`).toBe(true);
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    cleanups.push(() => void child.kill());
    const client = mcpClient(child);
    const init = await client.request<{ instructions: string; serverInfo: { version: string } }>('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'relay-test', version: '1' },
    });
    client.notify('notifications/initialized');
    expect(init.instructions).toContain('acme/platform at C:/repos/platform');
    expect(init.serverInfo.version).toBe('1.2.3');
    const tools = await client.request<{ tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] }>('tools/list');
    const names = tools.tools.map((x) => x.name);
    expect(names).toContain('read_page');
    expect(names).not.toContain('edit_page');
    expect(Object.keys(tools.tools.find((x) => x.name === 'read_page')!.inputSchema.properties)).toContain('repository');

    const call = client.request<{ content: { type: string; text: string }[] }>('tools/call', { name: 'read_page', arguments: { path: 'docs/a.md' } });
    const req = await waitFor(() => requests[0], 20_000);
    expect(req.request).toEqual({ kind: 'tool', client: 'relay-test', name: 'read_page', input: { path: 'docs/a.md' } });
    hub.respond(5, req.requestId, { ok: { kind: 'tool', content: [{ type: 'text', text: '# A' }], isError: false } });
    expect((await call).content).toEqual([{ type: 'text', text: '# A' }]);

    // The repository becomes editable: the tool list grows and the client hears about it once.
    const listChanged = () => client.notifications.filter((n) => n.method === 'notifications/tools/list_changed').length;
    const before = listChanged();
    hub.publish(5, {
      repository: { name: 'acme/platform', absPath: 'C:/repos/platform', docsRoots: ['docs'] },
      access: 'edit',
      wholeRepository: false,
      approvals: ['relay-test'],
    });
    await waitFor(() => listChanged() > before, 20_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(listChanged() - before).toBe(1);
    const after = await client.request<{ tools: { name: string }[] }>('tools/list');
    expect(after.tools.map((x) => x.name)).toContain('edit_page');
  });
});
