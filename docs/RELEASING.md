# Releasing

How GitEdit.md is released (D-41): two release channels, beta and production, shipped by hand from a maintainer's
machine with the scripts below (D-26). There is no CI, and pushing to GitHub deploys nothing. What gets released is
the Windows desktop app and the website; macOS and Linux builds have to be shipped from those systems and are not part
of the process yet.

## Branches

The repository follows git flow, simplified:

| Branch | Starts from | Merges into | What it is |
| --- | --- | --- | --- |
| `develop` | | | Integration. Every change lands here first. Beta releases are made from it. |
| `main` | | | Production. It only receives release branches, through a pull request. |
| feature branches (`feature/<topic>`, or a worktree branch such as `claude/<name>`) | `develop` | `develop`, through a pull request | One change each. |
| `beta/<version>` (`beta/0.11.0-beta.2`) | `develop` | `develop`, merged directly | One beta release and the fixes it needed. |
| `release/<version>` (`release/0.11.0`) | `develop` | `develop` (directly) and `main` (pull request) | One production release: its fixes and the release commit. |

```text
feature/x ──PR──▶ develop ──▶ beta/0.11.0-beta.2 ──ship:beta──▶ merged back into develop
                     │
                     └──────▶ release/0.11.0 ──ship:production──▶ merged into develop, PR to main
```

Every release is tagged `v<version>` on the commit it shipped (`pnpm ship` does it). Fixes found during a release are
committed on the release branch, so they reach `develop` with the merge.

## Channels

| | Production | Beta |
| --- | --- | --- |
| Ships from | `release/<version>` (or `main`) | `beta/<version>` (or `develop`) |
| Version | `x.y.z`, set by the release commit in `apps/desktop/package.json` | `x.y.z-beta.n`, computed, never committed: the minor after the production version, `n` counting up (`pnpm release:version beta`) |
| Release notes | `docs/RELEASE_NOTES.md` (D-29), on the website's `/release-notes` | none |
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
both channels from the bucket. A website change merged into `develop` therefore goes live with the next beta release.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm test:all` | Every check and test suite: `format:check`, `typecheck`, `lint`, `test` (all Vitest projects), `e2e` (desktop build, Playwright web and electron) and the Playwright suites of `@gitedit/ui` and `@gitedit/editor`. Runs all of them and lists every failure; `--bail` stops at the first, `--only lint,test` runs some. A full pass on a clean working tree is recorded, so `pnpm ship` of the same commit does not run them again. |
| `pnpm build:installer` | The production installers for this OS into `apps/desktop/release/`, deploying nothing. `--channel beta` builds GitEdit.md Beta (version `<next minor>-beta.0` unless `--version` names one; a local build that updates to the next real beta). |
| `pnpm release:version beta` | The version of the next beta and its branch name, from what is published (reads the bucket). `production` shows the version in `apps/desktop/package.json` next to the newest published one. |
| `pnpm ship:beta` / `pnpm ship:production` | Deploys the channel (`pnpm ship --channel beta`): preflight (branch, clean working tree, version, release notes for production), `pnpm test:all` (unless it passed on this commit), Railway project, installers, upload to the bucket, website, smoke test, tag `v<version>`. `--dry-run` changes nothing on Railway; `--skip-checks`, `--allow-dirty` and `--any-branch` lift the guards. Details: [the website README](../apps/website/README.md#deploy). |

The code is in `scripts/` (`ship.mjs`, `test-all.mjs`, `build-installer.mjs`, `release-version.mjs`, shared parts in
`scripts/lib/`), the channel settings of the desktop build in `apps/desktop/scripts/release-channels.mjs`, the
bucket keys and routes in `apps/website/nginx/download.js`.

## One-time setup on a machine

- Windows, for the Windows installer; Node and pnpm as in the root `package.json`; `pnpm install`.
- Playwright's Chromium: `pnpm --filter @gitedit/e2e exec playwright install chromium`.
- The Railway CLI, logged in and linked to the project in the repository root: `railway login`, then `railway link`
  (project `gitedit.md`). Worktrees inside the repository use the same link.
- Git can push to `origin` (`develop`, `main` and tags), and `gh` is logged in, for the pull request to `main`.
- On GitHub, make `develop` the default branch, so pull requests target it unless they say otherwise.

## Beta release

1. Start the branch from the latest `develop`:

   ```sh
   git fetch origin --tags
   pnpm release:version beta                         # e.g. 0.11.0-beta.2 on beta/0.11.0-beta.2
   git switch -c beta/0.11.0-beta.2 origin/develop
   ```

2. Run every test: `pnpm test:all`. Fix what fails on the branch, one commit per fix (`fix(<package>): …`, with a
   regression test as usual), until `pnpm test:all` passes on a clean working tree.
3. Deploy: `pnpm ship:beta`. It takes the version from the branch name, builds GitEdit.md Beta, uploads it, deploys the
   website, smoke-tests both channels and tags the commit `v0.11.0-beta.2`. A beta needs no release notes and no
   version commit.
4. Merge the branch back into `develop` and push it with the tag:

   ```sh
   git switch develop
   git pull --ff-only origin develop
   git merge --no-ff beta/0.11.0-beta.2               # "Already up to date" when nothing had to be fixed
   git push origin develop v0.11.0-beta.2
   git branch -d beta/0.11.0-beta.2
   ```

## Production release

1. Start the branch from the latest `develop`, named after the new version:

   ```sh
   git fetch origin --tags
   pnpm release:version production                   # the newest published version
   git switch -c release/0.11.0 origin/develop
   ```

   The version follows what `## Next` in `docs/RELEASE_NOTES.md` holds: a new minor (`0.11.0`) when there is
   anything under New or Improved, a patch (`0.10.2`) for fixes only.
2. Run every test: `pnpm test:all`. Fix what fails on the branch, one commit per fix, until it passes.
3. Build the installer once to see that packaging works: `pnpm build:installer`.
4. The release commit, `chore(desktop): release 0.11.0`:
   - set `"version": "0.11.0"` in `apps/desktop/package.json`;
   - in `docs/RELEASE_NOTES.md`, rename `## Next` to `## 0.11.0 (YYYY-MM-DD)`, add a new, empty `## Next` above it,
     and read the section once more as a user would: one summary paragraph when the release has a headline, entries
     in the app's words, nothing about internals (CLAUDE.md "Release notes"). Fixes made in step 2 that users would
     notice get an entry too.
5. Deploy: `pnpm ship:production`. It checks that the release notes have the section, runs every test again (the
   release commit is a new commit), builds and uploads the installer, deploys the website with the new release notes,
   smoke-tests and tags the commit `v0.11.0`.
6. Merge the branch into `develop`, push it with the tag, and open the pull request to `main`:

   ```sh
   git switch develop
   git pull --ff-only origin develop
   git merge --no-ff release/0.11.0
   git push origin develop v0.11.0
   git push -u origin release/0.11.0
   gh pr create --base main --head release/0.11.0 --title "Release 0.11.0" --body "…"
   ```

   Once the pull request is merged, delete `release/0.11.0` (locally and on GitHub). The next beta is
   `0.12.0-beta.1`.

## When something goes wrong

- **Tests fail during `pnpm ship`:** nothing was uploaded yet. Fix on the release branch, commit, and run it again.
- **The deploy fails after the upload** (website, smoke test): run the same `pnpm ship:…` again. Shipping the same
  version again replaces its uploads; it is never older than the newest one, so the guard lets it through.
- **`railway` says the login is no longer valid:** `railway login`, then run the command again.
- **Refused branch or uncommitted changes:** release from the release branch with everything committed. `--any-branch`
  and `--allow-dirty` exist for emergencies; an uncommitted deploy is not tagged.
- **A release has a bad bug:** there is no rollback, because installed apps never update to an older version. Fix
  forward: the next beta, or a patch release (`release/0.11.1`) for production.
