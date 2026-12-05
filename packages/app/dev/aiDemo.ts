import type { MockAppServices } from '../src/services/mock/index';
import { useAiUiStore } from '../src/ai/store';
import { navigate } from '../src/router';

/**
 * dev:web `?ai-demo=<state>`: plays one AI board state once the app has rendered, so `#/gallery` can link to it
 * (AiChat, AiChatAsk, AiChatModels, AiChatEffort, AiChatWide, AiChatLimit, AiChatError*, AiChatHistory, AiRemoteImage, AiSourceMarks,
 * AiMcpApprove, AiMcpEdit, AiDiagramLive, SettingsAIOff, SettingsAIProviders, SettingsAIModels). Needs `?ai=edit` (and `&mcp=edit` for
 * the MCP states, `&ai-accounts=copilot,codex` for the provider states). Not part of the app.
 */
export type AiDemo =
  | 'open'
  | 'edit'
  | 'limit'
  | 'error-auth'
  | 'error-offline'
  | 'error-too-long'
  | 'busy'
  | 'history'
  | 'activity'
  | 'image'
  | 'mcp-approve'
  | 'mcp-edit'
  | 'off'
  | 'ask'
  | 'models'
  | 'effort'
  | 'choose-models'
  | 'wide'
  | 'signin-codex';

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function playAiDemo(services: MockAppServices, demo: AiDemo): Promise<void> {
  const ai = services.mock.ai;
  const ui = useAiUiStore.getState();
  if (demo === 'off') {
    await services.settings.update({ ai: { ...services.settings.value.get().ai, enabled: false } });
    return;
  }
  // Settings › AI with Codex waiting for the browser sign-in (SettingsAIProviders board).
  if (demo === 'signin-codex') {
    const ai = services.settings.value.get().ai;
    await services.settings.update({ ai: { ...ai, providers: { ...ai.providers, codex: true } } });
    void services.ai.signIn('codex').catch(() => {});
    return;
  }
  // Settings › AI with the models of GitHub Copilot to choose from (SettingsAIModels board).
  if (demo === 'choose-models') {
    for (let i = 0; i < 50 && !document.querySelector('[data-testid="ai-choose-models-copilot"]'); i++) await later(100);
    document.querySelector<HTMLButtonElement>('[data-testid="ai-choose-models-copilot"]')?.click();
    return;
  }
  if (demo === 'ask') services.ai.setChatMode('ask');
  if (demo === 'wide') await services.settings.update({ chatWidth: 560 });
  // The page screen reports what is on screen first (context chips); Edit mode takes a moment longer.
  await later(900);
  for (let i = 0; i < 50 && !services.ai.context.get().some((c) => c.id === 'page' || c.id === 'diagram'); i++) await later(100);
  if (demo === 'mcp-approve') return ai.connectClient('Cursor');
  if (demo === 'mcp-edit') {
    const path = 'docs/guides/deploy.md';
    ai.connectClient('Claude Code');
    await later(300);
    const read = await ai.callTool('Claude Code', 'read_page', { path }).catch(() => null);
    const text = read?.kind === 'tool' ? read.content.map((c) => (c.type === 'text' ? c.text : '')).join('') : '';
    const version = /version: (\S+)/.exec(text)?.[1] ?? '';
    await ai
      .callTool('Claude Code', 'edit_page', {
        path,
        version,
        edits: [
          {
            old: 'Run the smoke tests against staging.',
            new: 'Run the smoke tests against staging with `make smoke ENV=staging`. Continue only when every test passes.',
          },
        ],
      })
      .catch(() => {});
    return;
  }
  ui.setChatOpen(true);
  if (demo === 'open') return;
  // The model picker open with the models of Anthropic, GitHub Copilot and Codex (AiChatModels board).
  if (demo === 'models') {
    for (let i = 0; i < 50 && !services.ai.models.get().some((o) => o.ref.provider === 'codex'); i++) await later(100);
    await later(300);
    document.querySelector<HTMLButtonElement>('[data-testid="chat-model"] button')?.click();
    return;
  }
  // The effort menu of a Codex model, Low to Ultra (AiChatEffort board).
  if (demo === 'effort') {
    for (let i = 0; i < 50 && !services.ai.models.get().some((o) => o.ref.provider === 'codex'); i++) await later(100);
    services.ai.setChatModel({ provider: 'codex', id: 'gpt-6-codex' });
    services.ai.setChatEffort('high');
    await later(300);
    document.querySelector<HTMLButtonElement>('[data-testid="chat-effort"]')?.click();
    return;
  }
  if (demo === 'error-auth') ai.failNext('auth');
  if (demo === 'error-offline') ai.failNext('offline');
  if (demo === 'error-too-long') ai.failNext('too-long');
  if (demo === 'busy') ai.failNext('busy');
  const text =
    demo === 'limit'
      ? 'Check every page for broken steps'
      : demo === 'image'
        ? 'Add a screenshot image of the alert rule list to this page'
        : demo === 'ask'
          ? 'What does this page say about rolling back?'
          : 'Add the smoke test command to the deploy steps';
  services.ai.send(text);
  if (demo === 'history') {
    await later(1500);
    useAiUiStore.getState().setPanel('history');
  }
  if (demo === 'activity') {
    for (let i = 0; i < 50 && services.ai.chat.get().status === 'running'; i++) await later(100);
    navigate({ screen: 'settings', section: 'ai', dialog: 'ai-activity' });
  }
}
