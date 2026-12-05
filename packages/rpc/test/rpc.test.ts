import { MessageChannel as NodeMessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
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
  wait(o: { ms: number; signal?: AbortSignal }): Promise<'done'>;
  waitSignal(signal: AbortSignal): Promise<'done'>;
  byteLength(data: Uint8Array): number;
  makeBytes(n: number): Uint8Array;
  echoOptions(o: { path: string; signal?: AbortSignal }): { path: string; hadSignal: boolean };
}

interface ClientApi {
  whoAmI(): string;
}

type HostEvents = { progress: { done: number } };

function waitFor(signal: AbortSignal, ms: number): Promise<'done'> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new GitEditError('CANCELLED', 'cancelled early'));
    const t = setTimeout(() => resolve('done'), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new GitEditError('CANCELLED', 'cancelled'));
    });
  });
}

function hostImpl(getClient: () => Rpc<ClientApi, never, HostEvents>): HostApi {
  return {
    ...createPingHandler('host'),
    add: (a, b) => a + b,
    fail(code) {
      throw new GitEditError(code, `failed with ${code}`, { details: { path: 'docs/a.md' } });
    },
    crash() {
      throw new TypeError('boom');
    },
    wait: ({ ms, signal }) => waitFor(signal ?? new AbortController().signal, ms),
    waitSignal: (signal) => waitFor(signal, 10_000),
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
  hostSide = createRpc<ClientApi, HostApi, never, HostEvents>(
    b,
    hostImpl(() => hostSide),
    { name: 'host' },
  );
  const client = createRpc<HostApi, ClientApi, HostEvents>(a, { whoAmI: () => 'renderer' }, { name: 'client' });
  opened.push(client as Rpc<unknown>, hostSide as Rpc<unknown>);
  return { client, hostSide };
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

  it('bridges AbortSignal as argument and inside an options object', async () => {
    const { client } = connect(kind);
    const c1 = new AbortController();
    const p1 = client.remote.waitSignal(c1.signal);
    setTimeout(() => c1.abort(), 20);
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });

    const c2 = new AbortController();
    const p2 = client.remote.wait({ ms: 10_000, signal: c2.signal });
    setTimeout(() => c2.abort(), 20);
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });

    const c3 = new AbortController();
    c3.abort();
    await expect(client.remote.waitSignal(c3.signal)).rejects.toMatchObject({ code: 'CANCELLED' });

    await expect(client.remote.wait({ ms: 5 })).resolves.toBe('done');
    await expect(client.remote.echoOptions({ path: 'x', signal: new AbortController().signal })).resolves.toEqual({ path: 'x', hadSignal: true });
  });

  it('delivers events', async () => {
    const { client } = connect(kind);
    const got: number[] = [];
    client.on('progress', (p) => got.push(p.done));
    const bytes = await client.remote.makeBytes(16);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(16);
    await new Promise((r) => setTimeout(r, 10));
    expect(got).toEqual([16]);
  });

  it('rejects pending calls when closed', async () => {
    const { client } = connect(kind);
    const pending = client.remote.waitSignal(new AbortController().signal);
    client.close();
    await expect(pending).rejects.toMatchObject({ code: 'RPC_CLOSED' });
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

  it('aborts remote signals when the connection goes away', async () => {
    const ch = new NodeMessageChannel();
    let observed: AbortSignal | undefined;
    const host = createRpc<Record<string, never>, { hold(s: AbortSignal): Promise<void> }>(
      fromNodePort(ch.port2),
      {
        hold: (s) =>
          new Promise<void>((resolve) => {
            observed = s;
            s.addEventListener('abort', () => resolve());
          }),
      },
      { name: 'host' },
    );
    const client = createRpc<{ hold(s: AbortSignal): Promise<void> }>(fromNodePort(ch.port1), {}, { name: 'client' });
    void client.remote.hold(new AbortController().signal).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(observed?.aborted).toBe(false);
    client.close(); // closes port1 -> port2 receives 'close'
    await new Promise((r) => setTimeout(r, 50));
    expect(host.closed).toBe(true);
    expect(observed?.aborted).toBe(true);
  });

  it('runs the validate hook before local functions', async () => {
    const [a, b] = createLoopbackPair();
    createRpc(
      b,
      { read: (p: string) => p },
      {
        validate(method, args) {
          if (method === 'read' && String(args[0]).startsWith('..')) throw new GitEditError('OUTSIDE_WORKSPACE', 'nope');
        },
      },
    );
    const client = createRpc<{ read(p: string): string }>(a, {});
    await expect(client.remote.read('docs/a.md')).resolves.toBe('docs/a.md');
    await expect(client.remote.read('../etc')).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
  });
});
