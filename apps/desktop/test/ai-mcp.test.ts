import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import type { ModelStreamEvent } from '@gitedit/ai';
import { createAiProvider } from '../src/host/ai-provider';
import { createMcpHub, type HubRequest, type HubWindowEvent, type McpHub } from '../src/host/mcp-hub';
import { endpointFile, lineReader, proofOf, type HubMessage, type McpCatalog, type McpEndpointFile, type RelayMessage } from '../src/host/mcp-protocol';
import { createRelayServer, type RelayHub, type RelayRequest } from '../src/mcp/server';
import { keyHint } from '../src/shared/constants';
import { tempDir, waitFor } from './helpers';

/**
 * The desktop's AI plumbing without Electron: the MCP hub (FR-AI-35 to FR-AI-37) with a relay speaking its wire
 * protocol over a real pipe, the relay's MCP server in memory, and the provider module (FR-AI-29, FR-AI-33) against a
 * fake OpenAI-compatible server.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

interface FakeRelay {
  readonly messages: HubMessage[];
  send(m: RelayMessage): void;
  next(t: HubMessage['t'], id?: string): Promise<HubMessage>;
  readonly socket: Socket;
}

async function hubWith(o: { approvalWaitMs?: number } = {}) {
  const t = await tempDir('gmcp-');
  cleanups.push(t.cleanup);
  const events: { connId: number; event: HubWindowEvent }[] = [];
  const requests: { connId: number; requestId: string; request: HubRequest }[] = [];
  const cancels: string[] = [];
  const hub: McpHub = createMcpHub({
    userDataDir: t.dir,
    appVersion: '9.9.9',
    approvalWaitMs: o.approvalWaitMs ?? 2000,
    toWindow: {
      event: (connId, event) => events.push({ connId, event }),
      request: (connId, requestId, request) => requests.push({ connId, requestId, request }),
      cancel: (_c, requestId) => cancels.push(requestId),
    },
  });
  await hub.start();
  cleanups.push(() => hub.dispose());
  const endpoint = JSON.parse(await readFile(endpointFile(t.dir), 'utf8')) as McpEndpointFile;
  return { hub, dir: t.dir, endpoint, events, requests, cancels };
}

async function relay(endpoint: McpEndpointFile, o: { token?: string } = {}): Promise<FakeRelay> {
  const socket = createConnection(endpoint.pipe);
  cleanups.push(() => void socket.destroy());
  const messages: HubMessage[] = [];
  const nonce = randomBytes(16).toString('hex');
  socket.setEncoding('utf8');
  socket.on(
    'data',
    lineReader(
      (v) => {
        const m = v as HubMessage;
        messages.push(m);
        if (m.t === 'hello') socket.write(`${JSON.stringify({ t: 'auth', nonce, proof: proofOf(o.token ?? endpoint.token, 'relay', nonce, m.nonce) })}\n`);
      },
      () => {},
    ),
  );
  const r: FakeRelay = {
    messages,
    socket,
    send: (m) => void socket.write(`${JSON.stringify(m)}\n`),
    next: (t, id) => waitFor(() => messages.find((m) => m.t === t && (id === undefined || (m as { id?: string }).id === id))),
  };
  return r;
}

const WINDOW = (name: string, absPath: string, approvals: string[] = []) => ({
  repository: { name, absPath, docsRoots: ['docs'] },
  access: 'edit' as const,
  wholeRepository: false,
  approvals,
});

describe('MCP hub', () => {
  it('writes a private endpoint and proves the token both ways (FR-AI-35)', async () => {
    const { endpoint } = await hubWith();
    expect(endpoint.v).toBe(1);
    expect(endpoint.token).toMatch(/^[0-9a-f]{64}$/);
    expect(endpoint.appVersion).toBe('9.9.9');
    const r = await relay(endpoint);
    const ready = (await r.next('ready')) as Extract<HubMessage, { t: 'ready' }>;
    expect(ready.catalog.repositories).toEqual([]);
  });

  it('drops a relay that does not know the token', async () => {
    const { endpoint } = await hubWith();
    const r = await relay(endpoint, { token: randomBytes(32).toString('hex') });
    await waitFor(() => r.socket.destroyed || r.socket.readyState === 'closed');
    expect(r.messages.some((m) => m.t === 'ready')).toBe(false);
  });

  it('asks the window to allow a new client, then routes the call and its answer (FR-AI-36)', async () => {
    const { hub, endpoint, events, requests } = await hubWith();
    hub.publish(7, WINDOW('acme/platform', 'C:/repos/platform'));
    const r = await relay(endpoint);
    const ready = (await r.next('ready')) as Extract<HubMessage, { t: 'ready' }>;
    expect(ready.catalog.repositories.map((x) => x.name)).toEqual(['acme/platform']);
    r.send({ t: 'client', name: 'Claude Code', version: '2.1' });
    const ask = await waitFor(() => events.find((e) => e.event.type === 'approval-request'));
    expect(ask.connId).toBe(7);
    r.send({ t: 'call', id: 'c1', tool: 'read_page', args: { path: 'docs/a.md' } });
    await r.next('progress', 'c1');
    expect(requests).toHaveLength(0);
    // The user presses Allow; the window publishes the approval.
    hub.answer(7, (ask.event as { id: string }).id, true);
    hub.publish(7, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    const req = await waitFor(() => requests[0]);
    expect(req.request).toEqual({ kind: 'tool', client: 'Claude Code', name: 'read_page', input: { path: 'docs/a.md' } });
    hub.respond(7, req.requestId, { ok: { kind: 'tool', content: [{ type: 'text', text: 'hello' }], isError: false } });
    const result = (await r.next('result', 'c1')) as Extract<HubMessage, { t: 'result' }>;
    expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
    const clients = events.filter((e) => e.event.type === 'clients').at(-1)!.event as unknown as { clients: { name: string }[] };
    expect(clients.clients.map((c) => c.name)).toEqual(['Claude Code']);
  });

  it('asks the agent to name a repository when several are open, and routes by folder (FR-AI-37)', async () => {
    const { hub, endpoint, requests } = await hubWith();
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Cursor']));
    hub.publish(2, WINDOW('acme/handbook', 'C:/repos/handbook', ['Cursor']));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Cursor', version: '1' });
    r.send({ t: 'call', id: 'x', tool: 'list_pages', args: {} });
    const err = (await r.next('error', 'x')) as Extract<HubMessage, { t: 'error' }>;
    expect(err.message).toMatch(/Several repositories.*acme\/platform.*acme\/handbook/);
    // A folder as the agent's shell writes it (backslashes, a trailing separator).
    r.send({ t: 'call', id: 'y', tool: 'list_pages', args: { repository: 'C:\\repos\\handbook\\' } });
    const req = await waitFor(() => requests[0]);
    expect(req.connId).toBe(2);
    expect(req.request).toEqual({ kind: 'tool', client: 'Cursor', name: 'list_pages', input: {} });
  });

  it('refuses a disconnected client and a closed repository', async () => {
    const { hub, endpoint, requests } = await hubWith();
    hub.publish(3, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    r.send({ t: 'call', id: 'a', tool: 'search', args: { query: 'x' } });
    const first = await waitFor(() => requests[0]);
    hub.disconnect(3, 'Claude Code');
    expect(((await r.next('error', 'a')) as { message: string }).message).toMatch(/disconnected Claude Code/);
    r.send({ t: 'call', id: 'b', tool: 'search', args: { query: 'x' } });
    expect(((await r.next('error', 'b')) as { message: string }).message).toMatch(/disconnected Claude Code/);
    hub.respond(3, first.requestId, { ok: { kind: 'tool', content: [], isError: false } });
    hub.dropWindow(3);
    const catalog = (await waitFor(() => r.messages.filter((m) => m.t === 'catalog').at(-1))) as Extract<HubMessage, { t: 'catalog' }>;
    expect(catalog.catalog.repositories).toEqual([]);
  });

  it('a call the tool cancelled while it waited for Allow is not run when the user allows it', async () => {
    const { hub, endpoint, events, requests } = await hubWith();
    hub.publish(4, WINDOW('acme/platform', 'C:/repos/platform'));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    const ask = await waitFor(() => events.find((e) => e.event.type === 'approval-request'));
    r.send({ t: 'call', id: 'w', tool: 'delete_page', args: { path: 'docs/a.md' } });
    await r.next('progress', 'w');
    r.send({ t: 'cancel', id: 'w' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    hub.answer(4, (ask.event as { id: string }).id, true);
    hub.publish(4, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Regression: the cancelled delete_page still reached the window after Allow.
    expect(requests).toHaveLength(0);
  });

  it('asks again when the window opens another repository: an Allow is for one repository (FR-AI-36)', async () => {
    const { hub, endpoint, events, requests } = await hubWith();
    hub.publish(5, WINDOW('acme/platform', 'C:/repos/platform'));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    const first = await waitFor(() => events.find((e) => e.event.type === 'approval-request'));
    hub.answer(5, (first.event as { id: string }).id, true);
    // The same window now shows another repository, which has not allowed the client.
    hub.publish(5, WINDOW('acme/handbook', 'C:/repos/handbook'));
    // Regression: the client counted as allowed (and connected) there without being asked.
    const second = await waitFor(() => events.filter((e) => e.event.type === 'approval-request')[1]);
    expect(second.connId).toBe(5);
    r.send({ t: 'call', id: 'h', tool: 'list_pages', args: {} });
    await r.next('progress', 'h');
    expect(requests).toHaveLength(0);
    const clients = events.filter((e) => e.event.type === 'clients').at(-1)!.event as unknown as { clients: { name: string }[] };
    expect(clients.clients).toEqual([]);
  });

  it('takes back the other "Allow …?" of the same client once the user allowed one of its sessions (FR-AI-36)', async () => {
    const { hub, endpoint, events, requests } = await hubWith();
    hub.publish(7, WINDOW('acme/platform', 'C:/repos/platform'));
    // Two terminals of the same tool connect before the user answers: one "Allow …?" per session.
    const r1 = await relay(endpoint);
    const r2 = await relay(endpoint);
    await r1.next('ready');
    await r2.next('ready');
    r1.send({ t: 'client', name: 'Claude Code', version: '1' });
    r2.send({ t: 'client', name: 'Claude Code', version: '1' });
    const asks = await waitFor(() => {
      const list = events.filter((e) => e.event.type === 'approval-request').map((e) => (e.event as { id: string }).id);
      return list.length === 2 ? list : undefined;
    });
    // The user allows the first; the window saves the approval (publish), then answers.
    hub.publish(7, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    hub.answer(7, asks[0]!, true);
    // Regression: the second dialog stayed up, and its "Don't allow" did nothing.
    const cancelled = events.filter((e) => e.event.type === 'approval-cancelled').map((e) => (e.event as { id: string }).id);
    expect(cancelled).toContain(asks[1]);
    r2.send({ t: 'call', id: 'c2', tool: 'list_pages', args: {} });
    expect((await waitFor(() => requests[0])).connId).toBe(7);
  });
});

describe('MCP hub catalog and pages', () => {
  it('tells the relays about the catalog only when it changed, not on every publish', async () => {
    const { hub, endpoint } = await hubWith();
    const r = await relay(endpoint);
    await r.next('ready');
    const catalogs = () => r.messages.filter((m): m is Extract<HubMessage, { t: 'catalog' }> => m.t === 'catalog');
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform'));
    await waitFor(() => catalogs().length === 1);
    // The window publishes its approvals and clients too; the catalog has neither.
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Cursor']));
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Cursor', 'Claude Code']));
    hub.publish(1, { ...WINDOW('acme/platform', 'C:/repos/platform', ['Cursor']), access: 'read' });
    await waitFor(() => catalogs().some((c) => c.catalog.repositories[0]?.access === 'read'));
    hub.publish(2, { ...WINDOW('acme/handbook', 'C:/repos/handbook'), access: 'off' });
    hub.dropWindow(2);
    hub.dropWindow(1);
    await waitFor(() => catalogs().at(-1)?.catalog.repositories.length === 0);
    expect(catalogs().map((c) => c.catalog.repositories.map((x) => `${x.name}:${x.access}`))).toEqual([['acme/platform:edit'], ['acme/platform:read'], []]);
  });

  it('lists the pages of every repository the client may use, each window checking its own (FR-AI-40)', async () => {
    const { hub, endpoint, requests, cancels } = await hubWith();
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Cursor']));
    hub.publish(2, WINDOW('acme/handbook', 'C:/repos/handbook', ['Cursor']));
    hub.publish(3, WINDOW('acme/secret', 'C:/repos/secret'));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Cursor', version: '1' });
    r.send({ t: 'list', id: 'l1' });
    await waitFor(() => requests.length === 2);
    // Only the windows that allowed the client are asked; the answers come in any order.
    expect(requests.map((x) => [x.connId, x.request.kind])).toEqual([
      [1, 'resources'],
      [2, 'resources'],
    ]);
    hub.respond(2, requests[1]!.requestId, {
      ok: { kind: 'resources', resources: [{ path: 'guides/onboarding.md', title: 'Onboarding', description: null }] },
    });
    expect(r.messages.some((m) => m.t === 'resources')).toBe(false);
    hub.respond(1, requests[0]!.requestId, { ok: { kind: 'resources', resources: [{ path: 'docs/a b.md', title: 'A', description: 'First' }] } });
    const list = (await r.next('resources', 'l1')) as Extract<HubMessage, { t: 'resources' }>;
    expect(list.resources).toEqual([
      { uri: 'gitedit://page/acme%2Fplatform/docs/a%20b.md', name: 'docs/a b.md', title: 'A', description: 'First' },
      { uri: 'gitedit://page/acme%2Fhandbook/guides/onboarding.md', name: 'guides/onboarding.md', title: 'Onboarding', description: null },
    ]);

    // A window that fails or closes leaves its pages out; the others still answer.
    r.send({ t: 'list', id: 'l2' });
    await waitFor(() => requests.length === 4);
    hub.respond(1, requests[2]!.requestId, { error: 'The repository is busy.' });
    hub.dropWindow(2);
    expect(((await r.next('resources', 'l2')) as Extract<HubMessage, { t: 'resources' }>).resources).toEqual([]);

    // A cancelled list stops every window's part.
    r.send({ t: 'list', id: 'l3' });
    await waitFor(() => requests.length === 5);
    r.send({ t: 'cancel', id: 'l3' });
    await waitFor(() => cancels.includes(requests[4]!.requestId));
  });
});

describe('MCP hub resources/list_changed', () => {
  it('tells a relay whose client listed pages when it may list other windows: Allow, an approval in Settings, a disconnect (FR-AI-36, FR-AI-40)', async () => {
    const { hub, endpoint, events } = await hubWith();
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform'));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    const ask = (await waitFor(() => events.find((e) => e.event.type === 'approval-request'))).event as Extract<HubWindowEvent, { type: 'approval-request' }>;
    // Clients list the pages when they start: not allowed yet, there are none.
    r.send({ t: 'list', id: 'l1' });
    expect(((await r.next('resources', 'l1')) as Extract<HubMessage, { t: 'resources' }>).resources).toEqual([]);
    let barrier = 0;
    /** How many `resources-changed` the relay got (a refused call answers after everything the hub sent before it). */
    const changes = async () => {
      const id = `b${++barrier}`;
      r.send({ t: 'call', id, tool: 'list_pages', args: { repository: 'elsewhere' } });
      await r.next('error', id);
      return r.messages.filter((m) => m.t === 'resources-changed').length;
    };
    expect(await changes()).toBe(0);

    // The user presses Allow: the window saves the approval, then answers. The client hears it once and lists again.
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    hub.answer(1, ask.id, true);
    expect(await changes()).toBe(1);
    // Publishes that do not change what it may list say nothing.
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code', 'Cursor']));
    hub.publish(2, WINDOW('acme/handbook', 'C:/repos/handbook'));
    expect(await changes()).toBe(1);
    // Allow in the second window, heard before its approval is published; then a disconnect there.
    const second = (await waitFor(() => events.find((e) => e.connId === 2 && e.event.type === 'approval-request'))).event as Extract<
      HubWindowEvent,
      { type: 'approval-request' }
    >;
    hub.answer(2, second.id, true);
    expect(await changes()).toBe(2);
    hub.disconnect(2, 'Claude Code');
    expect(await changes()).toBe(3);
    // Allowed in Settings of a third window.
    hub.publish(3, WINDOW('acme/blog', 'C:/repos/blog', ['Claude Code']));
    expect(await changes()).toBe(4);
  });
});

describe('MCP hub with two repositories of the same name', () => {
  it('addresses the second one by folder, so every listed page reads from the window that listed it (FR-AI-40)', async () => {
    const { hub, endpoint, requests } = await hubWith();
    // Two clones of one origin: both are called acme/platform.
    hub.publish(1, WINDOW('acme/platform', 'C:/repos/platform', ['Cursor']));
    hub.publish(2, WINDOW('acme/platform', 'C:/work/platform-2', ['Cursor']));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Cursor', version: '1' });
    r.send({ t: 'list', id: 'l' });
    await waitFor(() => requests.length === 2);
    hub.respond(1, requests[0]!.requestId, { ok: { kind: 'resources', resources: [{ path: 'docs/a.md', title: 'A', description: null }] } });
    hub.respond(2, requests[1]!.requestId, {
      ok: {
        kind: 'resources',
        resources: [
          { path: 'docs/a.md', title: 'A', description: null },
          { path: 'docs/b.md', title: 'B', description: null },
        ],
      },
    });
    const list = (await r.next('resources', 'l')) as Extract<HubMessage, { t: 'resources' }>;
    expect(list.resources.map((x) => x.uri)).toEqual([
      'gitedit://page/acme%2Fplatform/docs/a.md',
      'gitedit://page/C%3A%2Fwork%2Fplatform-2/docs/a.md',
      'gitedit://page/C%3A%2Fwork%2Fplatform-2/docs/b.md',
    ]);
    for (const [i, x] of list.resources.entries()) r.send({ t: 'read', id: `r${i}`, uri: x.uri });
    await waitFor(() => requests.length === 5);
    expect(
      requests
        .slice(2)
        .map((x) => `${x.connId} ${(x.request as Extract<HubRequest, { kind: 'resource' }>).path}`)
        .sort(),
    ).toEqual(['1 docs/a.md', '2 docs/a.md', '2 docs/b.md']);
    // The answer names the page by the address it was listed with.
    const b = requests.find((x) => x.connId === 2 && (x.request as Extract<HubRequest, { kind: 'resource' }>).path === 'docs/b.md')!;
    hub.respond(2, b.requestId, { ok: { kind: 'resource', path: 'docs/b.md', text: 'B' } });
    const read = (await r.next('resource')) as Extract<HubMessage, { t: 'resource' }>;
    expect(read.uri).toBe('gitedit://page/C%3A%2Fwork%2Fplatform-2/docs/b.md');
  });
});

describe('MCP hub when the user removes a client', () => {
  it('does not ask about a client right after its approval was removed, and takes back an open request (FR-AI-36)', async () => {
    const { hub, endpoint, events } = await hubWith();
    hub.publish(5, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    await waitFor(() => events.some((e) => e.event.type === 'clients' && e.event.clients.length === 1));
    const asks = () => events.filter((e) => e.event.type === 'approval-request');
    // Removing the approval disconnects first, then publishes without it: nothing is asked.
    hub.disconnect(5, 'Claude Code');
    hub.publish(5, WINDOW('acme/platform', 'C:/repos/platform'));
    expect(asks()).toEqual([]);

    // The other order (a publish without the approval while connected) asks; the disconnect then takes it back.
    const r2 = await relay(endpoint);
    await r2.next('ready');
    r2.send({ t: 'client', name: 'Cursor', version: '1' });
    const ask = (await waitFor(() => asks()[0])).event as Extract<HubWindowEvent, { type: 'approval-request' }>;
    r2.send({ t: 'call', id: 'w', tool: 'list_pages', args: {} });
    await r2.next('progress', 'w');
    hub.disconnect(5, 'Cursor');
    expect(events.filter((e) => e.event.type === 'approval-cancelled').map((e) => e.event)).toEqual([{ type: 'approval-cancelled', id: ask.id }]);
    // The call that waited for the answer hears why it was refused.
    expect(((await r2.next('error', 'w')) as { message: string }).message).toMatch(/disconnected Cursor from acme\/platform/);
  });

  it('keeps a disconnect for its repository until the tool connects again, also after the window showed another one (FR-AI-36)', async () => {
    const { hub, endpoint, events, requests } = await hubWith();
    const clientsOf = (connId: number) =>
      (events.filter((e) => e.connId === connId && e.event.type === 'clients').at(-1)?.event as Extract<HubWindowEvent, { type: 'clients' }> | undefined)
        ?.clients;
    /** The refusal call `id` of relay `from` heard, or `forwarded` when it reached a window. */
    const outcome = (from: FakeRelay, id: string) =>
      waitFor(() => (requests.length ? 'forwarded' : (from.messages.find((m) => m.t === 'error' && m.id === id) as { message: string } | undefined)?.message));
    hub.publish(6, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Claude Code', version: '1' });
    await waitFor(() => clientsOf(6)?.length === 1);
    // Disconnect in the status bar: the approval stays in the repository's settings.
    hub.disconnect(6, 'Claude Code');
    // Another repository in the same window starts clean: the client is asked about it.
    hub.publish(6, null);
    hub.publish(6, WINDOW('acme/handbook', 'C:/repos/handbook'));
    await waitFor(() => events.find((e) => e.connId === 6 && e.event.type === 'approval-request'));
    // Back to the first repository. Regression: the client was let in again at once, and listed as connected.
    hub.publish(6, null);
    hub.publish(6, WINDOW('acme/platform', 'C:/repos/platform', ['Claude Code']));
    r.send({ t: 'call', id: 'back', tool: 'list_pages', args: {} });
    expect(await outcome(r, 'back')).toMatch(/disconnected Claude Code from acme\/platform/);
    expect(clientsOf(6)).toEqual([]);
    // The repository closed and opened again in another window: still disconnected.
    hub.dropWindow(6);
    hub.publish(8, WINDOW('acme/platform', 'C:\\repos\\platform\\', ['Claude Code']));
    r.send({ t: 'call', id: 'reopened', tool: 'list_pages', args: {} });
    expect(await outcome(r, 'reopened')).toMatch(/disconnected Claude Code from acme\/platform/);
    expect(clientsOf(8)).toEqual([]);
    expect(requests).toEqual([]);
    // A new session of the tool connects again with the approval in the settings.
    const r2 = await relay(endpoint);
    await r2.next('ready');
    r2.send({ t: 'client', name: 'Claude Code', version: '1' });
    r2.send({ t: 'call', id: 'new', tool: 'list_pages', args: {} });
    expect((await waitFor(() => requests[0])).connId).toBe(8);
  });
});

describe('MCP hub after a refusal', () => {
  it('does not ask again after the user said no, however often the tool calls', async () => {
    const { hub, endpoint, events } = await hubWith();
    hub.publish(4, WINDOW('acme/platform', 'C:/repos/platform'));
    const r = await relay(endpoint);
    await r.next('ready');
    r.send({ t: 'client', name: 'Cursor', version: '1' });
    const ask = await waitFor(() => events.find((e) => e.event.type === 'approval-request'));
    hub.answer(4, (ask.event as { id: string }).id, false);
    r.send({ t: 'client', name: 'Cursor', version: '2' });
    r.send({ t: 'call', id: 'z', tool: 'list_pages', args: {} });
    expect(((await r.next('error', 'z')) as { message: string }).message).toMatch(/did not allow Cursor/);
    expect(events.filter((e) => e.event.type === 'approval-request')).toHaveLength(1);
  });
});

describe('MCP relay server', () => {
  const REPO = (name: string, access: 'read' | 'edit', wholeRepository = false) => ({
    name,
    absPath: `/repos/${name}`,
    docsRoots: ['docs'],
    access,
    wholeRepository,
  });

  /** The relay's server over an in-memory transport, with a stand-in for its link to the app. */
  async function relayServer(catalog: McpCatalog, answer: RelayHub['request'] = async () => ({ t: 'error', message: 'Not in this test.' })) {
    const named: string[] = [];
    const hub: RelayHub = {
      catalog,
      setClient: (name) => void named.push(name),
      request: answer,
    };
    const served = createRelayServer(hub, { version: '1.0.0' });
    const [client, server] = InMemoryTransport.createLinkedPair();
    const received: (JSONRPCMessage & { id?: number; method?: string; result?: Record<string, unknown> })[] = [];
    client.onmessage = (m) => void received.push(m as (typeof received)[number]);
    await served.server.connect(server);
    await client.start();
    let seq = 0;
    const request = async (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq;
      await client.send({ jsonrpc: '2.0', id, method, params });
      return (await waitFor(() => received.find((m) => m.id === id))).result!;
    };
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', title: 'Claude Code', version: '2.1' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await waitFor(() => named.length > 0);
    const notified = (method: string) => received.filter((m) => m.method === method).length;
    /** Lets the debounced notifications go out. */
    const settled = () => new Promise((r) => setTimeout(r, 20));
    cleanups.push(() => served.server.close());
    return { relay: served, init, request, notified, settled, named };
  }

  it('sends one tools/list_changed per catalog change, and resources/list_changed only when the repositories change', async () => {
    const r = await relayServer({ appVersion: '9.9.9', repositories: [REPO('platform', 'read')] });
    expect(r.named).toEqual(['Claude Code']);
    const tools = async () => ((await r.request('tools/list')).tools as { name: string }[]).map((t) => t.name);
    expect(await tools()).not.toContain('edit_page');

    // Edit access adds eleven tools at once: one notification.
    r.relay.apply({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit')] });
    await r.settled();
    expect(r.notified('notifications/tools/list_changed')).toBe(1);
    expect(r.notified('notifications/resources/list_changed')).toBe(1);
    expect(await tools()).toContain('edit_page');

    // "Read the whole repository" changes the tools, not the pages.
    r.relay.apply({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit', true)] });
    await r.settled();
    expect(r.notified('notifications/tools/list_changed')).toBe(2);
    expect(r.notified('notifications/resources/list_changed')).toBe(1);

    // The same catalog again: nothing to tell.
    r.relay.apply({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit', true)] });
    await r.settled();
    expect(r.notified('notifications/tools/list_changed')).toBe(2);

    // Another repository with no new tools: only the pages changed.
    r.relay.apply({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit', true), REPO('handbook', 'read')] });
    await r.settled();
    expect(r.notified('notifications/tools/list_changed')).toBe(2);
    expect(r.notified('notifications/resources/list_changed')).toBe(2);

    // The app quits: every tool goes, with one notification.
    r.relay.apply({ appVersion: '', repositories: [] });
    await r.settled();
    expect(r.notified('notifications/tools/list_changed')).toBe(3);
    expect(r.notified('notifications/resources/list_changed')).toBe(3);
    expect(await tools()).toEqual([]);
  });

  it('sends resources/list_changed when the hub says the client may list other windows, once with a catalog change (FR-AI-40)', async () => {
    const r = await relayServer({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit')] });
    r.relay.resourcesChanged();
    await r.settled();
    expect(r.notified('notifications/resources/list_changed')).toBe(1);
    // A window that opens with the client allowed: the catalog and the hub's message arrive together, the client hears once.
    r.relay.apply({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit'), REPO('handbook', 'edit')] });
    r.relay.resourcesChanged();
    await r.settled();
    expect(r.notified('notifications/resources/list_changed')).toBe(2);
    expect(r.notified('notifications/tools/list_changed')).toBe(0);
  });

  it('reads a page addressed by its repository folder (FR-AI-40)', async () => {
    const asked: RelayRequest[] = [];
    const uri = 'gitedit://page/C%3A%2Fwork%2Fplatform-2/docs/b.md';
    const r = await relayServer({ appVersion: '9.9.9', repositories: [REPO('platform', 'read')] }, async (m) => {
      asked.push(m);
      return { t: 'resource', uri, text: '# B' };
    });
    const read = await r.request('resources/read', { uri });
    expect(asked).toEqual([{ t: 'read', uri }]);
    expect(read.contents).toEqual([{ uri, mimeType: 'text/markdown', text: '# B' }]);
  });

  it('declares prompts that never change and instructions that name the repositories (FR-AI-38, FR-AI-40)', async () => {
    const r = await relayServer({ appVersion: '9.9.9', repositories: [REPO('platform', 'edit')] });
    const caps = r.init.capabilities as Record<string, { listChanged?: boolean }>;
    expect([caps.tools?.listChanged, caps.resources?.listChanged, caps.prompts?.listChanged]).toEqual([true, true, false]);
    expect(r.init.instructions).toContain('- platform at /repos/platform, docs in docs');
    expect(r.init.instructions).toMatch(/never commits or pushes for you/);
    expect(((await r.request('prompts/list')).prompts as { name: string }[]).map((p) => p.name)).toEqual([
      'review-my-branch',
      'find-stale-pages',
      'write-a-commit-message',
    ]);
  });
});

describe('AI provider (OpenAI-compatible)', () => {
  const sse = (chunks: readonly object[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

  it('streams text and a tool call, sending the key only when one is stored', async () => {
    const seen: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const provider = createAiProvider({
      key: () => 'sk-local-1234567890',
      keyFor: async () => 'sk-local-1234567890',
      fetch: async (url, init) => {
        seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return sse([
          { choices: [{ delta: { content: 'Hel' } }] },
          { choices: [{ delta: { content: 'lo' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_page', arguments: '{"path":"docs/a.md"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        ]);
      },
    });
    const events: ModelStreamEvent[] = [];
    await provider.stream(
      { kind: 'openai', endpoint: 'http://localhost:11434/v1/', model: 'qwen3' },
      {
        model: 'qwen3',
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        tools: [],
        maxTokens: 100,
        effort: null,
        cache: false,
      },
      new AbortController().signal,
      (e) => events.push(e),
    );
    expect(seen[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(seen[0]!.auth).toBe('Bearer sk-local-1234567890');
    expect(seen[0]!.body['stream']).toBe(true);
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('Hello');
    const done = events.find((e) => e.type === 'done') as Extract<ModelStreamEvent, { type: 'done' }>;
    expect(done.stopReason).toBe('tool_use');
    expect(done.message.content.some((b) => b.type === 'tool_use' && b.name === 'read_page')).toBe(true);
  });

  it('a stream that ends without a finish reason or [DONE] is a broken connection, not a finished answer (FR-AI-33)', async () => {
    const run = async (body: string, contentType = 'text/event-stream') => {
      const provider = createAiProvider({
        key: () => null,
        keyFor: async () => null,
        fetch: async () => new Response(body, { status: 200, headers: { 'content-type': contentType } }),
      });
      const events: ModelStreamEvent[] = [];
      const request = { model: 'qwen3', system: 'S', messages: [], tools: [], maxTokens: 100, effort: null, cache: false } as const;
      const err = await provider
        .stream({ kind: 'openai', endpoint: 'http://localhost:11434/v1', model: 'qwen3' }, request, new AbortController().signal, (e) => events.push(e))
        .then(() => null)
        .catch((e: unknown) => e);
      return { err, done: events.some((e) => e.type === 'done') };
    };
    const cut = { code: 'NETWORK', message: 'The connection broke while the answer arrived.', retryable: true };
    // Text, then the server closed the response cleanly.
    expect(await run('data: {"choices":[{"delta":{"content":"The deploy pipeline runs in three "}}]}\n\n')).toEqual({
      err: expect.objectContaining(cut),
      done: false,
    });
    // Cut inside a tool call's arguments.
    expect(
      await run(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"edit_page","arguments":"{\\"path\\":\\"docs/a.md\\",\\"edits\\":[{\\"old"}}]}}]}\n\n',
      ),
    ).toEqual({ err: expect.objectContaining(cut), done: false });
    // A server that ignores `stream: true` and answers with one JSON body.
    expect(await run('{"choices":[{"message":{"role":"assistant","content":"Hi"},"finish_reason":"stop"}]}', 'application/json')).toEqual({
      err: expect.objectContaining(cut),
      done: false,
    });
    // A finish reason without [DONE], or [DONE] without a finish reason, ends the answer.
    expect(await run('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n')).toEqual({ err: null, done: true });
    expect(await run('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n')).toEqual({ err: null, done: true });
  });

  it('Test connection without a model asks the server, and says when it can not be reached', async () => {
    const down = createAiProvider({
      key: () => null,
      keyFor: async () => null,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const test = await down.test({ kind: 'openai', endpoint: 'http://localhost:9/v1', model: '' });
    expect(test.ok).toBe(false);
    expect(test.message).not.toBe('Choose a model first.');
    expect(test.message).toMatch(/localhost:9|reach/i);
    const empty = createAiProvider({
      key: () => null,
      keyFor: async () => null,
      fetch: async () => new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } }),
    });
    expect((await empty.test({ kind: 'openai', endpoint: 'http://localhost:11434/v1', model: '' })).message).toBe(
      'The server lists no models. Load a model there first.',
    );
  });

  it('switches a server that refuses max_tokens or reasoning_effort once, for good', async () => {
    const bodies: Record<string, unknown>[] = [];
    const refuse = (message: string) => new Response(JSON.stringify({ error: { message } }), { status: 400 });
    const provider = createAiProvider({
      key: () => 'sk-1',
      keyFor: async () => 'sk-1',
      fetch: async (url, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push({ url, ...body });
        if ('max_tokens' in body) return refuse("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
        if ('reasoning_effort' in body) return refuse('Unrecognized request argument supplied: reasoning_effort');
        return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
      },
    });
    const request = { model: 'm', system: '', messages: [], tools: [], maxTokens: 100, effort: 'low' as const, cache: false };
    const run = (endpoint: string) => provider.stream({ kind: 'openai', endpoint, model: 'm' }, request, new AbortController().signal, () => {});

    await run('https://llm.example.com/v1');
    expect(bodies.map((b) => [b['max_tokens'], b['max_completion_tokens'], b['reasoning_effort']])).toEqual([
      [100, undefined, 'low'],
      [undefined, 100, 'low'],
      [undefined, 100, undefined],
    ]);
    // Remembered: the next request is right the first time.
    bodies.length = 0;
    await run('https://llm.example.com/v1');
    expect(bodies).toHaveLength(1);
  });

  it('uses tools with a model that reasons by default by sending reasoning_effort none when it asks for it', async () => {
    const efforts: unknown[] = [];
    const provider = createAiProvider({
      key: () => 'sk-1',
      keyFor: async () => 'sk-1',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        efforts.push(body['reasoning_effort']);
        if (body['reasoning_effort'] !== 'none')
          return Response.json(
            {
              error: {
                message:
                  "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
              },
            },
            { status: 400 },
          );
        return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
      },
    });
    const request = { model: 'gpt-6-luna', system: '', messages: [], tools: [], maxTokens: 10, effort: null, cache: false };
    const config = { kind: 'openai' as const, endpoint: 'https://llm.example.com/v1', model: 'gpt-6-luna' };
    await provider.stream(config, request, new AbortController().signal, () => {});
    await provider.stream(config, { ...request, effort: 'high' }, new AbortController().signal, () => {});
    expect(efforts).toEqual([undefined, 'none', 'none']);
  });

  it('reports an account without credit at once instead of retrying it as a busy server', async () => {
    let calls = 0;
    const provider = createAiProvider({
      key: () => 'sk-1',
      keyFor: async () => 'sk-1',
      sleep: async () => {},
      fetch: async () => {
        calls++;
        return Response.json(
          {
            error: {
              message: 'You exceeded your current quota, please check your plan and billing details.',
              type: 'insufficient_quota',
              code: 'insufficient_quota',
            },
          },
          { status: 429 },
        );
      },
    });
    const request = { model: 'm', system: '', messages: [], tools: [], maxTokens: 10, effort: null, cache: false };
    await expect(
      provider.stream({ kind: 'openai', endpoint: 'https://api.openai.com/v1', model: 'm' }, request, new AbortController().signal, () => {}),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED', retryable: false, message: expect.stringMatching(/no credit left .*current quota/) });
    expect(calls).toBe(1);
  });

  it('talks to api.openai.com through the Responses API, leaving out a reasoning summary the account may not get', async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const provider = createAiProvider({
      key: () => 'sk-1',
      keyFor: async () => 'sk-1',
      fetch: async (url, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        seen.push({ url, body });
        if ((body['reasoning'] as { summary?: string } | undefined)?.summary)
          return Response.json({ error: { message: 'Your organization must be verified to generate reasoning summaries.' } }, { status: 400 });
        const events = [
          { type: 'response.output_text.delta', delta: 'Done.' },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
              usage: { input_tokens: 10, output_tokens: 2 },
            },
          },
        ];
        return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const request = {
      model: 'gpt-6-sol',
      system: 'S',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hi' }] }],
      tools: [],
      maxTokens: 32_000,
      effort: 'medium' as const,
      cache: false,
    };
    const config = { kind: 'openai' as const, endpoint: 'https://api.openai.com/v1', model: 'gpt-6-sol' };
    const events: ModelStreamEvent[] = [];
    await provider.stream(config, request, new AbortController().signal, (e) => events.push(e));
    await provider.stream(config, request, new AbortController().signal, () => {});
    expect(seen.map((s) => s.url)).toEqual(Array(3).fill('https://api.openai.com/v1/responses'));
    expect(seen[0]!.body).toMatchObject({ instructions: 'S', store: false, max_output_tokens: 32_000, reasoning: { effort: 'medium', summary: 'auto' } });
    expect(seen.slice(1).map((s) => s.body['reasoning'])).toEqual([{ effort: 'medium' }, { effort: 'medium' }]);
    expect((events.at(-1) as Extract<ModelStreamEvent, { type: 'done' }>).message.content).toEqual([{ type: 'text', text: 'Done.' }]);
  });

  it('lists the chat models only, newest first', async () => {
    const provider = createAiProvider({
      key: () => 'sk-1',
      keyFor: async () => 'sk-1',
      fetch: async () =>
        Response.json({
          data: [
            { id: 'gpt-4', created: 100 },
            { id: 'text-embedding-3-large', created: 500 },
            { id: 'tts-1', created: 400 },
            { id: 'gpt-6-sol', created: 300 },
            { id: 'gpt-image-2', created: 350 },
            { id: 'whisper-1', created: 50 },
            { id: 'gpt-realtime-mini', created: 320 },
            { id: 'gpt-5-mini', created: 200 },
          ],
        }),
    });
    const models = await provider.models({ kind: 'openai', endpoint: 'https://api.openai.com/v1', model: '' });
    expect(models.map((m) => m.id)).toEqual(['gpt-6-sol', 'gpt-5-mini', 'gpt-4']);
    // OpenAI's reasoning models take an effort and get room to reason; older models neither.
    expect(models.map((m) => [m.efforts.length > 0, m.maxOutput])).toEqual([
      [true, 32_000],
      [true, 32_000],
      [false, null],
    ]);
  });

  it('tries a busy server again with retry events, and fails fast when the server is not running', async () => {
    let calls = 0;
    const provider = createAiProvider({
      key: () => null,
      keyFor: async () => null,
      sleep: async () => {},
      fetch: async () => {
        calls++;
        return calls < 3 ? new Response('{"error":"overloaded"}', { status: 503 }) : sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
      },
    });
    const events: ModelStreamEvent[] = [];
    const config = { kind: 'openai' as const, endpoint: 'http://localhost:1234/v1', model: 'm' };
    const request = { model: 'm', system: '', messages: [], tools: [], maxTokens: 10, effort: null, cache: false };
    await provider.stream(config, request, new AbortController().signal, (e) => events.push(e));
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(2);
    expect(calls).toBe(3);

    const down = createAiProvider({
      key: () => null,
      keyFor: async () => null,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.stream(config, request, new AbortController().signal, () => {})).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringMatching(/Is the server running/),
    });
  });

  it('says why Anthropic refuses when it says not to retry: a workspace limit, not a busy provider', async () => {
    // Regression: a model limited to 0 requests per minute in the Console showed "Anthropic is busy" without the reason.
    const limit =
      'This request would exceed the rate limit you configured in workspace Default of 0 requests per minute. You may also adjust your configured workspace rate limit in the settings page of the Anthropic Console.';
    let calls = 0;
    const answer = (retry: 'true' | 'false') =>
      createAiProvider({
        key: () => 'sk-ant-test',
        keyFor: async () => 'sk-ant-test',
        sleep: async () => {},
        fetch: async () => {
          calls++;
          return new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: limit } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'x-should-retry': retry },
          });
        },
      });
    const send = (provider: ReturnType<typeof createAiProvider>, events: ModelStreamEvent[]) =>
      provider.stream(
        { kind: 'anthropic', endpoint: null, model: 'claude-haiku-4-5' },
        {
          model: 'claude-haiku-4-5',
          system: '',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
          tools: [],
          maxTokens: 10,
          effort: null,
          cache: false,
        },
        new AbortController().signal,
        (e) => events.push(e),
      );
    const refused: ModelStreamEvent[] = [];
    await expect(send(answer('false'), refused)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: `Anthropic refused the request: ${limit}` });
    expect(calls).toBe(1);
    expect(refused.some((e) => e.type === 'retry')).toBe(false);
    // A rate limit worth waiting for is tried again, as before.
    calls = 0;
    const busy: ModelStreamEvent[] = [];
    await expect(send(answer('true'), busy)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(calls).toBe(5);
    expect(busy.filter((e) => e.type === 'retry')).toHaveLength(4);
  });

  it('asks for a key before talking to Anthropic', async () => {
    const provider = createAiProvider({ key: () => null, keyFor: async () => null, fetch: async () => new Response('{}') });
    await expect(
      provider.stream(
        { kind: 'anthropic', endpoint: null, model: 'claude-sonnet-5-5' },
        { model: 'claude-sonnet-5-5', system: '', messages: [], tools: [], maxTokens: 10, effort: null, cache: false },
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });
});

describe('API key hint', () => {
  it('shows the prefix and the last four characters only', () => {
    expect(keyHint('sk-ant-api03-abcdefghijklmnop4f2a')).toBe('sk-ant-…4f2a');
    // GitHub Copilot's token (D-42) shows its kind, not `git…`.
    expect(keyHint('github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz9z9z')).toBe('github_pat_…9z9z');
    expect(keyHint('gho_16C7e42F292c6912E7710c838347Ae178B4a')).toBe('gho_…8B4a');
    expect(keyHint('short')).toBe('…');
    expect(keyHint(null)).toBeNull();
  });
});

describe('endpoint file', () => {
  it('lives in the user data folder', () => {
    expect(endpointFile(join('C:', 'data'))).toBe(join('C:', 'data', 'mcp', 'endpoint.json'));
  });
});
