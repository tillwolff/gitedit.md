// The web app, its encrypted relay and its sandbox origin on Railway (D-60, F54, F55): which services each channel
// deploys, and the smoke tests `pnpm ship:web` runs against a new deployment. No Railway calls here, so the checks are tested against a local
// relay (scripts/test/web-deploy.test.ts).

import { solveChallenge } from '../../packages/tls/src/relay-protocol.ts';

/** The Railway services of each channel (.railway/railway.ts): the beta has its own web origin (its own browser storage) and relay. */
export const WEB_SERVICES = {
  production: { web: 'web', relay: 'relay', sandbox: 'web-sandbox' },
  beta: { web: 'web-beta', relay: 'relay-beta', sandbox: 'web-beta-sandbox' },
};

/** The git host the relay smoke test connects to: the one every web user needs. */
export const SMOKE_HOST = 'github.com';

/**
 * Opens a relay connection as the web app would (protocol v1, `@gitedit/tls/protocol`) with the page origin `origin`
 * and asks for `host`:`port`, solving a proof-of-work challenge when the relay sends one. Resolves with the relay's
 * answer: `open` (connected to the host) or the error code; `closed` when it closed without one. `WebSocket` is the
 * `ws` package's class (it can send an Origin header).
 */
export function relayHandshake(WebSocket, relayUrl, origin, { host = SMOKE_HOST, port = 443, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(new URL('/v1', relayUrl).toString(), { origin });
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      fn(value);
    };
    const timer = setTimeout(() => settle(reject, new Error(`The relay at ${relayUrl} did not answer within ${timeoutMs / 1000} s.`)), timeoutMs);
    const request = { type: 'open', host, port, client: 'gitedit-ship-smoke' };
    let challenged = false;
    ws.on('open', () => ws.send(JSON.stringify(request)));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return settle(reject, new Error('The relay sent bytes before answering the open request.'));
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return settle(reject, new Error('The relay answered with something that is not JSON.'));
      }
      if (message.type === 'open' && message.ok === true) return settle(resolve, 'open');
      if (message.type === 'challenge' && !challenged) {
        challenged = true;
        solveChallenge(message.challenge, message.bits).then(
          (proof) => ws.send(JSON.stringify({ ...request, proof })),
          (error) => settle(reject, error),
        );
        return;
      }
      if (message.type === 'error' && typeof message.code === 'string') return settle(resolve, message.code);
      settle(reject, new Error(`The relay answered ${JSON.stringify(message)}.`));
    });
    ws.on('unexpected-response', (_request, response) =>
      settle(reject, new Error(`The relay refused the WebSocket handshake with HTTP ${response.statusCode}.`)),
    );
    ws.on('error', (error) => settle(reject, new Error(`The relay at ${relayUrl} could not be reached: ${error.message}`)));
    ws.on('close', () => settle(resolve, 'closed'));
  });
}

/**
 * The relay's smoke test: `/healthz` answers `ok`, a page of the channel's web app (`webOrigin`) gets a connection to
 * the git host, and any other origin is refused. Throws with what to do when one fails.
 */
export async function checkRelay(WebSocket, relayUrl, webOrigin, options = {}) {
  const health = await fetch(new URL('/healthz', relayUrl.replace(/^ws/, 'http')));
  const text = await health.text();
  if (!health.ok || text !== 'ok') throw new Error(`The relay's /healthz answered ${health.status} "${text.slice(0, 80)}" instead of "ok".`);
  const allowed = await relayHandshake(WebSocket, relayUrl, webOrigin, options);
  if (allowed === 'origin-not-allowed') {
    throw new Error(
      `The relay refuses the web app's origin ${webOrigin}: its RELAY_ALLOWED_ORIGINS did not resolve to it. Save that variable of the relay ` +
        "service again in Railway (the value in .railway/railway.ts, which references the web service's domain) and run pnpm ship:web again.",
    );
  }
  if (allowed === 'bad-request') {
    // The request is well-formed, so what the relay could not read is the connection's address (round 3 review, R3-1).
    throw new Error(
      'The relay answered bad-request: most likely it does not get the client address. It reads it from the header named by its ' +
        'RELAY_CLIENT_ADDRESS_HEADER (x-real-ip in .railway/railway.ts), which must reach it once with one IP address. Check which header ' +
        'the platform sets for the client address before changing that variable: with the wrong one, clients share one limit or choose their address.',
    );
  }
  if (allowed !== 'open') throw new Error(`The relay did not connect to ${options.host ?? SMOKE_HOST}: ${allowed}.`);
  const other = await relayHandshake(WebSocket, relayUrl, 'https://smoke-test.invalid', options);
  if (other !== 'origin-not-allowed') throw new Error(`The relay accepts pages from any origin (answered ${other}); it must refuse them.`);
  return allowed;
}

/** The sources of one directive of a CSP (`[]` when it has none). */
export function cspSources(csp, directive) {
  return new RegExp(`(?:^|;)\\s*${directive}(?=\\s|;|$)([^;]*)`).exec(csp)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
}

/**
 * The web app's security headers that must survive a deploy (apps/web/nginx.conf): the CSP with Trusted Types enforced,
 * its connect-src naming the channel's relay (`relayOrigin`, `wss://host`; the service's RELAY_ORIGIN), its frame-src
 * naming the sandbox origin (`sandboxOrigin`, `https://host`; the service's SANDBOX_ORIGIN) and nothing else, and HSTS.
 */
export function webHeaderProblems(headers, relayOrigin, sandboxOrigin) {
  const problems = [];
  const csp = headers.get('content-security-policy') ?? '';
  const connect = cspSources(csp, 'connect-src');
  if (relayOrigin !== undefined && !connect.includes(relayOrigin))
    problems.push(
      `the Content-Security-Policy's connect-src does not list the relay ${relayOrigin} (the web service's RELAY_ORIGIN), so the app cannot reach it`,
    );
  const frames = cspSources(csp, 'frame-src');
  if (sandboxOrigin !== undefined && (frames.length !== 1 || frames[0] !== sandboxOrigin))
    problems.push(
      `the Content-Security-Policy's frame-src is "${frames.join(' ')}", not the sandbox origin ${sandboxOrigin} (the web service's SANDBOX_ORIGIN), so diagrams and Office files cannot show`,
    );
  if (!csp.includes("require-trusted-types-for 'script'")) problems.push('the Content-Security-Policy does not enforce Trusted Types');
  if (!/frame-ancestors 'none'/.test(csp)) problems.push("the Content-Security-Policy lets other sites frame the app (no frame-ancestors 'none')");
  if (!headers.get('strict-transport-security')) problems.push('there is no Strict-Transport-Security header');
  return problems;
}

/** The pages of the sandbox origin (apps/web-sandbox `SANDBOX_PATHS`; draw.io's entry page under its folder; the offline page). */
export const SANDBOX_PAGES = ['/mermaid/index.html', '/office/index.html', '/drawio/gitedit.html', '/offline/index.html'];

/**
 * The sandbox origin's smoke test (apps/web-sandbox): `/healthz` answers, each page is served with frame-ancestors
 * naming exactly the web app's origins (`appOrigins`, the service's APP_ORIGINS), and the origin serves nothing else.
 * Returns the problems found.
 */
export async function sandboxProblems(sandboxOrigin, appOrigins, fetchImpl = fetch) {
  const problems = [];
  const health = await fetchImpl(`${sandboxOrigin}/healthz`);
  const text = await health.text();
  if (!health.ok || text !== 'ok') problems.push(`/healthz answered ${health.status} "${text.slice(0, 80)}" instead of "ok"`);
  const expected = [...appOrigins].sort().join(' ');
  for (const path of SANDBOX_PAGES) {
    const response = await fetchImpl(sandboxOrigin + path);
    await response.body?.cancel();
    if (!response.ok) {
      problems.push(`${path} answered ${response.status}`);
      continue;
    }
    const ancestors = cspSources(response.headers.get('content-security-policy') ?? '', 'frame-ancestors');
    if ([...ancestors].sort().join(' ') !== expected)
      problems.push(
        `${path} may be framed by "${ancestors.join(' ')}", not exactly by the web app (${appOrigins.join(' ')}): the sandbox service's APP_ORIGINS`,
      );
  }
  const root = await fetchImpl(`${sandboxOrigin}/`);
  await root.body?.cancel();
  if (root.status !== 404) problems.push(`/ answered ${root.status} instead of 404`);
  return problems;
}

/**
 * The web app's frame-src for a build's `VITE_SANDBOX_ORIGIN` (the image's SANDBOX_ORIGIN): the origin when it is one,
 * otherwise `'none'`. The same as apps/web/vite.config.ts `previewSandboxOrigin` (a test compares them).
 */
export function sandboxFrameSource(value) {
  if (!value || !URL.canParse(value)) return "'none'";
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : "'none'";
}

/** The relay a build without `VITE_RELAY_URL` uses (apps/web/src/repo/relay-url.ts `DEFAULT_RELAY_URL`; a test compares them). */
export const DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

/** The `add_header NAME "value" always;` lines of an nginx block, as `[name, value]`. */
function addHeaders(block) {
  return [...block.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"((?:[^"$]|\$\{[A-Z_]+\})*)"\s+always;/gm)].map(([, name, value]) => [name, value]);
}

/** `conf` with `${NAME}` filled from `env` as the image's entrypoint does (unknown names stay). */
const filled = (conf, env) => conf.replace(/\$\{([A-Z_]+)\}/g, (all, name) => env[name] ?? all);

/**
 * The security headers apps/web/nginx.conf sends on every answer (the `add_header ... always;` lines before the first
 * `location`), with `${NAME}` filled from `env` as the image does: the same as apps/web/vite.config.ts
 * `nginxSecurityHeaders` (a test compares them), for `pnpm verify:web`, which runs without Vite.
 */
export function nginxSecurityHeaders(conf, env = {}) {
  const firstLocation = conf.search(/^\s*location\b/m);
  return addHeaders(filled(firstLocation < 0 ? conf : conf.slice(0, firstLocation), env));
}

const JAVASCRIPT = ['text/javascript', 'application/javascript'];

/** The media types a file may be served as, by extension (nginx's mime.types and the web app's own `types`). */
const MEDIA_TYPES = {
  html: ['text/html'],
  js: JAVASCRIPT,
  mjs: JAVASCRIPT,
  css: ['text/css'],
  json: ['application/json'],
  webmanifest: ['application/manifest+json'],
  wasm: ['application/wasm'],
  svg: ['image/svg+xml'],
  xml: ['text/xml', 'application/xml'],
  png: ['image/png'],
  woff2: ['font/woff2'],
  txt: ['text/plain'],
};

/** Types a browser runs scripts in (HTML, and XML of any kind): only the files above that are such documents may be served as one. */
const isDocumentType = (type) => type === 'text/html' || type === 'text/xml' || type === 'application/xml' || type.endsWith('+xml');

/**
 * What is wrong with the `Content-Type` a file at `path` was served with, or `null` (F58 review part 2): a script
 * served as anything but JavaScript, or any file served as a document type its name does not say, would be another app.
 */
export function contentTypeProblem(path, contentType) {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  const expected = extension === undefined ? undefined : MEDIA_TYPES[extension];
  if (expected) return expected.includes(type) ? null : `${path} is served as ${JSON.stringify(type)}, not ${expected.join(' or ')}`;
  return isDocumentType(type) ? `${path} is served as ${JSON.stringify(type)}, a document type its name does not say` : null;
}

/** The headers of `expected` that `headers` (a fetch `Headers`) does not have with exactly that value, as messages. */
export function headerProblems(path, headers, expected, source) {
  return expected
    .filter(([name, value]) => headers.get(name) !== value)
    .map(([name, value]) => `${path}: the ${name} header is ${JSON.stringify(headers.get(name))}, not ${JSON.stringify(value)} (${source})`);
}
