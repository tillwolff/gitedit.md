import { create } from 'zustand';
import { mentionAt } from '../services/ai/mentions';
import type { AiMention, AiUnsentMessage } from '../services/types';

/**
 * UI state of the AI features (not domain state; that lives in `services.ai`): whether the chat panel is open and what
 * it shows, the message being written (kept while the panel remounts from page to page), and the "Agent" popover on a
 * selection. Session only.
 */
export interface AiUiState {
  readonly chatOpen: boolean;
  /** `log`: the conversation; `history`: earlier chats of this repository (FR-AI-34). */
  readonly panel: 'log' | 'history';
  readonly draft: string;
  /**
   * What was chosen after `@` or `#` since the draft was last empty (FR-AI-44); it goes with the message where its
   * token stands there as a whole mention (`mentionsInText`). One whose token left the draft is kept: moved with cut
   * and paste, or deleted and brought back with Undo, the token is back with the next change.
   */
  readonly mentions: readonly AiMention[];
  /**
   * Bumped to move focus into the message box (opening the chat with the shortcut or a menu). A panel without a
   * message box (no provider set up yet) marks the request as handled, so a message box that shows later does not take
   * focus unasked.
   */
  readonly focusNonce: number;
  /** "Agent" on a selection (FR-AI-32): the selection it rewrites and where the toolbar was; `null` while closed. */
  readonly ask: AiAskState | null;
  /**
   * The last time messages that were not sent came back into the draft ({@link restoreUnsent}, FR-AI-34); `null` before
   * the first. Every message box on screen puts its caret there, not only the one that took the messages: the page's
   * chat stays mounted under the diagram editor, whose own chat is the one the user writes in.
   */
  readonly restored: AiRestoredDraft | null;
  setAsk(ask: AiAskState | null): void;
  setChatOpen(open: boolean, o?: { readonly focus?: boolean }): void;
  setPanel(panel: AiUiState['panel']): void;
  /** Sets the draft; an empty draft (also after sending) forgets the mentions. */
  setDraft(text: string): void;
  /**
   * A mention just chosen, written over `replacing` of the draft (what was typed after `@` or `#`); it replaces those
   * chosen before with its token that are nowhere else in the draft.
   */
  addMention(mention: AiMention, o?: { readonly replacing?: { readonly from: number; readonly to: number } }): void;
}

/** Where the caret goes in a draft that messages came back into (FR-AI-34, FR-AI-44). */
export interface AiRestoredDraft {
  /**
   * Bumped by every restore; a message box applies each one once, and none from before it mounted (one that mounts
   * later only keeps `closed` while the draft is still `draft`).
   */
  readonly nonce: number;
  /** The draft the messages came back into. */
  readonly draft: string;
  /** The end of the draft. */
  readonly caret: number;
  /**
   * The mention that ends there, whose list stays closed as after choosing it (a caret inside it would open the list),
   * while it is still `query`: an edit of it opens the list again.
   */
  readonly closed: { readonly trigger: '@' | '#'; readonly start: number; readonly query: string } | null;
}

export interface AiAskState {
  readonly path: string;
  readonly from: number;
  readonly to: number;
  /** Viewport rect of the selection toolbar (the popover opens under it). */
  readonly rect: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } | null;
}

export const useAiUiStore = create<AiUiState>()((set, get) => ({
  chatOpen: false,
  panel: 'log',
  draft: '',
  mentions: [],
  focusNonce: 0,
  ask: null,
  restored: null,
  setAsk: (ask) => set({ ask }),
  setChatOpen: (open, o) => set({ chatOpen: open, ...(open && o?.focus ? { focusNonce: get().focusNonce + 1 } : {}) }),
  setPanel: (panel) => set({ panel }),
  setDraft: (draft) => {
    // Kept while the draft is not empty, also while their token is out of it or no whole mention: a keystroke in front
    // of a mention ("E#Pipeline"), a cut before the paste, Backspace before Undo. Only whole mentions go with the
    // message (`mentionsInText` in the Composer's send and in the service).
    set({ draft, ...(draft === '' && get().mentions.length ? { mentions: [] } : {}) });
  },
  addMention: (mention, o) =>
    set((s) => {
      // One chosen before with the same token that left the draft is not what the token stands for any more (the heading
      // of the same name on another page, chosen after the first was deleted).
      const r = o?.replacing;
      const rest = r ? s.draft.slice(0, r.from) + s.draft.slice(r.to) : s.draft;
      return { mentions: [...s.mentions.filter((m) => !sameMention(m, mention) && (m.token !== mention.token || rest.includes(m.token))), mention] };
    }),
}));

const sameMention = (a: AiMention, b: AiMention): boolean => a.token === b.token && a.path === b.path && a.line === b.line;

/**
 * Messages that were not sent because another chat or repository opened while they gathered their context
 * (`services.ai.unsent`, FR-AI-34) go back into the message box with their mentions (FR-AI-44): in front of what was
 * typed since, as they were written first. {@link AiUiState.restored} tells every message box on screen where its caret
 * goes: the end, with the list of a mention ending there closed.
 */
export function restoreUnsent(messages: readonly AiUnsentMessage[]): void {
  if (!messages.length) return;
  useAiUiStore.setState((s) => {
    const back = messages.map((m) => m.text).join('\n\n');
    const mentions = [...s.mentions];
    for (const m of messages.flatMap((x) => x.mentions)) if (!mentions.some((k) => sameMention(k, m))) mentions.push(m);
    const draft = s.draft.trim() ? `${back}\n\n${s.draft}` : back;
    const here = mentionAt(draft, draft.length);
    const closed = here ? { trigger: here.trigger, start: here.start, query: here.query } : null;
    return { draft, mentions, restored: { nonce: (s.restored?.nonce ?? 0) + 1, draft, caret: draft.length, closed } };
  });
}

/**
 * Opens the chat on the conversation with focus in the message box (page header, page menu, Ctrl L, "Ask in the
 * chat"). `focus: false` when the chat shows no message box (no provider is set up yet): nothing asks for focus then.
 */
export function openChat(o: { readonly focus?: boolean } = {}): void {
  // One update, so the panel never renders the new focus request before it shows the conversation.
  useAiUiStore.setState((s) => ({ chatOpen: true, panel: 'log', ...(o.focus === false ? {} : { focusNonce: s.focusNonce + 1 }) }));
}

/**
 * Closes the chat. Focus that was in the chat goes back to the button that opens it again (the page header's or the
 * diagram editor's), instead of being lost with the panel.
 */
export function closeChat(): void {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const inChat = !!active?.closest('[data-testid="chat-panel"]');
  useAiUiStore.getState().setChatOpen(false);
  if (!inChat) return;
  requestAnimationFrame(() => {
    const buttons = [...document.querySelectorAll<HTMLElement>('[data-testid="agent-button"], [data-testid="diagram-agent-button"]')];
    buttons.find((b) => !b.closest('[inert], [aria-hidden="true"]'))?.focus();
  });
}

/**
 * Ctrl L and the agent buttons: opens the chat, moves focus into its message box when it is open but focus is
 * elsewhere (Ctrl L), or closes it. `messageBox: false` when the chat shows no message box (no provider is set up
 * yet, `availability.chat !== 'ready'`): there is nothing to move focus to, so Ctrl L on the open chat closes it.
 */
export function toggleChat(o: { readonly fromKeyboard?: boolean; readonly messageBox?: boolean } = {}): void {
  const messageBox = o.messageBox ?? true;
  if (!useAiUiStore.getState().chatOpen) return openChat({ focus: messageBox });
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (o.fromKeyboard && messageBox && !active?.closest('[data-testid="chat-panel"]')) return openChat();
  closeChat();
}
