/**
 * The service worker's side of repository assets (`repo-assets.ts` has the page's): which URLs are assets, which
 * requests may get them, and the headers they are served with. `sw.js` is built as one file of its own, so this module
 * is imported by the worker only; the two constants it shares with `repo-assets.ts` are written in both (a test checks
 * that they match).
 */
import type { RepoAssetRequest } from './repo-assets';

/** `REPO_ASSET_PREFIX` of `repo-assets.ts`. */
export const SW_REPO_ASSET_PREFIX = '/repo-asset/';
/** `REPO_ASSET_REQUEST` of `repo-assets.ts`. */
export const SW_REPO_ASSET_REQUEST = 'gitedit:repo-asset' as const satisfies RepoAssetRequest['type'];

/** The asset a `/repo-asset/…` URL names, or `null` for anything {@link repoAssetUrl} does not make. */
export function parseRepoAssetUrl(url: string, origin: string): Omit<RepoAssetRequest, 'type'> | null {
  let u: URL;
  try {
    u = new URL(url, origin);
  } catch {
    return null;
  }
  if (u.origin !== origin || !u.pathname.startsWith(SW_REPO_ASSET_PREFIX) || u.hash !== '') return null;
  // The only query is the cache-busting `?v=<token>` the app appends (`assetVersions.ts`).
  if (u.search !== '' && !/^\?v=[A-Za-z0-9_-]{1,64}$/.test(u.search)) return null;
  const segments = u.pathname.slice(SW_REPO_ASSET_PREFIX.length).split('/');
  if (segments.length < 3) return null;
  const decoded = segments.map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return null;
    }
  });
  const [repoId, rev, ...parts] = decoded;
  if (!repoId || !/^[a-z0-9-]{1,64}$/.test(repoId)) return null;
  if (!rev || /[\s\0\\]/.test(rev) || rev.startsWith('-') || rev.includes('..')) return null;
  if (parts.some((s) => s === null || s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0'))) return null;
  const path = (parts as string[]).join('/').normalize('NFC');
  if (path.split('/').some(isGitName)) return null;
  return { repoId, rev, path };
}

/**
 * `.git` in every spelling that reaches the git folder on Windows or macOS: `@gitedit/platform`'s `hasGitSegment`,
 * repeated here so that the service worker imports nothing (the repo worker checks the path again before any read).
 */
function isGitName(segment: string): boolean {
  const name = segment.replace(/[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g, '').split(':')[0]!;
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--;
  const resolved = name.slice(0, end).toLowerCase();
  return resolved === '.git' || /^\.?git~\d+$/.test(resolved);
}

const ASSET_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/plain; charset=utf-8',
};

/** The type a repository file is served with: media by extension, anything else `application/octet-stream`. */
export function repoAssetMime(path: string): string {
  const dot = path.lastIndexOf('.');
  return (dot >= 0 && path.lastIndexOf('/') < dot && ASSET_MIME[path.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

/** CSP of every asset answer: it can never run script or load anything, even when opened directly. */
export const REPO_ASSET_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

/** Fetch destinations an asset may be loaded as; SVG only as an image (or a fetch, for diffs). */
const SVG_DESTINATIONS = new Set(['image', 'empty', '']);
const ASSET_DESTINATIONS = new Set(['image', 'empty', 'video', 'audio', 'track', '']);

/** Whether a request with this destination (`Request.destination`) may get the file at `path`. */
export function repoAssetAllowed(path: string, destination: string): boolean {
  return (repoAssetMime(path) === 'image/svg+xml' ? SVG_DESTINATIONS : ASSET_DESTINATIONS).has(destination);
}

/** The headers of an answer with the file at `path` at `rev` (a full commit id never changes: cached for good). */
export function repoAssetHeaders(path: string, rev: string, size: number): Record<string, string> {
  return {
    'Content-Type': repoAssetMime(path),
    'Content-Length': String(size),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': REPO_ASSET_CSP,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(rev) ? 'max-age=31536000, immutable' : 'no-cache',
    'Accept-Ranges': 'bytes',
  };
}

/**
 * The part of a file a `Range` header asks for (RFC 9110 14.1.2), for video and audio, which browsers request in parts
 * to seek: `null` for no header or one this does not serve in parts (several ranges, other units: the whole file is the
 * answer, as the RFC allows), `'unsatisfiable'` for a range that starts past the end (416), else the bytes `start` to
 * `end`, inclusive.
 */
export function parseByteRange(header: string | null, size: number): { readonly start: number; readonly end: number } | 'unsatisfiable' | null {
  if (header === null) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const first = m[1] === '' ? null : Number(m[1]);
  const last = m[2] === '' ? null : Number(m[2]);
  if (first === null) {
    // `bytes=-500`: the last 500 bytes. Of an empty file that is the whole (empty) file (RFC 9110 14.1.1).
    if (last === 0) return 'unsatisfiable';
    if (size === 0) return null;
    return { start: Math.max(0, size - last!), end: size - 1 };
  }
  if (last !== null && last < first) return null;
  if (first >= size) return 'unsatisfiable';
  return { start: first, end: Math.min(last ?? size - 1, size - 1) };
}
