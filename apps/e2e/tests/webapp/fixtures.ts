import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as forward, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';

export { expect } from '@playwright/test';

/**
 * Switches the network off for the app's pages, and the origin they open the app on so that it can be switched
 * (`appNetwork`: Playwright's own `offline` option is another fixture).
 */
export interface AppNetwork {
  /** The app's origin for this test (`http://127.0.0.1:<port>`): `page.goto(new URL(path, appNetwork.origin).href)`. */
  readonly origin: string;
  setOffline(offline: boolean): Promise<void>;
}

/**
 * The web app's tests run in Chromium, Firefox and WebKit (`webapp.config.ts`). Two things differ in Playwright's
 * WebKit, not in Safari:
 *
 * - Its ephemeral contexts have no origin storage directory, so OPFS (`navigator.storage.getDirectory()`) fails and the
 *   repo worker cannot start (Safari's Private Browsing may behave the same; a normal Safari window does not). WebKit
 *   tests therefore run in a persistent context of their own, in a fresh temporary profile that is deleted afterwards:
 *   every test still starts with empty storage, as in the other browsers.
 * - Its network emulation (`context.setOffline`) fails every navigation before the service worker sees it, so it cannot
 *   show that the app opens offline. There, `appNetwork` puts the app behind a local proxy that drops every connection
 *   while "offline" (a server that is down, as on a train): the service worker's network request fails and it answers
 *   from its cache. The proxy listens on one of the ports `webapp.config.ts` reserved (`GITEDIT_WEBAPP_OFFLINE_PORTS`),
 *   which the relay accepts as page origins (`git-host.setup.ts`), so a repository opened there is cloned as usual.
 *   Chromium and Firefox switch the browser's network off (`navigator.onLine` is false there, and the relay is out of
 *   reach too); in WebKit only the app's server goes away, so those two browsers are the ones that show nothing else is
 *   asked for.
 * - Its OPFS on Windows keeps nothing: writes succeed and every file stays empty. A test that downloads a repository
 *   checks the browser first (`browserKeepsFiles`, with the browser's own API) and, where it keeps nothing (only
 *   WebKit on Windows may: `expectKeepsNoFilesHere`), expects the app to say so before it downloads anything. Playwright's WebKit on Linux and macOS keeps
 *   files and runs the whole test.
 */
export const test = base.extend<{ appNetwork: AppNetwork }>({
  context: async ({ context, browserName, playwright, headless, launchOptions, contextOptions, baseURL, viewport }, use) => {
    if (browserName !== 'webkit') {
      await use(context);
      return;
    }
    // Forwards the context options this suite sets (`webapp.config.ts`); add any other `use` option here too.
    const profile = await mkdtemp(join(tmpdir(), 'gitedit-webkit-'));
    try {
      const persistent = await playwright[browserName].launchPersistentContext(profile, { ...launchOptions, headless, ...contextOptions, baseURL, viewport });
      try {
        await use(persistent);
      } finally {
        await persistent.close();
      }
    } finally {
      // On Windows WebKit holds its service worker database for a moment after closing; a folder left in the temp
      // folder fails no test.
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch((err: unknown) =>
        console.warn(`Could not remove the WebKit profile ${profile}: ${String(err)}`),
      );
    }
  },
  appNetwork: async ({ context, browserName, baseURL }, use) => {
    if (browserName !== 'webkit') {
      await use({ origin: baseURL ?? '', setOffline: (offline) => context.setOffline(offline) });
      return;
    }
    const proxy = await switchableProxy(new URL(baseURL ?? ''));
    try {
      await use({ origin: proxy.origin, setOffline: async (offline) => proxy.set(offline) });
    } finally {
      await proxy.close();
    }
  },
});

/**
 * An HTTP proxy to `target` on the first free port of `GITEDIT_WEBAPP_OFFLINE_PORTS` (waiting while another test holds
 * them all). While offline it closes every connection, open ones included, without an answer.
 */
async function switchableProxy(target: URL): Promise<{ origin: string; set(offline: boolean): void; close(): Promise<void> }> {
  let offline = false;
  const server = createServer((req, res) => {
    if (offline) {
      req.socket.destroy();
      return;
    }
    const upstream = forward(
      { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.on('error', () => res.destroy());
        answer.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    // The page's side went away (offline, closed): stop the request to the app's server too.
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const ports = (process.env['GITEDIT_WEBAPP_OFFLINE_PORTS'] ?? '')
    .split(',')
    .map(Number)
    .filter((port) => Number.isInteger(port) && port > 0);
  if (ports.length === 0) throw new Error('GITEDIT_WEBAPP_OFFLINE_PORTS names no port (webapp.config.ts sets it).');
  for (let tries = 0; ; tries++) {
    for (const port of ports) {
      if (await listen(server, port)) {
        return {
          origin: `http://127.0.0.1:${port}`,
          set: (next) => {
            offline = next;
            if (next) server.closeAllConnections();
          },
          close: () => {
            const closed = new Promise<void>((done) => server.close(() => done()));
            server.closeAllConnections();
            return closed;
          },
        };
      }
    }
    if (tries > 1200) throw new Error(`No free port in GITEDIT_WEBAPP_OFFLINE_PORTS (${ports.join(', ')}).`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Whether `server` now listens on `port` (false when another test holds it). */
function listen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (err: NodeJS.ErrnoException) => {
      server.off('listening', listening);
      if (err.code === 'EADDRINUSE') resolve(false);
      else reject(err);
    };
    const listening = () => {
      server.off('error', failed);
      resolve(true);
    };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * Whether the browser keeps what a page writes to its origin's storage (OPFS): Playwright's WebKit on Windows does not
 * (every write succeeds and the file stays empty), so nothing can be downloaded there and the app says so instead
 * (`checkOpfsKeepsFiles`). Checked with the browser's own API, so nothing of the app's can make it false.
 */
export function browserKeepsFiles(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const name = 'e2e-storage-check';
    try {
      const handle = await root.getFileHandle(name, { create: true });
      const w = await handle.createWritable();
      await w.write('kept');
      await w.close();
      return (await (await handle.getFile()).text()) === 'kept';
    } catch {
      return false;
    } finally {
      await root.removeEntry(name).catch(() => {});
    }
  });
}

/** What the app says when the browser keeps no files (`checkOpfsKeepsFiles`). */
export const KEEPS_NO_FILES = /does not keep the files GitEdit\.md saves for this site/;

/** Fails unless this is where a browser that keeps no files is known: Playwright's WebKit on Windows. */
export function expectKeepsNoFilesHere(browserName: string): void {
  expect(`${browserName} on ${process.platform}`).toBe('webkit on win32');
}

/**
 * How long the demo may take to show its first page: it unpacks a git repository into memory and opens it first
 * (about 3 s on a fast machine, apps/web/src/repo/demo.ts). Firefox's first two demo tests on the Windows CI runner,
 * started beside the other browsers' tests, took 47 and 55 s once (Beta PR 172; 19 s in the run before), so a first
 * load gets 45 s.
 */
export const DEMO_START = { timeout: 45_000 } as const;

/**
 * How long a first visit may take to show the start page: the browser parses the app's bundle and opens its file storage
 * (OPFS) first. Chromium on CI runs the whole first-load test in under 2 s; Firefox on the Windows CI runner, started while the demo and draw.io
 * tests run beside it, took over 5 s once (Beta PR 165).
 */
export const START_PAGE = { timeout: 15_000 } as const;
