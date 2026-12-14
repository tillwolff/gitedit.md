import { create } from 'zustand';

/**
 * Where the desktop app has a feature the web app leaves out (WebDesktopInvite board): the agent (page header, Ctrl L),
 * the suggested commit message (Changes), the MCP server (Settings > AI) and the check of links to other websites
 * (Settings > Checks). The web app has no AI features: no prompt, key or page goes to an AI service from a browser.
 */
export type DesktopFeature = 'ai' | 'commit' | 'mcp' | 'links';

/** The website's downloads. */
export const DESKTOP_DOWNLOAD_URL = 'https://gitedit.md/#download';
/** What AI does in the desktop app (the website's AI page). */
export const AI_PAGE_URL = 'https://gitedit.md/ai';

export interface DesktopInviteCopy {
  readonly title: string;
  readonly body: string;
  readonly more: string;
  readonly moreUrl: string;
}

export const DESKTOP_INVITES: Readonly<Record<DesktopFeature, DesktopInviteCopy>> = {
  ai: {
    title: 'The agent works in the desktop app',
    body: 'It reads your whole wiki, edits pages beside you and marks every change. On the web, GitEdit.md sends nothing to AI services.',
    more: 'What AI can do',
    moreUrl: AI_PAGE_URL,
  },
  commit: {
    title: 'Suggested commit messages are in the desktop app',
    body: 'There, AI reads your changes and suggests a message you can edit. On the web, you write it yourself.',
    more: 'What AI can do',
    moreUrl: AI_PAGE_URL,
  },
  mcp: {
    title: 'Claude Code and Cursor connect in the desktop app',
    body: 'A web page can’t accept connections from tools on your computer. In the desktop app, they work with your pages through MCP.',
    more: 'How MCP works',
    moreUrl: `${AI_PAGE_URL}#mcp`,
  },
  links: {
    title: 'Links to other websites are checked in the desktop app',
    body: 'Browsers don’t let GitEdit.md open other websites. Links between your pages, images and diagrams are still checked here.',
    more: 'About checks',
    moreUrl: 'https://gitedit.md/#review',
  },
};

/**
 * The agent's invitation, opened by the page header's button and by Ctrl L (one at a time). `anchor` is that button
 * while it is mounted: Ctrl L opens the invitation only where the button can be seen (not behind a modal overlay such
 * as the diagram editor, whose shell is `inert`).
 */
export const useAgentInviteStore = create<{
  readonly open: boolean;
  readonly anchor: HTMLElement | null;
  setOpen(open: boolean): void;
  setAnchor(anchor: HTMLElement | null): void;
}>((set) => ({
  open: false,
  anchor: null,
  setOpen: (open) => set({ open }),
  setAnchor: (anchor) => set(anchor ? { anchor } : { anchor: null, open: false }),
}));

/** Whether Ctrl L may open (or close) the agent's invitation now. */
export function agentInviteReachable(): boolean {
  const { anchor, open } = useAgentInviteStore.getState();
  // Open, it closes again (its popover makes the page behind it inert).
  if (open) return true;
  return anchor !== null && anchor.isConnected && anchor.closest('[inert]') === null;
}
