import { GitEditError, throwIfAborted, type RelPath } from '@gitedit/platform';
import { trimTrailing, trimTrailingSeparators } from '@gitedit/text';

/** Small helpers shared by the CLI driver modules. DOM-free and Node-free. */

const decoder = new TextDecoder('utf-8');
const encoder = new TextEncoder();

export function utf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function toBytes(s: string): Uint8Array {
  return encoder.encode(s);
}

/** NFC-normalizes a path coming from git (macOS may report NFD names when `core.precomposeUnicode` is off). */
export function nfc(p: string): RelPath {
  return p.normalize('NFC');
}

/** Splits NUL-separated output; drops the trailing empty field. */
export function splitNul(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Splits on `\n`, drops a trailing empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** A pathspec that matches exactly this path: no glob or magic interpretation (`:(literal)`), per call, never via env. */
export function literalPathspec(p: RelPath): string {
  return `:(literal)${p}`;
}

/**
 * The NFC and NFD spellings of `p` (one entry when they are equal). RelPaths are NFC, but git stores names byte-exact:
 * commits made on macOS (or files created on Linux/Windows) may use NFD.
 */
export function pathVariants(p: string): string[] {
  const c = p.normalize('NFC');
  const d = p.normalize('NFD');
  return c === d ? [p] : p === c || p === d ? [p, p === c ? d : c] : [p, c, d];
}

/** Literal pathspecs matching every normalization spelling of `paths`, for commands that accept unmatched pathspecs. */
export function variantPathspecs(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) for (const v of pathVariants(p)) out.add(literalPathspec(v));
  return [...out];
}

/**
 * Splits command-line arguments into groups whose total length stays below `max` characters (Windows limits a
 * command line to 32,767 characters; quoting and the stable flags need some room). Always returns at least one
 * group, so a call with no paths still runs once.
 */
export function chunkArgs(items: readonly string[], max = 24_000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const it of items) {
    const n = it.length + 3;
    if (cur.length > 0 && len + n > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(it);
    len += n;
  }
  out.push(cur);
  return out;
}

/** NUL-terminated list for `--pathspec-from-file=- --pathspec-file-nul`. */
export function pathspecStdin(paths: readonly RelPath[]): string {
  return paths.map((p) => `${literalPathspec(p)}\0`).join('');
}

const HEX_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export function isOid(s: string): boolean {
  return HEX_OID.test(s);
}

export const ZERO_OID_SHA1 = '0000000000000000000000000000000000000000';

export function isZeroOid(s: string): boolean {
  return /^0+$/.test(s);
}

/**
 * Rejects revision strings that could be read as options or break line-based protocols (cat-file batch): leading `-`,
 * whitespace, control characters. Real revision syntax (`HEAD~1`, `main..x`, `@{u}`, `v1.2^{commit}`) passes.
 */
export function assertSafeRev(rev: string, what = 'revision'): void {
  if (rev === '' || rev.startsWith('-') || /\s/.test(rev) || hasControlChar(rev)) {
    throw new GitEditError('INVALID_REF', `"${rev}" is not a valid ${what}.`, { details: { rev } });
  }
}

/** `true` if `s` contains an ASCII control character (U+0000-U+001F, U+007F). */
export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Rejects paths that are not canonical, non-empty RelPaths (CONTRIBUTING "Paths"): absolute paths (`/x`, `C:/x`,
 * `C:x`, `\\server\share`), backslashes (a RelPath is `/`-separated; on Windows `..\x` would escape the worktree),
 * `.`/`..`/empty segments, NUL/newline, and any `.git` segment (also `.GIT`, `.git.`, `git~1`: Windows aliases), so
 * nothing outside the worktree and nothing inside a git dir is ever written or staged (FR-GIT-11). NFC/NFD
 * variants are accepted (git may store either spelling; see `CliRepo` path spelling).
 */
export function assertSafePath(p: string): void {
  const bad =
    p === '' ||
    p.startsWith('/') ||
    p.includes('\\') ||
    /^[A-Za-z]:/.test(p) ||
    p.includes('\0') ||
    p.includes('\n') ||
    p.split('/').some((s) => s === '..' || s === '.' || s === '' || isDotGit(s));
  if (bad) throw new GitEditError('INVALID_PATH', `"${p}" is not a valid repository path.`, { details: { path: p } });
}

/** A path segment that names (or aliases, on NTFS) a `.git` directory. */
function isDotGit(segment: string): boolean {
  return /^\.git[. ]*$/i.test(segment) || /^git~\d+$/i.test(segment);
}

export function assertSafePaths(paths: readonly string[]): void {
  for (const p of paths) assertSafePath(p);
}

/** Sleeps `ms`, rejecting with `CANCELLED` when `signal` aborts. `wake` resolves early (lock released). */
export function sleep(ms: number, signal?: AbortSignal, wake?: Promise<void>): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GitEditError('CANCELLED', 'The operation was cancelled.'));
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    void wake?.then(done, () => {});
  });
}

/** Joins a host directory and a relative path with `/` (git accepts forward slashes on Windows). */
export function joinHost(dir: string, rel: string): string {
  if (rel === '') return dir;
  return `${trimTrailingSeparators(dir)}/${rel}`;
}

/**
 * The repository name a clone URL or path ends in: its last segment without trailing separators and without a `.git`
 * suffix (`https://host/team/docs.git/` -> `docs`, `git@host:docs` -> `docs`). Without a segment it is the input.
 */
export function cloneName(url: string): string {
  const trimmed = trimTrailingSeparators(url);
  const segment = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'), trimmed.lastIndexOf(':')) + 1);
  if (segment === '') return url;
  return segment.length > 4 && segment.endsWith('.git') ? segment.slice(0, -4) : segment;
}

/** `/a/b/c` -> `{ parent: '/a/b', name: 'c' }` for host paths with either separator. */
export function splitHost(abs: string): { parent: string; name: string } {
  const trimmed = trimTrailingSeparators(abs);
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (i < 0) return { parent: '.', name: trimmed };
  const parent = trimmed.slice(0, i);
  return { parent: parent === '' || /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent, name: trimmed.slice(i + 1) };
}

/** Normalizes a host path for prefix comparisons (forward slashes, no trailing slash, lower-case drive letter). */
export function hostKey(p: string, caseInsensitive: boolean): string {
  let s = trimTrailing(p.replace(/\\/g, '/'), '/');
  if (/^[A-Za-z]:/.test(s)) s = s[0]!.toLowerCase() + s.slice(1);
  return caseInsensitive ? s.toLowerCase() : s;
}

/** Trims to `max` bytes-ish (characters) for error details. */
export function trimText(s: string, max = 4096): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** Simple non-cryptographic hash (FNV-1a 32-bit, hex) for opaque fingerprints. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Random tag for GitEdit stash messages. */
export function randomTag(): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A promise-chain mutex: tasks run one at a time in submission order (the per-repo write queue). */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;

  get pending(): number {
    return this.#pending;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    this.#pending++;
    const next = this.#tail.then(task, task);
    this.#tail = next.then(
      () => {
        this.#pending--;
      },
      () => {
        this.#pending--;
      },
    );
    return next;
  }
}
