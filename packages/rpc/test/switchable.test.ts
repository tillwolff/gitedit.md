import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { createLoopbackPair, createRpc, createSwitchableRpc, type Rpc } from '../src/index';

/** B3 (NFR-05): a connection that survives a restart of the process on the other side. */

interface ServerApi {
  whoAmI(): string;
  recordWithoutReply(value: string): Promise<never>;
  record(value: string): void;
}
type ServerEvents = { tick: { n: number } };

interface Server {
  readonly name: string;
  readonly client: Rpc<ServerApi, ServerEvents>;
  readonly server: Rpc<Record<string, never>, Record<string, never>, ServerEvents>;
  readonly calls: string[];
}

const opened: Rpc<unknown>[] = [];

/** One "process" on the other side: a server rpc and the client rpc that reaches it. */
function server(name: string): Server {
  const [a, b] = createLoopbackPair();
  const calls: string[] = [];
  const local: ServerApi = {
    whoAmI: () => name,
    recordWithoutReply(value) {
      calls.push(value);
      return new Promise(() => {}); // The process dies after applying the write, before acknowledging it.
    },
    record(value) {
      calls.push(value);
    },
  };
  const srv = createRpc<Record<string, never>, ServerApi, Record<string, never>, ServerEvents>(b, local, { name: `${name}-server` });
  const client = createRpc<ServerApi, Record<string, never>, ServerEvents>(a, {}, { name: `${name}-client` });
  opened.push(srv as Rpc<unknown>, client as Rpc<unknown>);
  return { name, client, server: srv, calls };
}

const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ ok: v }) as const,
    (e: unknown) => ({ code: (e as GitEditError).code }) as const,
  );

afterEach(() => {
  vi.useRealTimers();
  for (const r of opened.splice(0)) r.close();
});

describe('createSwitchableRpc (B3)', () => {
  it('calls made before the first connection wait for it', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const early = sw.remote.whoAmI();
    expect(sw.connected).toBe(false);
    sw.attach(server('first').client);
    await expect(early).resolves.toBe('first');
    expect(sw.connected).toBe(true);
  });

  it('after the connection went away, calls wait for the next one; listeners and reconnect hooks follow it', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const first = server('first');
    sw.attach(first.client);
    const ticks: number[] = [];
    sw.on('tick', (p) => ticks.push(p.n));
    const disconnects: string[] = [];
    let reconnects = 0;
    sw.onDisconnect((reason) => disconnects.push(reason.code));
    sw.onReconnect(() => reconnects++);

    first.server.emit('tick', { n: 1 });
    await expect(sw.remote.whoAmI()).resolves.toBe('first');
    expect(ticks).toEqual([1]);

    // The other side goes away.
    first.client.close();
    expect(disconnects).toEqual(['RPC_CLOSED']);
    expect(sw.connected).toBe(false);
    const waiting = sw.remote.whoAmI();

    const second = server('second');
    sw.attach(second.client);
    await expect(waiting).resolves.toBe('second');
    expect(reconnects).toBe(1);
    second.server.emit('tick', { n: 2 });
    await expect(sw.remote.whoAmI()).resolves.toBe('second');
    expect(ticks).toEqual([1, 2]);
    // A listener added now reaches the current connection too.
    const late: number[] = [];
    sw.on('tick', (p) => late.push(p.n));
    second.server.emit('tick', { n: 3 });
    await sw.remote.whoAmI();
    expect(late).toEqual([3]);
  });

  it('does not replay a write when the connection drops before its reply', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const first = server('first');
    sw.attach(first.client);
    const running = settle(sw.remote.recordWithoutReply('before'));
    await sw.remote.whoAmI();
    expect(first.calls).toEqual(['before']);
    first.client.close();
    const second = server('second');
    sw.attach(second.client);
    expect(await running).toEqual({ code: 'RPC_CLOSED' });
    await sw.remote.record('after');
    expect(second.calls).toEqual(['after']);
  });

  it('attaching a new connection closes the one before (its running calls reject)', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const first = server('first');
    sw.attach(first.client);
    const disconnects: string[] = [];
    sw.onDisconnect((reason) => disconnects.push(reason.code));
    const running = settle(sw.remote.recordWithoutReply('before'));
    await sw.remote.whoAmI();
    expect(first.calls).toEqual(['before']);
    sw.attach(server('second').client);
    expect(first.client.closed).toBe(true);
    expect(await running).toEqual({ code: 'RPC_CLOSED' });
    // Replaced, not gone: no disconnect.
    expect(disconnects).toEqual([]);
  });

  it('times out each waiting call separately and clears the remaining deadline on attach', async () => {
    vi.useFakeTimers();
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test', waitMs: 20 });
    const expired = settle(sw.remote.record('expired'));
    vi.advanceTimersByTime(1);
    const live = sw.remote.record('live');
    vi.advanceTimersByTime(19);
    const first = server('first');
    sw.attach(first.client);
    expect(await expired).toEqual({ code: 'RPC_CLOSED' });
    await live;
    expect(first.calls).toEqual(['live']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fail() rejects the waiting calls and later ones until the next connection', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const waiting = settle(sw.remote.whoAmI());
    sw.fail(new GitEditError('RPC_TIMEOUT', 'no port'));
    expect(await waiting).toEqual({ code: 'RPC_TIMEOUT' });
    expect(await settle(sw.remote.whoAmI())).toEqual({ code: 'RPC_TIMEOUT' });
    sw.attach(server('first').client);
    await expect(sw.remote.whoAmI()).resolves.toBe('first');
  });

  it('an AbortSignal among the arguments ends the wait with CANCELLED', async () => {
    const sw = createSwitchableRpc<{ withSignal(o: { signal?: AbortSignal }): string }>({ name: 'test' });
    const ctrl = new AbortController();
    const waiting = settle(sw.remote.withSignal({ signal: ctrl.signal }));
    ctrl.abort();
    expect(await waiting).toEqual({ code: 'CANCELLED' });
    expect(await settle(sw.remote.withSignal({ signal: ctrl.signal }))).toEqual({ code: 'CANCELLED' });
  });

  it('close() ends it for good', async () => {
    const sw = createSwitchableRpc<ServerApi, ServerEvents>({ name: 'test' });
    const first = server('first');
    sw.attach(first.client);
    sw.close();
    expect(first.client.closed).toBe(true);
    expect(await settle(sw.remote.whoAmI())).toEqual({ code: 'RPC_CLOSED' });
    const second = server('second');
    sw.attach(second.client);
    expect(second.client.closed).toBe(true);
    expect(await settle(sw.remote.whoAmI())).toEqual({ code: 'RPC_CLOSED' });
  });
});
