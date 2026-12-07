# D-52: Windows installers are signed with a Certum open source certificate, on the maintainer's PC

Status: Accepted · Date: 2026-12-07

## Context

Unsigned Windows installers get SmartScreen's strongest warning ("Unknown publisher"), which keeps most new users from
installing. Since 2023 every publicly trusted code signing certificate keeps its key in a hardware token or a cloud
HSM, so no certificate can be a file in a GitHub secret. The project's budget for signing is under EUR 100 a year, and
the maintainer is a private person in the EU. The options checked (2026-12-06):

- SignPath Foundation (free, signs on GitHub Actions after a manual approval): applied 2026-12-06, declined
  2026-12-07.
- Azure Artifact Signing: individuals only in the US and Canada.
- SSL.com with eSigner (has an official GitHub Action): about USD 300 a year. Sectigo, DigiCert, GlobalSign: more.
- Certum Open Source Code Signing in the cloud (SimplySign): EUR 49 the first year, for individuals with a public open
  source project. The certificate names "Open Source Developer, <name>". SimplySign has no official CI support: every
  login needs a one-time code from its phone app. Unofficial tools either drive the SimplySign Desktop login window on
  a runner (fragile) or store the TOTP seed behind the phone codes as a CI secret (anyone with the seed signs as the
  maintainer).

## Decision

- The Windows installers of both channels (`GitEdit.md-Setup.exe`, `GitEdit.md-Beta-Setup.exe`) are signed with the
  maintainer's Certum open source certificate. Only the installer is signed, not the app's own `.exe` inside it:
  SmartScreen judges the downloaded file, and signing inside would split the build.
- Signing happens on the maintainer's Windows PC with Certum's own tools (SimplySign Desktop, the phone app) and
  `signtool`, never with a stored seed or key. The build stays on GitHub-hosted runners: between the build and publish
  jobs of `beta.yml` and `release.yml`, `sign.yml` waits (up to 4 hours) for `pnpm sign:release`, which downloads the
  build artifact, signs after the maintainer confirms channel, version and commit, timestamps with Certum's server and
  uploads the signed installers as a draft release `signing-<run id>`. The wait job takes them from the draft and
  deletes it; it runs only `gh`, with `contents: write` because only users and tokens that may push see drafts.
- Before anything is published, a Windows job checks each signed installer (`scripts/verify-signed.mjs`): it is the
  built installer byte for byte except the PE checksum, the certificate table entry and the appended signature
  (`checkSignedCopy` in `scripts/lib/signing.mjs`), and Windows reports the signature as valid, timestamped and made
  by `PUBLISHER`. A file changed on the PC, signed with another certificate or not timestamped stops the release.
- `pnpm ship --from` recomputes the blockmaps and update info from the signed installers (D-47), so updates keep
  working.

## Consequences

- Every release, beta included, needs the maintainer at the signing PC with the phone: a release cannot finish
  unattended, and one that waits more than 4 hours fails its Wait job ("Re-run failed jobs", then sign).
- Users see "Open Source Developer, Till Wolff" as the publisher; SmartScreen reputation builds up with the downloads
  of that certificate. The certificate is valid for a year and has to be renewed; a renewed certificate has the same
  name.
- The certificate may not be used for software that is sold; GitEdit.md is free.
- Electron-updater does not check the publisher yet. Once the first signed version is out and the exact certificate
  name is confirmed, `win.signtoolOptions.publisherName` is set, so installed apps refuse an update not signed by it;
  from then on every release must be signed (a later certificate change needs one release that lists both names).
- The `/code-signing-policy` page and the README describe this process and are kept in sync with it.
