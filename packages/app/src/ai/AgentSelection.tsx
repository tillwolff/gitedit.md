import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button as AriaButton, Dialog } from 'react-aria-components';
import { isGitEditError } from '@gitedit/platform';
import type { EditorController } from '@gitedit/editor';
import { Icon, IconButton, Popover, Spinner, type IconName } from '@gitedit/ui';
import { useCommand } from '../shell/CommandLayer';
import { formatChord } from '../shell/commands';
import { describeError } from '../services/errors';
import { useObservable, useServices } from '../services/context';
import type { RewriteAction } from '../services/types';
import { agentShown } from './entry';
import { openChat, useAiUiStore, type AiAskState } from './store';
import './ai.css';

/**
 * The AI part of the page editor (FR-AI-32): "Agent" at the end of the selection toolbar opens
 * {@link AgentSelectionPopover}. The change marks (FR-AI-27, D-36) go into the editor with the page editor itself.
 */
export function useEditorAi(editor: EditorController | null, pagePath: string): void {
  const services = useServices();
  const availability = useObservable(services.ai.availability);
  const shown = agentShown(availability);

  useEffect(() => {
    if (!editor) return;
    editor.setSelectionActions(shown ? [{ id: 'agent', label: 'Agent', hint: 'Press to let the agent rewrite the selection', icon: 'chat', popup: true }] : []);
  }, [editor, shown]);

  useEffect(() => {
    if (!editor) return;
    return editor.events.subscribe((e) => {
      if (e.type !== 'selection-action' || e.id !== 'agent' || e.selection.from === e.selection.to) return;
      useAiUiStore.getState().setAsk({ path: pagePath, from: e.selection.from, to: e.selection.to, rect: e.rect });
    });
  }, [editor, pagePath]);

  // The popover belongs to this page: it closes when the page goes away.
  useEffect(() => () => useAiUiStore.getState().setAsk(null), [pagePath]);
}

const ACTIONS: readonly { readonly id: 'shorter' | 'clearer' | 'grammar'; readonly label: string; readonly icon: IconName }[] = [
  { id: 'shorter', label: 'Shorter', icon: 'text-shorter' },
  { id: 'clearer', label: 'Clearer', icon: 'check-circle-thin' },
  { id: 'grammar', label: 'Fix grammar', icon: 'pen-line' },
];

/** "Agent" on a selection (AiAskSelection board): the popover under the selection toolbar. */
export function AgentSelectionPopover() {
  const ask = useAiUiStore((s) => s.ask);
  return ask ? <AgentPopover key={`${ask.path}:${ask.from}:${ask.to}`} ask={ask} /> : null;
}

function AgentPopover({ ask }: { readonly ask: AiAskState }) {
  const services = useServices();
  const availability = useObservable(services.ai.availability);
  const anchor = useRef<HTMLSpanElement>(null);
  const [instruction, setInstruction] = useState('');
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const close = () => {
    abort.current?.abort();
    useAiUiStore.getState().setAsk(null);
  };
  useEffect(() => () => abort.current?.abort(), []);
  const canEdit = availability.chat === 'ready' && availability.chatAccess === 'edit';

  const run = (action: RewriteAction, label: string) => {
    if (running || !canEdit) return;
    const controller = new AbortController();
    abort.current = controller;
    setRunning(label);
    setError(null);
    services.ai
      .rewrite({ path: ask.path, from: ask.from, to: ask.to, action }, { signal: controller.signal })
      .then(() => {
        if (abort.current === controller) abort.current = null;
        useAiUiStore.getState().setAsk(null);
      })
      .catch((err: unknown) => {
        if (abort.current === controller) abort.current = null;
        setRunning(null);
        if (isGitEditError(err) && err.code === 'CANCELLED') return;
        setError(describeError(err).message);
      });
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = instruction.trim();
    if (text) run({ instruction: text }, 'Rewriting…');
  };
  // The selection goes into the chat as a tag (FR-AI-44), so the question is about it.
  const askInChat = () => {
    useAiUiStore.getState().setAsk(null);
    void services.ai.addContext({ path: ask.path, from: ask.from, to: ask.to }).catch(() => {});
    openChat();
  };
  // The row shows Ctrl L: while it is there, the chord does what the row does instead of only opening the chat (AI-E4).
  useCommand({
    id: 'ai.askInChat',
    title: 'Ask in the chat',
    keys: ['Mod+L'],
    priority: 1,
    inEditable: true,
    hidden: true,
    enabled: () => !running,
    run: askInChat,
  });
  const chord = formatChord(services.app.info.os, 'Mod+L');
  const r = ask.rect;

  return (
    <>
      <span ref={anchor} aria-hidden="true" className="ge-context-anchor" style={{ left: r?.left ?? 0, top: r?.bottom ?? 0 }} />
      <Popover
        isOpen
        triggerRef={anchor}
        placement="bottom start"
        offset={6}
        onOpenChange={(open) => (open ? undefined : close())}
        className="ge-agent-pop"
        isNonModal={false}
      >
        <Dialog aria-label="Agent: rewrite the selection" className="ge-agent-pop__dialog">
          {running ? (
            <div className="ge-agent-pop__status" role="status">
              <Spinner size={14} label="Rewriting the selection" />
              <span className="ge-grow">{running}</span>
              <AriaButton className="ge-agent-pop__stop" onPress={() => abort.current?.abort()}>
                Stop
              </AriaButton>
            </div>
          ) : (
            <>
              <div className="ge-agent-pop__actions" role="group" aria-label="Rewrite the selection">
                {ACTIONS.map((a) => (
                  <AriaButton
                    key={a.id}
                    className="ge-agent-pop__item"
                    isDisabled={!canEdit}
                    onPress={() => run(a.id, `${a.label}…`)}
                    data-testid={`agent-${a.id}`}
                    autoFocus={a.id === 'shorter'}
                  >
                    <Icon name={a.icon} size={15} strokeWidth={1.9} />
                    <span className="ge-grow">{a.label}</span>
                  </AriaButton>
                ))}
                <AriaButton className="ge-agent-pop__item" onPress={askInChat}>
                  <Icon name="chat" size={15} strokeWidth={1.9} />
                  <span className="ge-grow">Ask in the chat</span>
                  <span className="ge-agent-pop__shortcut">{chord}</span>
                </AriaButton>
              </div>
              {canEdit ? (
                <form className="ge-agent-pop__instruction" onSubmit={submit}>
                  <label htmlFor="ge-agent-instruction" className="ge-visually-hidden">
                    What should change?
                  </label>
                  <input
                    id="ge-agent-instruction"
                    placeholder="Or say what to change…"
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    autoComplete="off"
                  />
                  <IconButton
                    icon="arrow-up"
                    size={28}
                    appearance="inverse"
                    pressed={instruction.trim() !== ''}
                    label="Rewrite the selection"
                    hint="Press to rewrite the selection"
                    isDisabled={!instruction.trim()}
                    onPress={() => submit()}
                  />
                </form>
              ) : null}
            </>
          )}
          {error ? (
            <div className="ge-agent-pop__error" role="alert">
              {error}
            </div>
          ) : null}
          <div className="ge-agent-pop__note">
            {canEdit
              ? `Sends the selection and this page to ${availability.providerName}. The new text replaces the selection, marked, as one undo step.`
              : availability.chatAccess === 'read'
                ? 'The agent may only read this repository, so it can’t change the selection. Ask in the chat instead.'
                : 'Set up a provider in Settings › AI to let the agent rewrite text.'}
          </div>
        </Dialog>
      </Popover>
    </>
  );
}
