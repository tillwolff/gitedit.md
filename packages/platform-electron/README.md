# @gitedit/platform-electron

Electron glue shared by the main process, the preload script, the host utility process and the renderer.
**Status: contracts (HostApi v6, MainApi v8), CSP builder, protocol handlers (`app://`, `gitedit-asset://`,
`gitedit-render://`), hardening and network policy, and the PAL proxies over the host are implemented and tested
(unit tests here; integration tests against the real host in `apps/desktop/test`; Electron e2e in
`apps/e2e/tests/electron`).**

## Decision: why this package exists

`apps/desktop` is a thin composition root. Everything Electron-specific that other code must type-check or test
against lives here, so the real `AppServices` and the workers can be composed and unit-tested without launching
Electron. Renderer-side PAL proxies live here (`./renderer`, `./proxies`), not in `apps/desktop`.

## Entry points

| Entry | Realm | What it holds |
| --- | --- | --- |
| `.` | any | `bridge.ts` (the `window.gitedit` preload bridge, `PortPurpose`, IPC channel names, `SCHEMES`, `APP_ORIGIN`, `RENDER_SANDBOX_URL`, `originOf()`), `host-api.ts` (`HostApi`, `HostEvents`, `HostMainApi`, `MainForHostApi`, `CredentialAnswer`, `FolderInspection`, `GitProgramState`, `HOST_API_VERSION`), `main-api.ts` (`MainApi`, `AppInfo`, `MainEvents`, `RecentWindowRepository`), `csp.ts` (`buildRendererCsp`, `buildRenderSandboxCsp`, `TRUSTED_TYPES_POLICIES`) |
| `./main` | Electron main | `registerPrivilegedSchemes`, `handleAppProtocol`, `handleAssetProtocol(ses, source)`, `handleRenderProtocol(ses, { sandboxDir, appOrigins })`, `hardenWebContents`, `denyPermissions`, `restrictNetwork`, `blockSpellcheckDownloads`, `openExternalSafely`, plus the pure handlers re-exported from `./main/protocols.ts` |
| `./main/protocols.ts` (internal, re-exported by `./main`) | Node | Electron-free `Request → Response` handlers: `createAppHandler`, `createAssetHandler`, `createRenderHandler`, `parseAssetUrl`, `assetMimeFor`, `parseRange`, `isRequestAllowed`, `isSandboxUrl`, `containedPath`, `mimeFor`, `ASSET_CSP`, `RENDER_SANDBOX_URL` |
| `./renderer` | renderer main world | `getBridge`, `requestPort(purpose)`, `connectMain`, `connectHost`, `createMainDialogs`, `createMainExternal`, and the proxies below |
| `./proxies` | any realm with a host connection (renderer, workspace worker, markdown worker) | `createHostFileSystem(host, repoId, fsCaps)`, `createHostWatcher(host, repoId)`, `createHostAppDataStore(host)`, `createHostRepo(host, repoId, { location, caps })` (the full `@gitedit/git` `Repo`, which includes the workspace `GitPort`), `UNKNOWN_FS_CAPS`, `HostConnection` |
| `./host-api` | type-only | re-export of the `HostApi` contract for workers |

## Processes and connections

```text
renderer main thread ──'main' port──────────► main      MainApi (dialogs, windows, recent repositories, theme, the git program's file dialog, opening the checks files, updates)
renderer main thread ──'host' port──────────► host      HostApi (inspect, open, git, app data; credential prompts)
workspace worker     ──'host:workspace-worker'► host    HostApi through ./proxies (fs, watcher, git, drafts)
markdown worker      ──'host:markdown-worker'─► host    HostApi (asset/blob reads)
checks worker        ──'host:checks-worker'───► host    HostApi (page reads, dictionaryRead, checkExternalLinks)
main                 ──'gitedit:connect-main'─► host    HostMainApi (readAsset for gitedit-asset://, allowPickedFiles, allowRepositoryFolders, setGitProgram, aiUseKey)
host                 ──same connection───────► main     MainForHostApi (trashItem → shell.trashItem)
```

Event routing: `fs-events` → the connection that started the watch; `task-progress` → the connection that started the
task; `repo-change` → every connection that opened or used the `repoId`; `credential-request` (+
`credential-request-closed`) → the renderer main-thread (`'host'`) connections of the windows using the repository
(all of them for clones); `git-program` → every renderer main-thread connection. Calls are schema-validated in the host (`apps/desktop/src/host/validate.ts`); main-only
methods are refused on other connections (`PERMISSION_DENIED`).

## HostApi changes

Changes up to HostApi v5 and MainApi v7 are additive: v1 callers keep working. HostApi v6 and MainApi v8 are not (HostApi v7 to v10 are additive again; v11 narrows what renderers may read; v12 is additive): the AI key methods take the key provider first (`aiKeyState(provider)`, `aiUseKey(provider, key, status)`, `aiKey(provider)`, `setAiKey(provider, key)`, `removeAiKey(provider)`), and a call in the earlier form is refused with `INVALID_ARGUMENT`. Main, host and renderer are built and shipped together, so no caller of an earlier version is left. `HOST_API_VERSION` is `12`. `MainApi` has its own version (no constant; v13 now); rows say which API changed.

| Version | Change |
| --- | --- |
| v2 | New methods: `gitListTree` (paged), `gitConfig`, `gitStashes`, `gitStashApply`, `gitStashDrop`, `gitRestore`, `gitRemoteUrl`, `gitBlame`, `gitRefresh`, `taskCancel(taskId)`, `answerCredentialRequest(requestId, { value } \| { accept } \| { cancel: true })` |
| v2 | `watchStart(repoId, { ignore, gitDir? })`: `gitDir: true` also reports `.git/...` events (PAL `WatchOptions.gitDir`) |
| v2 | `fsWalk(…, { includeDirs? })` returns `kinds` next to `paths`; `.git` is never entered |
| v2 | `gitPush(…, { forceWithLease? })` |
| v2 | `HostEvents['task-progress']` gained `completed`/`total`; `credential-request` gained `kind: 'other'`, `repoId`, `url`, `username`, `keyPath`, `keyType`, `fingerprint`; new event `credential-request-closed` |
| v2 | `HostMainApi` (main's own connection: `readAsset`, `allowPickedFiles`, `allowRepositoryFolders`), `MainForHostApi` (`trashItem`), `HostMainPortMessage` |
| v2 | `readPickedFile` only reads paths the user picked in `MainApi.pickFiles` (main registers them with the host) |
| v2 | `HostMainApi.allowRepositoryFolders(absPaths)` (main-only; resolves with the repository roots above the folders): `openRepository`, `initRepository` and `cloneRepository` reject `PERMISSION_DENIED` for folders main did not grant (NFR-07). `MainApi.confirmRepositoryFolder(absPath, 'open' \| 'init' \| 'clone')` grants a folder main trusts at once and asks the user in a native message box for any other; `false` = declined. `pickFolder` results are granted |
| v2 | MainApi: `pickCloneDestination`, `recentRepositories`, `forgetRecentRepository`, `consumeLaunchPath`; main now emits `before-close` (close guard), `open-path` and `theme-changed` |
| v3 | MainApi v3: `windowState`, `minimizeWindow`, `toggleMaximizeWindow`, `closeWindow` (the window buttons the app draws on Windows and Linux; `closeWindow` goes through the close guard); main emits `window-state` (`{ maximized, focused }`) |
| v3 | HostApi, Checks (D-33): `dictionaryList`, `dictionaryInstall(lang, taskId, signal?)`, `dictionaryRemove(lang)`, `dictionaryRead(lang)` (catalogue languages of `@gitedit/spell/catalogue` only; pinned URLs, size + SHA-256 verified on install and on every read; `NETWORK` / `CONFLICT` / `NOT_FOUND`), `checkExternalLinks(urls, { ignoreDomains, timeoutSeconds, cacheHours }, taskId, signal?)` (≤ 2000 http(s) URLs, ≤ 2048 characters each); public internet addresses only: a link or redirect target that is (or resolves to) this computer or a private network, or a redirect into an `ignoreDomains` domain, is not requested and comes back as `error` with `ExternalLinkCheck.notChecked` (`private-address`, `ignored-domain`; optional field, compatible with v3 callers); new `PortPurpose` `'host:checks-worker'`; types `DictionaryState`, `ExternalLinkCheck` |
| v4 | HostApi v4 and MainApi v4, the git program (Settings > Git, IMPLEMENTATION 3.7 "Finding git"): `gitProgram()` → `GitProgramState` (`inUse: { path, version, source: 'found' \| 'chosen' \| 'bundled', supported } \| null`, `chosenPath`); `useAutomaticGit()` forgets the choice; event `git-program` (the new state, to every renderer main-thread connection). Choosing goes through main only: `MainApi.chooseGitProgram()` opens the native file dialog (one file, `git.exe` filter on Windows, at the git in use; `null` = cancelled) and hands the file to the main-only `HostMainApi.setGitProgram(absPath)`, which keeps it only when it is named `git.exe` / `git`, runs as git and is at least `MIN_GIT_VERSION` (`GIT_NOT_FOUND` with `details.reason` `name` / `xcode` / `not-git`, `GIT_TOO_OLD`). The choice lives in the host's private store `<userData>/host-data` (key `git-program`), which no HostApi call reaches; the renderer's `settings.gitPath` is no longer read (a renderer must not name a program the host runs). A change applies without a restart: new engines at once, each open repository at its first call after its running calls (paged listings finish on the git they started with) |
| v5 | HostApi v5, AI (FR-AI-11, FR-AI-20, FR-AI-29, FR-AI-35 to FR-AI-37; D-34): `aiStream(streamId, config, request, signal?)` streams one model request with the key the host holds (events `ai-stream` `{ streamId, event }` to the calling connection; `AUTH_REQUIRED`, `AUTH_FAILED`, `NETWORK`, `TOO_LARGE`, `RATE_LIMITED`, `NOT_FOUND`, `CANCELLED`), `aiModels(config)`, `aiTest(config)` (never rejects), `aiKeyState()`; `aiListFiles`, `aiReadFile` (`PERMISSION_DENIED` for ignored files and links leaving the repository, `TOO_LARGE` over 20 MB), `aiSearchFiles`; MCP: `mcpPublish(state \| null)`, `mcpAnswer(id, allow)`, `mcpDisconnect(client)`, `mcpRespond(requestId, { ok } \| { error })` (window connections only), events `mcp-event` (clients, approval requests), `mcp-request`, `mcp-cancel`. Main-only `HostMainApi.aiUseKey(key \| null, 'stored' \| 'session')`. Types `AiProviderConfigWire`, `AiModelRequestWire`, `AiModelInfoWire`, `AiConnectionTestWire`, `AiKeyStateWire`, `McpWindowStateWire`, `McpRequestWire`, `McpResponseWire`, `McpEventWire` (structural copies; this package does not depend on `@gitedit/ai`) |
| v6 | MainApi v6: `aiKey()`, `setAiKey(key)`, `removeAiKey()` (the key is encrypted with `safeStorage` and handed to the host; only its state and hint come back), `mcpCommand()` (the command AI tools start: this program with `--mcp`) |
| v5 | MainApi v5: `openRepositoryFile(path)` (Settings > Checks "Open file"; FR-CHECK-15, FR-CHECK-19): `path` must be one of `OPENABLE_REPOSITORY_FILES` (`.gitedit/checks.json`, `.gitedit/dictionary.txt`; `INVALID_ARGUMENT` otherwise). Main builds the absolute path from the window's repository root (`setWindowRepository`, only when main trusts that folder: `NO_REPOSITORY` / `PERMISSION_DENIED`), checks every step with `lstat` (`.gitedit` a folder, the file a plain file, no link or junction, its real path inside the repository: `PERMISSION_DENIED`, `NOT_FOUND`) and hands it to `shell.openPath` (`UNSUPPORTED` with the OS's reason when no app opened it). The renderer never names an absolute path |
| v7 | MainApi v7, updates of the installed app (D-35): `updateState()` → `UpdateState` (`supported`, `unsupportedReason: 'dev' \| 'not-installed' \| 'unsigned' \| null`, `currentVersion`, `automatic`, `phase: 'idle' \| 'checking' \| 'downloading' \| 'ready' \| 'installing'`, `available: { version, size, releaseNotesUrl } \| null`, `progress`, `lastCheckedAt`, `error: { code, message } \| null`, `asksForPassword`, `installerReady`); `checkForUpdates()` (`UNSUPPORTED` for copies that cannot update), `setAutomaticUpdates(on)`, `installUpdate()` (`CONFLICT` without a verified download; every window writes its drafts, then electron-updater's `quitAndInstall`), `openUpdateInstaller()` (the verified file through `shell.openPath`; the renderer names no path); main emits `update-state` to every window |
| v6 | HostApi v6, several AI providers and the account providers (D-42): `AiProviderConfigWire.kind` is `anthropic \| openai \| copilot \| codex`; `aiKeyState(provider)` per key provider (`anthropic`, `openai`; replaces `aiKeyState()`, not additive); `aiAccount(provider)` (`copilot`, `codex`: the account as the provider's runtime reports it, `signed-out` while the runtime is not downloaded), `aiSignIn(signInId, provider, signal?)` (downloads the pinned runtime when needed, starts its browser sign-in; progress as `ai-account` events `{ signInId, account }` to the calling connection; `CANCELLED`, `AUTH_FAILED`, `NETWORK`, `IO_ERROR`, `UNSUPPORTED`), `aiSignOut(provider)`, `aiForgetSession(session)` (a chat was deleted: its runtime sessions go); `AiModelInfoWire.multiplier?` (GitHub Copilot's premium request multiplier); main-only `HostMainApi.aiUseKey(provider, key \| null, 'stored' \| 'session')` (replaces `aiUseKey(key \| null, …)`, not additive); `AiKeyProviderWire` includes `copilot`, whose key is the fine-grained GitHub token a user can enter instead of signing in (`aiKeyState('copilot')`; main's `aiKey`, `setAiKey`, `removeAiKey`). Type `AiAccountWire` (the app's `AiAccountView`), `AiKeyProviderWire`, `AiAccountProviderWire` |
| v8 | MainApi v8: `aiKey(provider)`, `setAiKey(provider, key)`, `removeAiKey(provider)` (replace `aiKey()`, `setAiKey(key)`, `removeAiKey()`, not additive): one key per key provider (`anthropic`, `openai`; `INVALID_ARGUMENT` for any other), each encrypted in `<userData>/ai/keys/<provider>.bin`; the one key of earlier versions (`ai/key.bin`) moves to the provider their settings name (`ai.provider` in the app data key `settings`; in settings this version saved, the one key provider `ai.providers` turns on), and only without one by the key: to Anthropic when it starts with `sk-ant-`, else to the OpenAI-compatible endpoint (D-42) |
| v7 | HostApi v7 (additive): `gitDeleteRemoteBranch(repoId, taskId, name, { signal? })` deletes a branch on its remote (`origin/docs/x`; FR-GIT-04) and the remote-tracking ref, a `push` task with progress and the askpass bridge; resolves `DeleteRemoteBranchResult` (`outcome: 'deleted' \| 'already-gone'`); `INVALID_REF`, `INVALID_ARGUMENT` (the remote's default branch), `PROTECTED_BRANCH`, `REMOTE_REJECTED`, `HOOK_FAILED`, `AUTH_*`; `gitDeleteBranch(…, { force?, withUpstream?, removeWorktree?, forceWorktree?, signal? })`: checks first (unmerged commits, with `withUpstream` not counting the upstream), then removes the worktree folder that has the branch checked out (`git worktree remove`; a folder already gone is forgotten), refusing one a window shows or is opening (`CONFLICT` `details.reason` `open`; no window opens it while it goes), `dirty` without `forceWorktree`, `locked`; the renderer never names the folder |
| v8 | HostApi v8 (additive), the GitHub sign-in with a personal access token (FR-REPO-03): main-only `githubUseAccount({ token, login } \| null)`; while signed in the host answers git's HTTPS username and password prompts for github.com with the account's login and token (git's own credential helpers run first, IMPLEMENTATION 3.7), and erases the token from git's credential helpers (`git credential reject`, same git, folder and environment) once the git command it answered has ended, since git hands them what the prompt answered to keep; a call with `null` or another account erases the previous token from them too, when git was handed it and only where the helpers still give it for that login (`git credential fill`), so the user's own Git Credential Manager sign-in stays. MainApi `accountStatus` / `accountSignIn('github', { method: 'pat', token })` / `accountSignOut` work for GitHub: main checks the token with `GET https://api.github.com/user` and keeps it encrypted with the OS keychain (`github-account.ts`); `AUTH_FAILED`, `NETWORK`, `INVALID_ARGUMENT`, and `UNSUPPORTED` for the device flow |
| v9 | HostApi v9 (additive), several windows: event `app-data-changed` `{ key }` after an `appDataSet` or `appDataDelete`, to the renderer main-thread (`'host'`) connections of the other windows (not to the writing window's own connections). Windows keep the user settings and the recent repositories in memory; they read the key again when it comes, and merge their own changes into the stored value, so one window never writes its older copy over another's change. And `aiCheckPath(repoId, path)` (FR-AI-11): the checks of `aiReadFile` for a page or diagram AI reads or changes through the workspace (its own path, not ignored by git; `PERMISSION_DENIED`, a missing file passes) |
| v9 | MainApi v9 (additive), several windows: main emits `account-changed` (the new `AccountStatus`) to every window after a sign-in or sign-out (FR-REPO-03, GitHub with a personal access token), so each window shows the one account git pushes with; before, only the window that signed in or out changed what it showed |
| v10 | HostApi v10 (additive): `gitConflictMarkerSizes(repoId, paths, { signal? })` → `[path, length][]`, the length of the conflict markers git writes into each path with a `conflict-marker-size` attribute (`Repo.conflictMarkerSizes`, one `git check-attr` for the paths the host does not know yet, cached until an attributes file or the config changes; FR-GIT-07, FR-CHECK-18); `createHostRepo` has `conflictMarkerSizes` |
| v11 | HostApi v11, less for renderers to read (NFR-07): `gitConfig` takes only the keys in `RENDERER_CONFIG_KEYS` (`merge.conflictStyle`; any other is `INVALID_ARGUMENT`), and `gitRemotes` / `gitRemoteUrl` / `inspectFolder` (`originUrl`) return `http(s)` URLs without their user info (other `scheme://` URLs without their password), so a password or token written into a remote URL never reaches a renderer. Main-only `aiUseKey(provider, key, status, origin?)`: the origin of the endpoint the user saved the OpenAI-compatible key for (`null`: none yet); the host sends that key only to requests to that origin, and a key saved without one is bound to the origin of its first request (`host/ai-key-origin.ts`, kept in the host's private store); removing the key removes its binding, a request with the key follows no redirects, and an origin with another provider is `INVALID_ARGUMENT` |
| v12 | HostApi v12 (additive), "Download into repo" (F15, FR-ASSET-01): `downloadImage(url, signal?)` → `DownloadedImageWire` (`bytes`, `mime` and `fileName` from the bytes and the address, the final `url`); one `GET` of an `http(s)` URL without user info (≤ 8192 characters), no cookies or credentials, at most 10 redirects followed by hand, public internet addresses only (the address and each redirect target checked first, as for `checkExternalLinks`; `PERMISSION_DENIED`), an image by its bytes (PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, ICO) of at most 25 MB (`INVALID_ARGUMENT`), `NETWORK`, `TIMEOUT` (one minute), `CANCELLED` |
| v10 | MainApi v10 (additive): `setAiKey(provider, key, { endpoint? })`, the OpenAI-compatible endpoint the key is saved for; main hands its origin to the host with the key |
| v11 | MainApi v11 (additive), print and export (FR-MD-13): `chooseExportFile({ format: 'pdf' \| 'html', suggestedName })` opens the native Save dialog in the Documents folder (the name made safe, with the format's extension) and returns `{ id, name, format }` or `null`; main keeps the path. `writeExportFile(id, doc, signal?)` writes the document once to that file (`NOT_FOUND` for a used or unknown id): the HTML as it is, or a PDF main renders from it; `printDocument(doc, signal?)` opens the system's print dialog; an aborted `signal` rejects `CANCELLED` and writes nothing. `doc` is `{ html, title, remoteImages }` (`INVALID_ARGUMENT` when not text, `TOO_LARGE` over 400 Mi characters). PDF and print load the document from a private temporary file into a hidden window with JavaScript off, in its own in-memory session (`gitedit-export`) that denies every permission and lets requests reach only that file's folder and `data:` (and `https:` images when `remoteImages`, for at most 20 s). The renderer never names a path |
| v12 | MainApi v12 (additive): main emits `host-restarted` to every window after it started a new host in place of one that crashed, with the old one's grants (B3, NFR-05); the window reconnects. `HostConnection` may have `onReconnect` (a `SwitchableRpc` of `@gitedit/rpc`): `createHostWatcher` then watches again on the new host and reports an `overflow`, so the workspace rescans |
| v13 | MainApi v13 (additive), the network-level backstop of "Images from other websites: Click to load" (B7, Q-28, NFR-08): `setRemoteImageMode('load' \| 'click-to-load')` (every window sends the setting when it reads or changes it) and `allowRemoteImages(urls)` (≤ 1000 `http(s)` URLs of ≤ 8192 characters; images the user loaded, sent before they get their URLs). `restrictNetwork(ses, { remoteImages })` with `createRemoteImageBackstop()` (`main/remote-images.ts`): with Click to load an `https:` image of the app's own frames goes through only from a host the user loaded an image from, or as the redirect of an allowed request; any other one waits for the app's word (the mode at start-up, an `allow` overtaken by its request) and is cancelled after `REMOTE_IMAGE_WAIT_MS` (3 s) |
| v14 | MainApi v14 (additive), browser sign-in to GitHub (F3, D-14, IMPLEMENTATION 3.10): `accountSignIn('github', { method: 'device' }, signal?)` runs GitHub's device flow for the GitEdit.md GitHub App in main (no client secret): main emits `account-changed` with `{ state: 'signing-in', userCode, verificationUri }` (only github.com pages), polls GitHub at its interval, and resolves with the signed-in account once the user entered the code (`method: 'device'`, `accessUrl`: the page where the user chooses the repositories the app may reach). `UNSUPPORTED` when the build has no GitHub App, `AUTH_FAILED` when declined on GitHub or the code expired, `CONFIG_INVALID` when GitHub does not accept the app, `NETWORK`, `CANCELLED` (the signal, a sign-out, a newer sign-in). Main refreshes the 8 h token 5 minutes before it expires (and at start and on wake from sleep when due), hands the new one to the host (`githubUseAccount`), and signs out when GitHub refuses the refresh token. Main's GitHub requests use a session of their own (`gitedit-github`), since the default session's network filter cancels them |

Semantics worth knowing:

- `repoId` is a 20-hex hash of the worktree root (case-insensitive on Windows/macOS); safe as a URL host.
- Paths: canonical RelPaths; any `.git` segment (also `.GIT`, `.git.`, `GIT~1`) is refused with `OUTSIDE_WORKSPACE`
  for every fs and git call: only git writes the git dir (FR-GIT-11).
- Paged calls (`fsWalk`, `gitIndexEntries`, `gitListTree`) keep a server-side iterator per cursor (per connection,
  dropped after 2 minutes idle; a stale cursor rejects `INVALID_ARGUMENT`). `gitLog` pages through `Repo.logPage`.
- Tasks: the caller picks a unique `taskId`; abort the call's signal or call `taskCancel`. Closing a connection cancels
  its tasks and releases the repositories it opened (the last release disposes the repo, its watchers and the
  long-lived `cat-file`).

## Protocols

- `app://gitedit/…` — the built renderer; HTML responses carry the renderer CSP.
- `gitedit-asset://<repoId>/<rev|worktree>/<path>` (the URL `@gitedit/render` `gitEditAssetUrl` builds) — working-tree
  files through the host FileSystem, any revision through `Repo.readBlob`. The URL is parsed strictly (no dot
  segments, no `.git`, no option-like or range revisions); MIME by extension for media only (HTML, scripts and
  anything unknown are `application/octet-stream`); SVG only for `Sec-Fetch-Dest` `image`/`empty`; every response
  has `ASSET_CSP` (`default-src 'none'; …; sandbox`) and `nosniff`; single byte ranges (video seeking);
  `immutable` caching for full-oid revisions. Unknown repositories and missing files are 404.
- `gitedit-render://mermaid/…` — the Mermaid sandbox built with `@gitedit/render`'s `sandboxViteConfig` (desktop:
  `dist/render-sandbox`, origins `app://gitedit` only; dev: `dist/render-sandbox-dev`). Every response carries
  `buildRenderSandboxCsp` (no network, `frame-ancestors` = app origins). Create the host with
  `createMermaidHost({ url: RENDER_SANDBOX_URL })`.
- `gitedit-render://office/…` — the Word and PowerPoint viewer (D-40) built with `@gitedit/preview`'s
  `viewerViteConfig` (desktop: `dist/office-viewer`, origins `app://gitedit` only; dev: `dist/office-viewer-dev`), at
  `OFFICE_VIEWER_URL`. Every response carries `buildOfficeViewerCsp` (`connect-src 'none'`, `worker-src 'none'`,
  images and fonts only from itself, `data:` and `blob:`, `frame-ancestors` = app origins).
  `createRenderHandler({ sandboxDir, officeDir, appOrigins })` serves both hosts; other hosts are 404.

Security posture (IMPLEMENTATION 3.1, 3.11): `sandbox: true`, `contextIsolation: true`, no Node in the renderer,
minimal preload (`requestPort` only), production CSP with Trusted Types — the allowed policy names are
`TRUSTED_TYPES_POLICIES` (`gitedit-html`, `gitedit-worker`, `ProseMirrorClipboard`, `dompurify`; a desktop test scans
the built bundle for `createPolicy` calls) — custom schemes instead of `file://`, no renderer network except
`https:` images and the dev server, sandbox frames reach only their own scheme (`isRequestAllowed`), all permissions
denied except sanitized clipboard writes from the app, spellcheck dictionaries never downloaded. Node's `URL.origin`
is `"null"` for custom schemes: always compare origins with `originOf()`.

## Layering

- `.` must stay import-safe in every realm (no `electron` import).
- `./main` may import `electron` and `node:*`; `./main/protocols.ts` only `node:*`.
- `./renderer` / `./proxies` may use DOM APIs and `@gitedit/rpc`; the proxies need neither DOM nor Electron.
- Never put domain logic here; the host API is thin I/O (fs, watcher, git process, app data, dictionary downloads and
  the opt-in link check of Checks).

## Requirements

NFR-07 (sandbox, CSP, hardening, validated IPC), NFR-08 (no network from the renderer or sandboxes), FR-MD-07
(external links through the allow-list), FR-MD-08 (`gitedit-asset://` images, any revision), FR-MD-04 / NFR-07
(`gitedit-render://` Mermaid sandbox), FR-ASSET-12 / NFR-07 (`gitedit-render://office/` Word and PowerPoint viewer), FR-DIO-08 / NFR-07 (`gitedit-drawio://` draw.io sandbox), FR-REPO-12 (one window per repository), FR-REPO-03 (askpass prompts), FR-CHECK-11 / FR-CHECK-13 (the Checks host calls and the checks worker's port), FR-CHECK-15 / FR-CHECK-19 (`openRepositoryFile`).

## TODO

- [x] Bridge, `HostApi`, `MainApi` contracts with TSDoc (HostApi v6, MainApi v8; additive up to HostApi v5 and MainApi v7, the AI key methods changed in v6 / v8)
- [x] CSP builder + tests, Trusted Types policy list checked against the bundle
- [x] `app://`, `gitedit-asset://` (working tree + revisions, containment, MIME, SVG as image, ranges), `gitedit-render://` (built Mermaid sandbox; the Word and PowerPoint viewer on `office/`, D-40)
- [x] Hardening, permission denial, network restriction (sandbox frames have none)
- [x] `createHostFileSystem`, `createHostWatcher`, `createHostAppDataStore`, `createHostRepo`
- [x] Credential storage via `safeStorage` (the OS keychain): the GitHub token and the AI keys, kept by the desktop
      main process (`apps/desktop/src/main/github-account.ts`, `ai-key.ts`), not in this package
- [x] draw.io scheme handler (`gitedit-drawio://app/<version>/`, the pinned webapp, sandbox CSP; FR-DIO-08, D-27)

## Tests

`pnpm vitest run --project platform-electron` (CSP, protocol handlers, URL parsing, network policy). The proxies are
tested against the real host in `apps/desktop/test/proxies.test.ts` (including `@gitedit/workspace` running on them);
the Electron posture and protocol checks are in `apps/e2e/tests/electron/{smoke,host}.spec.ts`.
