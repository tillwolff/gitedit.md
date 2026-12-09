/** Shared by main, preload, host and the build scripts. */
export const DEV_SERVER_PORT = 5318;
export const DEV_SERVER_ORIGIN = `http://localhost:${DEV_SERVER_PORT}`;
/** Set by scripts/dev.mjs; when present, main loads the Vite dev server instead of `app://`. */
export const DEV_SERVER_ENV = 'GITEDIT_DEV_SERVER_URL';
/** Set by scripts/dev.mjs: the fetched draw.io webapp folder (packages/drawio/vendor/<version>, D-17). */
export const DEV_DRAWIO_DIR_ENV = 'GITEDIT_DEV_DRAWIO_DIR';
/** Main → host: the Electron `userData` folder (app data, drafts, askpass scripts). */
export const USER_DATA_ENV = 'GITEDIT_USER_DATA';
/**
 * e2e only: comma-separated origins (`http://127.0.0.1:4100`) the external link check may reach although they are not
 * public addresses (the tests' local server). Main removes it from the host's environment in packaged builds.
 */
export const TEST_LINK_ORIGINS_ENV = 'GITEDIT_TEST_LINK_ORIGINS';
/**
 * electron-builder's `appId` (electron-builder.yml). On Windows it is the AppUserModelID the installer writes into its
 * shortcuts; the packaged app sets the same ID so its windows group with a shortcut pinned to the taskbar.
 */
export const APP_ID = 'md.gitedit.desktop';
/**
 * The beta's `appId` (D-41): GitEdit.md Beta is a separate app (`scripts/release-channels.mjs`), installed next to
 * GitEdit.md with its own shortcuts, taskbar button, settings folder and update feed.
 */
export const BETA_APP_ID = 'md.gitedit.desktop.beta';
/**
 * The AppUserModelID Windows gives the Microsoft Store package (D-53): its package family name (identity name, `_`, the
 * hash of its publisher) and `!` the application ID (`storeConfig()` in scripts/release-channels.mjs; a test derives it).
 * A Store copy sets it explicitly: Electron would otherwise make up `electron.app.<name>` the first time it needs an ID
 * (`app.addRecentDocument`), and the window would leave the package's Start and taskbar entry.
 */
export const STORE_APP_USER_MODEL_ID = 'TillWolff.GitEdit.md_exm0hccpp3s5p!GitEditMd';
/**
 * The Microsoft Store package's app execution alias (D-53, build/appx-extensions.xml): AI tools start the MCP relay
 * through it, because the package's own folder changes with every Store update and a program started from there runs
 * outside the package (and so would not see the app's data folder). Windows puts it in
 * `%LOCALAPPDATA%\Microsoft\WindowsApps`.
 */
export const STORE_EXECUTION_ALIAS = 'gitedit-md.exe';

/** A release channel (D-41): production versions are `x.y.z`, the beta's `x.y.z-beta.n`. */
export type ReleaseChannel = 'production' | 'beta';

/** The channel a version belongs to: only the beta's versions carry `-beta.n`. */
export function releaseChannelOf(version: string): ReleaseChannel {
  return /^\d+\.\d+\.\d+-beta\.\d+$/.test(version) ? 'beta' : 'production';
}

/** The AppUserModelID of the channel's installer shortcuts, which the running app sets too. */
export function appIdFor(channel: ReleaseChannel): string {
  return channel === 'beta' ? BETA_APP_ID : APP_ID;
}
/**
 * The website (apps/website): its release notes page, and `/updates/`, where installed copies look for new versions
 * (D-35; the `publish` URL in electron-builder.yml, checked by a test). Copies keep asking this address for as long as
 * they run, so it must keep serving even after the website moves to its own domain.
 */
export const WEBSITE_URL = 'https://website-production-1a7d.up.railway.app';

/** The website's installer downloads (`apps/website/nginx/download.js`) an installed copy can update with. */
export type InstallerDownload = 'windows' | 'linux-deb' | 'linux-rpm';

/**
 * The installer of one version on the website (`/download/<platform>/<version>`, the beta's under `/download/beta/`),
 * for installing an update by hand when the app cannot download it itself (D-35).
 */
export function installerDownloadUrl(version: string, download: InstallerDownload): string {
  return `${WEBSITE_URL}/download/${releaseChannelOf(version) === 'beta' ? 'beta/' : ''}${download}/${version}`;
}
/** Preload argument flags (sandboxed preloads read `process.argv`). */
export const ARG_DEV = '--gitedit-dev';
export const ARG_VERSION = '--gitedit-version=';

/**
 * Whether the window has no OS title bar and the app draws the window buttons at the right end of its page header
 * (Window frame board): Windows and Linux. macOS keeps its own frame with the traffic lights.
 */
export function usesAppWindowFrame(os: 'win' | 'mac' | 'linux' | 'other'): boolean {
  return os !== 'mac';
}
/** Main → host: the app version (the MCP endpoint file and server info). */
export const APP_VERSION_ENV = 'GITEDIT_APP_VERSION';
/**
 * Main → host: the folder of the git that ships with the app (dugite-native, Q-02): `<resources>/git` when installed,
 * `dist/git/<os>-<arch>` in a development build (`hostEnv`).
 */
export const BUNDLED_GIT_ENV = 'GITEDIT_BUNDLED_GIT';
/** The argument AI tools start this program with to reach the running app over MCP (FR-AI-35). */
export const ARG_MCP = '--mcp';

/** `sk-ant-…4f2a`: enough to recognise an API key, never enough to use it (FR-AI-29). */
export function keyHint(key: string | null): string | null {
  if (!key) return null;
  const k = key.trim();
  if (k.length < 12) return '…';
  // `sk-ant-…`, `sk-proj-…`; GitHub tokens by their kind (`github_pat_…`, `gho_…`; GitHub Copilot's, D-42).
  const prefix = /^[a-z]+-[a-z]+-/i.exec(k)?.[0] ?? /^(github_pat_|gh[a-z]_)/.exec(k)?.[0] ?? k.slice(0, 3);
  return `${prefix}…${k.slice(-4)}`;
}
