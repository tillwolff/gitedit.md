# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

GitEdit.md is a git-native documentation editor (open source, AGPL-3.0, D-46): a WYSIWYG editor
over plain GitHub Flavored Markdown, with git workflows (branches, commits, diffs, merges) simplified for non-technical
users. The MVP is an Electron desktop app; the web shell and backend are deferred.

## Where things are specified

- `docs/specs/REQUIREMENTS.md` (what) and `docs/specs/IMPLEMENTATION.md` (how: architecture, stack, decisions
  D-01 to D-20). New decisions go in `docs/decisions/` as `D-xx-title.md` (template in its README).
- `CONTRIBUTING.md`: commands, package ownership table, layering diagram and coding conventions. Read it before
  non-trivial changes; this file only summarizes it.
- Every package has a README with responsibilities, layering rules, owned requirement IDs and a TODO checklist.
  Keep the README's status and TODO list in sync when you finish work in a package.
- Requirement IDs (`FR-TREE-05`, `NFR-07`), decision IDs (`D-xx`), spikes (`S-x`) and questions (`Q-xx`) are
  stable; reference them in code comments (TSDoc on public exports), tests and commit messages.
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
pnpm build                       # turbo build (desktop output: apps/desktop/dist/{main,preload,host,renderer})
pnpm typecheck                   # tsc per package
pnpm lint                        # oxlint, includes the layering rules and import/no-cycle
pnpm format / pnpm format:check  # oxfmt (Markdown, fixtures, docs/ and tools/fixture-repo excluded)
pnpm test                        # every Vitest project once
pnpm e2e                         # builds desktop, then Playwright web + electron projects (apps/e2e)
pnpm e2e:web / pnpm e2e:electron
pnpm test:all                    # every suite: format:check, typecheck, lint, Vitest, Playwright (e2e, ui, editor); --bail, --only a,b
pnpm build:installer             # desktop installers for this OS into apps/desktop/release, no deploy; --channel beta for GitEdit.md Beta
pnpm release:version beta        # the next beta's version and branch name (reads the bucket); `production`: the newest published
pnpm ship:beta / pnpm ship:production  # release a channel from this machine (D-26, D-41; docs/RELEASING.md); --dry-run changes nothing
pnpm --filter @gitedit/drawio run fetch  # fetch + prune the pinned draw.io webapp into packages/drawio/vendor (build/dev do it too)
```

**Branches (git flow, D-41).** `develop` is the integration branch: start every feature branch from `origin/develop`
and open its pull request against `develop`, never `main`. `main` is production and only receives release branches
through a pull request. Releases are `beta/<version>` and `release/<version>` branches from `develop`.

**Releasing** (maintainer only; contributors never need Railway). There is no CI and pushes deploy nothing; releases
run on the maintainer's machine, by
[docs/RELEASING.md](docs/RELEASING.md), which has the exact commands. Two channels: production (GitEdit.md, `x.y.z`,
from `main`) and beta (GitEdit.md Beta, a separate app that installs next to it, `x.y.z-beta.n`, from `develop`),
each with its own update feed. Only the Windows installer and the website are released.
- **"Do a beta release"**: `pnpm release:version beta`, then a `beta/<version>` branch from the latest `origin/develop`;
  `pnpm test:all` and fix every failure on the branch (one commit per fix, with a regression test) until it passes;
  `pnpm ship:beta` (builds, deploys, smoke-tests, tags `v<version>`); then merge the branch into `develop` (`--no-ff`)
  and push `develop` with the tag. No release notes and no version commit for a beta.
- **"Do a production release"**: decide the version from `## Next` in the release notes (minor for New or Improved,
  patch for fixes only), a `release/<version>` branch from the latest `origin/develop`; `pnpm test:all` and fix on the
  branch until it passes; `pnpm build:installer`; the release commit (below); `pnpm ship:production`; then merge the
  branch into `develop`, push `develop` with the tag, push the branch and open a pull request from it to `main`.
- `pnpm ship` needs the channel, refuses another branch than the channel's or uncommitted changes, runs `pnpm test:all`
  unless it already passed on that commit, and needs a Railway login and a linked project (`railway login`,
  `railway link`). Every deploy builds the website from the branch it ships. Details: `apps/website/README.md` "Deploy".

**Release notes** (`docs/RELEASE_NOTES.md`, D-29). They are for end users: the website's `/release-notes` page is
built from that file.
- Every PR with a change users notice adds a bullet under `## Next`, in `### New`, `### Improved`, `### Fixed` or
  `### Security`. Write what users can do now or what works better, in the app's words. Leave out requirement and
  decision IDs, package or function names, git internals and KB/ms figures. Refactoring, tests, build, deploy, docs
  and website changes get no entry.
- A production release makes one `chore(desktop): release x.y.z` commit on its `release/x.y.z` branch: bump
  `apps/desktop/package.json`, rename `## Next` to `## x.y.z (YYYY-MM-DD)`, add a new, empty `## Next` above it, then
  `pnpm ship:production`. The website tests and the `pnpm ship` preflight fail when the desktop version has no section.
  Betas have no release notes; their changes stay under `## Next` until the production release.
- Only the subset described at the top of the file renders (one summary paragraph, `- ` items, `code`, **bold**,
  https links); the website build rejects anything else.

Single package / single test:

```sh
pnpm vitest run --project text                       # one package (project name = package folder name)
pnpm vitest run --project md-bridge fidelity         # files matching "fidelity" in that project
pnpm vitest run --project app -t "commit form"       # tests whose name matches
pnpm --filter @gitedit/ui e2e                        # package-level Playwright suites (ui, editor) run via apps/e2e
```

Playwright's Chromium is installed once per machine: `pnpm --filter @gitedit/e2e exec playwright install chromium`.
Sample repositories matching the design boards: `node tools/fixture-repo/create.mjs <dest> [--state changes|clean|merge-ready|merging]`.

Before handing in: `pnpm typecheck`, `pnpm lint`, `pnpm test`, plus `pnpm e2e` when touching the shell, app or services
(`pnpm test:all` runs all of them and the package Playwright suites).

**New dependencies** are allowed when nothing installed does the job, but only common, well-maintained and trustworthy
libraries (widely used, an active upstream, no install scripts unless unavoidable). Add them with `pnpm add` in the
package that needs them and always tell the user which package and version you added and why, in your reply and in
the commit message. Install scripts are blocked except for the allow-list in `pnpm-workspace.yaml`.

## Architecture

Repository layout (D-21): `apps/` holds what is run or shipped (`apps/desktop`, `apps/website`, `apps/e2e`; later
`apps/web`, `apps/backend`), `packages/` the reusable `@gitedit/*` libraries, `docs/` specs and decisions, `tools/` and
`scripts/` dev helpers that are not workspace packages. Backends and websites ship as Docker images run on Railway
(D-22, D-23): each has `apps/<app>/Dockerfile` (listening on `$PORT`; the website's serves its prebuilt `dist/`) and a
`service()` in `.railway/railway.ts` (Infrastructure as Code, D-24; its own pnpm root). `scripts/ship.mjs` (`pnpm ship`,
D-26) applies that file and deploys from the maintainer's machine; services have no GitHub source.

Internal packages export their TypeScript sources (`exports` point at `src/*.ts`), so there is no build step between
packages; only apps are built.

**Process model (desktop, IMPLEMENTATION 2.3).** `apps/desktop` is a thin composition root:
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
`platform-node` and `platform-electron` implement them. Domain packages depend only on the interfaces.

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
  fixed bug gets a regression test. Git integration tests use `tools/fixture-repo`.
