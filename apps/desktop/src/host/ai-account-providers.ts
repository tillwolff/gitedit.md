import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { GitEditError, toGitEditError } from '@gitedit/platform';
import type { ConnectionTest, ModelInfo, ModelRequest, ModelStreamEvent } from '@gitedit/ai';
import { createClaudeAdapter } from './ai-claude';
import { createCodexAdapter } from './ai-codex';
import { createCopilotAdapter } from './ai-copilot';
import { createRuntimeBridge, type RuntimeBridge } from './ai-runtime-bridge';
import { createRuntimeInstaller } from './ai-runtime-install';
import type { RuntimeAccount, RuntimeAdapter, RuntimeInstaller, RuntimeKind } from './ai-runtime-types';

/**
 * The account providers of the host (D-42): GitHub Copilot and Codex, each a runtime downloaded on first sign-in
 * ({@link createRuntimeInstaller}), driven by its adapter, with a bridge that turns GitEdit's model requests into
 * runtime sessions. Everything lives under `<userData>/ai/`: `runtimes/` (the downloads; see {@link aiRuntimesDir} for
 * Windows, with GitHub Copilot's cache in `cache/` next to them), `copilot/` and `codex/` (each runtime's home with its
 * login and session files), `work/` (an empty working folder: the runtimes never see a repository).
 *
 * Sign-out ends the provider's sessions (waiting at most {@link END_SESSIONS_MS} for them), runs the adapter's logout,
 * and ends the sessions again once the logout is over. Meanwhile the provider's requests, model lists, connection tests and
 * sign-ins wait for it, so none of them gets a session of the account that goes; one whose signal aborts meanwhile
 * fails at once with `CANCELLED`. The whole sign-out has a time limit
 * ({@link SIGN_OUT_MS}): a runtime that stopped answering fails it with `TIMEOUT` instead of a sign-out that never ends,
 * and fails what waits for it the same way. GitHub Copilot's token entered or removed ({@link AccountProviders.useToken})
 * is a change of account like a sign-out: what needs the runtime waits for it the same way.
 */
export interface AccountProviders {
  stream(kind: RuntimeKind, request: ModelRequest, signal: AbortSignal, onEvent: (event: ModelStreamEvent) => void): Promise<void>;
  models(kind: RuntimeKind, signal?: AbortSignal): Promise<ModelInfo[]>;
  test(kind: RuntimeKind, model: string): Promise<ConnectionTest>;
  account(kind: RuntimeKind): Promise<RuntimeAccount>;
  signIn(kind: RuntimeKind, o: { readonly signal: AbortSignal; readonly onProgress: (account: RuntimeAccount) => void }): Promise<RuntimeAccount>;
  /** Signs out of the provider (see above); `TIMEOUT` when the runtime does not finish in {@link SIGN_OUT_MS}. */
  signOut(kind: RuntimeKind): Promise<RuntimeAccount>;
  /**
   * GitHub Copilot: the user's token from main, or `null` once it is removed ({@link RuntimeAdapter.useToken}). The
   * sessions of the old identity end first (waiting at most {@link END_SESSIONS_MS}), and requests wait until the
   * runtime of the new one is set up, as for a sign-out; `UNSUPPORTED` for Codex.
   */
  useToken(kind: RuntimeKind, token: string | null): Promise<void>;
  /** A chat was deleted: its runtime sessions go too. */
  forget(session: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * How long sign-out waits for the provider's sessions to end before it runs the logout anyway (D-42): a runtime that
 * stopped answering would otherwise hold the sign-out at an interrupt.
 */
export const END_SESSIONS_MS = 3000;
/**
 * How long a whole sign-out may take (D-42): long enough for a runtime that must start first on a slow computer
 * (security software scanning the program), short enough that a runtime that stopped answering ends in a message.
 */
export const SIGN_OUT_MS = 30_000;

export function createAccountProviders(o: {
  /** `<userData>/ai`. */
  readonly dir: string;
  /** Where the runtimes are downloaded ({@link aiRuntimesDir}); default `<dir>/runtimes`. */
  readonly runtimesDir?: string;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly clientVersion: string;
  /** The user's home folder, where Claude Code's native installer puts it (D-58). Default: `os.homedir()`. */
  readonly home?: string;
  readonly log?: (message: string, err?: unknown) => void;
  /** Tests: other adapters or installer. */
  readonly adapters?: Partial<Record<RuntimeKind, RuntimeAdapter>>;
  readonly installer?: RuntimeInstaller;
  /** Tests: {@link END_SESSIONS_MS} and {@link SIGN_OUT_MS}. */
  readonly endSessionsMs?: number;
  readonly signOutMs?: number;
}): AccountProviders {
  const endSessionsMs = o.endSessionsMs ?? END_SESSIONS_MS;
  const signOutMs = o.signOutMs ?? SIGN_OUT_MS;
  const runtimesDir = o.runtimesDir ?? join(o.dir, 'runtimes');
  const installer = o.installer ?? createRuntimeInstaller({ dir: runtimesDir, fetch: o.fetch, ...(o.log ? { log: o.log } : {}) });
  const cacheDir = runtimeCacheDir(runtimesDir);
  const workDir = join(o.dir, 'work');
  // The runtimes start in this folder; it stays empty (made before their first start).
  const ready = mkdir(workDir, { recursive: true }).catch((err: unknown) => o.log?.('the AI work folder could not be made', err));
  const common = { installer, workDir, clientVersion: o.clientVersion, ...(o.log ? { log: o.log } : {}) };
  const adapters: Record<RuntimeKind, RuntimeAdapter> = {
    copilot: o.adapters?.copilot ?? createCopilotAdapter({ ...common, home: join(o.dir, 'copilot'), cacheDir: join(cacheDir, 'copilot') }),
    codex: o.adapters?.codex ?? createCodexAdapter({ ...common, home: join(o.dir, 'codex') }),
    claude: o.adapters?.claude ?? createClaudeAdapter({ workDir, home: o.home ?? homedir(), clientVersion: o.clientVersion, ...(o.log ? { log: o.log } : {}) }),
  };
  const bridges: Record<RuntimeKind, RuntimeBridge> = {
    copilot: createRuntimeBridge(adapters.copilot, o.log ? { log: o.log } : {}),
    codex: createRuntimeBridge(adapters.codex, o.log ? { log: o.log } : {}),
    claude: createRuntimeBridge(adapters.claude, o.log ? { log: o.log } : {}),
  };
  /** Each runtime's model list, for the connection test's "reads images". */
  const listed = new Map<RuntimeKind, ModelInfo[]>();
  /**
   * The change of account that runs per runtime (a sign-out, or GitHub Copilot's token entered or removed), until it is
   * over (also past its time limit: one that never ends keeps the provider closed until GitEdit.md restarts), when its
   * time is up, and what waiting for it fails with then.
   */
  const changing = new Map<RuntimeKind, { readonly over: Promise<void>; readonly deadline: number; readonly timeout: () => GitEditError }>();

  /**
   * Waits for a change of account of `kind` that runs, so what comes next gets no session of the account that goes;
   * `TIMEOUT` when the change does not finish in time (at once after its time is up), `CANCELLED` as soon as `signal`
   * aborts (Stop in the chat, Cancel of a sign-in). A call that passed here just before a change began is covered by the
   * change itself: it ends the sessions before it reaches the runtime and again once it is over.
   */
  async function afterChange(kind: RuntimeKind, signal?: AbortSignal): Promise<void> {
    for (let running = changing.get(kind); running; running = changing.get(kind)) {
      if (!(await orCancelled(within(running.over, Math.max(0, running.deadline - Date.now())), signal))) throw running.timeout();
    }
  }

  /**
   * Runs a change of account of `kind`: what needs the runtime waits for it ({@link afterChange}), and once it is over
   * (whenever that is) the sessions end again, so one that started before the change reached the runtime goes too.
   */
  function changeAccount<T>(kind: RuntimeKind, work: () => Promise<T>, timeout: () => GitEditError): Promise<T> {
    const running = work();
    const entry = {
      over: running.then(
        () => {},
        () => {},
      ),
      deadline: Date.now() + signOutMs,
      timeout,
    };
    changing.set(kind, entry);
    void entry.over.then(async () => {
      if (changing.get(kind) === entry) changing.delete(kind);
      await bridges[kind].dispose().catch((err: unknown) => o.log?.('AI runtime: ending the sessions after a change of account failed', err));
    });
    return running;
  }

  async function endSessionsAndLogOut(kind: RuntimeKind): Promise<RuntimeAccount> {
    // Sessions of the account that signs out must not go on; one that does not end in time is left to end on its own.
    await within(bridges[kind].dispose(), endSessionsMs);
    listed.delete(kind);
    return adapters[kind].signOut();
  }

  return {
    async stream(kind, request, signal, onEvent) {
      await ready;
      await afterChange(kind, signal);
      return bridges[kind].stream(request, signal, onEvent);
    },
    async models(kind, signal) {
      await ready;
      await afterChange(kind, signal);
      const models = await adapters[kind].models(signal);
      listed.set(kind, models);
      return models;
    },
    async test(kind, model) {
      await ready;
      if (!model) return { ok: false, tools: null, images: null, message: 'Choose a model first.' };
      try {
        await afterChange(kind);
      } catch (err) {
        return { ok: false, tools: null, images: null, message: toGitEditError(err).message };
      }
      const result = await bridges[kind].test(model);
      const info = listed.get(kind)?.find((m) => m.id === model);
      return { ...result, images: info?.images ?? result.images };
    },
    account: (kind) => adapters[kind].account(),
    async signIn(kind, opts) {
      await ready;
      await afterChange(kind, opts.signal);
      return adapters[kind].signIn(opts);
    },
    async signOut(kind) {
      // One change at a time: a second one waits for the first, then signs out again.
      await afterChange(kind);
      const running = changeAccount(
        kind,
        () => endSessionsAndLogOut(kind),
        () => signOutTimeout(kind),
      );
      const done = await within(running, signOutMs, true);
      if (!done) throw signOutTimeout(kind);
      return done.value;
    },
    async useToken(kind, token) {
      const adapter = adapters[kind];
      const use = adapter.useToken;
      if (!use) throw new GitEditError('UNSUPPORTED', 'Only GitHub Copilot signs in with a token.');
      await ready;
      await afterChange(kind);
      // As for a sign-out: no session of the account that goes is used again, and none starts until the runtime of the
      // new one is set up.
      await changeAccount(
        kind,
        async () => {
          await within(bridges[kind].dispose(), endSessionsMs);
          listed.delete(kind);
          await use.call(adapter, token);
        },
        () => tokenTimeout(kind),
      );
    },
    async forget(session) {
      await Promise.all(Object.values(bridges).map((b) => b.forget(session)));
    },
    async dispose() {
      // Together, not one after the other: the bridges wait for each session's interrupt, and a runtime that stopped
      // answering would hold them (and the host's exit) forever. The adapters end their runtimes after a short time,
      // which fails what still waits.
      await Promise.all([
        ...Object.values(bridges).map((b) => b.dispose().catch(() => {})),
        ...Object.values(adapters).map((a) => a.dispose().catch(() => {})),
      ]);
    },
  };
}

/**
 * Where the runtimes are downloaded (D-42): `<userData>/ai/runtimes`, except on Windows when `userData` is in the
 * roaming profile (`%APPDATA%`, Electron's default). Domains sync that folder at every sign-in and sign-out, and the
 * runtimes are 160 to 600 MB of programs that can be downloaded again, so they go to the same place under
 * `%LOCALAPPDATA%`, with GitHub Copilot's cache next to them ({@link runtimeCacheDir}). A `userData` elsewhere (tests, portable setups) keeps
 * them next to it.
 */
export function aiRuntimesDir(o: {
  readonly platform: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataDir: string;
}): string {
  const fallback = join(o.userDataDir, 'ai', 'runtimes');
  const roaming = o.env['APPDATA']?.trim();
  const local = o.env['LOCALAPPDATA']?.trim();
  if (o.platform !== 'win32' || !roaming || !local) return fallback;
  const rel = win32.relative(roaming, o.userDataDir);
  if (!rel || rel.startsWith('..') || win32.isAbsolute(rel)) return fallback;
  return win32.join(local, rel, 'ai', 'runtimes');
}

/**
 * `{ value }` of `p` when it settles within `ms`, else `null`. A rejection rejects when `rejects` is set, else it counts
 * as settled (`{ value: undefined }`).
 */
function within<T>(p: Promise<T>, ms: number, rejects = false): Promise<{ readonly value: T } | null> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(null), ms);
    (t as { unref?: () => void }).unref?.();
    p.then(
      (value) => {
        clearTimeout(t);
        resolve({ value });
      },
      (err: unknown) => {
        clearTimeout(t);
        if (rejects) reject(err);
        else resolve({ value: undefined as T });
      },
    );
  });
}

/** `p`, or `CANCELLED` as soon as `signal` aborts (what `p` waits for goes on). */
function orCancelled<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(stopped());
  return new Promise((resolve, reject) => {
    const abort = () => reject(stopped());
    signal.addEventListener('abort', abort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(err);
      },
    );
  });
}

function stopped(): GitEditError {
  return new GitEditError('CANCELLED', 'Stopped.');
}

function signOutTimeout(kind: RuntimeKind): GitEditError {
  const name = kind === 'copilot' ? 'GitHub Copilot' : kind === 'claude' ? 'Claude Code' : 'Codex';
  return new GitEditError('TIMEOUT', `${name} did not finish signing out. Try again, or restart GitEdit.md if it keeps happening.`, { retryable: true });
}

function tokenTimeout(kind: RuntimeKind): GitEditError {
  const name = kind === 'copilot' ? 'GitHub Copilot' : kind === 'claude' ? 'Claude Code' : 'Codex';
  return new GitEditError('TIMEOUT', `${name} did not finish switching to the new sign-in. Try again, or restart GitEdit.md if it keeps happening.`, {
    retryable: true,
  });
}

/**
 * Where the runtimes keep their caches: `cache/` next to the downloads (`<…>/ai/cache`), so out of the roaming profile
 * on Windows like them, while the logins stay in the homes. Only GitHub Copilot takes one (`cache/copilot`); Codex
 * keeps everything in its home. The Windows uninstaller removes it with the runtimes (build/installer.nsh).
 */
export function runtimeCacheDir(runtimesDir: string): string {
  return join(dirname(runtimesDir), 'cache');
}

/** The runtime of an account provider, or `INVALID_ARGUMENT`. */
export function runtimeKind(kind: string): RuntimeKind {
  if (kind === 'copilot' || kind === 'codex' || kind === 'claude') return kind;
  throw new GitEditError('INVALID_ARGUMENT', `${kind} is not an account provider.`);
}
