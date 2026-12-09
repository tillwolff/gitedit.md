import { spawn as nodeSpawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import {
  CLAUDE_CODE_NOT_INSTALLED,
  CLAUDE_CODE_NOT_SIGNED_IN,
  knownEfforts,
  modelDisplayName,
  type ChatMessage,
  type Effort,
  type ImageData,
  type ModelInfo,
  type ModelTool,
  type ToolResultContent,
  type Usage,
} from '@gitedit/ai';
import { copilotTranscript } from './ai-copilot';
import { abortable } from './ai-runtime-update';
import type { ChildProcessLike } from './codex-rpc';
import { SIGNED_OUT, type RuntimeAccount, type RuntimeAdapter, type RuntimeEvent, type RuntimeSession } from './ai-runtime-types';

/**
 * Claude with the user's own Claude plan (F45, D-58): the Claude Code that the user installed and signed in to
 * themselves, run unchanged as a {@link RuntimeAdapter}. Anthropic does not allow other apps to offer a Claude sign-in or
 * to use Claude plan credentials, but it allows a user to sign in to the unmodified Claude Code program with their own
 * plan, also inside another product. So GitEdit.md:
 *
 * - **finds** Claude Code ({@link findClaude}: `PATH`, then the places its installers use) and never downloads it;
 * - **never signs in, signs out or touches a token**: it asks `claude auth status --json` who is signed in, and tells the
 *   user to sign in in Claude Code itself; the environment reaches Claude Code unchanged, so every sign-in method it
 *   has keeps working (an `ANTHROPIC_API_KEY` there bills that key, which Settings says);
 * - **runs the unchanged program** in print mode with the stream-json protocol on stdio
 *   ({@link claudeArgs}): no built-in tools (`--tools ""`), no slash commands, the user's customizations (CLAUDE.md,
 *   hooks, plugins, MCP servers) off (`--safe-mode`, `--strict-mcp-config`), no session files, nobody to ask for
 *   permissions. Our system prompt goes in the `initialize` request (no command-line limit), our tools as an MCP server
 *   that lives in this process (`sdkMcpServers`): Claude Code asks for a call with an `mcp_message` control request
 *   that carries the model's tool use id, and the request stays open until the bridge answers that id.
 *
 * - **Sessions.** One Claude Code process per session, in an empty working folder. History is replayed as a quoted
 *   transcript in the first message ({@link copilotTranscript}; Claude Code can not inject history). Stop ends the
 *   process (the bridge drops the session anyway).
 * - **`waiting`.** The response streams as `stream_event`s; every tool use comes as an `assistant` message before
 *   Claude Code runs it, so each becomes a `tool-call` and the end of the response (`message_stop` after
 *   `stop_reason: tool_use`) a `waiting`. Claude Code runs the calls one after another; answers given early wait here.
 * - **Models** come from the `initialize` answer (the plan's models with their effort levels), else Opus, Sonnet and
 *   Haiku by alias.
 * - **Errors** ({@link claudeError}): not signed in → `AUTH_REQUIRED`, plan limit or billing → `PERMISSION_DENIED`,
 *   rate limit → `RATE_LIMITED`, prompt too long → `TOO_LARGE`. Claude Code retries busy answers itself.
 *
 * `RuntimeSessionConfig.maxTokens` has no counterpart (Claude Code chooses the output limit).
 */
export interface ClaudeAdapterOptions {
  /** An empty folder the sessions run in (Claude Code gets no file tools). Created when missing. */
  readonly workDir: string;
  readonly log?: (message: string, err?: unknown) => void;
  /** Starts Claude Code for a session or a model list (tests pass a fake). Default: `child_process.spawn` with three pipes. */
  readonly spawn?: ClaudeSpawn;
  /** Runs a short command and collects its output (`--version`, `--help`, `auth status`). Default: `child_process.spawn`. */
  readonly run?: ClaudeRun;
  /** Whether a file exists and may run (tests). */
  readonly exists?: (path: string) => Promise<boolean>;
  /** The environment Claude Code gets (unchanged) and `PATH` is searched in. Default: the host's. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** The user's home folder (where the native installer puts `claude`). */
  readonly home: string;
  /** GitEdit's version, sent as our MCP server's version. */
  readonly clientVersion: string;
  /** How long `initialize` may take. Default 60 s (a first start after an update is slow). */
  readonly startMs?: number;
  /** How long a stopping process gets before it is killed, and again after that. Default 3 s. */
  readonly stopMs?: number;
}

export type ClaudeSpawn = (executable: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => ChildProcessLike;
export type ClaudeRun = (
  executable: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<{ readonly code: number | null; readonly stdout: string }>;

/** The oldest Claude Code with every flag {@link claudeArgs} uses (`--permission-prompts` came in 2.1.259). */
export const CLAUDE_MIN_VERSION = '2.1.259';
/** The flags {@link claudeArgs} needs; a Claude Code whose `--help` lacks one is too old. */
export const CLAUDE_REQUIRED_FLAGS: readonly string[] = [
  '--input-format',
  '--output-format',
  '--include-partial-messages',
  '--tools',
  '--strict-mcp-config',
  '--mcp-config',
  '--allowedTools',
  '--permission-prompts',
  '--disable-slash-commands',
  '--safe-mode',
  '--no-session-persistence',
  '--effort',
];
/** The name of our MCP server in Claude Code; the model sees our tools as `mcp__gitedit__<name>`. */
export const CLAUDE_MCP_SERVER = 'gitedit';
const TOOL_PREFIX = `mcp__${CLAUDE_MCP_SERVER}__`;
const CLAUDE_EFFORTS: ReadonlySet<Effort> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const START_MS = 60_000;
const RUN_MS = 20_000;
const STOP_MS = 3000;
/** How long to wait for `close` (the drained pipes) after `exit`. */
const CLOSE_GRACE_MS = 1000;

const NOT_INSTALLED = CLAUDE_CODE_NOT_INSTALLED;
const NOT_SIGNED_IN = CLAUDE_CODE_NOT_SIGNED_IN;

/** Claude Code's command line for a session (D-58); every flag is in {@link CLAUDE_REQUIRED_FLAGS}. */
export function claudeArgs(config: { readonly model: string; readonly effort: Effort | null }): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    JSON.stringify({ mcpServers: { [CLAUDE_MCP_SERVER]: { type: 'sdk', name: CLAUDE_MCP_SERVER } } }),
    '--allowedTools',
    `mcp__${CLAUDE_MCP_SERVER}`,
    '--permission-prompts',
    'none',
    '--disable-slash-commands',
    '--safe-mode',
    '--no-session-persistence',
  ];
  // `--flag=value`, so that a model id from the renderer can never read as a flag of its own.
  if (config.model) args.push(`--model=${config.model}`);
  if (config.effort && CLAUDE_EFFORTS.has(config.effort)) args.push(`--effort=${config.effort}`);
  return args;
}

/**
 * The Claude Code program, or `null`: the first one on `PATH`, else where the native installer, WinGet, npm and
 * Homebrew put it. On Windows npm's `claude.cmd` stands for the native program inside its package, which runs without a
 * shell; GitEdit.md never starts Claude Code through `cmd.exe`.
 */
export async function findClaude(o: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly exists: (path: string) => Promise<boolean>;
}): Promise<string | null> {
  const windows = o.platform === 'win32';
  // The target platform's paths, not the host's (tests look for a Linux install on Windows and back).
  const path = windows ? win32 : posix;
  const pathKey = Object.keys(o.env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = (pathKey ? (o.env[pathKey] ?? '') : '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d.length > 0);
  const npmBinary = (dir: string) => path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  const candidates: string[] = [];
  if (windows) {
    for (const d of dirs) candidates.push(path.join(d, 'claude.exe'), npmBinary(d));
    const local = o.env['LOCALAPPDATA'];
    const roaming = o.env['APPDATA'];
    candidates.push(path.join(o.home, '.local', 'bin', 'claude.exe'));
    if (local) candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'claude.exe'));
    if (roaming) candidates.push(npmBinary(path.join(roaming, 'npm')));
  } else {
    for (const d of dirs) candidates.push(path.join(d, 'claude'));
    candidates.push(
      path.join(o.home, '.local', 'bin', 'claude'),
      path.join(o.home, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      path.join(o.home, '.npm-global', 'bin', 'claude'),
      '/usr/bin/claude',
    );
  }
  for (const c of candidates) if (await o.exists(c)) return c;
  return null;
}

/** `2.1.339 (Claude Code)` → `[2, 1, 339]`; `null` when it is not a version. */
export function claudeVersion(text: string): readonly number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function olderThan(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < 3; i++) if ((v[i] ?? 0) !== (min[i] ?? 0)) return (v[i] ?? 0) < (min[i] ?? 0);
  return false;
}

/** What `claude auth status --json` says (the fields GitEdit reads; every one may be missing). */
interface AuthStatus {
  readonly loggedIn?: unknown;
  readonly authMethod?: unknown;
  readonly apiProvider?: unknown;
  readonly email?: unknown;
  readonly orgName?: unknown;
  readonly subscriptionType?: unknown;
}

const PLANS: Readonly<Record<string, string>> = { pro: 'Pro', max: 'Max', ultra: 'Ultra', team: 'Team', enterprise: 'Enterprise', free: 'Free' };

/** The account in Settings from `claude auth status --json` (D-58). */
export function claudeAccount(status: AuthStatus | null): RuntimeAccount {
  if (!status || status.loggedIn !== true) return { ...SIGNED_OUT, message: NOT_SIGNED_IN };
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const method = str(status.authMethod);
  const sub = str(status.subscriptionType);
  const name = str(status.email) ?? str(status.orgName);
  if (method === 'api_key' || method === 'api_key_helper')
    return {
      status: 'signed-in',
      name,
      plan: 'API key',
      verification: null,
      message: 'Claude Code uses an API key on this computer, so chats are billed to that key, not to a Claude plan.',
    };
  if (method === 'third_party')
    return {
      status: 'signed-in',
      name,
      plan: str(status.apiProvider),
      verification: null,
      message: 'Claude Code uses a cloud provider on this computer, so chats are billed there, not to a Claude plan.',
    };
  const plan = sub ? (PLANS[sub.toLowerCase()] ?? sub) : null;
  return { status: 'signed-in', name, plan, verification: null, message: null };
}

/** A failure Claude Code reported (`assistant.error`, then a `result` with `is_error`), as the chat's error (D-58). */
export function claudeError(kind: string | null, text: string): GitEditError {
  const said = text.trim() || 'No details.';
  switch (kind) {
    case 'authentication_failed':
      return new GitEditError('AUTH_REQUIRED', `Claude Code isn’t signed in. Open a terminal, run claude and sign in, then try again. (${said})`);
    case 'billing_error':
      return new GitEditError('PERMISSION_DENIED', `Claude Code: ${said}`);
    case 'rate_limit':
      // A plan's usage limit ("You've hit your limit · resets 3pm") is no rate limit to wait out.
      if (/usage limit|limit reached|hit your limit|resets|out of (extra )?usage/i.test(said))
        return new GitEditError('PERMISSION_DENIED', `Claude Code: ${said}`);
      return new GitEditError('RATE_LIMITED', `Claude is busy or limits the rate: ${said}`);
    case 'invalid_request':
      if (/too long|context|too many tokens/i.test(said)) return new GitEditError('TOO_LARGE', `The conversation is too long for the model: ${said}`);
      return new GitEditError('INTERNAL', `Claude Code refused the request: ${said}`);
    case 'server_error':
      return new GitEditError('NETWORK', `Could not reach Claude: ${said}`, { retryable: true });
    default:
      if (/not logged in|please run \/login|invalid api key|oauth token/i.test(said)) return claudeError('authentication_failed', said);
      if (/prompt is too long/i.test(said)) return claudeError('invalid_request', said);
      return new GitEditError('INTERNAL', `Claude Code reported a problem: ${said}`);
  }
}

/** The models of the `initialize` answer (D-58); `null` when it names none (an older Claude Code). */
export function claudeModels(models: unknown): ModelInfo[] | null {
  if (!Array.isArray(models)) return null;
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const m of models as readonly Record<string, unknown>[]) {
    const value = typeof m['value'] === 'string' ? m['value'] : null;
    // "Default (recommended)" is one of the others under another name.
    if (!value || value === 'default') continue;
    const resolved = typeof m['resolvedModel'] === 'string' && m['resolvedModel'] ? m['resolvedModel'] : value;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const levels = Array.isArray(m['supportedEffortLevels']) ? (m['supportedEffortLevels'] as unknown[]).filter((l): l is string => typeof l === 'string') : [];
    out.push({
      id: resolved,
      name: resolved.startsWith('claude-') ? modelDisplayName(resolved) : typeof m['displayName'] === 'string' ? m['displayName'] : value,
      efforts: m['supportsEffort'] === false ? [] : knownEfforts(levels),
      images: true,
      contextWindow: null,
      maxOutput: null,
    });
  }
  return out.length > 0 ? out : null;
}

/** The plan's models by alias, for a Claude Code that does not list them. */
const FALLBACK_MODELS: readonly ModelInfo[] = [
  { id: 'opus', name: 'Claude Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, contextWindow: null, maxOutput: null },
  { id: 'sonnet', name: 'Claude Sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, contextWindow: null, maxOutput: null },
  { id: 'haiku', name: 'Claude Haiku', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, contextWindow: null, maxOutput: null },
];

/** Our answer to a tool call, as MCP content. */
function mcpContent(content: readonly ToolResultContent[]): unknown[] {
  return content.map((c) => (c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image', data: c.data, mimeType: c.mediaType }));
}

function userMessage(text: string, images: readonly ImageData[]): Record<string, unknown> {
  const content: unknown[] = [];
  for (const i of images) content.push({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } });
  content.push({ type: 'text', text: text || ' ' });
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'Cancelled.');
}

/** Claude Code ended on its own; `details.runtimeStopped` lets the bridge start a new session. */
function stoppedUnexpectedly(detail: string): GitEditError {
  return new GitEditError('INTERNAL', `Claude Code stopped unexpectedly${detail ? ` (${detail})` : ''}. Try again.`, {
    retryable: true,
    details: { runtimeStopped: true },
  });
}

function startError(err: unknown): GitEditError {
  if (isGitEditError(err)) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new GitEditError('NOT_FOUND', NOT_INSTALLED, { cause: err });
  if (code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN' || code === 'EFTYPE')
    return new GitEditError('PERMISSION_DENIED', 'Claude Code could not start: this computer does not allow the program to run.', { cause: err });
  return new GitEditError('INTERNAL', `Claude Code could not start: ${err instanceof Error ? err.message : String(err)}`, { cause: err, retryable: true });
}

/**
 * One Claude Code process speaking stream-json (D-58): writes lines, reads lines, answers Claude Code's control
 * requests (our MCP server), and sends control requests of its own (`initialize`).
 */
interface Process {
  readonly child: ChildProcessLike;
  write(value: unknown): boolean;
  control(request: Record<string, unknown>, signal: AbortSignal | null, timeoutMs: number): Promise<Record<string, unknown>>;
  readonly exited: boolean;
  /** Why it ended (stderr's last line or the exit code). */
  readonly exitReason: string;
  /** The error the process could not start with (`ENOENT`, `EACCES`, …), if it never ran. */
  readonly spawnError: Error | null;
  onMessage: (message: Record<string, unknown>) => void;
  onExit: () => void;
  stop(): Promise<void>;
}

function claudeProcess(child: ChildProcessLike, server: McpServer, log: (message: string, err?: unknown) => void, stopMs = STOP_MS): Process {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let exited = false;
  let lastErr = '';
  let spawnError: Error | null = null;
  let nextId = 0;
  const pending = new Map<string, { resolve: (r: Record<string, unknown>) => void; reject: (e: GitEditError) => void }>();
  const exits: (() => void)[] = [];
  const p: Process = {
    child,
    get exited() {
      return exited;
    },
    get spawnError() {
      return spawnError;
    },
    get exitReason() {
      return lastErr || (child.exitCode !== null ? `exit code ${child.exitCode}` : child.signalCode ? `signal ${child.signalCode}` : '');
    },
    onMessage: () => {},
    onExit: () => {},
    write(value) {
      if (exited) return false;
      try {
        child.stdin.write(`${JSON.stringify(value)}\n`);
        return true;
      } catch (err) {
        log('Claude Code: write failed', err);
        return false;
      }
    },
    control(request, signal, timeoutMs) {
      const id = `gitedit-${++nextId}`;
      return new Promise((resolve, reject) => {
        if (exited) return reject(stoppedUnexpectedly(p.exitReason));
        if (signal?.aborted) return reject(cancelled());
        const timer = setTimeout(() => done(new GitEditError('TIMEOUT', 'Claude Code did not start in time. Try again.', { retryable: true })), timeoutMs);
        const onAbort = () => done(cancelled());
        signal?.addEventListener('abort', onAbort, { once: true });
        const done = (err: GitEditError | null, r?: Record<string, unknown>) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          pending.delete(id);
          if (err) reject(err);
          else resolve(r ?? {});
        };
        pending.set(id, { resolve: (r) => done(null, r), reject: (e) => done(e) });
        p.write({ type: 'control_request', request_id: id, request });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (exited) return resolve();
        // Ask first (Claude Code ends at once on SIGTERM when idle), then make sure: a process stuck in a request must
        // not outlive its session. The second limit only covers a process the system could not kill.
        let last: ReturnType<typeof setTimeout> | undefined;
        const first = setTimeout(() => {
          log('Claude Code: did not stop in time, killing it');
          kill('SIGKILL');
          last = setTimeout(resolve, stopMs);
        }, stopMs);
        exits.push(() => {
          clearTimeout(first);
          clearTimeout(last);
          resolve();
        });
        try {
          child.stdin.end();
        } catch {
          // already closed
        }
        kill('SIGTERM');
      });
    },
  };
  const line = (text: string) => {
    if (!text.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      log(`Claude Code: not a JSON line: ${text.slice(0, 200)}`);
      return;
    }
    if (!isRecord(msg)) return;
    if (msg['type'] === 'control_response' && isRecord(msg['response'])) {
      const r = msg['response'];
      const waiter = typeof r['request_id'] === 'string' ? pending.get(r['request_id']) : undefined;
      if (!waiter) return;
      if (r['subtype'] === 'success') waiter.resolve(isRecord(r['response']) ? r['response'] : {});
      else waiter.reject(new GitEditError('INTERNAL', `Claude Code refused a request: ${String(r['error'] ?? 'no details')}`));
      return;
    }
    if (msg['type'] === 'control_request' && isRecord(msg['request'])) {
      const id = msg['request_id'];
      const req = msg['request'];
      if (req['subtype'] === 'mcp_message' && req['server_name'] === CLAUDE_MCP_SERVER && isRecord(req['message'])) {
        server.handle(req['message'], (response) =>
          p.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { mcp_response: response } } }),
        );
        return;
      }
      // Nothing else is ours to answer (no permission prompts, hooks or other servers are set up).
      p.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'GitEdit.md does not answer this request.' } });
      return;
    }
    p.onMessage(msg);
  };
  const kill = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch (err) {
      log('Claude Code: could not be stopped', err);
    }
  };
  const lines = () => {
    let at = buffer.indexOf('\n');
    while (at >= 0) {
      line(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      at = buffer.indexOf('\n');
    }
  };
  child.stdout.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    lines();
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) lastErr = text.split(/\r?\n/).at(-1) ?? lastErr;
  });
  child.stdin.on('error', (err) => log('Claude Code: its input closed', err));
  let grace: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    if (exited) return;
    clearTimeout(grace);
    // The last lines (a turn's `result`, an error) can still be in the pipe when the process has exited: read them first.
    buffer += decoder.end();
    lines();
    if (buffer.trim()) line(buffer);
    buffer = '';
    exited = true;
    for (const w of pending.values()) w.reject(stoppedUnexpectedly(p.exitReason));
    pending.clear();
    for (const e of exits.splice(0)) e();
    p.onExit();
  };
  // `close` comes once the pipes are drained. `exit` alone only starts a short wait, in case something the process
  // started keeps its pipes open.
  child.on('close', end);
  child.on('exit', () => {
    if (!exited) grace ??= setTimeout(end, CLOSE_GRACE_MS);
  });
  child.on('error', (err: Error) => {
    // A process that never started reports `error` (and `close`), no `exit`.
    if (child.exitCode === null && child.signalCode === null) spawnError ??= err;
    lastErr ||= err.message;
    end();
  });
  return p;
}

/** The Claude account provider (F45, D-58): see {@link ClaudeAdapterOptions}. */
export function createClaudeAdapter(o: ClaudeAdapterOptions): RuntimeAdapter {
  const log = o.log ?? (() => {});
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const spawn = o.spawn ?? defaultSpawn;
  const run = o.run ?? defaultRun;
  const exists = o.exists ?? defaultExists(platform);
  const startMs = o.startMs ?? START_MS;
  const ready = mkdir(o.workDir, { recursive: true }).catch((err: unknown) => log('Claude Code: the work folder could not be made', err));

  /** The program found and checked, until "Check again" ({@link RuntimeAdapter.signIn}) looks again. */
  let found: Promise<{ readonly exe: string } | { readonly problem: string }> | null = null;
  /** A model listing in progress, shared by the callers that ask at the same time. */
  let listing: Promise<ModelInfo[]> | null = null;

  function program(): Promise<{ readonly exe: string } | { readonly problem: string }> {
    found ??= (async () => {
      const exe = await findClaude({ env, platform, home: o.home, exists });
      if (!exe) return { problem: NOT_INSTALLED };
      await ready;
      const version = await run(exe, ['--version'], { cwd: o.workDir, env, timeoutMs: RUN_MS }).catch((err: unknown) => {
        log('Claude Code: --version failed', err);
        return null;
      });
      const v = version ? claudeVersion(version.stdout) : null;
      if (!v) return { problem: 'Claude Code was found but didn’t start. Check that it works in a terminal (claude --version), then press Check again.' };
      const min = claudeVersion(CLAUDE_MIN_VERSION)!;
      const help = olderThan(v, min) ? null : await run(exe, ['--help'], { cwd: o.workDir, env, timeoutMs: RUN_MS }).catch(() => null);
      if (!help || CLAUDE_REQUIRED_FLAGS.some((f) => !help.stdout.includes(f)))
        return {
          problem: `Claude Code ${v.join('.')} is too old for GitEdit.md (it needs ${CLAUDE_MIN_VERSION} or later). Update it with claude update, then press Check again.`,
        };
      return { exe };
    })();
    return found;
  }

  async function account(): Promise<RuntimeAccount> {
    const p = await program();
    if ('problem' in p) return { status: 'unavailable', name: null, plan: null, verification: null, message: p.problem };
    const r = await run(p.exe, ['auth', 'status', '--json'], { cwd: o.workDir, env, timeoutMs: RUN_MS }).catch((err: unknown) => {
      log('Claude Code: auth status failed', err);
      return null;
    });
    let status: AuthStatus | null = null;
    try {
      const parsed: unknown = r ? JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) : null;
      status = isRecord(parsed) ? parsed : null;
    } catch {
      status = null;
    }
    return claudeAccount(status);
  }

  async function signedInExe(): Promise<string> {
    const p = await program();
    if ('problem' in p) throw new GitEditError('AUTH_REQUIRED', p.problem);
    return p.exe;
  }

  /** Starts Claude Code and sends `initialize`; the caller owns the process. */
  async function start(
    exe: string,
    config: { readonly model: string; readonly effort: Effort | null; readonly system: string | null },
    server: McpServer,
    signal: AbortSignal,
  ) {
    await ready;
    let child: ChildProcessLike;
    try {
      child = spawn(exe, claudeArgs(config), { cwd: o.workDir, env });
    } catch (err) {
      throw startError(err);
    }
    const proc = claudeProcess(child, server, log, o.stopMs);
    try {
      const init = await proc.control(
        { subtype: 'initialize', sdkMcpServers: [CLAUDE_MCP_SERVER], ...(config.system !== null ? { systemPrompt: config.system } : {}) },
        signal,
        startMs,
      );
      return { proc, init };
    } catch (err) {
      await proc.stop();
      if (isGitEditError(err) && err.details?.['runtimeStopped'] === true) {
        const e = startError(proc.spawnError ?? new Error(proc.exitReason || 'it ended at once'));
        // The program is gone (uninstalled, moved): look for it again next time.
        if (e.code === 'NOT_FOUND') found = null;
        throw e;
      }
      throw err;
    }
  }

  return {
    kind: 'claude',
    account,
    async signIn({ signal }) {
      // "Check again": GitEdit.md never signs in to Claude; it looks for the program and its sign-in again.
      found = null;
      if (signal.aborted) throw cancelled();
      const a = await account();
      if (signal.aborted) throw cancelled();
      if (a.status !== 'signed-in') throw new GitEditError('AUTH_FAILED', a.message ?? NOT_SIGNED_IN);
      return a;
    },
    async signOut() {
      throw new GitEditError(
        'UNSUPPORTED',
        'GitEdit.md doesn’t sign out of Claude Code. To sign out, run claude auth logout in a terminal, or turn Claude off here.',
      );
    },
    async models(signal) {
      // Asked anew every time (a plan change or an update can change the list); the account providers keep the last one.
      if (signal?.aborted) throw cancelled();
      listing ??= (async () => {
        const exe = await signedInExe();
        const a = await account();
        if (a.status !== 'signed-in') throw new GitEditError('AUTH_REQUIRED', a.message ?? NOT_SIGNED_IN);
        const { proc, init } = await start(exe, { model: '', effort: null, system: null }, mcpServer([], o.clientVersion), new AbortController().signal);
        await proc.stop();
        return claudeModels(init['models']) ?? [...FALLBACK_MODELS];
      })().finally(() => {
        listing = null;
      });
      return abortable(listing, signal);
    },
    async createSession(config, history, signal) {
      const exe = await signedInExe();
      const server = mcpServer(config.tools, o.clientVersion);
      const { proc } = await start(exe, { model: config.model, effort: config.effort, system: config.system }, server, signal);
      return claudeSession(proc, server, history, log);
    },
    async dispose() {
      // Sessions are ended by the bridge; nothing runs between them.
    },
  };
}

type ToolAnswer = { readonly content: readonly ToolResultContent[]; readonly isError: boolean };

/**
 * Our MCP server inside GitEdit (D-58): Claude Code reaches it with `mcp_message` control requests from its start on
 * (before `initialize` is answered), so it exists before the process does. A tool call stays open until
 * {@link McpServer.answer} gives the answer for its tool use id; an answer given before Claude Code asked waits.
 */
interface McpServer {
  handle(message: Record<string, unknown>, reply: (response: unknown) => void): void;
  answer(callId: string, result: ToolAnswer): void;
}

function mcpServer(tools: readonly ModelTool[], clientVersion: string): McpServer {
  const listed = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  /** Answers given before Claude Code asked (it runs the calls one after another). */
  const answers = new Map<string, ToolAnswer>();
  /** Calls Claude Code asked for that wait for an answer. */
  const asked = new Map<string, (answer: ToolAnswer) => void>();
  return {
    handle(message, reply) {
      const id = message['id'];
      const method = message['method'];
      const ok = (result: unknown) => reply({ jsonrpc: '2.0', id, result });
      if (id === undefined) return reply({ jsonrpc: '2.0', result: {} }); // a notification
      switch (method) {
        case 'initialize': {
          const params = isRecord(message['params']) ? message['params'] : {};
          return ok({
            protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: CLAUDE_MCP_SERVER, version: clientVersion },
          });
        }
        case 'ping':
          return ok({});
        case 'tools/list':
          return ok({ tools: listed });
        case 'tools/call': {
          const params = isRecord(message['params']) ? message['params'] : {};
          const meta = isRecord(params['_meta']) ? params['_meta'] : {};
          const callId = typeof meta['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : null;
          const answer = (a: ToolAnswer) => ok({ content: mcpContent(a.content), ...(a.isError ? { isError: true } : {}) });
          if (!callId) return ok({ content: [{ type: 'text', text: 'Not run: GitEdit.md could not tell which call this is.' }], isError: true });
          const early = answers.get(callId);
          if (early) {
            answers.delete(callId);
            return answer(early);
          }
          asked.set(callId, answer);
          return;
        }
        default:
          return reply({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
      }
    },
    answer(callId, result) {
      const waiting = asked.get(callId);
      if (waiting) {
        asked.delete(callId);
        waiting(result);
      } else answers.set(callId, result);
    },
  };
}

/** A session over one Claude Code process (D-58). */
function claudeSession(proc: Process, server: McpServer, history: readonly ChatMessage[], log: (message: string, err?: unknown) => void): RuntimeSession {
  let listener: ((event: RuntimeEvent) => void) | null = null;
  const queued: RuntimeEvent[] = [];
  const emit = (event: RuntimeEvent) => {
    if (listener) listener(event);
    else queued.push(event);
  };
  let replay = history.length > 0 ? copilotTranscript(history) : null;
  let turn = false;
  let disposed = false;
  /** The response that streams: its usage, whether it asked for tools, the error Claude Code reported. */
  let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let calls = 0;
  let stopReason: string | null = null;
  let failure: { kind: string | null; text: string } | null = null;

  proc.onMessage = (msg) => {
    if (msg['parent_tool_use_id'] !== null && msg['parent_tool_use_id'] !== undefined) return;
    switch (msg['type']) {
      case 'stream_event': {
        const e = isRecord(msg['event']) ? msg['event'] : {};
        switch (e['type']) {
          case 'message_start': {
            const u = isRecord(e['message']) && isRecord(e['message']['usage']) ? e['message']['usage'] : {};
            usage = {
              inputTokens: num(u['input_tokens']),
              outputTokens: num(u['output_tokens']),
              cacheReadTokens: num(u['cache_read_input_tokens']),
              cacheWriteTokens: num(u['cache_creation_input_tokens']),
            };
            calls = 0;
            stopReason = null;
            return;
          }
          case 'content_block_delta': {
            const d = isRecord(e['delta']) ? e['delta'] : {};
            if (d['type'] === 'text_delta' && typeof d['text'] === 'string' && d['text']) emit({ type: 'text', text: d['text'] });
            else if (d['type'] === 'thinking_delta' && typeof d['thinking'] === 'string' && d['thinking']) emit({ type: 'thinking', text: d['thinking'] });
            return;
          }
          case 'message_delta': {
            const d = isRecord(e['delta']) ? e['delta'] : {};
            if (typeof d['stop_reason'] === 'string') stopReason = d['stop_reason'];
            const u = isRecord(e['usage']) ? e['usage'] : {};
            if (typeof u['output_tokens'] === 'number') usage = { ...usage, outputTokens: num(u['output_tokens']) };
            return;
          }
          case 'message_stop':
            emit({ type: 'usage', usage });
            if (calls > 0 && stopReason === 'tool_use') emit({ type: 'waiting' });
            return;
          default:
            return;
        }
      }
      case 'assistant': {
        const m = isRecord(msg['message']) ? msg['message'] : {};
        if (typeof msg['error'] === 'string') {
          const content = Array.isArray(m['content']) ? (m['content'] as unknown[]) : [];
          const text = content.map((b) => (isRecord(b) && typeof b['text'] === 'string' ? b['text'] : '')).join('');
          failure = { kind: msg['error'], text };
          return;
        }
        for (const b of Array.isArray(m['content']) ? (m['content'] as unknown[]) : []) {
          if (!isRecord(b) || b['type'] !== 'tool_use' || typeof b['id'] !== 'string' || typeof b['name'] !== 'string') continue;
          if (!b['name'].startsWith(TOOL_PREFIX)) continue;
          calls++;
          emit({ type: 'tool-call', id: b['id'], name: b['name'].slice(TOOL_PREFIX.length), input: isRecord(b['input']) ? b['input'] : {} });
        }
        return;
      }
      case 'result': {
        if (!turn) return;
        turn = false;
        if (msg['is_error'] === true || failure) {
          const text = failure?.text || (typeof msg['result'] === 'string' ? msg['result'] : '');
          emit({ type: 'error', error: claudeError(failure?.kind ?? null, text) });
          failure = null;
          return;
        }
        const stop = typeof msg['stop_reason'] === 'string' ? msg['stop_reason'] : stopReason;
        emit({ type: 'turn-end', stop: stop === 'max_tokens' ? 'max_tokens' : stop === 'refusal' ? 'refusal' : 'end' });
        return;
      }
      default:
        return;
    }
  };

  proc.onExit = () => {
    if (disposed) return;
    if (turn) {
      turn = false;
      emit({ type: 'error', error: stoppedUnexpectedly(proc.exitReason) });
    }
    log(`Claude Code: a session ended (${proc.exitReason || 'no reason given'})`);
  };

  return {
    async send(message) {
      if (disposed || proc.exited) throw stoppedUnexpectedly(proc.exitReason);
      let text = message.text;
      let images = message.images;
      if (replay) {
        text = `${replay.text}\n${message.text}`;
        images = [...replay.images, ...message.images];
        replay = null;
      }
      turn = true;
      failure = null;
      if (!proc.write(userMessage(text, images))) {
        turn = false;
        throw stoppedUnexpectedly(proc.exitReason);
      }
    },
    async answer(callId, result) {
      server.answer(callId, result);
    },
    onEvent(l) {
      listener = l;
      for (const e of queued.splice(0)) l(e);
      return () => {
        if (listener === l) listener = null;
      };
    },
    async interrupt() {
      turn = false;
      disposed = true;
      await proc.stop();
    },
    async dispose() {
      disposed = true;
      await proc.stop();
    },
  };
}

const defaultSpawn: ClaudeSpawn = (executable, args, options) =>
  nodeSpawn(executable, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

const defaultRun: ClaudeRun = (executable, args, options) =>
  new Promise((resolve, reject) => {
    // stderr is not read, so it must not be a pipe that can fill up and block the program.
    const child = nodeSpawn(executable, [...args], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    let settled = false;
    const settle = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      f();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(() => reject(new GitEditError('TIMEOUT', `Claude Code did not answer in time (${args.join(' ')}).`, { retryable: true })));
    }, options.timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      if (stdout.length < 1_000_000) stdout += c.toString('utf8');
    });
    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code) => settle(() => resolve({ code, stdout })));
  });

function defaultExists(platform: NodeJS.Platform): (path: string) => Promise<boolean> {
  return (path) =>
    access(path, platform === 'win32' ? constants.F_OK : constants.X_OK).then(
      () => true,
      () => false,
    );
}
