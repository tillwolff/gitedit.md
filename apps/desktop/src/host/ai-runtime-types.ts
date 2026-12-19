import type { GitEditError } from '@gitedit/platform';
import type { ChatMessage, Effort, ImageData, ModelInfo, ModelTool, ToolResultContent, Usage } from '@gitedit/ai';

/**
 * The contracts between the parts of the account providers in the host (D-42): GitHub Copilot through the Copilot SDK
 * and Codex through its app-server each implement a {@link RuntimeAdapter}; the bridge (`ai-runtime-bridge.ts`) turns
 * GitEdit's model requests into runtime sessions; the installer (`ai-runtime-install.ts`) downloads the pinned runtime
 * on first use. Nothing here depends on a vendor package.
 */

export type RuntimeKind = 'copilot' | 'codex' | 'claude';
/** The runtimes GitEdit.md downloads on first sign-in; Claude Code is the user's own install (D-58). */
export type DownloadedRuntimeKind = Exclude<RuntimeKind, 'claude'>;

/** An account as the host reports it (a structural copy of the app's `AiAccountView`, plain JSON over RPC). */
export interface RuntimeAccount {
  readonly status: 'unavailable' | 'signed-out' | 'signing-in' | 'signed-in';
  readonly name: string | null;
  readonly plan: string | null;
  /** While signing in: the page to open in the browser and the code to enter there (device flows) or `null`. */
  readonly verification: { readonly url: string; readonly code: string | null } | null;
  /** Why it is unavailable or why signing in failed; while signing in without a page yet, what happens (the download). */
  readonly message: string | null;
}

export const SIGNED_OUT: RuntimeAccount = Object.freeze({ status: 'signed-out', name: null, plan: null, verification: null, message: null });

/**
 * What a runtime session reports while a turn runs, in order. A turn ends with `turn-end` or `error`; between, the
 * runtime may stop and wait for the answers of the tool calls it asked for (`waiting`).
 */
export type RuntimeEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly text: string }
  /** The model asks for one of our tools; the runtime waits for {@link RuntimeSession.answer} with this id. */
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  /**
   * The runtime waits for the answers of the tool calls before it. Emitted after the `tool-call` events it covers;
   * a response whose calls arrive in several bursts may produce several (the bridge holds the later ones while our
   * tools run).
   */
  | { readonly type: 'waiting' }
  /** Token usage of one model call within the turn (a turn has one per model call). */
  | { readonly type: 'usage'; readonly usage: Usage }
  /** The turn is over: `end` (answered), `max_tokens` (cut off), `refusal` (the model or a filter declined). */
  | { readonly type: 'turn-end'; readonly stop: 'end' | 'max_tokens' | 'refusal' }
  /** The turn failed (`AUTH_REQUIRED`, `PERMISSION_DENIED` for plan limits, `RATE_LIMITED`, `TOO_LARGE`, `NETWORK`, …). */
  | { readonly type: 'error'; readonly error: GitEditError };

/** Everything a session is created with; when any of it changes, the bridge starts a new session. */
export interface RuntimeSessionConfig {
  readonly model: string;
  readonly effort: Effort | null;
  /** Replaces the runtime's own system prompt. */
  readonly system: string;
  /** Our tools (the only tools the model gets; the runtime's built-in tools are off). */
  readonly tools: readonly ModelTool[];
  readonly maxTokens: number;
}

/** One runtime conversation: a Copilot session, a Codex thread. */
export interface RuntimeSession {
  /**
   * Starts a turn with a user message. Rejects with a `GitEditError` whose `details.runtimeStopped` is `true` when the
   * runtime ended since the session's last turn (the bridge then starts a new session for the message).
   */
  send(message: { readonly text: string; readonly images: readonly ImageData[] }): Promise<void>;
  /** Answers a tool call the runtime waits for (`tool-call` id). */
  answer(callId: string, result: { readonly content: readonly ToolResultContent[]; readonly isError: boolean }): Promise<void>;
  /** The events of the turns, in order; one listener at a time (the function removes it). */
  onEvent(listener: (event: RuntimeEvent) => void): () => void;
  /** Stops the running turn; open tool calls are answered as not run. Resolves once the runtime stopped. */
  interrupt(): Promise<void>;
  /** Ends the session and deletes what the runtime keeps of it where it can. */
  dispose(): Promise<void>;
}

/** One account provider's runtime in the host. */
export interface RuntimeAdapter {
  readonly kind: RuntimeKind;
  /**
   * The account now (`signed-out` when the runtime is not installed yet; nothing is downloaded for this). The one
   * exception is an update: when a GitEdit.md update moved the pin and the user signed in from GitEdit.md and did not
   * sign out since, the older install is updated in the background (`signing-in`, "Updating …"), at most once per
   * process and not after a sign-in began; see {@link RuntimeInstaller.previous}.
   */
  account(): Promise<RuntimeAccount>;
  /**
   * Signs in with the user's account: installs the runtime when needed (progress as `signing-in` with a `message`),
   * starts the runtime's browser sign-in (progress as `signing-in` with the `verification` page), and resolves with
   * the signed-in account. `CANCELLED` (the signal), `AUTH_FAILED`, `NETWORK`.
   */
  signIn(o: { readonly signal: AbortSignal; readonly onProgress: (account: RuntimeAccount) => void }): Promise<RuntimeAccount>;
  /**
   * Signs out with the runtime's logout. Never waits for a download, and never resolves while the login stays: when
   * the pinned version is not installed (and no runtime of it still runs) but an older one is (an update runs or is
   * due), or the program went missing after the user signed in (security software), the login is out of reach and it
   * fails at once with `UNSUPPORTED` and a message that says what to do. Sessions still open keep the old identity
   * until the caller ends them.
   */
  signOut(): Promise<RuntimeAccount>;
  /** The models of the user's plan. `AUTH_REQUIRED` when not signed in or not installed. */
  models(signal?: AbortSignal): Promise<ModelInfo[]>;
  /**
   * A new session. `history` holds earlier turns to replay before the first message (Codex injects them; Copilot,
   * which can not inject history, sends them as a quoted transcript with the first message). `AUTH_REQUIRED`.
   */
  createSession(config: RuntimeSessionConfig, history: readonly ChatMessage[], signal: AbortSignal): Promise<RuntimeSession>;
  /**
   * GitHub Copilot only (D-42): signs in with a token the user entered instead of the runtime's own login (`null`:
   * back to that login). The runtime starts again with it; {@link signIn} then checks it, and the caller ends the
   * sessions of the old identity.
   */
  useToken?(token: string | null): Promise<void>;
  /** Stops the runtime process (host shutdown). */
  dispose(): Promise<void>;
}

/** Downloads and finds the pinned runtimes (`ai-runtime-install.ts`). */
export interface RuntimeInstaller {
  /** The runtime's installed folder and main executable, or `null` when this version is not installed. */
  installed(kind: DownloadedRuntimeKind): Promise<{ readonly dir: string; readonly executable: string } | null>;
  /**
   * An older install of the runtime while the pinned version is not installed (a GitEdit.md update moved the pin, or
   * the build is for another architecture), else `null`. The pinned build's own folder is never one, also when its
   * program went missing. The user set the account up with it and the login is still in the runtime's home, so an
   * adapter whose user is signed in reports `signing-in` ("Updating GitHub Copilot…") and runs {@link ensure} instead of
   * reporting `signed-out`. The old version is removed once the new one is installed. Optional: fakes in tests may
   * leave it out.
   */
  previous?(kind: DownloadedRuntimeKind): Promise<{ readonly version: string } | null>;
  /**
   * Installs the pinned version when it is missing (download, integrity check, extraction, older versions removed) and
   * returns where it is. `onProgress` gets the bytes received of the download. `UNSUPPORTED` on a platform the
   * runtime has no build for, `NETWORK`, `IO_ERROR` (the download does not match the pinned hash, or the disk is full), `CANCELLED`.
   */
  ensure(
    kind: DownloadedRuntimeKind,
    o: { readonly signal: AbortSignal; readonly onProgress?: (received: number, total: number) => void },
  ): Promise<{ readonly dir: string; readonly executable: string }>;
}
