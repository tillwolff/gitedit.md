import { useEffect, useState } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, DialogFooter, Icon, Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger, Modal, withHint } from '@gitedit/ui';
import { navigate } from '../router';
import { useObservable, useServices } from '../services/context';
import type { AiAccess, AiMcpApprovalRequest, AiMcpClientView } from '../services/types';
import './ai.css';

/**
 * The user's AI tools in the app (FR-AI-36, FR-AI-37; AiMcpApprove board, StatusBar board "Controlled by"): the
 * approval dialog shown the first time a tool connects to a repository, and the status bar entry while tools are
 * connected, with its menu (who, what it may do, since when, how many files it changed; Disconnect; AI activity; AI
 * settings).
 */

/** What a connected tool may do, in the menu's words. */
export function accessDescription(access: AiAccess): string {
  return access === 'edit' ? 'Reads and edits the docs' : access === 'read' ? 'Reads the docs' : 'No access';
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "Controlled by Claude Code" (one tool) or "Controlled by 2 AI tools". */
export function controlledLabel(clients: readonly AiMcpClientView[]): string {
  const first = clients[0];
  return clients.length === 1 && first ? `Controlled by ${first.name}` : `Controlled by ${clients.length} AI tools`;
}

/** The status bar entry: shown while at least one AI tool is connected to the open repository. */
export function McpStatusEntry() {
  const services = useServices();
  const mcp = useObservable(services.ai.mcp);
  const availability = useObservable(services.ai.availability);
  const repo = useObservable(services.repositories.current);
  const connected = mcp.clients.filter((c) => c.connected);
  if (!availability.enabled || connected.length === 0) return null;
  const label = controlledLabel(connected);
  return (
    <MenuTrigger>
      {withHint(
        <AriaButton
          className="ge-sbar__btn ge-sbar__mcp"
          aria-label={`GitEdit is ${label.charAt(0).toLowerCase()}${label.slice(1)}. Show connected AI tools`}
          data-testid="mcp-entry"
        >
          <Icon name="plug" size={13} strokeWidth={1.9} />
          <span>{label}</span>
        </AriaButton>,
        'Press to see which AI tools are connected to this repository',
        'top',
      )}
      <Menu
        aria-label="Connected AI tools"
        density="context"
        width={320}
        iconSize={14}
        iconStrokeWidth={1.9}
        placement="top end"
        className="ge-ai-mcp-menu"
        onAction={(key) => {
          const k = String(key);
          if (k.startsWith('disconnect:')) void services.ai.disconnect(k.slice('disconnect:'.length));
          else if (k === 'activity') navigate({ screen: 'settings', section: 'ai', dialog: 'ai-activity', tab: 'mcp' });
          else if (k === 'settings') navigate({ screen: 'settings', section: 'ai', tab: 'mcp' });
        }}
      >
        <MenuSection title={`${repo?.displayName ?? 'This repository'} controlled by:`}>
          {connected.map((c) => (
            <MenuItem
              key={c.name}
              id={`disconnect:${c.name}`}
              textValue={`Disconnect ${c.name}`}
              aria-label={`Disconnect ${c.name}`}
              description={[
                accessDescription(availability.mcpAccess),
                c.connectedAt ? `since ${timeOf(c.connectedAt)}` : null,
                `${c.changes} ${c.changes === 1 ? 'change' : 'changes'}`,
              ]
                .filter(Boolean)
                .join(' · ')}
              meta={<span className="ge-ai-mcp-menu__disconnect">Disconnect</span>}
            >
              {c.name}
            </MenuItem>
          ))}
        </MenuSection>
        <MenuSeparator />
        <MenuItem id="activity" icon="activity">
          AI activity
        </MenuItem>
        <MenuItem id="settings" icon="settings">
          AI settings
        </MenuItem>
      </Menu>
    </MenuTrigger>
  );
}

/** "Allow <tool> to work in <repository>?" (AiMcpApprove board): shown over any screen while a tool waits. */
export function McpApprovalHost() {
  const services = useServices();
  const mcp = useObservable(services.ai.mcp);
  const pending = mcp.pending;
  return pending ? <McpApprovalDialog key={pending.id} request={pending} /> : null;
}

function McpApprovalDialog({ request }: { readonly request: AiMcpApprovalRequest }) {
  const services = useServices();
  const [busy, setBusy] = useState(false);
  const answer = (allow: boolean) => {
    if (busy) return;
    setBusy(true);
    services.ai.answerApproval(request.id, allow).finally(() => setBusy(false));
  };
  // Closing the dialog any other way (Escape) is "Don't allow".
  useEffect(() => () => setBusy(false), []);
  return (
    <Modal
      isOpen
      role="alertdialog"
      width={480}
      top={200}
      isDismissable={false}
      onOpenChange={(open) => (open ? null : answer(false))}
      aria-label={`Allow ${request.client} to work in ${request.repository}?`}
      className="ge-ai-approve"
    >
      <div className="ge-ai-approve__head">
        <span className="ge-ai-approve__icon" aria-hidden="true">
          <Icon name="plug" size={18} strokeWidth={1.9} />
        </span>
        <h2 className="ge-ai-approve__title">
          Allow {request.client} to work in <span className="ge-ai-approve__repo">{request.repository}</span>?
        </h2>
      </div>
      <div className="ge-ai-approve__body">
        <p>An AI tool on this computer wants to connect to GitEdit. With what you allowed for this repository, it can:</p>
        <ul className="ge-ai-approve__list">
          <li>
            <Icon name="eye" size={15} strokeWidth={1.9} />
            <span>Read the pages, Checks results and what you have on screen.</span>
          </li>
          {request.access === 'edit' ? (
            <li>
              <Icon name="pencil" size={15} strokeWidth={1.9} />
              <span>
                Change pages, diagrams and assets in the docs. Its edits are written at once and marked with its name, and you see them in Changes before you
                commit.
              </span>
            </li>
          ) : null}
        </ul>
        <p className="ge-ai-approve__fine">
          It can’t commit or push. “{request.client}” is the name the tool gives itself. You can disconnect it from the status bar and remove it in Settings ›
          AI.
        </p>
        <Button
          variant="link"
          className="ge-ai-approve__settings"
          hint="Press to open the settings of your AI tools"
          onPress={() => navigate({ screen: 'settings', section: 'ai', tab: 'mcp' })}
        >
          Change what AI tools may do
        </Button>
      </div>
      <DialogFooter>
        <Button size={36} isDisabled={busy} onPress={() => answer(false)} data-testid="mcp-deny">
          Don’t allow
        </Button>
        <Button size={36} variant="primary" isDisabled={busy} onPress={() => answer(true)} autoFocus data-testid="mcp-allow">
          Allow
        </Button>
      </DialogFooter>
    </Modal>
  );
}
