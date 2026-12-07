/**
 * What main hands the host utilityProcess when it starts it (its environment, the test hooks) and the messages the
 * host sends main on its parent port (IMPLEMENTATION 2.3; NFR-05, D-36 slow-disk audit). Owner: desktop. Node-free and
 * Electron-free: main and the host both import it, and `test/host-slow-disk.test.ts` checks what a packaged build
 * keeps.
 */
import { APP_VERSION_ENV, BUNDLED_GIT_ENV, TEST_LINK_ORIGINS_ENV, USER_DATA_ENV } from '../shared/constants';

/**
 * Test only: the slow-disk hook for end-to-end tests. When it is set and the app is not packaged, every file write in
 * the host (page and diagram writes, renames, deletes, new folders, app data) takes this many milliseconds longer,
 * as on an old disk or one another program keeps busy. Main drops it for packaged builds ({@link hostEnv}).
 */
export const TEST_FS_DELAY_ENV = 'GITEDIT_TEST_FS_DELAY_MS';

/** The slow-disk hook's upper bound: a typo cannot make a test run hang for hours. */
const MAX_TEST_FS_DELAY_MS = 60_000;

/**
 * libuv's thread pool size for the host (`UV_THREADPOOL_SIZE`). Every file system call of the host shares it; with
 * libuv's default of 4, a few writes whose `fsync` hangs on a busy disk (pages, diagrams, app data) would hold up the
 * reads behind them (opening a page, its images). Kept when the environment already sets one.
 */
export const HOST_THREADPOOL_SIZE = '16';

/** Host → main (parent port): the number of file writes the window's connections have running changed. */
export interface HostWritesMessage {
  readonly type: 'gitedit:writes';
  /** The window's webContents id (the `windowId` main gave the host with each port). */
  readonly windowId: number;
  /** Writes running now (file writes, renames, deletes, new folders). */
  readonly inFlight: number;
}

export function isHostWritesMessage(m: unknown): m is HostWritesMessage {
  const x = m as Partial<HostWritesMessage> | null;
  return typeof x === 'object' && x !== null && x.type === 'gitedit:writes' && typeof x.windowId === 'number' && typeof x.inFlight === 'number';
}

/**
 * The host's environment: main's own, plus the user data folder, the app version, the folder of the git that ships
 * with the app ({@link BUNDLED_GIT_ENV}) and the thread pool size. The e2e hooks ({@link TEST_FS_DELAY_ENV},
 * `TEST_LINK_ORIGINS_ENV`) never reach the host of a packaged build, whatever the environment says. A development build
 * keeps a bundled-git folder the environment already names (tests); a packaged build always uses its own.
 */
export function hostEnv(o: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly packaged: boolean;
  readonly userDataDir: string;
  readonly appVersion: string;
  /** `<resources>/git` (packaged) or `dist/git/<os>-<arch>` (development). */
  readonly bundledGitDir: string;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...o.env, [USER_DATA_ENV]: o.userDataDir, [APP_VERSION_ENV]: o.appVersion };
  if (o.packaged || !env[BUNDLED_GIT_ENV]) env[BUNDLED_GIT_ENV] = o.bundledGitDir;
  env['UV_THREADPOOL_SIZE'] ||= HOST_THREADPOOL_SIZE;
  if (o.packaged) {
    delete env[TEST_LINK_ORIGINS_ENV];
    delete env[TEST_FS_DELAY_ENV];
  }
  return env;
}

/**
 * Where the git that ships with the app is (Q-02): next to the app in `resources/git` when it is installed
 * (electron-builder.yml `extraResources`), else in the build's `dist/git/<os>-<arch>` (`stage-native.mjs`), where `distDir`
 * is the build's `dist` folder. `os` and `arch` are Node's `process.platform` and `process.arch`.
 */
export function bundledGitDir(o: {
  readonly packaged: boolean;
  readonly resourcesPath: string;
  readonly distDir: string;
  readonly platform: string;
  readonly arch: string;
}): string {
  if (o.packaged) return `${o.resourcesPath}/git`.replace(/\//g, o.platform === 'win32' ? '\\' : '/');
  const os = o.platform === 'win32' ? 'win' : o.platform === 'darwin' ? 'mac' : o.platform;
  return `${o.distDir}/git/${os}-${o.arch}`.replace(/\//g, o.platform === 'win32' ? '\\' : '/');
}

/** The slow-disk hook's delay from the host's environment ({@link TEST_FS_DELAY_ENV}); `0` when it is off or invalid. */
export function testFsDelayMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[TEST_FS_DELAY_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 0;
  return Math.min(Number(raw), MAX_TEST_FS_DELAY_MS);
}
