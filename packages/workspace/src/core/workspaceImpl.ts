import {
  comparePathKey,
  DisposableStore,
  Emitter,
  GitEditError,
  isGitEditError,
  toDisposable,
  ValueStore,
  type Disposable,
  type FileStat,
  type RelPath,
} from '@gitedit/platform';
import { DEFAULT_ENCODING, encode, gitBlobOid, tryDecode } from '@gitedit/text';
import type { SourceMap } from '@gitedit/markdown';
import { localPageReader } from '../pageReader';
import { REPO_CONFIG_PATH, type ResolvedConfig, type UserRepoOverrides } from '../config';
import { loadResolvedConfig } from '../config/io';
import * as editsModule from '../edits';
import { planEdit, type AppliedEdit, type EditApplier, type EditRequest, type PlannerContext, type WorkspaceEdit } from '../edits';
import { createLinkIndex, type LinkIndex } from '../links';
import { buildTree, diffTrees, type PageMeta, type TreePatch, type TreeSnapshot } from '../tree';
import { createDraftService } from '../drafts';
import {
  createEchoRegistry,
  createWatchPipeline,
  decideOpenFileReaction,
  ECHO_DELETED,
  type OpenFileReaction,
  type WatchPipeline,
  type WorkspaceChange,
} from '../watch';
import type { EditApplierDeps, OpenedFile, OpenWorkspaceOptions, QuickOpenItem, SaveResult, Workspace, WorkspacePorts } from '../workspace';
import { agentFileKind, detectAgentFiles } from '../tree/agents';
import { createFileFilter } from '../tree/build';
import { buildFolderIndex } from '../tree/folderIndex';
import { letterOf, type ListedFile, type RepoListing } from '../tree/listing';
import { loadTree, metaCacheKey, orderFilePaths, PageMetaCache, readOrderFiles, resolvePageMeta, treeInputFrom } from '../tree/loader';
import { extractPageMeta } from '../tree/meta';
import { isMarkdownPath, isUnder } from './paths';

/** Pause before an open file that could not be read is read once more (a lock held by another program). */
const UNREADABLE_RETRY_MS = 250;

/**
 * The workspace facade (D-18; IMPLEMENTATION 3.8 and 4 "Open a repository"). Ties config, the tree (cold/warm
 * builds, patches), the watch pipeline (echo-suppressed), drafts, open-file reactions, page I/O through the codec,
 * folder indexes, quick-open data and the edit planner/applier together over the ports.
 */
export async function openWorkspaceImpl(ports: WorkspacePorts, options: OpenWorkspaceOptions): Promise<Workspace> {
  const { fs, git, appData, repoId } = ports;
  const onError = options.onError ?? ((err: unknown) => console.error('[gitedit] workspace', err));
  const disposables = new DisposableStore();
  let disposed = false;
  let overrides: UserRepoOverrides = options.overrides;

  const configStore = new ValueStore<ResolvedConfig>(await loadResolvedConfig(fs, overrides, options.signal));
  const echoes = createEchoRegistry();
  const treePatches = new Emitter<TreePatch>();
  const changes = new Emitter<readonly WorkspaceChange[]>();
  const openFileReactions = new Emitter<OpenFileReaction>();
  disposables.add(treePatches);
  disposables.add(changes);
  disposables.add(openFileReactions);
  const drafts = createDraftService(appData.drafts, repoId);
  const links = options.linkIndex ?? lazyLinkIndex();
  const pageReader = options.pageReader ?? localPageReader();

  const profileOf = (c: ResolvedConfig) => ({ titleSource: c.repo.pages.titleSource, orderKey: c.repo.pages.orderKey });
  let cache = new PageMetaCache(appData, metaCacheKey(repoId), profileOf(configStore.get()));

  // --- model --------------------------------------------------------------------------------------------------
  let listing: RepoListing = { files: [], byPath: new Map(), status: [] };
  let meta = new Map<RelPath, PageMeta>();
  let orderFiles = new Map<RelPath, string[]>();
  let treeStore: ValueStore<TreeSnapshot> | null = null;

  const publish = (next: TreeSnapshot) => {
    if (!treeStore) {
      treeStore = new ValueStore(next);
      return;
    }
    const prev = treeStore.get();
    if (prev === next) return;
    const patch = diffTrees(prev, next);
    treeStore.set(next);
    treePatches.emit(patch);
  };

  const rebuild = () => {
    const config = configStore.get();
    const files = treeInputFrom(listing, config);
    const next = buildTree(files, meta, config, orderFiles, {
      ...(treeStore ? { previous: treeStore.get() } : {}),
      agentFiles: detectAgentFiles(listing.files, config.space.root),
      caseSensitive: fs.caps.caseSensitive,
      ...(options.rootPathLength !== undefined ? { rootPathLength: options.rootPathLength } : {}),
    });
    publish(next);
  };

  /** Full loads and content refreshes running (they read git status, which may predate a write landing meanwhile). */
  let refreshing = 0;
  const fullLoad = async (signal?: AbortSignal, onFirst?: () => void) => {
    let result: Awaited<ReturnType<typeof loadTree>>;
    refreshing++;
    try {
      result = await loadTree({ git, fs, cache }, configStore.get(), {
        ...(treeStore ? { previous: treeStore.get() } : {}),
        ...(signal ? { signal } : {}),
        caseSensitive: fs.caps.caseSensitive,
        ...(options.rootPathLength !== undefined ? { rootPathLength: options.rootPathLength } : {}),
        onPartial: (s) => {
          publish(s);
          onFirst?.();
        },
      });
    } finally {
      refreshing--;
    }
    listing = result.listing;
    meta = result.meta;
    orderFiles = result.orderFiles;
    for (const p of unlistedWrites) if (listing.byPath.has(p)) unlistedWrites.delete(p);
    publish(result.snapshot);
    onFirst?.();
  };

  // --- serialized background work ------------------------------------------------------------------------------
  let work: Promise<void> = Promise.resolve();
  let fullPending = false;
  const enqueue = (job: () => Promise<void>): Promise<void> => {
    const run = work.then(() => (disposed ? undefined : job()));
    work = run.catch((err) => {
      if (!disposed) onError(err);
    });
    return run;
  };
  const requestFull = (): Promise<void> => {
    if (fullPending) return work;
    fullPending = true;
    return enqueue(async () => {
      fullPending = false;
      await fullLoad();
    });
  };

  /**
   * Paths written while missing from the listing (a new file, or a gitignored one): one full load each, not one per
   * write; a full load that lists the path removes it from the set.
   */
  const unlistedWrites = new Set<RelPath>();

  /**
   * The queued (not yet started) content refresh and its paths. Refreshes are coalesced like `requestFull`: while one
   * waits, later requests add their paths to it, so writes faster than `git status` never pile up jobs (slow-disk
   * audit; D-36 writes every 0.5-2 s while the user types).
   */
  let contentQueued: { readonly paths: Set<RelPath>; readonly done: Promise<void> } | null = null;
  /** Content changes of known files: status for those paths, metadata from disk, rebuild (no full listing). */
  const contentRefresh = async (paths: readonly RelPath[]) => {
    if (!paths.every((p) => listing.byPath.has(p))) return requestFull();
    if (contentQueued) {
      for (const p of paths) contentQueued.paths.add(p);
      return contentQueued.done;
    }
    const pending = new Set(paths);
    const done = enqueue(async () => {
      if (contentQueued?.paths === pending) contentQueued = null;
      // A full load queued behind this job reads everything again.
      if (fullPending) return;
      const known = [...pending];
      // A full refresh may have run in between: fall back to one if a path is gone from the listing now.
      if (!known.every((p) => listing.byPath.has(p))) return fullLoad();
      refreshing++;
      try {
        const status = await git.status({ pathspec: known });
        const byPath = new Map(listing.byPath);
        const statusByPath = new Map(status.map((s) => [s.path, s]));
        for (const p of known) {
          const prev = byPath.get(p)!;
          const s = statusByPath.get(p);
          const dirty = s !== undefined && (s.kind === 'untracked' || s.kind === 'unmerged' || (s.kind === 'tracked' && s.worktree !== 'unmodified'));
          byPath.set(p, { ...prev, oid: dirty ? null : prev.indexOid, status: s ? letterOf(s) : null, deleted: false });
        }
        const files = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        listing = { files, byPath, status: mergeStatus(listing.status, status, known) };
        const config = configStore.get();
        const pages = known.filter(isMarkdownPath).map((p) => {
          const f = byPath.get(p)!;
          return { path: p, oid: f.oid, indexOid: f.indexOid, deleted: false };
        });
        if (pages.length) {
          const more = await resolvePageMeta(pages, cache, { git, fs }, profileOf(config));
          meta = new Map(meta);
          for (const [k, v] of more) meta.set(k, v);
        }
        if (known.some((p) => isOrderFile(p, config))) {
          orderFiles = config.repo.pages.order === 'orderFile' ? await readOrderFiles(orderFilePaths(listing, config), fs) : new Map();
        }
        rebuild();
      } finally {
        refreshing--;
      }
      if (cache.dirty) void cache.save().catch(onError);
    });
    // Failures reach `onError` through the queue.
    contentQueued = { paths: pending, done: done.catch(() => {}) };
    return contentQueued.done;
  };
  /** A rebuild from the current listing and metadata (an own write changed a title, nothing else); coalesced. */
  let rebuildQueued = false;
  const requestRebuild = () => {
    if (rebuildQueued || contentQueued || fullPending) return;
    rebuildQueued = true;
    void enqueue(async () => {
      rebuildQueued = false;
      rebuild();
    });
  };

  // --- own writes (D-36) -----------------------------------------------------------------------------------------
  /**
   * What the last own write of each path left on disk (by path key): the blob written and the file's stat right
   * after it. The next checked write of the path compares a fresh `stat` with it instead of reading and hashing the
   * whole file (D-36 writes an open page after every pause in typing; see {@link stillHoldsWrite} for when the stat is
   * trusted). Kept only on a volume known to be local ({@link trustsStats}). Forgotten on every change reported from
   * outside, every change the workspace applies or undoes, git operations that change the working tree, and when a
   * write fails or finds a conflict.
   */
  const writtenStats = new Map<string, WrittenStat>();
  /**
   * Whether a `stat` may stand in for reading the file: only on a volume the file system port knows to be local
   * (`FsCaps.localVolume`). NFS and SMB/CIFS clients cache attributes for one to several seconds and no watcher
   * reports another machine's changes, so there a `stat` can still show our write while the server holds theirs;
   * reading the file opens it, which asks the server again.
   */
  const trustsStats = fs.caps.localVolume === true;
  /** The write in flight per path key; forgetting the path drops it, so its stat is not remembered either. */
  const writesInFlight = new Map<string, symbol>();
  const statKey = (path: RelPath) => comparePathKey(path, fs.caps.caseSensitive);
  /** Forgets the remembered writes of `paths` and everything below them (a folder), or of every path (`null`). */
  const forgetWrites = (paths: readonly RelPath[] | null) => {
    if (paths === null) {
      writtenStats.clear();
      writesInFlight.clear();
      return;
    }
    for (const p of paths) {
      const k = statKey(p);
      for (const m of [writtenStats, writesInFlight]) for (const key of m.keys()) if (key === k || key.startsWith(`${k}/`)) m.delete(key);
    }
  };

  // --- open files (FR-REPO-09) ---------------------------------------------------------------------------------
  const openFiles = new Map<RelPath, Set<() => { readonly oid: string | null }>>();
  const hashOf = async (path: RelPath): Promise<string | null> => {
    try {
      return await gitBlobOid(await fs.readFile(path));
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return null;
      throw err;
    }
  };
  const checkOpenFiles = async (paths: readonly RelPath[] | null) => {
    const targets = paths ? paths.filter((p) => openFiles.has(p)) : [...openFiles.keys()];
    for (const path of targets) {
      const states = openFiles.get(path);
      if (!states?.size) continue;
      // Only a missing file is deleted. One that cannot be read now (locked by a virus scanner or a sync client) is
      // tried once more, then left alone: its editor keeps working on what it has (slow-disk audit).
      let diskOid: string | null;
      try {
        diskOid = await hashOf(path).catch(async () => {
          await new Promise((r) => setTimeout(r, UNREADABLE_RETRY_MS));
          return hashOf(path);
        });
      } catch (err) {
        onError(err);
        continue;
      }
      // What the file holds now also tells the echo registry: an own write it no longer holds is dropped (the disk
      // moved past it), so its bytes coming back later (a stash put back) are a change, not that write's echo. The
      // watcher may have named no paths for the change in between (an overflow, a rescan), which matched nothing.
      if (echoes.has?.(path) !== false) echoes.consume(path, diskOid ?? ECHO_DELETED);
      for (const state of states) {
        const reaction = decideOpenFileReaction(path, state(), diskOid);
        if (reaction) openFileReactions.emit(reaction);
      }
    }
  };

  // --- watch pipeline ---------------------------------------------------------------------------------------
  let pipeline: WatchPipeline | null = null;
  let relevantFor: { config: ResolvedConfig; test: (p: RelPath) => boolean } | null = null;
  /** Paths that can change the tree: tree files, agent files, order files, the config, open files. */
  const relevant = (p: RelPath): boolean => {
    const config = configStore.get();
    if (relevantFor?.config !== config) {
      const filter = createFileFilter(config);
      const orderFile = config.repo.pages.orderFile;
      relevantFor = {
        config,
        test: (x) =>
          filter(x) ||
          agentFileKind(x) !== null ||
          x === REPO_CONFIG_PATH ||
          x === orderFile ||
          x.endsWith(`/${orderFile}`) ||
          x === '.gitignore' ||
          x.endsWith('/.gitignore'),
      };
    }
    return relevantFor.test(p) || openFiles.has(p);
  };
  const onChanges = (batch: readonly WorkspaceChange[]) => {
    // Every change reported here was made outside GitEdit (own writes are echoes and never get here), also in files the
    // tree does not show: the next checked write of those paths reads them again.
    for (const c of batch) {
      if (c.kind === 'rescan') forgetWrites(null);
      else if (c.kind === 'content') forgetWrites(c.paths);
      else if (c.kind === 'structure') forgetWrites([...c.added, ...c.removed]);
    }
    changes.emit(batch);
    let full = false;
    let rescan = false;
    const content: RelPath[] = [];
    const touched: RelPath[] = [];
    let configChanged = false;
    for (const c of batch) {
      if (c.kind === 'rescan') full = rescan = true;
      else if (c.kind === 'git') full = true;
      else if (c.kind === 'structure') {
        // Build output and other files the tree never shows do not cost a rescan.
        const paths = [...c.added, ...c.removed].filter(relevant);
        if (paths.length) full = true;
        touched.push(...paths);
      } else {
        const paths = c.paths.filter(relevant);
        content.push(...paths);
        touched.push(...paths);
      }
    }
    if (touched.includes(REPO_CONFIG_PATH)) configChanged = true;
    if (configChanged) {
      void enqueue(() => reloadConfig(overrides));
      void enqueue(() => checkOpenFiles(null));
      return;
    }
    // The open-file check is queued behind the refresh, so `idle()` covers both.
    if (full) {
      void requestFull();
      void enqueue(() => checkOpenFiles(rescan ? null : touched));
    } else if (content.length) {
      void contentRefresh(content);
      void enqueue(() => checkOpenFiles(content));
    }
  };

  const startPipeline = async () => {
    if (options.watch === false) return;
    const w = typeof options.watch === 'object' ? options.watch : {};
    pipeline = createWatchPipeline(
      { watcher: ports.watcher, fs },
      {
        // Not the `exclude:` globs: pages excluded from the tree still link to pages in it, and the link index must
        // see their changes for renames and moves to rewrite those links (FR-LINK-02). They stay out of the tree and
        // cost no refresh (`relevant` leaves them out).
        ignore: ['**/node_modules/**'],
        echoes,
        hashOf,
        known: (p) => listing.byPath.has(p),
        ...(w.debounceMs !== undefined ? { debounceMs: w.debounceMs } : {}),
        ...(w.maxWaitMs !== undefined ? { maxWaitMs: w.maxWaitMs } : {}),
        ...(w.stormThreshold !== undefined ? { stormThreshold: w.stormThreshold } : {}),
      },
    );
    disposables.add(pipeline);
    disposables.addUnsubscribe(pipeline.changes.subscribe(onChanges));
    try {
      await pipeline.start();
    } catch (err) {
      // No watcher (the native watcher missing from a build, a folder the OS cannot watch): the repository still
      // opens and changes made outside GitEdit show on refresh, like the host's git-dir watcher (FR-REPO-09).
      if (isGitEditError(err, 'CANCELLED')) throw err;
      onError(err);
    }
  };

  const reloadConfig = async (next: UserRepoOverrides) => {
    overrides = next;
    const prev = configStore.get();
    const config = await loadResolvedConfig(fs, overrides);
    configStore.set(config);
    const prevProfile = profileOf(prev);
    const nextProfile = profileOf(config);
    if (prevProfile.titleSource !== nextProfile.titleSource || prevProfile.orderKey !== nextProfile.orderKey) {
      cache = new PageMetaCache(appData, metaCacheKey(repoId), nextProfile);
      meta = new Map();
    }
    const rootChanged = prev.space.root !== config.space.root;
    await fullLoad();
    if (rootChanged) changes.emit([{ kind: 'rescan', reason: 'docs-root-change' }]);
  };

  // --- initial load: resolve on the first snapshot ----------------------------------------------------------
  let resolveFirst!: () => void;
  const first = new Promise<void>((r) => (resolveFirst = r));
  const initial = enqueue(() => fullLoad(options.signal, resolveFirst));
  await Promise.race([first, initial]);
  if (!treeStore) await initial; // rethrows the load error
  const tree = treeStore!;

  disposables.add(
    git.onDidChange((e) => {
      // A switch, merge, rebase or sparse checkout rewrites working tree files (staging alone does not).
      if (e.kinds.some((k) => k === 'head' || k === 'operation' || k === 'worktree')) forgetWrites(null);
      if (e.kinds.some((k) => k === 'head' || k === 'index' || k === 'operation' || k === 'worktree')) void requestFull();
    }),
  );
  await startPipeline();

  // --- link index (background, best effort until @gitedit/markdown source maps exist) -----------------------
  let linkIndexing = false;
  const indexLinks = async () => {
    if (linkIndexing) return;
    linkIndexing = true;
    try {
      const pages = listing.files.filter((f) => !f.deleted && isMarkdownPath(f.path) && isUnder(f.path, configStore.get().space.root));
      for (let i = 0; i < pages.length; i += 50) {
        if (disposed) break;
        const chunk = pages.slice(i, i + 50).map((f) => f.path);
        const read = await fs.readMany(chunk);
        for (const [path, bytes] of read) {
          const text = tryDecode(bytes)?.text;
          if (text === undefined) continue;
          try {
            links.update(path, (await pageReader.read(text, path)).map);
          } catch (err) {
            if (isGitEditError(err, 'NOT_IMPLEMENTED')) throw err;
            if (disposed) break;
            // A page the Markdown parser cannot read within its limits (it runs out of stack on thousands of nested
            // quotes, or takes longer than its time limit in the reader's worker: R3-15, #186) is in the index without
            // links and headings, and the pages after it are indexed all the same (R3-14): one page ended the pass
            // before, and whoever waits for the index waited for the pages after it.
            links.update(path, EMPTY_SOURCE_MAP);
            onError(err);
          }
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    } catch (err) {
      if (!isGitEditError(err, 'NOT_IMPLEMENTED')) onError(err);
    } finally {
      linkIndexing = false;
    }
  };
  void initial.then(() => indexLinks()).catch(() => {});

  // --- applier ----------------------------------------------------------------------------------------------
  const applierDeps: EditApplierDeps = { repoId, fs, git, appData, echoes, links, tree: () => tree.get(), config: () => configStore.get(), pages: pageReader };
  let applier: EditApplier | null = null;
  const getApplier = (): EditApplier => {
    if (applier) return applier;
    const factory = options.createApplier ?? (editsModule as unknown as { createEditApplier?: (d: EditApplierDeps) => EditApplier }).createEditApplier;
    if (!factory) throw new GitEditError('NOT_IMPLEMENTED', 'workspace.EditApplier is not implemented yet.');
    applier = factory(applierDeps);
    return applier;
  };
  const applied = new Map<string, AppliedEdit>();

  const plannerContext = (): PlannerContext => ({
    tree: tree.get(),
    config: configStore.get(),
    links,
    async readText(path) {
      try {
        const bytes = await fs.readFile(path);
        const d = tryDecode(bytes);
        if (!d) return null;
        return { text: d.text, encoding: d.encoding, hash: await gitBlobOid(bytes) };
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) return null;
        throw err;
      }
    },
    async exists(path) {
      const st = await fs.stat(path);
      if (st) {
        const tc = await fs.trueCase(path).catch(() => path);
        return tc !== null && tc !== path ? 'case-mismatch' : true;
      }
      const lower = path.toLowerCase();
      for (const f of listing.files) if (!f.deleted && f.path.toLowerCase() === lower) return 'case-mismatch';
      return false;
    },
    async readRevision(rev, path) {
      // As a checkout writes it: git converts line endings on checkout (`core.autocrlf`, `eol` attributes) and runs
      // smudge filters, so the stored bytes need not be what the working tree has (NFR-10).
      return (await git.readBlob(rev, path, { filters: true })).bytes;
    },
    caseSensitive: fs.caps.caseSensitive,
    now: new Date(),
    author: null,
    pages: pageReader,
  });

  /** A write to a path the listing lacks: one full load lists it (a gitignored path stays unlisted, and is not loaded again). */
  const refreshUnlisted = (path: RelPath) => {
    if (unlistedWrites.has(path)) return;
    unlistedWrites.add(path);
    void requestFull().catch(() => {}); // reported through the queue's `onError`
  };

  /**
   * The checked, atomic write behind `saveFile` / `saveBytes` (FR-REPO-09, FR-GIT-11): `CONFLICT` unless the file
   * still holds `expectOid`. That check reads and hashes the whole file, except on a local volume when the file still
   * holds this workspace's last write of it by its stat ({@link stillHoldsWrite}; D-36 "Slow disks never hold up the
   * editors").
   */
  const writeChecked = async (path: RelPath, bytes: Uint8Array, o: { expectOid: string | null; signal?: AbortSignal }): Promise<SaveResult> => {
    const newOid = await gitBlobOid(bytes);
    const key = statKey(path);
    const st = await fs.stat(path);
    if (st && st.kind === 'file') {
      if (o.expectOid === null) {
        forgetWrites([path]);
        throw new GitEditError('CONFLICT', `"${path}" already exists.`, { details: { path } });
      }
      const own = writtenStats.get(key);
      const curOid =
        own && stillHoldsWrite(own, st, o.expectOid) ? own.oid : await gitBlobOid(await fs.readFile(path, o.signal ? { signal: o.signal } : undefined));
      if (curOid !== o.expectOid) {
        forgetWrites([path]);
        throw new GitEditError('CONFLICT', `"${path}" changed on disk since it was opened.`, { details: { path, expected: o.expectOid, actual: curOid } });
      }
      if (curOid === newOid) return { oid: newOid, stat: st, unchanged: true };
    } else if (o.expectOid !== null) {
      forgetWrites([path]);
      throw new GitEditError('CONFLICT', `"${path}" was deleted on disk since it was opened.`, { details: { path } });
    }
    // Forgotten while the write runs: a write that fails leaves nothing remembered.
    const token = Symbol(path);
    writtenStats.delete(key);
    writesInFlight.set(key, token);
    // The echo lives while the write runs and 5 s after it ended, however slow the disk (slow-disk audit, D-36).
    echoes.expect(path, newOid, Infinity);
    try {
      const stat = await fs.writeFile(path, bytes, { mkdirp: true, ifMtime: st ? st.mtimeMs : null, ...(o.signal ? { signal: o.signal } : {}) });
      // Not when the path was forgotten meanwhile (a change reported from outside, an applied change), nor when the
      // stat cannot be ours (another program's write landed between the rename and the stat).
      if (trustsStats && writesInFlight.get(key) === token && stat.kind === 'file' && stat.size === bytes.length)
        writtenStats.set(key, writtenStatOf(newOid, stat));
      return { oid: newOid, stat, unchanged: false };
    } finally {
      if (writesInFlight.get(key) === token) writesInFlight.delete(key);
      echoes.settle(path, newOid);
    }
  };

  /**
   * Whether an own write of `oid` leaves the listed file's status letter as it is, so its tree entry needs no refresh
   * (no git status, no disk read). D-36 writes a page every 0.5-2 s while the user types and a diagram 1 s after each
   * change: a file that was already changed and still differs from the index keeps its letter. While a refresh runs,
   * its status may predate this write, so one more refresh follows it.
   */
  const keepsStatusLetter = (entry: ListedFile, oid: string): boolean =>
    refreshing === 0 && entry.oid === null && entry.status !== null && !entry.deleted && entry.indexOid !== oid;

  const workspace: Workspace = {
    repoId,
    config: configStore,
    tree,
    changes,
    links,
    drafts,
    treePatches,
    openFileReactions,
    echoes,

    async readFile(path, o) {
      const bytes = await fs.readFile(path, o?.signal ? { signal: o.signal } : undefined);
      const stat = (await fs.stat(path)) ?? { path, kind: 'file' as const, size: bytes.length, mtimeMs: 0 };
      const oid = await gitBlobOid(bytes);
      const decoded = tryDecode(bytes);
      const config = configStore.get();
      const outside = !isUnder(path, config.space.root) && agentFileKind(path) === null && path !== REPO_CONFIG_PATH;
      if (!decoded) {
        return {
          path,
          text: new TextDecoder('utf-8').decode(bytes).replace(/\r\n?/g, '\n'),
          encoding: DEFAULT_ENCODING,
          oid,
          stat,
          readOnlyReason: 'This file is not UTF-8 or UTF-16 text, so it opens read-only.',
        } satisfies OpenedFile;
      }
      return { path, text: decoded.text, encoding: decoded.encoding, oid, stat, ...(outside ? { readOnlyReason: 'This file is outside the docs root.' } : {}) };
    },

    async saveFile(path, text, o): Promise<SaveResult> {
      const r = await writeChecked(path, encode(text, o.encoding), o);
      if (r.unchanged) return r;
      // The watcher drops our echo, so the tree learns about the save here.
      const entry = listing.byPath.get(path);
      if (!entry) {
        refreshUnlisted(path);
        return r;
      }
      const config = configStore.get();
      let titleChanged = false;
      if (isMarkdownPath(path)) {
        const next = extractPageMeta(text, profileOf(config));
        const prev = meta.get(path);
        titleChanged = !prev || !sameMeta(prev, next);
        if (titleChanged) {
          meta = new Map(meta);
          meta.set(path, next);
        }
      }
      // A page that keeps its status letter needs the tree rebuilt only for a new title.
      if (!keepsStatusLetter(entry, r.oid) || !isMarkdownPath(path) || isOrderFile(path, config)) void contentRefresh([path]);
      else if (titleChanged) requestRebuild();
      return r;
    },

    async saveBytes(path, bytes, o): Promise<SaveResult> {
      const r = await writeChecked(path, bytes, o);
      if (r.unchanged) return r;
      // The watcher drops our echo, so the tree learns about the write here: the diagram editor's first write of a
      // committed diagram shows its letter in the tree, the writes after it (1 s after each change, D-36) cost nothing
      // while it stays changed. A page or an order file written as bytes is refreshed every time (its metadata).
      const entry = listing.byPath.get(path);
      if (!entry) refreshUnlisted(path);
      else if (!keepsStatusLetter(entry, r.oid) || isMarkdownPath(path) || isOrderFile(path, configStore.get())) void contentRefresh([path]);
      return r;
    },

    async plan(request: EditRequest): Promise<WorkspaceEdit> {
      return planEdit(request, plannerContext());
    },

    async apply(edit) {
      const a = getApplier();
      // The paused pipeline matches the change's writes only once it resumes: their echoes live until then, however
      // long the change took on a slow disk (slow-disk audit, D-36).
      const release = echoes.hold();
      pipeline?.pause();
      // Moves, deletes and rewrites (also of open pages): the next checked write of every path reads it again.
      forgetWrites(null);
      let result: AppliedEdit;
      try {
        result = await a.apply(edit);
      } finally {
        forgetWrites(null);
        release();
        pipeline?.resume();
      }
      applied.set(result.id, result);
      await requestFull();
      return result;
    },

    async undo(appliedId) {
      const a = applied.get(appliedId);
      if (!a) throw new GitEditError('NOT_FOUND', 'There is no applied change with this id to undo.', { details: { appliedId } });
      const ap = getApplier();
      const release = echoes.hold();
      pipeline?.pause();
      forgetWrites(null);
      let result: AppliedEdit;
      try {
        result = await ap.undo(a);
      } finally {
        forgetWrites(null);
        release();
        pipeline?.resume();
      }
      applied.delete(appliedId);
      applied.set(result.id, result);
      await requestFull();
      return result;
    },

    async folderIndex(folder) {
      return buildFolderIndex(tree.get(), folder, { config: configStore.get(), git, fs });
    },

    async quickOpenItems(): Promise<readonly QuickOpenItem[]> {
      const snap = tree.get();
      const items: QuickOpenItem[] = [];
      let headingsOk = true;
      for (const n of snap.nodes.values()) {
        if (!n.pagePath) continue;
        items.push({ kind: 'page', title: n.title, path: n.pagePath });
        if (!headingsOk) continue;
        try {
          for (const h of links.headings(n.pagePath)) {
            items.push({ kind: 'heading', title: h.text, path: n.pagePath, anchor: h.slug, level: h.depth, pageTitle: n.title });
          }
        } catch {
          headingsOk = false; // link index not available yet
        }
      }
      return items;
    },

    async reload(next) {
      await enqueue(() => reloadConfig(next ?? overrides));
    },

    trackOpenFile(path, state): Disposable {
      let set = openFiles.get(path);
      if (!set) openFiles.set(path, (set = new Set()));
      set.add(state);
      return toDisposable(() => {
        const s = openFiles.get(path);
        s?.delete(state);
        if (s && !s.size) openFiles.delete(path);
      });
    },

    async refresh() {
      await requestFull();
    },

    async idle() {
      for (;;) {
        const w = work;
        await w;
        await pipeline?.flushNow();
        if (w === work) return;
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (cache.dirty) void cache.save().catch(onError);
      disposables.dispose();
    },
  };
  return workspace;
}

/** An own write as it was left on disk: the blob written and the file's stat right after it (D-36). */
interface WrittenStat {
  readonly oid: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number | undefined;
}

function writtenStatOf(oid: string, stat: FileStat): WrittenStat {
  return { oid, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
}

/**
 * Whether the file still holds the remembered own write by its stat alone, so a checked write that expects that write
 * may skip reading and hashing the whole file (D-36 "Slow disks never hold up the editors": an open page is written
 * after every pause in typing, a diagram 1 s after each change). Trusted only when the caller expects the write's
 * blob, size, modification time and inode (when the file system reports one, on both sides) are unchanged, and the
 * remembered modification time has a sub-second part.
 *
 * Whole-second times are never trusted, however long ago the write was: FAT keeps 2 s, HFS+, ext3 and some network
 * file systems keep 1 s, so another program's write of the same size within the same 1-2 s as ours keeps the time.
 * A rule on the age of the time (hash only within 2 s of now) would not catch it: the window is the timestamp step
 * our own write fell in, not the check's. A file system with sub-second times shows a whole second in about one write
 * in a thousand, which is then read once.
 *
 * Left to the other defences: another program's write in place, of the same size, within the clock tick of ours (a
 * few milliseconds where times are sub-second), or one of the same size landing between our rename and the stat the
 * write returned. On a local disk the watcher reports both, which forgets the write, and the host re-checks inode,
 * size and modification time right before its rename (`@gitedit/platform-node` `writeFile`).
 *
 * Asked only on a volume known to be local (`FsCaps.localVolume`). NFS and SMB/CIFS clients cache file attributes for
 * one to several seconds, and no watcher reports another machine's changes: a write from another machine within that
 * time would show this `stat`, the host's re-check would see the same cached stat, and the next write would replace it
 * without a `CONFLICT`. The full read opens the file, which makes the client ask the server again, so it catches that
 * write.
 */
function stillHoldsWrite(own: WrittenStat, st: FileStat, expectOid: string): boolean {
  return own.oid === expectOid && own.mtimeMs % 1000 !== 0 && st.size === own.size && st.mtimeMs === own.mtimeMs && st.ino === own.ino;
}

function sameMeta(a: PageMeta, b: PageMeta): boolean {
  return a.title === b.title && a.titleSource === b.titleSource && a.description === b.description && a.order === b.order && a.draft === b.draft;
}

function isOrderFile(path: RelPath, config: ResolvedConfig): boolean {
  const name = config.repo.pages.orderFile;
  return path === name || path.endsWith(`/${name}`);
}

function mergeStatus(prev: RepoListing['status'], next: RepoListing['status'], paths: readonly RelPath[]): RepoListing['status'] {
  const set = new Set(paths);
  return [...prev.filter((s) => !set.has(s.path)), ...next];
}

/** `createLinkIndex()` on first use, so an unimplemented link index does not break opening the workspace. */
function lazyLinkIndex(): LinkIndex {
  let inner: LinkIndex | null = null;
  const get = (): LinkIndex => (inner ??= createLinkIndex());
  return {
    resolve: (from, href) => get().resolve(from, href),
    backlinks: (path) => get().backlinks(path),
    brokenLinks: (scope) => get().brokenLinks(scope),
    headings: (page) => get().headings(page),
    update: (path, map) => get().update(path, map),
    remove: (path) => get().remove(path),
    get complete() {
      try {
        return get().complete;
      } catch {
        return false;
      }
    },
  };
}

/** The source map of a page the reader refused: no links, definitions, headings or footnotes. */
const EMPTY_SOURCE_MAP: SourceMap = { links: [], definitions: [], headings: [], footnotes: [] };
