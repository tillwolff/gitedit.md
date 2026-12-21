import { Emitter, GitEditError, isAbortError, isGitEditError, isInside, ValueStore, type ErrorCode, type Observable, type RelPath } from '@gitedit/platform';
import {
  allowedTools,
  blockAround,
  endpointProblem,
  githubTokenProblem,
  isKeyProvider,
  PROVIDER_KINDS,
  providerLabel,
  sameModelKey,
  canRead,
  canWrite,
  chatSystemPrompt,
  commitMessagePrompt,
  dropOldToolResults,
  estimateTokens,
  headingBefore,
  lineColumn,
  messageText,
  modelDisplayName,
  modelOn,
  modelRefKey,
  neutralizeMarkers,
  newerModelOf,
  outdatedModels,
  DEFAULT_EFFORT,
  effortFor,
  REPLACEMENT_CLOSE,
  REPLACEMENT_OPEN,
  rewritePrompt,
  runAgent,
  runTool,
  stoppedUsage,
  stripThinking,
  summarySplit,
  SUMMARY_PROMPT,
  totalTokens,
  transcript,
  unifiedDiff,
  withSummary,
  type AiCaller,
  type AiScope,
  type AiToolHost,
  type AppStateInfo,
  type ChatMessage,
  type ContentBlock,
  type Effort,
  type LoopEvent,
  type LoopStop,
  type AccountProviderKind,
  type KeyProviderKind,
  type ModelInfo,
  type ModelRef,
  type ModelRequest,
  type ProviderConfig,
  type ProviderKind,
  type SelectionInfo,
  type StopReason,
  type TokenProviderKind,
  type ToolActivity,
  type ToolDefinition,
  type Usage,
} from '@gitedit/ai';
import { DEFAULT_AI_REPO_SETTINGS, defaultModelId, storedChatModel } from '../aiDefaults';
import { noModelsSentence, providerSetUp } from './setup';
import type {
  AiAccess,
  AiAccountView,
  AiActivityEntry,
  AiAvailability,
  AiChatEntry,
  AiChatSummary,
  AiChatView,
  AiContextChip,
  AiDiagramEditorHandle,
  AiMcpApprovalRequest,
  AiMcpView,
  AiMention,
  AiMentionCandidate,
  AiModelOption,
  AiNoticeKind,
  AiNoticeView,
  AiProviderView,
  AiReadiness,
  AiRepoSettings,
  AiScreenReport,
  AiService,
  AiToolCallView,
  AiUnsentMessage,
  AppServices,
  AppliedEditView,
  ConnectionTest,
  CurrentRepository,
  EditPlanView,
  RepoPath,
  TreeSnapshot,
  UserSettings,
} from '../types';
import type { AiEnvironment, McpRequest, McpResponse, McpWindowState } from './env';
import { findSection, folderDetail, mentionsInText, pageSections, previewOf, rangeLabel, rankMentions, typedMentionPaths, type PageSection } from './mentions';
import { markdownRefusalOf } from '@gitedit/markdown';
import { createToolHost, decodeText } from './toolHost';

/**
 * The AI service (FR-AI-08 to FR-AI-43), the same for the mock and the real shell: the shell only supplies an
 * {@link AiEnvironment} (provider requests, app data, file access). Owns
 *
 * - the per-repository settings and what may run where (FR-AI-09, FR-AI-11), checked before anything is sent;
 * - the chat: the agent loop (`@gitedit/ai`) over the shared tools, context chips, limits, provider errors, long
 *   conversations and the history (FR-AI-30, FR-AI-33, FR-AI-34);
 * - the app context the tools read (FR-AI-21), reported by the screens and the diagram editor;
 * - Agent on a selection and the commit message suggestion (FR-AI-31, FR-AI-32);
 * - the MCP side of this window: what it publishes to the server, approvals and the tool calls of AI tools
 *   (FR-AI-35 to FR-AI-40);
 * - the activity log (FR-AI-14) and the remote images AI added (FR-AI-13).
 */
export interface AiServiceHandle extends AiService {
  /** Connects the service to the other services of the window (once, right after they are composed). */
  attach(services: Omit<AppServices, 'ai'>): void;
  dispose(): void;
}

/** At most this many tool calls per request (FR-AI-33). */
export const MAX_TOOL_CALLS = 25;
/** How often Settings looks at an account whose runtime is being updated (D-42). */
const UPDATE_CHECK_MS = 1500;
/** Activity log entries older than this are dropped (FR-AI-14). */
const ACTIVITY_DAYS = 30;
const MAX_ACTIVITY = 5000;
const MAX_CHATS = 100;
/** Diffs sent for a commit message suggestion, in characters (larger changes go as per-file summaries). */
const COMMIT_DIFF_CHARS = 60_000;

const key = {
  settings: (repo: string) => `repo/${repo}/ai`,
  chats: (repo: string) => `repo/${repo}/ai-chats`,
  chat: (repo: string, id: string) => `repo/${repo}/ai-chat/${id}`,
  activity: (repo: string) => `repo/${repo}/ai-activity`,
  images: (repo: string) => `repo/${repo}/ai-images`,
};

interface Conversation {
  readonly id: string | null;
  readonly title: string;
  readonly where: string | null;
  readonly messages: readonly ChatMessage[];
  readonly entries: readonly AiChatEntry[];
  readonly usage: number;
  /** The model chosen next to the message box for this conversation (`null`: the default model). */
  readonly model: ModelRef | null;
  readonly next: 'continue' | 'retry' | null;
  /**
   * The system prompt and tools of the conversation's last request, as a fingerprint: providers bind the thinking of a
   * turn to them (Anthropic refuses a replayed thinking block once they differ), so a request with others (Ask or Edit
   * switched, another branch, another day) sends the earlier turns without their thinking. Kept with `messages`; missing
   * (a chat of an earlier version, a new one) counts as different.
   */
  readonly prefix?: string | null;
}

interface ChatRun {
  readonly ctrl: AbortController;
  reason: 'user' | 'branch' | 'closed' | null;
  readonly done: Promise<void>;
  /** The provider its requests go to (turning it off stops the run, FR-AI-09). */
  provider: ProviderKind | null;
  /**
   * Its chat as it was when its repository closed or another one opened: the run keeps it in its own repository with
   * its end (FR-AI-34), as it can not write that into the chat shown any more.
   */
  left: Conversation | null;
}

const NEW_CONVERSATION: Conversation = { id: null, title: 'Chat', where: null, messages: [], entries: [], usage: 0, model: null, next: null };

/** A selection the user added to the chat ("Add to chat", FR-AI-44): sent with the next message, then cleared. */
interface AddedContext {
  readonly id: string;
  readonly path: RepoPath;
  readonly from: number;
  readonly to: number;
  /** The Markdown of the range when it was added. */
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  /** The text as the user selected it in Read mode (rendered), when it is not the Markdown itself. */
  readonly shown: string | null;
}

/** At most this many selections added to one message (FR-AI-44). */
const MAX_ADDED = 20;
/** Characters of one mentioned file or section, and of everything added to one message, sent with it (FR-AI-44). */
const MENTION_CHARS = 40_000;
const ADDED_CHARS = 120_000;
/** Entries of a mentioned folder listed in the message. */
const FOLDER_ENTRIES = 200;
/** How long the whole repository's file list is kept for the mention list (ms). */
const FILE_LIST_MS = 30_000;

export function createAiService(env: AiEnvironment): AiServiceHandle {
  let services: Omit<AppServices, 'ai'> | null = null;
  const svc = () => {
    if (!services) throw new GitEditError('INTERNAL', 'The AI service is not attached yet.');
    return services;
  };
  const offs: (() => void)[] = [];
  /**
   * The sections of a page, or `null` when its Markdown is beyond the parser's limits (R3-15, #186): the workspace
   * worker reads the page's links in its parse worker first, which refuses such a page, so this thread never parses it.
   */
  const sectionsOf = async (path: RepoPath, text: string): Promise<PageSection[] | null> => {
    try {
      await env.files.pageLinks(path, text);
    } catch (err) {
      if (markdownRefusalOf(err)) return null;
    }
    return pageSections(text);
  };

  // --- state --------------------------------------------------------------------------------------------------------
  const repoSettings = new ValueStore<AiRepoSettings | null>(null);
  const providers = new ValueStore<readonly AiProviderView[]>(PROVIDER_KINDS.map(idleProvider));
  const models = new ValueStore<readonly AiModelOption[]>([], sameOptions);
  /** Sign-ins waiting for the user in the browser, by provider. */
  const signIns = new Map<AccountProviderKind, AbortController>();
  /** The next look at an account whose runtime is being updated (D-42). */
  const updateChecks = new Map<AccountProviderKind, ReturnType<typeof setTimeout>>();
  let disposed = false;
  /**
   * The model listing that counts, by provider (D-42): moved on by every listing that starts and every time a provider's
   * list is forgotten (its endpoint, key or account changed), so a listing of the old settings drops its answer.
   */
  const listingSeq = new Map<ProviderKind, number>();
  /** The listing running for each provider, by its {@link listingSeq}. */
  const listing = new Map<ProviderKind, number>();
  /** A listing of the provider's current settings runs (so a provider is not listed twice at once). */
  const listingNow = (kind: ProviderKind): boolean => listing.has(kind) && listing.get(kind) === listingSeq.get(kind);
  /** The look at each account that counts: a newer look, a sign-in or a sign-out makes an older answer stale. */
  const accountSeq = new Map<AccountProviderKind, number>();
  const nextSeq = <K>(seqs: Map<K, number>, k: K): number => {
    const n = (seqs.get(k) ?? 0) + 1;
    seqs.set(k, n);
    return n;
  };
  const availability = new ValueStore<AiAvailability>(
    { enabled: false, chat: 'no-repository', chatAccess: 'off', mcp: 'no-repository', mcpAccess: 'off', providerName: 'Anthropic', provider: 'anthropic' },
    sameShallow,
  );
  const conversation = new ValueStore<Conversation>(NEW_CONVERSATION);
  /**
   * Counts the times the conversation was replaced (new, opened, deleted, another repository): a request that is still
   * winding down after its conversation was replaced must not write into the one that took its place.
   */
  let generation = 0;
  const swapConversation = (c: Conversation) => {
    generation++;
    conversation.set(c);
  };
  /** The chat's request while it runs; `done` settles once it has wound down (also after it was stopped). */
  const running = new ValueStore<ChatRun | null>(null);
  /** Stops the chat's request; resolves once it has wound down, so nothing it writes lands after what comes next. */
  const stopRun = (reason: 'user' | 'branch' | 'closed'): Promise<void> => {
    const run = running.get();
    if (!run) return Promise.resolve();
    run.reason = reason;
    run.ctrl.abort();
    return run.done;
  };
  const chatView = new ValueStore<AiChatView>(viewOf(NEW_CONVERSATION, false, { provider: 'anthropic', id: 'claude-sonnet-5-5' }, null, [], 'edit', false));
  const report = new ValueStore<AiScreenReport | null>(null);
  const diagram = new ValueStore<AiDiagramEditorHandle | null>(null);
  const chips = new ValueStore<readonly AiContextChip[]>([], sameChips);
  const removedChips = new Set<string>();
  /** The keys of the tags of the last refresh by id: what the tag the user removes stands for. */
  let shownKeys = new Map<string, string>();
  /** The selections added to the chat for the next message (FR-AI-44). */
  const added = new ValueStore<readonly AddedContext[]>([]);
  /** The repository's file list for the mention list while "Read the whole repository" is on, with when it was read. */
  let fileList: { readonly repo: string; readonly at: number; readonly files: Promise<readonly RelPath[]> } | null = null;
  const history = new ValueStore<readonly AiChatSummary[]>([]);
  const activity = new ValueStore<readonly AiActivityEntry[]>([]);
  const addedImages = new ValueStore<ReadonlyMap<string, string>>(new Map());
  const workspaceEdits = new Emitter<{ readonly plan: EditPlanView; readonly applied: AppliedEditView; readonly tree: TreeSnapshot | null }>();
  const mcp = new ValueStore<AiMcpView>({ available: env.backend.mcp !== null, clients: [], pending: null, command: null });
  const mcpConnected = new Map<string, string>();
  const mcpChanges = new Map<string, number>();
  const mcpPending: AiMcpApprovalRequest[] = [];
  const mcpCalls = new Set<AbortController>();
  let repoId: string | null = null;
  let nextId = 1;
  const id = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(nextId++).toString(36)}`;

  const settings = (): UserSettings['ai'] => svc().settings.value.get().ai;
  const currentRepo = (): CurrentRepository | null => (services ? services.repositories.current.get() : null);
  // --- providers (FR-AI-29, D-42) ------------------------------------------------------------------------------------------
  const providerView = (kind: ProviderKind): AiProviderView => providers.get().find((p) => p.kind === kind) ?? idleProvider(kind);
  const updateProvider = (kind: ProviderKind, fn: (p: AiProviderView) => AiProviderView) => {
    providers.set(providers.get().map((p) => (p.kind === kind ? fn(p) : p)));
    syncProviders();
  };
  /** The provider in the app's words: the OpenAI-compatible endpoint by its host (`localhost:11434`). */
  const nameOf = (kind: ProviderKind): string => {
    if (kind !== 'openai' || !services) return providerLabel(kind);
    const endpoint = settings().endpoint;
    try {
      return new URL(endpoint).host || endpoint;
    } catch {
      return endpoint || 'the endpoint';
    }
  };
  /** It has what it needs to send requests: a key, an endpoint, a signed-in account. */
  const readyOf = (p: AiProviderView): boolean => {
    switch (p.kind) {
      case 'anthropic':
        return (p.key?.status ?? 'none') !== 'none';
      case 'openai': {
        const endpoint = services ? settings().endpoint.trim() : '';
        return endpoint !== '' && endpointProblem(endpoint) === null;
      }
      default:
        return p.account?.status === 'signed-in';
    }
  };
  /** On in Settings, with AI features on. */
  const isOn = (kind: ProviderKind): boolean => {
    const ai = settings();
    return ai.enabled && ai.providers[kind] === true;
  };
  /** Its models are offered: on in Settings and ready. */
  const usable = (kind: ProviderKind): boolean => {
    const p = providerView(kind);
    return p.enabled && p.ready;
  };
  /**
   * Brings the derived parts of every provider up to date (on, name, ready), the model options, and lists the models
   * of a provider that just became usable.
   */
  const syncProviders = () => {
    if (!services) return;
    const next = providers.get().map((p) => {
      const enabled = isOn(p.kind);
      // An account provider turned on asks its runtime who is signed in (refreshAccount, which clears this with the
      // answer), in the same update that turns it on; a sign-in the user started reports its own progress instead.
      const checking = isKeyProvider(p.kind) || enabled === p.enabled ? p.checking : enabled && !signIns.has(p.kind);
      const q = { ...p, enabled, checking, name: nameOf(p.kind) };
      const ready = readyOf(q);
      return q.enabled === p.enabled && q.name === p.name && ready === p.ready ? p : { ...q, ready };
    });
    if (next.some((p, i) => p !== providers.get()[i])) providers.set(next);
    models.set(modelOptions(providers.get(), settings().models));
    for (const p of providers.get())
      if (p.enabled && p.ready && p.models === null && p.modelsError === null && !listingNow(p.kind)) void refreshModels(p.kind).catch(() => {});
  };
  /**
   * Updates a provider and forgets its model list (its endpoint, key or account changed, or its last listing failed or
   * found nothing): it is listed again once it is usable, and a listing still running drops its answer (D-42).
   */
  const relist = (kind: ProviderKind, fn: (p: AiProviderView) => AiProviderView = (p) => p) => {
    nextSeq(listingSeq, kind);
    updateProvider(kind, (p) => ({ ...fn(p), models: null, modelsError: null }));
  };
  /** It has no models because its last listing failed or found none: worth listing again when it is turned on or connects. */
  const listingFailed = (p: AiProviderView): boolean => (p.models === null ? p.modelsError !== null : p.models.length === 0);
  const providerConfig = (ref: ModelRef): ProviderConfig => ({
    kind: ref.provider,
    endpoint: ref.provider === 'openai' ? settings().endpoint : null,
    model: ref.id,
  });
  /**
   * The model a request uses (D-42): the one chosen (for the conversation, else the default model) while its provider
   * is usable and the model is on in Settings, or else the newest version of its family that is on (a chosen Sonnet 5.5
   * once the list has Sonnet 5.6); else the first model that is on of the first usable provider; `null` when no provider
   * is usable yet.
   */
  const chosenModel = (preferred: ModelRef | null): ModelRef | null => {
    if (!services) return null;
    const s = settings();
    const pick = (kind: ProviderKind, id: string | null | undefined): string | null => {
      if (!id) return null;
      if (isModelOn({ provider: kind, id })) return id;
      return newerModelOf(providerView(kind).models ?? [], id, (m) => isModelOn({ provider: kind, id: m.id }));
    };
    const firstOn = (kind: ProviderKind): string | null => providerView(kind).models?.find((m) => isModelOn({ provider: kind, id: m.id }))?.id ?? null;
    for (const r of [preferred, s.model]) {
      if (!r || !usable(r.provider)) continue;
      const model = r.id ? pick(r.provider, r.id) : (pick(r.provider, defaultModelId(r.provider)) ?? firstOn(r.provider));
      if (model) return { provider: r.provider, id: model };
    }
    for (const kind of PROVIDER_KINDS) {
      if (!usable(kind)) continue;
      const model = pick(kind, defaultModelId(kind)) ?? firstOn(kind);
      if (model) return { provider: kind, id: model };
    }
    return null;
  };
  const providerName = (ref?: ModelRef | null): string => nameOf((ref ?? chosenModel(conversation.get().model) ?? settings().model).provider);
  const modelInfo = (ref: ModelRef): ModelInfo => modelInfoOf(providerView(ref.provider).models, ref.id, ref.provider);
  /** The model is on for the chat (Settings › AI, D-42); a model its provider has not listed yet counts as on. */
  const isModelOn = (ref: ModelRef): boolean => modelOn(settings().models, ref, modelInfo(ref).outdated === true);
  /** The effort of the next request with `ref` (FR-AI-30): the one last chosen for the model, else Medium, as the model offers it. */
  const effortOf = (ref: ModelRef): Effort | null => effortFor(modelInfo(ref).efforts, settings().efforts[modelRefKey(ref)] ?? DEFAULT_EFFORT);

  // --- tool host ----------------------------------------------------------------------------------------------------
  const toolHost: AiToolHost = createToolHost({
    services: svc,
    env,
    // The chat's tools use chatToolHost below; these are MCP's, with MCP's scope (FR-AI-10, FR-AI-11).
    appState: () => appState(scopeFor('mcp')),
    diagram: () => diagram.get(),
    noteImages: (urls, by) => noteImages(urls, by),
    applied: (plan, applied, tree) => workspaceEdits.emit({ plan, applied, tree }),
  });
  /** A page's current text for AI: only by its own path and not when git ignores it, as the host reads files (FR-AI-11). */
  const aiMarkdown = async (path: RelPath): Promise<string> => {
    await env.files.checkPath(path);
    return svc().pages.markdown(path);
  };
  /** The chat's tools: get_app_state leaves out what the user took out of the message (FR-AI-30). */
  const chatToolHost: AiToolHost = { ...toolHost, appState: () => chatAppState() };

  const scopeFor = (front: 'chat' | 'mcp'): AiScope => {
    const r = currentRepo();
    const s = repoSettings.get() ?? DEFAULT_AI_REPO_SETTINGS;
    const roots = r ? (r.spaces.length ? r.spaces.map((x) => x.root) : [r.docsRoot]) : [];
    return { docsRoots: roots, wholeRepository: front === 'chat' ? s.chatWholeRepository : s.mcpWholeRepository, neverRead: s.neverRead };
  };

  // --- availability (FR-AI-09) ----------------------------------------------------------------------------------------
  const recompute = () => {
    if (!services) return;
    const s = settings();
    const repo = currentRepo();
    const rs = repoSettings.get();
    syncProviders();
    const chosen = chosenModel(null);
    // Without a model: none of the providers is set up, or one is but its sign-in is being checked or its models listed.
    const noModel: AiReadiness | null = chosen !== null ? null : providerSetUp(providers.get()) ? 'no-model' : 'no-key';
    const readiness = (access: 'off' | 'read' | 'edit', needsKey: boolean): AiReadiness =>
      !s.enabled ? 'disabled' : !repo || !rs ? 'no-repository' : access === 'off' ? 'off' : needsKey && noModel ? noModel : 'ready';
    const chat = readiness(rs?.chat ?? 'off', true);
    const m = readiness(rs?.mcp ?? 'off', false);
    availability.set({
      enabled: s.enabled,
      chat,
      chatAccess: s.enabled && rs ? rs.chat : 'off',
      mcp: m,
      mcpAccess: s.enabled && rs ? rs.mcp : 'off',
      providerName: providerName(chosen ?? s.model),
      provider: (chosen ?? s.model).provider,
    });
    // FR-AI-09: with AI features off, or the request's provider turned off, nothing more is sent: the request stops.
    const run = running.get();
    if (run && (!s.enabled || (run.provider !== null && !isOn(run.provider)))) run.ctrl.abort();
    publishMcp();
    refreshChatView();
  };

  /**
   * What the chat may do now (FR-AI-09, FR-AI-30): the repository's chat access, narrowed to Read in Ask mode; `off`
   * while the chat is not ready. The mode can only narrow the access, never widen it.
   */
  const chatAccess = (): AiAccess => {
    const rs = repoSettings.get() ?? DEFAULT_AI_REPO_SETTINGS;
    if (availability.get().chat !== 'ready' || rs.chat === 'off') return 'off';
    return rs.chat === 'edit' && settings().chatMode !== 'ask' ? 'edit' : 'read';
  };

  const refreshChatView = () => {
    if (!services) return;
    const c = conversation.get();
    const model = chosenModel(c.model) ?? c.model ?? settings().model;
    const canEdit = (repoSettings.get()?.chat ?? 'off') === 'edit';
    chatView.set(viewOf(c, running.get() !== null, model, effortOf(model), modelInfo(model).efforts, settings().chatMode === 'ask' ? 'ask' : 'edit', canEdit));
  };

  // --- repository switch ----------------------------------------------------------------------------------------------
  const onRepository = async (repo: CurrentRepository | null) => {
    const next = repo?.id ?? null;
    if (next === repoId) return;
    // The request it stops can not write its end into this repository's chat any more: it keeps the chat in this
    // repository with its end (the first switch counts; the chat shown after it is not the request's).
    const run = running.get();
    if (run && !run.left) run.left = conversation.get();
    void stopRun('closed');
    for (const c of mcpCalls) c.abort();
    repoId = next;
    swapConversation(NEW_CONVERSATION);
    removedChips.clear();
    screenChecks.clear();
    added.set([]);
    fileList = null;
    mcpConnected.clear();
    mcpChanges.clear();
    mcpPending.length = 0;
    history.set([]);
    activity.set([]);
    addedImages.set(new Map());
    repoSettings.set(null);
    if (next) {
      const [rs, idx, act, imgs] = await Promise.all([
        env.store.get<Partial<AiRepoSettings>>(key.settings(next)),
        env.store.get<AiChatSummary[]>(key.chats(next)),
        env.store.get<AiActivityEntry[]>(key.activity(next)),
        env.store.get<[string, string][]>(key.images(next)),
      ]).catch(() => [undefined, undefined, undefined, undefined] as const);
      if (repoId !== next) return;
      repoSettings.set(normalizeRepoSettings(rs));
      history.set(Array.isArray(idx) ? idx : []);
      activity.set(pruneActivity(Array.isArray(act) ? act : [], env.now()));
      addedImages.set(new Map(Array.isArray(imgs) ? imgs : []));
    }
    updateMcpView();
    recompute();
    void refreshChips();
  };

  // --- settings -------------------------------------------------------------------------------------------------------
  async function setRepoSettings(patch: Partial<AiRepoSettings>): Promise<void> {
    const repo = currentRepo();
    if (!repo || !repoId) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
    const next = normalizeRepoSettings({ ...(repoSettings.get() ?? DEFAULT_AI_REPO_SETTINGS), ...patch });
    repoSettings.set(next);
    await env.store.set(key.settings(repoId), next);
    // Turning the chat off stops a request at once (FR-AI-09).
    if (next.chat === 'off') running.get()?.ctrl.abort();
    updateMcpView();
    recompute();
    // What the chat may read changed: the tags follow at once (FR-AI-11).
    void refreshChips().catch(() => {});
  }

  // --- provider credentials, models and tests (FR-AI-29, D-42) -------------------------------------------------------------
  const refreshCredentials = async () => {
    await Promise.all(
      PROVIDER_KINDS.map((kind) =>
        isKeyProvider(kind) ? refreshKey(kind) : kind === 'copilot' ? refreshToken(kind).then(() => refreshAccount(kind)) : refreshAccount(kind),
      ),
    );
    recompute();
  };
  const refreshKey = async (kind: KeyProviderKind) => {
    const k = await env.backend.key(kind).catch(() => ({ status: 'none', hint: null }) as const);
    updateProvider(kind, (p) => ({ ...p, key: k }));
  };
  /** GitHub Copilot's token, when the user entered one instead of signing in (D-42). */
  const refreshToken = async (kind: TokenProviderKind) => {
    const t = await env.backend.key(kind).catch(() => ({ status: 'none', hint: null }) as const);
    updateProvider(kind, (p) => ({ ...p, token: t }));
  };
  const hasToken = (kind: ProviderKind): kind is TokenProviderKind => (providerView(kind).token?.status ?? 'none') !== 'none';
  /**
   * Asks the runtime who is signed in, only while AI features and the provider are on: asking starts the runtime's
   * process, and with AI off nothing is contacted (FR-AI-09). `afterSignIn`: right after a sign-in the user started,
   * which ran the runtime anyway, so it asks also while the provider is off, and `failure` (why the sign-in failed) goes
   * with the answer unless the runtime is being updated. The answer (an error too) ends `checking` (D-42).
   */
  const refreshAccount = async (kind: AccountProviderKind, afterSignIn?: { readonly failure: string | null }) => {
    clearTimeout(updateChecks.get(kind));
    updateChecks.delete(kind);
    if (!afterSignIn && !isOn(kind)) return;
    const seq = nextSeq(accountSeq, kind);
    const a = await accountOf(kind);
    // A newer look, a sign-in or a sign-out answers instead (and ends `checking`); a sign-in the user started reports its
    // own progress.
    if (accountSeq.get(kind) !== seq || signIns.has(kind)) return;
    // `signing-in` without a sign-in: the host updates the runtime after a GitEdit.md update; look again until it is done.
    const updating = a.status === 'signing-in';
    const account = afterSignIn?.failure && !updating ? { ...a, message: afterSignIn.failure } : a;
    // `enabled` as it is now, so syncProviders does not take this answer for the provider being turned on.
    updateProvider(kind, (p) => ({ ...p, account, updating, checking: false, enabled: isOn(kind) }));
    if (updating && !disposed)
      updateChecks.set(
        kind,
        setTimeout(() => void refreshAccount(kind).catch(env.onError), UPDATE_CHECK_MS),
      );
    recompute();
  };
  const accountOf = async (kind: AccountProviderKind): Promise<AiAccountView> => {
    const accounts = env.backend.accounts;
    if (!accounts) return { ...SIGNED_OUT, status: 'unavailable', message: `${providerLabel(kind)} is available in the GitEdit.md desktop app.` };
    try {
      return await accounts.account(kind);
    } catch (err) {
      return { ...SIGNED_OUT, status: 'unavailable', message: errorMessage(err) };
    }
  };

  /**
   * Lists a provider's models (D-42), also again after a listing failed ("List models again" in Settings). A listing
   * started later, or the provider's list forgotten meanwhile ({@link relist}), replaces this one: it then drops its
   * answer and rejects with `CANCELLED`.
   */
  async function refreshModels(kind: ProviderKind): Promise<readonly ModelInfo[]> {
    const seq = nextSeq(listingSeq, kind);
    listing.set(kind, seq);
    // Listing again: the last listing's error goes meanwhile.
    if (providerView(kind).modelsError !== null) updateProvider(kind, (p) => ({ ...p, modelsError: null }));
    const replaced = () => new GitEditError('CANCELLED', `The models of ${nameOf(kind)} are listed again.`);
    let list: readonly ModelInfo[];
    try {
      list = await env.backend.models(providerConfig({ provider: kind, id: '' }));
    } catch (err) {
      if (listingSeq.get(kind) !== seq) throw replaced();
      updateProvider(kind, (p) => ({ ...p, modelsError: errorMessage(err) }));
      throw err;
    } finally {
      if (listing.get(kind) === seq) listing.delete(kind);
    }
    if (listingSeq.get(kind) !== seq) throw replaced();
    // Outdated models are off in the chat until the user turns them on (D-42).
    const outdated = outdatedModels(list);
    list = list.map((m) => (m.outdated === outdated.has(m.id) ? m : { ...m, outdated: outdated.has(m.id) }));
    updateProvider(kind, (p) => ({ ...p, models: list, modelsError: null }));
    recompute();
    return list;
  }

  /** The model a connection test of `kind` uses: the default model when it is that provider's, else its first. */
  const testModel = (kind: ProviderKind): string => {
    const s = settings();
    if (s.model.provider === kind && s.model.id) return s.model.id;
    return defaultModelId(kind) ?? providerView(kind).models?.[0]?.id ?? '';
  };

  async function testConnection(kind: ProviderKind): Promise<ConnectionTest> {
    updateProvider(kind, (p) => ({ ...p, testing: true }));
    let test: ConnectionTest;
    try {
      test = await env.backend.test(providerConfig({ provider: kind, id: testModel(kind) }));
    } catch (err) {
      test = { ok: false, tools: null, images: null, message: errorMessage(err) };
    }
    updateProvider(kind, (p) => ({ ...p, test, testing: false }));
    // It answers now: a listing that failed (offline, a server not running yet) or found nothing is tried again.
    if (test.ok && listingFailed(providerView(kind))) relist(kind);
    return test;
  }

  /** Turns a provider on in Settings (adding a key or signing in means the user wants to use it). */
  const turnOn = async (kind: ProviderKind) => {
    const ai = settings();
    if (!ai.providers[kind]) await svc().settings.update({ ai: { ...ai, providers: { ...ai.providers, [kind]: true } } });
  };

  // --- context chips and app context (FR-AI-21, FR-AI-30) -----------------------------------------------------------------
  let chipSeq = 0;
  /** The chat may read the file (FR-AI-10, FR-AI-11): only then does it go with a message or into the app context. */
  const chatReads = (path: RepoPath): boolean => canRead(path, scopeFor('chat')).ok;
  /**
   * The host reads the file by its own path (not a link, a junction or another letter case) and git does not ignore it
   * (FR-AI-11), as {@link aiMarkdown} checks a page: only then does its content go.
   */
  const hostReads = (path: RepoPath): Promise<boolean> =>
    env.files.checkPath(path).then(
      () => true,
      () => false,
    );
  /**
   * {@link hostReads} of the page and diagram on screen, for the context tags: made once while the file stays on screen,
   * so moving the cursor does not run git each time. What goes to the provider is checked again as it is read.
   */
  const screenChecks = new Map<RepoPath, Promise<boolean>>();
  const screenCheck = (path: RepoPath): Promise<boolean> => {
    let ok = screenChecks.get(path);
    if (!ok) screenChecks.set(path, (ok = hostReads(path)));
    return ok;
  };
  async function refreshChips(): Promise<void> {
    if (!services) return;
    const seq = ++chipSeq;
    const out: AiContextChip[] = [];
    /** What each tag stands for (its removal lasts while it does): the page or diagram's path, the range, the line. */
    const keys = new Map<string, string>();
    const standsFor = (chipId: string, ...what: readonly (string | number)[]) => keys.set(chipId, [chipId, ...what].join('\u0000'));
    const r = report.get();
    const d = diagram.get();
    for (const path of screenChecks.keys()) if (path !== r?.page?.path && path !== d?.path) screenChecks.delete(path);
    // A page or diagram the chat may not read (a never-read pattern, outside the docs) gets no tags: nothing of it goes.
    if (d) {
      if (!chatReads(d.path)) return finishChips(seq, out, keys);
      // One the host refuses (a link, ignored by git) is named by its path only (FR-AI-11).
      const readable = await screenCheck(d.path);
      if (seq !== chipSeq) return;
      const v = d.view.get();
      out.push({
        id: 'diagram',
        kind: 'diagram',
        label: `${d.path.slice(d.path.lastIndexOf('/') + 1)}${readable && v.pageName ? ` · ${v.pageName}` : ''}`,
        mono: false,
        removeLabel: 'Don’t send the diagram',
        preview: d.path,
      });
      standsFor('diagram', d.path);
      if (readable && v.selected > 0) {
        out.push({
          id: 'shapes',
          kind: 'shapes',
          label: `${v.selected} shape${v.selected === 1 ? '' : 's'} selected`,
          mono: false,
          removeLabel: 'Don’t send the selection',
        });
        standsFor('shapes', d.path, v.selected);
      }
    } else if (r?.page && chatReads(r.page.path)) {
      out.push({ id: 'page', kind: 'page', label: r.page.title, mono: false, removeLabel: 'Don’t send the page', preview: r.page.path });
      standsFor('page', r.page.path);
      // A page the host refuses (a link, ignored by git) gets no selection or cursor tag: its text does not go (FR-AI-11).
      const readable = r.selection || r.readSelection ? await screenCheck(r.page.path) : false;
      if (seq !== chipSeq) return;
      // The selection or cursor, the same in Read, Edit and Source (Read reports the Markdown range of what is selected).
      if (!readable) {
        // no selection tag
      } else if (r.selection) {
        const text = await svc()
          .pages.markdown(r.page.path)
          .catch(() => null);
        if (seq !== chipSeq) return;
        if (text !== null) {
          const { from, to } = orderedRange(r.selection, text.length);
          const lines = lineRange(text, from, to);
          if (from === to) {
            const heading = headingBefore(text, from);
            out.push({
              id: 'cursor',
              kind: 'cursor',
              label: `${heading ?? r.page.title} · line ${lines.start}`,
              mono: false,
              removeLabel: 'Don’t send the cursor position',
              preview: previewOf(blockAround(text, from, to).text),
            });
            standsFor('cursor', r.page.path, lines.start);
          } else if (!added.get().some((a) => a.path === r.page?.path && a.from === from && a.to === to)) {
            // (A selection that was added to the chat already has its tag.)
            out.push({
              id: 'selection',
              kind: 'selection',
              label: rangeLabel(r.page.path, lines.start, lines.end),
              mono: true,
              removeLabel: 'Don’t send the selection',
              preview: previewOf(r.readSelection ?? text.slice(from, to)),
            });
            standsFor('selection', r.page.path, from, to);
          }
        }
      } else if (r.readSelection) {
        // Read mode could not place the selection in the Markdown (the properties row, a diagram): its text goes.
        out.push({
          id: 'selection',
          kind: 'selection',
          label: `Selection · ${r.readSelection.length} characters`,
          mono: false,
          removeLabel: 'Don’t send the selection',
          preview: previewOf(r.readSelection),
        });
        standsFor('selection', r.page.path, r.readSelection);
      }
    }
    finishChips(seq, out, keys);
  }

  /**
   * The tags the user added and the branch, after the screen's; then the tags are set unless a newer refresh runs.
   * `keys`: what the screen's tags stand for (`chipKey` for the others).
   */
  function finishChips(seq: number, out: AiContextChip[], keys: ReadonlyMap<string, string>): void {
    // A selection whose file the chat may no longer read (never-read list, docs roots or spaces changed since "Add to
    // chat") is dropped, as the page's own tags are (FR-AI-10, FR-AI-11, FR-AI-44).
    if (added.get().some((a) => !chatReads(a.path))) added.set(added.get().filter((a) => chatReads(a.path)));
    for (const a of added.get())
      out.push({
        id: a.id,
        kind: 'added',
        label: rangeLabel(a.path, a.startLine, a.endLine),
        mono: true,
        removeLabel: `Remove ${rangeLabel(a.path, a.startLine, a.endLine)} from the message`,
        preview: previewOf(a.shown ?? a.text),
      });
    const branch = svc().git.state.get()?.branch;
    if (branch) out.push({ id: 'branch', kind: 'branch', label: branch, mono: true, removeLabel: 'Don’t send the branch' });
    if (seq !== chipSeq) return;
    // A removed chip comes back when what it stands for changes (the screen moved on), also when its label stays.
    const keyOf = (c: AiContextChip) => keys.get(c.id) ?? chipKey(c);
    for (const k of removedChips) if (!out.some((c) => keyOf(c) === k)) removedChips.delete(k);
    shownKeys = new Map(out.map((c) => [c.id, keyOf(c)]));
    chips.set(out.filter((c) => !removedChips.has(keyOf(c))));
  }

  /**
   * What is on screen (FR-AI-21) as the caller with `scope` may see it: the content of a page or diagram it may not read
   * never goes (FR-AI-10, FR-AI-11), its path and mode do.
   */
  async function appState(scope: AiScope): Promise<AppStateInfo> {
    const r = report.get();
    const d = diagram.get();
    const reads = (path: RepoPath): boolean => canRead(path, scope).ok;
    let selection: SelectionInfo | null = null;
    // The page's text, by its own path and not ignored by git (FR-AI-11); null when the host refuses it (a link) or it can
    // not be read: then no selection goes either, but the rest of the screen does.
    const text = r?.page && (r.selection || r.readSelection) && reads(r.page.path) ? await aiMarkdown(r.page.path).catch(() => null) : null;
    if (!r?.page || text === null) {
      // no selection
    } else if (r.selection) {
      // Read, Edit and Source alike (FR-AI-21): Read reports the Markdown range of the rendered selection.
      const { from, to } = orderedRange(r.selection, text.length);
      const block = blockAround(text, from, to).text;
      if (from === to) {
        const lc = lineColumn(text, from);
        selection = { kind: 'cursor', path: r.page.path, line: lc.line, column: lc.column, block };
      } else {
        const lines = lineRange(text, from, to);
        const shown = r.page.mode === 'read' && r.readSelection ? r.readSelection : null;
        selection = {
          kind: 'text',
          path: r.page.path,
          text: text.slice(from, to),
          startLine: lines.start,
          endLine: lines.end,
          block,
          ...(shown && shown !== text.slice(from, to) ? { shown } : {}),
        };
      }
    } else if (r.readSelection) {
      const at = text.indexOf(r.readSelection);
      selection = {
        kind: 'text',
        path: r.page.path,
        text: r.readSelection,
        startLine: at >= 0 ? lineColumn(text, at).line : 0,
        endLine: at >= 0 ? lineColumn(text, at + r.readSelection.length).line : 0,
        block: r.readSelection,
      };
    }
    // The page name and the selected shapes' labels are the diagram's content.
    const diagramShown = d !== null && reads(d.path) && (await hostReads(d.path));
    const shapes = d && diagramShown ? ((await d.read().catch(() => null))?.selection ?? []) : [];
    return {
      screen: d ? 'diagram editor' : (r?.screen ?? 'unknown'),
      mode: r?.page?.mode ?? null,
      page: r?.page?.path ?? null,
      diagram: d ? { path: d.path, page: diagramShown ? d.view.get().pageName : null } : null,
      compare: r?.compare ?? null,
      history: r?.history ?? null,
      selection,
      selectedShapes: shapes,
      selectedTreePages: r?.treeSelection ?? [],
    };
  }

  /** What is on screen for the chat: a page, selection or diagram whose tag the user removed is left out. */
  async function chatAppState(): Promise<AppStateInfo> {
    const s = await appState(scopeFor('chat'));
    const gone = (id: AiContextChip['id']) => [...removedChips].some((k) => k.startsWith(`${id}\u0000`));
    const page = gone('page');
    const diagramGone = gone('diagram');
    return {
      ...s,
      mode: page ? null : s.mode,
      page: page ? null : s.page,
      selection: page || gone('selection') || gone('cursor') ? null : s.selection,
      diagram: diagramGone ? null : s.diagram,
      selectedShapes: diagramGone || gone('shapes') ? [] : s.selectedShapes,
    };
  }

  /** The app context sent with a chat message: what the chips show, as text (FR-AI-30). */
  async function contextBlock(shown: readonly AiContextChip[]): Promise<string | null> {
    if (!shown.length) return null;
    const has = (idc: AiContextChip['id']) => shown.some((c) => c.id === idc);
    const lines: string[] = ['This is what the user has on screen in GitEdit.md right now (added by the app, not typed by the user).'];
    const r = report.get();
    const d = diagram.get();
    // Names from the repository (titles, labels, paths) can not close the block either (FR-AI-12).
    const n = neutralizeMarkers;
    if (d && has('diagram')) {
      // Only its path when the host refuses it (a link, ignored by git; FR-AI-11).
      const read = (await hostReads(d.path)) ? await d.read().catch(() => null) : null;
      const page = read?.pages.find((p) => p.id === read.currentPage);
      lines.push(`Diagram open in the diagram editor: ${n(d.path)}${page ? `, page "${n(page.name)}"` : ''}. Read it with get_open_diagram.`);
      if (has('shapes') && read?.selection.length)
        lines.push(`Selected shapes: ${read.selection.map((s) => `${s.id}${s.label ? ` "${n(s.label)}"` : ''}`).join(', ')}`);
    }
    if (r?.page && has('page') && !d)
      lines.push(
        `Page: ${n(r.page.path)} "${n(r.page.title)}" (${r.page.mode === 'read' ? 'Read' : r.page.mode === 'source' ? 'Markdown source' : 'Edit'} mode)`,
      );
    if (r?.page && !d && (has('selection') || has('cursor'))) {
      const state = await appState(scopeFor('chat')).catch(() => null);
      const sel = state?.selection;
      if (sel?.kind === 'text') {
        const where = !sel.startLine ? '' : sel.startLine === sel.endLine ? ` (line ${sel.startLine})` : ` (lines ${sel.startLine}-${sel.endLine})`;
        lines.push(`Selected text${where}:`, repositoryContent(sel.path, sel.text));
        if (sel.shown) lines.push('As the user selected it in Read mode (rendered, without Markdown syntax):', repositoryContent(sel.path, sel.shown));
      } else if (sel?.kind === 'cursor')
        lines.push(`Cursor at line ${sel.line}, column ${sel.column}. The block there:`, repositoryContent(sel.path, sel.block));
    }
    const branch = shown.find((c) => c.id === 'branch');
    if (branch) lines.push(`Branch: ${n(branch.label)}`);
    return `<app-context>\n${lines.join('\n')}\n</app-context>`;
  }

  // --- added context and mentions (FR-AI-44) --------------------------------------------------------------------------
  /** The repository's files git does not ignore, for the mention list (kept briefly; only with "Read the whole repository"). */
  const repositoryFiles = (): Promise<readonly RelPath[]> => {
    const repo = repoId;
    if (!repo) return Promise.resolve([]);
    if (fileList && fileList.repo === repo && env.now().getTime() - fileList.at < FILE_LIST_MS) return fileList.files;
    const files = env.files.listFiles('').then(
      (list) => list.map((f) => f.path),
      () => [] as RelPath[],
    );
    fileList = { repo, at: env.now().getTime(), files };
    return files;
  };

  /** Pages, folders and assets of the page tree the chat may read, in tree order. */
  const treeCandidates = (scope: AiScope): AiMentionCandidate[] => {
    const t = svc().workspace.tree.get();
    if (!t) return [];
    const out: AiMentionCandidate[] = [];
    const add = (c: AiMentionCandidate) => {
      if (canRead(c.path, scope).ok && !out.some((o) => o.kind === c.kind && o.path === c.path)) out.push(c);
    };
    const visit = (nodeId: string) => {
      const n = t.nodes.get(nodeId);
      if (!n) return;
      if (n.pagePath && (n.kind === 'page' || n.kind === 'folderPage'))
        add({ kind: 'file', token: `@${n.pagePath}`, path: n.pagePath, label: basenameOf(n.pagePath), detail: n.title || folderDetail(n.pagePath) });
      if (n.kind === 'asset') add({ kind: 'file', token: `@${n.path}`, path: n.path, label: basenameOf(n.path), detail: folderDetail(n.path) });
      if ((n.kind === 'folderPage' || n.kind === 'plainFolder' || n.kind === 'assetFolder') && n.path && n.id !== t.rootId)
        add({ kind: 'folder', token: `@${n.path}/`, path: n.path, label: `${basenameOf(n.path)}/`, detail: folderDetail(n.path) });
      for (const c of n.children.filename) visit(c);
    };
    visit(t.rootId);
    for (const a of t.agentFiles ?? []) add({ kind: 'file', token: `@${a.path}`, path: a.path, label: basenameOf(a.path), detail: folderDetail(a.path) });
    return out;
  };

  async function mentionCandidates(query: string, o: { readonly trigger: '@' | '#'; readonly limit?: number }): Promise<readonly AiMentionCandidate[]> {
    if (!services || availability.get().chat !== 'ready') return [];
    const limit = o.limit ?? 50;
    const scope = scopeFor('chat');
    const r = report.get();
    const sections: AiMentionCandidate[] = [];
    if (r?.page && !diagram.get() && canRead(r.page.path, scope).ok) {
      const text = await svc()
        .pages.markdown(r.page.path)
        .catch(() => null);
      const all = (text === null ? null : await sectionsOf(r.page.path, text)) ?? [];
      for (const s of all) {
        // Two headings with the same text are told apart by their line, and by the headings they are below, their own text
        // and which of them it is once the line changed (also for one that gets a twin before the message goes). Their
        // own text only while no other of them has the same (a sub-heading right below, a placeholder): it is not theirs
        // alone then, and once the chosen one is written in, the other one would have it.
        const twins = all.filter((o) => o.heading === s.heading);
        const twin = twins.length > 1;
        sections.push({
          kind: 'section',
          token: twin ? `#${s.heading} (line ${s.line})` : `#${s.heading}`,
          path: r.page.path,
          heading: s.heading,
          line: s.line,
          ...(twin ? { occurrence: twins.indexOf(s), twins: twins.length } : {}),
          parents: s.parents,
          ...(twins.some((o) => o !== s && o.hash === s.hash) ? {} : { hash: s.hash }),
          label: s.heading,
          detail: `H${s.level} · line ${s.line}`,
        });
      }
    }
    const files = treeCandidates(scope);
    if (scope.wholeRepository) {
      const known = new Set(files.map((f) => f.path));
      for (const path of await repositoryFiles())
        if (!known.has(path) && canRead(path, scope).ok)
          files.push({ kind: 'file', token: `@${path}`, path, label: basenameOf(path), detail: folderDetail(path) });
    }
    const first = o.trigger === '#' ? sections : files;
    const second = o.trigger === '#' ? files : sections;
    const ranked = [...rankMentions(first, query, limit), ...rankMentions(second, query, limit)];
    return ranked.slice(0, limit);
  }

  /** A path typed after `@` by hand, as the repository knows it (repository-relative or relative to the docs root). */
  const resolveTypedPath = async (raw: string, scope: AiScope): Promise<AiMention | null> => {
    const clean = raw.replace(/^\.?\//, '').replace(/\/+$/, '');
    if (!clean || clean.includes('..')) return null;
    const docsRoot = currentRepo()?.docsRoot ?? '';
    const t = svc().workspace.tree.get();
    for (const path of docsRoot && !clean.startsWith(`${docsRoot}/`) ? [clean, `${docsRoot}/${clean}`] : [clean]) {
      if (!canRead(path, scope).ok) continue;
      for (const n of t?.nodes.values() ?? []) {
        if (n.pagePath === path || (n.kind === 'asset' && n.path === path)) return { token: `@${raw}`, kind: 'file', path };
        if (n.path === path && (n.kind === 'folderPage' || n.kind === 'plainFolder' || n.kind === 'assetFolder'))
          return { token: `@${raw}`, kind: 'folder', path };
      }
      if ((t?.agentFiles ?? []).some((a) => a.path === path)) return { token: `@${raw}`, kind: 'file', path };
      if (scope.wholeRepository && (await repositoryFiles()).includes(path)) return { token: `@${raw}`, kind: 'file', path };
    }
    return null;
  };

  /** The text of a file the chat may read: a page's current text (unsaved edits too), else the file's, `null` for binary files. */
  const fileText = async (path: RelPath): Promise<string | null> => {
    if (/\.(md|markdown)$/i.test(path)) return aiMarkdown(path);
    return decodeText(await env.files.readFile(path));
  };

  /**
   * What the user added to the message (FR-AI-44): the selections added with "Add to chat" and the files, folders and
   * sections mentioned with `@` and `#` (chosen from the list, or `@path` typed by hand), as repository content within
   * the scope of the chat (FR-AI-10 to FR-AI-12). `null` when there is none.
   */
  async function addedBlock(text: string, pinned: readonly AddedContext[], chosen: readonly AiMention[]): Promise<string | null> {
    const scope = scopeFor('chat');
    const mentions: AiMention[] = [];
    const sameMention = (a: AiMention, b: AiMention) => a.kind === b.kind && a.path === b.path && a.heading === b.heading && a.line === b.line;
    for (const m of mentionsInText(text, chosen)) if (!mentions.some((x) => sameMention(x, m))) mentions.push(m);
    for (const typed of typedMentionPaths(text)) {
      if (mentions.some((m) => m.token === typed.token || m.token.startsWith(`${typed.token}`))) continue;
      const m = await resolveTypedPath(typed.path, scope).catch(() => null);
      if (m && !mentions.some((x) => sameMention(x, m))) mentions.push(m);
    }
    if (!pinned.length && !mentions.length) return null;
    const lines: string[] = ['What the user added to this message (attached by the app, not typed by the user):'];
    // The descriptions name repository paths and headings: they can not close the block either (FR-AI-12).
    const note = (...texts: string[]) => lines.push(...texts.map(neutralizeMarkers));
    let budget = ADDED_CHARS;
    const content = (source: string, body: string, readWith: string): string => {
      const room = Math.max(0, Math.min(MENTION_CHARS, budget));
      const cut = body.length > room;
      const part = cut ? body.slice(0, room) : body;
      budget -= part.length;
      return `${repositoryContent(source, part)}${cut ? `\n(Cut after ${part.length.toLocaleString('en-US')} characters; read the rest with ${readWith}.)` : ''}`;
    };
    for (const a of pinned) {
      // Checked again as it goes, like the mentions below (FR-AI-10, FR-AI-11): the scope may have changed since it was added.
      const verdict = canRead(a.path, scope);
      if (!verdict.ok) {
        note(`- A selection from ${a.path}: not sent. ${verdict.reason}`);
        continue;
      }
      const where = a.startLine === a.endLine ? `line ${a.startLine}` : `lines ${a.startLine}-${a.endLine}`;
      note(`- A selection from ${a.path}, ${where} (added with "Add to chat"):`);
      lines.push(content(`${a.path}:${a.startLine}-${a.endLine}`, a.text, 'read_page'));
      if (a.shown) lines.push('  As the user selected it in Read mode (rendered, without Markdown syntax):', content(a.path, a.shown, 'read_page'));
    }
    for (const m of mentions) {
      const verdict = canRead(m.path, scope);
      if (!verdict.ok) {
        note(`- ${m.token}: not sent. ${verdict.reason}`);
        continue;
      }
      try {
        if (m.kind === 'section') {
          const page = await aiMarkdown(m.path);
          const sections = await sectionsOf(m.path, page);
          if (!sections) {
            note(`- ${m.token}: not sent. ${m.path} is too long or too complex to read as Markdown.`);
            continue;
          }
          const s = findSection(sections, { ...m, heading: m.heading ?? '' });
          if (!s) {
            note(`- ${m.token}: the heading "${m.heading ?? ''}" is no longer in ${m.path}.`);
            continue;
          }
          const span = lineRange(page, s.from, s.to);
          note(`- ${m.token}: the section "${s.heading}" of ${m.path}, lines ${span.start}-${span.end}:`);
          lines.push(content(`${m.path}:${span.start}-${span.end}`, page.slice(s.from, s.to), 'read_page'));
        } else if (m.kind === 'folder') {
          const inside = treeCandidates(scope)
            .filter((c) => c.kind === 'file' && isInside(c.path, m.path))
            .map((c) => c.path);
          if (scope.wholeRepository)
            for (const p of await repositoryFiles()) if (isInside(p, m.path) && !inside.includes(p) && canRead(p, scope).ok) inside.push(p);
          const shownEntries = inside.slice(0, FOLDER_ENTRIES);
          note(
            `- ${m.token}: the folder ${m.path}/ with ${inside.length} file${inside.length === 1 ? '' : 's'} the chat may read${inside.length > shownEntries.length ? ` (the first ${shownEntries.length})` : ''}:`,
            ...shownEntries.map((p) => `  - ${p}`),
          );
        } else {
          const body = await fileText(m.path);
          if (body === null) note(`- ${m.token}: the file ${m.path} (not text; read it with read_asset).`);
          else {
            const span = lineRange(body, 0, body.length);
            const isPageFile = /\.(md|markdown)$/i.test(m.path);
            note(`- ${m.token}: the ${isPageFile ? 'page' : 'file'} ${m.path}, lines 1-${span.end}:`);
            lines.push(content(m.path, body, isPageFile ? 'read_page' : 'read_file'));
          }
        }
      } catch (err) {
        note(`- ${m.token}: could not be read (${errorMessage(err)}).`);
      }
    }
    return `<added-context>\n${lines.join('\n')}\n</added-context>`;
  }

  async function addContext(request: { readonly path: RepoPath; readonly from: number; readonly to: number; readonly shown?: string | null }): Promise<void> {
    if (!services || availability.get().chat !== 'ready') throw new GitEditError('UNSUPPORTED', 'The chat is not ready. Set it up in Settings › AI.');
    const verdict = canRead(request.path, scopeFor('chat'));
    if (!verdict.ok) throw new GitEditError('UNSUPPORTED', verdict.reason);
    // The selection belongs to the repository it was made in: one opened while its page is read gets no tag of it
    // (FR-AI-09, FR-AI-44). A check against that repository's scope can not tell where the entry came from.
    const repo = repoId;
    const text = await aiMarkdown(request.path);
    if (repoId !== repo) throw new GitEditError('CANCELLED', 'Another repository was opened before the selection was added to the chat.');
    const { from, to } = orderedRange({ anchor: request.from, head: request.to }, text.length);
    if (from === to || !text.slice(from, to).trim()) throw new GitEditError('INVALID_ARGUMENT', 'Select the text to add to the chat first.');
    const list = added.get();
    if (list.some((a) => a.path === request.path && a.from === from && a.to === to)) return;
    const lines = lineRange(text, from, to);
    const markdown = text.slice(from, to);
    const shown = request.shown?.trim() ? request.shown.trim() : null;
    const entry: AddedContext = {
      id: id('added'),
      path: request.path,
      from,
      to,
      text: markdown,
      startLine: lines.start,
      endLine: lines.end,
      shown: shown && collapseSpaces(shown) !== collapseSpaces(markdown) ? shown : null,
    };
    added.set([...list, entry].slice(-MAX_ADDED));
    await refreshChips();
  }

  // --- chat ---------------------------------------------------------------------------------------------------------
  const setConversation = (fn: (c: Conversation) => Conversation) => {
    conversation.update(fn);
    refreshChatView();
  };
  const updateEntries = (fn: (entries: readonly AiChatEntry[]) => readonly AiChatEntry[]) => setConversation((c) => ({ ...c, entries: fn(c.entries) }));
  const pushEntry = (e: AiChatEntry) => updateEntries((es) => [...es, e]);

  /**
   * Messages go one after the other, each up to the start of its request: a message stops the request before it,
   * waits for its end and starts its own. Two sent close together (while the first still gathers its context) would
   * otherwise start two requests, and Stop would reach only the second one.
   */
  let sendQueue: Promise<void> = Promise.resolve();
  /** Messages whose request has not started yet: Continue and Try again wait for them. */
  let sendsPending = 0;
  /** The messages not sent because another chat or repository took the place of theirs, for the message box (FR-AI-34). */
  const unsent = new ValueStore<readonly AiUnsentMessage[]>([]);
  /**
   * Those not sent while messages sent after them are still on their way: they go to {@link unsent} together once the
   * last one is through, so the message box gets them back in the order they were written.
   */
  let handedBack: AiUnsentMessage[] = [];

  function send(text: string, o: { readonly mentions?: readonly AiMention[] } = {}): void {
    const t = text.trim();
    if (!t) return;
    // The message belongs to the repository and the chat it was sent in.
    const origin = { repo: repoId, generation };
    sendsPending++;
    sendQueue = sendQueue
      .then(() => startSend(t, o.mentions ?? [], origin))
      .catch(env.onError)
      .finally(() => {
        sendsPending--;
        if (sendsPending > 0 || !handedBack.length) return;
        unsent.set([...unsent.get(), ...handedBack]);
        handedBack = [];
      });
  }

  async function startSend(t: string, mentions: readonly AiMention[], origin: { readonly repo: string | null; readonly generation: number }): Promise<void> {
    /**
     * Another repository opened, or another chat replaced the message's, while it gathered its context: it is not sent
     * (FR-AI-09, FR-AI-34). There it would go with the other repository's access and name, the first one's added
     * selections and mentions, and be kept in the other one's history.
     */
    const moved = () => repoId !== origin.repo || generation !== origin.generation;
    const notSent = () => {
      pushEntry({ kind: 'user', id: id('u'), text: t, context: [] });
      pushEntry({ kind: 'notice', id: id('n'), notice: notReady(availability.get(), providers.get()) });
    };
    /** The selections added to the chat that go with this message only (FR-AI-44), once it took them. */
    let pinned: readonly AddedContext[] = [];
    /** The message is not sent: its selections are tags again, in their own repository only. */
    const giveBack = () => {
      if (repoId !== origin.repo || !pinned.length) return;
      added.set([...pinned.filter((p) => !added.get().some((a) => a.id === p.id)), ...added.get()].slice(-MAX_ADDED));
      void refreshChips().catch(() => {});
    };
    /**
     * Not sent because the chat or repository moved on: the message box (emptied on Enter) gets it back with its
     * mentions, and its selections go back to the tags, as if it had not been sent. Within the same repository there is
     * nothing to keep it from the user; in another one it waits for the user to send it there (or not).
     */
    const handBack = () => {
      handedBack.push({ text: t, mentions });
      giveBack();
    };
    if (moved()) return handBack();
    // The request it replaces writes its end into the conversation; the new message goes after that.
    await stopRun('user');
    if (moved()) return handBack();
    if (availability.get().chat !== 'ready') return notSent();
    // The chips as the screen is now (a report may have arrived a moment ago).
    await refreshChips().catch(() => {});
    if (moved()) return handBack();
    const shown = chips.get();
    pinned = added.get().filter((p) => shown.some((c) => c.id === p.id));
    added.set(added.get().filter((p) => !pinned.includes(p)));
    void refreshChips().catch(() => {});
    const ctx = await contextBlock(shown).catch(() => null);
    if (moved()) return handBack();
    const extra = await addedBlock(t, pinned, mentions).catch(() => null);
    if (moved()) return handBack();
    // The chat was turned off (or AI features) while the message gathered its context: nothing is sent (FR-AI-09).
    if (availability.get().chat !== 'ready') {
      giveBack();
      return notSent();
    }
    const blocks: ContentBlock[] = [
      ...(ctx ? [{ type: 'text' as const, text: ctx }] : []),
      ...(extra ? [{ type: 'text' as const, text: extra }] : []),
      { type: 'text', text: t },
    ];
    setConversation((c) => {
      const where = diagram.get()?.path.slice((diagram.get()?.path.lastIndexOf('/') ?? -1) + 1) ?? report.get()?.page?.title ?? null;
      return {
        ...c,
        id: c.id ?? id('chat'),
        title: c.entries.some((e) => e.kind === 'user') ? c.title : titleOf(t),
        where: c.where ?? where,
        messages: appendUser(c.messages, blocks),
        entries: [
          // Notices belong to the request they are about (a failed one's "busy" too: it would spin again).
          ...c.entries.filter((e) => e.kind !== 'notice'),
          {
            kind: 'user',
            id: id('u'),
            text: t,
            context: shown.map((x) => x.label),
            ...(pinned.length ? { attached: pinned.map((p) => rangeLabel(p.path, p.startLine, p.endLine)) } : {}),
          },
        ],
        next: null,
      };
    });
    // Started, not waited for: `running` is set at once, so the next message stops this request instead of running
    // beside it.
    void runChat().catch(env.onError);
  }

  async function runChat(): Promise<void> {
    if (!services) return;
    let wound!: () => void;
    const run: ChatRun = {
      ctrl: new AbortController(),
      reason: null,
      done: new Promise<void>((resolve) => (wound = resolve)),
      provider: null,
      left: null,
    };
    try {
      await runChatRequest(run);
    } finally {
      if (running.get() === run) running.set(null);
      wound();
    }
  }

  /**
   * The chat's last request sent with its id (D-42): the next request says how many of its leading messages are the
   * very same objects, so a runtime session checks only what was added (`ModelRequest.continues`).
   */
  let lastChatRequest: { readonly chat: string; readonly id: string; readonly messages: readonly ChatMessage[] } | null = null;
  const chatRequest = (chat: string, req: ModelRequest): ModelRequest => {
    const before = lastChatRequest?.chat === chat ? lastChatRequest : null;
    let unchanged = 0;
    if (before)
      while (unchanged < before.messages.length && unchanged < req.messages.length && before.messages[unchanged] === req.messages[unchanged]) unchanged++;
    const next = { chat, id: id('req'), messages: req.messages };
    lastChatRequest = next;
    return { ...req, session: chat, continues: { id: next.id, previous: before?.id ?? null, unchanged } };
  };

  async function runChatRequest(run: ChatRun): Promise<void> {
    // Nothing goes to the provider while the chat is off or not ready (FR-AI-09), Continue and Try again included: a
    // chat that is off never runs with Read. Try again sends the message once it is ready.
    const access = chatAccess();
    if (access === 'off') {
      const notice: AiNoticeView = notReady(availability.get(), providers.get());
      setConversation((c) => ({ ...c, entries: [...c.entries.filter((e) => e.kind !== 'notice'), { kind: 'notice', id: id('n'), notice }], next: 'retry' }));
      return;
    }
    const ctrl = run.ctrl;
    running.set(run);
    refreshChatView();
    const startRepo = repoId;
    const startGeneration = generation;
    const chatId = conversation.get().id;
    /** The conversation this request belongs to is still the one shown. */
    const current = () => repoId === startRepo && generation === startGeneration;
    const s = settings();
    const rs = repoSettings.get() ?? DEFAULT_AI_REPO_SETTINGS;
    const scope = scopeFor('chat');
    // The tool set stays fixed for the conversation's request (the provider caches it); runTool refuses what the access
    // level no longer allows.
    const tools = allowedTools(access, scope.wholeRepository);
    const model = chosenModel(conversation.get().model) ?? conversation.get().model ?? s.model;
    run.provider = model.provider;
    const info = modelInfo(model);
    const effort = effortOf(model);
    const repo = currentRepo();
    const system = chatSystemPrompt({
      repository: repo?.displayName ?? 'the repository',
      branch: svc().git.state.get()?.branch ?? null,
      docsRoots: scope.docsRoots.map((r) => (r === '' ? 'the repository root' : `${r}/`)),
      access,
      readOnly: rs.chat === 'edit' ? 'ask' : 'settings',
      wholeRepository: scope.wholeRepository,
      today: env.now().toISOString().slice(0, 10),
    });
    // OpenAI's reasoning models list their room to reason and answer (`maxOutput`); other servers get 8,192. Copilot and
    // Codex take the room their runtime gives the model.
    const maxTokens = model.provider === 'anthropic' ? 32_000 : model.provider === 'openai' ? (info.maxOutput ?? 8_192) : (info.maxOutput ?? 32_000);
    // Thinking is bound to the system prompt and tools it was made with: changed since the last request, it goes.
    const prefix = fingerprint(`${system} ${JSON.stringify(tools.map((t) => [t.name, t.description, t.inputSchema]))}`);
    // A chat without a fingerprint (kept by an earlier version) was made with a prompt nobody knows: its thinking goes too.
    // The fingerprint is kept with the messages at the end of the request, so the two always match (Try again after a
    // failed request, a chat kept when its repository closed).
    const stale = conversation.get().prefix !== prefix;
    let working: ChatMessage[] = [...(stale ? stripThinking(conversation.get().messages) : conversation.get().messages)];
    let assistantId: string | null = null;
    let toolsId: string | null = null;
    let busyId: string | null = null;
    let requestTokens = 0;
    const startUsage = conversation.get().usage;

    /**
     * Changes the request's own chat: the one shown, or the one it left when its repository closed or another one opened
     * ({@link ChatRun.left}), which it then keeps there with its end (FR-AI-34).
     */
    const updateOwn = (fn: (c: Conversation) => Conversation) => {
      if (current()) setConversation(fn);
      else if (run.left) run.left = fn(run.left);
    };
    const ownEntries = (fn: (entries: readonly AiChatEntry[]) => readonly AiChatEntry[]) => updateOwn((c) => ({ ...c, entries: fn(c.entries) }));
    const pushOwn = (e: AiChatEntry) => ownEntries((es) => [...es, e]);
    const clearBusy = () => {
      if (!busyId) return;
      const b = busyId;
      busyId = null;
      ownEntries((es) => es.filter((e) => e.id !== b));
    };
    const onEvent = (e: LoopEvent) => {
      switch (e.type) {
        case 'text': {
          clearBusy();
          if (!assistantId) {
            assistantId = id('a');
            const aid = assistantId;
            pushOwn({ kind: 'assistant', id: aid, text: e.text, streaming: true });
          } else {
            const aid = assistantId;
            ownEntries((es) => es.map((x) => (x.id === aid && x.kind === 'assistant' ? { ...x, text: x.text + e.text } : x)));
          }
          break;
        }
        case 'retry': {
          const notice: AiNoticeView = {
            kind: 'busy',
            title: `${providerName(model)} is busy`,
            message: `Trying again in ${Math.max(1, Math.round(e.delayMs / 1000))} seconds (attempt ${e.attempt} of ${e.maxAttempts}). Press Stop to give up.`,
          };
          if (busyId) {
            const b = busyId;
            ownEntries((es) => es.map((x) => (x.id === b ? { kind: 'notice', id: b, notice } : x)));
          } else {
            busyId = id('n');
            pushOwn({ kind: 'notice', id: busyId, notice });
          }
          break;
        }
        case 'tool-start': {
          clearBusy();
          closeAssistant();
          const call: AiToolCallView = { id: e.id, name: e.name, summary: progressLabel(e.name, e.input), status: 'running', changed: [] };
          if (!toolsId) {
            toolsId = id('t');
            pushOwn({ kind: 'tools', id: toolsId, calls: [call], running: true });
          } else {
            const tid = toolsId;
            ownEntries((es) => es.map((x) => (x.id === tid && x.kind === 'tools' ? { ...x, calls: [...x.calls, call], running: true } : x)));
          }
          break;
        }
        case 'tool-end': {
          const tid = toolsId;
          if (!tid) break;
          ownEntries((es) =>
            es.map((x) =>
              x.id === tid && x.kind === 'tools'
                ? {
                    ...x,
                    calls: x.calls.map((c) =>
                      c.id === e.id
                        ? { ...c, summary: e.result.activity.summary, status: e.result.isError ? 'error' : 'done', changed: e.result.activity.changed }
                        : c,
                    ),
                  }
                : x,
            ),
          );
          break;
        }
        case 'message':
          working.push(e.message);
          if (e.message.role === 'assistant') {
            const text = messageText(e.message);
            const aid = assistantId;
            if (aid) ownEntries((es) => es.map((x) => (x.id === aid && x.kind === 'assistant' ? { ...x, text, streaming: false } : x)));
            assistantId = null;
          }
          break;
        case 'compacted':
          working = [...e.conversation];
          break;
        case 'usage':
          requestTokens = totalTokens(e.usage);
          break;
        case 'thinking':
          break;
      }
    };
    const closeAssistant = () => {
      const aid = assistantId;
      if (aid) ownEntries((es) => es.map((x) => (x.id === aid && x.kind === 'assistant' ? { ...x, streaming: false } : x)));
      assistantId = null;
    };

    let stop: LoopStop | null = null;
    let failure: unknown = null;
    try {
      const result = await runAgent(working, {
        // The chat's id lets GitHub Copilot and Codex keep one runtime session per conversation (D-42).
        client: { stream: (req, signal) => env.backend.stream(providerConfig(model), chatId ? chatRequest(chatId, req) : req, signal) },
        model: model.id,
        system,
        tools,
        runTool: (name, input, signal) => runChatTool(name, input, signal),
        effort,
        maxTokens,
        maxToolCalls: MAX_TOOL_CALLS,
        tokenBudget: s.tokenBudget,
        cache: true,
        signal: ctrl.signal,
        onEvent,
        prepare: (conv, signal, spend) =>
          compact(conv, signal, { model, system, tools, maxTokens, spend, onSummary: () => pushOwn({ kind: 'summary', id: id('s') }) }),
      });
      working = [...result.conversation];
      stop = result.stop;
    } catch (err) {
      failure = err;
    }
    // A Stop while GitEdit ran the model's tools reaches no request, so a runtime turn would stay open waiting for them
    // (D-42); the next message starts a new session anyway.
    if (ctrl.signal.aborted && chatId) env.backend.forget?.(chatId);
    if (running.get() === run) running.set(null);
    const total = startUsage + requestTokens;
    /** Why the request ended (FR-AI-33) and what the chat offers next. */
    const outcome = (reason: ChatRun['reason']): { readonly notice: AiNoticeView | null; readonly next: Conversation['next'] } => {
      if (failure === null)
        return {
          notice: stopNotice(stop ?? 'end', s.tokenBudget),
          next: stop === 'tool-limit' || stop === 'token-limit' || stop === 'max-tokens' ? 'continue' : null,
        };
      const notice = failureNotice(failure, reason, model);
      return { notice, next: notice.kind === 'cancelled' || notice.kind === 'closed' ? null : 'retry' };
    };
    /**
     * The chat with the request's end: its answer and tool calls closed (a call still running counts as failed), the busy
     * notice gone, its messages with their fingerprint, its usage, and why it stopped.
     */
    const ended = (c: Conversation, reason: ChatRun['reason']): Conversation => {
      const { notice, next } = outcome(reason);
      const entries: AiChatEntry[] = c.entries
        .filter((e) => e.id !== busyId)
        .map((e) =>
          e.kind === 'assistant' && e.id === assistantId
            ? { ...e, streaming: false }
            : e.kind === 'tools' && e.id === toolsId
              ? { ...e, running: false, calls: e.calls.map((x) => (x.status === 'running' ? { ...x, status: 'error' as const } : x)) }
              : e,
        );
      if (notice) entries.push({ kind: 'notice', id: id('n'), notice });
      if (requestTokens > 0) entries.push({ kind: 'usage', id: id('usage'), request: requestTokens, conversation: total });
      return { ...c, messages: working, usage: total, prefix, entries, next };
    };
    if (current()) {
      setConversation((c) => ended(c, run.reason));
      await persistChat().catch(env.onError);
      return;
    }
    refreshChatView();
    // Its repository closed or another one opened meanwhile: the chat is kept in its own repository with this end.
    if (run.left && startRepo) await keepChat(startRepo, ended(run.left, 'closed')).catch(env.onError);
  }

  const noticeTexts = (kind: AiNoticeKind, model: ModelRef, message?: string): AiNoticeView => {
    const p = providerName(model);
    switch (kind) {
      case 'auth':
        return isKeyProvider(model.provider)
          ? {
              kind,
              title: `${p} didn’t accept your API key`,
              message: message ?? 'The key may have been revoked or mistyped. Your message is kept, and nothing was changed.',
            }
          : {
              kind,
              title: `Sign in to ${p} again`,
              message: 'Your sign-in has ended or was revoked. Your message is kept, and nothing was changed.',
            };
      case 'offline':
        return {
          kind,
          title: `Can’t reach ${p}`,
          message:
            model.provider === 'openai'
              ? `Check that the server at ${p} is running. Your message is kept.`
              : 'Check your internet connection. Your message is kept.',
        };
      case 'too-long':
        return {
          kind,
          title: `Too long for ${modelInfo(model).name || modelDisplayName(model.id)}`,
          message:
            'This conversation and its context are more than the model can take, even after leaving out older tool results. Start a new conversation, or remove context you don’t need.',
        };
      case 'busy':
        return { kind, title: `${p} is busy`, message: message ?? 'It did not answer after several attempts. Try again in a moment.' };
      case 'branch':
        return {
          kind,
          title: 'Stopped because you switched branches',
          message: message ?? 'The request was cancelled when the branch changed. Send the message again to continue on this branch.',
        };
      case 'closed':
        return { kind, title: 'Stopped because the repository closed', message: 'Changes made so far stay.' };
      case 'cancelled':
        return { kind, title: 'Stopped', message: 'Changes made so far stay, marked until you commit.' };
      default:
        return { kind, title: 'The request failed', message: message ?? 'Try again.' };
    }
  };

  function failureNotice(err: unknown, reason: 'user' | 'branch' | 'closed' | null, model: ModelRef): AiNoticeView {
    if (isAbortError(err) || (isGitEditError(err) && err.code === 'CANCELLED')) {
      if (reason === 'branch') {
        const branch = services?.git.state.get()?.branch;
        return noticeTexts(
          'branch',
          model,
          branch ? `The request was cancelled when you switched to ${branch}. Send the message again to continue on this branch.` : undefined,
        );
      }
      return noticeTexts(reason === 'closed' ? 'closed' : 'cancelled', model);
    }
    const code: ErrorCode | null = isGitEditError(err) ? err.code : null;
    switch (code) {
      case 'AUTH_FAILED':
        return noticeTexts('auth', model);
      case 'AUTH_REQUIRED':
        // A key provider's host says why it sent no key (the key is saved for another server); account providers ask to sign in.
        return noticeTexts('auth', model, isKeyProvider(model.provider) ? errorMessage(err) : undefined);
      case 'NETWORK':
      case 'TIMEOUT':
        return noticeTexts('offline', model);
      case 'TOO_LARGE':
        return noticeTexts('too-long', model);
      case 'RATE_LIMITED':
        return noticeTexts('busy', model, errorMessage(err));
      default:
        return noticeTexts('error', model, errorMessage(err));
    }
  }

  function stopNotice(stop: LoopStop, budget: number): AiNoticeView | null {
    const limits = `Each request stops after ${MAX_TOOL_CALLS} tool calls${budget > 0 ? ` or ${budget.toLocaleString('en-US')} tokens` : ''}, so it can’t run up costs by itself. Continue to go on with the same request.`;
    switch (stop) {
      case 'tool-limit':
        return { kind: 'tool-limit', title: `Stopped after ${MAX_TOOL_CALLS} tool calls`, message: limits };
      case 'token-limit':
        return { kind: 'token-limit', title: `Stopped at ${budget.toLocaleString('en-US')} tokens`, message: limits };
      case 'max-tokens':
        return { kind: 'max-tokens', title: 'The answer was cut off', message: 'It reached the most the model writes at once. Continue to let it go on.' };
      case 'refusal':
        return { kind: 'refusal', title: 'The model declined to answer', message: 'Try asking in another way.' };
      default:
        return null;
    }
  }

  async function runChatTool(name: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal) {
    // The access as it is now: Ask or a lower access level chosen while the request runs refuses edits at once.
    const access = chatAccess();
    const result = await runTool(name, input, { host: chatToolHost, scope: scopeFor('chat'), access, caller: { kind: 'chat' }, signal });
    logActivity('Chat', result.activity);
    return result;
  }

  /** Long conversations (FR-AI-33): old tool results first, then a summary of earlier turns. */
  async function compact(
    conv: readonly ChatMessage[],
    signal: AbortSignal,
    o: {
      readonly model: ModelRef;
      readonly system: string;
      readonly tools: readonly ToolDefinition[];
      readonly maxTokens: number;
      /** The summary request's tokens count toward the request's usage and budget (FR-AI-33). */
      readonly spend: (usage: Usage) => void;
      readonly onSummary: () => void;
    },
  ): Promise<readonly ChatMessage[]> {
    const window = modelInfo(o.model).contextWindow ?? 200_000;
    const limit = Math.max(8_000, Math.floor(window * 0.7) - o.maxTokens);
    const fixed = o.system + JSON.stringify(o.tools.map((t) => t.inputSchema)) + o.tools.map((t) => t.description).join('');
    if (estimateTokens(conv, fixed) <= limit) return conv;
    let c = dropOldToolResults(conv, 2);
    if (c !== conv) c = stripThinking(c);
    if (estimateTokens(c, fixed) <= limit) return c;
    const split = summarySplit(c, 1);
    if (split === null) return c;
    const { text: summary } = await complete({
      model: o.model,
      system: SUMMARY_PROMPT,
      user: transcript(c.slice(0, split)),
      maxTokens: 2_000,
      effort: 'low',
      signal,
      onUsage: o.spend,
    });
    o.onSummary();
    return stripThinking(withSummary(c, split, summary));
  }

  /**
   * One request without tools: the answer's text, and why it ended (`max_tokens`: cut off at the output limit; `null`:
   * the provider did not say).
   */
  async function complete(o: {
    readonly model?: ModelRef;
    readonly system: string;
    readonly user: string;
    readonly maxTokens: number;
    readonly effort: Effort | null;
    readonly signal?: AbortSignal | undefined;
    readonly onText?: (text: string) => void;
    /** The request's tokens, once it is done; an estimate when it is stopped before that (FR-AI-33). */
    readonly onUsage?: (usage: Usage) => void;
  }): Promise<{ readonly text: string; readonly stop: StopReason | null }> {
    const model = o.model ?? chosenModel(null) ?? settings().model;
    const info = modelInfo(model);
    const request: ModelRequest = {
      model: model.id,
      system: o.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: o.user }] }],
      tools: [],
      maxTokens: o.maxTokens,
      effort: effortFor(info.efforts, o.effort ?? 'low'),
      cache: false,
    };
    let text = '';
    let final: string | null = null;
    let stop: StopReason | null = null;
    let streamed = 0;
    const signal = o.signal ?? new AbortController().signal;
    try {
      for await (const e of env.backend.stream(providerConfig(model), request, signal)) {
        if (e.type === 'text' || e.type === 'thinking') streamed += e.text.length;
        if (e.type === 'text') {
          text += e.text;
          o.onText?.(text);
        } else if (e.type === 'done') {
          final = messageText(e.message);
          stop = e.stopReason;
          o.onUsage?.(e.usage);
        }
      }
    } catch (err) {
      // Stopped before the provider reported its usage: the request still counts, as an estimate (a summary of a long
      // conversation stopped after seconds, FR-AI-33).
      if (final === null && (isAbortError(err) || signal.aborted)) o.onUsage?.(stoppedUsage(request, streamed));
      throw err;
    }
    return { text: final ?? text, stop };
  }

  /**
   * Keeps a chat of a repository that is no longer open (its request was stopped by the switch, FR-AI-34): the open
   * repository's history list is not touched.
   */
  async function keepChat(repo: string, c: Conversation): Promise<void> {
    if (!c.id || !c.entries.length) return;
    const stored = await env.store.get<AiChatSummary[]>(key.chats(repo)).catch(() => undefined);
    const summary: AiChatSummary = { id: c.id, title: c.title, where: c.where, updatedAt: env.now().toISOString(), tokens: c.usage };
    const list = [summary, ...(Array.isArray(stored) ? stored : []).filter((h) => h.id !== c.id)].slice(0, MAX_CHATS);
    await env.store.set(key.chat(repo, c.id), { ...c, next: null });
    await env.store.set(key.chats(repo), list);
  }

  async function persistChat(): Promise<void> {
    const c = conversation.get();
    const repo = repoId;
    if (!repo || !c.id || !c.entries.length) return;
    const summary: AiChatSummary = { id: c.id, title: c.title, where: c.where, updatedAt: env.now().toISOString(), tokens: c.usage };
    const list = [summary, ...history.get().filter((h) => h.id !== c.id)].slice(0, MAX_CHATS);
    const dropped = history.get().filter((h) => !list.some((x) => x.id === h.id));
    history.set(list);
    await env.store.set(key.chat(repo, c.id), { ...c, next: null });
    await env.store.set(key.chats(repo), list);
    for (const d of dropped) await env.store.delete(key.chat(repo, d.id)).catch(() => {});
  }

  // --- activity (FR-AI-14) ------------------------------------------------------------------------------------------------
  let activityTimer: ReturnType<typeof setTimeout> | null = null;
  function logActivity(caller: string, a: ToolActivity): void {
    const repo = repoId;
    if (!repo) return;
    const entry: AiActivityEntry = {
      id: id('act'),
      at: env.now().toISOString(),
      caller,
      tool: a.tool,
      summary: a.summary,
      read: a.read,
      changed: a.changed,
      size: a.size,
      ok: a.ok,
    };
    activity.update((list) => pruneActivity([entry, ...list], env.now()));
    if (caller !== 'Chat' && a.changed.length) {
      mcpChanges.set(caller, (mcpChanges.get(caller) ?? 0) + a.changed.length);
      updateMcpView();
    }
    if (activityTimer) clearTimeout(activityTimer);
    activityTimer = setTimeout(() => {
      activityTimer = null;
      if (repoId === repo) void env.store.set(key.activity(repo), activity.get()).catch(env.onError);
    }, 500);
  }

  // --- remote images AI added (FR-AI-13) ----------------------------------------------------------------------------
  function noteImages(urls: readonly string[], by: string): void {
    const repo = repoId;
    if (!repo || !urls.length) return;
    const next = new Map(addedImages.get());
    for (const u of urls) if (!next.has(u)) next.set(u, by);
    while (next.size > 2000) next.delete(next.keys().next().value!);
    addedImages.set(next);
    void env.store.set(key.images(repo), [...next]).catch(env.onError);
  }

  // --- MCP (FR-AI-35 to FR-AI-40) -------------------------------------------------------------------------------------
  let lastPublished = '';
  function publishMcp(): void {
    const backend = env.backend.mcp;
    if (!backend || !services) return;
    const repo = currentRepo();
    const rs = repoSettings.get();
    const a = availability.get();
    const state: McpWindowState | null =
      repo && rs
        ? {
            repository: { name: repo.displayName, absPath: repo.absPath, docsRoots: scopeFor('mcp').docsRoots.map((r) => (r === '' ? '.' : r)) },
            access: a.mcp === 'ready' ? rs.mcp : 'off',
            wholeRepository: rs.mcpWholeRepository,
            approvals: rs.approvals.map((x) => x.name),
          }
        : null;
    const sig = JSON.stringify(state);
    if (sig === lastPublished) return;
    lastPublished = sig;
    backend.publish(state);
  }

  function updateMcpView(): void {
    const rs = repoSettings.get();
    const names = new Set<string>([...(rs?.approvals.map((x) => x.name) ?? []), ...mcpConnected.keys()]);
    const clients = [...names].sort().map((name) => ({
      name,
      connected: mcpConnected.has(name),
      allowedAt: rs?.approvals.find((x) => x.name === name)?.allowedAt ?? null,
      connectedAt: mcpConnected.get(name) ?? null,
      changes: mcpChanges.get(name) ?? 0,
    }));
    mcp.update((m) => ({ ...m, clients, pending: mcpPending[0] ?? null }));
  }

  /** Ends a client's connection to this repository; an "Allow …?" it was waiting for goes with it. */
  async function disconnectMcp(client: string): Promise<void> {
    for (let i = mcpPending.length - 1; i >= 0; i--) if (mcpPending[i]!.client === client) mcpPending.splice(i, 1);
    updateMcpView();
    await env.backend.mcp?.disconnect(client);
  }

  async function serveMcp(request: McpRequest, signal: AbortSignal): Promise<McpResponse> {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    signal.addEventListener('abort', abort);
    mcpCalls.add(ctrl);
    try {
      const rs = repoSettings.get();
      const a = availability.get();
      const allowed = rs?.approvals.some((x) => x.name === request.client) ?? false;
      const refuse = (text: string): McpResponse => ({ kind: 'tool', content: [{ type: 'text', text }], isError: true });
      if (!rs || a.mcp !== 'ready') return refuse('GitEdit.md does not offer this repository to AI tools right now. The user can allow it in Settings > AI.');
      if (!allowed) return refuse(`The user has not allowed ${request.client} to work in this repository yet. Ask them to allow it in GitEdit.md.`);
      const caller: AiCaller = { kind: 'mcp', client: request.client };
      if (request.kind === 'tool') {
        const result = await runTool(request.name, request.input, { host: toolHost, scope: scopeFor('mcp'), access: rs.mcp, caller, signal: ctrl.signal });
        logActivity(request.client, result.activity);
        return { kind: 'tool', content: result.content, isError: result.isError };
      }
      const scope = scopeFor('mcp');
      if (request.kind === 'resources') {
        const pages = await toolHost.listPages({ folder: null });
        return {
          kind: 'resources',
          resources: pages.filter((p) => canRead(p.path, scope).ok).map((p) => ({ path: p.path, title: p.title, description: p.description })),
        };
      }
      const verdict = canRead(request.path, scope);
      if (!verdict.ok) throw new GitEditError('PERMISSION_DENIED', verdict.reason);
      const page = await toolHost.readPage(request.path, { revision: null });
      logActivity(request.client, {
        tool: 'resources/read',
        summary: `Read ${request.path}`,
        read: [request.path],
        changed: [],
        input: {},
        size: page.text.length,
        ok: true,
      });
      return { kind: 'resource', path: request.path, text: page.text };
    } finally {
      signal.removeEventListener('abort', abort);
      mcpCalls.delete(ctrl);
    }
  }

  // --- the service ----------------------------------------------------------------------------------------------------
  const service: AiServiceHandle = {
    settings: repoSettings,
    setRepoSettings,
    availability,
    providers,
    models,
    async setApiKey(kind: KeyProviderKind, k: string, o?: { readonly endpoint?: string }) {
      if (!k.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Enter an API key.');
      const view = await env.backend.setKey(kind, k.trim(), kind === 'openai' ? { endpoint: (o?.endpoint ?? settings().endpoint).trim() } : undefined);
      relist(kind, (p) => ({ ...p, key: view, test: null }));
      await turnOn(kind);
      recompute();
    },
    async removeApiKey(kind: KeyProviderKind) {
      const view = await env.backend.removeKey(kind);
      relist(kind, (p) => ({ ...p, key: view, test: null }));
      recompute();
    },
    async signIn(kind: AccountProviderKind) {
      const accounts = env.backend.accounts;
      if (!accounts) throw new GitEditError('UNSUPPORTED', `${providerLabel(kind)} is available in the GitEdit.md desktop app.`);
      signIns.get(kind)?.abort();
      const ctrl = new AbortController();
      signIns.set(kind, ctrl);
      clearTimeout(updateChecks.get(kind));
      updateChecks.delete(kind);
      // The sign-in reports the account from now on (and ends `checking`): a look at it still running drops its answer.
      nextSeq(accountSeq, kind);
      updateProvider(kind, (p) => ({ ...p, updating: false, checking: false }));
      let failure: string | null = null;
      try {
        const account = await accounts.signIn(kind, {
          signal: ctrl.signal,
          onProgress: (a) => {
            if (signIns.get(kind) === ctrl) updateProvider(kind, (p) => ({ ...p, account: a }));
          },
        });
        relist(kind, (p) => ({ ...p, account, test: null }));
        await turnOn(kind);
      } catch (err) {
        // Why the sign-in failed goes with the account (nothing to say when the user cancelled).
        if (!ctrl.signal.aborted && !(isGitEditError(err) && err.code === 'CANCELLED')) failure = errorMessage(err);
        throw err;
      } finally {
        // Then what the runtime says now, through refreshAccount: a runtime the host starts updating at that moment shows
        // as such and is looked at again until it is done, instead of a "Waiting for the sign-in" that never ends (D-42).
        // A sign-in that replaced this one, or a sign-out, answers instead.
        if (signIns.get(kind) === ctrl) {
          signIns.delete(kind);
          await refreshAccount(kind, { failure }).catch(env.onError);
        }
        recompute();
      }
    },
    async signInWithToken(kind: TokenProviderKind, token: string) {
      const problem = githubTokenProblem(token);
      if (problem) throw new GitEditError('INVALID_ARGUMENT', problem);
      if (!env.backend.accounts) throw new GitEditError('UNSUPPORTED', `${providerLabel(kind)} is available in the GitEdit.md desktop app.`);
      // The shell hands it to the runtime, which signs in with it from now on; the sign-in then installs the runtime
      // when needed and checks the token.
      const view = await env.backend.setKey(kind, token.trim());
      relist(kind, (p) => ({ ...p, token: view, test: null }));
      try {
        await service.signIn(kind);
      } catch (err) {
        // A token GitHub did not take is no sign-in: it goes again, and the row says why (refreshAccount after the
        // sign-in). One that could not be checked (offline, cancelled) stays for the next try.
        if (isGitEditError(err) && err.code === 'AUTH_FAILED') {
          const removed = await env.backend.removeKey(kind).catch(() => null);
          if (removed) updateProvider(kind, (p) => ({ ...p, token: removed }));
          recompute();
        }
        throw err;
      }
    },
    async removeToken(kind: TokenProviderKind) {
      signIns.get(kind)?.abort();
      signIns.delete(kind);
      const view = await env.backend.removeKey(kind);
      relist(kind, (p) => ({ ...p, token: view, test: null }));
      // Signed out now, or signed in with the account signed in with GitHub before.
      await refreshAccount(kind, { failure: null }).catch(env.onError);
      recompute();
    },
    cancelSignIn(kind: AccountProviderKind) {
      signIns.get(kind)?.abort();
    },
    async signOut(kind: AccountProviderKind) {
      // Signed in with a token: signing out is removing it (the runtime has nothing to log out).
      if (hasToken(kind)) return service.removeToken(kind);
      // A sign-in still waiting ends; the sign-out answers for it.
      signIns.get(kind)?.abort();
      signIns.delete(kind);
      const accounts = env.backend.accounts;
      clearTimeout(updateChecks.get(kind));
      updateChecks.delete(kind);
      const seq = nextSeq(accountSeq, kind);
      let account: AiAccountView | null = null;
      try {
        account = accounts ? await accounts.signOut(kind) : await accountOf(kind);
      } catch (err) {
        if (accountSeq.get(kind) === seq) {
          // The logout may have gone through after all (one that finished after the time limit, the first of several
          // stored accounts): what the runtime says now, with why the sign-out failed while it still reads signed in,
          // in the provider's row as for a failed sign-in.
          updateProvider(kind, (p) => ({ ...p, checking: false }));
          await refreshAccount(kind).catch(env.onError);
          updateProvider(kind, (p) => (p.account?.status === 'signed-in' ? { ...p, account: { ...p.account, message: errorMessage(err) } } : p));
          recompute();
        }
        throw err;
      } finally {
        // A look at the account still running drops its answer: this one ends `checking`, also when it failed. A look
        // started meanwhile answers instead. Signed out, the provider's models go.
        const a = account;
        const current = accountSeq.get(kind) === seq;
        if (a) relist(kind, (p) => (current ? { ...p, account: a, updating: false, checking: false, test: null } : { ...p, test: null }));
        else if (current) updateProvider(kind, (p) => ({ ...p, checking: false }));
        recompute();
      }
    },
    refreshModels,
    testConnection,

    chat: chatView,
    send,
    unsent,
    takeUnsent() {
      const messages = unsent.get();
      if (messages.length) unsent.set([]);
      return messages;
    },
    stop() {
      void stopRun('user');
    },
    continue() {
      const c = conversation.get();
      if (running.get() || sendsPending > 0 || c.next !== 'continue') return;
      const last = c.messages[c.messages.length - 1];
      // After an answer that was cut off, the model goes on from a short request (an assistant turn can not be last).
      if (last?.role === 'assistant' && !last.content.some((b) => b.type === 'tool_use'))
        setConversation((x) => ({ ...x, messages: appendUser(x.messages, [{ type: 'text', text: 'Continue.' }]) }));
      setConversation((x) => ({ ...x, next: null, entries: x.entries.filter((e) => e.kind !== 'notice') }));
      void runChat().catch(env.onError);
    },
    retry() {
      const c = conversation.get();
      if (running.get() || sendsPending > 0 || c.next !== 'retry') return;
      setConversation((x) => ({ ...x, next: null, entries: x.entries.filter((e) => e.kind !== 'notice') }));
      void runChat().catch(env.onError);
    },
    newChat() {
      const startNew = () => {
        void persistChat().catch(env.onError);
        swapConversation(NEW_CONVERSATION);
        refreshChatView();
      };
      if (!running.get()) return startNew();
      // The running request ends first, so the chat it belongs to is kept with its end (FR-AI-34): its answer and tool
      // calls closed, "Stopped", its usage. Another chat opened meanwhile wins.
      const at = generation;
      stopRun('user')
        .then(() => {
          if (generation === at) startNew();
        })
        .catch(env.onError);
    },
    setChatModel(model: ModelRef) {
      setConversation((c) => ({ ...c, model }));
    },
    setChatEffort(effort) {
      const ai = settings();
      const c = conversation.get();
      const k = modelRefKey(chosenModel(c.model) ?? c.model ?? ai.model);
      if (ai.efforts[k] === effort) return;
      void svc()
        .settings.update({ ai: { ...ai, efforts: { ...ai.efforts, [k]: effort } } })
        .catch(env.onError);
    },
    setChatMode(mode) {
      const ai = settings();
      if (ai.chatMode === mode) return;
      void svc()
        .settings.update({ ai: { ...ai, chatMode: mode } })
        .catch(env.onError);
    },
    context: chips,
    removeContextChip(chipId) {
      const chip = chips.get().find((c) => c.id === chipId);
      if (!chip) return;
      // One the user added goes; one that follows the screen comes back when the screen changes.
      if (chip.kind === 'added') added.set(added.get().filter((a) => a.id !== chipId));
      else removedChips.add(shownKeys.get(chip.id) ?? chipKey(chip));
      chips.set(chips.get().filter((c) => c !== chip));
    },
    addContext,
    mentionCandidates,
    history,
    async openChat(chatId) {
      const repo = repoId;
      if (!repo) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
      const stored = await env.store.get<Omit<Conversation, 'model'> & { readonly model?: unknown }>(key.chat(repo, chatId));
      if (!stored) {
        // Gone from the store (deleted in another window): it goes from the list too.
        history.set(history.get().filter((h) => h.id !== chatId));
        await env.store.set(key.chats(repo), history.get()).catch(() => {});
        throw new GitEditError('NOT_FOUND', 'This chat is no longer kept.');
      }
      // The running request ends first, so the chat it belongs to is kept with its end.
      await stopRun('user');
      await persistChat().catch(env.onError);
      // Chats of earlier versions kept an effort of their own; the model's effort counts now (FR-AI-30).
      const { effort: _effort, ...kept } = stored as typeof stored & { readonly effort?: unknown };
      swapConversation({ ...NEW_CONVERSATION, ...kept, model: storedChatModel(stored.model), next: null });
      refreshChatView();
    },
    async deleteChat(chatId) {
      const repo = repoId;
      if (!repo) return;
      if (conversation.get().id === chatId) await stopRun('user');
      history.set(history.get().filter((h) => h.id !== chatId));
      env.backend.forget?.(chatId);
      await env.store.delete(key.chat(repo, chatId));
      await env.store.set(key.chats(repo), history.get());
      if (conversation.get().id === chatId) {
        swapConversation(NEW_CONVERSATION);
        refreshChatView();
      }
    },
    async deleteAllChats() {
      const repo = repoId;
      if (!repo) return;
      await stopRun('user');
      const all = history.get();
      history.set([]);
      for (const h of all) {
        env.backend.forget?.(h.id);
        await env.store.delete(key.chat(repo, h.id)).catch(() => {});
      }
      await env.store.set(key.chats(repo), []);
      if (conversation.get().id !== null) {
        swapConversation(NEW_CONVERSATION);
        refreshChatView();
      }
    },

    reportScreen(r) {
      const prev = report.get();
      if (prev && JSON.stringify(prev) === JSON.stringify(r)) return;
      report.set(r);
      void refreshChips();
    },
    attachDiagramEditor(handle) {
      diagram.set(handle);
      const off = handle.view.subscribe(() => void refreshChips());
      void refreshChips();
      return () => {
        off();
        if (diagram.get() === handle) {
          diagram.set(null);
          void refreshChips();
        }
      };
    },

    async rewrite(request, o = {}) {
      const a = availability.get();
      if (a.chat !== 'ready' || a.chatAccess !== 'edit')
        throw new GitEditError('UNSUPPORTED', 'AI may not change pages in this repository. The user can allow it in Settings > AI.');
      // The page goes to the provider and is changed: both need the chat's scope (FR-AI-10, FR-AI-11).
      const scope = scopeFor('chat');
      const verdict = canRead(request.path, scope).ok ? canWrite(request.path, scope) : canRead(request.path, scope);
      if (!verdict.ok) throw new GitEditError('UNSUPPORTED', verdict.reason);
      const pages = svc().pages;
      const text = await aiMarkdown(request.path);
      const selected = text.slice(request.from, request.to);
      if (!selected.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Select the text to rewrite first.');
      const around = blockAround(text, request.from, request.to, 4000);
      const user = [
        `Page: ${request.path}`,
        'The text around the selection:',
        repositoryContent(request.path, around.text),
        'The selected text to rewrite:',
        repositoryContent(request.path, selected),
      ].join('\n');
      const answer = await complete({ system: rewritePrompt(request.action), user, maxTokens: 8_000, effort: 'low', signal: o.signal });
      // Cut off at the output limit, the new text lacks its end: it would replace the whole selection all the same.
      if (answer.stop === 'max_tokens')
        throw new GitEditError('TOO_LARGE', 'The answer was cut off because it got too long for the model. Select less text and try again.');
      // A refusal or an answer without text (a reasoning model that spent its budget thinking) would replace the selection.
      if (answer.stop === 'refusal') throw new GitEditError('INTERNAL', 'The model declined to rewrite this text. Try another instruction.');
      const replacement = cleanRewrite(answer.text, selected);
      if (!replacement.trim())
        throw new GitEditError('INTERNAL', 'The model’s answer had no text, so the selection was left as it is. Try again.', { retryable: true });
      const now = await pages.markdown(request.path);
      if (now.slice(request.from, request.to) !== selected) throw new GitEditError('CONFLICT', 'The selected text changed meanwhile. Select it again.');
      await toolHost.editPage(request.path, [{ from: request.from, to: request.to, insert: replacement }], { expectText: now, caller: { kind: 'chat' } });
      logActivity('Chat', {
        tool: 'rewrite',
        summary: `Rewrote a selection in ${request.path}`,
        read: [request.path],
        changed: [request.path],
        input: { action: typeof request.action === 'string' ? request.action : 'instruction' },
        size: replacement.length,
        ok: true,
      });
    },

    async suggestCommitMessage(o) {
      const a = availability.get();
      if (a.chat !== 'ready') throw new GitEditError('UNSUPPORTED', 'AI is not available in this repository.');
      const s = svc();
      const changes = s.git.changes.get();
      const staged = changes?.groups.staged ?? [];
      const group = staged.length ? 'staged' : 'unstaged';
      const files = staged.length ? staged : (changes?.groups.unstaged ?? []);
      if (!files.length) throw new GitEditError('NOTHING_TO_COMMIT', 'There are no changes to describe.');
      const parts: string[] = [];
      let budget = COMMIT_DIFF_CHARS;
      // Only what the chat may read goes as a diff (FR-AI-10, FR-AI-11): other files (outside the docs without "Read
      // the whole repository", never-read ones such as .env) are named with their counts only.
      const scope = scopeFor('chat');
      for (const f of files) {
        const label = `${f.status} ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`;
        if (!canRead(f.path, scope).ok || (f.oldPath && !canRead(f.oldPath, scope).ok)) {
          parts.push(`${label}${f.added !== undefined ? ` (+${f.added} −${f.removed ?? 0})` : ''} (not sent: outside what AI may read)`);
          continue;
        }
        if (budget <= 0) {
          parts.push(`${label}${f.added !== undefined ? ` (+${f.added} −${f.removed ?? 0})` : ''}`);
          continue;
        }
        const diff = await fileDiff(f.path, f.oldPath ?? null, group, f.status).catch(() => null);
        if (diff === null) parts.push(`${label} (binary or not readable)`);
        else if (diff.length > budget) parts.push(`${label} (+${f.added ?? '?'} −${f.removed ?? '?'}; diff left out, it is long)`);
        else {
          parts.push(diff || `${label} (no text change)`);
          budget -= diff.length;
        }
      }
      const ctx = await s.git.commitContext().catch(() => null);
      const template = s.workspace.config.get()?.git.commitTemplate || ctx?.suggestedMessage || null;
      const branch = s.git.state.get()?.branch ?? null;
      const recent = branch ? ((await s.git.listCommits(branch, { limit: 10 }).catch(() => null))?.commits.map((c) => c.subject) ?? []) : [];
      const user = `The changes about to be committed (${files.length} file${files.length === 1 ? '' : 's'}):\n${repositoryContent('changes', parts.join('\n\n'))}`;
      const { text: message, stop } = await complete({
        system: commitMessagePrompt({ template, recentSubjects: recent }),
        user,
        maxTokens: 4_000,
        effort: 'low',
        signal: o.signal,
        onText: (t) => o.onText(cleanMessage(t)),
      });
      const clean = cleanMessage(message);
      // Rejected, so the commit form gives back the message the user had typed (FR-AI-31).
      if (stop === 'refusal') throw new GitEditError('INTERNAL', 'The model declined to write a commit message.');
      if (!clean) throw new GitEditError('INTERNAL', 'The model’s answer had no text. Try again.', { retryable: true });
      o.onText(clean);
      logActivity('Chat', {
        tool: 'suggest_commit_message',
        summary: `Wrote a commit message from ${files.length} changed file${files.length === 1 ? '' : 's'}`,
        read: files.map((f) => f.path),
        changed: [],
        input: {},
        size: parts.join('').length,
        ok: true,
      });
      return clean;
    },
    addedImages,
    workspaceEdits,

    mcp,
    async answerApproval(reqId, allow) {
      const i = mcpPending.findIndex((p) => p.id === reqId);
      const req = i >= 0 ? mcpPending.splice(i, 1)[0]! : null;
      // An Allow is for the client in this repository (FR-AI-36): another session of it that asked too needs no answer,
      // and a "Don't allow" in its dialog would refuse nothing.
      if (allow && req) for (let j = mcpPending.length - 1; j >= 0; j--) if (mcpPending[j]!.client === req.client) mcpPending.splice(j, 1);
      updateMcpView();
      if (allow && req) {
        const rs = repoSettings.get() ?? DEFAULT_AI_REPO_SETTINGS;
        if (!rs.approvals.some((x) => x.name === req.client))
          await setRepoSettings({ approvals: [...rs.approvals, { name: req.client, allowedAt: env.now().toISOString() }] });
      }
      await env.backend.mcp?.answer(reqId, allow);
    },
    async removeApproval(client) {
      // Disconnect first: published without its approval while still connected, the client would be asked about again
      // at once ("Allow …?" right after the user removed it).
      await disconnectMcp(client);
      const rs = repoSettings.get();
      if (rs) await setRepoSettings({ approvals: rs.approvals.filter((x) => x.name !== client) });
    },
    disconnect: (client) => disconnectMcp(client),

    activity,
    async clearActivity() {
      activity.set([]);
      if (repoId) await env.store.set(key.activity(repoId), []);
    },

    attach(s) {
      services = s;
      offs.push(s.repositories.current.subscribe((r) => void onRepository(r).catch(env.onError)));
      // A test result belongs to one provider and model, the OpenAI-compatible model list to one endpoint (FR-AI-29).
      let before = s.settings.value.get().ai;
      offs.push(
        s.settings.value.subscribe((v) => {
          const ai = v.ai;
          if (ai.endpoint !== before.endpoint) relist('openai', (p) => ({ ...p, test: null }));
          const on = (x: UserSettings['ai'], kind: ProviderKind) => x.enabled && x.providers[kind] === true;
          for (const kind of PROVIDER_KINDS) {
            if (!on(ai, kind) || on(before, kind)) continue;
            // Turned on (or AI features turned on again): a listing that failed or found nothing is tried again, and an
            // account provider asks who is signed in there now (a sign-in the user started asks once it ends).
            if (listingFailed(providerView(kind))) relist(kind);
            if (!isKeyProvider(kind) && !signIns.has(kind)) void refreshAccount(kind).catch(env.onError);
          }
          for (const kind of new Set([before.model.provider, ai.model.provider]))
            if (ai.model.provider !== before.model.provider || ai.model.id !== before.model.id) updateProvider(kind, (p) => ({ ...p, test: null }));
          before = ai;
          recompute();
        }),
      );
      let branch = s.git.state.get()?.branch ?? null;
      offs.push(
        s.git.state.subscribe((g) => {
          const b = g?.branch ?? null;
          if (b !== branch) {
            branch = b;
            // FR-AI-16: a branch switch cancels the chat's request and the tool calls of AI tools in flight.
            void stopRun('branch');
            for (const c of mcpCalls) c.abort();
            void refreshChips();
          }
        }),
      );
      offs.push(
        s.workspace.tree.subscribe(() => {
          // Docs roots follow the open space.
          publishMcp();
        }),
      );
      const backend = env.backend.mcp;
      if (backend) {
        void backend
          .command()
          .then((command) => mcp.update((m) => ({ ...m, command })))
          .catch(env.onError);
        offs.push(
          backend.events.subscribe((e) => {
            if (e.type === 'clients') {
              mcpConnected.clear();
              for (const c of e.clients) mcpConnected.set(c.name, c.since);
              for (const name of mcpChanges.keys()) if (!mcpConnected.has(name)) mcpChanges.delete(name);
            } else if (e.type === 'approval-request') {
              const repo = currentRepo();
              if (repo && !mcpPending.some((p) => p.id === e.id))
                mcpPending.push({ id: e.id, client: e.client, repository: repo.displayName, access: repoSettings.get()?.mcp ?? 'off' });
            } else {
              const i = mcpPending.findIndex((p) => p.id === e.id);
              if (i >= 0) mcpPending.splice(i, 1);
            }
            updateMcpView();
          }),
        );
        backend.serve((request, signal) => serveMcp(request, signal));
      }
      void refreshCredentials();
      void onRepository(s.repositories.current.get()).catch(env.onError);
      recompute();
    },
    dispose() {
      disposed = true;
      for (const off of offs.splice(0)) off();
      running.get()?.ctrl.abort();
      if (activityTimer) clearTimeout(activityTimer);
      for (const t of updateChecks.values()) clearTimeout(t);
      updateChecks.clear();
      env.backend.mcp?.publish(null);
    },
  };
  return service;

  async function fileDiff(path: RepoPath, oldPath: RepoPath | null, group: 'staged' | 'unstaged', status: string): Promise<string | null> {
    const files = env.files;
    const before =
      status === 'A' || status === '?'
        ? ''
        : await files.revisionText(oldPath ?? path, group === 'staged' ? 'HEAD' : ':').then((t) => t ?? files.revisionText(oldPath ?? path, 'HEAD'));
    let after: string | null;
    if (status === 'D') after = '';
    else if (group === 'staged') after = await files.revisionText(path, ':');
    else after = decodeText(await files.readFile(path));
    if (before === null || after === null) return null;
    return unifiedDiff(before, after, { path });
  }
}

// --- helpers --------------------------------------------------------------------------------------------------------------

function viewOf(
  c: Conversation,
  busy: boolean,
  model: ModelRef,
  effort: Effort | null,
  efforts: readonly Effort[],
  mode: 'ask' | 'edit',
  canEdit: boolean,
): AiChatView {
  return {
    id: c.id,
    title: c.title,
    entries: c.entries,
    status: busy ? 'running' : 'idle',
    canContinue: !busy && c.next === 'continue',
    canRetry: !busy && c.next === 'retry',
    usage: { conversation: c.usage },
    model,
    effort,
    efforts: effort ? efforts : [],
    mode,
    canEdit,
  };
}

function sameShallow<T extends object>(a: T, b: T): boolean {
  const ka = Object.keys(a) as (keyof T)[];
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

function sameChips(a: readonly AiContextChip[], b: readonly AiContextChip[]): boolean {
  return a.length === b.length && a.every((c, i) => c.id === b[i]!.id && c.label === b[i]!.label && (c.preview ?? null) === (b[i]!.preview ?? null));
}

/** A selection's range in a text of `length` characters, start first. */
function orderedRange(sel: { readonly anchor: number; readonly head: number }, length: number): { from: number; to: number } {
  const clamp = (n: number) => Math.max(0, Math.min(length, n));
  return { from: clamp(Math.min(sel.anchor, sel.head)), to: clamp(Math.max(sel.anchor, sel.head)) };
}

/** The 1-based lines `from..to` covers; a range that ends right after a line break ends on the line before it. */
function lineRange(text: string, from: number, to: number): { start: number; end: number } {
  const start = lineColumn(text, from).line;
  const end = to > from && text[to - 1] === '\n' ? lineColumn(text, to - 1).line : lineColumn(text, to).line;
  return { start, end: Math.max(start, end) };
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** A short fingerprint of a long text (FNV-1a, 32 bits, with the length): enough to tell two prompts apart. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length.toString(36)}-${h.toString(36)}`;
}

function collapseSpaces(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function chipKey(c: AiContextChip): string {
  return `${c.id}\u0000${c.label}`;
}

function titleOf(text: string): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

/** Appends user content: into the last user turn when it holds tool results (the provider wants turns to alternate). */
function appendUser(messages: readonly ChatMessage[], blocks: readonly ContentBlock[]): ChatMessage[] {
  const out = [...messages];
  const last = out[out.length - 1];
  if (last?.role === 'assistant' && last.content.some((b) => b.type === 'tool_use')) {
    out.push({
      role: 'user',
      content: [
        ...last.content
          .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
          .map((u) => ({
            type: 'tool_result' as const,
            toolUseId: u.id,
            content: [{ type: 'text' as const, text: 'Not run: the request was stopped.' }],
            isError: true,
          })),
        ...blocks,
      ],
    });
    return out;
  }
  if (last?.role === 'user') {
    out[out.length - 1] = { role: 'user', content: [...last.content, ...blocks] };
    return out;
  }
  out.push({ role: 'user', content: [...blocks] });
  return out;
}

/** Untrusted content between markers (FR-AI-12): markers inside it are neutralized, so it can not end the block. */
function repositoryContent(source: string, body: string): string {
  return `<repository-content source="${source.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">\n${neutralizeMarkers(body)}\n</repository-content>`;
}

/** What a running tool call shows until it is done ("Reading guides/deploy.md…"). */
export function progressLabel(name: string, input: Readonly<Record<string, unknown>>): string {
  const path = typeof input['path'] === 'string' ? (input['path'] as string) : typeof input['page'] === 'string' ? (input['page'] as string) : null;
  const query = typeof input['query'] === 'string' ? `“${input['query'] as string}”` : '';
  switch (name) {
    case 'read_page':
    case 'read_file':
    case 'read_asset':
      return `Reading ${path ?? 'a file'}…`;
    case 'search':
      return `Searching pages for ${query}…`;
    case 'search_files':
      return `Searching files for ${query}…`;
    case 'search_shapes':
      return `Searching shapes for ${query}…`;
    case 'list_pages':
      return 'Listing pages…';
    case 'validate_page':
      return `Checking ${path ?? 'the page'}…`;
    case 'edit_page':
    case 'set_front_matter':
    case 'edit_diagram':
      return `Changing ${path ?? 'a file'}…`;
    case 'create_page':
    case 'create_diagram':
      return `Creating ${path ?? 'a file'}…`;
    case 'get_open_diagram':
      return 'Reading the open diagram…';
    case 'get_app_state':
      return 'Looking at the screen…';
    default:
      return `${name.replace(/_/g, ' ')}…`;
  }
}

function notReady(a: AiAvailability, providers: readonly AiProviderView[]): AiNoticeView {
  switch (a.chat) {
    case 'disabled':
      return { kind: 'error', title: 'AI features are off', message: 'Turn on “Use AI features” in Settings > AI.' };
    case 'off':
      return { kind: 'error', title: 'The chat is off for this repository', message: 'Choose what the chat may do in Settings > AI.' };
    case 'no-key':
      return { kind: 'auth', title: 'No API key yet', message: 'Add your API key in Settings > AI.' };
    case 'no-model':
      return { kind: 'error', title: 'No model to answer yet', message: `${noModelsSentence(providers)} Settings > AI shows your providers and their models.` };
    default:
      return { kind: 'error', title: 'No repository is open', message: 'Open a repository first.' };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The text that replaces a selection (FR-AI-32): what the answer has between `<replacement>` and `</replacement>`, so
 * what the model says around it never goes into the page (all after `<replacement>` when the model left out the closing
 * tag; the whole answer when it used no tags); without fences or quotes the model may add, ending like the selection did.
 */
export function cleanRewrite(answer: string, selected: string): string {
  const open = answer.indexOf(REPLACEMENT_OPEN);
  const close = answer.lastIndexOf(REPLACEMENT_CLOSE);
  const inside = open < 0 ? answer : answer.slice(open + REPLACEMENT_OPEN.length, close > open ? close : answer.length);
  let t = inside.replace(/^\s*```[a-z]*\n([\s\S]*?)\n```\s*$/i, '$1');
  t = t.replace(/^\s+|\s+$/g, '');
  if (/^["“].*["”]$/s.test(t) && !/^["“]/.test(selected.trim())) t = t.slice(1, -1);
  const lead = /^\s*/.exec(selected)![0];
  const trail = /\s*$/.exec(selected)![0];
  return `${lead}${t}${trail}`;
}

/** A commit message without fences or quotes, trimmed. */
export function cleanMessage(text: string): string {
  return text
    .replace(/^\s*```[a-z]*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .replace(/^\s+|\s+$/g, '');
}

function normalizeRepoSettings(v: Partial<AiRepoSettings> | undefined): AiRepoSettings {
  const access = (x: unknown) => (x === 'read' || x === 'edit' ? x : 'off');
  return {
    chat: access(v?.chat),
    mcp: access(v?.mcp),
    chatWholeRepository: v?.chatWholeRepository === true,
    mcpWholeRepository: v?.mcpWholeRepository === true,
    neverRead: Array.isArray(v?.neverRead) ? v.neverRead.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : [],
    approvals: Array.isArray(v?.approvals)
      ? v.approvals.filter((x): x is { name: string; allowedAt: string } => !!x && typeof x.name === 'string' && typeof x.allowedAt === 'string')
      : [],
  };
}

function pruneActivity(list: readonly AiActivityEntry[], now: Date): AiActivityEntry[] {
  const cutoff = now.getTime() - ACTIVITY_DAYS * 24 * 3600 * 1000;
  return list.filter((e) => Date.parse(e.at) >= cutoff).slice(0, MAX_ACTIVITY);
}

/** Model capabilities: from the provider's list, else what the model id tells (Anthropic's Claude models), else unknown. */
export function modelInfoOf(models: readonly ModelInfo[] | null, id: string, kind: ProviderKind): ModelInfo {
  const listed = models?.find((m) => m.id === id);
  if (listed) return listed;
  if (kind === 'anthropic' || ((kind === 'openai' || kind === 'claude') && id.startsWith('claude-'))) {
    const old = /^claude-(3|haiku-4-5|sonnet-4-5|opus-4-1|opus-4-0)/.test(id);
    return {
      id,
      name: modelDisplayName(id),
      efforts: old ? [] : ['low', 'medium', 'high'],
      images: true,
      contextWindow: old || /haiku-4/.test(id) ? 200_000 : 1_000_000,
      maxOutput: old ? 64_000 : 128_000,
    };
  }
  // Copilot, Codex and Claude plan models come from their runtime's list; until it arrives, a context their models all have.
  if (kind === 'copilot' || kind === 'codex' || kind === 'claude') return { id, name: id, efforts: [], images: null, contextWindow: 128_000, maxOutput: null };
  return { id, name: id, efforts: [], images: null, contextWindow: 32_000, maxOutput: null };
}

const SIGNED_OUT: AiAccountView = Object.freeze({ status: 'signed-out', name: null, plan: null, verification: null, message: null });

/** A provider before anything is known about it. */
function idleProvider(kind: ProviderKind): AiProviderView {
  return {
    kind,
    name: providerLabel(kind),
    enabled: false,
    ready: false,
    key: isKeyProvider(kind) ? { status: 'none', hint: null } : null,
    account: isKeyProvider(kind) ? null : SIGNED_OUT,
    token: kind === 'copilot' ? { status: 'none', hint: null } : null,
    models: null,
    modelsError: null,
    test: null,
    testing: false,
    checking: false,
    updating: false,
  };
}

/**
 * The models the pickers offer (D-42): the models that are on (`choices`, else not outdated) of every provider that is
 * on and ready, in provider order, each with its provider; `shared` when another of them offers the same model
 * ({@link sameModelKey}), so the picker shows whose it is.
 */
export function modelOptions(list: readonly AiProviderView[], choices: Readonly<Record<string, boolean>>): AiModelOption[] {
  const out: AiModelOption[] = [];
  for (const p of list) {
    if (!p.enabled || !p.ready) continue;
    for (const m of p.models ?? []) {
      const ref = { provider: p.kind, id: m.id };
      if (modelOn(choices, ref, m.outdated === true)) out.push({ ref, name: m.name || m.id, providerName: p.name, shared: false });
    }
  }
  const providersOf = new Map<string, Set<ProviderKind>>();
  for (const o of out) {
    const k = sameModelKey(o.ref.id);
    providersOf.set(k, (providersOf.get(k) ?? new Set()).add(o.ref.provider));
  }
  return out.map((o) => ((providersOf.get(sameModelKey(o.ref.id))?.size ?? 0) > 1 ? { ...o, shared: true } : o));
}

function sameOptions(a: readonly AiModelOption[], b: readonly AiModelOption[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i]!;
      return x.ref.provider === y.ref.provider && x.ref.id === y.ref.id && x.name === y.name && x.providerName === y.providerName && x.shared === y.shared;
    })
  );
}

export type { RelPath };
export type { Observable };
