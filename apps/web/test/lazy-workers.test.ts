import { afterEach, describe, expect, it } from 'vitest';
import { createRpc, fromMessagePort, type Rpc } from '@gitedit/rpc';
import { deferWorkers } from '../src/lazy-workers';

/** A worker's API in miniature: a call, a host port to attach first, and an event. */
interface EchoApi {
  attachHost(): Promise<void>;
  echo(s: string): Promise<string>;
}
interface EchoEvents extends Record<string, unknown> {
  tick: number;
}

const channels: MessageChannel[] = [];
afterEach(() => {
  for (const ch of channels.splice(0)) {
    ch.port1.close();
    ch.port2.close();
  }
});

/** A "worker" on the other end of a MessageChannel; `attached` says whether its host port arrived before a call. */
function echoWorker(log: string[]) {
  const ch = new MessageChannel();
  channels.push(ch);
  let attached = false;
  const worker: Rpc<Record<string, never>, Record<string, never>, EchoEvents> = createRpc<Record<string, never>, EchoApi, Record<string, never>, EchoEvents>(
    fromMessagePort(ch.port2),
    {
      async attachHost() {
        await new Promise((r) => setTimeout(r, 5));
        attached = true;
        log.push('attach');
      },
      async echo(s) {
        log.push(`echo ${s} ${attached ? 'attached' : 'not attached'}`);
        worker.emit('tick', s.length);
        return s;
      },
    },
  );
  return createRpc<EchoApi, Record<string, never>, EchoEvents>(fromMessagePort(ch.port1), {});
}

function setUp() {
  const log: string[] = [];
  let starts = 0;
  let onStart = 0;
  const deferred = deferWorkers(
    ['a', 'b'],
    () => {
      starts++;
      const workers = { a: echoWorker(log), b: echoWorker(log) };
      return { workers, ready: workers.a.remote.attachHost() };
    },
    { onStart: () => onStart++ },
  );
  return { log, deferred, starts: () => starts, onStart: () => onStart };
}

describe('deferWorkers (the workers start when a repository opens, F58)', () => {
  it('starts nothing until the first call, then every worker once, and calls wait for the host port', async () => {
    const { log, deferred, starts, onStart } = setUp();
    expect(deferred.started).toBe(false);
    // Handing the stand-ins around, reading `remote` and adding listeners starts nothing.
    void deferred.workers.a.remote;
    deferred.workers.b.on('tick', () => {});
    expect(deferred.workers.a.closed).toBe(false);
    expect(starts()).toBe(0);

    await expect(Promise.all([deferred.workers.a.remote.echo('one'), deferred.workers.b.remote.echo('two')])).resolves.toEqual(['one', 'two']);
    expect(starts()).toBe(1);
    expect(onStart()).toBe(1);
    expect(deferred.started).toBe(true);
    // Worker `a` got its host port before the call (only `a` has one here; the two channels may deliver in any order).
    expect(log[0]).toBe('attach');
    expect(log.slice(1).sort()).toEqual(['echo one attached', 'echo two not attached']);
    await deferred.start();
    expect(starts()).toBe(1);
  });

  it('keeps the order of calls to one worker', async () => {
    const { log, deferred } = setUp();
    await Promise.all(['1', '2', '3'].map((s) => deferred.workers.a.remote.echo(s)));
    expect(log.filter((l) => l.startsWith('echo'))).toEqual(['echo 1 attached', 'echo 2 attached', 'echo 3 attached']);
  });

  it('gives listeners added before the start every event, and stops after unsubscribe', async () => {
    const { deferred } = setUp();
    const ticks: number[] = [];
    const off = deferred.workers.a.on('tick', (n) => ticks.push(n as number));
    await deferred.workers.a.remote.echo('abc');
    await new Promise((r) => setTimeout(r, 10));
    expect(ticks).toEqual([3]);
    off();
    await deferred.workers.a.remote.echo('abcd');
    await new Promise((r) => setTimeout(r, 10));
    expect(ticks).toEqual([3]);
    // A listener added after the start goes to the real connection at once.
    deferred.workers.a.on('tick', (n) => ticks.push(n as number));
    await deferred.workers.a.remote.echo('ab');
    await new Promise((r) => setTimeout(r, 10));
    expect(ticks).toEqual([3, 2]);
  });

  it('is not a thenable (awaiting `remote` does not call the worker)', async () => {
    const { deferred, starts } = setUp();
    expect(await Promise.resolve(deferred.workers.a.remote)).toBe(deferred.workers.a.remote);
    expect(starts()).toBe(0);
  });

  it('rejects the calls of a stand-in closed before its worker started with RPC_CLOSED, and closes it once they start', async () => {
    const { deferred } = setUp();
    const heard: string[] = [];
    deferred.workers.b.onClose((reason) => heard.push(reason.code));
    deferred.workers.b.close();
    expect(heard).toEqual(['RPC_CLOSED']);
    expect(deferred.workers.b.closed).toBe(true);
    await expect(deferred.workers.b.remote.echo('x')).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    expect(deferred.started).toBe(false);
    await expect(deferred.workers.a.remote.echo('y')).resolves.toBe('y');
    expect(deferred.workers.b.closed).toBe(true);
  });

  it('runs a start that threw only once, and rejects every call with its error', async () => {
    let runs = 0;
    const deferred = deferWorkers<{ a: Rpc<EchoApi, EchoEvents> }>(['a'], () => {
      runs++;
      throw new Error('no workers here');
    });
    await expect(deferred.workers.a.remote.echo('x')).rejects.toThrow('no workers here');
    await expect(deferred.start()).rejects.toThrow('no workers here');
    expect(runs).toBe(1);
    expect(deferred.started).toBe(false);
  });
});
