/**
 * The Codex app-server protocol as GitEdit.md speaks it (D-42): the TypeScript types of the methods, notifications and
 * server requests the Codex adapter (`ai-codex.ts`) uses, nothing else.
 *
 * Pinned to **codex-cli 0.163.0** (`@openai/codex@0.163.0-<platform>`, the version in `ai-runtimes.json`). Copied from
 * the types the runtime generates itself (`codex app-server generate-ts --experimental -o <dir>`; there is no official
 * npm package with them), trimmed to the fields we send or read: a type marked "subset" has more fields on the wire.
 * Field names, optionality and string unions are as generated. When the pinned runtime changes, generate the types
 * of the new version and compare them with this file (and re-run `test/ai-codex.test.ts`, with
 * `GITEDIT_CODEX_BINARY` set for the integration test).
 *
 * Wire format: JSON-RPC 2.0 without the `"jsonrpc"` field ("JSON-RPC lite"), one JSON object per line on the child's
 * stdin and stdout (`codex-rpc.ts`).
 *
 * Source and licence: the type definitions are derived from OpenAI Codex (https://github.com/openai/codex),
 * Copyright 2025 OpenAI, licensed under the Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0). They were
 * trimmed and reformatted as described above; the rest of this file is GitEdit.md's own.
 */

/** The runtime version these types were copied from. */
export const CODEX_PROTOCOL_VERSION = '0.163.0';

export type JsonValue = number | string | boolean | JsonValue[] | { [key in string]?: JsonValue } | null;

export type RequestId = string | number;

// ------------------------------------------------------------------------------------------------ wire messages

export interface JsonRpcRequest {
  readonly id: RequestId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly id: RequestId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly id: RequestId;
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

// ------------------------------------------------------------------------------------------------ initialize

export interface ClientInfo {
  /** Also the `originator` Codex reports to OpenAI (sign-in URL, request headers). */
  name: string;
  title: string | null;
  version: string;
}

/** Client-declared capabilities negotiated during initialize. */
export interface InitializeCapabilities {
  /** Opt into receiving experimental API methods and fields (`dynamicTools`, `environments`). */
  experimentalApi: boolean;
  /** Opt into `attestation/generate` requests for upstream `x-oai-attestation`. */
  requestAttestation: boolean;
  /** Exact notification method names that should be suppressed for this connection. */
  optOutNotificationMethods?: string[] | null;
}

export interface InitializeParams {
  clientInfo: ClientInfo;
  capabilities: InitializeCapabilities | null;
}

export interface InitializeResponse {
  userAgent: string;
  /** Absolute path to the server's `$CODEX_HOME` directory. */
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

// ------------------------------------------------------------------------------------------------ account

export type PlanType =
  | 'free'
  | 'go'
  | 'plus'
  | 'pro'
  | 'prolite'
  | 'promax'
  | 'team'
  | 'self_serve_business_prolite'
  | 'self_serve_business_usage_based'
  | 'business'
  | 'ent26'
  | 'enterprise_cbp_automation'
  | 'enterprise_cbp_usage_based'
  | 'enterprise'
  | 'edu'
  | 'edu_plus'
  | 'edu_pro'
  | 'unknown';

/** Authentication mode for OpenAI-backed providers. */
export type AuthMode = 'apikey' | 'chatgpt' | 'chatgptAuthTokens' | 'headers' | 'agentIdentity' | 'personalAccessToken' | 'bedrockApiKey' | 'bedrockAccessKeys';

export type Account =
  | { readonly type: 'apiKey' }
  | { readonly type: 'chatgpt'; readonly email: string | null; readonly planType: PlanType }
  | { readonly type: 'amazonBedrock'; readonly usesCodexManagedCredentials: boolean };

export interface GetAccountParams {
  /** When `true`, requests a proactive token refresh before returning. */
  refreshToken?: boolean;
}

/** Subset. */
export interface GetAccountResponse {
  readonly account: Account | null;
  readonly requiresOpenaiAuth: boolean;
}

export type LoginAppBrand = 'codex' | 'chatgpt';

/** Subset (the Bedrock and internal token variants are left out). */
export type LoginAccountParams =
  | { type: 'apiKey'; apiKey: string }
  | { type: 'chatgpt'; codexStreamlinedLogin?: boolean; useHostedLoginSuccessPage?: boolean; appBrand?: LoginAppBrand | null }
  | { type: 'chatgptDeviceCode' };

export type LoginAccountResponse =
  | { readonly type: 'apiKey' }
  /** `authUrl`: the page the client opens in a browser to start the OAuth flow (Codex serves the localhost callback). */
  | { readonly type: 'chatgpt'; readonly loginId: string; readonly authUrl: string }
  | { readonly type: 'chatgptDeviceCode'; readonly loginId: string; readonly verificationUrl: string; readonly userCode: string }
  | { readonly type: 'chatgptAuthTokens' }
  | { readonly type: 'amazonBedrock' };

export interface CancelLoginAccountParams {
  loginId: string;
}

export interface CancelLoginAccountResponse {
  readonly status: 'canceled' | 'notFound';
}

/** Subset. */
export interface AccountLoginCompletedNotification {
  readonly loginId: string | null;
  readonly success: boolean;
  readonly error: string | null;
}

export interface AccountUpdatedNotification {
  readonly authMode: AuthMode | null;
  readonly planType: PlanType | null;
}

export type LogoutAccountResponse = Record<string, never>;

// ------------------------------------------------------------------------------------------------ models

/** `low`, `medium`, `high`, and newer values such as `minimal`, `xhigh`, `max`, `ultra`. */
export type ReasoningEffort = string;

export type InputModality = 'text' | 'image' | 'audio';

export interface ReasoningEffortOption {
  readonly reasoningEffort: ReasoningEffort;
  readonly description: string;
}

export interface ModelServiceTier {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** Subset. */
export interface Model {
  readonly id: string;
  readonly model: string;
  readonly displayName: string;
  readonly description: string;
  readonly hidden: boolean;
  /** The model that replaces this one (`gpt-5.6-sol` → `gpt-6-sol`), or `null`. */
  readonly upgrade?: string | null;
  readonly supportedReasoningEfforts: readonly ReasoningEffortOption[];
  readonly defaultReasoningEffort: ReasoningEffort;
  readonly inputModalities: readonly InputModality[];
  readonly serviceTiers: readonly ModelServiceTier[];
  readonly isDefault: boolean;
}

export interface ModelListParams {
  /** Opaque pagination cursor returned by a previous call. */
  cursor?: string | null;
  /** Optional page size; defaults to a reasonable server-side value. */
  limit?: number | null;
  /** When true, include models that are hidden from the default picker list. */
  includeHidden?: boolean | null;
}

export interface ModelListResponse {
  readonly data: readonly Model[];
  /** Opaque cursor to pass to the next call; `null` when there are no more items. */
  readonly nextCursor: string | null;
}

// ------------------------------------------------------------------------------------------------ threads

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** Subset (the `granular` object form is left out). */
export type AskForApproval = 'untrusted' | 'on-request' | 'never';

export interface TurnEnvironmentParams {
  environmentId: string;
  cwd: string;
  runtimeWorkspaceRoots?: string[] | null;
}

export interface DynamicToolFunctionSpec {
  name: string;
  description: string;
  inputSchema: JsonValue;
  deferLoading?: boolean;
}

export interface DynamicToolNamespaceSpec {
  name: string;
  description: string;
  tools: ({ type: 'function' } & DynamicToolFunctionSpec)[];
}

export type DynamicToolSpec = ({ type: 'function' } & DynamicToolFunctionSpec) | ({ type: 'namespace' } & DynamicToolNamespaceSpec);

/** Subset. */
export interface ThreadStartParams {
  model?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  sandbox?: SandboxMode | null;
  /** Replaces the model's built-in instructions (sent as the first developer message). */
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  /** Whether the thread is kept in memory only (not materialized on disk). */
  ephemeral?: boolean | null;
  /**
   * Sticky environments for this thread. Omitted selects the default environment; empty disables environment access
   * (no shell or `apply_patch` tools, no working directory in the context).
   */
  environments?: TurnEnvironmentParams[] | null;
  dynamicTools?: DynamicToolSpec[] | null;
}

/** Subset. */
export interface Thread {
  /** Codex-generated thread ids are UUIDv7. */
  readonly id: string;
  readonly ephemeral: boolean;
  readonly modelProvider: string;
  readonly model: string | null;
}

/** Subset. */
export interface ThreadStartResponse {
  readonly thread: Thread;
  readonly model: string;
  readonly modelProvider: string;
  readonly reasoningEffort: ReasoningEffort | null;
}

export interface ThreadInjectItemsParams {
  threadId: string;
  /** Raw Responses API items to append to the thread's model-visible history. */
  items: JsonValue[];
}

export type ThreadInjectItemsResponse = Record<string, never>;

export interface ThreadUnsubscribeParams {
  threadId: string;
}

export interface ThreadUnsubscribeResponse {
  readonly status: 'notLoaded' | 'notSubscribed' | 'unsubscribed';
}

// ------------------------------------------------------------------------------------------------ turns

export type ImageDetail = 'auto' | 'low' | 'high' | 'original';

export interface ByteRange {
  start: number;
  end: number;
}

export interface TextElement {
  /** Byte range in the parent `text` buffer that this element occupies. */
  byteRange: ByteRange;
  placeholder: string | null;
}

/** Subset (local files, audio, skills and mentions are left out). */
export type UserInput =
  | { type: 'text'; text: string; text_elements: TextElement[] }
  /** `url`: a `data:` URL (remote URLs are refused for our use). */
  | { type: 'image'; detail?: ImageDetail; url: string };

/** Subset. */
export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  /** Overrides the model for this turn and subsequent turns. */
  model?: string | null;
  /** Overrides the reasoning effort for this turn and subsequent turns. */
  effort?: ReasoningEffort | null;
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';

/**
 * Codex's error codes in camel case; an upstream HTTP status is forwarded in `httpStatusCode` where there is one.
 * As generated, including the open-ended members for codes newer than this list.
 */
export type CodexErrorInfo =
  | 'contextWindowExceeded'
  | 'sessionBudgetExceeded'
  | 'usageLimitExceeded'
  | 'rateLimitExceeded'
  | 'flexUnavailable'
  | 'serverOverloaded'
  | 'cyberPolicy'
  | 'misalignmentPolicyViolation'
  | 'tooManyDenials'
  | { readonly httpConnectionFailed: { readonly httpStatusCode: number | null } }
  | { readonly responseStreamConnectionFailed: { readonly httpStatusCode: number | null } }
  | 'internalServerError'
  | 'unauthorized'
  | 'badRequest'
  | 'threadRollbackFailed'
  | 'sandboxError'
  | { readonly responseStreamDisconnected: { readonly httpStatusCode: number | null } }
  | { readonly responseTooManyFailedAttempts: { readonly httpStatusCode: number | null } }
  | { readonly activeTurnNotSteerable: { readonly turnKind: string } }
  | 'other'
  | string
  | { readonly [key: string]: unknown };

/** Subset. */
export interface TurnError {
  readonly message: string;
  readonly codexErrorInfo: CodexErrorInfo | null;
  readonly additionalDetails: string | null;
}

/** Subset. */
export interface Turn {
  /** Codex-generated turn ids are UUIDv7. */
  readonly id: string;
  readonly status: TurnStatus;
  /** Error associated with a failed or interrupted turn. */
  readonly error: TurnError | null;
}

export interface TurnStartResponse {
  readonly turn: Turn;
}

export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

export type TurnInterruptResponse = Record<string, never>;

// ------------------------------------------------------------------------------------------------ notifications

export interface AgentMessageDeltaNotification {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly delta: string;
}

export interface ReasoningSummaryTextDeltaNotification {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly delta: string;
  readonly summaryIndex: number;
}

export interface ReasoningSummaryPartAddedNotification {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly summaryIndex: number;
}

export interface ReasoningTextDeltaNotification {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly delta: string;
  readonly contentIndex: number;
}

export type DynamicToolCallStatus = 'inProgress' | 'completed' | 'failed';

/**
 * Subset: the items we look at have their fields, every other item type of 0.163.0 only its `type` and `id`.
 * `dynamicToolCall.id` is the call id the matching `item/tool/call` request carries.
 */
export type ThreadItem =
  | {
      readonly type: 'dynamicToolCall';
      readonly id: string;
      readonly namespace: string | null;
      readonly tool: string;
      readonly arguments: JsonValue;
      readonly status: DynamicToolCallStatus;
      readonly success: boolean | null;
    }
  | { readonly type: 'agentMessage'; readonly id: string; readonly text: string }
  | { readonly type: 'reasoning'; readonly id: string; readonly summary: readonly string[]; readonly content: readonly string[] }
  | {
      readonly type:
        | 'userMessage'
        | 'hookPrompt'
        | 'functionCallOutput'
        | 'plan'
        | 'commandExecution'
        | 'fileChange'
        | 'mcpToolCall'
        | 'collabAgentToolCall'
        | 'subAgentActivity'
        | 'webSearch'
        | 'imageView'
        | 'sleep'
        | 'imageGeneration'
        | 'enteredReviewMode'
        | 'exitedReviewMode'
        | 'contextCompaction';
      readonly id: string;
    };

export interface ItemStartedNotification {
  readonly item: ThreadItem;
  readonly threadId: string;
  readonly turnId: string;
}

/** `item/completed`: GitEdit opts out of it at `initialize` (it repeats every tool result back). */
export interface ItemCompletedNotification {
  readonly item: ThreadItem;
  readonly threadId: string;
  readonly turnId: string;
}

export interface TokenUsageBreakdown {
  readonly totalTokens: number;
  /** Includes `cachedInputTokens` (OpenAI's convention). */
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
}

export interface ThreadTokenUsage {
  readonly total: TokenUsageBreakdown;
  /** The last model call. */
  readonly last: TokenUsageBreakdown;
  readonly modelContextWindow: number | null;
}

/** Sent after each model call of a turn, once the tool calls that call asked for are answered. */
export interface ThreadTokenUsageUpdatedNotification {
  readonly threadId: string;
  readonly turnId: string;
  readonly tokenUsage: ThreadTokenUsage;
}

export interface TurnStartedNotification {
  readonly threadId: string;
  readonly turn: Turn;
}

export interface TurnCompletedNotification {
  readonly threadId: string;
  readonly turn: Turn;
}

/** `willRetry`: Codex tries the request again by itself (a stream error); `false`: the turn fails with this error. */
export interface ErrorNotification {
  readonly error: TurnError;
  readonly willRetry: boolean;
  readonly threadId: string;
  readonly turnId: string;
}

/** A problem with Codex's configuration (an unknown key, a value it does not take). Subset. */
export interface ConfigWarningNotification {
  readonly summary: string;
  readonly details: string | null;
  readonly path?: string;
}

export interface WarningNotification {
  readonly threadId: string | null;
  readonly message: string;
}

export interface DeprecationNoticeNotification {
  readonly summary: string;
  readonly details: string | null;
}

// ------------------------------------------------------------------------------------------------ server requests

/** `item/tool/call`: the model called one of the thread's `dynamicTools`; the client runs it and answers. */
export interface DynamicToolCallParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly namespace: string | null;
  readonly tool: string;
  readonly arguments: JsonValue;
}

export type DynamicToolCallOutputContentItem =
  | { type: 'inputText'; text: string }
  /** `imageUrl`: a `data:` URL (Codex refuses remote URLs). */
  | { type: 'inputImage'; imageUrl: string }
  | { type: 'inputAudio'; audioUrl: string };

export interface DynamicToolCallResponse {
  contentItems: DynamicToolCallOutputContentItem[];
  success: boolean;
}

// ------------------------------------------------------------------------------------------------ method maps

/** Client → server requests we send, with their params and results. */
export interface CodexClientRequests {
  initialize: { params: InitializeParams; result: InitializeResponse };
  'account/read': { params: GetAccountParams; result: GetAccountResponse };
  'account/login/start': { params: LoginAccountParams; result: LoginAccountResponse };
  'account/login/cancel': { params: CancelLoginAccountParams; result: CancelLoginAccountResponse };
  'account/logout': { params: undefined; result: LogoutAccountResponse };
  'model/list': { params: ModelListParams; result: ModelListResponse };
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse };
  'thread/inject_items': { params: ThreadInjectItemsParams; result: ThreadInjectItemsResponse };
  'thread/unsubscribe': { params: ThreadUnsubscribeParams; result: ThreadUnsubscribeResponse };
  'turn/start': { params: TurnStartParams; result: TurnStartResponse };
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse };
}

/** Client → server notifications we send. */
export interface CodexClientNotifications {
  initialized: undefined;
}

/** Server → client notifications we read (Codex sends many more; the others are ignored). */
export interface CodexServerNotifications {
  'account/login/completed': AccountLoginCompletedNotification;
  'account/updated': AccountUpdatedNotification;
  'item/agentMessage/delta': AgentMessageDeltaNotification;
  'item/reasoning/summaryTextDelta': ReasoningSummaryTextDeltaNotification;
  'item/reasoning/summaryPartAdded': ReasoningSummaryPartAddedNotification;
  'item/reasoning/textDelta': ReasoningTextDeltaNotification;
  'item/started': ItemStartedNotification;
  'thread/tokenUsage/updated': ThreadTokenUsageUpdatedNotification;
  'turn/started': TurnStartedNotification;
  'turn/completed': TurnCompletedNotification;
  error: ErrorNotification;
  configWarning: ConfigWarningNotification;
  warning: WarningNotification;
  deprecationNotice: DeprecationNoticeNotification;
}

/** Server → client requests we answer (any other is answered with "method not found"). */
export interface CodexServerRequests {
  'item/tool/call': { params: DynamicToolCallParams; result: DynamicToolCallResponse };
}
