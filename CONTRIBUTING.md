# Contributing to GitEdit.md

This repository is a pnpm + Turborepo monorepo. Decisions are recorded in [docs/decisions](docs/decisions/README.md),
planned work in [GitHub issues](https://github.com/tillwolff/gitedit.md/issues), and each package's README describes
what it does. For UI work, follow the existing screens and the gallery of designed states (`pnpm dev:web`, then
`#/gallery`). Decision IDs (`D-xx`) and issue numbers are stable: reference them in code comments, tests and commit
messages.

## Setup

Requirements: Node 22.18 or newer (the desktop build scripts import `.ts` configs, which needs Node's type stripping
on by default; Babel 8 for the React Compiler needs it too), pnpm 11 (Corepack: `corepack enable`), git 2.39 or newer.

```sh
pnpm install          # once; installs every dependency of every package, downloads the Electron binary and the spelling dictionaries
```

**Dependencies are locked.** Add a new one only when nothing installed does the job, and only common, well-maintained
and trustworthy libraries (widely used, an active upstream, no install scripts unless unavoidable): `pnpm add` in the
package that needs it, and name the package, its version and the reason in the pull request and the commit message so
the maintainers know. Internal packages export their TypeScript sources (`exports` point at `src/*.ts`), so there is
no build step between packages.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | Desktop app: renderer Vite dev server on **http://localhost:5318** + Electron. Renderer hot-reloads; restart for main/preload/host/mcp changes. |
| `pnpm dev:webapp` | The web app (`apps/web`) on **http://127.0.0.1:5320**, `/demo` opens the sample repository. It first builds the sandbox origin (Mermaid, Office viewer, draw.io) for it and serves it on **http://localhost:5321** (`GITEDIT_DEV_SANDBOX=reuse` skips the build when the last one fits, `=off` runs without). No CSP and no service worker in dev; `pnpm --filter @gitedit/web preview` serves the build with them. |
| `pnpm dev:website` | The landing page (`apps/website`) on **http://127.0.0.1:5319**. Docker image: see `apps/website/README.md`. |
| `node tools/website-screenshots.mjs` | Regenerates the landing page's screenshots (`apps/website/public/screenshots/`) from the running `pnpm dev:web`, light and dark. See `apps/website/README.md` "Screenshots". |
| `pnpm dev:web` | The shared app in a browser with mock services on **http://127.0.0.1:5317** (fixed port, `strictPort`). `?repo=1` opens the demo repository, `?latency=0` removes the artificial delay, `#/gallery` lists every designed state. |
| `pnpm build` | `turbo run build` (desktop: `apps/desktop/dist/{main,preload,host,renderer}`) |
| `pnpm typecheck` | `turbo run typecheck` (`tsc` per package; desktop checks main and renderer configs) |
| `pnpm test` | every Vitest project once, without the timing benchmarks and the checks that need a desktop build (#188). The Windows unit jobs shard this command. |
| `pnpm test:bench` | the timing benchmarks (`*bench.test.ts`), one file at a time so their budgets measure the code and not a busy machine |
| `pnpm test:built` | Checks the built renderer's Trusted Types policies and the MCP relay. Run `pnpm --filter @gitedit/desktop build` first. |
| `pnpm --filter @gitedit/<pkg> test` | one package's tests |
| `pnpm vitest --project <pkg>` | the same through the root workspace (watch mode; add `run` for once), e.g. `pnpm vitest run --project text` |
| `pnpm lint` | oxlint (correctness errors fail; layering rules via `no-restricted-imports`; `import/no-cycle`) |
| `pnpm format` / `pnpm format:check` | oxfmt (Markdown, fixtures and `docs/` are excluded) |
| `pnpm e2e` | builds the desktop app, then Playwright: `web` (dev:web) and `electron` (the built app; see `apps/e2e/README.md`) |
| `pnpm e2e:web` / `pnpm e2e:electron` | one Playwright project |
| `pnpm e2e:website` | the website's smoke test and axe check (WCAG 2.2 AA): builds `apps/website` and serves it with nginx.conf's security headers |
| `pnpm e2e:webapp` | the web app's smoke test: builds `apps/web` and serves it with nginx.conf's security headers (Welcome, `/demo`, offline after one visit, Trusted Types enforced) |
| `pnpm --filter @gitedit/desktop package` | installers into `apps/desktop/release/` for the current OS |
| `pnpm test:all` | every suite: `format:check`, `typecheck`, `lint`, `test` (Vitest), `bench` (the timed benchmarks), `e2e` and the Playwright suites of `@gitedit/ui`, `@gitedit/editor`, the website and the web app; lists every failure (`--bail`, `--only lint,test`). Runs them in phases, several at once (the checks with the desktop build; Vitest beside the Playwright suites; the web app's browsers alone; the timed suites alone), each with its own dev-server port and a log in `node_modules/.cache/gitedit/test-all/`; `--serial` runs one after the other. `GITEDIT_TEST_WORKERS=vitest:12,app:6,pages:3` sets the workers |
| `pnpm test:live-ai` | the AI checks against real models (`apps/desktop/live-ai/README.md`); uses `GITEDIT_LIVE_ANTHROPIC_API_KEY`, `GITEDIT_LIVE_OPENAI_API_KEY` + `GITEDIT_LIVE_OPENAI_MODEL`, or `GITEDIT_LIVE_OLLAMA_MODEL`, and skips without any. Run it after changing an AI prompt or tool description |
| `pnpm build:installer` | the installers of a release channel for this OS (`--channel beta`: GitEdit.md Beta), without deploying (D-41) |
| `pnpm build:store` | GitEdit.md's Microsoft Store packages (AppX, x64 and arm64, unsigned), on Windows (D-53) |
| `pnpm ship:beta` / `pnpm ship:production` | releases a channel (D-26, D-41, D-47): every test suite, Railway IaC, the channel's installers for this OS uploaded to the bucket, website, smoke test, tag. Releases normally run on GitHub Actions, which call it in two halves (`--build-only`, `--from`); from a maintainer's machine it is the fallback, in the same two halves with the installers signed in between (it refuses to publish unsigned Windows installers). `--dry-run` changes nothing on Railway. The process around it: [docs/RELEASING.md](docs/RELEASING.md); setup and details: `apps/website/README.md` "Deploy". |

Playwright needs its browsers once per machine: `pnpm --filter @gitedit/e2e exec playwright install chromium firefox webkit`
(Firefox and WebKit only for the web app's suite, `pnpm e2e:webapp`).

Spelling dictionaries: `pnpm install` (root `postinstall`, `scripts/ensure-dictionaries.mjs`) and
`pnpm --filter @gitedit/spell run fetch` download the pinned dictionaries into `packages/spell/vendor/` (git-ignored)
and verify their size and SHA-256: en-US, which ships with the app (the desktop build fetches it too), plus en-GB,
de-DE, de-AT and de-CH for the spell and checks tests. Offline, the postinstall only warns, and the tests that need a
missing dictionary fail with the fetch command in the message; `GITEDIT_SKIP_DICTIONARIES=1` skips the postinstall.

Sample data: `node tools/fixture-repo/create.mjs <dest> [--state changes|clean|merge-ready|merging] [--pages N]`
creates a git repository that matches the gallery states (see `tools/fixture-repo/README.md`; output in
`tools/fixture-repo/out/` is git-ignored).

## Repository layout and ownership

Top level (D-21): `docs/` holds decision records, release and security docs, `apps/` everything that is run or shipped (apps and
the end-to-end suites that drive them), `packages/` reusable `@gitedit/*` libraries. `tools/` and `scripts/` hold
development helpers that are not workspace packages.

Each package has a README with its responsibilities, layering rules and owned requirement IDs. Planned work lives in
[GitHub issues](https://github.com/tillwolff/gitedit.md/issues), not in the READMEs or the docs.
**Work only inside the package (or app folder) you own**; contract changes in another package go through its owner.

| Package | Responsibilities | Requirement IDs |
| --- | --- | --- |
| `packages/platform` | PAL interfaces, errors, events/observables, tasks, `RelPath` helpers (implemented) | NFR-10, NFR-12, NFR-05 (draft contract) |
| `packages/platform-node` | Node fs (atomic writes, long paths), `@parcel/watcher`, process runner, app data/drafts | FR-REPO-09, FR-GIT-11..13, NFR-05, NFR-10 |
| `packages/platform-web` | OPFS file system, IndexedDB app data/drafts, Web Locks writer lock, BroadcastChannel tab messages, persistent storage (the web app's PAL) | NFR-05, NFR-10, FR-REPO-09 |
| `packages/platform-electron` | preload bridge contract (port purposes, including the checks worker's), `HostApi`/`MainApi`, CSP builder, `app://`/`gitedit-asset://`/`gitedit-render://`, hardening, renderer PAL proxies | NFR-07, NFR-08, FR-MD-07, FR-MD-08, FR-REPO-12 |
| `packages/rpc` | typed birpc over every port type, errors, cancellation, transfer, events (implemented) | NFR-03, NFR-07 |
| `packages/text` | byte <-> text codec, edits, offsets, hashes (implemented) | FR-EDIT-02, FR-EDIT-16, NFR-10 |
| `packages/markdown` | micromark/mdast config, block index, source maps, front matter, raw-syntax detectors | FR-MD-01..03, 05, 11, FR-EDIT-14, FR-LINK-02/03, FR-TREE-03, NFR-01 |
| `packages/md-bridge` | ProseMirror schema/projection, format-preserving printer, canonical document, canonical ranges → WYSIWYG ranges (problem underlines) | FR-EDIT-02, 03, 14, 15, 16, FR-LINT-02, FR-CHECK-07, NFR-01 |
| `packages/editor` | WYSIWYG + Source modes, input rules, slash menu, tables, paste, find/replace, problem underlines and card | FR-EDIT-01, 04..12, 14, 15, 17..19, FR-MD-06, FR-CHECK-07, NFR-03, NFR-11 |
| `packages/render` | mdast -> hast -> HTML blocks, sanitize, Shiki, KaTeX, Mermaid sandbox, DOM commit, click-to-load for images from other websites | FR-MD-01..10, 12, NFR-03, NFR-07, NFR-08 |
| `packages/drawio` | draw.io: diagram formats, `DrawioNormalizer`, JSON embed protocol, `DrawioClient` (iframe), `DrawioRenderer` (hidden render instance), entry page + shim, fetch/prune of the pinned webapp (D-17, D-27) | FR-DIO-01..08, NFR-07 |
| `packages/preview` | read-only file previews (D-40): file types by name, CSV/TSV, Excel and PowerPoint readers over fflate, Word through mammoth (simple view, text), code through the pages' Shiki, the table compare; `./dom` draws PDF pages with pdf.js; `./viewer` is the protocol of the Word and PowerPoint viewer frame, `src/viewer/` its page (docx-preview, pptx-renderer; built with `vite.viewer.config.mjs`) | FR-ASSET-12..14 |
| `packages/diff` | rendered + source diff engines, view models, merge-conflict model | FR-DIFF-03..11, FR-GIT-07, NFR-04 |
| `packages/git` | `GitEngine`/`Repo` contracts, CLI driver, parsers, finding and checking the git program, provider types | FR-REPO-01/02, FR-GIT-01..15, FR-DIFF-01/03/12 |
| `packages/workspace` | config, page tree, link index, `WorkspaceEdit` planner/applier/undo (also the `textEdits` of Checks fixes), assets, watch pipeline, drafts of earlier versions | FR-REPO-04..09, FR-TREE-01..15, FR-LINK-01..03, FR-ASSET-01..11, FR-GIT-09, FR-CHECK-08/09, NFR-02, NFR-05 |
| `packages/search` | quick-open matcher; full-text index (D-32) | FR-LINK-01, FR-EDIT-10, FR-SRCH-01, NFR-02 |
| `packages/spell` | our own Hunspell-compatible spell engine (affixes, compounds, casing, suggestions, diacritic folding for English), tokenizer, pinned dictionary catalogue, fetch of the bundled en-US dictionary and the test set (D-33) | FR-CHECK-12..15, FR-EDIT-17 |
| `packages/checks` | Checks: problem model, Markdown-aware prose extraction, rules, `checks.json` and word lists, anchoring, autofix planning, `createSpellingEngine` (D-33) | FR-CHECK-02, 03, 08..12, 14..19, 21, FR-LINK-03/04 |
| `packages/ai` | AI core (D-34): the shared tool set and `runTool`, scope policy, agent loop with limits and compaction, provider request/stream formats, prompts | FR-AI-08, 10..12, 14, 15, 17..20, 23..26, 31..33, 38, 42, 43 |
| `packages/tls` | git over HTTPS from the browser (D-60): the TLS client (rustls with ring in WebAssembly, `rust/`, committed build in `wasm/`), the relay protocol and its WebSocket client with flow control, an HTTP/1.1 client, isomorphic-git's `http` plugin and a `fetch` for sign-in | FR-REPO-03, NFR-07, NFR-08 |
| `packages/ui` | tokens (light/dark), Geist fonts, icons, accessible primitives and components | FR-UX-03, NFR-11 |
| `packages/app` | `AppServices` contract + mock + real, router, shell, screens, overlays, gallery, workers | all screen-level FRs (see its README), FR-UX-03, NFR-11 |
| `apps/desktop` | Electron composition root: main (also the git program's file dialog and opening the checks files), preload, host utilityProcess (including the chosen git program, dictionary downloads and external link checks), renderer entry, packaging | NFR-07, NFR-08, NFR-09, FR-REPO-12, FR-CHECK-11, 13 |
| `apps/web` | the web app's shell: Vite entry, routes (`/demo`), manifest, service worker (offline after one visit), CSP with Trusted Types as HTTP headers, Docker image; real `AppServices` over the repo worker (`src/repo/`: `HostApi` over `platform-web`, `@gitedit/git/web`, and `@gitedit/tls` -> `apps/relay`) | NFR-07, NFR-08 |
| `apps/website` | landing page: pitch, product screenshots, what is coming soon, desktop downloads (OS detection), web app link; static site served from a Docker image (D-22) | NFR-07, NFR-08, NFR-11 |
| `apps/relay` | the encrypted relay for the web app (D-60): WebSocket to TCP for allow-listed git hosts on public addresses, origin check, rate limits, caps, flow control, drain on deploy; logs and stores nothing; the live spike (`spike:live`) | NFR-07, NFR-08 |
| `apps/web-sandbox` | the web app's sandbox origin (D-60): the Mermaid sandbox, the Word and PowerPoint viewer and draw.io on another site than the app, with the desktop's sandbox CSPs, framed only by the web app; static, served from a Docker image (D-22) | FR-MD-04, FR-DIO-08, NFR-07 |
| `apps/e2e` | Playwright suites (web + Electron, and the website's smoke test and axe check) | NFR-11, NFR-13 |
| `tools/fixture-repo` | design-matching sample repository generator (plain Node script, not a workspace package) | NFR-02, NFR-13 |

Inside `packages/app`, screens are owned per folder (`src/screens/<screen>/`); see `packages/app/README.md`.

## Layering

```text
apps/desktop ─────────────► everything
app ──► ui, editor, render, diff, drawio, preview, checks, spell, workspace, git, search, markdown, md-bridge, text, rpc, platform
editor ──► md-bridge, markdown, text, platform            (DOM)
ui ──► react, react-aria-components                        (DOM, no domain packages)
render, diff ──► markdown, text, platform                  (root entries DOM-free; ./dom, ./codemirror use the DOM)
drawio ──► platform                                         (root entry DOM-free; ./dom uses the DOM)
checks ──► spell, workspace, markdown, text, platform      (DOM-free, Node-free; rules see only a SpellingEngine)
preview ──► render, text, platform                         (root entry DOM-free; ./dom (pdf.js) and src/viewer/ (the frame) use the DOM)
workspace ──► git (types), markdown, text, platform        (DOM-free, Node-free)
git, search, md-bridge, markdown ──► text, platform        (DOM-free, Node-free)
spell ──► platform                                         (DOM-free, Node-free)
tls ──► platform                                           (DOM-free, Node-free; WebSocket and WebAssembly)
apps/relay ──► tls (protocol), node:*, ws
text, rpc ──► platform                                     platform ──► nothing
platform-node ──► platform, text, node:*                   platform-electron ──► platform, rpc, git (types), electron
platform-web ──► platform                                  (browser APIs only: OPFS, IndexedDB, Web Locks, BroadcastChannel)
apps/web ─────────────────► everything but node:* and electron (the repo worker in src/repo/ is its host)
apps/web-sandbox ─────────► render, preview, drawio (their sandbox pages, built by Node scripts; nothing imports it)
```

- Only `ui`, `app`, `editor` and the `./dom`/`./codemirror` entries touch the DOM.
- Only `platform-node`, `platform-electron`, `apps/desktop` and `apps/relay` (a server) touch `node:*` at run time
  (build and serve scripts such as `apps/web-sandbox`'s are Node too); only the first three touch `electron`.
- Domain packages never import `react`, `@gitedit/app` or `@gitedit/ui`.
- No import cycles (`import/no-cycle` is an error). `pnpm lint` enforces the import rules above.
- Workers: domain work runs in the workspace worker (`workspace`, `search`, `git` calls), the markdown worker
  (`render`, `diff`) and the checks worker (`checks`, `spell`; D-33); the renderer main thread renders UI only. The
  host does all network work for Checks (dictionary downloads, external link checks).

## Conventions

**Paths.** Every path in contracts is a `RelPath` (`@gitedit/platform`): repository-relative, POSIX `/`, NFC, no
`./`, no `..`, no trailing slash, on-disk case; `''` is the repository root. Convert input with `toRelPath()`;
compare with `comparePathKey()` (respects `FsCaps.caseSensitive`). Absolute host paths appear only where the
contract says so (folder inspection, init, clone, reveal).

**Text and offsets.** Bytes become text only through `@gitedit/text` `decode()`, text becomes bytes only through
`encode(text, encoding)`. Canonical text has no BOM and only `\n`. **Every offset is a UTF-16 offset into canonical
text** (CodeMirror and micromark convention). Edits are `TextEdit { from, to, insert }`; map positions with
`mapOffset`/`mapRange`, map encodings with `mapEncoding`. Untouched bytes must never change (FR-EDIT-02).

**Errors.** Throw `GitEditError(code, message, { retryable, details, cause })` with a code from `ErrorCode`.
Messages are user-readable English sentences. Do not throw strings or bare `Error`s across package boundaries.
Errors survive RPC (`serializeError`/`deserializeError`). The UI maps codes to guided actions in
`packages/app/src/services/errors.ts`; add a mapping whenever you add a code. Unfinished functions call
`notImplemented('<package>.<function>')`, which throws `NOT_IMPLEMENTED`.

**Tasks and cancellation.** Anything that can take longer than ~100 ms or touch the network returns a `Task<T>`
(`runTask(title, executor)`) or accepts an `AbortSignal` as its last option. Cancellation is cooperative: check
`throwIfAborted(signal)`, pass the signal down, kill child processes. Cancelling rejects with `CANCELLED`;
`isAbortError()` recognizes both DOM `AbortError` and `CANCELLED`. RPC calls forward `AbortSignal` arguments
automatically. No hidden timeouts: pass explicit ones.

**Reactivity.** Services expose `Observable<T>` (`get()` + `subscribe()`); snapshots are immutable and keep their
identity until they change, so React reads them with `useObservable()` (`useSyncExternalStore`). Use
`Emitter`/`EventSource` for discrete events and `Disposable` for anything to release.

**Security.** Renderer: `sandbox`, `contextIsolation`, no Node, a minimal preload. Production CSP enforces Trusted
Types (`gitedit-html`, `gitedit-worker`): HTML reaches the DOM only through `trustedHtml()` with sanitized render
output; never assign `innerHTML` elsewhere (the dev CSP is looser to allow React Refresh, so test with
`pnpm e2e:electron`). External URLs go through `isAllowedExternalUrl()` (https, mailto). The host validates every
call (`validateHostCall`). Tokens never cross into the renderer.

**UI.** Black and white and very clean; colour only for diffs, git status, warnings, errors and syntax highlighting
in code blocks (D-39) (`--ge-*` tokens in `@gitedit/ui/tokens.css`). There is **no navigation rail**: entry points are contextual (status bar, page header,
tree context menu, page menu). Icon buttons and ghost buttons have hover hints phrased "Press to ...". Light and dark
follow the OS. Fonts are bundled (Geist, Geist Mono); no Google Fonts or other network fonts.

**Code style.** TypeScript strict (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `exactOptionalPropertyTypes`
off). Use `import type` for types. React 19 with the React Compiler: no manual `useMemo`/`useCallback` unless a
profile shows the need. Formatting by oxfmt (print width 160, single quotes, trailing commas). Public exports get
TSDoc with the requirement IDs they serve.

## Testing

- Unit tests live in `<package>/test/` or alongside the source as `*.test.ts(x)` and run with Vitest 5 (`pnpm vitest --project <pkg>`).
  Environments: Node for domain packages, happy-dom for `app` and `ui`, jsdom for `editor`.
- Use `pnpm vitest run --project rpc --coverage.enabled --coverage.include "src/**/*.ts" --coverage.reporter=text`
  to find untested branches in one package. The glob is relative to that project's root. Check integration and
  Playwright coverage too, especially for code that crosses workers or runs in a browser.
- Keep timing budgets in `*bench.test.ts`. The release suite runs them one file at a time with `pnpm test:all --only bench`.
  Tests that need desktop artifacts live in `apps/desktop/test/built/`. The `e2e` suite of `pnpm test:all` runs them after
  a fresh build. Plain `pnpm test` uses the existing build when present.
- Wait for a reply or an observable state change instead of sleeping. Use a fake clock for deadlines.
  Stub external actions in UI tests (`vi.spyOn(services.system, 'openExternal').mockResolvedValue()`), since
  a spy alone still opens the site in happy-dom. Use a file filter or `-t` to focus a test locally.
- Property tests with `fast-check` for anything with invariants (codec, edits, printer, planner).
- Every automated test behaves the same on every run, so a failure can be reproduced from the commit alone (running in
  parallel is fine). No random inputs, seeds or orders that change between runs: fast-check draws from one fixed seed
  (`scripts/vitest-deterministic.ts`, loaded by every Vitest project); a test that names its own seed gives a fixed
  default. `FC_SEED=<n> pnpm test` tries other inputs by hand, and a failure it finds becomes a regression test.
- Every package keeps at least one test; every fixed bug gets a regression test.
- The mock services (`@gitedit/app/services/mock`) are the shared test double for UI work; the screens must render
  every gallery state against it.
- End to end: `pnpm e2e:web` (dev:web in Chromium) and `pnpm e2e:electron` (built app; pings every process,
  checks the security posture). Git integration tests use `tools/fixture-repo`.
- Before you hand in work: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm e2e` if you
  touched the shell, the app or the services.

## License and sign-off

GitEdit.md is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only, D-46).

Before your first pull request can be merged, agree to the [Contributor License Agreement](CLA.md) once, by writing
this sentence in the pull request description: `I have read the GitEdit.md CLA (CLA.md) and agree to it.` The CLA lets
the maintainer use your contribution in every edition of GitEdit.md, including a hosted one, and change the licence
later; you keep your copyright, and your contribution also stays available under the licence of the version it lands
in.

Also certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote the change or
have the right to submit it. Sign off every commit with `git commit -s`, which adds
`Signed-off-by: Your Name <you@example.com>` with your real name.

- Code copied in from elsewhere needs a permissive licence (MIT, BSD, ISC, Apache-2.0 or similar), so that the CLA can
  cover every file; keep its copyright notice in the file and name it in the pull request. Do not copy code whose
  licence you do not know, and no code under GPL, LGPL or AGPL. A dependency may use any OSI licence compatible with
  AGPL-3.0, except AGPL itself.
- A new dependency that ends up in a bundle must ship a licence text: `apps/desktop/scripts/build.mjs` writes every
  bundled package's licence into `THIRD-PARTY-NOTICES.txt` and fails on a package that has none (add a notice to its
  `fallback` list then).
- Icons, logos, fonts and pictures of others need a licence that allows redistribution; credit them in
  `apps/desktop/build/ATTRIBUTION.txt` and `packages/app/src/services/attributions.ts`.

## Release notes

[docs/RELEASE_NOTES.md](docs/RELEASE_NOTES.md) is for end users and feeds the website's release notes page (D-29).
A pull request with a change users notice adds a bullet under `## Next` (`### New`, `### Improved`, `### Fixed` or
`### Security`), in plain words and without requirement IDs or internals. Leave `## Next` and the version in
`apps/desktop/package.json` as they are: the release workflow renames `## Next` to the new version when it releases
(D-47). Betas have no release notes. The format is described at the top of the file.

## Branches and releases

Name every branch `increment/<topic>` (lowercase, words joined by `-`, such as `increment/fix-safari-export`), start
it from `develop` and open its pull request against `develop` (git flow, D-41, D-48). Only `develop`, `beta` and
`stable` have other names; a ruleset rejects pushes that create any other branch in this repository, and the
maintainer's hotfixes are `increment/hotfix/<topic>`. Please use the same names in your fork. Pull requests into
`develop` run no GitHub Actions: run `pnpm format:check`, `pnpm typecheck`, `pnpm lint` and `pnpm test` (or
`pnpm test:all`) yourself
before you open one; the maintainer's release pull requests run every suite. The release branches `beta` and `stable` only
receive the maintainer's release pull requests (`develop` into `beta`, `beta` into `stable`); a pull request into
either from anyone else is closed automatically. Releases run on GitHub
Actions (D-47) and are started by the maintainer; contributors never need access to them.
[docs/RELEASING.md](docs/RELEASING.md) describes the process.
