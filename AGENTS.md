# AGENTS.md

GitEdit.md (https://gitedit.md) is an open-source (`AGPL-3.0-only`, D-46) git-native documentation editor: a WYSIWYG
editor over plain GitHub Flavored Markdown, with git workflows simplified for non-technical users. The desktop app
(`apps/desktop`, Electron) and client-side web app (`apps/web`, https://app.gitedit.md, OPFS + in-browser git via
`@gitedit/tls` and `apps/relay`, D-60) share `@gitedit/app`.

## Hard rules

- **Branches & releases:** Never push to `develop`, `beta`, or `stable`; never open PRs into `beta` or `stable`; never
  create `v*` tags; never handle signing/release secrets; never rename `## Next` in `docs/RELEASE_NOTES.md` or bump
  `apps/desktop/package.json`.
- **Git & worktree safety:** Preserve unrelated staged/unstaged changes; only push or open PRs when requested; never
  pass `--no-verify` or edit `git config user.*`.
- **Generated, fetched & patched files:** Never hand-edit `packages/tls/wasm/` (rebuild on Linux/WSL via
  `pnpm --filter @gitedit/tls build:wasm`; Windows writes backslash paths that fail `check:wasm`),
  `packages/drawio/webapp/gitedit/ai/*` or `packages/ai/src/tools/drawioEssentials.ts` (`update-ai-references`),
  lockfiles (`pnpm-lock.yaml`, `.railway/pnpm-lock.yaml`), fetched vendor dirs (`packages/drawio/vendor/`,
  `packages/spell/vendor/`, `apps/desktop/vendor/`), or `node_modules` (use `pnpm patch` -> `patches/*.patch`, and keep
  `pnpm-workspace.yaml` security overrides).
- **Security & Trusted Types:** Never assign raw `innerHTML`. Production CSP allows exactly 4 Trusted Types policies
  (`gitedit-html`, `gitedit-worker`, `ProseMirrorClipboard`, `dompurify` in `csp.ts` and `apps/web/nginx.conf`): use
  `trustedHtml()` in `app` (`htmlPolicy().createHTML()` below `app`) only on sanitized/static HTML, and wrap every
  `new Worker(...)` URL in `trustedWorkerUrl()`. Gate external URLs with `isAllowedExternalUrl()`; never echo/log
  secrets. Dev CSP is looser on desktop and absent on web/website—verify with `e2e:electron`, `e2e:webapp`, or
  `e2e:website`.

## Where things are specified

- `docs/decisions/README.md` (D-21 onward; D-01..D-20 and the former `docs/specs` are in git history before #190); add
  new ADRs as `docs/decisions/D-xx-title.md`.
- **Planned work lives in GitHub issues** (`1.0` milestone), never in the repo: READMEs and docs describe what exists
  and why, with no todo or "deferred" lists. Close issues from the PR (`Fixes #123`).
- `CONTRIBUTING.md`: CLA/DCO, package ownership table, and third-party licensing rules.
- Package `README.md` files hold responsibilities, layering, and owned IDs—keep them in sync when present.
- Reference stable IDs (`D-xx`, issue `#123`) in public export TSDoc, tests, and commits. Existing `FR-*`, `NFR-*`, `S-x`,
  and `Q-xx` IDs come from the former specs; don't add new ones.
- UI screens follow existing screens and `pnpm dev:web`'s `#/gallery`. Build new UI states against mock services first.

## Commands & verification

pnpm 11 + Turborepo, Node >= 22.18, **git >= 2.39** (`@gitedit/git` avoids 2.40+ CLI flags).

```sh
pnpm install               # deps, Electron (ensure-electron.mjs) & dictionaries (ensure-dictionaries.mjs)
pnpm dev                   # desktop: renderer on localhost:5318 + Electron (restart for main/preload/host/mcp)
pnpm dev:web               # shared app on mock services at 127.0.0.1:5317 (#/gallery lists states)
pnpm dev:webapp            # web app on 127.0.0.1:5320 + cross-site sandbox on localhost:5321 (/demo)
pnpm dev:website           # landing page on 127.0.0.1:5319
pnpm build                 # turbo build
pnpm typecheck             # tsc per package
pnpm lint                  # oxlint (layering rules + import/no-cycle)
pnpm format                # oxfmt (format:check before hand-in)
pnpm test                  # all Vitest projects without benchmarks (pnpm test:bench) and desktop-build checks (pnpm test:built)
pnpm e2e                   # builds desktop + Playwright web (mock) & electron (also: pnpm e2e:web, pnpm e2e:electron)
pnpm e2e:webapp            # builds web + web-sandbox; vite preview with nginx.conf CSP + local relay/git (GITEDIT_WEBAPP_BROWSERS=chromium)
pnpm e2e:website           # builds website; vite preview with nginx.conf CSP + axe WCAG 2.2 AA
pnpm test:all              # all suites (excludes live-ai); --bail, --serial, --only <format,typecheck,lint,test,bench,e2e,e2e:ui,e2e:editor,e2e:website,e2e:webapp>
pnpm test:live-ai          # real-model AI checks (run after prompt/tool edits; uses GITEDIT_LIVE_* keys or GITEDIT_LIVE_OLLAMA_MODEL)
# Packaging, release & deploy-verification scripts: see package.json and docs/RELEASING.md
```

Targeted runs & fixtures:

```sh
pnpm vitest run --project <pkg> [file] [-t "name"]   # <pkg> = package/app folder name, or scripts
pnpm --filter @gitedit/ui e2e                        # package Playwright suites (ui, editor)
```

- One-time browsers: `pnpm --filter @gitedit/e2e exec playwright install chromium firefox webkit`.
- Fixture repos: `node tools/fixture-repo/create.mjs <dest> [--state changes|clean|merge-ready|merging]`.
- **Port & Playwright traps:** `e2e:web` sets `reuseExistingServer: true` on port 5317—set `GITEDIT_WEB_PORT` if another
  worktree runs `dev:web`. Always pass `--project` when invoking Playwright directly so `live-ai` does not hit paid
  models when `GITEDIT_LIVE_*` keys are set.
- **Before handing in:** PRs into `develop` run **no GitHub Actions**—local checks are the only gate before beta.
  While working, run `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`, plus targeted E2E:
  `pnpm e2e` (desktop/app/services), `pnpm e2e:webapp` + `pnpm check:web-reproducible` (`apps/web`/`web-sandbox`/
  `relay`), `pnpm e2e:website` (`apps/website`), `pnpm --filter @gitedit/ui e2e` (`packages/ui`),
  `pnpm --filter @gitedit/editor e2e` (`packages/editor`/`md-bridge`). Report any skipped checks.
- **Before opening a PR:** Run `pnpm test:all` on the commit you open the PR from and open it only when every suite
  passed (none failing, none left out with `--only`). Say so in the PR's "How it was tested".

## Git, release notes & releases

- **Branches (D-41, D-47, D-48):** Start from `origin/develop` and target `develop` (no `main`). Name every branch
  `increment/<topic>` (lowercase, hyphenated; hotfixes `increment/hotfix/<topic>`), overriding any tool-suggested prefix
  (`claude/...`, `codex/...`, `gemini/...`, `feature/...`), which a GitHub ruleset rejects on push. Follow
  `.github/PULL_REQUEST_TEMPLATE.md` when opening PRs.
- **Commits:** Sign off every commit with `git commit -s` (`Signed-off-by:`, DCO 1.1; see `CONTRIBUTING.md`). Use
  Conventional Commits (`feat(pkg): ... (#123, D-xx)`), explain *why* in the body, and name regression tests.
- **GitHub issues:** When you start work on an issue, set its status on the GitEdit.md project to **In Progress**
  and verify the change. When creating an issue, describe the goal by default. Decide the implementation during the work.
- **Release notes** (D-29, #187): For each user-visible app change, add `docs/changes/<topic>.<kind>.md` with one
  paragraph in plain user words (no IDs, package names, git internals, or metrics). Use `new` for features or
  `improved`, `fixed`, `security` for patches. Skip invisible technical changes, tests, docs and website changes.
  Follow the instructions in `docs/RELEASE_NOTES.md` and leave `## Next` empty.
- **Releasing (owner only; see `docs/RELEASING.md`):** *"Do a release"* means verify the branch (`pnpm test:all`; for
  production also check `pnpm release:commit plan` and its notes preview) and tell the owner which PR to open (`develop` -> `beta`
  or `beta` -> `stable`).
- **Workflow security (`.github/workflows/`):** Pin actions by commit SHA with version comment, request minimal
  permissions, scope secrets to their environment/step, pass untrusted event data only via `env:`, and never check out
  or run PR code in `pull_request_target`.
- **New dependencies:** Only common, well-maintained libraries when nothing installed fits; add via `pnpm add` in the
  target package and report name, version, and reason in your reply and commit message. Install scripts are blocked
  outside `pnpm-workspace.yaml`'s allow-list (`minimumReleaseAge: 1440` blocks releases < 24h old). Bundled deps must
  ship an AGPL-compatible (non-AGPL) licence file (`apps/desktop/scripts/build.mjs` and `apps/web/third-party.ts` fail
  otherwise; add fallbacks in both when needed).

## Architecture

- **Layout (D-21):** `apps/` (`desktop`, `web`, `web-sandbox`, `relay`, `website`, `e2e`, ...), `packages/`
  (source-exported `@gitedit/*` TypeScript—no inter-package build step), `docs/`, `tools/`, `scripts/`. Services deploy
  as Docker images on Railway (`.railway/railway.ts`, `docs/RELEASING.md`).
- **Process model:**
  - `apps/desktop`: Electron `main` (`app://`, `gitedit-asset://`, `gitedit-render://`, `gitedit-drawio://`, CSP,
    dialogs, `MessagePort` brokering, `--mcp` relay, `safeStorage` keychain & GitHub OAuth); `host` `utilityProcess`
    (fs, watcher, git CLI, AI runtimes, MCP hub, Checks network work—validated in `apps/desktop/src/host/validate.ts`;
    secrets live in `main`/`host`, never in the renderer); sandboxed renderer (`contextIsolation`, minimal preload where
    `requestPort` is the only outbound IPC request plus `getPathForFile`/metadata). Renderer main thread runs UI, editor,
    AI loop, and DOM renderers; **3 workers** run `workspace` (`workspace`, `search`, `git`, `drawio`), `markdown`
    (`render`, `diff`, `preview`), and `checks` (`checks`, `spell`, Harper WASM; D-33)—both `workspace` and `checks` hold
    direct host ports. Mermaid, Office viewer, and draw.io run in cross-origin sandbox iframes.
  - `apps/web`: Same real `AppServices` and 3 lazy workers alongside an in-browser repo worker (`apps/web/src/repo/` over
    `platform-web`, `@gitedit/git/web`, `@gitedit/tls` -> `apps/relay`), production service worker, and `apps/web-sandbox`.
    Builds enforce first-load/precache gzip budgets and lazy imports (`apps/web/first-load.ts`, `precache.ts`: keep KaTeX,
    Harper, draw.io, MathJax, pdf.js behind dynamic imports) plus deterministic output (`check:web-reproducible`).
  - **Network & host parity:** Renderer/workers cannot make arbitrary network calls (desktop `restrictNetwork` allows
    only `https:` images; web `connect-src` allows only `self`, relay, `api.github.com`)—put new network work in `host`
    or the web repo worker (+ CSP update). `@gitedit/git` (CLI) and `@gitedit/git/web` (isomorphic-git) are kept in parity
    by `packages/git/test/web-parity.test.ts`. Any host RPC contract change must update `platform-electron/src/host-api.ts`,
    `packages/app/src/workers/host.ts` (`AppHostApi`), `apps/desktop/src/host/{host-api,validate}.ts`,
    `apps/web/src/repo/host.ts`, and `packages/app/src/services/mock/`.
- **Shared app (`packages/app`):** One React 19 app for every shell; screens talk only to `useServices()` (`AppServices`
  in `src/services/types.ts`, mock + real) and gate shell-specific UI on capabilities. Hash router with URL overlays.
- **Document model (D-05..D-08, D-36):** Canonical Markdown text is the single source of truth and holds the only undo
  history. `@gitedit/markdown` (micromark -> mdast) is shared across editor, renderer, diff, links, and search;
  `@gitedit/md-bridge` projects to ProseMirror and prints minimal splices so untouched bytes never change (FR-EDIT-02);
  Source mode uses CodeMirror 6. Edits write directly to disk after a brief typing pause (D-36)—**no Save button, no
  unsaved state, no new draft store**; git commit is the review.
- **PAL:** `@gitedit/platform` defines interfaces; `platform-node`/`platform-electron` implement desktop, `platform-web`
  (OPFS, IndexedDB, Web Locks, BroadcastChannel) implements web.
- **Layering (`.oxlintrc.json` + `import/no-cycle`):**
  - Domain packages (`platform`, `rpc`, `text`, `markdown`, `md-bridge`, `workspace`, `git`, `search`, `diff`, `render`,
    `drawio`, `spell`, `checks`, `ai`, `preview`, `tls`): browser-safe and Node-free—no Node built-ins (`node:*` or bare
    `fs`/`path`/etc.), `electron`, `react`/`react-dom`, `@gitedit/app`, `@gitedit/ui`, or platform shells. Note: most
    domain `tsconfig.json`s include `"types": ["node"]`, so bare `Buffer`/`process` pass `typecheck` and `lint` yet
    crash in browsers/workers—never use them in `src/`. Root entries (`.`) of `render`, `diff`, `drawio`, and `preview`
    run in Web Workers: never touch `window`/`document` outside `./dom`, `./codemirror`, `./sandbox`, or `src/viewer/`
    (their `tsconfig` enables `DOM`).
  - `platform-web` and `apps/web`: browser APIs only (no Node, `electron`, `platform-node`, `platform-electron`;
    `platform-web` also forbids `react`, `ui`, `editor`, `app`).
  - `ui` and `editor`: no `app`, shell packages, `electron`, or `node:*`. `app`: no `electron`, `node:*`, `platform-node`,
    or `platform-electron`.

## Conventions that are easy to get wrong

- **Paths:** Use `RelPath` (repo-relative, POSIX `/`, NFC, no `./` or `..`, `''` = root); convert with `toRelPath()`,
  compare with `comparePathKey()`, and reject traversal/git aliases at working-tree boundaries with `hasGitSegment()` /
  `hasDotSegment()`. Mind Windows path and file-lock behavior (primary target and CI).
- **Text:** Bytes <-> text only via `@gitedit/text` `decode()`/`encode()`. Canonical text has no BOM and LF (`\n`) only;
  `.gitattributes` enforces LF (avoid CRLF writes on Windows). Offsets are UTF-16 offsets into canonical text; batch
  non-overlapping `TextEdit { from, to, insert }` against one original and preserve `FileEncoding` via `mapEncoding()`.
- **Errors & RPC:** Throw `GitEditError(code, message, ...)` across package boundaries; check cross-realm/RPC errors with
  `isGitEditError()` / `GitEditError.is()` (not `instanceof`). Map every new `ErrorCode` in
  `packages/app/src/services/errors.ts`; use `notImplemented('<pkg>.<fn>')` for stubs. `@gitedit/rpc` requires
  structured-cloneable values and bridges `AbortSignal` / `transfer()` only as top-level args/results or direct
  properties of top-level plain objects.
- **Long work (> ~100 ms or network):** Return `Task<T>` or accept `AbortSignal` last; cancel cooperatively rejecting
  with `CANCELLED`; no hidden timeouts.
- **Reactivity:** Services expose `Observable<T>` with immutable snapshots; read in React with `useObservable()`.
- **UI:** Black and white; colour only for diffs, git status, warnings, errors, and code syntax highlighting (D-39;
  `--ge-*` tokens from `@gitedit/ui/tokens.css`, no ad-hoc colours). No navigation rail (contextual entry points only).
  Icon/ghost buttons have `"Press to ..."` hover hints. Bundled Geist fonts only; no network fonts.
- **Code style:** Strict TypeScript (`noUncheckedIndexedAccess`, `verbatimModuleSyntax` -> `import type`). React
  Compiler is on for `packages/{app,ui}`, `apps/desktop/src/renderer`, and `apps/web/src`—no manual `useMemo`/`useCallback`
  without profiling. `oxfmt` (160 cols, single quotes, trailing commas) ignores `**/*.md`, `docs/**`, and test fixtures—
  never reformat Markdown/test fixtures whose exact bytes are tested.
- **Tests:** Live in `test/` and colocated `src/**/*.test.ts(x)` (notably `packages/app`), plus `apps/*` (except
  `apps/e2e`, which is Playwright) and `scripts`: default Node for domain/apps/scripts, happy-dom for `app`/`ui`, jsdom
  for `editor` (with per-file `// @vitest-environment` overrides). Use `fast-check` property tests for invariants (fixed
  seed in `scripts/vitest-deterministic.ts`, override with `FC_SEED=<n>`), `tools/fixture-repo` for git tests, and add a
  regression test for every fixed bug. All tests must be deterministic.
