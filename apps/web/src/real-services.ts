import { trustedWorkerUrl, webRepoFolder, webRepoHost } from '@gitedit/app';
import { composeRealServices, type RealServicesComposition } from '@gitedit/app/services/real';
import { createPageParser, spawnParseWorker } from '@gitedit/app/workers/parse';
import type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from '@gitedit/app/workers/api';
import { GitEditError, isAllowedExternalUrl, type OsId } from '@gitedit/platform';
import { localFoldersSupported } from '@gitedit/platform-web';
import { createRpc, fromWorker, transfer, type DomPortLike } from '@gitedit/rpc';
import { deferWorkers } from './lazy-workers';
import { LOCAL_FOLDER_LABEL, localFolderAccess, withLocalPermission } from './local-folders';
import { createWebDocuments } from './documents';
import type { RepoWorker } from './repo/client';
import { localFolderIdOf } from './repo/paths';
import { repoAssetUrl } from './repo-assets';
import { SANDBOX_ORIGIN, sandboxDeps } from './sandbox';
import type { WebShell } from './web-shell';
import workspaceWorkerUrl from './workers/workspace.worker.ts?worker&url';
import markdownWorkerUrl from './workers/markdown.worker.ts?worker&url';
import checksWorkerUrl from './workers/checks.worker.ts?worker&url';

/** What the web app can do (`app.info.capabilities`): clone, but no native dialogs, windows, hooks, host paths or trash. */
export const WEB_CAPABILITIES = {
  nativeFolderDialog: false,
  clone: true,
  revealInFileManager: false,
  multipleWindows: false,
  gitHooks: false,
  hostPaths: false,
  trash: false,
} as const;

/** The system the browser runs on, for shortcuts (`Ctrl` or `⌘`). */
export function osOf(nav: { readonly userAgent: string; readonly platform?: string }): OsId {
  const s = `${nav.platform ?? ''} ${nav.userAgent}`;
  if (/Mac|iPhone|iPad/i.test(s)) return 'mac';
  if (/Win/i.test(s)) return 'win';
  if (/Linux|X11|CrOS/i.test(s)) return 'linux';
  return 'other';
}

/** The in-browser git (`vite.config.ts` `define`: `isomorphic-git <version>`). */
declare const __GITEDIT_GIT_ENGINE__: string;

/**
 * The real services in a browser tab (the web plan's phase 2, D-60): the shared app's `composeRealServices` over the
 * tab's repo worker (`repo/`: OPFS, IndexedDB, git over the relay) as its host, and the web app's workers
 * (`workers/`: workspace, markdown, checks); the workspace and checks workers get a port of their own to the repo
 * worker, so file bytes never cross this thread. Those three start when they are first used, which is when a
 * repository opens: the start page runs only the repo worker (`lazy-workers.ts`, F58). Repository images load from `/repo-asset/…` (`repo-assets.ts`).
 *
 * Folders of the computer open through the browser's picker where it has one (`localFolderAccess`); print and export
 * go through the browser's print dialog and downloads (`documents.ts`). What the browser has no part in: other native
 * dialogs, the file manager, windows, a git program, updates of an installed app (the service worker's "Reload to
 * update" is `app.web`) and AI. Sign-ins live in the repo worker (`repo/accounts.ts`): the page sees account states only.
 */
export function startRealServices(o: {
  readonly repo: RepoWorker;
  readonly web: WebShell;
  readonly version: string;
  /** Called once the workspace, markdown and checks workers start (the first repository opens). */
  readonly onWorkersStart?: () => void;
}): RealServicesComposition {
  const local = localFolderAccess({ share: (folder) => o.repo.shareLocalFolder(folder) });
  const host = withLocalPermission(o.repo.connect(), local.allow);
  const start = (url: string, name: string) => fromWorker(new Worker(trustedWorkerUrl(url), { type: 'module', name }) as unknown as DomPortLike);
  // F58: the workers start on their first use (opening a repository), not with the start page (`lazy-workers.ts`).
  const deferred = deferWorkers(
    ['workspace', 'markdown', 'checks'],
    () => {
      const workers = {
        workspace: createRpc<WorkspaceWorkerApi, Record<string, never>, WorkspaceWorkerEvents>(
          start(workspaceWorkerUrl, 'workspace'),
          {},
          { name: 'page->workspace-worker' },
        ),
        markdown: createRpc<MarkdownWorkerApi>(start(markdownWorkerUrl, 'markdown'), {}, { name: 'page->markdown-worker' }),
        checks: createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(start(checksWorkerUrl, 'checks'), {}, { name: 'page->checks-worker' }),
      };
      const ws = o.repo.port();
      const ck = o.repo.port();
      const ready = Promise.all([workers.workspace.remote.attachHost(transfer(ws, [ws])), workers.checks.remote.attachHost(transfer(ck, [ck]))]).then(() => {});
      return { workers, ready };
    },
    o.onWorkersStart ? { onStart: o.onWorkersStart } : {},
  );
  return composeRealServices({
    os: osOf(navigator),
    capabilities: WEB_CAPABILITIES,
    version: o.version,
    shell: 'web',
    web: o.web,
    // Help / About: the browser, and the git this app runs in it instead of a git program.
    versions: [
      { name: 'Browser', version: navigator.userAgent },
      { name: 'Git', version: __GITEDIT_GIT_ENGINE__ },
    ],
    dialogs: {
      // "Open local folder…" (Chromium only): the browser's folder picker.
      pickFolder: async () => (o.web.localFolders && localFoldersSupported() ? local.pick() : null),
      pickFiles: async () => [],
    },
    external: {
      async open(url) {
        if (!isAllowedExternalUrl(url)) throw new GitEditError('PERMISSION_DENIED', 'Only web and email links open outside the app.', { details: { url } });
        window.open(url, '_blank', 'noopener,noreferrer');
      },
      async revealInFileManager() {
        throw new GitEditError('UNSUPPORTED', 'The web app keeps repositories in the browser, not in a folder you can show.');
      },
    },
    host,
    // No `ready`: the stand-ins' calls wait for the host ports themselves, so the start page's calls start nothing.
    workers: deferred.workers,
    // Pages are checked in a parse worker of this tab (started on first use) before it parses them or the markdown
    // worker does (R3-15, #186).
    pages: createPageParser({ spawn: spawnParseWorker }),
    accounts: o.repo.accounts(),
    // The web app's folders are its own (`/repos/<host>+<owner>+<name>`): rows show the git host instead.
    displayPath: (absPath) => webRepoHost(absPath) ?? (localFolderIdOf(absPath) !== null ? LOCAL_FOLDER_LABEL : absPath),
    cloneDestination: (url) => webRepoFolder(url) ?? '',
    // Repository images from the service worker, which asks this page (`serve-assets.ts`).
    assetUrl: repoAssetUrl,
    // Mermaid, the Word and PowerPoint viewer and draw.io on the sandbox origin (`sandbox.ts`), as on desktop.
    ...sandboxDeps(SANDBOX_ORIGIN, navigator.userAgent),
    clipboard: { writeText: (text) => navigator.clipboard.writeText(text) },
    // Print and export (F57): the browser's print dialog (also for PDFs) and HTML as a download.
    documents: createWebDocuments(),
  });
}
