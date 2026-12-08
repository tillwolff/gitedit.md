import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * B3 (NFR-05): when the host process (files, watcher, git) crashes, main starts a new one and the open window
 * reconnects to it (built app, `--state clean`): typing goes on being written to the file, a page added on disk shows in
 * the tree (the watcher watches again), and a branch switched outside GitEdit.md shows in the status bar (git events
 * reach the window). Nothing has to be reloaded.
 */
test.setTimeout(180_000);

const DEPLOY = 'docs/guides/deploy.md';
const STEP = 'Run the smoke tests against staging.';

let l: Launched | null = null;

test.beforeEach(() => {
  test.skip(!built(), NOT_BUILT);
});

test.afterEach(async () => {
  await l?.close();
  l = null;
});

/** The pid of the host utilityProcess (Electron names its service `node.mojom.NodeService`). */
async function hostPid(launched: Launched): Promise<number> {
  const pids = await launched.app.evaluate(({ app }) =>
    app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, service: m.serviceName ?? '', name: m.name ?? '' })),
  );
  const host = pids.find((p) => p.type === 'Utility' && (p.name === 'GitEdit.md host' || p.service === 'node.mojom.NodeService'));
  if (!host) throw new Error(`no host process among ${JSON.stringify(pids)}`);
  return host.pid;
}

test('after the host crashes, the window reconnects: writes, watcher and git events go on', async () => {
  l = await launch('clean');
  await openFolder(l);
  const { win } = l;
  await go(win, pageRoute(DEPLOY, 'edit'));
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  await pm.locator('li', { hasText: STEP }).locator('p').first().click();
  await win.keyboard.press('End');
  await win.keyboard.type(' Before the crash.');
  await expect.poll(() => readFileSync(join(l!.repo, DEPLOY), 'utf8'), { timeout: 15_000 }).toContain('Before the crash.');

  const before = await hostPid(l);
  process.kill(before, 'SIGKILL');
  // Typing goes on while the host is gone and while it comes back.
  await win.keyboard.type(' After the crash.');
  await expect.poll(() => hostPid(l!).catch(() => before), { timeout: 30_000 }).not.toBe(before);

  // The edit reaches the file through the new host.
  await expect.poll(() => readFileSync(join(l!.repo, DEPLOY), 'utf8'), { timeout: 30_000 }).toContain('Before the crash. After the crash.');

  // The workspace watches again: a page added on disk shows in the tree.
  writeFileSync(join(l.repo, 'docs/crash-notes.md'), '# Crash notes\n\nWritten while GitEdit.md ran.\n');
  await expect(win.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Crash notes' })).toBeVisible({ timeout: 30_000 });

  // git events reach the window again: a branch switched outside GitEdit.md shows in the status bar.
  l.git('switch', '-q', '-c', 'after-crash');
  await expect(statusBar(win)).toContainText('after-crash', { timeout: 30_000 });

  // The page did not end up with an error, and the main thread, the workers and the host answer each other.
  await expect(win.getByText('could not be written')).toHaveCount(0);
  const pings = await win.evaluate(async () => {
    const g = (globalThis as unknown as { __gitedit: Record<string, any> }).__gitedit;
    return {
      host: (await g['host'].remote.ping('e2e')).from as string,
      workspace: (await g['workers'].workspace.remote.pingHost('e2e')).from as string,
      checks: (await g['workers'].checks.remote.pingHost('e2e')).from as string,
    };
  });
  expect(pings).toEqual({ host: 'host', workspace: 'host', checks: 'host' });
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('closing the window right after the host crashed still writes what was typed', async () => {
  l = await launch('clean');
  await openFolder(l);
  const { win } = l;
  await go(win, pageRoute(DEPLOY, 'edit'));
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  await pm.locator('li', { hasText: STEP }).locator('p').first().click();
  await win.keyboard.press('End');
  process.kill(await hostPid(l), 'SIGKILL');
  await win.keyboard.type(' Typed as the host crashed.');
  await expect(pm).toContainText('Typed as the host crashed.');
  // The window's write waits for the new host; main waits for the window's answer instead of letting it go.
  const closed = l.app.waitForEvent('close');
  await l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await closed;
  expect(readFileSync(join(l.repo, DEPLOY), 'utf8')).toContain(`${STEP} Typed as the host crashed.`);
});
