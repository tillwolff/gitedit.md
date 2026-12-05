import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSelectionPopover } from '../src/ai/AgentSelection';
import { useAgentCommand } from '../src/ai/entry';
import { useAiUiStore } from '../src/ai/store';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import { commands, installKeyboardShortcuts } from '../src/shell/commands';

/**
 * "Agent" on a selection (FR-AI-32, AiAskSelection board): its "Ask in the chat" row adds the selection to the chat as
 * a tag (FR-AI-44), and the shortcut the row shows (Ctrl L, AI-E4) does the same while the popover is open.
 */
const DEPLOY = 'docs/guides/deploy.md';
let services: MockAppServices | null = null;
let keys: { dispose(): void } | null = null;

afterEach(() => {
  keys?.dispose();
  keys = null;
  cleanup();
  services?.dispose();
  services = null;
  useAiUiStore.setState({ chatOpen: false, panel: 'log', ask: null });
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

/** The page as PageScreen mounts it: Ctrl L for the chat, and the popover. */
function Page() {
  useAgentCommand();
  return <AgentSelectionPopover />;
}

/** The popover open on "This guide" of deploy.md, with the window's keyboard shortcuts installed. */
async function openPopover() {
  services = createMockServices({ startWithRepository: true, latencyMs: 0, ai: { key: true, chat: 'edit' } });
  const s = services;
  await until(() => s.ai.availability.get().chat === 'ready');
  keys = installKeyboardShortcuts(window, s.app.info.os, commands);
  const text = await s.pages.markdown(DEPLOY);
  const from = text.indexOf('This guide');
  render(
    <ServicesProvider services={s}>
      <Page />
    </ServicesProvider>,
  );
  act(() => useAiUiStore.getState().setAsk({ path: DEPLOY, from, to: from + 10, rect: null }));
  await screen.findByRole('dialog', { name: 'Agent: rewrite the selection' });
  const mod = s.app.info.os === 'mac' ? { metaKey: true } : { ctrlKey: true };
  const ctrlL = () => act(() => void fireEvent.keyDown(document.activeElement ?? document.body, { key: 'l', code: 'KeyL', ...mod }));
  return { s, text, from, ctrlL };
}

describe('Agent on a selection: Ask in the chat (FR-AI-32, FR-AI-44)', () => {
  it('the shortcut the row shows adds the selection as a tag and opens the chat, like the row', async () => {
    const { s, text, from, ctrlL } = await openPopover();
    const row = screen.getByRole('button', { name: /Ask in the chat/ });
    expect(row.querySelector('.ge-agent-pop__shortcut')!.textContent).toMatch(/L$/);
    // Regression: Ctrl L only opened the chat (behind the popover, which stayed open) and the selection was not added.
    await ctrlL();
    expect(useAiUiStore.getState().ask).toBeNull();
    expect(useAiUiStore.getState().chatOpen).toBe(true);
    await until(() => s.ai.context.get().some((c) => c.kind === 'added'));
    const added = s.ai.context.get().find((c) => c.kind === 'added')!;
    expect(added.label).toBe(`deploy.md:${text.slice(0, from).split('\n').length}`);
    expect(screen.queryByRole('dialog')).toBeNull();
    // Without the popover, Ctrl L is the chat's own shortcut again: it adds nothing.
    await ctrlL();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(s.ai.context.get().filter((c) => c.kind === 'added')).toHaveLength(1);
  });

  it('while a rewrite runs, the shortcut does not stop it', async () => {
    const { s, ctrlL } = await openPopover();
    let finish: () => void = () => {};
    const held = vi.spyOn(s.ai, 'rewrite').mockImplementation(() => new Promise<void>((r) => (finish = r)));
    await act(async () => fireEvent.click(screen.getByTestId('agent-shorter')));
    await screen.findByText('Shorter…');
    const signal = held.mock.calls[0]![1]?.signal;
    await ctrlL();
    // The row (and its shortcut) is not there while the rewrite runs: it keeps going, and nothing is added.
    expect(signal?.aborted).toBe(false);
    expect(useAiUiStore.getState().ask).not.toBeNull();
    expect(s.ai.context.get().some((c) => c.kind === 'added')).toBe(false);
    await act(async () => finish());
    await until(() => useAiUiStore.getState().ask === null);
    held.mockRestore();
  });
});
