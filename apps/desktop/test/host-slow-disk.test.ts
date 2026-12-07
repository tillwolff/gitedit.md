import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostCore, HostCoreOptions } from '../src/host/host-api';
import { HOST_THREADPOOL_SIZE, TEST_FS_DELAY_ENV, bundledGitDir, hostEnv, isHostWritesMessage, testFsDelayMs } from '../src/host/host-env';
import { APP_VERSION_ENV, BUNDLED_GIT_ENV, TEST_LINK_ORIGINS_ENV, USER_DATA_ENV } from '../src/shared/constants';
import { connect, connectMain, enc, git, isolateGit, makeCore, tempDir, waitFor, type Client, type MainClient } from './helpers';

/**
 * The host on a slow disk (NFR-05, D-36 slow-disk audit): what main hands the host (environment, the e2e slow-disk
 * hook, which a packaged build never gets), the writes it reports per window, and a quit that lets the writes that
 * reached the host finish before it stops.
 */

describe('the host environment (hostEnv)', () => {
  const base = { userDataDir: '/ud', appVersion: '1.2.3', bundledGitDir: '/app/resources/git' };

  it('passes the slow-disk hook to an unpackaged build only; a packaged build ignores it', () => {
    const env = { PATH: '/bin', [TEST_FS_DELAY_ENV]: '400', [TEST_LINK_ORIGINS_ENV]: 'http://127.0.0.1:4100' };
    const dev = hostEnv({ env, packaged: false, ...base });
    expect(testFsDelayMs(dev)).toBe(400);
    expect(dev[TEST_LINK_ORIGINS_ENV]).toBe('http://127.0.0.1:4100');
    const packaged = hostEnv({ env, packaged: true, ...base });
    expect(TEST_FS_DELAY_ENV in packaged).toBe(false);
    expect(TEST_LINK_ORIGINS_ENV in packaged).toBe(false);
    expect(testFsDelayMs(packaged)).toBe(0);
    expect(packaged).toMatchObject({ PATH: '/bin', [USER_DATA_ENV]: '/ud', [APP_VERSION_ENV]: '1.2.3' });
    // The environment main got is left as it was.
    expect(env[TEST_FS_DELAY_ENV]).toBe('400');
  });

  it('tells the host where the git that ships with the app is; only a development build keeps a folder the environment names', () => {
    expect(hostEnv({ env: {}, packaged: true, ...base })[BUNDLED_GIT_ENV]).toBe('/app/resources/git');
    expect(hostEnv({ env: { [BUNDLED_GIT_ENV]: '/elsewhere' }, packaged: true, ...base })[BUNDLED_GIT_ENV]).toBe('/app/resources/git');
    expect(hostEnv({ env: { [BUNDLED_GIT_ENV]: '/elsewhere' }, packaged: false, ...base })[BUNDLED_GIT_ENV]).toBe('/elsewhere');
    expect(hostEnv({ env: {}, packaged: false, ...base })[BUNDLED_GIT_ENV]).toBe('/app/resources/git');
  });

  it('finds the bundled git in resources/git when installed, else in the build’s dist/git/<os>-<arch>', () => {
    const win = { resourcesPath: 'C:\\Apps\\GitEdit.md\\resources', distDir: 'C:\\src\\apps\\desktop\\dist', platform: 'win32', arch: 'arm64' };
    expect(bundledGitDir({ ...win, packaged: true })).toBe('C:\\Apps\\GitEdit.md\\resources\\git');
    expect(bundledGitDir({ ...win, packaged: false })).toBe('C:\\src\\apps\\desktop\\dist\\git\\win-arm64');
    const mac = { resourcesPath: '/Applications/GitEdit.md.app/Contents/Resources', distDir: '/src/apps/desktop/dist', platform: 'darwin', arch: 'x64' };
    expect(bundledGitDir({ ...mac, packaged: true })).toBe('/Applications/GitEdit.md.app/Contents/Resources/git');
    expect(bundledGitDir({ ...mac, packaged: false })).toBe('/src/apps/desktop/dist/git/mac-x64');
    expect(bundledGitDir({ ...mac, platform: 'linux', packaged: false })).toBe('/src/apps/desktop/dist/git/linux-x64');
  });

  it('gives the host a larger thread pool unless the environment sets one', () => {
    expect(hostEnv({ env: {}, packaged: true, ...base })['UV_THREADPOOL_SIZE']).toBe(HOST_THREADPOOL_SIZE);
    expect(hostEnv({ env: { UV_THREADPOOL_SIZE: '8' }, packaged: true, ...base })['UV_THREADPOOL_SIZE']).toBe('8');
  });

  it('reads the delay in whole milliseconds; anything else turns the hook off; a typo cannot hang a test run', () => {
    expect(testFsDelayMs({})).toBe(0);
    expect(testFsDelayMs({ [TEST_FS_DELAY_ENV]: ' 250 ' })).toBe(250);
    for (const bad of ['', 'slow', '-5', '1.5', '1e3']) expect(testFsDelayMs({ [TEST_FS_DELAY_ENV]: bad })).toBe(0);
    expect(testFsDelayMs({ [TEST_FS_DELAY_ENV]: '99999999' })).toBe(60_000);
  });

  it("recognises the host's write reports", () => {
    expect(isHostWritesMessage({ type: 'gitedit:writes', windowId: 3, inFlight: 1 })).toBe(true);
    expect(isHostWritesMessage({ type: 'gitedit:writes', windowId: '3', inFlight: 1 })).toBe(false);
    expect(isHostWritesMessage(null)).toBe(false);
  });
});

describe('file writes on a slow disk', () => {
  const DELAY = 1500;
  let cleanup: () => Promise<void>;
  let dir: string;
  let repo: string;
  let cores: HostCore[];

  beforeEach(async () => {
    const t = await tempDir('gsd-');
    cleanup = t.cleanup;
    dir = t.dir;
    await isolateGit(dir);
    repo = join(dir, 'repo');
    await mkdir(repo);
    git(repo, ['init', '-q']);
    await writeFile(join(repo, 'page.md'), 'old\n');
    cores = [];
  });

  afterEach(async () => {
    for (const c of cores) await c.dispose().catch(() => {});
    await cleanup();
  });

  /** A host with the slow-disk hook on, its main connection and one window's workspace worker on the open repository. */
  const start = async (o: Partial<HostCoreOptions> = {}): Promise<{ core: HostCore; main: MainClient; worker: Client; repoId: string }> => {
    const core = makeCore(join(dir, 'ud'), { askpass: false, mcp: false, testFsDelayMs: DELAY, ...o });
    cores.push(core);
    await core.ready;
    const main = connectMain(core, { trashItem: async () => {} });
    await main.remote.allowRepositoryFolders([repo]);
    const worker = connect(core, { purpose: 'host:workspace-worker', windowId: 7 });
    const { repoId } = await worker.remote.openRepository(repo);
    return { core, main, worker, repoId };
  };

  it('a quit lets a write that reached the host finish first: the file has the new bytes when the host stops (regression)', async () => {
    const { core, worker, repoId } = await start();
    const st = await worker.remote.fsStat(repoId, 'page.md');
    // The workspace worker's checked write of a page's last edits; then the app quits (the host stops and exits).
    worker.remote.fsWriteFile(repoId, 'page.md', enc('new\n'), { ifMtime: st!.mtimeMs }).catch(() => {});
    await waitFor(() => core.writesInFlight() === 1);
    await core.dispose();
    expect(await readFile(join(repo, 'page.md'), 'utf8')).toBe('new\n');
    expect(core.writesInFlight()).toBe(0);
  });

  it('tells main how many writes each window has running', async () => {
    const reports: [number, number][] = [];
    const { worker, repoId } = await start({ onWrites: (windowId, inFlight) => void reports.push([windowId, inFlight]) });
    const t = Date.now();
    await Promise.all([worker.remote.fsWriteFile(repoId, 'a.md', enc('a')), worker.remote.fsWriteFile(repoId, 'b.md', enc('b'))]);
    // The slow-disk hook made them slow.
    expect(Date.now() - t).toBeGreaterThanOrEqual(DELAY - 50);
    expect(reports).toEqual([
      [7, 1],
      [7, 2],
      [7, 1],
      [7, 0],
    ]);
    // A write that fails at once (no such repository) is counted and ends too.
    await expect(worker.remote.fsWriteFile('nope', 'c.md', enc('c'))).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect(reports.slice(4)).toEqual([
      [7, 1],
      [7, 0],
    ]);
  });

  it('the slow-disk hook slows app data writes too', async () => {
    const { main } = await start();
    const ui = connect(cores[0]!, { purpose: 'host', windowId: 7 });
    const t = Date.now();
    await ui.remote.appDataSet('recent', ['page.md']);
    expect(Date.now() - t).toBeGreaterThanOrEqual(DELAY - 50);
    ui.close();
    main.close();
  });

  it('a quit waits for running writes at most writeDrainMs', async () => {
    const { core, worker, repoId } = await start({ writeDrainMs: 100 });
    worker.remote.fsWriteFile(repoId, 'page.md', enc('late\n')).catch(() => {});
    await waitFor(() => core.writesInFlight() === 1);
    const t = Date.now();
    await core.dispose();
    expect(Date.now() - t).toBeLessThan(DELAY - 200);
  });
});
