import { getEventListeners } from 'node:events';
import { MessageChannel as NodeMessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import {
  createLoopbackPair,
  createPingHandler,
  createRpc,
  fromMessagePort,
  fromNodePort,
  transfer,
  type PingApi,
  type Rpc,
  type RpcEndpoint,
} from '../src/index';

interface HostApi extends PingApi {
  add(a: number, b: number): number;
  fail(code: 'LOCKED' | 'NOT_FOUND'): void;
  crash(): void;
  wait(o: { signal: AbortSignal }): Promise<never>;
  waitSignal(signal: AbortSignal): Promise<never>;
  byteLength(data: Uint8Array): number;
  makeBytes(n: number): Uint8Array;
  echoOptions(o: { path: string; signal?: AbortSignal }): { path: string; hadSignal: boolean };
}

interface ClientApi {
  whoAmI(): string;
}

type HostEvents = { progress: { done: number } };

function hostImpl(getClient: () => Rpc<ClientApi, never, HostEvents>, received: AbortSignal[]): HostApi {
  function waitSignal(signal: AbortSignal): Promise<never> {
    received.push(signal);
    return new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  return {
    ...createPingHandler('host'),
    add: (a, b) => a + b,
    fail(code) {
      throw new GitEditError(code, `failed with ${code}`, { details: { path: 'docs/a.md' } });
    },
    crash() {
      throw new TypeError('boom');
    },
    wait: ({ signal }) => waitSignal(signal),
    waitSignal,
    byteLength: (d) => d.byteLength,
    makeBytes(n) {
      const b = new Uint8Array(n).fill(7);
      getClient().emit('progress', { done: n });
      return transfer(b, [b.buffer]);
    },
    echoOptions: (o) => ({ path: o.path, hadSignal: o.signal instanceof AbortSignal }),
  };
}

const opened: Rpc<unknown>[] = [];
afterEach(() => {
  for (const r of opened.splice(0)) r.close();
});

function connect(kind: 'dom' | 'node' | 'loopback') {
  let a: RpcEndpoint;
  let b: RpcEndpoint;
  if (kind === 'loopback') [a, b] = createLoopbackPair();
  else if (kind === 'dom') {
    // Node's global MessageChannel ports implement the EventTarget API like the DOM.
    const ch = new MessageChannel();
    a = fromMessagePort(ch.port1 as never);
    b = fromMessagePort(ch.port2 as never);
  } else {
    const ch = new NodeMessageChannel();
    a = fromNodePort(ch.port1);
    b = fromNodePort(ch.port2);
  }
  let hostSide!: Rpc<ClientApi, never, HostEvents>;
  const received: AbortSignal[] = [];
  hostSide = createRpc<ClientApi, HostApi, never, HostEvents>(
    b,
    hostImpl(() => hostSide, received),
    { name: 'host' },
  );
  const client = createRpc<HostApi, ClientApi, HostEvents>(a, { whoAmI: () => 'renderer' }, { name: 'client' });
  opened.push(client as Rpc<unknown>, hostSide as Rpc<unknown>);
  return { client, hostSide, received };
}

describe.each(['dom', 'node', 'loopback'] as const)('rpc over %s', (kind) => {
  it('calls both directions', async () => {
    const { client, hostSide } = connect(kind);
    await expect(client.remote.add(2, 3)).resolves.toBe(5);
    await expect(hostSide.remote.whoAmI()).resolves.toBe('renderer');
    await expect(client.remote.ping('hi')).resolves.toMatchObject({ pong: true, from: 'host', echo: 'hi' });
  });

  it('preserves typed errors', async () => {
    const { client } = connect(kind);
    const err = await client.remote.fail('LOCKED').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitEditError);
    expect(isGitEditError(err, 'LOCKED')).toBe(true);
    expect((err as GitEditError).retryable).toBe(true);
    expect((err as GitEditError).details).toEqual({ path: 'docs/a.md' });
    const crash = await client.remote.crash().catch((e: unknown) => e);
    expect(crash).toMatchObject({ code: 'INTERNAL', message: 'boom' });
  });

  it('reports unknown methods as UNSUPPORTED', async () => {
    const { client } = connect(kind);
    const err = await (client.remote as unknown as { nope(): Promise<void> }).nope().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('cancels concurrent calls independently with a direct signal or an options object', async () => {
    const { client, received } = connect(kind);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = client.remote.waitSignal(c1.signal);
    const p2 = client.remote.wait({ signal: c2.signal });
    // Messages arrive in order, so a ping reply proves both calls reached the host.
    await client.remote.ping();
    expect(received.map((s) => s.aborted)).toEqual([false, false]);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(received.map((s) => s.aborted)).toEqual([false, true]);
    c1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('revives a signal already aborted by the caller', async () => {
    const { client } = connect(kind);
    await expect(client.remote.waitSignal(AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('preserves other options alongside a signal', async () => {
    const { client } = connect(kind);
    await expect(client.remote.echoOptions({ path: 'x', signal: new AbortController().signal })).resolves.toEqual({ path: 'x', hadSignal: true });
  });

  it('delivers events', async () => {
    const { client } = connect(kind);
    const got: number[] = [];
    client.on('progress', (p) => got.push(p.done));
    const bytes = await client.remote.makeBytes(16);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(16);
    expect(got).toEqual([16]);
  });

  it('rejects pending calls when closed', async () => {
    const { client } = connect(kind);
    const controller = new AbortController();
    const pending = client.remote.waitSignal(controller.signal);
    client.close();
    await expect(pending).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await expect(client.remote.add(1, 1)).rejects.toMatchObject({ code: 'RPC_CLOSED' });
  });
});

describe('transferables', () => {
  it('moves ArrayBuffers on real ports', async () => {
    const { client } = connect('dom');
    const data = new Uint8Array([1, 2, 3, 4]);
    await expect(client.remote.byteLength(transfer(data, [data.buffer]))).resolves.toBe(4);
    expect(data.byteLength).toBe(0); // detached: moved, not copied
    const copy = new Uint8Array([1, 2, 3]);
    await expect(client.remote.byteLength(copy)).resolves.toBe(3);
    expect(copy.byteLength).toBe(3);
  });
});

describe('signal lifetime', () => {
  it('aborts in-flight host work when the client port closes', async () => {
    const { client, hostSide, received } = connect('node');
    const closed = new Promise<GitEditError>((resolve) => hostSide.onClose(resolve));
    const pending = client.remote.waitSignal(new AbortController().signal);
    await client.remote.ping();
    expect(received[0]?.aborted).toBe(false);
    client.close();
    await expect(pending).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    await expect(closed).resolves.toMatchObject({ code: 'RPC_CLOSED' });
    expect(hostSide.closed).toBe(true);
    expect(received[0]?.reason).toMatchObject({ code: 'RPC_CLOSED' });
  });

  it('validates before invoking the handler and releases both signal bridges even on rejection', async () => {
    const [a, b] = createLoopbackPair();
    const read = vi.fn((path: string, _signal: AbortSignal) => path);
    const received: AbortSignal[] = [];
    const host = createRpc(
      b,
      { read },
      {
        validate(method, args) {
          received.push(args[1] as AbortSignal);
          if (method === 'read' && String(args[0]).startsWith('..')) throw new GitEditError('OUTSIDE_WORKSPACE', 'nope');
        },
      },
    );
    const client = createRpc<{ read(path: string, signal: AbortSignal): string }>(a, {});
    opened.push(client, host);
    const { signal } = new AbortController();
    await expect(client.remote.read('docs/a.md', signal)).resolves.toBe('docs/a.md');
    await expect(client.remote.read('../etc', signal)).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    expect(read).toHaveBeenCalledExactlyOnceWith('docs/a.md', received[0]);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    host.close();
    expect(received.map((s) => s.aborted)).toEqual([false, false]);
  });
});
