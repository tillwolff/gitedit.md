import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { isRelPath, type RelPath } from '@gitedit/platform';
import { DRAWIO_SANDBOX_HOST, OFFICE_VIEWER_HOST, RENDER_SANDBOX_HOST, RENDER_SANDBOX_URL, SCHEMES } from '../bridge';
import { buildDrawioSandboxCsp, buildOfficeViewerCsp, buildRenderSandboxCsp } from '../csp';

/**
 * Protocol handlers as plain `(Request) => Promise<Response>` functions (no Electron import), so they are unit-tested
 * in Node; `./index.ts` registers them with `session.protocol.handle` (IMPLEMENTATION 3.1, 3.11; FR-MD-04, FR-MD-08).
 */
export type ProtocolHandler = (request: Request) => Promise<Response>;

/** Content types of the app bundle (`app://`) and the render sandbox. */
const BUNDLE_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.cur': 'image/x-icon',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
};

export function mimeFor(path: string): string {
  return BUNDLE_MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Content types served for repository assets (FR-MD-08, FR-ASSET-*): media only. Everything else (HTML, scripts,
 * XML, ...) is `application/octet-stream`, so no repository file is ever interpreted as a document by the app.
 */
const ASSET_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.apng': 'image/apng',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
};

/** MIME of a repository asset by extension (`.drawio.svg` and `.drawio.png` are plain SVG/PNG). */
export function assetMimeFor(path: string): string {
  return ASSET_MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** Resolves `rel` inside `root`, or `null` if it escapes (path containment). */
export function containedPath(root: string, rel: string): string | null {
  const base = resolve(root);
  const target = resolve(base, `.${rel.startsWith('/') ? rel : `/${rel}`}`);
  return target === base || target.startsWith(base + sep) ? target : null;
}

// --- gitedit-asset:// -----------------------------------------------------------------------------------------------

/** A parsed `gitedit-asset://<repoId>/<rev|worktree>/<path>` URL. */
export interface AssetRequest {
  readonly repoId: string;
  /** `'worktree'` or a revision (branch, tag, oid, `HEAD~2`, `:` for the index). */
  readonly rev: string;
  readonly path: RelPath;
}

/** `.git` (and its Windows aliases) as a path segment: never served, never written (FR-GIT-11). */
export function hasGitSegment(path: string): boolean {
  return path.split('/').some((s) => /^\.git\.*$/i.test(s) || /^git~\d+$/i.test(s));
}

/**
 * Parses an asset URL (the inverse of `@gitedit/render` `gitEditAssetUrl`): each segment is URI-decoded; the path
 * must be a canonical RelPath without `.git` segments. Returns `null` for anything else (wrong scheme, missing
 * parts, `..`, absolute paths, NUL, backslashes, bad escapes).
 */
export function parseAssetUrl(url: string): AssetRequest | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // The only query is the cache-busting `?v=<token>` the app appends after a diagram save (FR-DIO-05).
  if (u.protocol !== `${SCHEMES.asset}:` || (u.search !== '' && !/^\?v=[A-Za-z0-9_-]{1,64}$/.test(u.search)) || u.hash !== '') return null;
  // The URL parser already removed dot segments; a URL that had any is not one `gitEditAssetUrl` builds.
  if (/\/(?:\.|%2e){1,2}(?:[/?#]|$)/i.test(url.slice(url.indexOf('//') + 2))) return null;
  const repoId = decodeSafe(u.host);
  const segments = u.pathname.split('/').slice(1);
  if (!repoId || !/^[a-z0-9-]{1,64}$/.test(repoId) || segments.length < 2) return null;
  const decoded = segments.map(decodeSafe);
  const rev = decoded[0];
  const parts = decoded.slice(1);
  if (!rev || /[\s\0\\]/.test(rev) || rev.startsWith('-') || rev.includes('..')) return null;
  if (parts.some((s) => s === null || s === '' || s.includes('/') || s.includes('\\') || s.includes('\0'))) return null;
  const path = (parts as string[]).join('/').normalize('NFC');
  if (!isRelPath(path) || path === '' || hasGitSegment(path)) return null;
  return { repoId, rev, path };
}

function decodeSafe(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** Reads the bytes of an asset (desktop: through the host). `null` → 404. Throws → 404 as well (logged by the caller). */
export type AssetSource = (req: AssetRequest) => Promise<{ readonly bytes: Uint8Array; readonly oid?: string | null } | null>;

/**
 * CSP of every asset response: an asset can never run script or load anything, even if it is opened directly.
 * `sandbox` also gives it an opaque origin.
 */
export const ASSET_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

/** Fetch destinations an asset may be loaded as. SVG is only ever an image (`<img>`, CSS) or a fetch for diffs. */
const SVG_DESTINATIONS = new Set(['image', 'empty', '']);
const ASSET_DESTINATIONS = new Set(['image', 'empty', 'video', 'audio', 'track', '']);

const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * `gitedit-asset://` handler (FR-MD-08): working-tree files and any revision (git blobs) through `source`, path
 * containment (parse + host validation), MIME by extension (media only), SVG only as an image, a locked-down CSP,
 * `nosniff`, single byte ranges (video seeking), immutable caching for full-oid revisions. Only `GET`/`HEAD`.
 */
export function createAssetHandler(source: AssetSource | undefined, o: { log?: (message: string, err: unknown) => void } = {}): ProtocolHandler {
  return async (request) => {
    if (!source) return text(501, 'Asset protocol not available');
    if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed');
    const req = parseAssetUrl(request.url);
    if (!req) return text(403, 'Forbidden');
    const mime = assetMimeFor(req.path);
    const dest = request.headers.get('sec-fetch-dest') ?? '';
    if (!(mime === 'image/svg+xml' ? SVG_DESTINATIONS : ASSET_DESTINATIONS).has(dest)) return text(403, 'Forbidden');
    let hit: Awaited<ReturnType<AssetSource>>;
    try {
      hit = await source(req);
    } catch (err) {
      o.log?.(`asset ${req.rev}:${req.path} failed`, err);
      hit = null;
    }
    if (!hit) return text(404, 'Not found');
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': ASSET_CSP,
      'Cross-Origin-Resource-Policy': 'same-site',
      'Accept-Ranges': 'bytes',
      'Cache-Control': req.rev !== 'worktree' && FULL_OID.test(req.rev) ? 'max-age=31536000, immutable' : 'no-cache',
    };
    if (hit.oid) headers['ETag'] = `"${hit.oid}"`;
    const bytes = hit.bytes;
    const range = parseRange(request.headers.get('range'), bytes.byteLength);
    if (range === 'invalid') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${bytes.byteLength}` } });
    if (range) {
      const body = bytes.slice(range.start, range.end + 1);
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 206,
        headers: { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.byteLength}`, 'Content-Length': String(body.byteLength) },
      });
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), {
      status: 200,
      headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
    });
  };
}

/** One `bytes=a-b` / `bytes=a-` / `bytes=-n` range; `null` without a (usable) header. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
}

// --- app:// and gitedit-render:// -----------------------------------------------------------------------------------

/**
 * `app://gitedit/…`: the built renderer with the strict CSP on HTML. Unknown paths without an extension fall back to
 * `index.html` (the router is hash-based, so this only matters for deep reloads).
 */
export function createAppHandler(distDir: string, csp: string): ProtocolHandler {
  return async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'gitedit') return text(404, 'Not found');
    const rel = decodeSafe(url.pathname === '/' ? '/index.html' : url.pathname);
    let file = rel === null ? null : containedPath(distDir, rel);
    if (!file || rel === null) return text(403, 'Forbidden');
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      if (extname(rel) !== '') return text(404, 'Not found');
      file = resolve(distDir, 'index.html');
      data = await readFile(file);
    }
    const headers: Record<string, string> = { 'Content-Type': mimeFor(file), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' };
    if (file.endsWith('.html')) headers['Content-Security-Policy'] = csp;
    return new Response(new Uint8Array(data), { headers });
  };
}

export { RENDER_SANDBOX_HOST, RENDER_SANDBOX_URL };

/**
 * `gitedit-render://mermaid/…` — the Mermaid sandbox (D-16) built with `@gitedit/render`'s `sandboxViteConfig`, and
 * `gitedit-render://office/…` — the Word and PowerPoint viewer (D-40) built with `@gitedit/preview`'s
 * `viewerViteConfig`. Each host is an origin of its own; every response carries its CSP (no network, framed only by
 * `appOrigins`). Without its folder a host serves a placeholder page.
 */
export function createRenderHandler(o: { sandboxDir?: string; officeDir?: string; appOrigins: readonly string[] }): ProtocolHandler {
  const hosts = new Map([
    [RENDER_SANDBOX_HOST, { dir: o.sandboxDir, csp: buildRenderSandboxCsp(o.appOrigins), name: 'The Mermaid sandbox' }],
    [OFFICE_VIEWER_HOST, { dir: o.officeDir, csp: buildOfficeViewerCsp(o.appOrigins), name: 'The Word and PowerPoint viewer' }],
  ]);
  const headersFor = (file: string, csp: string) => ({
    'Content-Type': mimeFor(file),
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-cache',
  });
  return async (request) => {
    const url = new URL(request.url);
    const host = hosts.get(url.host);
    if (!host) return text(404, 'Not found');
    if (!host.dir) {
      return new Response(`<!doctype html><meta charset="utf-8"><title>render sandbox</title><p>${host.name} was not built.</p>`, {
        headers: headersFor('index.html', host.csp),
      });
    }
    const rel = decodeSafe(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = rel === null ? null : containedPath(host.dir, rel);
    if (!file) return text(403, 'Forbidden');
    try {
      const data = await readFile(file);
      return new Response(new Uint8Array(data), { headers: headersFor(file, host.csp) });
    } catch {
      return text(404, 'Not found');
    }
  };
}

// --- gitedit-drawio:// ---------------------------------------------------------------------------------------------

/**
 * Host of the hidden draw.io render instance: `gitedit-drawio://render/<version>/…` (`drawioRenderBase` in
 * `@gitedit/drawio`). The same webapp as the editor's `app` host, but another site, so Chromium runs it in its own
 * process: its loads and exports (previews, the images of the diagram editor's writes) never hold up the open editor
 * (slow-disk audit, D-36). Its frame is framed by the app like the editor's (`frame-src gitedit-drawio:`).
 */
export const DRAWIO_RENDER_HOST = 'render';

/**
 * `gitedit-drawio://app/<version>/…` (the editor) and `gitedit-drawio://render/<version>/…` (the hidden render
 * instance, {@link DRAWIO_RENDER_HOST}) — the bundled draw.io webapp (D-17, FR-DIO-08) from `webappDir`. Only the
 * pinned `version` is served; every response carries the draw.io sandbox CSP (own files, `data:` and `blob:` only,
 * framed only by `appOrigins`), `nosniff` and `same-origin` resource policy. Paths are contained in `webappDir`;
 * dotfiles are never served. Without `webappDir` a placeholder page explains how to fetch the webapp.
 */
export function createDrawioHandler(o: { webappDir?: string; version: string; appOrigins: readonly string[] }): ProtocolHandler {
  const csp = buildDrawioSandboxCsp(o.appOrigins);
  const headersFor = (file: string) => ({
    'Content-Type': mimeFor(file),
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
  });
  const prefix = `/${o.version}/`;
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed');
    const url = new URL(request.url);
    if ((url.host !== DRAWIO_SANDBOX_HOST && url.host !== DRAWIO_RENDER_HOST) || !url.pathname.startsWith(prefix)) return text(404, 'Not found');
    if (!o.webappDir) {
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>Diagram editor</title><p>The diagram editor was not fetched. Run <code>pnpm --filter @gitedit/drawio run fetch</code>.</p>',
        {
          headers: headersFor('index.html'),
        },
      );
    }
    const rel = decodeSafe(url.pathname.slice(prefix.length - 1));
    if (rel === null || rel.split('/').some((s) => s.startsWith('.'))) return text(403, 'Forbidden');
    const file = containedPath(o.webappDir, rel);
    if (!file) return text(403, 'Forbidden');
    try {
      const data = await readFile(file);
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(data), { headers: headersFor(file) });
    } catch {
      return text(404, 'Not found');
    }
  };
}

// --- network policy -------------------------------------------------------------------------------------------------

/** `true` for the sandbox schemes (Mermaid, draw.io): cross-origin frames without preload, IPC or network. */
export function isSandboxUrl(url: string): boolean {
  return /^gitedit-(render|drawio):/.test(url);
}

/**
 * An image request from the app's own frames to another website (`https:`): what the "Click to load" backstop decides
 * on (B7, `remote-images.ts`). Sandbox frames never reach other websites at all ({@link isRequestAllowed}).
 */
export function isRemoteImageRequest(r: { url: string; frameOrigin: string; resourceType: string }): boolean {
  return !isSandboxUrl(r.frameOrigin) && r.resourceType === 'image' && r.url.startsWith('https:');
}

/** The decision of `restrictNetwork` (pure, for tests). */
export function isRequestAllowed(r: { url: string; frameOrigin: string; resourceType: string }, o: { devOrigin?: string } = {}): boolean {
  if (isSandboxUrl(r.frameOrigin)) {
    const own = r.frameOrigin.slice(0, r.frameOrigin.indexOf(':') + 1);
    return r.url.startsWith(own) || /^(data|blob):/.test(r.url);
  }
  return (
    /^(app|gitedit-asset|gitedit-render|gitedit-drawio|data|blob|devtools|chrome-extension):/.test(r.url) ||
    (o.devOrigin !== undefined && (r.url.startsWith(o.devOrigin) || r.url.startsWith(o.devOrigin.replace(/^http/, 'ws')))) ||
    (r.url.startsWith('https:') && r.resourceType === 'image')
  );
}
