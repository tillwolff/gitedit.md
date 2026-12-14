// The web app and its encrypted relay on Railway (D-60, F54, F55): which services each channel deploys, and the smoke
// tests `pnpm ship:web` runs against a new deployment. No Railway calls here, so the checks are tested against a local
// relay (scripts/test/web-deploy.test.ts).

import { solveChallenge } from '../../packages/tls/src/relay-protocol.ts';

/** The Railway services of each channel (.railway/railway.ts): the beta has its own web origin (its own browser storage) and relay. */
export const WEB_SERVICES = {
  production: { web: 'web', relay: 'relay' },
  beta: { web: 'web-beta', relay: 'relay-beta' },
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
  if (allowed !== 'open') throw new Error(`The relay did not connect to ${options.host ?? SMOKE_HOST}: ${allowed}.`);
  const other = await relayHandshake(WebSocket, relayUrl, 'https://smoke-test.invalid', options);
  if (other !== 'origin-not-allowed') throw new Error(`The relay accepts pages from any origin (answered ${other}); it must refuse them.`);
  return allowed;
}

/**
 * The web app's security headers that must survive a deploy (apps/web/nginx.conf): the CSP with Trusted Types enforced,
 * its connect-src naming the channel's relay (`relayOrigin`, `wss://host`; the service's RELAY_ORIGIN), and HSTS.
 */
export function webHeaderProblems(headers, relayOrigin) {
  const problems = [];
  const csp = headers.get('content-security-policy') ?? '';
  const connect = /(?:^|;)\s*connect-src([^;]*)/.exec(csp)?.[1]?.trim().split(/\s+/) ?? [];
  if (relayOrigin !== undefined && !connect.includes(relayOrigin))
    problems.push(
      `the Content-Security-Policy's connect-src does not list the relay ${relayOrigin} (the web service's RELAY_ORIGIN), so the app cannot reach it`,
    );
  if (!csp.includes("require-trusted-types-for 'script'")) problems.push('the Content-Security-Policy does not enforce Trusted Types');
  if (!/frame-ancestors 'none'/.test(csp)) problems.push("the Content-Security-Policy lets other sites frame the app (no frame-ancestors 'none')");
  if (!headers.get('strict-transport-security')) problems.push('there is no Strict-Transport-Security header');
  return problems;
}

/** The relay a build without `VITE_RELAY_URL` uses (apps/web/src/repo/relay-url.ts `DEFAULT_RELAY_URL`; a test compares them). */
export const DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

/**
 * The security headers apps/web/nginx.conf sends on every answer (the `add_header ... always;` lines before the first
 * `location`), with `${NAME}` filled from `env` as the image does: the same as apps/web/vite.config.ts
 * `nginxSecurityHeaders` (a test compares them), for `pnpm verify:web`, which runs without Vite.
 */
export function nginxSecurityHeaders(conf, env = {}) {
  const firstLocation = conf.search(/^\s*location\b/m);
  const server = (firstLocation < 0 ? conf : conf.slice(0, firstLocation)).replace(/\$\{([A-Z_]+)\}/g, (all, name) => env[name] ?? all);
  return [...server.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"((?:[^"$]|\$\{[A-Z_]+\})*)"\s+always;/gm)].map(([, name, value]) => [name, value]);
}
