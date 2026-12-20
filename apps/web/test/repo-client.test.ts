import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRpc, fromMessagePort } from '@gitedit/rpc';
import type { LocalDirectoryHandle } from '@gitedit/platform-web';
import { ACCOUNTS_CONNECT, REPO_CONNECT, REPO_LOCAL_FOLDER, REPO_SESSION } from '../src/repo/protocol';

/**
 * The page's side of the repo worker (`src/repo/client.ts`, D-60, #188): what it tells the worker first, the
 * connections it hands out, and that nothing waits for ever once the worker failed to start or was stopped.
 */

vi.mock('../src/repo/repo.worker.ts?worker&url', () => ({ default: '/assets/repo.worker-abc.js' }));
// Every `new Worker()` URL goes through the Trusted Types policy (AGENTS.md); the stand-in marks what passed it.
vi.mock('@gitedit/app', () => ({ trustedWorkerUrl: (url: string) => `trusted:${url}` }));

const { startRepoWorker, WEB_GIT_HOSTS } = await import('../src/repo/client');

interface Posted {
  readonly message: { readonly type: string; readonly [k: string]: unknown };
  readonly transfer: readonly Transferable[];
}

/** A stand-in `Worker`: records what the page posts; `serve` answers connections like the repo worker would. */
class FakeWorker extends EventTarget {
  static last: FakeWorker | null = null;
  readonly posted: Posted[] = [];
  readonly servers: { emit(event: string, payload: unknown): void }[] = [];
  terminated = false;
  readonly signedOut: string[] = [];
  /** Whether a shared folder is taken (`true`), refused (`false`) or never answered (`null`). */
  takeFolders: boolean | null = true;
  constructor(
    readonly url: string,
    readonly options: WorkerOptions,
  ) {
    super();
    FakeWorker.last = this;
  }
  postMessage(message: Posted['message'], transfer: Transferable[] = []): void {
    this.posted.push({ message, transfer });
    const port = transfer[0] as MessagePort | undefined;
    if (!port) return;
    if (message.type === REPO_CONNECT)
      this.servers.push(
        createRpc(fromMessagePort(port), { dictionaryList: async () => [{ lang: 'en-US' }], never: () => new Promise(() => {}) }, { name: 'worker' }),
      );
    if (message.type === ACCOUNTS_CONNECT)
      this.servers.push(
        createRpc(
          fromMessagePort(port),
          {
            status: async (provider: string) => ({ provider, state: 'signed-out' }),
            signIn: async (provider: string, o: unknown) => ({ provider, o }),
            signOut: async (provider: string) => void this.signedOut.push(provider),
            setStaySignedIn: async () => undefined,
          },
          { name: 'worker-accounts' },
        ),
      );
    if (message.type === REPO_LOCAL_FOLDER) {
      port.addEventListener('message', () => {
        if (this.takeFolders !== null) port.postMessage({ ok: this.takeFolders });
      });
      port.start();
    }
  }
  terminate(): void {
    this.terminated = true;
  }
}

const opened: { terminate(): void }[] = [];
function start(o?: Parameters<typeof startRepoWorker>[0]) {
  vi.stubGlobal('Worker', FakeWorker);
  const repo = startRepoWorker(o);
  opened.push(repo);
  return { repo, worker: FakeWorker.last! };
}

afterEach(() => {
  for (const r of opened.splice(0)) r.terminate();
  vi.unstubAllGlobals();
});

const folder = (id: string) => ({ id, name: 'Handbook', handle: { kind: 'directory', name: 'Handbook' } as unknown as LocalDirectoryHandle });

describe("the page's side of the repo worker (D-60, #188)", () => {
  it('starts one module worker through the Trusted Types policy and tells it about the browser session first', () => {
    const { worker } = start();
    expect(worker.url).toBe('trusted:/assets/repo.worker-abc.js');
    expect(worker.options).toEqual({ type: 'module', name: 'repo' });
    // Without a session the tab counts as continuing (a reload keeps what "stay signed in" kept).
    expect(worker.posted.map((p) => p.message)).toEqual([{ type: REPO_SESSION, continuing: true, startedAt: null }]);

    const demo = start({ name: 'demo:x', session: { continuing: false, startedAt: 1234 } as never }).worker;
    expect(demo.options.name).toBe('demo:x');
    expect(demo.posted[0]?.message).toEqual({ type: REPO_SESSION, continuing: false, startedAt: 1234 });
  });

  it('connects the page and hands ports to other workers, each over its own channel', async () => {
    const { repo, worker } = start();
    const rpc = repo.connect();
    expect(await (rpc.remote as unknown as { dictionaryList(): Promise<unknown> }).dictionaryList()).toEqual([{ lang: 'en-US' }]);
    const port = repo.port();
    expect(port).toBeInstanceOf(MessagePort);
    port.close();
    const connects = worker.posted.filter((p) => p.message.type === REPO_CONNECT);
    expect(connects).toHaveLength(2);
    expect(connects.every((p) => p.transfer.length === 1)).toBe(true);
  });

  it("connects the page's sign-in to the worker's accounts, which keep the tokens", async () => {
    const { repo, worker } = start();
    const accounts = repo.accounts();
    expect(accounts.hosts).toBe(WEB_GIT_HOSTS);
    expect(WEB_GIT_HOSTS).toEqual(['gitlab', 'bitbucket', 'azure', 'codeberg']);
    expect(await accounts.status('github' as never)).toEqual({ provider: 'github', state: 'signed-out' });
    await accounts.setStaySignedIn!(true);
    expect(await accounts.signIn!('gitlab' as never, { token: 'glpat-x' } as never)).toEqual({ provider: 'gitlab', o: { token: 'glpat-x' } });
    await accounts.signOut!('gitlab' as never);
    expect(worker.signedOut).toEqual(['gitlab']);
    const changes: unknown[] = [];
    accounts.onChange!((c) => changes.push(c));
    worker.servers.at(-1)!.emit('account-changed', { provider: 'gitlab' });
    await vi.waitFor(() => expect(changes).toEqual([{ provider: 'gitlab' }]));
    expect(worker.posted.filter((p) => p.message.type === ACCOUNTS_CONNECT)).toHaveLength(1);
  });

  it('hands a picked folder to the worker and says when the worker could not take it', async () => {
    const { repo, worker } = start();
    await expect(repo.shareLocalFolder(folder('0123456789abcdef'))).resolves.toBeUndefined();
    expect(worker.posted.at(-1)?.message).toEqual({ type: REPO_LOCAL_FOLDER, id: '0123456789abcdef', name: 'Handbook' });
    worker.takeFolders = false;
    await expect(repo.shareLocalFolder(folder('0123456789abcdee'))).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('a worker that failed to start fails the calls and the folder in flight, and every later folder at once', async () => {
    const { repo, worker } = start();
    worker.takeFolders = null;
    const rpc = repo.connect();
    const call = (rpc.remote as unknown as { never(): Promise<unknown> }).never();
    const accounts = repo.accounts();
    const sharing = repo.shareLocalFolder(folder('0123456789abcdef'));
    worker.dispatchEvent(new Event('error'));
    await expect(call).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    await expect(sharing).rejects.toMatchObject({ code: 'RPC_CLOSED', message: 'The browser storage for repositories could not be opened.' });
    await expect(accounts.status('github' as never)).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    const later = worker.posted.length;
    await expect(repo.shareLocalFolder(folder('0123456789abcdee'))).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    expect(worker.posted).toHaveLength(later);
  });

  it('terminate closes every connection, fails what waits, and stops the worker', async () => {
    const { repo, worker } = start();
    worker.takeFolders = null;
    const call = (repo.connect().remote as unknown as { never(): Promise<unknown> }).never();
    const sharing = repo.shareLocalFolder(folder('0123456789abcdef'));
    repo.terminate();
    expect(worker.terminated).toBe(true);
    await expect(call).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    await expect(sharing).rejects.toMatchObject({ code: 'RPC_CLOSED', message: 'The repo worker was stopped.' });
  });

  it('forgets a connection the page closed, so a later failure does not touch it', async () => {
    const { repo, worker } = start();
    // The connection is an `Rpc` (`AppHostClient` shows the page only its remote).
    const rpc = repo.connect() as unknown as { onClose(l: () => void): void; close(): void };
    const onClose = vi.fn();
    rpc.onClose(onClose);
    rpc.close();
    expect(onClose).toHaveBeenCalledOnce();
    worker.dispatchEvent(new Event('error'));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
