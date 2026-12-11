/**
 * Updates of the installed app (D-35). Owner: desktop. A thin layer over electron-updater's `autoUpdater` (the updater
 * of electron-builder, which builds our installers): it turns the updater's events into the `UpdateState` the windows
 * show (MainApi v7, `update-state`), keeps the "Check for updates automatically" setting and schedules the checks.
 * Electron-free: main passes `autoUpdater` (`test/updater.test.ts` passes a fake).
 *
 * - electron-updater reads `latest.yml` (Windows) or `latest-linux.yml` from the website's `/updates/` (the generic
 *   provider in electron-builder.yml, baked into the app as `resources/app-update.yml`); the beta, a separate app,
 *   reads `beta.yml` / `beta-linux.yml` there (its `channel`, D-41), so each only ever offers versions of its own
 *   channel. It downloads the installer it
 *   names and checks its SHA-512 before offering it; on Windows also that the installer is validly signed by the
 *   publisher in `app-update.yml` (`win.signtoolOptions.publisherName` in electron-builder.yml, D-52), else the update
 *   fails with an error. On Windows NSIS installs it silently into the existing
 *   installation (`--updated`, keeping shortcuts and the taskbar pin); deb and rpm are installed with the system's
 *   password prompt (`pkexec`). Then the app starts again.
 * - macOS is not supported: electron-updater needs a signed app and a zip build there (Q-03).
 * - Automatic checks (default on, `settings.json` in `settingsDir`): `firstCheckDelayMs` after start, then every
 *   `intervalMs`, downloading what is found. Installing is the user's choice ("Restart to update"); main writes every
 *   window's pending edits first (`prepareInstall`), because the installer stops the app soon after it starts.
 * - Downloads that cannot work are stopped (`stop`). Some company networks answer the differential download's
 *   range requests with the whole installer: electron-updater accepts that and counts every copy, so the percentage
 *   grows past 100 % without end. The first time more bytes arrive than were asked for, the download starts again as
 *   one full download; when that overruns too, or no byte arrives for `stallMs` (electron-updater has no timeout on
 *   Electron's `net`), it stops with an error, and Settings offers the installer on the website instead.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitEditError, type ErrorCode } from '@gitedit/platform';
import type { UpdateState } from '@gitedit/platform-electron';

/** The part of electron-updater's `AppUpdater` this module uses. */
export interface AppUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  /** Windows: the NSIS installer is a full installer, not a web installer (also silences electron-updater's warning). */
  disableWebInstaller: boolean;
  /** Download the whole installer instead of only its changed blocks (Windows). */
  disableDifferentialDownload: boolean;
  on(event: 'checking-for-update', listener: () => void): unknown;
  on(event: 'update-available' | 'update-not-available', listener: (info: UpdateInfoLike) => void): unknown;
  on(event: 'download-progress', listener: (info: { readonly transferred: number; readonly total: number }) => void): unknown;
  on(event: 'update-downloaded', listener: (info: UpdateInfoLike & { readonly downloadedFile: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** With `autoDownload`, the result carries the download's cancellation token and promise. */
  checkForUpdates(): Promise<CheckResultLike | null | undefined>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface CheckResultLike {
  readonly cancellationToken?: { cancel(): void };
  readonly downloadPromise?: Promise<unknown> | null;
}

export interface UpdateInfoLike {
  readonly version: string;
  readonly files: readonly { readonly size?: number }[];
}

/** The installation id every update check sends instead of a per-installation one: the same for every copy. */
export const NO_INSTALLATION_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Makes electron-updater send no installation id (privacy policy, "Updates"). Out of the box it writes a random UUID
 * to `<userData>/.updaterId` on the first check and sends it as `x-user-staging-id` with every check, for staged
 * rollouts, which GitEdit.md does not use: a persistent identifier of the installation. Replacing
 * `getOrCreateStagingUserId` (read lazily through `this` on the first check) means no file is written and every copy
 * sends the same id. `test/updater.test.ts` checks that the installed electron-updater still works this way.
 */
export function withoutInstallationId<T extends object>(updater: T): T {
  (updater as { getOrCreateStagingUserId?: () => Promise<string> }).getOrCreateStagingUserId = () => Promise.resolve(NO_INSTALLATION_ID);
  return updater;
}

/**
 * Removes the installation id that electron-updater saved in `<userDataDir>/.updaterId` before
 * {@link withoutInstallationId} (versions up to 0.11), so no persistent identifier of the installation stays on the
 * computer (privacy policy, "Updates"). A missing file is fine; other errors are passed to `log` and otherwise ignored.
 */
export async function forgetInstallationId(userDataDir: string, log: (message: string, err: unknown) => void = () => {}): Promise<void> {
  try {
    await rm(join(userDataDir, '.updaterId'), { force: true });
  } catch (err) {
    log('could not remove the old installation id', err);
  }
}

/** Why this copy cannot update itself (`UpdateState.unsupportedReason`). */
export type UnsupportedReason = NonNullable<UpdateState['unsupportedReason']>;

export interface UpdaterDeps {
  /** electron-updater's `autoUpdater`, or `null` when this copy cannot update itself (`unsupported` says why). */
  readonly updater: AppUpdaterLike | null;
  readonly unsupported: UnsupportedReason | null;
  readonly currentVersion: string;
  /** Installing asks for the administrator password (Linux packages). */
  readonly asksForPassword: boolean;
  /** Where `settings.json` lives (`<userData>/updates`). */
  readonly settingsDir: string;
  /** The version on the website's release notes page; `null` for a beta, which has none (D-41). */
  readonly releaseNotesUrl: (version: string) => string | null;
  /** The version's installer on the website, for installing by hand when the download fails. */
  readonly downloadUrl: (version: string) => string | null;
  /** Writes every window's pending edits before the installer runs (NFR-05, D-36); `installFailed` undoes what it marked. */
  readonly prepareInstall: () => Promise<void>;
  readonly installFailed: () => void;
  /**
   * Called before every check: removes electron-updater's cached blockmap (Windows, {@link cachedBlockmapPath}), so a
   * differential download compares against the blockmap of the installed version, fetched from the website.
   */
  readonly forgetCachedBlockmap?: () => void;
  readonly onState?: (state: UpdateState) => void;
  readonly log?: (message: string, err?: unknown) => void;
  readonly now?: () => Date;
  /** Default 10 s: the first automatic check waits until start-up is done. */
  readonly firstCheckDelayMs?: number;
  /** Default 6 h. */
  readonly intervalMs?: number;
  /** Default 10 min: a download that receives nothing for this long is stopped. */
  readonly stallMs?: number;
}

export interface Updater {
  state(): UpdateState;
  /** Reads the settings and schedules the automatic checks. */
  start(): Promise<void>;
  /** Starts a check (and the download of a newer version); resolves at once with the new state. */
  check(): Promise<UpdateState>;
  setAutomatic(on: boolean): Promise<UpdateState>;
  /** Writes the pending edits, then lets electron-updater run the installer and restart the app. */
  install(): Promise<void>;
  /** The downloaded installer, or `null`. */
  installerFile(): string | null;
  dispose(): void;
}

const SETTINGS_FILE = 'settings.json';
const DEFAULT_FIRST_CHECK_DELAY_MS = 10_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60_000;
const DEFAULT_STALL_MS = 10 * 60_000;

/**
 * electron-updater's cached blockmap on Windows, `%LOCALAPPDATA%\<updaterCacheDirName>\current.blockmap`, from the text
 * of `resources/app-update.yml`; `null` without `updaterCacheDirName`.
 *
 * A differential download compares the new installer's blockmap with the one of the installer kept in that folder
 * (`installer.exe`, which every NSIS install replaces). electron-updater takes the old blockmap from this file when it
 * exists, but writes it as soon as a download finishes, before that version is installed. After an update installed
 * by hand from the website, or a download that was never installed, it describes another installer: the differential
 * download then fails its checksum and the whole installer (about 270 MB) is downloaded. Without the file it fetches
 * the installed version's blockmap (`/updates/v<version>/<installer>.blockmap`, about 300 KB).
 */
export function cachedBlockmapPath(appUpdateYml: string, localAppData: string): string | null {
  const name = /^updaterCacheDirName: *['"]?([^'"\r\n]+?)['"]? *$/m.exec(appUpdateYml)?.[1];
  return name && !/[\\/]|^\.\.?$/.test(name) ? join(localAppData, name, 'current.blockmap') : null;
}

/**
 * An electron-updater failure in the app's words: network problems are `NETWORK`, the rest says what failed. Settings
 * adds to a failed download that the installer can be downloaded from the website instead.
 */
export function updateError(err: unknown, during: 'check' | 'download' | 'install'): { readonly code: ErrorCode; readonly message: string } {
  const text = err instanceof Error ? err.message : String(err);
  const first = text.split('\n')[0]!.slice(0, 300);
  if (during === 'install') return { code: 'IO_ERROR', message: `The update could not be installed: ${first}` };
  if (/net::ERR_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(text))
    return {
      code: 'NETWORK',
      message: during === 'download' ? 'The connection broke off during the download.' : 'Checking for updates failed. Check the connection and try again.',
    };
  if (/sha512 checksum mismatch/i.test(text)) return { code: 'CONFLICT', message: 'The download does not match its checksum, so it was not kept.' };
  if (during === 'download') return { code: 'NETWORK', message: `The download failed: ${first}` };
  if (/\b404\b|Cannot find channel/i.test(text)) return { code: 'NOT_FOUND', message: 'The website has no update information for this computer yet.' };
  return { code: 'INTERNAL', message: `Updating failed: ${first}` };
}

/** Why a running download was stopped (`stop`). */
const BLOCKED: Readonly<Record<'overrun' | 'stalled', { readonly code: ErrorCode; readonly message: string }>> = {
  overrun: { code: 'NETWORK', message: 'More data arrived than the update has, so the network (a firewall or proxy) probably changes the download.' },
  stalled: { code: 'NETWORK', message: 'The download stopped receiving data, so the network (a firewall or proxy) probably blocks it.' },
};

export function createUpdater(deps: UpdaterDeps): Updater {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string, err?: unknown) => console.error(`[updates] ${message}`, err ?? ''));
  const interval = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const stallMs = deps.stallMs ?? DEFAULT_STALL_MS;
  const updater = deps.updater;
  let state: UpdateState = {
    supported: updater !== null,
    unsupportedReason: updater === null ? (deps.unsupported ?? 'not-installed') : null,
    currentVersion: deps.currentVersion,
    automatic: true,
    phase: 'idle',
    available: null,
    progress: null,
    lastCheckedAt: null,
    error: null,
    asksForPassword: deps.asksForPassword,
    installerReady: false,
  };
  let downloadedFile: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  /** The running check's download (electron-updater's cancellation token), so `stop` can cancel it. */
  let download: CheckResultLike | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const set = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    deps.onState?.(state);
  };
  const versionOf = (info: UpdateInfoLike) => ({
    version: info.version,
    size: info.files.find((f) => typeof f.size === 'number')?.size ?? 0,
    releaseNotesUrl: deps.releaseNotesUrl(info.version),
    downloadUrl: deps.downloadUrl(info.version),
  });

  const clearStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
  };
  /** (Re)arms the stall timer while downloading: called when the download starts and on every progress event. */
  const armStall = () => {
    clearStall();
    stallTimer = setTimeout(() => stop('stalled'), stallMs);
    (stallTimer as { unref?: () => void }).unref?.();
  };
  /**
   * Stops a download that cannot work. The first overrun downloads the whole installer instead (a network that does
   * not answer range requests serves whole files); anything else ends in an error with the website as the way out.
   */
  const stop = (why: 'overrun' | 'stalled') => {
    clearStall();
    if (!updater || state.phase !== 'downloading') return;
    const running = download;
    download = null;
    running?.cancellationToken?.cancel();
    if (why === 'overrun' && !updater.disableDifferentialDownload) {
      log('the differential download received more than it asked for; downloading the whole installer');
      updater.disableDifferentialDownload = true;
      set({ progress: { received: 0, total: state.available?.size ?? 0 } });
      // electron-updater accepts a new download only once the cancelled one has settled.
      const again = () => {
        if (!disposed && state.phase === 'downloading') startCheck();
      };
      void Promise.resolve(running?.downloadPromise).then(again, again);
      return;
    }
    log(`the download was stopped (${why})`);
    set({ phase: 'idle', progress: null, error: BLOCKED[why] });
  };

  if (updater) {
    // The download starts as soon as a newer version is found; installing waits for the user.
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.disableDifferentialDownload = false;
    updater.on('checking-for-update', () => {
      // A downloaded update stays offered while the website is asked again.
      set({ phase: state.phase === 'ready' ? 'ready' : 'checking', error: null });
    });
    updater.on('update-not-available', () => {
      downloadedFile = null;
      set({ phase: 'idle', available: null, progress: null, installerReady: false, lastCheckedAt: now().toISOString() });
    });
    updater.on('update-available', (info) => {
      const offered = versionOf(info);
      const same = state.phase === 'ready' && state.available?.version === info.version;
      // electron-updater empties its pending folder before it downloads another version: a waiting installer is gone.
      if (!same) downloadedFile = null;
      set({
        available: offered,
        lastCheckedAt: now().toISOString(),
        ...(same ? {} : { phase: 'downloading' as const, progress: { received: 0, total: offered.size }, installerReady: false, error: null }),
      });
      if (!same) armStall();
    });
    updater.on('download-progress', (p) => {
      if (state.phase !== 'downloading') return;
      // Neither a range nor the whole file is ever longer than asked for, nor than the installer itself.
      const size = state.available?.size ?? 0;
      if ((p.total > 0 && p.transferred > p.total) || (size > 0 && p.transferred > size)) return stop('overrun');
      armStall();
      set({ progress: { received: p.transferred, total: p.total } });
    });
    updater.on('update-downloaded', (info) => {
      clearStall();
      download = null;
      downloadedFile = info.downloadedFile;
      set({ phase: 'ready', available: versionOf(info), progress: null, installerReady: true, error: null });
    });
    updater.on('error', (err) => {
      if (disposed) return;
      log('failed', err);
      clearStall();
      download = null;
      const during = state.phase === 'installing' ? 'install' : state.phase === 'downloading' ? 'download' : 'check';
      if (during === 'install') deps.installFailed();
      set({ phase: downloadedFile ? 'ready' : 'idle', progress: null, error: updateError(err, during) });
    });
  }

  const startCheck = () => {
    if (!updater) return;
    try {
      deps.forgetCachedBlockmap?.();
    } catch (err) {
      log('could not remove the cached blockmap', err);
    }
    // Failures also arrive as the `error` event, which sets the state.
    updater.checkForUpdates().then(
      (result) => {
        // Only a check that found a newer version carries a download.
        download = result?.cancellationToken ? result : null;
      },
      (err: unknown) => log('check failed', err),
    );
  };

  const runCheck = () => {
    if (!updater || disposed || state.phase === 'installing' || state.phase === 'checking' || state.phase === 'downloading') return;
    startCheck();
  };

  const schedule = (delayMs: number) => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!state.automatic || !updater || disposed) return;
    timer = setTimeout(() => {
      runCheck();
      schedule(interval);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };

  async function writeSettings(): Promise<void> {
    await mkdir(deps.settingsDir, { recursive: true });
    const tmp = join(deps.settingsDir, `${SETTINGS_FILE}.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify({ automatic: state.automatic }) + '\n');
    await rename(tmp, join(deps.settingsDir, SETTINGS_FILE));
  }

  return {
    state: () => state,
    async start() {
      try {
        const saved = JSON.parse(await readFile(join(deps.settingsDir, SETTINGS_FILE), 'utf8')) as { automatic?: unknown };
        if (typeof saved.automatic === 'boolean') set({ automatic: saved.automatic });
      } catch {
        // No settings yet (or unreadable): the defaults.
      }
      schedule(deps.firstCheckDelayMs ?? DEFAULT_FIRST_CHECK_DELAY_MS);
    },
    async check() {
      if (!updater) throw new GitEditError('UNSUPPORTED', 'This copy of GitEdit cannot update itself. Download new versions from the website.');
      runCheck();
      // A manual check restarts the automatic rhythm.
      schedule(interval);
      return state;
    },
    async setAutomatic(on) {
      set({ automatic: on });
      await writeSettings();
      schedule(on && state.lastCheckedAt === null ? (deps.firstCheckDelayMs ?? DEFAULT_FIRST_CHECK_DELAY_MS) : interval);
      return state;
    },
    async install() {
      if (!updater || state.phase !== 'ready' || !state.installerReady || !downloadedFile) throw new GitEditError('CONFLICT', 'No update is ready to install.');
      set({ phase: 'installing', error: null });
      try {
        await deps.prepareInstall();
      } catch (err) {
        deps.installFailed();
        // The user kept the window open because some changes could not be written (D-36): not an install error.
        set({ phase: 'ready', error: GitEditError.is(err) && err.code === 'CANCELLED' ? null : updateError(err, 'install') });
        throw err;
      }
      // Silent, and the new version starts afterwards. A failure arrives as the `error` event.
      updater.quitAndInstall(true, true);
    },
    installerFile: () => (state.installerReady ? downloadedFile : null),
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      clearStall();
    },
  };
}
