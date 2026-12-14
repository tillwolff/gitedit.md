import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDrawioSandboxCsp, buildOfficeViewerCsp, buildRenderSandboxCsp } from '@gitedit/platform-electron';
import { appOriginsFrom, LOCAL_APP_ORIGINS, SANDBOX_PATHS } from '../build.mjs';
import { locationFor, locationHeaders, NGINX_CONF_PATH, serveSandbox } from '../serve.mjs';

const conf = await readFile(NGINX_CONF_PATH, 'utf8');
const APPS = ['https://web.example', 'https://docs.example.com'];
const locations = locationHeaders(conf, { APP_ORIGINS: APPS.join(' ') });
const headersAt = (path: string) => new Map(locationFor(locations, path)?.headers ?? []);

describe('nginx.conf (the sandbox origin, D-60)', () => {
  it('sends the desktop CSP of each page, framed only by the web app', () => {
    expect(headersAt('/mermaid/index.html').get('Content-Security-Policy')).toBe(buildRenderSandboxCsp(APPS));
    expect(headersAt('/office/index.html').get('Content-Security-Policy')).toBe(buildOfficeViewerCsp(APPS));
    expect(headersAt('/drawio/32.6.1/gitedit.html').get('Content-Security-Policy')).toBe(buildDrawioSandboxCsp(APPS));
  });

  it('serves nothing else, and nothing of it may be framed', () => {
    expect(locationFor(locations, '/')?.prefix).toBe('/');
    expect(locationFor(locations, '/assets/x.js')?.prefix).toBe('/');
    expect(headersAt('/').get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(conf).toMatch(/location \/ \{[^}]*return 404;/);
  });

  it('every page location sends nosniff and HSTS, and none sends X-Frame-Options (frame-ancestors decides)', () => {
    for (const path of ['/mermaid/', '/office/', '/drawio/']) {
      const headers = headersAt(path);
      expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(headers.get('Strict-Transport-Security')).toBe('max-age=31536000');
      expect(headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(headers.has('X-Frame-Options')).toBe(false);
    }
  });

  it('substitutes only PORT and APP_ORIGINS, and frames nothing without APP_ORIGINS', async () => {
    const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toMatch(/NGINX_ENVSUBST_FILTER=\^\(PORT\|APP_ORIGINS\)\$/);
    expect(dockerfile).toContain(`APP_ORIGINS="'none'"`);
    expect(new Set([...conf.matchAll(/\$\{([A-Z_]+)\}/g)].map((m) => m[1]))).toEqual(new Set(['PORT', 'APP_ORIGINS']));
  });
});

describe('appOriginsFrom (GITEDIT_SANDBOX_APP_ORIGINS)', () => {
  it('takes a comma-separated list of origins, the local web app without one', () => {
    expect(appOriginsFrom(undefined)).toEqual(LOCAL_APP_ORIGINS);
    expect(appOriginsFrom(' ')).toEqual(LOCAL_APP_ORIGINS);
    expect(appOriginsFrom('https://web.example, http://127.0.0.1:4000')).toEqual(['https://web.example', 'http://127.0.0.1:4000']);
  });

  it('refuses anything that is not an http(s) origin', () => {
    for (const bad of ['web.example', 'https://web.example/', 'https://web.example/app', 'javascript:alert(1)', '*', 'app://gitedit'])
      expect(() => appOriginsFrom(bad)).toThrow(/GITEDIT_SANDBOX_APP_ORIGINS/);
  });
});

describe('serve.mjs (the e2e server, as nginx serves the image)', () => {
  let dir: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gitedit-sandbox-'));
    await mkdir(join(dir, 'mermaid/assets'), { recursive: true });
    await mkdir(join(dir, SANDBOX_PATHS.drawio('1.0.0')), { recursive: true });
    await writeFile(join(dir, SANDBOX_PATHS.mermaid), '<!doctype html><title>m</title>');
    await writeFile(join(dir, 'mermaid/assets/a-123.js'), 'export {};');
    await writeFile(join(dir, SANDBOX_PATHS.drawio('1.0.0'), 'gitedit.html'), '<!doctype html>');
    await writeFile(join(dir, 'secret.txt'), 'not served');
    server = await serveSandbox({ dir, port: 0, host: '127.0.0.1', appOrigins: APPS });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the pages with their location headers', async () => {
    const page = await fetch(`${base}/mermaid/index.html`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('content-security-policy')).toBe(buildRenderSandboxCsp(APPS));
    expect(page.headers.get('cache-control')).toBe('no-cache');
    const asset = await fetch(`${base}/mermaid/assets/a-123.js`);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const drawio = await fetch(`${base}/drawio/1.0.0/gitedit.html`);
    expect(drawio.status).toBe(200);
    expect(drawio.headers.get('content-security-policy')).toBe(buildDrawioSandboxCsp(APPS));
  });

  it('answers 404 outside the pages, for folders and for paths that leave them', async () => {
    for (const path of ['/', '/secret.txt', '/mermaid/', '/office/index.html', '/mermaid/%2e%2e/secret.txt', '/mermaid/..%2fsecret.txt']) {
      const response = await fetch(`${base}${path}`);
      await response.body?.cancel();
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
    }
    const health = await fetch(`${base}/healthz`);
    expect(await health.text()).toBe('ok');
  });
});
