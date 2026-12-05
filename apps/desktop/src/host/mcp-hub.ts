import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  endpointFile,
  lineReader,
  MCP_WIRE_VERSION,
  pageUri,
  parsePageUri,
  proofOf,
  sameProof,
  type HubMessage,
  type McpCatalog,
  type McpCatalogRepository,
  type McpEndpointFile,
  type McpToolContent,
  type RelayMessage,
} from './mcp-protocol';

/**
 * The MCP hub in the host process (FR-AI-35 to FR-AI-37, D-34): the server end of the relays' connection. It knows
 * what every window offers (published by the window's AI service), asks the window to allow a new client, and routes
 * each request of a relay to the window that has the repository open. The protocol itself (MCP over stdio) runs in
 * the relay; tools run in the window (its renderer has the edit sessions, the marks and the undo history).
 *
 * - A tool call names a repository (folder or name) or, with exactly one repository offered, goes to that one;
 *   several and none named is an error that lists them (FR-AI-37). A repository that is not open is refused.
 * - `resources/list` asks every window that allowed the client and merges their pages (each window checks its own
 *   access); `resources/read` goes to the window the page's address names. A page is addressed by its repository's
 *   name, or by the folder when an earlier window has a repository of the same name (two clones of one origin).
 * - A client the window has not allowed yet triggers the "Allow …?" dialog there; the call waits (with progress
 *   notifications) for up to 45 seconds, then fails with a message to try again once allowed (FR-AI-36).
 * - Disconnect (status bar, or removing the client's approval) shuts this relay out of that repository until the tool
 *   connects again, also when the window shows another repository in between or closes, and takes back an "Allow …?"
 *   still open for it.
 * - The relays hear about the catalog (repositories and access, never the approvals) only when it changed, and a relay
 *   hears `resources-changed` when the windows its client may list changed since it last listed (Allow, disconnect).
 *
 * The access checks are layered on purpose (defence in depth): the relay offers only the tools the catalog allows, the
 * hub routes only to windows that offer the repository and allowed the client, the window checks its settings and the
 * approval again, and `runTool` checks the access level and the scope of every path.
 */

/** What a window offers (its AI service's `McpWindowState`; `approvals` are the allowed client names). */
export interface HubWindowState {
  readonly repository: { readonly name: string; readonly absPath: string; readonly docsRoots: readonly string[] };
  readonly access: 'off' | 'read' | 'edit';
  readonly wholeRepository: boolean;
  readonly approvals: readonly string[];
}

/** A request for one window (its AI service's `McpRequest`). */
export type HubRequest =
  | { readonly kind: 'tool'; readonly client: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly kind: 'resources'; readonly client: string }
  | { readonly kind: 'resource'; readonly client: string; readonly path: string };

/** The window's answer (its AI service's `McpResponse`, image blocks as `mediaType` + `data`). */
export type HubResponse =
  | {
      readonly kind: 'tool';
      readonly content: readonly (
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image'; readonly mediaType: string; readonly data: string }
      )[];
      readonly isError: boolean;
    }
  | { readonly kind: 'resources'; readonly resources: readonly { readonly path: string; readonly title: string; readonly description: string | null }[] }
  | { readonly kind: 'resource'; readonly path: string; readonly text: string };

export type HubWindowEvent =
  | { readonly type: 'clients'; readonly clients: readonly { readonly name: string; readonly since: string }[] }
  | { readonly type: 'approval-request'; readonly id: string; readonly client: string }
  | { readonly type: 'approval-cancelled'; readonly id: string };

export interface McpHubOptions {
  readonly userDataDir: string;
  readonly appVersion: string;
  /** Sends an event to a window connection. */
  readonly toWindow: {
    event(connId: number, event: HubWindowEvent): void;
    request(connId: number, requestId: string, request: HubRequest): void;
    cancel(connId: number, requestId: string): void;
  };
  readonly log?: (message: string, err?: unknown) => void;
  /** How long a call waits for the user to allow the client. Default 45 s (MCP clients time out at 60 s). */
  readonly approvalWaitMs?: number;
  /** Socket path (tests). Default: a random named pipe (Windows) or a socket in a private folder. */
  readonly pipe?: string;
}

export interface McpHub {
  start(): Promise<void>;
  publish(connId: number, state: HubWindowState | null): void;
  answer(connId: number, id: string, allow: boolean): void;
  disconnect(connId: number, client: string): void;
  respond(connId: number, requestId: string, outcome: { readonly ok: HubResponse } | { readonly error: string }): void;
  /** A window connection closed. */
  dropWindow(connId: number): void;
  /** Endpoint and token as written (tests). */
  readonly endpoint: McpEndpointFile | null;
  dispose(): Promise<void>;
}

interface Window {
  readonly connId: number;
  state: HubWindowState | null;
}

/** A call or read the relay cancelled while it waited for "Allow …?". */
const CANCELLED = Symbol('cancelled');

interface Session {
  readonly id: number;
  readonly socket: Socket;
  readonly since: string;
  readonly nonce: string;
  authed: boolean;
  client: { name: string; version: string } | null;
  /** Windows that allowed this client during the session (before their next publish lists it). */
  readonly allowed: Set<number>;
  readonly denied: Set<number>;
  /**
   * Repository folders (`folderKey`) the user disconnected this client from: they stay shut for the session, also when
   * their window shows another repository and comes back, or closes and opens again (FR-AI-36).
   */
  readonly blocked: Set<string>;
  /** Open approval requests per window. */
  readonly asking: Map<number, { readonly id: string; readonly waiters: ((allowed: boolean) => void)[] }>;
  /** Window requests in flight: window request id → the relay's id (a gathered list has one per window). */
  readonly calls: Map<string, { readonly relayId: string; readonly connId: number }>;
  /** Calls and reads waiting for "Allow …?" (relay ids): a cancel meanwhile takes one out, and it is not forwarded. */
  readonly admitting: Set<string>;
  /** The windows the client may list pages of, as of its last `resources/list` or `resources-changed` (`null`: not listed yet). */
  listed: string | null;
}

type PageResource = Extract<HubMessage, { t: 'resources' }>['resources'][number];

/** A `resources/list` asked of several windows: answered once each of them answered or dropped out. */
interface Gather {
  readonly session: Session;
  readonly relayId: string;
  /** Each window's pages, in the order the windows were asked. */
  readonly parts: (readonly PageResource[])[];
  waiting: number;
}

interface Pending {
  readonly session: Session;
  readonly relayId: string;
  readonly connId: number;
  readonly repository: string;
  /** How the window's pages are addressed ({@link pageUri}): the repository's name or, when that is ambiguous, its folder. */
  readonly address: string;
  /** The list this request is one window's part of. */
  readonly gather: { readonly into: Gather; readonly part: number } | null;
}

export function createMcpHub(o: McpHubOptions): McpHub {
  const log = o.log ?? (() => {});
  const windows = new Map<number, Window>();
  const sessions = new Map<number, Session>();
  const pending = new Map<string, Pending>();
  const approvalWaitMs = o.approvalWaitMs ?? 45_000;
  let server: Server | null = null;
  let endpoint: McpEndpointFile | null = null;
  let socketDir: string | null = null;
  let sessionSeq = 0;
  let disposed = false;
  const id = () => randomBytes(9).toString('hex');

  const offering = (): Window[] => [...windows.values()].filter((w) => w.state !== null && w.state.access !== 'off');
  const catalog = (): McpCatalog => ({
    appVersion: o.appVersion,
    repositories: offering().map((w): McpCatalogRepository => ({
      name: w.state!.repository.name,
      absPath: w.state!.repository.absPath,
      docsRoots: w.state!.repository.docsRoots,
      access: w.state!.access as 'read' | 'edit',
      wholeRepository: w.state!.wholeRepository,
    })),
  });
  const send = (s: Session, m: HubMessage) => {
    if (!s.socket.destroyed) s.socket.write(`${JSON.stringify(m)}\n`);
  };
  /** The catalog last sent to the relays: windows publish often (approvals, clients), the catalog changes rarely. */
  let lastCatalog = JSON.stringify(catalog());
  const broadcastCatalog = () => {
    const c = catalog();
    const sig = JSON.stringify(c);
    if (sig === lastCatalog) return;
    lastCatalog = sig;
    for (const s of sessions.values()) if (s.authed) send(s, { t: 'catalog', catalog: c });
  };

  /** A repository folder as a key: separators and a trailing one ignored, and letter case on Windows and macOS. */
  const folderKey = (p: string) => {
    const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
  };
  const sameFolder = (a: string, b: string) => folderKey(a) === folderKey(b);
  /** The user disconnected `s`'s client from the repository `w` shows. */
  const isBlocked = (s: Session, w: Window) => w.state !== null && s.blocked.has(folderKey(w.state.repository.absPath));

  const isAllowed = (s: Session, w: Window) =>
    !isBlocked(s, w) && (s.allowed.has(w.connId) || (!!s.client && (w.state?.approvals.includes(s.client.name) ?? false)));

  /** The windows whose pages `s`'s client may list (FR-AI-40), and that set as a key. */
  const listable = (s: Session) => offering().filter((w) => isAllowed(s, w));
  const listedKey = (list: readonly Window[]) => list.map((w) => w.connId).join();
  /**
   * Tells each relay whose client listed pages when the windows it may list changed since (an Allow, an approval in
   * Settings, a disconnect, a window that closed), so the client lists again: approvals are not in the catalog.
   */
  const announceResources = () => {
    for (const s of sessions.values()) {
      if (s.listed === null) continue;
      const key = listedKey(listable(s));
      if (key === s.listed) continue;
      s.listed = key;
      send(s, { t: 'resources-changed' });
    }
  };

  /** Which clients each window sees connected (status bar, Settings). */
  const emitClients = (only?: number) => {
    for (const w of windows.values()) {
      if (only !== undefined && w.connId !== only) continue;
      const clients: { name: string; since: string }[] = [];
      if (w.state && w.state.access !== 'off')
        for (const s of sessions.values())
          if (s.authed && s.client && isAllowed(s, w) && !clients.some((c) => c.name === s.client!.name)) clients.push({ name: s.client.name, since: s.since });
      o.toWindow.event(w.connId, { type: 'clients', clients });
    }
  };

  /**
   * Takes back `s`'s open "Allow …?" in window `connId` (`tell`: the window still exists); its waiting calls get
   * `allowed` (`true` when the window approved the client another way: an Allow for another session, or Settings).
   */
  const cancelAsk = (s: Session, connId: number, tell: boolean, allowed = false) => {
    const ask = s.asking.get(connId);
    if (!ask) return;
    s.asking.delete(connId);
    if (tell) o.toWindow.event(connId, { type: 'approval-cancelled', id: ask.id });
    for (const done of ask.waiters.splice(0)) done(allowed);
  };

  /** Asks `w` to allow `s`'s client (once per session and window); resolves with the answer, or `false` on time-out. */
  const askApproval = (s: Session, w: Window, wait: boolean): Promise<boolean> => {
    if (!s.client) return Promise.resolve(false);
    let ask = s.asking.get(w.connId);
    if (!ask) {
      ask = { id: id(), waiters: [] };
      s.asking.set(w.connId, ask);
      o.toWindow.event(w.connId, { type: 'approval-request', id: ask.id, client: s.client.name });
    }
    if (!wait) return Promise.resolve(false);
    const a = ask;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        a.waiters.splice(a.waiters.indexOf(done), 1);
        resolve(false);
      }, approvalWaitMs);
      const done = (allowed: boolean) => {
        clearTimeout(timer);
        resolve(allowed);
      };
      a.waiters.push(done);
    });
  };

  /** The window for a call's `repository` argument (FR-AI-37), or the message that says why there is none. */
  const route = (repository: unknown): Window | string => {
    const list = offering();
    const names = () => list.map((w) => `${w.state!.repository.name} (${w.state!.repository.absPath})`).join(', ');
    if (typeof repository === 'string' && repository.trim()) {
      const r = repository.trim();
      const w = list.find((x) => sameFolder(x.state!.repository.absPath, r)) ?? list.find((x) => x.state!.repository.name === r);
      if (w) return w;
      return list.length
        ? `GitEdit.md does not offer the repository "${r}". It offers: ${names()}. A repository must be open in GitEdit.md, with AI tools allowed in Settings › AI.`
        : 'GitEdit.md offers no repository to AI tools right now. The user can open one and allow AI tools in Settings › AI.';
    }
    if (list.length === 1) return list[0]!;
    if (list.length === 0) return 'GitEdit.md offers no repository to AI tools right now. The user can open one and allow AI tools in Settings › AI.';
    return `Several repositories are open in GitEdit.md: ${names()}. Name one with the "repository" argument (its folder or name).`;
  };

  /** Checks the client may use `w`, asking the user first when needed; the error text otherwise. */
  const admit = async (s: Session, w: Window, relayId: string): Promise<string | null> => {
    const repo = w.state!.repository.name;
    const client = s.client?.name ?? 'This AI tool';
    const disconnected = `The user disconnected ${client} from ${repo} in GitEdit.md. Start a new session of the tool to connect again.`;
    if (isBlocked(s, w)) return disconnected;
    if (isAllowed(s, w)) return null;
    if (s.denied.has(w.connId)) return `The user did not allow ${client} to work in ${repo}.`;
    send(s, { t: 'progress', id: relayId, message: `Waiting for the user to allow ${client} in GitEdit.md…` });
    const ticker = setInterval(() => send(s, { t: 'progress', id: relayId, message: `Waiting for the user to allow ${client} in GitEdit.md…` }), 10_000);
    try {
      const allowed = await askApproval(s, w, true);
      // Disconnected while it waited (the request was taken back).
      if (isBlocked(s, w)) return disconnected;
      if (allowed) return windows.get(w.connId) === w ? null : `${repo} was closed in GitEdit.md.`;
      return s.denied.has(w.connId)
        ? `The user did not allow ${client} to work in ${repo}.`
        : `The user has not allowed ${client} in GitEdit.md yet. Ask them to press Allow, then try again.`;
    } finally {
      clearInterval(ticker);
    }
  };

  /**
   * How `w`'s pages are addressed (FR-AI-40): by its repository's name, which `route` resolves to the first window with
   * that name, or by its folder when an earlier window has a repository of the same name (two clones of one origin), so
   * every address listed reads from the window that listed it.
   */
  const addressOf = (w: Window): string => {
    const { name, absPath } = w.state!.repository;
    return offering().find((x) => x.state!.repository.name === name) === w ? name : absPath;
  };

  const forward = (s: Session, relayId: string, w: Window, request: HubRequest, gather: Pending['gather'] = null) => {
    const requestId = id();
    pending.set(requestId, { session: s, relayId, connId: w.connId, repository: w.state!.repository.name, address: addressOf(w), gather });
    s.calls.set(requestId, { relayId, connId: w.connId });
    o.toWindow.request(w.connId, requestId, request);
  };

  const fail = (s: Session, relayId: string, message: string) => send(s, { t: 'error', id: relayId, message });

  /** Ends a window request (answered, cancelled, or its window or client went away) and returns what it was. */
  const settle = (requestId: string): Pending | null => {
    const p = pending.get(requestId);
    if (!p) return null;
    pending.delete(requestId);
    p.session.calls.delete(requestId);
    return p;
  };

  /** One window's part of a gathered list (`null`: it failed or dropped out); the merged list goes when all are in. */
  const gathered = (g: NonNullable<Pending['gather']>, resources: readonly PageResource[] | null) => {
    if (resources) g.into.parts[g.part] = resources;
    if (--g.into.waiting === 0) send(g.into.session, { t: 'resources', id: g.into.relayId, resources: g.into.parts.flat() });
  };

  /** A window request that ends without an answer: a gathered list goes on without it, a call fails with `message`. */
  const drop = (p: Pending, message: string) => {
    if (p.gather) gathered(p.gather, null);
    else fail(p.session, p.relayId, message);
  };

  /**
   * {@link admit} for a call or read, which the relay may cancel (or whose session may end) while it waits for "Allow
   * …?": then it is {@link CANCELLED} and is not forwarded.
   */
  const admitted = async (s: Session, w: Window, relayId: string): Promise<string | null | typeof CANCELLED> => {
    s.admitting.add(relayId);
    const refused = await admit(s, w, relayId);
    const wanted = s.admitting.delete(relayId) && sessions.get(s.id) === s;
    return wanted ? refused : CANCELLED;
  };

  async function onMessage(s: Session, m: RelayMessage): Promise<void> {
    if (!s.authed) {
      if (m.t !== 'auth' || typeof m.nonce !== 'string' || typeof m.proof !== 'string' || !endpoint) {
        s.socket.destroy();
        return;
      }
      if (!sameProof(m.proof, proofOf(endpoint.token, 'relay', m.nonce, s.nonce))) {
        log('an MCP relay failed to authenticate');
        s.socket.destroy();
        return;
      }
      s.authed = true;
      send(s, { t: 'ready', proof: proofOf(endpoint.token, 'host', s.nonce, m.nonce), catalog: catalog() });
      return;
    }
    switch (m.t) {
      case 'client': {
        if (typeof m.name !== 'string' || !m.name.trim()) return;
        s.client = { name: m.name.trim().slice(0, 80), version: String(m.version ?? '').slice(0, 40) };
        // FR-AI-36: the first connection asks every window that offers its repository.
        for (const w of offering()) if (!isAllowed(s, w) && !s.denied.has(w.connId)) void askApproval(s, w, false);
        emitClients();
        return;
      }
      case 'call': {
        if (typeof m.id !== 'string' || typeof m.tool !== 'string' || typeof m.args !== 'object' || m.args === null) return;
        const { repository, ...input } = m.args as Record<string, unknown>;
        const w = route(repository);
        if (typeof w === 'string') return fail(s, m.id, w);
        const refused = await admitted(s, w, m.id);
        if (refused === CANCELLED) return;
        if (refused) return fail(s, m.id, refused);
        return forward(s, m.id, w, { kind: 'tool', client: s.client?.name ?? 'AI tool', name: m.tool, input });
      }
      case 'list': {
        if (typeof m.id !== 'string') return;
        const list = listable(s);
        s.listed = listedKey(list);
        if (list.length === 0) return send(s, { t: 'resources', id: m.id, resources: [] });
        // Every window that allowed the client lists its own pages (with its own checks); each page is addressed with
        // its repository (`addressOf`), and the relay gets one merged list.
        const into: Gather = { session: s, relayId: m.id, parts: list.map(() => []), waiting: list.length };
        list.forEach((w, part) => forward(s, m.id, w, { kind: 'resources', client: s.client?.name ?? 'AI tool' }, { into, part }));
        return;
      }
      case 'read': {
        if (typeof m.id !== 'string' || typeof m.uri !== 'string') return;
        const parsed = parsePageUri(m.uri);
        if (!parsed) return fail(s, m.id, `Unknown resource ${m.uri}.`);
        const w = route(parsed.repository);
        if (typeof w === 'string') return fail(s, m.id, w);
        const refused = await admitted(s, w, m.id);
        if (refused === CANCELLED) return;
        if (refused) return fail(s, m.id, refused);
        return forward(s, m.id, w, { kind: 'resource', client: s.client?.name ?? 'AI tool', path: parsed.path });
      }
      case 'cancel': {
        // A call still waiting for "Allow …?" is not run once it is allowed.
        if (typeof m.id === 'string') s.admitting.delete(m.id);
        // The relay answered its client already: the window requests just stop.
        for (const [requestId, c] of s.calls) {
          if (c.relayId !== m.id) continue;
          settle(requestId);
          o.toWindow.cancel(c.connId, requestId);
        }
        return;
      }
      default:
        return;
    }
  }

  const closeSession = (s: Session) => {
    if (!sessions.delete(s.id)) return;
    for (const connId of s.asking.keys()) cancelAsk(s, connId, true);
    for (const [requestId, c] of s.calls) {
      settle(requestId);
      o.toWindow.cancel(c.connId, requestId);
    }
    emitClients();
  };

  const onConnection = (socket: Socket) => {
    if (disposed) return socket.destroy();
    const s: Session = {
      id: ++sessionSeq,
      socket,
      since: new Date().toISOString(),
      nonce: randomBytes(16).toString('hex'),
      authed: false,
      client: null,
      allowed: new Set(),
      denied: new Set(),
      blocked: new Set(),
      asking: new Map(),
      calls: new Map(),
      admitting: new Set(),
      listed: null,
    };
    sessions.set(s.id, s);
    socket.setEncoding('utf8');
    // An unauthenticated peer gets 5 seconds.
    const authTimer = setTimeout(() => {
      if (!s.authed) socket.destroy();
    }, 5000);
    const read = lineReader(
      (value) => void onMessage(s, value as RelayMessage).catch((err: unknown) => log('MCP request failed', err)),
      () => socket.destroy(),
    );
    socket.on('data', read);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(authTimer);
      closeSession(s);
    });
    send(s, { t: 'hello', v: MCP_WIRE_VERSION, nonce: s.nonce });
  };

  async function pipePath(): Promise<string> {
    if (o.pipe) return o.pipe;
    const name = randomBytes(12).toString('hex');
    if (process.platform === 'win32') return `\\\\.\\pipe\\gitedit-mcp-${name}`;
    // Unix sockets: a private folder (0700); `sun_path` is short, so fall back to the temp folder for long user data paths.
    const inData = join(o.userDataDir, 'mcp', `h${name.slice(0, 8)}.sock`);
    if (Buffer.byteLength(inData) <= 100) return inData;
    socketDir = await mkdtemp(join(tmpdir(), 'gitedit-mcp-'));
    await chmod(socketDir, 0o700);
    return join(socketDir, 'h.sock');
  }

  return {
    get endpoint() {
      return endpoint;
    },
    async start() {
      const dir = dirname(endpointFile(o.userDataDir));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') await chmod(dir, 0o700).catch(() => {});
      const pipe = await pipePath();
      if (process.platform !== 'win32') await rm(pipe, { force: true }).catch(() => {});
      server = createServer(onConnection);
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(pipe, () => {
          server!.off('error', reject);
          resolve();
        });
      });
      server.on('error', (err) => log('MCP server error', err));
      if (process.platform !== 'win32') await chmod(pipe, 0o600).catch(() => {});
      endpoint = { v: 1, pipe, token: randomBytes(32).toString('hex'), pid: process.pid, appVersion: o.appVersion };
      const file = endpointFile(o.userDataDir);
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(endpoint), { mode: 0o600 });
      await rename(tmp, file);
    },
    publish(connId, state) {
      const prev = windows.get(connId);
      if (!prev && state === null) return;
      // The window shows another repository (or none): what the user allowed or refused was for the one before
      // (FR-AI-36), so every client is asked again for this one. A disconnect stays with its repository (`blocked`).
      const before = prev?.state?.repository.absPath ?? null;
      const after = state?.repository.absPath ?? null;
      if (before !== null && (after === null || !sameFolder(before, after)))
        for (const s of sessions.values()) {
          s.allowed.delete(connId);
          s.denied.delete(connId);
          cancelAsk(s, connId, true);
        }
      const w: Window = prev ?? { connId, state: null };
      w.state = state;
      windows.set(connId, w);
      if (state && state.access !== 'off')
        for (const s of sessions.values()) {
          // An approval published (Allow, or Settings) settles the waiting calls, and takes back the "Allow …?" the
          // window still shows for it (another session of the same client asked too). A connected client the window
          // does not list is asked (a window that starts offering its repository, FR-AI-36), unless the user said no or
          // disconnected it: removing an approval disconnects the client first, so it is not asked again at once.
          if (s.client && state.approvals.includes(s.client.name)) cancelAsk(s, connId, true, true);
          else if (s.client && !s.allowed.has(connId) && !s.denied.has(connId) && !isBlocked(s, w)) void askApproval(s, w, false);
        }
      if (state === null || state.access === 'off') for (const s of sessions.values()) cancelAsk(s, connId, true);
      broadcastCatalog();
      announceResources();
      emitClients(connId);
    },
    answer(connId, reqId, allow) {
      for (const s of sessions.values()) {
        const ask = s.asking.get(connId);
        if (!ask || ask.id !== reqId) continue;
        s.asking.delete(connId);
        if (allow) s.allowed.add(connId);
        else s.denied.add(connId);
        for (const done of ask.waiters.splice(0)) done(allow);
      }
      announceResources();
      emitClients(connId);
    },
    disconnect(connId, client) {
      const folder = windows.get(connId)?.state?.repository.absPath;
      for (const s of sessions.values()) {
        if (s.client?.name !== client) continue;
        if (folder !== undefined) s.blocked.add(folderKey(folder));
        s.allowed.delete(connId);
        // An "Allow …?" still open for this client goes too (it would ask about a client the user just shut out).
        cancelAsk(s, connId, true);
        for (const [requestId, c] of s.calls) {
          if (c.connId !== connId) continue;
          const p = settle(requestId);
          o.toWindow.cancel(connId, requestId);
          if (p) drop(p, `The user disconnected ${client} from this repository.`);
        }
      }
      announceResources();
      emitClients(); // every window that shows the repository
    },
    respond(connId, requestId, outcome) {
      if (pending.get(requestId)?.connId !== connId) return;
      const p = settle(requestId)!;
      if ('error' in outcome) {
        if (p.gather) log(`${p.repository} could not list its pages: ${outcome.error}`);
        return drop(p, outcome.error);
      }
      const r = outcome.ok;
      if (p.gather)
        return gathered(
          p.gather,
          r.kind === 'resources'
            ? r.resources.map((x) => ({ uri: pageUri(p.address, x.path), name: x.path, title: x.title, description: x.description }))
            : null,
        );
      if (r.kind === 'tool') {
        const content: McpToolContent[] = r.content.map((c) =>
          c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image', data: c.data, mediaType: c.mediaType },
        );
        return send(p.session, { t: 'result', id: p.relayId, content, isError: r.isError });
      }
      if (r.kind === 'resource') return send(p.session, { t: 'resource', id: p.relayId, uri: pageUri(p.address, r.path), text: r.text });
      return fail(p.session, p.relayId, 'GitEdit.md gave an answer that does not fit the request.');
    },
    dropWindow(connId) {
      if (!windows.delete(connId)) return;
      for (const [requestId, p] of pending) {
        if (p.connId !== connId) continue;
        settle(requestId);
        drop(p, `${p.repository} was closed in GitEdit.md.`);
      }
      for (const s of sessions.values()) {
        cancelAsk(s, connId, false);
        s.allowed.delete(connId);
        s.denied.delete(connId);
      }
      broadcastCatalog();
      announceResources();
    },
    async dispose() {
      disposed = true;
      for (const s of sessions.values()) s.socket.destroy();
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      server = null;
      if (endpoint) await rm(endpointFile(o.userDataDir), { force: true }).catch(() => {});
      if (socketDir) await rm(socketDir, { recursive: true, force: true }).catch(() => {});
      endpoint = null;
    },
  };
}
