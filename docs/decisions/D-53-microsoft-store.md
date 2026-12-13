# D-53: GitEdit.md in the Microsoft Store

Status: Accepted · Date: 2026-12-07 · Refines: D-35, D-47, D-51

## Context

The Windows installer on the website is not code signed yet, so Windows SmartScreen warns before it runs. The Microsoft
Store signs every MSIX package it accepts with Microsoft's own certificate, at no cost, and Windows installs Store
packages without a SmartScreen warning. Individual developer accounts are free; the account is the product owner's
(publisher "Till Wolff"). An EXE or MSI installer submitted to the Store would have to be signed already, so only an
MSIX (AppX) package gets the free signature.

electron-updater cannot update an MSIX package: the Store updates it. A packaged app has its own AppUserModelID, a
read-only install folder and, for writes under AppData, a private copy that Windows keeps per package.

## Decision

- **A second Windows channel.** GitEdit.md (production only) is also published as an AppX package for x64 and arm64.
  Betas stay on the website. The website's installer stays as it is, and keeps updating itself (D-35).
- **Build.** `pnpm build:store` (Windows only) builds the packages with electron-builder's `appx` target and
  `storeConfig()` in `apps/desktop/scripts/release-channels.mjs`: the identity Partner Center reserved
  (`STORE_IDENTITY`; public, it is in every package's manifest), `runFullTrust`, no update feed (`publish: null`), and
  no signature. The manifest gets a user-facing description and `MaxVersionTested` 10.0.26100.0 (electron-builder
  would repeat the minimum version). `@parcel/watcher`'s prebuilt binaries are left out: Windows uses Node's `fs.watch`
  (D-49), and an x64 package with an Arm64 binary (or the other way round) fails the Store's "platform appropriate
  files" test. The Release workflow (`release.yml`, job "Build the Microsoft Store packages") runs it after the
  release commit and keeps the packages as a workflow artifact.
- **Submission.** After the website release, the job "Submit to the Microsoft Store" (`scripts/store-submit.mjs`)
  submits the packages through the Microsoft Store submission API: a new submission copied from the last published
  one, its packages replaced, published as soon as Microsoft certifies it (`targetPublishMode` `Immediate`). It calls
  the REST API directly with Node's `fetch` (no Store CLI, .NET runtime or third-party action) because the CLI's
  `publish` takes one package file, not the x64 and arm64 packages side by side. The Entra application that Partner
  Center lists under User management (role Manager) signs in with a client secret kept in the `microsoft-store`
  environment, which only `stable` may use and only this job reads. The job stops at a pending submission instead of
  deleting it (it may be the owner's draft) and deletes only a draft it created itself; without the secrets it leaves
  a notice and the upload stays manual.
- **Icons.** `build/appx/` (from `build/icons.mjs`, `storeAssets()`): the Store logo, the Start tiles and the small
  icon at several scales and target sizes, the small icon also as `altform-unplated` (the inverted page, dark taskbar)
  and `altform-lightunplated` (the black page, light taskbar). Windows switches these with the taskbar's theme by
  itself, which D-51 does by hand for the website's installer.
- **The app in a Store package** (`process.windowsStore`): the updater reports `store` (Settings › Updates says the
  Store keeps GitEdit up to date and offers no check or automatic checks), main sets the package's own AppUserModelID
  (`STORE_APP_USER_MODEL_ID`: otherwise Electron makes one up for the recent documents and the window leaves the
  package's taskbar pin) and does not rewrite shortcut icons. AI tools start the MCP relay through the package's app
  execution alias `gitedit-md.exe` (`build/appx-extensions.xml`, `STORE_EXECUTION_ALIAS`): the package folder changes
  with every Store update, and a program started from there runs outside the package and would not see its data.
- **Store policies.** The privacy policy names the Microsoft Store and what Microsoft reports to the publisher (policy
  10.5.1). Settings › AI has "Report an AI answer", an email to contact@gitedit.md (policy 11.16, live generative AI).
  The listing declares the generative AI, names what must be installed separately (an AI provider account or key; not
  git, which the app ships since F6) and that GitHub Copilot and Codex download their runtime on sign-in (D-42; policies
  10.2.2, 10.2.4). The start screen says when no git is found (only possible without the bundled git) and links to Git
  for Windows (policy 10.4.1: a missing dependency is detected at launch). The privacy policy says what goes to the AI
  provider, what the app keeps on the computer and how to delete it (policy 10.5.1).

## Consequences

- A user can have both copies installed; each keeps its own settings (the package's AppData copy) and both are called
  GitEdit.md in Start. The website's download page should offer both and say to pick one.
- git and Git Credential Manager started by the app run inside the package too. Clone, push, pull and GitHub sign-in
  must be tried on a sideloaded package before the first submission; if the AppData redirect breaks them, the package
  needs the restricted `unvirtualizedResources` capability, which the Store reviews.
- Every production release reaches the Store without a manual step; Microsoft reviews each version (usually 1 to 3
  business days), so Store users get it later than website users. Listing, properties and age ratings are changed by
  hand in Partner Center, in a submission of their own: one changed there can no longer be committed through the API.
- The Entra application's key expires (at most two years) and must be renewed in Partner Center and the
  `microsoft-store` environment; a failed submission leaves the website release as it is.
- The reserved name lapses if no package is submitted within three months of the reservation (2026-12-07).
