import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelPath, ValueStore } from '@gitedit/platform';
import { mentionsInText } from '../services/ai/mentions';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import type { CurrentRepository } from '../services/types';
import { AppearanceSync, CHAT_WIDTH_DEFAULT, CHAT_WIDTH_MAX, CHAT_WIDTH_MIN, clampChatWidth } from '../shell/Appearance';
import { commands, installKeyboardShortcuts } from '../shell/commands';
import { ChatPanel } from './ChatPanel';
import { useAgentCommand } from './entry';
import { useAiUiStore } from './store';

/** The chat panel (AiChat boards; FR-AI-30): its width divider and the Ask / Edit mode next to the message box. */
let services: MockAppServices | null = null;

interface ChatOptions {
  readonly chat?: 'read' | 'edit';
  /** An Anthropic API key (default yes). */
  readonly key?: boolean;
  readonly signedIn?: readonly ('copilot' | 'codex')[];
  readonly variant?: 'page' | 'diagram';
  /** What the panel sits in (the page column, the diagram editor's body). */
  readonly wrap?: (panel: ReactNode) => ReactNode;
}

function renderChat(o: ChatOptions = {}) {
  services = createMockServices({
    startWithRepository: true,
    latencyMs: 0,
    ai: { key: o.key ?? true, chat: o.chat ?? 'edit', ...(o.signedIn ? { signedIn: o.signedIn } : {}) },
  });
  const s = services;
  const panel = <ChatPanel variant={o.variant ?? 'page'} />;
  render(
    <ServicesProvider services={s}>
      <AppearanceSync />
      {o.wrap ? o.wrap(panel) : panel}
    </ServicesProvider>,
  );
  return s;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

async function chatReady(s: MockAppServices): Promise<void> {
  await until(() => s.ai.availability.get().chat === 'ready');
}

/** happy-dom lays nothing out: the elements with `className` report `px` as their `clientWidth`. */
function withClientWidth(className: string, px: number): () => void {
  const proto = HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'clientWidth');
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains(className) ? px : 0;
    },
  });
  return () => {
    if (original) Object.defineProperty(proto, 'clientWidth', original);
    else delete (proto as { clientWidth?: number }).clientWidth;
  };
}

const chatWidth = (s: MockAppServices) => s.settings.value.get().chatWidth;
const cssWidth = () => document.documentElement.style.getPropertyValue('--ge-chat-width');

describe('ChatPanel width divider', () => {
  beforeEach(() => {
    window.innerWidth = 1440;
  });
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
    document.documentElement.style.removeProperty('--ge-chat-width');
  });

  it('clamps the stored width', () => {
    expect(clampChatWidth(100)).toBe(CHAT_WIDTH_MIN);
    expect(clampChatWidth(10_000)).toBe(CHAT_WIDTH_MAX);
    expect(clampChatWidth(Number.NaN)).toBe(CHAT_WIDTH_DEFAULT);
  });

  it('starts at the design width and widens when dragged to the left', async () => {
    const s = renderChat();
    const handle = screen.getByRole('separator', { name: 'Chat width' });
    expect(handle.getAttribute('aria-valuenow')).toBe('380');
    expect(cssWidth()).toBe('380px');
    fireEvent.pointerDown(handle, { button: 0, clientX: 1000, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 880, pointerId: 1 });
    expect(cssWidth()).toBe('500px');
    expect(chatWidth(s)).toBe(380);
    fireEvent.pointerUp(handle, { clientX: 880, pointerId: 1 });
    await act(async () => {});
    expect(chatWidth(s)).toBe(500);
    // Dragged to the right it narrows, never below the minimum.
    fireEvent.pointerDown(handle, { button: 0, clientX: 880, pointerId: 2 });
    fireEvent.pointerMove(handle, { clientX: 1400, pointerId: 2 });
    fireEvent.pointerUp(handle, { clientX: 1400, pointerId: 2 });
    await act(async () => {});
    expect(chatWidth(s)).toBe(CHAT_WIDTH_MIN);
  });

  it('stores the width of a drag the chat closed in the middle of, and of one that lost the pointer', async () => {
    // Regression: closing the chat mid-drag left the dragged width on <html> unsaved; reopened, the chat showed it while
    // the setting and the separator said the old width.
    let show: (on: boolean) => void = () => {};
    function Closable({ children }: { readonly children: ReactNode }) {
      const [on, setOn] = useState(true);
      useEffect(() => {
        show = setOn;
      }, []);
      return on ? children : null;
    }
    const s = renderChat({ wrap: (panel) => <Closable>{panel}</Closable> });
    let handle = screen.getByRole('separator', { name: 'Chat width' });
    fireEvent.pointerDown(handle, { button: 0, clientX: 1000, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 880, pointerId: 1 });
    expect(cssWidth()).toBe('500px');
    act(() => show(false));
    await act(async () => {});
    expect(chatWidth(s)).toBe(500);
    act(() => show(true));
    handle = screen.getByRole('separator', { name: 'Chat width' });
    expect(handle.getAttribute('aria-valuenow')).toBe('500');
    expect(cssWidth()).toBe('500px');
    // The pointer capture lost (another window took the pointer): the drag ends there, and later moves change nothing.
    fireEvent.pointerDown(handle, { button: 0, clientX: 880, pointerId: 2 });
    fireEvent.pointerMove(handle, { clientX: 840, pointerId: 2 });
    fireEvent(handle, new Event('lostpointercapture'));
    await act(async () => {});
    expect(chatWidth(s)).toBe(540);
    fireEvent.pointerMove(handle, { clientX: 700, pointerId: 2 });
    expect(cssWidth()).toBe('540px');
    expect(handle.className).not.toContain('is-dragging');
  });

  it('keeps room for the page beside it, moves with the keys and a double-click goes back to 380', async () => {
    window.innerWidth = 1100;
    const s = renderChat();
    const handle = screen.getByRole('separator', { name: 'Chat width' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    await act(async () => {});
    expect(chatWidth(s)).toBe(396);
    fireEvent.keyDown(handle, { key: 'End' });
    await act(async () => {});
    // 1100 − the page tree (280) − the page's 360.
    expect(chatWidth(s)).toBe(460);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    await act(async () => {});
    expect(chatWidth(s)).toBe(444);
    fireEvent.keyDown(handle, { key: 'Home' });
    await act(async () => {});
    expect(chatWidth(s)).toBe(CHAT_WIDTH_MIN);
    fireEvent.doubleClick(handle);
    await act(async () => {});
    expect(chatWidth(s)).toBe(CHAT_WIDTH_DEFAULT);
  });

  it('reports the width the page column allows, not a wider stored one, and steps from it', async () => {
    window.innerWidth = 1440;
    const restore = withClientWidth('ge-pagescreen__main', 820);
    try {
      const s = renderChat({ wrap: (panel) => <div className="ge-pagescreen__main">{panel}</div> });
      await act(() => s.settings.update({ chatWidth: 800 }));
      const handle = screen.getByRole('separator', { name: 'Chat width' });
      // Regression: the stored 800 was announced while the CSS showed 820 − 360 = 460, and its maximum stayed 800.
      expect(handle.getAttribute('aria-valuenow')).toBe('460');
      expect(handle.getAttribute('aria-valuemax')).toBe('460');
      // Wider at the limit changes nothing (the announced value used to drop to 460 on a "wider" key).
      fireEvent.keyDown(handle, { key: 'ArrowLeft' });
      await act(async () => {});
      expect(chatWidth(s)).toBe(800);
      fireEvent.keyDown(handle, { key: 'End' });
      await act(async () => {});
      expect(chatWidth(s)).toBe(800);
      // Narrower steps from the 460 shown, not from the stored 800.
      fireEvent.keyDown(handle, { key: 'ArrowRight' });
      await act(async () => {});
      expect(chatWidth(s)).toBe(444);
      expect(handle.getAttribute('aria-valuenow')).toBe('444');
    } finally {
      restore();
    }
  });

  it('in the diagram editor keeps to the editor’s body, narrower than the window', async () => {
    window.innerWidth = 1000;
    // The editor's margin and border take 50 px of the window.
    const restore = withClientWidth('ge-diagram__body', 950);
    try {
      const s = renderChat({
        variant: 'diagram',
        wrap: (panel) => (
          <div className="ge-diagram__body has-chat">
            <div className="ge-diagram__chat">{panel}</div>
          </div>
        ),
      });
      const handle = screen.getByRole('separator', { name: 'Chat width' });
      expect(handle.getAttribute('aria-valuemax')).toBe('590');
      // Regression: a drag could store 640 (the window less 360) while the CSS showed 590.
      fireEvent.pointerDown(handle, { button: 0, clientX: 600, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientX: 100, pointerId: 1 });
      expect(cssWidth()).toBe('590px');
      fireEvent.pointerUp(handle, { clientX: 100, pointerId: 1 });
      await act(async () => {});
      expect(chatWidth(s)).toBe(590);
      expect(handle.getAttribute('aria-valuenow')).toBe('590');
      fireEvent.keyDown(handle, { key: 'ArrowRight' });
      await act(async () => {});
      expect(chatWidth(s)).toBe(574);
    } finally {
      restore();
    }
  });
});

describe('ChatPanel model picker (D-42)', () => {
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
  });

  const value = () => screen.getByTestId('chat-model').querySelector('.ge-select__button .ge-select__value')!;

  it('shows the model’s name in a text that ends in an ellipsis, and the provider’s mark for a model two providers offer', async () => {
    const s = renderChat({ signedIn: ['copilot', 'codex'] });
    await chatReady(s);
    await until(() => s.ai.models.get().filter((o) => o.ref.id === 'gpt-6').length === 2);
    await act(async () => s.ai.setChatModel({ provider: 'codex', id: 'gpt-6' }));
    await until(() => screen.getByTestId('chat-model').querySelector('.ge-select__mark') !== null);
    // Regression: the button showed the option's row (an inline box that was cut off without an ellipsis, the mark with it).
    expect([...value().children].map((c) => c.className)).toEqual(['ge-select__text', 'ge-select__mark']);
    expect(value().querySelector('.ge-select__text')!.textContent).toBe('GPT-6');
    const mark = value().querySelector('.ge-select__mark')!;
    expect(mark.getAttribute('title')).toBe('Codex');
    expect(mark.querySelector('svg')).toBeTruthy();
    expect(mark.textContent).toBe(' · Codex');
    expect(screen.getByRole('button', { name: /Model: GPT-6, Codex$/ })).toBeTruthy();

    // GitHub Copilot's GPT-6 carries its own mark; a model only one provider offers has none.
    await act(async () => s.ai.setChatModel({ provider: 'copilot', id: 'gpt-6' }));
    await until(() => value().querySelector('.ge-select__mark')?.getAttribute('title') === 'GitHub Copilot');
    await act(async () => s.ai.setChatModel({ provider: 'codex', id: 'gpt-6-codex' }));
    await until(() => value().querySelector('.ge-select__text')?.textContent === 'GPT-6 Codex');
    expect(value().querySelector('.ge-select__mark')).toBeNull();
  });
});

/** The page's Ctrl L as the shell mounts it: the command, and the chat while it is open. */
function AgentShortcut() {
  useAgentCommand();
  const open = useAiUiStore((s) => s.chatOpen);
  return open ? <ChatPanel /> : null;
}

describe('ChatPanel Ctrl L (AI-E4)', () => {
  let keys: { dispose(): void } | null = null;
  beforeEach(() => {
    useAiUiStore.setState({ chatOpen: false, panel: 'log' });
    keys = installKeyboardShortcuts(window, 'linux', commands);
  });
  afterEach(() => {
    keys?.dispose();
    cleanup();
    services?.dispose();
    services = null;
    useAiUiStore.setState({ chatOpen: false, panel: 'log' });
  });

  const ctrlL = () => act(() => void fireEvent.keyDown(document.activeElement ?? document.body, { key: 'l', code: 'KeyL', ctrlKey: true }));
  const open = () => useAiUiStore.getState().chatOpen;

  it('closes the chat when it shows no message box (no provider set up), and the message box takes focus only when asked', async () => {
    const s = renderChat({ key: false, wrap: () => <AgentShortcut /> });
    await until(() => s.ai.availability.get().chat === 'no-key');
    const asked = useAiUiStore.getState().focusNonce;
    await ctrlL();
    expect(open()).toBe(true);
    expect(screen.getByText(/Set up an AI provider in Settings › AI to start/)).toBeTruthy();
    // Regression: Ctrl L kept opening it again (focus never moves into a panel without a message box).
    await ctrlL();
    expect(open()).toBe(false);
    await ctrlL();
    expect(open()).toBe(true);
    // No focus request is left over for the message box that shows once a provider is set up.
    expect(useAiUiStore.getState().focusNonce).toBe(asked);
    await act(() => s.ai.setApiKey('anthropic', 'sk-ant-api03-test-9z9z'));
    await chatReady(s);
    const input = await screen.findByTestId('chat-input');
    expect(document.activeElement).not.toBe(input);
    // Now Ctrl L moves focus into the message box, and closes the chat from there.
    await ctrlL();
    expect(open()).toBe(true);
    expect(document.activeElement).toBe(input);
    await ctrlL();
    expect(open()).toBe(false);
  });
});

describe('ChatPanel Ask / Edit (FR-AI-30)', () => {
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
  });

  it('shows the mode and switches to Ask, which changes the hint and the placeholder', async () => {
    const s = renderChat();
    await chatReady(s);
    const button = await screen.findByRole('button', { name: 'Mode: Edit' });
    expect(screen.getByTestId('chat-input').getAttribute('placeholder')).toBe('Ask about this page, or say what to change… (@ for files, # for sections)');
    await act(async () => s.ai.setChatMode('ask'));
    for (let i = 0; i < 20 && !screen.queryByRole('button', { name: 'Mode: Ask' }); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(screen.getByRole('button', { name: 'Mode: Ask' })).toBe(button);
    expect(screen.getByTestId('chat-input').getAttribute('placeholder')).toBe('Ask about this page or the docs… (@ for files, # for sections)');
    expect(screen.getByText(/In Ask mode the agent only reads and answers/)).toBeTruthy();
  });

  it('shows Ask where the repository allows Read only', async () => {
    const s = renderChat({ chat: 'read' });
    await chatReady(s);
    expect(await screen.findByRole('button', { name: 'Mode: Ask' })).toBeTruthy();
    expect(screen.getByText(/The agent only reads in this repository/)).toBeTruthy();
  });
});

describe('ChatPanel without a model yet (D-42)', () => {
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
  });

  it('says that a provider’s sign-in is being checked instead of asking to set one up', async () => {
    const s = renderChat({ key: false, signedIn: ['copilot'] });
    const release = s.mock.ai.holdAccounts();
    await until(() => s.ai.availability.get().chat === 'no-model');
    // Regression: "Set up an AI provider" showed while GitHub Copilot's runtime was still starting.
    expect(screen.getByText(/Checking your sign-in… The chat starts once a model is ready/)).toBeTruthy();
    expect(screen.queryByText(/Set up an AI provider/)).toBeNull();
    release();
    await chatReady(s);
    expect(await screen.findByTestId('chat-input')).toBeTruthy();
  });
});

describe('ChatPanel context tags and mentions (FR-AI-30, FR-AI-44)', () => {
  const DEPLOY = 'docs/guides/deploy.md';
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
    useAiUiStore.setState({ draft: '', mentions: [] });
  });

  /** Types into the message box with the caret at the end, as a keystroke does. */
  function type(input: HTMLTextAreaElement, text: string) {
    fireEvent.change(input, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
  }

  async function onPage(s: MockAppServices) {
    await chatReady(s);
    act(() => s.ai.reportScreen({ screen: 'page', page: { path: DEPLOY, title: 'Deploy to production', mode: 'read' } }));
    await until(() => s.ai.context.get().some((c) => c.kind === 'page'));
  }

  it('each tag has a remove button that takes it away; one the user added goes for good', async () => {
    const s = renderChat();
    await onPage(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('This guide');
    await act(() => s.ai.addContext({ path: DEPLOY, from, to: from + 10 }));
    const tags = await screen.findByRole('list', { name: 'Sent with your message' });
    const added = await screen.findByTestId('chat-chip-added');
    expect(tags.contains(added)).toBe(true);
    // The x is there for the pointer's hover and the keyboard; CSS shows it in place of the icon.
    const remove = screen.getByRole('button', { name: /^Remove deploy\.md:\d+ from the message$/ });
    expect(added.contains(remove)).toBe(true);
    await act(async () => fireEvent.click(remove));
    await until(() => !screen.queryByTestId('chat-chip-added'));
    expect(s.ai.context.get().some((c) => c.kind === 'added')).toBe(false);
    // A tag that follows the screen comes back when it changes.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Don’t send the page' })));
    await until(() => !screen.queryByTestId('chat-chip-page'));
  });

  // Regression (NFR-11): the removed tag took its focused x along, and the focus fell back to the page body.
  it('removing a tag from the keyboard moves the focus to the next tag, else the previous one, else the message box', async () => {
    const s = renderChat();
    await onPage(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('This guide');
    await act(() => s.ai.addContext({ path: DEPLOY, from, to: from + 10 }));
    await act(() => s.ai.addContext({ path: DEPLOY, from: from + 20, to: from + 30 }));
    // The page, the two selections and the branch.
    const xs = () => within(screen.queryByRole('list', { name: 'Sent with your message' }) ?? document.createElement('div')).queryAllByRole('button');
    await until(() => xs().length === 4);
    const user = userEvent.setup();
    const [first, second, , last] = xs();
    // The first: the focus goes on to the next tag's x.
    act(() => first!.focus());
    await user.keyboard('{Enter}');
    await until(() => xs().length === 3);
    expect(document.activeElement).toBe(second);
    // The last: back to the one in front of it.
    act(() => last!.focus());
    await user.keyboard('{Enter}');
    await until(() => xs().length === 2);
    expect(document.activeElement).toBe(xs()[1]);
    await user.keyboard('{Enter}');
    await until(() => xs().length === 1);
    expect(document.activeElement).toBe(second);
    // The only one: the message box.
    await user.keyboard('{Enter}');
    await until(() => xs().length === 0);
    expect(document.activeElement).toBe(screen.getByTestId('chat-input'));
  });

  it('@ opens the list; arrows move, Enter writes the mention into the message and it goes with it', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, 'Compare with @testi');
    const list = await screen.findByTestId('chat-mentions');
    await until(() => list.querySelectorAll('[data-testid="chat-mention"]').length > 0);
    const options = () => [...list.querySelectorAll('[data-testid="chat-mention"]')];
    expect(options()[0]!.textContent).toContain('testing.md');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(useAiUiStore.getState().draft).toBe('Compare with @docs/guides/testing.md ');
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    // # lists the sections of the page on screen first.
    type(input, 'Compare with @docs/guides/testing.md and #pip');
    await until(() => (screen.queryByTestId('chat-mentions')?.querySelectorAll('[data-testid="chat-mention"]').length ?? 0) > 0);
    expect(screen.getByTestId('chat-mentions').textContent).toContain('Sections of this page');
    await act(async () => fireEvent.keyDown(input, { key: 'Tab' }));
    expect(useAiUiStore.getState().draft).toBe('Compare with @docs/guides/testing.md and #Pipeline ');
    expect(useAiUiStore.getState().mentions.map((m) => m.token)).toEqual(['@docs/guides/testing.md', '#Pipeline']);
    // Sent: the mentions' content goes with the message.
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await until(() => s.mock.ai.requests.length > 0);
    const blocks = JSON.stringify(s.mock.ai.requests[0]!.messages.at(-1));
    expect(blocks).toContain('<added-context>');
    expect(blocks).toContain('the section \\"Pipeline\\"');
    expect(useAiUiStore.getState().mentions).toEqual([]);
  });

  it('Enter while the list is still being found neither sends nor picks', async () => {
    const s = renderChat();
    await onPage(s);
    let answer: ((list: Awaited<ReturnType<typeof s.ai.mentionCandidates>>) => void) | null = null;
    const held = vi.spyOn(s.ai, 'mentionCandidates').mockImplementation(() => new Promise((r) => (answer = r)));
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, 'Compare @dep');
    await screen.findByTestId('chat-mentions');
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    // Regression: the half-typed mention went out as the message.
    expect(useAiUiStore.getState().draft).toBe('Compare @dep');
    expect(s.mock.ai.requests).toHaveLength(0);
    await act(async () => answer?.([]));
    held.mockRestore();
  });

  it('Esc closes the list without sending or stopping anything; typing on after a space ends it too', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, '@dep');
    await screen.findByTestId('chat-mentions');
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }));
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    expect(useAiUiStore.getState().draft).toBe('@dep');
    // It stays closed for that @ …
    type(input, '@depl');
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    // … and a new one opens it again; a space after it closes it.
    type(input, '@depl @gl');
    await screen.findByTestId('chat-mentions');
    type(input, '@depl @gl ');
    await until(() => !screen.queryByTestId('chat-mentions'));
    expect(s.mock.ai.requests).toHaveLength(0);
  });

  const options = () => [...(screen.queryByTestId('chat-mentions')?.querySelectorAll('[data-testid="chat-mention"]') ?? [])];

  it('Enter right after typing on waits for the list of what is typed now, not the one before', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    // The list for "@" alone shows first.
    type(input, 'Compare @');
    await until(() => options().length > 0);
    expect(options()[0]!.textContent).not.toContain('deploy.md');
    // Regression: Enter before the list for "dep" came chose the first file of the list for "".
    type(input, 'Compare @dep');
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(useAiUiStore.getState().draft).toBe('Compare @dep');
    expect(useAiUiStore.getState().mentions).toEqual([]);
    await until(() => options()[0]?.textContent?.includes('deploy.md') ?? false);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(useAiUiStore.getState().draft).toBe(`Compare @${DEPLOY} `);
    // Regression: "Nothing matches" for "depx" let Enter send the half-typed "@dep" as the message.
    type(input, 'Compare @depx');
    await until(() => /Nothing matches/.test(screen.queryByTestId('chat-mentions')?.textContent ?? ''));
    type(input, 'Compare @dep');
    expect(screen.getByTestId('chat-mentions').textContent).not.toContain('Nothing matches “dep”');
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await act(async () => fireEvent.keyDown(input, { key: 'Tab' }));
    expect(useAiUiStore.getState().draft).toBe('Compare @dep');
    expect(s.mock.ai.requests).toHaveLength(0);
    await until(() => options().length > 0);
  });

  it('after Esc a new @ where the closed one was opens the list again', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, '@');
    await screen.findByTestId('chat-mentions');
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }));
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    // Regression: deleted and typed again at the same place, the @ never opened the list.
    type(input, '');
    type(input, '@');
    await screen.findByTestId('chat-mentions');
    // The same after selecting everything and typing a new mention over it.
    type(input, '@foo');
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }));
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    input.setSelectionRange(0, input.value.length);
    fireEvent.click(input);
    type(input, '@bar');
    await screen.findByTestId('chat-mentions');
    // A # typed in place of the closed @ opens it too.
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }));
    type(input, '#pip');
    await screen.findByTestId('chat-mentions');
    expect(s.mock.ai.requests).toHaveLength(0);
  });

  it('a mention chosen in front of a space leaves the list closed, and Enter then sends', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    const TESTING = '@docs/guides/testing.md';
    // Typed between the two spaces of "Compare  and summarize".
    fireEvent.change(input, { target: { value: 'Compare @tes and summarize', selectionStart: 12, selectionEnd: 12 } });
    await until(() => options()[0]?.textContent?.includes('testing.md') ?? false);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    const chosen = `Compare ${TESTING} and summarize`;
    expect(useAiUiStore.getState().draft).toBe(chosen);
    expect(input.selectionStart).toBe(8 + TESTING.length);
    // Regression: the chosen path opened the list again as a new query, and Enter chose it again instead of sending.
    await act(() => new Promise((r) => setTimeout(r, 120)));
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    // Back at the mention after the caret was elsewhere, the list opens for it; choosing it again changes nothing …
    input.setSelectionRange(0, 0);
    fireEvent.click(input);
    input.setSelectionRange(8 + TESTING.length, 8 + TESTING.length);
    fireEvent.click(input);
    await until(() => options()[0]?.textContent?.includes('testing.md') ?? false);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(useAiUiStore.getState().draft).toBe(chosen);
    expect(screen.queryByTestId('chat-mentions')).toBeNull();
    // … and the next keystroke's caret stays where it is (regression: it jumped back to the end of the mention).
    const at = 8 + TESTING.length + 1;
    fireEvent.change(input, { target: { value: `Compare ${TESTING}, and summarize`, selectionStart: at, selectionEnd: at } });
    expect(input.selectionStart).toBe(at);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await until(() => s.mock.ai.requests.length > 0);
    expect(JSON.stringify(s.mock.ai.requests[0]!.messages.at(-1))).toContain('<added-context>');
  });

  it('a mention removed from the text is not sent', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, '@glossa');
    await until(() => (screen.queryByTestId('chat-mentions')?.querySelectorAll('[data-testid="chat-mention"]').length ?? 0) > 0);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(useAiUiStore.getState().mentions).toHaveLength(1);
    type(input, 'Never mind');
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await until(() => s.mock.ai.requests.length > 0);
    expect(JSON.stringify(s.mock.ai.requests[0]!.messages.at(-1))).not.toContain('<added-context>');
    expect(useAiUiStore.getState().mentions).toEqual([]);
  });

  /** Chooses `#Pipeline` in "What runs in #pip", writes each of `edits` into the message box and sends it. */
  async function sentAfterEdits(edits: readonly string[]): Promise<string> {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, 'What runs in #pip');
    await until(() => options()[0]?.textContent?.includes('Pipeline') ?? false);
    await act(async () => fireEvent.keyDown(input, { key: 'Tab' }));
    expect(useAiUiStore.getState().draft).toBe('What runs in #Pipeline ');
    for (const text of edits) type(input, text);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await until(() => s.mock.ai.requests.length > 0);
    return JSON.stringify(s.mock.ai.requests[0]!.messages.at(-1));
  }

  it('a chosen section goes with the message after it was moved with cut and paste', async () => {
    // Regression: the store forgot the mention while its token was out of the text, and the message went without it.
    const sent = await sentAfterEdits(['What runs in ', '#Pipeline What runs in ', '#Pipeline: what runs in it?']);
    expect(sent).toContain('the section \\"Pipeline\\"');
  });

  it('a chosen section goes with the message after it was deleted and brought back with Undo', async () => {
    // Backspace over the selected mention, then Ctrl+Z, which reaches the message box as a change too.
    const sent = await sentAfterEdits(['What runs in ', 'What runs in #Pipeline ']);
    expect(sent).toContain('the section \\"Pipeline\\"');
  });

  it('a mention chosen again with the same token replaces one whose token left the text', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    const pipeline = { kind: 'section', token: '#Pipeline', path: DEPLOY, heading: 'Pipeline', line: 9 } as const;
    const other = { ...pipeline, path: 'docs/guides/testing.md', line: 3 };
    type(input, 'Explain #Pipeline ');
    act(() => useAiUiStore.getState().addMention(pipeline));
    // Deleted, and the heading of the same name on another page chosen for what was typed after the #, even when that
    // was the whole heading.
    type(input, 'Explain #Pipeline');
    act(() => useAiUiStore.getState().addMention(other, { replacing: { from: 8, to: 17 } }));
    type(input, 'Explain #Pipeline ');
    expect(useAiUiStore.getState().mentions).toEqual([other]);
    // While the first one's token is still elsewhere in the message, both stay.
    type(input, '#Pipeline and #Pipe');
    act(() => useAiUiStore.getState().addMention(pipeline, { replacing: { from: 14, to: 19 } }));
    expect(useAiUiStore.getState().mentions).toEqual([other, pipeline]);
  });

  it('a chosen section at the start goes with the message after words are typed in front of it', async () => {
    const s = renderChat();
    await onPage(s);
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    type(input, '#pip');
    await until(() => options()[0]?.textContent?.includes('Pipeline') ?? false);
    await act(async () => fireEvent.keyDown(input, { key: 'Tab' }));
    expect(useAiUiStore.getState().draft).toBe('#Pipeline ');
    type(input, '#Pipeline what runs here?');
    // One key at a time at the start: after the "E" the mention is not a whole one for a moment.
    let text = '#Pipeline what runs here?';
    [...'Explain '].forEach((ch, i) => {
      text = `${text.slice(0, i)}${ch}${text.slice(i)}`;
      fireEvent.change(input, { target: { value: text, selectionStart: i + 1, selectionEnd: i + 1 } });
    });
    expect(useAiUiStore.getState().draft).toBe('Explain #Pipeline what runs here?');
    // Regression: the store forgot the mention at the "E", and the message went out without the section.
    expect(useAiUiStore.getState().mentions.map((m) => m.token)).toEqual(['#Pipeline']);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await until(() => s.mock.ai.requests.length > 0);
    const blocks = JSON.stringify(s.mock.ai.requests[0]!.messages.at(-1));
    expect(blocks).toContain('<added-context>');
    expect(blocks).toContain('the section \\"Pipeline\\"');
  });

  it('shows the selections added to a message under it', async () => {
    const s = renderChat();
    await onPage(s);
    const text = await s.pages.markdown(DEPLOY);
    const from = text.indexOf('This guide');
    await act(() => s.ai.addContext({ path: DEPLOY, from, to: from + 10 }));
    act(() => s.ai.send('Explain this'));
    const attached = await screen.findByRole('list', { name: 'Added to this message' });
    expect(attached.textContent).toMatch(/deploy\.md:\d+/);
  });

  describe('a message sent just before another chat or repository opens (FR-AI-34)', () => {
    const MENTION = { token: `@${DEPLOY}`, kind: 'file', path: DEPLOY as RelPath } as const;
    const MSG = `Explain @${DEPLOY} please`;
    const draft = () => useAiUiStore.getState().draft;
    const userTexts = (s: MockAppServices) => s.ai.chat.get().entries.flatMap((e) => (e.kind === 'user' ? [e.text] : []));

    /** Page reads wait until the test lets them go: the message gathers its context (its mention, the page) meanwhile. */
    function holdReads(s: MockAppServices): () => void {
      const pages = s.pages as { markdown: MockAppServices['pages']['markdown'] };
      const markdown = pages.markdown;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      pages.markdown = async (path) => {
        await gate;
        return markdown(path);
      };
      return () => {
        pages.markdown = markdown;
        release();
      };
    }

    /**
     * Writes `text` with the mention of deploy.md in it (the caret at the start, out of the mention) and sends it with
     * Enter: the message box empties.
     */
    async function sendWithMention(text: string) {
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: text, selectionStart: 0, selectionEnd: 0 } });
      act(() => useAiUiStore.getState().addMention(MENTION));
      await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
      expect(draft()).toBe('');
    }

    async function answered(s: MockAppServices, n: number) {
      await until(() => s.ai.chat.get().status === 'idle' && s.ai.chat.get().entries.filter((e) => e.kind === 'assistant').length >= n);
    }

    it('comes back into the message box with its mentions after New conversation and a chat from Chat history, never into those chats', async () => {
      // Regression: the message box was emptied on Enter and the message was not sent, kept or shown anywhere.
      const s = renderChat();
      await onPage(s);
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
      type(input, 'First question');
      await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
      await answered(s, 1);
      let requests = s.mock.ai.requests.length;

      // New conversation: it comes back in front of what was typed since.
      let release = holdReads(s);
      await sendWithMention(MSG);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New conversation' })));
      type(screen.getByTestId('chat-input') as HTMLTextAreaElement, 'And the rollback?');
      await act(async () => release());
      await until(() => draft() !== 'And the rollback?');
      expect(draft()).toBe(`${MSG}\n\nAnd the rollback?`);
      expect(useAiUiStore.getState().mentions).toEqual([MENTION]);
      expect(s.mock.ai.requests).toHaveLength(requests);
      expect(userTexts(s)).toEqual([]);
      // Sent again, it goes into the new chat with its mention.
      await act(async () => fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter' }));
      await answered(s, 1);
      expect(userTexts(s)).toEqual([`${MSG}\n\nAnd the rollback?`]);
      expect(JSON.stringify(s.mock.ai.requests[requests]!.messages.at(-1))).toContain('<added-context>');
      requests = s.mock.ai.requests.length;

      // A chat from Chat history: the message box is not on screen while the list is; it takes the message once it is.
      release = holdReads(s);
      await sendWithMention(MSG);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Chat history' })));
      const earlier = within(screen.getByRole('navigation', { name: 'Earlier chats' }));
      await act(async () => fireEvent.click(earlier.getByRole('button', { name: /^First question/ })));
      await until(() => userTexts(s).includes('First question'));
      await act(async () => release());
      await until(() => draft() === MSG);
      expect(useAiUiStore.getState().mentions).toEqual([MENTION]);
      expect(s.mock.ai.requests).toHaveLength(requests);
      expect(userTexts(s)).toEqual(['First question']);
    });

    it('comes back into the message box of the repository opened meanwhile, without being sent there; Enter sends it', async () => {
      const s = renderChat();
      await onPage(s);
      const release = holdReads(s);
      // It ends with its mention: the caret at the end must not open the mention list again.
      const ending = `Explain @${DEPLOY}`;
      await sendWithMention(ending);
      const a = s.repositories.current.get()!;
      s.mock.ai.store.set('repo/repo-b/ai', { chat: 'edit', mcp: 'off' });
      act(() =>
        (s.repositories.current as ValueStore<CurrentRepository | null>).set({
          ...a,
          id: 'repo-b',
          displayName: 'acme/other',
          absPath: '/home/maria/src/other',
        }),
      );
      await chatReady(s);
      await act(async () => release());
      await until(() => draft() === ending);
      expect(useAiUiStore.getState().mentions).toEqual([MENTION]);
      expect(s.mock.ai.requests).toHaveLength(0);
      expect(userTexts(s)).toEqual([]);
      // A click at its end, right after the mention, leaves the mention list closed, as after choosing the mention.
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
      input.setSelectionRange(ending.length, ending.length);
      fireEvent.click(input);
      await act(() => new Promise((r) => setTimeout(r, 120)));
      expect(screen.queryByTestId('chat-mentions')).toBeNull();
      // Only the user sends it there.
      await act(async () => fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter' }));
      await answered(s, 1);
      expect(userTexts(s)).toEqual([ending]);
    });

    it('comes back with its caret at the end in the diagram editor’s chat, over the page’s chat, so Enter sends it', async () => {
      // Regression: with the diagram editor open over a page with the chat open, the page's chat under it (mounted first)
      // took the message back and moved only its own hidden caret. The diagram editor's message box kept the caret it had
      // before, inside the mention that came back, so the mention list opened there and took the next Enter.
      const s = renderChat({
        variant: 'diagram',
        wrap: (panel) => (
          <>
            <div aria-hidden="true">
              <ChatPanel />
            </div>
            {panel}
          </>
        ),
      });
      await onPage(s);
      const ending = `Explain @${DEPLOY}`;
      const diagramInput = () => document.getElementById('chat-input-diagram') as HTMLTextAreaElement;
      const diagramChat = () => within(diagramInput().closest<HTMLElement>('[data-testid="chat-panel"]')!);
      /** Sends `ending` from the diagram editor's chat while the page reads wait; the message box empties. */
      async function sendHeld(): Promise<() => void> {
        const release = holdReads(s);
        fireEvent.change(diagramInput(), { target: { value: ending, selectionStart: 0, selectionEnd: 0 } });
        act(() => useAiUiStore.getState().addMention(MENTION));
        await act(async () => fireEvent.keyDown(diagramInput(), { key: 'Enter' }));
        expect(draft()).toBe('');
        return release;
      }
      /** A click at the end of the message that came back leaves the mention list closed; Enter sends it into the chat. */
      async function sentWithEnter(answers: number, texts: readonly string[]) {
        const input = diagramInput();
        input.setSelectionRange(ending.length, ending.length);
        fireEvent.click(input);
        await act(() => new Promise((r) => setTimeout(r, 120)));
        expect(diagramChat().queryByTestId('chat-mentions')).toBeNull();
        await act(async () => fireEvent.keyDown(diagramInput(), { key: 'Enter' }));
        await answered(s, answers);
        expect(draft()).toBe('');
        expect(userTexts(s)).toEqual(texts);
      }

      // New conversation.
      let release = await sendHeld();
      await act(async () => fireEvent.click(diagramChat().getByRole('button', { name: 'New conversation' })));
      await act(async () => release());
      await until(() => draft() === ending);
      expect(s.mock.ai.requests).toHaveLength(0);
      await sentWithEnter(1, [ending]);

      // A chat from Chat history (both message boxes show again together when it opens), the reads let go after it opened
      // and while the list was still on screen.
      const earlier = s.ai.chat.get().id;
      const openEarlier = async () => {
        const list = within(screen.getByRole('navigation', { name: 'Earlier chats' }));
        await act(async () => fireEvent.click(list.getByRole('button', { name: /^Explain / })));
        await until(() => s.ai.chat.get().id === earlier && !!document.getElementById('chat-input-diagram'));
      };
      for (const [n, releaseFirst] of [
        [2, false],
        [3, true],
      ] as const) {
        await act(async () => fireEvent.click(diagramChat().getByRole('button', { name: 'New conversation' })));
        release = await sendHeld();
        if (releaseFirst) await act(async () => fireEvent.click(diagramChat().getByRole('button', { name: 'New conversation' })));
        await act(async () => fireEvent.click(diagramChat().getByRole('button', { name: 'Chat history' })));
        if (releaseFirst) {
          await act(async () => release());
          await until(() => s.ai.unsent.get().length > 0);
          await openEarlier();
        } else {
          await openEarlier();
          await act(async () => release());
        }
        await until(() => draft() === ending);
        expect(s.mock.ai.requests).toHaveLength(n - 1);
        await sentWithEnter(
          n,
          Array.from({ length: n }, () => ending),
        );
      }
    });

    it('keeps the mention list closed at its end in a message box that shows only after it came back, so Enter sends it', async () => {
      // Regression: only the message boxes on screen when it came back kept the list of the mention at its end closed.
      // The page's chat mounted again for another page (or the chat reopened), or the diagram editor's chat opened
      // afterwards, opened the list on a click at the end, and the first Enter chose the mention again instead of sending.
      let show: (o: { readonly page: number; readonly diagram: boolean }) => void = () => {};
      function Boxes() {
        const [o, setO] = useState<{ readonly page: number; readonly diagram: boolean }>({ page: 0, diagram: false });
        useEffect(() => {
          show = setO;
        }, []);
        return (
          <>
            <div aria-hidden={o.diagram ? 'true' : undefined}>
              <ChatPanel key={o.page} />
            </div>
            {o.diagram ? <ChatPanel variant="diagram" /> : null}
          </>
        );
      }
      const s = renderChat({ wrap: () => <Boxes /> });
      await onPage(s);
      const ending = `Explain @${DEPLOY}`;
      /** Sends `ending` while the page reads wait, then New conversation: it comes back into the draft. */
      async function cameBack() {
        const release = holdReads(s);
        await sendWithMention(ending);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New conversation' })));
        await act(async () => release());
        await until(() => draft() === ending);
      }
      /** A click at the end of `input` leaves the mention list closed; Enter sends it (request number `requests`). */
      async function sentWithEnter(input: () => HTMLTextAreaElement, requests: number) {
        input().setSelectionRange(ending.length, ending.length);
        fireEvent.click(input());
        await act(() => new Promise((r) => setTimeout(r, 120)));
        expect(within(input().closest<HTMLElement>('[data-testid="chat-panel"]')!).queryByTestId('chat-mentions')).toBeNull();
        await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
        await answered(s, 1);
        expect(draft()).toBe('');
        expect(s.mock.ai.requests).toHaveLength(requests);
      }

      // Another page opened: the page's chat mounts again.
      await cameBack();
      act(() => show({ page: 1, diagram: false }));
      await sentWithEnter(() => document.getElementById('chat-input-page') as HTMLTextAreaElement, 1);

      // The diagram editor opened over the page after it came back.
      await cameBack();
      act(() => show({ page: 1, diagram: true }));
      await sentWithEnter(() => document.getElementById('chat-input-diagram') as HTMLTextAreaElement, 2);
      expect(userTexts(s)).toEqual([ending]);
    });

    it('opens the mention list again when the mention at its end is edited, so Enter chooses from it instead of sending', async () => {
      // Regression: the list of the mention at the end of a message that came back stayed closed for every edit of that
      // mention, in the message box on screen and in one that showed later; Enter then sent the half-typed mention
      // without the file it named.
      let remount: () => void = () => {};
      function Boxes() {
        const [page, setPage] = useState(0);
        useEffect(() => {
          remount = () => setPage((p) => p + 1);
        }, []);
        return <ChatPanel key={page} />;
      }
      const s = renderChat({ wrap: () => <Boxes /> });
      await onPage(s);
      const ending = `Explain @${DEPLOY}`;
      const input = () => screen.getByTestId('chat-input') as HTMLTextAreaElement;
      for (const remounted of [false, true]) {
        const release = holdReads(s);
        await sendWithMention(ending);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New conversation' })));
        await act(async () => release());
        await until(() => draft() === ending);
        if (remounted) act(() => remount());
        // A click at the end leaves it closed, as after choosing the mention …
        input().setSelectionRange(ending.length, ending.length);
        fireEvent.click(input());
        await act(() => new Promise((r) => setTimeout(r, 120)));
        expect(screen.queryByTestId('chat-mentions')).toBeNull();
        // … but the mention edited (its file name taken back, another typed) opens it for what is typed now.
        type(input(), 'Explain @docs/guides/');
        type(input(), 'Explain @docs/guides/tes');
        await until(() => options()[0]?.textContent?.includes('testing.md') ?? false);
        await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
        expect(draft()).toBe('Explain @docs/guides/testing.md ');
        expect(mentionsInText(draft(), useAiUiStore.getState().mentions).map((m) => m.token)).toEqual(['@docs/guides/testing.md']);
        expect(s.mock.ai.requests).toHaveLength(0);
        type(input(), '');
      }
    });
  });
});

describe('the conversation follows its end (FR-AI-30)', () => {
  afterEach(() => {
    cleanup();
    services?.dispose();
    services = null;
  });

  it('keeps following when the end moves away by itself, and stops once the user scrolls up', async () => {
    const s = renderChat();
    await chatReady(s);
    const log = screen.getByRole('log', { name: 'Conversation' });
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 200 });
    // An answer's blocks render taller than estimated: the end moves away without the user scrolling.
    log.scrollTop = 100;
    fireEvent.scroll(log);
    await act(async () => s.ai.setChatMode('ask'));
    expect(log.scrollTop).toBe(1000);
    // The user scrolls up to read: the log stays where they are.
    fireEvent.wheel(log, { deltaY: -300 });
    log.scrollTop = 100;
    fireEvent.scroll(log);
    await act(async () => s.ai.setChatMode('edit'));
    expect(log.scrollTop).toBe(100);
  });

  it('stops following while the user holds the scroll bar, also when the drag starts more than a second after the press', async () => {
    const s = renderChat();
    await chatReady(s);
    const log = screen.getByRole('log', { name: 'Conversation' });
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 200 });
    const real = performance.now.bind(performance);
    let skew = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
    try {
      await act(async () => s.ai.setChatMode('ask'));
      expect(log.scrollTop).toBe(1000);
      // The scroll bar's thumb is pressed at the end and held for a while before the drag moves it up.
      fireEvent.pointerDown(log, { button: 0, pointerId: 1 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 1 });
      skew += 2000;
      log.scrollTop = 100;
      fireEvent.scroll(log);
      // Regression: the next streamed piece pulled the log back to the end under the held thumb.
      await act(async () => s.ai.setChatMode('edit'));
      expect(log.scrollTop).toBe(100);
      // Let go at the end: it follows again, and a scroll the user did not make (a block rendering taller) keeps it.
      log.scrollTop = 790;
      fireEvent.scroll(log);
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      skew += 2000;
      log.scrollTop = 500;
      fireEvent.scroll(log);
      await act(async () => s.ai.setChatMode('ask'));
      expect(log.scrollTop).toBe(1000);
      // Chromium sends no pointerup after a scroll bar drag: the next move without a button down ends the hold.
      fireEvent.pointerDown(log, { button: 0, pointerId: 2 });
      fireEvent.pointerMove(window, { buttons: 0, pointerId: 2 });
      skew += 2000;
      log.scrollTop = 500;
      fireEvent.scroll(log);
      await act(async () => s.ai.setChatMode('edit'));
      expect(log.scrollTop).toBe(1000);
    } finally {
      clock.mockRestore();
    }
  });
});
