# Releasing

How GitEdit.md is released (D-41, D-47): two release channels, beta and production, built and deployed by GitHub
Actions. A production release is a pull request from `develop` into `main`; merging it releases. A beta is started by
hand. What gets released is the Windows desktop app and the website; macOS and Linux builds are not part of the
process yet. Only the repository owner releases; contributors never need any of this.

## Branches

The repository follows git flow, simplified:

| Branch | Starts from | Merges into | What it is |
| --- | --- | --- | --- |
| `develop` | | | Integration. Every change lands here first, through a pull request. Betas are released from it. |
| `main` | | | Production. It only receives pull requests from `develop` (or `hotfix/*`), opened by the owner; merging one releases it. |
| feature branches (`feature/<topic>`, `claude/<name>`, ...) | `develop` | `develop`, through a pull request | One change each. |
| `hotfix/<topic>` | `main` | `main`, through a pull request | A fix released without what else is on `develop`. The release merges it back into `develop`. |

```text
feature/x ──PR──▶ develop ──PR (owner)──▶ main ──Release workflow──▶ release commit, installers, website, tag
                     ▲                                 │
                     └──────── main merged back ───────┘
develop ──Beta release (Run workflow)──▶ GitEdit.md Beta, tag
```

Every release is tagged `v<version>` on the commit it shipped.

## Channels

| | Production | Beta |
| --- | --- | --- |
| Ships from | `main`, when a pull request from `develop` (or `hotfix/*`) is merged | `develop`, started by hand |
| Version | `x.y.z`, set by the release commit the Release workflow makes, from `## Next` | `x.y.z-beta.n`, computed, never committed: the minor after the production version, `n` counting up (`pnpm release:version beta`) |
| Release notes | `docs/RELEASE_NOTES.md` (D-29), on the website's `/release-notes` and in the GitHub Release | none |
| App | GitEdit.md (`md.gitedit.desktop`) | GitEdit.md Beta (`md.gitedit.desktop.beta`): a separate app with its own install folder, shortcuts, taskbar button and settings, so it installs next to GitEdit.md |
| Windows installer | `GitEdit.md-Setup.exe`, `/download/windows` | `GitEdit.md-Beta-Setup.exe`, `/download/beta/windows` |
| In the bucket | `v<version>/…`, manifest `downloads.json` | `beta/v<version>/…`, manifest `beta/downloads.json` |
| Update feed (D-35) | `/updates/latest.yml` | `/updates/beta.yml` |
| On the website | the download list, the release notes | the Beta box under the download list |

**Updates are separate per channel.** Each app reads only its own feed: an installed GitEdit.md is never offered a
beta, and GitEdit.md Beta is only ever offered the next beta. Beta versions only grow (`0.11.0-beta.2`,
`0.11.0-beta.3`, and after the production release of 0.11.0 `0.12.0-beta.1`), so every installed beta finds the next
one newer. To switch channels, install the other app; both can stay installed.

**The website is one site.** Every deploy, beta or production, builds the website from the branch it ships and shows
both channels from the bucket. A website change merged into `develop` therefore goes live with the next beta or production release.

## How a production release runs

1. **Release pull request.** The owner opens a pull request from `develop` into `main` (title: "Release"). Release PR
   checks (`.github/workflows/release-pr.yml`) run every test suite (`pnpm test:all`), build the Windows installer
   once and run the release check: `pnpm release:commit apply` makes the release commit's change in its checkout (the
   version from `## Next`, the newest published version read from the website's `/updates/latest.yml`) and the
   website's tests and build run on it. "Ready to release" turns green when all of them passed. Read `## Next` once
   more as a user would (CLAUDE.md "Release notes"); fixes go into `develop` through their own pull requests, and the
   release pull request picks them up.
2. **Merge.** The Release workflow (`release.yml`) then:
   1. commits `chore(desktop): release <version>` on `main`: the version in `apps/desktop/package.json`, `## Next`
      renamed to `## <version> (<day of the merge>)`, a new, empty `## Next`. New or Improved entries make a new
      minor version, Fixed or Security only a patch;
   2. merges `main` into `develop`, and pushes it only if the version's section reads the same on both;
   3. builds the installer on a GitHub-hosted Windows runner (`pnpm ship --build-only`) and uploads it as a workflow
      artifact;
   4. publishes it (`pnpm ship --from`): uploads to the bucket, deploys the website, smoke-tests both channels;
   5. tags the release commit `v<version>` and creates the GitHub Release with the version's section.
3. **Check** the run under Actions, the website and the GitHub Release.

## How a beta release runs

Actions › Beta release › Run workflow, on `develop`. It computes the next beta version from the bucket
(`pnpm release:version beta`), runs every test suite, builds GitEdit.md Beta on Windows, publishes it like a
production release and tags `develop`'s commit `v<version>`. A beta has no version commit and no release notes.

Releases and betas share one queue, so only one deploys at a time. GitHub keeps only one waiting run per queue: a beta
started while a release runs is cancelled if another merge into `main` arrives before it starts. Start it again then.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm test:all` | Every check and test suite: `format:check`, `typecheck`, `lint`, `test` (all Vitest projects), `e2e` (desktop build, Playwright web and electron) and the Playwright suites of `@gitedit/ui` and `@gitedit/editor`. Runs all of them and lists every failure; `--bail` stops at the first, `--only lint,test` runs some. A full pass on a clean working tree is recorded, so `pnpm ship` of the same commit does not run them again. |
| `pnpm release:commit plan` / `apply` | What the next production release does (`release`, `reship` or `nothing`) and its version; `apply` writes the release commit's changes into the working tree. `notes <version>` prints a version's section, `check-merge <version> <ref>` compares it with another branch. Needs no credentials. |
| `pnpm build:installer` | The production installers for this OS into `apps/desktop/release/`, deploying nothing. `--channel beta` builds GitEdit.md Beta (version `<next minor>-beta.0` unless `--version` names one; a local build that updates to the next real beta). |
| `pnpm release:version beta` | The version of the next beta, from what is published (reads the bucket). `production` shows the version in `apps/desktop/package.json` next to the newest published one. |
| `pnpm ship:beta` / `pnpm ship:production` | Deploys the channel (`pnpm ship --channel beta`): preflight, `pnpm test:all` (unless it passed on this commit), Railway project, installers, upload to the bucket, website, smoke test, tag `v<version>`. The workflows run it in two halves: `--build-only --out <dir>` (no credentials) and `--from <dir>` (with the Railway token). `--dry-run` changes nothing on Railway; `--skip-checks`, `--allow-dirty` and `--any-branch` lift the guards. Details: [the website README](../apps/website/README.md#deploy). |
| `pnpm railway:check` | Whether the Railway login or token reaches everything `pnpm ship` needs, without changing anything (the Railway check workflow). |

The code is in `scripts/` (`ship.mjs`, `release-commit.mjs`, `test-all.mjs`, `build-installer.mjs`,
`release-version.mjs`, `railway-check.mjs`, shared parts in `scripts/lib/`), the workflows in `.github/workflows/`,
the channel settings of the desktop build in `apps/desktop/scripts/release-channels.mjs`, the bucket keys and routes
in `apps/website/nginx/download.js`.

## Repository setup (once, by the owner)

- **Environments** (Settings › Environments): `production`, deployment branch `main` only, and `beta`, deployment
  branch `develop` only. Secrets (all of them secrets, never variables: the repository's Actions logs are public, and
  GitHub masks only secrets):
  - `RAILWAY_TOKEN` (both environments): a Railway project token for the GitEdit.md project (Railway › project
    settings › Tokens). If it cannot reach the bucket, a workspace token as `RAILWAY_API_TOKEN` plus the project's ID
    as `RAILWAY_PROJECT_ID`.
  - `RELEASE_DEPLOY_KEY` (`production` only, never `beta`: it can bypass `main`'s rulesets, and workflow code on
    `develop` must not hold it): the private half of an SSH key whose public half is a deploy key with write access
    (Settings › Deploy keys). Create it locally (`ssh-keygen -t ed25519 -N "" -f release-key`), add both halves, then
    delete the files. It must be the repository's only deploy key with write access.
- **Rulesets** (Settings › Rules): `develop` (pull request required, required check "Checks", bypass: the owner and
  deploy keys); `main` (pull request required, "Restrict updates", bypass: the owner and deploy keys); `main` checks
  (required check "Ready to release", bypass: deploy keys only); release tags `v*`, excluding `v*-beta.*` (restrict
  creations, updates and deletions, bypass: the owner and deploy keys); beta tags `v*-beta.*` (restrict updates and
  deletions, block force pushes, bypass: the owner), so the Beta release workflow's own token can create a beta tag
  but nobody else can move or delete one.
- **Actions** (Settings › Actions › General): workflow permissions read-only, Actions may not create or approve pull
  requests; once public, require approval for workflows from all external contributors.
- After adding or renewing `RAILWAY_TOKEN`, run Actions › Railway check (from `develop` for `beta`, from `main` for
  `production`).

## Releasing from a machine (fallback)

When GitHub Actions cannot release, the owner can release from a Windows PC with the Railway CLI logged in and linked
(`railway login`, `railway link`, project `gitedit.md`), Node and pnpm as in the root `package.json`, `pnpm install`
and Playwright's Chromium (`pnpm --filter @gitedit/e2e exec playwright install chromium`):

- **Beta:** on an up-to-date `develop`, `pnpm ship:beta` (it computes the version), then
  `git push origin v<version>`.
- **Production:** on `main` with the release commit (`pnpm release:commit apply`, commit
  `chore(desktop): release <version>`), `pnpm ship:production`, push `main` and the tag, then merge `main` into
  `develop`.

## When something goes wrong

- **Release PR checks fail:** fix it in `develop` (or the `hotfix/*` branch) through a pull request; the checks run
  again on the release pull request.
- **The Release workflow fails before publishing** (build, upload): re-run the failed jobs. The release commit is
  reused, and so is the version: when `apps/desktop/package.json` is ahead of the newest published version, the next
  run ships that version again instead of skipping it.
- **"Merge main into develop" fails:** an entry merged into `develop` meanwhile conflicts with the release commit, or
  landed in the released section. The release itself goes on. Merge `main` into `develop` by hand through a pull
  request and keep the new entries under `## Next`.
- **The deploy fails after the upload** (website, smoke test): re-run the failed jobs. Shipping the same version again
  replaces its uploads.
- **The Railway token no longer works:** create a new one, replace `RAILWAY_TOKEN` in both environments, run the
  Railway check.
- **A release has a bad bug:** there is no rollback, because installed apps never update to an older version. Fix
  forward: the next beta, or a patch through `hotfix/<topic>` into `main`.
