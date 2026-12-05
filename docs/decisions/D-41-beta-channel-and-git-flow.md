# D-41: A beta channel, released from develop (git flow)

Status: Accepted; release branches, the release commit by hand and releasing from a machine superseded by D-47 ·
Date: 2026-10-22 · Amends: D-26 (`pnpm ship` per channel, guarded by branch and tests), D-35
(one update feed per channel)

## Context

Every change merged into `main` went to every user with the next `pnpm ship`. There was no way to let a few people try
new features first, and nothing tied a deploy to a tested commit: `pnpm ship` deployed the working tree as it was
and ran typecheck, lint and Vitest, but not the Playwright suites. What the beta has to fit:

- Releases stay manual, from a maintainer's machine (D-26), and still only the Windows installer and the website are
  shipped.
- The installed app updates itself from the website (D-35, electron-updater's generic provider). A beta must update to
  new betas, and an installed production app must never be offered a beta.
- The installers live in one private bucket behind the website's presigned redirects (D-25, D-31); the website is one
  Railway service.
- electron-updater compares versions with semver and never installs an older one unless told to.

Requirements touched: NFR-07 (only verified code runs), NFR-08 (no telemetry).

## Decision

- **Git flow, simplified.** `develop` is the integration branch: feature branches start from it and their pull
  requests target it. `main` is production and only receives release branches through a pull request. A beta release
  is a `beta/<version>` branch from `develop`, merged back into `develop` after the deploy; a production release is a
  `release/<version>` branch from `develop` with the fixes and the release commit, merged into `develop` and proposed
  to `main`. Every release is tagged `v<version>`. The steps are in [docs/RELEASING.md](../RELEASING.md).
- **The beta is a separate app, GitEdit.md Beta**, built from the same sources with electron-builder settings merged
  over `electron-builder.yml` (`apps/desktop/scripts/release-channels.mjs`): its own `appId` (`md.gitedit.desktop.beta`:
  the Windows AppUserModelID and the NSIS uninstall entry, which main sets too, `appIdFor()`), product name (install
  folder, Start menu, taskbar), package name (Electron's app name: its own `userData` folder, settings and
  single-instance lock; electron-updater's own cache folder) and installer names (`GitEdit.md-Beta-Setup.exe`). It
  installs next to GitEdit.md, so trying the beta never replaces the released app or its settings.
- **Beta versions are `x.y.z-beta.n`**: the minor after the production version, `n` one more than the newest published
  beta of that minor (`nextBetaVersion()`; `pnpm release:version beta`). They are set at build time
  (`extraMetadata.version`) and never committed, so `apps/desktop/package.json` and the release notes keep the
  production version (D-29). Beta versions only grow: after production 0.11.0 the betas go on at 0.12.0-beta.1, a
  patch release keeps them at the same minor. Betas have no release notes; the app shows no "What's new" for them.
- **One update feed per channel, same URL.** The beta's publish settings add `channel: beta`, so electron-builder
  writes `beta.yml` / `beta-linux.yml` and the beta's `app-update.yml` asks for those; production keeps `latest.yml`.
  Both live under the website's `/updates/`, which `WEBSITE_URL` already bakes into every installed app. Beta
  installers sit under `beta/v<version>/` in the bucket with their own manifest (`beta/downloads.json`), versions file
  in the image (`nginx/beta-versions.json`) and routes (`/download/beta/<platform>[/<version>]`,
  `/updates/beta/v<version>/<installer>[.blockmap]`), all in `CHANNELS` of `apps/website/nginx/download.js`.
- **The website offers the beta** in a box under the download list, one row per published beta build with its version
  and size; without a published beta the box is left out. The release notes page lists production versions only.
- **Reusable scripts, one per job:** `pnpm test:all` (every suite, the Playwright ones included), `pnpm
  build:installer [--channel beta]`, `pnpm release:version`, and `pnpm ship --channel production|beta`
  (`pnpm ship:production`, `pnpm ship:beta`). `pnpm ship` needs the channel, refuses to ship from another branch than
  the channel's or with uncommitted changes, never ships a version older than the channel's newest, runs `pnpm
  test:all` unless it already passed on the same commit with a clean working tree (a stamp under
  `node_modules/.cache`), and tags the commit after the smoke test.

## Consequences

- People can try what is in `develop` without giving up the released app; each app updates within its own channel.
- Two apps on one machine have separate settings: the beta starts without the API key, recent repositories or
  dictionaries of the released app. Its AI tools connect to it as their own MCP server entry.
- The website is one site. Every deploy builds it from the branch being shipped, so website changes merged into
  `develop` go live with the next beta release, and the beta's copy shows both channels from the bucket.
- A deploy runs every test suite, so it takes longer (the Playwright suites and a second desktop build); the stamp
  saves the second run when `pnpm test:all` already passed on that commit.
- There is no rollback: installed apps never update to an older version, so a bad release is fixed forward (the next
  beta, or a patch release).
- macOS and Linux betas are configured (installer names, feeds) but not shipped, like their production builds.
