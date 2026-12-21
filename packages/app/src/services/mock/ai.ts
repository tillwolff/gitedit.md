import { Emitter, GitEditError, isInside, type ErrorCode, type RelPath } from '@gitedit/platform';
import {
  CLAUDE_CODE_NOT_INSTALLED,
  CLAUDE_CODE_NOT_SIGNED_IN,
  messageText,
  modelDisplayName,
  SUMMARY_PROMPT,
  type ChatMessage,
  type ConnectionTest,
  type ContentBlock,
  type ModelInfo,
  type ModelRequest,
  type ModelStreamEvent,
  type ShapeInfo,
  type Usage,
} from '@gitedit/ai';
import { mxfileOf, type DiagramFormat } from '@gitedit/drawio';
import { markdownRefusalError, parseWithinLimits } from '@gitedit/markdown';
import type { Problem } from '@gitedit/checks';
import type { AccountProviderKind, KeyProviderKind, ProviderKind, TokenProviderKind } from '@gitedit/ai';
import type {
  AiAccountsBackend,
  AiBackend,
  AiEnvironment,
  AiMcpBackend,
  AiPageLink,
  McpBackendEvent,
  McpRequest,
  McpResponse,
  McpWindowState,
} from '../ai/env';
import { createBrowserMedia } from '../ai/media';
import type { AiAccountView, AiKeyView } from '../types';

/**
 * The mock AI environment (AI-A11, NFR-13): a scripted provider for dev:web, the gallery and tests, an in-memory key
 * and store, file access over the mock repository, and a stand-in MCP server whose clients the tests drive through
 * {@link MockAiControls}. Nothing leaves the page.
 *
 * The scripted model plays the turns of the design boards: it reads the page, checks it and changes it when asked to
 * fix or add something; it changes the open diagram; it adds a remote image; it lists every page (and so runs into
 * the 25 tool call limit); it writes commit messages and rewrites selections. Anything else gets a short answer about
 * the page on screen.
 */
export interface MockAiHost {
  readonly latencyMs: number;
  readonly now: () => Date;
  /** Pages under the docs root with their text on disk. */
  readonly pages: () => ReadonlyMap<RelPath, string>;
  /** Every file of the repository (pages, assets, repository files). */
  readonly files: () => readonly RelPath[];
  /** A file's bytes (pages, assets, diagrams, repository files); `null` when it does not exist. */
  readonly readFile: (path: RelPath) => Uint8Array | null;
  /** A page's text at `HEAD` (`null`: new). */
  readonly headText: (path: RelPath) => string | null;
  readonly checkText: (path: RelPath, text: string) => readonly Problem[];
  readonly replaceFile: (path: RelPath, bytes: Uint8Array) => void;
}

export interface MockAiOptions {
  /** Start with an Anthropic API key (dev:web `?ai=1`, the gallery's AI states). */
  readonly key?: boolean;
  /** Start signed in to these providers' accounts (D-42). */
  readonly signedIn?: readonly AccountProviderKind[];
  /** Start with a GitHub token for GitHub Copilot instead of its sign-in (D-42). */
  readonly copilotToken?: boolean;
  /**
   * Claude Code on this computer for the Claude plan provider (D-58): not installed, installed but not signed in
   * (default), or signed in (also when {@link signedIn} names `claude`).
   */
  readonly claude?: MockClaudeState;
  /**
   * A real provider in place of the scripted model: requests, model lists and connection tests go to it (the live AI
   * checks, T13, NFR-13). The mock's keys and accounts still decide which providers are ready.
   */
  readonly model?: MockAiModel;
}

/** Claude Code as the mock host finds it (D-58). */
export type MockClaudeState = 'missing' | 'signed-out' | 'signed-in';

/** See {@link MockAiOptions.model}. */
export type MockAiModel = Pick<AiBackend, 'stream' | 'models' | 'test'>;

export type MockAiFailure = 'auth' | 'key-elsewhere' | 'offline' | 'too-long' | 'busy' | 'branch-wait' | 'cut-off' | 'refusal' | 'empty';

export interface MockAiControls {
  /**
   * Makes the next model request fail like a provider does (`busy`: retries, then gives up; `cut-off`: the answer stops
   * halfway at the model's output limit; `refusal`: the model declines; `empty`: it ends without any text, as a reasoning
   * model that spent its budget on thinking; `key-elsewhere`: the desktop host sent no key, because it is saved for
   * another server).
   */
  failNext(kind: MockAiFailure): void;
  /** The keys saved so far with the endpoint they are for (`setKey`), oldest first. */
  readonly keySaves: readonly { readonly provider: string; readonly endpoint: string | undefined }[];
  /** Model requests so far (newest last). */
  readonly requests: readonly ModelRequest[];
  /** The provider of each request in {@link requests} (D-42). */
  readonly requestProviders: readonly string[];
  /** Finishes a sign-in that waits for the user (`ok: false`: the provider refused it). */
  finishSignIn(provider: AccountProviderKind, ok?: boolean): void;
  /** The host starts or ends updating a provider's runtime (the account reads `signing-in` meanwhile). */
  updateRuntime(provider: AccountProviderKind, running: boolean): void;
  /** GitHub no longer accepts (or again accepts) the stored GitHub Copilot token: revoked or expired (D-42). */
  rejectCopilotToken(rejected: boolean): void;
  /** The user installs Claude Code or signs in to it outside GitEdit.md; "Check again" then finds it (D-58). */
  setClaude(state: MockClaudeState): void;
  /** Makes the next sign-out of the provider fail with `err`: the login stays, or goes anyway with `signedOut`. */
  failNextSignOut(provider: AccountProviderKind, err: GitEditError, o?: { readonly signedOut?: boolean }): void;
  /** The providers whose account was asked for, oldest first (asking starts a runtime on desktop). */
  readonly accountReads: readonly AccountProviderKind[];
  /**
   * Holds the account reads from now on until the returned function is called: then they answer as usual, or fail with
   * `error` like a runtime that does not start.
   */
  holdAccounts(): (error?: string) => void;
  /** The model listings so far, oldest first: the provider and the endpoint asked (OpenAI-compatible; else `null`). */
  readonly modelListings: readonly { readonly provider: ProviderKind; readonly endpoint: string | null }[];
  /**
   * Holds the next model listing of `provider` until the returned function is called with its answer: a model list, or
   * an error code it fails with like the provider does (`NETWORK`: offline, a server not running yet). Without an
   * answer it lists as usual.
   */
  holdModels(provider: ProviderKind): (answer?: readonly ModelInfo[] | ErrorCode) => void;
  /** `alias` is another name (a link, a junction) for `own`: the host refuses AI reads by it (FR-AI-11). */
  linkPath(alias: RelPath, own: RelPath): void;
  /** The app data the AI service keeps (repository settings, chats, activity), by key. */
  readonly store: Map<string, unknown>;
  /** The chats whose runtime session the service ended, oldest first (D-42). */
  readonly forgotten: readonly string[];
  /** An MCP client connects to this window's repository (asks for approval when it is not allowed yet). */
  connectClient(name: string): void;
  /**
   * Another session of a connected client (a second terminal) asks too: the desktop server asks once per session, so a
   * client can have two "Allow …?" open. The stand-in does not take that request back when the user allows the first,
   * so a test sees the window close it by itself.
   */
  connectSession(name: string): void;
  disconnectClient(name: string): void;
  /** An MCP client calls a tool (resolves with what the window answers). */
  callTool(client: string, name: string, input: Readonly<Record<string, unknown>>): Promise<McpResponse>;
  /** What this window published to the MCP server last. */
  published(): McpWindowState | null;
}

export function createMockAiEnvironment(host: MockAiHost, options: MockAiOptions = {}): { readonly env: AiEnvironment; readonly controls: MockAiControls } {
  const keys = new Map<KeyProviderKind | TokenProviderKind, string>([
    ...(options.key ? [['anthropic', 'sk-ant-api03-mock-4f2a'] as const] : []),
    ...(options.copilotToken ? [['copilot', 'github_pat_11MOCK0123456789_mocktokenmocktokenmocktoken9z9z'] as const] : []),
  ]);
  const keyView = (provider: KeyProviderKind | TokenProviderKind): AiKeyView => {
    const key = keys.get(provider);
    return key ? { status: 'stored', hint: `${key.slice(0, 6)}…${key.slice(-4)}` } : { status: 'none', hint: null };
  };
  const store = new Map<string, unknown>();
  const requests: ModelRequest[] = [];
  const forgotten: string[] = [];
  const requestProviders: string[] = [];

  // --- accounts (GitHub Copilot, Codex; D-42) -------------------------------------------------------------------------
  const MOCK_ACCOUNTS: Readonly<Record<AccountProviderKind, AiAccountView>> = {
    copilot: { status: 'signed-in', name: 'maria-dev', plan: 'Copilot Pro', verification: null, message: null },
    codex: { status: 'signed-in', name: 'maria@example.com', plan: 'ChatGPT Plus', verification: null, message: null },
    claude: { status: 'signed-in', name: 'maria@example.com', plan: 'Max', verification: null, message: null },
  };
  const SIGNED_OUT: AiAccountView = { status: 'signed-out', name: null, plan: null, verification: null, message: null };
  const TOKEN_REJECTED =
    'GitHub didn’t accept the token. Use a fine-grained token of your own account with the Copilot Requests permission, or sign in with GitHub instead.';
  const accountsNow = new Map<AccountProviderKind, AiAccountView>((options.signedIn ?? []).map((k) => [k, MOCK_ACCOUNTS[k]]));
  const waiting = new Map<AccountProviderKind, (ok: boolean) => void>();
  /**
   * GitHub Copilot with the user's token (D-42): signed in as the token's account; a token with `rejected` in it is one
   * GitHub does not accept.
   */
  let tokenRevoked = false;
  const tokenAccount = (k: AccountProviderKind): AiAccountView | null => {
    const token = k === 'copilot' ? keys.get('copilot') : undefined;
    if (token === undefined) return null;
    return token.includes('rejected') || tokenRevoked ? { ...SIGNED_OUT, message: TOKEN_REJECTED } : MOCK_ACCOUNTS.copilot;
  };
  /** Claude Code as the user set it up outside GitEdit.md (D-58); GitEdit only looks. */
  let claude: MockClaudeState = options.claude ?? (options.signedIn?.includes('claude') ? 'signed-in' : 'signed-out');
  const claudeView = (): AiAccountView =>
    claude === 'signed-in'
      ? MOCK_ACCOUNTS.claude
      : claude === 'missing'
        ? { ...SIGNED_OUT, status: 'unavailable', message: CLAUDE_CODE_NOT_INSTALLED }
        : { ...SIGNED_OUT, message: CLAUDE_CODE_NOT_SIGNED_IN };
  const accountView = (k: AccountProviderKind) => (k === 'claude' ? claudeView() : (tokenAccount(k) ?? accountsNow.get(k) ?? SIGNED_OUT));
  const accountReads: AccountProviderKind[] = [];
  const keySaves: { provider: string; endpoint: string | undefined }[] = [];
  /** Account reads wait for this while {@link MockAiControls.holdAccounts} holds them. */
  let accountsHeld: Promise<string | undefined> | null = null;
  const modelListings: { provider: ProviderKind; endpoint: string | null }[] = [];
  const heldModels = new Map<ProviderKind, Promise<readonly ModelInfo[] | ErrorCode | undefined>>();
  /** Paths that are other names for a file, as {@link MockAiControls.linkPath} set them. */
  const links = new Map<RelPath, RelPath>();
  const ownPath = (path: RelPath) => {
    const own = links.get(path);
    if (own) throw new GitEditError('PERMISSION_DENIED', `${path} is another name for ${own}. Read it by its own path, ${own}.`, { details: { path, own } });
  };
  /** Runtimes the mock host is updating (D-42: a GitEdit.md update moved their version). */
  const updating = new Set<AccountProviderKind>();
  const signOutFailures = new Map<AccountProviderKind, { readonly err: GitEditError; readonly signedOut: boolean }>();
  const accounts: AiAccountsBackend = {
    account: async (k) => {
      accountReads.push(k);
      // The account as it is when asked (a held answer arrives late, as from a runtime that is slow to start).
      const now: AiAccountView = updating.has(k)
        ? { ...SIGNED_OUT, status: 'signing-in', message: `Updating ${k === 'copilot' ? 'GitHub Copilot' : 'Codex'}… 40%` }
        : accountView(k);
      const error = accountsHeld ? await accountsHeld : undefined;
      if (error) throw new GitEditError('INTERNAL', error);
      return now;
    },
    signIn(k, o) {
      if (k === 'claude') {
        // "Check again": nothing to sign in to from GitEdit, only Claude Code looked at again.
        const now = claudeView();
        return now.status === 'signed-in' ? Promise.resolve(now) : Promise.reject(new GitEditError('AUTH_FAILED', now.message ?? CLAUDE_CODE_NOT_SIGNED_IN));
      }
      const withToken = tokenAccount(k);
      if (withToken) {
        // No browser: the runtime starts with the token, and GitHub takes it or not.
        o.onProgress({ ...SIGNED_OUT, status: 'signing-in', message: 'Starting GitHub Copilot…' });
        return withToken.status === 'signed-in' ? Promise.resolve(withToken) : Promise.reject(new GitEditError('AUTH_FAILED', TOKEN_REJECTED));
      }
      return new Promise<AiAccountView>((resolve, reject) => {
        // GitHub signs in with a code to enter on its page; ChatGPT in the browser, back to GitEdit by itself.
        o.onProgress({
          ...SIGNED_OUT,
          status: 'signing-in',
          verification:
            k === 'copilot' ? { url: 'https://github.com/login/device', code: 'B2F4-91KD' } : { url: 'https://auth.openai.com/oauth/authorize', code: null },
        });
        const finish = (ok: boolean) => {
          waiting.delete(k);
          o.signal.removeEventListener('abort', onAbort);
          if (!ok) return reject(new GitEditError('AUTH_FAILED', `${k === 'copilot' ? 'GitHub' : 'OpenAI'} did not complete the sign-in.`));
          accountsNow.set(k, MOCK_ACCOUNTS[k]);
          resolve(MOCK_ACCOUNTS[k]);
        };
        const onAbort = () => {
          waiting.delete(k);
          reject(new GitEditError('CANCELLED', 'Sign-in cancelled.'));
        };
        o.signal.addEventListener('abort', onAbort, { once: true });
        waiting.set(k, finish);
        // dev:web and the gallery finish by themselves; tests finish with `finishSignIn`.
        if (host.latencyMs > 0) setTimeout(() => waiting.get(k) === finish && finish(true), host.latencyMs * 20);
      });
    },
    async signOut(k) {
      if (k === 'claude') throw new GitEditError('UNSUPPORTED', 'GitEdit.md doesn’t sign out of Claude Code.');
      const fail = signOutFailures.get(k);
      if (fail) {
        signOutFailures.delete(k);
        if (fail.signedOut) accountsNow.delete(k);
        throw fail.err;
      }
      accountsNow.delete(k);
      return SIGNED_OUT;
    },
  };
  const signedIn = (k: AccountProviderKind) => accountView(k).status === 'signed-in';
  let failure: MockAiFailure | null = null;

  // --- MCP stand-in ------------------------------------------------------------------------------------------------------
  const mcpEvents = new Emitter<McpBackendEvent>();
  let published: McpWindowState | null = null;
  let handler: ((request: McpRequest, signal: AbortSignal) => Promise<McpResponse>) | null = null;
  const connected = new Map<string, string>();
  const pendingApprovals = new Map<string, string>();
  let approvalSeq = 0;
  const emitClients = () =>
    mcpEvents.emit({
      type: 'clients',
      clients: [...connected].filter(([name]) => published?.approvals.includes(name)).map(([name, since]) => ({ name, since })),
    });
  const askApproval = (client: string, again = false) => {
    if (!published || published.access === 'off' || published.approvals.includes(client)) return;
    if (!again && [...pendingApprovals.values()].includes(client)) return;
    const id = `approval-${++approvalSeq}`;
    pendingApprovals.set(id, client);
    mcpEvents.emit({ type: 'approval-request', id, client });
  };
  /** The client's connection ends; as in the desktop hub, an "Allow …?" it was waiting for goes with it. */
  const dropClient = (client: string) => {
    connected.delete(client);
    for (const [id, name] of pendingApprovals)
      if (name === client) {
        pendingApprovals.delete(id);
        mcpEvents.emit({ type: 'approval-cancelled', id });
      }
    emitClients();
  };
  const mcp: AiMcpBackend = {
    command: async () => ({ path: 'C:\\Users\\maria\\AppData\\Local\\Programs\\GitEdit.md\\GitEdit.md.exe', args: ['--mcp'] }),
    publish(state) {
      published = state;
      for (const name of connected.keys()) askApproval(name);
      emitClients();
    },
    events: mcpEvents,
    async answer(id) {
      pendingApprovals.delete(id);
      emitClients();
    },
    async disconnect(client) {
      dropClient(client);
    },
    serve(h) {
      handler = h;
    },
  };

  const media = createBrowserMedia();
  const textOf = (path: RelPath): string | null => {
    const bytes = host.readFile(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  };

  const env: AiEnvironment = {
    backend: {
      key: async (provider) => keyView(provider),
      async setKey(provider, k, o) {
        keys.set(provider, k);
        keySaves.push({ provider, endpoint: o?.endpoint });
        return keyView(provider);
      },
      async removeKey(provider) {
        keys.delete(provider);
        return keyView(provider);
      },
      accounts,
      stream(config, request, signal) {
        requests.push(request);
        requestProviders.push(config.kind);
        if (options.model) return options.model.stream(config, request, signal);
        const fail = failure;
        failure = null;
        return streamTurn(request, signal, host.latencyMs, () => {
          if (config.kind === 'anthropic' && !keys.has('anthropic')) throw new GitEditError('AUTH_REQUIRED', 'Add your Anthropic API key in Settings > AI.');
          if ((config.kind === 'copilot' || config.kind === 'codex' || config.kind === 'claude') && !signedIn(config.kind))
            throw new GitEditError('AUTH_REQUIRED', 'Sign in again in Settings > AI.');
          return fail;
        });
      },
      async models(config) {
        modelListings.push({ provider: config.kind, endpoint: config.endpoint });
        if (options.model) return options.model.models(config);
        const held = heldModels.get(config.kind);
        heldModels.delete(config.kind);
        const answer = held ? await held : undefined;
        if (typeof answer === 'string')
          throw new GitEditError(answer, answer === 'NETWORK' ? `${config.endpoint ?? config.kind} could not be reached.` : 'Listing the models failed.');
        if (answer) return answer;
        switch (config.kind) {
          case 'anthropic':
            if (!keys.has('anthropic')) throw new GitEditError('AUTH_REQUIRED', 'Add your Anthropic API key first.');
            return ANTHROPIC_MODELS;
          case 'copilot':
          case 'codex':
          case 'claude':
            if (!signedIn(config.kind)) throw new GitEditError('AUTH_REQUIRED', 'Sign in first.');
            return config.kind === 'copilot' ? COPILOT_MODELS : config.kind === 'codex' ? CODEX_MODELS : CLAUDE_PLAN_MODELS;
          default:
            return [
              { id: 'llama3.1:8b', name: 'llama3.1:8b', efforts: [], images: false, contextWindow: 131_072, maxOutput: null },
              { id: 'qwen2.5vl:7b', name: 'qwen2.5vl:7b', efforts: [], images: true, contextWindow: 32_768, maxOutput: null },
            ];
        }
      },
      forget(session) {
        forgotten.push(session);
      },
      async test(config): Promise<ConnectionTest> {
        if (options.model) return options.model.test(config);
        await delay(host.latencyMs * 4);
        if (config.kind === 'anthropic' && !keys.has('anthropic')) return { ok: false, tools: null, images: null, message: 'Add your API key first.' };
        if ((config.kind === 'copilot' || config.kind === 'codex' || config.kind === 'claude') && !signedIn(config.kind))
          return { ok: false, tools: null, images: null, message: 'Sign in first.' };
        const images = config.kind !== 'openai' || /vl|vision|llava/i.test(config.model);
        return { ok: true, tools: true, images, message: images ? 'Connected · uses tools · reads images' : 'Connected · uses tools · no images' };
      },
      mcp,
    },
    store: {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => void store.delete(k),
    },
    files: {
      async pageLinks(path, text) {
        // As the workspace worker's parse worker: a page beyond the parser's limits is refused (R3-15, #186).
        const read = parseWithinLimits(text);
        if ('refusal' in read) throw markdownRefusalError(read.refusal, path);
        const files = new Set(host.files());
        const links: AiPageLink[] = [];
        text.split('\n').forEach((line, i) => {
          for (const m of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) {
            const href = m[1]!;
            if (/^[a-z]+:/i.test(href)) {
              links.push({ href, target: href, kind: 'external', broken: false, line: i + 1 });
              continue;
            }
            if (href.startsWith('#')) {
              links.push({ href, target: href, kind: 'anchor', broken: false, line: i + 1 });
              continue;
            }
            const target = resolveRelative(path, href.split('#')[0]!);
            const exists = files.has(target) || files.has(`${target}/README.md`);
            links.push({ href, target, kind: /\.(md|markdown)$/i.test(target) ? 'page' : 'asset', broken: !exists, line: i + 1 });
          }
        });
        const backlinks: RelPath[] = [];
        for (const [p, t] of host.pages()) {
          if (p === path) continue;
          for (const m of t.matchAll(/\]\(\s*<?([^)\s>#]+)/g)) if (!/^[a-z]+:/i.test(m[1]!) && resolveRelative(p, m[1]!) === path) backlinks.push(p);
        }
        return { links, backlinks: [...new Set(backlinks)] };
      },
      async assetUsers(path) {
        const out: RelPath[] = [];
        for (const [p, t] of host.pages()) for (const m of t.matchAll(/\]\(\s*<?([^)\s>#]+)/g)) if (resolveRelative(p, m[1]!) === path) out.push(p);
        return [...new Set(out)];
      },
      async revisionText(path, rev) {
        if (rev === 'HEAD' || rev === ':' || /^[0-9a-f]{7,40}$/i.test(rev) || rev === 'main') return host.headText(path) ?? null;
        return null;
      },
      async listFiles(folder) {
        return host
          .files()
          .filter((p) => folder === '' || isInside(p, folder))
          .map((p) => ({ path: p, size: host.readFile(p)?.length ?? 0 }));
      },
      // The mock repository ignores nothing: the files on disk are those listed.
      async filesOnDisk(folder) {
        return host.files().filter((p) => folder === '' || isInside(p, folder));
      },
      async checkPath(path) {
        ownPath(path);
      },
      async readFile(path) {
        ownPath(path);
        const bytes = host.readFile(path);
        if (!bytes) throw new GitEditError('NOT_FOUND', `${path} does not exist.`);
        return bytes;
      },
      async searchFiles(query, o) {
        const q = query.toLowerCase();
        const out: { path: RelPath; line: number; text: string }[] = [];
        for (const p of host.files()) {
          if (o.folder !== null && !isInside(p, o.folder)) continue;
          const t = textOf(p);
          if (t === null || t.includes('\u0000')) continue;
          t.split('\n').forEach((l, i) => {
            if (out.length < o.limit && l.toLowerCase().includes(q)) out.push({ path: p, line: i + 1, text: l.slice(0, 300) });
          });
        }
        return out;
      },
      checkText: async (path, text) => host.checkText(path, text),
      async templates() {
        return host
          .files()
          .filter((p) => isInside(p, '.gitedit/templates') && /\.md$/i.test(p))
          .map((p) => ({ name: p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, ''), path: p }));
      },
      async replaceFile(path, bytes) {
        if (!host.readFile(path)) throw new GitEditError('NOT_FOUND', `${path} does not exist.`);
        host.replaceFile(path, bytes);
      },
    },
    media,
    drawio: {
      reference: async (topic) => MOCK_REFERENCE[topic],
      async searchShapes(query, limit) {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        return MOCK_SHAPES.filter((s) => words.every((w) => `${s.name} ${s.library}`.toLowerCase().includes(w))).slice(0, limit);
      },
      convert: async (source) => ('mermaid' in source ? mermaidToModel(source.mermaid) : csvToModel(source.csv)),
      // The mock has no draw.io: the XML stays as it came, and the shapes stay where they are.
      prepare: async (modelXml) => modelXml,
      layout: async (modelXml) => modelXml,
      async render(xml: string, format: DiagramFormat) {
        const file = xml.trimStart().startsWith('<mxfile') ? xml : mxfileOf([{ id: 'page-1', name: 'Page-1', xml }]);
        if (format === 'drawio') return { xml: file };
        if (format === 'drawio.svg')
          return {
            xml: file,
            image:
              '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect x="1" y="1" width="238" height="118" fill="#fff" stroke="#000"/></svg>',
          };
        return { xml: file, image: await whitePng(240, 120) };
      },
    },
    now: host.now,
    onError: (err) => console.error(err),
  };

  const controls: MockAiControls = {
    failNext(kind) {
      failure = kind;
    },
    requests,
    requestProviders,
    accountReads,
    keySaves,
    holdAccounts() {
      let release!: (error?: string) => void;
      const held = new Promise<string | undefined>((resolve) => (release = resolve));
      accountsHeld = held;
      return (error) => {
        if (accountsHeld === held) accountsHeld = null;
        release(error);
      };
    },
    modelListings,
    linkPath(alias, own) {
      links.set(alias, own);
    },
    holdModels(provider) {
      let release!: (answer?: readonly ModelInfo[] | ErrorCode) => void;
      heldModels.set(provider, new Promise((resolve) => (release = resolve)));
      return (answer) => release(answer);
    },
    store,
    forgotten,
    finishSignIn(provider, ok = true) {
      waiting.get(provider)?.(ok);
    },
    rejectCopilotToken(rejected) {
      tokenRevoked = rejected;
    },
    setClaude(state) {
      claude = state;
    },
    failNextSignOut(provider, err, o = {}) {
      signOutFailures.set(provider, { err, signedOut: o.signedOut === true });
    },
    updateRuntime(provider, running) {
      if (running) updating.add(provider);
      else updating.delete(provider);
    },
    connectClient(name) {
      connected.set(name, host.now().toISOString());
      askApproval(name);
      emitClients();
    },
    connectSession(name) {
      if (!connected.has(name)) connected.set(name, host.now().toISOString());
      askApproval(name, true);
    },
    disconnectClient(name) {
      dropClient(name);
    },
    async callTool(client, name, input) {
      if (!handler) throw new GitEditError('UNSUPPORTED', 'The window serves no MCP requests.');
      if (!connected.has(client)) connected.set(client, host.now().toISOString());
      return handler({ kind: 'tool', client, name, input }, new AbortController().signal);
    },
    published: () => published,
  };
  return { env, controls };
}

// --- the scripted model ---------------------------------------------------------------------------------------------------

/** Anthropic's models (Claude Opus 4.8 is outdated next to Opus 5.5, so it starts off in the chat). */
const ANTHROPIC_MODELS: readonly ModelInfo[] = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1', 'claude-haiku-5-5', 'claude-opus-4-8'].map(
  (id) => ({
    id,
    name: modelDisplayName(id),
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    images: true,
    contextWindow: 1_000_000,
    maxOutput: 128_000,
  }),
);

/** The Claude plan's models as Claude Code lists them (D-58): the same models as Anthropic's API, by their full ids. */
const CLAUDE_PLAN_MODELS: readonly ModelInfo[] = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map((id) => ({
  id,
  name: modelDisplayName(id),
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  images: true,
  contextWindow: null,
  maxOutput: null,
}));

/**
 * GitHub Copilot's models (D-42): Claude Sonnet 5.5 is Anthropic's too, GPT-6 and GPT-6 mini are Codex's too; Claude
 * Sonnet 5 is outdated next to Sonnet 5.5. Their efforts as the runtime lists them (GPT models also offer None).
 */
const COPILOT_MODELS: readonly ModelInfo[] = [
  {
    id: 'claude-sonnet-5.5',
    name: 'Claude Sonnet 5.5',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    images: true,
    contextWindow: 200_000,
    maxOutput: null,
    multiplier: 1,
  },
  {
    id: 'gpt-6',
    name: 'GPT-6',
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    images: true,
    contextWindow: 400_000,
    maxOutput: null,
    multiplier: 1,
  },
  { id: 'gpt-6-mini', name: 'GPT-6 mini', efforts: ['none', 'low', 'medium', 'high'], images: true, contextWindow: 400_000, maxOutput: null, multiplier: 0 },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: [], images: true, contextWindow: 1_000_000, maxOutput: null, multiplier: 1 },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    images: true,
    contextWindow: 200_000,
    maxOutput: null,
    multiplier: 1,
  },
];

/** Codex's models with a ChatGPT plan (D-42); GPT-5.5 is outdated (Codex names GPT-6 as its upgrade). */
const CODEX_MODELS: readonly ModelInfo[] = [
  {
    id: 'gpt-6-codex',
    name: 'GPT-6 Codex',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    images: true,
    contextWindow: 400_000,
    maxOutput: null,
  },
  { id: 'gpt-6', name: 'GPT-6', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true, contextWindow: 400_000, maxOutput: null },
  { id: 'gpt-6-mini', name: 'GPT-6 mini', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, contextWindow: 400_000, maxOutput: null },
  { id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], images: true, contextWindow: 400_000, maxOutput: null, outdated: true },
];

async function* streamTurn(request: ModelRequest, signal: AbortSignal, latency: number, check: () => MockAiFailure | null): AsyncIterable<ModelStreamEvent> {
  const fail = check();
  await delay(latency * 2, signal);
  if (fail === 'busy') {
    // The AiChatBusy board: waiting for the next attempt, until Stop (or a minute) ends it.
    yield { type: 'retry', attempt: 2, maxAttempts: 5, delayMs: 8000, reason: 'overloaded' };
    await delay(60_000, signal);
    throw new GitEditError('RATE_LIMITED', 'It did not answer after 5 attempts. Try again in a moment.');
  }
  if (fail === 'auth') throw new GitEditError('AUTH_FAILED', 'Anthropic did not accept the API key.');
  if (fail === 'key-elsewhere') {
    throw new GitEditError(
      'AUTH_REQUIRED',
      'Your API key is saved for api.openai.com, so it was not sent to localhost:11434. To use it there, enter it again in Settings › AI.',
    );
  }
  if (fail === 'offline') throw new GitEditError('NETWORK', 'Anthropic could not be reached.');
  if (fail === 'too-long') throw new GitEditError('TOO_LARGE', 'The request is too long for the model.');
  if (fail === 'branch-wait') await delay(60_000, signal);
  const whole = respond(request);
  // Cut off at the output limit: the text stops halfway, and no tool call follows.
  const turn: ChatMessage =
    fail === 'cut-off'
      ? { role: 'assistant', content: whole.content.flatMap((b) => (b.type === 'text' ? [{ ...b, text: b.text.slice(0, Math.ceil(b.text.length / 2)) }] : [])) }
      : fail === 'refusal'
        ? say('I can’t help with that.')
        : fail === 'empty'
          ? { role: 'assistant', content: [] }
          : whole;
  const usage: Usage = { inputTokens: Math.ceil(JSON.stringify(request.messages).length / 4) + 1200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let out = 0;
  for (const b of turn.content) {
    signal.throwIfAborted();
    if (b.type === 'text') {
      for (const chunk of b.text.match(/[\s\S]{1,18}/g) ?? []) {
        await delay(latency > 0 ? 12 : 0, signal);
        yield { type: 'text', text: chunk };
      }
      out += Math.ceil(b.text.length / 4);
    } else if (b.type === 'tool_use') {
      out += Math.ceil(JSON.stringify(b.input).length / 4);
      yield { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    }
  }
  yield {
    type: 'done',
    message: turn,
    stopReason: fail === 'cut-off' ? 'max_tokens' : fail === 'refusal' ? 'refusal' : turn.content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end',
    usage: { ...usage, outputTokens: out + 20 },
  };
}

let toolSeq = 0;
const use = (name: string, input: Record<string, unknown>): ContentBlock => ({ type: 'tool_use', id: `toolu_mock_${++toolSeq}`, name, input });
const say = (text: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'text', text }] });
const call = (name: string, input: Record<string, unknown>, text?: string): ChatMessage => ({
  role: 'assistant',
  content: [...(text ? [{ type: 'text' as const, text }] : []), use(name, input)],
});

/** The next assistant message for a request. */
export function respond(req: ModelRequest): ChatMessage {
  if (req.system.startsWith('Write a git commit message')) return say(commitMessage(lastUserText(req.messages)));
  if (req.system.startsWith('You rewrite a selected part'))
    return say(`I rewrite the selection as asked.\n\n<replacement>${rewriteSelection(req.system, lastUserText(req.messages))}</replacement>`);
  if (req.system === SUMMARY_PROMPT)
    return say('The user asked for changes to the docs. I read the pages involved and changed them; the changes are written to the files and marked.');
  // The request the turn answers and the tool results since.
  // The app adds what is on screen (`<app-context>`) and what the user added to the message (`<added-context>`).
  const fromApp = (text: string) => text.startsWith('<app-context>') || text.startsWith('<added-context>');
  let at = -1;
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'user' && m.content.some((b) => b.type === 'text' && !fromApp(b.text) && !b.text.startsWith('Continue.'))) {
      at = i;
      break;
    }
  }
  const request = at >= 0 ? req.messages[at]! : null;
  const ask = request
    ? request.content
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text' && !fromApp(b.text))
        .map((b) => b.text)
        .join('\n')
    : '';
  const context =
    request?.content.find((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text' && b.text.startsWith('<app-context>'))?.text ?? '';
  const addedText =
    request?.content.find((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text' && b.text.startsWith('<added-context>'))?.text ?? '';
  // "- A selection from docs/x.md, lines 3-4 …:", "- @docs/y.md: the page …", "- #Heading: the section …".
  const addedItems = [...addedText.matchAll(/^- (.+?):$/gm)].map((m) => m[1]!);
  const results: { name: string; text: string; error: boolean }[] = [];
  const calls = new Map<string, string>();
  for (const m of req.messages.slice(at + 1))
    for (const b of m.content) {
      if (b.type === 'tool_use') calls.set(b.id, b.name);
      if (b.type === 'tool_result')
        results.push({ name: calls.get(b.toolUseId) ?? '', text: b.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'), error: b.isError });
    }
  const has = (name: string) => req.tools.some((t) => t.name === name);
  const page = /^Page: (\S+) "/m.exec(context)?.[1] ?? null;
  const diagramPath = /^Diagram open in the diagram editor: (\S+?\.drawio(?:\.svg|\.png)?)(?=[,.\s]|$)/m.exec(context)?.[1] ?? null;
  const step = results.length;
  const last = results[results.length - 1];

  if (/on screen/i.test(ask) && has('get_app_state')) {
    if (step === 0) return call('get_app_state', {});
    return say(`This is what you have on screen:\n\n${results[0]!.text}`);
  }
  if (diagramPath && /add|cache|box|shape|change|connect/i.test(ask) && has('get_open_diagram')) return diagramScript(step, results, diagramPath, ask);
  if (/screenshot|image/i.test(ask) && page && has('edit_page')) return imageScript(step, results, page);
  if (/\bevery\b|\beach\b|\ball pages\b/i.test(ask) && has('list_pages')) {
    if (step === 0) return call('list_pages', {}, 'Let me look at the pages first.');
    const pages = [...(results[0]?.text ?? '').matchAll(/^- (\S+\.md) — /gm)].map((m) => m[1]!);
    // Each page is read and checked: two tool calls per page, so a large docs root runs into the limit (FR-AI-33).
    const next = pages[Math.floor((step - 1) / 2)];
    if (next) return call((step - 1) % 2 === 0 ? 'read_page' : 'validate_page', { path: next });
    return say(`I went through ${pages.length} pages. Each change is marked on its page until you commit.`);
  }
  if (page && /fix|add|change|update|rewrite|improve|link/i.test(ask) && has('read_page')) {
    if (step === 0) return call('read_page', { path: page });
    if (step === 1) return has('validate_page') ? call('validate_page', { path: page }) : say(answerAbout(page, results[0]!.text, has('edit_page')));
    if (step === 2 && has('edit_page')) {
      const read = results[0]!.text;
      const version = /version: (v[0-9a-f]+)/.exec(read)?.[1] ?? '';
      return call('edit_page', { path: page, version, edits: plannedEdits(pageTextOf(read)) });
    }
    if (last?.error) return say(`I could not change ${page}: ${last.text}`);
    return has('edit_page')
      ? say(
          `Done. ${page} now names the smoke test command in its deploy steps.\n\nThe change is written to the file and marked on the page until you commit. Check it in Changes before you do.`,
        )
      : say(`You allowed Read only, so I did not change ${page}. Here is what I would change: name the smoke test command in step 3.`);
  }
  // What the user added with "Add to chat", `@` and `#` (FR-AI-44) comes with the message: no tool call needed.
  if (addedItems.length && step === 0)
    return say(
      `You added ${addedItems.length === 1 ? 'one thing' : `${addedItems.length} things`} to your message:\n\n${addedItems.map((i) => `- ${i}`).join('\n')}\n\nAsk me about them, or say what to change.`,
    );
  if (page && /summar/i.test(ask) && has('read_page')) {
    if (step === 0) return call('read_page', { path: page });
    return say(summaryOf(page, results[0]!.text));
  }
  if (page && has('read_page')) {
    if (step === 0) return call('read_page', { path: page });
    return say(answerAbout(page, results[0]!.text, has('edit_page')));
  }
  return say('I can read and change the pages of this repository. Open a page and ask me about it, or tell me what to change.');
}

function lastUserText(messages: readonly ChatMessage[]): string {
  const m = [...messages].reverse().find((x) => x.role === 'user');
  return m ? messageText(m) : '';
}

/** The page text inside a read_page result (line numbers removed). */
export function pageTextOf(result: string): string {
  const body = /<repository-content[^>]*>\n[^\n]*\n([\s\S]*)\n<\/repository-content>/.exec(result)?.[1] ?? '';
  return body
    .split('\n')
    .map((l) => /^\s*\d+\t(.*)$/.exec(l)?.[1] ?? l)
    .join('\n');
}

function plannedEdits(text: string): { old: string; new: string }[] {
  const smoke = '3. Run the smoke tests against staging.';
  if (text.includes(smoke))
    return [{ old: smoke, new: '3. Run the smoke tests against staging with `make smoke ENV=staging`. Continue only when every test passes.' }];
  const para = text.split('\n').find((l) => l.trim() && !/^(#|---|\s*[-*>|`]|\s*\d+\.)/.test(l) && !/^\w+:/.test(l));
  if (para) return [{ old: para, new: `${para} Checked by the agent.` }];
  return [{ old: text.split('\n')[0] ?? '', new: `${text.split('\n')[0] ?? ''}\n\nChecked by the agent.` }];
}

function answerAbout(page: string, read: string, canEdit: boolean): string {
  const text = pageTextOf(read);
  const headings = [...text.matchAll(/^#{1,3}\s+(.+)$/gm)].map((m) => m[1]!);
  return `${page} has ${text.split('\n').length} lines${headings.length ? ` and these sections: ${headings.slice(0, 6).join(', ')}` : ''}. ${
    canEdit
      ? 'Tell me what to change, and I will edit it; my edits are written at once and marked until you commit.'
      : 'Ask me about any of them; I can suggest changes, and you make them or switch the chat to Edit.'
  }`;
}

/** A summary that starts with a heading, as models often write them (the chat renders it without a lead paragraph). */
function summaryOf(page: string, read: string): string {
  const text = pageTextOf(read);
  const title = /^title:\s*(.+)$/m.exec(text)?.[1] ?? /^#\s+(.+)$/m.exec(text)?.[1] ?? page;
  const headings = [...text.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1]!);
  const sections = headings.length
    ? [
        '## Sections',
        headings
          .slice(0, 6)
          .map((h) => `- ${h}`)
          .join('\n'),
      ]
    : [];
  return [`# ${title}`, `${page} has ${text.split('\n').length} lines.`, ...sections].join('\n\n');
}

function imageScript(step: number, results: readonly { text: string; error: boolean }[], page: string): ChatMessage {
  if (step === 0) return call('read_page', { path: page });
  if (step === 1) {
    const read = results[0]!.text;
    const version = /version: (v[0-9a-f]+)/.exec(read)?.[1] ?? '';
    const text = pageTextOf(read);
    const anchor = /^## Roll back\n\n[^\n]+/m.exec(text)?.[0] ?? text.split('\n').filter(Boolean).pop() ?? '';
    return call('edit_page', {
      path: page,
      version,
      edits: [{ old: anchor, new: `${anchor}\n\n![Alert rule list](https://grafana.com/media/docs/grafana/alerting/alert-rule-list.png)` }],
    });
  }
  if (results[results.length - 1]?.error) return say(`I could not add the image: ${results[results.length - 1]!.text}`);
  return say(
    'Added the screenshot below Roll back. It comes from grafana.com, so it shows only after you press it on the page: loading an image from another website can send information to that site.',
  );
}

function diagramScript(step: number, results: readonly { name: string; text: string; error: boolean }[], path: string, ask: string): ChatMessage {
  if (step === 0) return call('get_open_diagram', {});
  if (step === 1) return call('search_shapes', { query: /cache/i.test(ask) ? 'cache' : 'box' });
  if (step === 2) {
    const read = results[0]!.text;
    const version = /version: (d[0-9a-f]+)/.exec(read)?.[1] ?? '';
    const page = /Shown page: (.+)/.exec(read)?.[1]?.trim() ?? null;
    const idOf = (label: string) =>
      new RegExp(`<mxCell id="([^"]+)"[^>]*value="${label}"`, 'i').exec(read)?.[1] ??
      new RegExp(`id="([^"]+)"[^>]*label="${label}"`, 'i').exec(read)?.[1] ??
      null;
    const api = idOf('API');
    const db = idOf('Database');
    const ops: { op: string; id: string; cell: string }[] = [
      {
        op: 'add',
        id: 'ai-cache',
        cell: '<mxCell id="ai-cache" value="Cache" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="400" y="260" width="120" height="60" as="geometry"/></mxCell>',
      },
    ];
    if (api)
      ops.push({
        op: 'add',
        id: 'ai-edge-1',
        cell: `<mxCell id="ai-edge-1" edge="1" parent="1" source="${api}" target="ai-cache" style="endArrow=classic;html=1;"><mxGeometry relative="1" as="geometry"/></mxCell>`,
      });
    if (db)
      ops.push({
        op: 'add',
        id: 'ai-edge-2',
        cell: `<mxCell id="ai-edge-2" edge="1" parent="1" source="ai-cache" target="${db}" style="endArrow=classic;html=1;"><mxGeometry relative="1" as="geometry"/></mxCell>`,
      });
    return call('edit_diagram', { path, version, ...(page && page !== '(first)' ? { page } : {}), operations: ops });
  }
  if (results[results.length - 1]?.error) return say(`I could not change the diagram: ${results[results.length - 1]!.text}`);
  return say(
    'I added a Cache below the API and connected it to the API and the Database. The new shapes are selected.\n\nUndo in the diagram editor takes the change back in one step. The diagram is written like your own edits.',
  );
}

function commitMessage(user: string): string {
  // A diff names its file in `+++ b/<path>`; a file without one (not readable, or the diff budget ran out) in its label `M <path> (…)`.
  const files = [...new Set([...user.matchAll(/^(?:\+\+\+ b\/(.+)|[MADRCU?] (?:\S+ → )?(\S+)(?: \(.*\))?)$/gm)].map((m) => (m[1] ?? m[2])!))];
  const names = files.map((f) => f.slice(f.lastIndexOf('/') + 1).replace(/\.(md|markdown)$/i, ''));
  if (!names.length) return 'docs: update the documentation';
  return `docs: update ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' and more' : ''}\n\n${files.map((f) => `- ${f}`).join('\n')}`;
}

function rewriteSelection(system: string, user: string): string {
  const blocks = [...user.matchAll(/<repository-content[^>]*>\n([\s\S]*?)\n<\/repository-content>/g)].map((m) => m[1]!);
  const selected = (blocks[blocks.length - 1] ?? '').trim();
  if (/Make the text shorter/.test(system)) {
    const first = /^[^.!?]*[.!?]/.exec(selected)?.[0] ?? selected;
    return first.length < selected.length
      ? first
      : selected
          .split(/\s+/)
          .slice(0, Math.max(3, Math.ceil(selected.split(/\s+/).length / 2)))
          .join(' ');
  }
  if (/Fix spelling, grammar/.test(system)) {
    const t = selected.charAt(0).toUpperCase() + selected.slice(1);
    return /[.!?]$/.test(t) ? t : `${t}.`;
  }
  if (/clearer/.test(system))
    return selected
      .replace(/\s+,/g, ',')
      .replace(/, because /g, '. This is because ')
      .replace(/\s{2,}/g, ' ');
  return selected;
}

function resolveRelative(from: RelPath, href: string): RelPath {
  const base = from.includes('/') ? from.slice(0, from.lastIndexOf('/')).split('/') : [];
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // keep as written
  }
  for (const part of decoded.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') base.pop();
    else base.push(part);
  }
  return base.join('/');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return signal?.aborted ? Promise.reject(new GitEditError('CANCELLED', 'Stopped.')) : Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new GitEditError('CANCELLED', 'Stopped.'));
    });
  });
}

// --- draw.io stand-ins ----------------------------------------------------------------------------------------------------

const MOCK_REFERENCE: Readonly<Record<'xml' | 'style' | 'mermaid' | 'csv', string>> = {
  xml: '# draw.io XML (mock)\n\nA page is an <mxGraphModel><root> with <mxCell id="0"/> and <mxCell id="1" parent="0"/>. Shapes are vertex="1" cells with an <mxGeometry>; connectors are edge="1" cells with source and target.',
  style: '# draw.io styles (mock)\n\nStyles are key=value pairs separated by semicolons, e.g. rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;',
  mermaid: '# Mermaid (mock)\n\nflowchart TD\n  A[Start] --> B[End]',
  csv: '# CSV import (mock)\n\n## label: %name%\n## style: rounded=1\nname\nAPI\nDatabase',
};

const MOCK_SHAPES: readonly ShapeInfo[] = [
  { name: 'Cache', library: 'General', style: 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;', width: 60, height: 80 },
  { name: 'Database', library: 'General', style: 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;', width: 60, height: 80 },
  { name: 'Rounded rectangle', library: 'General', style: 'rounded=1;whiteSpace=wrap;html=1;', width: 120, height: 60 },
  {
    name: 'Lambda',
    library: 'AWS / Compute',
    style: 'sketch=0;outlineConnect=0;fillColor=#ED7100;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.lambda;',
    width: 78,
    height: 78,
  },
  {
    name: 'ElastiCache',
    library: 'AWS / Database',
    style: 'sketch=0;outlineConnect=0;fillColor=#C925D1;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.elasticache;',
    width: 78,
    height: 78,
  },
];

/** A Mermaid flowchart (`A[Label] --> B[Label]`) as model XML (the mock's converter). */
export function mermaidToModel(source: string): string {
  const nodes = new Map<string, string>();
  const edges: [string, string][] = [];
  for (const line of source.split('\n')) {
    const m = /^\s*(\w+)(?:\[(.*?)\]|\((.*?)\)|\{(.*?)\})?\s*-+\.?->?(?:\|.*?\|)?\s*(\w+)(?:\[(.*?)\]|\((.*?)\)|\{(.*?)\})?/.exec(line);
    if (!m) continue;
    const [a, b] = [m[1]!, m[5]!];
    if (!nodes.has(a) || m[2] || m[3] || m[4]) nodes.set(a, m[2] ?? m[3] ?? m[4] ?? nodes.get(a) ?? a);
    if (!nodes.has(b) || m[6] || m[7] || m[8]) nodes.set(b, m[6] ?? m[7] ?? m[8] ?? nodes.get(b) ?? b);
    edges.push([a, b]);
  }
  if (!nodes.size) throw new GitEditError('PARSE_ERROR', 'The Mermaid text has no flowchart edges the converter understands (A[Label] --> B[Label]).');
  const cells = [...nodes].map(
    ([id, label], i) =>
      `<mxCell id="n-${id}" value="${escapeXml(label)}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="40" y="${40 + i * 100}" width="140" height="60" as="geometry"/></mxCell>`,
  );
  edges.forEach(([a, b], i) =>
    cells.push(
      `<mxCell id="e-${i}" edge="1" parent="1" source="n-${a}" target="n-${b}" style="endArrow=classic;html=1;"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    ),
  );
  return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`;
}

function csvToModel(source: string): string {
  const rows = source
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .slice(1);
  if (!rows.length) throw new GitEditError('PARSE_ERROR', 'The CSV has no rows after its header.');
  const cells = rows.map(
    (r, i) =>
      `<mxCell id="r-${i}" value="${escapeXml(r.split(',')[0]!.trim())}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="${40 + i * 160}" y="40" width="140" height="60" as="geometry"/></mxCell>`,
  );
  return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

/** A white PNG of the given size (stored deflate blocks, no compression): the mock's diagram image. */
async function whitePng(width: number, height: number): Promise<Uint8Array> {
  const row = new Uint8Array(1 + width * 3).fill(255);
  row[0] = 0;
  const raw = new Uint8Array(row.length * height);
  for (let y = 0; y < height; y++) raw.set(row, y * row.length);
  const blocks: number[] = [0x78, 0x01];
  for (let i = 0; i < raw.length; i += 65535) {
    const chunk = raw.subarray(i, i + 65535);
    const last = i + 65535 >= raw.length ? 1 : 0;
    blocks.push(last, chunk.length & 0xff, chunk.length >> 8, ~chunk.length & 0xff, (~chunk.length >> 8) & 0xff, ...chunk);
  }
  let a = 1;
  let b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  blocks.push((adler >>> 24) & 0xff, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff);
  const { crc32 } = await import('@gitedit/drawio');
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(blocks)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    png.set(p, o);
    o += p.length;
  }
  return png;
}
