# D-59: Microsoft Store uploads from the Release workflow

Status: Accepted · Date: 2026-12-09 · Amends: D-53 (the manual upload in Partner Center), D-47 (a job in the Release workflow)

## Context

D-53 published GitEdit.md in the Microsoft Store, but every production release needed a manual upload in Partner
Center: download the workflow artifact, upload both packages, submit. The first submission went live on 2026-12-09.
Microsoft's Store Developer CLI (`msstore`, microsoft/msstore-cli, MIT) publishes updates of a live MSIX app through the
Store submission API, with an Entra ID app that has the Manager role in Partner Center (checked 2026-12-09 with
v0.4.5):

- `msstore publish <file>` takes one `.msix`, `.msixbundle` or `.msixupload` file, not `.appx`. It deletes a pending
  draft, makes a new one from the last published submission (listing, age rating, notes for certification stay), puts
  the file in and commits it. `--replacePackages` removes the earlier packages; `--noCommit` keeps the draft.
- A new submission copies the last one's publishing hold. The first submission waited for "Publish now".
- The submission API's `allowTargetFutureDeviceFamilies` holds the per-device-family boxes of Partner Center's
  Packages page. After the first submission the read-only page showed "Windows 10/11 Desktop" unticked.

## Decision

**The Release workflow submits every production release to the Store.**

- **One bundle.** `pnpm build:store` also bundles the x64 and arm64 packages into `GitEdit.md-Store.msixbundle`
  (`STORE_BUNDLE_NAME`) with the Windows SDK's `makeappx bundle`, at the release's version plus `.0`
  (`storeBundleVersion`; betas never go to the Store). The bundle is unsigned, like the packages: the Store signs it.
- **A job "Submit to the Microsoft Store"** after the website deploy (so the Store never has a version the website
  does not), in the `production` environment, on Linux: it installs `msstore` at a pinned version through
  microsoft/microsoft-store-apppublisher, turns its telemetry off, signs in with the four secrets `MS_STORE_TENANT_ID`,
  `MS_STORE_SELLER_ID`, `MS_STORE_CLIENT_ID` and `MS_STORE_CLIENT_SECRET`, runs `msstore publish` with
  `--replacePackages --noCommit`, sets the draft to publish right after certification (`TargetPublishMode`
  `Immediate`) and to Windows 10/11 desktops (`AllowTargetFutureDeviceFamilies.Desktop`), and commits it.
- **Without the secrets** the job only warns, and the packages and the bundle stay in the workflow artifact for a
  manual upload, as before.
- Listing, screenshots and age rating stay manual in Partner Center: they change rarely and need a person's look.

## Consequences

- Store users get each release after Microsoft's certification (hours to 3 business days), without the owner's
  work. A failed certification shows in Partner Center and in an email to the developer account, not in the workflow.
- The Entra app's client secret expires (24 months at most): renew it and the secret before then (docs/RELEASING.md).
- Once a bundle is published, every later submission must be a bundle too; `pnpm build:store` always makes one.
- `makeappx` must exist on the PC that runs `pnpm build:store` (Windows SDK; GitHub's Windows runners have it).
