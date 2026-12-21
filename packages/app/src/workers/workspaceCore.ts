import { DisposableStore, GitEditError, isGitEditError, type Disposable, type RelPath, type RepoId } from '@gitedit/platform';
import { createPingHandler, createRpc, createSwitchableRpc, fromMessagePort, type DomPortLike, type PingResult, type SwitchableRpc } from '@gitedit/rpc';
import { DEFAULT_ENCODING, diffToEdit, encode, gitBlobOid, tryDecode } from '@gitedit/text';
import { diagramFormatOf, extractDiagramXml, normalizeDiagramSave, type DiagramFormat } from '@gitedit/drawio';
import { markdownRefusalOf, type HeadingRef, type SourceMap } from '@gitedit/markdown';
import { createFullTextIndex, createQuickOpenIndex, type FullTextDocument, type FullTextIndex, type QuickOpenIndex } from '@gitedit/search';
import type { CommitInfo } from '@gitedit/git';
import {
  REPO_CONFIG_PATH,
  createEditApplier,
  createFileFilter,
  createLinkIndex,
  isMarkdownPath,
  listDocsRootCandidates,
  listRepository,
  openWorkspace,
  previewDocsRoot,
  readConfigText,
  setSpacesInConfigText,
  unusedAssets as findUnusedAssets,
  type AppliedEdit,
  type EditApplier,
  type EditRequest,
  type GitPort,
  type TreePatch,
  type TreeSnapshot,
  type WorkspaceEdit,
  type WorkspacePorts,
  type WritableLinkIndex,
  type Workspace,
  type WorkspaceChange,
} from '@gitedit/workspace';
import {
  takeDiskText,
  type AppliedSummary,
  type CommitSummaryData,
  type DiskChangeResult,
  type OpenState,
  type PageFile,
  type PlanSummary,
  type RegisteredRepository,
  type WorkspaceWorkerApi,
  type WorkspaceWorkerEvents,
} from './api';
import type { AppHostApi, AppHostClient, AppHostEvents } from './host';
import { createHostAppData, createHostFileSystem, createHostGitPort, createHostWatcher } from './hostPorts';
import {
  FULL_TEXT_SNAPSHOT_MAX_CHARS,
  FULL_TEXT_SNAPSHOT_VERSION,
  fullTextSnapshotKey,
  readSnapshot,
  snapshotPage,
  type FullTextSnapshot,
  type SnapshotPage,
} from './fullTextSnapshot';
import { searchDocument } from './searchDocument';
import { localPageParser, type PageParser } from './parseGuard';

/**
 * The workspace worker (IMPLEMENTATION 2.3, 3.8): `@gitedit/workspace` over host ports, plus the quick-open and
 * full-text indexes (`@gitedit/search`). Kept free of the worker global so tests run it in-process over a loopback RPC.
 *
 * Integration duties the facade leaves to its host (wfB review of workspace-edits):
 * - `applier.recover()` runs on open, and recovered changes stay undoable;
 * - the link index gets `setFiles` (assets and other files), page updates after saves and external edits, and
 *   `setComplete(true)` once every page is indexed, so link checks, unused assets and plans run on full data.
 */
export interface WorkspaceWorkerOptions {
  /** Pushes an event to the renderer (the worker's RPC `emit`). */
  readonly emit: <K extends keyof WorkspaceWorkerEvents & string>(event: K, payload: WorkspaceWorkerEvents[K]) => void;
  /** Use this host connection instead of one from `attachHost` (tests). */
  readonly host?: AppHostClient;
  /**
   * Builds the workspace ports of a repository over the host connection. Default: the adapters in `hostPorts.ts`;
   * the desktop worker entry passes `@gitedit/platform-electron`'s renderer proxies.
   */
  readonly createPorts?: (host: AppHostClient, repo: RegisteredRepository) => WorkspacePorts;
  /** Watch pipeline options (tests). */
  readonly watch?: boolean | { readonly debounceMs?: number; readonly maxWaitMs?: number; readonly stormThreshold?: number };
  readonly onError?: (err: unknown) => void;
  /**
   * Parses whole pages for the indexes (links, headings, full text) and page edits (R3-15, #186). The worker entries
   * pass a parse worker of their own (`createPageParser` over `spawnParseWorker`), which is ended when one page takes
   * the Markdown parser too long, so no page somebody pushed holds up the page tree, quick open or search. Default: in
   * this thread, without a time limit (tests).
   */
  readonly pages?: PageParser;
}

interface Registered {
  readonly info: RegisteredRepository;
  readonly ports: WorkspacePorts;
}

interface OpenWorkspace {
  readonly repoId: RepoId;
  readonly ws: Workspace;
  readonly ports: WorkspacePorts;
  readonly links: WritableLinkIndex;
  readonly applier: EditApplier;
  readonly plans: Map<string, WorkspaceEdit>;
  /** Changes finished by journal recovery (undoable through the applier directly). */
  readonly recovered: Map<string, AppliedEdit>;
  readonly openStates: Map<RelPath, { state: OpenState; tracking: Disposable }>;
  readonly disposables: DisposableStore;
  quick: QuickOpenIndex;
  quickRoot: RelPath;
  quickDirty: boolean;
  /** The tree quick open was last built from: a tree patch rebuilds it only when it changes a page's title or path. */
  quickTree: TreeSnapshot | null;
  files: { version: number; paths: readonly RelPath[] | null };
  /** The latest repository listing (blob oids drive the full-text sync). */
  listing: RepoListing | null;
  /** Full-text index of the docs root's pages (FR-SRCH-01, D-32). */
  readonly fullText: FullTextIndex;
  /**
   * Per indexed page: the blob oid its text came from, or `null` when it was read from disk or saved by us (dirty and
   * untracked pages; the watcher and saves keep those current). Pages loaded from the snapshot keep the oid they were
   * saved with, `''` for none: the next sync reads them again unless the listing has that very oid (F36).
   */
  readonly fullTextOids: Map<RelPath, string | null>;
  /** Loading the snapshot of the last session (F36); searches and the sync wait for it. */
  fullTextRestore: Promise<void> | null;
  /** The index changed since the snapshot was last written. */
  fullTextDirty: boolean;
  fullTextSaveTimer: ReturnType<typeof setTimeout> | null;
  /** Over {@link FULL_TEXT_SNAPSHOT_MAX_CHARS}: the old snapshot was deleted, nothing is written. */
  fullTextTooLarge: boolean;
  /** Docs root and title source the index was built for; a change rebuilds it. */
  fullTextKey: string;
  fullTextSync: Promise<void> | null;
  fullTextRerun: boolean;
  /** Re-read pages without an oid on the next sync too (after a rescan, when the watcher may have missed edits). */
  fullTextForce: boolean;
  /**
   * Pages the full-text sync could not index, by the blob oid of the bytes the Markdown parser threw on (R3-14): such
   * a page is not parsed again until its bytes change, and it does not end the pass for the pages after it.
   */
  readonly fullTextFailed: Map<RelPath, string>;
  /**
   * "Last change" per HEAD and page (a `git log --follow` each), keyed `head:path`: cleared when git changes
   * (commit, checkout, ref update), the files change structurally or the workspace rescans. Edits to a page's text do
   * not change its last commit.
   */
  readonly lastCommits: Map<string, Promise<CommitSummaryData | null>>;
  /**
   * Pages waiting for the indexer (links, headings, full text): the text of their latest write, or `null` to read the
   * disk (a change made elsewhere). A newer request replaces an older one. Written pages wait until no page was written
   * for {@link INDEX_DELAY_MS}; calls that need fresh entries index them first ({@link flushIndex}).
   */
  readonly pendingIndex: Map<RelPath, string | null>;
  indexTimer: ReturnType<typeof setTimeout> | null;
  indexRun: Promise<void> | null;
  /** `savePage` calls in flight: the indexer waits for them. */
  writing: number;
  indexing: boolean;
  closed: boolean;
}

type RepoListing = Awaited<ReturnType<typeof listRepository>>;

const RECENT_PAGES_LIMIT = 50;
/** File sizes the Unused files report asks the host for at once. */
const UNUSED_STAT_BATCH = 16;
/**
 * Quiet time after the last page write before the worker indexes what was written (slow-disk audit; D-36 writes every
 * 0.5-2 s while the user types). Longer than the 2 s maximum wait between writes, so typing never waits for a parse.
 */
const INDEX_DELAY_MS = 3000;
/**
 * Plans that look up which pages link where (link rewrites, asset travel): they need the pages written moments ago
 * indexed. `createChildPage` turns a leaf parent into a folder page (`setup.md` → `setup/README.md`) and rewrites its links.
 */
const LINK_PLANS: ReadonlySet<EditRequest['kind']> = new Set([
  'rename',
  'move',
  'duplicate',
  'delete',
  'createChildPage',
  'toFolderPage',
  'toLeafPage',
  'convertDiagram',
]);
/** Pages read per batch by the full-text sync; the worker answers queries between batches. */
const FULL_TEXT_BATCH = 50;
const recentPagesKey = (repoId: RepoId) => `repo/${repoId}/recent-pages`;
/** Pages loaded from the full-text snapshot between two breaks for other calls. */
const FULL_TEXT_RESTORE_BATCH = 200;
/** Quiet time before a changed full-text index is written to its snapshot (also written on close and after the cold sync). */
const FULL_TEXT_SAVE_DELAY_MS = 30_000;
/** `searchDocument` of a fixed page: a snapshot made by code that extracted pages differently is dropped (F36). */
let probe: string | null = null;
const fullTextProbe = () =>
  (probe ??= JSON.stringify(
    searchDocument(
      'docs/probe.md',
      '---\ntitle: Probe\ntags: [a]\nstatus: draft\nlang: de\n---\n# Probe *one*\n\n> [!NOTE]\n> Alert [link](x.md) `code`\n\n| a | b |\n| - | - |\n| c | d |\n\n<details><summary>S</summary></details>\n\n```mermaid\ngraph TD\n```\n\n```sh\nrun\n```\n\n$x^2$\n\n## Two\n\n- item\n',
    ),
  ));

export function createWorkspaceWorkerApi(o: WorkspaceWorkerOptions): WorkspaceWorkerApi & { dispose(): void } {
  const onError = o.onError ?? ((err: unknown) => console.error('[gitedit] workspace worker', err));
  const pages = o.pages ?? localPageParser();
  let host: AppHostClient | null = o.host ?? null;
  /** The host connection over every port `attachHost` hands in (B3: a new port after the host process restarted). */
  let hostConn: SwitchableRpc<AppHostApi, AppHostEvents> | null = null;
  const repos = new Map<RepoId, Registered>();
  let cur: OpenWorkspace | null = null;

  const requireHost = (): AppHostClient => {
    if (!host) throw new GitEditError('NO_REPOSITORY', 'The workspace worker has no host connection yet.');
    return host;
  };
  const registered = (repoId: RepoId): Registered => {
    const r = repos.get(repoId);
    if (!r) throw new GitEditError('NO_REPOSITORY', 'This repository is not open.', { details: { repoId } });
    return r;
  };
  const open = (): OpenWorkspace => {
    if (!cur || cur.closed) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
    return cur;
  };

  // --- link index completion -----------------------------------------------------------------------------------
  const indexPage = async (w: OpenWorkspace, path: RelPath, text?: string) => {
    if (!isMarkdownPath(path)) return;
    let t = text;
    if (t === undefined) {
      try {
        t = tryDecode(await w.ports.fs.readFile(path))?.text;
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) {
          w.links.remove(path);
          removeFullText(w, path);
          pages.forget(path);
          return;
        }
        throw err;
      }
      // Written or changed again while it was read: the newer text is indexed next.
      if (w.pendingIndex.has(path)) return;
    }
    if (t === undefined) return;
    // In the parse worker (R3-15, #186). An open page keeps its parse there: only the blocks around the change are
    // parsed again (same result as a full parse).
    const titleSource = w.ws.config.get().repo.pages.titleSource;
    let r: Awaited<ReturnType<PageParser['index']>>;
    try {
      r = await pages.index({
        text: t,
        ...(w.openStates.has(path) ? { keep: path } : {}),
        ...(searchable(w, path) ? { search: { path, titleSource } } : {}),
      });
    } catch (err) {
      if (w.closed || markdownRefusalOf(err) === null) throw err;
      // A text the Markdown parser cannot read within its limits (R3-15): the page keeps nothing of its text before
      // in the indexes, which would answer with links, headings and words it no longer has. The caller names it.
      const before = w.links.headings(path);
      w.links.update(path, EMPTY_SOURCE_MAP);
      updateQuickHeadings(w, path, before);
      removeFullText(w, path);
      throw err;
    }
    // Closed, or written again while it was parsed: the newer text is indexed next.
    if (w.closed || w.pendingIndex.has(path)) return;
    const before = w.links.headings(path);
    w.links.update(path, r.map);
    updateQuickHeadings(w, path, before);
    indexFullText(w, path, r.search, null);
    // Readable now: the blob the parser threw on is no longer what is known of the page.
    w.fullTextFailed.delete(path);
  };

  /** Indexes the pending pages one at a time, answering other calls in between. One run at a time. */
  const drainIndex = (w: OpenWorkspace): Promise<void> => {
    if (w.indexTimer !== null) clearTimeout(w.indexTimer);
    w.indexTimer = null;
    if (w.indexRun) return w.indexRun;
    const run = async () => {
      // A path requested again while the run goes on is visited again (Map iteration sees entries added meanwhile).
      for (const [path, text] of w.pendingIndex) {
        if (w.closed) return;
        w.pendingIndex.delete(path);
        await indexPage(w, path, text ?? undefined).catch((err) => {
          if (!w.closed) onError(err);
        });
        await sleep(0);
      }
    };
    const p = run().finally(() => {
      if (w.indexRun === p) w.indexRun = null;
    });
    w.indexRun = p;
    return p;
  };
  /** Indexes every pending page now: for calls that need the entries of pages written moments ago. */
  const flushIndex = async (w: OpenWorkspace) => {
    while (!w.closed && (w.pendingIndex.size || w.indexRun)) await drainIndex(w);
  };
  /** Starts the quiet time after a write; a write in flight when it ends starts it again. */
  const scheduleIndex = (w: OpenWorkspace) => {
    if (w.indexTimer !== null) clearTimeout(w.indexTimer);
    w.indexTimer = null;
    if (w.closed || !w.pendingIndex.size) return;
    w.indexTimer = setTimeout(() => {
      w.indexTimer = null;
      if (!w.writing) void drainIndex(w);
    }, INDEX_DELAY_MS);
  };

  // --- full-text index -----------------------------------------------------------------------------------------
  // Search finds the pages the page tree and Quick open show: Markdown files the tree's filter keeps (docs root,
  // `include` and `exclude`, no agent files; FR-SRCH-01, FR-REPO-05). The link index keeps every page (FR-LINK-02).
  const fullTextKeyOf = (w: OpenWorkspace) => {
    const c = w.ws.config.get();
    return [c.space.root, c.repo.pages.titleSource, ...c.repo.include, '\u0001', ...c.repo.exclude].join('\u0000');
  };
  const filters = new WeakMap<object, (path: RelPath) => boolean>();
  const searchable = (w: OpenWorkspace, path: RelPath): boolean => {
    const c = w.ws.config.get();
    let keep = filters.get(c);
    if (!keep) filters.set(c, (keep = createFileFilter(c)));
    return isMarkdownPath(path) && keep(path);
  };
  const removeFullText = (w: OpenWorkspace, path: RelPath) => {
    if (!w.fullText.has(path)) return;
    w.fullText.remove(path);
    w.fullTextOids.delete(path);
    fullTextChanged(w);
  };
  /** Puts a page's full-text document into the index (`null`: the page is not searchable). */
  const indexFullText = (w: OpenWorkspace, path: RelPath, doc: FullTextDocument | null, oid: string | null) => {
    if (!doc || !searchable(w, path)) return removeFullText(w, path);
    w.fullText.upsert(doc);
    const before = w.fullTextOids.get(path);
    w.fullTextOids.set(path, oid);
    // Pages without an oid are read again on the next start anyway: typing does not rewrite the snapshot. A page that
    // loses its oid does (the snapshot must not keep its new text with the old oid).
    if (oid !== null || typeof before === 'string') fullTextChanged(w);
  };

  // --- full-text snapshot (F36): the index of the last session, so the first search after a start answers at once --
  const fullTextChanged = (w: OpenWorkspace) => {
    w.fullTextDirty = true;
    if (w.fullTextSaveTimer === null && !w.closed) w.fullTextSaveTimer = setTimeout(() => void saveFullText(w), FULL_TEXT_SAVE_DELAY_MS);
  };
  /** Loads the snapshot into the (still empty) index; pages indexed meanwhile are newer and stay. */
  const restoreFullText = async (w: OpenWorkspace) => {
    const key = fullTextKeyOf(w);
    let pages: ReturnType<typeof readSnapshot> = null;
    try {
      pages = readSnapshot(await w.ports.appData.get<unknown>(fullTextSnapshotKey(w.repoId)), key, fullTextProbe());
    } catch (err) {
      if (!w.closed) onError(err);
    }
    // A sync that ran meanwhile (it waits for this, so only after a failure) or a new docs root wins.
    if (!pages || w.closed || w.fullTextKey !== '' || fullTextKeyOf(w) !== key) return;
    w.fullTextKey = key;
    for (let i = 0; i < pages.length; i++) {
      const { doc, oid } = pages[i]!;
      if (!w.fullText.has(doc.path) && searchable(w, doc.path)) {
        w.fullText.upsert(doc);
        w.fullTextOids.set(doc.path, oid ?? '');
      }
      // Let other calls through now and then (a large repository takes a moment).
      if (i % FULL_TEXT_RESTORE_BATCH === FULL_TEXT_RESTORE_BATCH - 1) {
        await sleep(0);
        if (w.closed || w.fullTextKey !== key) return;
      }
    }
  };
  /** Writes the snapshot when the index changed since the last one (too large: drops the old one instead). */
  const saveFullText = async (w: OpenWorkspace) => {
    if (w.fullTextSaveTimer !== null) clearTimeout(w.fullTextSaveTimer);
    w.fullTextSaveTimer = null;
    // A running sync saves when it ends (a long first sync is not written every 30 s).
    if (!w.fullTextDirty || w.fullTextKey === '' || w.fullTextRestore || w.fullTextSync) return;
    w.fullTextDirty = false;
    const pages: SnapshotPage[] = [];
    let chars = 0;
    for (const p of w.fullText.paths()) {
      const doc = w.fullText.get(p)!;
      chars += doc.text.length;
      const oid = w.fullTextOids.get(p);
      pages.push(snapshotPage(doc, oid ? oid : null));
    }
    const key = fullTextSnapshotKey(w.repoId);
    try {
      if (chars > FULL_TEXT_SNAPSHOT_MAX_CHARS) {
        if (!w.fullTextTooLarge) await w.ports.appData.delete(key);
        w.fullTextTooLarge = true;
      } else {
        w.fullTextTooLarge = false;
        await w.ports.appData.set(key, { v: FULL_TEXT_SNAPSHOT_VERSION, probe: fullTextProbe(), key: w.fullTextKey, pages } satisfies FullTextSnapshot);
      }
    } catch (err) {
      w.fullTextDirty = true;
      if (!w.closed) onError(err);
    }
  };

  /**
   * Brings the full-text index in line with the latest listing: drops pages the tree's filter no longer keeps, reads pages
   * whose blob oid changed (a checkout, pull or reset) or that were never indexed. Runs one pass at a time; a request
   * while a pass runs schedules one more.
   */
  const syncFullText = (w: OpenWorkspace): Promise<void> => {
    if (w.fullTextSync) {
      w.fullTextRerun = true;
      return w.fullTextSync;
    }
    const run = async () => {
      do {
        w.fullTextRerun = false;
        await syncFullTextOnce(w);
      } while (w.fullTextRerun && !w.closed);
    };
    const p = run()
      .catch((err) => {
        if (!w.closed) onError(err);
      })
      .finally(() => {
        if (w.fullTextSync === p) w.fullTextSync = null;
        // Saves skipped while the sync ran.
        if (w.fullTextDirty && w.fullTextSaveTimer === null && !w.closed) w.fullTextSaveTimer = setTimeout(() => void saveFullText(w), FULL_TEXT_SAVE_DELAY_MS);
      });
    w.fullTextSync = p;
    return p;
  };
  const syncFullTextOnce = async (w: OpenWorkspace) => {
    if (w.fullTextRestore) await w.fullTextRestore;
    const listing = w.listing;
    if (!listing || w.closed) return;
    const key = fullTextKeyOf(w);
    if (key !== w.fullTextKey) {
      w.fullText.clear();
      w.fullTextOids.clear();
      w.fullTextKey = key;
    }
    const force = w.fullTextForce;
    w.fullTextForce = false;
    const wanted = new Map<RelPath, string | null>();
    for (const f of listing.files) if (!f.deleted && searchable(w, f.path)) wanted.set(f.path, f.oid);
    // Deleting the current key while iterating a Map is safe.
    for (const p of w.fullText.paths()) if (!wanted.has(p)) removeFullText(w, p);
    for (const p of w.fullTextFailed.keys()) if (!wanted.has(p)) w.fullTextFailed.delete(p);
    const stale: RelPath[] = [];
    for (const [p, oid] of wanted) {
      const indexed = w.fullText.has(p);
      const known = w.fullTextOids.get(p);
      // The very blob the parser threw on: not read again. What the index has of the page is of other bytes (a
      // repair that was saved and then discarded, which a rescan reports without naming the page): it goes.
      if (oid !== null && w.fullTextFailed.get(p) === oid) {
        removeFullText(w, p);
        continue;
      }
      // A dirty page indexed from a blob, or loaded from the snapshot, may have changed in the working tree: read it.
      if (oid === null ? !indexed || force || typeof known === 'string' : !indexed || known !== oid) stale.push(p);
    }
    for (let i = 0; i < stale.length; i += FULL_TEXT_BATCH) {
      const chunk = stale.slice(i, i + FULL_TEXT_BATCH);
      const bytes = await w.ports.fs.readMany(chunk);
      const blobOids = await Promise.all(
        chunk.map(async (p) => {
          const b = bytes.get(p);
          return b ? await gitBlobOid(b) : null;
        }),
      );
      // A newer listing (or a rebuild) supersedes this pass.
      if (w.closed || w.listing !== listing || w.fullTextKey !== key) return void (w.fullTextRerun = !w.closed);
      const titleSource = w.ws.config.get().repo.pages.titleSource;
      for (const [i, p] of chunk.entries()) {
        const b = bytes.get(p);
        const t = b ? tryDecode(b)?.text : undefined;
        const blobOid = blobOids[i] ?? null;
        if (t === undefined || blobOid === null) {
          w.fullTextFailed.delete(p);
          removeFullText(w, p);
          continue;
        }
        // A page without an oid in the listing (changed, not committed) is read on every pass: the bytes the parser
        // refused are not parsed again, and the index has nothing of them.
        if (w.fullTextFailed.get(p) === blobOid) {
          removeFullText(w, p);
          continue;
        }
        // The listing's oid only when the bytes read are that blob: a page edited since the listing was taken keeps
        // none, so the snapshot never pairs newer text with an older oid (F36).
        const oid = wanted.get(p) ?? null;
        try {
          // In the parse worker (R3-15, #186): a page that takes the parser too long ends that worker, not this one.
          const r = await pages.index({ text: t, search: { path: p, titleSource } });
          if (w.closed || w.listing !== listing || w.fullTextKey !== key) return void (w.fullTextRerun = !w.closed);
          // Written meanwhile: the indexer has the newer text.
          if (w.pendingIndex.has(p)) continue;
          indexFullText(w, p, r.search, oid !== null && blobOid === oid ? oid : null);
          w.fullTextFailed.delete(p);
        } catch (err) {
          if (w.closed) return;
          if (markdownRefusalOf(err) === null) throw err;
          // One page the Markdown parser cannot read within its limits (it runs out of stack on thousands of nested
          // quotes, or takes longer than its time limit, R3-15) ended the pass before: no page after it was indexed,
          // in this pass and in every later one, and search did not find them (R3-14). It is left out, with what the
          // index had of it, named, and not read again until its bytes change; the pass goes on.
          removeFullText(w, p);
          w.fullTextFailed.set(p, blobOid);
          onError(err);
        }
      }
      // Let queries and other calls through between batches.
      await sleep(0);
    }
  };

  const refreshFiles = async (w: OpenWorkspace) => {
    const listing = await listRepository(w.ports.git);
    if (w.closed) return;
    const paths = listing.files.filter((f) => !f.deleted).map((f) => f.path);
    w.links.setFiles(paths);
    w.files = { version: w.files.version + 1, paths };
    w.listing = listing;
    o.emit('files-changed', { version: w.files.version });
    void syncFullText(w);
  };

  /** Waits for the facade's cold index pass, indexes what it skipped (pages outside the docs root), marks complete. */
  const completeLinkIndex = async (w: OpenWorkspace) => {
    w.indexing = true;
    try {
      await w.ws.idle();
      await refreshFiles(w);
      const pages = () => (w.files.paths ?? []).filter(isMarkdownPath);
      // The facade indexes the docs root in the background; give it time, then index the rest ourselves.
      const deadline = Date.now() + 30_000;
      while (!w.closed && Date.now() < deadline && pages().some((p) => isUnderRoot(p, w.ws.config.get().space.root) && !w.links.has(p))) {
        await sleep(100);
      }
      for (const p of pages()) {
        if (w.closed) return;
        if (!w.links.has(p)) await indexPage(w, p).catch(() => {});
      }
      await flushIndex(w);
      if (w.closed) return;
      w.links.setComplete(true);
      w.quickDirty = true;
      const size = ensureQuick(w).size;
      await syncFullText(w);
      if (w.closed) return;
      o.emit('search-ready', size);
      void saveFullText(w);
    } catch (err) {
      if (!w.closed) onError(err);
    } finally {
      w.indexing = false;
    }
  };

  const onWorkspaceChanges = (w: OpenWorkspace, batch: readonly WorkspaceChange[]) => {
    const content: RelPath[] = [];
    const removed: RelPath[] = [];
    let relist = false;
    let reread = false;
    // A rescan names no files; another docs root changes none.
    let unnamed = false;
    if (batch.some((c) => c.kind !== 'content')) w.lastCommits.clear();
    for (const c of batch) {
      if (c.kind === 'content') content.push(...c.paths);
      else if (c.kind === 'structure') {
        w.links.updateFiles({ added: c.added, removed: c.removed });
        removed.push(...c.removed);
        for (const p of c.removed) {
          // A removed folder: text written below it moments ago is not indexed, the disk is read (and finds it gone).
          for (const k of w.pendingIndex.keys())
            if (k.startsWith(`${p}/`)) {
              w.pendingIndex.set(k, null);
              reread = true;
            }
          if (isMarkdownPath(p)) {
            w.pendingIndex.delete(p);
            pages.forget(p);
            w.links.remove(p);
            removeFullText(w, p);
          }
        }
        content.push(...c.added);
        relist = true;
      } else {
        if (c.kind === 'rescan') {
          w.fullTextForce = true;
          if (c.reason !== 'docs-root-change') unnamed = true;
        }
        relist = true;
      }
    }
    if (content.length || removed.length || unnamed) {
      o.emit('content-changed', { paths: content, ...(removed.length ? { removed } : {}), ...(unnamed ? { unnamed } : {}) });
      for (const p of content) if (isMarkdownPath(p)) w.pendingIndex.set(p, null);
    }
    if (content.length || reread) void drainIndex(w);
    if (relist) void refreshFiles(w).catch(onError);
  };

  // --- quick open ------------------------------------------------------------------------------------------------
  const ensureQuick = (w: OpenWorkspace): QuickOpenIndex => {
    const root = w.ws.config.get().space.root;
    if (root !== w.quickRoot) {
      const recent = w.quick.recentPaths();
      w.quick = createQuickOpenIndex({ root, maxRecent: RECENT_PAGES_LIMIT });
      w.quick.setRecentPaths(recent);
      w.quickRoot = root;
      w.quickDirty = true;
    }
    if (w.quickDirty) {
      w.quickDirty = false;
      const tree = w.ws.tree.get();
      w.quickTree = tree;
      const items: { kind: 'page' | 'heading'; title: string; path: string; anchor?: string; level?: number; pageTitle?: string }[] = [];
      for (const n of tree.nodes.values()) {
        if (!n.pagePath) continue;
        items.push({ kind: 'page', title: n.title, path: n.pagePath });
        for (const h of w.links.headings(n.pagePath))
          items.push({ kind: 'heading', title: h.text, path: n.pagePath, anchor: h.slug, level: h.depth, pageTitle: n.title });
      }
      w.quick.setItems(items);
    }
    return w.quick;
  };

  /**
   * After a page was indexed: when its headings changed, its quick-open entry is replaced (no full rebuild per write;
   * titles arrive as tree patches).
   */
  const updateQuickHeadings = (w: OpenWorkspace, path: RelPath, before: readonly HeadingRef[]) => {
    const after = w.links.headings(path);
    if (w.quickDirty || w.quickRoot !== w.ws.config.get().space.root || sameHeadings(before, after)) return;
    const nodes = w.ws.tree.get().nodes;
    let node = nodes.get(path);
    if (node?.pagePath !== path) {
      node = undefined;
      for (const n of nodes.values()) if (n.pagePath === path) node = n;
    }
    if (!node) return;
    w.quick.update({ upsert: [{ path, title: node.title, headings: after.map((h) => ({ text: h.text, anchor: h.slug, level: h.depth })) }] });
  };

  // --- helpers -----------------------------------------------------------------------------------------------------
  const summaryOfPlan = (e: WorkspaceEdit): PlanSummary => ({
    id: e.id,
    label: e.label,
    request: stripBytes(e.request),
    files: e.files,
    summary: e.summary,
    warnings: e.warnings,
    needsConfirmation: e.needsConfirmation,
    resultPath: e.resultPath,
    ...(e.asset ? { asset: e.asset } : {}),
    ...(e.followUps ? { followUps: e.followUps } : {}),
  });
  const summaryOfApplied = (a: AppliedEdit, planId: string, undoable: boolean): AppliedSummary => ({
    id: a.id,
    planId,
    label: a.edit.label,
    message: a.message,
    resultPath: a.edit.resultPath,
    appliedAt: a.appliedAt,
    changedPaths: a.changedPaths,
    openDocumentEdits: a.openDocumentEdits.map((d) => ({
      path: d.path,
      edits: d.edits,
      ...(d.movedFrom !== undefined ? { movedFrom: d.movedFrom } : {}),
      ...(d.fromOid !== undefined ? { fromOid: d.fromOid } : {}),
      ...(d.toOid !== undefined ? { toOid: d.toOid } : {}),
    })),
    moves: a.moves ?? [],
    warnings: a.warnings ?? [],
    undoable,
  });
  const afterApply = (w: OpenWorkspace, a: AppliedEdit) => {
    w.quickDirty = true;
    // Pages the change deleted or moved away leave search now, not once the listing that follows is in (a git status,
    // slow on a slow disk); moved pages come back at their new paths with it.
    const gone = a.edit.ops.flatMap((op) => (op.op === 'delete' ? [op.path] : op.op === 'move' ? [op.from] : []));
    if (gone.length) for (const p of w.fullText.paths()) if (gone.some((g) => p === g || p.startsWith(`${g}/`))) removeFullText(w, p);
    void refreshFiles(w).catch(onError);
    // A page written moments ago that the change rewrote, moved or deleted, itself or with its folder: its pending
    // text is stale, the disk is read instead (a deleted page leaves the link and search indexes then).
    const touched = (p: RelPath) => a.changedPaths.some((c) => p === c || p.startsWith(`${c}/`));
    for (const p of w.pendingIndex.keys()) if (touched(p)) w.pendingIndex.set(p, null);
  };

  const closeCurrent = async () => {
    const w = cur;
    cur = null;
    if (!w || w.closed) return;
    // The index as it is now, for the next session (closing the repository or switching to another; when the app
    // quits, the worker may be gone first: the next open checks every oid anyway).
    await saveFullText(w);
    w.closed = true;
    if (w.indexTimer !== null) clearTimeout(w.indexTimer);
    if (w.fullTextSaveTimer !== null) clearTimeout(w.fullTextSaveTimer);
    for (const s of w.openStates.values()) s.tracking.dispose();
    w.openStates.clear();
    w.disposables.dispose();
    w.ws.dispose();
  };

  const api: WorkspaceWorkerApi & { dispose(): void } = {
    ...createPingHandler('workspace-worker'),

    async attachHost(port) {
      const rpc = createRpc<AppHostApi, Record<string, never>, AppHostEvents>(
        fromMessagePort(port as unknown as DomPortLike),
        {},
        { name: 'workspace-worker->host' },
      );
      // One connection for good: the ports, watchers and listeners built over it follow a restarted host (B3, NFR-05).
      if (!hostConn) {
        hostConn = createSwitchableRpc<AppHostApi, AppHostEvents>({ name: 'workspace-worker->host' });
        host = hostConn as unknown as AppHostClient;
      }
      hostConn.attach(rpc);
    },
    async pingHost(payload): Promise<PingResult> {
      return requireHost().remote.ping(payload);
    },

    async registerRepository(info) {
      const h = requireHost();
      repos.set(info.repoId, { info, ports: (o.createPorts ?? defaultPorts)(h, info) });
    },
    async docsRootCandidates(repoId) {
      return listDocsRootCandidates(registered(repoId).ports);
    },
    async previewDocsRoot(repoId, root) {
      return previewDocsRoot(registered(repoId).ports, root);
    },
    async writeSharedSpaces(repoId, spaces) {
      const { fs } = registered(repoId).ports;
      const before = await readConfigText(fs);
      let encoding = DEFAULT_ENCODING;
      if (before !== null) {
        const d = tryDecode(await fs.readFile(REPO_CONFIG_PATH));
        if (d) encoding = d.encoding;
      }
      const text = setSpacesInConfigText(before === '\u0000' ? null : before, spaces);
      const st = await fs.stat(REPO_CONFIG_PATH);
      await fs.writeFile(REPO_CONFIG_PATH, encode(text, encoding), { mkdirp: true, ifMtime: st ? st.mtimeMs : null });
      if (cur && cur.repoId === repoId) await cur.ws.reload();
    },

    async open(repoId, opts) {
      await closeCurrent();
      const { ports, info } = registered(repoId);
      const links = createLinkIndex();
      let applier: EditApplier | null = null;
      const ws = await openWorkspace(ports, {
        overrides: opts.overrides,
        linkIndex: links,
        pageReader: pages,
        createApplier: (deps) => (applier ??= createEditApplier(deps)),
        rootPathLength: opts.rootPathLength ?? info.rootPath.length,
        ...(o.watch !== undefined ? { watch: o.watch } : {}),
        onError,
      });
      applier ??= createEditApplier({
        repoId,
        fs: ports.fs,
        git: ports.git,
        appData: ports.appData,
        echoes: ws.echoes,
        links,
        tree: () => ws.tree.get(),
        config: () => ws.config.get(),
        pages,
      });
      const root = ws.config.get().space.root;
      const quick = createQuickOpenIndex({ root, maxRecent: RECENT_PAGES_LIMIT });
      const w: OpenWorkspace = {
        repoId,
        ws,
        ports,
        links,
        applier,
        plans: new Map(),
        recovered: new Map(),
        openStates: new Map(),
        disposables: new DisposableStore(),
        quick,
        quickRoot: root,
        quickDirty: true,
        quickTree: null,
        files: { version: 0, paths: null },
        listing: null,
        fullText: createFullTextIndex(),
        fullTextOids: new Map(),
        fullTextRestore: null,
        fullTextDirty: false,
        fullTextSaveTimer: null,
        fullTextTooLarge: false,
        fullTextKey: '',
        fullTextSync: null,
        fullTextRerun: false,
        fullTextForce: false,
        fullTextFailed: new Map(),
        lastCommits: new Map(),
        pendingIndex: new Map(),
        indexTimer: null,
        indexRun: null,
        writing: 0,
        indexing: true,
        closed: false,
      };
      cur = w;
      try {
        const recent = await ports.appData.get<string[]>(recentPagesKey(repoId));
        if (Array.isArray(recent)) quick.setRecentPaths(recent.filter((p) => typeof p === 'string'));
      } catch {
        // no history yet
      }
      // Journal recovery (NFR-05): finish or roll back a change a crash interrupted, before anything else writes.
      const recovered: { id: string; message: string }[] = [];
      try {
        for (const a of await applier.recover()) {
          w.recovered.set(a.id, a);
          recovered.push({ id: a.id, message: a.message });
        }
        if (recovered.length) await ws.refresh();
      } catch (err) {
        onError(err);
      }
      w.disposables.addUnsubscribe(
        ws.treePatches.subscribe((patch) => {
          if (!w.quickDirty && changesQuickOpen(w.quickTree, patch)) w.quickDirty = true;
          o.emit('tree-patch', patch);
        }),
      );
      w.disposables.addUnsubscribe(
        ws.config.subscribe((c) => {
          o.emit('config', c);
          // A new docs root or title source rebuilds the full-text index.
          if (w.fullTextKey !== '' && fullTextKeyOf(w) !== w.fullTextKey) void syncFullText(w);
        }),
      );
      w.disposables.addUnsubscribe(ws.openFileReactions.subscribe((r) => o.emit('open-file', r)));
      w.disposables.addUnsubscribe(ws.changes.subscribe((batch) => onWorkspaceChanges(w, batch)));
      w.fullTextRestore = restoreFullText(w).finally(() => {
        w.fullTextRestore = null;
      });
      void completeLinkIndex(w);
      return { tree: ws.tree.get(), config: ws.config.get(), recovered };
    },
    async reload(overrides) {
      const w = open();
      await w.ws.reload(overrides);
      w.quickDirty = true;
      return { tree: w.ws.tree.get(), config: w.ws.config.get() };
    },
    async close() {
      await closeCurrent();
    },
    async tree() {
      return open().ws.tree.get();
    },
    async idle() {
      const w = open();
      await w.ws.idle();
      while (w.indexing && !w.closed) await sleep(20);
      await flushIndex(w);
    },
    async watcherIdle() {
      await open().ws.idle();
    },

    async readPage(path): Promise<PageFile> {
      const w = open();
      const f = await w.ws.readFile(path);
      const undecodable = f.readOnlyReason !== undefined && tryDecode(await w.ports.fs.readFile(path)) === null;
      return {
        path: f.path,
        text: f.text,
        encoding: f.encoding,
        oid: f.oid,
        mtimeMs: f.stat.mtimeMs,
        // A repository the shell shows read-only (the web app until it writes, D-60) makes every page read-only.
        readOnlyReason: f.readOnlyReason ?? w.ports.git.caps.readOnlyReason ?? null,
        undecodable,
      };
    },
    async diskChange(path, dc): Promise<DiskChangeResult> {
      const w = open();
      let f: Awaited<ReturnType<Workspace['readFile']>>;
      try {
        f = await w.ws.readFile(path);
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) return { kind: 'missing' };
        throw err;
      }
      if (dc.knownOid !== undefined && f.oid === dc.knownOid) return { kind: 'same', oid: f.oid };
      // The merge and the diff run here, not on the renderer main thread (D-36 "Slow disks never hold up the editors").
      const t = takeDiskText(path, dc.base ?? dc.ours, dc.ours, f.text);
      return {
        kind: 'changed',
        file: { text: f.text, oid: f.oid, encoding: f.encoding },
        // The file's text crosses the port once when the editor takes it as it is (and on a conflict: nothing is taken).
        ...(t.next !== f.text && !t.conflict ? { merged: t.next } : {}),
        edits: t.edits,
        conflict: t.conflict,
      };
    },
    async savePage(path, text, so) {
      const w = open();
      w.writing++;
      try {
        const r = await w.ws.saveFile(path, text, { encoding: so.encoding, expectOid: so.expectOid });
        const s = w.openStates.get(path);
        if (s) s.state = { oid: r.oid };
        // Answered as soon as the file is written: the page is indexed once the writes pause (slow-disk audit).
        if (!r.unchanged && isMarkdownPath(path)) w.pendingIndex.set(path, text);
        return { oid: r.oid, unchanged: r.unchanged };
      } finally {
        w.writing--;
        scheduleIndex(w);
      }
    },
    async diagramRead(path) {
      const w = open();
      const format = diagramFormatOfPath(path);
      const bytes = await w.ports.fs.readFile(path);
      const xml = await extractDiagramXml(bytes, format);
      if (xml === null)
        throw new GitEditError('PARSE_ERROR', `"${path.slice(path.lastIndexOf('/') + 1)}" holds no diagram data, so it cannot be edited as a diagram.`, {
          details: { path },
        });
      return { xml, oid: await gitBlobOid(bytes) };
    },
    async diagramSave(path, o) {
      const w = open();
      const format = diagramFormatOfPath(path);
      let baseline: Uint8Array | null = null;
      try {
        baseline = await w.ports.fs.readFile(path);
      } catch (err) {
        if (!isGitEditError(err) || err.code !== 'NOT_FOUND') throw err;
      }
      const out = await normalizeDiagramSave({
        format,
        path,
        baseline,
        xml: o.xml,
        ...(o.image !== undefined ? { image: o.image } : {}),
        ...(o.imagePage !== undefined ? { imagePage: o.imagePage } : {}),
        ...(o.imagePageId !== undefined ? { imagePageId: o.imagePageId } : {}),
      });
      // The disk already shows this diagram (possibly written elsewhere meanwhile): nothing to write, no conflict.
      if (!out.bytes && baseline) return settleDiagram(w, path, await gitBlobOid(baseline), true);
      if (!out.bytes) throw new GitEditError('INTERNAL', 'The diagram could not be encoded.');
      // `expectOid: null` writes a file that was deleted on disk back ("Keep mine", FR-REPO-09); it never overwrites.
      const r = await w.ws.saveBytes(path, out.bytes, { expectOid: o.expectOid });
      return settleDiagram(w, path, r.oid, r.unchanged);
    },
    async diagramEncode(o) {
      const out = await normalizeDiagramSave({
        format: o.format,
        path: o.seed,
        baseline: null,
        xml: o.xml,
        ...(o.image !== undefined ? { image: o.image } : {}),
        ...(o.imagePage !== undefined ? { imagePage: o.imagePage } : {}),
      });
      return out.bytes!;
    },
    async trackOpen(path, state) {
      const w = open();
      const existing = w.openStates.get(path);
      if (existing) {
        existing.state = state;
        return;
      }
      const entry: { state: OpenState; tracking: Disposable } = { state, tracking: { dispose() {} } };
      entry.tracking = w.ws.trackOpenFile(path, () => entry.state);
      w.openStates.set(path, entry);
    },
    async untrackOpen(path) {
      const w = cur;
      const e = w?.openStates.get(path);
      if (!w || !e) return;
      e.tracking.dispose();
      w.openStates.delete(path);
      // A pending last write still re-parses from it; the parse worker drops it at the next request without `keep`.
      if (!w.pendingIndex.has(path)) pages.forget(path);
    },

    async draftReconcile(path, disk) {
      const w = open();
      return w.ws.drafts.reconcile(path, disk, async (oid) => {
        for await (const [, bytes] of w.ports.git.readBlobs([oid])) return tryDecode(bytes)?.text ?? null;
        return null;
      });
    },
    async draftDiscard(path) {
      await open().ws.drafts.discard(path);
    },
    async draftList() {
      return open().ws.drafts.list();
    },

    async plan(request) {
      const w = open();
      // Link rewrites look up the pages that link to what moves: pages written moments ago included.
      if (LINK_PLANS.has(request.kind)) await flushIndex(w);
      const edit = await w.ws.plan(request);
      w.plans.set(edit.id, edit);
      return summaryOfPlan(edit);
    },
    async apply(planId) {
      const w = open();
      const edit = w.plans.get(planId);
      if (!edit) throw new GitEditError('STALE_PLAN', 'This change was already applied or discarded. Plan it again.', { retryable: true });
      w.plans.delete(planId);
      const a = await w.ws.apply(edit);
      afterApply(w, a);
      return summaryOfApplied(a, planId, true);
    },
    async discardPlan(planId) {
      cur?.plans.delete(planId);
    },
    async undo(appliedId) {
      const w = open();
      const rec = w.recovered.get(appliedId);
      let a: AppliedEdit;
      if (rec) {
        // Not through the facade: its echoes are held like those of `ws.undo`, so slow writes are not reported back.
        const release = w.ws.echoes.hold();
        try {
          a = await w.applier.undo(rec);
        } finally {
          release();
        }
        w.recovered.delete(appliedId);
        await w.ws.refresh();
      } else a = await w.ws.undo(appliedId);
      afterApply(w, a);
      return summaryOfApplied(a, appliedId, false);
    },

    async folderIndex(folder) {
      return open().ws.folderIndex(folder);
    },
    async resolveLink(fromPage, href) {
      const w = open();
      const t = w.links.resolve(fromPage, href);
      // `#x` is checked against the page's headings: a heading typed moments ago counts.
      if (t.kind !== 'anchor' || !w.pendingIndex.has(fromPage)) return t;
      await flushIndex(w);
      return w.links.resolve(fromPage, href);
    },
    async aiPageLinks(path, text) {
      const w = open();
      await flushIndex(w);
      // In the parse worker (R3-15, #186): a page past the parser's limits is refused (`PARSE_ERROR`), not read here.
      const { map } = await pages.read(text, path);
      const lineStarts = [0];
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
      const lineOf = (offset: number) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (lineStarts[mid]! <= offset) lo = mid;
          else hi = mid - 1;
        }
        return lo + 1;
      };
      const definitions = new Map(map.definitions.map((d) => [d.normalizedLabel, d.dest ?? '']));
      const links = map.links.map((l) => {
        const href = l.dest ?? (l.label ? (definitions.get(l.label) ?? '') : '');
        const t = href ? w.links.resolve(path, href) : ({ kind: 'invalid', reason: 'empty' } as const);
        const line = lineOf(l.range.from);
        switch (t.kind) {
          case 'page':
            return { href, target: `${t.path}${t.anchor ? `#${t.anchor}` : ''}`, kind: 'page' as const, broken: !t.exists, line };
          case 'asset':
            return { href, target: t.path, kind: 'asset' as const, broken: !t.exists, line };
          case 'folder':
            return { href, target: t.path, kind: 'folder' as const, broken: !t.exists, line };
          case 'anchor':
            return { href, target: `#${t.anchor}`, kind: 'anchor' as const, broken: !t.slugExists, line };
          case 'external':
            return { href, target: t.url, kind: 'external' as const, broken: false, line };
          case 'outside':
            return { href, target: t.path ?? href, kind: 'other' as const, broken: false, line };
          default:
            return { href, target: href, kind: 'other' as const, broken: true, line };
        }
      });
      const backlinks = [...new Set(w.links.backlinks(path).map((b) => b.from))].filter((p) => p !== path);
      return { links, backlinks };
    },
    async aiFileUsers(path) {
      const w = open();
      await flushIndex(w);
      return [...new Set(w.links.backlinks(path).map((b) => b.from))];
    },
    async unusedAssets(scope) {
      const w = open();
      await w.ws.idle();
      // The cold index pass (open, rescan) decides what is used: wait for it, then for pages written moments ago.
      while (w.indexing && !w.closed) await sleep(20);
      await flushIndex(w);
      if (!w.links.complete) return { complete: false, files: [] };
      const tree = w.ws.tree.get();
      const paths = findUnusedAssets(tree, w.links, scope ?? tree.docsRoot);
      // The listing has no sizes (git's index does not keep them): the report shows what deleting frees. A few stats at a
      // time, so thousands of old screenshots do not flood the host.
      const files: { path: RelPath; sizeBytes: number | null }[] = [];
      for (let i = 0; i < paths.length && !w.closed; i += UNUSED_STAT_BATCH) {
        const batch = paths.slice(i, i + UNUSED_STAT_BATCH);
        files.push(
          ...(await Promise.all(
            batch.map(async (path) => {
              const known = tree.nodes.get(path)?.sizeBytes;
              if (known !== undefined) return { path, sizeBytes: known };
              const st = await w.ports.fs.stat(path).catch(() => null);
              return { path, sizeBytes: st?.kind === 'file' ? st.size : null };
            }),
          )),
        );
      }
      return { complete: true, files };
    },
    async fileList() {
      const w = open();
      if (w.files.paths === null) await refreshFiles(w);
      return { version: w.files.version, paths: w.files.paths ?? [] };
    },

    async quickOpen(query, qo) {
      const w = open();
      const index = ensureQuick(w);
      const r = index.search(query, { currentPage: qo.currentPage ?? null });
      return { ...r, indexing: w.indexing || !w.ws.tree.get().titlesComplete };
    },
    async recordVisit(path) {
      const w = open();
      w.quick.recordVisit(path);
      const recent = w.quick.recentPaths();
      void w.ports.appData.set(recentPagesKey(w.repoId), recent.slice(0, RECENT_PAGES_LIMIT)).catch(onError);
      return recent;
    },
    async recentPaths() {
      return open().quick.recentPaths();
    },
    async fullTextSearch(query, so) {
      const w = open();
      if (w.fullTextRestore) await w.fullTextRestore;
      await flushIndex(w);
      const r = w.fullText.query(query, so.filters, {
        ...(so.limit !== undefined ? { limit: so.limit } : {}),
        ...(so.languages ? { languages: so.languages } : {}),
        ...(so.signal ? { signal: so.signal } : {}),
      });
      return { ...r, indexing: w.indexing || w.fullTextSync !== null, indexed: w.fullText.size, facets: w.fullText.facets() };
    },

    lastCommit(path, head) {
      const w = open();
      const load = async () => {
        for await (const c of w.ports.git.log({ paths: [path], follow: true, limit: 1 })) return commitSummary(c, path);
        return null;
      };
      if (head === undefined) return load();
      const key = `${head ?? ''}:${path}`;
      let p = w.lastCommits.get(key);
      if (!p) {
        p = load();
        w.lastCommits.set(key, p);
        p.catch(() => w.lastCommits.get(key) === p && w.lastCommits.delete(key));
      }
      return p;
    },
    async revision(path, sha) {
      const w = open();
      let found: CommitInfo | null = null;
      for await (const c of w.ports.git.log({ paths: [path], follow: true })) {
        if (c.oid === sha || c.oid.startsWith(sha)) {
          found = c;
          break;
        }
      }
      if (!found) for await (const c of w.ports.git.log({ rev: sha, limit: 1 })) found = c;
      if (!found) throw new GitEditError('INVALID_REF', `There is no commit ${sha.slice(0, 7)}.`, { details: { sha } });
      const pathAtRevision = found.pathAtCommit ?? path;
      const { bytes } = await w.ports.git.readBlob(found.oid, pathAtRevision);
      const d = tryDecode(bytes);
      return {
        path,
        pathAtRevision,
        commit: commitSummary(found, pathAtRevision),
        text: d?.text ?? new TextDecoder('utf-8').decode(bytes),
        encoding: d?.encoding ?? DEFAULT_ENCODING,
        undecodable: d === null,
      };
    },
    async readRevisionText(rev, path) {
      const w = open();
      try {
        const { oid, bytes } = await w.ports.git.readBlob(rev, path);
        const d = tryDecode(bytes);
        return d ? { text: d.text, encoding: d.encoding, oid } : null;
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) return null;
        throw err;
      }
    },

    dispose() {
      void closeCurrent();
      hostConn?.close();
      hostConn = null;
    },
  };
  return api;
}

/** The workspace ports over the app's own host adapters (`hostPorts.ts`). */
export function defaultPorts(h: AppHostClient, info: RegisteredRepository): WorkspacePorts {
  const git: GitPort = createHostGitPort(h, info.repoId, info.gitCaps);
  return {
    repoId: info.repoId,
    fs: createHostFileSystem(h, info.repoId, info.fsCaps),
    git,
    watcher: createHostWatcher(h, info.repoId),
    appData: createHostAppData(h),
  };
}

function commitSummary(c: CommitInfo, path: RelPath): CommitSummaryData {
  return { sha: c.oid, subject: c.subject, authorName: c.author.name, date: c.author.date, pathAtCommit: c.pathAtCommit ?? path };
}

/** Whether a tree patch adds, removes, moves or retitles a page (a new status letter leaves quick open as it is). */
function changesQuickOpen(built: TreeSnapshot | null, patch: TreePatch): boolean {
  if (!built) return true;
  if (patch.removals.some((id) => built.nodes.get(id)?.pagePath)) return true;
  return patch.upserts.some((n) => {
    const was = built.nodes.get(n.id);
    return was ? was.title !== n.title || (was.pagePath ?? null) !== (n.pagePath ?? null) : Boolean(n.pagePath);
  });
}

function sameHeadings(a: readonly HeadingRef[], b: readonly HeadingRef[]): boolean {
  return a.length === b.length && a.every((h, i) => h.text === b[i]!.text && h.slug === b[i]!.slug && h.depth === b[i]!.depth);
}

function isUnderRoot(path: RelPath, root: RelPath): boolean {
  return root === '' || path === root || path.startsWith(`${root}/`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Plans echo their request; asset bytes do not need to travel back to the renderer. */
function stripBytes<T extends { kind: string }>(request: T): T {
  if (request.kind !== 'insertAsset' && request.kind !== 'createFile' && request.kind !== 'convertDiagram') return request;
  return { ...request, bytes: new Uint8Array(0) };
}

function diagramFormatOfPath(path: RelPath): DiagramFormat {
  const format = diagramFormatOf(path);
  if (!format) throw new GitEditError('INVALID_ARGUMENT', `"${path}" is not a draw.io diagram (.drawio, .drawio.svg or .drawio.png).`, { details: { path } });
  return format;
}

/** After a diagram save: an open diagram editor's tracked state follows (no `open-file` reaction for our own write). */
function settleDiagram(w: { readonly openStates: Map<RelPath, { state: OpenState }> }, path: RelPath, oid: string, unchanged: boolean) {
  const s = w.openStates.get(path);
  if (s) s.state = { oid };
  return { oid, unchanged };
}

/** The source map of a page the parse worker refused: no links, definitions, headings or footnotes. */
const EMPTY_SOURCE_MAP: SourceMap = { links: [], definitions: [], headings: [], footnotes: [] };
