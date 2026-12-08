import { GitEditError } from '@gitedit/platform';
import type { AppServices } from '../types';
import type { AppHostClient } from '../../workers/host';
import { createRealContext, type RealContext } from './context';
import type { RealServicesDeps, RealServicesOverrides } from './deps';
import { createChecksService } from './checks';
import { createDiagramService } from './diagrams';
import { createPagesModule, type PagesModule } from './pages';
import { createRepositoryModule, type RepositoryModule } from './repositories';
import { createSearchService } from './search';
import { createAccountsService, createAppInfoService, createSettingsService, createSystemService, createTaskService } from './shell';
import { createGitModule, type GitModule } from './gitModule';
import { createWorkspaceService } from './workspace';
import { createFileService } from './files';
import { createAiService } from '../ai/service';
import { createRealAiEnvironment } from './ai';

/**
 * `@gitedit/app/services/real` — the production AppServices (IMPLEMENTATION 2.3, 2.6, 4). Composes:
 * - the workspace worker (`@gitedit/workspace` + `@gitedit/search` over host ports) → tree, config, structural
 *   edits, page I/O, drafts, quick open, link resolution;
 * - the markdown worker (`@gitedit/render`, `@gitedit/diff`) → page views, previews, time travel, diffs;
 * - diagrams (`diagrams.ts`): the draw.io webapp at `deps.drawioBase`, normalized saves in the workspace worker;
 * - the host on the main thread (inspection, init, clone, open/close, app data) and the shell (dialogs, external
 *   links, window, accounts) through {@link RealServicesDeps};
 * - git, compare and merge over the host's `Repo` calls and the markdown worker's diff and merge models
 *   (`gitModule.ts`: `gitState.ts`, `git.ts`, `gitBranches.ts`, `gitDiff.ts`, `history.ts`, `compare.ts`,
 *   `merge.ts`); {@link RealServicesOverrides} can replace each of them.
 * - checks (`checks.ts`, D-33): runs in the checks worker; problems follow open editors and the files, fixes go
 *   through the edit sessions or one undoable workspace edit.
 */
export function createRealServices(deps: RealServicesDeps, overrides: RealServicesOverrides = {}): AppServices {
  return composeRealServices(deps, overrides).services;
}

export interface RealServicesComposition {
  readonly services: AppServices;
  readonly ctx: RealContext;
  readonly pages: PagesModule;
  readonly repositories: RepositoryModule;
  readonly git: GitModule;
  /**
   * B3 (NFR-05): the shell restarted its host process after a crash. `host` is the new main-thread connection, not in
   * use yet: the repositories this window has open are opened on it first (same ids), so no call reaches the new host
   * for a repository it does not know. `attach` then puts the new connections in use (main thread and workers; the
   * workspace's watchers watch again and rescan). Last, the git state is read again and page writes that failed while
   * the host was gone are written.
   */
  reconnectHost(o: { readonly host: Pick<AppHostClient, 'remote'>; attach(): Promise<void> }): Promise<void>;
}

/** {@link createRealServices} plus its internals (tests and shells that need the context or the git core). */
export function composeRealServices(deps: RealServicesDeps, overrides: RealServicesOverrides = {}): RealServicesComposition {
  const ctx = createRealContext(deps);
  const app = createAppInfoService(ctx);
  const settings = createSettingsService(ctx, app.updates);
  const repositories = createRepositoryModule(ctx);
  const workspace = createWorkspaceService(ctx);
  const pages = createPagesModule(ctx);
  const diagrams = createDiagramService(ctx, workspace);
  const pageService: AppServices['pages'] = {
    ...pages.service,
    async restoreRevision(path: string, sha: string) {
      // FR-GIT-09: the restore is a planned WorkspaceEdit (preview, journal, undo; "Undo" toast via notifications). The
      // page may have had another name in that commit: its content is read there (the History walk, following renames)
      // and restored where the page is now.
      await ctx.ready();
      const { pathAtRevision } = await ctx.workspaceWorker.revision(path, sha);
      const plan = await workspace.plan({ kind: 'restoreRevision', path, rev: sha, ...(pathAtRevision !== path ? { fromPath: pathAtRevision } : {}) });
      return workspace.apply(plan.id);
    },
    async downloadImage(page, url, o = {}) {
      // F15: the host fetches the image (public websites only); it is stored like a picked file (asset strategy, undo).
      await ctx.ready();
      const image = await ctx.host.remote.downloadImage(url, o.signal);
      if (o.signal?.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
      const plan = await workspace.plan({
        kind: 'insertAsset',
        page,
        fileName: image.fileName,
        bytes: image.bytes,
        mime: image.mime,
        pasted: false,
        ...(o.alt !== undefined ? { alt: o.alt } : {}),
      });
      if (!plan.asset) {
        await workspace.discardPlan(plan.id).catch(() => {});
        throw new GitEditError('INTERNAL', `Could not add ${image.fileName} to the page.`);
      }
      const asset = plan.asset;
      await workspace.apply(plan.id);
      return { path: asset.path, link: asset.link };
    },
  };
  const gitModule = createGitModule(ctx, pages, pageService, overrides);
  const files = createFileService(ctx, pageService);
  const ai = createAiService(createRealAiEnvironment(ctx, { workspace, diagrams: diagrams.ai }));
  pages.setHeadSource(() => gitModule.git.state.get()?.headSha ?? null);
  pages.setConflictedSource(
    () => (gitModule.git.changes.get()?.groups.conflicted ?? []).map((e) => e.path),
    (listener) => gitModule.git.changes.subscribe(listener),
  );
  let disposed = false;
  const services: AppServices = {
    app,
    repositories: repositories.service,
    accounts: createAccountsService(ctx),
    settings,
    workspace,
    search: createSearchService(ctx),
    pages: pageService,
    diagrams,
    files,
    git: gitModule.git,
    compare: gitModule.compare,
    merge: gitModule.merge,
    checks: createChecksService(ctx, { pages, workspace, defaultBranch: () => gitModule.core.defaultBranch() }),
    ai,
    tasks: createTaskService(ctx),
    system: createSystemService(ctx),
    notifications: ctx.notifications,
    invalidations: ctx.invalidations,
    dispose() {
      if (disposed) return;
      disposed = true;
      ai.dispose();
      void repositories.service.close().catch(ctx.onError);
    },
  };
  ai.attach(services);
  const reconnectHost: RealServicesComposition['reconnectHost'] = async (o) => {
    await repositories.reopenOnHost(o.host);
    await o.attach();
    if (ctx.repo.get()) void gitModule.core.refresh().catch(ctx.onError);
    for (const s of pages.sessions.values()) {
      const st = s.state.get();
      // A write that failed with the old host (the page shows it): write again. A deleted file or a choice the user
      // owes stays as it is.
      if (s.pending && st.error && !st.deleted && !st.conflict) void s.flush().catch(() => {});
    }
  };
  return { services, ctx, pages, repositories, git: gitModule, reconnectHost };
}

export type { RealServicesDeps, RealServicesOverrides, RealWindowApi, RealAccountsApi, RealUpdatesApi } from './deps';
export type { RealContext, OpenRepositoryState } from './context';
export type { PagesModule } from './pages';
export type { RealPageSession } from './session';
export type { AppGitHostApi } from './gitHost';
export type { AppAiHostApi } from './ai';
export type { AiAccountsBackend, AiBackend, AiMcpBackend, McpBackendEvent, McpRequest, McpResponse, McpWindowState } from '../ai/env';
export type { GitModule } from './gitModule';
export type { GitCore } from './gitState';
