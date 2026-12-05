# Sample repository (fixture) generator

`create.mjs` builds a deterministic git repository that mirrors the **GitEdit MVP** design:
the `acme/platform` monorepo, the page tree from the PageTree board, the "Deploy to production"
page from the Main, Edit and Source boards, and the history, branch, change and merge scenarios
from the History, Compare, CommitPicker, Branch, BranchPicker, Changes, MergeStart and Merge
boards. Use it for development, end-to-end tests, demos and the NFR-02 performance test.

It needs only Node 22 and a recent git CLI (tested with git 2.52; the manifest uses
`git merge-tree --write-tree`). It has no npm dependencies.

## Usage

```bash
node tools/fixture-repo/create.mjs <dest> [--pages N] [--state S] [--no-edge-cases] [--all-statuses] [--force]
```

| Option | Effect |
| --- | --- |
| `--pages N` | Also commit N synthetic pages under `docs/generated/` (NFR-02). 5,000 pages take about 7 s on Windows. |
| `--state changes` | Default. Uncommitted changes as on the Changes board. |
| `--state clean` | No uncommitted changes. |
| `--state merge-ready` | The staged changes are committed as `docs: explain the deploy pipeline` (with sign-off). Merging `main` then gives exactly the Merge board conflicts. |
| `--state merging` | Like `merge-ready`, then the other changes are stashed and `git merge main` stops with conflicts (`MERGE_HEAD` exists). This is the state the Merge board shows, started outside the app (FR-GIT-14). |
| `--no-edge-cases` | Leave out `docs/style-guide/`, `docs/_drafts/` and `docs/notes.local.md`. The page tree then matches the PageTree board exactly, and the Markdown counts match the Setup board (docs 15, total 178). |
| `--all-statuses` | Also stage a rename (`adr/0002-...` to `adr/0002-store-events-in-postgres.md`) and delete `guides/testing.md`, so M, A, D and R all appear. Works with `changes` and `merge-ready`. |
| `--force` | Replace `<dest>` if it holds an earlier fixture (it must contain this script's `manifest.json`). Other folders are never deleted. |
| `--quiet` | Print only errors. Set `FIXTURE_DEBUG=1` to print every git call with its duration. |

From tests, import it instead of spawning it:

```js
import { createFixture } from '../../tools/fixture-repo/create.mjs';

const manifest = await createFixture(dir, { state: 'merge-ready', force: true, quiet: true });
// manifest.layout.repo is the working clone to open in the app.
```

Output inside `tools/fixture-repo/out/` is git-ignored, so `node tools/fixture-repo/create.mjs tools/fixture-repo/out` is a safe default.

## Layout of `<dest>`

```text
<dest>/
├── manifest.json                 what tests can expect (see below)
├── platform/                     working clone, branch docs/deploy-guide  -> open this in the app
└── remotes/acme/platform.git     bare repository, the clone's "origin"   (fetch, pull and push work offline)
```

The clone's local config sets `user.name` "Maria Keller", `user.email`, `core.autocrlf=false`,
`commit.gpgsign=false`, `tag.gpgsign=false` and, on Windows, `core.longpaths=true`. Global git config is
never touched. While generating, every git call also passes `-c` overrides (autocrlf, hooks, signing,
fsmonitor, conflict style), so a developer's own git config cannot change the result.
The same options always give the same commit hashes.

A `pre-commit` hook in `platform/.git/hooks` rejects staged Markdown that still contains conflict markers,
so tests can check that the app runs hooks ("pre-commit hook runs first" on the Changes board).

## Scenario

### Branches (BranchPicker and status bar)

| Branch | Tip | Upstream | Ahead / behind |
| --- | --- | --- | --- |
| `docs/deploy-guide` (checked out) | 5b20d4e | `origin/docs/deploy-guide` = 7d3a1f2 | ↑2 ↓0 |
| `main` (protected) | 9c41e07 | `origin/main` = 9c41e07 + 3 commits | ↑0 ↓3 |
| `docs/adr-template` | e41b2d0 | `origin/docs/adr-template` = 3f0a9c2 | ↑1 ↓0 |
| `docs/runbook-cleanup` | c77e1a4 | same | ↑0 ↓0 |
| `origin/docs/api-reference` | d02f7aa | remote only | |
| `origin/feature/search-v2` | Priya Shah, Sep 22 | remote only | |
| `origin/release/3.2` | b19d0f3 | remote only | |

The hashes are the design's short hashes. git cannot produce them, so `manifest.commits[].designSha`
maps each one to the real commit. Tags: `v2.12.0` (lightweight) and `v2.13.0` (annotated, on 7d3a1f2).
The HEAD reflog has checkouts of `docs/adr-template` (Sep 27) and `main` (Sep 28), for the "Recent" list.

### History (History, Compare and CommitPicker boards)

`git log --follow docs/guides/deploy.md` gives the History board list: 5b20d4e Jonas Brandt Sep 24,
7d3a1f2 Maria Keller Sep 12, 2e9c0aa Priya Shah Aug 30 (renamed from `docs/deploy.md`), 91d4c3b
Jonas Brandt Aug 11, 0c11b7f Priya Shah Jul 14. The 7d3a1f2 version has `last_reviewed: 2026-08-30`, the short
warning and the Environments table. `2e9c0aa..5b20d4e` is 3 commits, with the rename
`guides/setup.md` to `guides/local-development.md` (+6 −4) and glossary (+2). On `main`, the diff of
`architecture/backend.md` since 7d3a1f2 is the Compare board's source diff (`@@ -1,23 +1,25 @@`, +10 −8).
The history also has a pull-request merge commit (Aug 20), so the graph is not linear.

### Working tree (Changes board, `--state changes`)

| Group | Page | git |
| --- | --- | --- |
| Staged | Deploy to production `guides/deploy.md` (+18 −3: new intro, Pipeline section with Mermaid, step 2) | `M ` |
| Staged | `guides/deploy.assets/pipeline.png` (valid PNG, 84 KB) | `A ` |
| Unstaged | Backend services `architecture/backend.md` (+2 −1) | ` M` |
| Unstaged | Data model `architecture/data-model.md` (+41, `status: draft`) | `??` |
| Typed in a test | Local development (+3 −1) | not in the files; the manifest's `workingTree.editsToType` gives the edit to type (the editor writes it as it is typed, D-36) |

The tree footer reads "4 changes in 3 pages". The working-tree `deploy.md` is the Source board text, line for line.

### Merge (MergeStart and Merge boards)

`main` has 3 commits that `docs/deploy-guide` lacks. Merging it merges **Backend services** (+10 −8),
**Incident response** (+3 −1) and **Database failover** (+37) cleanly, and gives conflicts in **Deploy to
production** and **Glossary**.

- With `--state merge-ready` or `merging` (the staged changes committed first, as on the Changes board), `deploy.md` has
  the Merge board's 2 conflicts. Conflict 1 is the intro and warning. Conflict 2 is deploy step 2, at line 43
  of "mine": `…job in CI. It takes about 8 minutes.` against `…job in the release dashboard. It takes about 12 minutes.`
- With the default state, HEAD has not changed the intro or step 2 yet, so `deploy.md` has one conflict (the warning).
  The pages involved are the same.
- git puts the new Pipeline section (mine only) into conflict 1, because it directly follows the changed
  warning. This matches the board's fold "Lines 1–33 · conflict 1".
- After the merge, the stashed `backend.md` edit applies cleanly on top of main's version.

The manifest has the dry-run results (`merge.atHead`, `merge.afterCommittingStaged` or `merge.inProgress`)
with every hunk's text and its line in the mine and theirs files.

### Page tree and edge cases

The tree follows REQUIREMENTS sections 3 and 5: `docs/README.md` is the home page, `architecture/` and
`runbooks/` are folder pages, and `guides/` and `adr/` are plain folders. `architecture/diagrams/`
(`overview.drawio.svg`) and `guides/deploy.assets/` are asset folders. `backend.md` has no front matter,
so its title comes from the H1. Without `--no-edge-cases` there is one more top-level folder page, **Style guide**, with:

| Case | Where |
| --- | --- |
| Folder page via `index.md`, `.order` file | `docs/style-guide/index.md`, `docs/style-guide/.order` |
| `README.md` and `index.md` in one folder (README wins, warning) | `docs/style-guide/templates/` |
| `foo.md` next to `foo/README.md` (warning) | `docs/style-guide/examples.md` + `examples/README.md` |
| CRLF / BOM / no final newline / mixed line endings | `line-endings.md`, `encoding.md`, `final-newline.md`, `mixed-line-endings.md`; also `adr/0001` (CRLF), `architecture/web-client.md` (BOM), `guides/testing.md` (no final newline) |
| Title from file name, spaces and non-ASCII in file names | `examples/page with spaces.md`, `examples/café.md` |
| Raw non-GFM syntax, HTML, a `<script>` for the sanitizer, broken Mermaid, math | `examples/raw-syntax.md`, `examples/diagrams-and-math.md`, and `!!! tip` in `guides/deploy.md` |
| Broken links, broken anchors, a missing image, a wrong-case link, image without alt text | `links.md`, `writing.md` |
| Excluded by config / ignored by git | `docs/_drafts/release-checklist.md` / `docs/notes.local.md` |
| Case clash | Not created: `glossary.md` and `Glossary.md` cannot both exist on NTFS or APFS. `edgeCases.caseClash` names a candidate for tests to create. |

Outside `docs/` there is a small pnpm monorepo (`apps/`, `packages/`, `infra/`, `.github/` with source files),
`AGENTS.md`, and `.gitedit/config.yml`. The config sets spaces, `protectedBranches: [main]`,
`branchPrefix: docs/`, the `page-assets-folder` strategy, `lineWrap: preserve` and `order: orderFile`.
Folders without a `.order` file sort alphabetically.

### `--pages N`

One extra commit (Jun 1, before all design commits) adds N pages under `docs/generated/`: areas, topics and pages,
folder pages and plain folders, up to 4 levels deep, all with front matter. Every branch contains it, so
all scenario counts stay the same. `manifest.generated` has the count. The pages are left out of
`manifest.pages` and `manifest.tree`.

## manifest.json

| Key | Content |
| --- | --- |
| `layout` | Absolute paths of the clone, the remote and the remote URL. |
| `repository`, `statusBar` | Name, docs root, local user, branch, ahead/behind, line ending and encoding of `deploy.md`. |
| `branches`, `tags`, `commits` | Every ref and commit with its real hash, `designSha`, author, committer and dates. |
| `pageHistory` | `git log --follow` for `deploy.md` and `local-development.md`, with renames. |
| `workingTree` | Staged, unstaged, untracked and conflicted files with +/−, the footer text, stashes, an edit for tests to type. |
| `merge` | From/into, merge base, commits to merge, the design's expectation, and the dry-run or in-progress result. |
| `pages` | Every Markdown file under `docs/`: title and title source, kind, front matter, headings with slugs, EOL/BOM/final newline, git status, hidden reason. |
| `tree`, `folders`, `assets` | The expected page tree (order, kinds, status letters, change dots, warnings), folder kinds, and assets with their referencing pages. |
| `markdownCounts` | Markdown files per top-level folder (Setup board). |
| `edgeCases`, `generated`, `timingsMs` | Edge-case catalogue, synthetic tree info, and how long each step took. |

## Where the fixture differs from the boards

The boards do not agree with each other everywhere. Where they conflict, the fixture follows these rules:

- **Database failover** is *modified* by the merge (+37), not *added*: the page tree shows it on `docs/deploy-guide`.
- The Merge board's step "4. Promote the build…" is left out. The History, Changes and Edit boards all show three steps.
- CommitPicker lists 9c41e07 on `docs/deploy-guide`. It is not there, otherwise the merge would bring nothing.
- Compare's file list for `2e9c0aa..5b20d4e` names six files. The real diff has four: deploy, rename, glossary and getting started.
  Backend services changes on `main` (the merge board's +10 −8).
- The MergeStart copy "4 uncommitted changes" describes the state before the staged changes were committed.

## Code

`create.mjs` is the CLI and orchestration. The history is written with one `git fast-import` stream,
then pushed to the bare remote and fetched back. `lib/content.mjs` holds the design pages,
`lib/history.mjs` the commit graph, `lib/edge-cases.mjs`, `lib/monorepo.mjs` and `lib/synthetic.mjs`
the other files, `lib/assets.mjs` the PNG and draw.io writers, and `lib/manifest.mjs` the manifest.
