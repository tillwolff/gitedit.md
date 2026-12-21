import { useEffect, useState } from 'react';
import { Logo, SegmentedControl, TextLink } from '@gitedit/ui';
import { formatLocation, type Location } from '../router';
import { ChecksFooterStates } from '../checks/ChecksGallery';
import { GALLERY_SECTIONS, KitSheet } from './KitSheet';
import './gallery.css';

/**
 * `#/gallery`: the UI kit gallery (owner: ui). Every @gitedit/ui component in every variant and state, in the light
 * and the dark theme side by side (`data-theme` scopes the tokens), followed by links to every designed screen state
 * (the board list from canvas.json). `#/gallery?section=<id>` scrolls to a section. Open dev:web with `?repo=1` to
 * start with `acme/platform` open so the screen links work.
 */
const D = 'docs/guides/deploy.md';
export const DESIGNED_STATES: readonly {
  readonly board: string;
  readonly title: string;
  readonly location: Omit<Location, 'overlayParams'> & { overlayParams?: Record<string, string> };
  /** dev:web URL options the state needs (`repo=1&problems=1`): the link reloads the app with them. */
  readonly search?: string;
}[] = [
  { board: 'Welcome', title: 'Welcome · recent repositories', location: { route: { screen: 'welcome' }, overlay: null } },
  {
    board: 'Setup',
    title: 'Open repository · choose docs root',
    location: { route: { screen: 'setup', absPath: '/home/maria/src/platform-fresh' }, overlay: null },
  },
  { board: 'Main', title: 'Page · Read', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null } },
  { board: 'Edit', title: 'Page · WYSIWYG edit', location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null } },
  // D-37: typed while another program changed the same sentence (`dev/diskDemo.ts`).
  {
    board: 'TwoVersions',
    title: 'Page · two versions to choose from (changed on disk while typing)',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&disk-demo=overlap',
  },
  {
    board: 'TwoVersionsChangedAgain',
    title: 'Page · two versions, the file changed again meanwhile',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&disk-demo=again',
  },
  {
    board: 'TwoVersionsFollowUp',
    title: 'Page · two versions, follow-up after the file changed again',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&disk-demo=follow-up',
  },
  { board: 'Source', title: 'Page · Markdown source + preview', location: { route: { screen: 'page', path: D, mode: 'source' }, overlay: null } },
  // Not on a board (FR-GIT-03, FR-GIT-07): a page holding both versions between git's markers (the Problems fixture's
  // rollback page, dev:web `?problems=1`): Read and the split preview show the region as its lines, with a note.
  {
    board: 'ReadConflictMarkers',
    title: "Page · Read, both versions between git's markers",
    location: { route: { screen: 'page', path: 'docs/guides/rollback.md', mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&problems=1',
  },
  {
    board: 'SourceConflictMarkers',
    title: "Page · Markdown source + preview, both versions between git's markers",
    location: { route: { screen: 'page', path: 'docs/guides/rollback.md', mode: 'source' }, overlay: null },
    search: 'latency=0&repo=1&problems=1',
  },
  { board: 'PageMenu', title: 'Page menu · Source lives here', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'page-menu' } },
  { board: 'Folder', title: 'Plain folder index · context menu', location: { route: { screen: 'folder', path: 'docs/guides' }, overlay: null } },
  { board: 'QuickOpen', title: 'Quick open · Ctrl P', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'quick-open' } },
  {
    board: 'Search',
    title: 'Search page text · Ctrl Shift F',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'search', overlayParams: { q: 'roll back' } },
  },
  { board: 'Branch', title: 'Branch menu · from the status bar', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'branch-menu' } },
  { board: 'BranchPicker', title: 'Open branch · picker', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'branch-picker' } },
  {
    board: 'BranchDelete',
    title: 'Delete a branch · picker from the Branch menu',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'branch-picker', overlayParams: { from: 'menu', mode: 'delete' } },
  },
  { board: 'Changes', title: 'Changes · review and commit', location: { route: { screen: 'changes' }, overlay: null } },
  {
    board: 'Compare',
    title: 'Compare revisions · rendered + source diff',
    location: { route: { screen: 'compare', base: 'main', compare: 'docs/deploy-guide' }, overlay: null },
  },
  {
    board: 'CommitPicker',
    title: 'Choose branch and commit · picker',
    location: { route: { screen: 'compare', base: 'main', compare: 'docs/deploy-guide' }, overlay: 'commit-picker', overlayParams: { side: 'base' } },
  },
  { board: 'History', title: 'Page history · time travel', location: { route: { screen: 'history', path: D, sha: '7d3a1f2'.padEnd(40, 'f') }, overlay: null } },
  { board: 'MergeStart', title: 'Merge · choose branches', location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'merge-start' } },
  { board: 'Merge', title: 'Merge · resolve conflicts', location: { route: { screen: 'merge' }, overlay: null } },
  { board: 'Graph', title: 'Git graph · all branches', location: { route: { screen: 'graph' }, overlay: null } },
  {
    board: 'CommitDiff',
    title: 'Git graph · commit diff for one file',
    location: { route: { screen: 'commit', sha: '5b20d4e'.padEnd(40, 'f'), path: D }, overlay: null },
  },
  // Not on a board (FR-DIO-05): a click on a diagram in Read mode.
  {
    board: 'DiagramViewer',
    title: 'Diagram viewer · read-only, from a diagram in Read mode',
    location: {
      route: { screen: 'page', path: 'docs/architecture/README.md', mode: 'read' },
      overlay: 'diagram-view',
      overlayParams: { path: 'docs/architecture/diagrams/overview.drawio.svg' },
    },
  },
  // Not on a board (FR-ASSET-12..14, D-40): files that are not pages, read-only, and their diffs. They need dev:web with
  // `?repo=1&files=1` (the Q3 review page and its sample files); the merge state also `merge-assets=1`.
  ...(
    [
      ['FilePdf', 'File · PDF (pdf.js pages, selectable text, find, zoom)', 'q3-report.pdf'],
      ['FileWord', 'File · Word document (viewer frame, docx-preview)', 'summary.docx'],
      ['FileExcel', 'File · Excel workbook (sheet tabs)', 'budget.xlsx'],
      ['FileSlides', 'File · PowerPoint slides (viewer frame, pptx-renderer)', 'kickoff.pptx'],
      ['FileCsv', 'File · CSV table', 'costs.csv'],
      ['FileCode', 'File · code (JSON)', 'export.json'],
      ['FileNone', 'File · no preview (ZIP)', 'raw-data.zip'],
    ] as const
  ).map(([board, title, name]) => ({
    board,
    title,
    location: { route: { screen: 'file' as const, path: `docs/reports/q3-review.assets/${name}` }, overlay: null },
    search: 'latency=0&repo=1&files=1',
  })),
  {
    board: 'FileDiffTable',
    title: 'Changes · a workbook diff, rows aligned and changed cells marked',
    location: { route: { screen: 'changes', group: 'unstaged', path: 'docs/reports/q3-review.assets/budget.xlsx' }, overlay: null },
    search: 'latency=0&repo=1&files=1',
  },
  {
    board: 'FileDiffPdf',
    title: 'Changes · two versions of a PDF side by side',
    location: { route: { screen: 'changes', group: 'unstaged', path: 'docs/reports/q3-review.assets/q3-report.pdf' }, overlay: null },
    search: 'latency=0&repo=1&files=1',
  },
  {
    board: 'FileMerge',
    title: 'Merge · a workbook changed on both branches (start the merge from the status bar)',
    location: { route: { screen: 'merge', path: 'docs/reports/q3-review.assets/budget.xlsx' }, overlay: null },
    search: 'latency=0&repo=1&files=1&merge-assets=1',
  },
  // Not on a board (FR-ASSET-09): the files no page links to, from the repository menu or a folder's context menu.
  // dev:web `?unused=1` adds five of them to the deploy page's unused `pipeline.png`.
  {
    board: 'UnusedFiles',
    title: 'Unused files · report with bulk delete (repository menu)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'unused-files' },
    search: 'latency=0&repo=1&unused=1',
  },
  {
    board: 'UnusedFilesNone',
    title: 'Unused files · a folder whose files are all used',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'unused-files', overlayParams: { folder: 'docs/architecture' } },
    search: 'latency=0&repo=1',
  },
  // Not on a board (D-28, D-36: drafts that earlier versions kept). They need dev:web with `?repo=1&drafts=1`; without
  // them the empty state shows.
  {
    board: 'Recovery',
    title: 'Recover unsaved changes · drafts vs disk (?drafts=1)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: 'recovery' },
  },
  {
    board: 'RecoveryDiagram',
    title: 'Recover unsaved changes · diagram draft as pictures (?drafts=1; pictures need draw.io)',
    location: {
      route: { screen: 'page', path: D, mode: 'read' },
      overlay: 'recovery',
      overlayParams: { item: 'diagram:docs/architecture/diagrams/overview.drawio.svg' },
    },
  },
  // Checks (D-33). `problems=1`: the board's pages, a finished run of every check and the panel open; without it the
  // status bar offers "Run checks". Every footer state is drawn below the list (ChecksFooterStates).
  {
    board: 'Problems',
    title: 'Problems panel · grouped by page, filters, Autofix',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&problems=1',
  },
  {
    board: 'ProblemsFooter',
    title: 'Status bar · Run checks before the first run (menu: This page, All pages)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1',
  },
  // Settings board: each section, and the Spelling section's two dialogs. The Checks section shows the repository's
  // settings with a repository open (SettingsChecks, dev:web `?checks-files=1`) and its "Open a repository" note without
  // one (SettingsNoRepository).
  { board: 'Settings', title: 'Settings · Appearance', location: { route: { screen: 'settings', section: 'appearance' }, overlay: null } },
  { board: 'SettingsEditing', title: 'Settings · Pages and editing', location: { route: { screen: 'settings', section: 'editing' }, overlay: null } },
  { board: 'SettingsSpelling', title: 'Settings · Spelling', location: { route: { screen: 'settings', section: 'spelling' }, overlay: null } },
  {
    board: 'SettingsAddLanguage',
    title: 'Settings · Add a spelling language',
    location: { route: { screen: 'settings', section: 'spelling', dialog: 'add-language' }, overlay: null },
  },
  {
    board: 'SettingsWords',
    title: 'Settings · My dictionary (personal words)',
    location: { route: { screen: 'settings', section: 'spelling', dialog: 'words' }, overlay: null },
  },
  {
    board: 'SettingsChecks',
    title: 'Settings · Checks in this repository (its checks.json and project dictionary)',
    location: { route: { screen: 'settings', section: 'checks' }, overlay: null },
    search: 'latency=0&repo=1&checks-files=1',
  },
  // Not on the board: the repository's checks files missing ("Create file") and a checks.json with problems.
  {
    board: 'SettingsChecksNoFiles',
    title: 'Settings · Checks, files not created yet',
    location: { route: { screen: 'settings', section: 'checks' }, overlay: null },
    search: 'latency=0&repo=1',
  },
  {
    board: 'SettingsChecksProblems',
    title: 'Settings · Checks, problems in checks.json',
    location: { route: { screen: 'settings', section: 'checks' }, overlay: null },
    search: 'latency=0&repo=1&checks-files=broken',
  },
  {
    board: 'SettingsNoRepository',
    title: 'Settings · Checks without a repository',
    location: { route: { screen: 'settings', section: 'checks' }, overlay: null },
    search: 'latency=0',
  },
  { board: 'SettingsChanges', title: 'Settings · Changes and compare', location: { route: { screen: 'settings', section: 'changes' }, overlay: null } },
  { board: 'SettingsDiagrams', title: 'Settings · Diagrams', location: { route: { screen: 'settings', section: 'diagrams' }, overlay: null } },
  { board: 'SettingsGit', title: 'Settings · Git program', location: { route: { screen: 'settings', section: 'git' }, overlay: null } },
  // Not on the board: the other states of the Git section (dev:web `?git=`).
  {
    board: 'SettingsGitChosen',
    title: 'Settings · Git program chosen by you',
    location: { route: { screen: 'settings', section: 'git' }, overlay: null },
    search: 'latency=0&git=chosen',
  },
  {
    board: 'SettingsGitUnusable',
    title: 'Settings · Chosen git cannot be used',
    location: { route: { screen: 'settings', section: 'git' }, overlay: null },
    search: 'latency=0&git=chosen-unusable',
  },
  {
    board: 'SettingsGitTooOld',
    title: 'Settings · Git too old',
    location: { route: { screen: 'settings', section: 'git' }, overlay: null },
    search: 'latency=0&git=too-old',
  },
  {
    board: 'SettingsGitMissing',
    title: 'Settings · No git found',
    location: { route: { screen: 'settings', section: 'git' }, overlay: null },
    search: 'latency=0&git=missing',
  },
  { board: 'SettingsAccounts', title: 'Settings · Accounts', location: { route: { screen: 'settings', section: 'accounts' }, overlay: null } },
  // Not on a board: Settings > Updates and the status bar's "Update to …" (D-35; dev:web `?updates=`).
  { board: 'SettingsVersion', title: 'Settings · Version and release notes', location: { route: { screen: 'settings', section: 'version' }, overlay: null } },
  { board: 'SettingsUpdates', title: 'Settings · Updates · up to date', location: { route: { screen: 'settings', section: 'updates' }, overlay: null } },
  {
    board: 'SettingsUpdatesDownloading',
    title: 'Settings · Updates · downloading',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=downloading',
  },
  {
    board: 'SettingsUpdatesReady',
    title: 'Settings · Updates · ready to restart',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=ready',
  },
  {
    board: 'SettingsUpdatesError',
    title: 'Settings · Updates · check failed',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=error',
  },
  {
    board: 'SettingsUpdatesNotInstalled',
    title: 'Settings · Updates · cannot update itself',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=not-installed',
  },
  {
    board: 'SettingsUpdatesStore',
    title: 'Settings · Updates · from the Microsoft Store',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=store',
  },
  {
    board: 'SettingsUpdatesBeta',
    title: 'Settings · Updates · GitEdit.md Beta',
    location: { route: { screen: 'settings', section: 'updates' }, overlay: null },
    search: 'latency=0&updates=beta',
  },
  {
    board: 'StatusBarUpdate',
    title: 'Status bar · Update to 0.9.0',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&updates=ready',
  },
  { board: 'WelcomeUpdate', title: 'Welcome · Update to 0.9.0', location: { route: { screen: 'welcome' }, overlay: null }, search: 'latency=0&updates=ready' },
  {
    board: 'WelcomeGitMissing',
    title: 'Welcome · git is not installed',
    location: { route: { screen: 'welcome' }, overlay: null },
    search: 'latency=0&git=missing',
  },
  // AI (D-34): dev:web `?ai=edit` turns the chat on for acme/platform with a scripted provider, `&mcp=edit` lets AI
  // tools connect, and `&ai-demo=` plays the state once the app has rendered (`dev/aiDemo.ts`).
  {
    board: 'SettingsAI',
    title: 'Settings · AI, chat in GitEdit',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit',
  },
  {
    board: 'SettingsAIProviders',
    title: 'Settings · AI, several providers (Copilot signed in, Codex signing in)',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-accounts=copilot&ai-demo=signin-codex',
  },
  {
    board: 'SettingsAIClaude',
    title: 'Settings · AI, Claude plan: Claude Code on this computer is not signed in',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-claude=signed-out',
  },
  {
    board: 'SettingsAIClaudeMissing',
    title: 'Settings · AI, Claude plan: Claude Code is not installed',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-claude=missing',
  },
  {
    board: 'SettingsAIClaudeSignedIn',
    title: 'Settings · AI, Claude plan signed in through Claude Code (Max)',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-claude=signed-in',
  },
  {
    board: 'SettingsAICopilotToken',
    title: 'Settings · AI, GitHub Copilot with a GitHub token instead of the sign-in',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-copilot-token=1',
  },
  {
    board: 'SettingsAIModels',
    title: 'Settings · AI, the models of GitHub Copilot the chat offers (an outdated one off)',
    location: { route: { screen: 'settings', section: 'ai', tab: 'chat' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-accounts=copilot&ai-demo=choose-models',
  },
  {
    board: 'SettingsAIMcp',
    title: 'Settings · AI, your AI tools (MCP)',
    location: { route: { screen: 'settings', section: 'ai', tab: 'mcp' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&mcp=edit',
  },
  {
    board: 'SettingsAIOff',
    title: 'Settings · AI features off',
    location: { route: { screen: 'settings', section: 'ai' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=off',
  },
  {
    board: 'SettingsAIActivity',
    title: 'Settings · AI activity (after a chat edit)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=activity',
  },
  {
    board: 'AiChat',
    title: 'AI · the chat after an edit',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=edit',
  },
  {
    board: 'AiChatAsk',
    title: 'AI · Ask mode: the agent only reads',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=ask',
  },
  {
    board: 'AiChatModels',
    title: 'AI · models of Anthropic, GitHub Copilot and Codex',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-accounts=copilot,codex&ai-demo=models',
  },
  {
    board: 'AiChatEffort',
    title: 'AI · the efforts of a Codex model, Low to Ultra (each model keeps its own)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-accounts=codex&ai-demo=effort',
  },
  {
    board: 'AiChatWide',
    title: 'AI · the chat dragged wider',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=wide',
  },
  {
    board: 'AiSourceMarks',
    title: 'AI · marks in Markdown source',
    location: { route: { screen: 'page', path: D, mode: 'source' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=edit',
  },
  {
    board: 'AiChatLimit',
    title: 'AI · stopped after 25 tool calls',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=limit',
  },
  {
    board: 'AiChatErrorKey',
    title: 'AI · the key was not accepted',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=error-auth',
  },
  {
    board: 'AiChatErrorOffline',
    title: 'AI · no connection',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=error-offline',
  },
  {
    board: 'AiChatErrorLong',
    title: 'AI · conversation too long',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=error-too-long',
  },
  {
    board: 'AiChatBusy',
    title: 'AI · provider busy, trying again',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=busy',
  },
  {
    board: 'AiChatHistory',
    title: 'AI · earlier chats',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=history',
  },
  {
    board: 'AiRemoteImage',
    title: 'AI · a remote image the chat added waits',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&ai-demo=image',
  },
  {
    board: 'AiCommitSuggest',
    title: 'AI · Suggest a commit message',
    location: { route: { screen: 'changes' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit',
  },
  {
    board: 'AiMcpApprove',
    title: 'AI · allow an AI tool',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&mcp=edit&ai-demo=mcp-approve',
  },
  {
    board: 'AiMcpEdit',
    title: 'AI · an edit from Claude Code, status bar menu',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&ai=edit&mcp=edit&ai-demo=mcp-edit',
  },
  {
    board: 'AiDiagramLive',
    title: 'AI · the chat beside the diagram editor (needs draw.io)',
    location: {
      route: { screen: 'page', path: 'docs/architecture/README.md', mode: 'edit' },
      overlay: 'diagram',
      overlayParams: { path: 'docs/architecture/diagrams/overview.drawio.svg' },
    },
    search: 'latency=0&repo=1&ai=edit&ai-demo=open',
  },
  {
    board: 'WebStart',
    title: 'Web · start page in Chrome or Edge, with Open local folder… (dev:web &web-first=1: a first visit, with the demo)',
    location: { route: { screen: 'welcome' }, overlay: null },
    search: 'latency=0&web=1&web-local=1',
  },
  {
    board: 'WebLocalNotRun',
    title: 'Web · Local folder · commits skip git hooks and signing',
    location: { route: { screen: 'changes' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-not-run=both',
  },
  {
    board: 'WebRemoveRepo',
    title: 'Web · Remove a repository from this browser, with work only here (a row’s trash button on the start page)',
    location: { route: { screen: 'welcome', dialog: 'remove-repository', repo: 'repo-acme-platform' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebRemoveRepoNoWork',
    title: 'Web · Remove a repository from this browser, everything pushed',
    location: { route: { screen: 'welcome', dialog: 'remove-repository', repo: 'repo-acme-design-system' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebRemoveRepoStash',
    title: 'Web · Remove a repository from this browser, with set-aside changes among the work only here (work="stash")',
    location: { route: { screen: 'welcome', dialog: 'remove-repository', repo: 'repo-acme-platform' }, overlay: null },
    search: 'latency=0&web=1&web-remove-stash=1',
  },
  {
    board: 'WebRemoveRepoError',
    title: 'Web · Remove a repository from this browser, when the storage fails (press Remove)',
    location: { route: { screen: 'welcome', dialog: 'remove-repository', repo: 'repo-acme-platform' }, overlay: null },
    search: 'latency=0&web=1&web-remove-fails=1',
  },
  {
    board: 'WebOpenRepo',
    title: 'Web · Open repository (a public repository by its HTTPS address)',
    location: { route: { screen: 'welcome', dialog: 'open-repository' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebSignIn',
    title: 'Web · Sign in to your git host (GitHub by code; the mock confirms the code after a few seconds)',
    location: { route: { screen: 'welcome', dialog: 'sign-in' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebSignInToken',
    title: 'Web · Sign in with a token (GitLab.com; `bad-token` is refused)',
    location: { route: { screen: 'welcome', dialog: 'sign-in', host: 'gitlab' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebHowItWorks',
    title: 'Web · How this works',
    location: { route: { screen: 'welcome', dialog: 'how-it-works' }, overlay: null },
    search: 'latency=0&web=1',
  },
  {
    board: 'WebEditorDemo',
    title: 'Web · the demo repository',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-demo=1',
  },
  {
    board: 'PageTooComplexRead',
    title: 'Page · too complex for the Markdown parser, in Read (its text as written)',
    location: { route: { screen: 'page', path: 'docs/runbooks/nested-quotes.md', mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&too-complex=1',
  },
  {
    board: 'PageTooComplexEdit',
    title: 'Page · too complex for the Markdown parser, in Edit (its Markdown source only)',
    location: { route: { screen: 'page', path: 'docs/runbooks/nested-quotes.md', mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&too-complex=1',
  },
  {
    board: 'WebEditorUpdate',
    title: 'Web · Reload to update',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-update=1',
  },
  {
    board: 'WebDesktopInvite',
    title: 'Web · the agent is in the desktop app (also: Suggest in Changes, "Why not here?" in Settings > Checks)',
    location: { route: { screen: 'page', path: D, mode: 'edit' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-invite=ai',
  },
  {
    board: 'WebReadOnly',
    title: 'Web · a repository read-only in the browser (no write actions in the tree, page menu and folder page)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-read-only=1',
  },
  {
    board: 'WebLeftOut',
    title: 'Web · files too large for the browser (the tree card; press it for the list)',
    location: { route: { screen: 'page', path: D, mode: 'read' }, overlay: null },
    search: 'latency=0&repo=1&web=1&web-read-only=1&web-left-out=1',
  },
  {
    board: 'WebSettingsAI',
    title: 'Web · Settings > AI',
    location: { route: { screen: 'settings', section: 'ai' }, overlay: null },
    search: 'latency=0&repo=1&web=1',
  },
];

type ThemeView = 'both' | 'light' | 'dark';

export function GalleryScreen({ section }: { readonly section?: string }) {
  const [view, setView] = useState<ThemeView>('both');
  useEffect(() => {
    if (!section) return;
    const id = section === 'screens' ? 'gallery-screens' : `gallery-light-${section}`;
    (document.getElementById(id) ?? document.getElementById(`gallery-dark-${section}`))?.scrollIntoView({ block: 'start' });
  }, [section]);
  return (
    <div data-testid="screen-gallery" className="gx-root">
      <header className="gx-header">
        <Logo size={24} />
        <div className="gx-header__text">
          <h1 className="gx-title">UI kit gallery</h1>
          <p className="gx-lead">@gitedit/ui components in every variant and state. Black and white; colour only for diffs, git status, warnings and errors.</p>
        </div>
        <SegmentedControl<ThemeView>
          label="Theme"
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'both', label: 'Light and dark' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
        />
      </header>

      <nav aria-label="Gallery sections" className="gx-toc">
        {GALLERY_SECTIONS.map((s) => (
          <TextLink key={s.id} variant="plain" href={formatLocation({ route: { screen: 'gallery', section: s.id } })}>
            {s.title}
          </TextLink>
        ))}
        <TextLink variant="plain" href={formatLocation({ route: { screen: 'gallery', section: 'screens' } })}>
          Designed screens
        </TextLink>
      </nav>

      <div className={`gx-sheets gx-sheets--${view}`}>
        {view !== 'dark' ? (
          <div data-theme="light" className="gx-sheet" data-testid="gallery-light">
            <div className="gx-sheet__label">Light</div>
            <KitSheet theme="light" />
          </div>
        ) : null}
        {view !== 'light' ? (
          <div data-theme="dark" className="gx-sheet" data-testid="gallery-dark">
            <div className="gx-sheet__label">Dark (FR-UX-03)</div>
            <KitSheet theme="dark" />
          </div>
        ) : null}
      </div>

      <section id="gallery-screens" aria-labelledby="gallery-screens-title" className="gx-screens">
        <h2 id="gallery-screens-title" className="gx-h2">
          Designed screens
        </h2>
        <p className="gx-lead">Every board state has an address. Open dev:web with ?repo=1 so the repository screens load.</p>
        <ul className="gx-screen-list">
          {DESIGNED_STATES.map((s) => (
            <li key={s.board}>
              <a
                href={`${s.search ? `?${s.search}` : ''}${formatLocation({ route: s.location.route, overlay: s.location.overlay, overlayParams: s.location.overlayParams ?? {} })}`}
              >
                {s.board}
              </a>
              <span className="gx-muted"> · {s.title}</span>
            </li>
          ))}
        </ul>
      </section>
      <ChecksFooterStates />
    </div>
  );
}
