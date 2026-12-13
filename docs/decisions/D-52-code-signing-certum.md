# D-52: Windows installers are signed with a Certum open source certificate, in the release workflow

Status: Accepted · Date: 2026-12-07 · Changed: 2026-12-10 (signing moved from the maintainer's PC to the release
runner, the PC stays the fallback)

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
  source project. The certificate names "Open Source Developer <name>". SimplySign has no official CI support: every
  login needs a one-time code from its phone app. Community setups install SimplySign Desktop on a GitHub-hosted
  Windows runner and log it in with codes computed from the TOTP secret of the SimplySign activation QR code, stored as
  a CI secret (anyone with that secret and the account's email signs as the maintainer). Others reimplement
  SimplySign's cloud protocol (not Certum's own software).
- The first plan (2026-12-07) signed on the maintainer's PC for every release. Once the certificate was issued
  (2026-12-10), the maintainer chose fully automatic signing in the workflow, provided it is safe.

## Decision

- The Windows installers of both channels (`GitEdit.md-Setup.exe`, `GitEdit.md-Beta-Setup.exe`) are signed with the
  maintainer's Certum open source certificate. Only the installer is signed, not the app's own `.exe` inside it:
  SmartScreen judges the downloaded file, and signing inside would split the build.
- The release workflows sign on their own runner. Between the build and publish jobs of `beta.yml` and `release.yml`,
  `sign.yml`'s job "Sign the installer" runs on a GitHub-hosted Windows runner in the `code-signing` environment, whose
  secrets only the `beta` and `stable` branches can use (only the owner merges into them): the SimplySign account's
  email (`CERTUM_EMAIL`) and the activation QR code's otpauth URI (`CERTUM_OTPAUTH`), plus the certificate's thumbprint
  as the variable `CERTUM_THUMBPRINT`. `scripts/sign-ci.mjs` installs Certum's SimplySign Desktop (a pinned version,
  checked by SHA-256 and by its Asseco/Certum signature), logs it in with a one-time code it computes (RFC 6238), signs
  with `signtool`, timestamped by Certum, checks each file, and the job always logs out. The job checks out only the
  release commit and runs its scripts with Node alone: no `pnpm install`, no third-party action, so no dependency of
  the build ever runs next to the secrets. The secrets reach only that step, and the script removes them from its
  environment before it starts any other program.
- Fallback: without the secrets, or when the login or signing fails, the job signs nothing and `sign.yml` waits (up to 4
  hours) for `pnpm sign:release` on the maintainer's PC, as first planned: it downloads the build artifact, signs after
  the maintainer confirms channel, version and commit, and uploads the signed installers as a draft release
  `signing-<run id>`, which the wait job takes and deletes (it runs only `gh`, with `contents: write` because only users
  and tokens that may push see drafts).
- Before anything is published, a separate Windows job checks each signed installer, whichever way it was signed
  (`scripts/verify-signed.mjs`): it is the built installer byte for byte except the PE checksum, the certificate table
  entry and the appended signature (`checkSignedCopy` in `scripts/lib/signing.mjs`), and Windows reports the signature
  as valid, timestamped and made by `PUBLISHER`. A changed file, another certificate or a missing timestamp stops the
  release.
- `pnpm ship --from` recomputes the blockmaps and update info from the signed installers (D-47), so updates keep
  working. It refuses Windows installers that are not signed by `PUBLISHER` with a timestamp (read from the file, on
  Windows also Windows' verdict), and on Windows it refuses a whole run, which would publish its build unsigned
  (added 2026-12-13, T34): the fallback from a machine builds with `--build-only`, signs, then publishes with `--from`.

## Consequences

- Releases sign without the maintainer. Whoever gets the two secrets can sign as the maintainer until the SimplySign
  activation is reset (Certum's "regain access" issues a new QR code; the old secret then stops working); a misused
  certificate has to be revoked at Certum. The environment's branch rule, the owner-only merges into `beta` and
  `stable`, and the signing job's small footprint keep that exposure to the owner's GitHub account and GitHub itself.
- The login drives SimplySign Desktop (its `/autologin` switch, else its login window) and may break with a new
  SimplySign version or runner image; the release then falls back to signing on the PC, and the pinned version is
  updated in `scripts/sign-ci.mjs`.
- Users see "Open Source Developer Till Jonathan Wolff" as the publisher; SmartScreen reputation builds up with the
  downloads of that certificate. The certificate is valid for a year (until 2027-12-10) and has to be renewed; then
  `CERTUM_THUMBPRINT` changes.
- The certificate may not be used for software that is sold; GitEdit.md is free.
- Electron-updater checks the publisher: since the first signed version (0.16.0-beta.1) was out,
  `win.signtoolOptions.publisherName` is set, so apps built with it refuse an update not signed by it; every release
  must be signed (a later certificate change needs one release that lists both names). Older versions, built
  without it, still accept any update whose checksum matches.
- The `/code-signing-policy` page and the README describe this process and are kept in sync with it.
