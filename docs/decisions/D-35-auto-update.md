# D-35: The desktop app updates itself with electron-updater

Status: Accepted, amended by D-41 (one feed per release channel) · Date: 2026-10-15

## Context

Every new version had to be downloaded from the website and installed by hand, so most installations stayed on the
version they were installed with. IMPLEMENTATION 3.1 planned electron-updater, the updater of electron-builder, which
builds our installers. What it has to fit:

- The installers live in a private Railway bucket and reach visitors through the website's presigned redirects
  (D-25, D-31); `pnpm ship` builds and uploads them from a maintainer's machine, one OS at a time (D-26).
- The installers are unsigned (Q-03). electron-updater supports NSIS on Windows and deb and rpm on Linux without
  signing; on macOS it uses Squirrel.Mac, which needs a signed app and a zip build.
- Electron's own `autoUpdater` is no alternative: on Windows it supports only Squirrel.Windows installers, not NSIS,
  and on macOS it has the same signing requirement.

Requirements touched: NFR-07 (only verified code runs), NFR-08 (no telemetry by default), NFR-05 (no typed text is
lost when the app quits).

## Decision

- **electron-updater** (`electron-updater` 6, bundled into main) with electron-builder's **generic provider**:
  `publish: { provider: generic, url: <website>/updates }` in `electron-builder.yml`. electron-builder then writes
  `resources/app-update.yml` (the feed the app reads), `resources/package-type` for deb and rpm, the update info
  `latest.yml` (Windows) and `latest-linux.yml` next to the installers, and a `.blockmap` per installer. Nothing is
  published by electron-builder (`--publish never`).
- **`pnpm ship` publishes them.** It uploads the update info and the blockmaps next to each installer in the bucket
  (`v<version>/latest.yml`, `v<version>/GitEdit.md-Setup.exe.blockmap`), marks the builds in `downloads.json`
  (`updateInfo`, `blockmap`), and writes the newest update info of each channel into the website as
  `/updates/latest.yml` and `/updates/latest-linux.yml`, its installer URLs pointing at `v<version>/<installer>`
  (`updateInfoFor()` in `apps/website/nginx/download.js`). nginx redirects `/updates/v<version>/<installer>[.blockmap]`
  to exactly that key in the bucket (presigned, like the downloads). electron-updater picks installers by their file
  extension, so the visitors' `/download/<platform>/<version>` routes cannot serve it. With the older versions'
  blockmaps in the bucket, Windows updates download only the changed blocks, one range per request
  (`useMultipleRangeRequest: false`): the bucket answers a multi-range request with 416, which made every update
  fall back to the full installer. Main removes electron-updater's cached blockmap before every check
  (`cachedBlockmapPath()`): electron-updater writes it when a download finishes, before that version is installed, so
  after an update installed by hand or a download that was never installed it described the wrong installer and the
  differential download failed its checksum. Without it the installed version's blockmap comes from the website.
- **Downloads that cannot work stop** (`updater.ts`). Some company networks answer a range request with the whole
  installer (200 instead of 206); electron-updater accepts that, so every range of the differential download pulled the
  full file and the percentage grew past 100 % without end (1122 % from 0.11.0-beta.3 to beta.5). When more bytes
  arrive than were asked for (or than the installer has), main cancels the download and downloads the whole installer
  instead (`disableDifferentialDownload` for the rest of the session). A second overrun, or 10 minutes without a byte
  (electron-updater's request timeout does not work on Electron's `net`), ends the download with an error; Settings >
  Updates then offers the version's installer on the website (`/download/[beta/]<platform>/<version>`) to install by
  hand.
- **Verification** is electron-updater's: the SHA-512 of the download must match the update info before it is offered.
- **Automatic checks are on by default** (Settings > Updates, kept by main in `userData/updates/settings.json`): 10 s
  after start and every 6 hours, downloading what is found. The request carries the app's version in the user agent,
  as every electron-updater request does, and nothing about the user or their documents; we keep no record of it.
  This is the usual update check, not telemetry in the sense of NFR-08, and the setting turns it off. "Check now"
  works either way.
- **Installing is the user's choice** ("Restart to update" in the status bar, at the top of Welcome, which has no
  status bar, and in Settings > Updates, after a confirmation); `autoInstallOnAppQuit` is off. Main writes every
  window's pending edits first (the close guard's `before-close`, NFR-05; drafts before D-36), then calls `quitAndInstall(true, true)`: on
  Windows NSIS installs silently into the existing installation (`--updated`: shortcuts and the taskbar pin stay) and
  starts the new version; on Linux the package is installed with the system's password prompt (`pkexec`) and the app
  restarts. A failed install leaves the app running and offers "Open the installer". The installer closes `--mcp`
  relays still running from the old version (tested on Windows); the AI tools reconnect to the new one.
- `apps/desktop/src/main/updater.ts` is a thin, Electron-free layer over `autoUpdater` (its events become the
  `UpdateState` of MainApi v7); development builds, copies our installers did not install, and macOS say that they
  cannot update themselves.

## Consequences

- Installed Windows and Linux apps learn about new versions within hours of `pnpm ship`, and updating needs one click
  (and on Linux the password).
- macOS updates need code signing and a `zip` target (Q-03); until then the Mac app says to download new versions from
  the website.
- The website must keep serving `/updates/` at the URL baked into every installed app (`WEBSITE_URL`) for as long as
  old versions are in use, also after it moves to a custom domain.
- The update info is as trustworthy as the website's TLS and the bucket: nothing is signed yet. With code signing,
  electron-updater also checks the Windows installer's publisher (`publisherName`).
- A new dependency (`electron-updater` and its dependencies `builder-util-runtime`, `fs-extra`, `js-yaml`, `lazy-val`,
  `lodash.escaperegexp`, `lodash.isequal`, `semver`, `tiny-typed-emitter`), all from the electron-builder project or
  widely used.
