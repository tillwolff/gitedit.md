/**
 * The relay's connection to the running app's host (`host/mcp-hub.ts`), over the private pipe announced in
 * `<userData>/mcp/endpoint.json` (FR-AI-35, D-34). Node only, no Electron, so tests run it in memory.
 */
import { createConnection, type Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import {
  endpointFile,
  lineReader,
  MCP_WIRE_VERSION,
  proofOf,
  sameProof,
  type HubMessage,
  type McpCatalog,
  type McpEndpointFile,
  type RelayMessage,
} from '../host/mcp-protocol';
import type { RelayHub, RelayRequest, Reply } from './server';

const EMPTY: McpCatalog = { appVersion: '', repositories: [] };
const RECONNECT_MS = 2000;
/**
 * Longest wait for the first connection attempt before the relay answers `initialize` ({@link Hub.settle}). The
 * handshake with a running app takes milliseconds, a busy machine more than a second (it was 1.5 s), and the host drops
 * a peer that has not authenticated within 5 s (host/mcp-hub.ts). Without a running app the wait ends at once.
 */
export const SETTLE_MS = 6000;

/** The connection to the app (null while it does not run). */
export class Hub implements RelayHub {
  #socket: Socket | null = null;
  #catalog: McpCatalog = EMPTY;
  #ready = false;
  /** Whether the first connection attempt has ended: connected, or found no app (no endpoint file, a pipe that refuses). */
  #attempted = false;
  #pending = new Map<string, { resolve: (r: Reply) => void; progress: (message: string) => void }>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #client: { name: string; version: string } | null = null;
  #stopped = false;
  onCatalog: (c: McpCatalog) => void = () => {};
  /** The windows the client may list pages of changed (the hub's `resources-changed`). */
  onResourcesChanged: () => void = () => {};

  constructor(private readonly userDataDir: string) {}

  get catalog(): McpCatalog {
    return this.#catalog;
  }

  start(): void {
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#socket?.destroy();
  }

  setClient(name: string, version: string): void {
    if (this.#client?.name === name && this.#client.version === version) return;
    this.#client = { name, version };
    if (this.#ready) this.#send({ t: 'client', name, version });
  }

  /**
   * Waits for the first connection attempt to end, at most `maxMs`, so the instructions can name the repositories.
   * Without a running app it ends at once (no endpoint file, or a pipe nobody listens on); with one it lasts as long
   * as the handshake, which a busy machine can stretch past a second (Beta PR 172: the packaged macOS app on CI).
   */
  async settle(maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    while (!this.#ready && !this.#attempted && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  }

  request(m: RelayRequest, o: { readonly signal: AbortSignal; readonly progress: (message: string) => void }): Promise<Reply> {
    if (!this.#ready) return Promise.resolve({ t: 'error', message: 'GitEdit.md is not running. Ask the user to open it, then try again.' });
    const id = randomBytes(8).toString('hex');
    return new Promise<Reply>((resolve) => {
      const done = (r: Reply) => {
        o.signal.removeEventListener('abort', onAbort);
        this.#pending.delete(id);
        resolve(r);
      };
      const onAbort = () => {
        this.#send({ t: 'cancel', id });
        done({ t: 'error', message: 'Cancelled.' });
      };
      o.signal.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, { resolve: done, progress: o.progress });
      this.#send({ ...m, id } as RelayMessage);
    });
  }

  #send(m: RelayMessage): void {
    if (this.#socket && !this.#socket.destroyed) this.#socket.write(`${JSON.stringify(m)}\n`);
  }

  #retry(): void {
    if (this.#stopped || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#connect();
    }, RECONNECT_MS);
  }

  #lost(): void {
    const had = this.#ready;
    this.#ready = false;
    this.#socket = null;
    for (const p of this.#pending.values()) p.resolve({ t: 'error', message: 'GitEdit.md quit before it answered.' });
    this.#pending.clear();
    if (had || this.#catalog !== EMPTY) {
      this.#catalog = EMPTY;
      this.onCatalog(EMPTY);
    }
    this.#retry();
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let ep: McpEndpointFile;
    try {
      ep = JSON.parse(await readFile(endpointFile(this.userDataDir), 'utf8')) as McpEndpointFile;
      if (ep.v !== 1 || typeof ep.pipe !== 'string' || !/^[0-9a-f]{64}$/.test(ep.token)) throw new Error('bad endpoint');
    } catch {
      this.#attempted = true;
      return this.#retry();
    }
    const nonce = randomBytes(16).toString('hex');
    const socket: Socket = createConnection(ep.pipe);
    this.#socket = socket;
    socket.setEncoding('utf8');
    let hostNonce: string | null = null;
    const read = lineReader(
      (value) => {
        const m = value as HubMessage;
        if (!this.#ready) {
          if (m.t === 'hello' && m.v === MCP_WIRE_VERSION && typeof m.nonce === 'string') {
            hostNonce = m.nonce;
            this.#send({ t: 'auth', nonce, proof: proofOf(ep.token, 'relay', nonce, m.nonce) });
          } else if (m.t === 'ready' && hostNonce && sameProof(m.proof, proofOf(ep.token, 'host', hostNonce, nonce))) {
            this.#ready = true;
            this.#attempted = true;
            if (this.#client) this.#send({ t: 'client', ...this.#client });
            this.#catalog = m.catalog;
            this.onCatalog(m.catalog);
          } else socket.destroy();
          return;
        }
        if (m.t === 'catalog') {
          this.#catalog = m.catalog;
          this.onCatalog(m.catalog);
        } else if (m.t === 'resources-changed') this.onResourcesChanged();
        else if (m.t === 'progress') this.#pending.get(m.id)?.progress(m.message);
        else if (m.t === 'result' || m.t === 'resources' || m.t === 'resource' || m.t === 'error') {
          const p = this.#pending.get(m.id);
          if (p) p.resolve(m as Reply);
        }
      },
      () => socket.destroy(),
    );
    socket.on('data', read);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.#attempted = true;
      if (this.#socket === socket || this.#socket === null) this.#lost();
    });
  }
}
