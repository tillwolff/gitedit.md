import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, normalizePath, type Plugin } from 'vite';
import { DOWNLOAD_IDS, isDownloadId, type DownloadId } from './src/platform';
import { compareVersions, parseReleaseNotes, renderReleaseNotesHtml, type ReleaseDownload } from './src/release-notes';

/** Dev and preview port (5317 is dev:web, 5318 the desktop renderer). */
const WEBSITE_PORT = 5319;

/** The single source of the release notes page (D-29); maintained with every pull request and release. */
export const RELEASE_NOTES_PATH = fileURLToPath(new URL('../../docs/RELEASE_NOTES.md', import.meta.url));

const RELEASE_NOTES_MARK = '<!-- release-notes -->';

/** The image's nginx config: `vite preview` sends its security headers too ({@link previewLikeNginxPlugin}). */
export const NGINX_CONF_PATH = fileURLToPath(new URL('./nginx.conf', import.meta.url));

/** A desktop build in the installers bucket: what the page shows next to its link (D-26). */
export interface PublishedDownload {
  readonly version: string;
  /** In bytes. */
  readonly size: number;
}

export type PublishedDownloads = Readonly<Partial<Record<DownloadId, PublishedDownload>>>;

/** Every build in the installers bucket: the downloads of each version, by version (`x.y.z`). */
export type PublishedReleases = Readonly<Record<string, PublishedDownloads>>;

/**
 * Build-time configuration of the landing page. Every value comes from a `VITE_*` environment variable (or an
 * `.env.local` file next to this config); `pnpm ship` (scripts/ship.mjs) sets `VITE_DOWNLOADS`.
 */
export interface SiteConfig {
  /**
   * Base of the desktop download links, ending in `/`; each link appends its `DownloadId` (`VITE_DOWNLOAD_BASE_URL`).
   * By default `/download/`, which nginx redirects into the Railway bucket (nginx/download.js, D-25).
   */
  readonly downloadBaseUrl: string;
  /** The web app; `''` means "not available yet" and the page says so instead of linking (`VITE_WEB_APP_URL`). */
  readonly webAppUrl: string;
  /**
   * The demo of the web app (F48): it opens GitEdit.md in the browser with a demo repository it brings along, kept in
   * the browser's storage, with no sign-in and nothing to install (`VITE_WEB_DEMO_URL`, such as
   * `https://app.gitedit.md/demo`). `''` leaves the demo off the page. Set separately from {@link webAppUrl}, so either
   * can go live first.
   */
  readonly webDemoUrl: string;
  /**
   * The newest build in the installers bucket per download id, from `releases`. A build that is not listed shows
   * "Coming soon" instead of a link. `null` (not set) links every download and shows no versions, as under
   * `pnpm dev:website`.
   */
  readonly downloads: PublishedDownloads | null;
  /**
   * Every build in the installers bucket by version (`VITE_DOWNLOADS`, JSON; `pnpm ship` passes the bucket's
   * `downloads.json`). The release notes page links the builds of each version. `null` when not set.
   */
  readonly releases: PublishedReleases | null;
  /**
   * The newest beta build per download id (D-41), from `VITE_BETA_DOWNLOADS` (the beta's manifest, `beta/downloads.json`
   * in the bucket, same shape with `x.y.z-beta.n` versions). The download section offers each in its Beta box; `{}`
   * (no beta published) leaves the box out. `null` (not set) offers every platform without a version, as under
   * `pnpm dev:website`.
   */
  readonly betaDownloads: PublishedDownloads | null;
}

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  downloadBaseUrl: '/download/',
  webAppUrl: '',
  webDemoUrl: '',
  downloads: null,
  releases: null,
  betaDownloads: null,
};

/** Accepts absolute http(s) URLs and root-relative paths; anything else (e.g. `javascript:`) fails the build. */
function checkUrl(name: string, value: string): string {
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL or a path starting with "/", got "${value}".`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${name} must use https: or http:, got "${value}".`);
  return value;
}

/** {@link checkUrl} for a base that paths are appended to: it must end with `/` and carry no query or fragment. */
function checkBaseUrl(name: string, value: string): string {
  checkUrl(name, value);
  if (!value.endsWith('/') || /[?#]/.test(value)) throw new Error(`${name} must end with "/" and have no query or fragment, got "${value}".`);
  return value;
}

/** Release versions only: the bucket keys and the download routes are built from them (nginx/download.js). */
const VERSION = /^\d+\.\d+\.\d+$/;
/** The beta's versions (D-41), `x.y.z-beta.n`. */
const BETA_VERSION = /^\d+\.\d+\.\d+-beta\.\d+$/;

/** The manifests the page is built with: the variable, what its versions look like, and an example for the errors. */
const MANIFESTS = {
  production: { name: 'VITE_DOWNLOADS', version: VERSION, example: '1.2.3' },
  beta: { name: 'VITE_BETA_DOWNLOADS', version: BETA_VERSION, example: '1.3.0-beta.2' },
} as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parses a bucket manifest, `VITE_DOWNLOADS` or `VITE_BETA_DOWNLOADS`:
 * `{ "versions": { "1.2.3": { "<download id>": { "version": "1.2.3", "size": <bytes>, ... } } } }`; other fields are
 * ignored.
 */
function parseReleases(value: string | undefined, manifest: (typeof MANIFESTS)[keyof typeof MANIFESTS] = MANIFESTS.production): PublishedReleases | null {
  if (value === undefined || value.trim() === '') return null;
  const { name } = manifest;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a JSON object.`);
  }
  if (!isObject(parsed) || !isObject(parsed['versions'])) throw new Error(`${name} must be a JSON object with "versions".`);
  const releases: Record<string, PublishedDownloads> = {};
  for (const [release, builds] of Object.entries(parsed['versions'])) {
    if (!manifest.version.test(release)) throw new Error(`${name}: "${release}" is not a version like "${manifest.example}".`);
    if (!isObject(builds)) throw new Error(`${name}: "${release}" must be an object.`);
    const downloads: Partial<Record<DownloadId, PublishedDownload>> = {};
    for (const [id, entry] of Object.entries(builds)) {
      if (!isDownloadId(id)) throw new Error(`${name} has an unknown download "${id}".`);
      const { version, size } = isObject(entry) ? entry : {};
      if (version !== release) throw new Error(`${name}: "${id}" in ${release} needs the version "${release}".`);
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) throw new Error(`${name}: "${id}" in ${release} needs its size in bytes.`);
      downloads[id] = { version, size };
    }
    releases[release] = downloads;
  }
  return releases;
}

/** The newest build of every download id in `releases`. */
export function latestDownloads(releases: PublishedReleases): PublishedDownloads {
  const latest: Partial<Record<DownloadId, PublishedDownload>> = {};
  for (const version of Object.keys(releases).sort(compareVersions)) Object.assign(latest, releases[version]);
  return latest;
}

/** Resolves the site configuration from `VITE_*` variables, falling back to {@link DEFAULT_SITE_CONFIG}. */
export function resolveSiteConfig(env: Record<string, string | undefined>): SiteConfig {
  const pick = (name: string, fallback: string) => env[name]?.trim() || fallback;
  const optionalUrl = (name: string) => {
    const value = env[name]?.trim() ?? '';
    return value === '' ? '' : checkUrl(name, value);
  };
  const betas = parseReleases(env['VITE_BETA_DOWNLOADS'], MANIFESTS.beta);
  return {
    downloadBaseUrl: checkBaseUrl('VITE_DOWNLOAD_BASE_URL', pick('VITE_DOWNLOAD_BASE_URL', DEFAULT_SITE_CONFIG.downloadBaseUrl)),
    webAppUrl: optionalUrl('VITE_WEB_APP_URL'),
    webDemoUrl: optionalUrl('VITE_WEB_DEMO_URL'),
    ...withLatest(parseReleases(env['VITE_DOWNLOADS'])),
    betaDownloads: betas && latestDownloads(betas),
  };
}

const withLatest = (releases: PublishedReleases | null) => ({ downloads: releases && latestDownloads(releases), releases });

const escapeAttribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Decimal megabytes, as download sizes are usually given. */
const formatSize = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

// `\s+`: oxfmt wraps long tags onto one attribute per line.
const DOWNLOAD_ITEM = /(<li\s+class="download-item"\s+data-download="([a-z0-9-]+)"[^>]*>)([\s\S]*?)(<\/li>)/g;

/**
 * With a bucket manifest: adds "Version … · … MB" to every published build and replaces the link of every other one
 * with a "Coming soon" label, so the page never links an installer that is not there.
 */
function renderDownloads(html: string, downloads: PublishedDownloads | null): string {
  if (downloads === null) return html;
  return html.replace(DOWNLOAD_ITEM, (_item, open: string, id: string, body: string, close: string) => {
    const published = isDownloadId(id) ? downloads[id] : undefined;
    const rendered = published
      ? body.replace(
          '</div>',
          `  <p class="download-item__version">Version ${escapeAttribute(published.version)} · ${formatSize(published.size)}</p>\n            </div>`,
        )
      : // `<\/a\s*>`: oxfmt wraps long links as `...</a\n>`.
        body.replace(/<a class="button button--small"[\s\S]*?<\/a\s*>/, '<span class="button button--small button--unavailable">Coming soon</span>');
    return open + rendered + close;
  });
}

/** The operating systems the page names, with the builds of each (`DOWNLOAD_IDS`). */
const SYSTEMS: readonly (readonly [name: string, builds: readonly DownloadId[]])[] = [
  ['Windows', ['windows']],
  ['macOS', ['macos-arm64', 'macos-x64']],
  ['Linux', ['linux-deb', 'linux-rpm']],
];

const joinNames = (names: readonly string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Which systems the desktop app is available for, as the hero says it: "Windows now, macOS and Linux soon" while some
 * builds are not published, "Windows, macOS and Linux" once all are (and without a manifest, as under `pnpm dev:website`).
 */
export function describeAvailability(downloads: PublishedDownloads | null): string {
  const published = (builds: readonly DownloadId[]) => downloads === null || builds.some((id) => downloads[id] !== undefined);
  const now = SYSTEMS.filter(([, builds]) => published(builds)).map(([name]) => name);
  const later = SYSTEMS.filter(([, builds]) => !published(builds)).map(([name]) => name);
  if (later.length === 0) return joinNames(now);
  return now.length === 0 ? `${joinNames(later)} soon` : `${joinNames(now)} now, ${joinNames(later)} soon`;
}

/** The download ids with a published build, in page order; every id without a manifest (as under `pnpm dev:website`). */
export function publishedDownloadIds(downloads: PublishedDownloads | null): DownloadId[] {
  return DOWNLOAD_IDS.filter((id) => downloads === null || downloads[id] !== undefined);
}

/**
 * Keeps the `<!-- <name>:available -->` blocks when `available`, else the `<!-- <name>:unavailable -->` ones, and drops
 * the other kind with its content. Blocks of another name may sit inside (the hero's web-app blocks are inside its
 * web-demo:unavailable block), so the outer name is resolved first.
 */
function keepBlocks(html: string, name: string, available: boolean): string {
  const keep = available ? 'available' : 'unavailable';
  const drop = available ? 'unavailable' : 'available';
  return html
    .replace(new RegExp(`[ \\t]*<!-- ${name}:${drop} -->[\\s\\S]*?<!-- /${name}:${drop} -->\\n?`, 'g'), '')
    .replace(new RegExp(`[ \\t]*<!-- /?${name}:${keep} -->\\n?`, 'g'), '');
}

/**
 * Fills the `%GITEDIT_*%` placeholders in index.html, keeps exactly one of the `<!-- web-demo:available -->` /
 * `<!-- web-demo:unavailable -->` blocks (F48) and then of the `<!-- web-app:available -->` /
 * `<!-- web-app:unavailable -->` blocks (T22), marks the published downloads and fills the Beta box (D-41), so the page
 * needs no script for its links. `%GITEDIT_PUBLISHED_DOWNLOADS%` lists the published ids for `src/main.ts`, which points
 * the download buttons of every page at the visitor's build.
 */
export function renderIndexHtml(html: string, config: SiteConfig): string {
  const withBlocks = keepBlocks(keepBlocks(html, 'web-demo', config.webDemoUrl !== ''), 'web-app', config.webAppUrl !== '');
  return renderBeta(renderDownloads(withBlocks, config.downloads), config.betaDownloads)
    .replaceAll('%GITEDIT_DOWNLOAD_BASE_URL%', escapeAttribute(config.downloadBaseUrl))
    .replaceAll('%GITEDIT_WEB_APP_URL%', escapeAttribute(config.webAppUrl))
    .replaceAll('%GITEDIT_WEB_DEMO_URL%', escapeAttribute(config.webDemoUrl))
    .replaceAll('%GITEDIT_AVAILABILITY%', escapeAttribute(describeAvailability(config.downloads)))
    .replaceAll('%GITEDIT_PUBLISHED_DOWNLOADS%', publishedDownloadIds(config.downloads).join(' '));
}

const BETA_DOWNLOADS_MARK = '<!-- beta-downloads -->';

/**
 * The Beta box of the download section (D-41): replaces `<!-- beta-downloads -->` with a row per published beta build
 * (every platform, without versions, when there is no manifest, as under `pnpm dev:website`), each linked to
 * `/download/beta/<platform>`. Without any beta build the whole box (`<!-- beta -->` to `<!-- /beta -->`) goes.
 */
function renderBeta(html: string, betas: PublishedDownloads | null): string {
  const ids = DOWNLOAD_IDS.filter((id) => betas === null || betas[id] !== undefined);
  if (ids.length === 0) return html.replace(/[ \t]*<!-- beta -->[\s\S]*?<!-- \/beta -->\n?/g, '');
  const rows = ids.map((id) => {
    const build = betas?.[id];
    const version = build ? `<p class="download-item__version">Version ${escapeAttribute(build.version)} · ${formatSize(build.size)}</p>` : '';
    return (
      `<li class="download-item" data-beta-download="${id}"><div class="download-item__text"><p class="download-item__name">${PLATFORM_NAMES[id]}</p>${version}</div>` +
      `<a class="button button--small" href="%GITEDIT_DOWNLOAD_BASE_URL%beta/${id}">Download beta<span class="visually-hidden"> for ${PLATFORM_NAMES[id]}</span></a></li>`
    );
  });
  return html.replace(/[ \t]*<!-- \/?beta -->\n?/g, '').replace(BETA_DOWNLOADS_MARK, () => rows.join('\n'));
}

/** What the release notes call each build, as the download list in index.html does. */
const PLATFORM_NAMES: Readonly<Record<DownloadId, string>> = {
  windows: 'Windows',
  'macos-arm64': 'macOS, Apple silicon',
  'macos-x64': 'macOS, Intel',
  'linux-deb': 'Linux, Debian and Ubuntu',
  'linux-rpm': 'Linux, Fedora, RHEL and openSUSE',
};

/** The builds of `version` in the bucket, in page order, linked to `/download/<platform>/<version>` (nginx/download.js). */
function releaseDownloads(config: SiteConfig, version: string): ReleaseDownload[] {
  const published = config.releases?.[version] ?? {};
  return DOWNLOAD_IDS.flatMap((id) => {
    const build = published[id];
    return build ? [{ platform: PLATFORM_NAMES[id], href: `${config.downloadBaseUrl}${id}/${version}`, size: formatSize(build.size) }] : [];
  });
}

/**
 * Replaces the `<!-- release-notes -->` mark in release-notes.html with the released versions from
 * docs/RELEASE_NOTES.md (D-29), each with the links to its builds in the bucket. A file outside the supported format
 * fails the build.
 */
export function renderReleaseNotesPage(html: string, markdown: string, config: SiteConfig = DEFAULT_SITE_CONFIG): string {
  if (!html.includes(RELEASE_NOTES_MARK)) return html;
  return html.replace(RELEASE_NOTES_MARK, () => renderReleaseNotesHtml(parseReleaseNotes(markdown), undefined, (version) => releaseDownloads(config, version)));
}

function siteConfigPlugin(config: SiteConfig): Plugin {
  return {
    name: 'gitedit:website-config',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => {
        const page = renderIndexHtml(html, config);
        return page.includes(RELEASE_NOTES_MARK) ? renderReleaseNotesPage(page, readFileSync(RELEASE_NOTES_PATH, 'utf8'), config) : page;
      },
    },
    // The release notes live outside the site's root: reload the page when they change under `pnpm dev:website`.
    configureServer(server) {
      server.watcher.add(RELEASE_NOTES_PATH);
      server.watcher.on('change', (path) => {
        if (normalizePath(path) === normalizePath(RELEASE_NOTES_PATH)) server.ws.send({ type: 'full-reload' });
      });
    },
  };
}

/**
 * The headers nginx.conf adds to every response with a fixed value (`add_header <Name> "<value>" always;` at server
 * level): the CSP, HSTS and the other security headers. Headers with an nginx variable (Cache-Control) are left out.
 */
export function nginxSecurityHeaders(conf: string): [name: string, value: string][] {
  const firstLocation = conf.search(/^\s*location\b/m);
  const server = firstLocation < 0 ? conf : conf.slice(0, firstLocation);
  return [...server.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"([^"$]*)"\s+always;/gm)].map(([, name, value]) => [name!, value!]);
}

/**
 * `vite preview` serves `dist/` as the image's nginx does: with the production security headers of nginx.conf, so what
 * runs there (the website's Playwright smoke test, T20) runs under the CSP and Trusted Types the image enforces, and
 * with the 404 page and status for unknown paths (`error_page 404`). The dev server sends no CSP: Vite's client injects
 * styles, which `style-src 'self'` refuses.
 */
function previewLikeNginxPlugin(): Plugin {
  return {
    name: 'gitedit-website-preview-like-nginx',
    configurePreviewServer(server) {
      const headers = nginxSecurityHeaders(readFileSync(NGINX_CONF_PATH, 'utf8'));
      server.middlewares.use((_request, response, next) => {
        for (const [name, value] of headers) response.setHeader(name, value);
        next();
      });
      const distDir = resolve(server.config.root, server.config.build.outDir);
      // After Vite's static files and its `/ai` -> `ai.html` fallback (appType 'mpa'), before its own bare 404.
      return () => {
        server.middlewares.use((request, response, next) => {
          let path: string;
          try {
            path = resolve(distDir, `.${decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)}`);
          } catch {
            path = '';
          }
          const inside = relative(distDir, path);
          if (path !== '' && !inside.startsWith('..') && !isAbsolute(inside) && existsSync(path)) return next();
          response.statusCode = 404;
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(readFileSync(resolve(distDir, '404.html')));
        });
      };
    },
  };
}

export default defineConfig(({ mode }) => {
  const config = resolveSiteConfig(loadEnv(mode, process.cwd(), 'VITE_'));
  return {
    plugins: [siteConfigPlugin(config), previewLikeNginxPlugin()],
    // No single-page fallback: an unknown path is a 404, as in nginx.conf.
    appType: 'mpa',
    server: { port: WEBSITE_PORT, strictPort: true, host: '127.0.0.1' },
    preview: { port: WEBSITE_PORT, strictPort: true, host: '127.0.0.1' },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      target: 'es2023',
      // No data: URIs, so the production CSP can stay at img-src 'self' (see nginx.conf).
      assetsInlineLimit: 0,
      // The landing page, the AI page, the release notes, the imprint, the privacy policy and the code signing policy (nginx serves /ai,
      // /release-notes, /imprint, /privacy and /code-signing-policy from their .html files) and the 404 page nginx serves for unknown paths
      // (error_page in nginx.conf).
      rolldownOptions: {
        input: {
          index: 'index.html',
          ai: 'ai.html',
          releaseNotes: 'release-notes.html',
          imprint: 'imprint.html',
          privacy: 'privacy.html',
          codeSigningPolicy: 'code-signing-policy.html',
          notFound: '404.html',
        },
      },
    },
  };
});
