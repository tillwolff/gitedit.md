# Implementation: GitEdit.md

Sep 29, 2026 · Draft for review · Companion to [REQUIREMENTS.md](REQUIREMENTS.md)

This document sets out the tech stack and overall architecture for GitEdit.md. It draws on six parallel investigations:

- shells and platform
- editor and round-trip fidelity
- rendering and diff
- git engine
- backend, auth, security and draw.io
- workspace core

A seventh deep-dive covered draw.io embedding (section 3.9). Most of the investigations built prototypes. Numbers marked *measured* come from those prototypes: Windows 11 laptop, Node 22, git 2.52, Chromium 152. Treat them as indicative, not as benchmarks.

Decision IDs (D-xx), spike IDs (S-x) and question IDs (Q-xx) are stable. Tasks, ADRs and commits can reference them. Requirement IDs refer to REQUIREMENTS.md. Versions are a snapshot from 2026-09-29 (appendix A); re-pin them when the repo is set up.

## 1. Summary

### 1.1 Key decisions

| ID | Area | Decision |
| --- | --- | --- |
| D-01 | Language | TypeScript everywhere: client, desktop host process, backend. Contributors need no Rust or Go toolchain. |
| D-02 | Desktop shell | **Electron**, with the same Chromium on every OS. A Node `utilityProcess` "host" handles file system, watcher and git. |
| D-03 | Web shell | **Vite SPA + PWA**. GitHub mode stores the repo in OPFS and accesses it from a dedicated worker. Local-folder mode uses the File System Access API (Chromium only). No cross-origin isolation. |
| D-04 | UI | **React 19** with the React Compiler, **React Aria Components**, Zustand and Lingui. |
| D-05 | Document model | The **canonical Markdown text is the single source of truth**. It lives in a headless CodeMirror 6 `EditorState` and holds the only undo history. |
| D-06 | Parser | **micromark → mdast** with one shared extension set (`@gitedit/markdown`). Editor, renderer, diff, link index and search all use it. GitHub math uses a custom extension. |
| D-07 | WYSIWYG | **ProseMirror as a projection** of the canonical text. A format-preserving printer turns each edit into a minimal text splice. |
| D-08 | Source mode | **CodeMirror 6** on the same canonical state. Lezer is used for highlighting only. |
| D-09 | Rendering | **unified (mdast → hast)** in a worker with a GitHub-style sanitize schema and a per-block cache. Shiki for code. KaTeX for math, with MathJax as fallback. Mermaid pinned to the version GitHub runs. |
| D-10 | Diff | **@codemirror/merge** for source diff. Our own **mdast-based rendered diff**: block alignment plus word-level diff. |
| D-11 | Desktop git | The user's **system git CLI** (≥ 2.39), driven by a TypeScript driver. **Bundled dugite-native** is the fallback. |
| D-12 | Web git | **isomorphic-git** as the object library, plus our own **sparse partial repo layer**. It uses protocol v2 with `filter`, fetches only the docs-root cones, and runs on OPFS in a worker. *Transport amended by [D-60](../decisions/D-60-web-git-through-encrypted-relay.md): git traffic goes through our encrypted relay with TLS in the browser.* |
| D-13 | Provider | A `GitProvider` interface. GitHub via `@octokit/core`: REST for writes, GraphQL for status and history reads. |
| D-14 | Auth | **One public GitHub App.** Web: authorization code + PKCE through a stateless token exchange. Desktop: **device flow**, with no server. Personal access tokens (PATs) in both shells. *Web half superseded by [D-60](../decisions/D-60-web-git-through-encrypted-relay.md): the web app uses the device flow through the relay too, with no token exchange.* |
| D-15 | Backend | One **Hono** fetch handler with two routes: token exchange and a **same-origin git proxy**. Runs on **Cloudflare Workers + Static Assets**. Also ships as a Docker image or single binary for self-hosting. *Hosting superseded in part by [D-22](../decisions/D-22-docker-hosting.md): Docker images are the primary hosting.* *Amended by [D-60](../decisions/D-60-web-git-through-encrypted-relay.md): no token exchange; the encrypted relay replaces the git proxy, which stays the fallback.* |
| D-16 | Sandboxing | **draw.io and Mermaid run in cross-origin iframes.** On web they use a separate registrable domain; on desktop, custom schemes whose network access is blocked by request filters keyed on the frame's origin. Their output is sanitized or validated. |
| D-17 | draw.io | A **pinned, pruned jgraph/drawio webapp** (Apache-2.0, 54 MB raw, about 23 MB in the installer). It is **bundled in the desktop app**; on web it is self-hosted on the sandbox domain. Our own **clean-room `DrawioHost`** speaks the official JSON embed protocol through our own entry page and shim. A **warm editor instance** makes opening feel instant. A **`DrawioNormalizer`** makes saved files deterministic and minimal-diff. |
| D-18 | Workspace core | A hexagonal TypeScript package running in a worker. Metadata is **cached by git blob OID**. **Every structural change is a previewable `WorkspaceEdit`.** |
| D-19 | Search | **SQLite FTS5** (sqlite-wasm, `opfs-sahpool`) in a worker. **fuzzysort** for quick open. MiniSearch as fallback. *Full-text part superseded by [D-32](../decisions/D-32-full-text-search.md): an in-memory BM25 index of our own in the workspace worker.* |
| D-20 | Tooling | **pnpm + Turborepo**, Vite, TypeScript 7, Vitest, Playwright, oxlint + oxfmt. |

### 1.2 The five architectural bets

These decisions carry most of the risk, and the Phase 0 spikes in section 7 target them.

1. **Lossless WYSIWYG via a source-anchored projection (D-05, D-07).** Every existing WYSIWYG Markdown editor we looked at re-serializes the whole document, which fails FR-EDIT-02. Our prototype printer did much better (*measured*):
   - byte-identical no-op saves on **652/652** CommonMark spec examples;
   - **zero** diffs outside the edited block in 3,000 random edits.
2. **Real git on desktop (D-11).** Only git itself meets FR-GIT-11–15 all at once: hooks, credential helpers, LFS filters, signing and `index.lock` semantics.
3. **A custom sparse partial clone on the web (D-12).** Tested against github.com: protocol v2 `filter` plus `want <tree>` fetches exactly the docs-root subtree of any monorepo (FR-REPO-10). isomorphic-git cannot do this on its own.
4. **Electron over Tauri (D-02).** Electron gives one rendering engine for draw.io, Mermaid and contenteditable/IME on Windows, macOS 13+ and Linux. The cost is download size and memory.
5. **Content addressing by blob OID (D-18).** Parse trees, page metadata, link data, rendered blocks, highlighted code and diff inputs are all cached by content hash. This is what makes NFR-02, NFR-03 and NFR-04 reachable.

## 2. Architecture overview

### 2.1 Principles

These follow from the guiding principles in REQUIREMENTS.md section 1.

- **Bytes in, bytes out.** The file system layer is byte-exact. Encoding, BOM and line-ending handling live in one codec. Nothing re-serializes content the user did not edit.
- **Domain logic does not depend on the shell.** Core and domain packages run in Web Workers and in Node, with no DOM and no shell APIs. Only the `platform-*` packages touch Electron, Node or browser storage.
- **Only git writes to `.git`.** On desktop, every repository change goes through the git CLI. The app keeps no private git state (FR-GIT-11).
- **Capabilities, not platform checks.** Shells and engines publish capability flags, such as hooks, signing, case sensitivity and partial clone. The UI adapts to the flags; it does not branch on the platform name.
- **Repo content never runs as code.** No JavaScript front matter, no JavaScript lint configs, and draw.io and Mermaid run in cross-site sandboxes.
- **The typing path never waits.** Parsing, indexing, highlighting, diffing and git run off the main thread. The editor applies each keystroke synchronously.

### 2.2 System context

```mermaid
flowchart LR
  subgraph Desktop["Desktop app (Electron)"]
    DUI["Renderer: shared React app + workers"] <--> DHost["Main + host process (Node): fs, watcher, git driver, tokens"]
    DHost --> SysGit["System or bundled git: SSH, GPG, LFS, hooks"]
  end
  subgraph Web["Web app (browser, PWA)"]
    WUI["Tab: shared React app + workers"] <--> Store[("OPFS or File System Access")]
  end
  subgraph Backend["gitedit.md (Cloudflare Worker)"]
    Static["Static SPA / PWA assets"]
    Auth["/api/auth/github/token"]
    Proxy["/git/host/... git proxy"]
  end
  Sandbox["Sandbox origin: draw.io, Mermaid"]
  GH["github.com: git smart HTTP, OAuth"]
  API["api.github.com"]
  SysGit --> GH
  DHost --> GH
  DHost --> API
  WUI --> Static
  WUI --> Auth --> GH
  WUI --> Proxy --> GH
  WUI --> API
  DUI -. iframe .-> Sandbox
  WUI -. iframe .-> Sandbox
```

The desktop app never talks to gitedit.md. It serves the sandbox origin to itself through custom schemes. The web app loads the sandbox from a separate registrable domain (Q-21).

### 2.3 Processes and threads

**Desktop (Electron)**

```text
main process (Node)     windows, menus, dialogs (also the git program chooser), app:// and sandbox schemes,
 │                       updater, safeStorage (also the AI providers' keys), device-flow sign-in
 ├─ host utilityProcess  fs, @parcel/watcher, git child processes + askpass bridge, the chosen git program,
 │                        GitHub API client, dictionary downloads, external link checks (opt-in),
 │                        AI provider requests and the MCP hub (D-34), the GitHub Copilot and Codex runtimes
 │                        (one child process each, downloaded on the first sign-in; D-42)
 └─ renderer (sandboxed, contextIsolation, minimal preload)
     ├─ main thread        React UI, ProseMirror / CodeMirror (the typing path)
     ├─ workspace worker   tree, config, link index, WorkspaceEdit planner and applier   <── MessagePort ──> host
     ├─ markdown worker(s) parse, render to hast, rendered diff, Shiki highlighting
     ├─ checks worker      Checks rules and our own spell engine (D-33)                 <── MessagePort ──> host
     ├─ search worker      SQLite FTS5 index, quick-open data (as built, D-32: both indexes run in the workspace worker)
     ├─ media worker       image processing
     └─ iframes            Mermaid renderer and the Word and PowerPoint viewer (D-40; a small pool kept warm),
                           both on the render scheme; draw.io editor instance (kept warm) and render instance
                           (lazy), both on the gitedit-drawio:// scheme. Cross-origin frames: no preload, no IPC,
                           network blocked by webRequest filters keyed on the frame origin

GitEdit.md --mcp          the MCP relay an AI tool starts (no window): MCP over stdio, forwards to the host's MCP hub
                          over a per-user pipe (section 3.14)
```

**Web**

```text
tab
 ├─ main thread           React UI, editors
 ├─ repo worker           FileSystem (OPFS sync access handles) + GitEngine + provider client; holds the token;
 │                        Web Locks leader per repo, BroadcastChannel for change events
 ├─ workspace / markdown / checks / search / media workers   (the same bundles as on desktop)
 ├─ iframes               Mermaid, the Word and PowerPoint viewer and draw.io on the sandbox domain
 └─ service worker        app shell, lazy precache of heavy modules, asset route; never caches API or proxy responses
```

The desktop host process does thin I/O only; all domain logic lives in the shared workers, so both shells behave the same.

The workspace worker gets a MessagePort that connects it directly to the host (desktop) or to the repo worker (web). File bytes therefore never cross the renderer's main thread. The checks worker gets its own port the same way (`host:checks-worker`): it reads pages, `.gitedit/checks.json`, `.gitedit/dictionary.txt` and downloaded dictionaries through it; the bundled English (US) dictionary comes from the app's own static assets. The problem list itself lives on the main thread (`ChecksService`), which re-anchors problems as pages change and applies fixes; the rules and the spell engine run only in the worker (the mock services of dev:web and the tests run them in-thread). Network work for Checks (dictionary downloads, the opt-in external link check) runs in the host; the renderer and the workers make no network request for Checks (main's network filter on the renderer session, `restrictNetwork`, lets only `https:` images leave the app; section 3.11), see section 3.13.

**When the host crashes** (B3, NFR-05), main starts a new one at once (at most 3 times a minute), hands it the folder and file grants of the old one (the AI keys and the GitHub sign-in follow every start), and tells every window (`host-restarted`). Each window's host connections are `@gitedit/rpc` `SwitchableRpc`s that outlive one port: the window opens its repositories on the new host first (their ids come from the folder, so they stay), then the main thread and the workers switch to new ports, the workspace's watchers watch again and rescan what changed meanwhile, the git state is read again and page writes that failed are written. Calls made while the host is gone wait for the new one (at most 30 s); the ones that ran when it ended fail with `RPC_CLOSED` and are not sent again.

**Tokens never enter the renderer on desktop**, nor any web context other than the repo worker (section 3.11).

### 2.4 Package layout

```text
docs/
  specs/              REQUIREMENTS.md, IMPLEMENTATION.md
  decisions/          ADRs (D-21 onwards; D-01 to D-20 are in section 1.1)
apps/
  desktop/            Electron main, preload, host (utilityProcess), electron-builder config
  web/                Vite entry, service worker, web wiring
  backend/            Hono handler: token exchange + git proxy; targets: Worker, Docker, single binary
  website/            landing page: desktop downloads, web app link; static site in a Docker image (D-22)
  e2e/                Playwright suites (web + Electron)
packages/
  platform/           PAL interfaces and capability types (no dependencies)
  platform-node/      Node fs, watcher, process runner, app data (desktop host; later CLI and MCP server)
  platform-electron/  renderer-side proxies, protocols, dialogs, safeStorage
  platform-web/       OPFS, File System Access, IndexedDB, WebCrypto
  rpc/                birpc over MessagePort, with transfer and AbortSignal bridging
  text/               byte <-> text codec (encoding, BOM, EOL map), offsets, ChangeSet helpers
  markdown/           micromark extension set, mdast adapters, raw-syntax detectors, per-file source maps
  md-bridge/          mdast <-> ProseMirror projection + format-preserving printer (plain ProseMirror, no Tiptap)
  editor/             WYSIWYG and Source modes, node views, input rules, slash menu, paste pipeline
  render/             mdast -> hast pipeline, sanitize schema, block cache, math/code/Mermaid adapters, export
  diff/               source-diff setup, rendered-diff engine, image-diff component
  drawio/             DrawioHost/DrawioClient, DrawioNormalizer, entry page + shim, prune script and manifest
                      (the pruned webapp is fetched from the pinned tag at build time and checked against
                      the committed SHA-256 manifest; it is not committed)
  git/                GitEngine interfaces, CLI driver (desktop), web engine (isomorphic-git + sparse layer)
  provider-github/    GitProvider implementation (Octokit)
  workspace/          config, page tree, link index, WorkspaceEdit planner and applier, assets, drafts
  search/             full-text index (D-32), tokenizer, quick-open matcher
  spell/              own Hunspell-compatible engine (affixes, compounds, suggestions), tokenizer, pinned
                      dictionary catalogue (src/catalogue.json); en-US is fetched at build time and checked
                      against SHA-256 (D-33)
  checks/             Checks: problem model, Markdown-aware prose extraction, rules, checks.json and word
                      lists, anchoring, autofix planning, the spelling engine over spell (D-33)
  ai/                 AI core (D-34): tool definitions + runTool, scope policy, agent loop, provider formats,
                      prompts; DOM-free and Node-free
  ui/, app/           React components and the one shared app
  plugin-api/         extension points (NFR-12); plugins/* for mermaid, math, drawio, github, ...
  test-corpus/        NFR-01 fidelity corpus
```

**Layering rules**, enforced by oxlint `no-restricted-imports` and `import/no-cycle` (`pnpm lint`):
- `text`, `markdown`, `md-bridge` (model part), `workspace`, `git`, `diff`, `search`, `spell`, `checks`, `ai` and the `drawio` normalizer run without a DOM and without Node. `checks` imports `spell` (its tokenizer, the catalogue's language fallbacks and speller sets for `createSpellingEngine`); the rules themselves only see a `SpellingEngine` interface, so tests and the mock services can pass a small one.
- Only `ui`, `app` and `editor` touch the DOM.
- Only the `platform-*` packages touch shell APIs.
- The git CLI driver is plain TypeScript on top of a `ProcessRunner` port and runs in the desktop host.

### 2.5 Shared conventions

**Text codec and offsets.** `@gitedit/text` decodes bytes into `{ text, encoding }`. The encoding records UTF-8, whether a BOM is present, the dominant line ending, and per-line overrides for files with mixed line endings.
- The canonical text has the BOM stripped and line endings normalized to `\n`.
- **Every offset in the app is a UTF-16 offset into this canonical text.** This is the same convention CodeMirror 6 and micromark use.
- **Every write goes through `encode(text, encoding)`,** which restores the original line endings and BOM. This covers editor saves, link rewrites in closed files, front matter edits and generated files.
- As a result, bytes outside an edit never change (FR-EDIT-02, FR-EDIT-16, NFR-10).
- The editor preserves working-tree bytes. `.gitattributes` EOL conversion happens in git, at checkout and staging.

**Paths.** `RepoPath` values are repo-relative, POSIX and NFC-normalized. The on-disk case is kept. Comparisons follow the file system's capability flags. Names are checked for Windows reserved names, invalid characters, trailing dots and spaces, NFC/NFD twins, and lengths near 260 characters.

**Content addressing.** The cache key is the git blob OID for clean files and a hash of the bytes for dirty or untracked files. Keys also include the parser or scanner version. Caches cover:
- parse trees
- page metadata
- link data
- rendered blocks
- highlighted code
- Mermaid and draw.io renders
- rename signatures

**Tasks and errors.**
- Long-running operations return `{ result, progress, cancel }` and accept an `AbortSignal`.
- Errors carry a typed `code` and a `retryable` flag. Examples: `LOCKED`, `OPERATION_IN_PROGRESS`, `AUTH_REQUIRED`, `SIGNING_FAILED`, `DUBIOUS_OWNERSHIP`, `PATH_TOO_LONG`, `UNSUPPORTED`.
- The UI maps each code to a guided action.

### 2.6 Platform abstraction layer (PAL)

The shared app is written against these interfaces only. Each shell supplies the implementations.

```ts
type RelPath = string;          // repo-relative, POSIX, NFC
type Bytes = Uint8Array;        // the FS is byte-exact; decoding lives in @gitedit/text

interface FsCaps {
  caseSensitive: boolean | 'unknown'; unicodeNormalizing: boolean; symlinks: boolean; execBit: boolean;
  dirRename: 'atomic' | 'copy-delete'; watch: 'native' | 'observer' | 'poll' | 'internal'; maxPath?: number;
  trash: boolean; localVolume?: boolean;   // localVolume: true only when known (no attribute cache as on NFS, SMB, FUSE)
}
interface FileSystem {
  readonly caps: FsCaps;
  stat(p: RelPath): Promise<FileStat | null>;
  statMany(ps: RelPath[]): Promise<(FileStat | null)[]>;
  readFile(p: RelPath, o?: { signal?: AbortSignal }): Promise<Bytes>;
  readMany(ps: RelPath[], o?: { maxBytes?: number }): Promise<Map<RelPath, Bytes>>;  // title scans, indexing
  writeFile(p: RelPath, d: Bytes, o?: { mkdirp?: boolean; ifMtime?: number }): Promise<FileStat>; // atomic
  readDir(p: RelPath): Promise<DirEntry[]>;
  walk(p: RelPath, o?: { ignore?(p: RelPath): boolean; signal?: AbortSignal }): AsyncIterable<RelPath>;
  mkdir(p: RelPath): Promise<void>;
  rename(from: RelPath, to: RelPath, o?: { overwrite?: boolean }): Promise<void>;  // incl. case-only renames
  remove(p: RelPath, o?: { recursive?: boolean; toTrash?: boolean }): Promise<void>;
  trueCase(p: RelPath): Promise<RelPath | null>;                                  // case-clash detection
}
type WatchEvent = { type: 'create' | 'update' | 'delete'; path: RelPath } | { type: 'overflow' };
interface Watcher {
  watch(o: { ignore: string[]; gitDir: boolean }, cb: (batch: WatchEvent[]) => void): Promise<Disposable>;
}
interface AccountService {        // the renderer never sees tokens; it sees account state only
  status(provider: string): Promise<AccountStatus>;
  signIn(provider: string, o?: { method: 'oauth' | 'device' | 'pat' }): Promise<AccountStatus>;
  signOut(provider: string): Promise<void>;
}
interface AppDataStore {
  get<T>(k: string): Promise<T | undefined>; set(k: string, v: unknown): Promise<void>;
  drafts: DraftStore;             // never inside the repo (NFR-05, FR-GIT-11)
}
interface Platform {
  id: 'desktop' | 'web-opfs' | 'web-fsa'; os: 'win' | 'mac' | 'linux' | 'other';
  open(h: WorkspaceHandle): Promise<{ fs: FileSystem; watcher: Watcher; git: GitEngine }>;
  accounts: AccountService; dialogs: Dialogs; external: OpenExternal; appData: AppDataStore;
}
```

| Interface | Desktop (Electron) | Web, GitHub mode (OPFS) | Web, local folder (File System Access) |
| --- | --- | --- | --- |
| FileSystem | `fs/promises` in the host. Writes go to a temp file, then fsync and rename. Long paths via `\\?\`. | Repo worker using sync access handles. Directory rename is copy + delete, with a journal. | Handles plus `createWritable`. Directory rename is copy + delete. |
| Watcher | `@parcel/watcher` (Node's recursive `fs.watch` on Windows, [D-49](../decisions/D-49-windows-watcher-fs-watch.md)): working tree plus git dir, with an overflow event | Internal event bus (the app is the only writer) | `FileSystemObserver` (Chrome 133+), else mtime polling |
| GitEngine | System git CLI, with bundled git as fallback | isomorphic-git + sparse layer, through the proxy | isomorphic-git on the handle; git writes only when capabilities allow |
| Secrets (internal) | `safeStorage` in main (Keychain, DPAPI, libsecret). If the Linux backend is `basic_text`, session only. | Non-extractable WebCrypto AES-GCM key in IndexedDB, used only by the repo worker | Same as GitHub mode |
| Dialogs | `dialog.*`; confirmations are in-app | `<input type=file>` | `showDirectoryPicker`, with permission re-requests |
| OpenExternal | `shell.openExternal`, allow-listed to `https` and `mailto` | `window.open(url, '_blank', 'noopener')` | Same as GitHub mode |
| AppDataStore | JSON files and drafts under `userData` | IndexedDB + OPFS `/drafts` | Same as GitHub mode |

The docs-root picker (FR-REPO-05) is an in-app tree picker in every shell. Native dialogs are only used to choose or clone a repository.

### 2.7 Extensibility (NFR-12)

`plugin-api` defines these contribution points:
- `markdownExtensions`: micromark syntax, mdast transforms, ProseMirror schema and node view, printer rules.
- `blockRenderers`: fence handlers by language, e.g. Mermaid, math, later PlantUML.
- `diffStrategies`, `gitProviders`, and `fileEditors` (e.g. draw.io, images).
- `commands`, `panels`, `treeDecorators`, `lintRules`, `assetProcessors`, `exporters` and `frontMatterWidgets`.

**Package shape.** Each plugin package has separate `./worker` and `./ui` entry points, so the worker-safe parts load in workers. UI contributions mount through `mount(el): Disposable`, so plugins do not have to use React.

**v1 ships only built-in plugins,** and they use this public API. Loading third-party plugins waits for a sandboxing design, because code in the renderer could reach privileged APIs (Q-34).

## 3. Tech stack by area

### 3.1 Desktop shell (D-02)

**Choice:** Electron 44.x, adopting each new major within about four weeks. Packaged with electron-builder 26 and updated with electron-updater ([D-35](../decisions/D-35-auto-update.md): generic provider on the website's `/updates/`; macOS once the builds are signed). Host code runs in a Node `utilityProcess`.

**Why Electron:**
- **One pinned Chromium on Windows 10+, macOS 13+ and Ubuntu LTS** (NFR-09). Tauri uses three different engines, and two of them are weak on our target list:
  - On macOS 13, WKWebView is stuck at Safari 18-era WebKit.
  - WebKitGTK on Linux has performance problems and blank-window regressions.
  - Tauri's official Chromium (CEF) runtime has not shipped.
- **draw.io desktop is itself an Electron app.** Mermaid, contenteditable/IME (the editor) and draw.io's canvas PNG export are all most thoroughly tested on Chromium.
- **The host side stays in TypeScript.** Git orchestration, askpass helpers, watchers, a later MCP server (FR-AI-07) and a CLI for `llms.txt` and link checks in CI (FR-AI-02, FR-LINK-03) can share code with the app.
- **One Playwright suite drives both Electron and the browsers** (NFR-13).

**What we give up:**
- Installers of about 80–150 MB and 100–200 MB more idle memory than Tauri (Q-01).
- A weaker default security posture that needs the hardening below.
- An 8-week major release cadence.
- A macOS floor that follows Chromium's. Chromium will probably drop macOS 13 in 2027.

**Hardening:**
- Sandboxed renderer and `contextIsolation`.
- A minimal preload that only hands over MessagePorts.
- Strict CSP on `app://`.
- Electron fuses: RunAsNode off, ASAR integrity on.
- Schema-validated IPC with workspace path containment.
- An `openExternal` allow-list.
- **Our own spelling dictionaries, no Google downloads.** By default Electron downloads Hunspell dictionaries from a Google CDN, which conflicts with NFR-08. Main points that download URL at the app itself (`blockSpellcheckDownloads`, `app://gitedit/hunspell/`, which serves nothing), so Chromium never downloads one. Spelling comes from our own engine and dictionaries (section 3.13, D-33). Chromium's spellchecker stays enabled in `webPreferences`, but the editor sets the `spellcheck` attribute per page (`EditorController.setNativeSpellcheck`): off as soon as our spelling results exist for the page (a finished run that covered it, or a listed problem on it; "Clear all" keeps it off), and off everywhere while "Check spelling" is off in Settings, so no word is underlined twice. Pages not checked yet may still show Chromium's own underlines where the platform provides a dictionary without a download.

**Packaging (Q-03):**
- Windows: NSIS installer, signed with a Certum open source certificate in the release workflow ([D-52](../decisions/D-52-code-signing-certum.md)).
- macOS: notarized builds for both Intel and ARM.
- Updates ([D-35](../decisions/D-35-auto-update.md)): electron-updater with the generic provider. `pnpm ship` uploads electron-builder's `latest.yml` / `latest-linux.yml` and blockmaps with the installers and serves the newest under `/updates/`; the app downloads and verifies (SHA-512) newer versions and installs them on "Restart to update" (NSIS silent with `--updated`, deb / rpm through `pkexec`). The beta ([D-41](../decisions/D-41-beta-channel-and-git-flow.md)) is a separate app, GitEdit.md Beta, with `x.y.z-beta.n` versions and its own feed (`beta.yml`), so each channel only updates within itself.
- Linux: `.deb` and `.rpm` first. AppImage breaks the sandbox under Ubuntu 24.04's AppArmor rules. Flatpak comes later and forces the bundled git.
- **The pruned draw.io webapp ships inside `app.asar`,** adding about 23 MB to the installer (section 3.9). One archive instead of 2,773 files keeps it covered by the ASAR-integrity fuse, and avoids slow installer and antivirus handling and Windows path-length problems.

**Revisit** Tauri once its official CEF runtime ships. The PAL exposes no Electron types, so a port stays possible.

### 3.2 Web shell (D-03)

**Build and updates.**
- A Vite 8 SPA; PWA via vite-plugin-pwa (`injectManifest`) and Workbox 7.
- App updates only apply when the user accepts the prompt. Pending edits are written before the reload (D-36).

**GitHub mode.**
- The repository lives in OPFS.
- Only the repo worker accesses it, through sync access handles, which exist only in dedicated workers.
- `FileSystemHandle.move` cannot move directories, so a directory rename is a journaled copy + delete.

**Local-folder mode.**
- Uses the File System Access API (`showDirectoryPicker`), so it is Chromium only (Q-06).
- Git capabilities are limited here (section 5.1).
- Experimental and read-only for now: what opens, what is refused and how CRLF checkouts are recognised is
  [D-61](../decisions/D-61-local-folder-mode.md); the known problems rechecked against git are in
  [web-git-parity.md](web-git-parity.md#local-folder-mode-the-known-problems-checked-again-f59).

**Multiple tabs.** A Web Locks leader per repo is the only writer. BroadcastChannel carries change events to the other tabs.

**Storage durability (NFR-05).**
- Call `navigator.storage.persist()` after the first clone.
- Show an "unpushed work" banner and offer a zip export.
- Safari may delete script-written storage after 7 days without interaction unless the app is installed to the Home Screen or Dock, so prompt users to install.

**No COOP/COEP cross-origin isolation.**
- `require-corp` would block remote images without CORP headers, which FR-ASSET-01 keeps remote.
- Safari has no `credentialless` mode.
- COOP breaks OAuth popups.
- So no library may need SharedArrayBuffer. For example, sqlite-wasm's `opfs-sahpool` VFS does not.

| Browser API | Chrome / Edge | Firefox | Safari | Consequence |
| --- | --- | --- | --- | --- |
| OPFS + sync access handles | 102 | 111 | 15.2 | GitHub mode works in all four browsers |
| `createWritable` | 86 | 111 | 26 | All OPFS writes go through the repo worker |
| `showDirectoryPicker` | 86 | no | no | Local-folder mode is Chromium only |
| `FileSystemObserver` | 133 | no | no | Watching in local-folder mode, with polling as fallback |
| Trusted Types | 83 | 148 | 26 | Enforced where available; defence in depth elsewhere |

### 3.3 UI (D-04)

**Framework: React 19.3 with React Compiler 1.0.** It has the best editor bindings (`@handlewithcare/react-prosemirror`, Tiptap React), the strongest accessible component library, and the largest contributor pool. ProseMirror and CodeMirror own their DOM. React renders the app chrome and node views through portals, so React re-renders stay off the typing path (NFR-03).

**Components: react-aria-components 1.21.** Accessible to WCAG 2.2 AA, with i18n, RTL and keyboard drag and drop built in (NFR-11).

**Page tree: `@headless-tree/react` 1.7 + `@tanstack/react-virtual` 3.**
- Renders a flat, virtualized list of `role="treeitem"` elements with `aria-level`, `aria-setsize`, `aria-posinset` and `aria-expanded`.
- Supports keyboard drag and drop, typeahead and inline rename.
- React Aria's `Tree` with its Virtualizer gets evaluated in S-2. It replaces headless-tree only if virtualization and screen-reader behaviour check out.

**Command palette (FR-UX-01).** One command registry drives the palette, native menus and keybindings. The palette uses React Aria Autocomplete with fuzzysort.

**State.**
- Zustand 5 for UI state.
- Domain state lives in the workers and reaches the UI as immutable snapshots plus patches.

**Worker RPC: birpc 4 over MessagePort.** Comlink works too, but it has had no release since 2024-11.

**i18n and themes.**
- Lingui with ICU messages and PO files (FR-UX-04).
- CSS custom properties for themes; light and dark follow the OS (FR-UX-03).
- **Content width and text size (FR-UX-03)** are custom properties on `<html>` (`shell/Appearance.tsx`): `--ge-content-width` (680 or 880 px) and `--ge-content-zoom` (Settings "Text size", 90 to 125 %). Read's article and the Source preview apply the zoom with CSS `zoom`. Edit and Source pass it to the editor as `--ge-ed-text-scale`, which scales font sizes and line heights instead, because ProseMirror and CodeMirror map pointer and caret positions themselves and CSS `zoom` would misplace clicks, carets and the problem card. Menus, panels, the page tree, the status bar and the editor's own chrome keep their size.
- `github-markdown-css` as the base style for rendered content.

### 3.4 Markdown core and WYSIWYG editor (D-05 to D-08)

**The concept: source-anchored WYSIWYG.**
- The Markdown text is the only document, and its undo history is the only history.
- ProseMirror shows a projection of that text.
- A format-preserving printer (like `recast`, but for Markdown) turns each WYSIWYG change into a minimal text splice on the original.
- Unchanged blocks keep their original bytes. So do unchanged inline runs *inside* edited blocks.

**Stack**

| Layer | Choice |
| --- | --- |
| Canonical document and history | `@codemirror/state` 6.7: a headless `EditorState` with the `Text` rope, `ChangeSet` and `history()`. The same state backs Source mode. |
| Parser | `micromark` 4 + `mdast-util-from-markdown` 2 with `micromark-extension-gfm` 3 (tables, footnotes, task lists, strikethrough, autolinks) and `-frontmatter`. Plus our own `micromark-extension-github-math` (section 3.5), and small mdast transforms for alerts, emoji and raw-syntax detection. |
| WYSIWYG | `prosemirror-model` / `-view` / `-transform`, `prosemirror-tables`, `prosemirror-search`. Tiptap 3 **core** may serve as a convenience layer (suggestion menu, node-view renderers), but its undo and `@tiptap/markdown` stay unused. The bridge (`md-bridge`) has no Tiptap dependency, so Tiptap can be dropped later without touching fidelity code. |
| Source mode and nested code editors | CodeMirror 6 (`@codemirror/view`, `lang-markdown` with Lezer, `language-data`, `search`). Lezer only ever receives LF text: with CRLF input it misses tables, fences and task lists. |
| Front matter | `yaml` 2.9 **CST API**. Edits change only the affected lines, byte for byte. |
| Paste | `rehype-parse` (parses inertly, never inserted as DOM) → cleanup rules per source app → `hast-util-to-mdast` → mdast → ProseMirror slice. |
| Tests | `fast-check` 4, `commonmark-spec` 0.31.2, the GFM spec, and a corpus of real repos (section 3.12). |

**Why not the alternatives** (*measured* where noted)

| Option | Result | Verdict |
| --- | --- | --- |
| Full re-serialization: remark-stringify, prosemirror-markdown. The same approach is used by Tiptap's Markdown extension, Milkdown, Lexical/MDXEditor, BlockNote and Plate. | remark-stringify reproduced only 200 of 652 spec examples byte for byte. On a realistic 65-line file it changed 59 lines. Among other things it turned `> [!NOTE]` into `> \[!NOTE]`, which breaks the alert. prosemirror-markdown changed 64 of 65 lines and destroyed the front matter. | Fails FR-EDIT-02 |
| Block slices only (unchanged blocks keep their bytes; dirty blocks are reprinted) | No-op saves are perfect. But one word changed in a list rewrote 3 lines, in a table 4 lines, and in a paragraph it turned `*em*` into `_em_`. | Necessary but not sufficient |
| Source-first live preview (Obsidian-style, CodeMirror) | Lossless by construction. But markup appears on the cursor line and tables are edited as text, which fails the "no Markdown knowledge" target users. | Kept as Source mode; a "live source" mode is possible later |
| markdown-it | Only block-level line maps, no inline offsets | Not suitable |
| Lezer as the canonical parser | No footnotes, math or front matter; needs LF input | Highlighting only |
| comrak or cmark-gfm via WASM | Good parity, but a foreign AST and immature JS bindings | CI oracle and performance escape hatch |

Prior art confirms the gap. Every lossless editor we found is source-first (Obsidian, Zettlr, HedgeDoc 2, Ink-MDE). Every true WYSIWYG re-serializes: Typora prettifies tables, Outline and Milkdown reprint the document, and Quarto rewrites files to canonical form on purpose.

**The round-trip algorithm**

```ts
interface FileEncoding { bom: boolean; eol: '\n' | '\r\n'; eolOverrides?: RangeSet<EolMark> }
interface CanonicalDoc {
  state: EditorState;          // CM6: Text + history() + selection; headless unless Source mode is open
  enc: FileEncoding;
  baseBlobOid: string;         // the blob that was opened (drafts, conflict detection)
  blocks: BlockIndex;          // sorted top-level BlockRecords; ranges mapped through every ChangeSet
}
interface BlockRecord {
  id: BlockId;                 // also stored as a ProseMirror node attribute
  range: { from: number; to: number };
  mdast: Mdast.Content;        // positions relative to range.from
  atoms?: InlineAtom[];        // textblocks only
  style: BlockStyle;           // inferred per block: bullet, emphasis/strong char, fence, setext, table padding, indent
  raw: boolean;                // HTML blocks and unknown syntax: never reprinted (FR-EDIT-14, FR-MD-11)
  pm: PMNode;                  // node projected from this record (same identity means clean)
}
interface InlineAtom {         // flattened inline stream; each atom owns its exact source bytes
  kind: 'char' | 'softbreak' | 'hardbreak' | 'atom';   // atom = image, inline code, math, HTML, raw span, footnote ref
  text: string;                // what WYSIWYG shows (a softbreak shows as " ")
  marks: MarkFrame[];          // enclosing emphasis/strong/link/delete with their delimiter spans
  src: { from: number; to: number };
}
```

1. **Open**
   1. Decode the file with the codec.
   2. Parse it with micromark.
   3. Normalize known position quirks, such as overlapping definition ranges and position-less autolink nodes.
   4. Run the raw-syntax detectors. They are configurable per repo through SSG profiles (Q-10) and cover `:::`, `!!!`, `{{< >}}`, `{% %}`, MDX/JSX, `[[wiki]]` and HTML comments.
   5. Build the `BlockRecord`s and project them to ProseMirror.
2. **ProseMirror transaction → text**
   1. **Find dirty blocks.** A dirty block is a top-level node whose object identity changed. Structural sharing makes this a cheap pointer comparison per block.
   2. **Print each dirty block.**
      - **Textblocks:** flatten to atoms and run a Myers diff against the original atoms. The diff treats soft break ≡ space, escape ≡ char and entity ≡ char.
      - Kept runs emit their original bytes. This preserves `*` vs `_`, hard wraps (`lineWrap: preserve`), escapes and entities.
      - New marks use the block's inferred style, else the repo style (FR-EDIT-03).
      - **Containers** (lists, list items, blockquotes, tables, rows) align their children by id. They reuse the original gaps and line prefixes, and infer them for new children.
   3. **Validate.** Re-parse the candidate in context and require it to mean the same as the ProseMirror node. If not, fall back in order:
      - raw splice
      - escaped splice
      - whole-block reprint with inferred and repo style
      - adopt whatever the bytes mean: a corrective transaction, with a logged corpus sample (Q-09)
   4. **Emit** one `ChangeSet` to the canonical state. `userEvent` controls history grouping.
3. **Text → ProseMirror.** This path handles undo/redo, Source-mode edits, external reloads, link rewrites and merges:
   1. Re-parse a block window around each changed range.
   2. Rebuild only those ProseMirror nodes.
   3. Map the selection through the atom source map.
4. **Save** encodes the canonical text with the file's original encoding.
   - **Format page** (FR-LINT-02) forces a whole-block reprint with repo style for every block.
   - The repo style comes from `.gitedit/config.yml`, then `.markdownlint.json`, then the dominant style in the repo.

**Prototype results** (*measured*; a 65-line CRLF file mixing setext headings, `*`/`_`/`__`, `* + -` bullets, an alert, an aligned table, a hard break, escapes, entities, `<details>`, `~~~`, `:::note`, a Hugo shortcode, math, a footnote, task lists and a reference link)

| Edit | Preserving printer | Whole-block reprint |
| --- | --- | --- |
| No-op save (CRLF; BOM + no final newline; 652 spec examples) | byte-identical | — |
| One word in a hard-wrapped paragraph | 1 line | 2 lines (`*quick*` → `_quick_`) |
| One word in a nested list item | 1 line (`*` bullet and 4-space indent kept) | 3 lines |
| One table cell | 1 line (that row only) | 4 lines (table re-padded) |
| 3,000 random edits (fast-check) | 0 changes outside the edited block | — |
| Keystroke cost: patch + block re-parse + verify, 980-line page | 0.5–0.7 ms | — |
| Full parse, 980 lines | 40–58 ms (runs in a worker, cached by OID) | — |

About 0.5% of the random edits had no Markdown encoding at all, for example a leading space in a table cell. The ProseMirror schema must normalize these.

**Editor features**
- **Modes (FR-EDIT-01).**
  - Read mode HTML carries per-block `data-src-from/to`.
  - The WYSIWYG cursor maps through the atom source map; a cursor inside markup snaps to the nearest atom.
  - Scroll is anchored on the top visible block.
  - Split view is CodeMirror plus Read preview, synced by offsets.
- **Undo (FR-EDIT-15).** There is one history, in the canonical state. ProseMirror's undo commands call the canonical undo and then re-project.
- **Input rules and slash menu (FR-EDIT-04/05).**
  - Output always follows the repo style, whatever marker the user typed.
  - The slash menu is an ARIA combobox.
- **Tables (FR-EDIT-06).**
  - `prosemirror-tables` with a GFM-constrained schema: inline-only cells, no spans, alignment attributes.
  - Paste from spreadsheets via `text/html`, with TSV as fallback.
  - Editing a cell changes only that row, which may leave the other rows unaligned. A "Format table" action realigns them (Q-06).
- **Mermaid, math and code blocks (FR-EDIT-07/08/09).**
  - Node views embed CodeMirror 6 next to a sandboxed live preview.
  - Languages load lazily via `@codemirror/language-data`.
  - Inline math is an atom edited in a popover.
- **Link picker (FR-EDIT-10).** Fed by the link index (section 3.8). New links are relative inline links. Existing reference links stay reference links.
- **Rich paste (FR-EDIT-11).**
  - Cleanup rules handle Google Docs (`docs-internal-guid` wrappers, style spans), Word (`mso-list`, `<o:p>`, conditional comments), Confluence and Notion HTML.
  - Plain text that looks like Markdown is parsed as Markdown.
  - `Mod-Shift-V` pastes plain text.
- **Front matter (FR-EDIT-13).** A schema-aware form (section 3.8) whose writes go through yaml CST edits.
- **Raw blocks (FR-EDIT-14, FR-MD-11).** Atoms edited in a CodeMirror box and emitted byte for byte. A whole-block reprint never crosses them.
- **Image resize (FR-EDIT-19).** Emits `<img width>` only after a resize. If the source already is an `<img>` tag, only the attribute is spliced.
- **Images from other websites (Q-28).** The image node view (`![]()` and `<img>`) decides what is remote the way the browser loads it: the Markdown URL encoded as Read encodes it, `//host` as `https:`, then `new URL(src, baseURI)`, so `https:host/x` or `https:\host\x` count too, and an `<img>` tag's `src` is read with its character references decoded; an `http(s)` source that is no valid URL gets no `src` at all. With the "Click to load" setting, a remote image gets no `src` and shows a placeholder button instead (alt text, "Image from <host>. Press to load"); pressing it, or Enter on the selected image, loads it. The gate comes from the app (`EditorHost.remoteImages`) and is keyed by the resolved URL, as Read keys it (`remoteImageKey`, section 3.5), so an image loaded in one view of the page is loaded in the others. No web URL reaches an image's `src` without the gate. The page text never changes. "Download into repo" (F15, FR-ASSET-01) is in the image popover (Enter or double-click on the image) of every image from another website: the app's `pages.downloadImage` has the desktop host fetch it (`HostApi.downloadImage`: public websites only, like the link check, every redirect target checked first, the type from the bytes, at most 25 MB) and stores it with an `insertAsset` plan (asset strategy, undo); the editor then points every image of the page that loads that address (as the browser resolves it) at the copy as one undo step, keeping alt text, title and size.
- **Find and replace (FR-EDIT-17).**
  - WYSIWYG uses `prosemirror-search`, and replacements go through the printer.
  - Source mode uses `@codemirror/search`.
  - Spelling comes from Checks (section 3.13, [D-33](../decisions/D-33-checks-and-own-spell-engine.md)): our own Hunspell-compatible engine in the checks worker, shown as problem underlines with suggestions in both modes (`EditorController.problems`). Chromium's spellchecker is switched off for a page once our results exist for it (section 3.1).
- **Keyboard and accessibility (FR-EDIT-18).**
  - Node views are entered with Enter and left with Esc.
  - The toolbar uses a roving tabindex.
  - Mode changes are announced through `aria-live`.
  - Diagrams get `role="img"` and labels.
- **Writing (FR-EDIT-15, NFR-05, [D-36](../decisions/D-36-every-edit-written-to-disk.md)).** There is no unsaved state.
  - The edit session writes the canonical text to the working tree 500 ms after the last change, and at most 2 s after
    the first change not yet written. One write runs at a time; changes made during a write are written next. Each
    write is a minimal-splice save with `expectOid`, so untouched bytes never change (FR-EDIT-02).
  - It also writes at once on Mod+S, on close, on `visibilitychange` / `pagehide`, before every git operation
    (`ctx.flushWrites()`) and before the window closes or the app quits (main asks the renderer, which answers after
    `pages.flushAll()` and `diagrams.flushWrites()`).
  - A failed write keeps the text and shows "Not saved" with Try again; a file deleted on disk stops the writes until
    "Put it back".
- **Recovery drafts (NFR-05, D-28, D-36).** Nothing writes drafts any more. Drafts that earlier versions kept
  (`{ path, baseBlobOid, text, selection, history JSON, lastEditBy }`) are listed once in "Recover unsaved changes":
  Restore writes the draft into the file, through a 3-way merge when the file changed since (through the open
  session as one undoable change when the page is open); Discard deletes it. Writing a page leaves them alone.

### 3.5 Rendering pipeline (D-09)

```text
bytes -> codec -> micromark / mdast (cached by OID)
  -> mdast-util-to-hast -> [hast-util-raw, only if the tree has HTML nodes] -> GFM tagfilter
  -> hast-util-sanitize (GitHub schema)
  -> trusted transforms after sanitize: heading slugs, alerts, emoji, KaTeX, Shiki, code label + copy button,
     link classification, asset URLs (remote image URLs held in data-remote-src), data-src offsets
  -> per-block HTML keyed by block hash -> keyed DOM commit on the main thread through one Trusted Types policy
```

**Performance (NFR-03).**
- Everything runs in the markdown worker except the Mermaid layout and the DOM commit.
- Blocks are cached by hash of their kind, source slice and referenced definitions. Heading slugs are computed across the whole document, because duplicate headings get `-1`, `-2` suffixes.
- The DOM is reconciled by block key, so Mermaid, KaTeX and scroll state survive edits.
- The visible viewport is committed first and the rest in idle slices, with `content-visibility:auto`.
- *Measured* on a 1,000-line page with 340 blocks: **195 ms cold** (optimized) and **85 ms warm** after a one-paragraph edit.

| Concern | Choice | Notes |
| --- | --- | --- |
| Sanitizing (FR-MD-09) | `hast-util-sanitize` / `rehype-sanitize` with the GitHub schema. Added: `picture`/`source`, `img[width,height,align]`, `[align]`. Removed: `style`, and `action` and `usemap` (allowed on every element by the default list without a check of the URL; they only work with `<form>` and `<map>`, which are not allowed). | Tag-filtered tags (`<script>`, `<iframe>`) are shown as escaped text, as GitHub does. `id`s get a `user-content-` prefix, applied once only. DOMPurify 3 is a second pass over raw HTML blocks and Mermaid SVG. |
| Heading anchors | `github-slugger` 2 on the *source* text, before emoji substitution | Matches GitHub: `# Emoji :tada:` → `#emoji-tada` |
| Math (FR-MD-05) | Our own `micromark-extension-github-math`. Render with **KaTeX 0.18** (`trust:false`, `maxExpand` limit, HTML plus MathML output). **MathJax 4** is lazy-loaded only for expressions KaTeX rejects. | `remark-math` is not GitHub-compatible: `` $`…`$ `` breaks, and `cost $5 and $6` becomes math. KaTeX took 11 ms and MathJax 81 ms for 110 expressions (*measured*). |
| Code (FR-MD-06) | **Shiki 4** with the JavaScript regex engine, so no WASM. Fine-grained bundle, grammars loaded on demand, GitHub's colours as the `--ge-syntax-*` tokens, shared with the editor's code blocks ([D-39](../decisions/D-39-coloured-syntax-highlighting.md)). | 17 blocks highlighted in 33 ms (*measured*). starry-night, which uses GitHub's own grammars, is the runner-up. |
| Mermaid (FR-MD-04) | Pinned to **GitHub's version**, currently **11.17.x**. Mermaid 12.0 changes the default layout and look. A CI canary reads GitHub's Mermaid bundle version (Q-30). Our config copies GitHub's (themes, paddings). | Runs in the sandbox iframe. The SVG comes back through DOMPurify into a shadow root, cached by hash of code, theme and version. Nothing in the SVG loads a remote resource (`dom/svg-urls.ts`, as DOMPurify hooks in the sandbox and again in `purifySvg`): CSS `url()`s other than `#fragment` references become `none`, `@import` and `image-set()` go (judged on the CSS with escapes decoded; CSS that still fetches is dropped whole), resource attributes of anything but a link keep only `#fragment` references, and `themeCSS`, `fontFamily` and `altFontFamily` are `secure` config keys that a page's `%%{init}%%` cannot replace (NFR-08). |
| Mermaid errors | `mermaid.parse` runs in the worker without a DOM. Its error formats (jison `hash.loc`, Langium messages) are normalized to `{ line, column, message }` plus the fence's offset in the page. | |
| Zoom and pan | `@panzoom/panzoom` 4.6 | Ctrl/Cmd + wheel, pinch, drag to pan, fit-to-width and reset. The full-screen view is an in-app overlay. |
| Links (FR-MD-07) | The resolver shared with the link index (section 3.8) | Scheme URLs open in the system browser. `#x` scrolls to `x` or `user-content-x`. Relative and root-relative links navigate inside the app. |
| Images (FR-MD-08) | `AssetResolver(rev, path)`: a custom protocol on desktop (`gitedit-asset://<repo>/<rev>/<path>`), a Service Worker route on web | Works for time travel and diff. Repo SVGs are only ever shown via `<img>`: never inlined, and never opened as `blob:` URLs, which would inherit our origin. |
| Images from other websites (Q-28, NFR-08) | The pipeline never writes a remote URL into `src`: an `http(s)` image keeps it in `data-remote-src` (a `<source>`'s `srcset` in `data-remote-srcset`), so the HTML and the block cache do not depend on the setting. The DOM commit (`RemoteImageGate` in `@gitedit/render/dom`) gives an allowed image its URL back and puts a placeholder button ("Image from <host>. Press to load", plus "Load all images on this page") in front of the others; it also moves any remote `src` it finds in raw HTML aside while the block is still an inert template. The gate is asked with `remoteImageKey(url)`, the URL as the browser resolves it, so every spelling of one image is one key (`https:host/x` and `https://host/x`, `ü` and `%C3%BC`). A `<picture>` source or an image's own `srcset` loads with the pressed image only where each of its URLs is on the host the placeholder names (or was allowed on its own). | Setting "Images from other websites": Load (default, like GitHub) or Click to load. What the user loaded is remembered per repository and page for the session (`components/remoteImages.ts`), so Read, Edit, the Source preview, rendered diffs and merge panes agree. The renderer CSP allows `https:` images on desktop, so switching needs no reload; the pipeline and the DOM commit hold them back, and main's network filter is the backstop (B7): with Click to load it lets an `https:` image request of the app through only from a host the user loaded an image from (the gate tells main through `MainApi.allowRemoteImages` before the image gets its URL; section 3.11). Mermaid SVG never loads anything remote, whatever the setting (row above, section 3.11). |
| Outline (FR-MD-10) | Built from mdast headings with the same slugs, plus IntersectionObserver for scroll-spy | The target block is forced to render before jumping to an anchor. |
| Export (FR-MD-13) | Self-contained HTML: rendered hast, the rendered-page styles, KaTeX CSS and fonts as data URIs, pre-rendered SVG, no JavaScript. PDF via print CSS, using `printToPDF` on desktop. | Built: `@gitedit/render/dom` `buildExportDocument` with the app's own rendered-page styles (light values), KaTeX's fonts embedded when a page has math, Mermaid SVG in a declarative shadow root, repository pictures as `data:` URLs, a `<meta>` CSP. The desktop renders PDFs and prints in a hidden window without script (`apps/desktop/src/main/documents.ts`). |

**GitHub math rules**, as observed today:
- A `$` opens math only if it is not followed by whitespace and not preceded by an alphanumeric.
- A `$` closes math only if it is not preceded by whitespace and not followed by an alphanumeric.
- Inline math must open and close on the same line. `\$` is never a delimiter.
- `` $`…`$ `` is a code-span variant and takes priority.
- A paragraph that opens and closes with `$$` is display math, and so is a fence with the info string `math`.

**We deliberately differ from GitHub where its behaviour looks like a bug** (Q-29):
- We keep backslash escapes inside `$…$`. GitHub drops them, turning `$\{x\}$` into `{x}`.
- Math wins over emphasis.
- Math renders inside lists and link text.

A lint rule is to warn when GitHub will render a page differently (planned; not one of the Checks rules yet). The printer always keeps the delimiter form the author used.

**Extension point (FR-MD-12).** A `RendererExtension` bundles:
- a micromark syntax extension
- mdast and hast transforms, running before or after sanitize
- fence handlers by language
- an async block renderer
- a diff strategy
- CSS

**Unknown dialects render the way GitHub renders them, as literal text.** Examples are MkDocs admonitions, Docusaurus directives and Hugo shortcodes. `remark-directive` stays off by default, because it would re-parse ordinary `:foo` text. Dialect plugins are opt-in only.

### 3.6 Diff engine (D-10)

**Source diff (FR-DIFF-04, FR-DIFF-11).** `@codemirror/merge` 6.12, the same editor stack as Source mode. It covers:
- `MergeView` for side-by-side and `unifiedMergeView` for inline
- `highlightChanges` for word-level highlights
- `collapseUnchanged`
- chunk navigation for next/previous and the change counter
- `DiffConfig.override` for ignore-whitespace

**Rendered diff (FR-DIFF-05 to FR-DIFF-10).** We build our own engine on the shared mdast, about 1.5 kLOC. No maintained library fits:
- `visual-dom-diff` was archived on 2026-09-28.
- The htmldiff variants break on tables and nesting.
- `diff-dom` is LGPL and designed for patching, not for showing changes.

The engine works in five steps:

1. **Load** both sides by OID from the mdast cache. Front matter is diffed key by key into a property table (FR-DIFF-10).
2. **Split into blocks, keeping the hierarchy.**
   - Leaves: heading, paragraph, code, math, Mermaid, table, HTML/unknown, image paragraph, thematic break and definition.
   - Containers: list, list item, blockquote/alert and footnote definition. Their children are diffed recursively.
   - `hash` covers kind, attributes and exact source.
   - `normHash` is whitespace-normalized. With ignore-whitespace on, a reflowed paragraph counts as unchanged, which a line diff cannot do.
3. **Align the block sequences.**
   1. Trim the common prefix and suffix.
   2. Anchor on blocks whose hash is unique on both sides (patience anchors, longest increasing subsequence).
   3. Run Myers diff between the anchors.
   4. Pair runs of deleted and inserted blocks with an order-preserving alignment. The score is Dice similarity on word bigrams, with a default threshold θ = 0.5.
   5. A deleted block and an inserted block with equal hashes become a *move*.
4. **Diff each modified leaf.**
   - **Inline content:** tokenize into words with `Intl.Segmenter` (which handles CJK), each token carrying its mark stack. Inline code, math and images are atomic tokens. Diff with diff-match-patch and `cleanupSemantic`. Text that is unchanged but whose formatting or link target changed is shown as a *format change*.
   - **Tables** (FR-DIFF-07): align columns by header and rows like blocks, then diff each cell inline.
   - **Code:** a patience line diff plus word diff inside changed lines.
   - **Mermaid and math** (FR-DIFF-08): rendered before and after, with a toggle to the source diff.
   - **Images and draw.io:** the image-diff component.
5. **Render the result.**
   - Inline view: `<ins>` and `<del>` with bars and icons, so colour is never the only cue, plus visually hidden "inserted" / "deleted" text for screen readers (NFR-11).
   - Side-by-side view: one scroll container with CSS-grid rows, so scrolling is synchronized by construction.
   - Runs of unchanged blocks collapse to a context line.
   - `changes[]` drives next/previous and the "3 of 17" counter.

```ts
type ChangeKind = 'equal' | 'inserted' | 'deleted' | 'modified' | 'moved';
interface DiffNode {
  id: string;                        // stable: navigation and deep links (FR-DIFF-13)
  kind: ChangeKind; blockKind: BlockKind;
  old?: BlockRef; new?: BlockRef; similarity?: number; movedPeer?: string;
  children?: DiffNode[];             // containers are diffed recursively
  detail?: InlineDetail | LineDetail | TableDetail | VisualDetail;
}
interface PageDiff {
  old?: { rev: Rev; path: string; oid: string }; new?: { rev: Rev; path: string; oid: string };
  rename?: { similarity: number };   // from the git layer (FR-DIFF-12)
  frontMatter: PropertyRow[] | null; root: DiffNode[]; changes: string[];
  stats: Record<Exclude<ChangeKind, 'equal'>, number>;
}
```

*Measured* on a 1,000-line page with 30 modified blocks: about **180 ms before DOM work**, against the 1 s target in NFR-04. For the docs-root scope (FR-DIFF-03), the git layer supplies the file list with renames; each page diff is computed only when opened, and pairs with equal OIDs are skipped.

**Image and draw.io diff (FR-DIFF-09, FR-DIO-10).** A small web component with 2-up, swipe, onion-skin and difference modes, using `@panzoom/panzoom`. draw.io files are rendered to images by the hidden draw.io render instance (section 3.9). The list of changed pages comes from the normalizer's canonical XML.

### 3.7 Git engine and provider (D-11 to D-13)

#### Desktop: system git CLI

A TypeScript driver in the host process runs git and parses its NUL-separated (`-z`) porcelain and plumbing output.

**Why system git.** Only git itself meets FR-GIT-11–15 together.

**Why system git before bundled git.** Config parity. For example, Git for Windows' *system* config sets `core.autocrlf=true` and `credential.helper=manager`. A bundled git reads its own system config, so the app and the user's CLI would disagree about the same working tree.

**Finding git.**
1. The git program chosen in Settings > Git. Main's native file dialog picks it (`MainApi.chooseGitProgram`) and hands it to the host on main's own connection (`HostMainApi.setGitProgram`). The host checks it first with `checkChosenGit` (`@gitedit/git`): named `git.exe` / `git`, so no other program is ever started; runs as git; at least `MIN_GIT_VERSION`; otherwise `GIT_NOT_FOUND` or `GIT_TOO_OLD` and nothing changes. Only then is it kept, in the host's private store (`<userData>/host-data`, key `git-program`), which no HostApi call reaches. A path from the renderer's settings is never run (the old `settings.gitPath` is ignored). A chosen git that stops working is not used: the git found automatically takes over and Settings says so.
2. The PATH from the user's login shell. GUI apps on macOS and Linux do not inherit it, which also breaks hooks such as husky.
3. Well-known install locations.
4. `/usr/bin/git`, only if `xcode-select -p` succeeds; otherwise the macOS stub opens an install dialog.
5. The git that ships with the app (Q-02, F6): dugite-native, GitHub's relocatable git builds (git 2.56.1; on Windows Git for Windows' minimal build with sh, OpenSSH, Git LFS and Git Credential Manager, and Git for Windows' own system config, so `core.autocrlf=true` and `credential.helper=manager` as with an installed Git for Windows), licensed GPL-2.0. `apps/desktop/bundled-git.json` pins the release and each archive's SHA-256; `stage-native.mjs` fetches and checks the builds of the OS's installers before packaging, and each architecture's app gets its own in `resources/git`. Main tells the host where it is (`GITEDIT_BUNDLED_GIT`); every call of that git gets its environment (`bundledGitLayout`: exec path and templates, on macOS and Linux also its own system config, which includes `/etc/gitconfig`). Settings > Git shows it as "Built into GitEdit". THIRD-PARTY-NOTICES.txt and Help > About name its licence and where its source code is. Development builds have it only after `node apps/desktop/scripts/stage-native.mjs`. Checked on Windows without any git or system PATH: HTTPS, Git LFS, Git Credential Manager and hooks (through its own `sh`) work. Its `sh` has fewer tools than a full Git for Windows (no `which`, no HTML help pages), so a user's hook that needs them works only with an installed git.

The first git of at least `MIN_GIT_VERSION` (2.39) wins. Settings > Git shows which git is in use and where it comes from ("Found automatically · git 2.47.1", "Chosen by you"), with "Choose…" and "Use the git found automatically" (HostApi v4: `gitProgram()`, `useAutomaticGit()`, event `git-program` to every window). A new choice applies without a restart: the host rebuilds its base engine at once, and each open repository is reopened with the new git at its first call once its running calls have finished (two repository objects would not share the write queue); a paged listing finishes on the git it started with, and no repository change seen in between is lost.

| Topic | Rule |
| --- | --- |
| Concurrency | One write queue per repo. Reads run in parallel with `--no-optional-locks`. *Measured:* a plain `git status` rewrites `.git/index`, which would trigger our own watcher and compete for `index.lock` with the user's tools. |
| Commands | `status --porcelain=v2 -z --branch`, `ls-files -s -z`, `ls-tree -r -z`, `diff-tree -r -M -z --raw`, `diff-index`, `log -z --follow --name-status` with a NUL-separated format, `cat-file --batch-command --buffer` (long-lived), `blame --porcelain`, `merge-tree --write-tree`, `for-each-ref`, `push --porcelain` |
| Stable output | `-c color.ui=never -c log.showSignature=false -c core.quotePath=false --no-ext-diff --no-textconv`, `LANGUAGE=C`. Never use `%G?` in list views: it runs gpg once per commit. |
| Process cost | Spawning git costs about 90 ms on Windows (*measured*), so calls are batched. The `cat-file` process closes after about 10 s idle, because its open pack handles make another tool's `git gc` fail on Windows. Cancel kills the whole process tree. |
| Credentials | `GIT_TERMINAL_PROMPT=0`. `GIT_ASKPASS` and `SSH_ASKPASS` point to a GitEdit helper that asks the app over IPC. Git's own helper chain (GCM, osxkeychain) runs first. Our askpass answers with the provider token only when git prompts for a matching host. git hands what a prompt answered to its helpers to keep, so once a git command that got the provider token has ended, the host erases it from them again (`git credential reject` with the same git, folder and environment), once more when the git commands that ran meanwhile have ended (one may have taken the copy from a helper), on sign-out or another account (in a later run too: the host notes the hash of every token it handed git until sign-out or another account erased it, since a git outside GitEdit can keep a copy after a clean quit; a git command it handed the token to that still runs at sign-out stores the token only when it ends, so the note stays until that command has ended and the erase after it took), and before the host stops; a host that ended first, or an erase that did not take, leaves the token pending in that note and the next start with that token erases it: the token stays in our encrypted store only, and signing out or another account applies to git's next call. Only a token the host handed git is erased, and every erase but the one right after the command first asks the helpers (`git credential fill`) and runs only where they still give the token, because GCM erases the entry of that host and login whatever the password (the user's own sign-in would go). Every erase is followed by the same fill, because `git credential reject` exits 0 also when a helper could not erase (a `store` file locked by another git). Optionally, "use GitEdit sign-in for github.com" injects our helper through `GIT_CONFIG_COUNT` environment variables. Tokens never go into URLs or `.git/config`. |
| SSH and signing | System OpenSSH, honouring `~/.ssh/config`, the SSH agent and `core.sshCommand`. Host-key and passphrase prompts appear as in-app dialogs, and host keys are never accepted automatically. Git does all signing. The UI toggle maps to `-S` / `--no-gpg-sign`, and failures become `SIGNING_FAILED` with a hint about needing a GUI pinentry. |
| Hooks and LFS | Git runs the hooks; their output is streamed and cancellable, and status is refreshed after each commit. If `.gitattributes` uses `filter=lfs` but LFS is missing, the bundled git-lfs is injected. If the LFS pre-push hook is missing, the app offers `git lfs install --local` with consent. |
| File system | `core.ignorecase` is read. Moves always use `git mv`. "Filename too long" and "dubious ownership" become typed errors, with an offer to set `core.longpaths` or `safe.directory` with consent (Q-19). `restore --source` is used so filters apply. |
| Safety | `--` before every path. Branch names are validated with `check-ref-format`. User strings are never passed as options. |

**External changes, locks and in-progress operations (FR-GIT-12, FR-GIT-13, FR-GIT-14).**

*Locating the repository.* `git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel` finds the git directories. In a linked worktree `.git` is a file: per-worktree state lives in `<common>/worktrees/<name>/`, while refs live in the common directory.

*What we watch:*
- From the per-worktree git dir: `HEAD`, `index`, `ORIG_HEAD`, `FETCH_HEAD`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`, `AUTO_MERGE`, `BISECT_LOG`, `rebase-merge/`, `rebase-apply/` and `sequencer/`.
- From the common dir: `refs/**`, `packed-refs`, `reftable/`, `config`, `info/sparse-checkout` and `worktrees/`.
- Never `objects/`.

*Turning file events into a change.*
1. Ignore newly created `*.lock` files. A lock file that disappears is a "retry now" signal.
2. Debounce: 200 ms trailing, 1 s maximum wait.
3. Compute a fingerprint from the HEAD target, index stat, ref stats and the set of state files present.
4. Emit a typed `RepoChange` only when the fingerprint changed.
5. While one of GitEdit's own operations runs, buffer events and refresh once when it finishes.

*Locks.* If git fails with "Unable to create '…lock'", retry with backoff at 100, 250, 500, 1000 and 2000 ms. After that, return `LOCKED` with a Retry action.

*In-progress operations.* If `MERGE_HEAD`, `rebase-*`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer/` or `BISECT_LOG` exists:
- The app blocks branch switch, pull, rebase and stash.
- It still offers conflict resolution and "continue" or "abort".
- Sides are labelled with branch names, because "ours" and "theirs" swap during a rebase.

*Stashes.* The app refers to its own stashes by commit SHA plus a tagged message, never by `stash@{n}`.

*core.fsmonitor.* Always off for GitEdit's own git calls (`-c core.fsmonitor=false`): the setting names a program that `git status` runs, so honouring it would let a folder someone else prepared run code when opened.

*Measured* on 5,000 pages plus 3,000 other files:

| Operation | git CLI | isomorphic-git (Node) |
| --- | --- | --- |
| `status` for the whole repo | 166–300 ms | 2,333–2,964 ms |
| List the docs tree | 156–162 ms | 474 ms |
| Branch diff: 600 entries including 100 renames | 147–420 ms, all renames found | 274 ms with no renames, plus 188 ms for our similarity pass |
| Read 5,000 blobs | 246–323 ms (`cat-file --batch`) | about 1.3 ms per object |

#### Web: isomorphic-git plus a sparse partial repo

**What we found by probing github.com:**
- The git endpoints send no CORS headers, so the proxy is required.
- `api.github.com` does allow CORS, so API calls need no proxy.
- GitHub supports protocol v2 with `filter`. It accepts `blob:none` and `tree:0` and rejects `tree:1`.

isomorphic-git (1.42 when this was written, 1.45.10 since the parity spike) stays as the object, pack, index and merge library. Its fetch uses protocol v1 without `filter`, and it has no sparse cones, rename detection or blame. The [parity spike](web-git-parity.md) (13 Dec 2026, isomorphic-git 1.45) compares it with the CLI engine and lists what the web engine still has to add. The layer we add on top works like this:

- **Clone** (*tested*):
  1. `ls-refs`.
  2. `want <commit>` with `deepen 1` and `filter tree:0`.
  3. Fetch the spine trees one level at a time down to the docs root.
  4. `want <docs-root tree>` with no filter returns every object under the cone and nothing else.

  Lazy blob fetches cost about 0.5 s per round trip, so wants are always batched.
- **Cones.** Every space (docs root), plus the root config files (`.gitattributes`, `.gitignore`, `.gitedit/`) and the agent files (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`; FR-AI-03).
- **Storage.** A standard `.git` layout in OPFS with `remote.origin.promisor=true`, so it stays a valid partial clone.
- **Commit.** `writeTree` for the cones, then rewrite the spine trees up to the root. Entries outside the cones are carried over by OID and checked before every push.
- **Push.** Our own receive-pack request containing only the new objects. isomorphic-git's own `push` walks full trees and would hit missing objects.
- **Status.** A dirty-path journal fed by the file system layer, since the app is the only writer to OPFS, plus a full rescan in the background.
- **History and renames.**
  - History deepens lazily with `filter tree:0`; 500 commits is about 400 KB.
  - Our own git-style rename detection:
    1. Exact OID matches first.
    2. Only compare pairs with the same extension and a similar size.
    3. Score by line or chunk similarity, with a 50% threshold.
    4. Cap the comparison at 1,000 pairs.
    5. Cache results by OID.
- **LFS.** Pointer files are detected from `.gitattributes`. The batch API goes through the proxy, and objects are cached under `.git/lfs/objects/`.

**Web limits,** surfaced as capability flags (section 5.1):
- No hooks, credential helpers, user signing or SSH.
- On repos that require signed commits, an optional GitHub-signed commit via `createCommitOnBranch` (Q-27).
- History beyond what has been fetched needs the network.
- SHA-256 repositories are refused.
- Pushes over 100 MB fail because of the proxy's request-body limit (Q-26).

**Local-folder mode** is the riskiest mode, because the same clone is shared with desktop git tools. isomorphic-git has several problems there:
- It reads only index version 2.
- It holds whole packs in memory.
- It cannot honour `index.lock` atomically.
- It cannot see global or system gitconfig. *Measured:* it reported 320 modified files where git reported 20, because of Git for Windows' `autocrlf=true`.

So file editing is fully supported, but git writes are capability-gated. Git falls back to read-only for:
- index v4
- split index
- SHA-256
- reftable
- very large packs

**Rejected options:**
- libgit2: nodegit's last stable release is from 2020, and libgit2 has no hooks, LFS or partial clone.
- gitoxide: no push or hook execution yet.
- isomorphic-git on desktop: 10× slower status and no `.gitattributes` or hooks.
- wasm-git: needs threads, which need COOP/COEP.
- The GitHub API as storage: the Compare API returns at most 300 files, and rate limits rule out a 5,000-page docs root.

#### Interfaces

```ts
interface GitCapabilities {
  engine: 'git-cli' | 'web-isogit'; version: string;          // e.g. "git 2.53.0 (bundled)"
  objectFormats: ('sha1' | 'sha256')[]; transports: ('https' | 'ssh' | 'file')[];
  hooks: boolean; credentialHelpers: boolean;
  signing: { gpg: boolean; ssh: boolean; x509: boolean; providerVerified: boolean };
  attributes: 'full' | 'eol+lfs'; lfs: 'git-lfs' | 'builtin' | 'none';
  partialClone: boolean; sparseCones: boolean; lazyHistory: boolean;
  rebase: 'native' | 'linear-cherry-pick'; blame: 'local' | 'provider' | 'none';
  renames: 'git' | 'builtin'; externalWriters: boolean; readOnlyReason?: string;
}
interface Repo {
  readonly caps: GitCapabilities;
  snapshot(): Promise<RepoSnapshot>;                 // head, branch, upstream, ahead/behind, operation, locks
  onDidChange(cb: (e: RepoChange) => void): Disposable;
  status(o?: { pathspec?: string[] }): Promise<StatusEntry[]>;
  stage(p: string[]): Promise<void>; unstage(p: string[]): Promise<void>; discard(p: string[]): Promise<void>;
  move(from: string, to: string): Promise<void>;     // git mv, incl. case-only renames
  indexEntries(prefix?: string): AsyncIterable<{ path: string; oid: Oid; mode: number }>;
  readBlob(rev: Rev, path: string): Promise<{ oid: Oid; bytes: Uint8Array }>;
  readBlobs(oids: Oid[]): AsyncIterable<[Oid, Uint8Array]>;           // batch; cacheable forever
  log(o: { rev?: string; paths?: string[]; follow?: boolean; limit?: number }): AsyncIterable<CommitInfo>;
  diffTrees(a: Rev, b: Rev, o?: { pathspec?: string[]; renames?: boolean }): Promise<FileChange[]>;
  blame?(rev: Rev, path: string): Promise<BlameRange[]>;
  commit(o: { message: string; signoff?: boolean; sign?: boolean | 'config'; amend?: boolean }): Promise<CommitResult>;
  branches(): Promise<BranchInfo[]>; createBranch(n: string, start?: string): Promise<void>;
  checkout(target: string, o: { localChanges: 'carry' | 'stash' | 'fail' }): Promise<CheckoutResult>;
  fetch(o?: RemoteOp): Promise<FetchResult>;
  pull(o: RemoteOp & { strategy: 'merge' | 'rebase' | 'ff-only' }): Promise<PullResult>;
  push(o: RemoteOp & { setUpstream?: boolean; forceWithLease?: boolean }): Promise<PushResult>;
  operation(): Promise<OperationState | null>;       // merge | rebase | cherry-pick | revert | am | bisect
  conflicts(): Promise<ConflictEntry[]>;             // index stages 1/2/3 with OIDs and branch labels
  resolve(path: string, r: { content: Uint8Array } | { take: 'base' | 'ours' | 'theirs' }): Promise<void>;
  continueOperation(): Promise<void>; abortOperation(): Promise<void>;
}
interface GitProvider {
  readonly id: string;                                          // 'github' now; 'gitlab' | 'bitbucket' later
  matchRemote(url: string): ProviderRepoRef | null;             // https, ssh, scp-like, GHES hosts
  gitCredential(req: { protocol: string; host: string }): Promise<{ username: string; password: string } | null>;
  listRepositories(q: { query?: string; cursor?: string }): Promise<Page<RepoSummary>>;
  getBranchPolicy(r: ProviderRepoRef, branch: string): Promise<{ protected: boolean; requiresPR: boolean; requiresSignedCommits: boolean }>;
  findPullRequest(r: ProviderRepoRef, head: string): Promise<PullRequest | null>;
  createPullRequest(r: ProviderRepoRef, i: { head: string; base: string; title: string; body?: string; draft?: boolean }): Promise<PullRequest>;
  getPullRequestStatus(r: ProviderRepoRef, n: number): Promise<PullRequestStatus>;
  webUrl(r: ProviderRepoRef, t: WebTarget): string;
}
```

**Provider notes.**
- **Remote URL.** Take it from `git ls-remote --get-url`, so `insteadOf` rules apply.
- **Protected branches (FR-GIT-05).** Combine `git.protectedBranches` from the repo config with GitHub's branch protection and rulesets.
- **PR status (FR-GIT-06).** One GraphQL query returns state, draft, review decision, check rollup and mergeability.
- **Rate limits.** Use conditional requests, since a 304 does not count against the limit, and send writes one at a time through a queue.
- **Tokens.** Fetch a fresh token for every operation, because GitHub App user tokens expire after 8 hours.

### 3.8 Workspace core (D-18, D-19)

`@gitedit/workspace` is a pure TypeScript package running in the workspace worker. It depends only on ports (`FsPort`, `GitPort`, `WatchPort`, `KvStore`). The UI receives immutable tree snapshots plus patches.

| Concern | Choice |
| --- | --- |
| `.gitignore` | Desktop: `git ls-files --cached --others --exclude-standard`, which is authoritative. Web: `ignore` 7 with one instance per directory. It matched `git check-ignore` on 10/10 nested and negation cases. |
| Include/exclude globs | Globs from a repository's files (`include` and `exclude` of `config.yml`, `ignore` and `files` of `checks.json`): our own matcher, `compileGlobs` in `@gitedit/platform`, which reads a glob into steps and walks them over the path, so the time is bounded by the length of the glob times the length of the path. For the plain grammar (`*`, `?`, `**`, `[]`, `{}`, a leading `!`, `\`) it answers as picomatch 4 with `dot: true` did; a generated comparison in `packages/checks/test/glob-picomatch.test.ts` holds that, and lists where it differs on purpose. Globs the app wrote itself (the watcher's and the walk's ignores, the default `exclude`): `picomatch` 4 (micromatch is dormant and wraps picomatch anyway). picomatch never sees a string from a repository's file. |
| YAML write-back | `yaml` 2.9 CST API: byte-identical except for the changed value. The Document API is used only to add new keys, since its output is not byte-identical. |
| Front matter fast path | Our own flat-key line scanner, with `yaml.parse` as fallback: 3–6 ms vs 114–238 ms for 2,144 blocks (*measured*) |
| Config schema | TypeBox → JSON Schema → **Ajv standalone**, precompiled at build time. Ajv's runtime compiler uses `new Function`, which our CSP forbids. |
| Repo-supplied schemas (FR-AI-01, FR-EDIT-13) | `@cfworker/json-schema` 4 (no eval: 5,000 validations took 49 ms) and our own form renderer for a subset of JSON Schema. Anything outside the subset gets a raw YAML field. |
| Slugs | `github-slugger`, shared with the renderer |
| Search (FR-SRCH-01) | **SQLite FTS5** via `@sqlite.org/sqlite-wasm` with the `opfs-sahpool` VFS, in the search worker. *Measured:* 3.5 s to index 54 MB, 11 ms per query including bm25 ranking and snippets. Rows update incrementally, and path, tag and status filters are SQL. **MiniSearch 7** is the fallback. *As built ([D-32](../decisions/D-32-full-text-search.md)):* our own in-memory index in the workspace worker (BM25 over body, title and headings, prefix and phrase queries, section-aware snippets, folder/tag/status filters); 5 ms median per query over 5,000 pages. Since F36 also English and German word forms (Snowball stems, by page language), typo tolerance for words that match nothing, and the index kept in app data between sessions (only pages whose blob oid changed are read again). |
| Tokenizer | Regex word runs; `Intl.Segmenter` only for Han, Kana, Hangul and Thai runs, since it is 10× slower. CJK text is pre-segmented in JS before indexing. |
| Quick open (FR-LINK-01) | `fuzzysort` 4: 2.2 ms per query over 5,000 titles and paths (*measured*). fzf-for-js and fuse.js took about 25 ms, over the frame budget. |
| Images (FR-ASSET-05) | `createImageBitmap` with orientation taken from the image, then `OffscreenCanvas`. This bakes orientation into the pixels and drops EXIF, XMP and ICC. Without resize or format change, a lossless metadata strip is used instead. `@jsquash/webp` is a lazy fallback, because Safari silently returns PNG when asked for WebP. Animated images are never re-encoded. |
| Linting (FR-LINT-01) | For now Checks take this role (section 3.13): the structure rules in `@gitedit/checks` (FR-CHECK-16), configured by `.gitedit/checks.json`. markdownlint is not a dependency. Reading an existing `.markdownlint.json` stays a later option; if it comes, configs are read only from JSON, JSONC and YAML files, and **`.cjs`/`.mjs` configs and custom rules are never executed.** |
| Excluded | `gray-matter`: it evaluates `---js` front matter by default, so opening a repo could run code from it. |

**Page tree (FR-TREE-01 to FR-TREE-15, NFR-02).**
- **Rules.**
  - Folder-page files are matched case-insensitively, and the first match wins.
  - Sorting uses one shared `Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`. `localeCompare` with an options object was 30–50× slower.
  - `.order` uses the Azure DevOps Wiki format: one name per line, no `.md` extension, unlisted entries appended alphabetically.
  - Git badges come from status and aggregate up through folders.
- **Cold build on desktop reads from the git object database.** `ls-files -s` plus status plus one `cat-file --batch` stream, then only the dirty files from disk. **365 ms** for 5,000 pages (*measured*), against about 2 s when reading the working-tree files on Windows.
- **Warm builds** use the OID cache.
- **On web, metadata is extracted during checkout,** while each blob is in memory anyway. Per-file OPFS reads alone take 2–2.9 s, while the IndexedDB cache loads in 9 ms (*measured*). Titles fill in progressively.

**Link index and link maintenance (FR-LINK-01 to FR-LINK-03, FR-TREE-07, FR-TREE-09, FR-ASSET-07).**
- **Source map.** The parser exposes one per file: each link destination's exact range, angle-bracket flag, title range, reference definitions, HTML `src`/`href` attributes, and headings with their plain text. mdast does not give destination sub-ranges, so we re-scan the node's source slice.
- **One resolver,** `resolve(from, href)`, serves navigation, the link checks of Checks (section 3.13), backlinks and rewriting. Like GitHub, it matches case-sensitively against the index, and it reports links that only work on case-insensitive file systems (Q-17).
- **Rewrites are splices of the destination text only, preserving the author's style.** That means angle brackets, `%20` versus raw spaces, `./`, titles, `#anchor` and `?query` are kept as found.
  - For a closed file, the splice goes through the codec.
  - For an open file, it goes into the canonical state as one undoable transaction.
  - Relative links *inside* a moved file are rebased too, e.g. when `foo.md` becomes `foo/README.md`.
- **Test oracle.** `vscode-markdown-languageservice` checks our rewrites in tests, but is not used as the engine: it restyles destinations.
- **Cold indexing cost.** A full link extraction costs about 3 ms per 8 KB page. A cold index of a 41 MB corpus takes about 15 s single-threaded, so it runs in the background, is cached by OID and spreads across workers.

**`WorkspaceEdit`: every structural change is one planned, previewable transaction.** This covers move, rename, leaf ↔ folder page, duplicate, delete, reorder, asset insert, asset migration, draw.io conversion and `llms.txt` generation, and the fixes of Checks in pages that are not open in an editor: the `textEdits` request (FR-CHECK-08, FR-CHECK-09) carries text edits for several existing files, each in canonical offsets with the blob oid it was computed against (`expectOid`, `CONFLICT` when the file changed). The applier writes each file through its own encoding, so untouched bytes stay as they are, journals the change and computes the inverse for Undo; open editors get the edits through `openDocumentEdits`. Where only the two texts are known (a whole-file write, a reload, a change on disk), `diffTextEdits` turns them into one edit per changed region, narrowed to the changed characters (a Myers line diff; one hunk when more than 1,000 lines changed or the diff would cost too much), so editor selections and Checks problems between two changes keep their place.

```ts
type FileOp =
  | { op: 'mkdir'; path: RepoPath }
  | { op: 'move'; from: RepoPath; to: RepoPath; caseOnly: boolean; tracked: boolean }
  | { op: 'create'; path: RepoPath; bytes: Uint8Array; ifExists: 'fail' | 'reuseIfSameHash' }
  | { op: 'edit'; path: RepoPath; expect: Hash; edits: TextEdit[] }   // canonical-text offsets
  | { op: 'delete'; path: RepoPath; expect: Hash; tracked: boolean };
interface WorkspaceEdit {
  id: string; label: string; cause: 'move' | 'rename' | 'toFolderPage' | 'toLeafPage' | 'duplicate' | 'delete'
    | 'reorder' | 'assetInsert' | 'assetMigration' | 'drawioConvert' | 'llmsTxt';
  ops: FileOp[]; index: 'git-mv' | 'none';
  summary: { files: number; linksRewritten: number; assetsMoved: number }; warnings: string[];
}
```

Planners are pure functions, so they are easy to unit test (NFR-13). One applier then runs every edit:

1. **Preflight.** Check the expected hashes, target collisions (always case-insensitively, because clones travel between operating systems), `index.lock`, and in-progress merges or rebases.
2. **Journal.** Write a write-ahead journal in app data.
3. **Run the phases in order.**
   1. mkdir.
   2. Moves. Cycles and case-only renames go through temporary names.
   3. Creates.
   4. Edits, through the codec, with atomic writes.
   5. Deletes, to the OS trash on desktop.
4. **Update the index with `git mv` semantics.** A move keeps its OID, so status shows a clean 100% rename. Case-only directory renames rewrite the index paths explicitly, because `git mv Guides guides` fails on NTFS and a file-system-only rename leaves `git status` silently out of sync.
5. **Undo.** The applier computes an inverse edit.

The change set shows the result as, for example, "Moved *Deploy* · 12 links in 9 files".

**Watch pipeline (FR-REPO-09, FR-GIT-13).**
- Events are normalized to NFC and debounced: 100–150 ms trailing, 1 s maximum wait.
- **Echo suppression.** The applier registers `{ path, hash, expiresAt }` for its own writes, and a matching event is dropped.
- Events are classified as content, structure or git state.
- **Open files (D-36).** The worker reports `changed` (with the disk blob OID) or `deleted` for an open file. The session takes a change at once and marks what differs as "Changed outside GitEdit.md"; edits not yet written are combined with it (`@gitedit/diff` `mergeTexts`: git's line merge, then word by word inside conflicts), and where both changed the same words the session keeps the user's text, writes nothing and the page shows the Two versions window until the user chose (`resolveConflict`; a newer change at the chosen text asks again, [D-37](../decisions/D-37-two-versions-window.md)). Reloads caused by GitEdit's own git operations (`ctx.ownOperation()`, plus a short grace period) get no marks. The open diagram editor combines its changes not written yet with a change on disk shape by shape (`@gitedit/drawio` `mergeDiagrams`) and shows its own Two versions window where both changed the same shapes ([D-38](../decisions/D-38-two-versions-of-a-diagram.md)).
- **Storm mode.** More than about 200 events, or a HEAD change, triggers one reconciliation instead of many small updates.

**Drafts and user state (NFR-05, FR-TREE-13).**
- Drafts kept by earlier versions: under the app data folder on desktop (`drafts/<RepoId>/…`), in IndexedDB on web. Keyed by repo, path and base blob OID. Read-only since D-36 (listed, restored, discarded).
- The expand/collapse state lives in the same store.

**AI-readiness and quality.**
- **`llms.txt` (FR-AI-02)** is a deterministic `WorkspaceEdit`, written only when its content changed. `llms-full.txt` is an ecosystem convention, not part of the llmstxt.org spec.
- **Agent files (FR-AI-03)** are found anywhere in the repo: `**/AGENTS.md`, `**/CLAUDE.md`, `.cursor/rules/**`, `.github/copilot-instructions.md` and `GEMINI.md`.
- **Stale pages (FR-LINT-03)** use one `git log` pass, cached by HEAD.
- **Templates (FR-UX-02)** live in `templatesDir`, with logic-free placeholders such as `{{title}}`, `{{date}}` and `{{author}}`.

### 3.9 draw.io integration (D-17)

> The first version as built, and where it differs from this plan (one cold instance, overlay with a margin, new
> diagrams created on their first save, normalizer scope), is recorded in
> [D-27](../decisions/D-27-drawio-editor.md).

**Goal.** Diagram editing should feel like part of GitEdit and work reliably. It is bundled with the desktop app and works offline in both shells (FR-DIO-01 to FR-DIO-10).

This section is based on a dedicated deep-dive:
- the source of jgraph/drawio v31.5.3, drawio-desktop and vscode-drawio;
- licenses verified in the LICENSE files and their commit history;
- a survey of 13 open-source integrations and their issue trackers;
- embed experiments with headless Edge. The host page and draw.io ran on two origins, with a strict CSP and every request logged.

Electron itself and real Safari and Firefox were not tested; that is part of S-7.

#### Approach

**Build one iframe integration for both shells.**
- It consists of our own clean-room **`DrawioHost` / `DrawioClient`**, speaking draw.io's official JSON embed protocol (`embed=1&proto=json&configure=1`).
- The iframe loads a pinned, pruned copy of jgraph/drawio from an **isolated origin**: `gitedit-drawio://app/<version>/` on desktop, `https://drawio.<sandbox-domain>/<version>/` on web.
- **Its entry page is our own `gitedit.html`**, the same idea vscode-drawio uses. The page has no inline scripts. It presets URL parameters, neutralizes draw.io's URL globals, and loads a small feature-detected shim. The shim adds what the protocol lacks: live dark-mode switching, focus signals, and a guard against links that would navigate the frame away.
- The same bundle and entry page serve both shells. Only response headers differ, plus a service worker on web.

| Option | Verdict |
| --- | --- |
| **(a) iframe + JSON embed protocol + our entry page and shim** | **Choose.** It is the only option that is isolated, the same in both shells, and robust to draw.io's weekly releases. GitLab, BookStack, docToolchain and vscode-drawio all use a variant of it. |
| (b) Load draw.io's JS directly into our page or a shadow DOM | Reject. draw.io depends on hundreds of globals, document-level listeners and CSS appended to `body`. It cannot be unloaded, and it conflicts with our Trusted Types policy. Above all, it would run repo content in the privileged origin: jgraph published two stored-XSS advisories for crafted cell labels in 2026. |
| (c) A separate `WebContentsView` or `BrowserWindow` on desktop | Keep only as a fallback. It would get its own session, but our React popovers, dialogs and toasts cannot draw above it, bounds and focus need manual syncing, and desktop and web would diverge. |
| maxGraph (Apache-2.0) as a foundation | Not realistic. It is a graph library without draw.io's editor UI, sidebar, format panel or `mxfile` handling. |

#### What existing integrations teach us

| Integration | License (verified) | How it embeds | Lesson for GitEdit |
| --- | --- | --- | --- |
| hediet/vscode-drawio (9.5k★, now maintained by a draw.io co-founder) | **GPL-3.0**; study only | Loads the webapp into VS Code's isolated webview through a custom HTML template | Its entry-page trick, `passThroughKeys`, `suppressNewWindows` + the `openLink` event, and a daily update bot. Its old files show `host=`, `modified=` and `agent=` churn, which is what our normalizer avoids. |
| jgraph/drawio-desktop | **GPL-3.0-only since 2026-09-23** (v31.5.2+). Apache-2.0 through v31.4.5. Study only. | `file://` + preload + IPC; exports through an offscreen window | Good CSP baseline (no `unsafe-eval`, `wasm-unsafe-eval` for libavoid); blocks `will-navigate`; its own prune rules keep 87.9 MB |
| GitLab (MIT) | Reusable | iframe + JSON protocol; checks message source *and* origin; full-screen iframe hidden until loaded | A 4 s load timeout caused failures, so use generous timeouts and a warm instance. A 16 KB sniff window breaks large uncompressed SVGs (relevant only if GitLab support comes later). |
| BookStack (MIT) | Reusable | iframe + JSON protocol, self-host URL, CSP added automatically | Keeps a browser-side backup before saving, which we cover with recovery drafts |
| docToolchain IntelliJ plugin (Apache-2.0) | Kotlin reusable with notice; its HTML derives from GPL code | JCEF + custom scheme, bundled and pinned | Writing the file on every autosave caused problems, so save only on explicit Save (or opt-in autosave) |
| Obsidian "Diagrams" (MIT) | Reusable | `data:` iframe with `app.min.js` injected | Building its own SVG led to multi-page corruption: always use draw.io's own export |
| react-drawio (MIT) | Do not reuse the message handling | iframe | Accepts messages from any origin, matches with a substring check and posts to `'*'`: an anti-pattern |
| jgraph/drawio-nextcloud, Joplin, Logseq, mkdocs-drawio, docusaurus plugins | AGPL / MIT / mixed | iframe or `viewer` at build time | Mostly online-only. Reading the `mxfile` from a PNG `tEXt` chunk is a common, reliable pattern. |

#### Architecture

```text
DESKTOP (Electron)
renderer app://gitedit
 ├─ React: DrawioHost (instance pool) + DiagramOverlay (GitEdit header + iframe slot)
 ├─ <iframe src="gitedit-drawio://app/31.5.3/gitedit.html?…">   editor instance: warm, hidden (visibility:hidden + inert) when idle
 └─ <iframe …>                                                  render instance: hidden, lazy, disposed after 60 s idle
main
 ├─ protocol.handle('gitedit-drawio') → files from app.asar/drawio/<version>/, path allow-list, MIME by extension, CSP header;
 │  privileges { standard, secure, supportFetchAPI, codeCache } (no service workers, no bypassCSP, no CORS)
 ├─ session.webRequest: cancel any request whose frame origin is gitedit-drawio://app, unless it is gitedit-drawio:, data: or blob:
 ├─ will-frame-navigate: block navigation of draw.io frames; setWindowOpenHandler → deny
 └─ permission request/check handlers: deny the draw.io origin (clipboard-sanitized-write optional)
workspace worker: DrawioNormalizer (pure TS)      host process: atomic writeFile(…, { ifMtime })

WEB
gitedit.md tab → <iframe sandbox="allow-scripts allow-same-origin" allow="clipboard-write"
                         src="https://drawio.<sandbox>/31.5.3/gitedit.html?…">
drawio.<sandbox>: static, versioned, immutable paths; CSP + frame-ancestors https://gitedit.md, nosniff,
                  Referrer-Policy no-referrer; our own Workbox service worker, scope /31.5.3/
```

**Electron iframes cannot have their own session.** Sessions belong to a `webContents`, not to an iframe. Isolation therefore comes from four things:
- the cross-origin custom scheme, which should give the frame its own process (to be verified in S-7);
- the CSP set by the protocol handler;
- `webRequest` and permission filters keyed on the frame's origin;
- navigation blocking.

**URL parameters.**

```text
embed=1&proto=json&configure=1&lockdown=1&stealth=1&pwa=0&plugins=0&splash=0
&noSaveBtn=1&saveAndExit=0&noExitBtn=1&ui=simple&dark=0|1&lang=<ui locale>
```

- `noSaveBtn=1&saveAndExit=0&noExitBtn=1` removes all of draw.io's embed buttons, so GitEdit owns Save and Close (verified).
- `pwa=0` stops draw.io from registering its own service worker, which would try to precache files we pruned.
- The `configure` reply is:

  ```text
  { compressXml: false, suppressNewWindows: true, passThroughKeys: [...], settingsName: 'gitedit',
    hideMenuItems: [...], customFonts: [bundled] }
  ```

**Sandbox CSP.** draw.io worked under this policy in the experiment, with no `unsafe-eval`:

```text
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' data: blob:;
font-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; frame-src 'self';
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <app origin>
```

**The CSP is what actually enforces FR-DIO-08.** With `lockdown` and `stealth` set, draw.io still tried to load Google Fonts in the experiment, and `app.min.js` hard-codes endpoints for diagrams.net, Google, OpenAI and Pusher. The entry page also neutralizes these URL globals:
- `EXPORT_URL`, `DRAWIO_BASE_URL`, `DRAWIO_LIGHTBOX_URL`, `DRAWIO_VIEWER_URL`
- `VSS_CONVERT_URL`, `ICONSEARCH_PATH`, `ICON_SERVICE_PATH`
- `NOTIFICATIONS_URL`, `DRAWIO_LOG_URL`

Plugins and draw.io's AI features stay off.

```ts
type DiagramFormat = 'drawio' | 'drawio.svg' | 'drawio.png';

/** One iframe = one draw.io instance. */
interface DrawioClient {
  readonly state: 'booting' | 'idle' | 'loading' | 'ready' | 'crashed' | 'disposed';
  load(src: { xml: string } | { svg: string } | { png: Uint8Array }): Promise<{ xml: string; pages: number }>;
  getXml(): Promise<string>;                                   // export format 'xml': uncompressed, pretty
  selectPage(index: number): Promise<void>;                    // invokeAction nextPage / previousPage (verified)
  exportSvg(o: { theme: 'light' | 'auto'; border: number; embedImages: true; embedFonts: boolean }): Promise<string>;
  exportPng(o: { pageId: string; scale?: number; transparent?: boolean }): Promise<Uint8Array>;
  merge(xml: string): Promise<void>;                           // external change while open
  setDark(dark: boolean): void;                                // via the shim; falls back to reload
  reset(): Promise<void>;
  readonly onChange: Event<{ xml: string }>;                   // autosave events
  readonly onShortcut: Event<GitEditCommand>;                  // passThroughKeys
  readonly onOpenLink: Event<{ href: string; target?: string }>;
  readonly onFocus: Event<boolean>; readonly onCrash: Event<Error>;
  dispose(): void;
}
interface DrawioHost {
  warmUp(): void;                                              // on idle (desktop) / first hover (web), if the repo contains *.drawio*
  open(path: RepoPath): Promise<DiagramSession>;               // reuses the warm editor instance
  render(bytes: Bytes, o: { format: DiagramFormat; page?: number; theme: 'light' | 'dark' }): Promise<string>;
}
interface DiagramSession { writing: Observable<boolean>; flush(): Promise<void>; close(): Promise<void> } // D-36: written as the user edits, no Save
```

**Protocol rules.**
- **Outgoing messages** go to the explicit `targetOrigin` and carry our own `gitEditId`. draw.io echoes the whole request back in `message` on `export`, `merge`, `patch` and `getDiff`. We keep one request in flight per instance, with a 30 s timeout.
- **An incoming message is accepted only if all of these hold:**
  - `event.source === iframe.contentWindow`
  - `event.origin` equals the draw.io origin
  - the data is a string under 64 MB that parses as JSON and matches the schema for its event
  
  Unknown events are dropped.
- **draw.io's own `save` and `exit` events are only requests** for our Save or Close. Their payload is never written.
- **draw.io replies with `postMessage(…, '*')`,** so `frame-ancestors` is what stops other sites from framing it. That is also why this channel cannot be a MessageChannel, unlike the Mermaid renderer, which is our own code.

**Lifecycle.**

```text
Cold ─warmUp→ Booting ─init→ Idle (warm, hidden) ◄──────────── recycle after 50 loads, or after a crash ─┐
Booting ─15 s timeout / render-process-gone→ Crashed ─recreate→ Booting                                 │
Idle ─open(file)→ Loading ─load→ Written ─autosave, canonical(xml) ≠ file→ Pending (1 s debounce)
Pending ─1 s after the last autosave, Mod+S, Close, git operation, window close→ Writing:
        autosave XML → [render instance, own process: load → page → export] → normalize → validate → write(expectOid)
Writing ─ok→ Written (baseline := new) │ ─fail→ Pending + "Not saved." with Try again, file untouched
Written ─close→ Idle (reset)           │ Pending ─close→ capture, close at once, write after (failure: "Open again")
File changed on disk → merge (a pending change gives way) + note "Reloaded: changed outside GitEdit.md"
File deleted on disk → writes stop, "Deleted outside GitEdit.md" with Put it back
```

As built (D-36, superseding the Save / Dirty / draft states of the first plan): one write at a time; a change made
during a write is written next; a new diagram is created by its first write. The open editor is asked for nothing while
the user draws: the image comes from the hidden render instance at `gitedit-drawio://render/<version>/` (its own
process on the desktop), byte for byte what the editor's export at 100 % gave.

*Measured* in headless Edge: opening a diagram in the warm instance takes **45–65 ms**; a cold boot takes 1.7–2.9 s. No drafts are written (D-36); diagram drafts of earlier versions (`{ path, baseOid, xml, t }`) are only listed, restored and discarded (NFR-05).

#### UX inside GitEdit

- **Placement.** "Edit diagram" (in Read or WYSIWYG mode, the tree, or the slash menu) opens a **full-window overlay** (`role="dialog"`, `aria-modal`, rest of the app `inert`).
  - A 40 px GitEdit header holds the breadcrumb (page › `diagrams/overview.drawio.svg`), the write state ("Saved to working tree", "Not saved."), an export-page indicator, **Close**, and an overflow menu (Open as tab, Export PNG copy, Diagram settings). There is no Save (D-36).
  - Below it, draw.io runs with `ui=simple`: shape sidebar and format panel, no menus that duplicate GitEdit. `min` is available as a setting (Q-35).
  - Inline editing inside the page is out of scope for v1.
- **Start-up.**
  - Warm up the editor instance on idle (desktop) or on the first hover or focus of an edit action (web), when the repo contains diagrams.
    As built ([D-30](../decisions/D-30-warm-diagram-editor.md)): `DrawioEditorPool` keeps the instance between opens (moved with `Element.moveBefore()`); the preload is the user setting `diagramEditorPreload` (default on). It boots on idle only where the editor's frame runs in a process of its own (`DiagramService.editorIsolated`: the desktop's `gitedit-drawio://` frames); dev:web serves draw.io on the app's origin, where a boot on idle blocked the page's main thread and held typing for 1.2–1.8 s, so there it warms up on the first hover or focus of an "Edit diagram" action (`useWarmDiagramEditor`: diagram viewer, diagram screen, tree context menu; not yet the page editor's diagram).
  - The warm iframe stays laid out at overlay size with `visibility:hidden`, never `display:none`, so draw.io does not measure 0×0.
  - Our own skeleton shows until `load` completes.
- **Keyboard.**
  - `passThroughKeys` hands these to GitEdit (verified cross-origin): Ctrl/Cmd+S (write now), Ctrl/Cmd+W (close, after the last write), Ctrl/Cmd+P and Ctrl/Cmd+Shift+P (quick open and the palette), and F6 (move focus between header and canvas).
  - Esc, undo/redo, arrows, Tab and Enter stay with draw.io. Diagram undo is separate from Markdown undo.
- **Focus.** Focus moves into the iframe on open and returns to the invoking element on close (React Aria `FocusScope restoreFocus`). The shim reports focus and blur.
- **Theme.** The setting "Diagram editor appearance: Follow app / Light / Dark" is switched live through the shim (Q-36).
  As built: the editor follows the app's theme at once (`DrawioEditorPool.setDark`, the shim's `theme` request, draw.io's
  `EditorUi.setDarkMode`), keeping the diagram, its undo history and the open page; where draw.io cannot switch, the
  theme applies on the next open.
  - `dark=auto` is not enough, because `prefers-color-scheme` inside a cross-origin iframe follows the OS, not our app.
  - **Exports never depend on the UI theme.** The SVG export theme comes from repo config.
- **Writing (D-36, Q-39).** A change is pending while the canonical XML differs from the file; draw.io's `modified` flag is not used. It is written 1 s after draw.io's last `autosave` event, from that event's XML, and at once on Ctrl/Cmd+S, before git operations and before the window closes (`diagrams.registerWriter`); Close, Escape and Mod+W close at once and the write finishes after; nothing asks.
- **Links in diagrams.**
  - Relative `.md` links are resolved against the diagram's folder and open in-app, after the last write.
  - `https:` links go through `OpenExternal`.
  - Anything else is ignored, and the frame can never navigate away.
  - Links in an SVG shown via `<img>` are not clickable on GitHub. This is documented.
- **Images.** Pasted and dropped images are embedded as data URIs, which is required for GitHub rendering and offline use. Diagrams over 1 MB get a warning (FR-ASSET-06). Remote image URLs are blocked by CSP (Q-38). "Insert image from repo" is a later shim feature.
- **Clipboard.** Keyboard copy and paste work without permissions. Only `allow="clipboard-write"` is granted. Menu-driven paste and "Copy as image" would need `clipboard-read` and are optional.
- **Offline.** Math labels (MathJax), all shape libraries, templates and draw.io's default font are bundled. Fonts picked from Google Fonts fall back to other fonts.
- **Accessibility (NFR-11).** GitEdit's chrome meets WCAG 2.2 AA. The draw.io canvas itself cannot be guaranteed, which is documented. The keyboard fallback is Extras › Edit Diagram XML, and alt text is prompted for on insert (FR-ASSET-04).

#### Deterministic output (`DrawioNormalizer`)

Diagram files are reviewed in git, so saves must be stable and minimal, in the same spirit as FR-EDIT-02. draw.io's own output is not stable (*measured* on v31.5.3):

- Every `xmlsvg` export gets a new random `id="ge-svg-…"`, and the adaptive-colour `<style>` rule references it.
- `dx`/`dy` follow the viewport size, and `host` becomes the current hostname.
- `xmlsvg` always compresses the embedded pages, even with `compressXml:false`. The SVG body is a single line.
- Visiting a page re-encodes it. Attributes come out sorted and default `mxGraphModel` attributes are added. Once canonical, round trips are stable.
- `xmlpng` writes a `tEXt` chunk named `mxfile` with URI-encoded, uncompressed, pretty XML. It was byte-identical across exports.
- Upstream has declined deterministic SVG output, so we normalize ourselves.

**Normalizer rules**, applied on every write, in the workspace worker:

1. **Skip no-op saves.** Canonicalize both sides:
   - parse and decompress the pages;
   - sort attributes;
   - ignore `host`, `pages`, `dx`, `dy`, `modified`, `agent`, `etag`, `version`, `type`, `userAgent` and `editor`;
   - ignore attributes that draw.io leaves out at their default value (`mxGeometry` `x`, `y`, `width`, `height` and `relative` of `0`, `mxPoint` `x` and `y` of `0`), so a file written elsewhere with `y="0"` equals draw.io's copy of it;
   - normalize whitespace.
   
   If the result equals the baseline, **write nothing**. That also means no churn after a draw.io upgrade.
2. **Volatile attributes.** Keep the baseline's `host`, `dx` and `dy`. New files get `host="GitEdit"` and no `dx`/`dy`. Keep `mxfile@scale` and `@border`, which carry export settings.
3. **`.drawio`.** Write draw.io's pretty XML, but **splice the original text back in for pages that are semantically unchanged**, and later for unchanged cells. This is the Markdown printer's idea applied to XML: legacy files change only where they were edited. Line endings, BOM and final newline go through `@gitedit/text`.
4. **`.drawio.svg`.**
   - Take the `xmlsvg` export with an explicit `theme`, `border`, `embedImages:true` and `embedFonts`.
   - Replace the random id with the baseline's id, or with `ge-svg-` plus a hash of the path for new files.
   - Replace `content` with the normalized `mxfile`. That is uncompressed pretty XML by default, with newlines as `&#10;` (verified to reload). If the file was compressed before, it stays compressed (Q-37).
   - Keep the baseline's XML declaration and DOCTYPE, or their absence.
5. **`.drawio.png`.**
   - Export `xmlpng` with `pageId`.
   - **Validate before writing:**
     - reject draw.io's 1×1 blank image;
     - check the image dimensions against the expected bounds × scale, because images above 64 MP are silently downscaled.
       As built (B6): draw.io lowers the scale itself (`maxCanvasExportArea`, 64 MP, and 16,384 px per side) and
       reports the scale it used in the export's answer; a lower scale, or an image as long as the side limit, makes
       the editor warn "Image made smaller" (`pngExportDownscaled`);
     - check that the `tEXt` payload decodes to our XML.
   - Rewrite the `tEXt` payload with the normalized XML and fix the CRC. The image data is not recompressed.
   - Pixel data varies with machine and fonts, so PNG diffs are for visual review only (FR-DIFF-09).
6. **Export page** is `diagrams.exportPage` (default 0, the same as draw.io desktop, FR-DIO-07), unless the user
   setting `diagramImagePage` is `current` (the page open when saving). As built (D-27):
   - For PNG, the export passes `pageId` (or `currentPage`); draw.io draws any other page than the open one in a
     temporary graph, so the visible page never changes.
   - For SVG, draw.io's `xmlsvg` export always shows the open page; our shim gives it the same `pageId` /
     `currentPage` fields with the same temporary-graph technique (the plan's render instance with `nextPage` k times
     is not needed).
   - If the editor is already on page k, it exports directly.
   - A file can choose its own page (F22, [D-54](../decisions/D-54-diagram-image-page.md)): the editor's "Image shows"
     menu stores `gitedit-image-page="<page id>"` on `mxfile`, which wins over both settings. draw.io drops the
     attribute; the normalizer keeps it from the baseline, outside the canonical form.
   - Export options from the repo config (FR-DIO-09): `diagrams.transparent` (no background), `diagrams.svgTheme`
     (`light`, `dark`, or `auto` for draw.io's adaptive colours; PNGs stay light) and `diagrams.border` (px), applied
     to every image GitEdit.md stores (writes, conversions, the agent's edits), never to previews in the app.
7. **Pin draw.io per GitEdit release,** and never re-export files that were not edited.
8. **Git helper.** `gitedit drawio textconv` prints the canonical, decompressed XML, so the `content` attribute becomes diffable in plain git. The suggested `.gitattributes` is:

   ```text
   *.drawio diff=drawio
   *.drawio.svg diff=drawio
   *.drawio.png binary diff=drawio
   ```

   The rendered diff (FR-DIO-10) uses the same canonical XML to list changed pages.

#### Bundling and updates

| Profile (v31.5.3, *measured*) | Files | Raw | Compressed |
| --- | --- | --- | --- |
| Full webapp | 3,411 | 154.9 MB | — |
| drawio-desktop's own prune rules | 2,843 | 87.9 MB | — |
| **GitEdit prune** | **2,773** | **54.3 MB** | 25.2 MB brotli; **~23 MB** in the installer (solid xz) |
| Web: precached eagerly | 239 | 29.3 MB | 10.3 MB brotli |
| Web: fetched and cached lazily | 2,534 | 25.0 MB | shape images, templates, sidebar previews, 57 non-English languages |

**What gets pruned**, all with no feature loss: in the experiment, load and export needed none of these files.

| Pruned | Size | Why it can go |
| --- | --- | --- |
| `integrate.min.js` | 22.7 MB | Atlassian bundle |
| `stencils/**/*.xml` | 43.3 MB | Already inside `stencils.min.js` |
| `WEB-INF/` | 4.9 MB | Java servlets; also the source of past SSRF advisories |
| Unminified sources (`js/diagramly/`, `js/grapheditor/`, `mxgraph/src/`) | 16.4 MB | Not needed at runtime |
| `shapes/` | 2.4 MB | Already bundled into a minified file |
| Viewer bundles | 7.0 MB | Not used |
| Other | — | Source maps, `connect/`, `plugins/`, cloud and realtime libraries (Dropbox, OneDrive, simple-peer, jQuery), standalone copies of libraries already concatenated elsewhere, integration HTML pages, and draw.io's own service worker |

**Largest parts that remain:**
- `app.min.js` 9.8 MB
- `stencils.min.js` 7.7 MB
- `resources` 7.1 MB
- images 13.2 MB
- `templates` 5.1 MB
- `extensions.min.js` 3.9 MB
- `math4` 3.3 MB

Optional further prunes would break features: languages (7 MB), templates (5 MB) and math (3 MB). They are not recommended (Q-40).

**Delivery.**
- **Desktop:** inside `app.asar` (section 3.1), served through `protocol.handle` with `codeCache` enabled for faster second starts.
- **Web:** the same directory under `/31.5.3/` with `Cache-Control: immutable`, plus our own Workbox service worker. draw.io's own worker precaches Jira and Confluence pages and breaks with pruning.
  - Precache after the first diagram use (Q-32).
  - A "Make diagrams available offline" option fetches the lazy 25 MB.
- **The build fetches the pinned tag,** runs the prune script and checks the result against a committed SHA-256 manifest and a size budget. The webapp itself is not committed to our repo.

**Updates.**
- A daily bot checks jgraph/drawio releases and opens a PR.
- We merge at most monthly, with a **security fast path**. jgraph published about 16 advisories between April and September 2026, and releases 1–2 versions per week (Q-41).
- Avoid versions 24.8.6 to 25.x, which carried a modified license.

**CI gates for every draw.io update:**
1. Embed-protocol contract tests: `configure`, `init`, `load`, `autosave`, `export` in every format, `shortcut`, `openLink`, `nextPage`, `merge`.
2. Golden normalizer tests: fixtures stay byte-identical, and a no-op save writes nothing.
3. A network-deny test that fails on any request to another origin.
4. The blank-PNG guard.
5. A shim-compatibility test.
6. A scripted tour of every sidebar library, the templates dialog, math labels and all export formats, which fails on any 404.

#### Known bugs and mitigations

| Bug | Cause | Mitigation |
| --- | --- | --- |
| Silent blank PNG | draw.io returns a 1×1 blank image when canvas export is unavailable. Its capability probe is asynchronous and rasterizes a `data:` SVG, so a CSP without `img-src data:`, an early export, or CORS-blocked images cause it | Allow `data:`/`blob:` images; wait for `init` plus the probe and retry; validate dimensions; never overwrite with a blank; embed images as data URIs |
| Large PNGs silently downscaled | Canvas limit of 64 MP / 16,384 px per side | Compare the result with the expected size and warn |
| Wrong page exported | `xmlsvg` renders the current page, `xmlpng` the first | Render instance with `nextPage`; `pageId`; tell users that GitHub shows one page |
| Noisy diffs | Random SVG id, `dx`/`dy`/`host` churn, compressed SVG payload, re-encoding on page visit | `DrawioNormalizer`; accept a one-time diff on legacy files |
| Adaptive SVGs appear dark on GitHub | `light-dark()` colours are the default since v26; a dark UI also exports `theme:'auto'` | Explicit export theme from repo config (Q-36) |
| Missing fonts in SVG | `foreignObject` labels; Google Fonts fetched at runtime | CSP blocks the fetch; bundled `customFonts`; `embedFonts` |
| PNG metadata variants | `zTXt` raw vs zlib; image optimizers stripping `tEXt` | The reader accepts `tEXt`, `zTXt` and `iTXt`; mark `*.drawio.png` binary; lint "diagram data missing" |
| Large diagrams are slow | *Measured:* 3,000 shapes take ~8 s to load; SVG export 1.8 s / 6.9 MB; 142 MB heap. Out-of-memory near 10 MB files | Size warnings, timeouts, progress indicator, instance recycling |
| Cold boot on every open | Reloading the iframe costs 1.7–2.9 s | Warm instance reused through `load`; recycle after 50 loads |
| Host shortcuts swallowed; paste fails in nested frames | draw.io consumes shortcuts; nested iframes on macOS | `passThroughKeys` (verified); exactly one iframe level |
| Frame navigates away | `openLink` with `_self` sets `window.location` | `suppressNewWindows` + `openLink` event; `will-frame-navigate`; shim guard |
| Save or sync loss | Editor and host drift apart | Drafts, explicit export on save, `ifMtime` writes, round-trip check of the embedded XML |
| XSS via labels; CSS exfiltration | 2026 advisories (GHSA-fqhg-287p-c6vf, GHSA-c76x-r78m-phwx, GHSA-34m6-jq4j-m83m) | Isolated origin, CSP without inline scripts, security fast path for updates |

#### Licensing and trademark

**Licenses.**
- **jgraph/drawio is Apache-2.0,** and we vendor it unmodified apart from pruning.
- **drawio-desktop, docker-drawio and vscode-drawio are GPL-3.0 today,** so our integration stays clean-room. We study them, but copy no code.
  - drawio-desktop was Apache-2.0 through v31.4.5 and became GPL-3.0-only on 2026-09-23.
  - docker-drawio was Apache-2.0 from May 2025 to 2026-09-22.
- GitLab's and BookStack's MIT code may be reused with attribution.

**What we ship.** There is no NOTICE file upstream. Instead we ship:
- the Apache-2.0 license;
- the LGPL-2.1 text and a source link for `libavoid-js`, which is concatenated into `extensions.min.js`;
- CC BY 4.0 attribution for `templates/`;
- the stencil and icon terms from `stencils/LICENSE` and `img/LICENSE`, which forbid use in Atlassian products;
- notices for DOMPurify, pako, JSZip (MIT option), Mermaid and MathJax.

**Trademark.** "draw.io" is an EU trademark (#018062448), and the README requires prior written permission for its use. We use the name only descriptively ("edit draw.io diagrams"): no logo, no suggestion of affiliation, and no draw.io-named features. We propose asking jgraph for permission, and for small upstream embed features that would shrink the shim: a `setDarkMode` action and page selection for `xmlsvg` (Q-42).

### 3.10 Web backend, auth and hosting (D-14, D-15)

> **Amended by [D-60](../decisions/D-60-web-git-through-encrypted-relay.md).** The web app reaches git hosts through our encrypted relay (`apps/relay`) with TLS running in the browser (`packages/tls`, rustls in WebAssembly), and signs in with the device flow through that relay. The token exchange below is not built; the git proxy is the fallback if the relay fails in practice.

**The GitHub App.**
- Permissions: Contents RW, Pull requests RW, Metadata R, Checks R, Commit statuses R.
- Settings: expiring user tokens (8 h access, 6 months refresh), Device Flow enabled, user authorization requested during installation.
- No webhooks and no private key, since we never use installation tokens.
- A classic OAuth App remains only as a configuration option for self-hosters.

**Why a server function is needed at all.** GitHub added PKCE in July 2025, but it still requires the client secret, and its token endpoint has no CORS. GitHub's "SPA support" roadmap item is paused.

**Web sign-in**

```text
SPA: state + verifier -> sessionStorage; challenge = S256(verifier)
SPA -> github.com/login/oauth/authorize?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256
github.com -> consent + repo install picker -> 302 /auth/callback?code&state   (SPA checks state)
SPA -> POST /api/auth/github/token {code, code_verifier, redirect_uri}
Worker: requires Sec-Fetch-Site=same-origin, redirect_uri == config, rate limit ok; never logs
Worker -> github.com/login/oauth/access_token {client_id, client_secret, code, code_verifier}
       <- {access_token (8 h), refresh_token (6 months)}   (refresh token optionally sealed with a Worker key, Q-22)
SPA: encrypt -> IndexedDB; hand the access token to the repo worker only
Refresh ~5 min before expiry through the same endpoint (grant_type=refresh_token)
```

**Desktop sign-in: device flow, no server, no secret**

```text
main -> github.com/login/device/code {client_id} -> {device_code, user_code, verification_uri, interval}
UI: show user_code (copied to the clipboard), open github.com/login/device in the system browser
main polls /login/oauth/access_token (device_code grant), honouring interval and slow_down
-> tokens -> safeStorage; refresh uses {client_id, grant_type=refresh_token}, which needs no secret for device-flow tokens
Git operations get the token through the askpass bridge; API calls run in the host. The renderer never receives it.
```

A loopback redirect with PKCE would give a nicer experience. But GitHub requires the client secret for it, which we cannot ship in an app whose source is public, so it waits until GitHub supports public clients.

**Both shells accept personal access tokens.** On desktop, the system git credential helpers keep working as well (FR-GIT-15).

**Web token storage: the honest threat model (NFR-07)**

| Measure | Protects against | Does not protect against |
| --- | --- | --- |
| Non-extractable AES-GCM key in IndexedDB, with the token stored encrypted | Tokens found by grepping profile files; naive "dump storage" scripts | **XSS** (same-origin script can call decrypt); a copied browser profile; malicious extensions |
| Token held only inside the repo worker | An XSS payload trying to copy the token out for later use | A live XSS asking the worker to push or open a PR while the tab is open |
| 8-hour access tokens | The value of a stolen access token | A stolen refresh token |

The real defence is preventing XSS: strict CSP, Trusted Types and sanitizing. Storage encryption is hygiene, not a security boundary.

**Git proxy.** Our own handler of about 150 lines, instead of `@isomorphic-git/cors-proxy`, which has no host allow-list, defaults to `*` CORS and has no LFS support. *Tested:* a prototype cloned a repo through isomorphic-git in about 1.1 s and returned 403 for foreign hosts, paths and origins.

```text
repo worker: isomorphic-git { corsProxy: 'https://gitedit.md/git', onAuth: () => ({ username: 'x-access-token', password }) }
 -> GET/POST /git/github.com/<owner>/<repo>.git/{info/refs | git-upload-pack | git-receive-pack | info/lfs/objects/batch}
Worker checks: same origin; host on the allow-list (github.com + configured GHES); method, path and content type allowed;
               per-IP rate limit
 -> fetch upstream, forwarding Authorization, Git-Protocol, Accept, Content-Type; redirect: manual
 <- request and response bodies streamed, never buffered; no header or URL logging; Workers invocation logs off
```

- **Same origin, so no CORS headers at all.** Other websites cannot use the proxy from a browser, and the CSP stays simple.
- **REST calls** (repos, PRs, installations) go straight to `api.github.com`.
- **LFS** object hosts still have to be probed (S-5).

**Hosting.**
- Cloudflare Workers with Static Assets serves the SPA/PWA and both routes on gitedit.md, on Workers Paid ($5/month) for CPU headroom. *Superseded in part by [D-22](../decisions/D-22-docker-hosting.md): backends and websites are hosted as Docker images; Workers is an optional target.*
- The sandbox domain has `drawio.` and `render.` subdomains.
- For self-hosting, the same handler ships as a Docker image and as a single binary. The GHES host allow-list, client ID and secret come from environment variables (Q-25).

**Rejected hosting and proxy options:**
- The public `cors.isomorphic-git.org`: tokens would go to a third party.
- Vercel: 4.5 MB request-body cap, which breaks pushes.
- Netlify: 6 MB buffered payloads.
- Cloudflare Pages: in maintenance mode.
- Deno Deploy: a viable alternative.

### 3.11 Security model (NFR-07, NFR-08)

**Content Security Policy (web).**

```text
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline';
img-src 'self' blob: data: https:;
connect-src 'self' https://api.github.com; frame-src https://drawio.<sandbox> https://render.<sandbox>;
worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none';
require-trusted-types-for 'script'
```

- **Styles.** `style-src 'unsafe-inline'` is a documented concession. KaTeX and Shiki emit style attributes, and Mermaid SVG carries `<style>`.
- **WASM.** `'wasm-unsafe-eval'` is needed for sqlite-wasm and jSquash.
- **No `unsafe-eval` anywhere.** That is why Ajv is precompiled and why Shiki uses its JavaScript regex engine.
- **Images.** `img-src` allows `https:` images (GitHub avatars among them) whatever the "Images from other websites" setting (Q-28), so switching it needs no reload. "Click to load" is enforced above the CSP: the pipeline never writes a remote URL into `src` and the DOM commit and the editor's image node view give an image its URL only when the user pressed its placeholder (section 3.5). Mermaid SVG, which ends up in the app's document, has every remote reference removed, whatever the setting. Main's request filter is the network-level backstop for Click to load (B7, `@gitedit/platform-electron/main` `createRemoteImageBackstop`): every window sends the setting (`MainApi.setRemoteImageMode`) and the images the user loaded (`allowRemoteImages`, sent by the app's gate before the image gets its URL). With Click to load, an `https:` image of the app's own frames goes through only from a host the user loaded an image from (hosts, because a pressed image's `srcset` and `<picture>` sources on that host load with it), or as a redirect of an allowed request; any other one waits for the app's word (the mode at start-up, an `allow` that its request overtook) and is cancelled after 3 s. Images an AI edit added (FR-AI-13) are held by the renderer only; with Load, main lets every `https:` image through.
- **Desktop.** The Electron policy on `app://` is equivalent, with the custom schemes in place of the sandbox hosts (`img-src` also allows `gitedit-asset:`). Main's network filter on the renderer session (`restrictNetwork`) additionally lets nothing leave the app except `https:` images, so a plain `http:` image never loads on desktop, even after its placeholder is pressed.

**Sandboxes (D-16).**
- **Web: a separate registrable domain** (placeholder `gitedit-usercontent.net`), loaded with `sandbox="allow-scripts allow-same-origin"`. That combination is safe here because the frame is cross-site.
- This gives process isolation per site and partitioned storage. It also keeps a working service worker for offline use, which an opaque-origin `sandbox` iframe cannot have.
- **Desktop:** cross-origin custom schemes (`gitedit-drawio://`, `gitedit-render://` for the Mermaid sandbox and the
  Word and PowerPoint viewer, D-40) with no preload and no IPC.
  - The protocol handler sets their CSP.
  - `webRequest` and permission filters keyed on the frame's origin block the network.
  - `will-frame-navigate` prevents navigation.
  - Electron iframes cannot have their own session (section 3.9).
- **Messages.** Every message is checked for source window and origin and validated against a schema.
  - The Mermaid renderer is our own code, so it talks over a MessageChannel.
  - draw.io uses `window.postMessage` and replies to `'*'`, so its frame is protected by `frame-ancestors` (section 3.9).

**Sanitizing.** `hast-util-sanitize` with the GitHub schema inside the pipeline, and DOMPurify for Mermaid SVG and raw HTML blocks. HTML reaches the DOM only through one Trusted Types policy.

**Renderer containment for repository folders (desktop).** The host opens, initializes and clones only into folders the main process granted: results of its own folder dialogs, launch paths, its own recent list, or a path the user confirmed in a native message box. A compromised renderer therefore cannot open or create a repository at an arbitrary path (such as the home folder) and write files there.

**Programs and files the renderer cannot name (desktop).**
- *The git program.* Only a file picked in main's native dialog (`MainApi.chooseGitProgram`) reaches the host, on main's own connection (`HostMainApi.setGitProgram`; a renderer calling it gets `PERMISSION_DENIED`), and the host keeps it only when it is named `git.exe` / `git`, runs as git and is new enough (section 3.7). It lives in the host's private store `<userData>/host-data` (key `git-program`), a second key-value store next to `app-data` that no HostApi call reads or writes, not even through `appDataSet` with a `../` key. The renderer's app data is never read for it: the `settings.gitPath` of earlier builds is ignored, never run.
- *Opening the checks files (Settings > Checks "Open file").* The renderer names one of two fixed files (`MainApi.openRepositoryFile('.gitedit/checks.json' | '.gitedit/dictionary.txt')`). Main builds the path from the window's trusted repository root, checks every step with `lstat` (no link or junction, a plain file, its real path inside the repository) and hands it to `shell.openPath`, so the OS opens it with the app registered for `.json` or `.txt`; a repository cannot make the app start a program.

**Token handling.**
- Desktop: tokens live only in the main and host processes.
- Web: only in the repo worker.
- Never in URLs, logs, `.git/config` or service-worker caches.

**Untrusted repositories.**
- The app never runs repo content itself: no JavaScript front matter, no JavaScript lint configs, no template scripts.
- `.gitedit/checks.json` and `.gitedit/dictionary.txt` are data only (FR-CHECK-19). `checks.json` is read by our own JSON(C) parser and validator, without eval (Ajv's runtime compiler is ruled out by the CSP). Terminology entries are literal words and ignored paths are globs, never regular expressions from the repository. No regular expression is made of either:
  - **Globs** (`checks.json` and `include` and `exclude` of `config.yml`) are matched by our own matcher (`compileGlob`, `compileGlobs` in `@gitedit/platform`). picomatch turned a glob into a regular expression, and no list of shapes to refuse kept up with it: a glob ending in four backslashes never finished compiling, and `'++?'.repeat(8)` backtracked for seconds. The matcher reads a glob into steps (a character, a set, `*`, `**`, the forks of `{}`) and walks all of them over the path at once, so one path costs at most the length of the glob times the length of the path, whatever the glob looks like; nothing is refused for its shape and `{}` is never expanded. Punctuation that picomatch read as a regular expression or an extglob stands for itself; `globWarning` gives the sentence the settings show for round brackets written as a group (it names `{a,b}`) and for a `\` before a letter or a digit. Two limits bound a file's globs: a glob of more than 1,024 characters (`MAX_GLOB_LENGTH`) and, per file, the patterns after the first 16,384 characters of patterns (`MAX_GLOB_CHARACTERS`; entries without a wildcard are one lookup in a set and do not count) only match the path written exactly like them, with a warning. Measured at the limit: about 5 ms for a path of 60 characters against 16,384 characters of the slowest patterns.
  - **Lists** have limits, because every entry is looked at for every page or file: 10,000 `ignore` entries, 1,000 `overrides` with 100 `files` each, 2,000 `terminology` entries with 100 `avoid` spellings of up to 100 characters (`MAX_IGNORE_ENTRIES` and the constants next to it in `@gitedit/checks`); 1,000 entries for each list of `config.yml` (`MAX_CONFIG_LIST_ENTRIES`). An entry counts by its place in the list. What is over a limit is left out with a warning at the first entry left out. The globs of a `checks.json` are compiled once for the parsed config (a `WeakMap`; the config object is immutable and replaced on every change), not per page.
  - **Terminology** is found by one walk over the text (`findTerms` in `rules/spelling.ts`): the spellings of a config are sorted once, and at each place a spelling may begin they are narrowed down character by character with a binary search. One regular expression per spelling took 43 s to compile for a megabyte of them and ran each over every page.
  - **`.gitedit/config.yml`** is used up to a megabyte (`MAX_CONFIG_FILE_BYTES`; read with `readMany` and `maxBytes`, so no host hands over more; a larger file gives the defaults and an `error` diagnostic, and the hosts do not read it to look for `spaces:` either). It is parsed by `yaml` in time that grows with the file and not faster (`config/yaml.ts`, over the reader of `@gitedit/markdown` described under "Front matter" below): the parser's own check for a key written twice compares every key with all keys before it, so it is off and done here with one index per mapping; the lines of diagnostics are found through that index; and a file with more than 100 aliases is an error, because turning an alias into a value looks through every anchor. For the texts measured, a megabyte takes between 0.5 s and 11 s to parse and up to 1.1 GB of memory, depending on what it is made of, with mistakes or without: the reader ends at the mistake after the hundredth (R3-16, under "Front matter" below; the library made an error object for each mistake, 13 s and more than 2 GB for a megabyte of them) and where the `%TAG` and `%YAML` lines before the document have more than 1,024 characters together, or a million when counted once for the document and once for every tag in it (R3-17, there too). Its errors become diagnostics (`MAX_CONFIG_YAML_ERRORS`), as do a hundred YAML warnings and one that says there are more; of the notes about keys that no setting has, which a megabyte holds a hundred thousand of, the first 100 are said and one more counts the rest (`MAX_CONFIG_NOTES`). A diagnostic is bounded in length too: its message quotes the first 80 characters of a value and names a list or a mapping by what it is (`MAX_CONFIG_QUOTED`), and a line of the YAML reader and a pointer have at most 200 characters (`MAX_CONFIG_SAID`); a message quoted a value whole before, and a megabyte text named as the root of 99 spaces (aliases) gave diagnostics of 583 MB, which go to the window with the config.
  - **The start of every page** is read when a repository opens: the page tree takes the front matter and the first heading from the first 64 KB of each page (`tree/meta.ts` in `@gitedit/workspace`, over the front matter and title scanners of `@gitedit/markdown`). What one page can cost there is bounded (R3-14):
    - *Lines.* No line goes through a regular expression of ours that takes the square of its length. `/[ \t]+$/` and the heading expressions with a lazy `(.*?)` walked from every space of a run to its end: a value or a heading of 64,000 spaces between two letters took 1.6 to 3.4 s. Values are trimmed and headings, their closing `#`, comments and the start of a code fence are read by loops that give what the expressions gave for every line.
    - *Titles.* A heading becomes a title through the Markdown parser, whose time for one run of inline text grows with the square of its length for some texts. The tree hands it at most 256 characters of a heading (`MAX_TITLE_SOURCE`) and shows `…` when text was left out. A longer heading is shortened first (`shortenTitleSource`, one pass): the address of a link or image becomes `#` and HTML tags become `<b>`, because addresses are what makes a real heading long (a README's first heading with three badges) and no title shows them; a cut in the source text showed Markdown source as the title of such a page. The pass decides what is a link, HTML or a code span by the parser's rules and in its order, keeps a link or tag as written where a short one would change what the parser gave up before it (and the rest of the heading behind a web address written out with a `[`, `]`, backtick or backslash in it, and from a `$` on that may open math, which is one with another `$` behind it), so the parser reads in the shortened heading what it reads in the heading (a property test holds the two against each other). And it asks the parser about at most 32 headings of one page (`MAX_PARSED_HEADINGS`; a page of 10,000 headings of markup alone took half a second), stripping the markup of later ones itself. `extractTitle` on a whole text is not bounded this way: it parses the text before the heading, as the full parse does.
    - *Front matter.* Every YAML text of a repository (a page's front matter in the tree, the editor and the full parse, a YAML example in a page for the checks, `.gitedit/config.yml`) is read by one reader, `src/yaml.ts` in `@gitedit/markdown`: the `yaml` library with its own check for a key written twice off, because that check compares every key with all keys before it (30,000 keys: 7 s; the 12,000 short keys that fit into the tree's 64 KB: a second per page), and the same check made in one walk with an index per mapping, with the library's error. A text with more than 100 aliases is refused (turning it into values walks every anchor and alias for every alias); a YAML example is never turned into values and may have any number. Three more things in the library took more than the length of a text, and the reader does them itself or turns them off. The library's guard against aliases that multiply (`maxAliasCount`) walks the whole document for every alias inside an anchored value (100 aliases, half of them inside 50 nested anchored sequences: 6 s for 64 KB): values are made with the guard off, after the same count in one walk (`valueProblem`; a property test holds it against the library's), which also refuses an alias inside the value it stands for (`a: &a [*a]`: the library hands out a value that contains itself). The tags `!!omap`, `!!set` and `!!pairs` are resolved in every schema, `!!omap` by holding every key against all before it, and a `%YAML 1.1` line selects the schema with merge keys: every text is read as plain YAML 1.2 (`REPOSITORY_YAML`: the `core` schema, known tags off), so such a tag is a warning and its value the sequence or mapping as written. And at most 100 error objects are made for keys written twice. Two more limits come from what the library does with nesting. A key that is itself a mapping or a sequence is printed as YAML text to become a property name, again for every such key inside it and with a list of every anchor before it (keys inside keys 300 deep, 600 characters: 2 s; a quarter megabyte of `&a [b]: 1` lines: 3 s): when values are made, such a key may have 4 levels of mappings and sequences (`MAX_YAML_KEY_LEVELS`) and 100 anchors before it. And the library calls itself for every mapping or sequence inside another, in its token parser and in its composer, so thousands of levels (2 KB of `[`) use up the stack and can end the process in Node without an exception: a text may have 64 levels (`MAX_YAML_DEPTH`), counted on the tokens, which the reader makes with the library's lexer (a loop) and its token parser fed token by token and stopped before it holds more open; a deeper text gets an empty document with one `RESOURCE_EXHAUSTION` error at the 65th level. Errors are never prettified. And the library makes an object for every mistake, with the call stack of the place that found it: a megabyte of `k: [-,-,-,…` (three errors for every two characters) took 13 s and more than 2 GB of memory, which ends a worker (R3-16). One text gets 100 error objects and 100 warnings (`MAX_YAML_ERRORS`): at one error more the reading ends, and the text is one empty document with the errors so far and one that says so (`RESOURCE_EXHAUSTION`; the errors of all documents of a stream count, and those of a second document that the library reads only to say that there is one, without objects); in the place of one warning more stands a warning that there are more. And a `%TAG` line gives a handle a prefix, from which the library makes the name of every tag written with the handle, a text of its own for every value: a megabyte with a prefix of 16,000 characters took 11 s and more than 2 GB without a mistake in it, and names of more than 16,383 characters are looked up in time that grows with the square of their number (the engine tells such names apart by their length alone), so that 64 KB with a third of it as the prefix took one to two minutes and 96 KB seven (R3-17). Every handle cost in two more ways: the library looks through all handles and their prefixes for every tagged value in a key that is a mapping or a sequence, which it prints (6,000 `%TAG` lines before a key of 6,000 tagged values, 104 KB: 9 s), writing the handle out for each (the library asks for no form of a handle: behind one of 1,010 characters a megabyte of `[!,!,…]` as a key became a name of 533 million characters, 6 to 14 s and 2.6 to 5.5 GB, and keys printed to one length of more than 16,383 characters were held against each other, one minute for 256 KB and 20 minutes for a megabyte); and it gives every document of a stream its own copy of the handles in force, which after a `%YAML 1.1` line stay in force for every document that follows (6,000 lines before 6,000 documents, 98 KB: 15 s and 2.3 GB). The directives (lines that start with `%`) of one document may have 1,024 characters together (`MAX_YAML_DIRECTIVES`): at the directive that is one too many the reading ends in the same way, with one error at that directive. And counted once for every document they are in force for and once for every tag in it, the directives of a text may have a million characters (`MAX_YAML_DIRECTIVES_IN_FORCE`; the tags are counted on the tokens before a document is made of them, and the error is at the document that takes the count over the limit): a `%YAML 1.2` line can stand before 111,111 documents or 111,110 tags, the 1,024 characters that one document may have before 975 tags, and a text without a directive is not counted. Every text is read as YAML 1.2 or, after a `%YAML 1.1` line, 1.1, whatever version a caller names (with the library's `next` no handle is ever dropped). What is left is the library's own time and memory, which grow with the text and not faster: for the texts measured 0.5 to 11 ms per KB with mistakes or without, and up to 1.1 GB for a megabyte (the slowest found, 8 to 11 s for a megabyte, is a key of tagged values inside three more keys, which the library prints once for each of them); inside their limits the directives add up to 0.1 s to a text of any length. The page tree therefore hands front matter to the reader only up to 8 KB (`MAX_FULL_PARSED_FRONT_MATTER`; about 50 ms for the worst such page found without a directive, and 0.1 s with 128 `%TAG` lines before 975 tags in such a key): lines of `key: value` are read by the tree's scanner at any length, and longer front matter that is more than such lines gives the tree the values of the lines before the first other line. The full parse hands a page's front matter over whole (R3-15). Other packages read through `readYamlValue` and `yamlDocumentValue`, which return a value or a problem and do not throw.
    - *A long address.* `parse()` gives the literal autolinks of the GFM transform their place in the source by a read of its own (`placeRun` in `normalize.ts`: one pass over the text that the transform split, which places its links and the texts between them together), not by a regular expression built from the link's text: for an address of some 16,000 characters the engine refused to compile that expression, and `parse()` threw on the page, for every reader of it. The search reads the source as the parser reads text: a backslash escape and a character reference (`me&#64;example.org`, `&amp;`) are the character they stand for, so a link written with one has its place (FR-EDIT-02: without it, typing next to two such addresses in one paragraph printed them anew with `@`). Because the text is read as a whole, a link is where it stands in it, also when the same address stands before it without being a link (`docs/me@example.org, me@example.org`). A run that is not the split of one text, which only a tree made by other code holds, is searched link by link (`findEscaped`) and costs at most 64 times its length.
    - *A page the parser cannot read.* `parse()` still throws on some pages (it runs out of stack on some thousand nested quotes; R3-15, open). The indexes that read every page of a repository hold one such page apart: the full-text pass of the workspace worker (`syncFullTextOnce`) leaves it out, reports it and goes on, and remembers the bytes it threw on so that no later pass parses them again (the index holds nothing of a page while its failing bytes are remembered); the link index (`indexLinks`) keeps it without links and headings. Before, the first such page ended both passes: search never found a page after it, and the worker waited 30 s for the link index.
  - `.gitattributes` in the web engine is matched without a regular expression, as git matches it (`packages/git/src/web/wildmatch.ts`).

  So a repository cannot supply a catastrophic pattern. Invalid content becomes diagnostics, never an exception.
- Desktop git does run hooks and honours repo config such as `core.sshCommand` and filters, as any git client does. `core.fsmonitor` is always overridden to off, and the `ext::` and `fd::` transports to never, so opening a folder runs no repository-configured program. Q-20 asks whether to add a workspace-trust mode for the rest.

**Privacy (NFR-08).**
- No telemetry and no analytics by default, and no CSP report endpoints in production.
- Crash reports are opt-in, with tokens and paths scrubbed (Q-33).
- Fonts and the English (US) spelling dictionary are bundled. Other dictionaries are downloaded only when the user adds the language in Settings: by the host, only from the pinned URLs in the catalogue, checked against the catalogue's size and SHA-256 before they are written and again on every read. Spelling then works offline (section 3.13).
- The update check is the only network call made by default (Q-04).
- **GitHub Copilot and Codex (D-42)** contact nothing until the user presses "Sign in" or turns one on whose runtime was downloaded before: that starts the runtime to ask who is signed in, and updates it first when a GitEdit.md update moved its pin (FR-AI-09). The runtimes then do their own networking with GitHub and OpenAI: Electron's proxy settings and main's network filter do not apply to them (system proxy variables do), and what a chat sends goes to the vendor under the user's plan, as with an API key (FR-AI-29). The sign-in stays in the runtime's home (the OS keychain where it can); no token reaches GitEdit.
- **Images from other websites** load by default, as on GitHub. With "Images from other websites: Click to load" in Settings, a page makes no request to another website until the user presses an image's placeholder (Q-28, section 3.5).
- **Checking links to other websites (FR-CHECK-11) is off until the user turns it on for a repository.** The choice is stored locally in app data, not in the repository, so cloning or pulling a repository can never turn it on. The host does the requests: only http(s) URLs found in the checked pages, `HEAD` first, no cookies or credentials, rate-limited per host, results cached. Only the URLs leave the machine, never page content. Only public internet addresses are contacted: the link and every redirect target are checked before the request, so a repository cannot make the host reach this computer, the local network or a cloud metadata service (`apps/desktop/src/host/link-address.ts`, section 3.13). Not covered: DNS rebinding.
- **Secrets that Checks find are not copied anywhere** (`safety/secret`): the message masks them, the problem offers no "Ignore once", and "Ignore once" keys of every other problem keep only 128-bit SHA-256 hashes of the quoted text, so nothing of a page's text lands in app data (older keys that kept text are hashed when loaded and saved again).
- The GitHub Markdown API is used only in CI, with the public corpus.

**Supply chain.**
- A committed lockfile. pnpm's `minimumReleaseAge`, with lifecycle scripts blocked except for allow-listed packages.
- Renovate with a delay, a dependency-review action and OpenSSF Scorecard.
- Actions pinned by SHA. Artifact attestations, and signed and notarized releases.
- GPL notices for the bundled git: its licence (`resources/licenses/git.txt`), where its source code is (THIRD-PARTY-NOTICES.txt) and a credit in Help > About. Its archives are pinned by SHA-256 (`apps/desktop/bundled-git.json`, the checksums dugite publishes on npm).
- **The GitHub Copilot and Codex runtimes are downloaded, never shipped (D-42, section 3.14).** Only "Sign in" downloads one, or the update of a runtime the user had set up after a GitEdit.md update moved its pin. The npm tarball is pinned per runtime, version and platform in `apps/desktop/src/host/ai-runtimes.json` (written by `node apps/desktop/scripts/ai-runtimes.mjs`, which also checks that the package has no links or unsafe paths); the host fetches it from registry.npmjs.org and checks its size and npm's `sha512` integrity before anything is unpacked. The tar reader (`tar.ts`) writes only regular files and folders into the runtime's version folder: links are skipped, and a path that could leave the folder fails the install. The host runs each runtime as one child process with an isolated home under `<userData>/ai/`, an empty working folder, telemetry off where the runtime allows, an environment scrubbed of GitHub tokens and AI API keys (`GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY` and the like), and every built-in tool switched off, so it acts only through GitEdit's own tools and their scope policy. A pin moves only with a reviewed change of `ai-runtimes.json` together with the GitHub Copilot SDK version in `apps/desktop/package.json` or the script's `CODEX_VERSION`.
- Dictionary licences differ per language (appendix A). Only en-US (SCOWL, `MIT AND BSD`) is bundled, with its licence notice in the About dialog (`services/attributions.ts`). The German dictionaries are `GPL-2.0 OR GPL-3.0`, so they are downloaded on demand from the upstream packages rather than shipped in the installer (Q-44). Settings shows each dictionary's licence before the download.

### 3.12 Tooling, testing and release (D-20)

**Toolchain.**
- pnpm 12 workspaces and Turborepo 2.11.
- Vite 8 and TypeScript 7 (`tsc`).
- Vitest 5: unit tests, plus browser mode on Chromium, Firefox and WebKit.
- Playwright 1.63: web projects, and Electron via `_electron`.
- `@axe-core/playwright` for accessibility checks.
- oxlint with type-aware linting, because typescript-eslint does not support TypeScript 7 yet.
- oxfmt, with Prettier as fallback.
- The layering rules are oxlint's `no-restricted-imports` per package group plus `import/no-cycle` (`.oxlintrc.json`, run by `pnpm lint`); dependency-cruiser was planned for this but is not used.

**Formatters must exclude `**/*.md` fixtures and `docs/`.** Otherwise they would break NFR-01 and NFR-14.

**Known friction.**
- vite-plugin-pwa (Babel 7) conflicts with plugin-react 6 (Babel 8); resolve with pnpm overrides.
- electron-vite does not support Vite 8 yet, so main, preload and host use Vite library builds.
- Electron Forge 8 is still alpha, hence electron-builder.

**Tests**

| Suite | Content |
| --- | --- |
| Fidelity corpus (NFR-01), on every change | Inputs: the CommonMark 0.31.2 spec (652 examples), the GFM spec and cmark-gfm extension tests, micromark fixtures, and real repos: `github/docs`, `MicrosoftDocs/azure-docs`, `mdn/content`, `kubernetes/website`, `facebook/docusaurus`, `squidfunk/mkdocs-material`, `rust-lang/book`, `sindresorhus/awesome`, and our own docs. Each file also runs in CRLF, BOM, mixed-EOL and no-final-newline variants. Checks: no-op saves are byte-identical; mdast → ProseMirror → mdast is total, with the raw-atom rate reported; fast-check ProseMirror operations never touch bytes outside the edited blocks; an operation plus undo restores the original bytes; mutation fuzzing. |
| Rendering parity, nightly | Structural diff against GitHub's Markdown API, public corpus only. Unit tests for the math rule table. Mermaid version canary. |
| Git | The CLI driver against real git on three OSes: locks, external rebases, worktrees, hooks, autocrlf. The web engine is property-tested by comparing its commits with real git (`fsck`, `diff-tree`). |
| Workspace | Link rewrites checked against the vscode-markdown-languageservice oracle. Dry runs over real repos assert that no byte outside the destination ranges changes. |
| draw.io, on every draw.io update | Embed-protocol contract tests; golden `DrawioNormalizer` fixtures (byte-identical output, no-op save writes nothing); network-deny test; blank-PNG guard; shim compatibility; a scripted tour that fails on any 404 (section 3.9) |
| Spelling (`@gitedit/spell`) | Real dictionaries from the pinned catalogue (en-US, en-GB, de-DE, de-AT, de-CH, fetched into the git-ignored vendor folder by `pnpm install` or the tests themselves; offline with the folder missing, the tests fail naming the fetch command, they never skip): 215 golden verdicts (60 + 40 English and 60 + 40 German words, 15 regional cases); an "unmunch" property that every generated affixed form of sampled en/de stems is accepted, apart from the NEEDAFFIX, ONLYINCOMPOUND and FORBIDDENWORD rules; random letter mutations of correct words are mostly rejected (en-US 0.2 %, de-DE 1.0 %); one hand-written mini `.aff`/`.dic` fixture per directive and per suggestion phase (our own text, no copied Hunspell test files); suggestion goldens (`recieve`, `seperate`, `definately`, `alot` → `a lot`, `Rythmus`, `Addresse`, `Strasse` → `Straße`, `Wohnungschlüssel` → `Wohnungsschlüssel`) and a quality corpus of 271 English and 222 German misspellings with top-1 / top-3 thresholds; dashed German words get the dashed fix first and no stray forms (`E-mail` → `E-Mail`, `Lkw-fahrer` → `Lkw-Fahrer`); one `suggest()` call stays within its time limits also when it suggests for the parts of a long dashed token; English diacritic folding both ways; runtime words: after any sequence of `add` / `remove` a speller behaves like a fresh one with the remaining words (fast-check), removing thousands of words one by one stays fast (under 250 ms for 3,500 words), and a removed multi-word entry no longer slows compound checks; the performance targets of section 3.13 as benchmarks (`GITEDIT_BENCH_STRICT=1` asserts the targets themselves) |
| Checks (`@gitedit/checks`, checks worker, ChecksService) | Per rule: exact ranges and messages, no findings in code, math, raw HTML or front matter unless the rule is about them, deterministic order. Config parsing with JSON-pointer diagnostics; byte-minimal edits of `checks.json` and `dictionary.txt`. fast-check: anchors survive random edits elsewhere, a random edit right next to a problem never lets Autofix change more than a fresh check would, autofix edits never overlap and always apply, ids are stable across runs. Real en-US, en-GB, de-DE and de-CH dictionaries on realistic pages (only the planted misspellings come back; Swiss German spelled with ss). The fixture repository: exactly the manifest's broken links, conflicts in the `merging` state. The worker core in process over an in-memory host; the real ChecksService over the real workspace and git (`test/real/checks-service.test.ts`, including what the user does while a run goes on, changes in two places of a page, concurrent personal-word changes, "Run again" after outside changes, ignore keys without text); `diffTextEdits` by fast-check; the host's dictionary downloads and link checks against a local HTTP server, including that no link or redirect to this computer or a private network is ever requested (`apps/desktop/test/checks-host.test.ts`, `link-address.test.ts`). Electron e2e (`apps/e2e/tests/electron/checks.spec.ts`): This page and All pages on the fixture, Autofix and its Undo on a closed page, a fix as one undo step on an open page, "Pages changed on this branch" against git |
| Editor problems | `packages/editor/test/problems.test.ts` (decorations in both modes, mapping and removal, fixes as one undo step, the card, F8) and `e2e/problems.spec.ts` (underline styles, the hover card, keys, NFR-03 with 500 problems) |
| End-to-end (NFR-13) | Playwright projects `electron-{win,mac,linux}`, `chromium`, `firefox` and `webkit`, plus a manual smoke test on real Safari. axe checks. Performance budgets: p95 keystroke-to-paint under 16 ms, and the NFR-02 and NFR-04 timings. |

**CI caveat.** GitHub-hosted runners no longer offer macOS 13 or Windows 10. Checking the NFR-09 minimum versions needs self-hosted or cloud VMs.

### 3.13 Checks and spelling (D-33)

> Checks and the spell engine are recorded in [D-33](../decisions/D-33-checks-and-own-spell-engine.md). They
> implement FR-CHECK-01 to FR-CHECK-21 (grammar, FR-CHECK-22, is [D-56](../decisions/D-56-grammar-checks-with-harper.md); checks while typing, FR-CHECK-23, are [D-57](../decisions/D-57-checks-while-typing.md)) and take over FR-LINK-03/04, the spelling part of FR-EDIT-17 and, for now,
> FR-LINT-01.

**Goal.** Find problems in the docs on request (links, spelling, structure, accessibility, leftovers, safety), explain each one in one plain sentence, offer a fix where one is safe, and collect everything in the Problems panel. Nothing runs on save; while typing only the cheap rules run, and only when the user turned that on (D-57, below); before a commit, the commit form checks the pages it takes in the background and names what it found (D-55, below).

**Packages and processes.**

```text
@gitedit/spell   ──► platform                       DOM-free, Node-free: Hunspell engine, suggestions, tokenizer,
                                                    pinned catalogue
@gitedit/checks  ──► spell, markdown, workspace,    DOM-free, Node-free: problem model, prose extraction, rules,
                     text, platform, yaml,          config, anchoring, autofix planning, createSpellingEngine;
                     harper.js                      the `./harper` entry wraps Harper (grammar, D-56)
@gitedit/editor      (no dependency on checks)      own EditorProblem type: underlines, card, next/previous
@gitedit/app     ──► spell, checks, editor          ChecksService, checks worker, Problems panel, Settings
apps/desktop     ──► spell                          host: catalogue, dictionary downloads, external link checks
```

- `@gitedit/checks` imports `@gitedit/spell` for its tokenizer, the catalogue's language fallbacks and speller sets. The rules themselves only see a `SpellingEngine` interface (`forLanguage(lang)` → `check`, `suggest`, `forcedCase`, or `null` when no dictionary is installed). `createSpellingEngine({ load, defaultLanguages, projectWords, personalWords })` in `@gitedit/checks` is the engine the worker uses: it resolves tags through the catalogue (`de` → de-DE, `de_ch` → de-CH, and `de-LI` → de-CH, because Liechtenstein writes Swiss German; a list such as `en-US,de-DE` gives a speller set), loads each dictionary once through the synchronous `load(tag)`, adds project and personal words with `Speller.add` and removes them exactly on `update`, `forget` and `dispose`, and caches verdicts, quick suggestions and forced case per word. **Swiss German:** the pinned de-CH dictionary spells ß, so the engine wraps it: a word is also correct when a spelling with ß for `ss` is (`Strasse`, `gross`, `Schlossstrasse`), ß spellings stay accepted, and suggestions and forced case come with ss (Q-45). Removing runtime words is cheap (the speller rebuilds once, on its next read), so switching repositories with thousands of project words costs milliseconds. The mock services build a small engine of their own over the real `createSpeller` and an inline dictionary.
- **The checks worker** (`packages/app/src/workers/checks.worker.ts`, logic in `checksCore.ts`, contract `ChecksWorkerApi` in `workers/api.ts`) has its own host port (`host:checks-worker`), like the workspace worker. Its calls: `attachHost`, `pingHost`, `setRepository` (repository id, docs root and include/exclude config, on open and on every config change), `setFiles(version, paths)` (the repository's file list, for link targets and All pages; a run rejects `INVALID_ARGUMENT` until it was called), `setLanguages({ defaultLanguages, personalWords, enabled, grammar })`, `run(request, { signal })` (request: scope, open buffers, ignore keys, the external opt-in, page titles, `grammar: false` to leave grammar out; result: `problems`, `checked`, `failed`, `languagesMissing`, `configDiagnostics`, `unreadableFiles` for checks files that are not text, `tooLargeFiles` for those over a megabyte, `external`, `grammar`), `checkText` (one page text in memory with the last run's link data, used after a fix) and `suggest` (full suggestions). It emits `checks-progress` (`{ runId, done, total, phase: 'pages' | 'links' }`, at most every 100 ms) and yields between pages, so cancelling and other calls stay responsive.
- **The host** adds `dictionaryList`, `dictionaryInstall(lang, taskId, signal?)`, `dictionaryRemove`, `dictionaryRead` and `checkExternalLinks(urls, { ignoreDomains, timeoutSeconds, cacheHours }, taskId, signal?)` (HostApi v3; `HOST_API_VERSION` is 4 since the git program of section 3.7, and MainApi, versioned on its own, is at v5 with `openRepositoryFile` for Settings > Checks). `apps/desktop/src/host/validate.ts` checks every call: `lang` an exact catalogue tag; at most 2,000 URLs, http(s) only, at most 2,048 characters, no credentials or whitespace; `timeoutSeconds` 1 to 120, `cacheHours` 0 to 8,760, at most 1,000 `ignoreDomains`. The host is the only process that touches the network for Checks.
- **The ChecksService** (`AppServices.checks`; real: `services/real/checks.ts` on the main thread, mock: `services/mock/checks.ts`) keeps the problem list. It drives the worker, installs and removes dictionaries through the host, works out "Pages changed on this branch" with the host's git calls (`gitMergeBase`, `gitResolve`, `gitDiffTrees`), re-anchors problems, applies fixes and edits the repository's checks files. The main thread never keeps the text of closed pages: when such a page changes it is read again and its problems are found by their quotes.

**A run (FR-CHECK-01).** `ChecksService.run(scope)` is a `Task` with progress and cancel. Scopes: `{ kind: 'page', path }` (status bar "This page", page menu "Check this page"), `{ kind: 'all' }` (every page under the docs root) and `{ kind: 'branch' }` (the merge base of the default branch, or `origin/<name>`, with HEAD, diffed against the working tree with untracked files, plus pages with unsaved edits). A run started while another runs cancels it; a cancelled or failed run goes back to the state it started from. `rerun()` ("Run again") runs `state.rerunScope`: the last run's scope, widened when pages that may be out of date fall outside it (that one page, or all pages when there are several or a page is gone), so it always clears "may be out of date".

What the user does while a run goes on wins over its results, because the run read the settings and each page once, at its start. The real and the mock service keep a journal per run (pages fixed or re-checked with "Ignore rule on this page", rules turned off for the repository, words added, dictionaries installed): when the results arrive they are filtered by the "Ignore once" keys as they are then and by that journal, fixed pages keep their current list, and afterwards those pages (and pages whose front matter turns a disabled rule back on, or that had a word or language just added) are checked again.

1. The worker reads `.gitedit/checks.json` and `.gitedit/dictionary.txt` fresh (at most a megabyte of each; files that did not change since the last check are not parsed again), re-reads which dictionaries are installed (once per run) and hands the project and personal words to the engine.
2. It reads the pages 64 per host call (`fsReadMany`; a failed batch is retried page by page). Open editor buffers win over the disk, also for link targets and link counts. Each page is parsed once and the parse is passed to the rules (`PageInput.doc`). Before a page is checked, the dictionaries of its languages are loaded: English (US) from the shell's bundle, others through `dictionaryRead`. Headings of linked pages are read lazily when a link has an anchor, also outside the run. A page that fails, or one over 4 M characters, is listed in `failed`; it never aborts the run.
3. With the repository's opt-in, it collects the http(s) URLs of the pages (`externalUrlsOf`; URLs the host would refuse are never sent), asks the host in calls of at most 2,000 (progress phase `links`), then checks the pages with such links. When the host fails (offline), the pages are checked without external results and the run reports the error.
4. "All pages" counts the links into each page from every Markdown file of the repository (up to 5,000 files outside the run are read for this) and checks pages nobody links to again with the orphan rule on.
5. Problems come back sorted by page, offset and rule. They replace the problems of the checked pages; the others stay. `ChecksService.state`, an identity-stable `Observable<ChecksState>`, carries `status` (`none`, `running`, `done`, `cleared`), `progress`, `lastRun` (`finishedAt: null` while running), `problems`, `stale`, `rerunScope` (what "Run again" checks) and `languagesMissing` (catalogue tags). Each listed problem is a `ProblemView`: the `Problem` re-anchored to the page's current text plus `status` (`open` or `outdated`) and `pageTitle`. `forPage(path)` gives one page's problems to the editor and Read mode.

**Problems (FR-CHECK-02).** A `Problem` has `id`, `rule`, `category` (`links`, `spelling`, `grammar`, `structure`, `accessibility`, `leftovers`, `safety`), `severity` (`error`, `warning`, `info`; `checks.json` can change it or turn the rule off), `page`, `from` and `to` (canonical UTF-16 offsets; page-level problems use `0, 0`), 1-based `line` and `column`, a **text quote** `quote` (`prefix`, `exact`, `suffix`, at most 32 UTF-16 units of context on each side, never splitting a surrogate pair), `message` (one plain sentence, no ids), `fixes` (`{ label, edits, autofix }`), `actions` (`ignore-once`, `ignore-rule-page`, `disable-rule`, `add-word-project`, `add-word-personal`, `install-dictionary`, `apply-all-on-page`), optional `data` (`word`, `lang`, `href`, `target`, `count`) and optional `related` locations. The id is a hash of rule, page, quoted text and the occurrence index of that text, so it stays the same across runs while the text does not change. No rule reports anything inside code, math, raw HTML or front matter unless the rule is about them. `RULES` in `packages/checks/src/rules/catalogue.ts` is the authoritative list of the 36 rules (the package README has each one's default severity and what it finds):

| Category | Rules |
| --- | --- |
| Links (FR-CHECK-10, 11) | `link/broken-internal`, `link/broken-anchor`, `link/case-mismatch`, `link/missing-image`, `link/undefined-reference`, `link/unused-definition`, `link/local-path`, `link/outside-repo`, `link/orphan-page` (all-pages runs only), `link/external-broken`, `link/external-redirect` (opt-in) |
| Spelling (FR-CHECK-12 to 15) | `spelling/misspelled`, `spelling/repeated-word` (not German pronoun pairs such as `ob sie sie mag`, nor article pairs after a comma, conjunction or preposition such as `dass das das`), `spelling/dictionary-missing` (page-level, offers to install the dictionary), `terms/glossary` (the terminology list) |
| Structure (FR-CHECK-16) | `structure/heading-skip`, `structure/multiple-h1` (top-level H1s only), `structure/empty-heading`, `structure/duplicate-slug` (between siblings under the same parent heading), `structure/table-columns`, `structure/code-language`, `structure/invalid-data-block`, `structure/front-matter`, `structure/bare-url`, `structure/trailing-whitespace`, `structure/empty-page` |
| Accessibility (FR-CHECK-17) | `a11y/image-alt`, `a11y/link-text` (English and German phrases) |
| Grammar (FR-CHECK-22, D-56; with "Check grammar and style" on) | `grammar/grammar`, `grammar/word-choice`, `grammar/punctuation`, `grammar/style`: Harper's findings on English pages, by their kind (see Grammar below) |
| Leftovers and safety (FR-CHECK-18) | `leftovers/todo`, `leftovers/placeholder`, `safety/conflict-marker` (one problem per conflict; one level lower when every marker sits inside one fenced code block, an example), `safety/secret` (known token patterns; the message masks the secret and warns that a commit puts it in the git history; no "Ignore once") |

The link rules reuse the link index's resolver and `brokenLinkFix` from `@gitedit/workspace` (section 3.8). Without a spelling engine (the "Check spelling" switch off) only `spelling/misspelled` and `spelling/dictionary-missing` stop; repeated words and the terminology list still run.

**Anchoring and staleness (FR-CHECK-03).** Problems are derived; they are never stored in the repository.
- In an open editor, the editor's `ProblemsController` keeps the underlines in canonical offsets and maps them through every change (`mapRange`); an edit that touches a problem's range (adjacent edits too) removes its underline and reports it (`problems-changed`). The removed problems are kept with a hash of the text they were removed from, and a later change that brings that text back exactly (an undo or redo) shows them again at once (B8). The app passes the ids the service still lists for the page (`set(problems, { known })`), so only problems it still has (outdated ones) come back this way; a fixed one comes back with the service's next list. The ChecksService re-anchors its own list from the open pages' changes in batches (at most every 120 ms, off the typing path).
- Pages without an editor that change on disk, through git or through a workspace edit are read again. Changes known only as two texts become one edit per changed region (`diffTextEdits`, section 3.8), so problems between two distant changes keep their place. `reanchor` maps a problem's range through the edits and checks that the quote **holds** there (`quoteHolds`): the exact text, and its context up to the nearest whitespace on each side (after a line break, up to the next line's first character). That context decides whether a word is still a whole word, a URL still ends where it did, or spaces still end a line, so typing right next to a problem makes it outdated, and undoing the typing brings it back. Otherwise it searches within ±2,000 characters, only where the quote holds: prefix + exact + suffix, then the exact text with the most matching context, then the exact text when it occurs once. When the problem's place fell inside a replaced region, the services look once more near where the earlier edits alone would put it (`reanchorThrough`, `services/checksAnchor.ts`). A problem that cannot be found is `outdated` (its fixes no longer apply), and opens again when its text comes back. Fix edits and same-page related ranges move with the problem. A problem fixed through the service leaves the list but is kept with the page (B8; at most 50 per page, until the page is checked again) and moves through its later changes (`moveKeptFixes`; a change that does not touch it only maps it): when its exact text is back over the place the changes put it and its quote holds there (an undo of the fix), it is listed again, unless a problem of its rule is at that range or an "Ignore once" key covers it; the same text elsewhere, even next to it, does not count. Edited away again (a redo) it is kept again instead of becoming outdated. Turning its rule off or adding its word to a dictionary forgets it.
- The list is `stale` ("may be out of date" with Run again) when a checked page's text differs from the text it was checked in, when something else changed it where the texts cannot tell, when it is gone, or when it was checked against another file list than the current one (links; files under `.gitedit/` do not count). Staleness is kept per page, so checking one page again clears it only for that page. Fixes applied through the ChecksService never make a page stale, because its problems are moved through the fix; undoing a fix does.

**Fixes and Autofix (FR-CHECK-08, FR-CHECK-09).** A fix is a label plus non-overlapping `TextEdit`s inside the problem's range or within its quote context. At most one fix per problem is marked `autofix`, only where it is safe and unambiguous: link case mismatches, permanent redirects (the link's `#fragment` is kept), repeated words that are never correct twice (English `a an the and or of to with for from`, German `und oder für von im am ins zum zur vom beim`; English when the page names no language; `had had`, `that that` or German articles get the fix offered, not applied), terminology, bare URLs, trailing whitespace, and a misspelled word standing alone whose one dictionary spelling differs only by case and has mixed case (`github` → `GitHub`; plain capitalisation such as `grey` → `Grey` and all capitals such as `uk` → `UK` are offered, never autofixed). In headings, fixes that would change the heading's anchor are not autofixes. Spelling suggestions are never autofixes.
- `planFix` and `planAutofix` require the quote to hold at the problem's range (as in anchoring) and verify every character a fix touches against the current text, and drop stale or overlapping fixes in document order. Nothing is applied on a guess. One limit: an edit further away can change the Markdown structure around a problem (a `-` line under a paragraph makes it a heading); only a new run sees that.
- Every fix goes through `ChecksService.applyFix`, so the list knows which problem it fixed. A page open in an editor gets the fix as a session `incoming` change with reason `fix`, applied as one undo step (`userEvent` `input.fix`; md-bridge's history never joins later typing to it). The problem card in the editor does not change the text itself: the page screen holds the card's edit back and asks the service, and applies the held edit only when the service refuses while the text is unchanged. Pages without an editor get one workspace edit (the `textEdits` request, section 3.8), undone from its toast. `CONFLICT` when the problem is outdated or the fix is stale.
- "Autofix {count}" (`ChecksService.autofix(ids)`) takes the open problems with a safe fix that the panel shows after its filters: one undo step per open page, one workspace edit for all closed pages. It reports `fixed` and `skipped` (outdated, stale quote, overlap with an earlier fix, or a closed page that changed between reading and planning; the other pages are still fixed); problems without a safe fix and ids no longer listed count as neither. "Change all N on this page" (`applyAllOnPage`) does the same for the problems with the same rule and message on one page.
- "More suggestions…" asks the worker for full suggestions (with the n-gram phase, its budget 250 ms; the edit phases of one call stop 250 ms after it started) and makes up to 10 of them the problem's fixes; a run's spelling problems carry up to 3 quick suggestions, computed for at most 100 different words per page.
- "Ignore once" is local (app data `repo/<id>/checks-ignored`, at most 5,000 per repository): a problem is skipped when rule, page and quoted text match with the context unchanged on at least one side, never by its id alone (the id counts occurrences of the quoted text, so a new occurrence of the same text above the ignored one would take it over; B1). The mock service matches the same way. A key keeps the id (for reference), rule and page and only 128-bit SHA-256 hashes of the quote's parts (`workers/checksIgnore.ts`), never its text; keys of earlier builds that kept text are hashed when loaded and saved again. `safety/secret` problems offer no "Ignore once" (only "Ignore rule on this page" and "Turn rule off"). "Ignore rule on this page" and "Turn rule off for the repository" edit `checks.json` (see Config): the page is checked again, or the rule's problems are dropped wherever it is now off. "Add to project dictionary" edits `dictionary.txt`, "Add to my dictionary" the personal words (changes run one at a time, each on the saved list as it is then, so quick additions never lose a word); then the pages with spelling problems for that word, in any letter case, are checked for spelling again.

**Checks while typing (FR-CHECK-23, [D-57](../decisions/D-57-checks-while-typing.md)).** Off by default: Settings › Spelling "Check while typing" (`UserSettings.checksWhileTyping`). With it on, the ChecksService checks each page open in an editor when it opens (and when the setting is turned on) and `LIVE_DELAY_MS` (600 ms, `services/checksLive.ts`) after its last change, at most one check per page at a time: the worker's `checkText` with `live` runs only `LIVE_RULES` of `@gitedit/checks` (`spelling/misspelled`, `spelling/repeated-word`, `spelling/dictionary-missing`, `terms/glossary`, `safety/conflict-marker`, `safety/secret`) through `CheckContext.rules`, without grammar, other pages' headings or link results. The result is the full check's problems of those rules, ids included. They replace the page's earlier problems of those rules (moved through the changes made meanwhile, as in a re-check with `only`); the page's other problems stay. A page no run checked becomes live-only (`Tracked.liveOnly`): never stale, not in `rerunScope`, replaced by the next run or full check of the page; closing its editor, deleting the page or turning the setting off drops a live-only page, "Clear all" and another repository drop results still on their way (`liveGen`). Ignoring a problem, a rule or a word, and a run, start the open pages' live checks again (`refreshLive`), a live result skips ignored problems, and a run that ends with the session's text changed meanwhile checks the page again at once. The status bar's states do not change (a live check is no run), and the editor's browser spellchecker stays off while the setting is on. Cost: about one parse of the page in the worker per pause (`perf-bench.test.ts`: 8 KB about 20 ms, 80 KB about 170 ms in a cloud container), off the typing path. The mock does the same in-thread (`MockChecksHost.checksWhileTyping`, `openPages`).

**Grammar (FR-CHECK-22, [D-56](../decisions/D-56-grammar-checks-with-harper.md)).** Off by default: Settings › Spelling "Check grammar and style" (`UserSettings.grammar.enabled`, sent to the worker with `setLanguages`) turns it on for runs and "Check this page"; the summary before a commit asks the worker without it (`ChecksRunRequest.grammar: false`).
- **The checker** is Harper (`harper.js` 3.2, Apache-2.0, WebAssembly), wrapped by `@gitedit/checks/harper` (`createHarperGrammar`, a `GrammarChecker`): one linter per dialect, built on first use (about a second); Harper's spell checker, the word-spelling rules the app has itself, rules for fragments (sentence capitals, title case), spaces, and opinions technical writing does not share (Oxford comma, `ms` → "milliseconds", `config` → "configuration", …) are off (`HARPER_RULES_OFF`). Results of about 4 million characters of text are kept, so a second run lints only changed blocks. The checks worker imports it on first use (`ChecksWorkerOptions.loadGrammar`, the shells pass `loadHarperGrammar`); Vite emits the slim binary (`harper.js/slimBinary`, about 20 MB) as a static asset of the renderer build, served by `app://` as `application/wasm` (the renderer CSP's `'wasm-unsafe-eval'`).
- **Which text.** English pages only: the page's languages (as for spelling) must include an English tag; its first one picks Harper's dialect (`en-GB`, `en-AU`, `en-CA`, `en-IN`, else American). With other languages listed too, a block is linted only when Harper's `isLikelyEnglish` says so. Each prose block (`extractProse` without ignore regions: paragraphs, headings, table cells, front matter values; not image alt text) becomes one plain text (`grammarText`): runs joined, a gap of only whitespace, a hard break (also in a block quote, after a link or emphasis, or as `<br>`) as one space, a footnote reference as nothing, anything else between runs (inline code, math, HTML, images, autolinks) as the placeholder `x`, with a space on a side where it would touch a word; blocks over 20,000 characters are skipped.
- **Two steps.** Harper is asynchronous and `checkPage` synchronous, so the worker lists a page's texts with `grammarInputsOf(page, config, defaultLanguages)` (nothing for ignored, opted-out or non-English pages, or when every `grammar/*` rule is off), lints them, and passes the results as `CheckContext.grammar` (`grammarResults`). `checkGrammar` maps each finding back to the source (`grammarSourceRange`): one that touches a placeholder, or only spaces away from one ("a `npm` command"), is dropped; findings of kind `Spelling` are dropped. The kind picks the rule: Agreement, Grammar, WordOrder, BoundaryError, Miscellaneous → `grammar/grammar` (warning); WordChoice, Usage, Eggcorn, Malapropism, Nonstandard, Regionalism, Typo → `grammar/word-choice` (warning); Punctuation, Capitalization, Formatting → `grammar/punctuation` (info); Style, Readability, Redundancy, Enhancement, Repetition → `grammar/style` (info). Up to three suggestions become fixes (replace: the new text; remove: "Remove “…”"; insert after: "Add “…”"), only where the source is written exactly like the text; none is an autofix. When the checker fails to load or lint (`INTERNAL`, in the app's words), the run checks the pages without grammar and says so (`ChecksRunResult.grammar.error`, a notification); the worker drops that checker, and the next run loads a new one. The summary before a commit never checks grammar, so `grammar` in `checks.json` `commit.block` has no effect.
- The mock services use a small stand-in with a few patterns (`services/mock/data/grammar.ts`), synchronous, in Harper's shape.

**Spell engine (`@gitedit/spell`, FR-CHECK-12).** Our own implementation of Hunspell 1.7's `spell()` and `suggest()`, with no third-party dependency.
- **Lookup-time affix stripping, never pre-expansion** (German prefix classes, zero affixes and compounding make expanding all forms infeasible). Flags are code points by default, plus `FLAG long`, `num`, `UTF-8` and `AF`/`AM` aliases. Homonyms stay separate entries with their own flags.
- **Compounding as `compound_check` does it**, which is what German needs: every split point, recursively; begin/middle/end flags from the root or from an affix's continuation flags; COMPOUNDPERMITFLAG, ONLYINCOMPOUND, NEEDAFFIX and CIRCUMFIX in every position; a FORBIDDENWORD hit stops all further checking; COMPOUNDRULE (English ordinals); compound splits are memoised and bounded by a 50,000-step budget.
- **Casing as Hunspell does it:** case classes with fallbacks, lowercase input never matches a capitalised entry (German nouns), ß is case-neutral (no `toUpperCase()` on whole words), CHECKSHARPS and KEEPCASE. Also BREAK (default `-`, `^-`, `-$`), ICONV/OCONV, IGNORE, trailing dots (`usw.`) and numbers. The other directives the catalogue's dictionaries use (compound checks, FORCEUCASE, COMPOUNDWORDMAX, FULLSTRIP, LANG tr/az) are supported; COMPLEXPREFIXES, the CHECKCOMPOUNDPATTERN replacement form, the Hungarian syllable rules, morphology and the PHONE table are not (no catalogue dictionary needs them).
- **Additions on the input side:** NFC normalisation, soft hyphens removed, `’` retried as `'`, words over 100 code points rejected. The English dictionaries (SCOWL is ASCII-only) set `foldDiacritics` in the catalogue: a word with Latin diacritics is also correct when its folded form is (`café`, `naïve`, `résumé`); `ß`, `æ`, `ø` and `œ` never fold, and German and the other languages never fold at all.
- **Suggestions** follow Hunspell 1.7's order (case fixes first, then REP, MAP, swaps, KEY neighbours, extra, missing, moved and wrong letters, doubled pairs, two-word splits, compounds of any number of parts, the dash rule), then an n-gram phase under a time budget, then a frequency-free ranking (a weighted edit distance with keyboard, REP and German rules, phonetic keys as a tie-break). Runs use the quick mode without the n-gram phase (`QUICK_SUGGEST_OPTIONS`); "More suggestions…" uses the full mode. NOSUGGEST and FORBIDDENWORD words are never suggested; `forcedCase` never returns a case fix that is only valid as a compound. Forms that BREAK and German truncation affixes accept but nobody means (a word starting or ending with `-`, two separators in a row) are never suggested unless the input has them, so `E-mail` gets `E-Mail` first. Time limits hold per `suggest()` call, also when it suggests for the parts of a dashed word: the edit phases stop 250 ms after the call started (`EDIT_TIME_LIMIT_MS`, reached only by pathological tokens), the n-gram root scan stops at `timeBudgetMs` (default 80 ms), MAP combinations are capped at 2,000.
- Several dictionaries at once (`createSpellerSet`): a word is correct when any of them accepts it, and then nothing is suggested; case-only suggestions come first. Project and personal words are added at run time, optionally with a model word whose affixes they copy (Hunspell `add_with_affix`). `remove()` only marks a word; the next read restores the loaded entries and re-applies the remaining runtime words once, so removing thousands of words one by one stays linear, and a multi-word entry's word-pair compound check goes away with the last such entry.
- `decodeDictionary` decodes by the `.aff` `SET` (UTF-8, ISO 8859, KOI8, cp1251), not through `@gitedit/text`: the pinned dictionaries are all UTF-8, but Hunspell dictionaries in general are not.

**Prose extraction.** Spelling sees only prose: paragraphs, headings, list items, table cells, quotes and alerts, link text, image alt text, footnotes and the front matter values named in `spelling.frontMatterKeys` (default `title`, `description`, `summary`). It skips inline code, code, Mermaid and math blocks, raw HTML and comments, link destinations and definitions, URLs and emails, other front matter, emoji shortcodes, alert markers and `gitedit-ignore spelling` regions. Text across emphasis joins into one word (`**Haus**tür`) with an offset map back to the source; a fix is only offered when the word's source is one contiguous piece of text. Words come from `@gitedit/spell`'s `tokenize` with the dictionary's WORDCHARS, so German abbreviations and truncated compounds reach the dictionary whole (`usw.`, `z.B.`, `Haus-`). Clitics (`geht’s`, possessive `’s`), English prefixes before a hyphen (`pre-commit`) and hyphenated words whose parts are all correct are accepted; a reported range never includes a trailing dot or hyphen and can cover only the wrong part of a compound. Skipped as wholes: single letters, numbers, all-caps acronyms of 2 to 6 letters (`spelling.ignoreAllCaps`), identifiers and anything next to `/ \ @ # _ = $ < > { } | ^ ~ * % +` or `://` (`spelling.ignoreIdentifiers`), dotted names, file extensions, language tags, `--options`, lower-case names of three or more hyphenated parts and units after a number. Words with a letter of a script none of the page's dictionaries is written in (the likely script of `Intl.Locale(lang).maximize()`: Latin for English and German, Cyrillic for Russian) are not checked: CJK clauses, Hebrew, Arabic, Cyrillic or Greek words on an English page, the language names of a README's language switcher.

**Languages and dictionaries (FR-CHECK-13, FR-CHECK-14).**
- A page's language comes from front matter `lang`/`language`, then `checks.json` `language`, then the user's languages in Settings (`UserSettings.spellcheck.languages`, default `en-US`). Several languages can be active at once. **Paragraphs in another language (F33, Q-46):** the user's Settings languages and the repository's `language` that a page does not list are its alternate languages, used only when their dictionary is installed (never reported missing; the worker loads them with the page's). A paragraph whose words one alternate language alone accepts more of than the page's languages do (checked only when the page's languages reject at least two of its words) is checked with the page's languages and that language together, so a German page's English section is spelled as English, while English loanwords in a German paragraph are still reported. A language without an installed dictionary gives one page-level `spelling/dictionary-missing` problem with an "Install dictionary" action, and `state.languagesMissing` lists it for Settings. Both resolve the page's tag through the catalogue (`dictionaryFor`), as the spelling engine does, so a `lang: de-LI` page offers the Swiss German dictionary.
- **The catalogue** (`@gitedit/spell/catalogue`, data in `packages/spell/src/catalogue.json`) pins 30 dictionaries from the wooorm/dictionaries npm packages on jsDelivr: language, package and version, licence, URL, size and SHA-256 of each file, and `foldDiacritics` (appendix A).
- **English (US) is bundled.** The desktop build (`apps/desktop/scripts/build.mjs`, and `dev.mjs`) runs `ensureDictionaries` of `@gitedit/spell/dictionaries` for en-US before the renderer build: it downloads the pinned files once into the git-ignored `packages/spell/vendor/` and verifies size and SHA-256 before an atomic rename, like the draw.io webapp (D-27). The checks worker imports them with `?url&no-inline`, so they ship as static assets of the renderer and are fetched from `app://` on first use. The root `postinstall` (`scripts/ensure-dictionaries.mjs`; `GITEDIT_SKIP_DICTIONARIES=1` skips it, offline it only warns) and `pnpm --filter @gitedit/spell run fetch` fetch en-US plus the test set (en-GB, de-DE, de-AT, de-CH).
- **Other languages are downloaded once, on demand,** by the host (`dictionaryInstall`, Settings > Spelling "Add language…" or a problem's "Install dictionary"): only from the catalogue URLs, with Electron's `net.fetch` (system proxy), 5 minutes per file at most. Both files are verified against size and SHA-256 before anything is written, then written atomically to `<userData>/dictionaries/<lang>/` (`index.aff`, `index.dic`, then `meta.json`), with progress (`task-progress`, phase `download`) and cancel. Concurrent installs of one language share the download; an installed or built-in language resolves at once. Errors: `NETWORK` (offline, HTTP error, timeout), `CONFLICT` (size or checksum mismatch; nothing is written), `IO_ERROR`, `CANCELLED`. **Every `dictionaryRead` verifies size and SHA-256 again** (about 3 ms per MB), so a damaged or tampered file, or one from an older catalogue version, reads as not installed (`NOT_FOUND`). After an install the pages listed with that language missing are checked again. Spelling is offline from then on.

**Config (FR-CHECK-15, FR-CHECK-19).** `.gitedit/checks.json` and `.gitedit/dictionary.txt` (REQUIREMENTS section 12) are parsed by `@gitedit/checks` (`parseChecksConfig`, `parseWordList`): defaults filled, diagnostics with JSON pointers and lines, comments and trailing commas accepted, never an exception. Problem actions edit them byte-minimally through the workspace's checked saves, keeping comments, order and indentation, also comments inside an empty `{}` or `[]` ("Ignore rule on this page" extends the last `overrides` entry for exactly that page, or appends one when a later entry would still turn the rule on there; "Turn rule off for the repository" sets the rule to `off` in `rules` and, because `overrides` win over `rules`, also appends or extends a last `{ "files": ["**"], "rules": { rule: "off" } }` entry when an override sets the rule, its prefix or its category, so the rule ends up off and only a page's front matter can turn it on again; "Add to project dictionary" inserts the word at its sorted place in the all-languages part; `CONFIG_INVALID` when `checks.json` cannot be edited safely). A checks file that exists but is not text is not used, and the run says so in a toast (".gitedit/dictionary.txt is not UTF-8 text, so its words were not used."; the worker's `unreadableFiles`), as it does for errors in `checks.json`. The same goes for a checks file of more than a megabyte (`MAX_CHECKS_FILE_BYTES`; the worker's `tooLargeFiles`, ".gitedit/dictionary.txt is larger than 1 MB, so its words were not used."; Settings > Checks shows it as the file's one problem and does not parse it either): the two files are the repository's own and are read before every check, the checks while typing included, so what a repository can make every check cost is bounded. The lists of `checks.json` and the patterns in them have limits for the same reason (section 3.11 "Untrusted repositories"); each is a warning among the file's diagnostics. For the same reason the worker keeps the parsed settings while the bytes of both files are unchanged, and the spelling engine does not compare word lists it was handed before. Local state lives in app data: personal words (`spelling/user-words`), problems ignored once (`repo/<id>/checks-ignored`), the external-link opt-in (`repo/<id>/checks-network`) and the link result cache (`checks/external-links`). Settings > Checks shows both files (`ChecksService.files`: read through the workspace while the section is open, again after watcher events and the service's own writes; the project dictionary's word count, the errors and warnings of `checks.json`). "Open file" opens a file in the app the OS uses for it (`ChecksService.openFile`); "Create file" first saves a starter file (`CHECKS_CONFIG_STARTER`, `PROJECT_DICTIONARY_STARTER`) through the workspace's checked save, so it is an ordinary change in Changes. On the desktop the renderer only names which of the two files it means (`MainApi.openRepositoryFile`): main builds the path from the window's trusted repository root, opens only a plain file inside the repository (no link or junction on the way) and lets the OS choose the app by the file's extension, so a repository cannot make the app start a program (section 3.11).

**The summary before a commit (FR-CHECK-21, D-55).** The commit form (`CommitForm`, `useCommitChecks`) asks `ChecksService.checkCommit({ paths, staged })` for the pages the commit takes (`commitCheckRequest`: the staged rows, or every change for "Commit all", without deletions and assets; staged Markdown files under the docs root count even when deleted on disk since) 400 ms after the Changes view last changed; a newer request cancels the older one. Commit always checks first (`checkNow`, "Checking pages…"), because a page can change without a new Changes view (same line counts); a cancelled check (the form unmounts, the files to commit or the repository change) stops the commit, a failed one does not. The real service reads the staged versions with `readRevisionText(':', path)` and sends them to the checks worker as buffers (otherwise open editors' texts win, as in a run), runs the worker's `run` with `external: false` and the "ignore once" keys, and returns errors and warnings plus the problems of the rules in `commit.block` (`ChecksRunResult.commitBlock`; `blocksCommit`, `ruleMatchesKey` of `@gitedit/checks`) without touching `state`. Problems of `commit.block` rules disable Commit and Commit & push. `setCommitBlock(on)` adds `safety` to `commit.block` or removes the keys covering `safety/secret` and `safety/conflict-marker`, keeping a repository's other keys (`withSafetyBlock`), through the same checked save as the other `checks.json` writers.

**External links (FR-CHECK-11).** Off until the user turns on "Check links to other websites" for the repository (app data `repo/<id>/checks-network`, never the repository). The host (`apps/desktop/src/host/checks-host.ts`) takes at most 2,000 http(s) URLs per call, skips `ignoreDomains` and their subdomains (default `localhost`, `127.0.0.1`, `example.com`, `example.org`, `example.net`) and collapses duplicates. Two requests run at a time per host, at least 250 ms apart per host, eight URLs at a time overall. Each URL gets `HEAD`, then `GET` when the server answers 403, 405 or 501; no cookies or credentials; `timeoutSeconds` per request (default 10). Redirects are followed by hand, at most 5: Electron's `net.request` (`net-transport.ts`), because `net.fetch` rejects with `redirect: 'manual'` instead of returning the redirect. A permanent redirect (301, 308) at the start of the chain becomes `redirect` with the chain's end, reported as info with the autofix "Change to <new URL>"; temporary ones are just followed. 404, 410 or an unknown host is `broken` (an error), except that unknown hosts count as `error` when no request of the call got any answer (most likely offline; `net.isOnline()` false fails the call with `NETWORK` before any request); timeouts and other errors are reported one level lower. Server answers (`ok`, `redirect`, 404/410) are cached in app data (`checks/external-links`) and reused for `cacheHours` (default 24); entries older than 30 days are dropped and at most 5,000 kept; unknown hosts, timeouts and errors are never cached. Progress is `task-progress` with phase `links`. Only the URLs leave the machine, never page content.
- **Public internet addresses only** (`apps/desktop/src/host/link-address.ts`), because host requests do not pass the renderer session's network filter and a repository's `checks.json` can replace the default `ignoreDomains`. Before every request, for the link and for each redirect target: a redirect into an `ignoreDomains` domain is not followed (entries match without trailing dots and as punycode); address literals are judged as written; `localhost` and `*.localhost` are refused; other names are resolved first, once per name and call (`net.resolveHost`, Chromium's resolver, which shares its cache with the request; Node's `dns.lookup` in tests), and refused when any address is not public. Not public: IPv4 `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16` (cloud metadata), `172.16/12`, `192.0.0/24`, `192.168/16`, the documentation and benchmarking ranges, `224/4` and `240/4`; IPv6 outside global unicast `2000::/3` (`::1`, `fc00::/7`, `fe80::/10`, …) and its documentation, benchmarking and ORCHID ranges; IPv4-mapped, NAT64 and 6to4 addresses are judged by the IPv4 address they carry. A name that cannot be resolved here goes to the request as before (a proxy may resolve it). A refused link comes back as `error` with `notChecked: 'private-address' | 'ignored-domain'` (and the code of the redirect that led there), is never cached and never carries the target, so it never gets a redirect fix; cached answers that point at such a destination are checked again. `@gitedit/checks` reports no problem for such links: they were not checked and are not broken. Not caught: DNS rebinding (a name that is public for the lookup and private for the request), because `net.request` does not expose the address it connects to. Tests reach their local server through `allowPrivateAddresses`; the Electron e2e names its server's origin in `GITEDIT_TEST_LINK_ORIGINS`, which main drops from the host's environment in packaged builds.

**UI (FR-CHECK-04 to 07, 20).**
- **Status bar** (`checks/ChecksEntry.tsx`): between the save state and the line-ending label. "Run checks" opens an upward menu (This page, All pages); while running "Checking n / N pages…" with Cancel; then the red problem count (it only toggles the panel, never opens it by itself) or "No problems", and "may be out of date" with Run again. Run results are announced in a polite live region.
- **Problems panel** (`checks/panel/`): a bottom panel inside the main column (the page tree keeps its full height), resizable by pointer and keyboard from 160 px to 70 % of the window; open state and height in `UserSettings.problemsPanel`. Header: severity toggles with counts, All pages | This page, the category select, Autofix with its count, the Run checks split button (All pages, This page, Pages changed on this branch), Clear all. The list is a virtualized `role="tree"` (pages, then their problems) with sticky page rows and a roving tab stop; outdated rows are dimmed. Its selection follows the active problem (F8 and Shift+F8 in Edit, Source and Read, the editor's card, any reveal).
- **Going to a problem**: the page opens in the app-wide mode. Edit and Source select the range, scroll to it and open the card. Read highlights the words with the CSS Custom Highlight API; without it, or for an image, it outlines the element for 2.4 s and announces the problem to screen readers. An outdated problem opens the page at the top with a note and "Run checks again" (which checks that page; the note goes when the run is done). A "go to problem" request that its page did not take up before the location moved on, or before another repository opened, is dropped, so it never fires on a later visit.
- **Editor** (`EditorController.problems`, `packages/editor`): underlines in WYSIWYG and Source (error wavy red, warning wavy amber, info dotted grey; inside code, Mermaid and math blocks the nested editor underlines the problem at its spot (F34: ProseMirror's inner decorations become CodeMirror marks); raw blocks, front matter and a problem over a code block's fences get an outline; a link destination shows on the link text through md-bridge's `offsetRangeToPm`). The card opens after 350 ms of hover, with `Mod-.`, or from F8 / Shift-F8, which also work from the panel and the tree. Card actions are the problem's fixes, then "More suggestions…", ignore, add-word and install actions.
- **Native spellcheck** is per page: the editor's `spellcheck` attribute is off once the page has been checked (a finished run that covered it, or a listed problem on it; "Clear all" keeps it off, another repository resets it) and whenever "Check spelling" is off (section 3.1).
- **Page tree and page menu**: a red count pill for pages with errors, an amber dot for pages with warnings only, a grey dot for info only; collapsed folders add up their pages ("In this folder: N problems, M errors"). The page menu has "Check this page".
- **Settings**: Spelling ("Check spelling", the default languages, "Add language…" with the catalogue, download progress, sizes and licences, "Edit words…" for the personal dictionary) and Checks (the repository's opt-in for links to other websites, the two repository files).
- All of this is built into the app. Once the contribution points of section 2.7 exist, it maps onto `panels`, `treeDecorators` and `lintRules`.

**Performance (*measured*).** On a shared Windows laptop; Node for the packages, headless Chromium for the editor.
- **Spell engine** (`packages/spell/test/bench.test.ts`, real dictionaries): loading en-US 18–19 ms (target under 300 ms), de-DE 32–39 ms (under 600 ms); `check` of a dictionary word median 0.4–0.5 µs (under 20 µs); German compounds of 3 to 5 parts median 40–51 µs, p90 under 70 µs (under 300 µs); unknown 38–40-letter German words median 0.2–0.3 ms, at most 0.5 ms (under 20 ms).
- **Suggestions** (half of the quality corpus each): en-US quick median 1.1–1.3 ms (p95 about 3 ms), full median 7–8 ms (p95 about 12 ms); de-DE quick median 6–7.5 ms (p95 31–36 ms), full median 16–18 ms (p95 40–44 ms), misspelled compounds of 20 or more letters up to about 90 ms before B11 and about half that since (a length bound on every candidate lookup and a compound filter that reuses the misspelling's part boundaries) (targets: quick median under 15 ms, de-DE full median under 120 ms). The first full suggestion of a fresh de-DE speller builds its n-gram and case indexes (about 60–70 ms). A pathological 99-character de-DE token with four separators takes about 255–260 ms in every mode (the per-call deadline; 0.5–1.5 s before it was shared with the parts). Quality on 271 English and 222 German realistic misspellings, full mode: en-US top-1 95.2 %, top-3 99.3 %; de-DE top-1 96.4 %, top-3 99.1 % (thresholds 80/92 % and 70/88 %); German compounds with two letters dropped at the joint (`Geburtag`, `Autobahnrastätte`) get their correction first (F35).
- **Runtime words** (`packages/spell/test/runtime.test.ts`): removing 20,000 words one by one takes 2–10 ms plus under 1 ms for the one rebuild; a repository switch with 3,000 project words on en-US and de-DE about 1 ms (it was about 9.7 s while every `remove()` rebuilt the speller).
- **Rules** (`packages/checks/test/perf-bench.test.ts`, every rule on, a small fake spelling engine, a 2,000-file repository): an 8 KB page 12 ms without spelling and 15–25 ms with it; a 78 KB page about 92 ms and 108–121 ms. Parsing is about 86 ms of that; the rules add about 25 ms (spelling 13 ms, links 3 ms, the others 1–3 ms each), so the worker parses each page once. With the real en-US dictionary, a 162 KB page (an earlier version of this document) checks in about 20 ms without spelling, about 130 ms with a fresh engine (up to 100 suggestion lookups included) and about 22 ms once the engine's caches are warm.
- **Editor** (`packages/editor/e2e/problems.spec.ts`, NFR-03, a 1,000-line page with 500 problems): frame work p95 5.0–7.8 ms (3.6–4.0 ms without problems), no frame over 16 ms; editor dispatch p95 3.2–5.0 ms; setting 500 problems 3.2 ms (the same list again 0.3 ms); F8 to the next problem with its card about 4.2 ms; mapping 500 ranges with `offsetRangeToPm` about 0.6 ms.
- **Not measured yet:** a whole run over about 1,000 real pages with real dictionaries. It runs in the worker, yields between pages, never touches the typing path and can be cancelled.

**Web.** Both packages are shell-independent. On web the checks worker would read through the repo worker, dictionaries would need the CDN in `connect-src` or a self-hosted copy, and external links need the backend proxy because of CORS (section 5.1). Not built yet (Phase 3). dev:web runs the mock services, which check in-thread with a small built-in dictionary.

### 3.14 AI assistant and MCP server (D-34, D-42)

> The AI features are recorded in [D-34](../decisions/D-34-ai-assistant-and-mcp.md); several providers at once,
> GitHub Copilot and Codex with the user's own account, and Ask/Edit in
> [D-42](../decisions/D-42-ai-providers-in-parallel.md). They implement FR-AI-06, FR-AI-07 and FR-AI-08 to FR-AI-43 on
> the desktop app; the web shell gets AI later (its `AiBackend` refuses).

**Goal.** One shared set of about 30 tools serves both front ends: the chat in the app (with the user's own API keys
or the user's own GitHub Copilot or ChatGPT plan, several providers at once)
and the user's own AI tools over MCP (Claude Code, Claude Desktop, Cursor). AI edits behave like the user's edits:
written to the files, marked, undoable, reviewed in Changes, committed only by the user (D-36). AI is off per repository until the user
turns it on, and "Use AI features" switches everything off on this computer.

**Packages and processes.**

```text
@gitedit/ai  ──► platform                        DOM-free, Node-free: tool definitions + runTool, scope policy,
                                                  agent loop with limits and compaction, provider request/stream
                                                  formats (Anthropic, OpenAI-compatible Chat Completions, OpenAI
                                                  Responses), versioned prompts
@gitedit/app   services/ai/   AiService (chat, history, context chips, rewrite, commit message, activity log,
                              MCP approvals and serving), the AiToolHost over the services, the AiEnvironment
               ai/            chat panel, entry points, Agent on a selection, MCP dialog + status bar entry
@gitedit/editor               change marks (WYSIWYG node decorations, Source gutter), selection-toolbar actions
@gitedit/drawio               shim ai.js (read / patch / convert / shapes / reference), shape search, references
apps/desktop   host           ai-provider.ts (SDK + OpenAI fetch/SSE), ai-account-providers.ts (GitHub Copilot and
                              Codex: ai-copilot.ts over the Copilot SDK, ai-codex.ts + codex-rpc.ts over Codex's
                              app-server, ai-runtime-bridge.ts, ai-runtime-install.ts + ai-runtimes.json + tar.ts),
                              ai-files.ts, mcp-hub.ts
               main           ai-key.ts (safeStorage, one key per provider), mcpCommand, `--mcp` → dist/mcp (the relay)
```

- **Renderer.** The agent loop and the tools run here, because they need the edit sessions, the editor selection
  and the open diagram. `AiService` is shared by the mock and the real services; only its `AiEnvironment` differs
  (`services/mock/ai.ts` scripts a provider for dev:web and the tests).
- **Host.** Every model request goes through `HostApi.aiStream` (events `ai-stream`), which adds the provider's key and
  sends it with `@anthropic-ai/sdk` or the OpenAI-compatible client over Chromium's `net.fetch` (OpenAI's own API
  through its Responses API, every other endpoint through Chat Completions; D-34). GitHub Copilot and Codex requests
  go to their runtime (one child process each, downloaded from npm on the first sign-in, pinned and hashed in
  `ai-runtimes.json`, under `<userData>/ai/`): the bridge keeps a runtime session per conversation (`ModelRequest.session`)
  and turns each request into what changed (tool results answered into the open turn, a new message as a new turn,
  anything else a new session with the history replayed), so the runtime acts as a model that asks for GitEdit's own
  tools and waits; its built-in tools are off (D-42). Sign-in (`aiAccount`, `aiSignIn` with `ai-account` progress,
  `aiSignOut`) runs the runtime's own browser sign-in; the renderer opens the page. Whole-repository reading
  (`aiListFiles`, `aiReadFile`, `aiSearchFiles`) uses `git ls-files` / `git grep` and refuses ignored files, `.git` and
  links leaving the repository. The MCP hub routes the relays' requests to the window that has the repository open.
- **Main.** Keeps one key per key provider encrypted with `safeStorage` and hands each to the host (`aiUseKey`,
  main-only); renderers get its state and a hint (`MainApi.aiKey/setAiKey/removeAiKey(provider)`). `GitEdit.md --mcp` starts the relay before the
  single-instance lock: MCP over stdio (`serveStdio`, both protocol eras), no window, no GPU, its own profile folder.

**Tools and scope.** `TOOL_DEFINITIONS` holds each tool once: JSON Schema input, `read` or `edit`, MCP annotations,
whole-repository-only flags. `allowedTools(access, wholeRepository)` decides what a front end sees; `runTool` checks
the input, the scope (`canRead`/`canWrite`: docs roots, agent files, `.gitedit/`, built-in and user never-read
patterns) and the version token of edits, then calls the `AiToolHost`. Results mark repository content as data
(`<repository-content>`), page long output and say when they were cut (FR-AI-12, FR-AI-15).

**AI edits.** Text edits go through `PageEditSession.applyAiEdit(edits, { by, expect })`: `CONFLICT` when the text
changed since the agent read it; one undoable change in the editor (`input.ai`, never joined with typing), written
like any edit. The marks live in the repository's `ChangeMarks` (`services/changeMarks.ts`, one `FileMarks` per file
with the text they refer to): mapped through every later change, dropped when the marked text is replaced or undone,
kept when the page closes, synced by a diff when the file changed while it was closed, and cleared for the committed
paths after a commit. `pages.changeMarks` (path → last AI author, outside change) gives the purple dots in the page
tree and Changes. A page that is not open is opened by the tool host, edited, written and closed again (D-36). Moves,
renames, deletes and assets are `WorkspaceEdit`s; `replace_asset` is the planner's `replaceFile` request (FR-AI-22 to
FR-AI-25).

**Diagrams.** A closed diagram is edited as a file: XML checked and repaired, rendered by the hidden draw.io instance,
written by the diagram service like the user's edits. The open diagram is edited live through the editor's
`AiDiagramEditorHandle` (`diffCells` + `patchPage`, one undo step, the changed cells selected; FR-AI-41). Mermaid and
CSV convert with the bundled draw.io; layout options use the embed `layout` action (FR-AI-42, FR-AI-43). Every diagram
the AI writes is prepared as draw.io's official MCP servers (jgraph/drawio-mcp) prepare theirs, and the tools carry
their rules and references ([D-43](../decisions/D-43-official-drawio-ai-tooling.md)): drawio-mcp's repair, draw.io's
normalization and drawio-mcp's label passes (shim `prepare`, in the open editor for a live edit and in the hidden
instance otherwise; for an edit only on the cells it changes; best effort), every page of an `mxfile` kept on create and
the matching page used on edit, and the ELK layout of draw.io's Mermaid converter for Mermaid flowcharts.
`pnpm --filter @gitedit/drawio run update-ai-references` brings the references up to date.

**Limits and costs (FR-AI-33).** 25 tool calls per request, the token budget of Settings, the model's output limit:
each stops with Continue. Conversations are compacted at 70 % of the model's context window (old tool results first,
then a summary; thinking blocks are dropped with the edited history). Busy and rate-limited answers are retried in the
host up to 5 times, honouring `retry-after`.

**MCP (FR-AI-35 to FR-AI-40).** The host writes `<userData>/mcp/endpoint.json` (0600; pipe name, a new token per
start). The relay authenticates with HMACs over two nonces, receives the catalog of offered repositories, registers the
allowed tools (each with an optional `repository` argument), and forwards calls, resource reads and cancellations; the
hub asks the window to allow a new client (the call waits up to 45 s with progress notifications), routes by
repository, and answers through the window's `AiService`, which runs the same tools with the caller's name in the
activity log. Pages are resources `gitedit://page/<repository>/<path>`; `resources/list` merges the pages of every
window that allowed the client, and `list_changed` notifications are sent only when the list really changed (debounced
by the SDK). Three prompts help with common work. The relay's server is `apps/desktop/src/mcp/server.ts`; the hub
sends a window's catalog only when it changed. A file an agent writes directly on disk instead of through the tools
reaches an open page at once, marked "Changed outside GitEdit.md" (D-36).

**Security.** No request leaves the renderer (its network filter is unchanged). Remote images an AI edit adds stay
behind the click-to-load placeholder (`RemoteImageGate.held`), also after it is written. The key never reaches a renderer,
the relay or the repository. A cloned repository cannot turn AI on: the access levels are app data, not repository
files.

## 4. Key flows

**Open a repository (desktop)**
1. The user picks a folder. The host runs `git rev-parse` and reads `.gitedit/config.yml` (at most a megabyte of it, section 3.11 "Untrusted repositories"), falling back to defaults if it is missing or larger.
2. The workspace worker gets `ls-files -s` and `status` from the git port. It looks up page metadata in the OID cache, fetches missing blobs through one `cat-file --batch` stream, and reads only the dirty files from disk.
3. The UI receives a tree snapshot. On a cold cache it shows file names first, and titles patch in.
4. The watcher starts on the working tree and the git dir. The search and link indexes build in background workers from the same OID-keyed data.

**Edit a page (D-36)**
1. The markdown worker parses the file (cached by OID), and the editor projects the block records into ProseMirror.
2. Each ProseMirror transaction goes through the printer and becomes a `ChangeSet` on the canonical state.
3. Outline, Read preview and link index update from a block-window re-parse.
4. 500 ms after the last change (at most 2 s after the first one not yet written) the session writes: the codec restores the original line endings and BOM and the file is written atomically. The watcher suppresses the echo by hash, and status refreshes the tree badge.

**Move a page with children and assets**
1. A drag in the tree makes the planner build a `WorkspaceEdit` containing:
   - the moves (page, children, page-local assets)
   - destination splices for every incoming link
   - rebased relative links inside the moved files
   - warnings, e.g. about the sparse-clone scope or case clashes
2. For non-trivial edits, a preview lists the files and links that will change.
3. The applier runs preflight → journal → phases → `git mv` index update. Open documents receive their edits as undoable transactions.
4. The change set shows "Moved X · 12 links in 9 files", and undo applies the inverse edit.

**Commit, push and open a PR (web)**
1. The changes panel reads status from the dirty journal. On commit, the engine writes the cone trees, rewrites the spine trees and verifies that everything outside the cones is unchanged.
2. On push, the repo worker gets a fresh token, builds a receive-pack request containing only the new objects, and streams it through `/git/github.com/…`.
3. "Create pull request" calls `api.github.com` directly. PR status comes from one GraphQL query.

**Edit a `.drawio.svg`**
1. **Open.** "Edit diagram" shows the full-window overlay with the already-warm editor instance, and `load` sends the SVG text. This takes 45–65 ms warm (*measured*).
2. **Edit.** `autosave` events are compared with the file by canonical XML; a change is pending.
3. **Write (D-36).** 1 s after the last `autosave` event (or at once on Ctrl/Cmd+S, which reaches GitEdit through `passThroughKeys`), from that event's XML:
   1. `getXml` reads the diagram.
   2. The hidden render instance (its own process) renders `xmlsvg` of the configured page; the open editor is not asked.
   3. The `DrawioNormalizer` stabilizes the id, keeps the volatile attributes, uncompresses the content, and skips the write if nothing changed.
   4. The result is validated and written with `expectOid` (a `CONFLICT` reloads the disk version).
4. **Refresh.** The `<img>` in Read mode updates, because the asset cache is keyed by content hash. The page's change set shows the diagram as modified.

## 5. Requirement coverage and platform limits

### 5.1 Capability matrix

| Capability | Desktop | Web, GitHub mode | Web, local folder |
| --- | --- | --- | --- |
| Clone (FR-REPO-02) | HTTPS and SSH, with progress and cancel | HTTPS through the proxy, with progress and cancel | n/a: opens an existing clone |
| Sparse, shallow docs-root clone (FR-REPO-10) | Full clone (partial clone possible later) | Yes: spine and cone fetch | n/a |
| Hooks, credential helpers, global git config (FR-GIT-15) | Yes | **No** (capability flag; warns when `.husky/` or `.pre-commit-config.yaml` exists) | **No** |
| Commit signing (FR-GIT-02) | GPG, SSH and x509 via git | Only GitHub-signed commits via the API, as an option (Q-27) | No |
| SSH keys | Yes | No | No |
| LFS (FR-REPO-11) | git-lfs | Built-in, through the proxy (read; write is Q-26) | Read only |
| Offline (NFR-06) | Everything except remote operations | Editing, status, commit and local diff; history and blame beyond fetched commits need the network | Editing; git limited |
| Parallel use with other git tools (FR-GIT-11–14) | Yes | n/a (the app is the only writer) | Best effort: read-only git for index v4, split index, SHA-256, reftable |
| Push size | Unlimited | Under 100 MB per request (proxy limit) | Under 100 MB |
| Blame (FR-GIT-10) | `git blame` | GitHub GraphQL for pushed commits | GitHub GraphQL if a remote is linked |
| draw.io editor (FR-DIO-01, FR-DIO-08) | Bundled in `app.asar`, fully offline | Sandbox domain; offline after precache (10 MB eager + 25 MB lazy) | Same as GitHub mode |
| Checks and spelling (FR-CHECK-01 to 21) | Checks worker with our own spell engine; English (US) bundled, other dictionaries downloaded by the host and verified on every read, then offline | Same worker and engine; dictionaries need the CDN in `connect-src` or a self-hosted copy (not built; dev:web runs the mock) | Same as GitHub mode |
| External link check (FR-CHECK-11, FR-LINK-04) | Host process (`net.request`), opt-in per repository, rate-limited and cached, public internet addresses only | Needs the backend proxy (CORS blocks arbitrary `HEAD` requests) | Same as GitHub mode |
| Choosing the git program (Settings > Git) | Main's file dialog, checked and kept by the host; applied without a restart | n/a: no git program (without `app.gitProgram` Settings hides the section) | n/a |
| Opening the checks files in another app (Settings > Checks) | `MainApi.openRepositoryFile` (`shell.openPath` on a path main builds) | Not built (`ChecksService.openFile` is optional; without it Settings offers no Open file) | Not built |

### 5.2 Hard requirements and how they are met

| Requirement | Approach | Evidence or status |
| --- | --- | --- |
| FR-EDIT-02, NFR-01 (round-trip fidelity) | Canonical text + projection + preserving printer + codec | Prototype: 652/652 spec examples no-op byte-identical; 0 changes outside the edited block in 3,000 random edits. Needs S-1 at full scale. |
| FR-EDIT-03 / FR-LINT-02 (style) | Inferred per-block style, then repo style for new content; Format page is explicit | By design |
| FR-MD-01/02/05/09 (GitHub parity) | unified pipeline, GitHub sanitize schema, custom math extension, source-text slugs | Probed against GitHub's API; oracle in CI; target ≥ 98% of blocks equal (S-4) |
| FR-GIT-11 to FR-GIT-15 | System git, `--no-optional-locks`, lock backoff, git-dir fingerprints, typed errors | Mechanisms tested on git 2.52; S-3 on three OSes |
| FR-REPO-10 | Sparse partial repo layer | Tested against github.com; push path still to be verified (S-5) |
| FR-LINK-02, FR-TREE-07, FR-TREE-09, FR-ASSET-07 | `WorkspaceEdit` + destination-only splices + index updates | Prototype rewrite on a CRLF file changed exactly the link lines; S-6 on a 100+ backlink page |
| NFR-02 (tree for 5,000 pages < 2 s) | Object-database scan + OID cache; checkout-time extraction on web | Desktop 365 ms cold (*measured*); web IndexedDB cache 9 ms, cold per-file reads 2–2.9 s, so extraction happens at checkout |
| NFR-03 (render < 300 ms, typing < 16 ms) | Worker pipeline, block cache, printer on the keystroke path | 195 ms cold / 85 ms warm render; 0.5–0.7 ms per keystroke (*measured*); needs browser measurement (S-1, S-4). With 500 problem underlines on a 1,000-line page: frame work p95 5.0–7.8 ms in Chromium, no frame over 16 ms (*measured*, section 3.13) |
| NFR-04 (500 changed files < 2 s; page diff < 1 s) | `diff-tree -M` + OID-cached rendered diff | 147–420 ms for 600 entries; ~180 ms page diff before DOM (*measured*) |
| NFR-07 (security) | CSP, Trusted Types, cross-site sandboxes, tokens out of the renderer | By design; S-7 checks draw.io under CSP with network denied |
| FR-CHECK-12 (spelling, English and German first-class) | Own Hunspell 1.7-compatible engine: lookup-time affixes, compounding with flags from affixes, FORBIDDENWORD, Hunspell casing with ß and CHECKSHARPS (section 3.13) | 215 golden verdicts from the dictionary research pass; without compound flags carried by affixes, 22 of its 60 correct German words fail (every compound). Suggestions: top-1 95 % for en-US and de-DE on 493 realistic misspellings. Every performance target of 3.13 is met (*measured*: de-DE loads in 32–39 ms, a 3- to 5-part compound checks in a median of 40–51 µs) |
| FR-DIO-01/02/07/08 (bundled, offline, editable draw.io) | Pruned Apache-2.0 webapp in `app.asar` / on the sandbox domain; JSON embed protocol with our entry page and shim; warm editor and render instances; `DrawioNormalizer` | Embed, export, page selection, `passThroughKeys`, CSP and network blocking verified in headless Edge; warm open 45–65 ms (*measured*); Electron and Safari/Firefox in S-7 |

## 6. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The ProseMirror projection and the canonical text drift apart, or the cursor jumps | Data loss, broken trust | Strict ownership rules. A dev-build invariant checks after every transaction that printing the dirty blocks reproduces the canonical slice. Fuzzing. The corpus in CI. |
| Nested containers (lazy continuation, lists inside quotes) print wrongly | Non-local diffs | An explicit line-prefix model; heavy property tests on lists and blockquotes |
| Undetected unknown syntax gets reprinted | FR-MD-11 violation | A whole-block reprint never crosses raw atoms; SSG profiles; SSG repos in the corpus |
| The custom web git layer writes a bad tree | Broken remote history | Validate before every push; property tests against real git; never force-push |
| isomorphic-git depends on a small team; no SHA-256 support | Web engine stalls | Use only a narrow part of it, pin the version, keep a fork ready; refuse SHA-256 repos through capability flags (git 3.0 makes SHA-256 the default for new repos, expected 2027) |
| OPFS eviction on web (Safari's 7-day rule, storage pressure) | Unpushed work lost | `persist()`, install prompt, unpushed-work banner, zip export |
| XSS in the renderer | Token misuse, or code execution through IPC on desktop | CSP, Trusted Types, sanitizing, cross-site sandboxes, tokens outside the renderer, schema-validated IPC |
| Mermaid version drift or new XSS | Parity or security | Pin to GitHub's version; version canary; sandbox plus DOMPurify |
| GitHub math quirks | Rendering differs from GitHub | Rule table as unit tests; nightly oracle; lint warning where we deliberately differ |
| Electron release cadence and macOS floor | Maintenance load; NFR-09 drift | Adopt each major within 4 weeks; review NFR-09 yearly |
| Windows specifics: case-only renames, long paths, antivirus locks, `cat-file` handles | Index out of sync, failed operations | Explicit index updates, `core.longpaths`, retry with backoff and a journal, idle-close of git processes, CI on Windows |
| Weekly draw.io releases, frequent security advisories, no external PRs accepted | Integration breaks, or we ship a vulnerable version | Pinned tag; daily bot PRs merged monthly, plus a security fast path; CI gates: embed contract, golden normalizer, network deny, blank PNG, 404 tour |
| draw.io output churn in git (random SVG ids, viewport attributes, compressed payloads) | Noisy reviews, merge conflicts on diagrams | `DrawioNormalizer`: skip no-op saves, stabilize ids and volatile attributes, splice back unchanged pages; `textconv` helper for plain git |
| jgraph license changes (drawio-desktop and docker-drawio moved to GPL-3.0 in Sep 2026; drawio 24.8.6–25.x carried a modified license) | Legal exposure | Vendor only the Apache-2.0 webapp; clean-room integration; license check in the update bot; ask jgraph for permission to use the name (Q-42) |
| Rendered-diff heuristics (reflow, moves, big tables) | Confusing reviews | Tune θ on real PRs; the source diff is always one toggle away |
| Our own spell engine differs from Hunspell (false alarms, missed misspellings), especially for German compounds | Users stop trusting spelling | Golden verdicts, the "unmunch" property and mutation bounds on real dictionaries; a mini fixture per directive; a differential test against the real `hunspell` binary if needed |
| Old dictionaries (SCOWL 2020, igerman98 2016) flag current technical words | Noise in every run | Project and personal dictionaries with model words, all-caps and identifier skipping, terminology list |
| A pinned GitHub Copilot or Codex runtime is compromised, or a new version changes its protocol (both are marked experimental and change often) | Vendor code runs with the user's rights and does its own networking; chats break after an update | Downloaded only on sign-in, never shipped; exact pins with npm's `sha512` checked before unpacking, no links extracted; updates only through a reviewed change of `ai-runtimes.json` together with the GitHub Copilot SDK version or `CODEX_VERSION` in `ai-runtimes.mjs`, with the bridge and adapter tests against fakes of both protocols and D-42's manual checks; a scrubbed environment and the runtimes' own tools off, so they act only through GitEdit's tools (section 3.11) |
| A repository's links make the opt-in link check contact this computer, the local network or a cloud metadata service (request forgery) | Requests to routers and local services from the user's machine | Off until the user turns it on per repository; only `HEAD`/`GET` without credentials; public addresses only, checked for the link and every redirect before the request (section 3.13). DNS rebinding remains open, since `net.request` does not expose the address it connects to |

## 7. Phase 0 spikes and delivery plan

### 7.1 Spikes

Run these before Phase 1 is committed. S-1 and S-2 are the critical path and can run in parallel.

| ID | Spike | Scope | Exit criteria | Size |
| --- | --- | --- | --- | --- |
| S-1 | Lossless editor | ProseMirror schema, projection and printer for paragraph, heading, list, blockquote, table and code; canonical CodeMirror state with unified undo; the codec | 100% byte-identical no-op saves on the spec plus 3 real repos. 0 changes outside the edited block in 10,000 random edits. p95 keystroke < 16 ms and open < 300 ms on a 1,000-line page. IME tested on Windows, macOS and Linux. | 2 weeks |
| S-2 | Walking skeleton | Monorepo, PAL, Electron host (fs, watcher, MessagePort), web OPFS repo worker, a 5,000-page generated repo, both tree candidates, one Playwright suite on Electron (3 OSes) plus Chromium, Firefox and WebKit | Tree < 2 s (NFR-02); zero axe violations; a directory rename on OPFS survives a crash; `persist()` behaviour recorded per browser | 2 weeks |
| S-3 | Desktop git driver | TypeScript driver + process runner; system vs bundled git on Windows with `autocrlf=true`, on macOS launched from Finder (husky hooks, GPG pinentry), and on Linux; askpass token bridge; lock retry; watcher without self-loop; an external rebase | All FR-GIT-11–15 scenarios pass on three OSes | 1–2 weeks |
| S-4 | Rendering parity and performance | `micromark-extension-github-math` round-tripping all four delimiter forms with S-1's printer; worker pipeline and block cache; GitHub API oracle on ~50 real READMEs; timings in Chromium and WebKit | ≥ 98% of blocks structurally equal to GitHub's; p95 page switch < 300 ms; rendered diff < 1 s on 10 real PRs | 1 week |
| S-5 | Web git and auth | Staging Worker with a dev GitHub App: PKCE sign-in and refresh; sparse clone + commit + receive-pack push + LFS through the proxy; PR via REST; device flow on desktop | No Authorization header in logs; GitHub accepts pushes from a shallow promisor repo; LFS object hosts work through the proxy | 1–2 weeks (may move to just before Phase 3; the push assumption should be checked early) |
| S-6 | Workspace at scale | Tree builds on GitLab `doc/` and a large slice of `azure-docs`; rename of the busiest folder page (100+ backlinks); FTS5 tokenizer and CJK checks | 0 unintended bytes changed; planning < 1 s; broken-link output matches the oracle | 1–2 weeks |
| S-7 | draw.io integration | Prune script + manifest; `gitedit.html` entry page and shim; `DrawioHost` with warm editor and render instances, in **Electron** (`gitedit-drawio://` from `app.asar`, `webRequest` and permission filters, navigation blocking) and on a second web origin with our own service worker; `DrawioNormalizer` for all three formats; overlay UX with `passThroughKeys` and focus handling | Warm open < 100 ms; no-op save writes nothing, and a one-shape edit changes only that shape's lines in `.drawio` and `.drawio.svg`; zero requests to other origins; the 404 tour passes; blank-PNG guard works; the draw.io frame runs in its own renderer process in Electron; the partitioned third-party service worker works in Chrome, Safari and Firefox | 1–2 weeks (before Phase 2) |
| S-8 | Encrypted relay (D-60) | rustls in WebAssembly as isomorphic-git's transport through our WebSocket relay: clone and push, bad certificates, flow control, relay hardening; github.com, badssl.com and the device flow live | Clone and push pass through the relay; every bad certificate refused; the relay refuses private addresses, other hosts and origins | 1 week (started 2026-12-13) |

### 7.2 Mapping to the requirement phases

| Phase (REQUIREMENTS.md section 14) | What gets built |
| --- | --- |
| 1. Core MVP (desktop) | `apps/desktop`, `platform-node`/`-electron`, `text`, `markdown`, `md-bridge`, `editor` (WYSIWYG + Source), `render` (without Mermaid zoom polish), `git` CLI driver, `workspace` (tree, config, links, assets, `WorkspaceEdit`, watch, drafts), quick open, source diff, fidelity corpus in CI. Checks (section 3.13): `spell`, `checks`, the checks worker, host dictionary downloads and the opt-in external link check, the Problems panel and the Settings screen. The web PAL stays compiling and tested at unit level so the abstraction stays honest. |
| 2. Review and diagrams | Rendered diff (`diff`), image diff, `drawio` (host, editor and render instances, normalizer, bundled webapp, update bot and CI gates), provider-github (PRs, protected branches), history and time travel, search (FTS5) |
| 3. Web shell | `apps/web`, `platform-web`, web git engine with the sparse layer, `apps/backend` (auth, proxy), sandbox domain, PWA offline, local-folder mode |
| 4. AI and quality | `llms.txt` generator, schema-driven front matter forms, AI-readability checks beyond Checks, templates, grammar for languages other than English (English: D-56), reading existing markdownlint and cspell configs into Checks |
| 5. Later | CRDT co-editing (the canonical `ChangeSet` model maps well onto Yjs), publishing, GitLab/Bitbucket providers. The AI assistant and the MCP server came forward (D-34, section 3.14) |

## 8. Feedback on the requirements

The research surfaced points where REQUIREMENTS.md could be sharper. These are suggestions only; REQUIREMENTS.md itself has not been changed.

1. **State web limits explicitly.**
   - FR-GIT-15 (hooks, credential helpers, global config) cannot be met in a browser.
   - FR-GIT-02 signing on web is at most a GitHub-signed commit.
   - There is no SSH on web.
   - Local-folder mode may need read-only git for some repository formats.
   
   A "platform capabilities" table in section 2 would turn these into accepted limits rather than open defects.
2. **Sparse clone and link maintenance interact.** On web, FR-LINK-02 can only rewrite links inside the fetched cones. The spec should say that the app warns, rather than guaranteeing repo-wide rewrites.
3. **FR-MD-05 math.** GitHub renders with MathJax and has quirks, e.g. it drops backslash escapes inside `$…$`. Suggested wording: "Use GitHub's delimiter rules; where GitHub is known to be buggy, render what the author meant and show a lint warning."
4. **FR-MD-04 Mermaid version.** Add a policy: follow the version GitHub runs.
5. **NFR-09.** macOS 13 support depends on Chromium's support, likely ending in 2027. GitHub-hosted CI no longer has macOS 13 or Windows 10 images.
6. **Secrets on web** (section 12, NFR-07). "Encrypted browser storage" does not protect against XSS. Add short-lived tokens and state the threat model honestly.
7. **NFR-02 on web.** Clarify that a cold tree may first show file names, with titles filling in, or accept the checkout-time extraction as the measurement point.
8. **Round-trip edge cases for FR-EDIT-02,** worth writing down as rules:
   - A cell edit in a padded table leaves the other rows unaligned.
   - Files with mixed line endings keep them per line.
   - Some rare edits need a whole-block reprint.
   
   See Q-06 to Q-09.
9. **Web upload limits.** Pushes over 100 MB and LFS writes on web should be a Should or Could, not implicitly Must.
10. **Unspecified details:**
    - the `.order` format (the Azure DevOps Wiki format is proposed)
    - where page assets go after FR-TREE-07 converts a leaf page to a folder page
    - what "Rename" means in title-label mode
11. **FR-AI-02.** `llms-full.txt` is a convention, not part of the llmstxt.org spec. Keeping it optional is right.
12. **Add a fidelity requirement for diagrams.** Suggested wording: "Saving an unedited diagram writes nothing. Editing one shape changes only that shape's XML. Exports are deterministic (stable ids, uncompressed XML by default)." Section 8 of the requirements currently guarantees only that files stay editable (FR-DIO-02). draw.io's raw output would otherwise make every save a noisy diff.
13. **FR-DIO-01 / NFR-11.** The draw.io canvas is a third-party component, and its WCAG 2.2 AA conformance cannot be guaranteed. The requirement should exempt the canvas: GitEdit's chrome meets AA, and editing the diagram XML is the keyboard fallback.
14. **FR-DIO-05.** Specify the placement: a full-window overlay by default, optionally a tab, with inline editing out of scope for v1 (Q-43).

## 9. Open questions

Each question has a recommended default, so none of them blocks the spikes. "Needed by" is the latest point at which a decision is required.

| ID | Question | Recommended default | Needed by |
| --- | --- | --- | --- |
| Q-01 | Accept Electron's ~120 MB installer and higher memory for rendering consistency? | Yes | Phase 1 start |
| Q-02 | Bundle git as a fallback (tens of MB, GPL-2.0 notices), or require an installed git? | Bundle as fallback (decided and built: dugite-native in `resources/git`, section 3.7 "Finding git") | Phase 1 |
| Q-03 | Code-signing entity and budget: Apple Developer ID; Azure Artifact Signing or SignPath OSS; Linux repos | Project organization; SignPath OSS if eligible | First release |
| Q-04 | Check for updates by default (the only default network call)? | Yes, with an opt-out | First release |
| Q-05 | Support horizon for macOS 13 and Intel Macs | Follow Chromium | Yearly review |
| Q-06 | Cell edit in a padded table: leave other rows ragged (minimal diff) or realign the table? | Minimal diff, plus a "Format table" action | S-1 |
| Q-07 | `lineWrap: <n>`: rewrap the whole edited paragraph, or only the edited lines? | Whole paragraph | S-1 |
| Q-08 | Mixed line endings: preserve per line, or normalize on the first edit? | Preserve | S-1 |
| Q-09 | When an edit needs a whole-block reprint, do it silently or show a notice? | Silently, with the change visible in the diff | S-1 |
| Q-10 | Which static-site-generator raw-syntax profiles ship in v1 (MkDocs, Docusaurus, Hugo, DocFX, Liquid)? | All five as detectors, off-by-default rendering | Phase 1 |
| Q-11 | Persist undo history across restarts (in the draft)? | No: since D-36 there are no drafts; undo history lasts while the page is open, and git keeps the versions | Phase 1 |
| Q-12 | After leaf → folder conversion, where do page assets go, and what does `{pageName}` mean for a folder page? | For folder pages, `{pageName}` is the folder name, so `foo.assets/` moves to `foo/foo.assets/` | Phase 1 |
| Q-13 | Write links to folder pages as `foo/README.md` or as `foo/`? | `foo/README.md` (works everywhere on GitHub) | Phase 1 |
| Q-14 | In title-label mode, does Rename change the title, the file name, or both? | Title; the file name follows only on request | Phase 1 |
| Q-15 | Dragging inside an alphabetical folder: switch to `.order` or front matter automatically? Configurable order key (e.g. `sidebar_position`)? | Switch to `.order` after confirmation; key configurable | Phase 1 |
| Q-16 | Link rewrites: Markdown only, or also `mkdocs.yml`, HTML and code? | Markdown and HTML rewritten; other files reported | Phase 1 |
| Q-17 | Case-mismatched links that work locally but break on GitHub: error or warning? | Warning with a fix action | Phase 1 |
| Q-18 | Pull strategy: `git.pullStrategy` from the repo config or the user's `pull.rebase`? | User's git config wins; repo config is the default when unset | Phase 1 |
| Q-19 | May the app offer git config changes with consent (`safe.directory`, `core.longpaths`, `git lfs install --local`)? | Yes, always with consent | Phase 1 |
| Q-20 | Workspace-trust mode that disables hooks and fsmonitor for untrusted folders? | Later; document the behaviour in v1 | Phase 2 |
| Q-21 | Register a second domain for sandboxed content? | Yes | Phase 3 |
| Q-22 | Is Cloudflare acceptable as a processor that sees tokens in transit? Seal refresh tokens? EU or self-host requirements? | Yes, with sealed refresh tokens; self-host option documented | Phase 3 |
| Q-23 | Who owns the GitHub App? List it publicly or in the Marketplace? | Project organization; public listing | Phase 3 |
| Q-24 | Allow anonymous public-repo cloning through the proxy? | Require sign-in | Phase 3 |
| Q-25 | GitHub Enterprise Server and GHE.com in v1? | Self-host only, later | Phase 3 |
| Q-26 | Web limits for large and LFS repos; LFS writes on web in v1? | LFS read only in v1; steer large repos to desktop | Phase 3 |
| Q-27 | On web, accept GitHub-signed commits for repos that require signing? | Yes, as an explicit option | Phase 3 |
| Q-28 | Remote images: load by default (like GitHub) or click-to-load for privacy? | Load by default, with a privacy setting. Built: Settings "Images from other websites: Load \| Click to load", enforced by the render pipeline, the DOM commit and the editor's image node view rather than the CSP, and remembered per page for the session (sections 3.4, 3.5, 3.11) | Phase 1 |
| Q-29 | Math escapes: render what the author meant, or copy GitHub's behaviour? | Author's intent, plus a lint warning | S-4 |
| Q-30 | Mermaid: track GitHub's version or the latest? | GitHub's version | Phase 1 |
| Q-31 | Toggle task-list checkboxes in Read mode (writes the file)? | Yes, as a small `WorkspaceEdit` | Phase 1 |
| Q-32 | Precache Mermaid, MathJax and draw.io for the offline web app? | Lazy precache after first use | Phase 3 |
| Q-33 | Crash reporting: "copy diagnostics" only, or opt-in reports to a self-hosted GlitchTip or Sentry? | Copy diagnostics in v1 | First release |
| Q-34 | Plugins: built-in only in v1? | Yes | Phase 1 |
| Q-35 | Default draw.io UI: `simple` (discoverable) or `min` (minimal)? | `simple`, with `min` as a setting | S-7 |
| Q-36 | Should the diagram editor follow the app theme? And which export theme do `.drawio.svg` files get: `auto` (adaptive colours, draw.io's default) or `light`? | Editor follows the app; exports use `light` unless the repo config says `auto` (built: live switch, `diagrams.svgTheme`) | S-7 |
| Q-37 | New diagrams with uncompressed XML? Keep existing compressed files compressed, or decompress them on first edit? | Uncompressed for new files; keep what exists (built: changed pages of a compressed page or file are compressed again) | S-7 |
| Q-38 | Allow remote images and web fonts inside diagrams (a privacy setting, like Q-28)? | Blocked by default; images are embedded instead | Phase 2 |
| Q-39 | Diagrams: save only on explicit Save, or autosave to the working tree? | Write to the working tree as the user edits; no Save, no drafts (D-36, superseding "explicit Save plus recovery drafts") | Phase 2 |
| Q-40 | Accept about 23 MB extra installer size, including all 58 draw.io languages and all templates (CC BY attribution)? | Yes | Phase 2 |
| Q-41 | draw.io update cadence: monthly plus security fixes, or weekly like upstream? | Monthly plus a security fast path | Phase 2 |
| Q-42 | Contact jgraph for written permission to use the "draw.io" name, and to request small embed features (`setDarkMode`, page selection for `xmlsvg`)? | Yes, before the first release with diagrams | Phase 2 |
| Q-43 | Diagram editor placement: full-window overlay by default, optional tab, no inline editing in v1? | Yes | S-7 |
| Q-44 | Bundle the German dictionaries (GPL-2.0 OR GPL-3.0) in the installer, so German works offline from the first start? | No: pinned, checksum-verified download on demand; revisit with legal advice | First release with Checks |
| Q-45 | Swiss German: the de-CH dictionary contains `Straße` and rejects `Strasse`. Offer an "ss for ß" mode, or another de-CH source? | Accept ss wherever ß is correct. Built, always on for de-CH (and `de-LI`) pages: `createSpellingEngine` accepts `ss` where the dictionary has ß, keeps accepting ß, and suggests ss (section 3.13) | Phase 1 |
| Q-46 | Mixed-language pages: are page language plus several active languages enough, or is per-paragraph language detection needed? | Page language and several languages; per paragraph, an installed alternate language (the user's or the repository's) that accepts more of the paragraph's words checks it too (F33, section 3.13) | Phase 2 |
| Q-47 | Grammar and style layer: Harper (offline, WASM, English only) and/or LanguageTool (many languages, needs a server)? | Harper for English first, off by default (decided and built: D-56, bundled, English pages only, section 3.13); LanguageTool is not used | Phase 4 |
| Q-48 | Live checks while typing for cheap rules (current paragraph's spelling, conflict markers)? | Answered by D-57: behind a setting (Settings › Spelling "Check while typing", off by default), the open page with the rules that read only the page (spelling, glossary, conflict markers, secrets), whole page after each pause in typing (about one parse of the page in the worker) | Built |
| Q-49 | A summary before committing or publishing ("2 broken links, 1 possible secret"): warn only, or block on errors? | Answered by D-55: the commit form's summary warns only; `commit.block` in `checks.json` (Settings > Checks "Stop commits with a possible secret": `["safety"]`) blocks on the rules it lists | Done (commit; publishing has no summary) |
| Q-50 | Serve the dictionaries from our own bucket instead of jsDelivr? | jsDelivr with pinned versions and SHA-256; a mirror only if jsDelivr becomes unreliable | First release with Checks |

## Appendix A: Version snapshot (2026-09-29)

✓ means the version was re-checked on the npm registry while this document was written. The others come from the research agents' own registry checks on the same day. Re-pin everything at project setup.

| Package | Version | | Package | Version | |
| --- | --- | --- | --- | --- | --- |
| electron | 44.4.5 | ✓ | electron-builder | 26.15.3 | ✓ |
| typescript | 7.0.2 | ✓ | vite | 8.3.1 | ✓ |
| react | 19.3.0 | ✓ | react-aria-components | 1.21.1 | ✓ |
| @headless-tree/react | 1.7.0 | ✓ | @tanstack/react-virtual | 3.14 | |
| zustand | 5 | | @lingui/core | 6.8 | |
| birpc | 4.2.0 | ✓ | vite-plugin-pwa | 1.3 | |
| @codemirror/state | 6.7.6 | ✓ | @codemirror/view | 6.43.13 | |
| @codemirror/merge | 6.12.2 | ✓ | @codemirror/lang-markdown | 6.5.2 | |
| prosemirror-view | 1.42.6 | ✓ | prosemirror-model | 1.25.12 | |
| prosemirror-tables | 1.8.5 | | @tiptap/core (optional) | 3.31.3 | |
| micromark | 4.0.3 | ✓ | mdast-util-from-markdown | 2.0.3 | ✓ |
| micromark-extension-gfm | 3.0.0 | | hast-util-to-mdast | 10.1.2 | |
| remark-rehype | 11.1.2 | | hast-util-sanitize | 5.0.2 | |
| rehype-raw | 7.0.0 | | github-slugger | 2.0.0 | |
| katex | 0.18.9 | ✓ | mathjax | 4.1.3 | |
| shiki | 4.4.3 | ✓ | mermaid (pin to GitHub's) | 11.17.x (latest 12.0.0 ✓) | |
| dompurify | 3.4.16 | ✓ | @panzoom/panzoom | 4.6.2 | |
| diff | 9.0.0 | | @sanity/diff-match-patch | 3.2.1 | |
| isomorphic-git | 1.42.3 | ✓ | dugite / dugite-native | 3.3.3 ✓ / v2.56.1 ✓ (shipped, `apps/desktop/bundled-git.json`) | |
| @parcel/watcher | 2.6.0 | ✓ | @octokit/core | 7.0.8 | |
| @octokit/graphql | 9.0.5 | | hono | 4.13.11 | ✓ |
| yaml | 2.9.1 | ✓ | ignore | 7.0.10 | |
| picomatch | 4.0.7 | | ajv | 8.20 | |
| @cfworker/json-schema | 4.1.1 | | @sqlite.org/sqlite-wasm | 3.53.4-build1 | ✓ |
| minisearch | 7.2.0 | | fuzzysort | 4.0.2 | ✓ |
| @jsquash/webp | 1.5.0 | | markdownlint (not used: Checks, 3.8) | 0.41.1 | |
| pnpm | 12.8.1 | ✓ | turbo | 2.11.5 | ✓ |
| vitest | 5.0.2 | ✓ | @playwright/test | 1.63.0 | ✓ |
| fast-check | 4.10.2 | | oxlint / oxfmt | 1.86 / 0.71 | |
| draw.io webapp (jgraph/drawio; avoid 24.8.6–25.x) | v32.6.1 | | commonmark-spec | 0.31.2 | |

**AI (D-34, 2026-10-15; D-42, 2026-10-22).** Desktop only, bundled by Vite: `@anthropic-ai/sdk` 0.133.0 (MIT) and
`@github/copilot-sdk` 1.0.25 (MIT, with `vscode-jsonrpc` 8.2.1; it declares `zod` but never imports it; its `koffi` is stubbed, its per-platform
runtime packages are not installed) in the host, `@modelcontextprotocol/server` 2.3.1 with `@modelcontextprotocol/core`
2.3.1 (Apache-2.0) and `zod` 4.6.7 (MIT) in the `--mcp` relay. Their licences, and those of the libraries the MCP SDK
bundles, ship in `dist/licenses`. The GitHub Copilot runtime (`@github/copilot-sdk-<platform>` 1.0.25, GitHub Copilot
CLI License) and the Codex runtime (`@openai/codex` 0.163.0, Apache-2.0) are not shipped: the app downloads the pinned
tarball from registry.npmjs.org on the first sign-in and checks npm's sha512 integrity (`ai-runtimes.json`).

**Spelling (D-33, 2026-10-11).** The Hunspell-compatible engine is our own (`@gitedit/spell`), not a dependency. The dictionaries come from [wooorm/dictionaries](https://github.com/wooorm/dictionaries): all 30 catalogue packages were published from one commit (`a7c018c`) and are pinned by version and per-file SHA-256 in `packages/spell/src/catalogue.json` (read through `catalogue.ts`), each hash matching the one jsDelivr reports. Every `.aff` declares `SET UTF-8`. The four English entries set `foldDiacritics` (section 3.13).

| Languages | Packages | Version | Licence | Source |
| --- | --- | --- | --- | --- |
| en-US (bundled) | `dictionary-en` | 4.0.0 | MIT AND BSD | SCOWL 2020.12.07, size 60 |
| en-GB (`-ise`), en-AU, en-CA | `dictionary-en-gb`, `-en-au`, `-en-ca` | 3.0.0 | MIT AND BSD | SCOWL, same `.aff` as en-US |
| de-DE, de-AT, de-CH | `dictionary-de`, `-de-at`, `-de-ch` | 3.0.0 | GPL-2.0 OR GPL-3.0 | igerman98 20161207; the de-CH list keeps ß, so the checks engine adds a Swiss mode that also accepts ss (Q-45) |
| fr, es, it, nl, pt-BR, pt-PT, pl, sv, da, nb, nn, cs, sk, ru, uk, tr, hu, el, ro, ca, hr, bg, sl | `dictionary-<lang>` (pt-BR is `dictionary-pt`, pt-PT `dictionary-pt-pt`) | 2.0.0 to 6.0.0 | Per package: MPL, LGPL, GPL, BSD, CC-BY, SISSL or MIT | Download on demand only |

## Appendix B: Key references

- GitHub: [PKCE support](https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication/) · [SPA support roadmap item](https://github.com/github/roadmap/issues/1153) · [authorizing OAuth apps and device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) · [refreshing user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) · [math syntax](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/writing-mathematical-expressions) · [Markdown API](https://docs.github.com/en/rest/markdown/markdown) · [REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
- Git: [protocol v2](https://git-scm.com/docs/gitprotocol-v2) · [git status](https://git-scm.com/docs/git-status) · [partial clone](https://github.blog/open-source/git/get-up-to-speed-with-partial-clone-and-shallow-clone/) · [Git LFS batch API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md) · [isomorphic-git partial clone issue](https://github.com/isomorphic-git/isomorphic-git/issues/1123) · [dugite-native](https://github.com/desktop/dugite-native) · [gitoxide crate status](https://github.com/GitoxideLabs/gitoxide/blob/main/crate-status.md)
- Shells: [Electron release schedule](https://releases.electronjs.org/schedule) · [Electron security](https://www.electronjs.org/docs/latest/tutorial/security) · [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) · [Tauri webview versions](https://v2.tauri.app/reference/webview-versions/) · [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/) · [Document Isolation Policy](https://developer.chrome.com/blog/document-isolation-policy) · [FileSystemObserver](https://developer.chrome.com/blog/file-system-observer)
- Editor and Markdown: [CodeMirror `lineSeparator`](https://codemirror.net/docs/ref/#state.EditorState^lineSeparator) · [Tiptap Markdown](https://tiptap.dev/docs/editor/markdown) · [Milkdown round-trip issue](https://github.com/Milkdown/milkdown/issues/2396) · [hast-util-to-mdast](https://github.com/syntax-tree/hast-util-to-mdast) · [comrak](https://github.com/kivikakk/comrak) · [state of math in Markdown](https://nschloe.github.io/2023/11/16/the-state-of-math-in-markdown.html)
- Rendering and diff: [hast-util-sanitize](https://github.com/syntax-tree/hast-util-sanitize) · [Shiki regex engines](https://shiki.style/guide/regex-engines) · [Mermaid security advisories](https://github.com/mermaid-js/mermaid/security/advisories) · [@codemirror/merge](https://github.com/codemirror/merge) · [GitHub rendered prose diffs](https://github.blog/news-insights/product-news/rendered-prose-diffs/)
- draw.io: [jgraph/drawio](https://github.com/jgraph/drawio) · [LICENSE](https://github.com/jgraph/drawio/blob/dev/LICENSE) · [README (license, trademark)](https://github.com/jgraph/drawio/blob/dev/README.md) · [security advisories](https://github.com/jgraph/drawio/security/advisories) · [embed mode](https://www.drawio.com/doc/faq/embed-mode) · [URL parameters](https://www.drawio.com/doc/faq/supported-url-parameters) · [editor configuration](https://www.drawio.com/doc/faq/configure-diagram-editor) · [dark mode on GitHub](https://github.com/jgraph/drawio-github/blob/main/DARK-MODE.md) · [drawio-desktop LICENSE](https://github.com/jgraph/drawio-desktop/blob/dev/LICENSE)
- draw.io integrations: [vscode-drawio DrawioClient](https://github.com/hediet/vscode-drawio/blob/main/src/DrawioClient/DrawioClient.ts) · [vscode-drawio update workflow](https://github.com/hediet/vscode-drawio/blob/main/.github/workflows/update-drawio.yml) · [GitLab drawio code](https://github.com/gitlabhq/gitlabhq/tree/master/app/assets/javascripts/drawio) · [BookStack drawio.ts](https://github.com/BookStackApp/BookStack/blob/development/resources/js/services/drawio.ts) · [docToolchain IntelliJ plugin](https://github.com/docToolchain/diagrams.net-intellij-plugin) · [deterministic SVG request (declined)](https://github.com/jgraph/drawio/issues/5745) · [Electron protocol API](https://www.electronjs.org/docs/latest/api/protocol)
- Backend: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [isomorphic-git cors-proxy](https://github.com/isomorphic-git/cors-proxy) · [Trusted Types](https://developer.mozilla.org/en-US/docs/Web/API/Trusted_Types_API)
- Workspace: [sqlite-wasm persistence](https://sqlite.org/wasm/doc/trunk/persistence.md) · [headless-tree](https://headless-tree.lukasbach.com/) · [Ajv and CSP](https://ajv.js.org/security.html) · [llms.txt](https://llmstxt.org/) · [Azure DevOps wiki `.order`](https://learn.microsoft.com/en-us/azure/devops/project/wiki/wiki-file-structure?view=azure-devops) · [vscode-markdown-languageservice](https://github.com/microsoft/vscode-markdown-languageservice)

The prototype scripts behind the *measured* numbers are in the session's scratchpad; they are not part of the repository.
