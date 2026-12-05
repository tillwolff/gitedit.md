import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { GitEditError, isGitEditError, type AppDataStore, type Draft, type DraftStore, type DraftSummary, type RelPath, type RepoId } from '@gitedit/platform';
import { atomicWriteFile, isAtomicTempName, sleep, withWindowsRetry } from './atomic';
import { errnoCode, fsError } from './errors';
import { longPath } from './paths';

/**
 * App data and recovery drafts on disk (IMPLEMENTATION 2.6 "AppDataStore: JSON files and drafts under userData",
 * 3.8 "Drafts and user state"; NFR-05, FR-GIT-11: nothing is ever written inside a repository).
 *
 * Layout under `dir` (Electron `userData`, or a subfolder of it):
 *
 * - `kv/<key>.json`: one JSON file per key; the file name is the key encoded by {@link encodeFileKey} (lower-case
 *   ASCII only, so keys that differ in case never collide on case-insensitive volumes).
 * - `drafts/<repoId>/<path>.json`: one draft per repository and page path, `{ v: 1, byteLength, draft }`. The draft
 *   carries its `baseBlobOid`, so a reopen can detect that the file moved on (3-way merge). Paths whose encoded name
 *   would exceed 200 characters use `~<sha256>.json`; the path itself is always read from the file.
 *
 * Every write is atomic (temp file, `fsync`, rename); writes to the same key are serialized in this process.
 */

const MAX_NAME = 200;

export interface JsonAppDataStore extends AppDataStore {
  /** The folder the store writes to. */
  readonly dir: string;
}

export interface JsonAppDataStoreOptions {
  /**
   * Test only: the desktop host's slow-disk hook for end-to-end tests (`GITEDIT_TEST_FS_DELAY_MS`, never in packaged
   * builds). Every write waits this many milliseconds where the temp file's `fsync` is, so it lands only at the end.
   */
  readonly writeDelayMs?: number;
}

export function createJsonAppDataStore(dir: string, o: JsonAppDataStoreOptions = {}): JsonAppDataStore {
  const root = nodePath.resolve(dir);
  const kvDir = nodePath.join(root, 'kv');
  const draftsDir = nodePath.join(root, 'drafts');
  const queue = new KeyedQueue();
  const delayMs = o.writeDelayMs ?? 0;
  const writeAtomic = (file: string, text: string, label: string) => writeAtomicFile(file, text, label, delayMs);

  const kvFile = (key: string) => {
    if (typeof key !== 'string' || key === '') throw new GitEditError('INVALID_ARGUMENT', 'App data keys must be non-empty strings.');
    const name = encodeFileKey(key);
    if (name.length > MAX_NAME)
      throw new GitEditError('INVALID_ARGUMENT', `The app data key "${key.slice(0, 40)}…" is too long.`, { details: { length: key.length } });
    return nodePath.join(kvDir, `${name}.json`);
  };

  const store: JsonAppDataStore = {
    dir: root,

    async get<T>(key: string): Promise<T | undefined> {
      const file = kvFile(key);
      const text = await readText(file);
      if (text === null) return undefined;
      try {
        return JSON.parse(text) as T;
      } catch {
        // A damaged file (written by something else; our writes are atomic): keep it aside, behave as missing.
        await fsp.rename(longPath(file), longPath(`${file}.corrupt-${Date.now()}`)).catch(() => {});
        return undefined;
      }
    },

    async set(key: string, value: unknown): Promise<void> {
      const file = kvFile(key);
      if (value === undefined) return store.delete(key);
      const text = toJson(value, key);
      await queue.run(file, async () => {
        await fsp.mkdir(kvDir, { recursive: true });
        await writeAtomic(file, text, key);
      });
    },

    async delete(key: string): Promise<void> {
      const file = kvFile(key);
      await queue.run(file, () => removeFile(file, key));
    },

    async keys(prefix = ''): Promise<string[]> {
      let names: string[];
      try {
        names = await fsp.readdir(kvDir);
      } catch (e) {
        if (errnoCode(e) === 'ENOENT') return [];
        throw fsError(e, 'kv', 'list');
      }
      const out: string[] = [];
      for (const n of names) {
        if (!n.endsWith('.json') || n.startsWith('.') || isAtomicTempName(n)) continue;
        const key = decodeFileKey(n.slice(0, -5));
        if (key !== null && key.startsWith(prefix)) out.push(key);
      }
      return out.sort();
    },

    drafts: createDraftStore(draftsDir, queue, writeAtomic),
  };
  return store;
}

function createDraftStore(draftsDir: string, queue: KeyedQueue, writeAtomic: (file: string, text: string, label: string) => Promise<void>): DraftStore {
  const repoDir = (repoId: RepoId) => {
    if (typeof repoId !== 'string' || repoId === '') throw new GitEditError('INVALID_ARGUMENT', 'A draft needs a repository id.');
    const name = encodeFileKey(repoId);
    return nodePath.join(draftsDir, name.length > MAX_NAME ? `~${sha256(repoId)}` : name);
  };
  const draftFile = (repoId: RepoId, path: RelPath) => {
    if (typeof path !== 'string' || path === '') throw new GitEditError('INVALID_ARGUMENT', 'A draft needs a page path.');
    const name = encodeFileKey(path);
    return nodePath.join(repoDir(repoId), `${name.length > MAX_NAME ? `~${sha256(path)}` : name}.json`);
  };
  const readDraftFile = async (file: string): Promise<StoredDraft | null> => {
    const text = await readText(file);
    if (text === null) return null;
    try {
      const parsed = JSON.parse(text) as StoredDraft;
      if (parsed?.v !== 1 || typeof parsed.draft?.path !== 'string' || typeof parsed.draft.text !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  };
  const summaries = async (dir: string): Promise<DraftSummary[]> => {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return [];
    }
    const out: DraftSummary[] = [];
    for (const n of names) {
      if (!n.endsWith('.json') || isAtomicTempName(n)) continue;
      const s = await readDraftFile(nodePath.join(dir, n));
      if (!s) continue;
      const by = s.draft.lastEditBy;
      out.push({
        repoId: s.draft.repoId,
        path: s.draft.path,
        baseBlobOid: s.draft.baseBlobOid ?? null,
        savedAt: s.draft.savedAt,
        byteLength: s.byteLength,
        ...(by === 'you' || by === 'ai' ? { lastEditBy: by } : {}),
      });
    }
    return out;
  };

  return {
    async get(repoId, path) {
      const s = await readDraftFile(draftFile(repoId, path));
      if (!s || s.draft.path !== path || s.draft.repoId !== repoId) return undefined;
      return s.draft;
    },

    async put(draft) {
      validateDraft(draft);
      const file = draftFile(draft.repoId, draft.path);
      const stored: StoredDraft = { v: 1, byteLength: Buffer.byteLength(draft.text, 'utf8'), draft };
      const text = toJson(stored, draft.path);
      await queue.run(file, async () => {
        await fsp.mkdir(nodePath.dirname(file), { recursive: true });
        await writeAtomic(file, text, draft.path);
      });
    },

    async delete(repoId, path) {
      const file = draftFile(repoId, path);
      await queue.run(file, async () => {
        await removeFile(file, path);
        await fsp.rmdir(nodePath.dirname(file)).catch(() => {}); // drop the repo folder once it is empty
      });
    },

    async list(repoId) {
      let dirs: string[];
      if (repoId !== undefined) dirs = [repoDir(repoId)];
      else {
        try {
          dirs = (await fsp.readdir(draftsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => nodePath.join(draftsDir, d.name));
        } catch {
          return [];
        }
      }
      const all = (await Promise.all(dirs.map(summaries))).flat().filter((s) => repoId === undefined || s.repoId === repoId);
      return all.sort((a, b) => b.savedAt - a.savedAt || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },
  };
}

interface StoredDraft {
  readonly v: 1;
  readonly byteLength: number;
  readonly draft: Draft;
}

function validateDraft(d: Draft): void {
  const bad = (what: string): never => {
    throw new GitEditError('INVALID_ARGUMENT', `The draft is invalid: ${what}.`);
  };
  if (!d || typeof d !== 'object') bad('not an object');
  if (typeof d.repoId !== 'string' || !d.repoId) bad('missing repository id');
  if (typeof d.path !== 'string' || !d.path) bad('missing path');
  if (typeof d.text !== 'string') bad('missing text');
  if (d.baseBlobOid !== null && typeof d.baseBlobOid !== 'string') bad('baseBlobOid must be a string or null');
  if (typeof d.savedAt !== 'number' || !Number.isFinite(d.savedAt)) bad('savedAt must be a number');
  if (d.lastEditBy !== undefined && d.lastEditBy !== 'you' && d.lastEditBy !== 'ai') bad('lastEditBy must be "you" or "ai"');
}

// --- file name encoding ------------------------------------------------------------------------------------------

const SAFE = /^[a-z0-9._-]$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/;

/**
 * Encodes any string as a portable file name: `[a-z0-9._-]` stay, `A`–`Z` become `^a`–`^z`, everything else is
 * percent-encoded UTF-8 (`%2F`). The result is lower-case ASCII apart from the hex digits, so two keys never map to
 * names that differ only in case; Windows device names and leading/trailing dots are escaped. Reversible with
 * {@link decodeFileKey}.
 */
export function encodeFileKey(key: string): string {
  let out = '';
  for (const ch of key) {
    if (SAFE.test(ch)) out += ch;
    else if (ch >= 'A' && ch <= 'Z') out += `^${ch.toLowerCase()}`;
    else for (const b of Buffer.from(ch, 'utf8')) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  if (RESERVED.test(out) || out.startsWith('.')) out = `%${out.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}${out.slice(1)}`;
  if (out.endsWith('.')) out = `${out.slice(0, -1)}%2E`;
  return out;
}

/** Inverse of {@link encodeFileKey}; `null` for names it did not produce. */
export function decodeFileKey(name: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    if (c === '%') {
      const hex = name.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (c === '^') {
      const n = name[i + 1];
      if (!n || n < 'a' || n > 'z') return null;
      bytes.push(n.toUpperCase().charCodeAt(0));
      i += 1;
    } else bytes.push(...Buffer.from(c, 'utf8'));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

// --- helpers -----------------------------------------------------------------------------------------------------

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 40);
}

function toJson(value: unknown, label: string): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('not serializable');
    return text;
  } catch (e) {
    throw new GitEditError('INVALID_ARGUMENT', `The value for "${label}" cannot be stored as JSON.`, { cause: e });
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(longPath(file), 'utf8');
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw fsError(e, nodePath.basename(file), 'read');
  }
}

async function writeAtomicFile(file: string, text: string, label: string, delayMs: number): Promise<void> {
  try {
    await atomicWriteFile(file, text, delayMs > 0 ? { beforeRename: () => sleep(delayMs) } : {});
  } catch (e) {
    throw isGitEditError(e) ? e : fsError(e, label, 'save');
  }
}

async function removeFile(file: string, label: string): Promise<void> {
  try {
    await withWindowsRetry(() => fsp.unlink(longPath(file)));
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return;
    throw fsError(e, label, 'delete');
  }
}

/** Serializes async work per key (last write wins, never interleaved). */
class KeyedQueue {
  #tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return next;
  }
}
