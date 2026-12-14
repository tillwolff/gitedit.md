// Serves a built sandbox (dist/, `build.mjs`) as the image does, for the Playwright suite (`pnpm e2e:webapp`) and local
// tries: each path gets the security headers of its nginx.conf location (read from that file, `${APP_ORIGINS}` filled
// in), anything outside /mermaid/, /office/ and /drawio/ is a 404, and nothing lists a folder.
//
//   node apps/web-sandbox/serve.mjs --dir apps/web-sandbox/dist --port 5321 --host localhost --app-origins http://127.0.0.1:5320
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));

/** The image's nginx config, read by {@link locationHeaders}. */
export const NGINX_CONF_PATH = resolve(here, 'nginx.conf');

/**
 * The `location <prefix> { ... }` blocks of nginx.conf with their `add_header "<value>" always;` lines: prefix
 * locations (`^~ /mermaid/`, `/`) and exact ones (`= /healthz`). `${NAME}` is filled in from `env` as the image's
 * entrypoint does; headers whose value is an nginx variable are left out.
 */
export function locationHeaders(conf, env = {}) {
  const out = [];
  // Filled in first: a `}` of `${NAME}` must not end a block.
  const filled = conf.replace(/\$\{([A-Z_]+)\}/g, (all, name) => env[name] ?? all);
  for (const match of filled.matchAll(/^\s*location\s+(\^~\s+|=\s+)?(\/\S*)\s*\{([^}]*)\}/gm)) {
    const [, modifier = '', prefix, body] = match;
    const headers = [...body.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"([^"$]*)"\s+always;/gm)].map(([, name, value]) => [name, value]);
    out.push({ prefix, exact: modifier.trim() === '=', headers });
  }
  return out;
}

/** The location nginx picks for `pathname`: an exact match, else the longest prefix. */
export function locationFor(locations, pathname) {
  const exact = locations.find((l) => l.exact && l.prefix === pathname);
  if (exact) return exact;
  return locations.filter((l) => !l.exact && pathname.startsWith(l.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0] ?? null;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.xml': 'text/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

/** Starts the server; resolves with it once it listens. */
export async function serveSandbox({ dir, port, host = 'localhost', appOrigins }) {
  const root = resolve(dir);
  const locations = locationHeaders(readFileSync(NGINX_CONF_PATH, 'utf8'), { APP_ORIGINS: appOrigins.join(' ') });
  const server = createServer(async (request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://sandbox').pathname);
    } catch {
      return void response.writeHead(400).end();
    }
    const location = locationFor(locations, pathname);
    for (const [name, value] of location?.headers ?? []) response.setHeader(name, value);
    if (location?.exact && pathname === '/healthz') return void response.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    const served = location !== null && location.prefix !== '/' && (request.method === 'GET' || request.method === 'HEAD');
    // nginx answers a path that climbs out of its location (`..`) with another location's answer: here, a 404.
    const climbs = pathname.split('/').some((segment) => segment === '..' || segment === '.') || pathname.includes('\\');
    const file = resolve(root, `.${pathname}`);
    if (!served || climbs || !file.startsWith(root + sep)) return void response.writeHead(404).end();
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return void response.writeHead(404).end();
    response.setHeader('Cache-Control', /^\/(mermaid|office)\/assets\//.test(pathname) ? 'public, max-age=31536000, immutable' : 'no-cache');
    response.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': info.size });
    if (request.method === 'HEAD') return void response.end();
    createReadStream(file).pipe(response);
  });
  await new Promise((done) => server.listen(port, host, done));
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: { dir: { type: 'string' }, port: { type: 'string' }, host: { type: 'string', default: 'localhost' }, 'app-origins': { type: 'string' } },
  });
  const appOrigins = (values['app-origins'] ?? 'http://127.0.0.1:5320').split(',').filter(Boolean);
  const port = Number(values.port ?? 5321);
  await serveSandbox({ dir: values.dir ?? resolve(here, 'dist'), port, host: values.host, appOrigins });
  console.log(`[web-sandbox] http://${values.host}:${port}/ for ${appOrigins.join(', ')}`);
}
