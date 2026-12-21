/**
 * dev:web entry: the renderer in a plain browser with the mock AppServices (no Electron, no host).
 * URL options: `?repo=1` starts with acme/platform open; `?latency=0` removes the artificial delay; `?merge-assets=1`
 * lets the merge bring images too (one clean, one conflicted); `?drafts=1` starts with recovery drafts an earlier
 * version kept (D-28, D-36);
 * `?worktrees=1` adds two branches checked out in other worktrees; `?files=1` adds the Q3 review page with sample files
 * of every previewed kind (PDF, Word, Excel, PowerPoint, CSV, SVG, JSON, ZIP; D-40), most of them changed;
 * `?frame=1` draws the desktop window buttons (Windows / Linux frame) in the page header; `?problems=1` starts with
 * the Problems board (D-33): its problem pages, a finished all-pages run and the Problems panel open;
 * `?git=chosen|chosen-unusable|too-old|missing` starts Settings > Git in that state (default: found automatically);
 * `?updates=downloading|ready|error|not-installed|password|beta|store` starts Settings > Updates (and the status bar) in
 * that state (default: up to date; `beta`: GitEdit.md Beta with a newer beta downloaded, D-41; `store`: a Microsoft Store
 * copy, D-53);
 * `?checks-files=1` starts with the repository's `.gitedit/checks.json` and project dictionary (`=broken`: a
 * `checks.json` with problems) for Settings > Checks; `?write-delay=<ms>` sets how long after the last change an open
 * page is written (D-36; default 300 ms); `?write-latency=<ms>` makes each of those writes take that long, a slow disk
 * (default: `?latency`, so `?latency=2000` slows the writes too);
 * `?ai=edit|read` turns the chat on for acme/platform with a stored API key and a scripted provider (FR-AI-08..43;
 * `&mcp=edit|read` also lets "Claude Code" connect; `&ai-key=0` starts without a key; `&ai-accounts=copilot,codex` starts
 * signed in to GitHub Copilot and Codex, D-42; `&ai-claude=missing|signed-out|signed-in` turns the Claude plan on with
 * Claude Code not installed, not signed in or signed in, D-58). `__gitedit.ai` drives the mock
 * provider and MCP client (`connectClient('Claude Code')`, `failNext('offline')`); `&ai-demo=<state>` plays one AI
 * board state after start (`dev/aiDemo.ts`: `edit`, `limit`, `error-auth`, `history`, `image`, `mcp-approve`, …);
 * `?disk-demo=overlap|again|follow-up` plays a state of the Two versions window on the deploy page (`dev/diskDemo.ts`, D-37);
 * `?unused=1` adds five images, diagrams and files no page links to (FR-ASSET-09, the Unused files report);
 * `?too-complex=1` adds a page nested deeper than the Markdown parser reads (R3-15: Read shows its text, Edit its source);
 * `?web=1` runs the app as the web app does (apps/web: no AI, Git or Updates settings; desktop invitations), with
 * `&web-demo=1` its demo banner, `&web-update=1` "Reload to update", `&web-first=1` a first visit (no repositories),
 * `&web-remove-fails=1` removing a repository from the browser fails (WebRemoveRepo's error), `&web-remove-stash=1` its warning
 * also names set-aside changes (WebRemoveRepo work="stash"),
 * `&web-local=1` a Chromium browser that opens folders of the computer ("Open local folder…", experimental),
 * `&web-invite=ai` the agent's invitation open, `&web-read-only=1` the repository read-only as the web app shows it (no
 * write actions), `&web-left-out=1` two files the clone left out as too large for the browser (WebLeftOut) and
 * `&web-not-run=hooks|signing|both` the commit form of a local folder, whose hooks and signing do not run (D-61);
 * `#/gallery` lists every designed screen state.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/index';
import { DRAWIO_VERSION } from '@gitedit/drawio';
import { ValueStore } from '@gitedit/platform';
import { createMockServices, type MockGitProgramSeed, type MockUpdateSeed } from '../src/services/mock/index';
import type { WebShellService } from '../src/services/types';
import { useAgentInviteStore } from '../src/web/invites';
import { playAiDemo, type AiDemo } from './aiDemo';
import { playDiskDemo, type DiskDemo } from './diskDemo';
import '../src/styles/app.css';

const params = new URLSearchParams(location.search);
const GIT_SEEDS: readonly MockGitProgramSeed[] = ['found', 'chosen', 'chosen-unusable', 'too-old', 'missing'];
const UPDATE_SEEDS: readonly MockUpdateSeed[] = ['up-to-date', 'downloading', 'ready', 'error', 'not-installed', 'password', 'beta', 'blocked', 'store'];
const CHECKS_FILE_SEEDS: ReadonlyMap<string | null, 'valid' | 'broken'> = new Map([
  ['1', 'valid'],
  ['broken', 'broken'],
]);
const AI_ACCESS = new Set(['off', 'read', 'edit']);
const CLAUDE_STATES = new Set(['missing', 'signed-out', 'signed-in']);
const web: WebShellService | null =
  params.get('web') === '1'
    ? (() => {
        const updateReady = new ValueStore(params.get('web-update') === '1');
        const withoutParam = (name: string) => {
          const next = new URLSearchParams(location.search);
          next.delete(name);
          return `${location.pathname}?${next}${location.hash}`;
        };
        return {
          demo: params.get('web-demo') === '1',
          localFolders: params.get('web-local') === '1',
          startOverDemo: () => {
            globalThis.sessionStorage?.clear();
            location.reload();
          },
          leaveDemo: () => location.assign(withoutParam('web-demo')),
          openDemo: () => {
            const next = new URLSearchParams(location.search);
            next.set('web-demo', '1');
            next.set('repo', '1');
            location.assign(`${location.pathname}?${next}`);
          },
          updateReady,
          reloadToUpdate: () => location.replace(withoutParam('web-update')),
        };
      })()
    : null;
const aiParam = params.get('ai');
const mcpParam = params.get('mcp');
const services = createMockServices({
  latencyMs: Number(params.get('latency') ?? 60),
  startWithRepository: params.get('repo') === '1',
  mergeAssets: params.get('merge-assets') === '1',
  sampleFiles: params.get('files') === '1',
  // The Word and PowerPoint viewer (D-40), served by vite.web.config.ts (`?office-viewer=0`: their simple views).
  ...(params.get('office-viewer') === '0' ? {} : { officeViewerUrl: '/__office/index.html' }),
  worktrees: params.get('worktrees') === '1',
  windowFrame: params.get('frame') === '1',
  // D-28, D-36: start with recovery drafts an "earlier version" kept (the Recover unsaved changes dialog).
  seedDrafts: params.get('drafts') === '1',
  // ... and one diagram draft (`overview.drawio.svg`, shown as pictures when draw.io is served).
  seedDiagramDrafts: params.get('drafts') === '1',
  // FR-CHECK-*: the Problems board's pages and a finished run of every check.
  seedProblems: params.get('problems') === '1',
  // FR-ASSET-09: more files no page links to, for the Unused files report.
  seedUnusedFiles: params.get('unused') === '1',
  // Settings > Git: the git program the mock host reports.
  ...(GIT_SEEDS.includes(params.get('git') as MockGitProgramSeed) ? { gitProgram: params.get('git') as MockGitProgramSeed } : {}),
  // Settings > Updates and the status bar's "Update to …" (D-35).
  ...(UPDATE_SEEDS.includes(params.get('updates') as MockUpdateSeed) ? { updates: params.get('updates') as MockUpdateSeed } : {}),
  // Settings > Checks: the repository's checks.json and project dictionary (`broken`: checks.json with problems).
  ...(CHECKS_FILE_SEEDS.has(params.get('checks-files')) ? { seedChecksFiles: CHECKS_FILE_SEEDS.get(params.get('checks-files'))! } : {}),
  // D-36: how long after the last change an open page is written to the mock disk (`?write-delay=60000` lets e2e specs
  // keep edits unwritten on purpose).
  ...(params.get('write-delay') ? { writeDelayMs: Number(params.get('write-delay')) } : {}),
  // D-36: a slow disk (old hardware, another program writing a lot): each write of an open page takes this long.
  writeLatencyMs: Number(params.get('write-latency') ?? params.get('latency') ?? 60),
  // NFR-05: those drafts survive a reload of the tab until they are restored or discarded.
  draftStorage: globalThis.sessionStorage ?? null,
  // The draw.io webapp served by vite.web.config.ts (FR-DIO-01; fetch it once with `pnpm --filter @gitedit/drawio run fetch`).
  // On the app's own origin its frame shares this page's main thread (no `drawioIsolated`), so the editor warms up on the
  // first hover or focus of "Edit diagram", never on idle (D-30).
  drawioBase: `/__drawio/${DRAWIO_VERSION}/`,
  // The web app (apps/web) and its demo and update states.
  ...(web
    ? {
        web,
        webFirstVisit: params.get('web-first') === '1',
        webRemoveFails: params.get('web-remove-fails') === '1',
        webRemoveStash: params.get('web-remove-stash') === '1',
      }
    : {}),
  // The web app's read-only repositories (D-60) and the files a clone left out (WebLeftOut).
  ...(params.get('web-read-only') === '1' ? { readOnly: true } : {}),
  ...(params.get('web-left-out') === '1' ? { leftOut: ['docs/media/launch-video.mp4', 'docs/img/office-scan.png'] } : {}),
  ...(params.get('too-complex') === '1' ? { seedTooComplex: true } : {}),
  // A local folder's commit form: the repository's hooks and signing do not run in the browser (D-61).
  ...(['hooks', 'signing', 'both'].includes(params.get('web-not-run') ?? '')
    ? { notRun: { hooks: params.get('web-not-run') !== 'signing', signing: params.get('web-not-run') !== 'hooks' } }
    : {}),
  // AI: the chat (and MCP clients) on for acme/platform, with a scripted provider.
  ...(AI_ACCESS.has(aiParam ?? '') || AI_ACCESS.has(mcpParam ?? '')
    ? {
        ai: {
          key: params.get('ai-key') !== '0',
          signedIn: (params.get('ai-accounts') ?? '')
            .split(',')
            .filter((k): k is 'copilot' | 'codex' | 'claude' => k === 'copilot' || k === 'codex' || k === 'claude'),
          ...(CLAUDE_STATES.has(params.get('ai-claude') ?? '') ? { claude: params.get('ai-claude') as 'missing' | 'signed-out' | 'signed-in' } : {}),
          copilotToken: params.get('ai-copilot-token') === '1',
          ...(AI_ACCESS.has(aiParam ?? '') ? { chat: aiParam as 'off' | 'read' | 'edit' } : {}),
          ...(AI_ACCESS.has(mcpParam ?? '') ? { mcp: mcpParam as 'off' | 'read' | 'edit' } : {}),
        },
      }
    : {}),
});
(globalThis as { __gitedit?: unknown }).__gitedit = { services, ai: services.mock.ai };
// The Problems board shows the panel open (settings `problemsPanel`).
if (params.get('problems') === '1') void services.settings.update({ problemsPanel: { ...services.settings.value.get().problemsPanel, open: true } });

if (web && params.get('web-invite') === 'ai') useAgentInviteStore.getState().setOpen(true);

const aiDemo = params.get('ai-demo') as AiDemo | null;
if (aiDemo) void playAiDemo(services, aiDemo);
const diskDemo = params.get('disk-demo') as DiskDemo | null;
if (diskDemo) void playDiskDemo(services, diskDemo);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App services={services} />
  </StrictMode>,
);
