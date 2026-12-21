import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TRUSTED_TYPES_POLICIES } from '@gitedit/platform-electron';
import { nginxSecurityHeaders } from '../../../scripts/lib/nginx-headers.mjs';
import { appVersion, assertNoTestOnlyEnv, NGINX_CONF_PATH, PREVIEW_DEFAULT_RELAY_URL, previewSandboxOrigin } from '../vite.config';

const SANDBOX = 'https://web-sandbox.example';
import { DEFAULT_RELAY_URL } from '../src/repo/relay-url';

const conf = readFileSync(NGINX_CONF_PATH, 'utf8');
it('uses the installer version for beta builds only (#187)', () => {
  const beta = { VITE_CHANNEL: 'beta', VITE_BETA_VERSION: '1.0.1-beta.3' };
  expect(appVersion(beta)).toBe(beta.VITE_BETA_VERSION);
  expect(appVersion({ ...beta, VITE_CHANNEL: 'production' })).toBe(appVersion({}));
  expect(() => appVersion({ VITE_CHANNEL: 'beta' })).toThrow(/VITE_BETA_VERSION/);
  expect(() => appVersion({ ...beta, VITE_BETA_VERSION: '1.0.1' })).toThrow(/VITE_BETA_VERSION/);
});

const headers = new Map(nginxSecurityHeaders(conf));
const csp = new Map(
  (headers.get('Content-Security-Policy') ?? '')
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .map(([name, ...values]) => [name!, values]),
);

describe('nginx.conf (the web app image)', () => {
  it('enforces Trusted Types with the policies the app creates, as on desktop', () => {
    expect(csp.get('require-trusted-types-for')).toEqual(["'script'"]);
    expect(csp.get('trusted-types')).toEqual([...TRUSTED_TYPES_POLICIES]);
  });

  it('runs only its own scripts: no eval, no inline scripts', () => {
    expect(csp.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    for (const values of csp.values()) expect(values).not.toContain("'unsafe-eval'");
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
  });

  it('connects only to its own origin, the relay and api.github.com', () => {
    // The relay's origin is filled in at start from the image's environment, by default the app's default relay;
    // api.github.com allows browsers, so the sign-in checks a token there directly (D-60); spelling dictionaries come
    // from this origin (/dictionaries/), checked against the catalogue's hashes: no CDN.
    expect(csp.get('connect-src')).toEqual(["'self'", '${RELAY_ORIGIN}', 'https://api.github.com']);
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    expect(/RELAY_ORIGIN=(\S+)/.exec(dockerfile)?.[1]).toBe(DEFAULT_RELAY_URL);
    expect(PREVIEW_DEFAULT_RELAY_URL).toBe(DEFAULT_RELAY_URL);
    const filled = new Map(nginxSecurityHeaders(conf, { RELAY_ORIGIN: 'wss://relay-beta.example' })).get('Content-Security-Policy') ?? '';
    expect(filled).toContain("connect-src 'self' wss://relay-beta.example https://api.github.com;");
  });

  it('frames only the sandbox origin, and nothing without one (D-60)', () => {
    expect(csp.get('frame-src')).toEqual(['${SANDBOX_ORIGIN}']);
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toMatch(/NGINX_ENVSUBST_FILTER=\^\(PORT\|RELAY_ORIGIN\|SANDBOX_ORIGIN\)\$/);
    expect(dockerfile).toContain(`SANDBOX_ORIGIN="'none'"`);
    const filled = (env: Record<string, string>) => new Map(nginxSecurityHeaders(conf, env)).get('Content-Security-Policy') ?? '';
    expect(filled({ SANDBOX_ORIGIN: 'https://web-sandbox.example' })).toContain('; frame-src https://web-sandbox.example;');
    expect(filled({ SANDBOX_ORIGIN: "'none'" })).toContain("; frame-src 'none';");
  });

  it('serves the spelling dictionaries as bytes, and a missing one as a 404, never the app', () => {
    const block = /location \^~ \/dictionaries\/ \{([^}]*\{[^}]*\}[^}]*)\}/.exec(conf)?.[1] ?? '';
    expect(block).toContain('default_type application/octet-stream;');
    expect(block).toContain('try_files $uri =404;');
    expect(block).toContain('charset off;');
  });

  it('sends the other security headers on every answer', () => {
    for (const name of ['Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Cross-Origin-Opener-Policy'])
      expect(headers.has(name)).toBe(true);
    // add_header in a location would replace the server's headers there (nginx inheritance).
    expect(conf.slice(conf.search(/^\s*location\b/m))).not.toMatch(/add_header/);
  });

  it("sends pdf.js's module worker (.mjs) as JavaScript and the manifest with its type (nginx's mime.types has neither)", () => {
    expect(conf).toMatch(/location ~ \\\.mjs\$ \{\s*types \{ \}\s*default_type text\/javascript;/);
    expect(conf).toMatch(/location = \/manifest\.webmanifest \{\s*types \{ \}\s*default_type application\/manifest\+json;/);
  });

  it('caches only found built files and dictionaries (their folders name their version) for a year', () => {
    expect(conf).toMatch(
      /map "\$status:\$uri" \$webapp_cache_control \{\s*~\^\(200\|304\):\/assets\/\s+"public, max-age=31536000, immutable";\s*~\^\(200\|304\):\/dictionaries\/\s+"public, max-age=31536000, immutable";\s*default\s+"no-cache";/,
    );
  });

  it("serves the app for every path but missing built files and licence texts, and repository assets (those are the service worker's)", () => {
    expect(conf).toMatch(/location \/assets\/ \{\s*try_files \$uri =404;/);
    expect(conf).toMatch(/location \^~ \/repo-asset\/ \{\s*return 404;/);
    expect(conf).toMatch(/location \^~ \/licenses\/ \{\s*try_files \$uri =404;/);
    expect(conf).toMatch(/location \/ \{\s*try_files \$uri \/index\.html;/);
  });
});

describe('a channel build (pnpm ship:web)', () => {
  it('refuses the test-only TLS roots and the test GitHub, which would get the sign-ins', () => {
    expect(() => assertNoTestOnlyEnv({ VITE_CHANNEL: 'beta', VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN: 'https://valid.test:1' })).toThrow(
      /VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN must not be set in a beta build/,
    );
    expect(() => assertNoTestOnlyEnv({ VITE_CHANNEL: 'production', VITE_GITEDIT_TEST_ONLY_TLS_ROOTS: 'PEM', VITE_SANDBOX_ORIGIN: SANDBOX })).toThrow(
      /TLS_ROOTS/,
    );
    expect(() => assertNoTestOnlyEnv({ VITE_CHANNEL: 'production', VITE_SANDBOX_ORIGIN: SANDBOX })).not.toThrow();
    // The Playwright suite's build has no channel.
    expect(() => assertNoTestOnlyEnv({ VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN: 'https://valid.test:1' })).not.toThrow();
  });

  it('needs the sandbox origin, as an origin', () => {
    for (const value of [undefined, '', 'https://web-sandbox.example/', 'web-sandbox.example', 'https://x.example; script-src *'])
      expect(() => assertNoTestOnlyEnv({ VITE_CHANNEL: 'beta', ...(value === undefined ? {} : { VITE_SANDBOX_ORIGIN: value }) })).toThrow(
        /needs VITE_SANDBOX_ORIGIN/,
      );
    expect(previewSandboxOrigin(SANDBOX)).toBe(SANDBOX);
    expect(previewSandboxOrigin('https://x.example; script-src *')).toBe("'none'");
    expect(previewSandboxOrigin(undefined)).toBe("'none'");
  });
});
