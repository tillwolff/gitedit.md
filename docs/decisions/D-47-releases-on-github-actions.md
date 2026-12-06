# D-47: Releases run on GitHub Actions, from release branches beta and stable

Status: Accepted; `hotfix/*` renamed to `increment/hotfix/*` by D-48; deploy key, merge back, rulesets and Railway CLI amended by D-50 · Date: 2026-12-05 · Amends: D-26 (where deploys run), D-29 (who makes the release commit), D-41
(the branches releases come from)

## Context

Releases ran on the maintainer's Windows PC (`pnpm ship`, D-26, D-41): a `release/<version>` or `beta/<version>`
branch, every test suite, the installer build, the upload and the deploy, then a pull request into `main` after the
fact. Nothing on GitHub tested or deployed anything. With the repository going public, releases should come from a
reviewed pull request, run on machines anyone can inspect, and later be code signed by SignPath Foundation, which
signs only builds made on GitHub-hosted runners from an uploaded workflow artifact.

What the design has to keep:

- `docs/RELEASE_NOTES.md` stays the release notes, written for users (D-29); the website and the release check parse
  it with the same `parseReleaseNotes()`.
- Every installed app updates from the website's `/updates/` (D-35), one feed per channel (D-41), and electron-updater
  checks each installer against the SHA-512 in its update info.
- Branches change only through pull requests, and only the owner may create, move or delete release tags.
- Secrets never reach a pull request's code, and nobody but the owner can start a release.

## Decision

- **Each channel has its own branch, and merging into it releases.** `develop` stays the integration branch (and the
  default branch); `beta` releases GitEdit.md Beta, `stable` releases GitEdit.md (the production channel). There is no
  `main`. Changes flow one way: `develop` into `beta` into `stable`, each through a pull request the owner opens and
  merges. The only exception is `hotfix/*` into `stable`. The Release branch guard (`release-guard.yml`,
  `pull_request_target`, never runs the pull request's code) closes every other pull request into `beta` or `stable`
  with a comment, because GitHub cannot restrict who opens a pull request per branch; "Restrict updates" on both lets
  only the owner and the deploy key update them.
- **The pull request runs the release's tests.** "Beta PR checks" (`beta-pr.yml`) runs every test suite
  (the suites of `pnpm test:all` as parallel jobs on Windows runners, the platform GitEdit.md ships for) and a Windows installer build, required check
  "Ready for beta". "Release PR checks" (`release-pr.yml`) runs the same and the release check, required check "Ready
  to release". Their jobs start only for the owner's pull requests from the allowed branches.
- **A beta is released on every merge into `beta`** (`beta.yml`): the next beta version from the bucket, the build,
  publish and tag jobs below. A beta has no version commit and no GitHub Release.
- **The release commit is made on `stable` by the Release workflow** (`release.yml`), not by hand:
  `pnpm release:commit apply` takes the version from `## Next` (a minor for New or Improved, a patch for Fixed or
  Security only, counted from `apps/desktop/package.json`), renames `## Next` to `## <version> (<merge day>)`, adds a
  new, empty `## Next` and sets the version in `package.json`. The release check on the pull request applies the same
  change in its checkout and runs the release notes parser, the website tests and the website build on it. The newest
  published version comes from the public `/updates/latest.yml`, so neither needs a secret.
- **`stable` goes straight back into `beta` and `develop`.** `develop` usually has new `## Next` entries by then (made
  after the beta was cut), and git merges them cleanly but into the released section, because the release commit only
  adds a heading above them. So the workflow merges the release notes itself (`pnpm release:commit merge-notes`: the
  branch's `## Next` without what the release shipped, then the released section and older versions from `stable`)
  and pushes only when the version's section reads the same on both (`check-merge`). Otherwise that job fails and the
  merge is done by hand; the release itself goes on. The Beta release workflow skips the merge into `beta` (its message
  starts with "Merge stable into beta"), so it starts no beta.
- **Build and publish are two halves of `pnpm ship`.** `--build-only --out <dir>` builds the installers on a
  GitHub-hosted Windows runner without credentials and uploads them as a workflow artifact; `--from <dir>` on a Linux
  runner recomputes the blockmaps and the update info from the installers, uploads them, deploys the website and
  smoke-tests it. Run whole, `pnpm ship` still does both on a maintainer's machine, as the fallback.
- **Reruns are safe.** A rerun reuses the release commit on top of its merge; when `package.json` is ahead of the newest
  published version (a release failed after its commit), the next run ships that version again instead of skipping it.
  One concurrency group, shared by beta and production, runs one deploy at a time, because each deploy writes both
  channels' downloads into the website.
- **One deploy key does what the rulesets reserve for the owner** (narrowed by D-50: it never meets unreleased code,
  and no ruleset lets it delete or force-push a branch or move a tag). It is the rulesets' only other bypass (`stable`,
  `beta`, `develop`, release tags), a secret of the `production` environment only (usable only from `stable`), and used
  only by the short jobs that commit, merge or tag, which install nothing. Deploy keys cannot be limited per ruleset, so
  the `beta` environment does not get it: the Beta release tags with the workflow's own token, which may create beta
  tags because the release tags ruleset excludes `v*-beta.*`; since D-50 no ruleset lets anyone move or delete a tag. The
  Railway token (a project token) is given only to the steps that need Railway, and `pnpm ship` leaves every
  `RAILWAY_*` variable out of the builds it starts. The workflow's own token stays read-only except where a job
  comments, closes, tags a beta or creates the GitHub Release.
- **Each release gets a GitHub Release** on its tag, with the version's section of the release notes and a link to its
  downloads on the website. The installers stay on the website (one download source, every version, D-31).
- **Pull requests into `develop` run no GitHub Actions** (the owner's choice): every test suite runs on the pull
  requests into `beta` and `stable`, so whatever reaches a release is tested. Actions are pinned by commit and kept current by
  Dependabot; the Railway CLI version is pinned in `.railway`'s lockfile (D-50).

## Consequences

- Releasing needs no machine of the maintainer's: merge the pull request. `pnpm ship` on a Windows PC stays for
  emergencies (`docs/RELEASING.md`).
- The `release/<version>` and `beta/<version>` branches of D-41 are gone (a branch named `beta` rules out
  `beta/<version>` anyway); fixes found by a release pull request go into `develop` (or the `hotfix/*` branch) like any
  change and reach the release branch with its next pull request.
- Code signing slots in between the build and publish jobs: SignPath signs the uploaded artifact, and `pnpm ship --from`
  already recomputes the update info and blockmaps from the final files. Signing the app's own `.exe` inside the
  installer needs more: electron-builder cannot build the combined x64 and arm64 installer from a prepared app folder,
  so that part is decided with the signing work.
- Tests run on GitHub's Linux machines, not on the Windows PC the app was tested on; the Windows runner builds the
  installer but does not run the end-to-end tests.
- The repository settings carry part of the design: the `stable` and `beta` branches, the `production` and `beta`
  environments with their branch rules and secrets, the deploy key, and the rulesets (required checks "Ready to
  release" on `stable`, "Ready for beta" on `beta`). `docs/RELEASING.md` lists them.
