# D-31: Every released version stays downloadable

Status: Accepted · Date: 2026-10-11 · Supersedes: D-25 ("one object per platform under a fixed, version-free key"),
D-26 ("`downloads.json`: one entry per platform")

## Context

Under D-25 the installers bucket held one object per platform under a fixed key, and each `pnpm ship` (D-26)
replaced it, so only the newest version could be downloaded. People who need an earlier version (a regression, a
machine that has to match a colleague's) had no way to get it, and the release notes page (D-29) listed versions
that could not be installed.

## Decision

- **Each version keeps its own objects**: `v<version>/<artifact name>` (`v0.6.0/GitEdit.md-Setup.exe`), from
  `objectFor(platform, version)` in `apps/website/nginx/download.js`. Nothing in the bucket is replaced or deleted by
  a deploy. The artifact names stay version-free; the version is the key's folder.
- **`downloads.json` lists every version**: `{ "versions": { "<version>": { "<platform>": { version, size, sha256,
  commit, uploadedAt } } } }`. `pnpm ship` adds the builds of the shipped version and reads manifests of the old,
  flat shape (one entry per platform) as that shape.
- **Routes**: `/download/<platform>` redirects to the newest published version of the platform,
  `/download/<platform>/<version>` to that version. The image's `nginx/versions.json`, written by `pnpm ship`, lists
  the published versions per platform, newest first; a version or platform it does not list answers 404. An image
  without that file (built by hand) serves the bare artifact name at `/download/<platform>` only.
- **The release notes page links every version's builds** under "Download" at the end of the version, with sizes,
  from the same manifest (`VITE_DOWNLOADS`). The landing page keeps linking the newest build per platform.
- The smoke test of `pnpm ship` fetches every build of every version through its route and checks size and file name.
- Versions released before this decision (0.1.0 to 0.4.0, whose objects had been replaced) were rebuilt from their
  release commits on 2026-10-11 and uploaded with the 0.5.0 installer, which was still byte-identical on the
  maintainer's machine.

## Consequences

- Earlier versions can be installed from the release notes page, and their links never change.
- The bucket grows by one set of installers per release (about 275 MB for Windows today). Removing an old version is a
  manual change to the bucket and `downloads.json`, followed by `pnpm ship`.
- The objects under the old fixed keys are no longer read or written. The only one, `GitEdit.md-Setup.exe` (0.5.0,
  byte-identical to `v0.5.0/GitEdit.md-Setup.exe`), was deleted on 2026-10-11.
- The rebuilt 0.1.0 to 0.4.0 installers are built from the same sources as the originals but are not byte-identical
  to what was downloaded before (the builds are not reproducible and were never signed).
