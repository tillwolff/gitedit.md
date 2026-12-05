# D-29: Release notes in `docs/RELEASE_NOTES.md`, extended by every pull request

Status: Accepted; the release commit is made by the Release workflow since D-47 · Date: 2026-10-09

## Context

The desktop app is released from a maintainer's machine (`pnpm ship`, D-26), so no CI or GitHub release collects
the changes. Until now each release commit described its changes in one sentence, and the website pointed to GitHub
Releases, which were empty. End users need to see what a new version brings. Notes written at release time from
commit messages come out late, technical and incomplete.

## Decision

- **One file, `docs/RELEASE_NOTES.md`**, newest first, written for end users: what they can do now or what works
  better, in the app's own words. No requirement IDs, package names, git internals or KB/ms figures.
- **Every pull request with a change users notice adds its bullet under `## Next`**, in `### New`, `### Improved`,
  `### Fixed` or `### Security`. The author knows the change best while making it.
- **The release commit moves `## Next` into the version**: it renames the heading to `## x.y.z (YYYY-MM-DD)`, adds a
  new, empty `## Next` above it and bumps `apps/desktop/package.json` in the same commit.
- **The website renders the file at build time** (`apps/website/src/release-notes.ts`, page `/release-notes`): released
  versions only, the newest marked "Latest", `## Next` left out. It accepts a small fixed subset of Markdown (one
  summary paragraph per version, `- ` items, `code`, **bold**, https links) and the build fails on anything else, so
  the website needs no Markdown dependency and nothing renders wrongly.
- **Checks**: the website tests and the `pnpm ship` preflight fail when the desktop version has no section; `pnpm ship`
  warns when `## Next` still has entries.

## Consequences

- Pull requests touch `docs/RELEASE_NOTES.md` often; conflicts there are simple (two bullets in the same group).
- The notes for 0.1.0 to 0.3.0 were written afterwards from the git history.
- The website footnote links the release notes page instead of GitHub Releases. Older installers are not kept (the
  bucket holds the latest per platform, D-25), so the page lists changes, not downloads.
- Richer formatting (images, nested lists) needs a change to the renderer and its tests first.
