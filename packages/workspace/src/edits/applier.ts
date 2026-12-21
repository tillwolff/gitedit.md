import { GitEditError, basename, dirname, isGitEditError, throwIfAborted, type RelPath } from '@gitedit/platform';
import { markdownRefusalOf, type SourceMap } from '@gitedit/markdown';
import { tryDecode } from '@gitedit/text';
import type { AppliedEdit, EditApplier, FileOp, OpenDocumentEdit, PreflightResult, WorkspaceEdit } from '../edits';
import type { EditApplierDeps } from '../workspace';
import { ECHO_DELETED } from '../watch';
import { isWritableLinkIndex } from '../links';
import { gitBlobOidSync } from './sha1';
import { diffTextEdits } from './diffEdits';
import { editedBytes, invertEditImpl } from './invert';
import { Journal, type JournalRecord } from './journal';
import { isMarkdownFile, isUnderPath, mapThrough, unmapThrough } from './plan';
import { localPageReader } from '../pageReader';

/** The page reader of applier deps without one (tests, tools). */
const fallbackReader = localPageReader();
/** The source map of a page the reader refused. */
const EMPTY_MAP: SourceMap = { links: [], definitions: [], headings: [], footnotes: [] };

/**
 * The applier (IMPLEMENTATION 3.8 steps 1-5, NFR-05):
 *
 * 1. **Preflight**: expected hashes of edited/deleted files, target collisions (always case-insensitively, clones
 *    travel between OSes), `index.lock`, in-progress merges/rebases (for edits that touch the index).
 * 2. **Journal**: the edit, its inverse (with the bytes of deleted files) and the hashes to be written go to app data
 *    before the first file changes; every step is marked done.
 * 3. **Phases**: mkdir → moves (case-only renames on case-insensitive volumes and move cycles go through temporary
 *    names) → creates → edits (through the codec, atomic writes with `ifMtime`) → deletes (to the OS trash where
 *    available) → rmdir (only empty folders).
 * 4. **Index** with `git mv` semantics: `recordMoves` keeps every blob id, so status shows a clean 100% rename; a
 *    case-only folder rename rewrites each index path explicitly.
 * 5. **Echoes** are registered before each write so the watcher drops our own events; the link index is updated
 *    for the files that changed. The inverse edit undoes everything (`undo`).
 *
 * Steps are idempotent, so `recover()` simply runs the journal again: done steps detect that they are done.
 * A failure in the middle rolls the completed steps back before the error is thrown.
 *
 * Renames and deletes that fail with a transient error (a retryable `IO_ERROR`/`LOCKED`: on Windows a virus scanner
 * or indexer holding a handle, after the file system's own short retries) are retried with backoff
 * (`retryDelaysMs`). Undo bytes of deleted files are bounded (`undoBytesLimit`) when they go to the OS trash.
 */

export interface EditApplierOptions {
  /** App data key of the journal (default `repo/<RepoId>/edit-journal`). */
  readonly journalKey?: string;
  readonly now?: () => number;
  /** Delete to the OS trash (default: `fs.caps.trash`). */
  readonly toTrash?: boolean;
  /** Moved folders with more files than this skip per-file echo registration (default 500). */
  readonly echoFolderLimit?: number;
  /** Test hook, called before every step (`mkdir:0`, `move:2`, `edit:5`, `index`, …); an error with `crash: true` stops without rollback. */
  readonly beforeStep?: (step: string) => void | Promise<void>;
  /** Backoff before each retry of a rename or delete that failed transiently (default 100, 250, 500, 1000, 2000 ms). */
  readonly retryDelaysMs?: readonly number[];
  /**
   * Bytes of deleted files kept (in memory and in the journal) for undo when they go to the OS trash (default
   * 128 MiB per edit). The smallest files are kept first; the rest can be restored from the trash, and the applied edit
   * warns. Without a trash every byte is kept (nothing is deleted that undo could not bring back, NFR-05).
   */
  readonly undoBytesLimit?: number;
}

const RETRY_DELAYS_MS: readonly number[] = [100, 250, 500, 1000, 2000];
const UNDO_BYTES_LIMIT = 128 * 1024 * 1024;

/** A failure that a short wait usually fixes (Windows sharing violations, held locks). */
function isTransient(err: unknown): boolean {
  return isGitEditError(err, 'IO_ERROR', 'LOCKED') && err.retryable === true;
}

type MoveOp = Extract<FileOp, { op: 'move' }>;

interface Step {
  readonly id: string;
  run(): Promise<void>;
  rollback(): Promise<void>;
}

interface Inspection {
  readonly problems: PreflightResult['problems'][number][];
  readonly preimages: Map<RelPath, Uint8Array>;
  readonly postHashes: Record<string, string>;
  /** Post-move path → blob oid of every file a delete op removes (re-checked right before deleting). */
  readonly deleteHashes: Record<string, string>;
  /** Op index → blob oid of the bytes a `write` op replaces. */
  readonly preHashes: Record<string, string>;
  /** Deleted files whose bytes are not kept for undo (over `undoBytesLimit`, to the trash). */
  readonly unkept: Set<RelPath>;
  readonly unkeptBytes: number;
  readonly existingDirs: Set<RelPath>;
  readonly reused: Set<RelPath>;
}

const lower = (p: RelPath) => p.toLowerCase();

export function createEditApplierImpl(deps: EditApplierDeps, options: EditApplierOptions = {}): EditApplier {
  const { fs, git } = deps;
  const now = options.now ?? Date.now;
  const journal = new Journal(deps.appData, options.journalKey ?? `repo/${deps.repoId}/edit-journal`);
  const toTrash = options.toTrash ?? fs.caps.trash;
  const echoLimit = options.echoFolderLimit ?? 500;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const undoLimit = options.undoBytesLimit ?? UNDO_BYTES_LIMIT;
  /** Runs a rename or delete, retrying transient failures with backoff; the last error is rethrown. */
  const retrying = async <T>(op: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await op();
      } catch (err) {
        if (attempt >= retryDelays.length || !isTransient(err)) throw err;
        await new Promise<void>((r) => setTimeout(r, retryDelays[attempt]));
      }
    }
  };
  const rename = (from: RelPath, to: RelPath) => retrying(() => fs.rename(from, to));
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job);
    queue = run.catch(() => undefined);
    return run;
  };

  // --- file helpers ---------------------------------------------------------------------------------------------

  const readOrNull = async (p: RelPath): Promise<Uint8Array | null> => {
    try {
      return await fs.readFile(p);
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return null;
      throw err;
    }
  };
  /** Exists with exactly this spelling (case-insensitive volumes answer `stat` for any case). */
  const present = async (p: RelPath): Promise<boolean> => {
    const s = await fs.stat(p);
    if (!s) return false;
    if (fs.caps.caseSensitive === true) return true;
    const tc = await fs.trueCase(p).catch(() => p);
    return tc === null || tc === p;
  };
  const ensureDir = async (p: RelPath) => {
    if (p === '' || (await fs.stat(p))) return;
    await fs.mkdir(p, { recursive: true });
  };
  const filesBelow = async (p: RelPath): Promise<RelPath[]> => {
    const out: RelPath[] = [];
    try {
      for await (const f of fs.walk(p)) out.push(f);
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) throw err;
    }
    return out;
  };
  const removeIfEmpty = async (p: RelPath) => {
    try {
      const entries = await fs.readDir(p);
      if (entries.length === 0) await retrying(() => fs.remove(p, { recursive: true }));
    } catch (err) {
      if (!isGitEditError(err, 'NOT_FOUND')) throw err;
    }
  };
  const writeBytes = async (p: RelPath, bytes: Uint8Array) => {
    deps.echoes.expect(p, gitBlobOidSync(bytes));
    await fs.writeFile(p, bytes, { mkdirp: true });
  };

  // --- preflight -----------------------------------------------------------------------------------------------

  const inspect = async (edit: WorkspaceEdit): Promise<Inspection> => {
    const problems: Inspection['problems'] = [];
    const preimages = new Map<RelPath, Uint8Array>();
    const postHashes: Record<string, string> = {};
    const deleteHashes: Record<string, string> = {};
    const preHashes: Record<string, string> = {};
    const unkept = new Set<RelPath>();
    let kept = 0;
    let unkeptBytes = 0;
    /** Keeps a deleted file's bytes for undo, unless they would pass the limit and the file goes to the trash. */
    const keep = (path: RelPath, bytes: Uint8Array) => {
      deleteHashes[path] = gitBlobOidSync(bytes);
      if (toTrash && kept + bytes.length > undoLimit) {
        unkept.add(path);
        unkeptBytes += bytes.length;
        return;
      }
      kept += bytes.length;
      preimages.set(path, bytes);
    };
    const existingDirs = new Set<RelPath>();
    const reused = new Set<RelPath>();
    const moves = edit.ops.filter((op): op is MoveOp => op.op === 'move');
    const touchesIndex = edit.index === 'git-mv';
    if (touchesIndex || edit.ops.some((op) => op.op === 'delete' && op.tracked)) {
      try {
        const snap = await git.snapshot();
        if (snap.locks.includes('index')) {
          problems.push({ code: 'locked', message: 'Another git program is using this repository (index.lock exists). Try again in a moment.' });
        }
        if (snap.operation && touchesIndex) {
          problems.push({ code: 'operation-in-progress', message: `A ${snap.operation.kind} is in progress. Finish or abort it before moving pages.` });
        }
      } catch {
        // No snapshot (no repository yet): file operations still work.
      }
    }
    const dirs = new Map<RelPath, string[] | null>();
    const twin = async (p: RelPath): Promise<'exact' | 'case' | null> => {
      const parent = dirname(p);
      let names = dirs.get(parent);
      if (names === undefined) {
        try {
          names = (await fs.readDir(parent)).map((e) => e.name);
        } catch {
          names = null;
        }
        dirs.set(parent, names);
      }
      if (!names) return null;
      const b = basename(p);
      if (names.includes(b)) return 'exact';
      const l = b.toLowerCase();
      return names.some((n) => n.toLowerCase() === l) ? 'case' : null;
    };
    const cycles = cycleSources(edit, 'x');
    const vacated = (p: RelPath, self?: MoveOp) => moves.some((m) => m !== self && isUnderPath(lower(p), lower(m.from)));
    for (const [i, op] of edit.ops.entries()) {
      switch (op.op) {
        case 'mkdir':
          if (await fs.stat(op.path)) existingDirs.add(op.path);
          break;
        case 'move': {
          const before = cycles.source.has(i) ? op.from : unmapThrough(moves.slice(0, moves.indexOf(op)), op.from);
          if (!(await fs.stat(before))) {
            problems.push({ code: 'stale', path: op.from, message: `"${op.from}" was moved or deleted since the change was planned.` });
            break;
          }
          if (op.caseOnly) break;
          const t = await twin(op.to);
          if (t && !vacated(op.to, op)) {
            problems.push(
              t === 'exact'
                ? { code: 'collision', path: op.to, message: `"${op.to}" already exists.` }
                : { code: 'case-clash', path: op.to, message: `"${op.to}" differs only in case from an existing file.` },
            );
          }
          break;
        }
        case 'create': {
          const t = await twin(op.path);
          if (!t || vacated(op.path)) break;
          if (t === 'exact' && op.ifExists === 'reuseIfSameHash') {
            const cur = await readOrNull(op.path);
            if (cur && gitBlobOidSync(cur) === gitBlobOidSync(op.bytes)) {
              reused.add(op.path);
              preimages.set(op.path, cur);
              break;
            }
          }
          problems.push(
            t === 'exact'
              ? { code: 'collision', path: op.path, message: `"${op.path}" already exists.` }
              : { code: 'case-clash', path: op.path, message: `"${op.path}" differs only in case from an existing file.` },
          );
          break;
        }
        case 'edit': {
          const cur = await readOrNull(unmapThrough(moves, op.path));
          if (!cur || gitBlobOidSync(cur) !== op.expect) {
            problems.push({ code: 'stale', path: op.path, message: `"${op.path}" changed since the change was planned.` });
            break;
          }
          try {
            postHashes[String(i)] = gitBlobOidSync(editedBytes(cur, op.edits).bytes);
          } catch (cause) {
            problems.push({ code: 'stale', path: op.path, message: `"${op.path}" cannot be edited: ${String((cause as Error).message ?? cause)}` });
            break;
          }
          preimages.set(op.path, cur);
          break;
        }
        case 'write': {
          const cur = await readOrNull(unmapThrough(moves, op.path));
          if (!cur || (op.expect !== null && gitBlobOidSync(cur) !== op.expect)) {
            problems.push({ code: 'stale', path: op.path, message: `"${op.path}" changed since the change was planned.` });
            break;
          }
          preHashes[String(i)] = gitBlobOidSync(cur);
          postHashes[String(i)] = gitBlobOidSync(op.bytes);
          preimages.set(op.path, cur);
          break;
        }
        case 'delete': {
          const at = unmapThrough(moves, op.path);
          const st = await fs.stat(at);
          if (!st) break;
          if (st.kind === 'dir') {
            // One file at a time, smallest first (pages before big binaries), so the kept bytes stay bounded.
            const below = await filesBelow(at);
            const stats = await fs.statMany(below);
            const order = below.map((f, k) => ({ f, size: stats[k]?.size ?? 0 })).sort((a, b) => a.size - b.size || (a.f < b.f ? -1 : 1));
            for (const { f } of order) {
              const bytes = await readOrNull(f);
              if (!bytes) continue;
              keep(mapThrough(moves, f), bytes);
            }
            break;
          }
          const cur = await readOrNull(at);
          if (cur && op.expect !== null && gitBlobOidSync(cur) !== op.expect) {
            problems.push({ code: 'stale', path: op.path, message: `"${op.path}" changed since the change was planned.` });
            break;
          }
          if (cur) keep(op.path, cur);
          break;
        }
        case 'rmdir':
          break;
      }
    }
    return { problems, preimages, postHashes, deleteHashes, preHashes, unkept, unkeptBytes, existingDirs, reused };
  };

  const problemError = (p: PreflightResult['problems'][number], all: PreflightResult['problems']): GitEditError => {
    const details = { path: p.path, problems: all.map((x) => ({ code: x.code, path: x.path, message: x.message })) };
    switch (p.code) {
      case 'stale':
        return new GitEditError('STALE_PLAN', `${p.message} Plan the change again.`, { retryable: true, details });
      case 'collision':
        return new GitEditError('ALREADY_EXISTS', p.message, { details });
      case 'case-clash':
        return new GitEditError('CASE_CLASH', p.message, { details });
      case 'locked':
        return new GitEditError('LOCKED', p.message, { retryable: true, details });
      case 'operation-in-progress':
        return new GitEditError('OPERATION_IN_PROGRESS', p.message, { details });
    }
  };

  // --- steps ---------------------------------------------------------------------------------------------------

  const buildSteps = (
    edit: WorkspaceEdit,
    rec: Pick<JournalRecord, 'postHashes' | 'deleteHashes' | 'preHashes' | 'tag'>,
    ins: Pick<Inspection, 'preimages' | 'existingDirs' | 'reused'> | null,
  ): Step[] => {
    const steps: Step[] = [];
    const moves = edit.ops.filter((op): op is MoveOp => op.op === 'move');
    const tmpOf = (i: number, from: RelPath) => `${dirname(from) === '' ? '' : `${dirname(from)}/`}.gitedit-${rec.tag}-${i}`;
    const caseInsensitive = fs.caps.caseSensitive !== true;
    const cycles = cycleSources(edit, rec.tag);
    const echoMove = async (from: RelPath, to: RelPath) => {
      const s = await fs.stat(from);
      if (!s) return;
      if (s.kind !== 'dir') {
        const b = await readOrNull(from);
        deps.echoes.expect(from, ECHO_DELETED);
        if (b) deps.echoes.expect(to, gitBlobOidSync(b));
        return;
      }
      const files = await filesBelow(from);
      if (files.length > echoLimit) return;
      for (const f of files) {
        const b = await readOrNull(f);
        deps.echoes.expect(f, ECHO_DELETED);
        if (b) deps.echoes.expect(to + f.slice(from.length), gitBlobOidSync(b));
      }
    };
    const moveTo = async (from: RelPath, to: RelPath, tmp: RelPath, caseOnly: boolean) => {
      await ensureDir(dirname(to));
      await echoMove(from, to);
      if (caseOnly && caseInsensitive) {
        await rename(from, tmp);
        await rename(tmp, to);
      } else await rename(from, to);
    };

    edit.ops.forEach((op, i) => {
      if (op.op === 'mkdir') {
        steps.push({
          id: `mkdir:${i}`,
          run: () => ensureDir(op.path),
          rollback: async () => {
            if (!ins?.existingDirs.has(op.path)) await removeIfEmpty(op.path);
          },
        });
      }
    });
    moves.forEach((op) => {
      const i = edit.ops.indexOf(op);
      const tmp = tmpOf(i, op.from);
      const evac = cycles.evacuate.get(i);
      if (evac) {
        // Move cycle: the file at this target is the source of a later move; park it under a temporary name first.
        steps.push({
          id: `move:${i}:evac`,
          run: async () => {
            if ((await fs.stat(evac.tmp)) || !(await fs.stat(evac.path))) return;
            await echoMove(evac.path, evac.tmp);
            await rename(evac.path, evac.tmp);
          },
          rollback: async () => {
            if (await fs.stat(evac.tmp)) await rename(evac.tmp, evac.path);
          },
        });
      }
      const parked = cycles.source.get(i);
      if (parked) {
        steps.push({
          id: `move:${i}`,
          run: async () => {
            if (!(await fs.stat(parked))) return;
            await ensureDir(dirname(op.to));
            await echoMove(parked, op.to);
            await rename(parked, op.to);
          },
          rollback: () => rename(op.to, parked),
        });
        return;
      }
      steps.push({
        id: `move:${i}`,
        run: async () => {
          if (await fs.stat(tmp)) {
            await rename(tmp, op.to);
            return;
          }
          if (op.caseOnly && caseInsensitive) {
            if ((await fs.trueCase(op.from).catch(() => null)) === op.to) return;
          } else if (!(await present(op.from)) && (await present(op.to))) return;
          await moveTo(op.from, op.to, tmp, op.caseOnly);
        },
        rollback: () => moveTo(op.to, op.from, tmp, op.caseOnly),
      });
    });
    edit.ops.forEach((op, i) => {
      if (op.op !== 'create') return;
      steps.push({
        id: `create:${i}`,
        run: async () => {
          const cur = await readOrNull(op.path);
          if (cur) {
            if (gitBlobOidSync(cur) === gitBlobOidSync(op.bytes)) return;
            throw new GitEditError('ALREADY_EXISTS', `"${op.path}" already exists.`, { details: { path: op.path } });
          }
          deps.echoes.expect(op.path, gitBlobOidSync(op.bytes));
          await fs.writeFile(op.path, op.bytes, { mkdirp: true, ifMtime: null });
        },
        rollback: async () => {
          if (ins?.reused.has(op.path)) return;
          deps.echoes.expect(op.path, ECHO_DELETED);
          await fs.remove(op.path).catch((err: unknown) => {
            if (!isGitEditError(err, 'NOT_FOUND')) throw err;
          });
        },
      });
    });
    edit.ops.forEach((op, i) => {
      if (op.op !== 'edit') return;
      steps.push({
        id: `edit:${i}`,
        run: async () => {
          const stat = await fs.stat(op.path);
          const cur = stat ? await readOrNull(op.path) : null;
          const hash = cur ? gitBlobOidSync(cur) : null;
          if (hash !== null && hash === rec.postHashes[String(i)]) return;
          if (!cur || hash !== op.expect) {
            throw new GitEditError('STALE_PLAN', `"${op.path}" changed while the change was applied.`, { retryable: true, details: { path: op.path } });
          }
          const { bytes } = editedBytes(cur, op.edits);
          deps.echoes.expect(op.path, gitBlobOidSync(bytes));
          await fs.writeFile(op.path, bytes, { ifMtime: stat!.mtimeMs });
        },
        rollback: async () => {
          const before = ins?.preimages.get(op.path);
          if (before) await writeBytes(op.path, before);
        },
      });
    });
    edit.ops.forEach((op, i) => {
      if (op.op !== 'write') return;
      steps.push({
        id: `write:${i}`,
        run: async () => {
          const stat = await fs.stat(op.path);
          const cur = stat ? await readOrNull(op.path) : null;
          const hash = cur ? gitBlobOidSync(cur) : null;
          if (hash !== null && hash === rec.postHashes[String(i)]) return;
          const want = op.expect ?? rec.preHashes?.[String(i)] ?? null;
          if (!cur || (want !== null && hash !== want)) {
            throw new GitEditError('STALE_PLAN', `"${op.path}" changed while the change was applied.`, { retryable: true, details: { path: op.path } });
          }
          deps.echoes.expect(op.path, gitBlobOidSync(op.bytes));
          await fs.writeFile(op.path, op.bytes, { ifMtime: stat!.mtimeMs });
        },
        rollback: async () => {
          const before = ins?.preimages.get(op.path);
          if (before) await writeBytes(op.path, before);
        },
      });
    });
    edit.ops.forEach((op, i) => {
      if (op.op !== 'delete') return;
      steps.push({
        id: `delete:${i}`,
        run: async () => {
          const s = await fs.stat(op.path);
          if (!s) return;
          const victims = s.kind === 'dir' ? await filesBelow(op.path) : [op.path];
          // NFR-05: never delete bytes that changed (or appeared) after preflight; undo could not bring them back.
          const known = rec.deleteHashes;
          if (known) {
            for (const f of victims) {
              const bytes = await readOrNull(f);
              if (bytes && known[f] !== gitBlobOidSync(bytes)) {
                throw new GitEditError('STALE_PLAN', `"${f}" changed while the change was applied; nothing was deleted.`, {
                  retryable: true,
                  details: { path: f },
                });
              }
            }
          }
          for (const f of victims) deps.echoes.expect(f, ECHO_DELETED);
          await retrying(() => fs.remove(op.path, { recursive: s.kind === 'dir', toTrash }));
        },
        rollback: async () => {
          if (!ins) return;
          for (const [p, bytes] of ins.preimages) if (p === op.path || isUnderPath(p, op.path)) await writeBytes(p, bytes);
        },
      });
    });
    edit.ops.forEach((op, i) => {
      if (op.op !== 'rmdir') return;
      steps.push({ id: `rmdir:${i}`, run: () => removeIfEmpty(op.path), rollback: () => ensureDir(op.path) });
    });
    return steps;
  };

  /** git-mv semantics for every tracked file below the moved paths (IMPLEMENTATION 3.8 step 4). */
  const updateIndex = async (edit: WorkspaceEdit): Promise<string[]> => {
    const moves = edit.ops.filter((op): op is MoveOp => op.op === 'move');
    // Moves planned as untracked (status `A`: untracked or staged-new) still look in the index: a staged-new page
    // has an entry there, which must follow the file (else status shows AD plus ??).
    if (moves.length === 0 || (edit.index !== 'git-mv' && moves.every((m) => m.tracked))) return [];
    if (cycleSources(edit, 'x').source.size > 0) {
      return edit.index === 'git-mv' ? ['The git index was not updated for swapped names; git status shows the files as modified.'] : [];
    }
    const top = moves.filter((m, i) => !moves.slice(0, i).some((p) => isUnderPath(m.from, p.to)));
    const recs = new Map<RelPath, RelPath>();
    try {
      for (const m of top) {
        for await (const e of git.indexEntries(m.from)) {
          if (e.stage !== 0 || !isUnderPath(e.path, m.from)) continue;
          const to = mapThrough(moves, e.path);
          if (to !== e.path) recs.set(e.path, to);
        }
      }
      if (recs.size) await git.recordMoves([...recs].map(([from, to]) => ({ from, to })));
      return [];
    } catch (err) {
      // Only untracked moves (no repository, or nothing staged): nothing was expected of the index.
      if (edit.index !== 'git-mv' && recs.size === 0) return [];
      return [
        `The git index could not record the ${recs.size === 1 ? 'rename' : 'renames'} (${(err as Error).message ?? String(err)}); git status shows a delete and an add instead.`,
      ];
    }
  };

  /** Keeps the link index in step with the files this edit changed (best effort). */
  const refreshLinks = async (edit: WorkspaceEdit): Promise<void> => {
    const links = deps.links;
    const writable = isWritableLinkIndex(links) ? links : null;
    const moves = edit.ops.filter((op): op is MoveOp => op.op === 'move');
    const removed = new Set<RelPath>();
    const added = new Set<RelPath>();
    const pagesBelow = (p: RelPath): RelPath[] => {
      const out = new Set<RelPath>();
      for (const n of deps.tree().nodes.values()) {
        if (n.pagePath && isUnderPath(n.pagePath, p)) out.add(n.pagePath);
        if (n.kind === 'asset' && isUnderPath(n.path, p)) out.add(n.path);
      }
      if (writable) for (const x of writable.indexedPaths()) if (isUnderPath(x, p)) out.add(x);
      return [...out];
    };
    for (const m of moves) {
      for (const old of pagesBelow(m.from)) {
        removed.add(old);
        added.add(mapThrough(moves, old));
      }
      if (!isMarkdownFile(m.from)) {
        removed.add(m.from);
        added.add(m.to);
      }
    }
    for (const op of edit.ops) {
      if (op.op === 'create' || op.op === 'edit' || op.op === 'write') added.add(op.path);
      if (op.op === 'delete') for (const p of [op.path, ...pagesBelow(op.path)]) removed.add(p);
    }
    for (const p of removed) if (!added.has(p) && isMarkdownFile(p)) links.remove(p);
    for (const p of added) {
      if (!isMarkdownFile(p)) continue;
      const bytes = await readOrNull(p).catch(() => null);
      const text = bytes ? tryDecode(bytes)?.text : undefined;
      if (text === undefined) continue;
      // Through the page reader, which ends a page past the parser's limits (R3-15, #186): such a page has no links.
      const map = await (deps.pages ?? fallbackReader)
        .read(text, p)
        .then((s) => s.map)
        .catch((err: unknown) => {
          if (markdownRefusalOf(err) === null) throw err;
          return EMPTY_MAP;
        });
      links.update(p, map);
    }
    writable?.updateFiles({ removed: [...removed].filter((p) => !added.has(p)), added });
  };

  const appliedFrom = (
    edit: WorkspaceEdit,
    inverse: WorkspaceEdit,
    postHashes: Readonly<Record<string, string>>,
    warnings: string[],
    preimages?: ReadonlyMap<RelPath, Uint8Array>,
  ): AppliedEdit => {
    const moves = edit.ops.filter((op): op is MoveOp => op.op === 'move');
    const changed = new Set<RelPath>();
    const openDocumentEdits: OpenDocumentEdit[] = [];
    edit.ops.forEach((op, i) => {
      switch (op.op) {
        case 'move':
          changed.add(op.from);
          changed.add(op.to);
          break;
        case 'create':
        case 'delete':
          changed.add(op.path);
          break;
        case 'write': {
          changed.add(op.path);
          // Open editors get the text change (both sides text); a binary file is not open in an editor.
          const before = preimages?.get(op.path);
          const a = before ? tryDecode(before) : null;
          const b = a ? tryDecode(op.bytes) : null;
          if (a && b && before) {
            openDocumentEdits.push({ path: op.path, edits: diffTextEdits(a.text, b.text), fromOid: gitBlobOidSync(before), toOid: gitBlobOidSync(op.bytes) });
          }
          break;
        }
        case 'edit': {
          changed.add(op.path);
          const origin = unmapThrough(moves, op.path);
          const toOid = postHashes[String(i)];
          openDocumentEdits.push({
            path: op.path,
            edits: op.edits,
            fromOid: op.expect,
            ...(toOid ? { toOid } : {}),
            ...(origin !== op.path ? { movedFrom: origin } : {}),
          });
          break;
        }
        default:
          break;
      }
    });
    return {
      id: `applied-${edit.id}`,
      edit,
      inverse,
      appliedAt: now(),
      changedPaths: [...changed],
      openDocumentEdits,
      message: edit.message ?? edit.label,
      moves: moves.map((m) => ({ from: m.from, to: m.to })),
      ...(warnings.length ? { warnings } : {}),
    };
  };

  const runSteps = async (steps: readonly Step[], done: Set<string>) => {
    for (const step of steps) {
      if (done.has(step.id)) continue;
      await options.beforeStep?.(step.id);
      await step.run();
      done.add(step.id);
      await journal.mark(done);
    }
  };

  const recoverNow = async (): Promise<AppliedEdit[]> => {
    const rec = await journal.read();
    if (!rec) return [];
    const done = await journal.progress();
    const steps = buildSteps(rec.edit, rec, null);
    const warnings: string[] = [];
    for (const step of steps) {
      if (done.has(step.id)) continue;
      try {
        await step.run();
        done.add(step.id);
        await journal.mark(done);
      } catch (err) {
        warnings.push(`${step.id}: ${(err as Error).message ?? String(err)}`);
      }
    }
    warnings.push(...(await updateIndex(rec.edit)));
    await journal.clear();
    await refreshLinks(rec.edit).catch(() => undefined);
    const applied = appliedFrom(rec.edit, rec.inverse, rec.postHashes, warnings);
    return [{ ...applied, message: `Finished an interrupted change: ${applied.message}` }];
  };

  const applyNow = async (edit: WorkspaceEdit, signal: AbortSignal | undefined): Promise<AppliedEdit> => {
    throwIfAborted(signal);
    // An interrupted earlier apply is finished first (its steps are idempotent); the result says so, because that
    // change (and its undo) would otherwise happen silently.
    const finished = (await journal.read()) ? (await recoverNow()).map((r) => r.message) : [];
    const ins = await inspect(edit);
    if (ins.problems.length) throw problemError(ins.problems[0]!, ins.problems);
    const inverse = invertEditImpl(edit, ins.preimages, { existingDirs: ins.existingDirs, unkept: ins.unkept });
    throwIfAborted(signal);
    if (edit.ops.length === 0) return appliedFrom(edit, inverse, {}, finished);
    const tag = Math.abs(hashString(edit.id)).toString(36).slice(0, 6);
    const rec: JournalRecord = {
      version: 1,
      id: edit.id,
      startedAt: now(),
      edit,
      inverse,
      postHashes: ins.postHashes,
      deleteHashes: ins.deleteHashes,
      preHashes: ins.preHashes,
      tag,
      undo: edit.id.startsWith('undo-'),
    };
    const steps = buildSteps(edit, rec, ins);
    await journal.begin(rec);
    const done = new Set<string>();
    try {
      await runSteps(steps, done);
    } catch (err) {
      if ((err as { crash?: boolean }).crash) throw err;
      const failures: string[] = [];
      for (const step of steps.toReversed()) {
        if (!done.has(step.id)) continue;
        try {
          await step.rollback();
        } catch (e) {
          failures.push(`${step.id}: ${(e as Error).message ?? String(e)}`);
        }
      }
      if (failures.length) {
        await journal.update({ ...rec, failed: failures.join('; ') }).catch(() => undefined);
        throw new GitEditError('IO_ERROR', `The change failed and could not be undone completely: ${(err as Error).message ?? String(err)}`, {
          cause: err,
          details: { rollbackFailures: failures },
        });
      }
      await journal.clear();
      throw err;
    }
    await options.beforeStep?.('index');
    const warnings = await updateIndex(edit);
    await journal.clear();
    await refreshLinks(edit).catch(() => undefined);
    if (ins.unkept.size) {
      const mb = (ins.unkeptBytes / (1024 * 1024)).toFixed(1);
      const n = ins.unkept.size;
      warnings.push(
        `${n} deleted ${n === 1 ? 'file was' : 'files were'} too large to keep for undo (${mb} MB); restore ${n === 1 ? 'it' : 'them'} from the trash.`,
      );
    }
    return appliedFrom(edit, inverse, ins.postHashes, [...finished, ...warnings], ins.preimages);
  };

  return {
    preflight: (edit) =>
      serial(async () => {
        const ins = await inspect(edit);
        return { ok: ins.problems.length === 0, problems: ins.problems };
      }),
    apply: (edit, o) => serial(() => applyNow(edit, o?.signal)),
    undo: (applied) => serial(() => applyNow(applied.inverse, undefined)),
    recover: () => serial(recoverNow),
  };
}

/**
 * Move cycles (IMPLEMENTATION 3.8 "Cycles … go through temporary names"): a move whose source is the target of an
 * earlier move of the same edit means the file that is there now (a swap `a → b, b → a`). The earlier move parks that
 * file under a temporary name first. Op indexes: `evacuate` (earlier move → what to park), `source` (later move → the
 * temporary name to move from).
 */
function cycleSources(edit: WorkspaceEdit, tag: string): { evacuate: Map<number, { path: RelPath; tmp: RelPath }>; source: Map<number, RelPath> } {
  const evacuate = new Map<number, { path: RelPath; tmp: RelPath }>();
  const source = new Map<number, RelPath>();
  const moves = edit.ops.map((op, i) => ({ op, i })).filter((x): x is { op: MoveOp; i: number } => x.op.op === 'move');
  moves.forEach(({ op, i }, k) => {
    const earlier = moves.slice(0, k).find((p) => lower(p.op.to) === lower(op.from));
    if (!earlier || evacuate.has(earlier.i)) return;
    const dir = dirname(op.from);
    const tmp = `${dir === '' ? '' : `${dir}/`}.gitedit-${tag}-${i}-src`;
    evacuate.set(earlier.i, { path: earlier.op.to, tmp });
    source.set(i, tmp);
  });
  return { evacuate, source };
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
}
