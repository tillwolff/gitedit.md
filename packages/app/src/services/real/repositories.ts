import { GitEditError, ValueStore, mapObservable, runTask, type RepoId } from '@gitedit/platform';
import { parseGitHubRemote } from '@gitedit/git';
import {
  RECENT_REPOSITORIES_KEY,
  createRecentRepositories,
  docsRootLabel,
  loadUserOverrides,
  recentDocsRootLabel,
  repositoryDisplayName,
  saveUserOverrides,
  type RecentRepositoryRecord,
  type ResolvedConfig,
  type TreeSnapshot,
  type UserRepoOverrides,
} from '@gitedit/workspace';
import { trimTrailing, trimTrailingSeparators } from '@gitedit/text';
import { fullTextSnapshotKey } from '../../workers/fullTextSnapshot';
import type { AppHostClient, HostFolderInspection } from '../../workers/host';
import type { CloneUrlCheck, CurrentRepository, OpenResult, RecentRepository, RepositoryService, SetupContext } from '../types';
import type { OpenRepositoryState, RealContext } from './context';
import { gitHostOf } from './gitHost';

/**
 * Repositories (FR-REPO-01..07; Welcome, Setup, clone, init). Opening runs IMPLEMENTATION 4 "Open a repository":
 * the host inspects the folder and opens the repository (git-dir watcher), the workspace worker opens the
 * workspace over its own host port (config, tree, watch pipeline, link index), the tree reaches the UI as a snapshot
 * plus patches. Setup is shown when neither `.gitedit/config.yml` nor a local override names a docs root.
 */
interface HostRepository {
  readonly repoId: RepoId;
  readonly root: string;
  readonly state: Omit<OpenRepositoryState, 'displayName' | 'originUrl'>;
}

export interface RepositoryModule {
  readonly service: RepositoryService;
  /** The user overrides of the open repository (docs root, space, tree labels). */
  overrides(): UserRepoOverrides;
  /** Re-reads config with new overrides (tree labels, spaces). */
  reload(patch: { readonly [K in keyof UserRepoOverrides]?: UserRepoOverrides[K] | null }): Promise<void>;
  /**
   * B3 (NFR-05): opens the repositories this window has open again on a restarted host, over its new connection before
   * anything else uses it (their ids stay: they are derived from the folder). Failures go to `onError`; that
   * repository's calls then fail with `NO_REPOSITORY`.
   */
  reopenOnHost(host: Pick<AppHostClient, 'remote'>): Promise<void>;
}

export function createRepositoryModule(ctx: RealContext): RepositoryModule {
  const { host, deps } = ctx;
  const ws = ctx.workspaceWorker;
  const recentStore = createRecentRepositories(ctx.appData, { now: ctx.now });
  void recentStore.load().catch(ctx.onError);
  /** Takes a repository off the list, with its search index (F36: the largest thing kept per repository). */
  const forget = async (id: string) => {
    await recentStore.remove(id);
    await ctx.appData.delete(fullTextSnapshotKey(id)).catch(ctx.onError);
  };
  // A repository another window opened (or removed from the list) shows on this window's Welcome at once (HostApi v9).
  host.on('app-data-changed', ({ key }) => {
    if (key === RECENT_REPOSITORIES_KEY) void recentStore.reload().catch(ctx.onError);
  });
  // Worktrees of one repository are one recent repository: the newest record of each (the list is newest first) stands
  // for it, with the folder and branch opened last.
  const recent = mapObservable(recentStore, (list): readonly RecentRepository[] =>
    newestPerRepository(list).map((r) => ({
      id: r.id,
      displayName: r.displayName,
      absPath: r.absPath,
      displayPath: ctx.displayPath(r.absPath),
      docsRoot: r.docsRoot,
      docsRootLabel: recentDocsRootLabel(r.docsRoot),
      lastBranch: r.lastBranch,
      lastOpenedAt: r.lastOpenedAt,
    })),
  );

  let overrides: UserRepoOverrides = {};
  /**
   * The folder main registered for this window (`openRepositoryWindow`) while it is not open yet: Setup asks for its
   * docs root, or the open failed. When the user goes elsewhere (another folder, Back to Welcome, close), the window is
   * registered for nothing again, so the next repository opens here and the folder no longer finds this window.
   */
  let pendingRoot: string | null = null;
  const releasePending = async () => {
    if (pendingRoot === null || ctx.repo.get()) return;
    pendingRoot = null;
    await deps.window?.setWindowRepository?.(null, 'GitEdit.md').catch(ctx.onError);
  };
  const current = new ValueStore<CurrentRepository | null>(null);
  const refreshCurrent = () => {
    const r = ctx.repo.get();
    const c = ctx.config.get();
    current.set(r && c ? currentView(ctx, r, c) : null);
  };
  ctx.repo.subscribe(refreshCurrent);
  ctx.config.subscribe(refreshCurrent);
  // Recent repositories show the branch opened last: follow switches in GitEdit and in other git tools.
  ctx.host.on('repo-change', (e) => {
    const r = ctx.repo.get();
    if (!r || e.repoId !== r.repoId || !e.change.kinds.includes('head')) return;
    const branch = e.change.snapshot.head.branch;
    if (recentStore.get().find((x) => x.id === r.repoId)?.lastBranch !== branch) void recentStore.update(r.repoId, { lastBranch: branch }).catch(ctx.onError);
  });

  // --- markdown worker: repository context + file list for link classification ----------------------------------------
  let filesVersion = -1;
  const pushFiles = async () => {
    if (!ctx.repo.get()) return;
    const f = await ws.fileList();
    if (f.version <= filesVersion) return;
    const first = filesVersion < 0;
    filesVersion = f.version;
    await ctx.markdownWorker.setFiles(f.version, f.paths);
    // Pages rendered before the file list arrived classified links without existence checks: render them again.
    if (first) ctx.invalidations.emit({ scope: 'all' });
  };
  ctx.onWorkspaceEvent('files-changed', () => void pushFiles().catch(ctx.onError));
  ctx.onWorkspaceEvent('notice', (n) => ctx.notifications.emit({ id: ctx.nextId('n'), kind: n.kind, message: n.message }));

  /**
   * The desktop host opens, initializes and clones only into folders main granted (NFR-07). Main grants folders from
   * its own dialogs, launch paths and recent list at once and asks the user about any other path (typed, dropped,
   * from a URL); declining rejects `CANCELLED`.
   */
  const allowFolder = async (absPath: string, purpose: 'open' | 'init' | 'clone') => {
    const confirm = deps.window?.confirmRepositoryFolder;
    if (confirm && !(await confirm(absPath, purpose))) throw new GitEditError('CANCELLED', 'The folder was not opened.', { details: { path: absPath } });
  };

  // --- host repositories (opened in the host, registered in the worker) ---------------------------------------------
  const hostRepos = new Map<string, HostRepository>();
  const hostRepo = async (root: string): Promise<HostRepository> => {
    const known = hostRepos.get(root);
    if (known) return known;
    await ctx.ready();
    await allowFolder(root, 'open');
    const opened = await host.remote.openRepository(root);
    const state = {
      repoId: opened.repoId,
      rootPath: opened.location.root,
      location: opened.location,
      gitCaps: opened.caps,
      fsCaps: opened.fsCaps,
      leftOut: opened.leftOut ?? [],
    };
    await ws.registerRepository({
      repoId: opened.repoId,
      rootPath: opened.location.root,
      fsCaps: opened.fsCaps,
      gitCaps: opened.caps,
      location: opened.location,
    });
    const hr = { repoId: opened.repoId, root, state };
    hostRepos.set(root, hr);
    return hr;
  };
  const releaseHostRepos = async (keep: string | null) => {
    for (const [root, hr] of Array.from(hostRepos)) {
      if (root === keep) continue;
      hostRepos.delete(root);
      await host.remote.closeRepository(hr.repoId).catch(ctx.onError);
    }
  };

  const inspect = async (absPath: string): Promise<HostFolderInspection> => {
    await ctx.ready();
    return host.remote.inspectFolder(absPath);
  };

  const setupContext = (insp: HostFolderInspection, root: string): SetupContext => ({
    absPath: root,
    displayName: insp.displayName,
    displayPath: ctx.displayPath(root),
  });

  const landingFor = async (tree: TreeSnapshot): Promise<{ readonly path: string; readonly folder?: boolean }> => {
    const recentPages = await ws.recentPaths().catch(() => [] as readonly string[]);
    const pages = new Set<string>();
    for (const n of tree.nodes.values()) if (n.pagePath) pages.add(n.pagePath);
    for (const p of recentPages) if (pages.has(p)) return { path: p };
    const root = tree.nodes.get(tree.rootId);
    if (root?.pagePath) return { path: root.pagePath };
    // First page in display (title) order.
    const walk = (id: string): string | null => {
      const n = tree.nodes.get(id);
      if (!n) return null;
      if (n.pagePath && id !== tree.rootId) return n.pagePath;
      for (const c of n.children.title) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    const first = walk(tree.rootId);
    // No page at all (an empty clone): the docs folder, which offers New page, not the folder read as a page.
    return first ? { path: first } : { path: tree.docsRoot, folder: true };
  };

  const closeCurrent = async () => {
    const r = ctx.repo.get();
    if (!r) return;
    for (const hook of ctx.hooks.beforeClose) await hook().catch(ctx.onError);
    await ws.close().catch(ctx.onError);
    ctx.repo.set(null);
    ctx.tree.set(null);
    ctx.config.set(null);
    filesVersion = -1;
    await ctx.markdownWorker.setRepository(null).catch(ctx.onError);
  };

  const openWorkspace = async (hr: HostRepository, insp: HostFolderInspection, ov: UserRepoOverrides): Promise<OpenResult> => {
    if (ctx.repo.get()?.repoId !== hr.repoId) await closeCurrent();
    await releaseHostRepos(hr.root);
    overrides = ov;
    // Tree patches the worker sends before its reply arrives are not lost (`expectTree`).
    const takeTree = ctx.expectTree();
    const opened = await ws.open(hr.repoId, { overrides: ov, rootPathLength: hr.state.rootPath.length }).catch((err: unknown) => {
      takeTree(null);
      throw err;
    });
    const state: OpenRepositoryState = {
      ...hr.state,
      displayName: insp.displayName || repositoryDisplayName(insp.originUrl, hr.root),
      originUrl: insp.originUrl,
    };
    ctx.config.set(opened.config);
    takeTree(opened.tree);
    ctx.repo.set(state);
    await ctx.markdownWorker.setRepository({ repoId: hr.repoId, docsRoot: opened.config.space.root });
    void pushFiles().catch(ctx.onError);
    for (const r of opened.recovered) ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'info', message: `Finished an interrupted change: ${r.message}` });
    const snapshot = await host.remote.gitSnapshot(hr.repoId).catch(() => null);
    await recentStore
      .touch({
        id: hr.repoId,
        absPath: hr.root,
        displayName: state.displayName,
        docsRoot: opened.config.space.root === '' ? null : opened.config.space.root,
        lastBranch: snapshot?.head.branch ?? null,
        commonDir: hr.state.location.commonDir,
      })
      .catch(ctx.onError);
    pendingRoot = null;
    await deps.window?.setWindowRepository?.(hr.root, state.displayName).catch(ctx.onError);
    const repository = current.get() ?? currentView(ctx, state, opened.config);
    return { kind: 'opened', repository, landing: await landingFor(opened.tree) };
  };

  const openPath = async (absPath: string, o: { readonly replace?: boolean } = {}): Promise<OpenResult> => {
    const insp = await inspect(absPath);
    if (!insp.exists) throw new GitEditError('NOT_FOUND', 'This folder does not exist any more.', { details: { path: absPath } });
    if (!insp.isDirectory) throw new GitEditError('INVALID_ARGUMENT', 'Choose a folder, not a file.', { details: { path: absPath } });
    if (!insp.repository) return { kind: 'not-a-repository', absPath, displayPath: ctx.displayPath(absPath) };
    const root = insp.repository.root;
    const open = ctx.repo.get();
    if (open && sameRoot(open.rootPath, root)) {
      const tree = await ctx.whenTree();
      return { kind: 'opened', repository: current.get()!, landing: await landingFor(tree) };
    }
    // A folder registered for this window but never opened (Setup left with Back) is let go first.
    if (pendingRoot !== null && !sameRoot(pendingRoot, root)) await releasePending();
    // Granted before the window registry hears about it, so declining leaves this window as it was.
    await allowFolder(root, 'open');
    // One window per repository (FR-REPO-12): main focuses the window that has it, or opens a new one when this
    // window already shows another repository (`replace`: another worktree of it, opened here instead).
    const where = await deps.window?.openRepositoryWindow?.(root, o.replace ? { replace: true } : undefined).catch(() => null);
    if (where && where.where !== 'this-window') return { kind: 'opened-elsewhere', where: where.where };
    if (where && !open) pendingRoot = root;
    const hr = await hostRepo(root);
    let ov = await loadUserOverrides(ctx.appData, hr.repoId);
    // Another worktree of the open repository without a docs root of its own shares this one's (kept as its local choice).
    const sharedRoot = o.replace && open ? ctx.config.get()?.space.root : undefined;
    if (!insp.hasRepoConfig && ov.docsRoot === undefined && sharedRoot !== undefined)
      ov = await saveUserOverrides(ctx.appData, hr.repoId, { docsRoot: sharedRoot });
    if (!insp.hasRepoConfig && ov.docsRoot === undefined) return { kind: 'needs-docs-root', context: setupContext(insp, root) };
    return openWorkspace(hr, insp, ov);
  };

  /** The folder of the recent repository `id` in the browser's storage (not a local folder: those are on the computer). */
  const webRepositoryPath = async (id: string): Promise<string> => {
    await recentStore.load();
    const rec = recentStore.get().find((r) => r.id === id);
    if (!rec) throw new GitEditError('NOT_FOUND', 'This repository is not in the list any more.');
    if (!rec.absPath.startsWith('/repos/')) throw new GitEditError('UNSUPPORTED', 'This folder is on your computer: remove it from the list instead.');
    return rec.absPath;
  };

  const service: RepositoryService = {
    current,
    recent,
    pickFolder: () => deps.dialogs.pickFolder({ title: 'Open a repository', buttonLabel: 'Open' }),
    pathForDroppedFile: (file) => deps.pathForFile?.(file) ?? null,
    async inspect(absPath) {
      const insp = await inspect(absPath);
      let hasDocsRoot = insp.hasRepoConfig;
      if (!hasDocsRoot && insp.repository) {
        const known = hostRepos.get(insp.repository.root);
        if (known) hasDocsRoot = (await loadUserOverrides(ctx.appData, known.repoId)).docsRoot !== undefined;
      }
      return {
        absPath: insp.absPath,
        displayPath: ctx.displayPath(insp.absPath),
        exists: insp.exists,
        isRepository: insp.repository !== null,
        displayName: insp.displayName,
        hasDocsRoot,
      };
    },
    open: (absPath, o) => openPath(absPath, o),
    async openRecent(id) {
      await recentStore.load();
      const rec = recentStore.get().find((r) => r.id === id);
      if (!rec) throw new GitEditError('NOT_FOUND', 'This repository is not in the list any more.');
      // The folder opened last, else the newest other worktree of the repository that is still there (folders that
      // are gone leave the list once another one opens).
      const gone: string[] = [];
      for (const r of sameRepository(recentStore.get(), rec)) {
        if (!(await inspect(r.absPath)).exists) {
          gone.push(r.id);
          continue;
        }
        const result = await openPath(r.absPath);
        for (const g of gone) await forget(g).catch(ctx.onError);
        return result;
      }
      throw new GitEditError('NOT_FOUND', 'This repository is no longer there.', { details: { path: rec.absPath } });
    },
    async removeRecent(id) {
      await recentStore.load();
      const rec = recentStore.get().find((r) => r.id === id);
      for (const r of rec ? sameRepository(recentStore.get(), rec) : []) await forget(r.id);
    },
    ...(deps.shell === 'web' && gitHostOf(ctx).repoRemove
      ? {
          async localOnlyWork(id: string) {
            return gitHostOf(ctx).repoLocalOnly!(await webRepositoryPath(id));
          },
          async removeFromBrowser(id: string) {
            const absPath = await webRepositoryPath(id);
            // The repository this window showed last (left with Back, not closed), or one it holds without showing it
            // (Setup left with Back, an open that failed): closed first, its writes flushed.
            if (current.get()?.id === id || [...hostRepos.values()].some((h) => h.repoId === id)) await service.close();
            await gitHostOf(ctx).repoRemove!(absPath);
            await forget(id);
          },
          async exportCopyOf(id: string, signal?: AbortSignal) {
            return gitHostOf(ctx).repoExportZipAt!(await webRepositoryPath(id), signal);
          },
        }
      : {}),
    async init(absPath) {
      await ctx.ready();
      await allowFolder(absPath, 'init');
      await host.remote.initRepository(absPath);
      return openPath(absPath);
    },
    async checkCloneUrl(url): Promise<CloneUrlCheck> {
      const u = url.trim();
      const transport = /^https:\/\//i.test(u) ? 'https' : /^(ssh:\/\/|[\w.-]+@[\w.-]+:)/i.test(u) ? 'ssh' : null;
      if (!transport) return { ok: false, transport: null, displayName: null, message: 'Use an HTTPS or SSH URL.' };
      const ref = parseGitHubRemote(u, ['github.com', 'gitlab.com', 'bitbucket.org']);
      const name = ref
        ? `${ref.owner}/${ref.name}`
        : u
            .replace(/\.git$/, '')
            .split(/[/:]/)
            .filter(Boolean)
            .slice(-2)
            .join('/') || null;
      return { ok: true, transport, displayName: name };
    },
    async suggestCloneDestination(url) {
      if (deps.cloneDestination) return deps.cloneDestination(url);
      const name = (trimTrailing(url.trim(), '/').split(/[/:]/).pop() ?? 'repository').replace(/\.git$/i, '') || 'repository';
      const home = deps.homeDir ?? null;
      const sep = (home ?? recentStore.get()[0]?.absPath ?? '').includes('\\') ? '\\' : '/';
      if (home) return `${trimTrailingSeparators(home)}${sep}src${sep}${name}`;
      const last = recentStore.get()[0]?.absPath;
      if (last) return `${hostParent(last)}${sep}${name}`;
      // No known parent folder: the user chooses one (never a path relative to the host working directory).
      return '';
    },
    pickCloneDestination: () => deps.dialogs.pickCloneDestination?.() ?? deps.dialogs.pickFolder({ title: 'Choose where to clone', buttonLabel: 'Choose' }),
    clone(request) {
      const name = (
        request.url
          .replace(/\.git$/i, '')
          .split(/[/:]/)
          .filter(Boolean)
          .slice(-2)
          .join('/') || request.url
      ).trim();
      const taskId = ctx.nextId('clone');
      return ctx.track(
        runTask(
          `Cloning ${name}`,
          async (t) => {
            await ctx.ready();
            const off = host.on('task-progress', (p) => {
              if (p.taskId !== taskId) return;
              if (p.line) t.log(p.line);
              if (p.phase !== undefined || p.message !== undefined || p.fraction !== undefined) {
                t.report({
                  ...(p.phase ? { phase: p.phase } : {}),
                  ...(p.message ? { message: p.message } : {}),
                  ...(p.fraction !== undefined ? { fraction: p.fraction } : {}),
                });
              }
            });
            try {
              await allowFolder(request.destination, 'clone');
              const loc = await host.remote.cloneRepository(taskId, request.url.trim(), request.destination, { signal: t.signal });
              return await openPath(loc.root);
            } finally {
              off();
            }
          },
          { id: taskId },
        ),
      );
    },
    async docsRootCandidates(absPath) {
      const hr = await hostRepo(await rootOf(absPath));
      return ws.docsRootCandidates(hr.repoId);
    },
    async previewDocsRoot(absPath, root) {
      const hr = await hostRepo(await rootOf(absPath));
      return ws.previewDocsRoot(hr.repoId, root);
    },
    async confirmDocsRoot(absPath, choice) {
      const root = await rootOf(absPath);
      const hr = await hostRepo(root);
      let ov: UserRepoOverrides;
      if (choice.scope === 'shared') {
        await ws.writeSharedSpaces(hr.repoId, [{ name: choice.spaceName?.trim() || 'Docs', root: choice.root }]);
        ov = await saveUserOverrides(ctx.appData, hr.repoId, { docsRoot: null });
      } else {
        ov = await saveUserOverrides(ctx.appData, hr.repoId, { docsRoot: choice.root });
      }
      const insp = await inspect(root);
      const result = await openWorkspace(hr, insp, ov);
      if (choice.scope === 'shared') ctx.invalidations.emit({ scope: 'all' });
      return result;
    },
    async switchSpace(name) {
      await module.reload({ space: name });
    },
    async close() {
      const r = ctx.repo.get();
      await closeCurrent();
      await releaseHostRepos(null);
      if (r) await deps.window?.setWindowRepository?.(null, 'GitEdit.md').catch(ctx.onError);
      else await releasePending();
      pendingRoot = null;
    },
  };

  const rootOf = async (absPath: string): Promise<string> => {
    for (const root of hostRepos.keys()) if (sameRoot(root, absPath)) return root;
    const insp = await inspect(absPath);
    if (!insp.repository) throw new GitEditError('NOT_A_REPOSITORY', 'This folder is not a git repository.', { details: { path: absPath } });
    return insp.repository.root;
  };

  const module: RepositoryModule = {
    service,
    overrides: () => overrides,
    async reopenOnHost(next) {
      for (const [root, hr] of Array.from(hostRepos)) {
        try {
          const opened = await next.remote.openRepository(root);
          if (opened.repoId !== hr.repoId) throw new GitEditError('INTERNAL', 'The repository came back with another id.', { details: { path: root } });
        } catch (err) {
          ctx.onError(err);
        }
      }
    },
    async reload(patch) {
      const r = ctx.requireRepo();
      overrides = await saveUserOverrides(ctx.appData, r.repoId, patch);
      const takeTree = ctx.expectTree();
      const next = await ws.reload(overrides).catch((err: unknown) => {
        takeTree(null);
        throw err;
      });
      ctx.config.set(next.config);
      takeTree(next.tree);
      await ctx.markdownWorker.setRepository({ repoId: r.repoId, docsRoot: next.config.space.root });
      ctx.invalidations.emit({ scope: 'all' });
    },
  };
  return module;
}

function currentView(ctx: RealContext, r: OpenRepositoryState, c: ResolvedConfig): CurrentRepository {
  return {
    id: r.repoId,
    displayName: r.displayName,
    absPath: r.rootPath,
    displayPath: ctx.displayPath(r.rootPath),
    docsRoot: c.space.root,
    docsRootLabel: docsRootLabel(c.space.root),
    spaces: c.repo.spaces.map((s) => ({ name: s.name, root: s.root, label: docsRootLabel(s.root), active: s.name === c.space.name })),
    docsRootSource: c.docsRootSource ?? (c.overrides.docsRoot !== undefined ? 'local' : c.fileExists ? 'shared' : 'default'),
    readOnlyReason: r.gitCaps.readOnlyReason ?? null,
    leftOut: r.leftOut,
  };
}

/** Grouping key of a recent record: its repository's shared git dir (worktrees share it), else the record itself. */
function repositoryKey(r: RecentRepositoryRecord): string {
  if (!r.commonDir) return `id:${r.id}`;
  const p = trimTrailing(r.commonDir.replace(/\\/g, '/'), '/');
  return `dir:${/^[a-z]:\//i.test(p) ? p.toLowerCase() : p}`;
}

/** The newest record of each repository, in list order (newest first). */
function newestPerRepository(list: readonly RecentRepositoryRecord[]): RecentRepositoryRecord[] {
  const seen = new Set<string>();
  return list.filter((r) => {
    const k = repositoryKey(r);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** `rec` and the other worktrees of its repository, newest first. */
function sameRepository(list: readonly RecentRepositoryRecord[], rec: RecentRepositoryRecord): RecentRepositoryRecord[] {
  const k = repositoryKey(rec);
  return [rec, ...list.filter((r) => r !== rec && repositoryKey(r) === k)];
}

function sameRoot(a: string, b: string): boolean {
  const n = (s: string) => trimTrailing(s.replace(/\\/g, '/'), '/');
  const x = n(a);
  const y = n(b);
  return /^[a-z]:\//i.test(x) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** The folder a host path is in (`C:\docs\repo\` -> `C:\docs`); the path itself when it has no separator. */
function hostParent(path: string): string {
  const trimmed = trimTrailingSeparators(path);
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return i < 0 ? path : trimTrailingSeparators(trimmed.slice(0, i));
}
