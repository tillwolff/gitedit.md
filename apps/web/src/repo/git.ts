import { GitEditError, isRelPath, toRelPath, type FileSystem, type RelPath } from '@gitedit/platform';
import type { GitCapabilities } from '@gitedit/git';
import { createIsoGitFs, sparseClone, type SparseCloneProgress, type SparseCloneResult } from '@gitedit/git/web';
import { decode, DEFAULT_ENCODING, encode } from '@gitedit/text';
import { isAssetPath, isMarkdownPath } from '@gitedit/workspace';

/**
 * Git in the repo worker (the web plan's phases 2 and 3; D-12, D-60): a repository is opened in the browser by a sparse
 * partial clone over the relay (`@gitedit/git/web`'s `sparseClone`), read with the web engine's reader and written with
 * its writer (commit, branches, fetch, pull, push).
 */

/** Why a repository is read-only in a read-only repo host (`RepoHostOptions.readOnly`, `GitCapabilities.readOnlyReason`). */
export const WEB_READ_ONLY_REASON = 'This repository is read-only in the browser.';

/** What git can do on the web: isomorphic-git with our sparse clone and writes. */
export const WEB_GIT_CAPS: GitCapabilities = {
  engine: 'web-isogit',
  version: 'isomorphic-git 1.45',
  objectFormats: ['sha1'],
  transports: ['https'],
  hooks: false,
  credentialHelpers: false,
  signing: { gpg: false, ssh: false, x509: false, providerVerified: true },
  attributes: 'eol+lfs',
  lfs: 'none',
  partialClone: true,
  sparseCones: true,
  lazyHistory: true,
  rebase: 'linear-cherry-pick',
  blame: 'provider',
  renames: 'builtin',
  externalWriters: false,
};

/** {@link WEB_GIT_CAPS} of a read-only repo host. */
export const WEB_GIT_CAPS_READ_ONLY: GitCapabilities = { ...WEB_GIT_CAPS, readOnlyReason: WEB_READ_ONLY_REASON };

/** The largest pack the browser holds in memory (docs/specs/web-git-parity.md: memory is about 6 times the pack). */
export const WEB_MAX_PACK_BYTES = 100 * 1024 * 1024;

/** Root files the app reads besides pages and assets (settings, ignore rules, the checks' word lists). */
const SETTINGS_FILES = new Set(['.gitignore', '.gitattributes', '.markdownlint.json', '.markdownlint.jsonc', '.markdownlint.yaml', '.vale.ini', 'mkdocs.yml']);

/**
 * The files a web clone downloads and checks out: pages, assets (images, diagrams, attachments), GitEdit's own
 * settings (`.gitedit/`) and ignore rules; not the rest of the code ("GitEdit.md downloads your pages, images and
 * diagrams with their history, not the rest of the code", WebOpenRepo board).
 */
export function inWebCheckout(path: RelPath): boolean {
  // A path that is not a canonical RelPath is left out (kept in the index only). One not in NFC would share a file
  // with its NFC twin, because the browser's files are named in NFC (F58 security review, S6). One with an empty part
  // (`docs//x.md`, from a tree no git program writes) is `docs/x.md` to the file system (round 3 review, R3-11). The
  // clone and every later write ask here, so they cannot disagree.
  if (!isRelPath(path)) return false;
  const name = path.slice(path.lastIndexOf('/') + 1);
  return isMarkdownPath(path) || isAssetPath(path) || path.startsWith('.gitedit/') || SETTINGS_FILES.has(name);
}

/**
 * Where a web clone notes what it left out (inside `.git`, so it goes with the repository and is never a page): the
 * files the app wanted that were each over the pack limit (`SparseCloneResult.tooLarge`), as `{ "leftOut": [paths] }`.
 */
export const LEFT_OUT_FILE = '.git/gitedit-left-out.json' as RelPath;

/** Writes {@link LEFT_OUT_FILE} (only when something was left out). */
export async function writeLeftOut(fs: FileSystem, paths: readonly RelPath[]): Promise<void> {
  if (paths.length === 0) return;
  await fs.writeFile(LEFT_OUT_FILE, encode(`${JSON.stringify({ leftOut: paths })}\n`, DEFAULT_ENCODING));
}

/** Reads {@link LEFT_OUT_FILE}: the left-out paths, `[]` when there is none or it cannot be read. */
export async function readLeftOut(fs: FileSystem): Promise<RelPath[]> {
  try {
    const data = JSON.parse(decode(await fs.readFile(LEFT_OUT_FILE)).text) as { leftOut?: unknown };
    if (!Array.isArray(data.leftOut)) return [];
    const paths: RelPath[] = [];
    for (const p of data.leftOut.slice(0, 10_000)) {
      if (typeof p !== 'string' || p === '' || p.length > 4096) continue;
      try {
        paths.push(toRelPath(p));
      } catch {
        // Not a repository path: left out of the list.
      }
    }
    return paths;
  } catch {
    return [];
  }
}

/** isomorphic-git's `http` plugin: the relay's encrypted client (`@gitedit/tls`), or a test server. */
export type HttpClient = Parameters<typeof sparseClone>[0]['http'];

/** Makes the `http` plugin when the first request needs it (loading the TLS client's WebAssembly). */
export type GitHttpFactory = () => Promise<HttpClient>;

/** The address a web clone uses: HTTPS only, no credentials, no query or fragment. */
export function cloneUrlOf(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new GitEditError('INVALID_ARGUMENT', 'This is not a repository address.', { details: { url } });
  }
  if (u.protocol !== 'https:') throw new GitEditError('UNSUPPORTED', 'Browsers can only use HTTPS addresses.', { details: { reason: 'not-https' } });
  if (u.username !== '' || u.password !== '') throw new GitEditError('INVALID_ARGUMENT', 'Leave the user name and password out of the address.');
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

/**
 * A remote's address as the page may see it: without the user name and password in it (round 3 review, R3-6).
 * `https://user:token@host/…` is a common way to give desktop git a token, and a folder of the computer may have one in
 * its git settings; tokens stay in the repo worker. An SSH user name (`ssh://git@host/…`, `git@host:path`) is no secret
 * and stays, a password after it goes. An address the web app cloned never has either ({@link cloneUrlOf}).
 *
 * The user part ends at the last `@` before the first `/`, as git reads it: to git a password may hold a `?` or `#`
 * (`https://user:p?ss@host/…`), where a browser's reading of the address would already see the query.
 */
export function remoteUrlForPage(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/is.exec(url);
  if (!m) return url;
  const [, scheme = '', authority = '', rest = ''] = m;
  const at = authority.lastIndexOf('@');
  if (at < 0) return url;
  const host = authority.slice(at + 1);
  const user = authority.slice(0, at).split(':')[0] ?? '';
  return /^https?$/i.test(scheme) || user === '' ? `${scheme}://${host}${rest}` : `${scheme}://${user}@${host}${rest}`;
}

export interface CloneIntoOptions {
  readonly fs: FileSystem;
  readonly url: string;
  readonly http: HttpClient;
  /** The sign-in's headers for this host (`Authorization`), when the user signed in to it. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: SparseCloneProgress) => void;
  /** The largest pack held in memory (default {@link WEB_MAX_PACK_BYTES}; tests set less). */
  readonly maxPackBytes?: number;
}

/** Clones `url` into the empty folder behind `fs` (see {@link inWebCheckout}). */
export function cloneInto(o: CloneIntoOptions): Promise<SparseCloneResult> {
  return sparseClone({
    fs: createIsoGitFs(o.fs),
    http: o.http,
    url: o.url,
    include: inWebCheckout,
    maxPackBytes: o.maxPackBytes ?? WEB_MAX_PACK_BYTES,
    ...(o.headers ? { headers: o.headers } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.onProgress ? { onProgress: o.onProgress } : {}),
  });
}

/** The task-progress text for a clone's phase (the WebOpenRepo board's progress line). */
export function cloneProgressText(p: SparseCloneProgress): { message: string; fraction?: number } {
  const mb = (b: number) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
  switch (p.phase) {
    case 'connecting':
      return { message: 'Connecting' };
    case 'history':
      return { message: p.bytes ? `Downloading the history · ${mb(p.bytes)}` : 'Downloading the history' };
    case 'files':
      return {
        message: `Downloading files · ${p.completed ?? 0} of ${p.total ?? 0}`,
        ...(p.total ? { fraction: 0.1 + 0.6 * ((p.completed ?? 0) / p.total) } : {}),
      };
    case 'writing':
      return {
        message: `Saving files in this browser · ${p.completed ?? 0} of ${p.total ?? 0}`,
        ...(p.total ? { fraction: 0.7 + 0.3 * ((p.completed ?? 0) / p.total) } : {}),
      };
  }
}

/** `acme/platform` for `https://github.com/acme/platform.git`: the last two path segments, without `.git`. */
export function repositoryNameOf(url: string): string {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return url;
  }
  const parts = path
    .replace(/\.git$/i, '')
    .split('/')
    .filter((p) => p !== '');
  return parts.slice(-2).join('/') || url;
}
