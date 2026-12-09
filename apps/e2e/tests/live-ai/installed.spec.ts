import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { go, pageRoute, repoRoot } from '../electron/support';
import { liveProviders, openChat, sendChat, setUpProvider } from './ai-ui';

/**
 * The AI chat in the installed app (T15; FR-AI-29, FR-AI-33, D-42): GitEdit.md as the installer put it on this computer
 * (`GITEDIT_PACKAGED_APP`, from `scripts/packaged-app.mjs`: an install for the current user or for all users, on
 * Windows x64 or arm64), or a packaged macOS or Linux build (T16), with its shipped fuses, app.asar and CSP. Playwright
 * cannot launch a packaged app (its Node inspector fuse is off), so it starts with `--remote-debugging-port` and the
 * window is reached over CDP; the chat helpers (`ai-ui.ts`) only need its page.
 *
 * `GITEDIT_LIVE_PROXY_PORT`: the system proxy points at this port (the live AI checks workflow sets it on one Windows
 * job, as a company network does); the test runs a proxy there and checks that the chat's requests went through it.
 *
 * Skipped without `GITEDIT_PACKAGED_APP`; the chat test also needs a provider (`GITEDIT_LIVE_*`, see `ai-ui.ts`).
 */
const APP = process.env['GITEDIT_PACKAGED_APP']?.trim() ?? '';
const PROXY_PORT = Number(process.env['GITEDIT_LIVE_PROXY_PORT'] ?? 0);
const PROVIDERS = liveProviders();

test.describe('the installed app', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!APP, 'Set GITEDIT_PACKAGED_APP to an installed or packaged GitEdit.md (scripts/packaged-app.mjs).');
  test.setTimeout(6 * 60_000);

  let tmp = '';
  let proc: ChildProcess | null = null;
  let browser: Browser | null = null;
  let win: Page;
  let proxy: { readonly server: Server; readonly connects: string[] } | null = null;

  test.beforeAll(async () => {
    test.setTimeout(3 * 60_000);
    if (PROXY_PORT) proxy = await startProxy(PROXY_PORT);
    tmp = await realpath(await mkdtemp(join(tmpdir(), 'ge-installed-')));
    const gitconfig = join(tmp, 'gitconfig');
    await writeFile(gitconfig, '[user]\n\tname = E2E\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
    // Without the live checks' keys: the app gets its key through Settings, as a user's does.
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GITEDIT_LIVE_'))),
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    // The fixture generator runs git in this process.
    process.env['GIT_CONFIG_GLOBAL'] = gitconfig;
    process.env['GIT_CONFIG_NOSYSTEM'] = '1';
    const fixture = (await import(pathToFileURL(join(repoRoot, 'tools/fixture-repo/create.mjs')).href)) as {
      createFixture(dest: string, o: object): Promise<{ readonly layout: { readonly repo: string } }>;
    };
    const repo = (await fixture.createFixture(join(tmp, 'fx'), { quiet: true, force: true, state: 'clean' })).layout.repo;
    // Its own profile: never the user's real one (on a developer's PC), and no single-instance clash with a running copy.
    proc = spawn(APP, [repo, `--user-data-dir=${join(tmp, 'profile')}`, '--remote-debugging-port=0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const endpoint = await devToolsEndpoint(proc);
    browser = await chromium.connectOverCDP(endpoint);
    win = await appWindow(browser);
    await expect(win.locator('html')).toHaveAttribute('data-boot', 'ok', { timeout: 60_000 });
  });

  test.afterAll(async () => {
    await browser?.close().catch(() => {});
    proc?.kill();
    await new Promise<void>((r) => (proxy ? proxy.server.close(() => r()) : r()));
    if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  });

  test('starts and opens the repository it was started with', async () => {
    await expect(win.getByRole('tree')).toBeVisible({ timeout: 30_000 });
    const boot = await win.evaluate(() => ({ ...document.documentElement.dataset }));
    expect(boot).toMatchObject({ mainPing: 'ok', hostPing: 'ok' });
  });

  for (const provider of PROVIDERS)
    test(`answers in the chat with ${provider.label}`, async () => {
      const model = await setUpProvider(win, provider);
      console.log(`[installed] ${provider.label}: ${model.name} (${model.ref.id})`);
      await go(win, pageRoute('docs/README.md', 'read'));
      await openChat(win);
      const { answer, calls, notices } = await sendChat(win, 'What is the title of the page on screen? Answer with the title only.');
      expect(notices, 'notices in the answer').toEqual([]);
      // A small local model (Ollama on a CI runner's CPU) often calls a tool wrongly; that is the model, not the app.
      if (provider.key) expect(calls.filter((c) => c.status === 'error').map((c) => `${c.name}: ${c.summary}`)).toEqual([]);
      expect(answer.trim().length).toBeGreaterThan(0);
      if (proxy) {
        const host = provider.kind === 'anthropic' ? 'api.anthropic.com:443' : new URL(provider.endpoint ?? 'https://api.openai.com').host;
        expect(proxy.connects, 'the chat went through the system proxy').toContainEqual(expect.stringContaining(host));
      }
    });
});

/** The `ws://` address Chromium prints when it opens the remote debugging port. */
function devToolsEndpoint(proc: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`The app did not open its debugging port within 60 s. It printed:\n${out.slice(-2000)}`)), 60_000);
    const onData = (d: Buffer) => {
      out += d.toString('utf8');
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    };
    proc.stderr?.on('data', onData);
    proc.stdout?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The app exited with ${code} before it opened its debugging port. It printed:\n${out.slice(-2000)}`));
    });
  });
}

/** The app's window (`app://`), not the sandboxed frames or the hidden draw.io instance. */
async function appWindow(browser: Browser): Promise<Page> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith('app://'));
    if (page) return page;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('No app:// window within 60 s.');
}

/** An HTTP proxy that tunnels HTTPS (CONNECT) and remembers where to, as a company proxy without TLS inspection does. */
async function startProxy(port: number): Promise<{ readonly server: Server; readonly connects: string[] }> {
  const connects: string[] = [];
  const server = createServer((_req, res) => {
    res.writeHead(501);
    res.end();
  });
  server.on('connect', (req, socket, head) => {
    const target = req.url ?? '';
    connects.push(target);
    const [host, p] = target.split(':');
    const upstream = connect(Number(p ?? 443), host ?? '', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return { server, connects };
}
