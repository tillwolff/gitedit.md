import { IconButton } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { AiAvailability } from '../services/types';
import { useCommand } from '../shell/CommandLayer';
import { formatChord } from '../shell/commands';
import { toggleChat, useAiUiStore } from './store';

/**
 * Entry points of the chat (FR-AI-30, AI-E4). There is no navigation rail: the chat icon in the page header (next to
 * page history, pressed while the panel is open), "Agent" in the page menu, "Agent" on a selection and Ctrl L. They
 * show once the chat may read the repository (access Read or Edit) and never while "Use AI features" is off (FR-AI-9).
 */
export function agentShown(a: AiAvailability): boolean {
  return a.enabled && a.chatAccess !== 'off';
}

/** The page header's chat button (AiChat board). */
export function AgentHeaderButton() {
  const services = useServices();
  const availability = useObservable(services.ai.availability);
  const open = useAiUiStore((s) => s.chatOpen);
  if (!agentShown(availability)) return null;
  const chord = formatChord(services.app.info.os, 'Mod+L');
  return (
    <IconButton
      icon="chat"
      // A toggle keeps its name; `aria-pressed` says whether the agent is open.
      label="Agent"
      hint={open ? `Press to close the agent (${chord})` : `Press to open the agent about this page (${chord})`}
      pressed={open}
      aria-pressed={open}
      data-testid="agent-button"
      onPress={() => toggleChat({ messageBox: availability.chat === 'ready' })}
    />
  );
}

/**
 * Ctrl L (Cmd L on macOS): opens the agent with focus in its message box, moves focus there when it is open, or closes
 * it. While no provider is set up the agent shows no message box, so Ctrl L only opens and closes it. While "Agent" on
 * a selection is open, Ctrl L is its "Ask in the chat" instead (`AgentSelection.tsx`, FR-AI-44).
 */
export function useAgentCommand(): void {
  const services = useServices();
  useCommand({
    id: 'ai.agent',
    title: 'Agent',
    keys: ['Mod+L'],
    inEditable: true,
    enabled: () => agentShown(services.ai.availability.get()),
    run: () => toggleChat({ fromKeyboard: true, messageBox: services.ai.availability.get().chat === 'ready' }),
  });
}
