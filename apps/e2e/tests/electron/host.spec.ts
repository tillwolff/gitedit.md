import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/**
 * Desktop host and protocols end to end (built app): the renderer talks to the real host utilityProcess
 * (open a fixture repository, write, stage, commit), `gitedit-asset://` serves working-tree files and blobs at a
 * revision to `<img>` (containment enforced), `gitedit-render://` serves the built Mermaid sandbox without network,
 * and the production CSP enforces Trusted Types.
 */
const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '../../../../apps/desktop');
const electronPath = createRequire(resolve(appDir, 'package.json'))('electron') as unknown as string;
const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let app: ElectronApplication;
let win: Page;
let tmp: string;
let repoDir: string;

test.beforeAll(async () => {
  test.skip(!existsSync(resolve(appDir, 'dist/main/index.mjs')), 'Build the desktop app first: pnpm --filter @gitedit/desktop build');
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'gee-')));
  const gitconfig = join(tmp, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = E2E\n\temail = e2e@example.com\n');
  process.env['GIT_CONFIG_GLOBAL'] = gitconfig;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  const fixture = (await import(pathToFileURL(resolve(here, '../../../../tools/fixture-repo/create.mjs')).href)) as {
    createFixture(dest: string, o: object): Promise<{ layout: { repo: string } }>;
  };
  repoDir = (await fixture.createFixture(join(tmp, 'fx'), { quiet: true, force: true, state: 'clean' })).layout.repo;
  app = await electron.launch({
    executablePath: electronPath,
    args: [appDir, `--user-data-dir=${join(tmp, 'ud')}`],
    env: { ...process.env, GITEDIT_DEV_SERVER_URL: '' },
  });
  win = await app.firstWindow();
  await expect(win.locator('html')).toHaveAttribute('data-boot', 'ok', { timeout: 30_000 });
  // The native dialogs are replaced in main (they cannot be scripted): the folder dialog picks the fixture, the
  // folder confirmation answers Cancel and records what it showed.
  await app.evaluate(({ dialog }, p) => {
    const g = globalThis as unknown as { e2eAsked: string[] };
    g.e2eAsked = [];
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
    dialog.showMessageBox = (async (_w: unknown, o: { message: string; detail?: string }) => {
      g.e2eAsked.push(`${o.message} ${o.detail ?? ''}`);
      return { response: 1, checkboxChecked: false };
    }) as unknown as typeof dialog.showMessageBox;
  }, repoDir);
});

test.afterAll(async () => {
  await app?.close();
  if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
});

/** The renderer's host client (`window.__gitedit.host`, set by apps/desktop/src/renderer/main.tsx after boot). */
type HostRemote = Record<string, (...a: unknown[]) => Promise<unknown>>;

test('the host opens only folders main granted; a typed path needs the native confirmation (NFR-07)', async () => {
  const r = await win.evaluate(
    async ({ dir, parent }) => {
      const w = (globalThis as unknown as { __gitedit: { host: { remote: HostRemote }; main: { remote: HostRemote } } }).__gitedit;
      const code = (p: Promise<unknown>) =>
        p.then(
          () => 'ok',
          (e: { code?: string }) => e.code ?? 'error',
        );
      return {
        before: await code(w.host.remote['openRepository']!(parent)),
        selfGrant: await code(w.host.remote['allowRepositoryFolders']!([parent])),
        declined: await w.main.remote['confirmRepositoryFolder']!(parent, 'open'),
        after: await code(w.host.remote['openRepository']!(parent)),
        picked: await w.main.remote['pickFolder']!(),
        pickedTrusted: await w.main.remote['confirmRepositoryFolder']!(dir, 'open'),
      };
    },
    { dir: repoDir, parent: dirname(repoDir) },
  );
  const asked = await app.evaluate(() => (globalThis as unknown as { e2eAsked: string[] }).e2eAsked);
  expect(r).toEqual({
    before: 'PERMISSION_DENIED',
    selfGrant: 'PERMISSION_DENIED',
    declined: false,
    after: 'PERMISSION_DENIED',
    picked: repoDir,
    pickedTrusted: true,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(resolve(dirname(repoDir)));
});

test('the renderer drives the real host: open, write, stage, commit, log', async () => {
  const r = await win.evaluate(
    async ({ dir, png }) => {
      const w = (globalThis as unknown as { __gitedit: { host: { remote: HostRemote }; main: { remote: HostRemote } } }).__gitedit;
      const host = w.host.remote;
      // "Open folder…": main grants the folder the (stubbed) dialog returned (NFR-07).
      await w.main.remote['pickFolder']!();
      const opened = (await host['openRepository']!(dir)) as { repoId: string; caps: { engine: string } };
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      await host['fsWriteFile']!(opened.repoId, 'docs/e2e/pixel.png', bytes, { mkdirp: true });
      await host['fsWriteFile']!(
        opened.repoId,
        'docs/e2e/shape.svg',
        new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3"/></svg>'),
      );
      await host['gitStage']!(opened.repoId, ['docs/e2e/pixel.png']);
      const commit = (await host['gitCommit']!(opened.repoId, 'e2e-commit', { message: 'e2e: add pixel', only: ['docs/e2e/pixel.png'] })) as { oid: string };
      const log = (await host['gitLog']!(opened.repoId, { limit: 1 })) as { items: { oid: string; subject: string }[] };
      let outside = '';
      await (host['fsReadFile']!(opened.repoId, '../outside.txt') as Promise<unknown>).catch((e: { code?: string }) => (outside = e.code ?? 'error'));
      return { repoId: opened.repoId, engine: opened.caps.engine, commit: commit.oid, head: log.items[0], outside };
    },
    { dir: repoDir, png: PNG_1x1.toString('base64') },
  );
  expect(r.engine).toBe('git-cli');
  expect(r.head).toMatchObject({ oid: r.commit, subject: 'e2e: add pixel' });
  expect(r.outside).toBe('OUTSIDE_WORKSPACE');

  // gitedit-asset:// for <img>: working tree, a revision (the commit), SVG as an image, containment.
  const images = await win.evaluate(
    async ({ repoId, oid }) => {
      const load = (src: string) =>
        new Promise<string>((done) => {
          const img = new Image();
          img.addEventListener('load', () => done(`${img.naturalWidth}x${img.naturalHeight}`));
          img.addEventListener('error', () => done('error'));
          img.src = src;
        });
      return {
        worktree: await load(`gitedit-asset://${repoId}/worktree/docs/e2e/pixel.png`),
        atCommit: await load(`gitedit-asset://${repoId}/${oid}/docs/e2e/pixel.png`),
        svg: await load(`gitedit-asset://${repoId}/worktree/docs/e2e/shape.svg`),
        gitDir: await load(`gitedit-asset://${repoId}/worktree/.git/config`),
        escape: await load(`gitedit-asset://${repoId}/worktree/docs/%2e%2e/%2e%2e/%2e%2e/secret.png`),
        unknownRepo: await load(`gitedit-asset://ffffffffffffffffffff/worktree/docs/e2e/pixel.png`),
        notCommitted: await load(`gitedit-asset://${repoId}/${oid}/docs/e2e/shape.svg`),
      };
    },
    { repoId: r.repoId, oid: r.commit },
  );
  expect(images).toEqual({ worktree: '1x1', atCommit: '1x1', svg: '4x3', gitDir: 'error', escape: 'error', unknownRepo: 'error', notCommitted: 'error' });
});

test('gitedit-render:// serves the built Mermaid sandbox, which has no network', async () => {
  await win.evaluate(() => {
    const f = document.createElement('iframe');
    f.src = 'gitedit-render://mermaid/index.html';
    f.id = 'e2e-sandbox';
    document.body.append(f);
  });
  const frame = await expect
    .poll(() => win.frames().find((f) => f.url().startsWith('gitedit-render://mermaid/')), { timeout: 15_000 })
    .toBeTruthy()
    .then(() => win.frames().find((f) => f.url().startsWith('gitedit-render://mermaid/'))!);
  await frame.waitForLoadState('domcontentloaded');
  const inside = await frame.evaluate(async () => ({
    origin: location.origin,
    hasModule: !!document.querySelector('script[type="module"]'),
    hasPlaceholder: document.body.textContent?.includes('not built') ?? false,
    network: await fetch('https://example.com/').then(
      () => 'reached',
      () => 'blocked',
    ),
    app: await fetch('app://gitedit/index.html').then(
      () => 'reached',
      () => 'blocked',
    ),
  }));
  expect(inside).toEqual({ origin: 'gitedit-render://mermaid', hasModule: true, hasPlaceholder: false, network: 'blocked', app: 'blocked' });
  await win.evaluate(() => document.getElementById('e2e-sandbox')?.remove());
});

test('the production CSP enforces Trusted Types and blocks renderer network requests', async () => {
  const r = await win.evaluate(async () => {
    let sink = 'allowed';
    try {
      document.createElement('div').innerHTML = '<b>x</b>';
    } catch {
      sink = 'blocked';
    }
    const net = await fetch('https://example.com/').then(
      () => 'reached',
      () => 'blocked',
    );
    return { sink, net };
  });
  expect(r).toEqual({ sink: 'blocked', net: 'blocked' });
});
