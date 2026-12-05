import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test } from '@playwright/test';

/**
 * Electron smoke test: launches the built desktop app (dist/), checks the sandboxed renderer shows the shell and that
 * the RPC wiring works end to end: renderer → main, renderer → host utilityProcess, the three workers, and the
 * workspace and checks workers → host over their own MessagePorts. Also the two Checks paths that only exist in the
 * built app: the checks worker loading the bundled English (US) dictionary, and the host checking links through
 * Electron's `net` in the utilityProcess (against a local server; no external network). The link check refuses
 * private addresses, so the server's origin is allowed through the e2e hook `GITEDIT_TEST_LINK_ORIGINS`; every other
 * local destination (another spelling, a redirect, this computer's name resolved with `net.resolveHost`) is refused.
 */
const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '../../../../apps/desktop');
const electronPath = createRequire(resolve(appDir, 'package.json'))('electron') as unknown as string;

test('desktop app boots and pings the host', async () => {
  test.skip(!existsSync(resolve(appDir, 'dist/main/index.mjs')), 'Build the desktop app first: pnpm --filter @gitedit/desktop build');
  // A fresh profile: never the user's real one, and no single-instance clash with a running GitEdit.md.
  const userData = mkdtempSync(join(tmpdir(), 'ge-smoke-'));
  const seen: { method: string; path: string; cookie: string | undefined }[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', path: req.url ?? '', cookie: req.headers.cookie });
    const answer = (status: number, headers: Record<string, string> = {}) => {
      res.writeHead(status, headers);
      res.end();
    };
    if (req.url === '/ok') answer(200, { 'Set-Cookie': 'session=1; Path=/' });
    else if (req.url === '/moved') answer(301, { Location: '/ok' });
    else if (req.url === '/temporary') answer(302, { Location: '/ok' });
    else if (req.url === '/no-head') answer(req.method === 'HEAD' ? 405 : 200);
    else if (req.url === '/to-local') answer(302, { Location: `http://localhost:${port}/secret` });
    else answer(404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  // This computer's name resolves to its own addresses (loopback, LAN, link-local) on any usual machine.
  const own = await lookup(hostname(), { all: true }).catch(() => []);
  const ownIsLocal = own.some((a) => /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe[89ab])/i.test(a.address));
  const app = await electron.launch({
    executablePath: electronPath,
    args: [appDir, `--user-data-dir=${userData}`],
    env: { ...process.env, GITEDIT_DEV_SERVER_URL: '', GITEDIT_TEST_LINK_ORIGINS: base },
  });
  try {
    const win = await app.firstWindow();
    await expect(win.getByTestId('screen-welcome')).toBeVisible({ timeout: 30_000 });
    await expect(win.locator('html')).toHaveAttribute('data-boot', 'ok', { timeout: 30_000 });
    const d = await win.evaluate(() => ({ ...document.documentElement.dataset }));
    expect(d).toMatchObject({
      mainPing: 'ok',
      hostPing: 'ok',
      workspaceWorkerPing: 'ok',
      markdownWorkerPing: 'ok',
      checksWorkerPing: 'ok',
      workerHostPing: 'ok',
      checksWorkerHostPing: 'ok',
    });
    // The checks worker loads the built-in English (US) dictionary from the app bundle (static assets on app://).
    const suggestions = await win.evaluate(async () => {
      type Checks = { remote: { suggest(req: { word: string; lang: string; max: number }): Promise<string[]> } };
      const g = (globalThis as unknown as Record<string, { workers?: { checks?: Checks } } | undefined>)['__gitedit'];
      return g?.workers?.checks?.remote.suggest({ word: 'github', lang: 'en-US', max: 3 }) ?? null;
    });
    expect(suggestions).toContain('GitHub');

    // The host checks links with Electron's net (manual redirects, HEAD then GET, no cookies) and lists dictionaries.
    const local = [`http://localhost:${port}/secret`, `http://[::1]:${port}/secret`, `http://${hostname().toLowerCase()}:${port}/secret`];
    const host = await win.evaluate(
      async ({ b, others }) => {
        type Host = {
          remote: {
            checkExternalLinks(
              urls: string[],
              o: object,
              taskId: string,
            ): Promise<{ url: string; status: string; code?: number; location?: string; notChecked?: string }[]>;
            dictionaryList(): Promise<{ lang: string; installed: boolean; bundled: boolean }[]>;
          };
        };
        const g = (globalThis as unknown as Record<string, { host?: Host } | undefined>)['__gitedit']!;
        const links = await g.host!.remote.checkExternalLinks(
          [...['/ok', '/moved', '/temporary', '/no-head', '/missing', '/ok', '/to-local'].map((p) => b + p), ...others],
          { ignoreDomains: [], timeoutSeconds: 10, cacheHours: 0 },
          'smoke-links',
        );
        return { links, dictionaries: await g.host!.remote.dictionaryList() };
      },
      { b: base, others: local },
    );
    expect(host.links.slice(0, 6).map((r) => [r.url.slice(base.length), r.status, r.code, r.location?.slice(base.length)])).toEqual([
      ['/ok', 'ok', 200, undefined],
      ['/moved', 'redirect', 301, '/ok'],
      ['/temporary', 'ok', 200, undefined],
      ['/no-head', 'ok', 200, undefined],
      ['/missing', 'broken', 404, undefined],
      ['/to-local', 'error', 302, undefined],
    ]);
    expect(host.links[5]?.notChecked).toBe('private-address');
    // Other local destinations are never requested: another spelling of this computer, and its name.
    expect(host.links.slice(6, 8).map((r) => [r.url, r.status, r.notChecked])).toEqual(local.slice(0, 2).map((u) => [u, 'error', 'private-address']));
    if (ownIsLocal) expect(host.links.find((r) => r.url === local[2])).toMatchObject({ status: 'error', notChecked: 'private-address' });
    expect(seen.some((h) => h.path === '/secret')).toBe(false);
    expect(seen.filter((h) => h.path === '/no-head').map((h) => h.method)).toEqual(['HEAD', 'GET']);
    expect(seen.every((h) => h.cookie === undefined)).toBe(true);
    expect(host.dictionaries.find((x) => x.lang === 'en-US')).toMatchObject({ installed: true, bundled: true });
    expect(host.dictionaries.find((x) => x.lang === 'de-DE')).toMatchObject({ installed: false, bundled: false });

    // Security posture: no Node in the page, the bridge is the only global, navigation is blocked.
    const posture = await win.evaluate(() => ({
      require: typeof (globalThis as { require?: unknown }).require,
      process: typeof (globalThis as { process?: unknown }).process,
      bridgeKeys: Object.keys((globalThis as { gitedit?: object }).gitedit ?? {}).sort(),
      origin: location.origin,
    }));
    expect(posture.require).toBe('undefined');
    expect(posture.process).toBe('undefined');
    expect(posture.bridgeKeys).toEqual(['bridgeVersion', 'dev', 'getPathForFile', 'platform', 'requestPort', 'versions']);
    expect(posture.origin).toBe('app://gitedit');
  } finally {
    await app.close();
    server.closeAllConnections();
    server.close();
    rmSync(userData, { recursive: true, force: true });
  }
});
