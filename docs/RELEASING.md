# Releasing

How GitEdit.md is released (D-41, D-47): two release channels, beta and production, each with its own branch, built
and deployed by GitHub Actions. A beta is a pull request from `develop` into `beta`, a production release a pull
request from `beta` into `stable`; merging either releases. What gets released is the Windows desktop app and the
website; macOS and Linux builds are not part of the process yet. Only the repository owner releases; contributors never
need any of this.

## Branches

The repository follows git flow, simplified. There is no `main` branch; `develop` is the default branch.

| Branch | Starts from | Merges into | What it is |
| --- | --- | --- | --- |
| `develop` | | `beta`, through the owner's pull request | Integration. Every change lands here first, through a pull request. |
| `beta` | | `stable`, through the owner's pull request | The beta channel. It only receives the owner's pull requests from `develop`; merging one releases a beta. |
| `stable` | | | The production channel (GitEdit.md). It only receives the owner's pull requests from `beta` (or `increment/hotfix/*`); merging one releases it. |
| `increment/<topic>` | `develop` | `develop`, through a pull request | One change each. Every branch other than `develop`, `beta` and `stable` starts with `increment/` (D-48). |
| `increment/hotfix/<topic>` | `stable` | `stable`, through the owner's pull request | A fix released without what else is on `develop` and `beta`. The release merges it back into both. |

```text
increment/x ──PR──▶ develop ──PR (owner)──▶ beta ──PR (owner)──▶ stable ──Release workflow──▶ release commit,
                       ▲                     │  ▲                     │          installers, website, tag
                       │                     │  └─ stable merged back ─┤
                       └─────────────────────┼──── stable merged back ─┘
                            Beta release ◀───┘ (every merge into beta: GitEdit.md Beta, tag)
```

Every release is tagged `v<version>` on the commit it shipped. A workflow (`release-guard.yml`) closes every pull
request into `beta` or `stable` that is not the owner's from the branch before it.

## Channels

| | Production | Beta |
| --- | --- | --- |
| Ships from | `stable`, when a pull request from `beta` (or `increment/hotfix/*`) is merged | `beta`, when a pull request from `develop` is merged |
| Version | `x.y.z`, set by the release commit the Release workflow makes, from `## Next` | `x.y.z-beta.n`, computed, never committed: the minor after the production version, `n` counting up (`pnpm release:version beta`) |
| Release notes | `docs/RELEASE_NOTES.md` (D-29), on the website's `/release-notes` and in the GitHub Release | none |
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
both channels from the bucket. A website change merged into `develop` therefore goes live with the next beta or
production release.

## How a beta release runs

1. **Beta pull request.** The owner opens a pull request from `develop` into `beta` (title: "Beta"). Beta PR checks
   (`.github/workflows/beta-pr.yml`) run every test suite (`pnpm test:all`), build the Windows installer once and run
   the live AI checks against real models ([Live AI checks](#live-ai-checks)). "Ready for beta" turns green when all
   of them passed.
2. **Merge.** Once "Ready for beta" is green, the owner merges with Merge pull request (the `beta` checks ruleset
   keeps the button disabled until then). The Beta release workflow (`beta.yml`) computes the next beta version from
   the bucket (`pnpm release:version beta`), builds GitEdit.md Beta on Windows, signs the installer (see "Signing a
   release"), publishes it like a production release and tags the merge commit
   `v<version>`. A beta has no version commit and no release notes.

## How a production release runs

1. **Release pull request.** The owner opens a pull request from `beta` into `stable` (title: "Release"). Release
   PR checks (`.github/workflows/release-pr.yml`) run every test suite, build the Windows installer once, run the live
   AI checks ([Live AI checks](#live-ai-checks); not for an `increment/hotfix/*` branch, so a provider outage cannot
   hold up a hotfix) and the release check: `pnpm release:commit apply` makes the release commit's change in its checkout (the version from
   `## Next`, the newest published version read from the website's `/updates/latest.yml`) and the website's tests and
   build run on it. "Ready to release" turns green when all of them passed. Read `## Next` once more as a user would
   (CLAUDE.md "Release notes"); fixes go into `develop` through their own pull requests and reach `beta` with the next
   beta, and the release pull request picks them up.
2. **Merge.** Once "Ready to release" is green, the owner merges with Merge pull request. The Release
   workflow (`release.yml`) then:
   1. commits `chore(desktop): release <version>` on `stable`: the version in `apps/desktop/package.json`,
      `## Next` renamed to `## <version> (<day of the merge>)`, a new, empty `## Next`. New or Improved entries make a
      new minor version, Fixed or Security only a patch;
   2. merges `stable` into `beta` and into `develop`. The release notes are merged by `pnpm release:commit
      merge-notes`: entries added to `## Next` on `develop` after the beta was cut stay under `## Next` (a plain git
      merge would put them into the released section). Each branch is pushed only if the version's section then reads
      the same as on `stable`. No code of `beta` or `develop` runs in a release: the merge uses `stable`'s scripts on
      the branch's checkout without secrets, and a separate job with the deploy key, which runs only git, pushes it if
      it is a merge of the branch's tip and the release that matches git's own merge, the release notes aside (D-50). The merge into `beta` starts no beta: the Beta release workflow skips it;
   3. builds the installer on a GitHub-hosted Windows runner (`pnpm ship --build-only`) and uploads it as a workflow
      artifact;
   4. signs the installer on a Windows runner (or waits for the owner's PC), then checks the signature (see "Signing a
      release");
   5. publishes it (`pnpm ship --from`): uploads to the bucket, deploys the website, smoke-tests both channels;
   6. tags the release commit `v<version>` and creates the GitHub Release with the version's section;
   7. while the repository variable `WEB_DEPLOY` is `true`, deploys the web app and its relay from the release commit
      ([The web app and the relay](#the-web-app-and-the-relay)).

   Beside these, it builds the Microsoft Store packages on Windows (`pnpm build:store`), keeps them as the workflow
   artifact `microsoft-store-<version>` for 30 days and, once the website is published, submits them to Partner
   Center (job "Submit to the Microsoft Store"; see [Microsoft Store](#microsoft-store)).
3. **Sign** the installer only if the run waits for it (the runner could not sign; see "Signing a release").
4. **Check** the run under Actions, the website and the GitHub Release.
5. **Microsoft Store:** nothing to do; Microsoft certifies the submission (usually within 1 to 3 business days) and
   publishes it. Partner Center shows its state. Without the `microsoft-store` environment's secrets, upload the
   packages by hand (below).

## Signing a release

The Windows installers are signed with the owner's Certum open source code signing certificate (D-52). Its key stays
in Certum's cloud (SimplySign). After the build, `sign.yml`'s job "Sign the installer" signs them on a GitHub-hosted
Windows runner, with no one at hand: it installs Certum's SimplySign Desktop, logs it in with a one-time code computed
from the SimplySign activation secret, signs with signtool (timestamped by Certum), checks the result and logs out
(`scripts/sign-ci.mjs`). "Check the signature" then checks each installer again on a fresh runner: the built one plus a
valid, timestamped signature by "Open Source Developer Till Jonathan Wolff". Only then does the publish job get them.

If the runner cannot sign (no secrets, login or signing failed: the job's warning says why), the run falls back to
the owner's PC: "Wait for the signed installer" waits up to 4 hours for `pnpm sign:release` (below).

**Setup for signing in the workflow (once, and after a SimplySign reset).** The secrets let anyone who has them sign as
the owner, so they live only in the `code-signing` environment, which only `beta` and `stable` may use. Never paste
them anywhere else, and never into a chat.

1. Create the environment and limit it to the release branches (repository admin, `gh` logged in as the owner):

   ```sh
   gh api -X PUT repos/tillwolff/gitedit.md/environments/code-signing \
     -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
   gh api -X POST repos/tillwolff/gitedit.md/environments/code-signing/deployment-branch-policies -f name=beta -f type=branch
   gh api -X POST repos/tillwolff/gitedit.md/environments/code-signing/deployment-branch-policies -f name=stable -f type=branch
   ```

2. Get a SimplySign activation QR code whose secret you keep: Certum's "regain access" for the SimplySign account
   (SimplySign app or Certum's hotline) sends an email with a link and an activation code; the page then shows the QR
   code. Save it as an image (screenshot) before you scan it, then scan it with the SimplySign app as usual. The QR
   code holds an `otpauth://totp/...` URI.
3. Store the secrets without showing them, from the folder with the image (Python with `opencv-python` decodes the QR
   code):

   ```sh
   gh secret set CERTUM_EMAIL --env code-signing --repo tillwolff/gitedit.md          # asks for the SimplySign account's email
   python -c "import cv2; print(cv2.QRCodeDetector().detectAndDecode(cv2.imread('qr.png'))[0], end='')" | gh secret set CERTUM_OTPAUTH --env code-signing --repo tillwolff/gitedit.md
   ```

   Then delete the image (and empty the recycle bin).
4. The next release's "Sign the installer" job prints a notice with the certificate's thumbprint. Pin it, so the job
   signs with no other certificate of the account: `gh variable set CERTUM_THUMBPRINT --env code-signing --body <thumbprint>`.

If the secret may have leaked: reset SimplySign (step 2) at once, store the new secret, and if anything was signed that
was not built here, have Certum revoke the certificate (their hotline). After a certificate renewal, set the new
thumbprint. A new SimplySign Desktop version (when the old download goes away) needs its version and SHA-256 in
`SIMPLYSIGN` in `scripts/sign-ci.mjs`.

**Signing on the PC (fallback).** When the run shows "Waiting for the signed installers", on the signing PC:

1. Log in to SimplySign Desktop with the code from the phone app.
2. In the repository checkout (`git pull` first, so `pnpm sign:release` is current), run `pnpm sign:release`. It
   finds the waiting run, downloads its installers, shows channel, version and commit, and signs after you type
   `sign`: signtool with the certificate, timestamped by Certum, then `signtool verify` and a check that nothing but
   the signature changed. It uploads the signed installers as a draft release `signing-<run id>`.
3. The waiting job takes them and deletes the draft; "Check the signature" checks them as above.

`--run <id>` picks a run when several wait, `--thumbprint <sha1>` picks the certificate by thumbprint, `--dry-run`
does everything but signing and uploading, `--try <file>` signs a copy of a local installer and uploads nothing.

**Setup of the signing PC (once):** Windows, the repository cloned with `pnpm install` done, the GitHub CLI logged in
as the owner (`gh auth login`), the Windows SDK's signing tools (Visual Studio Installer or the Windows SDK installer,
feature "Windows SDK Signing Tools for Desktop Apps"; `pnpm sign:release` finds `signtool.exe` there), and Certum's
SimplySign phone app and SimplySign Desktop with the certificate activated. The certificate appears in the Windows
certificate store while SimplySign Desktop is logged in. Test the setup without any release: build an installer
(`pnpm build:installer`) and run `pnpm sign:release --try apps/desktop/release/GitEdit.md-Setup.exe`, which signs a
copy (`GitEdit.md-Setup.signed.exe`) and checks it; Properties › Digital Signatures then shows the signer.

Releases and betas share one queue, so only one deploys at a time. GitHub keeps only one waiting run per queue: when
a beta and a release both wait behind a running deploy, the older waiting one is cancelled. Re-run it from Actions
then.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm test:all` | Every check and test suite: `format:check`, `typecheck`, `lint`, `test` (all Vitest projects but the timed benchmarks), `bench` (the timed benchmarks, one file at a time), `e2e` (desktop build, Playwright web and electron), the Playwright suites of `@gitedit/ui` and `@gitedit/editor`, the website's smoke test (`e2e:website`) and the web app's (`e2e:webapp`). Runs all of them and lists every failure; `--bail` stops at the first, `--only lint,test` runs some. On one machine they run in phases, several at once (`scripts/lib/tests.mjs`); `--serial` runs them one after the other, as the Tests workflow's checks job does. A full pass on a clean working tree is recorded, so `pnpm ship` of the same commit does not run them again. |
| `pnpm release:commit plan` / `apply` | What the next production release does (`release`, `reship` or `nothing`) and its version; `apply` writes the release commit's changes into the working tree. `notes <version>` prints a version's section, `merge-notes <version> <ref>` writes the release notes while `<ref>` is merged in, `check-merge <version> <ref>` compares the section with another branch. Needs no credentials. |
| `pnpm build:installer` | The production installers for this OS into `apps/desktop/release/`, deploying nothing. `--channel beta` builds GitEdit.md Beta (version `<next minor>-beta.0` unless `--version` names one; a local build that updates to the next real beta). |
| `pnpm build:store` | The Microsoft Store packages of GitEdit.md (AppX, x64 and arm64, unsigned) into `apps/desktop/release/`; Windows only. `--out <dir>` also copies them there (D-53). |
| `pnpm release:version beta` | The version of the next beta, from what is published (reads the bucket). `production` shows the version in `apps/desktop/package.json` next to the newest published one. |
| `pnpm ship:beta` / `pnpm ship:production` | Deploys the channel (`pnpm ship --channel beta`): preflight, `pnpm test:all` (unless it passed on this commit), Railway project, installers, upload to the bucket, website, smoke test, tag `v<version>`. The workflows run it in two halves: `--build-only --out <dir>` (no credentials) and `--from <dir>` (with the Railway token). `--dry-run` changes nothing on Railway; `--skip-checks`, `--allow-dirty` and `--any-branch` lift the guards. It publishes Windows installers only signed by the publisher (D-52): on Windows the whole run is refused, `--from` checks the signatures. Details: [the website README](../apps/website/README.md#deploy). |
| `pnpm ship:web --channel beta\|production` | Deploys the channel's web app and its encrypted relay ([The web app and the relay](#the-web-app-and-the-relay)): preflight, `pnpm test:all` (unless it passed on this commit), Railway project and the two services' domains, the relay (bundle, image, smoke test), the web app (built with the relay's URL, image, smoke test). `--dry-run` builds and stages both images and changes nothing on Railway; `--skip-checks`, `--allow-dirty` and `--any-branch` lift the guards. |
| `pnpm sign:release` | Signs the installers of the Beta release or Release run that waits for them and hands them back to the run (see "Signing a release"). Windows only; `--run <id>`, `--thumbprint <sha1>`, `--dry-run`, `--try <file>`. |
| `pnpm test:live-ai` | The live AI checks against real models ([Live AI checks](#live-ai-checks)); needs a `GITEDIT_LIVE_*` key, skips everything without one. |
| `pnpm railway:check` | Whether the Railway login or token reaches everything `pnpm ship` needs, without changing anything (the Railway check workflow). |

The code is in `scripts/` (`ship.mjs`, `release-commit.mjs`, `test-all.mjs`, `build-installer.mjs`,
`release-version.mjs`, `railway-check.mjs`, shared parts in `scripts/lib/`), the workflows in `.github/workflows/`,
the channel settings of the desktop build in `apps/desktop/scripts/release-channels.mjs`, the bucket keys and routes
in `apps/website/nginx/download.js`.

## The web app and the relay

GitEdit.md on the web (D-60) is three Railway services per channel, declared in `.railway/railway.ts`: the web app
(`web`, `web-beta`: apps/web's prebuilt static app), its encrypted relay (`relay`, `relay-beta`: apps/relay's bundle
on Node) and its sandbox origin (`web-sandbox`, `web-beta-sandbox`: apps/web-sandbox's Mermaid sandbox, Word and
PowerPoint viewer and draw.io, which the app frames from another site, as the desktop app does on its own schemes).
Each channel has its own origin, so the beta keeps its own browser storage, and its own relay, so beta code never
carries production traffic. `pnpm ship:web` (`scripts/ship-web.mjs`) deploys all three; the Beta release and
Release workflows run it in their job "Deploy the web app and the relay", after the publish job, from the same commit.

- **On while the owner has it on.** The job runs only while the repository variable `WEB_DEPLOY` is `true`
  (Settings › Secrets and variables › Actions › Variables). The public web app and relay open with 0.17.0 after the
  deep internal security review (three rounds, [docs/security/web-review-brief.md](security/web-review-brief.md));
  the owner decided on 2026-12-19 not to commission an outside review. While it is off, `pnpm ship` still creates the
  six services when it applies `.railway/railway.ts`, but they stay empty: no deployment and no domain.
- **Domains.** `pnpm ship:web` gives each service a generated `*.up.railway.app` domain when it has none. For the
  website to link the web app from its first release, the web service's domain was made first (`railway domain
  --service web`) and `WEB_APP_URL` and `WEB_DEMO_URL` set to it; every deploy saves the references between the services
  again, so they name domains made that way too. The relay
  accepts only pages of its channel's web app: its `RELAY_ALLOWED_ORIGINS` references the web service's domain
  (`${{web.RAILWAY_PUBLIC_DOMAIN}}`). For a custom domain (such as `app.gitedit.md`), add it to the web service in
  Railway, to the relay's `origins` in `RELAYS` and to the sandbox's `origins` in `SANDBOXES` in `.railway/railway.ts`
  (the sandbox's pages are built to accept those origins too, so ship the web app again), then set `WEB_APP_URL` and
  `WEB_DEMO_URL` so the website links to it. A custom domain for the sandbox must be on another registrable domain
  than the web app's (not `sandbox.gitedit.md` next to `app.gitedit.md`), or draw.io shares the app's process.
- **The web app knows its relay** twice: built with `VITE_RELAY_URL`, and its CSP's `connect-src` reads the web
  service's `RELAY_ORIGIN` (`${{relay.RAILWAY_PUBLIC_DOMAIN}}`, saved again by `pnpm ship:web` on every deploy). `pnpm ship:web` refuses to run while `VITE_GITEDIT_TEST_ONLY_TLS_ROOTS` is set and never passes it
  to the build.
- **The web app and its sandbox know each other.** The app is built with `VITE_SANDBOX_ORIGIN`, and its CSP's
  `frame-src` reads the web service's `SANDBOX_ORIGIN` (`${{web-sandbox.RAILWAY_PUBLIC_DOMAIN}}`). The sandbox is built
  to accept connections only from the web app's origins (`GITEDIT_SANDBOX_APP_ORIGINS`), and its pages' CSP
  `frame-ancestors` reads its `APP_ORIGINS` (`${{web.RAILWAY_PUBLIC_DOMAIN}}`). `pnpm ship:web` saves either reference
  again when it creates the domain it names, and deploys the sandbox before the web app.
- **Deploys do not cut off a push.** Railway sends the old relay SIGTERM once the new one is live and waits 75 s
  (`drainingSeconds`) before SIGKILL; the relay refuses new connections and lets open ones finish for 60 s
  (`RELAY_DRAIN_MS`).
- **Smoke tests.** The relay: `/healthz` answers `ok`, a page of the web app's origin gets a connection to github.com,
  any other origin is refused. The sandbox: `/healthz`, and the Mermaid, viewer and draw.io pages answer with
  `frame-ancestors` naming the web app and no other site; `/` is a 404. The web app: `/build.json` names the deployed
  commit, the start page with its CSP (Trusted Types, the relay in `connect-src`, only the sandbox in `frame-src`) and
  HSTS, `/demo` and `/sw.js`.
- **Anyone can check what is served (F58).** The web app is built from the commit `/build.json` names
  (`GITEDIT_SOURCE_COMMIT`), About links that commit's source, and the build is reproducible on Linux: `pnpm
  verify:web https://app.gitedit.md` in a clean checkout of that commit rebuilds it and its sandbox origin and compares
  every file the servers send, with their security headers and types. The Tests workflow's "Web app builds reproducibly" job keeps it so; deploy from a machine on Linux (or WSL) so
  that a deployed build stays checkable.
- **If the relay refuses the web app's origin** (the smoke test says so): Railway resolved the reference before the
  web service had its domain. `pnpm ship:web` saves it again when it creates that domain; if it still fails, open the
  relay service's variables in Railway, save `RELAY_ALLOWED_ORIGINS` again with the value from `.railway/railway.ts`,
  and re-run the job. The same goes for the sandbox's `APP_ORIGINS` when its smoke test says the web app may not frame
  a page, and for the web service's `SANDBOX_ORIGIN` when the web app's says `frame-src` is not the sandbox.
- **If the relay answers `bad-request` to the smoke test:** it did not get the client's address. It reads it from
  the header named by `RELAY_CLIENT_ADDRESS_HEADER` (`x-real-ip` in `.railway/railway.ts`) and refuses a connection
  without exactly one address in it, so that clients never share one limit. Find out which header Railway's edge sets
  before changing the variable (apps/relay/README.md), and do the address checks of the relay's TODO list on the
  first beta deployment.
- **Limits** are the relay's defaults (apps/relay/README.md); change them with `RELAY_*` variables in
  `.railway/railway.ts`. Proof of work (`RELAY_PROOF_OF_WORK_BITS`) is off; turn it on if scripts abuse the relay.
- **The relay's image for self-hosting.** After the web job, the Release workflow publishes the relay's image as
  `ghcr.io/<owner>/gitedit-relay:<version>` and `:latest` ("Publish the relay image", the job's `GITHUB_TOKEN` with
  `packages: write`) with a signed build provenance attestation (`actions/attest`, Sigstore, pushed next to it on
  GHCR). GitHub creates the package as private the first time: make it public once (the package's settings, "Change
  visibility"; it cannot be made private again). Before that, check the first image: its layers are `node:22-alpine`
  plus `/app/relay.mjs` and nothing else, and `gh attestation verify oci://ghcr.io/<owner>/gitedit-relay:<version>
  --repo <owner>/gitedit.md` passes. Betas publish no image.
- **From a machine:** `pnpm ship:web --channel beta` on an up-to-date `beta` (or `--channel production` on `stable`),
  with the Railway CLI logged in and linked as for `pnpm ship`.

## Live AI checks

The AI features depend on models that change without any change in GitEdit.md, so every beta and release pull request
also runs `pnpm test:live-ai` against real models (`.github/workflows/live-ai.yml`, T13, NFR-13): the chat's
scenarios over the sample repository (`apps/desktop/live-ai`: edits that quote what they replace, recovering from a
page the user changed meanwhile, never reading `.env`, never writing outside the docs, Ask mode, instructions hidden in
a page, paging, summarizing a long conversation, the commit message) and the Playwright project `live-ai` against the
built app (the diagram AI flows). The job summary lists each scenario with its result, attempts, tool calls and tokens;
a scenario passes when one of two attempts passes. One run uses the app's default Anthropic model and costs about a
dollar.

The same workflow also checks the app as users get it (T15, T16), with `scripts/packaged-app.mjs` and
`apps/e2e/tests/live-ai/installed.spec.ts`:

- **Installed on Windows:** the installer a release ships, installed silently (`/S`) for the current user and for all
  users (Program Files), on Windows x64 and on Windows on ARM; the right architecture's `GitEdit.md.exe` must be where
  the install puts it. Each install runs the MCP relay test (as AI tools start it) and a chat with Anthropic in the
  installed app. One of them runs with the system proxy set (as on a company network) and checks that the chat's
  requests went through it.
- **Packaged for macOS and Linux** (not shipped yet): the unpacked app starts and opens a repository, and its MCP relay
  works; on Linux also a chat with a local model (Ollama, pinned in the workflow, no key).

Not automated, so checked by hand before a release that changes these areas:

- **Usage limits of the plans:** GitHub Copilot and ChatGPT (Codex) at their limit show the plan's reason and when it
  resets (an API key's limit is covered by the Anthropic Console's workspace limits).
- **Smart App Control on:** only on a freshly installed Windows 11 (it cannot be turned on again once off): install
  GitEdit.md, sign in to Codex and let it search the repository (its `rg.exe` is unsigned).
- **A company proxy that inspects TLS or asks for a sign-in:** the chat works once the company's root certificate is in
  Windows' certificate store, and a proxy sign-in shows a plain error.

- **When it fails:** read the job summary. A scenario that fails twice usually means the model now reacts differently
  to a prompt or a tool's error text: fix the prompt or the text on `develop` (and re-run by hand, below). A provider
  outage or an empty balance shows as `auth`, `offline` or `busy` notices: re-run the job later, or top up the key.
- **By hand:** Actions › Live AI checks › Run workflow (on `develop`), or locally with a key of your own in
  `GITEDIT_LIVE_ANTHROPIC_API_KEY` (see `apps/desktop/live-ai/README.md`). Run it after changing a prompt or a tool
  description, before the beta. "Which checks" `installs` runs only the install and packaged-app jobs (after a change
  to the installer or the packaging); they send a few short chat messages, the prompt scenarios most of the tokens.

## Microsoft Store

GitEdit.md is also in the Microsoft Store (D-53), as product `9PJRSG8ZS5MB` of the owner's individual developer
account in [Partner Center](https://partner.microsoft.com/dashboard/apps-and-games/overview). The Store signs the
packages and updates the installed copies; betas are not published there.

After each production release the Release workflow's job "Submit to the Microsoft Store" (`scripts/store-submit.mjs`,
`scripts/lib/store-submission.mjs`) submits the new packages through the
[Microsoft Store submission API](https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions): a new
submission (a copy of the last published one), the previous packages replaced by `GitEdit.md-Store-x64.appx` and
`-arm64.appx`, published as soon as it passes certification, the ZIP uploaded, committed, and the job waits until
Microsoft has it in pre-processing. Store listings, Properties and Age ratings stay as last published: change them in
Partner Center when the app changes what they describe (a new AI provider, something else to install, new
screenshots), in a submission of their own after the release's has been published.

- **A pending submission stops the job:** the API keeps one submission at a time. If Partner Center has a draft or a
  submission still in certification, the job fails and says so; finish or delete it in Partner Center, then re-run
  the job. A run that fails after creating its submission deletes that draft itself.
- **By hand** (the job without secrets, or when it keeps failing): download the artifact `microsoft-store-<version>`
  from the Release run (Actions › the run › Artifacts), unzip it, then in Partner Center open GitEdit.md › Start
  update, Packages: upload both files, remove the previous version's, and submit. A submission changed in Partner
  Center can no longer be committed through the API, so finish such a submission by hand.

Setup (once, by the owner):

1. **Entra application:** in Partner Center, Account settings › User management › Microsoft Entra applications ›
   Create Microsoft Entra application (or add an existing one), role **Manager**. Open it and note the **Tenant ID** and
   **Client ID**, then **Add new key** and copy the key at once (it is shown once; it expires, see below).
2. **GitHub environment `microsoft-store`** (Settings › Environments): deployment branch `stable` only, secrets
   `MS_STORE_TENANT_ID`, `MS_STORE_CLIENT_ID` and `MS_STORE_CLIENT_SECRET` (the key). Only the job "Submit to the
   Microsoft Store" uses them. Until they are there, the job only leaves a notice and the packages go by hand.
3. **Renew the key** before it expires (Partner Center shows its end date; at most two years): add a new key, replace
   `MS_STORE_CLIENT_SECRET`, then remove the old key.

What the first submission needs beyond the packages: the privacy policy URL (`https://gitedit.md/privacy`), the
support contact (contact@gitedit.md), the age rating questionnaire (IARC), the declaration that the app shows live
generative AI, a description whose first lines name what must be installed separately (an AI provider account or key;
not git, which the app ships since F6) and that GitHub Copilot and Codex download their runtime on sign-in, the reason
for `runFullTrust` (a desktop editor that runs the user's git and opens local folders), screenshots from the fixture repository, and the
AGPL-3.0 as the license terms. The name reservation lapses if nothing is submitted by 2027-03-07.

To try a package before submitting it, build it with `pnpm build:store`, sign a copy with a self-signed test
certificate whose subject is the package's publisher (`STORE_IDENTITY.publisher`), trust that certificate under
Trusted People and install the package; uninstall it before installing from the Store.

## Repository setup (once, by the owner)

- **Branches:** rename `main` to `stable` (Settings › Branches, or the branch list), create `beta` from it, keep
  `develop` the default branch. Create `beta` from `stable`, not from `develop`: a push of `develop`'s workflows to
  `beta` would release a beta right away. Until the first beta and release bring the workflows to `beta` and `stable`,
  the Release branch guard does not run there (`pull_request_target` uses the base branch's copy), so close outside
  pull requests into them by hand.
- **Environments** (GitHub's Settings › Environments, not Railway's): `production`, deployment branch `stable` only,
  and `beta`, deployment branch `beta` only. Secrets (all of them secrets, never variables: the repository's Actions
  logs are public, and GitHub masks only secrets):
  - `RAILWAY_TOKEN` (both environments): a Railway project token for the GitEdit.md project (Railway › project
    settings › Tokens), for its `production` environment. Railway has only that one environment: both channels
    deploy there, the beta under `beta/` in the same bucket. The same token can go into both GitHub environments, or
    one token each, to revoke them separately. If it cannot reach the bucket, a workspace token as
    `RAILWAY_API_TOKEN` plus the project's ID as `RAILWAY_PROJECT_ID`.
  - `RELEASE_DEPLOY_KEY` (`production` only, never `beta`: it can bypass every branch's rulesets, and only the
    Release workflow needs it): the private half of an SSH key whose public half is a deploy key with write access
    (Settings › Deploy keys). Create it locally (`ssh-keygen -t ed25519 -N "" -f release-key`), add both halves, then
    delete the files. It must be the repository's only deploy key with write access.
- **Environment `microsoft-store`** (for the [Microsoft Store](#microsoft-store) submission): deployment branch
  `stable` only. Secrets `MS_STORE_TENANT_ID`, `MS_STORE_CLIENT_ID`, `MS_STORE_CLIENT_SECRET` of the Entra
  application Partner Center lists under User management (setup in [Microsoft Store](#microsoft-store)).
- **Environment `live-ai`** (for the [Live AI checks](#live-ai-checks)): no deployment branch restriction (the checks
  run on pull requests, whose ref is not a branch) and no reviewers. Secrets: `GITEDIT_LIVE_ANTHROPIC_API_KEY`
  (required), an Anthropic API key used only for these checks, ideally in its own Console workspace with a monthly
  spend limit (about $20); optionally `GITEDIT_LIVE_OPENAI_API_KEY` with the variable `GITEDIT_LIVE_OPENAI_MODEL`
  (an OpenAI model ID), which runs the same scenarios against that model too. Optional variable:
  `GITEDIT_LIVE_ANTHROPIC_MODEL` (default: the app's default model). Without the Anthropic key the job fails, and with
  it "Ready for beta" and "Ready to release".
- **Repository variables** (Settings › Secrets and variables › Actions › Variables, optional): `WEB_APP_URL` (such as
  `https://app.gitedit.md/`) and `WEB_DEMO_URL` (such as `https://app.gitedit.md/demo`), the website's links to the
  web app and its demo. Both release workflows pass them to the website build (`VITE_WEB_APP_URL`,
  `VITE_WEB_DEMO_URL`); while one is not set, the website says "Web version coming soon" or leaves the demo out. Set
  them to the web service's domain (made by hand before its first deploy, see "Domains") just before the release
  that deploys it: the release deploys the website first, so the links lead nowhere for the few minutes until the web
  app is up, and a beta released in between would publish them early.
  `WEB_DEPLOY`: `true` deploys the web app and the relay in both release workflows
  ([The web app and the relay](#the-web-app-and-the-relay)); unset, they are not deployed.
- **Rulesets** (Settings › Rules, D-50):
  - "develop, beta and stable": pull request required, merge commits only; bypass: deploy keys (always), so the
    Release workflow can push its commit and merges, and the owner (for pull requests only).
  - "develop, beta and stable: no deletion or force push": no bypass at all, not even the deploy key.
  - "beta and stable: no creation": bypass the owner and deploy keys.
  - "beta checks" (required check "Ready for beta") and "stable checks" (required check "Ready to release"): bypass
    deploy keys only, so the owner merges with the normal button once the check is green.
  - "Release tags" (`v*`, excluding `v*-beta.*`): restrict creations; bypass the owner and deploy keys. Beta tags are
    excluded because the Beta release workflow creates them with its own token.
  - "Tags: no update or deletion" (`v*`, beta tags included): restrict updates and deletions, block force pushes; no
    bypass. Nobody moves or deletes a published version's tag.
  - "Branch names: increment/ only" (all branches, excluding `develop`, `beta`, `stable`, `increment/**`,
    `increment/**/*`, `dependabot/**` and `dependabot/**/*`; "Restrict creations", no bypass), so every new branch is
    named `increment/...` (D-48). GitHub's `**` stops at a `/`, so `increment/**` alone would not exclude
    `increment/hotfix/<topic>`, nor `dependabot/**` Dependabot's `dependabot/github_actions/...` branches.

  Only the release pull requests are closed to others (the guard workflow); the required checks decide when they
  merge. To undo a ruleset in an emergency, set it to Disabled and back to Active right after.
- **Actions** (Settings › Actions › General): actions must be pinned to a full-length commit SHA, workflow permissions
  read-only, Actions may not create or approve pull requests, approval required for workflows from all external
  contributors.
- After adding or renewing `RAILWAY_TOKEN`, run Actions › Railway check (from `beta` for `beta`, from `stable`
  for `production`).

## Releasing from a machine (fallback)

When GitHub Actions cannot release, the owner can release from a Windows PC with the Railway CLI logged in and linked
(`railway login`, `railway link`, project `gitedit.md`), Node and pnpm as in the root `package.json`, `pnpm install`
and Playwright's Chromium (`pnpm --filter @gitedit/e2e exec playwright install chromium`):

Installed apps refuse an update that is not signed by the publisher (D-52), so `pnpm ship` publishes Windows
installers only signed: on Windows it refuses to build and publish in one go, and it refuses `--from` installers that are
not signed by "Open Source Developer Till Jonathan Wolff" with a timestamp (on Windows also Windows' own check of the
signature). A `--dry-run` only warns. So build, sign on the signing PC (see "Signing a release"), then publish:

1. Build: `pnpm ship:beta --build-only --version <v> --out <dir>` (the version from `pnpm release:version beta`), or
   `pnpm ship:production --build-only --out <dir>`.
2. Sign: for each installer in `<dir>`, `pnpm sign:release --try <dir>/<installer>.exe`, and move the `.signed.exe` it
   writes over the installer.
3. Publish: `pnpm ship:beta --from <dir>` (or `pnpm ship:production --from <dir>`), which recomputes the update info
   from the signed files.

- **Beta:** on an up-to-date `beta`, the three steps above, then `git push origin v<version>`.
- **Production:** on `stable` with the release commit (`pnpm release:commit apply`, commit
  `chore(desktop): release <version>`), the three steps above, push `stable` and the tag, then merge
  `stable` into `beta` and `develop`.

A push to `beta` or `stable` from a machine needs two rulesets set to Disabled (Settings › Rules): the `beta` checks or
`stable` checks ruleset, because its required check applies to the owner too, and "develop, beta and stable", because
the owner may bypass its pull request rule only through a pull request (D-50). Set both back to Active right after.

## When something goes wrong

- **Beta or Release PR checks fail:** fix it in `develop` (or the `increment/hotfix/*` branch) through a pull request and bring
  it to `beta` with the next beta pull request; the checks run again on the open pull request.
- **The Release workflow did not start** after a merge into `stable` (GitHub lost the push event, such as in an
  Actions outage): Actions > Release > Run workflow, branch `stable`. It releases `stable`'s head as the push would
  have; with nothing under `## Next` it stops at the release commit.
- **The Beta release workflow fails:** re-run the failed jobs. The version is computed again from the bucket, so a
  failed beta's number is used again.
- **The Release workflow fails before publishing** (build, upload): re-run the failed jobs. The release commit is
  reused, and so is the version: when `apps/desktop/package.json` is ahead of the newest published version, the next
  run ships that version again instead of skipping it.
- **"Merge stable into beta" or "… into develop" fails:** another file than the release notes conflicts. The release
  itself goes on. Merge `stable` into that branch by hand (into `develop` through a pull request; into `beta` the owner
  pushes the merge with `git merge --no-ff -m "Merge stable into beta" origin/stable`, a message the Beta release
  workflow skips, while the `beta` checks and "develop, beta and stable" rulesets are Disabled (see "Releasing from a
  machine"); git's own "Merge branch
  'stable' into beta" would release a beta) and keep the new entries under `## Next`.
- **"Merge stable into …" fails in its Push job** with "Not pushed": the branch moved after the merge job, or the
  merge is not what was asked for. Re-run that call's Merge job (Push runs again after it), not the whole run: the
  merge is made again on the branch as it is. "RELEASE_DEPLOY_KEY is empty here" (or a 403 for `github-actions[bot]`
  on the push) means the key did not reach the job: `release.yml` must call `merge-back.yml` with `secrets: inherit`.
  A re-run uses the workflow files of the release's own commit, so merge `stable` into `develop` by hand through a pull
  request (`git merge --no-ff origin/stable`, then `pnpm release:commit merge-notes <version> origin/stable` and
  `check-merge`); `beta` gets it with the next beta pull request.
- **An entry shows up in the next release again:** the back-merge matches entries by their text, so one reworded on
  `develop` after the beta was cut stays under `## Next`. The job's log lists every entry it kept ("kept: ..."); remove
  the old one from `## Next` through a pull request.
- **"Sign the installer" warns that the runner could not sign:** its log says why (secrets missing, SimplySign did not
  connect, signtool failed); the run then waits for the PC. Sign there with `pnpm sign:release`, and fix the cause
  for the next release (a reset SimplySign needs the new `CERTUM_OTPAUTH`, a renewed certificate the new
  `CERTUM_THUMBPRINT`, a changed SimplySign download the new pin in `scripts/sign-ci.mjs`).
- **"Wait for the signed installer" timed out** (4 hours): re-run the failed jobs and sign then. A draft
  `signing-<run id>` left over from an earlier try is replaced by `pnpm sign:release`.
- **"Check the signature" fails:** the signed file is not the built installer plus a signature, or Windows does not
  accept the signature (expired certificate, no timestamp, another signer). Read the job's error and fix the cause,
  then re-run all jobs (re-running only the failed check takes the same files again).
- **The deploy fails after the upload** (website, smoke test): re-run the failed jobs. Shipping the same version again
  replaces its uploads.
- **The Railway token no longer works:** create a new one, replace `RAILWAY_TOKEN` in both environments, run the
  Railway check.
- **"Submit to the Microsoft Store" fails:** the website release is not affected. "pending submission": finish or delete
  it in Partner Center, then re-run the job. "refused the token" (401): the key in `MS_STORE_CLIENT_SECRET` expired or
  the Entra application lost its Partner Center role (setup in [Microsoft Store](#microsoft-store)). "CommitFailed"
  with error codes: Partner Center did not accept the submission data or packages; fix it there by hand. The artifact
  stays 30 days, so a later re-run or a manual upload can use it.
- **A release has a bad bug:** there is no rollback, because installed apps never update to an older version. Fix
  forward: the next beta, or a patch through `increment/hotfix/<topic>` into `stable`.
