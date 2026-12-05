# D-25: Desktop installers are served from a Railway bucket

Status: Accepted; manual uploads are superseded by D-26 (`pnpm ship` uploads), the version-free keys by D-31 (every
version keeps its own objects) · Date: 2026-10-06

## Context

The landing page (`apps/website`) linked every download to the GitHub Releases page, where visitors pick a file
themselves. The installers should come from our own hosting instead, under stable links per platform that the page
and its OS detection can point at directly. Railway storage buckets are S3-compatible, private (no public objects or
URLs) and have free egress; service egress is billed. There is no CI that builds or publishes installers yet.
Requirements touched: NFR-07 (security headers, TLS), NFR-08 (the page makes no third-party requests; a download is
a top-level navigation the visitor starts).

## Decision

- **Installers live in the private Railway bucket `downloads`** (declared in `.railway/railway.ts`, D-24), one
  object per platform under a fixed, version-free key (`GitEdit.md-Setup.exe`, `GitEdit.md-arm64.dmg`,
  `GitEdit.md-x64.dmg`, `gitedit-md_amd64.deb`, `gitedit-md.x86_64.rpm`). A new release replaces the objects.
- **The website redirects.** nginx answers `/download/<platform>` with a 302 to a presigned GET URL for that object,
  valid for five minutes and signed with `response-content-disposition: attachment` and the key as file name (since
  2026-10-09 a name with the version, `GitEdit-Installer-v<version>.exe` and so on, from the `nginx/versions.json`
  that `pnpm ship` writes into the image, D-26). The
  signing (AWS Signature Version 4, query form) runs in nginx's bundled njs module on the QuickJS engine
  (`apps/website/nginx/download.js`), so there is no extra service and no new dependency. Unknown platforms get 404;
  while the bucket variables are missing, 503.
- The bucket credentials reach the website container only as runtime variables (Railway references), never as build
  arguments or in the image.

## Consequences

- Download bytes come from the bucket, so they cost no service egress, and the links on the page never change
  between releases.
- Uploading is manual (the bucket's file explorer in the Railway dashboard) until CI publishes builds; the version is
  not in the file name, so the page or release notes have to say which version is current.
- The image now loads njs. The module is tested against AWS's published signature example in Vitest and runs
  unchanged under njs; changes to it must be checked in the built image (`docker run`) as well.
- Moving the files elsewhere later (another bucket or a CDN) only changes `download.js` and the variables; the page
  links stay `/download/<platform>`.
