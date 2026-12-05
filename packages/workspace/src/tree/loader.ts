import { isGitEditError, throwIfAborted, type AppDataStore, type FileSystem, type RelPath } from '@gitedit/platform';
import { tryDecode } from '@gitedit/text';
import type { ResolvedConfig } from '../config';
import type { AgentFileEntry, PageMeta, TreeInputFile, TreeSnapshot } from '../tree';
import { buildTree, parseOrderFile } from '../tree';
import type { GitPort } from '../workspace';
import { isMarkdownPath, isUnder } from '../core/paths';
import { detectAgentFiles } from './agents';
import { createFileFilter } from './build';
import { listRepository, type ListedFile, type RepoListing } from './listing';
import { decodeHead, extractPageMeta, META_HEAD_BYTES, metaProfileKey, type MetaProfile } from './meta';

/**
 * Cold and warm tree builds (NFR-02, IMPLEMENTATION 3.8 "Cold build on desktop reads from the git object database"):
 * `ls-files -s` + `status` (one listing), page metadata from the OID-keyed cache, missing clean pages from one
 * `readBlobs` batch (`cat-file --batch`), and only dirty/untracked pages (plus `.order` files) from disk.
 */

const EMPTY_META: PageMeta = Object.freeze({ title: null, titleSource: null, description: null, order: null, draft: false });

type CompactMeta = [title: string | null, source: 'f' | 'h' | null, description: string | null, order: number | null, draft: 0 | 1];

interface StoredCache {
  readonly profile: string;
  readonly entries: Record<string, CompactMeta>;
}

/** App-data key of the per-repo metadata cache. */
export function metaCacheKey(repoId: string): string {
  return `repo/${repoId}/page-meta`;
}

/**
 * Page metadata keyed by git blob OID (content addressing, IMPLEMENTATION 2.5): valid forever for the same scanner
 * version and profile (`titleSource`, `orderKey`). Persisted in app data, never in the repo.
 */
export class PageMetaCache {
  readonly #store: Pick<AppDataStore, 'get' | 'set'> | null;
  readonly #key: string;
  readonly #profile: string;
  #entries = new Map<string, PageMeta>();
  #dirty = false;
  #loaded = false;

  constructor(store: Pick<AppDataStore, 'get' | 'set'> | null, key: string, profile: MetaProfile) {
    this.#store = store;
    this.#key = key;
    this.#profile = metaProfileKey(profile);
  }

  get size(): number {
    return this.#entries.size;
  }

  get dirty(): boolean {
    return this.#dirty;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#store) return;
    let stored: StoredCache | undefined;
    try {
      stored = await this.#store.get<StoredCache>(this.#key);
    } catch {
      stored = undefined; // a broken cache is a cold cache
    }
    if (!stored || stored.profile !== this.#profile || typeof stored.entries !== 'object' || stored.entries === null) return;
    for (const [oid, c] of Object.entries(stored.entries)) {
      if (!Array.isArray(c) || c.length < 5) continue;
      this.#entries.set(oid, {
        title: c[0],
        titleSource: c[1] === 'f' ? 'frontmatter' : c[1] === 'h' ? 'h1' : null,
        description: c[2],
        order: c[3],
        draft: c[4] === 1,
      });
    }
  }

  get(oid: string): PageMeta | undefined {
    return this.#entries.get(oid);
  }

  set(oid: string, meta: PageMeta): void {
    this.#entries.set(oid, meta);
    this.#dirty = true;
  }

  /** Writes the cache, keeping only `live` OIDs when given (bounded size). */
  async save(live?: ReadonlySet<string>): Promise<void> {
    if (!this.#store) return;
    if (live) {
      for (const oid of this.#entries.keys()) {
        if (!live.has(oid)) {
          this.#entries.delete(oid);
          this.#dirty = true;
        }
      }
    }
    if (!this.#dirty) return;
    const entries: Record<string, CompactMeta> = {};
    for (const [oid, m] of this.#entries) {
      entries[oid] = [m.title, m.titleSource === 'frontmatter' ? 'f' : m.titleSource === 'h1' ? 'h' : null, m.description, m.order, m.draft ? 1 : 0];
    }
    this.#dirty = false;
    await this.#store.set(this.#key, { profile: this.#profile, entries } satisfies StoredCache);
  }
}

export interface PageRef {
  readonly path: RelPath;
  /** Content OID when the working tree equals a blob; `null` = read from disk. */
  readonly oid: string | null;
  readonly indexOid?: string | null;
  readonly deleted?: boolean;
}

export interface MetaLoadStats {
  cacheHits: number;
  blobReads: number;
  diskReads: number;
}

/**
 * Resolves metadata for `pages`: cache hits first, then one `readBlobs` batch for the clean misses, then a
 * `readMany` for dirty files (and blobs the object database does not have, e.g. in partial clones).
 */
export async function resolvePageMeta(
  pages: readonly PageRef[],
  cache: PageMetaCache,
  deps: { git: Pick<GitPort, 'readBlobs'>; fs: Pick<FileSystem, 'readMany'> },
  profile: MetaProfile,
  o: { signal?: AbortSignal; stats?: MetaLoadStats } = {},
): Promise<Map<RelPath, PageMeta>> {
  const out = new Map<RelPath, PageMeta>();
  const blobPaths = new Map<string, RelPath[]>();
  const disk: RelPath[] = [];
  const stats = o.stats;
  for (const p of pages) {
    const key = p.oid ?? (p.deleted ? (p.indexOid ?? null) : null);
    if (key) {
      const hit = cache.get(key);
      if (hit) {
        out.set(p.path, hit);
        if (stats) stats.cacheHits++;
        continue;
      }
      const list = blobPaths.get(key);
      if (list) list.push(p.path);
      else blobPaths.set(key, [p.path]);
    } else if (!p.deleted) disk.push(p.path);
  }
  if (blobPaths.size) {
    const pending = new Map(blobPaths);
    try {
      for await (const [oid, bytes] of deps.git.readBlobs([...blobPaths.keys()], o.signal ? { signal: o.signal } : undefined)) {
        const paths = pending.get(oid);
        if (!paths) continue;
        pending.delete(oid);
        const text = decodeHead(bytes);
        const meta = text === null ? EMPTY_META : extractPageMeta(text, profile);
        cache.set(oid, meta);
        for (const p of paths) out.set(p, meta);
        if (stats) stats.blobReads++;
      }
    } catch (err) {
      if (!isGitEditError(err, 'NOT_IMPLEMENTED', 'UNSUPPORTED', 'NOT_FOUND', 'GIT_FAILED')) throw err;
    }
    throwIfAborted(o.signal);
    for (const paths of pending.values()) for (const p of paths) disk.push(p);
  }
  if (disk.length) {
    const read = await deps.fs.readMany(disk, { maxBytes: META_HEAD_BYTES, ...(o.signal ? { signal: o.signal } : {}) });
    for (const [path, bytes] of read) {
      const text = decodeHead(bytes);
      out.set(path, text === null ? EMPTY_META : extractPageMeta(text, profile));
      if (stats) stats.diskReads++;
    }
  }
  return out;
}

/** Reads `.order` files (always from disk: they are tiny and the working tree is the truth). Keyed by folder. */
export async function readOrderFiles(paths: readonly RelPath[], fs: Pick<FileSystem, 'readMany'>, signal?: AbortSignal): Promise<Map<RelPath, string[]>> {
  const out = new Map<RelPath, string[]>();
  if (!paths.length) return out;
  const read = await fs.readMany(paths, signal ? { signal } : undefined);
  for (const [path, bytes] of read) {
    const text = tryDecode(bytes)?.text;
    if (text === undefined) continue;
    out.set(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', parseOrderFile(text));
  }
  return out;
}

export interface TreeLoadInput {
  readonly git: Pick<GitPort, 'indexEntries' | 'status' | 'readBlobs'>;
  readonly fs: Pick<FileSystem, 'readMany'>;
  readonly cache: PageMetaCache;
}

export interface TreeLoadResult {
  readonly snapshot: TreeSnapshot;
  readonly listing: RepoListing;
  readonly meta: Map<RelPath, PageMeta>;
  readonly orderFiles: Map<RelPath, string[]>;
  readonly agentFiles: readonly AgentFileEntry[];
  readonly timings: { listMs: number; metaMs: number; buildMs: number; totalMs: number; firstSnapshotMs: number };
  readonly stats: MetaLoadStats;
}

/** Files of the listing that the tree shows or counts (docs root + filters), as tree input. */
export function treeInputFrom(listing: RepoListing, config: ResolvedConfig): TreeInputFile[] {
  const filter = createFileFilter(config);
  const out: TreeInputFile[] = [];
  for (const f of listing.files) if (filter(f.path)) out.push(toInput(f));
  return out;
}

function toInput(f: ListedFile): TreeInputFile {
  return { path: f.path, oid: f.oid, status: f.status, ...(f.deleted ? { deleted: true } : {}) };
}

/** `.order` files under the docs root (FR-TREE-04, Azure DevOps Wiki format). */
export function orderFilePaths(listing: RepoListing, config: ResolvedConfig): RelPath[] {
  const name = config.repo.pages.orderFile;
  const root = config.space.root;
  return listing.files.filter((f) => !f.deleted && isUnder(f.path, root) && (f.path === name || f.path.endsWith(`/${name}`))).map((f) => f.path);
}

/** Pages (Markdown files) among the tree input, as metadata requests. */
export function pageRefsOf(listing: RepoListing, files: readonly TreeInputFile[]): PageRef[] {
  const out: PageRef[] = [];
  for (const f of files) {
    if (!isMarkdownPath(f.path)) continue;
    const l = listing.byPath.get(f.path);
    out.push({ path: f.path, oid: f.oid, indexOid: l?.indexOid ?? null, deleted: l?.deleted ?? false });
  }
  return out;
}

/**
 * The full pipeline: listing → order files → cached metadata → first snapshot (`onPartial`, titles pending on a
 * cold cache) → missing metadata → final snapshot. Saves the cache when it changed.
 */
export async function loadTree(
  input: TreeLoadInput,
  config: ResolvedConfig,
  o: {
    previous?: TreeSnapshot;
    signal?: AbortSignal;
    rootPathLength?: number;
    caseSensitive?: boolean | 'unknown';
    onPartial?: (snapshot: TreeSnapshot) => void;
    now?: () => number;
  } = {},
): Promise<TreeLoadResult> {
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  await input.cache.load();
  const listing = await listRepository(input.git, o.signal ? { signal: o.signal } : {});
  const t1 = now();
  const files = treeInputFrom(listing, config);
  const agentFiles = detectAgentFiles(listing.files, config.space.root);
  const orderPaths = orderFilePaths(listing, config);
  const orderFiles = config.repo.pages.order === 'orderFile' ? await readOrderFiles(orderPaths, input.fs, o.signal) : new Map<RelPath, string[]>();
  const refs = pageRefsOf(listing, files);
  const profile: MetaProfile = { titleSource: config.repo.pages.titleSource, orderKey: config.repo.pages.orderKey };
  const stats: MetaLoadStats = { cacheHits: 0, blobReads: 0, diskReads: 0 };

  // Cached metadata first: on a warm cache this is everything.
  const meta = new Map<RelPath, PageMeta>();
  const missing: PageRef[] = [];
  for (const r of refs) {
    const key = r.oid ?? (r.deleted ? (r.indexOid ?? null) : null);
    const hit = key ? input.cache.get(key) : undefined;
    if (hit) {
      meta.set(r.path, hit);
      stats.cacheHits++;
    } else missing.push(r);
  }
  const buildOpts = {
    agentFiles,
    ...(o.rootPathLength !== undefined ? { rootPathLength: o.rootPathLength } : {}),
    ...(o.caseSensitive !== undefined ? { caseSensitive: o.caseSensitive } : {}),
  };
  let snapshot = buildTree(files, meta, config, orderFiles, { ...buildOpts, ...(o.previous ? { previous: o.previous } : {}) });
  const firstSnapshotMs = now() - t0;
  let metaMs = 0;
  if (missing.length) {
    o.onPartial?.(snapshot);
    const tm = now();
    const more = await resolvePageMeta(missing, input.cache, input, profile, { ...(o.signal ? { signal: o.signal } : {}), stats });
    metaMs = now() - tm;
    for (const [k, v] of more) meta.set(k, v);
    // Pages whose content could not be read (vanished meanwhile) fall back to their file name.
    for (const r of missing) if (!meta.has(r.path)) meta.set(r.path, EMPTY_META);
    snapshot = buildTree(files, meta, config, orderFiles, { ...buildOpts, previous: snapshot });
  }
  const t2 = now();
  if (input.cache.dirty) {
    const live = new Set<string>();
    for (const f of listing.files) if (isMarkdownPath(f.path) && f.indexOid) live.add(f.indexOid);
    for (const f of listing.files) if (f.oid) live.add(f.oid);
    void input.cache.save(live).catch(() => {});
  }
  return {
    snapshot,
    listing,
    meta,
    orderFiles,
    agentFiles,
    stats,
    timings: { listMs: t1 - t0, metaMs, buildMs: t2 - t1 - metaMs, totalMs: t2 - t0, firstSnapshotMs },
  };
}
