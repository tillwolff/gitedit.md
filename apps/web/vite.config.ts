import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { firstLoadReport, formatFirstLoad, gzipSize } from './first-load';
import { ensureDemoRepoZip } from './demo-repo';
import { precacheList } from './precache';
import { thirdPartyNoticesPlugin, workerModulesPlugin } from './third-party';
import { hostedDictionariesPlugin } from './hosted-dictionaries-build';
import { nginxSecurityHeaders } from '../../scripts/lib/nginx-headers.mjs';
import { domFreeAliases, workerExportCondition } from '../../scripts/lib/vite-worker-exports.mjs';

/** Dev and preview port (5317 is dev:web, 5318 the desktop renderer, 5319 the website). `GITEDIT_WEBAPP_PORT` sets another. */
export const WEBAPP_PORT = Number(process.env['GITEDIT_WEBAPP_PORT'] ?? 5320);

/** `DEFAULT_RELAY_URL` of src/repo/relay-url.ts (which reads `import.meta.env`, so this file keeps its own; a test compares them). */
export const PREVIEW_DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

/** The image's nginx config: `vite preview` sends its security headers too ({@link previewLikeNginxPlugin}). */
export const NGINX_CONF_PATH = fileURLToPath(new URL('./nginx.conf', import.meta.url));

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));

/**
 * `vite preview` serves `dist/` with nginx.conf's security headers, so the Playwright suite (apps/e2e webapp.config.ts)
 * runs the app under the CSP and Trusted Types the image enforces. Vite's SPA fallback answers `/demo` with
 * `index.html`, as nginx does. The dev server sends no CSP: Vite's client injects inline scripts and styles.
 */
function previewLikeNginxPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-preview-like-nginx',
    configurePreviewServer(server) {
      // The relay the build was made for, as the image fills it in from its environment (Dockerfile).
      const relayOrigin = new URL(process.env['VITE_RELAY_URL'] || PREVIEW_DEFAULT_RELAY_URL).origin;
      // And the sandbox origin it was built for (src/sandbox.ts), 'none' without one, as the Dockerfile's default.
      const sandboxOrigin = previewSandboxOrigin(process.env['VITE_SANDBOX_ORIGIN']);
      const headers = nginxSecurityHeaders(readFileSync(NGINX_CONF_PATH, 'utf8'), { RELAY_ORIGIN: relayOrigin, SANDBOX_ORIGIN: sandboxOrigin });
      server.middlewares.use((request, response, next) => {
        for (const [name, value] of headers) response.setHeader(name, value);
        // nginx.conf: the worker script is always revalidated, so a new deployment is found on the next visit.
        if ((request.url ?? '').split('?')[0] === '/sw.js') response.setHeader('Cache-Control', 'no-cache');
        next();
      });
    },
  };
}

/** Every file below `dir`, as URL paths (`/icons/icon-512.png`). */
function filesBelow(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(`/${relative(dir, full).split('\\').join('/')}`);
    }
  };
  walk(dir);
  return out;
}

/**
 * Builds the service worker (`src/sw.ts`) as `sw.js` at the root (its scope is the whole origin) and writes into it the
 * files to cache at install (`__GITEDIT_PRECACHE__`, see `precache.ts`) and a version (`__GITEDIT_SW_VERSION__`: a hash
 * of the names of every built file and of `index.html`, `public/` and the worker's own code), so every deployment that changes a file changes `sw.js` and
 * browsers install the new worker. Then measures the build against the first-load budget (`first-load.ts`) and
 * fails it when the start page or the precache is over budget or a first-use part (Harper, draw.io, MathJax, pdf.js)
 * would load on the first visit.
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const sw = bundle['sw.js'];
      if (!sw || sw.type !== 'chunk') throw new Error('serviceWorkerPlugin: sw.js was not built.');
      const html = bundle['index.html'];
      if (html?.type !== 'asset') throw new Error('serviceWorkerPlugin: index.html is not in the bundle.');
      const entry = /<script type="module"[^>]*\ssrc="\/([^"]+)"/.exec(String(html.source))?.[1];
      if (!entry) throw new Error('serviceWorkerPlugin: index.html loads no module script.');
      const precache = precacheList(bundle as unknown as Parameters<typeof precacheList>[0], entry, filesBelow(PUBLIC_DIR));
      // Content-hashed names: a changed file is a new name. index.html, public/ and the worker keep their names, so their
      // bytes count.
      const hash = createHash('sha256')
        .update(JSON.stringify(Object.keys(bundle).sort()))
        .update(html.source)
        .update(sw.code);
      for (const file of filesBelow(PUBLIC_DIR)) hash.update(file).update(readFileSync(join(PUBLIC_DIR, file)));
      const version = hash.digest('hex').slice(0, 16);
      for (const placeholder of ['__GITEDIT_PRECACHE__', '__GITEDIT_SW_VERSION__'])
        if (!sw.code.includes(placeholder)) throw new Error(`serviceWorkerPlugin: ${placeholder} is missing from sw.js.`);
      sw.code = sw.code.replaceAll('__GITEDIT_PRECACHE__', JSON.stringify(precache)).replaceAll('__GITEDIT_SW_VERSION__', JSON.stringify(version));

      const sizeOf = (fileName: string) => {
        const item = bundle[fileName];
        if (item) return gzipSize(item.type === 'chunk' ? item.code : item.source);
        return gzipSize(readFileSync(join(PUBLIC_DIR, fileName)));
      };
      const report = firstLoadReport(bundle as unknown as Parameters<typeof firstLoadReport>[0], entry, precache, sizeOf);
      if (report.problems.length > 0) this.error(`First-load budget (apps/web/first-load.ts):\n- ${report.problems.join('\n- ')}`);
      this.info(formatFirstLoad(report));
    },
  };
}

/**
 * The demo's sample repository (`demo-repo.ts`): made before the build or the dev server starts, so the page's
 * `?url` import of `.demo/demo-platform.zip` finds it.
 */
function demoRepoPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-demo-repo',
    config() {
      ensureDemoRepoZip();
    },
  };
}

/** Files the React Compiler (Babel) runs on: only the packages with React components and hooks, and this app's entry. */
const REACT_COMPILER_INCLUDE = [/[\\/]packages[\\/](app|ui)[\\/]src[\\/].*\.tsx?$/, /[\\/]apps[\\/]web[\\/]src[\\/].*\.tsx$/];

/** Desktop commits production versions only. A beta shares its installer's build-time version (#187). */
export function appVersion(env: Readonly<Record<string, string | undefined>>): string {
  if (env['VITE_CHANNEL'] === 'beta') {
    const version = env['VITE_BETA_VERSION'];
    if (!version || !/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error('[web] Set VITE_BETA_VERSION to the desktop beta version.');
    return version;
  }
  return (JSON.parse(readFileSync(fileURLToPath(new URL('../desktop/package.json', import.meta.url)), 'utf8')) as { version: string }).version;
}

/** Variables only the Playwright suite sets: never in a channel's build (`VITE_CHANNEL`, `pnpm ship:web`), also not from an `.env` file. */
const TEST_ONLY_ENV = ['VITE_GITEDIT_TEST_ONLY_TLS_ROOTS', 'VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN'];

/** Throws when a channel build would carry a test-only variable (a test CA, a fake GitHub that would get the sign-ins). */
export function assertNoTestOnlyEnv(env: Readonly<Record<string, string | undefined>>): void {
  if (!env['VITE_CHANNEL']) return;
  const set = TEST_ONLY_ENV.filter((name) => env[name]);
  if (set.length > 0) throw new Error(`[web] ${set.join(' and ')} must not be set in a ${env['VITE_CHANNEL']} build: unset ${set.length > 1 ? 'them' : 'it'}.`);
  // A deployed build frames its channel's sandbox origin (src/sandbox.ts): without it Mermaid, the Office viewer and
  // draw.io are missing, with anything but an origin the app would silently have none.
  if (previewSandboxOrigin(env['VITE_SANDBOX_ORIGIN']) === "'none'")
    throw new Error(`[web] a ${env['VITE_CHANNEL']} build needs VITE_SANDBOX_ORIGIN, the sandbox origin (https://host, nothing after it).`);
}

/**
 * The frame-src `vite preview` sends for `VITE_SANDBOX_ORIGIN`: the origin when it is one (as src/sandbox.ts takes it),
 * otherwise `'none'` (the Dockerfile's default), so the preview's CSP never names a sandbox the app does not use.
 */
export function previewSandboxOrigin(value: string | undefined): string {
  if (!value || !URL.canParse(value)) return "'none'";
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : "'none'";
}

/** The in-browser git the repo worker runs (`packages/git`'s isomorphic-git), for Help / About's Git row. */
const GIT_ENGINE = `isomorphic-git ${
  (
    JSON.parse(readFileSync(fileURLToPath(new URL('../../packages/git/node_modules/isomorphic-git/package.json', import.meta.url)), 'utf8')) as {
      version: string;
    }
  ).version
}`;

/**
 * The commit of GitEdit.md's repository a build is made from: `GITEDIT_SOURCE_COMMIT` when set (40 hex digits),
 * else the checkout's `HEAD` when the working tree has no changes, else `null` (changes not committed, or not a git
 * checkout: no commit is the source of such a build). The app links its source tree (AGPL-3.0 section 13) and
 * `/build.json` names it, so anyone can rebuild the version they use and compare (`pnpm verify:web`).
 */
export function sourceCommit(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd = fileURLToPath(new URL('.', import.meta.url)),
): string | null {
  const given = env['GITEDIT_SOURCE_COMMIT']?.trim();
  if (given) {
    if (!/^[0-9a-f]{40}$/.test(given)) throw new Error(`GITEDIT_SOURCE_COMMIT must be a full commit id (40 hex digits), not "${given}".`);
    return given;
  }
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const head = git(['rev-parse', 'HEAD']);
    return /^[0-9a-f]{40}$/.test(head) && git(['status', '--porcelain']) === '' ? head : null;
  } catch {
    return null;
  }
}

/** What `/build.json` says about a build: what it was built from and with, for `pnpm verify:web` (scripts/verify-web.mjs). */
interface BuildInfo {
  readonly app: 'GitEdit.md';
  readonly version: string;
  readonly commit: string | null;
  /** `VITE_RELAY_URL` as the build had it (`null`: not set, the default relay). */
  readonly relayUrl: string | null;
  /** `VITE_CHANNEL` as the build had it (`null`: not set). */
  readonly channel: string | null;
  /** `VITE_SANDBOX_ORIGIN` as the build had it (`null`: not set, no sandbox). */
  readonly sandboxOrigin: string | null;
}

/** Writes `/build.json` ({@link BuildInfo}); not precached, so it always names the deployed build. */
function buildInfoPlugin(info: BuildInfo): Plugin {
  return {
    name: 'gitedit-webapp-build-info',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'build.json', source: `${JSON.stringify(info, null, 2)}\n` });
    },
  };
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') assertNoTestOnlyEnv(loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), 'VITE_'));
  const commit = sourceCommit();
  const info: BuildInfo = {
    app: 'GitEdit.md',
    version: appVersion(process.env),
    commit,
    relayUrl: process.env['VITE_RELAY_URL'] ?? null,
    channel: process.env['VITE_CHANNEL'] ?? null,
    sandboxOrigin: process.env['VITE_SANDBOX_ORIGIN'] ?? null,
  };
  return {
    resolve: command === 'serve' ? { alias: domFreeAliases() } : {},
    define: {
      __GITEDIT_APP_VERSION__: JSON.stringify(info.version),
      __GITEDIT_SOURCE_COMMIT__: JSON.stringify(commit),
      __GITEDIT_GIT_ENGINE__: JSON.stringify(GIT_ENGINE),
    },
    plugins: [
      demoRepoPlugin(),
      react(),
      babel({ include: REACT_COMPILER_INCLUDE, presets: [reactCompilerPreset()] }),
      previewLikeNginxPlugin(),
      buildInfoPlugin(info),
      thirdPartyNoticesPlugin(),
      serviceWorkerPlugin(),
      hostedDictionariesPlugin(),
    ],
    // `/demo` and every other path get index.html (src/route.ts), as in nginx.conf and the service worker.
    appType: 'spa',
    server: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
    preview: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
    worker: { format: 'es', plugins: () => [workerExportCondition(), workerModulesPlugin()] },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      target: 'es2023',
      rolldownOptions: {
        input: { index: 'index.html', sw: 'src/sw.ts' },
        output: { entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
      },
    },
  };
});
