import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import {
  BUILT_IN_NEVER_READ_LABELS,
  CLAUDE_CODE_SETUP_PAGE,
  endpointProblem,
  GITHUB_TOKEN_PAGE,
  githubTokenProblem,
  isKeyProvider,
  modelOn,
  modelRefKey,
  providerLabel,
  type AccountProviderKind,
  type KeyProviderKind,
  type ModelInfo,
  type ProviderKind,
} from '@gitedit/ai';
import {
  Button,
  Checkbox,
  Chip,
  ConfirmDialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Icon,
  IconButton,
  InfoNote,
  Modal,
  SearchField,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  TextField,
} from '@gitedit/ui';
import { navigate, type SettingsAiTab } from '../../router';
import { AI_TOKEN_BUDGETS } from '../../services/aiDefaults';
import { noModelsText } from '../../services/ai/setup';
import { useObservable, useServices } from '../../services/context';
import { shortDate, sizeLabel } from '../../services/format';
import type { AiAccess, AiActivityEntry, AiMcpView, AiProviderView, AiRepoSettings } from '../../services/types';
import { modelKey, modelRefOfKey, modelSelectOptions, PROVIDER_MARKS } from '../../ai/providers';
import { Code, ScopeTag, SettingRow, SettingsSectionFrame, SwitchRow, useSettingsAction, useUserSettings } from './rows';

/**
 * Settings > AI (SettingsAI, SettingsAIModels, SettingsAIMcp, SettingsAIOff and SettingsAIActivity boards; FR-AI-09,
 * FR-AI-11, FR-AI-14, FR-AI-29, FR-AI-33, FR-AI-36; D-42). "Use AI features" turns every AI feature of this computer on
 * or off; the providers (several at once: Anthropic and OpenAI-compatible with an API key, GitHub Copilot and Codex with
 * the user's account), the models each one offers the chat, the default model and the token budget are this computer's;
 * what the chat and the user's AI tools may do, "Read the whole repository", the never-read patterns and the allowed
 * tools are this computer's settings for the open repository (a repository can never turn AI on). Two tabs: Chat in
 * GitEdit and Your AI tools (MCP), in the URL. The effort is chosen next to the message box, per model (FR-AI-30).
 */
export function AiSection({ tab = 'chat' }: { readonly tab?: SettingsAiTab }) {
  const services = useServices();
  const { settings, update } = useUserSettings();
  const repo = useObservable(services.repositories.current);
  const repoSettings = useObservable(services.ai.settings);
  const ai = settings.ai;
  const showTab = (t: SettingsAiTab) => navigate({ screen: 'settings', section: 'ai', tab: t }, { replace: true });

  return (
    <SettingsSectionFrame
      id="ai"
      title="AI"
      lead="AI is off until you turn it on for a repository. It never commits: its changes show up in Changes like yours, and you review them before you commit."
    >
      <SwitchRow
        title="Use AI features"
        tag={<ScopeTag scope="computer" />}
        description="Turns the agent, commit message suggestions and the connection for your AI tools on or off, for every repository. When it is off, GitEdit sends nothing to an AI provider, AI tools get no access, and no AI buttons show. Your settings below are kept."
        isSelected={ai.enabled}
        onChange={(enabled) => update({ ai: { ...ai, enabled } })}
      />
      {!ai.enabled ? (
        <div className="ge-settings-note ge-settings-ai__off" role="note">
          <Icon name="info" size={15} strokeWidth={1.9} />
          AI features are off. Turn them on to choose a provider and what the agent and your AI tools may do in each repository.
        </div>
      ) : (
        <>
          <div className="ge-settings-ai__tabs">
            <SegmentedControl<SettingsAiTab>
              label="AI settings for"
              value={tab}
              onChange={showTab}
              options={[
                { value: 'chat', label: 'Chat in GitEdit' },
                { value: 'mcp', label: 'Your AI tools (MCP)' },
              ]}
            />
          </div>
          {tab === 'chat' ? <ChatTab repoName={repo?.displayName ?? null} repoSettings={repoSettings} /> : null}
          {tab === 'mcp' ? <McpTab repoName={repo?.displayName ?? null} repoSettings={repoSettings} /> : null}
          {repo && repoSettings ? <RepositoryRows repoName={repo.displayName} repoSettings={repoSettings} tab={tab} /> : null}
          <SwitchRow
            title="Note AI help in commits"
            tag={<ScopeTag scope="computer" />}
            description="When a commit holds changes the agent or your AI tools made, its message gets a line such as “Assisted-by: GitEdit.md” naming them, so the history shows where AI helped. You can leave it out for one commit next to Commit."
            isSelected={ai.assistedBy}
            onChange={(assistedBy) => update({ ai: { ...ai, assistedBy } })}
          />
          <ReportAnswerRow />
        </>
      )}
    </SettingsSectionFrame>
  );
}

/** Where to report an inappropriate AI answer (`mailto:` the project's address; Microsoft Store policy 11.16, D-53). */
const AI_REPORT_MAILTO = 'mailto:contact@gitedit.md?subject=Report%20an%20AI%20answer';

/**
 * "Report an AI answer": opens an email to GitEdit.md's contact address. The answers come from the provider the user
 * chose, so the email reaches the people who can pass it on or change GitEdit's instructions to the model; it carries
 * nothing by itself (the user adds what they want to show).
 */
function ReportAnswerRow() {
  const services = useServices();
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <SettingRow
      title="Report an AI answer"
      description="If the agent wrote something harmful or inappropriate, tell us by email. Answers come from the AI provider you chose; add what you want us to see."
      control={
        <Button
          size={32}
          hint="Press to write an email to the GitEdit.md team"
          onPress={() => {
            setFailure(null);
            services.system.openExternal(AI_REPORT_MAILTO).catch(() => setFailure('Your email app could not be opened. Write to contact@gitedit.md.'));
          }}
        >
          Write an email
        </Button>
      }
    >
      {failure ? (
        <p className="ge-settings-row__description" role="alert">
          {failure}
        </p>
      ) : null}
    </SettingRow>
  );
}

// --------------------------------------------------------------------------------------------------- chat in GitEdit

function ChatTab({ repoName, repoSettings }: { readonly repoName: string | null; readonly repoSettings: AiRepoSettings | null }) {
  const services = useServices();
  const { settings, update } = useUserSettings();
  const providers = useObservable(services.ai.providers);
  const options = useObservable(services.ai.models);
  const ai = settings.ai;
  const [keyDialog, setKeyDialog] = useState<KeyProviderKind | null>(null);
  const [tokenDialog, setTokenDialog] = useState(false);
  const current = options.find((o) => o.ref.provider === ai.model.provider && o.ref.id === ai.model.id);

  return (
    <>
      <div className="ge-settings-ai__group" role="group" aria-labelledby="ai-providers-title">
        <div className="ge-settings-ai__group-head">
          <h3 id="ai-providers-title" className="ge-settings-ai__group-title">
            Providers
          </h3>
          <ScopeTag scope="computer" />
        </div>
        <p className="ge-settings-ai__group-lead">
          Turn on one or more. The chat offers the models of every provider that is on; when two offer the same model, its provider’s mark tells them apart. The
          provider’s data policy applies to what is sent.
        </p>
        {providers.map((p) => (
          <ProviderRow
            key={p.kind}
            provider={p}
            onKey={() => (isKeyProvider(p.kind) ? setKeyDialog(p.kind) : undefined)}
            onToken={() => setTokenDialog(true)}
          />
        ))}
      </div>
      <SettingRow
        title="Default model"
        description="New conversations, commit messages and Agent on a selection use it; you can change it for a conversation next to the message box."
        control={
          options.length === 0 ? (
            <span className="ge-settings-ai__model-none" role="status" data-testid="ai-default-model-none">
              {noModelsText(providers)}
            </span>
          ) : (
            <Select
              aria-label={current?.shared ? `Default model, ${current.providerName}` : 'Default model'}
              variant="field"
              className="ge-settings-select ge-settings-ai__model"
              placement="bottom end"
              options={modelSelectOptions(options, ai.model, current?.name)}
              selectedKey={modelKey(ai.model)}
              onSelectionChange={(k) => {
                const ref = k === null ? null : modelRefOfKey(String(k));
                if (ref) update({ ai: { ...ai, model: ref } });
              }}
              data-testid="ai-default-model"
            />
          )
        }
      />
      <SettingRow
        title="Most tokens per request"
        description="You pay for what your key uses, and GitHub Copilot’s AI Credits go by tokens too; Codex counts requests against your plan. A request also stops after 25 tool calls, and you can continue it."
        control={
          <Select
            aria-label="Most tokens per request"
            variant="field"
            className="ge-settings-select"
            placement="bottom end"
            options={AI_TOKEN_BUDGETS.map((n) => ({ id: String(n), label: n === 0 ? 'No limit' : n.toLocaleString('en-US') }))}
            selectedKey={String(ai.tokenBudget)}
            onSelectionChange={(k) => update({ ai: { ...ai, tokenBudget: Number(k) } })}
          />
        }
      />
      {repoName && repoSettings ? (
        <>
          <ForRepository repoName={repoName} />
          <AccessRows front="chat" repoSettings={repoSettings} />
        </>
      ) : (
        <NoRepository />
      )}
      {keyDialog ? (
        <ApiKeyDialog
          provider={keyDialog}
          replacing={(providers.find((p) => p.kind === keyDialog)?.key?.status ?? 'none') !== 'none'}
          onClose={() => setKeyDialog(null)}
        />
      ) : null}
      {tokenDialog ? (
        <GitHubTokenDialog
          replacing={(providers.find((p) => p.kind === 'copilot')?.token?.status ?? 'none') !== 'none'}
          onClose={() => setTokenDialog(false)}
        />
      ) : null}
    </>
  );
}

/** `1 model`, `4 models`, `No models`. */
function modelCount(n: number): string {
  return n === 0 ? 'No models' : n === 1 ? '1 model' : `${n} models`;
}

/**
 * Keeps keyboard focus in a provider row whose content changes under it: when the control that had focus goes (an
 * account step: Sign in, Cancel, Sign out; the models line once listed), focus moves to the new account step's first
 * control (the line itself when it has none), or to Test connection, or to the row's switch, instead of the page.
 */
function useFocusStaysInRow(row: RefObject<HTMLElement | null>): void {
  const last = useRef<{ readonly el: HTMLElement; readonly account: boolean } | null>(null);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const el = row.current;
      const t = e.target;
      last.current = el && t instanceof HTMLElement && el.contains(t) ? { el: t, account: t.closest('[data-account-line]') !== null } : null;
    };
    const onFocusOut = (e: FocusEvent) => {
      const t = e.target;
      // Focus that left for nothing (a click on the page) is forgotten; a control that was removed keeps its place.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (last.current?.el === t && t instanceof HTMLElement && t.isConnected && (active === null || active === document.body)) last.current = null;
      });
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [row]);
  useEffect(() => {
    const was = last.current;
    const el = row.current;
    if (!was || !el || was.el.isConnected) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const line = was.account ? el.querySelector<HTMLElement>('[data-account-line]') : null;
    const next = line
      ? (line.querySelector<HTMLElement>('button:not([disabled])') ?? line)
      : (el.querySelector<HTMLElement>('.ge-settings-ai__test button:not([disabled])') ?? el.querySelector<HTMLElement>('input[role="switch"]'));
    next?.focus();
  });
}

const PROVIDER_TEXT: Readonly<Record<ProviderKind, string>> = {
  anthropic: 'Claude models with your Anthropic API key. You pay Anthropic for what the key uses.',
  claude: 'Claude models with your Claude plan (Pro, Max), through Claude Code on this computer. Messages count toward your plan’s usage limits.',
  copilot: 'The models of your GitHub Copilot plan: Claude, GPT and more. Messages use your plan’s AI Credits, by the tokens they send and receive.',
  codex: 'OpenAI’s models with your ChatGPT plan (Plus, Pro, Business and others). Messages count toward your plan’s Codex usage.',
  openai: 'OpenAI’s API (https://api.openai.com/v1), Ollama, LM Studio and other servers that speak the OpenAI API.',
};

/** One provider (FR-AI-29, D-42): "Use" on the right; once on, its key or account, its endpoint and a connection test. */
function ProviderRow({ provider: p, onKey, onToken }: { readonly provider: AiProviderView; readonly onKey: () => void; readonly onToken: () => void }) {
  const services = useServices();
  const { settings, update } = useUserSettings();
  const ai = settings.ai;
  const label = providerLabel(p.kind);
  const descriptionId = `${useId()}-description`;
  const row = useRef<HTMLDivElement>(null);
  useFocusStaysInRow(row);
  // "List models again" (FR-AI-29, D-42): the line stays while it lists, so the button keeps focus.
  const [relisting, setRelisting] = useState(false);
  const listAgain = () => {
    if (relisting) return;
    setRelisting(true);
    // A failure shows as the provider's models error again.
    void services.ai
      .refreshModels(p.kind)
      .catch(() => {})
      .finally(() => setRelisting(false));
  };
  return (
    <div ref={row} className="ge-settings-ai__provider" data-testid={`ai-provider-${p.kind}`}>
      <div className="ge-settings-row__main">
        <div className="ge-settings-row__text">
          <div className="ge-settings-row__heading">
            <Icon name={PROVIDER_MARKS[p.kind]} size={14} />
            <span className="ge-settings-row__title">{label}</span>
            {/* A provider whose models could not be listed is not shown as ready: the error below says why. */}
            {p.enabled && p.ready && p.modelsError === null ? (
              <span className="ge-settings-ai__ready">{p.models ? modelCount(p.models.length) : 'Ready'}</span>
            ) : null}
          </div>
          <div id={descriptionId} className="ge-settings-row__description">
            {PROVIDER_TEXT[p.kind]}
          </div>
        </div>
        <Switch
          aria-label={`Use ${label}`}
          aria-describedby={descriptionId}
          isSelected={ai.providers[p.kind]}
          onChange={(on) => update({ ai: { ...ai, providers: { ...ai.providers, [p.kind]: on } } })}
        />
      </div>
      {ai.providers[p.kind] ? (
        <div className="ge-settings-ai__provider-body">
          {p.kind === 'openai' ? <EndpointField /> : null}
          {p.key ? <KeyLine provider={p} onKey={onKey} /> : null}
          {p.token && p.token.status !== 'none' ? <TokenLine provider={p} onToken={onToken} /> : null}
          {p.account ? p.kind === 'claude' ? <ClaudeAccountLine provider={p} /> : <AccountLine provider={p} onToken={onToken} /> : null}
          {p.ready ? (
            <div className="ge-settings-ai__test">
              <Button
                size={30}
                hint={`Press to send a short test request to ${p.name}`}
                isDisabled={p.testing}
                onPress={() => void services.ai.testConnection(p.kind)}
                data-testid={`ai-test-${p.kind}`}
              >
                Test connection
              </Button>
              <ConnectionStatus provider={p} />
            </div>
          ) : null}
          {p.ready && p.models && p.models.length > 0 ? <ModelsLine provider={p} models={p.models} /> : null}
          {p.ready && (p.modelsError !== null || relisting) ? (
            <div className="ge-settings-ai__line ge-settings-ai__models" data-testid={`ai-models-${p.kind}`}>
              {p.modelsError !== null ? (
                <span role="status" className="ge-settings-git__status ge-settings-git__status--warning">
                  <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
                  <span>Couldn’t list the models: {p.modelsError}</span>
                </span>
              ) : (
                <span role="status" className="ge-settings-git__status">
                  <Spinner size={13} label="Listing the models" />
                  <span>Listing the models…</span>
                </span>
              )}
              <Button
                size={28}
                hint={`Press to ask ${p.name} for its models again`}
                isPending={relisting}
                onPress={listAgain}
                data-testid={`ai-list-models-${p.kind}`}
              >
                List models again
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** How many of a provider's models the chat offers, and "Choose models…" (D-42). */
function ModelsLine({ provider: p, models }: { readonly provider: AiProviderView; readonly models: readonly ModelInfo[] }) {
  const { settings } = useUserSettings();
  const [open, setOpen] = useState(false);
  const on = models.filter((m) => modelOn(settings.ai.models, { provider: p.kind, id: m.id }, m.outdated === true)).length;
  return (
    <div className="ge-settings-ai__line" data-testid={`ai-chat-models-${p.kind}`}>
      <span className="ge-settings-ai__line-label">Models</span>
      <span className="ge-settings-ai__models-count">
        {on} of {models.length} in the chat
      </span>
      <Button
        size={30}
        hint={`Press to choose which models of ${p.name} the chat offers`}
        aria-haspopup="dialog"
        onPress={() => setOpen(true)}
        data-testid={`ai-choose-models-${p.kind}`}
      >
        Choose models…
      </Button>
      <span className="ge-settings-ai__line-note">Models with a newer version here are off until you turn them on.</span>
      {open ? <ModelsDialog provider={p} models={models} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/**
 * The models of one provider the chat offers (SettingsAIModels board, D-42): each can be turned on or off; outdated
 * models start off. "Use the defaults" forgets the choices made for the provider.
 */
function ModelsDialog({
  provider: p,
  models,
  onClose,
}: {
  readonly provider: AiProviderView;
  readonly models: readonly ModelInfo[];
  readonly onClose: () => void;
}) {
  const { settings, update } = useUserSettings();
  const ai = settings.ai;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = q ? models.filter((m) => `${m.name} ${m.id}`.toLowerCase().includes(q)) : models;
  const prefix = `${p.kind}:`;
  const isOn = (m: ModelInfo) => modelOn(ai.models, { provider: p.kind, id: m.id }, m.outdated === true);
  const on = models.filter(isOn).length;
  const choose = (m: ModelInfo, value: boolean) => update({ ai: { ...ai, models: { ...ai.models, [modelRefKey({ provider: p.kind, id: m.id })]: value } } });
  const useDefaults = () => update({ ai: { ...ai, models: Object.fromEntries(Object.entries(ai.models).filter(([k]) => !k.startsWith(prefix))) } });
  const chosen = Object.keys(ai.models).some((k) => k.startsWith(prefix));
  return (
    <Modal isOpen onOpenChange={(open) => (open ? null : onClose())} width={520} top={110} aria-label={`Models of ${p.name}`}>
      <DialogHeader title={`Models of ${p.name}`} onClose={onClose} />
      <DialogBody>
        <p className="ge-settings-ai__dialog-lead">
          The chat offers the models that are on. A model with a newer version from {p.name} is off until you turn it on.
        </p>
        {models.length > 12 ? <SearchField label="Search models" placeholder="Search models" variant="compact" value={query} onChange={setQuery} /> : null}
        <ul className="ge-settings-ai__model-list" aria-label={`Models of ${p.name}`} data-testid={`ai-models-list-${p.kind}`}>
          {shown.map((m) => (
            <li key={m.id} className="ge-settings-ai__model-item">
              <Checkbox isSelected={isOn(m)} onChange={(v) => choose(m, v)} aria-label={m.outdated ? `${m.name || m.id}, outdated` : m.name || m.id}>
                <span className="ge-settings-ai__model-name">{m.name || m.id}</span>
                {m.outdated ? <Chip variant="label">Outdated</Chip> : null}
              </Checkbox>
              {m.name && m.name !== m.id ? <span className="ge-settings-ai__model-id">{m.id}</span> : null}
            </li>
          ))}
          {shown.length === 0 ? <li className="ge-settings-ai__model-none">No model matches.</li> : null}
        </ul>
      </DialogBody>
      <DialogFooter start={<span className="ge-settings-ai__models-count">{on === 1 ? '1 model' : `${on} models`} on</span>}>
        <Button size={36} hint="Press to turn the newest models on and the outdated ones off" isDisabled={!chosen} onPress={useDefaults}>
          Use the defaults
        </Button>
        <Button size={36} variant="primary" onPress={onClose} data-testid="ai-models-done">
          Done
        </Button>
      </DialogFooter>
    </Modal>
  );
}

function EndpointField() {
  const { settings, update } = useUserSettings();
  const ai = settings.ai;
  const [endpoint, setEndpoint] = useState(ai.endpoint);
  // Saved elsewhere too (the API key dialog asks for the endpoint the key is for).
  const [saved, setSaved] = useState(ai.endpoint);
  if (saved !== ai.endpoint) {
    setSaved(ai.endpoint);
    setEndpoint(ai.endpoint);
  }
  const problem = endpointProblem(endpoint);
  const commit = () => {
    const value = endpoint.trim();
    if (value === ai.endpoint || endpointProblem(value) !== null) return;
    update({ ai: { ...ai, endpoint: value } });
  };
  return (
    <div className="ge-settings-ai__endpoint">
      <TextField
        label="Endpoint"
        size={32}
        mono
        value={endpoint}
        onChange={setEndpoint}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        {...(problem !== null ? { isInvalid: true, errorMessage: problem } : {})}
      />
    </div>
  );
}

function KeyLine({ provider: p, onKey }: { readonly provider: AiProviderView; readonly onKey: () => void }) {
  const services = useServices();
  const run = useSettingsAction();
  const key = p.key!;
  const kind = p.kind as KeyProviderKind;
  return (
    <div className="ge-settings-ai__line">
      <span className="ge-settings-ai__line-label">API key</span>
      {key.status !== 'none' ? (
        <>
          <span className="ge-settings-ai__key" data-testid={`ai-key-hint-${kind}`}>
            {key.hint ?? 'Key saved'}
          </span>
          <Button size={30} hint="Press to enter a new API key" aria-haspopup="dialog" onPress={onKey}>
            Replace…
          </Button>
          <Button variant="link" hint="Press to remove the API key from this computer" onPress={() => run(services.ai.removeApiKey(kind))}>
            Remove
          </Button>
        </>
      ) : (
        <Button size={30} hint="Press to enter your API key" aria-haspopup="dialog" onPress={onKey} data-testid={`ai-add-key-${kind}`}>
          Add key…
        </Button>
      )}
      <span className="ge-settings-ai__line-note">
        {key.status === 'session'
          ? 'This computer has no keychain GitEdit can use, so the key is kept only until GitEdit closes.'
          : kind === 'openai'
            ? 'Only if your endpoint needs one; local models usually don’t. Kept in the system keychain.'
            : 'Kept in the system keychain. Only GitEdit’s background process uses it; pages never see it.'}
      </span>
    </div>
  );
}

/**
 * GitHub Copilot with the fine-grained GitHub token the user entered instead of its sign-in (D-42): its hint, Replace,
 * and Remove, which signs out.
 */
function TokenLine({ provider: p, onToken }: { readonly provider: AiProviderView; readonly onToken: () => void }) {
  const services = useServices();
  const run = useSettingsAction();
  const token = p.token!;
  return (
    <div className="ge-settings-ai__line">
      <span className="ge-settings-ai__line-label">GitHub token</span>
      <span className="ge-settings-ai__key" data-testid="ai-token-hint-copilot">
        {token.hint ?? 'Token saved'}
      </span>
      <Button size={30} hint="Press to enter a new GitHub token" aria-haspopup="dialog" onPress={onToken}>
        Replace…
      </Button>
      <Button
        variant="link"
        hint="Press to remove the GitHub token from this computer, which signs out of GitHub Copilot"
        onPress={() => run(services.ai.removeToken('copilot'))}
        data-testid="ai-remove-token-copilot"
      >
        Remove
      </Button>
      <span className="ge-settings-ai__line-note">
        {token.status === 'session'
          ? 'This computer has no keychain GitEdit can use, so the token is kept only until GitEdit closes.'
          : 'GitEdit signs in to GitHub Copilot with this token instead of a GitHub sign-in. Kept in the system keychain; only GitEdit’s background process uses it.'}
      </span>
    </div>
  );
}

/** GitHub Copilot and Codex: who is signed in, or "Sign in", and the browser step while it waits (D-42). */
function AccountLine({ provider: p, onToken }: { readonly provider: AiProviderView; readonly onToken: () => void }) {
  const services = useServices();
  const run = useSettingsAction();
  const [copied, setCopied] = useState(false);
  const account = p.account!;
  const kind = p.kind as AccountProviderKind;
  const site = kind === 'copilot' ? 'GitHub' : 'ChatGPT';
  // Signed in with a token (GitHub Copilot): Remove on the token's line signs out.
  const withToken = (p.token?.status ?? 'none') !== 'none';
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const signIn = () => {
    void services.ai.signIn(kind).catch(() => {});
  };
  // Turned on: the runtime is asked who is signed in (D-42); no sign-in is offered before it answers.
  if (p.checking && account.status !== 'signing-in')
    return (
      <div role="status" className="ge-settings-git__status" data-account-line tabIndex={-1} data-testid={`ai-checking-${kind}`}>
        <Spinner size={13} label={`Checking your ${providerLabel(kind)} sign-in`} />
        <span>Checking your {providerLabel(kind)} sign-in…</span>
      </div>
    );
  if (account.status === 'unavailable')
    return (
      <div role="status" className="ge-settings-git__status ge-settings-git__status--warning" data-account-line tabIndex={-1}>
        <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
        <span>{account.message ?? `${providerLabel(kind)} can’t run on this computer.`}</span>
      </div>
    );
  if (account.status === 'signing-in') {
    const v = account.verification;
    return (
      <div className="ge-settings-ai__signin" role="status" data-account-line tabIndex={-1} data-testid={`ai-signin-${kind}`}>
        <Spinner size={13} label={p.updating ? `Updating ${providerLabel(kind)}` : 'Waiting for the sign-in'} />
        <div className="ge-settings-ai__signin-body">
          {v?.code ? (
            <>
              <span>
                Enter this code on {site}: <span className="ge-settings-ai__code">{v.code}</span>
              </span>
              <div className="ge-settings-row__actions">
                <Button size={28} icon={copied ? 'check' : 'copy'} onPress={() => run(services.system.copyText(v.code!).then(() => setCopied(true)))}>
                  {copied ? 'Copied' : 'Copy code'}
                </Button>
                <Button size={28} hint={`Press to open ${v.url} in your browser`} onPress={() => run(services.system.openExternal(v.url))}>
                  Open {site}
                </Button>
                <Button variant="link" size={28} hint="Press to stop waiting for the sign-in" onPress={() => services.ai.cancelSignIn(kind)}>
                  Cancel
                </Button>
              </div>
            </>
          ) : v ? (
            <>
              <span>Finish signing in with {site} in your browser. GitEdit continues by itself.</span>
              <div className="ge-settings-row__actions">
                <Button size={28} hint="Press to open the sign-in page in your browser again" onPress={() => run(services.system.openExternal(v.url))}>
                  Open the page again
                </Button>
                <Button variant="link" size={28} hint="Press to stop waiting for the sign-in" onPress={() => services.ai.cancelSignIn(kind)}>
                  Cancel
                </Button>
              </div>
            </>
          ) : p.updating ? (
            // After a GitEdit.md update that moved the runtime's version: the account stays, only the runtime is new.
            <span>{account.message ?? `Updating ${providerLabel(kind)}…`} You stay signed in.</span>
          ) : (
            // Before the page: the one-time download of the provider's runtime, then its start.
            <>
              <span>{account.message ?? `Starting ${providerLabel(kind)}…`}</span>
              <div className="ge-settings-row__actions">
                <Button variant="link" size={28} hint="Press to stop the sign-in" onPress={() => services.ai.cancelSignIn(kind)}>
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
  if (account.status === 'signed-in')
    return (
      <>
        <div className="ge-settings-ai__line" data-account-line>
          <span className="ge-settings-ai__account" data-testid={`ai-account-${kind}`}>
            <Icon name="check" size={13} strokeWidth={2.2} />
            Signed in{account.name ? ` as ${account.name}` : ''}
            {account.plan ? <span className="ge-settings-ai__account-plan"> · {account.plan}</span> : null}
          </span>
          {/* A failed sign-out says why in this row (`account.message`), not in a notice of the whole screen. */}
          {withToken ? null : (
            <Button
              variant="link"
              hint={`Press to sign out of ${providerLabel(kind)} on this computer`}
              onPress={() => void services.ai.signOut(kind).catch(() => {})}
            >
              Sign out
            </Button>
          )}
        </div>
        {account.message ? (
          <span role="status" className="ge-settings-git__status ge-settings-git__status--warning" data-testid={`ai-account-message-${kind}`}>
            <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
            <span>{account.message}</span>
          </span>
        ) : null}
      </>
    );
  return (
    <div className="ge-settings-ai__line" data-account-line>
      {/* With a token (GitHub Copilot) there is no browser step: installing the runtime again, or trying the token again. */}
      <Button
        size={30}
        variant="primary"
        hint={withToken ? 'Press to sign in to GitHub Copilot with your GitHub token' : `Press to sign in with your ${site} account in the browser`}
        onPress={signIn}
        data-testid={`ai-signin-start-${kind}`}
      >
        {withToken ? 'Sign in with the token' : `Sign in with ${site}…`}
      </Button>
      {kind === 'copilot' && !withToken ? (
        // Its own key: in the place of Sign out, React would otherwise reuse that button, focus and all.
        <Button
          key="use-token"
          size={30}
          hint="Press to sign in with a fine-grained GitHub token that has only the Copilot Requests permission"
          aria-haspopup="dialog"
          onPress={onToken}
          data-testid="ai-use-token-copilot"
        >
          Use a token instead…
        </Button>
      ) : null}
      {account.message ? (
        <span role="status" className="ge-settings-git__status ge-settings-git__status--warning">
          <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
          <span>{account.message}</span>
        </span>
      ) : (
        <span className="ge-settings-ai__line-note">
          {kind === 'copilot'
            ? 'Signing in opens GitHub in your browser, which asks you to authorize the GitHub Copilot CLI with access to your repositories, gists, organizations and codespaces; GitEdit uses only the chat, and never sees the sign-in. A fine-grained token needs only the Copilot Requests permission. Copilot Business and Enterprise may need your admin to allow the Copilot CLI.'
            : 'Opens ChatGPT in your browser. Codex keeps the sign-in on this computer; GitEdit never sees it.'}
        </span>
      )}
    </div>
  );
}

/**
 * Claude with the user's Claude plan (F45, D-58): GitEdit.md uses the Claude Code the user installed and signed in to
 * themselves, and has no sign-in of its own (Anthropic allows no other app to offer one). The line says what Claude Code
 * is missing (installing it, signing in there) and offers "Check again"; signed in, it says how to sign out there.
 */
function ClaudeAccountLine({ provider: p }: { readonly provider: AiProviderView }) {
  const services = useServices();
  const run = useSettingsAction();
  const account = p.account!;
  const [looking, setLooking] = useState(false);
  const checkAgain = () => {
    if (looking) return;
    setLooking(true);
    // A failure shows as the account's message again.
    void services.ai
      .signIn('claude')
      .catch(() => {})
      .finally(() => setLooking(false));
  };
  if (p.checking && !looking)
    return (
      <div role="status" className="ge-settings-git__status" data-account-line tabIndex={-1} data-testid="ai-checking-claude">
        <Spinner size={13} label="Looking for Claude Code" />
        <span>Looking for Claude Code on this computer…</span>
      </div>
    );
  if (account.status === 'signed-in')
    return (
      <>
        <div className="ge-settings-ai__line" data-account-line>
          <span className="ge-settings-ai__account" data-testid="ai-account-claude">
            <Icon name="check" size={13} strokeWidth={2.2} />
            Signed in{account.name ? ` as ${account.name}` : ''}
            {account.plan ? <span className="ge-settings-ai__account-plan"> · {account.plan}</span> : null}
          </span>
          <Button variant="link" hint="Press to look at Claude Code’s sign-in again" isPending={looking} onPress={checkAgain} data-testid="ai-check-claude">
            Check again
          </Button>
          <span className="ge-settings-ai__line-note">
            Through Claude Code on this computer, with the account you signed in with there. To sign out, run claude auth logout in a terminal.
          </span>
        </div>
        {account.message ? (
          <span role="status" className="ge-settings-git__status ge-settings-git__status--warning" data-testid="ai-account-message-claude">
            <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
            <span>{account.message}</span>
          </span>
        ) : null}
      </>
    );
  const missing = account.status === 'unavailable';
  return (
    <div className="ge-settings-ai__line" data-account-line data-testid={missing ? 'ai-claude-missing' : 'ai-claude-signed-out'}>
      <Button
        size={30}
        variant="primary"
        hint="Press to look for Claude Code and its sign-in again"
        isPending={looking}
        onPress={checkAgain}
        data-testid="ai-check-claude"
      >
        Check again
      </Button>
      {missing ? (
        <Button
          size={30}
          hint={`Press to open ${CLAUDE_CODE_SETUP_PAGE} in your browser`}
          onPress={() => run(services.system.openExternal(CLAUDE_CODE_SETUP_PAGE))}
        >
          How to install Claude Code
        </Button>
      ) : null}
      <span role="status" className="ge-settings-git__status ge-settings-git__status--warning">
        <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
        <span>{account.message ?? (missing ? 'Claude Code isn’t installed on this computer.' : 'Claude Code isn’t signed in.')}</span>
      </span>
      <span className="ge-settings-ai__line-note">
        GitEdit.md uses Claude Code on this computer with the Claude account you signed in with there, and never sees your sign-in.
      </span>
    </div>
  );
}

function ConnectionStatus({ provider }: { readonly provider: AiProviderView }) {
  if (provider.testing) {
    return (
      <div role="status" className="ge-settings-git__status">
        <Spinner size={13} label="Testing the connection" />
        <span>Testing…</span>
      </div>
    );
  }
  const test = provider.test;
  // A models error shows on its own line, with List models again (ProviderRow).
  if (test === null) return null;
  if (!test.ok || test.tools === false) {
    return (
      <div role="status" className="ge-settings-git__status ge-settings-git__status--warning" data-testid={`ai-test-status-${provider.kind}`}>
        <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
        <span>{test.ok ? 'Connected, but this model can’t use tools. Choose another model.' : test.message}</span>
      </div>
    );
  }
  const parts = ['Connected', 'uses tools'];
  if (test.images === true) parts.push('reads images');
  if (test.images === false) parts.push('reads no images');
  return (
    <div role="status" className="ge-settings-git__status" data-testid={`ai-test-status-${provider.kind}`}>
      <Icon name="check" size={13} strokeWidth={2.2} />
      <span>{parts.join(' · ')}</span>
    </div>
  );
}

/**
 * Add or replace a key provider's API key. The OpenAI-compatible key is saved together with the endpoint it is for: the
 * desktop app sends it to that server only, so the dialog asks for the endpoint first (prefilled with the saved one).
 */
function ApiKeyDialog({ provider, replacing, onClose }: { readonly provider: KeyProviderKind; readonly replacing: boolean; readonly onClose: () => void }) {
  const services = useServices();
  const { settings, update } = useUserSettings();
  const [key, setKey] = useState('');
  const [endpoint, setEndpoint] = useState(settings.ai.endpoint);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const forEndpoint = provider === 'openai';
  const endpointError = forEndpoint ? endpointProblem(endpoint.trim()) : null;
  const save = (e?: FormEvent) => {
    e?.preventDefault();
    if (!key.trim() || busy || endpointError !== null) return;
    setBusy(true);
    setError(null);
    const url = endpoint.trim();
    if (forEndpoint && url !== settings.ai.endpoint) update({ ai: { ...settings.ai, endpoint: url } });
    services.ai
      .setApiKey(provider, key, forEndpoint ? { endpoint: url } : undefined)
      .then(() => onClose())
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Modal isOpen onOpenChange={(open) => (open ? null : onClose())} width={460} top={160} aria-label="API key">
      <DialogHeader title={replacing ? 'Replace the API key' : 'Add an API key'} onClose={onClose} />
      <form onSubmit={save}>
        <DialogBody>
          {forEndpoint ? (
            <TextField
              label="Endpoint"
              mono
              spellCheck="false"
              value={endpoint}
              onChange={setEndpoint}
              description="The key is sent only to this server. To use another server later, enter its key again."
              {...(endpointError !== null ? { isInvalid: true, errorMessage: endpointError } : {})}
            />
          ) : null}
          <TextField
            label={provider === 'anthropic' ? 'Anthropic API key' : 'API key for the OpenAI-compatible endpoint'}
            type="password"
            mono
            autoFocus
            autoComplete="off"
            spellCheck="false"
            value={key}
            onChange={setKey}
            {...(error !== null ? { isInvalid: true, errorMessage: error } : {})}
            description="Kept in the system keychain on this computer. GitEdit shows only its last characters afterwards."
          />
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={!key.trim() || busy || endpointError !== null}>
            Save key
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

/**
 * "Use a GitHub token" (D-42): GitHub Copilot with a fine-grained token that has only the Copilot Requests permission,
 * instead of the sign-in, which authorizes the Copilot CLI with access to the user's repositories. The dialog checks
 * the token's form and closes; the row then shows the sign-in's steps (installing GitHub Copilot, checking the token)
 * and why GitHub did not accept it. The token stays only in this dialog's state until then.
 */
function GitHubTokenDialog({ replacing, onClose }: { readonly replacing: boolean; readonly onClose: () => void }) {
  const services = useServices();
  const run = useSettingsAction();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = (e?: FormEvent) => {
    e?.preventDefault();
    const problem = githubTokenProblem(token);
    if (problem !== null) {
      setError(problem);
      return;
    }
    onClose();
    void services.ai.signInWithToken('copilot', token).catch(() => {});
  };
  return (
    <Modal isOpen onOpenChange={(open) => (open ? null : onClose())} width={500} top={140} aria-label="GitHub token">
      <DialogHeader title={replacing ? 'Replace the GitHub token' : 'Use a GitHub token'} onClose={onClose} />
      <form onSubmit={save}>
        <DialogBody>
          <InfoNote>
            GitHub Copilot needs a token with one permission only. On GitHub, create a fine-grained token with your own account as the resource owner, Public
            repositories, and under Account permissions only <strong>Copilot Requests</strong>.
          </InfoNote>
          <div>
            <Button
              size={30}
              hint="Press to open GitHub’s page for a new fine-grained token in your browser"
              onPress={() => run(services.system.openExternal(GITHUB_TOKEN_PAGE))}
            >
              Create a token on GitHub
            </Button>
          </div>
          <TextField
            label="Fine-grained token"
            type="password"
            mono
            autoFocus
            autoComplete="off"
            spellCheck="false"
            value={token}
            onChange={(v) => {
              setToken(v);
              setError(null);
            }}
            {...(error !== null ? { isInvalid: true, errorMessage: error } : {})}
            description="Kept in the system keychain on this computer. GitEdit shows only its start and last characters afterwards."
          />
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={!token.trim()} data-testid="ai-token-save">
            Sign in
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------------- your AI tools (MCP)

type McpClientKind = 'code' | 'desktop' | 'cursor';

/** "Connect your tools": where the setup goes and what it is, for the command GitEdit's own program runs with `--mcp`. */
export function mcpClientSetup(kind: McpClientKind, command: { readonly path: string; readonly args: readonly string[] }): { where: string; text: string } {
  if (kind === 'code') {
    return { where: 'Run in a terminal', text: `claude mcp add gitedit -- "${command.path}" ${command.args.join(' ')}` };
  }
  const json = `{\n  "mcpServers": {\n    "gitedit": { "command": ${JSON.stringify(command.path)}, "args": ${JSON.stringify(command.args).replace(/,/g, ', ')} }\n  }\n}`;
  return { where: kind === 'desktop' ? 'Add to claude_desktop_config.json' : 'Add to ~/.cursor/mcp.json', text: json };
}

function McpTab({ repoName, repoSettings }: { readonly repoName: string | null; readonly repoSettings: AiRepoSettings | null }) {
  const services = useServices();
  const mcp = useObservable(services.ai.mcp);
  const [client, setClient] = useState<McpClientKind>('code');
  const [copied, setCopied] = useState(false);
  const run = useSettingsAction();
  const setup = mcp.command ? mcpClientSetup(client, mcp.command) : null;
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <>
      <p className="ge-settings-ai__lead">
        Claude Desktop, Claude Code, Cursor and other MCP tools can work in GitEdit while it runs. They reach only the repositories open here, and their edits
        are written at once and marked with the tool’s name until you commit, like the chat’s.
      </p>
      {!mcp.available ? (
        <div className="ge-settings-note" role="note">
          <Icon name="info" size={15} strokeWidth={1.9} />
          Your AI tools connect to the GitEdit desktop app. This version of GitEdit can’t offer them a connection.
        </div>
      ) : null}
      {repoName && repoSettings ? (
        <>
          <ForRepository repoName={repoName} />
          <AccessRows front="mcp" repoSettings={repoSettings} />
        </>
      ) : (
        <NoRepository />
      )}
      {mcp.available ? (
        <SettingRow
          title="Connect your tools"
          description="Add GitEdit to your tool once. The tool starts it by itself; until GitEdit runs, it offers nothing."
          control={
            <SegmentedControl<McpClientKind>
              label="Tool"
              value={client}
              onChange={setClient}
              options={[
                { value: 'code', label: 'Claude Code' },
                { value: 'desktop', label: 'Claude Desktop' },
                { value: 'cursor', label: 'Cursor' },
              ]}
            />
          }
        >
          {setup ? (
            <div className="ge-settings-ai__setup">
              <div className="ge-settings-ai__setup-head">
                <span>{setup.where}</span>
                <Button
                  variant="ghost"
                  size={26}
                  icon={copied ? 'check' : 'copy'}
                  hint="Press to copy the setup"
                  onPress={() => run(services.system.copyText(setup.text).then(() => setCopied(true)))}
                >
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <pre className="ge-settings-ai__setup-code" data-testid="mcp-setup">
                {setup.text}
              </pre>
            </div>
          ) : null}
        </SettingRow>
      ) : null}
      {repoSettings ? <AllowedTools mcp={mcp} repoSettings={repoSettings} /> : null}
    </>
  );
}

function AllowedTools({ mcp, repoSettings }: { readonly mcp: AiMcpView; readonly repoSettings: AiRepoSettings }) {
  const services = useServices();
  const run = useSettingsAction();
  const now = services.app.info.now();
  return (
    <SettingRow title="Allowed tools" description="A tool’s name is what it says about itself. Remove one to be asked again.">
      {repoSettings.approvals.length === 0 ? (
        <p className="ge-settings-ai__empty">No tool is allowed in this repository yet. A tool asks for your OK the first time it connects.</p>
      ) : (
        <ul className="ge-settings-ai__clients" aria-label="Allowed tools">
          {repoSettings.approvals.map((a) => {
            const connected = mcp.clients.some((c) => c.name === a.name && c.connected);
            return (
              <li key={a.name} className="ge-settings-ai__client">
                <span className={connected ? 'ge-settings-ai__client-dot is-connected' : 'ge-settings-ai__client-dot'} aria-hidden="true" />
                <span className="ge-grow">
                  {a.name}{' '}
                  <span className="ge-settings-ai__client-meta">
                    {connected ? '· connected now ' : ''}· allowed {shortDate(a.allowedAt, now)}
                  </span>
                </span>
                <Button
                  size={26}
                  hint={connected ? `Press to remove ${a.name} and disconnect it` : `Press to remove ${a.name}`}
                  onPress={() => run(services.ai.removeApproval(a.name))}
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </SettingRow>
  );
}

// ----------------------------------------------------------------------------------------- per-repository rows (shared)

function ForRepository({ repoName, both }: { readonly repoName: string; readonly both?: boolean }) {
  return (
    <div className="ge-settings-ai__for">
      <span className="ge-settings-ai__for-label">
        For <span className="ge-mono">{repoName}</span>
        {both ? ', the chat and your AI tools' : ''}
      </span>
      <ScopeTag scope="computer" />
    </div>
  );
}

function NoRepository() {
  return (
    <div className="ge-settings-note ge-settings-ai__norepo" role="note">
      <Icon name="info" size={15} strokeWidth={1.9} />
      Open a repository to choose what AI may do in it. Every repository starts with AI off.
    </div>
  );
}

function AccessRows({ front, repoSettings }: { readonly front: 'chat' | 'mcp'; readonly repoSettings: AiRepoSettings }) {
  const services = useServices();
  const run = useSettingsAction();
  const set = (patch: Partial<AiRepoSettings>) => run(services.ai.setRepoSettings(patch));
  const access = front === 'chat' ? repoSettings.chat : repoSettings.mcp;
  const whole = front === 'chat' ? repoSettings.chatWholeRepository : repoSettings.mcpWholeRepository;
  const accessLabel = front === 'chat' ? 'What the chat may do' : 'What your AI tools may do';
  return (
    <>
      <SettingRow
        title={accessLabel}
        description={
          front === 'chat'
            ? 'Read: pages, Checks results and what you have on screen. Edit: also change pages, diagrams and assets in the docs. A repository can’t turn this on.'
            : 'The same choices as for the chat. Each tool also needs your OK the first time it connects.'
        }
        control={
          <SegmentedControl<AiAccess>
            label={accessLabel}
            value={access}
            onChange={(v) => set(front === 'chat' ? { chat: v } : { mcp: v })}
            options={[
              { value: 'off', label: 'Off' },
              { value: 'read', label: 'Read' },
              { value: 'edit', label: 'Edit' },
            ]}
          />
        }
      />
      <SettingRow
        title="Read the whole repository"
        description={
          front === 'chat' ? (
            <>
              Lets the chat read source code next to the docs, to write about it. Never files git ignores or files that hold secrets, such as <Code>.env</Code>.
              It still changes only the docs.
            </>
          ) : (
            'As for the chat: source code too, never ignored files or secrets.'
          )
        }
        control={
          <Switch
            aria-label={front === 'chat' ? 'Read the whole repository' : 'Read the whole repository with your AI tools'}
            isSelected={whole}
            isDisabled={access === 'off'}
            onChange={(on) => set(front === 'chat' ? { chatWholeRepository: on } : { mcpWholeRepository: on })}
          />
        }
      />
    </>
  );
}

function RepositoryRows({ repoName, repoSettings, tab }: { readonly repoName: string; readonly repoSettings: AiRepoSettings; readonly tab: SettingsAiTab }) {
  const services = useServices();
  const run = useSettingsAction();
  const [adding, setAdding] = useState(false);
  const own = repoSettings.neverRead;
  return (
    <>
      <div className="ge-settings-ai__for ge-settings-ai__for--shared">
        <span className="ge-settings-ai__for-label">
          For <span className="ge-mono">{repoName}</span>, the chat and your AI tools
        </span>
        <ScopeTag scope="computer" />
      </div>
      <div className="ge-settings-row ge-settings-ai__never">
        <div className="ge-settings-row__main">
          <div className="ge-settings-row__text">
            <div className="ge-settings-row__title">Files AI never reads</div>
            <div className="ge-settings-row__description">
              Never sent to AI, even with Read the whole repository and even when git tracks them. Files git ignores are left out too. The first ones are always
              left out; add your own for other files that hold secrets.
            </div>
          </div>
          <Button size={32} aria-haspopup="dialog" hint="Press to add a file name or pattern AI must never read" onPress={() => setAdding(true)}>
            Add…
          </Button>
        </div>
        <div className="ge-settings-ai__patterns" role="list" aria-label="Files AI never reads">
          {BUILT_IN_NEVER_READ_LABELS.map((p) => (
            <span key={p} role="listitem" className="ge-settings-ai__pattern is-fixed" title="Always left out">
              {p}
            </span>
          ))}
          {own.map((p) => (
            <span key={p} role="listitem" className="ge-settings-ai__pattern">
              {p}
              <IconButton
                icon="x"
                size={20}
                iconSize={12}
                label={`Remove ${p}`}
                hint={`Press to let AI read files matching ${p} again`}
                onPress={() => run(services.ai.setRepoSettings({ neverRead: own.filter((x) => x !== p) }))}
              />
            </span>
          ))}
        </div>
      </div>
      <SettingRow
        title="AI activity"
        description="Every tool call of the chat and your AI tools in this repository: who made it, what it read and what it changed. Kept on this computer for 30 days, never in the repository."
        control={
          <Button
            size={32}
            aria-haspopup="dialog"
            hint="Press to see the AI activity of this repository"
            onPress={() => navigate({ screen: 'settings', section: 'ai', dialog: 'ai-activity', tab })}
          >
            Show activity
          </Button>
        }
      />
      {adding ? <NeverReadDialog existing={own} onClose={() => setAdding(false)} /> : null}
    </>
  );
}

/** The problem with a never-read pattern, or `null` (FR-AI-11). */
export function neverReadProblem(pattern: string, existing: readonly string[]): string | null {
  const p = pattern.trim();
  if (!p) return 'Enter a file name or pattern.';
  if (p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').includes('..')) return 'Use a path inside the repository, such as config/secrets.yml.';
  if (existing.includes(p) || BUILT_IN_NEVER_READ_LABELS.includes(p)) return 'This pattern is already listed.';
  return null;
}

function NeverReadDialog({ existing, onClose }: { readonly existing: readonly string[]; readonly onClose: () => void }) {
  const services = useServices();
  const [text, setText] = useState('');
  const [touched, setTouched] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problem = neverReadProblem(text, existing);
  const add = (e?: FormEvent) => {
    e?.preventDefault();
    setTouched(true);
    if (problem !== null) return;
    services.ai
      .setRepoSettings({ neverRead: [...existing, text.trim()] })
      .then(onClose)
      .catch((err: unknown) => setFailure(err instanceof Error ? err.message : String(err)));
  };
  const error = failure ?? (touched && text ? problem : null);
  return (
    <Modal isOpen onOpenChange={(open) => (open ? null : onClose())} width={460} top={160} aria-label="Files AI never reads">
      <DialogHeader title="Add a file AI never reads" onClose={onClose} />
      <form onSubmit={add}>
        <DialogBody>
          <TextField
            label="File name or pattern"
            mono
            autoFocus
            placeholder="config/secrets.yml"
            value={text}
            onChange={(v) => {
              setText(v);
              setFailure(null);
            }}
            {...(error ? { isInvalid: true, errorMessage: error } : {})}
            description="A path in the repository, or a pattern: * matches within a folder, ** across folders."
          />
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={problem !== null}>
            Add
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------------------- AI activity

interface ActivityGroup {
  readonly label: string;
  readonly rows: readonly AiActivityEntry[];
}

/** Today / Yesterday / `Oct 12` groups of the activity log, newest first (SettingsAIActivity board). */
export function groupActivity(entries: readonly AiActivityEntry[], now: Date): readonly ActivityGroup[] {
  // Local days, like the times shown in the rows (and the chat history).
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  const today = day(now);
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  const yesterday = day(y);
  const groups: { label: string; rows: AiActivityEntry[] }[] = [];
  for (const e of entries) {
    const d = day(new Date(e.at));
    const at = new Date(e.at);
    const label =
      d === today
        ? 'Today'
        : d === yesterday
          ? 'Yesterday'
          : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.rows.push(e);
    else groups.push({ label, rows: [e] });
  }
  return groups;
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function AiActivityDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const entries = useObservable(services.ai.activity);
  const [who, setWho] = useState('all');
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const run = useSettingsAction();
  const callers = [...new Set(entries.map((e) => e.caller))].sort((a, b) => (a === 'Chat' ? -1 : b === 'Chat' ? 1 : a.localeCompare(b)));
  const shown = entries.filter((e) => (who === 'all' || e.caller === who) && (!onlyChanges || e.changed.length > 0));
  const groups = groupActivity(shown, services.app.info.now());
  return (
    <Modal isOpen onOpenChange={(open) => (open ? null : onClose())} width={760} top={64} aria-label="AI activity" className="ge-ai-activity">
      <DialogHeader
        title={
          <>
            AI activity <span className="ge-ai-activity__repo">{repo?.displayName ?? ''}</span>
          </>
        }
        onClose={onClose}
      />
      <div className="ge-ai-activity__filters">
        {callers.length > 0 ? (
          <SegmentedControl<string>
            label="Show activity of"
            value={callers.includes(who) ? who : 'all'}
            onChange={setWho}
            options={[{ value: 'all', label: 'All' }, ...callers.map((c) => ({ value: c, label: c }))]}
          />
        ) : null}
        <span className="ge-grow" />
        <Switch isSelected={onlyChanges} onChange={setOnlyChanges}>
          Only changes
        </Switch>
      </div>
      <div className="ge-ai-activity__table" role="table" aria-label="AI activity">
        <div role="row" className="ge-ai-activity__row ge-ai-activity__row--head">
          <span role="columnheader">Time</span>
          <span role="columnheader">By</span>
          <span role="columnheader">What</span>
          <span role="columnheader">Size</span>
        </div>
        {groups.length === 0 ? (
          <p className="ge-ai-activity__empty">{entries.length === 0 ? 'No AI activity in this repository in the last 30 days.' : 'No activity matches.'}</p>
        ) : null}
        {groups.map((g) => (
          <div key={g.label} role="rowgroup">
            <div role="row" className="ge-ai-activity__group">
              <span role="rowheader">{g.label}</span>
            </div>
            {g.rows.map((r) => (
              <div role="row" key={r.id} className={r.changed.length > 0 ? 'ge-ai-activity__row is-change' : 'ge-ai-activity__row'}>
                <span role="cell" className="ge-ai-activity__time">
                  {timeOf(r.at)}
                </span>
                <span role="cell">{r.caller}</span>
                <span role="cell" className="ge-ai-activity__what">
                  <span>{r.summary}</span>
                  <span className="ge-ai-activity__tool">
                    {r.tool}
                    {r.ok ? '' : ' · failed'}
                  </span>
                </span>
                <span role="cell" className="ge-ai-activity__size">
                  {r.size > 0 ? sizeLabel(r.size) : ''}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="ge-ai-activity__footer">
        <div className="ge-ai-activity__note">
          <Icon name="info" size={14} strokeWidth={1.9} />
          Paths, tool inputs and sizes, never the text that was read. Kept on this computer for 30 days.
        </div>
        <Button
          variant="link"
          hint="Press to delete the AI activity of this repository from this computer"
          isDisabled={entries.length === 0}
          onPress={() => setConfirm(true)}
        >
          Clear activity…
        </Button>
        <Button size={36} onPress={onClose}>
          Close
        </Button>
      </div>
      <ConfirmDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title="Clear the AI activity?"
        confirmLabel="Clear activity"
        destructive
        onConfirm={() => run(services.ai.clearActivity())}
      >
        The AI activity of {repo?.displayName ?? 'this repository'} is deleted from this computer. Pages and their history stay as they are.
      </ConfirmDialog>
    </Modal>
  );
}
