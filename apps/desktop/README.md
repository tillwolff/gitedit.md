# @gitedit/desktop

The Electron shell: the composition root that starts the processes and wires ports. It holds as little logic as
possible; reusable Electron code lives in `@gitedit/platform-electron`, Node I/O in `@gitedit/platform-node`, git in
`@gitedit/git`, the UI in `@gitedit/app`. **Status: main process and host utilityProcess are real: the host serves
the whole HostApi over platform-node and the git CLI engine (fs, watchers, git, tasks, askpass, app data, drafts,
the chosen git program, and for Checks the dictionary downloads and the opt-in link check); main serves dialogs (also
choosing the git program), updates of the installed app (D-35), windows, recent repositories, opening the repository's checks files, the trash port,
`gitedit-asset://` and the built Mermaid sandbox.
On Windows and Linux the window has no menu bar and no OS title bar: the app draws the window buttons in its page
header (Window frame board, `src/main/window-frame.ts`).
The renderer entry (`src/renderer/`, owned by the app-services engineer) composes the real AppServices.**

## Processes (IMPLEMENTATION 2.3)

| Source | Process | What it does |
| --- | --- | --- |
| `src/main/index.ts` | Electron main | askpass client mode (packaged builds), single-instance lock, privileged schemes, `app://` (strict CSP with Trusted Types), `gitedit-asset://` (through the host), `gitedit-render://` (built sandbox), hardened windows (sandbox, contextIsolation, navigation and `window.open` blocked), permission denial, network blocking (sandbox frames have none; with "Click to load" only images from hosts the user loaded an image from, `createRemoteImageBackstop`, B7), no spellcheck downloads, window icon, close guard (`close-guard.ts`: `before-close` → pending edits written → close; asks when a write failed; also before quitting, while the host still runs; while the window's writes still run on the host it waits, with "Saving your changes…" after 5 s, and asks "Some changes could not be saved" after 60 s, NFR-05 / D-36), host `utilityProcess` start (environment from `host/host-env.ts`; on quit it hides the windows and waits for the host's running file writes, 30 s at most: `stopHostForQuit`) + main's own host connection (`HostMainApi`, trash port), `MessageChannelMain` port brokering per window and worker (trusted-sender check via `originOf`), dev CSP injection, `theme-changed`/`open-path` events, folder arguments (first launch and second instance) |
| `src/main/main-api.ts` | Electron main | `MainApi` (v7): app info, folder/clone-destination/file dialogs (picked files and folders are granted to the host), `confirmRepositoryFolder` (native confirmation for other folders), `openExternal` allow-list, reveal, `chooseGitProgram` (Settings > Git: the native file dialog, the picked file handed to the host's main-only `setGitProgram`), `openRepositoryFile` (Settings > Checks "Open file", `repo-files.ts`), one window per repository (`openRepositoryWindow`, `setWindowRepository`, `consumeLaunchPath`), recent repositories, theme source, window buttons (`windowState`, `minimizeWindow`, `toggleMaximizeWindow`, `closeWindow`), updates (`updateState`, `checkForUpdates`, `setAutomaticUpdates`, `installUpdate`, `openUpdateInstaller`: only the verified download, opened with `shell.openPath`), accounts (GitHub in the browser through the GitEdit.md GitHub App's device flow, F3, `@gitedit/git/hosts`' device flow with `github-app.ts`, or with a personal access token, `github-account.ts`, v14; every sign-in and sign-out goes to every window as `account-changed`, v9), print and export (`documents.ts`, v11), the network-level backstop of "Images from other websites: Click to load" (`setRemoteImageMode`, `allowRemoteImages`, v13, B7) |
| `src/main/window-frame.ts` | Electron main | window frame and application menu: no menu bar and `titleBarStyle: 'hidden'` on Windows and Linux (the app draws Minimize / Maximize / Close and the drag areas), macOS keeps its frame and an app / Edit / Window menu; `window-state` events; the keys the default menu handled (zoom, and in dev the DevTools and reload) |
| `src/main/documents.ts` | Electron main | print and export (FR-MD-13, MainApi v11): `chooseExportFile` (native Save dialog in Documents, the suggested name made safe; main keeps the path and gives the renderer an id), `writeExportFile` (once per id: the HTML, or `printToPDF` of it, A4 or Letter by the user's country, tagged with an outline), `printDocument` (`webContents.print` with the system dialog). PDF and print render in a hidden window with JavaScript off, from a private temporary file, in the in-memory `gitedit-export` session: permissions denied, requests only to files in that file's folder and `data:` (`https:` images only when the document keeps one, for at most 20 s, then it prints what it has); an `AbortSignal` closes the window; the window and the file go afterwards; files are written next to the target and renamed into place; documents over 400 Mi characters are `TOO_LARGE` (`test/documents.test.ts`, `apps/e2e/tests/electron/export.spec.ts`) |
| `src/main/repo-files.ts` | Electron main | `MainApi.openRepositoryFile`: only `.gitedit/checks.json` and `.gitedit/dictionary.txt` of the window's trusted repository root, the path built by main and checked step by step (`lstat`: no link or junction, a plain file, the real path inside the repository), then `shell.openPath`; Electron-free (`test/repo-files.test.ts`) |
| `src/main/updater.ts` | Electron main | updates (D-35): a thin layer over electron-updater's `autoUpdater` (generic provider on the website's `/updates/`, `resources/app-update.yml` written by electron-builder): its events become `UpdateState` (MainApi v7, `update-state`), automatic checks (10 s after start, every 6 h; `userData/updates/settings.json`), downloads at once, installs only on `installUpdate` (pending edits written first, then `quitAndInstall(true, true)`); Windows: removes electron-updater's cached blockmap before each check (`cachedBlockmapPath`). Stops a download that cannot work: more bytes than asked for (a network answering ranges with the whole file) retries once as a full download, a second overrun or 10 min without a byte ends in an error, and Settings offers the version's installer on the website (`downloadUrl`). Electron-free (`test/updater.test.ts`); main decides which copies can update (packaged; NSIS uninstaller or deb / rpm `package-type` present; not macOS until signed) |
| `src/main/folder-grants.ts` | Electron main | repository folders main trusts (dialog results and the roots above them, launch paths, main's recent list, confirmed folders, new folders in a picked clone parent) and grants to the host (NFR-07); a network share the renderer names is compared by its spelling and never looked up before main trusts it or the user allows it; `regrant` hands every grant to a restarted host (B3) |
| `src/main/host-restart.ts` | Electron main | after a host crash (B3, NFR-05) main starts a new host at once, grants it the folders and picked files of the old one, holds every renderer port until then, and emits `host-restarted` to every window; at most 3 restarts a minute (`createRestartBudget`); a host started after that (a Reload) is announced too. While the host is gone and 15 s after, the close guard waits for a closing window's answer (its writes wait in the window). Nothing restarts while quitting |
| `src/main/recent.ts` | Electron main | recent repositories (`userData/recent-repositories.json`, newest first, deduplicated; also `app.addRecentDocument`) |
| `src/main/askpass-client.ts` | Electron main | recognises git's askpass launcher re-entering the packaged binary (RunAsNode fuse off) and answers through the host's pipe |
| `src/main/ai-key.ts` | Electron main | the AI providers' API keys (FR-AI-29, D-42), one per key provider: encrypted with `safeStorage` in `userData/ai/keys/<provider>.bin` (only until the app closes where no keychain is usable; the one key of earlier versions, `ai/key.bin`, moves to the provider their settings name, `ai.provider` in `userData/app-data/kv/settings.json`, or in settings this version saved to the one key provider `ai.providers` turns on, else by its `sk-ant-` prefix), handed to the host with the main-only `aiUseKey(provider, …)`; renderers get its state and hint (`MainApi.aiKey/setAiKey/removeAiKey(provider)`) |
| `src/mcp/index.ts` | the `--mcp` relay (Electron main, no window) | FR-AI-35 to FR-AI-40, D-34: started by the user's AI tool; MCP over stdio with `@modelcontextprotocol/server` (`serveStdio`), forwarding to the running app's MCP hub over the private pipe; no tools until the app runs; its own bundle `dist/mcp/index.mjs`, loaded by main only with `--mcp` (before the single-instance lock) |
| `src/preload/index.ts` | preload (CJS, sandboxed) | `window.gitedit.requestPort(purpose)` only; forwards transferred ports with `window.postMessage` to the app origin |
| `src/host/index.ts` | host `utilityProcess` | connects every port main hands over to the host core (`gitedit:connect` with purpose + window, `gitedit:connect-main`); reports each window's running file writes to main (`gitedit:writes`) |
| `src/host/host-env.ts` | main + host | the host's environment (`hostEnv`: user data, app version, `UV_THREADPOOL_SIZE`, the e2e hooks only for unpackaged builds), the slow-disk test hook (`GITEDIT_TEST_FS_DELAY_MS`), the `gitedit:writes` message |
| `src/host/host-api.ts` | host `utilityProcess` | `createHostCore`: the HostApi implementation (see below) |
| `src/host/validate.ts` | host `utilityProcess` | `validateHostCall`: an argument schema for every method, RelPath containment (no `..`, no absolute paths, no `.git` segment), main-only methods |
| `src/host/askpass.ts` | host `utilityProcess` | askpass server (named pipe / Unix socket, per-registration tokens), launcher + client scripts in `userData/askpass` |
| `src/host/credential-runner.ts` | host `utilityProcess` | the host's process runner: every git child with the askpass bridge gets a registration of its own; when the host answered it with the GitHub token, `git credential reject` erases the token from git's credential helpers once the child has ended, and again once the children that ran meanwhile have ended, each reject followed by a `git credential fill` that checks it took; `forget` (sign-out, another account) and `settle` (before the host stops) (FR-REPO-03, NFR-07) |
| `src/host/github-handed.ts` | host `utilityProcess` | the note in the host's private store of the GitHub tokens git was handed (SHA-256 only) and the repository folders, until Sign out or another account erased them from git's helpers, also in a later run; the ones still pending, the next start erases (a host that ended first, an erase that did not take) |
| `src/host/checks-host.ts` | host `utilityProcess` | Checks (D-33): pinned dictionary downloads into `userData/dictionaries` (FR-CHECK-13) and the opt-in external link check with its result cache (FR-CHECK-11) |
| `src/host/net-transport.ts` | host `utilityProcess` | the link check's requests over Electron's `net.request` (system proxy; `redirect: 'manual'`, no credentials) and its name lookups over `net.resolveHost` |
| `src/host/link-address.ts` | host `utilityProcess` | which destinations the link check and "Download into repo" may contact: public internet addresses only (`isPublicAddress`, `isLocalhostName`) |
| `src/host/image-download.ts` | host `utilityProcess` | "Download into repo" (F15, `downloadImage`): one image from a public website over Electron's `net.request` (`redirect: 'manual'`, each redirect target checked first, at most 10), no credentials or cache, at most 25 MB and one minute, the type sniffed from the bytes (PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, ICO), the file name from the address |
| `src/host/git-program.ts` | host `utilityProcess` | the git program chosen in Settings > Git, kept in the host's private store `<userData>/host-data` (key `git-program`); a damaged value reads as none |
| `src/host/stash-conflicts.ts` | host `utilityProcess` | the conflicts GitEdit's own `stash apply` left (a pull's set-aside changes), kept in `<userData>/host-data` (key `git-stash-conflicts`, at most 64 repositories) so their markers keep git's labels after a restart (B4, FR-GIT-07); a damaged value reads as none |
| `src/host/ai-provider.ts` | host `utilityProcess` | AI provider requests (FR-AI-29, FR-AI-33): `@anthropic-ai/sdk` configured explicitly over `net.fetch`, the OpenAI-compatible Chat Completions stream (Ollama capabilities through `/api/show`) and OpenAI's Responses API for `api.openai.com`, request fields a server refused left out from then on, the chat models newest first, retries of busy answers with `retry` events, error mapping (no credit is not retried), the connection test |
| `live-ai/`, `vitest.live-ai.config.ts` | Node (Vitest) | the live AI checks (T13): the app's AI service over the mock repository with this host's `createAiProvider` and a real model; `pnpm test:live-ai`, not part of `pnpm test` (`live-ai/README.md`) |
| `test/mcp-relay.test.ts` with `GITEDIT_PACKAGED_APP` | Node (Vitest) | the MCP relay of an installed or packaged app instead of the development build (T15, T16; `scripts/packaged-app.mjs`) |
| `src/host/ai-account-providers.ts` | host `utilityProcess` | GitHub Copilot, Codex and the Claude plan with the user's own account (D-42, D-58): composes the installer, the adapters and their bridges under `userData/ai/` (`runtimes/`, `copilot/`, `codex/`, an empty `work/` folder); `aiAccount`, `aiSignIn` (progress as `ai-account`), `aiSignOut`, `aiForgetSession`, and GitHub Copilot's token from main (`aiUseKey('copilot', …)` → `useToken`) |
| `src/host/ai-runtime-install.ts`, `src/host/ai-runtimes.json`, `src/host/tar.ts`, `scripts/ai-runtimes.mjs` | host `utilityProcess` | the runtimes are downloaded on first sign-in, never shipped (D-42): the pinned npm tarball per platform (`ai-runtimes.json`, written by `node scripts/ai-runtimes.mjs`), npm's sha512 checked, extracted (own tar reader, no links or paths leaving the folder) into `userData/ai/runtimes/<runtime>/<version>/` (on Windows under `%LOCALAPPDATA%`, out of the roaming profile), older versions removed |
| `src/host/ai-runtime-bridge.ts`, `src/host/ai-runtime-types.ts` | host `utilityProcess` | the bridge (D-42): one runtime session per conversation; a request's change becomes answered tool calls (the open turn goes on), a new turn, or a new session with the history replayed (only the messages a request added are hashed, `ModelRequest.continues`); streams until the runtime asks for tools or the turn ends; Stop, idle sessions, the connection test |
| `src/host/ai-runtime-update.ts` | host `utilityProcess` | what both adapters share (D-42): the automatic runtime update after a GitEdit.md update moved the pin (once per process, only for a user signed in from GitEdit.md, not after a sign-in began), the download progress in words, `abortable` |
| `src/host/ai-copilot.ts` | host `utilityProcess` | GitHub Copilot over `@github/copilot-sdk` (D-42): the runtime as its own process, its built-in tools, skills, memory and instructions off, our tools declared without a handler (`external_tool.requested` answered with `handlePendingToolCall`), the system prompt replaced, the browser sign-in (only its own login counts, not the GitHub CLI's it falls back to) or the user's fine-grained token instead (`gitHubToken`, `--no-auto-login`), models with their premium-request multiplier |
| `src/host/ai-codex.ts`, `src/host/codex-rpc.ts`, `src/host/codex-protocol.ts` | host `utilityProcess` | Codex over its app-server (D-42; `@openai/codex-sdk` can neither sign in nor call our tools): JSON-RPC over stdio, `environments: []` and Codex's own tools off, our tools as `dynamicTools` (`item/tool/call`), the history replayed with `thread/inject_items`, the ChatGPT sign-in, `model/list` |
| `src/host/ai-claude.ts` | host `utilityProcess` | the Claude plan with the user's own Claude Code (F45, D-58): finds the user's install (`PATH`, the installers' folders; never downloads it), reads `claude auth status --json`, and runs it unchanged in print mode with stream-json on stdio: our system prompt in `initialize`, our tools as the in-process MCP server `gitedit` (`mcp_message` control requests, answered by tool use id), its own tools, customizations and prompts off; never signs in or out, the environment unchanged |
| `src/host/koffi-stub.ts` | host bundle | stands in for the Copilot SDK's `koffi` (its in-process transport is never used), aliased in `vite.node.config.ts` |
| `src/host/ai-files.ts` | host `utilityProcess` | whole-repository reading for AI (FR-AI-11, FR-AI-20): `git ls-files` / `git grep`, never ignored files, files inside submodules, `.git` or links leaving the repository; git runs with `core.longpaths` on Windows, and nothing is read, listed or searched when git could not read an ignore file (an in-tree `.gitignore` git refuses as a symbolic link applies nowhere, so it does not count) |
| `src/host/mcp-hub.ts`, `src/host/mcp-protocol.ts` | host `utilityProcess` | the MCP hub (FR-AI-35 to FR-AI-37): pipe + `userData/mcp/endpoint.json` with a per-start token, HMAC handshake, catalog of offered repositories, approvals, routing to windows, Disconnect |
| `src/renderer/*` | renderer + workers | owned by the app-services engineer (real AppServices, workspace and markdown workers on `@gitedit/platform-electron/proxies`, the checks worker with its own host port `host:checks-worker` and English (US) bundled); on `host-restarted` the window reconnects (B3): its host connections are `@gitedit/rpc` `SwitchableRpc`s, `RealServicesComposition.reconnectHost` opens its repositories on the new host before the main thread and the workers switch ports, then the watchers rescan, the git state is read again and failed page writes are written; the AI backend publishes the window's MCP state again |
| `src/shared/constants.ts` | all | `DEV_SERVER_PORT` (5318), env and argv names, `WEBSITE_URL` (release notes and `/updates/`, D-35), `APP_ID` / `BETA_APP_ID` and `releaseChannelOf` (D-41), `usesAppWindowFrame` (which platforms get the app-drawn frame) |
| `scripts/release-channels.mjs`, `scripts/package.mjs` | packaging | electron-builder per release channel (D-41): the beta's overrides of `electron-builder.yml`, and the build that applies them |

## The host core

- **Repository folder grants (NFR-07):** the host is the boundary that contains a compromised renderer, so
  `openRepository`, `initRepository` and `cloneRepository` accept only folders main granted with the main-only
  `allowRepositoryFolders` (else `PERMISSION_DENIED`). Grants are host-wide (the workspace worker opens what the
  window opened) and last for the host's lifetime; a granted folder inside a repository also grants that repository's
  root. Main grants folder dialog results (`pickFolder`) at once, trusts launch paths (command line, second instance),
  its own recent list (for opening) and new folders directly inside a picked clone parent (`pickCloneDestination`),
  and asks with a native message box (Cancel is the default) for any other path the renderer names through
  `confirmRepositoryFolder`: dropped folders, a typed or suggested clone destination, `#/setup?path=`, renderer-side
  recent entries main does not know. `setWindowRepository` records only granted folders in main's recent list, so
  the renderer cannot launder a path into it. `inspectFolder` stays ungated: it is read-only (existence, repository
  location, origin URL, whether `.gitedit/config.yml` names spaces), so a compromised renderer can still probe folders.
- **Repositories:** `openRepository(absRoot)` discovers the repository (`NOT_A_REPOSITORY`; bare repositories are
  `UNSUPPORTED`), opens it once for all connections (`repoId` = hash of the root) and keeps it while any connection
  that opened it is alive. Each repository has a `createNodeFileSystem` scoped to the worktree (with the trash port,
  probed `FsCaps`), its own `createCliGitEngine` (own askpass token, so prompts are attributed to it), and a git-dir
  watcher (`createNodeWatcher` on the git dir and, for linked worktrees, the common dir; `objects/`, `logs/`, … ignored)
  feeding `repo.ingestGitDirEvents` (FR-GIT-13). `RepoChange`s go out as `repo-change`.
- **Working-tree watches:** `watchStart` starts a `createNodeWatcher` subscription with the caller's ignore globs
  (`gitDir: true` adds `.git/...` events); batches go to that connection as `fs-events`.
- **Git:** every `Repo` method, paged iterables (`gitIndexEntries`, `gitListTree`, `fsWalk` with server-side cursors),
  `gitLog` through `logPage`. The runner is platform-node's `createNodeProcessRunner({ loginShellPath: true })`
  (tested against the git driver's contract: non-zero exits resolve, spawn failures reject `NOT_FOUND` →
  `GIT_NOT_FOUND`, abort kills the process tree and rejects `CANCELLED`).
- **Tasks:** clone, commit, checkout, fetch, pull, push, merge, continue take a caller-chosen `taskId`, emit
  `task-progress` (phases, fractions, hook/stderr lines) to the calling connection and stop on the call's AbortSignal
  or `taskCancel`. Closing a connection cancels its tasks.
- **Askpass (FR-REPO-03):** git's own credential helpers run first. When git needs more, it runs the launcher
  (`GIT_ASKPASS`/`SSH_ASKPASS`), which runs the client with the app's runtime and `ELECTRON_RUN_AS_NODE=1`; packaged
  builds have the RunAsNode fuse off, so the binary starts the main entry instead, which recognises the invocation
  (`askpass-client.ts`). The client sends `{ token, prompt }` to the host's pipe; the host emits `credential-request`
  to the renderer main thread of the windows using that repository and waits (5 minutes) for
  `answerCredentialRequest`. Answers go straight to git and are never stored; host keys need an explicit accept.
  While signed in to GitHub, a github.com prompt gets the account's login and token without asking. git hands what
  the askpass answered to its helpers to keep after a request succeeded, so every git child has an askpass token of
  its own (`credential-runner.ts`), and when it was handed the GitHub token, `git credential reject` with the same
  git, folder and environment erases it from the helpers when the child has ended, and once more when the git
  children that ran meanwhile have ended (one may have taken the copy from a helper and kept it again). The host notes
  every token it hands git in `host-data` (`github-handed.ts`: the token's SHA-256 and the repository folders) and
  keeps the note until Sign out or a sign-in with another token has erased that token, in this run or a later one (in
  the user-data folder for the user's global and system helpers, and in every noted repository): a clean quit does
  not prove the helpers are empty, since a git outside GitEdit can keep a copy it took meanwhile. A Sign out while a
  git command the host handed the token to still runs (a push still uploading) finds nothing yet, since git stores the
  token only when the command has succeeded; the note then stays until that command has ended and the erase after it
  took (in its folder too), so a host that ends first or an erase that does not take leaves it pending. `dispose` waits for
  the rejects of the git children it stops. A host that ends first (a crash, main's kill on quit), or an erase that did
  not take, leaves the token pending in the note, and the next start with that token erases it; a start with nothing
  pending runs nothing. Every reject but the one right after the child first asks the helpers (`git credential fill`
  without the password, no askpass, `GCM_INTERACTIVE=never`) and runs only where they still give the token: Git
  Credential Manager, the default helper of Git for Windows (2.6 too), erases the entry of that host and login
  whatever the password, so it would erase the user's own sign-in for the same login. Every reject is followed by the
  same fill: `git credential reject` exits 0 also when a helper could not erase (a `store` file locked by another
  git), so a helper that still gives the token counts as a failure. The token stays in GitEdit's encrypted store only,
  and Sign out signs git out too. Not covered: a git outside GitEdit that keeps a copy while it is signed in keeps it
  until Sign out or another account; a copy in a later helper stays when an earlier one gives another credential for
  that login (git sends that one, not the token); a Sign out whose erase fails leaves the copy (the host no longer has
  the token; signing in with it again and out erases it).
  The launcher keeps only the first non-blank output line (packaged Electron prints a stray CRLF on Windows).
- **App data:** `createJsonAppDataStore(<userData>/app-data)` (key-value + the recovery drafts earlier versions kept), read and written by the renderer;
  every write or delete is announced to the other windows as `app-data-changed` (HostApi v9), so their settings and recent repositories follow it
  and the workers.
- **File writes in flight (NFR-05, D-36 slow-disk audit):** `fsWriteFile`, `fsRename`, `fsRemove` and `fsMkdir` are
  counted while they run, per window (`onWrites` → `gitedit:writes` to main). Main's close guard keeps waiting for a
  window whose writes still run (a slow disk: each `fsync` can take seconds), and `dispose()` (quit) lets running writes
  finish first (also those that start meanwhile, 30 s at most, `writeDrainMs`) before it closes the connections, whose
  closing would abort them; main hides the windows meanwhile (every one was let go already) and gives the host that long
  before it kills it. A checked write (`ifMtime`) looks at the file again right before its rename, so another
  program's change that landed during the `fsync` fails it as `CONFLICT` instead of being replaced. The host runs with
  a libuv thread pool of 16 (`UV_THREADPOOL_SIZE`), so a few slow `fsync`s do not hold up the reads behind them.
- **Slow-disk test hook (e2e only):** `GITEDIT_TEST_FS_DELAY_MS=<ms>` in the environment of an unpackaged build makes
  every file write in the host take that much longer (page and diagram writes wait where the `fsync` is, so the file
  changes only at the end; renames, deletes, new folders and app data writes too), as on an old or busy disk. Main
  passes it to the host only when `app.isPackaged` is false (`hostEnv`); a packaged build drops it (and
  `GITEDIT_TEST_LINK_ORIGINS`) whatever the environment says. At most 60000; anything but whole milliseconds turns it
  off. Example: `GITEDIT_TEST_FS_DELAY_MS=3000 pnpm dev`, or set it in a Playwright spec's Electron `env`.
- **Hidden test windows (e2e only):** `GITEDIT_TEST_HIDDEN_WINDOWS=1` in the environment of an unpackaged build opens
  every window off screen, without the focus and without a taskbar button, and makes it never ask for the focus later
  (`src/main/test-windows.ts`). Chromium's native occlusion tracking is off and the renderer is not throttled, so pages
  render and take screenshots as on screen. The e2e suite sets it for every launch (`GITEDIT_E2E_SHOW=1` turns it off);
  packaged builds ignore it.
- **The git program (Settings > Git):** found automatically (login-shell PATH, well-known places), or the file the user
  picked in Settings: `MainApi.chooseGitProgram()` opens the native file dialog in main and hands the file to the
  main-only `HostMainApi.setGitProgram`, which checks it first (`checkChosenGit` of `@gitedit/git`: named `git.exe` /
  `git`, so no other program is ever started; runs as git; at least `MIN_GIT_VERSION`; the macOS Xcode stub is not
  run) and keeps it in the host's private store `<userData>/host-data` (`git-program.ts`), which no HostApi call
  reaches. The renderer's `settings.gitPath` of older builds is ignored (never run; the earlier UI could not set it),
  so a renderer can never make the host run a program. `gitProgram()` / `useAutomaticGit()` serve every connection;
  changes go to every window as `git-program`. A change applies without a restart: the base engine (probe, inspect,
  init, clone) is rebuilt at once; each open repository is reopened with the new git at its first call once no call
  is running on it (two CliRepos would not share the write queue), and a paged listing finishes on the CliRepo it
  started on. A chosen git that stops working falls back to the one found automatically, and Settings says so.
- **Picked files:** `readPickedFile` reads only paths the user chose in `MainApi.pickFiles` (main grants them).
- **Checks (D-33, `checks-host.ts`):** the host's only HTTP requests, each started by the user.
  - Dictionaries: catalogue languages of `@gitedit/spell/catalogue` only (validated). Both files are downloaded from
    their pinned URLs with Electron's `net.fetch` (system proxy) and verified (size and SHA-256) before anything is
    written; then `index.aff`, `index.dic` and finally `meta.json` are written atomically into
    `userData/dictionaries/<lang>/`. Every `dictionaryRead` verifies size and SHA-256 again (~3 ms per MB); a damaged
    file or an older catalogue version reads as not installed (`NOT_FOUND`). Errors: `NETWORK`, `CONFLICT`
    (checksum), `IO_ERROR` (disk), `CANCELLED`. English (US) is built in: the renderer build bundles it for the checks
    worker.
  - External links (`checkExternalLinks`, opt-in per repository): ≤ 2000 http(s) URLs per call; two requests per
    host at a time, ≥ 250 ms between request starts per host, eight URLs at a time overall; `HEAD`, then `GET` on
    403/405/501; redirects followed by hand (≤ 5; 301/308 at the start of the chain → `redirect` with the chain's
    end); no cookies or credentials; a timeout per request. 404/410/unknown host → `broken`, but when not a single
    request got an answer the unknown hosts count as `error` (offline). Server answers (`ok`, `redirect`, 404/410)
    are cached in app data `checks/external-links` (30 days, 5000 entries; read within `cacheHours`); unknown hosts,
    timeouts and errors are not. `net.fetch` cannot be used for
    this: with `redirect: 'manual'` it rejects instead of returning the 3xx answer, so `net.request` is used.
  - Public addresses only (`link-address.ts`): the link and every redirect target are checked before they are
    requested, because host requests skip Chromium's private network rules and a repository's `checks.json` can
    replace the default `ignoreDomains`. Refused: loopback, private (RFC 1918), carrier-grade NAT, link-local (cloud
    metadata `169.254.169.254`), unique local, multicast, reserved and documentation ranges, the IPv4-mapped, NAT64 and
    6to4 forms of these, and `localhost` / `*.localhost` (trailing dots too). Other names are resolved first
    (`net.resolveHost`, Chromium's resolver; Node's `dns.lookup` in tests) and refused when any address is not public;
    a name that cannot be resolved here goes to the request as before (a proxy may resolve it). A redirect into an
    `ignoreDomains` domain is not followed either (entries match without trailing dots and as punycode). Such links
    come back as `error` with `notChecked: 'private-address' | 'ignored-domain'`, never cached and never with the
    target; cached answers pointing at such a destination are checked again. Not caught: DNS rebinding (a name that is
    public for the lookup and private for the request), since `net.request` does not expose the address it connects
    to. `allowPrivateAddresses` (`ChecksHostOptions`) lets tests reach their local server; the e2e suite names its
    server's origin in `GITEDIT_TEST_LINK_ORIGINS`, which main drops from the host's environment in packaged builds.
  - "Download into repo" (`downloadImage`, F15): one `http(s)` image (no user info) from a public website, with the same
    address checks as the link check for the address and every redirect (at most 10), no cookies or credentials, at
    most 25 MB and one minute. The bytes decide whether it is an image and of which type (`image-download.ts`
    `sniffImage`); the renderer stores it as an asset of the page (`insertAsset`). Errors: `PERMISSION_DENIED` (not a
    public address), `INVALID_ARGUMENT` (not an image, too large), `NETWORK`, `TIMEOUT`, `CANCELLED`.
- **Spellcheck:** Chromium's spellchecker stays enabled in `webPreferences` (the editor sets the `spellcheck`
  attribute per page and turns it off while the app's own spelling results exist or "Check spelling" is off), and
  `blockSpellcheckDownloads` keeps its dictionaries from ever being downloaded.

## Builds

`scripts/build.mjs` builds into `dist/`: `main/index.mjs`, `preload/index.cjs`, `host/index.mjs` (Vite library
builds, `vite.node.config.ts`), `renderer/` (`vite.renderer.config.ts`, React Compiler, module workers; worker bundles
resolve packages' `worker` export condition, so DOM-only `browser` builds such as micromark's
`decode-named-character-reference` stay out of workers), `render-sandbox/` (`@gitedit/render` `sandboxViteConfig`,
origin `app://gitedit` only), `drawio/` (the pinned, pruned draw.io webapp from `@gitedit/drawio`'s
`ensureWebapp()`, fetched once into `packages/drawio/vendor`; served on `gitedit-drawio://app/<version>/`, D-27) and
`icons/`. Before the renderer, it runs `@gitedit/spell`'s `ensureDictionaries` for the bundled language (English
(US), pinned SHA-256): the checks worker imports `@gitedit/spell/vendor/en-US/index.{aff,dic}?url&no-inline`, so both
files become static assets (`dist/renderer/assets/index-*.aff`, `index-*.dic`), fetched by the worker on first use.
`dist/licenses/` holds the bundled libraries' licence files, `ATTRIBUTION.txt` (the GitHub Copilot icon, Lucide),
GitEdit.md's own `LICENSE.txt` and, in `drawio/`, the draw.io webapp's licence files (`WEBAPP_LICENCE_FILES`; the
webapp itself is packed into app.asar). `GITEDIT_LIBAVOID=<script>` (a path, relative to where the build was started)
builds the app with the user's own libavoid in place of JGraph's build in `dist/drawio` (`replaceLibavoid` of
`@gitedit/drawio/webapp`): libavoid is LGPL-2.1, whose section 6 asks that users can use the app with a changed
version, and the fuses refuse a changed app.asar, so this is the supported way. `build/THIRD-PARTY-NOTICES-HEADER.txt`
tells users how. The build fails when `main`, `preload`, `host` or `mcp` still imports a package at run time other than
`electron` and `@parcel/watcher` (`scripts/bundle-imports.mjs`): the packaged app has no other node_modules, so a
package left outside a bundle would only fail there, e.g. at the first GitHub Copilot sign-in (D-42).
`scripts/dev.mjs` (which fetches it too) runs the renderer dev server on
**http://127.0.0.1:5318**, builds main/preload/host and (once) `dist/render-sandbox-dev` for the dev origins, then
launches Electron with the vendored draw.io folder (`GITEDIT_DEV_DRAWIO_DIR`). `scripts/stage-native.mjs` copies `@parcel/watcher`'s prebuilt platform packages, x64 and arm64 (pnpm installs both through `supportedArchitectures`; the script fails when one is missing) (pnpm keeps them out
of electron-builder's reach) to `dist/native/node_modules` for packaging.

**The bundled git (Q-02, F6).** `scripts/stage-native.mjs` then stages the git that ships with the app:
`scripts/bundled-git.mjs` downloads the dugite-native builds this OS's installers need (`win-x64` and `win-arm64`;
`mac-x64` and `mac-arm64`; `linux-x64`), checks each archive against the SHA-256 in `bundled-git.json`, unpacks it into
`vendor/git/<release>/<target>` (not committed; reused while it matches) and copies it to `dist/git/<target>`.
`electron-builder.yml` puts each architecture's own into `resources/git` (`dist/git/${os}-${arch}`), so an x64 app or
Store package holds no Arm64 git and the other way round. Main hands the host its folder (`GITEDIT_BUNDLED_GIT`,
`bundledGitDir` in `src/host/host-env.ts`: `resources/git` when packaged, `dist/git/<os>-<arch>` in a development build,
where a folder the environment already names wins); the host's `findBundledGit` uses it only when its executable is
there, and `@gitedit/git` tries it after every installed git. `dist/licenses/git.txt` is git's GPL-2.0
(`build/LICENSE-git.txt`); the notices header says where its source code is. To update it: take the URLs and checksums
of the new release from the `dugite` npm package's `script/embedded-git.json`, change `bundled-git.json`, the version in
the header, `packages/app/src/services/attributions.ts` (a test checks both) and IMPLEMENTATION 3.7.

Packaging: `electron-builder.yml` (NSIS x64+arm64, dmg x64+arm64, deb, rpm; `publish` generic on the website's `/updates/`
for electron-updater, D-35; fuses: RunAsNode off, ASAR integrity on,
only load from asar; `npmRebuild: false` because `@parcel/watcher` is N-API with prebuilt binaries). electron-builder
packs the production tree of `package.json` `dependencies` into app.asar, so `@parcel/watcher` is the only one there:
everything the Vite bundles carry is a devDependency, the GitHub Copilot SDK included (its `koffi` import is stubbed),
and `files` also leaves out `@github/*`, `koffi` and its native `@koromix/*` binaries (`test/units.test.ts` checks both). The artifact
names are version-free (`GitEdit.md-Setup.exe`, `GitEdit.md-<arch>.dmg`, `gitedit-md_amd64.deb`,
`gitedit-md.x86_64.rpm`): `pnpm ship` builds them and uploads them to the installers bucket under
`v<version>/<name>` (D-26, D-31). Visitors' browsers save
them with the version in the name (`GitEdit-Installer-v0.3.0.exe`, see apps/website/README.md "Downloads").
Uninstalling on Windows removes the AI runtimes GitEdit.md downloaded and GitHub Copilot's cache
(`%LOCALAPPDATA%\<package name>\ai\runtimes` and `\ai\cache`, D-42; `customUnInstall` in `build/installer.nsh`) of the
user who uninstalls (for an install for all users, the account that approves it), but not when a new version is
installed over the old one.
Installing over an older version on Windows keeps the user's shortcuts and taskbar pin (`build/installer.nsh`; without
it electron-builder deletes and recreates them on every update not run by an auto-updater), and the packaged app sets
`APP_ID` (= `appId`) as its AppUserModelID so its windows group with the pinned shortcut. Finish with "Run GitEdit.md"
checked hides the installer before it starts the app (same file): electron-builder's finish page keeps its frozen last
page on screen until the app has started.

Release channels (D-41, [docs/RELEASING.md](../../docs/RELEASING.md)): `scripts/package.mjs` runs electron-builder
with the settings of a channel from `scripts/release-channels.mjs` merged over `electron-builder.yml`. Production uses
the file as it is. The beta is a separate app, GitEdit.md Beta: `appId` `md.gitedit.desktop.beta` (`BETA_APP_ID`, which
main sets as the AppUserModelID of versions `x.y.z-beta.n`, `appIdFor(releaseChannelOf(version))`), its own product
name, package name (`@gitedit/desktop-beta`: Electron's app name, so its own `userData` folder, settings and
single-instance lock, and electron-updater's own cache folder), installer names (`GitEdit.md-Beta-Setup.exe`, ...),
app icon (`build/beta/`, written by `build/icons.mjs`: the page with an orange "BETA" banner, D-51; main takes the
window icon of beta versions from `dist/icons/beta/`, and `dist/icons/beta/dark/` while Windows' taskbar is dark), the version given at build time (never
committed) and the update channel `beta`, so `resources/app-update.yml` asks the website for `beta.yml`. It installs next to GitEdit.md, and each only updates within its own channel. Betas have no
release notes, so the updater offers no "What's new" link for them.

Microsoft Store (D-53): `scripts/package.mjs --store` (run by `pnpm build:store` from the repo root, Windows only)
builds GitEdit.md as AppX packages for x64 and arm64 with `storeConfig()` from `scripts/release-channels.mjs`: the
identity Partner Center reserved (`STORE_IDENTITY`), `runFullTrust`, no update feed and no signature (the Store signs
them). Their logos and small icons are `build/appx/` (`build/icons.mjs` `storeAssets()`), the small icon also in light
and dark taskbar versions that Windows switches itself. In a Store copy (`process.windowsStore`) the updater reports
`store`, main sets the package's AppUserModelID (`STORE_APP_USER_MODEL_ID`), hands AI tools the package's app
execution alias (`STORE_EXECUTION_ALIAS`, `build/appx-extensions.xml`) as the MCP command and leaves the shortcut icons
to the package. `pnpm build:store` leaves `@parcel/watcher`'s prebuilt binaries out (unused on Windows, D-49).

## Commands

```sh
pnpm dev                                        # from the repo root: Electron + renderer HMR
pnpm --filter @gitedit/desktop build            # dist/{main,preload,host,renderer,render-sandbox,drawio,icons}
pnpm --filter @gitedit/desktop start            # run the last build
pnpm --filter @gitedit/desktop package:dir      # unpacked app in release/<os>-unpacked (no installer)
pnpm --filter @gitedit/desktop package          # installers into release/ (current OS)
pnpm build:installer --channel beta             # from the repo root: GitEdit.md Beta's installers (D-41)
pnpm build:store                                # from the repo root, on Windows: the Microsoft Store packages (D-53)
pnpm ship:beta / pnpm ship:production           # from the repo root: release a channel (D-26, D-41; docs/RELEASING.md)
pnpm e2e:electron                               # Playwright: smoke + host/protocol specs against dist/
```

Restart `pnpm dev` after changing main, preload or host code; the renderer hot-reloads.

## Layering

- May import every `@gitedit/*` package, `electron` and `node:*`.
- Keep files small: new Electron helpers go to `platform-electron`, new Node I/O to `platform-node`.
- The preload stays minimal. Do not expose new APIs on `window.gitedit`; add methods to `HostApi`/`MainApi` instead
  (additively where possible; document them in the platform-electron README, "HostApi changes", and say there when a
  change is not additive, like the AI key methods of HostApi v6 / MainApi v8, which take the provider first. Main,
  host and renderer ship together, so such a change updates every caller in the same commit).

## Requirements

NFR-07 (process isolation, CSP, hardening, validated IPC), NFR-08 (no telemetry, no renderer network), NFR-09
(Windows 10+, macOS 13+, Ubuntu LTS packages), FR-REPO-01/02/03/12, FR-GIT-11..13, FR-MD-04, FR-MD-07, FR-MD-08, FR-DIO-01..05, FR-DIO-08,
NFR-05, FR-CHECK-11, FR-CHECK-13 (D-33), FR-AI-11, FR-AI-20, FR-AI-29, FR-AI-33, FR-AI-35 to FR-AI-40 (D-34), updates (D-35).
IMPLEMENTATION 2.3, 2.6, 3.1, 3.7, 3.11, 3.12, 3.14.

## TODO

- [x] Main, preload, host, renderer skeleton with ping over every port
- [x] Schemes, CSP, hardening, single instance, one window per repo
- [x] Vite builds and electron-builder config (`--dir` packaging verified on Windows x64)
- [x] Host: `HostApi` with `@gitedit/platform-node` + `@gitedit/git` CLI driver, tasks, validation
- [x] Askpass bridge for git credentials (IMPLEMENTATION 3.7), packaged-binary client mode
- [x] The GitHub token the askpass hands git is erased from git's credential helpers after the git command, after the
  git commands that ran meanwhile, on Sign out and another account (also in a run after a clean quit, for a copy a
  git outside GitEdit kept, and after a git command that still ran at Sign out), before the host stops, and at the
  next start after a host that ended first or an erase that did not take (FR-REPO-03, NFR-07); the user's own Git Credential Manager sign-in for the same login stays
  (`test/github-gcm-credentials.test.ts`, GCM's plain-text store)
- [x] `gitedit-asset://` through the host, `gitedit-render://` with the built sandbox, trash port, recent repositories
- [x] `gitedit-drawio://` with the bundled draw.io webapp (D-27)
- [x] Nothing is lost when the window closes or the app quits right after typing: every window writes its pending
      edits before it closes and before the host stops on quit (NFR-05, D-36; `apps/e2e/tests/electron/flows-recovery.spec.ts`);
      the renderer's `before-close` answer (`renderer/before-close.ts`) writes the diagram editor first (a new
      diagram's first write inserts its image into the page), then the pages (`flows-diagram-disk.spec.ts`); when a write
      fails it answers so, and `main/close-guard.ts` asks "Some changes could not be saved" (Cancel / Close without
      saving) before the window closes, the app quits or an update installs
- [x] Slow disks (D-36 slow-disk audit): the close guard waits while the window's writes still run on the host
      ("Saving your changes…" with Cancel / Close anyway after 5 s, the "could not be saved" question after 60 s), a
      quit hides the windows and lets the host finish running writes, outside changes during a slow `fsync` become
      `CONFLICT`, the e2e slow-disk hook (`test/close-guard.test.ts`, `test/host-slow-disk.test.ts`)
- [x] Window frame: no menu bar or title bar on Windows and Linux, window buttons and drag areas in the page header
      (`apps/e2e/tests/electron/window-frame.spec.ts`)
- [x] Checks host (D-33): dictionary install/remove/read with pinned hashes, the external link check over
      `net.request`, the checks worker's host port, English (US) bundled (`test/checks-host.test.ts`; the smoke spec
      checks the bundled dictionary and a link check through the real utilityProcess)
- [x] The link check reaches public addresses only: every hop checked, names resolved first, redirects into ignored
      domains not followed (`test/checks-host.test.ts`, `test/link-address.test.ts`, the smoke spec)
- [x] The git program (Settings > Git): `MainApi.chooseGitProgram` (native dialog) → main-only
      `HostMainApi.setGitProgram` (checked with `checkChosenGit`, kept in `host-data`), `gitProgram()`,
      `useAutomaticGit()`, applied without a restart; the renderer's `settings.gitPath` is never run
      (`test/git-program.test.ts`, `apps/e2e/tests/electron/settings-git.spec.ts`)
- [x] `MainApi.openRepositoryFile` for Settings > Checks: only the two checks files of the window's trusted root, no
      links, `shell.openPath` (`test/repo-files.test.ts`, `apps/e2e/tests/electron/settings-checks.spec.ts`)
- [x] Print and export (FR-MD-13): `MainApi` v11 `chooseExportFile`, `writeExportFile`, `printDocument` in
      `main/documents.ts` (`test/documents.test.ts`, `apps/e2e/tests/electron/export.spec.ts`)
- [x] AI (D-34): provider requests in the host (`aiStream`, `aiModels`, `aiTest`), the key in main (`safeStorage`),
      whole-repository reading, the MCP hub and the `--mcp` relay (`test/ai-mcp.test.ts`; `test/mcp-relay.test.ts`
      runs the built relay in Electron against the hub); licences of the bundled SDKs in `dist/licenses`
- [x] MCP relay and AI on a packaged Windows build (`package:dir`): the relay with and without the app running,
      approval, Don't allow, Disconnect, the setup command with the installed exe; the Anthropic key in the keychain
      across a restart, Test connection, models, chat, Agent on a selection, Suggest, the diagram agent and Stop
- [x] OpenAI's own API (`api.openai.com`, Responses API): Test connection with the GPT-6, GPT-5.5, pro, codex and older
      models, chat with reasoning and tools, an image in a tool output, Agent on a selection, Suggest, the diagram
      agent and Stop
- [ ] MCP relay on a packaged build: no Dock icon on macOS, the AppImage path on Linux; a local OpenAI-compatible
      server (Ollama) against a packaged build
- [x] GitHub Copilot and Codex in the host (D-42): the installer, the bridge, both adapters against fakes of their
      protocols (`test/ai-runtime-install.test.ts`, `test/ai-runtime-bridge.test.ts`, `test/ai-copilot.test.ts`,
      `test/ai-codex.test.ts`; opt-in runs against the real runtimes with `GITEDIT_COPILOT_RUNTIME`,
      `GITEDIT_CODEX_BINARY`)
- [x] GitHub Copilot and Codex on Windows 11 x64 with real accounts (D-42 "Checks before a release", 2026-10-23, the
      built app on the real profile): both sign-ins and the Copilot token end to end, models and their marks, Ask and
      Edit through our tools, parallel tool calls, an image, Stop while text streams and while tools run, Continue after
      the token budget, sign-out, restart, a runtime update and a reinstall of the runtimes; the installer's uninstall
      step (kept over an update, gone on uninstall); both runtimes signed by their publishers, no Defender detection;
      the opt-in tests against the real runtimes
- [x] Chat sessions with Anthropic (API key), GitHub Copilot (token) and Codex (ChatGPT Plus), 2026-10-23: every
      effort level the models offer (None, Max, Ultra; Kimi K3 without Medium gets High), efforts kept per model across
      a restart, outdated models off and turned on again, one conversation moving between all three providers with
      tool calls (history and usage carried over), an effort change between turns of a runtime session, Stop at Ultra,
      commit messages and Agent on a selection through Copilot and Codex, an image (Copilot), a draw.io diagram edit
      (Codex); a workspace limit of the Anthropic Console (0 requests per minute) now shows Anthropic's reason
- [x] The installed and packaged app in the live AI checks (T15, T16, `.github/workflows/live-ai.yml`): the Windows
      installer for the current user and for all users on x64 and arm64, each with the MCP relay and a chat with
      Anthropic, one behind the system proxy; the packaged macOS and Linux builds start, open a repository and run the
      MCP relay, Linux also a chat with Ollama. A long conversation's compaction is a scenario of `live-ai/` (T13)
- [ ] Still checked by hand (docs/RELEASING.md "Live AI checks"): Copilot's and Codex's plan limits reached for real,
      Smart App Control turned on (Codex's `rg.exe` is unsigned), a proxy that inspects TLS or asks for a sign-in
- [x] Reconnect renderers after a host crash (B3): main restarts the host with the old grants and tells the windows,
      which reconnect without a reload (`test/proxies.test.ts`, `packages/app/test/real/host-reconnect.test.ts`,
      `apps/e2e/tests/electron/host-restart.spec.ts`)
- [x] `safeStorage` (the OS keychain) for tokens: the GitHub sign-in (`src/main/github-account.ts`, `github.bin`) and
      the AI keys (`src/main/ai-key.ts`); never in the renderer
- [x] Sign in to GitHub in the browser (F3, FR-REPO-03, D-14): the GitEdit.md GitHub App's device flow in main
      (`@gitedit/git/hosts`' `runDeviceFlow`, shared with the web app, and `github-app.ts`), its expiring tokens refreshed before they run out and on
      wake (`github-account.ts`, `test/github-account.test.ts`)
- [ ] Still open there: the real sign-in against github.com in the installed app (a company proxy, a GitHub
      organization that must approve the app)
- [x] Installers built and published by `pnpm ship` (D-26; Windows verified)
- [x] Release channels (D-41): GitEdit.md Beta as a separate app with its own feed (`scripts/release-channels.mjs`;
      Windows installer, `beta.yml` and `app-update.yml` with `channel: beta` verified)
- [x] GitEdit.md Beta's own app icon: the page with an orange "BETA" banner (`build/beta/`, `build/icons.mjs`, D-51)
- [x] App icon is the bare page; the window and shortcut icons turn white while Windows' taskbar is dark (`build/installer.nsh`, `src/main/window-icon.ts`, D-51)
- [x] Microsoft Store packages (AppX x64 + arm64, `pnpm build:store`, D-53), built by the Release workflow
- [x] The git that ships with the app (Q-02, F6): dugite-native per architecture in `resources/git`, used when no
      installed git >= 2.39 is found (`scripts/bundled-git.mjs`, `test/bundled-git.test.ts`)
- [ ] Microsoft Store: try a sideloaded package on Windows (clone, push, pull, GitHub sign-in, AI runtimes), then the
      first submission; later the upload from the Release workflow (Store submission API)
- [ ] Code signing and notarization settings; embed the icon into the Windows exe (`rcedit`, needs
      the signing toolchain download)
- [x] Auto-update with electron-updater (D-35): generic provider on the website's `/updates/` (published by `pnpm ship`),
      automatic checks (Settings > Updates), "Restart to update" after the windows wrote their pending edits; Windows (NSIS)
      and Linux (deb, rpm) (`test/updater.test.ts`)
- [x] Windows updates install only when the installer is signed by the publisher (`win.signtoolOptions.publisherName`,
      D-52; `scripts/test/signing.test.ts`)
- [ ] macOS updates: code signing and a `zip` target (Q-03)

## Tests

`pnpm vitest run --project desktop`:

- `test/host.test.ts` — the host core against the fixture repository with real git: folders, open/close, fs
  (byte-exact, `ifMtime`, paging walk, containment, trash port), git (status, snapshot, log pages, index pages, blobs,
  stage + commit as a task), `repo-change` after an external commit, `fs-events` (working tree and `.git/`), cancelling
  a hanging fetch (signal and `taskCancel`), the askpass bridge with real git against a local HTTP server that wants
  Basic auth (prompts reach only the renderer connection; cancel → `AUTH_*`), main-only methods, picked files,
  repository folder grants (open, init and clone refused outside granted folders), app data and drafts, release on
  connection close.
- `test/host-slow-disk.test.ts` — the host on a slow disk: `hostEnv` (the slow-disk hook and the link check's test
  origins reach unpackaged builds only, the thread pool size), the writes reported per window, a quit that lets a
  write that reached the host finish (bounded by `writeDrainMs`), the hook slowing page and app data writes.
- `test/close-guard.test.ts` — the close guard with fake windows: closing after the renderer wrote, "Some changes could
  not be saved", a renderer that does not answer, waiting for a renderer whose writes still run (slow disk) with
  "Saving your changes…", Close anyway / Cancel and the longest wait, quitting and installing an update, stopping the
  host at the end of a quit (windows hidden first, killed a moment after its writes ended).
- `test/proxies.test.ts` — `@gitedit/platform-electron/proxies` over the real host, and `@gitedit/workspace`
  `openWorkspace` running on them (tree, titles, external edits through the watcher).
- `test/runner.test.ts` — platform-node's ProcessRunner against the git driver's contract.
- `test/units.test.ts` — schemas, helpers, askpass server/launcher/client mode, recent repositories, repository
  folder grants in main (trusted sources, confirmation, clone parents). Opt-in:
  `GITEDIT_PACKAGED_EXE=apps/desktop/release/win-unpacked/GitEdit.md.exe` checks the packaged binary's askpass path.
- `test/csp-policies.test.ts` — the built renderer creates only the Trusted Types policies the CSP allows.
- `test/checks-host.test.ts` — Checks in the host against a local `node:http` server (no external network): call
  validation (catalogue languages only, at most 2,000 http(s) URLs), dictionary downloads from the pinned URLs with
  size and SHA-256 checks, shared concurrent installs, `IO_ERROR`, cancel, damaged or outdated files read as not
  installed; the link check's answers, redirects, timeouts, ignored domains, the cache, two requests per host 250 ms
  apart, cancel, offline detection, and the `net.request` transport; private destinations never requested (a server on
  `::` behind `[::1]`, `127.0.0.2`, `0.0.0.0`, `localhost.`, hex and decimal IPv4, IPv4-mapped IPv6), redirects into
  private addresses, names resolving there and ignored domains, stale cache entries, cancelling a lookup.
- `test/image-download.test.ts` — "Download into repo" in the host: images known by their bytes, file names from the
  address, redirects followed by hand, private destinations never requested (directly, by name or by redirect), HTTP
  errors, not an image, too many redirects, cancel and timeout, both transports (`fetch`, `net.request`) with the size
  limit, and the call's argument check.
- `test/link-address.test.ts` — which addresses are public (IPv4 and IPv6 special ranges, IPv4-mapped / NAT64 / 6to4
  forms judged by their IPv4 address), `localhost` names, address literals as URLs write them.
- `test/git-program.test.ts` — Settings > Git in the host: the renderer's `settings.gitPath` is never run, only main
  can set a program, wrong names, non-git files and old gits are refused, arguments are validated, a choice applies
  without a restart (running calls and paged listings finish first, no repository change is lost), survives a
  restart, falls back to the git found automatically when it stops working.
- `test/updater.test.ts` — updates (D-35): the layer over electron-updater driven by a fake `autoUpdater` (its events):
  check, download progress, ready, install only after the pending edits were written, a ready update kept while asking
  again and replaced by a newer one (whose failed download offers the website, not the installer electron-updater
  removed), failures in the app's words (network, missing feed, checksum, download, install), a
  failed install keeping the download, an overrunning differential download retried in full, an overrunning or
  stalled full download stopped, unsupported copies, the automatic setting and its timer.
- `test/documents.test.ts` — print and export: safe suggested names, the extension added, the export window's request
  filter (files in its own folder and `data:`; `https:` pictures from other websites only when kept), the Save dialog's
  file written once by id and renamed into place, cancelled dialogs, unknown formats and documents that are not text.
- `test/repo-files.test.ts` — `openRepositoryFile`: exactly the two checks files, a trusted repository root, no link
  or junction anywhere on the path, `NOT_FOUND` / `PERMISSION_DENIED` / `UNSUPPORTED`.

`pnpm e2e:electron` builds the app and runs every suite in `apps/e2e/tests/electron` (see `apps/e2e/README.md`): among
them `smoke.spec.ts` (every process and worker pinged, the bundled dictionary, a link check through the real host
that refuses local destinations other than its test server, also a name resolved with `net.resolveHost`),
`host.spec.ts` (folder grants and the native confirmation, renderer → real host, `gitedit-asset://` images at the
worktree and at a commit, containment, the Mermaid sandbox without network, Trusted Types enforced) and the Checks and
Settings suites.
