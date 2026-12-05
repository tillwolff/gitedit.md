import { spawn as nodeSpawn } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { knownEfforts, openAiResponsesBody, type ChatMessage, type ImageData, type ModelInfo, type ModelTool, type ToolResultContent } from '@gitedit/ai';
import { rememberSignedIn, wasSignedIn } from './ai-runtime-install';
import { abortable, cancelled, createRuntimeUpdater, downloadMessage } from './ai-runtime-update';
import {
  SIGNED_OUT,
  type RuntimeAccount,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstaller,
  type RuntimeSession,
  type RuntimeSessionConfig,
} from './ai-runtime-types';
import type {
  Account,
  AccountLoginCompletedNotification,
  CodexServerNotifications,
  DynamicToolCallOutputContentItem,
  DynamicToolCallParams,
  DynamicToolCallResponse,
  GetAccountResponse,
  JsonValue,
  LoginAccountResponse,
  Model,
  ModelListResponse,
  PlanType,
  ThreadStartParams,
  ThreadStartResponse,
  TurnError,
  TurnStartParams,
  TurnStatus,
  UserInput,
} from './codex-protocol';
import { codexStartFailure, createCodexRpc, type ChildProcessLike, type CodexRpc } from './codex-rpc';

/**
 * GitHub Copilot's sibling for ChatGPT plans: Codex as a {@link RuntimeAdapter} (D-42), spoken to over
 * `codex app-server` (JSON-RPC on stdio, `codex-rpc.ts`, types in `codex-protocol.ts`). `@openai/codex-sdk` is not
 * used: it wraps `codex exec`, which can not sign in, list models, call our tools or stream text.
 *
 * - **Process.** One app-server per host, started on first use once the runtime is installed (nothing starts or
 *   downloads for {@link RuntimeAdapter.account} before the first sign-in), and started again on the next call when it
 *   died. Its home is `<userData>/ai/codex` (`CODEX_HOME`: the login, Codex's state files), its working folder an empty
 *   one; the environment keeps `PATH` (plus the runtime's `codex-path` helpers), the proxy and certificate settings but
 *   drops every API key and token variable, so only the user's ChatGPT login is used. Every built-in tool, instruction
 *   file, memory, plugin, hook and analytics upload is switched off ({@link codexArgs}).
 * - **Updates.** When a GitEdit.md update moved the pinned version, the older install is still there and the login is
 *   still in `CODEX_HOME`: that is no sign-out. The account reads `signing-in` ("Updating Codex… 42%") while the new
 *   version downloads in the background, and calls that need Codex wait for it. That happens only for a user who
 *   signed in from GitEdit.md and did not sign out since (`SIGNED_IN_FLAG` in the home), at most once per process, and
 *   not after a sign-in began (a sign-in installs with its own progress; one that failed or was cancelled does not start
 *   the download again). Signing out does not wait for an update: it fails at once while one runs. Nor does it say it
 *   signed out while the login stays: when the program went missing (security software), an app-server that still
 *   runs logs out, and otherwise it fails and says to sign in (which installs it again) first.
 * - **Threads are models that wait for our tools.** A session is an ephemeral thread with our system prompt as
 *   `baseInstructions`, no environment (no shell, no files) and our tools as dynamic tools in the `gitedit` namespace
 *   (code-mode models get them as direct tools, next to Codex's sandboxed JavaScript `exec`, which can not reach the
 *   repository). History is replayed with `thread/inject_items` as Responses items ({@link codexHistoryItems}). A call
 *   of the model arrives as the server request `item/tool/call`; it stays open until the bridge answers it, and Codex
 *   goes on with the same turn. Codex asking again for a call that is still open (same call id) joins that call: both
 *   requests get its one answer, and the bridge hears of the call once.
 * - **`waiting`.** Codex runs each call as soon as the model's stream has it and tells nothing when the model's
 *   response is complete (its usage comes only after the calls are answered; `item/started` of a call comes right
 *   before the call itself), so the session reports `waiting` once {@link CodexAdapterOptions.quietMs} passed after
 *   the last call without other activity of the turn. Calls that arrive in one burst share a `waiting`; a call the
 *   model streams after a longer pause comes as a further `tool-call` with its own `waiting`. Answering a group early
 *   is safe: Codex collects the answers of all calls of a response, in any order, before it asks the model again.
 * - **Errors** become the chat's notices ({@link codexError}): usage limit → `PERMISSION_DENIED` with Codex's message,
 *   revoked login → `AUTH_REQUIRED`, context limit → `TOO_LARGE`, rate limit → `RATE_LIMITED` (Codex retries
 *   connections itself; nothing here retries).
 *
 * `RuntimeSessionConfig.maxTokens` has no counterpart in Codex (ChatGPT plans take no output limit); the turn ends
 * when the model is done.
 */
export interface CodexAdapterOptions {
  readonly installer: RuntimeInstaller;
  /** `<userData>/ai/codex`: Codex's home (`CODEX_HOME`). Created when missing. */
  readonly home: string;
  /** An empty folder the threads run in (Codex sees no files: `environments: []`). Created when missing. */
  readonly workDir: string;
  /** GitEdit's version, sent as the client's version. */
  readonly clientVersion: string;
  readonly log?: (message: string, err?: unknown) => void;
  /** Starts the runtime (tests pass a fake app-server). Default: `child_process.spawn` with three pipes. */
  readonly spawn?: CodexSpawn;
  /** The environment the runtime's is made from. Default: the host's. */
  readonly env?: NodeJS.ProcessEnv;
  /** How long a turn must be quiet after a tool call before the session reports `waiting`. Default 30 ms. */
  readonly quietMs?: number;
}

/** Starts the runtime's executable with three pipes (`ChildProcessLike`); injectable for tests (D-42). */
export type CodexSpawn = (executable: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => ChildProcessLike;

/** The namespace of our tools in Codex threads (`features.code_mode.direct_only_tool_namespaces` names it too). */
export const CODEX_TOOL_NAMESPACE = 'gitedit';

/** What an open tool call is answered with when the turn is stopped. */
export const NOT_RUN_STOPPED = 'Not run: the request was stopped.';

const QUIET_MS = 30;

/**
 * Codex features switched off (`--disable`): its shell, file, image, browser and computer tools, sub-agents (their
 * tools would otherwise wait behind a `tool_search` tool), apps, plugins, skills, memories, hooks.
 */
export const CODEX_DISABLED_FEATURES: readonly string[] = [
  'shell_tool',
  'unified_exec',
  'view_image',
  'sleep_tool',
  'image_generation',
  'browser_use',
  'computer_use',
  'multi_agent',
  'apps',
  'plugins',
  'skill_search',
  'memories',
  'tool_suggest',
  'standalone_web_search',
  'hooks',
];

/**
 * Codex settings (`-c key=value`, TOML values): no goals, questions to the user or web search; none of Codex's own
 * instructions (skills, permissions, apps, collaboration modes, environment, `AGENTS.md`); no history file; our
 * namespace exposed directly to code-mode models and no sub-agent tools; no analytics or feedback uploads. Where the
 * login is kept depends on the platform ({@link codexCredentialsStore}).
 */
export const CODEX_CONFIG: readonly string[] = [
  'features.goals=false',
  'tools.experimental_request_user_input.enabled=false',
  'web_search="disabled"',
  'skills.include_instructions=false',
  'include_permissions_instructions=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'include_environment_context=false',
  'project_doc_max_bytes=0',
  'history.persistence="none"',
  `features.code_mode={direct_only_tool_namespaces=["${CODEX_TOOL_NAMESPACE}"]}`,
  'features.multi_agent_v2={disable_native_tools=true}',
  'analytics.enabled=false',
  'feedback.enabled=false',
];

/**
 * Where Codex keeps the login (D-42): the OS keychain on Windows and macOS (`auto`: the keychain, else a file in
 * `CODEX_HOME`), the file elsewhere. On Linux without a Secret Service, `auto` tries the keyring again every second
 * while idle and logs two warnings each time, into GitEdit's log; Linux builds are for development.
 */
export function codexCredentialsStore(platform: NodeJS.Platform): 'auto' | 'file' {
  return platform === 'win32' || platform === 'darwin' ? 'auto' : 'file';
}

/** The app-server's command line after the executable (D-42; every name must exist in the pinned runtime, or it exits). */
export function codexArgs(platform: NodeJS.Platform = process.platform): string[] {
  const config = [...CODEX_CONFIG, `cli_auth_credentials_store="${codexCredentialsStore(platform)}"`];
  return ['app-server', ...CODEX_DISABLED_FEATURES.flatMap((f) => ['--disable', f]), ...config.flatMap((c) => ['-c', c])];
}

/**
 * Variables the runtime must not see: API keys and tokens (a key would bill the user's API account instead of the
 * plan, a token would sign Codex in to someone's GitHub), and Codex's own overrides (base URL, originator, home).
 */
const NOT_FOR_CODEX = /^(OPENAI_|CODEX_|AZURE_OPENAI_|ANTHROPIC_)|^(GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/i;
/**
 * Codex's own variables that stay: network settings, not secrets. `CODEX_CA_CERTIFICATE` is the certificate of a
 * company proxy that inspects TLS (Codex reads it before `SSL_CERT_FILE`); without it, sign-in and answers fail there.
 */
const KEEP_FOR_CODEX = /^CODEX_CA_CERTIFICATE$/i;

/** The runtime's environment: the host's without {@link NOT_FOR_CODEX}, with `CODEX_HOME` and the helpers on `PATH`. */
export function codexEnv(base: NodeJS.ProcessEnv, o: { readonly home: string; readonly pathDir: string | null }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && (KEEP_FOR_CODEX.test(k) || !NOT_FOR_CODEX.test(k))) env[k] = v;
  env['CODEX_HOME'] = o.home;
  // Its log goes to GitEdit's log: warnings and errors only, without colour codes.
  env['RUST_LOG'] = 'warn';
  env['NO_COLOR'] = '1';
  if (o.pathDir) {
    // Windows spells it `Path`; a copied environment is case-sensitive.
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = env[key] ? `${o.pathDir}${delimiter}${env[key]}` : o.pathDir;
  }
  return env;
}

/** The Codex account provider (D-42): see {@link CodexAdapterOptions}. */
export function createCodexAdapter(o: CodexAdapterOptions): RuntimeAdapter {
  const log = o.log ?? (() => {});
  const spawn = o.spawn ?? defaultSpawn;
  const quietMs = o.quietMs ?? QUIET_MS;

  interface Server {
    readonly rpc: CodexRpc;
    readonly generation: number;
  }
  let current: Server | null = null;
  let starting: Promise<Server> | null = null;
  let generation = 0;
  let disposed = false;
  /**
   * While a sign-in runs: the latest progress of the newest one (what {@link RuntimeAdapter.account} reports meanwhile),
   * with that sign-in, so one that ends clears only its own.
   */
  let signingIn: { readonly by: object; readonly account: RuntimeAccount } | null = null;
  /** The sign-in that started last; an older one that still runs reports nothing into {@link signingIn}. */
  let latestSignIn: object | null = null;
  const threads = new Map<string, CodexThread>();
  const logins = new Set<LoginWatch>();
  /** The update after a GitEdit.md update that moved Codex's version (see the module comment). */
  const updater = createRuntimeUpdater({ kind: 'codex', name: 'Codex', installer: o.installer, home: o.home, log });

  /** The running app-server, started when needed; `null` when the runtime is not installed. */
  async function connect(signal?: AbortSignal): Promise<Server | null> {
    if (disposed) throw new GitEditError('CANCELLED', 'Codex was stopped.');
    if (current && !current.rpc.closed) return current;
    const runtime = await o.installer.installed('codex');
    if (!runtime) return null;
    if (current && !current.rpc.closed) return current;
    starting ??= start(runtime.executable).finally(() => {
      starting = null;
    });
    return abortable(starting, signal);
  }

  async function start(executable: string): Promise<Server> {
    await mkdir(o.home, { recursive: true });
    await mkdir(o.workDir, { recursive: true });
    // The runtime's helper programs (`rg`), next to `bin/` in the platform package, as Codex's own launcher adds them.
    const pathDir = join(dirname(dirname(executable)), 'codex-path');
    const hasPathDir = await access(pathDir).then(
      () => true,
      () => false,
    );
    const gen = ++generation;
    let child: ChildProcessLike;
    try {
      child = spawn(executable, codexArgs(), {
        cwd: o.workDir,
        env: codexEnv(o.env ?? process.env, { home: o.home, pathDir: hasPathDir ? pathDir : null }),
      });
    } catch (err) {
      // Windows refuses some programs right in `spawn` (a policy block, a quarantined file), not with an `error` event.
      log('codex: the app-server could not be started', err);
      throw codexStartFailure(err);
    }
    const rpc = createCodexRpc({
      child,
      log,
      onNotification: (method, params) => onNotification(method, params),
      onRequest: (method, params) => onRequest(method, params),
      onClose: (reason) => onClosed(gen, reason),
    });
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'gitedit', title: 'GitEdit.md', version: o.clientVersion },
        // `item/completed` repeats every tool result (images included) back to us; nothing here needs it.
        capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: ['item/completed'] },
      });
      rpc.notify('initialized');
    } catch (err) {
      void rpc.close(0);
      throw rpcFailure(err, 'start');
    }
    const server = { rpc, generation: gen };
    if (disposed) {
      void rpc.close();
      throw new GitEditError('CANCELLED', 'Codex was stopped.');
    }
    current = server;
    return server;
  }

  /** The running app-server, after the update that runs or is due; `null` when Codex was never installed. */
  async function ready(signal?: AbortSignal): Promise<Server | null> {
    const server = await connect(signal);
    if (server) return server;
    const u = await updater.begin();
    if (!u) return null;
    const failure = await abortable(u.done, signal);
    if (failure) throw failure;
    return connect(signal);
  }

  function onClosed(gen: number, reason: GitEditError) {
    if (current?.generation === gen) current = null;
    for (const t of threads.values()) if (t.generation === gen) t.lost(reason);
    for (const w of logins) if (w.generation === gen) w.failed(reason);
  }

  const handlers: { [M in keyof CodexServerNotifications]?: (p: CodexServerNotifications[M]) => void } = {
    'account/login/completed': (p) => {
      for (const w of logins) w.completed(p);
    },
    'account/updated': (p) => log(`codex: account ${p.authMode ?? 'signed out'}${p.planType ? ` (${p.planType})` : ''}`),
    // Into the log, for a runtime update that renamed a setting or a feature.
    configWarning: (p) => log(`codex: ${p.summary}${p.details ? ` (${p.details})` : ''}`),
    warning: (p) => log(`codex: ${p.message}`),
    deprecationNotice: (p) => log(`codex: ${p.summary}${p.details ? ` (${p.details})` : ''}`),
  };

  function onNotification(method: string, params: unknown) {
    const handler = handlers[method as keyof CodexServerNotifications] as ((p: unknown) => void) | undefined;
    if (handler) return handler(params);
    const threadId = (params as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId === 'string') threads.get(threadId)?.notify(method, params);
  }

  async function onRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'item/tool/call') throw Object.assign(new Error(`${method} is not supported.`), { rpcCode: -32601 });
    const call = params as DynamicToolCallParams;
    const thread = threads.get(call.threadId);
    return thread ? thread.toolCall(call) : notRun(NOT_RUN_STOPPED);
  }

  async function readAccount(server: Server, signal?: AbortSignal): Promise<RuntimeAccount> {
    return accountOf(await server.rpc.request('account/read', { refreshToken: false }, signal));
  }

  async function signedIn(signal?: AbortSignal): Promise<Server> {
    const server = await ready(signal);
    if (!server || (await readAccount(server, signal)).status !== 'signed-in')
      throw new GitEditError('AUTH_REQUIRED', 'Sign in with ChatGPT to use Codex.', { retryable: false });
    return server;
  }

  /** Watches `account/login/completed` from before `account/login/start`, so a quick completion is not missed. */
  function watchLogin(gen: number): { wait(loginId: string, signal: AbortSignal): Promise<AccountLoginCompletedNotification>; dispose(): void } {
    const seen: AccountLoginCompletedNotification[] = [];
    let waiter: { loginId: string; resolve: (n: AccountLoginCompletedNotification) => void; reject: (e: unknown) => void } | null = null;
    let failure: GitEditError | null = null;
    const matches = (n: AccountLoginCompletedNotification, loginId: string) => n.loginId === null || n.loginId === loginId;
    const w: LoginWatch = {
      generation: gen,
      completed(n) {
        if (waiter && matches(n, waiter.loginId)) waiter.resolve(n);
        else seen.push(n);
      },
      failed(reason) {
        failure = reason;
        waiter?.reject(reason);
      },
    };
    logins.add(w);
    return {
      wait: (loginId, signal) =>
        new Promise((resolve, reject) => {
          const hit = seen.find((n) => matches(n, loginId));
          if (hit) return resolve(hit);
          if (failure) return reject(failure);
          if (signal.aborted) return reject(cancelled());
          const onAbort = () => reject(cancelled());
          signal.addEventListener('abort', onAbort, { once: true });
          waiter = {
            loginId,
            resolve: (n) => {
              signal.removeEventListener('abort', onAbort);
              resolve(n);
            },
            reject: (e) => {
              signal.removeEventListener('abort', onAbort);
              reject(e);
            },
          };
        }),
      dispose: () => void logins.delete(w),
    };
  }

  return {
    kind: 'codex',

    async account() {
      if (signingIn) return signingIn.account;
      if (updater.running) return updater.running.account;
      try {
        const server = await connect();
        if (server) return await readAccount(server);
        // Signed out with the reason; signing in installs the new version again, with its progress.
        const failure = updater.takeFailure();
        if (failure) return { ...SIGNED_OUT, message: failure.message };
        const u = await updater.begin();
        if (u) return u.account;
        // Removed (uninstalled with the app data kept, or by security software) while the sign-in is likely kept.
        return (await wasSignedIn(o.home))
          ? { ...SIGNED_OUT, message: 'Codex needs to be installed again. Sign in to install it; your sign-in may still be kept.' }
          : SIGNED_OUT;
      } catch (err) {
        const e = rpcFailure(err, 'read the account');
        // The program went missing (security software): signing in installs it again, so the row offers that.
        if (e.code === 'NOT_FOUND') return { ...SIGNED_OUT, message: e.message };
        return { status: 'unavailable', name: null, plan: null, verification: null, message: e.message };
      }
    },

    async signIn({ signal, onProgress }) {
      const me = {};
      latestSignIn = me;
      const progress = (p: Partial<RuntimeAccount>) => {
        const account: RuntimeAccount = { status: 'signing-in', name: null, plan: null, verification: null, message: null, ...p };
        if (latestSignIn === me) signingIn = { by: me, account };
        onProgress(account);
      };
      try {
        if (signal.aborted) throw cancelled();
        // A sign-in installs with its own progress; when it fails or is cancelled, no update starts the download again.
        updater.stopAutomatic();
        if (!(await o.installer.installed('codex'))) {
          // An older install (a GitEdit.md update moved the pin) is updated, and its login is likely still valid.
          const older = updater.running !== null || (await updater.older()) !== null;
          const doing = older ? 'Updating Codex…' : 'Downloading Codex…';
          const installing = older ? 'Installing the Codex update…' : 'Installing Codex…';
          progress({ message: doing });
          let shown: string | null = doing;
          await o.installer.ensure('codex', {
            signal,
            onProgress: (received, total) => {
              const message = downloadMessage(doing, installing, received, total);
              if (message === shown) return;
              shown = message;
              progress({ message });
            },
          });
        }
        progress({ message: 'Starting Codex…' });
        const server = await connect(signal);
        if (!server) throw new GitEditError('IO_ERROR', 'Codex could not be installed. Try again.');
        const before = await readAccount(server, signal);
        if (before.status === 'signed-in') {
          await rememberSignedIn(o.home, true, log);
          return before;
        }
        const watch = watchLogin(server.generation);
        const cancelLogin = (loginId: string) =>
          void server.rpc.request('account/login/cancel', { loginId }).catch((e: unknown) => log('codex: cancel sign-in', e));
        try {
          // Sent without the signal: a login Codex starts after a Stop (its callback server holds a port) is cancelled
          // once its id is known.
          const loginStart = server.rpc.request('account/login/start', { type: 'chatgpt' });
          let started: LoginAccountResponse;
          try {
            started = await abortable(loginStart, signal);
          } catch (err) {
            if (signal.aborted)
              void loginStart.then(
                (s) => (s.type === 'chatgpt' ? cancelLogin(s.loginId) : undefined),
                () => {},
              );
            throw err;
          }
          if (started.type !== 'chatgpt') throw new GitEditError('AUTH_FAILED', 'Codex did not start the sign-in with ChatGPT.');
          // The renderer opens the page in the browser as "Sign in with ChatGPT": only OpenAI's own sign-in page goes
          // there, whatever a changed or tampered runtime hands out.
          if (!isOpenAiSignInPage(started.authUrl)) {
            cancelLogin(started.loginId);
            log(`codex: refused the sign-in page ${started.authUrl.slice(0, 200)}`);
            throw new GitEditError('AUTH_FAILED', 'Codex offered a sign-in page that is not OpenAI’s. Signing in was stopped.', { retryable: false });
          }
          // Codex serves the sign-in's callback on this computer; the renderer opens the page in the browser.
          progress({ verification: { url: started.authUrl, code: null } });
          let done: AccountLoginCompletedNotification;
          try {
            done = await watch.wait(started.loginId, signal);
          } catch (err) {
            if (signal.aborted) cancelLogin(started.loginId);
            throw err;
          }
          if (!done.success)
            throw new GitEditError('AUTH_FAILED', done.error ? `Signing in with ChatGPT failed: ${done.error}` : 'Signing in with ChatGPT failed.', {
              retryable: false,
            });
        } finally {
          watch.dispose();
        }
        const after = await readAccount(server, signal);
        if (after.status !== 'signed-in') throw new GitEditError('AUTH_FAILED', 'Signing in with ChatGPT did not finish. Try again.', { retryable: false });
        await rememberSignedIn(o.home, true, log);
        return after;
      } catch (err) {
        if (signal.aborted) throw cancelled();
        throw rpcFailure(err, 'sign in');
      } finally {
        // A sign-in that started meanwhile still runs: its progress stays.
        if (signingIn?.by === me) signingIn = null;
        if (latestSignIn === me) latestSignIn = null;
      }
    },

    async signOut() {
      try {
        const server = await connect();
        if (!server) {
          // The login may be in the OS keychain, which only Codex reaches; signing out does not wait for a download.
          if (updater.running) throw new GitEditError('UNSUPPORTED', 'Codex is being updated. Sign out again once the update is done.');
          if (await updater.older())
            throw new GitEditError('UNSUPPORTED', 'Codex must be updated before it can sign out. Sign in to update it, then sign out.');
          // The program went missing after the user signed in (security software may have removed it): the login stays.
          if (await wasSignedIn(o.home))
            throw new GitEditError(
              'UNSUPPORTED',
              'Codex is missing from this computer (security software may have removed it). Sign in to install it again, then sign out.',
            );
        } else await server.rpc.request('account/logout', undefined);
        // No automatic update for an account that signed out.
        await rememberSignedIn(o.home, false, log);
        return SIGNED_OUT;
      } catch (err) {
        throw rpcFailure(err, 'sign out');
      }
    },

    async models(signal) {
      try {
        const server = await signedIn(signal);
        const out: ModelInfo[] = [];
        const cursors = new Set<string>();
        let cursor: string | null = null;
        do {
          const page: ModelListResponse = await server.rpc.request('model/list', { cursor, limit: 100, includeHidden: false }, signal);
          for (const m of page.data) if (!m.hidden && !out.some((x) => x.id === m.id)) out.push(codexModelInfo(m));
          cursor = page.nextCursor;
          // A cursor seen before would page forever.
          if (cursor !== null && cursors.has(cursor)) break;
          if (cursor !== null) cursors.add(cursor);
        } while (cursor !== null);
        return out;
      } catch (err) {
        throw rpcFailure(err, 'list the models');
      }
    },

    async createSession(config, history, signal) {
      try {
        const server = await signedIn(signal);
        const items = codexHistoryItems(history);
        // Sent without the signal: a thread Codex starts after a Stop would stay loaded until the process ends, so it
        // is unloaded once its id is known (in the background; the Stop does not wait for it).
        const threadStart = server.rpc.request('thread/start', threadStartParams(config, o.workDir));
        let started: ThreadStartResponse;
        try {
          started = await abortable(threadStart, signal);
        } catch (err) {
          if (signal.aborted)
            void threadStart
              .then((s) => server.rpc.request('thread/unsubscribe', { threadId: s.thread.id }))
              .catch((e: unknown) => log('codex: unload a stopped thread', e));
          throw err;
        }
        const thread = codexThread({ server, threadId: started.thread.id, config, quietMs, log, forget: (id) => threads.delete(id) });
        threads.set(thread.threadId, thread);
        try {
          if (items.length) await server.rpc.request('thread/inject_items', { threadId: thread.threadId, items }, signal);
        } catch (err) {
          void thread.session.dispose();
          throw err;
        }
        return thread.session;
      } catch (err) {
        if (signal.aborted) throw cancelled();
        throw rpcFailure(err, 'start the conversation');
      }
    },

    async dispose() {
      disposed = true;
      updater.dispose();
      const stopped = new GitEditError('CANCELLED', 'Codex was stopped.');
      for (const t of threads.values()) t.lost(stopped);
      const pendingStart = starting;
      // A start that is still running ends its process once it is up (or failed on its own).
      if (pendingStart) await pendingStart.then((s) => s.rpc.close()).catch(() => {});
      const server = current;
      current = null;
      if (server) await server.rpc.close();
    },
  };
}

interface LoginWatch {
  readonly generation: number;
  completed(n: AccountLoginCompletedNotification): void;
  failed(reason: GitEditError): void;
}

// ---------------------------------------------------------------------------------------------------- sessions

/** One thread: the {@link RuntimeSession} the bridge sees and the hooks the adapter routes the thread's traffic to. */
interface CodexThread {
  readonly threadId: string;
  readonly generation: number;
  readonly session: RuntimeSession;
  notify(method: string, params: unknown): void;
  toolCall(call: DynamicToolCallParams): Promise<DynamicToolCallResponse>;
  /** The app-server ended: a running turn fails with `reason`, and the session takes no more turns. */
  lost(reason: GitEditError): void;
}

interface TurnState {
  /** Known from `turn/start`'s answer or the turn's first notification. */
  id: string | null;
  start: Promise<unknown>;
  /** `turn/start` answered (before that, a failure is reported by {@link RuntimeSession.send} itself). */
  started: boolean;
  ended: boolean;
  /** We asked Codex to stop it ({@link RuntimeSession.interrupt}). */
  interrupting: boolean;
}

function codexThread(o: {
  readonly server: { readonly rpc: CodexRpc; readonly generation: number };
  readonly threadId: string;
  readonly config: RuntimeSessionConfig;
  readonly quietMs: number;
  readonly log: (message: string, err?: unknown) => void;
  readonly forget: (threadId: string) => void;
}): CodexThread {
  const { rpc } = o.server;
  const { threadId } = o;
  let listener: ((e: RuntimeEvent) => void) | null = null;
  const queue: RuntimeEvent[] = [];
  let flushing = false;
  let turn: TurnState | null = null;
  const endedTurns = new Set<string>();
  /**
   * Tool calls Codex waits for: the JSON-RPC answers of each (one, or more when Codex asked again for a call that was
   * still open: they all get its answer).
   */
  const open = new Map<string, ((r: DynamicToolCallResponse) => void)[]>();
  /** Calls reported since the last `waiting`. */
  let unannounced: string[] = [];
  let quiet: ReturnType<typeof setTimeout> | null = null;
  /** `thread/tokenUsage/updated` total last reported (the same total again is the same model call). */
  let lastTotal = -1;
  /** The reasoning item and part the last thinking delta belonged to (a new one starts a new paragraph). */
  let thinkingPart: string | null = null;
  let dead: GitEditError | null = null;
  let disposed = false;

  const flush = () => {
    if (flushing) return;
    flushing = true;
    try {
      // The listener may unsubscribe (or a new one take over) while it handles an event.
      for (let l = listener; l && queue.length; l = listener) {
        const e = queue.shift()!;
        try {
          l(e);
        } catch (err) {
          o.log('codex: an event listener failed', err);
        }
      }
    } finally {
      flushing = false;
    }
  };
  /** Events wait in order while nobody listens (between two requests of the bridge). */
  const emit = (e: RuntimeEvent) => {
    queue.push(e);
    flush();
  };

  const clearQuiet = () => {
    if (quiet) clearTimeout(quiet);
    quiet = null;
  };
  const armQuiet = () => {
    clearQuiet();
    quiet = setTimeout(() => {
      quiet = null;
      const waiting = unannounced.some((id) => open.has(id));
      unannounced = [];
      if (waiting && turn && !turn.ended && !turn.interrupting) emit({ type: 'waiting' });
    }, o.quietMs);
  };
  /** The model is still producing its response: a pending `waiting` waits for quiet again. */
  const activity = () => {
    if (unannounced.length) armQuiet();
  };

  const answerOpen = (text: string) => {
    for (const waiting of open.values()) for (const resolve of waiting) resolve(notRun(text));
    open.clear();
    unannounced = [];
    clearQuiet();
  };

  const endTurn = (t: TurnState) => {
    t.ended = true;
    if (t.id) endedTurns.add(t.id);
    // Codex dropped the calls of a finished turn already; the answers only close our side of the requests.
    answerOpen(NOT_RUN_STOPPED);
  };

  const fail = (t: TurnState, error: GitEditError) => {
    if (t.ended) return;
    endTurn(t);
    emit({ type: 'error', error });
  };

  /** The running turn, when a notification of `turnId` belongs to it (nothing of a turn being stopped gets through). */
  const turnFor = (turnId: string | undefined): TurnState | null => {
    const t = turn;
    if (!t || t.ended || t.interrupting) return null;
    if (turnId) {
      if (endedTurns.has(turnId)) return null;
      if (t.id === null) t.id = turnId;
      else if (t.id !== turnId) return null;
    }
    return t;
  };

  const thinking = (part: string, delta: string) => {
    if (!delta) return;
    if (thinkingPart !== null && thinkingPart !== part) emit({ type: 'thinking', text: '\n\n' });
    thinkingPart = part;
    emit({ type: 'thinking', text: delta });
  };

  const handlers: { [M in keyof CodexServerNotifications]?: (p: CodexServerNotifications[M], t: TurnState) => void } = {
    'item/agentMessage/delta': (p) => {
      activity();
      if (p.delta) emit({ type: 'text', text: p.delta });
    },
    'item/reasoning/summaryTextDelta': (p) => {
      activity();
      thinking(`${p.itemId}:s${p.summaryIndex}`, p.delta);
    },
    'item/reasoning/textDelta': (p) => {
      activity();
      thinking(`${p.itemId}:c${p.contentIndex}`, p.delta);
    },
    'item/reasoning/summaryPartAdded': () => activity(),
    'item/started': () => activity(),
    'thread/tokenUsage/updated': (p) => {
      const { total, last } = p.tokenUsage;
      if (total.totalTokens === lastTotal) return;
      lastTotal = total.totalTokens;
      emit({
        type: 'usage',
        usage: {
          inputTokens: Math.max(0, last.inputTokens - last.cachedInputTokens),
          outputTokens: last.outputTokens,
          cacheReadTokens: last.cachedInputTokens,
          cacheWriteTokens: last.cacheWriteInputTokens ?? 0,
        },
      });
    },
    'turn/completed': (p, t) => completed(t, p.turn.status, p.turn.error),
    error: (p, t) => {
      if (p.willRetry) return o.log(`codex: ${p.error.message} (Codex tries again)`);
      fail(t, codexError(p.error));
    },
  };

  const completed = (t: TurnState, status: TurnStatus, error: TurnError | null) => {
    if (t.ended) return;
    if (status === 'completed') {
      endTurn(t);
      emit({ type: 'turn-end', stop: 'end' });
    } else if (status === 'failed') fail(t, codexError(error));
    else if (status === 'interrupted') {
      // Stopped by us: the bridge stopped listening. Stopped by Codex itself: the request ends as stopped.
      if (t.interrupting) endTurn(t);
      else fail(t, new GitEditError('CANCELLED', 'Codex stopped the answer.'));
    }
  };

  const session: RuntimeSession = {
    async send(message) {
      if (disposed) throw new GitEditError('INVALID_ARGUMENT', 'This Codex conversation has ended.');
      if (dead) throw dead;
      if (turn && !turn.ended) throw new GitEditError('INVALID_ARGUMENT', 'Codex is still answering.');
      const input: UserInput[] = [];
      if (message.text || !message.images.length) input.push({ type: 'text', text: message.text, text_elements: [] });
      for (const image of message.images) input.push({ type: 'image', url: dataUrl(image) });
      const params: TurnStartParams = { threadId, input, ...(o.config.effort ? { effort: o.config.effort } : {}) };
      thinkingPart = null;
      const t: TurnState = { id: null, start: Promise.resolve(), started: false, ended: false, interrupting: false };
      t.start = rpc.request('turn/start', params).then((r) => {
        t.started = true;
        t.id ??= r.turn.id;
        if (t.ended) endedTurns.add(t.id);
      });
      turn = t;
      try {
        await t.start;
      } catch (err) {
        if (!t.ended) endTurn(t);
        throw rpcFailure(err, 'start the answer');
      }
    },

    async answer(callId, result) {
      const waiting = open.get(callId);
      if (!waiting) return o.log(`codex: no open tool call ${callId}`);
      open.delete(callId);
      unannounced = unannounced.filter((id) => id !== callId);
      const response = toolResponse(result);
      for (const resolve of waiting) resolve(response);
    },

    onEvent(l) {
      listener = l;
      queueMicrotask(flush);
      return () => {
        if (listener === l) listener = null;
      };
    },

    async interrupt() {
      const t = turn;
      if (!t || t.ended) return;
      t.interrupting = true;
      answerOpen(NOT_RUN_STOPPED);
      // What the stopped turn produced while nobody listened is not for the next request.
      queue.length = 0;
      try {
        await t.start;
      } catch {
        return;
      }
      if (t.ended || !t.id) return;
      try {
        // Codex answers once the turn is aborted.
        await rpc.request('turn/interrupt', { threadId, turnId: t.id });
      } catch (err) {
        // It finished on its own meanwhile, or the app-server is gone.
        o.log('codex: interrupt', err);
      }
      if (!t.ended) endTurn(t);
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      await session.interrupt();
      listener = null;
      queue.length = 0;
      o.forget(threadId);
      // An ephemeral thread lives in the app-server's memory until no connection is subscribed to it.
      if (!rpc.closed) await rpc.request('thread/unsubscribe', { threadId }).catch((err: unknown) => o.log('codex: unsubscribe', err));
    },
  };

  return {
    threadId,
    generation: o.server.generation,
    session,
    notify(method, params) {
      const handler = handlers[method as keyof CodexServerNotifications] as ((p: unknown, t: TurnState) => void) | undefined;
      if (!handler) return;
      const p = params as { turnId?: unknown; turn?: { id?: unknown } } | null;
      const turnId = typeof p?.turnId === 'string' ? p.turnId : typeof p?.turn?.id === 'string' ? p.turn.id : undefined;
      const t = turnFor(turnId);
      if (t) handler(params, t);
    },
    async toolCall(call) {
      const t = turnFor(call.turnId);
      if (disposed || !t) return notRun(NOT_RUN_STOPPED);
      // Only our namespace holds tools; anything else is not ours to run.
      if (call.namespace !== CODEX_TOOL_NAMESPACE) return notRun(`The tool ${call.tool} is not available.`);
      return new Promise<DynamicToolCallResponse>((resolve) => {
        const waiting = open.get(call.callId);
        if (waiting) {
          // Codex asks again for a call that is still open: it gets the same answer. Announcing it again would make a
          // second `waiting` with no new call, which the bridge must take for a runtime that waits for nothing it knows.
          waiting.push(resolve);
          return;
        }
        open.set(call.callId, [resolve]);
        unannounced.push(call.callId);
        const input = typeof call.arguments === 'object' && call.arguments !== null && !Array.isArray(call.arguments) ? call.arguments : {};
        emit({ type: 'tool-call', id: call.callId, name: call.tool, input: input as Record<string, unknown> });
        armQuiet();
      });
    },
    lost(reason) {
      dead = reason;
      o.forget(threadId);
      const t = turn;
      // A turn Codex has not confirmed yet fails through `send`; one being stopped needs no notice.
      if (t && !t.ended) {
        if (t.interrupting || !t.started) endTurn(t);
        else fail(t, reason);
      } else if (!disposed) {
        // Between turns too: the bridge then drops the session, and the next message starts a new one with the history
        // instead of failing in `send`.
        emit({ type: 'error', error: reason });
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------- mapping

/** Our tools in our namespace, the system prompt replacing Codex's, no environment, nothing on disk. */
function threadStartParams(config: RuntimeSessionConfig, workDir: string): ThreadStartParams {
  return {
    model: config.model,
    cwd: workDir,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    baseInstructions: config.system,
    ephemeral: true,
    environments: [],
    ...(config.tools.length
      ? {
          dynamicTools: [
            {
              type: 'namespace',
              name: CODEX_TOOL_NAMESPACE,
              description: 'GitEdit.md tools for the docs',
              tools: config.tools.map((t: ModelTool) => ({ type: 'function', name: t.name, description: t.description, inputSchema: schemaOf(t.inputSchema) })),
            },
          ],
        }
      : {}),
  };
}

function schemaOf(schema: Readonly<Record<string, unknown>>): JsonValue {
  const { $schema: _drop, ...rest } = schema as Record<string, unknown>;
  return rest as JsonValue;
}

/**
 * Earlier turns as the Responses items `thread/inject_items` takes, made with `openAiResponsesBody` (the request
 * format of OpenAI's own API) and put into Codex's stricter item shape:
 * - messages get their `type: 'message'` and content parts (text as `input_text` / `output_text`, images as data URLs);
 * - function calls get our namespace (`{ namespace: 'gitedit', name: 'read_page' }`, as the model calls them in a thread);
 * - reasoning items of OpenAI's API are left out (their encrypted content belongs to another account or session);
 * - a call without a result (a stopped request) gets one saying it was not run, and a result without its call is left
 *   out: the Responses API refuses both.
 */
export function codexHistoryItems(history: readonly ChatMessage[]): JsonValue[] {
  if (!history.length) return [];
  const body = openAiResponsesBody({ model: '', system: '', messages: history, tools: [], maxTokens: 1, effort: null, cache: false });
  const items: Record<string, unknown>[] = [];
  for (const it of (body['input'] ?? []) as Record<string, unknown>[]) {
    const role = it['role'];
    if (it['type'] === undefined && (role === 'user' || role === 'assistant')) {
      const content = it['content'];
      items.push({
        type: 'message',
        role,
        content: typeof content === 'string' ? [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }] : content,
      });
    } else if (it['type'] === 'function_call') items.push({ ...it, namespace: CODEX_TOOL_NAMESPACE });
    else if (it['type'] === 'function_call_output') items.push(it);
  }
  const calls = new Set(items.filter((i) => i['type'] === 'function_call').map((i) => i['call_id']));
  const results = new Set(items.filter((i) => i['type'] === 'function_call_output').map((i) => i['call_id']));
  const out: Record<string, unknown>[] = [];
  let unanswered: unknown[] = [];
  const closeGroup = () => {
    for (const id of unanswered) out.push({ type: 'function_call_output', call_id: id, output: NOT_RUN_STOPPED });
    unanswered = [];
  };
  for (const it of items) {
    if (it['type'] !== 'function_call') closeGroup();
    if (it['type'] === 'function_call_output' && !calls.has(it['call_id'])) continue;
    out.push(it);
    if (it['type'] === 'function_call' && !results.has(it['call_id'])) unanswered.push(it['call_id']);
  }
  closeGroup();
  return out as JsonValue[];
}

const dataUrl = (i: ImageData) => `data:${i.mediaType};base64,${i.data}`;

/** A tool result as Codex takes it; an error says so in its text (the model does not see `success`). */
function toolResponse(result: { readonly content: readonly ToolResultContent[]; readonly isError: boolean }): DynamicToolCallResponse {
  const items: DynamicToolCallOutputContentItem[] = [];
  let marked = !result.isError;
  for (const c of result.content) {
    if (c.type === 'text') {
      items.push({ type: 'inputText', text: marked ? c.text : `Error: ${c.text}` });
      marked = true;
    } else items.push({ type: 'inputImage', imageUrl: dataUrl(c) });
  }
  if (!marked) items.unshift({ type: 'inputText', text: 'Error.' });
  if (!items.length) items.push({ type: 'inputText', text: '' });
  return { contentItems: items, success: !result.isError };
}

function notRun(text: string): DynamicToolCallResponse {
  return { contentItems: [{ type: 'inputText', text }], success: false };
}

const PLANS: Partial<Record<PlanType, string>> = {
  free: 'ChatGPT Free',
  go: 'ChatGPT Go',
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  prolite: 'ChatGPT Pro Lite',
  promax: 'ChatGPT Pro Max',
  // OpenAI renamed ChatGPT Team to ChatGPT Business; the plan id stayed.
  team: 'ChatGPT Business',
  business: 'ChatGPT Business',
  self_serve_business_prolite: 'ChatGPT Business',
  self_serve_business_usage_based: 'ChatGPT Business',
  enterprise: 'ChatGPT Enterprise',
  ent26: 'ChatGPT Enterprise',
  enterprise_cbp_automation: 'ChatGPT Enterprise',
  enterprise_cbp_usage_based: 'ChatGPT Enterprise',
  edu: 'ChatGPT Edu',
  edu_plus: 'ChatGPT Edu',
  edu_pro: 'ChatGPT Edu',
};

/** The plan's name as ChatGPT shows it, or `null` (unknown, or a plan newer than this list). */
export function codexPlanName(plan: PlanType | string): string | null {
  return PLANS[plan as PlanType] ?? null;
}

function accountOf(res: GetAccountResponse): RuntimeAccount {
  const a: Account | null = res.account;
  if (!a) return SIGNED_OUT;
  const signedIn = (name: string | null, plan: string | null): RuntimeAccount => ({ status: 'signed-in', name, plan, verification: null, message: null });
  if (a.type === 'chatgpt') return signedIn(a.email, codexPlanName(a.planType));
  return signedIn(a.type === 'apiKey' ? 'API key' : null, null);
}

/**
 * A model of the user's plan (`model/list`): every effort it offers (Low to Ultra, FR-AI-30), whether it reads images,
 * and whether Codex names another model as its upgrade (it is outdated then, D-42).
 */
export function codexModelInfo(m: Model): ModelInfo {
  const efforts = new Set(m.supportedReasoningEfforts.map((e) => e.reasoningEffort));
  return {
    id: m.id,
    name: m.displayName || m.id,
    efforts: knownEfforts(efforts),
    images: m.inputModalities.includes('image'),
    contextWindow: null,
    maxOutput: null,
    ...(m.upgrade ? { outdated: true } : {}),
  };
}

const TOO_LONG = /context window|context length|too long|too many tokens/i;

/** A failed turn's error as the chat's notice (D-42). */
export function codexError(error: TurnError | null): GitEditError {
  const message = error?.message?.trim() || 'Codex could not answer.';
  const info = error?.codexErrorInfo ?? null;
  const kind = typeof info === 'string' ? info : info && typeof info === 'object' ? (Object.keys(info)[0] ?? '') : '';
  const status = info && typeof info === 'object' ? ((Object.values(info)[0] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode ?? null) : null;
  const authRequired = () => new GitEditError('AUTH_REQUIRED', 'Sign in to Codex again.', { retryable: false });
  switch (kind) {
    case 'usageLimitExceeded':
    case 'sessionBudgetExceeded':
    case 'cyberPolicy':
    case 'misalignmentPolicyViolation':
    case 'tooManyDenials':
      return new GitEditError('PERMISSION_DENIED', message, { retryable: false });
    case 'unauthorized':
      return authRequired();
    case 'contextWindowExceeded':
      return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
    case 'rateLimitExceeded':
      return new GitEditError('RATE_LIMITED', message, { retryable: true });
    case 'serverOverloaded':
    case 'flexUnavailable':
      return new GitEditError('RATE_LIMITED', 'ChatGPT is busy right now. Try again in a moment.', { retryable: true });
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
    case 'internalServerError':
      if (status === 401) return authRequired();
      if (status === 429) return new GitEditError('RATE_LIMITED', message, { retryable: true });
      if (status === 413) return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
      return new GitEditError('NETWORK', `Codex could not reach ChatGPT: ${message}`, { retryable: true });
    default:
      if (/usage limit/i.test(message)) return new GitEditError('PERMISSION_DENIED', message, { retryable: false });
      if (/rate limit/i.test(message)) return new GitEditError('RATE_LIMITED', message, { retryable: true });
      if (TOO_LONG.test(message)) return new GitEditError('TOO_LARGE', 'The conversation is too long for the model.');
      if (/unauthori[sz]ed|\b401\b|sign in again|log ?in again/i.test(message)) return authRequired();
      if (kind === 'badRequest') return new GitEditError('INVALID_ARGUMENT', `Codex refused the request: ${message}`);
      return new GitEditError('INTERNAL', `Codex could not answer: ${message}`);
  }
}

/** A failure of a call into the app-server, as the chat says it (the server's own errors carry `details.rpcCode`). */
function rpcFailure(err: unknown, what: string): GitEditError {
  if (isGitEditError(err)) {
    if (err.details && 'rpcCode' in err.details) {
      if (/unauthori[sz]ed|not (signed|logged) in|log ?in required/i.test(err.message))
        return new GitEditError('AUTH_REQUIRED', 'Sign in to Codex again.', { cause: err, retryable: false });
      return new GitEditError('INTERNAL', `Codex could not ${what}: ${err.message}`, { cause: err, details: err.details });
    }
    return err;
  }
  return new GitEditError('INTERNAL', `Codex could not ${what}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/** OpenAI's sign-in page (`https://auth.openai.com/…`), the only page a sign-in opens in the browser (D-42). */
export function isOpenAiSignInPage(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'auth.openai.com' && u.port === '' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

const defaultSpawn: CodexSpawn = (executable, args, options) =>
  nodeSpawn(executable, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
