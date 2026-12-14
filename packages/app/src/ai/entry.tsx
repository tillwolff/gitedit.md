import { useEffect, useRef } from 'react';
import { IconButton } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { AiAvailability } from '../services/types';
import { useCommand } from '../shell/CommandLayer';
import { formatChord } from '../shell/commands';
import { DesktopInvitePopover } from '../web/DesktopInvite';
import { agentInviteReachable, useAgentInviteStore } from '../web/invites';
import { toggleChat, useAiUiStore } from './store';

/**
 * Entry points of the chat (FR-AI-30, AI-E4). There is no navigation rail: the chat icon in the page header (next to
 * page history, pressed while the panel is open), "Agent" in the page menu, "Agent" on a selection and Ctrl L. They
 * show once the chat may read the repository (access Read or Edit) and never while "Use AI features" is off (FR-AI-9).
 */
export function agentShown(a: AiAvailability): boolean {
  return a.enabled && a.chatAccess !== 'off';
}

/** The page header's chat button (AiChat board); in the web app it opens the desktop app's invitation (WebEditor board). */
export function AgentHeaderButton() {
  const services = useServices();
  if (services.app.info.shell === 'web') return <WebAgentButton />;
  return <DesktopAgentButton />;
}

function DesktopAgentButton() {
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

/** The web app has no agent: the button and Ctrl L show where it is (WebDesktopInvite `ai`). */
function WebAgentButton() {
  const services = useServices();
  const anchor = useRef<HTMLSpanElement>(null);
  const open = useAgentInviteStore((s) => s.open);
  const setOpen = useAgentInviteStore((s) => s.setOpen);
  const setAnchor = useAgentInviteStore((s) => s.setAnchor);
  const chord = formatChord(services.app.info.os, 'Mod+L');
  // Ctrl L opens the invitation only while this button is there; leaving the page closes it.
  useEffect(() => {
    setAnchor(anchor.current);
    return () => setAnchor(null);
  }, [setAnchor]);
  return (
    <>
      <span ref={anchor} className="ge-invite-anchor">
        <IconButton
          icon="chat"
          label="Agent"
          hint={`Press to see where the agent is (${chord})`}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="agent-button"
          onPress={() => setOpen(!open)}
        />
      </span>
      <DesktopInvitePopover feature="ai" triggerRef={anchor} isOpen={open} onOpenChange={setOpen} />
    </>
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
    enabled: () => (services.app.info.shell === 'web' ? agentInviteReachable() : agentShown(services.ai.availability.get())),
    run: () => {
      if (services.app.info.shell === 'web') {
        const invite = useAgentInviteStore.getState();
        invite.setOpen(!invite.open);
        return;
      }
      toggleChat({ fromKeyboard: true, messageBox: services.ai.availability.get().chat === 'ready' });
    },
  });
}
