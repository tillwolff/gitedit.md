# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

GitEdit.md is a git-native documentation editor (open source, AGPL-3.0, D-46): a WYSIWYG editor
over plain GitHub Flavored Markdown, with git workflows (branches, commits, diffs, merges) simplified for non-technical
users. It ships as an Electron desktop app (`apps/desktop`) and a web app (`apps/web`) that runs git in the browser
through an encrypted relay (`apps/relay`, D-60).

## Where things are specified

- Decisions are in `docs/decisions/`, one file each from D-21 (D-01 to D-20 are in git history, before #190). New
  decisions go there as `D-xx-title.md` (template in its README). How the docs folder is organised is being reworked (#189).
- `CONTRIBUTING.md`: commands, package ownership table, layering diagram and coding conventions. Read it before
  non-trivial changes; this file only summarizes it.
- **Planned work lives in GitHub issues** (the `1.0` milestone for version 1.0), not in the repository: READMEs
  and docs describe what exists and why, never a todo list or a "deferred" list. When an issue is done, close it
  from the pull request (`Fixes #123`).
- Every package has a README with responsibilities, layering rules and owned requirement IDs. Keep it in sync with
  the code when you finish work in a package.
- Decision IDs (`D-xx`) and issue numbers (`#123`) are stable; reference them in code comments (TSDoc on public
  exports), tests and commit messages. Requirement (`FR-*`, `NFR-*`), spike (`S-x`) and question (`Q-xx`) IDs in
  existing comments come from the former specs (`docs/specs`, removed in #190; see git history); don't add new ones.
- Screens are built against design boards whose specs (`design-specs/<Board>.md`) the maintainer hands out per task;
  they are not in the repo. Section 7 has sizes/tokens/icons, section 8 the data the mock services mirror. Without a
  spec, follow the existing screens and `pnpm dev:web`'s `#/gallery`.
- Maintainer only: the design boards live in the maintainer's private Design canvas, whose link is in the
  maintainer's own Claude instructions, not in this repository (skip this rule if you do not have it). Whenever a
  change adds or changes UI, update the affected boards there to match, but always ask the user for permission right
  before writing to the canvas (so that no two agents change the design at the same time), even when the task already
  asks for the update.

## Commands

pnpm 11 + Turborepo, Node >= 22.18, git >= 2.40.

```sh
pnpm install                     # once; also downloads the Electron binary (scripts/ensure-electron.mjs)
pnpm dev                         # desktop: renderer dev server on 127.0.0.1:5318 + Electron (restart for main/preload/host changes)
pnpm dev:web                     # shared app in a browser with mock services on 127.0.0.1:5317 (#/gallery lists every designed state)
pnpm dev:website                 # landing page (apps/website) on 127.0.0.1:5319; Docker image: apps/website/README.md
pnpm dev:webapp                  # the web app (apps/web) on 127.0.0.1:5320 with its sandbox origin on localhost:5321: /demo opens the sample repository; apps/web/README.md
pnpm build                       # turbo build (desktop output: apps/desktop/dist/{main,preload,host,renderer})
pnpm typecheck                   # tsc per package
pnpm lint                        # oxlint, includes the layering rules and import/no-cycle
pnpm format / pnpm format:check  # oxfmt (Markdown, fixtures, docs/ and tools/fixture-repo excluded)
pnpm test                        # every Vitest project once
pnpm e2e                         # builds desktop, then Playwright web + electron projects (apps/e2e)
pnpm e2e:web / pnpm e2e:electron
pnpm e2e:website                 # builds the website, serves it with nginx's CSP: smoke test and axe WCAG 2.2 AA check
pnpm e2e:webapp                  # builds the web app, serves it with nginx's CSP: smoke test (demo, offline, Trusted Types, first load) in Chromium, Firefox and WebKit
pnpm check:web-reproducible      # the web app's build is the same from a second checkout (clean tree; Linux)
pnpm verify:web <url>            # rebuilds the commit a deployed web app names in /build.json and compares every file (and its sandbox's)
pnpm test:all                    # every suite: format:check, typecheck, lint, Vitest, benchmarks, Playwright (e2e, ui, editor, website, webapp), several at once; --bail, --only a,b, --serial
pnpm test:live-ai                # AI checks against real models (GITEDIT_LIVE_ANTHROPIC_API_KEY; skips without); not in test:all
pnpm build:installer             # desktop installers for this OS into apps/desktop/release, no deploy; --channel beta for GitEdit.md Beta
pnpm build:store                 # Microsoft Store packages (AppX x64 + arm64, unsigned; Windows only, D-53); the Release workflow builds them
pnpm release:commit plan         # what the next production release does and its version (from ## Next); `apply` writes the release commit's changes
pnpm release:version beta        # the next beta's version (reads the bucket); `production`: the newest published
pnpm ship:beta / pnpm ship:production  # release a channel from this machine: the fallback, releases run on GitHub Actions (D-47); --dry-run changes nothing
pnpm railway:check               # whether the Railway login or token reaches everything `pnpm ship` needs, changing nothing
pnpm sign:release                # Windows, owner only: sign the installers a Beta release or Release run waits for (D-52)
pnpm --filter @gitedit/drawio run fetch  # fetch + prune the pinned draw.io webapp into packages/drawio/vendor (build/dev do it too)
```

**Branches (git flow, D-41, D-47).** `develop` is the integration branch: start every feature branch from
`origin/develop` and open its pull request against `develop`. Two release branches follow it, and merging into either
releases: `beta` only receives pull requests from `develop`, `stable` only from `beta` (or an `increment/hotfix/*`
branch), and only the repository owner opens and merges them. A workflow closes every other pull request into `beta`
or `stable`. There is no `main` branch.

**Branch names (D-48).** Every branch other than `develop`, `beta` and `stable` is named `increment/<topic>`
(lowercase, words joined by `-`, such as `increment/fix-safari-export`); a hotfix is `increment/hotfix/<topic>`. This
applies to Claude too: if your session or tool suggests another name (such as `claude/...`), create and push
`increment/<topic>` instead and open the pull request from it. A ruleset rejects pushes that create any other branch
name, so a push to a `claude/...` or `feature/...` branch fails; only Dependabot's `dependabot/...` branches are
exempt. Branches that already exist keep their names.

**Releasing** (owner only; contributors never release). Releases run on GitHub Actions (D-47); the process, the
repository settings it needs and what to do when a run fails are in [docs/RELEASING.md](docs/RELEASING.md). Two
channels: production (GitEdit.md, `x.y.z`, from `stable`) and beta (GitEdit.md Beta, a separate app that installs
next to it, `x.y.z-beta.n`, from `beta`), each with its own update feed. Only the Windows installer and the website are
released.
- **Beta:** the owner opens a pull request from `develop` into `beta`. "Beta PR checks" runs every test suite and a
  Windows installer build; "Ready for beta" is the required check. Merging it starts the Beta release workflow: the next
  beta version (from the bucket), build, sign, publish, tag. No release notes and no version commit.
- **Production:** the owner opens a pull request from `beta` into `stable`. "Release PR checks" runs every test
  suite, a Windows installer build and the release check; "Ready to release" is the required check. Merging it starts
  the Release workflow: the release commit on `stable` (`chore(desktop): release <version>`, made by
  `pnpm release:commit`, never by hand), `stable` merged back into `beta` and `develop`, the installer built on
  Windows, signed, the upload and website deploy, the tag and the GitHub Release, and the Microsoft Store packages,
  which it submits to Partner Center after the website release.
- **Signing (D-52):** after the build, both workflows sign the installer on a Windows runner (`sign.yml`,
  `scripts/sign-ci.mjs`: Certum certificate in SimplySign, logged in with the secrets of the `code-signing`
  environment, which only `beta` and `stable` may use), falling back to waiting (up to 4 hours) for
  `pnpm sign:release` on the owner's PC; a separate job then checks that the signed installer is the built one plus a
  valid, timestamped signature before publishing. Claude never handles the signing secrets.
- **"Do a release" from a chat** means: check that the source branch is ready (`pnpm test:all`; for production also
  `pnpm release:commit plan` shows the expected version and `## Next` reads well) and tell the owner to open the pull
  request (`develop` into `beta` for a beta, `beta` into `stable` for production). Claude never opens pull requests
  into `beta` or `stable`, never pushes to `develop`, `beta` or `stable` and never creates `v*` tags; the
  workflows do that.
- **Workflows** (`.github/workflows/`), none of them on pull requests into `develop`: `beta-pr.yml`, `release-pr.yml`
  and `tests.yml` (pull requests into `beta` and `stable`), `release-guard.yml`, `beta.yml` (push to `beta`),
  `release.yml` (push to `stable`), `sign.yml` (called by both), `railway-check.yml`, `live-ai.yml` (real-model AI
  checks, called by `beta-pr.yml` and `release-pr.yml`; secrets in the `live-ai` environment). Actions are pinned by
  commit SHA with the version in a comment (Dependabot updates them); jobs ask only for the permissions they need;
  secrets live in the `production`, `beta`, `code-signing` (D-52), `microsoft-store` (the Store submission, D-53) and
  `live-ai` environments and go only to the steps that need them. Never echo a secret, never pass untrusted event data (branch names, titles) into `run:` except through `env:`, and never check
  out or run a pull request's code in a `pull_request_target` workflow.
- **Fallback:** `pnpm ship:beta` / `pnpm ship:production` from a Windows PC with a Railway login and a linked project
  (docs/RELEASING.md "Releasing from a machine"), in two halves with the installers signed in between: `--build-only`,
  `pnpm sign:release --try`, then `--from`; it refuses to publish unsigned Windows installers (T34). `pnpm ship`
  refuses another branch than the channel's or uncommitted changes, and runs `pnpm test:all` unless it already passed
  on that commit.

**Release notes** (`docs/RELEASE_NOTES.md`, D-29). They are for end users: the website's `/release-notes` page is
built from that file.
- Every PR with a change users notice adds a bullet under `## Next`, in `### New`, `### Improved`, `### Fixed` or
  `### Security`. Write what users can do now or what works better, in the app's words. Leave out requirement and
  decision IDs, package or function names, git internals and KB/ms figures. Refactoring, tests, build, deploy, docs
  and website changes get no entry.
- The Release workflow makes the release commit on `stable` (`pnpm release:commit apply`): the version from `## Next`
  (a minor for New or Improved, a patch for Fixed or Security only), `## Next` renamed to `## x.y.z (YYYY-MM-DD)`, a
  new, empty `## Next` above it. Never rename `## Next` or bump `apps/desktop/package.json` in a pull request. Betas
  have no release notes; their changes stay under `## Next` until the production release.
- Only the subset described at the top of the file renders (one summary paragraph, `- ` items, `code`, **bold**,
  https links); the website build rejects anything else.

Single package / single test:

```sh
pnpm vitest run --project text                       # one package (project name = package folder name)
pnpm vitest run --project md-bridge fidelity         # files matching "fidelity" in that project
pnpm vitest run --project app -t "commit form"       # tests whose name matches
pnpm --filter @gitedit/ui e2e                        # package-level Playwright suites (ui, editor) run via apps/e2e
```

Playwright's browsers are installed once per machine: `pnpm --filter @gitedit/e2e exec playwright install chromium firefox webkit`
(Firefox and WebKit only for `pnpm e2e:webapp`; `GITEDIT_WEBAPP_BROWSERS=chromium` runs it without them).
Sample repositories matching the design boards: `node tools/fixture-repo/create.mjs <dest> [--state changes|clean|merge-ready|merging]`.

Before handing in: `pnpm typecheck`, `pnpm lint`, `pnpm test`, plus `pnpm e2e` when touching the shell, app or services
(`pnpm test:all` runs all of them and the package Playwright suites).

**New dependencies** are allowed when nothing installed does the job, but only common, well-maintained and trustworthy
libraries (widely used, an active upstream, no install scripts unless unavoidable). Add them with `pnpm add` in the
package that needs them and always tell the user which package and version you added and why, in your reply and in
the commit message. Install scripts are blocked except for the allow-list in `pnpm-workspace.yaml`.

## Architecture

Repository layout (D-21): `apps/` holds what is run or shipped (`apps/desktop`, `apps/web`, `apps/relay`,
`apps/website`, `apps/e2e`, ...), `packages/` the reusable `@gitedit/*` libraries, `docs/` decisions, release and security docs, `tools/` and
`scripts/` dev helpers that are not workspace packages. Backends and websites ship as Docker images run on Railway
(D-22, D-23): each has `apps/<app>/Dockerfile` (listening on `$PORT`; the website's serves its prebuilt `dist/`) and a
`service()` in `.railway/railway.ts` (Infrastructure as Code, D-24; its own pnpm root). `scripts/ship.mjs` (`pnpm ship`,
D-26) applies that file and deploys from the maintainer's machine; services have no GitHub source.

Internal packages export their TypeScript sources (`exports` point at `src/*.ts`), so there is no build step between
packages; only apps are built.

**Process model (desktop).** `apps/desktop` is a thin composition root:
- Electron main: windows, `app://` / `gitedit-asset://` / `gitedit-render://` schemes, CSP, dialogs, and brokering of
  `MessagePort`s between renderer, workers and host.
- Host `utilityProcess`: all file system, watcher and git CLI work (`HostApi` over `@gitedit/platform-node` and
  `@gitedit/git`'s CLI engine). Every call is validated in `apps/desktop/src/host/validate.ts`. Tokens and
  credentials stay here (askpass bridge); they never enter the renderer.
- Renderer (sandboxed, contextIsolation, preload exposes only `requestPort`): the main thread renders UI only.
  Domain work runs in two workers: the workspace worker (`workspace`, `search`, `git` calls; it has a direct port to
  the host so file bytes never cross the main thread) and the markdown worker (`render`, `diff`). Mermaid runs in a
  cross-origin sandbox iframe with no network.
- All cross-process calls go through `@gitedit/rpc` (typed birpc over MessagePort, with AbortSignal and error
  serialization).

**The shared app (`packages/app`).** One React 19 app for every shell. Screens talk only to `useServices()`
(`AppServices` in `src/services/types.ts`), which has a mock implementation (dev:web, tests, `?services=mock`) and a
real one (`src/services/real/`, over the workers and host). Build every designed state against the mock first.
Routing is a hash router with overlays in the URL.

**Document model (D-05 to D-08).** The canonical Markdown text is the single source of truth and holds the only undo
history. `@gitedit/markdown` (micromark -> mdast, one shared extension set) is used by editor, renderer, diff, link
index and search. `@gitedit/md-bridge` projects the text into ProseMirror for WYSIWYG and prints each edit back as a
minimal text splice, so untouched bytes never change (FR-EDIT-02); Source mode is CodeMirror 6 on the same state.

**Platform abstraction (PAL).** `@gitedit/platform` defines interfaces (fs, process, app data, tasks, events, errors);
`platform-node` and `platform-electron` implement them for the desktop, `platform-web` (OPFS, IndexedDB, Web Locks,
BroadcastChannel; browser APIs only) for the web app's repo worker. Domain packages depend only on the interfaces.

**Layering** (enforced by oxlint `no-restricted-imports` in `.oxlintrc.json`):
- Domain packages (`platform`, `text`, `markdown`, `md-bridge`, `workspace`, `git`, `search`, `diff`, `render`) are
  DOM-free and Node-free: no `node:*`, `electron`, `react`, `@gitedit/app`, `@gitedit/ui`, `platform-node`,
  `platform-electron`. (`render` and `diff` have `./dom` / `./codemirror` entries that may use the DOM.)
- `ui` and `editor` must not import the app, shell packages, `electron` or `node:*`.
- `app` must not import `electron`, `node:*`, `platform-node` or `platform-electron`; the desktop renderer entry
  composes those and passes them in.

## Conventions that are easy to get wrong

- **Paths** in contracts are `RelPath` (repo-relative, POSIX `/`, NFC, no `./` or `..`, `''` = root). Convert with
  `toRelPath()`, compare with `comparePathKey()`.
- **Text**: bytes <-> text only through `@gitedit/text` `decode()` / `encode()`. Canonical text has no BOM and only
  `\n`. Every offset is a UTF-16 offset into canonical text; edits are `TextEdit { from, to, insert }`.
- **Errors**: throw `GitEditError(code, message, ...)` with an `ErrorCode`, never strings or bare `Error`s across
  package boundaries. Add a guided-action mapping in `packages/app/src/services/errors.ts` for every new code.
  Unfinished functions call `notImplemented('<package>.<function>')`.
- **Long work** (> ~100 ms or network) returns a `Task<T>` or takes an `AbortSignal` last; cancellation is
  cooperative and rejects with `CANCELLED`. No hidden timeouts.
- **Reactivity**: services expose `Observable<T>` with immutable snapshots; React reads them with `useObservable()`.
- **Security**: production CSP enforces Trusted Types. HTML reaches the DOM only through `trustedHtml()` with
  sanitized render output; never assign `innerHTML` elsewhere. The dev CSP is looser, so verify with
  `pnpm e2e:electron`. External URLs go through `isAllowedExternalUrl()`.
- **UI**: black and white; colour only for diffs, git status, warnings, errors and syntax highlighting in code blocks
  (D-39) (`--ge-*` tokens from `@gitedit/ui/tokens.css`, no ad-hoc colours). No navigation rail: entry points are contextual (status bar, page
  header, tree context menu, page menu). Icon and ghost buttons have "Press to ..." hover hints. Fonts are bundled
  (Geist); no network fonts.
- **Code style**: TypeScript strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`).
  React Compiler is on: no manual `useMemo`/`useCallback` without a profile. oxfmt: print width 160, single quotes,
  trailing commas.
- **Tests** live in `<package>/test/*.test.ts(x)`. Environments: Node for domain packages, happy-dom for `app` and
  `ui`, jsdom for `editor`. Use `fast-check` property tests for invariants (codec, edits, printer, planner); every
  fixed bug gets a regression test. Git integration tests use `tools/fixture-repo`. Every test is deterministic: the
  same result on every run (parallel runs are fine), no random seeds or inputs that change between runs; fast-check
  uses the fixed seed from `scripts/vitest-deterministic.ts` (`FC_SEED=<n>` to try others by hand).
