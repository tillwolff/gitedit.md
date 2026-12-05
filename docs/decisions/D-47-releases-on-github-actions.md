# D-47: Releases run on GitHub Actions, from a pull request into main

Status: Accepted · Date: 2026-12-05 · Amends: D-26 (where deploys run), D-29 (who makes the release commit), D-41
(how a production release reaches `main`)

## Context

Releases ran on the maintainer's Windows PC (`pnpm ship`, D-26, D-41): a `release/<version>` branch with the release
commit, every test suite, the installer build, the upload and the deploy, then a pull request into `main` after the
fact. Nothing on GitHub tested or deployed anything. With the repository going public, releases should come from a
reviewed pull request, run on machines anyone can inspect, and later be code signed by SignPath Foundation, which
signs only builds made on GitHub-hosted runners from an uploaded workflow artifact.

What the design has to keep:

- `docs/RELEASE_NOTES.md` stays the release notes, written for users (D-29); the website and the release check parse
  it with the same `parseReleaseNotes()`.
- Every installed app updates from the website's `/updates/` (D-35), one feed per channel (D-41), and electron-updater
  checks each installer against the SHA-512 in its update info.
- The repository's rulesets: `main` and `develop` change only through pull requests, and only the owner may create,
  move or delete `v*` tags.
- Secrets never reach a pull request's code, and nobody but the owner can start a release.

## Decision

- **A production release is a pull request from `develop` (or `hotfix/*`) into `main`, opened and merged by the owner.**
  "Release PR checks" (`.github/workflows/release-pr.yml`) runs every test suite (`pnpm test:all`, the Electron tests
  under Xvfb with a window manager), a Windows installer build and the release check, and reports one required check,
  "Ready to release". Its jobs start only for the owner's pull requests from those branches.
- **The release commit is made on `main` by the Release workflow** (`release.yml`), not by hand:
  `pnpm release:commit apply` takes the version from `## Next` (a minor for New or Improved, a patch for Fixed or
  Security only, counted from `apps/desktop/package.json`), renames `## Next` to `## <version> (<merge day>)`, adds a
  new, empty `## Next` and sets the version in `package.json`. The release check on the pull request applies the same
  change in its checkout and runs the release notes parser, the website tests and the website build on it. The newest
  published version comes from the public `/updates/latest.yml`, so neither needs a secret.
- **`main` goes straight back into `develop`.** The workflow merges `main` into `develop` and pushes it only when the
  version's section reads the same on both (`pnpm release:commit check-merge`): an entry merged into `develop`'s
  `## Next` meanwhile can merge cleanly and still land under the released version. Otherwise the run fails that job
  and the merge is done by hand; the release itself goes on.
- **Build and publish are two halves of `pnpm ship`.** `--build-only --out <dir>` builds the installers on a
  GitHub-hosted Windows runner without credentials and uploads them as a workflow artifact; `--from <dir>` on a Linux
  runner recomputes the blockmaps and the update info from the installers, uploads them, deploys the website and
  smoke-tests it. Run whole, `pnpm ship` still does both on a maintainer's machine, as the fallback.
- **Reruns are safe.** A rerun reuses the release commit on top of its merge; when `package.json` is ahead of the newest
  published version (a release failed after its commit), the next run ships that version again instead of skipping it.
  One concurrency group, shared with the beta, runs one release at a time, because each deploy writes both channels'
  downloads into the website.
- **One deploy key does what the rulesets reserve for the owner.** It is the rulesets' only other bypass (`main`,
  `develop`, release tags), a secret of the `production` environment only (usable only from `main`), and used only by
  the short jobs that commit, merge or tag, which install nothing. Deploy keys cannot be limited per ruleset, so the
  `beta` environment, which code on `develop` can reach, does not get it: the Beta release tags with the workflow's own
  token, and a separate beta tags ruleset (`v*-beta.*`, excluded from the release tags one) lets it create beta tags
  but not move or delete them. The Railway token (a project token)
  is given only to the steps that need Railway, and `pnpm ship` leaves every `RAILWAY_*` variable out of the builds it
  starts. The workflow's own token stays read-only except where a job comments, closes or creates the GitHub Release.
- **Only the owner opens pull requests into `main`.** GitHub cannot restrict that per branch, so the Main guard
  (`main-guard.yml`, `pull_request_target`, never runs the pull request's code) closes every other one with a comment.
  "Restrict updates" on `main` lets only the owner and the deploy key update it.
- **Betas start by hand** (Actions › Beta release, from `develop`): the next beta version from the bucket, every test
  suite, then the same build, publish and tag jobs. A beta has no version commit and no GitHub Release.
- **Each release gets a GitHub Release** on its tag, with the version's section of the release notes and a link to its
  downloads on the website. The installers stay on the website (one download source, every version, D-31).
- **Feature pull requests into `develop` get the quick checks** ("Checks": format, typecheck, lint, Vitest); the full
  suites run once per release. Actions are pinned by commit and kept current by Dependabot; the Railway CLI version is
  pinned in the workflows.

## Consequences

- Releasing needs no machine of the maintainer's: merge the pull request, or press Run workflow for a beta. `pnpm ship`
  on a Windows PC stays for emergencies (`docs/RELEASING.md`).
- The `release/<version>` and `beta/<version>` branches of D-41 are gone; fixes found by the release pull request go
  into `develop` (or the `hotfix/*` branch) like any change, and the pull request picks them up.
- Code signing slots in between the build and publish jobs: SignPath signs the uploaded artifact, and `pnpm ship --from`
  already recomputes the update info and blockmaps from the final files. Signing the app's own `.exe` inside the
  installer needs more: electron-builder cannot build the combined x64 and arm64 installer from a prepared app folder,
  so that part is decided with the signing work.
- Tests run on GitHub's Linux machines, not on the Windows PC the app was tested on; the Windows runner builds the
  installer but does not run the end-to-end tests.
- The repository settings carry part of the design: the `production` and `beta` environments with their branch rules
  and secrets, the deploy key, and the rulesets (required check "Ready to release" on `main`, "Checks" on `develop`).
  `docs/RELEASING.md` lists them.
