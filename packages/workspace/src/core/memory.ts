import {
  GitEditError,
  isGitEditError,
  toDisposable,
  type AppDataStore,
  type DirEntry,
  type Disposable,
  type Draft,
  type DraftStore,
  type DraftSummary,
  type FileStat,
  type FileSystem,
  type FsCaps,
  type RelPath,
  type WatchEvent,
  type Watcher,
  type WriteOptions,
} from '@gitedit/platform';
import { gitBlobOid } from '@gitedit/text';
import type { CommitInfo, FileChange, GitCapabilities, LogOptions, RepoChange, RepoChangeKind, RepoSnapshot, StatusEntry } from '@gitedit/git';
import ignore, { type Ignore } from 'ignore';
import type { GitPort } from '../workspace';

/**
 * In-memory ports for tests, the gallery and other packages' unit tests (NFR-13): a byte-exact {@link FileSystem}
 * with watch events, a tiny git repository implementing {@link GitPort} (HEAD, index, worktree, `.gitignore` via the
 * `ignore` package, status letters, blobs, log), an {@link AppDataStore} with drafts, and a manual {@link Watcher}.
 * They follow the port contracts (error codes, sorting) but make no attempt at performance.
 */

// --- file system ------------------------------------------------------------------------------------------------

export interface MemoryFileSystem extends FileSystem {
  /** Convenience: writes UTF-8 text (no codec; tests pass exactly the bytes they want). */
  writeText(path: RelPath, text: string): void;
  readText(path: RelPath): string;
  /** Files currently present, sorted. */
  list(): RelPath[];
  /** Subscribes to raw change events (used by {@link createMemoryWatcher}). */
  onEvent(cb: (e: WatchEvent) => void): Disposable;
}

export function createMemoryFileSystem(initial: Readonly<Record<RelPath, string | Uint8Array>> = {}, caps: Partial<FsCaps> = {}): MemoryFileSystem {
  const files = new Map<RelPath, { bytes: Uint8Array; mtimeMs: number }>();
  const dirs = new Set<RelPath>();
  const listeners = new Set<(e: WatchEvent) => void>();
  let clock = 1_700_000_000_000;
  const tick = () => (clock += 1000);
  const enc = new TextEncoder();
  const fsCaps: FsCaps = {
    caseSensitive: true,
    unicodeNormalizing: false,
    symlinks: false,
    execBit: false,
    dirRename: 'atomic',
    watch: 'internal',
    trash: false,
    localVolume: true,
    ...caps,
  };
  const key = (p: RelPath) => (fsCaps.caseSensitive === true ? p : p.toLowerCase());
  const findKey = (p: RelPath): RelPath | undefined => {
    if (files.has(p)) return p;
    if (fsCaps.caseSensitive === true) return undefined;
    const k = key(p);
    for (const f of files.keys()) if (key(f) === k) return f;
    return undefined;
  };
  const emit = (e: WatchEvent) => {
    for (const l of listeners) l(e);
  };
  const isDir = (p: RelPath) => {
    if (p === '') return true;
    const k = key(p);
    for (const d of dirs) if (key(d) === k) return true;
    for (const f of files.keys()) if (key(f).startsWith(`${k}/`)) return true;
    return false;
  };
  const notFound = (p: RelPath) => new GitEditError('NOT_FOUND', `"${p}" does not exist.`, { details: { path: p } });
  const put = (p: RelPath, bytes: Uint8Array) => {
    const existing = findKey(p);
    const target = existing ?? p;
    files.set(target, { bytes: new Uint8Array(bytes), mtimeMs: tick() });
    emit({ type: existing ? 'update' : 'create', path: target });
  };
  for (const [p, v] of Object.entries(initial)) files.set(p, { bytes: typeof v === 'string' ? enc.encode(v) : new Uint8Array(v), mtimeMs: tick() });

  const fs: MemoryFileSystem = {
    caps: fsCaps,
    async stat(p) {
      const f = findKey(p);
      if (f !== undefined) {
        const e = files.get(f)!;
        return { path: f, kind: 'file', size: e.bytes.length, mtimeMs: e.mtimeMs };
      }
      if (isDir(p)) return { path: p, kind: 'dir', size: 0, mtimeMs: 0 };
      return null;
    },
    async statMany(ps) {
      return Promise.all(ps.map((p) => fs.stat(p)));
    },
    async readFile(p) {
      const f = findKey(p);
      if (f === undefined) throw notFound(p);
      return new Uint8Array(files.get(f)!.bytes);
    },
    async readMany(ps, o) {
      const out = new Map<RelPath, Uint8Array>();
      for (const p of ps) {
        const f = findKey(p);
        if (f === undefined) continue;
        const b = files.get(f)!.bytes;
        out.set(p, new Uint8Array(o?.maxBytes !== undefined && b.length > o.maxBytes ? b.subarray(0, o.maxBytes) : b));
      }
      return out;
    },
    async writeFile(p, d, o: WriteOptions = {}): Promise<FileStat> {
      const existing = findKey(p);
      if (o.ifMtime !== undefined) {
        if (o.ifMtime === null && existing !== undefined) throw new GitEditError('CONFLICT', `"${p}" already exists.`, { details: { path: p } });
        if (o.ifMtime !== null && (existing === undefined || files.get(existing)!.mtimeMs !== o.ifMtime)) {
          throw new GitEditError('CONFLICT', `"${p}" changed on disk.`, { details: { path: p } });
        }
      }
      const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      if (!o.mkdirp && parent && !isDir(parent)) throw notFound(parent);
      put(p, d);
      const f = findKey(p)!;
      return { path: f, kind: 'file', size: d.length, mtimeMs: files.get(f)!.mtimeMs };
    },
    async readDir(p) {
      const k = p === '' ? '' : `${key(p)}/`;
      const out = new Map<string, DirEntry>();
      for (const f of files.keys()) {
        if (!key(f).startsWith(k)) continue;
        const rest = f.slice(k.length);
        const slash = rest.indexOf('/');
        if (slash < 0) out.set(rest, { name: rest, kind: 'file' });
        else out.set(rest.slice(0, slash), { name: rest.slice(0, slash), kind: 'dir' });
      }
      for (const d of dirs) {
        if (!key(d).startsWith(k) || key(d) === key(p)) continue;
        const rest = d.slice(k.length);
        const name = rest.split('/')[0]!;
        if (!out.has(name)) out.set(name, { name, kind: 'dir' });
      }
      if (!out.size && !isDir(p)) throw notFound(p);
      return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
    async *walk(p, o) {
      const visit = async function* (dir: RelPath): AsyncGenerator<RelPath> {
        for (const e of await fs.readDir(dir)) {
          const path = dir === '' ? e.name : `${dir}/${e.name}`;
          if (o?.ignore?.(path, e.kind)) continue;
          if (e.kind === 'dir') {
            if (o?.includeDirs) yield path;
            yield* visit(path);
          } else yield path;
        }
      };
      yield* visit(p);
    },
    async mkdir(p, o) {
      dirs.add(p);
      if (o?.recursive) for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
    },
    async rename(from, to, o) {
      const f = findKey(from);
      // Like the Node file system: a file and a folder never replace each other, a folder is never merged into an
      // existing one (only an empty folder is replaced, with `overwrite`), and nothing moves into itself.
      const sameEntry = key(from) === key(to);
      if (!sameEntry && key(to).startsWith(`${key(from)}/`)) {
        throw new GitEditError('INVALID_ARGUMENT', `Cannot move "${from}" into itself.`, { details: { from, to } });
      }
      if (f !== undefined) {
        const target = findKey(to);
        if (target === undefined && !sameEntry && isDir(to)) {
          throw new GitEditError('INVALID_ARGUMENT', `Could not move "${from}" to "${to}": a file and a folder cannot replace each other.`, {
            details: { from, to },
          });
        }
        if (target !== undefined && target !== f && !o?.overwrite) throw new GitEditError('ALREADY_EXISTS', `"${to}" already exists.`);
        const e = files.get(f)!;
        files.delete(f);
        if (target !== undefined) files.delete(target);
        files.set(to, { bytes: e.bytes, mtimeMs: tick() });
        emit({ type: 'delete', path: f });
        emit({ type: 'create', path: to });
        return;
      }
      if (!isDir(from)) throw notFound(from);
      const k = `${key(from)}/`;
      if (!sameEntry) {
        if (findKey(to) !== undefined) {
          throw new GitEditError('INVALID_ARGUMENT', `Could not move "${from}" to "${to}": a file and a folder cannot replace each other.`, {
            details: { from, to },
          });
        }
        if (isDir(to)) {
          const tk = `${key(to)}/`;
          const full = [...files.keys()].some((p) => key(p).startsWith(tk)) || [...dirs].some((d) => key(d).startsWith(tk));
          if (full || !o?.overwrite) {
            throw new GitEditError(
              'ALREADY_EXISTS',
              `Could not move "${from}" to "${to}": "${to}" ${full ? 'is a folder that is not empty' : 'already exists'}.`,
              {
                details: { from, to },
              },
            );
          }
          for (const d of Array.from(dirs)) if (key(d) === key(to)) dirs.delete(d);
        }
      }
      for (const [path, e] of Array.from(files)) {
        if (!key(path).startsWith(k)) continue;
        files.delete(path);
        const np = `${to}/${path.slice(k.length)}`;
        files.set(np, e);
        emit({ type: 'delete', path });
        emit({ type: 'create', path: np });
      }
      // Folders (empty ones too) move along.
      for (const d of Array.from(dirs)) {
        if (key(d) === key(from)) {
          dirs.delete(d);
          dirs.add(to);
        } else if (key(d).startsWith(k)) {
          dirs.delete(d);
          dirs.add(`${to}/${d.slice(k.length)}`);
        }
      }
    },
    async remove(p, o) {
      const f = findKey(p);
      if (f !== undefined) {
        files.delete(f);
        emit({ type: 'delete', path: f });
        return;
      }
      if (!isDir(p)) throw notFound(p);
      if (!o?.recursive) throw new GitEditError('INVALID_ARGUMENT', `"${p}" is a folder.`);
      const k = `${key(p)}/`;
      for (const path of Array.from(files.keys())) {
        if (key(path).startsWith(k)) {
          files.delete(path);
          emit({ type: 'delete', path });
        }
      }
      for (const d of Array.from(dirs)) if (key(d) === key(p) || key(d).startsWith(k)) dirs.delete(d);
    },
    async trueCase(p) {
      const f = findKey(p);
      if (f !== undefined) return f;
      const k = key(p);
      for (const path of files.keys()) {
        if (p.toLowerCase() === path.toLowerCase()) return path;
        if (path.toLowerCase().startsWith(`${p.toLowerCase()}/`)) return path.slice(0, p.length);
      }
      void k;
      return null;
    },
    writeText(path, text) {
      put(path, enc.encode(text));
    },
    readText(path) {
      const f = findKey(path);
      if (f === undefined) throw notFound(path);
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(files.get(f)!.bytes);
    },
    list() {
      return [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    onEvent(cb) {
      listeners.add(cb);
      return toDisposable(() => listeners.delete(cb));
    },
  };
  return fs;
}

// --- watcher ----------------------------------------------------------------------------------------------------

export interface MemoryWatcher extends Watcher {
  /** Delivers a batch to every active watch callback. */
  emit(batch: WatchEvent[]): void;
  readonly active: number;
}

/** A manual watcher; with `fs`, the file system's own changes are forwarded in microtask batches. */
export function createMemoryWatcher(fs?: MemoryFileSystem): MemoryWatcher {
  const callbacks = new Set<(batch: WatchEvent[]) => void>();
  let queue: WatchEvent[] = [];
  let scheduled = false;
  fs?.onEvent((e) => {
    queue.push(e);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const batch = queue;
      queue = [];
      for (const cb of callbacks) cb(batch);
    });
  });
  return {
    async watch(_o, cb) {
      callbacks.add(cb);
      return toDisposable(() => callbacks.delete(cb));
    },
    emit(batch) {
      for (const cb of callbacks) cb(batch);
    },
    get active() {
      return callbacks.size;
    },
  };
}

// --- app data ---------------------------------------------------------------------------------------------------

export interface MemoryAppData extends AppDataStore {
  readonly values: Map<string, unknown>;
}

export function createMemoryAppData(): MemoryAppData {
  const values = new Map<string, unknown>();
  const drafts = new Map<string, Draft>();
  const dk = (repoId: string, path: RelPath) => `${repoId}\u0000${path}`;
  const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
  const draftStore: DraftStore = {
    async get(repoId, path) {
      return drafts.get(dk(repoId, path));
    },
    async put(d) {
      drafts.set(dk(d.repoId, d.path), { ...d });
    },
    async delete(repoId, path) {
      drafts.delete(dk(repoId, path));
    },
    async list(repoId) {
      const out: DraftSummary[] = [];
      for (const d of drafts.values()) {
        if (repoId !== undefined && d.repoId !== repoId) continue;
        out.push({
          repoId: d.repoId,
          path: d.path,
          baseBlobOid: d.baseBlobOid,
          savedAt: d.savedAt,
          byteLength: new TextEncoder().encode(d.text).length,
          ...(d.lastEditBy ? { lastEditBy: d.lastEditBy } : {}),
        });
      }
      return out;
    },
  };
  return {
    values,
    async get<T>(k: string) {
      return clone(values.get(k)) as T | undefined;
    },
    async set(k, v) {
      values.set(k, clone(v));
    },
    async delete(k) {
      values.delete(k);
    },
    async keys(prefix = '') {
      return [...values.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
    drafts: draftStore,
  };
}

// --- git --------------------------------------------------------------------------------------------------------

export interface MemoryGitRepo extends GitPort {
  /** Stages everything (like `git add -A`, honouring `.gitignore`) and commits it. Returns the commit id. */
  commitAll(message?: string, o?: { date?: string; author?: string }): Promise<string>;
  /** `git add <paths>` (deleted files are removed from the index). */
  add(paths: readonly RelPath[]): Promise<void>;
  /** Marks a path as conflicted (stages 1-3 with the given blobs). */
  markConflicted(path: RelPath): Promise<void>;
  /** Fires `onDidChange` listeners. */
  emitChange(kinds: readonly RepoChangeKind[], ownOperation?: boolean): void;
  readonly fs: MemoryFileSystem;
  /** Number of `readBlobs` / `status` calls (for cache tests). */
  readonly calls: { readBlobs: number; blobsRead: number; status: number; indexEntries: number };
}

const MEMORY_CAPS: GitCapabilities = Object.freeze({
  engine: 'git-cli',
  version: 'memory',
  objectFormats: ['sha1'],
  transports: [],
  hooks: false,
  credentialHelpers: false,
  signing: { gpg: false, ssh: false, x509: false, providerVerified: false },
  attributes: 'eol+lfs',
  lfs: 'none',
  partialClone: false,
  sparseCones: false,
  lazyHistory: false,
  rebase: 'native',
  blame: 'none',
  renames: 'builtin',
  externalWriters: false,
}) as GitCapabilities;

export function createMemoryGitRepo(fs: MemoryFileSystem, o: { branch?: string } = {}): MemoryGitRepo {
  const objects = new Map<string, Uint8Array>();
  let head = new Map<RelPath, string>();
  const index = new Map<RelPath, { oid: string; mode: string; stage: 0 | 1 | 2 | 3 }[]>();
  const commits: { oid: string; parents: string[]; message: string; date: string; author: string; changes: FileChange[]; tree: Map<RelPath, string> }[] = [];
  const listeners = new Set<(e: RepoChange) => void>();
  const calls = { readBlobs: 0, blobsRead: 0, status: 0, indexEntries: 0 };
  let counter = 0;

  const store = async (bytes: Uint8Array) => {
    const oid = await gitBlobOid(bytes);
    objects.set(oid, bytes);
    return oid;
  };
  const ignoreFor = async (): Promise<(p: RelPath) => boolean> => {
    const rules: { base: string; ig: Ignore }[] = [];
    for (const p of fs.list()) {
      if (p !== '.gitignore' && !p.endsWith('/.gitignore')) continue;
      const base = p === '.gitignore' ? '' : p.slice(0, -'/.gitignore'.length);
      rules.push({ base, ig: ignore().add(fs.readText(p)) });
    }
    rules.sort((a, b) => a.base.length - b.base.length);
    return (path) => {
      // A path is ignored if any parent folder is ignored, or the deepest matching rule says so.
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const sub = parts.slice(0, i).join('/');
        const isDir = i < parts.length;
        let ignored = false;
        for (const r of rules) {
          if (r.base && !sub.startsWith(`${r.base}/`)) continue;
          const rel = r.base ? sub.slice(r.base.length + 1) : sub;
          const t = r.ig.test(isDir ? `${rel}/` : rel);
          if (t.ignored) ignored = true;
          else if (t.unignored) ignored = false;
        }
        if (ignored) return true;
      }
      return false;
    };
  };
  const worktree = async (): Promise<Map<RelPath, string>> => {
    const isIgnored = await ignoreFor();
    const out = new Map<RelPath, string>();
    for (const p of fs.list()) {
      if (p.startsWith('.git/')) continue;
      if (isIgnored(p) && !index.has(p)) continue;
      let bytes: Uint8Array;
      try {
        bytes = await fs.readFile(p);
      } catch (err) {
        // Deleted while the working tree is walked (as `git status` sees it: not there).
        if (isGitEditError(err, 'NOT_FOUND')) continue;
        throw err;
      }
      out.set(p, await store(bytes));
    }
    return out;
  };
  const stage0 = (p: RelPath) => index.get(p)?.find((e) => e.stage === 0);

  const repo: MemoryGitRepo = {
    fs,
    calls,
    caps: MEMORY_CAPS,
    async status(opts) {
      calls.status++;
      const wt = await worktree();
      const paths = new Set<RelPath>([...head.keys(), ...index.keys(), ...wt.keys()]);
      const prefixes = opts?.pathspec ?? [];
      const out: StatusEntry[] = [];
      for (const p of [...paths].sort()) {
        if (prefixes.length && !prefixes.some((x) => x === '' || p === x || p.startsWith(`${x}/`))) continue;
        const entries = index.get(p);
        if (entries && entries.some((e) => e.stage !== 0)) {
          out.push({ path: p, kind: 'unmerged', index: 'unmerged', worktree: 'unmerged', conflict: 'both-modified' });
          continue;
        }
        const h = head.get(p);
        const i = stage0(p)?.oid;
        const w = wt.get(p);
        if (i === undefined && h === undefined) {
          if (w !== undefined) out.push({ path: p, kind: 'untracked', index: 'unmodified', worktree: 'unmodified' });
          continue;
        }
        const x = h === undefined ? 'added' : i === undefined ? 'deleted' : h !== i ? 'modified' : 'unmodified';
        const y = i === undefined ? 'unmodified' : w === undefined ? 'deleted' : w !== i ? 'modified' : 'unmodified';
        if (x === 'unmodified' && y === 'unmodified') continue;
        out.push({ path: p, kind: 'tracked', index: x, worktree: y, ...(h ? { headOid: h } : {}), ...(i ? { indexOid: i } : {}) });
      }
      return out;
    },
    async snapshot(): Promise<RepoSnapshot> {
      const top = commits[commits.length - 1];
      return {
        location: { root: '/memory', gitDir: '/memory/.git', commonDir: '/memory/.git', isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' },
        head: { oid: top?.oid ?? null, branch: o.branch ?? 'main', detached: false },
        upstream: null,
        operation: null,
        locks: [],
        isShallow: false,
        lastFetchedAt: null,
        fingerprint: `${top?.oid ?? 'unborn'}:${counter}`,
      };
    },
    onDidChange(cb) {
      listeners.add(cb);
      return toDisposable(() => listeners.delete(cb));
    },
    async *indexEntries(prefix) {
      calls.indexEntries++;
      for (const p of [...index.keys()].sort()) {
        if (prefix && p !== prefix && !p.startsWith(`${prefix}/`)) continue;
        for (const e of index.get(p)!) yield { path: p, oid: e.oid, mode: e.mode, stage: e.stage };
      }
    },
    async readBlob(rev, path) {
      const oid = rev === ':' ? stage0(path)?.oid : rev === 'HEAD' ? head.get(path) : commits.find((c) => c.oid.startsWith(rev))?.tree.get(path);
      const bytes = oid ? objects.get(oid) : undefined;
      if (!oid || !bytes) throw new GitEditError('NOT_FOUND', `"${path}" does not exist at ${rev}.`);
      return { oid, bytes: new Uint8Array(bytes) };
    },
    async *readBlobs(oids) {
      calls.readBlobs++;
      for (const oid of oids) {
        const b = objects.get(oid);
        if (!b) continue;
        calls.blobsRead++;
        yield [oid, new Uint8Array(b)] as [string, Uint8Array];
      }
    },
    async recordMoves(moves) {
      for (const m of moves) {
        const e = index.get(m.from);
        if (!e) continue;
        index.delete(m.from);
        index.set(m.to, e);
      }
    },
    async move(from, to) {
      await fs.rename(from, to);
      await repo.recordMoves([{ from, to }]);
    },
    async *log(opts: LogOptions) {
      let n = 0;
      for (let i = commits.length - 1; i >= 0; i--) {
        const c = commits[i]!;
        if (opts.paths?.length && !c.changes.some((ch) => opts.paths!.some((p) => ch.path === p || ch.path.startsWith(`${p}/`)))) continue;
        const info: CommitInfo = {
          oid: c.oid,
          parents: c.parents,
          subject: c.message.split('\n')[0] ?? '',
          body: c.message.split('\n').slice(1).join('\n'),
          author: { name: c.author, email: `${c.author.toLowerCase().replace(/\s+/g, '.')}@example.com`, date: c.date },
          committer: { name: c.author, email: 'git@example.com', date: c.date },
          ...(opts.nameStatus ? { changes: c.changes } : {}),
        };
        yield info;
        if (opts.limit !== undefined && ++n >= opts.limit) return;
      }
    },
    async commitAll(message = 'commit', co = {}) {
      const wt = await worktree();
      index.clear();
      for (const [p, oid] of wt) index.set(p, [{ oid, mode: '100644', stage: 0 }]);
      const tree = new Map<RelPath, string>();
      for (const [p, e] of index) tree.set(p, e[0]!.oid);
      const changes: FileChange[] = [];
      for (const [p, oid] of tree) {
        const h = head.get(p);
        if (h === undefined) changes.push({ status: 'A', path: p, newOid: oid });
        else if (h !== oid) changes.push({ status: 'M', path: p, oldOid: h, newOid: oid });
      }
      for (const p of head.keys()) if (!tree.has(p)) changes.push({ status: 'D', path: p, oldOid: head.get(p)! });
      head = new Map(tree);
      counter++;
      const oid = await gitBlobOid(new TextEncoder().encode(`commit ${counter} ${message}`));
      const parent = commits[commits.length - 1];
      commits.push({
        oid,
        parents: parent ? [parent.oid] : [],
        message,
        date: co.date ?? new Date(Date.UTC(2026, 8, counter)).toISOString(),
        author: co.author ?? 'Maria Keller',
        changes,
        tree,
      });
      return oid;
    },
    async add(paths) {
      for (const p of paths) {
        const exists = (await fs.stat(p))?.kind === 'file';
        if (!exists) index.delete(p);
        else index.set(p, [{ oid: await store(await fs.readFile(p)), mode: '100644', stage: 0 }]);
      }
    },
    async markConflicted(path) {
      const cur = stage0(path)?.oid ?? (await store(new Uint8Array()));
      index.set(path, [
        { oid: cur, mode: '100644', stage: 1 },
        { oid: cur, mode: '100644', stage: 2 },
        { oid: cur, mode: '100644', stage: 3 },
      ]);
    },
    emitChange(kinds, ownOperation = false) {
      void repo.snapshot().then((snapshot) => {
        for (const l of listeners) l({ kinds, snapshot, ownOperation });
      });
    },
  };
  return repo;
}
