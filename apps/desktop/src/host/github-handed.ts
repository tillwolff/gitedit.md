import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { AppDataStore } from '@gitedit/platform';

/**
 * The GitHub tokens git's credential helpers may still hold (FR-REPO-03, NFR-07), noted by the host in its private store
 * (`<userData>/host-data`, which no HostApi call reaches). When the host hands git the token, it notes the token's
 * SHA-256 (never the token) and the repository folder.
 *
 * - `tokens` lasts until a Sign out or a sign-in with another token erased that token from git's helpers (in the user-data
 *   folder and the noted folders, and once more after the git commands running then have ended: one handed the token
 *   stores it only when it ends), also across clean stops: a git outside GitEdit.md that took the token from a helper
 *   while a GitEdit.md command had it there can keep a copy after the host's erase, and `git credential reject` succeeds
 *   also when a helper could not erase (a `store` file locked by another git). A Sign out in any later run erases it.
 * - `pending` (of `tokens`) are the ones a host that ended earlier may not have erased after the command (a crash, main's
 *   kill on quit, an erase that did not take); when main hands that token over at the next start, the host erases it
 *   then. A stop that finished every `git credential reject` clears it, so a start after it runs nothing.
 *
 * Every such erase first asks the helpers (`git credential fill`) and runs only where they still give the token: Git
 * Credential Manager, the default helper of Git for Windows (2.6 too), ignores the password on `erase` and removes the
 * entry of that host and login, so a reject of the account's token would erase the user's own sign-in for that login.
 * A Sign out or another account after a token git was never handed runs nothing.
 */
export const GITHUB_HANDED_KEY = 'github-handed';

export interface HandedNote {
  /** SHA-256 (hex) of the tokens git was handed that no Sign out or other account has erased yet ({@link tokenId}). */
  readonly tokens: readonly string[];
  /** Of {@link tokens}, the ones a host that ended earlier may not have erased after the command: erased at the next start. */
  readonly pending: readonly string[];
  /** Absolute repository folders the host handed one in (a repository's own helpers count there). */
  readonly folders: readonly string[];
}

export const NO_HANDED: HandedNote = Object.freeze({ tokens: Object.freeze([]), pending: Object.freeze([]), folders: Object.freeze([]) });

/** At most this many tokens and folders are noted (the oldest go first). */
const MAX_TOKENS = 8;
const MAX_FOLDERS = 64;

/** How a token is noted: its SHA-256 in hex. */
export function tokenId(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Reads the note; a missing or malformed value reads as {@link NO_HANDED}, unusable entries are left out. A note without
 * `pending` (written before it existed) counts every token as pending.
 */
export async function readHandedNote(store: Pick<AppDataStore, 'get'>): Promise<HandedNote> {
  const value = await store.get<unknown>(GITHUB_HANDED_KEY);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return NO_HANDED;
  const { tokens, pending, folders } = value as Record<string, unknown>;
  const list = (v: unknown, ok: (s: string) => boolean, max: number) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && ok(s)).slice(-max) : [];
  const ids = list(tokens, (s) => /^[0-9a-f]{64}$/.test(s), MAX_TOKENS);
  if (ids.length === 0) return NO_HANDED;
  return {
    tokens: ids,
    pending: Array.isArray(pending) ? ids.filter((t) => pending.includes(t)) : ids,
    folders: list(folders, (s) => s.length <= 4096 && !s.includes('\0') && isAbsolute(s), MAX_FOLDERS),
  };
}

/** `note` with the token `id`, pending (and `folder`); the same object when it has them already. */
export function withHanded(note: HandedNote, id: string, folder?: string): HandedNote {
  const addToken = !note.tokens.includes(id);
  const addPending = !note.pending.includes(id);
  const addFolder = folder !== undefined && !note.folders.includes(folder);
  if (!addToken && !addPending && !addFolder) return note;
  const tokens = addToken ? [...note.tokens, id].slice(-MAX_TOKENS) : note.tokens;
  return {
    tokens,
    pending: (addPending ? [...note.pending, id] : note.pending).filter((t) => tokens.includes(t)),
    folders: addFolder ? [...note.folders, folder].slice(-MAX_FOLDERS) : note.folders,
  };
}

/** `note` with the tokens `ids` no longer pending (the host erased them after the command); the same object when nothing changes. */
export function withSettled(note: HandedNote, ids: Iterable<string>): HandedNote {
  const drop = new Set(ids);
  const pending = note.pending.filter((t) => !drop.has(t));
  return pending.length === note.pending.length ? note : { ...note, pending };
}

/**
 * `note` without the tokens `ids` (a Sign out or another account erased them from git's helpers), and without folders
 * once no token is left; the same object when nothing changes.
 */
export function withoutHanded(note: HandedNote, ids: Iterable<string>): HandedNote {
  const drop = new Set(ids);
  const tokens = note.tokens.filter((t) => !drop.has(t));
  if (tokens.length === note.tokens.length) return note;
  return tokens.length === 0 ? NO_HANDED : { tokens, pending: note.pending.filter((t) => !drop.has(t)), folders: note.folders };
}
