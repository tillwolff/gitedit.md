/**
 * Test harness for the real AppServices: an in-memory host (the `@gitedit/workspace` memory file system, git repo,
 * watcher and app data behind the host API, plus in-memory dictionaries and canned external link results), the three
 * worker cores in-process (the checks worker with English (US) "bundled" from packages/spell/vendor), and every
 * connection over a structured-cloning loopback RPC, so the tests exercise the same serialization as the Electron ports.
 */
import { GitEditError, toDisposable, type Disposable, type RelPath } from '@gitedit/platform';
import { createLoopbackPair, createPingHandler, createRpc, type Rpc } from '@gitedit/rpc';
import type { RepoLocation } from '@gitedit/git';
import {
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  type MemoryAppData,
  type MemoryFileSystem,
  type MemoryGitRepo,
} from '@gitedit/workspace';
import type { AppHostApi, AppHostClient, AppHostEvents, HostGitProgram } from '../../src/workers/host';
import { DICTIONARY_CATALOGUE, dictionaryFor } from '@gitedit/spell';
import type { ExternalLinkResult } from '@gitedit/checks';
import type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from '../../src/workers/api';
import { createWorkspaceWorkerApi, type WorkspaceWorkerOptions } from '../../src/workers/workspaceCore';
import { createMarkdownWorkerApi } from '../../src/workers/markdownCore';
import { createChecksWorkerApi, type ChecksWorkerOptions, type DictionaryBytes } from '../../src/workers/checksCore';
import { bundledEnglish } from './dictionaries';
import { composeRealServices, type RealServicesComposition, type RealServicesDeps } from '../../src/services/real/index';
import { attributesFilesOf, conflictMarkerSizesFromAttributes } from '../../src/services/mock/attributes';

export const ROOT = '/work/acme-docs';
export const PLAIN_FOLDER = '/work/not-a-repo';
export const REPO_ID = 'repo-acme-docs';

export interface MemoryHost {
  readonly fs: MemoryFileSystem;
  readonly git: MemoryGitRepo;
  readonly appData: MemoryAppData;
  readonly api: AppHostApi;
  connect(): AppHostClient;
  /** Writes bytes as another program would (the watcher reports it). */
  writeExternal(path: RelPath, text: string | Uint8Array): Promise<void>;
  readonly calls: string[];
  /** Downloaded dictionaries (`dictionaryRead`); English (US) is "bundled" and never listed here. */
  readonly dictionaries: Map<string, DictionaryBytes>;
  /** What `dictionaryInstall` "downloads" per language; a missing entry fails with `NETWORK`. */
  readonly downloadable: Map<string, DictionaryBytes>;
  /** Canned `checkExternalLinks` answers by URL (default: `ok`). */
  readonly externalLinks: Map<string, Omit<ExternalLinkResult, 'checkedAt'>>;
  /** The git program the host reports (`gitProgram`); starts as `/usr/bin/git` 2.52.0, found automatically. */
  readonly gitProgram: { current: HostGitProgram };
  /** Main's side of choosing (`HostMainApi.setGitProgram`): switches to `state` and tells every connection (`git-program`). */
  changeGitProgram(state: HostGitProgram): HostGitProgram;
}

/** A 1×1 PNG: what the memory host's `downloadImage` returns. */
export const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** The git the memory host finds automatically. */
export const FOUND_GIT: HostGitProgram = { inUse: { path: '/usr/bin/git', version: '2.52.0', source: 'found', supported: true }, chosenPath: null };

const location: RepoLocation = { root: ROOT, gitDir: `${ROOT}/.git`, commonDir: `${ROOT}/.git`, isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' };

export async function createMemoryHost(files: Readonly<Record<RelPath, string | Uint8Array>>, o: { commit?: boolean } = {}): Promise<MemoryHost> {
  const fs = createMemoryFileSystem(files, { caseSensitive: true });
  const git = createMemoryGitRepo(fs);
  if (o.commit !== false) await git.commitAll('Initial docs', { author: 'Maria Keller' });
  const watcher = createMemoryWatcher(fs);
  const appData = createMemoryAppData();
  const peers = new Set<Rpc<unknown, Record<string, never>, AppHostEvents>>();
  const emit = <K extends keyof AppHostEvents & string>(event: K, payload: AppHostEvents[K]) => {
    for (const p of peers) p.emit(event, payload);
  };
  const watches = new Map<string, Disposable>();
  let watchCounter = 0;
  const calls: string[] = [];
  const dictionaries = new Map<string, DictionaryBytes>();
  const downloadable = new Map<string, DictionaryBytes>();
  const externalLinks = new Map<string, Omit<ExternalLinkResult, 'checkedAt'>>();
  const gitProgram = { current: FOUND_GIT };
  const changeGitProgram = (state: HostGitProgram) => {
    gitProgram.current = state;
    calls.push(`git-program ${state.chosenPath ?? 'automatic'}`);
    emit('git-program', state);
    return state;
  };
  const catalogueLang = (lang: string) => {
    const d = DICTIONARY_CATALOGUE.find((x) => x.lang === lang);
    if (!d) throw new GitEditError('INVALID_ARGUMENT', `"${lang}" is not in the dictionary catalogue.`);
    return d;
  };
  const unsupported = async (): Promise<never> => {
    throw new GitEditError('UNSUPPORTED', 'Not in the memory host.');
  };
  const repo = (id: string) => {
    if (id !== REPO_ID) throw new GitEditError('NO_REPOSITORY', `Unknown repository ${id}.`);
  };

  const api: AppHostApi = {
    ...createPingHandler('host'),
    probeGit: async () => ({ path: '/usr/bin/git', version: '2.52.0', source: 'well-known', supported: true, display: 'git 2.52.0 (system)' }),
    gitProgram: async () => gitProgram.current,
    // Like the desktop host: already automatic is a no-op (no event).
    async useAutomaticGit() {
      calls.push('use-automatic-git');
      return gitProgram.current.chosenPath === null ? gitProgram.current : changeGitProgram(FOUND_GIT);
    },
    async inspectFolder(absPath) {
      calls.push(`inspect ${absPath}`);
      const isRepo = absPath === ROOT || absPath.startsWith(`${ROOT}/`);
      return {
        absPath,
        exists: isRepo || absPath === PLAIN_FOLDER,
        isDirectory: true,
        repository: isRepo ? location : null,
        displayName: isRepo ? 'acme/docs' : 'not-a-repo',
        originUrl: isRepo ? 'https://github.com/acme/docs.git' : null,
        hasRepoConfig: isRepo && (await fs.stat('.gitedit/config.yml')) !== null,
      };
    },
    initRepository: unsupported,
    cloneRepository: unsupported,
    async openRepository(absRoot) {
      calls.push(`open ${absRoot}`);
      return { repoId: REPO_ID, location, caps: git.caps, fsCaps: fs.caps };
    },
    async closeRepository() {
      calls.push('close');
    },
    fsStat: async (r, p) => (repo(r), fs.stat(p)),
    fsStatMany: async (r, ps) => (repo(r), fs.statMany(ps)),
    fsReadFile: async (r, p) => (repo(r), fs.readFile(p)),
    fsReadMany: async (r, ps, ro) => (repo(r), [...(await fs.readMany(ps, ro?.maxBytes !== undefined ? { maxBytes: ro.maxBytes } : {}))]),
    fsWriteFile: async (r, p, b, wo) => (repo(r), fs.writeFile(p, b, wo)),
    fsReadDir: async (r, p) => (repo(r), fs.readDir(p)),
    async fsWalk(r, p) {
      repo(r);
      const paths: RelPath[] = [];
      for await (const x of fs.walk(p)) paths.push(x);
      return { paths, cursor: null };
    },
    fsMkdir: async (r, p, mo) => (repo(r), fs.mkdir(p, mo)),
    fsRename: async (r, a, b, ro) => (repo(r), fs.rename(a, b, ro)),
    fsRemove: async (r, p, ro) => (repo(r), fs.remove(p, ro)),
    fsTrueCase: async (r, p) => (repo(r), fs.trueCase(p)),
    async watchStart(r) {
      repo(r);
      const watchId = `w${++watchCounter}`;
      const d = await watcher.watch({ ignore: [], gitDir: false }, (events) => emit('fs-events', { watchId, repoId: REPO_ID, events }));
      watches.set(watchId, d);
      return { watchId };
    },
    async watchStop(watchId) {
      watches.get(watchId)?.dispose();
      watches.delete(watchId);
    },
    gitSnapshot: async (r) => (repo(r), git.snapshot()),
    gitStatus: async (r, so) => (repo(r), git.status(so)),
    gitMove: async (r, a, b) => (repo(r), git.move(a, b)),
    gitRecordMoves: async (r, m) => (repo(r), git.recordMoves(m)),
    async gitIndexEntries(r, io) {
      repo(r);
      const all: { path: RelPath; oid: string; mode: string; stage: 0 | 1 | 2 | 3 }[] = [];
      for await (const e of git.indexEntries(io.prefix)) all.push(e);
      const start = io.cursor ? Number(io.cursor) : 0;
      const limit = io.limit ?? 1000;
      const entries = all.slice(start, start + limit);
      return { entries, cursor: start + limit < all.length ? String(start + limit) : null };
    },
    gitResolve: unsupported,
    gitReadBlob: async (r, rev, p, o) => (repo(r), git.readBlob(rev, p, o)),
    async gitReadBlobs(r, oids) {
      repo(r);
      const out: [string, Uint8Array][] = [];
      for await (const e of git.readBlobs(oids)) out.push(e);
      return out;
    },
    async gitLog(r, lo) {
      repo(r);
      const { signal: _s, ...rest } = lo;
      const items = [];
      for await (const c of git.log(rest)) items.push(c);
      return { items, cursor: null };
    },
    gitDiffTrees: unsupported,
    // The `.gitattributes` files of the memory repository, read as the mock services read them (the CLI host asks git).
    async gitConflictMarkerSizes(r, ps) {
      repo(r);
      const read = new Map<string, string>();
      for (const f of attributesFilesOf(ps)) if ((await fs.stat(f))?.kind === 'file') read.set(f, text(await fs.readFile(f)));
      return [...conflictMarkerSizesFromAttributes(ps, (f) => read.get(f) ?? null)];
    },
    appDataGet: (k) => appData.get(k),
    appDataSet: (k, v) => appData.set(k, v),
    appDataDelete: (k) => appData.delete(k),
    appDataKeys: (p) => appData.keys(p),
    draftGet: (r, p) => appData.drafts.get(r, p),
    draftPut: (d) => appData.drafts.put(d),
    draftDelete: (r, p) => appData.drafts.delete(r, p),
    draftList: (r) => appData.drafts.list(r),
    readPickedFile: unsupported,
    async dictionaryList() {
      return DICTIONARY_CATALOGUE.map((d) => ({
        lang: d.lang,
        installed: d.bundled === true || dictionaries.has(d.lang),
        bundled: d.bundled === true,
        bytes: d.aff.bytes + d.dic.bytes,
      }));
    },
    async dictionaryInstall(lang, taskId) {
      const d = catalogueLang(lang);
      calls.push(`dictionary-install ${lang}`);
      if (d.bundled || dictionaries.has(lang)) return;
      const download = downloadable.get(lang);
      if (!download) throw new GitEditError('NETWORK', 'The dictionary could not be downloaded (offline).');
      const total = download.aff.length + download.dic.length;
      emit('task-progress', { taskId, phase: 'download', completed: total, total, fraction: 1 });
      dictionaries.set(lang, download);
    },
    async dictionaryRemove(lang) {
      catalogueLang(lang);
      calls.push(`dictionary-remove ${lang}`);
      dictionaries.delete(lang);
    },
    async dictionaryRead(lang) {
      catalogueLang(lang);
      calls.push(`dictionary-read ${lang}`);
      const installed = dictionaries.get(lang);
      if (!installed) throw new GitEditError('NOT_FOUND', `The ${dictionaryFor(lang)?.name ?? lang} dictionary is not installed.`);
      return { aff: installed.aff.slice(), dic: installed.dic.slice() };
    },
    async checkExternalLinks(urls, lo, taskId) {
      calls.push(`external-links ${urls.join(' ')}`);
      const checkedAt = new Date().toISOString();
      const hostOf = (u: string) => {
        try {
          return new URL(u).hostname.toLowerCase();
        } catch {
          return '';
        }
      };
      const kept = urls.filter((u) => !lo.ignoreDomains.some((d) => hostOf(u) === d || hostOf(u).endsWith(`.${d}`)));
      emit('task-progress', { taskId, phase: 'links', completed: kept.length, total: kept.length, fraction: 1 });
      return kept.map((url) => ({ url, status: 'ok' as const, ...externalLinks.get(url), checkedAt }));
    },
    async downloadImage(url) {
      calls.push(`download-image ${url}`);
      if (url.includes('missing')) throw new GitEditError('NETWORK', 'cdn.example answered with status 404.');
      const name = new URL(url).pathname.split('/').pop() || 'image';
      return { bytes: TINY_PNG.slice(), mime: 'image/png', fileName: name.replace(/\.[a-z0-9]{1,5}$/i, '') + '.png', url };
    },
  };

  return {
    fs,
    git,
    appData,
    api,
    calls,
    dictionaries,
    downloadable,
    externalLinks,
    gitProgram,
    changeGitProgram,
    connect() {
      const [a, b] = createLoopbackPair();
      // Methods are looked up per call, so a test can replace one on `api` after connecting (failure injection).
      const live = Object.fromEntries(
        Object.keys(api).map((k) => [k, (...args: unknown[]) => (api as unknown as Record<string, (...a: unknown[]) => unknown>)[k]!(...args)]),
      ) as unknown as AppHostApi;
      const server = createRpc<Record<string, never>, AppHostApi, Record<string, never>, AppHostEvents>(b, live, { name: 'memory-host' });
      peers.add(server as unknown as Rpc<unknown, Record<string, never>, AppHostEvents>);
      return createRpc<AppHostApi, Record<string, never>, AppHostEvents>(a, {}, { name: 'client->memory-host' }) as unknown as AppHostClient;
    },
    async writeExternal(path, text) {
      await fs.writeFile(path, typeof text === 'string' ? new TextEncoder().encode(text) : text, { mkdirp: true });
    },
  };
}

export interface Harness extends RealServicesComposition {
  readonly host: MemoryHost;
  readonly workspace: Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;
  readonly markdown: Rpc<MarkdownWorkerApi>;
  readonly checks: Rpc<ChecksWorkerApi, ChecksWorkerEvents>;
  /** Main's window calls; `allowFolders` answers `confirmRepositoryFolder` (the user's Allow / Cancel). */
  readonly window: { readonly calls: string[]; allowFolders: boolean };
  /**
   * What main's "Choose…" does (`deps.chooseGitProgram`): a path the host accepts (becomes the chosen git, version
   * 2.51.0), an error the host's check rejects with, or `null` for a cancelled dialog. Default: cancelled.
   */
  readonly gitDialog: { next: string | Error | null };
  readonly opened: string[];
  readonly copied: string[];
  /** Background errors reported to `onError` (worker and services). */
  readonly errors: unknown[];
  dispose(): Promise<void>;
}

export async function createHarness(
  files: Readonly<Record<RelPath, string | Uint8Array>>,
  o: {
    commit?: boolean;
    deps?: Partial<RealServicesDeps>;
    createPorts?: WorkspaceWorkerOptions['createPorts'];
    /** Checks worker options (default: English (US) bundled from packages/spell/vendor). */
    checks?: Partial<Omit<ChecksWorkerOptions, 'emit' | 'host'>>;
    /**
     * Wraps the services' connection to the workspace worker, to hold or reorder its replies and events (message
     * races); `Harness.workspace` stays the unwrapped connection.
     */
    workspaceClient?: (rpc: Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>) => Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;
    /** Wraps the services' connection to the checks worker (to see its calls); `Harness.checks` stays the unwrapped one. */
    checksClient?: (rpc: Rpc<ChecksWorkerApi, ChecksWorkerEvents>) => Rpc<ChecksWorkerApi, ChecksWorkerEvents>;
  } = {},
): Promise<Harness> {
  const host = await createMemoryHost(files, o);
  const errors: unknown[] = [];
  // Workspace worker core, in-process, behind a loopback RPC.
  const [wa, wb] = createLoopbackPair();
  let wsServer: Rpc<Record<string, never>, Record<string, never>, WorkspaceWorkerEvents> | null = null;
  const wsApi = createWorkspaceWorkerApi({
    emit: (event, payload) => wsServer?.emit(event, payload as never),
    host: host.connect(),
    watch: { debounceMs: 10, maxWaitMs: 40 },
    onError: (err) => void errors.push(err),
    ...(o.createPorts ? { createPorts: o.createPorts } : {}),
  });
  wsServer = createRpc<Record<string, never>, typeof wsApi, Record<string, never>, WorkspaceWorkerEvents>(wb, wsApi, { name: 'workspace-worker' });
  const workspace = createRpc<WorkspaceWorkerApi, Record<string, never>, WorkspaceWorkerEvents>(wa, {}, { name: 'renderer->workspace-worker' });
  const [ma, mb] = createLoopbackPair();
  createRpc(mb, createMarkdownWorkerApi({ code: null }), { name: 'markdown-worker' });
  const markdown = createRpc<MarkdownWorkerApi>(ma, {}, { name: 'renderer->markdown-worker' });
  // Checks worker core, in-process, behind a loopback RPC, on its own host connection (desktop: 'host:checks-worker').
  const [ca, cb] = createLoopbackPair();
  let ckServer: Rpc<Record<string, never>, Record<string, never>, ChecksWorkerEvents> | null = null;
  const ckApi = createChecksWorkerApi({
    emit: (event, payload) => ckServer?.emit(event, payload as never),
    host: host.connect(),
    loadBundledDictionary: bundledEnglish,
    onError: (err) => void errors.push(err),
    ...o.checks,
  });
  ckServer = createRpc<Record<string, never>, typeof ckApi, Record<string, never>, ChecksWorkerEvents>(cb, ckApi, { name: 'checks-worker' });
  const checks = createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(ca, {}, { name: 'renderer->checks-worker' });

  const window = { calls: [] as string[], allowFolders: true };
  const gitDialog: Harness['gitDialog'] = { next: null };
  const opened: string[] = [];
  const copied: string[] = [];
  const deps: RealServicesDeps = {
    os: 'linux',
    capabilities: { nativeFolderDialog: true, clone: true, revealInFileManager: true, multipleWindows: true, gitHooks: true, hostPaths: true, trash: false },
    version: '0.1.0-test',
    shell: 'desktop',
    versions: [{ name: 'Electron', version: '44.5.1' }],
    homeDir: '/work',
    dialogs: { pickFolder: async () => ROOT, pickFiles: async () => [] },
    external: {
      open: async (url) => void opened.push(url),
      revealInFileManager: async (abs) => void opened.push(`reveal:${abs}`),
    },
    host: host.connect(),
    workers: { workspace: o.workspaceClient ? o.workspaceClient(workspace) : workspace, markdown, checks: o.checksClient ? o.checksClient(checks) : checks },
    window: {
      openRepositoryWindow: async (root) => (window.calls.push(`open-window ${root}`), { where: 'this-window' }),
      setWindowRepository: async (root, title) => void window.calls.push(`set-window ${root ?? 'null'} ${title}`),
      setThemeSource: async (t) => void window.calls.push(`theme ${t}`),
      setRemoteImageMode: async (mode) => void window.calls.push(`remote-images ${mode}`),
      allowRemoteImages: async (urls) => void window.calls.push(`allow-images ${urls.join(' ')}`),
      confirmRepositoryFolder: async (abs, purpose) => (window.calls.push(`confirm ${purpose} ${abs}`), window.allowFolders),
    },
    accounts: {
      status: async () => ({ provider: 'github', state: 'signed-out' }),
      // F3: the browser sign-in succeeds at once (main's device flow); a token only when it is `ghp_valid`.
      signIn: async (_p, so) =>
        so?.method === 'device'
          ? {
              provider: 'github',
              state: 'signed-in',
              login: 'maria-keller',
              method: 'device',
              accessUrl: 'https://github.com/apps/gitedit-md/installations/new',
            }
          : so?.token === 'ghp_valid'
            ? { provider: 'github', state: 'signed-in', login: 'maria-keller', method: 'pat' }
            : { provider: 'github', state: 'error', message: 'The token was rejected.' },
      signOut: async () => {},
    },
    clipboard: { writeText: async (t) => void copied.push(t) },
    // Settings → Checks "Open file": recorded like the shell's other calls (main opens it on the desktop).
    openRepositoryFile: async (path) => void opened.push(`open-file:${path}`),
    async chooseGitProgram() {
      const next = gitDialog.next;
      if (next === null) return null;
      if (next instanceof Error) throw next;
      return host.changeGitProgram({ inUse: { path: next, version: '2.51.0', source: 'chosen', supported: true }, chosenPath: next });
    },
    writeDelayMs: 30,
    onError: (err) => void errors.push(err),
    ...o.deps,
  };
  const comp = composeRealServices(deps);
  return {
    ...comp,
    host,
    workspace,
    markdown,
    checks,
    window,
    gitDialog,
    opened,
    copied,
    errors,
    async dispose() {
      await comp.services.repositories.close().catch(() => {});
      wsApi.dispose();
      ckApi.dispose();
    },
  };
}

/** Waits until `check` passes (polling; the watch pipeline and RPC are asynchronous). */
export async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      return await check();
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) throw last;
    await new Promise((r) => setTimeout(r, 15));
  }
}

export const bytes = (s: string) => new TextEncoder().encode(s);
export const text = (b: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b);
export { toDisposable };
