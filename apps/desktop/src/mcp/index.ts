/**
 * The MCP relay (FR-AI-35 to FR-AI-40, D-34): this program started by the user's AI tool (Claude Code, Claude Desktop,
 * Cursor, …) with `--mcp`. It speaks MCP to the tool over stdio (`server.ts`) and forwards every request to the running
 * app's host (`host/mcp-hub.ts`) over the private pipe announced in `<userData>/mcp/endpoint.json`; tools run in the app
 * window that has the repository open, so the agent's edits are written like the user's and marked with its name
 * (D-36).
 *
 * - Until the app runs, the server offers no tools and its instructions say to open GitEdit.md; it watches for the
 *   app and announces the tools (`tools/list_changed`) once a repository is offered, and drops them when it quits.
 * - Lightweight: no window, no GPU, its own Chromium profile folder, so it never touches the app's.
 */
import { createConnection, Socket, type Socket as NetSocket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { app } from 'electron';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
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
import { createRelayServer, type RelayHub, type RelayRequest, type RelayServer, type Reply } from './server';

const EMPTY: McpCatalog = { appVersion: '', repositories: [] };
const RECONNECT_MS = 2000;

/** The connection to the app (null while it does not run). */
class Hub implements RelayHub {
  #socket: NetSocket | null = null;
  #catalog: McpCatalog = EMPTY;
  #ready = false;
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

  /** Waits (briefly) for the first connection attempt, so the instructions can name the repositories. */
  async settle(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (!this.#ready && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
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
      if (this.#socket === socket || this.#socket === null) this.#lost();
    });
  }
}

/** Runs the relay until the AI tool closes its end of stdio. */
export async function runMcpRelay(): Promise<void> {
  // Everything on stdout belongs to MCP.
  console.log = (...args: unknown[]) => console.error(...args);
  const userDataDir = app.getPath('userData');
  // Its own Chromium profile, so the relay never locks or changes the app's.
  app.setPath('userData', join(userDataDir, 'mcp-relay'));
  app.setPath('sessionData', join(userDataDir, 'mcp-relay'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('in-process-gpu');
  try {
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
  } catch {
    // older macOS: the dock icon may show briefly
  }

  const hub = new Hub(userDataDir);
  hub.start();
  await hub.settle(1500);

  /** The MCP servers serving this connection (one per protocol era the SDK pins; the catalog updates all). */
  const live = new Set<RelayServer>();
  hub.onCatalog = (c) => {
    for (const s of live) s.apply(c);
  };
  hub.onResourcesChanged = () => {
    for (const s of live) s.resourcesChanged();
  };
  const createServer = () => {
    const entry = createRelayServer(hub, { version: app.getVersion() });
    live.add(entry);
    const close = entry.server.server.onclose;
    entry.server.server.onclose = () => {
      live.delete(entry);
      close?.();
    };
    return entry.server;
  };

  // stdin: Electron's main process has no usable `process.stdin` on Windows; read fd 0 directly.
  const stdin = process.platform === 'win32' ? new Socket({ fd: 0, readable: true, writable: false }) : process.stdin;
  // Both protocol eras (the `initialize` handshake and the stateless revision): the SDK pins one server per connection.
  const handle = serveStdio(() => createServer(), {
    transport: new StdioServerTransport(stdin, process.stdout),
    onerror: (err) => console.error('[mcp]', err.message),
  });
  let exiting = false;
  const exit = () => {
    if (exiting) return;
    exiting = true;
    hub.stop();
    void handle.close().finally(() => app.exit(0));
  };
  stdin.on('end', exit);
  stdin.on('close', exit);
  process.stdout.on('error', exit);
}
