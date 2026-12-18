# @gitedit/app

The one shared React app (D-04): router, shell, screens, overlays, the `AppServices` contract and its two
implementations (mock and real), and the worker entries. It runs inside Electron (`apps/desktop`) and in a plain
browser against the mock (`pnpm dev:web`). **Status: router, shell, gallery and the data-driven mock are
implemented; the real services, git, compare and merge included, run the desktop app.**

## Structure

| Path | What it holds | Owner |
| --- | --- | --- |
| `src/services/types.ts` | **`AppServices`** (app, repositories, accounts, settings, workspace, search, pages + `PageEditSession`, diagrams, git, compare, merge, tasks, system, notifications, invalidations) and every view type the screens render | app-services (contract changes reviewed by the screen owners) |
| `src/services/context.tsx` | `ServicesProvider`, `useServices`, `useObservable`, `useQuery` | app-services |
| `src/services/errors.ts` | `describeError`, `toAppErrorView`, `GuidedActionId` (error code -> guided action; a code with causes that need different help picks its guide by `details.reason`, such as `CONFIG_INVALID` / `identity`) | app-services |
| `src/services/format.ts` | dates, sizes, sync labels, plurals, typographic minus | app-services |
| `src/services/attributions.ts` | `appAttributions()`: the credits of the About dialog (the mark, draw.io, the AI's draw.io knowledge from drawio-mcp, the built-in English (US) dictionary), shared by the real and the mock services | app-services |
| `src/services/checksFiles.ts` | Settings → Checks: the repository's checks files (`CHECKS_FILE_PATHS`, starters, `checksFilesView`: exists, word count, `checks.json` problems), shared by the real and the mock `ChecksService` | app-services |
| `src/services/commitChecks.ts` | `commitChecksView`, `NO_COMMIT_CHECKS`: what `ChecksService.checkCommit` returns (errors and warnings, and the problems of the `commit.block` rules); `blocksSecrets`, `withSafetyBlock`: the Settings switch over `commit.block`; shared by the real and the mock service (F32, D-55) | app-services |
| `src/services/checksLive.ts` | The checks while typing (FR-CHECK-23, D-57): `LIVE_DELAY_MS` (the pause in typing after which the open page is checked), `isLiveRule`, `LIVE_RULE_SET`; shared by the checks worker and the real and mock `ChecksService` (`UserSettings.checksWhileTyping`; real: per open page one `checkText` with `live` at a time, live-only pages never stale and dropped when their editor closes; mock: in-thread from `sync`) | app-services |
| `src/services/checksAnchor.ts` | `reanchorThrough`: a listed problem through one change of its page (`reanchor` of `@gitedit/checks`, then a second look near where only the edits before it moved it when its place fell into a replaced range), shared by the real and the mock `ChecksService` | app-services |
| `src/services/mock/` | `createMockServices({ latencyMs, startWithRepository, now, writeDelayMs, seedDrafts, seedProblems, seedChecksFiles, gitProgram, updates, dictionaries })` (edit sessions write to the in-memory working tree `writeDelayMs` after the last change, D-36), data from the boards' section 8 (`data/*.ts`; the Problems board in `data/problems.ts`, a tiny inline Hunspell dictionary in `data/spelling.ts`, a grammar stand-in in `data/grammar.ts`), mock controls (`simulateExternalChange`: another program writes a file, an open page takes it marked; `failNext`, `startMergeSession`, `repoFile`, `writeRepoFile`); `checks.ts` runs the real `@gitedit/checks` rules in-thread, each page with the `conflict-marker-size` its `.gitattributes` give it (`attributes.ts`: a subset of git's rules, also used by the tests' memory host) | app-services |
| `src/services/real/` | `createRealServices(deps, overrides)` / `composeRealServices`: app info, repositories, accounts (PAT; a sign-in or sign-out in another window arrives through `deps.accounts.onChange`), settings, workspace, search, pages + edit sessions (`session.ts`: every change written to the working tree 500 ms after the last one, at most 2 s; changes on disk taken at once and marked; D-36) over the workers and the host; `context.ts` holds the repository's change marks (`ctx.marks`), `flushWrites()` (before every git operation) and `ownOperation()` (reloads caused by GitEdit's own git operations get no marks); git (`gitState.ts` shared state, `git.ts`, `gitBranches.ts`, `gitDiff.ts`, `history.ts`), `compare.ts` and `merge.ts` over the host's git calls (`gitHost.ts`: `AppGitHostApi`) and the markdown worker's diff / merge models; `checks.ts` (the ChecksService over the checks worker and the host: runs, re-anchoring, fixes through the session's `incoming` or a `textEdits` workspace edit, dictionaries, the checks files; changes known only as texts are re-anchored through `diffTextEdits` of `@gitedit/workspace`, one edit per changed region; what the user does while a run goes on wins over its results: a per-run journal of fixed pages, rules turned off and words added is applied when they arrive, and "ignore once" filters them; "Run again" runs `state.rerunScope`, the last scope widened to the pages that may be out of date; personal-word changes run one at a time); `shell.ts` also holds `app.gitProgram` (Settings > Git over the host's v4 calls) and `app.updates` (Settings > Updates over `deps.updates`, desktop `MainApi` v6, D-35); `RealServicesOverrides` can replace git, compare or merge; `composeRealServices(...).reconnectHost` reconnects a window to a host restarted after a crash (B3: its repositories opened on the new connection first, then the shell attaches the new ports, the git state is read again and failed page writes are written; the workers' `attachHost` switches their one `SwitchableRpc`) | app-services |
| `src/services/changeMarks.ts` | `ChangeMarks` / `FileMarks` (FR-AI-27, FR-REPO-09, D-36): the marks of changes by AI and by other programs per file for the run, with the text they refer to; mapped through every change, dropped when the marked text is replaced, synced by a diff when the file changed while closed, cleared for committed paths; `summary` feeds `pages.changeMarks` (purple dots in the page tree and Changes); shared by the real and the mock services | app-services |
| `src/router.ts` | hash router; one route per designed screen, overlays in the URL (`overlay=`, `o.*` params) | app-shell |
| `src/store.ts` | `useUiStore` (zustand: panel widths, tree expansion, transient UI) | app-shell |
| `src/shell/` | `AppShell` (with the draggable left-panel divider: width in the `treeWidth` setting, 280 minimum; the Problems panel's place at the bottom of the main column), `PageTreePanel`, `StatusBar`, `WindowControls` (desktop window buttons and drag areas, `window-frame.css`) | app-shell (tree: workspace-ui; status bar: git-ui) |
| `src/checks/` | Checks UI outside the page (D-33): `ChecksEntry` (the status bar's Run checks menu, progress with Cancel, the problem count that shows or hides the panel, "may be out of date" with Run again; `runAnnouncements.ts`: the polite live region's run results), `panel/` (`ProblemsPanel`: header with severity toggles, All pages \| This page, category, Autofix, the Run checks split button, Clear all, the resizable divider; `ProblemsList`: virtualized tree of pages and problems with a roving tab stop and sticky page rows; `model.ts`: filters, counts, texts; `store.ts`: the panel's UI state, bound to the repository by `ProblemsPanelSlot` while the panel is closed too; `follow` selects the active problem; open state and height are the `problemsPanel` setting), `reveal.ts` (go to a problem: `revealProblem`, which the panel's selection follows, and the page screen's `useRevealStore`; a request is dropped when the location moves off its page before it was handled, and when another repository opens; from another screen the panel of the page screen takes the focus back to the problem's row), `ChecksGallery.tsx` (footer states for `#/gallery`) | app-shell |
| `src/App.tsx` | screen switch; every screen but Welcome is `React.lazy` (own chunk: editor, CodeMirror, diff views and the gallery stay off the first screen), the Page screen is preloaded when idle | app-shell |
| `src/screens/welcome/` | Welcome | screens: repo |
| `src/screens/setup/` | Setup "Where do your docs live?" | screens: repo |
| `src/screens/page/` | Page Read / Edit / Source; checks problems on the page (`problems.ts`: `ProblemView` → editor problems and card actions; `edit/useEditorProblems.ts`: underlines, the card's fixes through `checks.applyFix` (held back in `edit/sharedEditor.ts`) and actions, "go to problem", F8 / Shift+F8 from outside the editor, the browser spellchecker (off once the page was checked, and while "Check while typing" is on); `read/readReveal.ts`: Read highlight with the CSS Custom Highlight API, F8 in Read; `read/ReadFind.tsx` + `read/findText.ts` (named apart from `ReadFind.tsx`: on Windows and macOS `./ReadFind` would resolve to it): find on the page in Read and History's old versions (Mod+F, F49, FR-EDIT-17), matches highlighted with the same API; the outdated-problem note in `PageScreen`) | screens: page (editor team for Edit/Source bodies) |
| `src/screens/folder/` | plain folder index | screens: workspace-ui |
| `src/screens/file/`, `src/files/`, `src/services/fileTypes.ts` | Files that are not pages, read-only (FR-ASSET-12..14, D-40): the File screen (`#/file?path=…&rev=…`: breadcrumb, Compare with previous version, Reveal in file manager, kind line, the viewer), `FileView` (images, PDF pages through pdf.js in `PdfView` with their text selectable and Find in PDF (Mod+F, F37), video, audio, Word and PowerPoint in the viewer frame through `office/OfficeView`, with their simple view and the reason when the frame cannot show them, tables in the virtualized `TableGrid` with sheet tabs, code with line numbers, no preview with the reason; `Loading` shows what is happening, with a progress bar when it is known), `office/host.ts` (the pool of viewer frames on `files.viewerUrl`, moved into a view with `moveBefore()` so what they rendered is kept by content key while the app runs), `FileCompare` (the diff's Preview view: both versions side by side, scrolled together, Word and PowerPoint in two frames, tables aligned row by row), `useFilePreview` / `useFileCompare` (the queries); `previewTypeOf` (what a file is shown as) | app-shell / diff-ui |
| `src/screens/changes/` | Changes, review and commit; the summary before a commit (`useCommitChecks`: `checks.checkCommit` of `commitCheckRequest`'s pages 400 ms after the changes changed, and always when Commit is pressed (a cancelled check stops the commit); `commitChecksSummary` words it; problems of `commit.block` rules disable Commit; FR-CHECK-21, D-55) | screens: git-ui |
| `src/screens/compare/` | Compare revisions | screens: diff-ui |
| `src/screens/history/` | page history, time travel | screens: git-ui |
| `src/screens/merge/` | resolve conflicts | screens: merge-ui |
| `src/screens/graph/` | Git graph (every branch, lanes in `layout.ts`, view model in `model.ts`) and the commit diff (`CommitScreen`; a commit's changes are a `parentOf` → `commit` compare session, `commitChanges.ts`) | screens: git-ui |
| `src/screens/settings/` | Settings (Settings board): `SettingsScreen` (Back to the screen it was opened from, `backTarget.ts`; section list; "Reset all settings…"), the sections (`sections.tsx`: Appearance, Pages and editing, Changes and compare, Diagrams; `SpellingSection`, `ChecksSection`, `GitSection`, `AccountsSection`, `UpdatesSection`), the dialogs "Add a spelling language" (`AddLanguageDialog`, downloads in `dictionaryDownloads.ts`) and "My dictionary" (`PersonalWordsDialog`); every control writes `UserSettings` or the checks service at once | app-shell |
| `src/overlays/OverlayHost.tsx` | `OverlayHost`: shows the overlay the URL names; each overlay (QuickOpen, BranchMenu, BranchPicker, PageMenu, CommitPicker, MergeStart, …) has a file of its own in `src/overlays/`, the tree context menu is `src/tree/TreeContextMenu.tsx` | app-shell |
| `src/overlays/Search.tsx` | Search · Ctrl/⌘ Shift F (`overlay=search`, `o.q` = query to start with; FR-SRCH-01, D-32): Quick open's palette over `search.fullText`, folder / tag / status menus, hits with a highlighted snippet under their section, ↵ opens the page at that section. Quick open hands its query over (Ctrl/⌘ Shift F, "Search page text for …") | app-shell |
| `src/overlays/DiagramViewer.tsx` | The read-only diagram viewer overlay (`overlay=diagram-view&o.path=…`, `o.rev` for old versions): what a click on a diagram in Read mode or time travel opens; the picture with zoom and pan (`attachDiagramZoom`), "Edit diagram" switches to the editor (working tree only) (FR-DIO-05) | app-shell |
| `src/overlays/DiagramEditor.tsx`, `diagramStore.ts`, `diagramWrites.ts` | The draw.io editor overlay (`overlay=diagram&o.path=…`): near-full-window dialog over `@gitedit/drawio/dom`; every change written to the file 1 s after draw.io's last change (`DiagramWriteQueue`), from draw.io's autosave XML, the image rendered in the hidden render instance (its own host and process on the desktop), Ctrl/Cmd+S at once; Close, Escape and Mod+W close at once and the write finishes after (a failure keeps the diagram for "Open again", `keepUnsavedDiagram`; D-36); new diagrams from the slash menu (`o.page`+`o.new`) and from the tree (`o.create=<path>`), created by their first write (`.drawio.png` by default); the image shows the page chosen for the file in "Image shows" (`gitedit-image-page`, F22, D-54), else the export page (`diagrams.exportPage()`, user setting `diagramImagePage`), without switching the open page (FR-DIO-01..05, 07, D-27); images use the repo's export options (`diagrams.transparent`, `svgTheme`, `border`; FR-DIO-09) and the header warns "Image made smaller" when draw.io drew a PNG below the diagram's size (B6); draw.io follows a light/dark change at once (Q-36); changes on disk loaded at once with a note, a file deleted on disk offers Put it back (FR-REPO-09, D-36); "Rename file" renames the open file and its links (`DiagramRenameDialog.tsx`); draw.io comes from the warm editor pool (`src/diagrams/editorPool.ts`, D-30) | app-shell |
| `src/diagrams/`, `src/screens/diagram/`, `src/services/diagramRendering.ts` | Diagrams outside the editor (FR-DIO-03, FR-DIO-06): "New diagram" naming, plain `.drawio` references and previews (`plainDiagrams.ts`), the page notice with "Convert to .drawio.png" (the default format; `PlainDiagramsBanner`, `actions.ts`), the diagram viewer screen (`#/diagram?path=…`), the picture of a diagram file (`useDiagramPicture`, shared with the viewer overlay), and the services' shared `DrawioRenderer` (previews, conversion images); the warm draw.io editor (`editorPool.ts`, one `DrawioEditorPool` per services) and its preload (user setting `diagramEditorPreload`, D-30): on idle after start-up where the editor's frame has a process of its own (`DiagramEditorPreload`, `diagrams.editorIsolated`: desktop), otherwise on the first hover or focus of an "Edit diagram" action (`useWarmDiagramEditor`) | app-shell |
| `src/overlays/UnusedFiles.tsx` | "Unused files" (`overlay=unused-files`, `o.folder` = only that folder; FR-ASSET-09, not designed): the images, diagrams and other files no page links to or shows (`workspace.unusedFiles`) with size, all ticked but diagrams (documents of their own) and files that appear while it is open; a delete that would break a link a page added meanwhile goes through the preview; "Delete N files" deletes the ticked ones as one undoable change. Opened from the repository menu, a folder's, folder page's or home's context menu (that folder) and the command `app.findUnusedFiles` | app-shell |
| `src/overlays/recovery/` | "Recover unsaved changes" (`overlay=recovery&o.item=page:<path>`, NFR-05, D-28, D-36): drafts that earlier versions kept (nothing writes drafts any more); `RecoveryDialog` (every kept draft vs the disk, Restore writes it into the file / Discard / Discard all / Decide later), `RecoveryPrompt` (opens it once after a repository opened with such drafts), `items.ts` (`RecoveryItem`, `RecoverySource`, `registerRecoverySource`: pluggable kinds), `pageItems.tsx` (pages), `diagramItems.tsx` + `DiagramDraftCompare.tsx` (diagram drafts as pictures, `o.item=diagram:<id>`), `sources.ts` (registers both), `store.ts` (the pending prompt, `openRecovery`) | app-shell |
| `src/export/` | Print and export (FR-MD-13): `actions.ts` (`exportPages`: the Save dialog first, then the document, then a message naming the file; `printPages`; while one runs a message with Cancel, and a second run only asks to wait; `exportFileName`), `document.ts` (`pagesOfNode`: a node and every page below it in tree order; `buildPagesDocument`: each page's current text rendered like Read mode, pictures through `pages.assetBytes`, plain `.drawio` files as their rendered picture, Mermaid in the light theme, images from other websites as Read mode shows them, then `@gitedit/render/dom` `buildExportDocument`; a page of a folder that cannot be read is left out and named, repository pictures over 200 MB together are `TOO_LARGE`), `styles.ts` (the inlined stylesheets, its own chunk) | app-shell |
| `src/components/` | `Rendered` (Trusted Types commit of rendered HTML), `remoteImages` (the per-page gate for images from other websites, Q-28: setting plus what the user loaded this session, shared by Read, previews, diffs and the editor), `Breadcrumb`, `DiffView`, `compare/` (`CompareDialog`, `ComparePanes`, `PageDiffCompare`, `DiagramCompare` (pictures of the disk version and of diagram XML): the compare-and-decide dialog frame of D-28, shared by recovery and the diagram side) | app-shell / diff-ui |
| `src/gallery/GalleryScreen.tsx` | `#/gallery`: links to every designed state (`DESIGNED_STATES`: the boards, Problems and ProblemsFooter, each Settings section and dialog and the Git and Checks variants, plus the recovery dialogs; an entry's `search` adds the dev:web options it needs) and every status bar checks state | app-shell |
| `src/web/` | The web app's parts (`AppInfoService.web`, apps/web; the "Web App" boards): `DesktopInvite.tsx` + `invites.ts` (the desktop app's invitation where the web leaves a feature out: the agent button and Ctrl L, Suggest in Changes, links to other websites in Settings > Checks; WebDesktopInvite), `WebAiSection.tsx` (Settings > AI on the web, WebSettingsAI), `DemoBanner.tsx` (WebEditorDemo), `UpdatePrompt.tsx` ("Reload to update", WebEditorUpdate), `WebStart.tsx` (the start page instead of Welcome, WebStart), `WebOpenRepoDialog.tsx` (a public repository by its HTTPS address, WebOpenRepo), `WebHowItWorksDialog.tsx` (WebHowItWorks), `WebSignInDialog.tsx` (sign in to a git host: GitHub's code with "Stay signed in", a token for GitLab.com, Bitbucket, Azure DevOps and Codeberg, "Other server" with the relay note; WebSignIn; `accounts.signIn` / `signInToHost`), `repoFolders.ts` (a repository's folder in the browser, `/repos/<host>+<owner>+<name>`, and its git host as the place shown), `LeftOutFiles.tsx` (the page tree's card and list of files a clone left out as too large for the browser, WebLeftOut). Read-only repositories (`CurrentRepository.readOnlyReason`, `services/readOnly.ts`) leave out the write actions of the tree, the page menu and the folder page. dev:web `?web=1` (`&web-demo=1`, `&web-update=1`, `&web-invite=ai`, `&web-first=1`, `&web-read-only=1`, `&web-left-out=1`) | app-shell |
| `src/lib/trusted.ts` | Trusted Types policies `gitedit-html`, `gitedit-worker` | app-shell (security review required) |
| `src/workers/` | `api.ts` (`WorkspaceWorkerApi`, `MarkdownWorkerApi`, `ChecksWorkerApi`, events), `host.ts` (`AppHostApi`, the structural host contract), `hostPorts.ts` (PAL ports over the host), `workspaceCore.ts` / `markdownCore.ts` / `checksCore.ts` (worker logic, `@gitedit/app/workers/core`; the workspace worker also keeps the quick-open and full-text indexes, both of the pages the page tree shows (the tree's file filter: docs root, `include`, `exclude`, no agent files), while the link index keeps every page; `savePage` answers once the file is written, and a written page is indexed when writes pause (3 s), re-parsing only around the change; a page the Markdown parser throws on (thousands of nested quotes, R3-15) is left out of the full-text and link indexes and reported, the pages after it are indexed all the same, and the bytes it threw on are not parsed again (`fullTextFailed`, R3-14; the index holds nothing of a page while its failing bytes are remembered, also when a repair of it was saved and then discarded); `diskChange` merges and diffs a change made outside GitEdit.md to an open page off the main thread; `watcherIdle()` waits for the watch pipeline only, `idle()` also for that indexing (D-36); `checksCore.ts` runs `@gitedit/checks` with `createSpellingEngine` over `@gitedit/spell`, each page with its `conflict-marker-size` from one `gitConflictMarkerSizes` host call per run, and with "Check grammar and style" on lints each page's grammar texts first with the checker `loadGrammar` gives (`loadHarperGrammar`: Harper, imported on first use; FR-CHECK-22, D-56)), `searchDocument.ts` (a page as the full-text index sees it, shared with the mock), `fullTextSnapshot.ts` (the full-text index kept in app data between sessions, F36: loaded before the first search, then only pages whose blob oid changed are read again; deleted with the repository's Recent entry), `checksIgnore.ts` ("ignore once" keys: the quote only as SHA-256 hashes, `sha256.ts`, never as text; keys of an earlier version are hashed when loaded), `workspace.worker.ts`, `markdown.worker.ts`, `checks.worker.ts`, `spawn.ts` | app-services |
| `dev/` + `vite.web.config.ts` | dev:web entry (mock services, port 5317) | app-shell |

## Routes and designed states

| Board (design-specs) | Location |
| --- | --- |
| Welcome | `#/welcome` |
| WebStart, WebOpenRepo, WebHowItWorks (the web app, `app.info.shell` `web`) | `#/welcome` instead of Welcome; `#/welcome?dialog=open-repository\|how-it-works\|sign-in` (`&host=gitlab\|bitbucket\|azure\|codeberg\|other` for sign-in; dev:web `?web=1`, `&web-first=1` a first visit with the demo) |
| Setup | `#/setup?path=<absolute folder>` |
| Main / Edit / Source | `#/page?path=docs%2Fguides%2Fdeploy.md&mode=read\|edit\|source` (Read and Edit are app-wide, `settings.pageMode`: the page adopts `read` / `edit` and drops it from the URL; without `mode` a page opens in the current mode) |
| PageMenu, QuickOpen, Branch, BranchPicker, MergeStart | `#/page?...&overlay=page-menu\|quick-open\|branch-menu\|branch-picker\|merge-start` |
| Recover unsaved changes (not designed, D-28; only drafts of earlier versions since D-36) | `#/page?...&overlay=recovery` (`o.item=page%3Adocs%2F...` or `diagram%3Adocs%2F...` preselects; dev:web `?drafts=1` seeds page drafts and a diagram draft) |
| Diagram editor (not designed) | `#/page?...&overlay=diagram&o.path=docs%2Farchitecture%2Fdiagrams%2Foverview.drawio.svg` |
| Diagram viewer overlay, read-only (not designed) | `#/page?path=docs%2Farchitecture%2FREADME.md&mode=read&overlay=diagram-view&o.path=docs%2Farchitecture%2Fdiagrams%2Foverview.drawio.svg` |
| Unused files (not designed, FR-ASSET-09) | `#/page?...&overlay=unused-files` (`o.folder=docs%2Fguides`: that folder only); dev:web `?unused=1` adds five unused files (one a diagram) to the deploy page's `pipeline.png` |
| Folder (+ tree context menu) | `#/folder?path=docs%2Fguides` (`overlay=tree-menu`) |
| Diagram viewer screen (not designed) | `#/diagram?path=docs%2Farchitecture%2Fdiagrams%2Foverview.drawio.svg` |
| File screen, read-only (not designed, D-40) | `#/file?path=docs%2Freports%2Fq3-review.assets%2Fq3-report.pdf` (`rev=<sha>`: that version); dev:web `?files=1` adds the Q3 review page and sample files of every kind; Word and PowerPoint show in the viewer frame served under `/__office/` (`?office-viewer=0`: their simple views) |
| Changes | `#/changes` |
| Compare, CommitPicker | `#/compare?base=main&compare=docs%2Fdeploy-guide` (`overlay=commit-picker&o.side=base`) |
| History | `#/history?path=...&sha=...` |
| Merge | `#/merge` |
| Graph, CommitDiff | `#/graph?sha=…` (`sha=wip`: the uncommitted changes), `#/commit?sha=…&path=…`; opened from the status bar's "Git graph" |
| StatusBar, PageTree | part of every repository screen |
| ProblemsFooter (checks in the status bar) | every repository screen: "Run checks" before a run (menu: This page, All pages), then the problem count; every footer state is drawn in `#/gallery` ("Checks in the status bar") |
| Problems (panel) | any repository screen with `?problems=1` (dev:web: the board's pages, a finished run and the panel open), e.g. `?latency=0&repo=1&problems=1#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit`; without the flag press Run checks, then the problem count |
| Window, TitleBarStates (window frame) | any screen with `?frame=1` (dev:web) |
| Settings | `#/settings?section=appearance\|editing\|spelling\|checks\|changes\|diagrams\|git\|accounts\|ai\|updates` (default Appearance; Updates only with `app.updates`, dev:web `?updates=downloading\|ready\|error\|not-installed\|password`; unknown sections are dropped); the Spelling dialogs `&dialog=add-language\|words`; Checks without a repository shows its "Open a repository" note (dev:web without `?repo=1`), the repository's checks files with `?checks-files=1` (`=broken`: a `checks.json` with problems; without the flag both files are missing: "Create file"). Opened from Welcome ("Settings") and from the page tree's repository menu ("Settings"); the "Open settings" guided action of `GIT_NOT_FOUND` / `GIT_TOO_OLD` opens the Git section (`settingsRouteFor(describeError(err))` in `services/errors.ts`; `noticeFromError` passes that route to the repository flows' `openSettings`, and the git error toasts use it) |

Open `#/gallery` for the full list. dev:web URL options: `?repo=1` (start with acme/platform open),
`?latency=0` (no artificial delay), `?write-delay=<ms>` (how long the mock waits after the last change before it writes, default 300), `?write-latency=<ms>` (how long each mock write takes, a slow disk; default `?latency`), `?drafts=1` (drafts kept by an "earlier version"), `?files=1` (the Q3 review page with a PDF, Word, Excel, PowerPoint, CSV, SVG, JSON and ZIP file, most of them changed; with `?merge-assets=1` the workbook also needs a merge choice), `?office-viewer=0` (Word and PowerPoint without the viewer frame: their simple views), `?frame=1` (the
desktop window buttons of Windows and Linux in the page header), `?problems=1` (a finished checks run over the
Problems board's pages, panel open), `?checks-files=1|broken` (the repository's `.gitedit/checks.json` and project
dictionary; `broken`: a `checks.json` with problems), `?unused=1` (five more files no page links to, for Unused
files), `?web=1` (the app as apps/web runs it: Settings > AI points to the desktop app, no Git or Updates sections, the desktop app's invitations; `&web-demo=1`
the demo banner, `&web-update=1` "Reload to update", `&web-invite=ai` the agent's invitation open, `&web-first=1` a first visit: no repositories in this browser). The desktop renderer uses the real services; `?services=mock` switches it to the
mock.

## Rules

- Screens talk to `useServices()` only. No screen imports a domain package's implementation directly
  (types are fine); domain work runs in workers behind `AppServices`.
- Build every designed state against the mock first; the mock data mirrors each board's section 8 exactly.
- UI rules: black and white; colour only for diffs, git status, warnings, errors and code syntax (D-39); **no navigation rail**,
  entry points are contextual (status bar, page header, tree context menu, page menu); icon and ghost buttons
  carry "Press to ..." hints. Use `@gitedit/ui` primitives and tokens; no ad-hoc colours.
- HTML reaches the DOM only through `trustedHtml()` (production CSP enforces Trusted Types).

## Layering

DOM + React. May import every `@gitedit/*` package except `platform-node` and `platform-electron` (the desktop
renderer entry composes those and passes them in through `RealServicesDeps`); must not import `node:*` or
`electron` (oxlint enforced).

## Requirements

Screen-level ownership (IDs from each board):

- Welcome: FR-REPO-01, FR-REPO-02, FR-REPO-03 (PAT), FR-REPO-04, NFR-08; folders the desktop shell is asked to open
  (command line, second launch) go through its opener (`requestOpenRepository`)
- Setup: FR-REPO-05, FR-REPO-06, FR-REPO-07, FR-REPO-08, FR-TREE-03, FR-TREE-04
- Page (Main/Edit/Source): FR-EDIT-01, FR-EDIT-15, FR-MD-03, FR-MD-07, FR-MD-10, FR-TREE-02, FR-TREE-13, FR-REPO-09, FR-AI-01 (properties), FR-CHECK-06..08 (problems in the editor, go to problem, Read highlight)
- PageTree: FR-TREE-01 to FR-TREE-15, NFR-11, FR-CHECK-20 (problem badges, `src/tree/problems.ts`)
- Folder: FR-TREE-02, FR-TREE-05 to FR-TREE-09, FR-UX-02
- Unused files (not designed): FR-ASSET-09
- PageMenu: FR-TREE-05, FR-TREE-06, FR-TREE-09, FR-DIFF-02, FR-GIT-08, FR-CHECK-01 (Check this page), FR-MD-13 (Print…,
  Export as PDF…, Export as HTML…; the tree's context menu exports a page or folder with every page below it),
  FR-AI-04 (Copy page as Markdown; the tree's context menu copies a page or folder with the pages below it, F14)
- QuickOpen: FR-LINK-01, FR-EDIT-10
- StatusBar, Branch, BranchPicker: FR-GIT-03, FR-GIT-04, FR-GIT-05, FR-GIT-13, FR-GIT-14, FR-GIT-16 (Git graph entry), FR-EDIT-16 (EOL/encoding labels)
- ProblemsFooter, Problems: FR-CHECK-01 (run on request: footer menu, panel split button), FR-CHECK-03 (may be out of date, outdated rows), FR-CHECK-04 (footer states), FR-CHECK-05 (panel), FR-CHECK-06 (go to a problem, list keyboard), FR-CHECK-09 (Autofix)
- Changes: FR-GIT-01, FR-GIT-02, FR-DIFF-02 to FR-DIFF-05, FR-DIFF-11, FR-CHECK-21 (the summary before a commit, D-55)
- Compare, CommitPicker: FR-DIFF-01 to FR-DIFF-13, NFR-04
- History: FR-GIT-08, FR-GIT-09
- Graph, CommitDiff: FR-GIT-16, FR-GIT-17, FR-GIT-03, FR-GIT-04 (new branch), FR-DIFF-04 to FR-DIFF-06
- MergeStart, Merge: FR-GIT-06 (compare URL only), FR-GIT-07, FR-GIT-14
- Settings: REQUIREMENTS §12 (user layer), FR-UX-03, FR-EDIT-01, FR-EDIT-15, FR-TREE-03, FR-DIO-07, FR-REPO-03, FR-CHECK-11, FR-CHECK-13, FR-CHECK-14, FR-CHECK-15, FR-CHECK-19, FR-CHECK-23, FR-AI-09, FR-AI-11, FR-AI-14, FR-AI-28, FR-AI-29, FR-AI-33, FR-AI-36, FR-AI-39, FR-AI-45 (Settings › AI, AI activity, Note AI help in commits)
- AI (D-34, D-42; `src/services/ai/`, `src/ai/`): FR-AI-09 to FR-AI-27, FR-AI-29 to FR-AI-41, FR-AI-44, FR-AI-45 — the AI service (several providers at once with their keys, accounts and model lists; chat, history, context chips, Ask/Edit, rewrite, commit message, activity log, MCP serving and approvals) over the shared tools of `@gitedit/ai`, the tool host over the services, the chat panel (page and diagram editor; its width divider, the model picker with provider marks, Ask/Edit), the Agent entry points and selection popover, AI marks and purple unsaved dots, the MCP approval dialog and status bar entry, Suggest on Changes
- Cross-cutting: FR-UX-03 (themes), NFR-05 (writing every edit, D-36; drafts of earlier versions), NFR-11 (a11y)

## TODO

- [x] `AppServices` contract, mock with board data, router with every designed state, shell, gallery
- [x] Worker entries with ping; Trusted Types policies
- [x] Print and export (FR-MD-13): page menu Print… / Export as PDF… / Export as HTML…, the tree's export of a page or
      folder with the pages below it (`src/export/`; `system.documents`, desktop `MainApi` v11; tests in
      `src/export/export.test.ts`, `PageMenu.test.tsx`, `PageTree.test.tsx`, `apps/e2e/tests/electron/export.spec.ts`)
- [x] Replace each placeholder screen with the designed screen (pixel-match the board, all states in section 8); Settings
      was the last one, and the undesigned About placeholder screen is gone (Help opens the About dialog)
- [x] One file per overlay (`src/overlays/*.tsx`); `OverlayHost.tsx` only picks the one the URL names (T24)
- [x] Keyboard shortcuts and focus return: one command registry (`src/shell/commands.ts`, React `useCommand` in
      `src/shell/CommandLayer.tsx`); built in: Mod+P quick open, Mod+Shift+F search page text, Mod+B open branch, Escape closes overlays; the page
      screen adds Mod+S (write now; there is no Save, D-36) and Mod+/ source. Edit/Source views mount through `PAGE_MODE_VIEWS` (`src/shell/pageModes.ts`)
- [x] `createRealServices` (workers + host + PAL); the mock stays for dev:web, tests and `?services=mock`
- [x] Git graph and commit diff (FR-GIT-16, FR-GIT-17): `git.graph()` (mock: the board's data; real: `real/graph.ts`
      over `log --date-order` of every ref), lane layout with property tests, status bar entry, gallery states
- [x] Real git, compare, merge and history services (`real/git*.ts`, `compare.ts`, `merge.ts`, `history.ts`; tests over real git in `test/real/git-services.test.ts`, `merge-services.test.ts`)
- [x] Long page diffs (NFR-04): from 400 rows on, the Rendered and Source diff views of `PageDiffPanel` mount only the
      rows near the visible part (`diff-views/VirtualRows.tsx`: TanStack Virtual between two spacers, every mounted row
      measured; change navigation scrolls a row that is not mounted into view), and folds expand in one pass
      (`diff-views/model.ts`). happy-dom has no layout: the tests check what is mounted, not how it looks
- [x] A pull with the rebase strategy that stops at conflicts (or another tool's rebase; FR-GIT-14) is resolved in the
      Merge screen one replayed commit at a time (`MergeSessionView.kind: 'rebase'`): "Pull in progress", Mine = the
      user's commit, Finish = `rebase --continue` (refused while a page edited meanwhile is unstaged: `DIRTY_WORKTREE`
      names it and the session stays), Cancel = `rebase --abort`; Branch menu "Open pull", status bar
      "Pulling origin/main", sync disabled while it lasts. Not on the boards yet
- [x] Git situations from a remote or the user's setup, guided by `details.reason` (not on the boards yet): an edit that
      overlaps a pulled change (`pulled: 'overlaps'`, toast "Open <page>", worded by `OverlapView.kind`: both versions
      between markers, an image both sides changed with the user's version next to it as "diagram (mine).png", a file
      deleted on either side; in Changes the Conflicted group and rows offer
      "Mark resolved", Commit all counts them (with only such files left and each as in the last commit, the remote's
      version kept, it marks them resolved without a commit: `CommitOutcomeView.markedResolved`, "Marked 1 file
      resolved"; Commit & push then still pushes the commits Sync held back, "and pushed"), and commit, stage and pull
      name a page whose markers are still in it,
      also a lone `<<<<<<<` or `>>>>>>>` line left over, counting only the marker lines with git's labels for the
      conflict (`ConflictEntry.markerLabels`, "Updated upstream" / "Stashed changes", also with git's `:<path>` after
      them for a page moved on one side; every marker line counts in a conflict another tool left) beyond those a side
      has as its own text, so an example in a code block never counts, also one the merge added or dropped
      (`conflictMarkerCounts`, in the length git writes into each page: its `conflict-marker-size`, asked once through
      the host's `gitConflictMarkerSizes`): `MERGE_CONFLICT` / `overlap`), a branch deleted on the remote (`upstream.deleted`: guide "Switch to main" /
      "Publish again", status bar "Deleted on the remote" switches to main, Branch menu "Publish again" and Pull
      "Deleted on the remote", Commit & push commits without publishing it again), a remote repository that is gone, `pull.ff=only` on a diverged branch (one-off "Put my
      commits on top" / "Merge them", both in the toast, `git.pull({ strategy })`, then the push a Sync, Push or
      "Pull, then push" was for; a pull that fails or stops ends that chain; the status bar's Sync shows the guide's
      title and, when it has a way out, the same toast), no remote at all (status bar "No remote", remote items
      disabled in the Branch menu), a missing git name or email (commit form note, "Copy the commands"), and linked
      repositories (submodules) in Changes: a "new commits, local edits" row, a diff of the commit they point at, and
      Discard leaves them alone (`UNSUPPORTED` / `linked-repository`); one with only local edits inside it (no new
      commits) keeps its row, but Commit all, Stage all and the suggested message leave it out (`commitsSomething`),
      unless its folder was deleted (`D`), which they take;
      a folder that is a repository of its own (no submodule, `linkedRepository.nested`) is a "separate repository"
      row without Stage or Revert, which stage, Commit all, Stage all, Discard and the suggested message leave alone
- [x] A page holding git's markers in Read and the Source split preview (FR-GIT-03, FR-GIT-07): each region between
      them shows as its lines, in mono, the versions framed, under the note "Both versions are here, between git's
      marker lines. In Markdown source, keep what you want and delete the rest, marker lines included. Then press Mark
      resolved in Changes." (render's `conflicts.ts`, found with the checks' `scanConflicts` in `workers/markdownCore.ts`,
      so an example in a fenced code block, a setext underline or a long `=====` rule stay Markdown; the mock's
      `renderMock` the same); the rest of the page renders as before. Read's selection takes each line as its Markdown
      and leaves the note out (`readSelection.ts`); History's old versions say only what the lines are. Gallery states
      `ReadConflictMarkers`, `SourceConflictMarkers` (`?problems=1`, the rollback page). `MarkdownRenderRequest`
      takes the page's `conflictMarkerSize` for the finder: the pages service asks the host for it (`.gitattributes`),
      the mock reads its own `.gitattributes`. In a file git reports as conflicted (`MarkdownRenderRequest.conflicted`,
      the git module's conflicted group through `setConflictedSource`; working tree only, not History), marker lines of
      the page's length left without their region count as git's too and show as leftover lines; other files as before
- [x] Edit (WYSIWYG) shows the same regions as one atomic, non-editable block each, as Read does (no heading made up by
      `=======`): `PageEditSession.conflictMarkers` (the marker length and whether the file is conflicted, read every
      time `openEditor` opens the page; the mock reads its own state) goes to md-bridge as `conflicts`
      (`sharedEditor.ts` `conflictOptions`, the same finder as Read); Backspace or Delete next to a region select it
      first, deleting it removes the whole region. A page that becomes conflicted or resolved while its editor is open
      follows at once: the session fires `conflictMarkersChanged` (real: the pages service watches git's conflicted
      files, `setConflictedSource`; mock: its own), and `sharedEditor.ts` re-projects the page with the new facts
      (md-bridge `setConflicts`, editor `syncProjection`)
- [x] The stash entries of overlaps (FR-GIT-03; not on the boards yet): git's `autostash` entry of a Sync whose edits
      overlap, or of a pull's rebase or merge that ended (Finish, Cancel), is dropped by its commit id once every file
      of the overlap is marked resolved or committed, also after a restart (`real/overlapStashes.ts`, recorded in app
      data); never while git's markers are left, never another entry
- [x] Set-aside changes kept in a stash entry (FR-GIT-04; not on the boards yet): an error whose changes a switch or
      merge set aside and could not put back (`details.stash`, `keptStashOf`) has the guided action `restore-stash`,
      "Put my changes back", first: in its toast (`switchErrorToast`, `gitErrorToast`), the switch and new branch
      dialogs, the Branch picker's failure row, Merge start and the services' notices (`AppNotification` action
      `restore-stash`). It runs `git.putBackSetAside` (`dialogs/branch/putBack.ts`, `PutBackButton`): applied by its
      commit id with the staging, dropped after a clean apply, refused with nothing touched while an operation is in
      progress, a file it changes has edits again or an earlier overlap still has both versions. Over what changed
      since, the files have both versions as after Sync's overlap ("Open <page>", `PutBackOutcomeView.overlaps`), and
      the entry goes as an overlap's does; so does one a merge, or opening the branch again, put back with conflicts
      (notice "Review changes"). Mock: `keepSetAsideOnNextSwitch`, `overlapNextPutBack`, `overlapNextPull`, `stashes`
- [x] A guide (title, plain message, guided actions) for every `ErrorCode` (T23): `GUIDES` in `services/errors.ts` is a
      full `Record<ErrorCode, …>`, `test/errors.test.ts` checks the wording; a git setting to change (a folder to trust,
      long paths, Git LFS, the git identity) is explained and its command copied (`copy-commands`), since the Q-19 consent
      flow is not built
- [x] Deleting branches (FR-GIT-04; boards BranchDelete, DeleteBranch, DeleteBranchRemote, DeleteBranchUnmerged):
      Branch menu "Delete branch…" (command `git.deleteBranch`) opens the Branch picker in `delete` mode (`Delete a
      branch`, `overlay=branch-picker&o.mode=delete`; no Recent, no carry-over band; a branch that cannot be deleted
      says why); in `open` mode the row's trash button and Del. Local rows confirm in `DeleteBranchDialog` (unpushed
      commits warned, `Delete anyway` for unmerged ones, `Also delete it on origin` for `BranchListItem.remoteCopy`, the
      same-named upstream that is neither the default nor a protected branch, which makes the upstream not count as a
      merge, `withUpstream`); remote rows (`BranchListItem.remote`) are deleted on the remote (`git.deleteRemoteBranch`,
      a network task), never the remote's default or a protected branch; a failed remote half keeps the dialog with
      `Try again`; a branch open in another worktree goes with its folder (`Remove folder and delete`, one
      `git.deleteBranch` call with `removeWorktree` that checks the commits before it removes anything; a folder with
      uncommitted files asks again, `Remove anyway`; a folder a window shows or a locked one is refused; Cancel aborts),
      never the main folder's branch (`worktree.main`); one whose folder is gone (`worktree.missing`) is deleted as
      usual; real-services test `test/real/worktree-delete-services.test.ts`
- [x] Branches checked out in other worktrees (not on the boards): `BranchListItem.worktree`, marked `other folder` in
      the Branch picker; opening one switches this window to that folder (`openBranchWorktree` →
      `repositories.open(path, { replace: true })`, which shares the docs root when the worktree has none, keeps the
      open page when it exists there, and focuses a window that already shows the folder); a deleted folder offers
      `Open it here` (`git.pruneWorktrees`, then the switch); `requestSwitchBranch` and the `BRANCH_IN_WORKTREE` toast
      do the same; Welcome's recent list groups worktrees by their git common dir (`RecentRepositoryRecord.commonDir`):
      the newest stands for the repository, opening it falls back to another worktree whose folder still exists, and
      Remove from list removes them all; `lastBranch` follows HEAD changes; dev:web `?worktrees=1`; real-services test
      `test/real/worktree-services.test.ts`
- [x] Changes view options (Changes board ⋯ menu, FR-GIT-01): "Show as" List or Tree (the changed files of each group
      in their folders; folder pages, titles and order from the page tree, a folder page's README change on its row,
      the docs-root README as the home row; `changesTree` in `screens/changes/model.ts`; the WAI-ARIA tree keys of
      `components/treeKeys.ts`, which Compare's page tree shares: arrows, Home/End, parent and first child; with Alt, Ctrl
      or Meta they are left to the window, so Alt ↓ / Alt ↑ only go to the next / previous change) and "Names" by page title or
      file name, kept in `settings.diff.changesFileView` / `changesLabels`; a row's Stage, Unstage or Revert moves the
      focus on to the row that followed it and is still there (folders that held only that file go with it), else the
      nearest one before it, else the Changes heading, and a group's Stage all, Unstage all or Mark resolved to the
      Changes heading when the group is gone (NFR-11)
- [x] Every edit written to disk (D-36): no Save button, dirty state, unsaved dots, "Unsaved" group in Changes, "Save
      all" or autosave setting; the status bar says "Saved to working tree" or "Not saved" (Try again in the page
      notice); Mod+S writes at once; a page deleted on disk offers "Put it back"
- [x] Changes on disk while a page is open (FR-REPO-09, D-36): taken at once and marked "Changed outside GitEdit.md"
      (dashed bar, `--ge-external-change`) until the commit; edits not yet written are combined with them word by word,
      and where both changed the same words the Two versions window (`screens/page/DiskConflictDialog.tsx`, the Merge
      screen's `ConflictView` in its own words) asks which to keep, again when the file changes once more meanwhile;
      nothing is written until the user chose (D-37); link rewrites, restores and fixes GitEdit writes into the open page
      meet such edits the same way, without marks; dev:web `?disk-demo=overlap|again|follow-up`
- [x] Recovery review (NFR-05, D-28, D-36): "Recover unsaved changes" dialog with every draft an earlier version kept
      compared to the disk (rendered / source, 3-way-aware note), Restore (writes the file) / Discard / Discard all,
      auto-open once after a repository opened with such drafts; status bar "N kept drafts"; pluggable `RecoverySource`s
- [x] Diagrams beyond the editor: "New diagram" from the tree and the folder menu, diagram files visible and openable
      in the tree, the diagram viewer, plain `.drawio` rendered in Read and Edit with "Convert to …" (FR-DIO-03, 06)
- [x] Read-only diagram viewer overlay: a click on a diagram in Read mode or an old version shows it with zoom and
      pan, "Edit diagram" leads on to the editor (FR-DIO-05)
- [x] The diagram editor writes every change (D-36; `overlays/diagramWrites.ts`): 1 s after draw.io's last change,
      at once on Ctrl/Cmd+S, Close, before git operations and before the window closes (`diagrams.registerWriter`,
      `diagrams.flushWrites`); "Saved to working tree", or "Not saved." with Try again; no Save, Discard or close
      question
- [x] Diagram changes on disk (FR-REPO-09, D-36, D-38): `diagrams.track` over the watch pipeline; another program's
      version is loaded at once through draw.io `merge` with the note "Reloaded: changed outside GitEdit.md"; a change
      not yet written is combined with it shape by shape ("Combined with a change made outside GitEdit.md"), and where
      both changed the same shapes the Two versions window asks (`overlays/DiagramConflictDialog.tsx`), again when the
      file changes once more; a write's `CONFLICT` takes it the same way; a closed editor's version is kept with "Open
      again" (which combines) instead of being written over a newer file; a file deleted on disk shows "Deleted outside
      GitEdit.md" with Put it back
- [x] Rename the open diagram's file (`overlays/DiagramRenameDialog.tsx`, the pencil next to its name): the name field
      holds the stem and the file keeps its format; pending changes are written first, then the workspace's `rename`
      edit moves the file and its links (listed first when pages change); writes wait for it and go to the new name,
      and the editor's watch and address follow (`showRenamedDiagram`) without reloading draw.io; Undo moves it back
      and the editor follows
- [x] "Image shows" in the diagram editor's header (F22, D-54): the page a multi-page `.drawio.svg` / `.drawio.png`
      shows, written at once and stored in the file; "Like other diagrams" removes the choice. Export options from the
      repo config (FR-DIO-09), the "Image made smaller" warning (B6), the live light/dark switch (Q-36)
- [x] Diagram drafts of earlier versions (NFR-05, D-28, D-36; app data `diagram-drafts/<repoId>/…`,
      `services/diagramDrafts.ts`: list, read, discard): `kind: 'diagram'` `RecoverySource` (`recovery/diagramItems.tsx`)
      with before/after pictures (`components/compare/DiagramCompare.tsx`); Restore opens the editor with the draft and
      writes it at once (files, tree "New diagram", slash-menu diagrams inserted into their page)
- [x] Diagram editor preload by shell (D-30, IMPLEMENTATION 3.9 "Start-up"): on idle only where the frame has a process
      of its own (`diagrams.editorIsolated`, desktop); on the web and in dev:web on the first hover or focus of "Edit
      diagram" (`useWarmDiagramEditor`: viewer overlay, diagram screen, tree context menu)
- [ ] Warm the diagram editor on hover or focus of a diagram inside the page editor too (web): a delegated
      `pointerover` / `focusin` listener on the editor host filtered on the diagram node's element would do, without a
      change in `@gitedit/editor`
- [x] Window frame (Window frame board): `system.windowFrame` draws Minimize / Maximize / Close at the right end of
      the top header when the window has no OS title bar (desktop on Windows and Linux); top headers carry
      `ge-titlebar` (drag area; `--end` keeps room for the buttons, `--divider` adds the divider before them)
- [x] Checks in the status bar and the Problems panel (FR-CHECK-01, 03..06, 09; ProblemsFooter, Problems boards):
      Run checks menu (This page, All pages), progress and Cancel, the count that shows or hides the panel, "may be
      out of date" with Run again; the panel with severity toggles, scope, category, Autofix, Run checks (All pages,
      This page, Pages changed on this branch), Clear all, the keyboard-resizable divider (open and height in
      `problemsPanel`), the virtualized list with a roving tab stop (keys act on the focused row, which becomes the tab
      stop however it got the focus; the focus follows the tab stop at the commit that moves it); its selection
      follows the active problem (F8 / Shift+F8 in Edit, Source and Read, the editor's card, any reveal) and scrolls
      into view; "Run again" (and the empty state's "Run checks") clears "may be out of date": it checks the last
      scope widened to the pages that may be out of date, and its hint says what it checks
- [x] The summary before a commit (FR-CHECK-21, D-55): the commit form checks the pages it takes (staged versions, or
      every change for "Commit all"), says what it found with "Show problems", and disables Commit while a problem of a
      `commit.block` rule is there (Settings > Checks "Stop commits with a possible secret")
- [ ] The summary before a commit has no gallery state of its own; the merge screen's Finish and the AI's commit tools
      do not show it
- [ ] Problems panel: no gallery state for the panel's transient states (running, cleared, filtered to nothing); they
      need a run and live only in `?problems=1` and the tests
- [x] "Ignore once" (`workers/checksIgnore.ts`) matches by the quote hashes only (same exact text, same prefix or
      suffix), never by the id, which counts occurrences: the same misspelling inserted above an ignored one is reported
      (B1; regression tests in `test/real/checks-worker.test.ts` and the mock's `checks.test.ts`, which matches the
      same way); `ignore(id, 'once')` refuses problems that do not offer `ignore-once`
- [x] An undo of a fix lists the fixed problem again (B8): both services keep fixed problems per page
      (`moveKeptFixes` in `services/checksAnchor.ts`) and list one again when its quote is back at its place; a redo
      keeps it again instead of making it outdated
- [x] A `lang: de-LI` page without the Swiss dictionary: "Install dictionary" and `languagesMissing` resolve the tag
      through `dictionaryFor` like the spelling engine (de-CH); regression test in `test/real/checks-service.test.ts`
      (B2)
- [x] Checks on the page (FR-CHECK-06..08, FR-CHECK-20; Edit, Problems, PageTree, PageMenu boards): underlines and
      the problem card in Edit and Source (fixes through the Checks service, one undo step each, also from Read),
      "go to problem" (select and card; Read highlight; outdated problems open the page top with a note whose "Run
      checks again" checks that page and hides the note once done), F8 /
      Shift+F8 also from the panel and in Read, the browser spellchecker off once a page was checked, page-tree badges
      (collapsed folders add up), "Check this page" in the page menu
- [x] Settings (Settings board): every section wired to `UserSettings` (switches, segmented controls, select), the
      Spelling languages with "Add a spelling language" (catalogue, download with progress, Cancel, Retry), "My
      dictionary" and "Check while typing" (FR-CHECK-23, D-57), the repository's Checks settings, the git in use, the GitHub sign-in, "Reset all settings…", the
      section and the dialogs in the URL, Back to where Settings was opened; the page tree's repository menu
- [x] Settings > Git: the git program in use (`app.gitProgram`: path, version, "Found automatically" / "Chosen by
      you"), "Choose…" (main's file dialog, checked and kept by the desktop host; `GIT_NOT_FOUND` / `GIT_TOO_OLD` shown
      under the row), "Use the git found automatically", a chosen git that cannot be used any more; applied without a
      restart; "Reset all settings…" goes back to the git found automatically; hidden in shells without
      `app.gitProgram`; dev:web `?git=chosen|chosen-unusable|too-old|missing` and gallery states
- [x] Settings > Updates and the status bar's "Update to …", also at the top of Welcome (D-35; not on a board): the
      version and what the updater does (up to date, checking, downloading with percentage, ready, installing, why
      the last attempt failed), "Check now", "Check for updates automatically" (back on with "Reset all settings…"),
      "Restart to update" behind a confirmation, "What's new" (release notes), "Open the installer" after a failed
      install; hidden without
      `app.updates` (`shell/UpdateEntry.tsx`, `UpdatesSection`); dev:web `?updates=` and gallery states
- [x] Settings > Checks, the repository's shared files (FR-CHECK-15, FR-CHECK-19): `checks.files` (read through the
      workspace while Settings watches, again after watcher events and the service's own writes) shows
      `.gitedit/dictionary.txt` with its word count and the problems of `.gitedit/checks.json` (errors and warnings,
      the first three as the hint, in the warning colour; a file of more than 1 MB as it is stored is one problem, as
      the checks do not use it: the worker's `tooLargeFiles`, review R3-9; "Add to project dictionary", "Turn rule
      off" and the commit switch refuse a change to such a file and one that would take a file over the limit,
      `TOO_LARGE` with the reason `checks-file-too-large`); "Open file" opens a file in the app the OS uses for it
      (`checks.openFile`: desktop `MainApi.openRepositoryFile`, the path built by main from the window's trusted
      repository root), "Create file" first saves a starter file (listed in Changes); "Show in folder" for files that
      exist; dev:web `?checks-files=1|broken` and gallery states
- [x] "Images from other websites: Load | Click to load" (`remoteImages`, Q-28, NFR-08): with Click to load, Read, the
      Source preview, rendered diffs, merge panes and the editor show a placeholder per `http(s)` image ("Image from
      <host>. Press to load", plus "Load all images on this page") and make no request until it is pressed;
      `components/remoteImages.ts` keeps what was loaded per repository and page for the session, so every view of
      the page agrees; a changed setting applies to open pages at once. On desktop the gate also tells main's
      network-level backstop (`system.allowRemoteImages`, B7) the host of every image that loads, and the settings
      service sends the setting (`setRemoteImageMode`)
- [x] "Download into repo" (F15, FR-ASSET-01): `pages.downloadImage(page, url, { alt })` has the host fetch the image
      (`downloadImage`, public websites only) and stores it with an `insertAsset` plan; the page editor's host hands it
      to the editor's image popover, which points the page at the copy
- [x] Text size (`fontScale`) in Edit and Source too: `--ge-content-zoom` zooms Read's article and the Source preview,
      and becomes the editor's `--ge-ed-text-scale` (font sizes, so ProseMirror/CodeMirror carets, clicks and the
      problem card stay exact); menus, panels, tree, status bar and the editor chrome keep their size
- [x] AI (D-34; FR-AI-08 to FR-AI-43): `services/ai/` (the AI service: chat with limits, compaction, retries and
      history, context chips, rewrite, commit message, activity log, MCP serving and approvals; the tool host over the
      services; the mock environment with a scripted provider), `ai/` (chat panel for the page and the diagram editor,
      Agent entry points and Ctrl L, Agent on a selection, MCP approval dialog and status bar entry), AI marks kept
      until the commit and purple "changed by AI" dots in the page tree and Changes (D-36), Settings › AI with AI
      activity, Suggest in Changes; dev:web `?ai=edit&mcp=edit&ai-demo=…`
      and gallery states; diagrams the AI writes prepared as draw.io's official MCP servers prepare theirs
      (`inputPages` / `preparedPage` in `services/ai/toolHost.ts`, the editor's or `diagrams.ai.prepare`; D-43); tests
      in `test/ai-tool-host-diagrams.test.ts`, `test/ai-service.test.ts`, `PageScreen.test.tsx`, `DiagramEditorWrites.test.tsx`,
      `test/real/real-services.test.ts`, `apps/e2e/tests/web/ai.spec.ts`
- [x] Several AI providers at once (D-42): `AiUserSettings.providers` and a `ModelRef` default model (settings of the
      one-provider versions read by `normalizeAiSettings`), the service's provider views, model options with marks on
      shared models (`sameModelKey`), a chosen model that is off giving way to the newest version of its family (else
      the model of the first ready provider), `no-model` while a set-up provider has no model yet with why
      (`services/ai/setup.ts`, also in Settings), messages sent one after the other (`send`), keys per
      provider, GitHub Copilot and Codex sign-in with progress and cancel, GitHub Copilot with a fine-grained token
      instead (`signInWithToken`, `removeToken`, the token's line and dialog, dev:web `&ai-copilot-token=1`); Settings
      › AI's provider list and default
      model; the chat's grouped model picker (`ai/providers.ts`, `Select` marks and sections); Ask/Edit
      (`chatMode`, narrowing the access only); the chat's width (`chatWidth`, `shell/PanelResizer.tsx`, shared with the
      left panel); the message box without a focus ring, growing with the message; fixes from the chat review (a
      stopped request writing into the next conversation, Send again asking twice, stale busy notices, following the
      end of the log, focus on remount and on close); dev:web `&ai-accounts=copilot,codex` and the AiChatAsk,
      AiChatModels, AiChatWide and SettingsAIProviders gallery states; tests in `test/ai-service.test.ts`,
      `test/ai-settings.test.ts`, `test/settings-ai.test.tsx`, `src/ai/ChatPanel.test.tsx`,
      `apps/e2e/tests/web/ai.spec.ts`, `apps/e2e/tests/electron/settings-ai.spec.ts`
- [x] Efforts per model and models on and off (FR-AI-30, D-42): the effort menu lists the model's own levels and
      keeps the choice per model (`AiUserSettings.efforts`, Medium to start, no Effort row in Settings); "Choose
      models…" per provider in Settings › AI (`AiUserSettings.models`, outdated models off), the pickers and the
      chat's model skip models that are off; the AiChatEffort and SettingsAIModels gallery states; tests in
      `test/ai-service.test.ts`, `test/ai-settings.test.ts`, `test/settings-ai.test.tsx`, `apps/e2e/tests/web/ai.spec.ts`
- [x] Context the user adds to a message (FR-AI-44): `@` and `#` in the message box (`services/ai/mentions.ts`:
      sections of the open page, ranking, hand-typed `@path`; the list in `ai/ChatPanel.tsx`, mentions kept with the
      draft in `ai/store.ts`), files, folders and sections sent as `<added-context>` within the chat's scope
      (`mentionCandidates`, `send` with `mentions`); "Add to chat" on a right-click in Read, Edit and Source
      (`ai/AddToChatMenu.tsx`) and from "Ask in the chat" (its row or Ctrl L while the Agent popover is open,
      `ai/AgentSelection.tsx`), tags that go with the next message (`addContext`, `added`
      tags, shown under the sent message); every tag removable with the x its hover shows; a message still gathering
      its context when New conversation, a chat from Chat history or another repository opens is not sent there but
      goes back to the message box with its mentions, in front of what was typed since, and its tags too within the
      same repository (`unsent`, `takeUnsent`, `restoreUnsent`), with the caret at its end in every message box on
      screen, the diagram editor's over the page's too (`restored`), and the list of a mention at its end closed also
      in a message box that shows later (another page, the diagram editor opened), until that mention is edited; Read
      reports the Markdown range of its selection like Edit (`screens/page/read/readSelection.ts`), so the chat and
      `get_app_state` do not care about the mode; tests in `test/ai-context.test.ts`, `test/ai-mentions.test.ts`,
      `test/read-selection.test.ts`, `test/agent-selection.test.tsx`, `src/ai/ChatPanel.test.tsx`,
      `src/ai/AddToChatMenu.test.tsx`
- [x] AI help noted in commits (FR-AI-45, D-59, F53): the commit form's "Add Assisted-by: GitEdit.md, Claude Code" when
      the files it commits carry AI change marks (`commitAiNames`, every AI per file from `ChangeMarksEntry.ais`), checked as Settings › AI "Note AI help in commits"
      (`ai.assistedBy`, on by default) says, and `withAssistedBy` adds one trailer per AI to the message
      (`screens/changes/model.ts`); tests in `test/assisted-by.test.ts`, `test/commit-form.test.tsx`,
      `test/settings-ai.test.tsx`, `test/ai-settings.test.ts`. No design board yet
- [ ] AI: the AiChatBranch board (a request cancelled by a branch switch) has no gallery state; AiAskSelection and
      AiChatWorking are transient (no gallery link)
- [x] AI: Agent on a selection in Source mode (F12): the editor's selection toolbar shows the app's Agent button alone
      over a Source selection, so `useEditorAi` and the popover work unchanged (`apps/e2e/tests/web/ai.spec.ts`)
- [x] "Copy pages as Markdown" (FR-AI-04, F14): the tree's context menu copies a page or folder with every page below it
      as one block for AI tools, each page in a `<page path title>` tag after one line about the pages; a page alone
      keeps "Copy page as Markdown"; a page that cannot be read is left out and named (`src/ai/contextBundle.ts`; tests
      in `src/ai/contextBundle.test.ts`, `src/tree/PageTree.test.tsx`)
- [x] "Find unused files" (FR-ASSET-09): `workspace.unusedFiles` (real: the workspace worker's complete link index
      after the open pages wrote, sizes from the disk; mock: the real link index over the mock pages), the
      `UnusedFiles` overlay with bulk delete, entries in the repository menu, the tree context menu of folders and the
      command registry; tests in `src/overlays/UnusedFiles.test.tsx`, `test/real/unused-files.test.ts`
- [x] The web app's parts (`src/web/`, the "Web App" boards): `AppInfoService.web` (`WebShellService`), the desktop
      app's invitation (WebDesktopInvite) on the agent button and Ctrl L, Suggest in Changes and links to other websites
      in Settings > Checks; Settings > AI on the web (WebSettingsAI); the demo banner (WebEditorDemo); "Reload to
      update" (WebEditorUpdate); the mock's `web` option and dev:web `?web=1`
- [x] The web app's start page (WebStart, D-60): Open repository by HTTPS address (WebOpenRepo, with the SSH address's
      HTTPS form suggested and the docs root confirmed for this browser), How this works (WebHowItWorks), repositories in
      this browser or the demo on a first visit; the real services' `shell: 'web'` (display paths and clone folders from
      the shell, read-only reason from the git capabilities); tests in `test/web-start.test.tsx`
- [x] Read-only repositories (D-60, F55): `CurrentRepository.readOnlyReason` leaves out the write actions of the tree
      (menu items, the rows' "+", rename, drag and drop, the keys), the page menu, the folder page and "Find unused
      files"; `CurrentRepository.leftOut` and the tree's WebLeftOut card; Settings > Spelling on the web offers no
      downloads. Tests in `src/tree/PageTree.test.tsx`, `src/overlays/PageMenu.test.tsx`,
      `src/shell/PageTreePanel.test.tsx`, `test/web-shell.test.tsx`
- [ ] The `mcp` invitation (WebDesktopInvite) has no place yet: the web app has no MCP entry point to put it on

## Tests

`pnpm --filter @gitedit/app test` or `pnpm vitest --project app` (happy-dom). Browser tests:
`pnpm e2e:web` (Playwright against dev:web).
