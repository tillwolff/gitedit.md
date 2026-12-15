import { basename, dirname } from '@gitedit/platform';
import type { TreeNode } from '@gitedit/workspace';
import type { TreeNodeKind } from '@gitedit/ui';
import type {
  ChangeEntry,
  ChangeGroup,
  ChangeMarksSummary,
  ChangesView,
  CommitCheckRequest,
  CommitContextView,
  GitStateView,
  Problem,
  TreeLabelMode,
  TreeSnapshot,
} from '../../services/types';

/**
 * Pure helpers of the Changes screen (design-specs/Changes.md; FR-GIT-01, FR-GIT-02, FR-GIT-15).
 */

export interface Selection {
  readonly group: ChangeGroup;
  readonly path: string;
}

/**
 * Display order of the groups. Conflicts (not on the board) come first; empty groups are hidden. There is no Unsaved
 * group: every edit is written to the working tree as it is made (D-36).
 */
export const GROUP_ORDER: readonly ChangeGroup[] = ['conflicted', 'unstaged', 'staged'];

export const GROUP_TITLES: Readonly<Record<ChangeGroup, string>> = {
  conflicted: 'Conflicted',
  unstaged: 'Unstaged',
  staged: 'Staged',
};

/**
 * Entries grouped by page (FR-GIT-01 "files grouped by page"): an asset follows the page it belongs to
 * (`pagePath`), pages keep the service's order.
 */
export function orderByPage(entries: readonly ChangeEntry[]): readonly ChangeEntry[] {
  const keys: string[] = [];
  const byKey = new Map<string, ChangeEntry[]>();
  for (const e of entries) {
    const key = e.pagePath ?? e.path;
    let list = byKey.get(key);
    if (!list) {
      byKey.set(key, (list = []));
      keys.push(key);
    }
    list.push(e);
  }
  return keys.flatMap((k) => {
    const list = byKey.get(k)!;
    // The page itself first, then its assets in their order.
    return [...list.filter((e) => !e.isAsset), ...list.filter((e) => e.isAsset)];
  });
}

/** Where a path can be found, in the order a moved file is looked up (after Stage / Unstage the row moves). */
const LOOKUP: readonly ChangeGroup[] = ['staged', 'unstaged', 'conflicted'];

/**
 * The selected row: the requested one when it exists, else the same path in another group (the file moved after
 * stage/unstage), else the first staged, unstaged or conflicted row. `null` with no changes.
 */
export function resolveSelection(changes: ChangesView | null, requested: Selection | null): Selection | null {
  if (!changes) return null;
  const has = (g: ChangeGroup, p: string) => changes.groups[g].some((e) => e.path === p);
  if (requested) {
    if (has(requested.group, requested.path)) return requested;
    const moved = LOOKUP.find((g) => has(g, requested.path));
    if (moved) return { group: moved, path: requested.path };
  }
  for (const g of LOOKUP) {
    const first = orderByPage(changes.groups[g])[0];
    if (first) return { group: g, path: first.path };
  }
  return null;
}

export function totalChanges(changes: ChangesView | null): number {
  if (!changes) return 0;
  return GROUP_ORDER.reduce((n, g) => n + changes.groups[g].length, 0);
}

/**
 * What the commit form commits (FR-GIT-02): the staged changes, or with nothing staged every unstaged change (`all`:
 * "Commit all N files" stages them first). Conflicted files outside an operation count as unstaged changes: they are
 * the user's edits that a pull or a stash could not put back cleanly, and the commit marks the ones sorted out resolved
 * (no merge screen shows them). During an operation the form waits for it.
 */
export function commitScope(
  changes: ChangesView | null,
  operation: GitStateView['operation'] | undefined,
): { readonly staged: number; readonly unstaged: number; readonly all: boolean } {
  const staged = changes?.groups.staged.length ?? 0;
  const unstaged = (changes?.groups.unstaged.filter(commitsSomething).length ?? 0) + (operation ? 0 : (changes?.groups.conflicted.length ?? 0));
  return { staged, unstaged, all: staged === 0 && unstaged > 0 };
}

/**
 * What the summary before a commit checks (F32, D-55): the files {@link commitScope} commits, without deleted ones (the
 * service keeps only pages). Staged changes are checked as staged; "Commit all" checks the files as they are. `null`
 * when the commit takes no file that may be a page (nothing to check).
 */
export function commitCheckRequest(changes: ChangesView | null, operation: GitStateView['operation'] | undefined): CommitCheckRequest | null {
  if (!changes) return null;
  const { staged } = commitScope(changes, operation);
  const paths = [
    ...new Set(
      commitRows(changes, operation)
        .filter((e) => e.status !== 'D' && !e.isAsset && !e.linkedRepository)
        .map((e) => e.path),
    ),
  ].sort();
  return paths.length > 0 ? { paths, staged: staged > 0 } : null;
}

/** The rows {@link commitScope} commits: the staged ones, or with nothing staged every unstaged one ("Commit all"). */
function commitRows(changes: ChangesView, operation: GitStateView['operation'] | undefined): readonly ChangeEntry[] {
  const { staged, all } = commitScope(changes, operation);
  return staged > 0 ? changes.groups.staged : all ? [...changes.groups.unstaged.filter(commitsSomething), ...(operation ? [] : changes.groups.conflicted)] : [];
}

/**
 * The AIs whose changes the commit holds (FR-AI-45, D-59): of each file {@link commitScope} commits, every AI with a
 * change still marked there (FR-AI-27), as its trailer names it ({@link assistedByName}). The in-app chat comes first,
 * then MCP clients by name. Marks are per file: a staged file counts when its marks lie in edits not staged yet, so the
 * trailer may say a little too much, never too little.
 */
export function commitAiNames(changes: ChangesView | null, operation: GitStateView['operation'] | undefined, marks: ChangeMarksSummary): readonly string[] {
  if (!changes || marks.size === 0) return [];
  const names = new Set<string>();
  for (const e of commitRows(changes, operation)) {
    for (const by of marks.get(e.path)?.ais ?? []) names.add(assistedByName(by));
  }
  return [...names].sort((a, b) => (a === CHAT_TRAILER_NAME ? -1 : b === CHAT_TRAILER_NAME ? 1 : a.localeCompare(b)));
}

/** How the trailer names the in-app chat, whose marks say `Chat`. */
const CHAT_TRAILER_NAME = 'GitEdit.md';

/** The name an AI change mark's author gets in the trailer: `Chat` is GitEdit.md's own chat, MCP clients keep theirs. */
export function assistedByName(by: string): string {
  // A client's name is its own text: one short line without control or format characters (no bidi overrides), so it
  // stays one readable trailer.
  const name =
    by === 'Chat'
      ? CHAT_TRAILER_NAME
      : by
          .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim();
  return [...name].slice(0, 64).join('').trim() || 'AI';
}

/** A trailer line as git reads one: a token of letters, digits and `-`, optional spaces, then `:`. */
const TRAILER_LINE = /^([A-Za-z0-9-]+)\s*:(.*)$/;

/**
 * Whether a paragraph is a trailer block, by git's rule (`trailer.c`, `find_trailer_block_start`): comment lines are
 * skipped, an indented line continues the trailer above it, and the paragraph counts when every line is a trailer, or
 * when it holds a line git writes itself (`Signed-off-by: `, `(cherry picked from commit `) and at least a quarter
 * of its lines are trailers.
 */
function isTrailerBlock(lines: readonly string[]): boolean {
  let trailers = 0;
  let others = 0;
  let recognized = false;
  let afterTrailer = false;
  for (const l of lines) {
    if (l.startsWith('#')) {
      afterTrailer = false;
      continue;
    }
    // A continuation belongs to the trailer above it and counts as neither; elsewhere it is text.
    if (/^\s/.test(l)) {
      if (!afterTrailer) others++;
    } else if (l.startsWith('Signed-off-by: ') || l.startsWith('(cherry picked from commit ')) {
      trailers++;
      recognized = true;
      afterTrailer = true;
    } else if (TRAILER_LINE.test(l)) {
      trailers++;
      afterTrailer = true;
    } else {
      others++;
      afterTrailer = false;
    }
  }
  return trailers > 0 && (others === 0 || (recognized && trailers * 3 >= others));
}

/** `assisted-by:gitedit.md` for `Assisted-by:  GitEdit.md`: two trailers with the same key say the same. */
function trailerKey(line: string): string | null {
  const m = TRAILER_LINE.exec(line);
  return m ? `${m[1]!.toLowerCase()}:${m[2]!.trim().toLowerCase()}` : null;
}

/**
 * The commit message with an `Assisted-by: <name>` trailer per AI (FR-AI-45, D-59), placed as
 * `git interpret-trailers` would: in the message's trailer block when its last paragraph is one by git's rule
 * ({@link isTrailerBlock}; never the subject: `docs: fix typo` looks like a trailer), else in a new paragraph after a
 * blank line; before trailing comment lines, where `--signoff` puts its line too. A trailer the message already has is not repeated.
 * `--signoff` adds its own line to the same block after these.
 */
export function withAssistedBy(message: string, names: readonly string[]): string {
  if (!names.length || !message.trim()) return message;
  const lines = message.replace(/\s+$/, '').split('\n');
  let end = lines.length;
  while (end > 0 && (lines[end - 1]!.startsWith('#') || lines[end - 1]!.trim() === '')) end--;
  // Only comment-like lines (`#123 Fix login`): the app commits with whitespace clean-up, so git keeps them as text.
  if (end === 0) end = lines.length;
  const body = lines.slice(0, end);
  const have = new Set(body.map(trailerKey));
  const add: string[] = [];
  for (const n of names) {
    const line = `Assisted-by: ${n}`;
    const key = trailerKey(line);
    if (have.has(key)) continue;
    have.add(key);
    add.push(line);
  }
  if (!add.length) return message;
  const lastBlank = body.findLastIndex((l) => l.trim() === '');
  const firstText = body.findIndex((l) => l.trim() !== '');
  const inBlock = lastBlank > firstText && isTrailerBlock(body.slice(lastBlank + 1));
  return [...body, ...(inBlock ? [] : ['']), ...add, ...lines.slice(end)].join('\n');
}

/** The summary's groups, in the order they are named: what matters most first. */
const CHECK_GROUPS: readonly { readonly test: (rule: string) => boolean; readonly one: string; readonly many: string }[] = [
  { test: (r) => r === 'safety/secret', one: 'possible secret', many: 'possible secrets' },
  { test: (r) => r === 'safety/conflict-marker', one: 'unresolved conflict', many: 'unresolved conflicts' },
  { test: (r) => r.startsWith('link/'), one: 'broken link', many: 'broken links' },
  { test: (r) => r.startsWith('spelling/') || r.startsWith('terms/'), one: 'spelling problem', many: 'spelling problems' },
];

/**
 * The problems of the summary before a commit in a few words (F32): `2 broken links and 1 possible secret`. Secrets,
 * conflicts, links and spelling are named; the rest is `1 other problem` (`1 problem` when nothing else is named).
 */
export function commitChecksSummary(problems: readonly Pick<Problem, 'rule'>[]): string {
  const counts = CHECK_GROUPS.map(() => 0);
  let other = 0;
  for (const p of problems) {
    const i = CHECK_GROUPS.findIndex((g) => g.test(p.rule));
    if (i >= 0) counts[i]!++;
    else other++;
  }
  const parts = CHECK_GROUPS.flatMap((g, i) => (counts[i]! > 0 ? [`${counts[i]} ${counts[i] === 1 ? g.one : g.many}`] : []));
  if (other > 0) parts.push(`${other} ${parts.length > 0 ? 'other ' : ''}${other === 1 ? 'problem' : 'problems'}`);
  if (parts.length <= 1) return parts[0] ?? 'no problems';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * Whether staging an unstaged row puts something in this repository's commit: a linked repository (submodule) with
 * only edits inside it, at the commit it points at, has nothing (those edits are its own repository's), so Commit all
 * and Stage all leave it out; its row stays (FR-GIT-01, FR-GIT-02). One whose folder was deleted (`D`) changes this
 * repository.
 */
export function commitsSomething(e: Pick<ChangeEntry, 'linkedRepository' | 'status'>): boolean {
  return !e.linkedRepository || e.linkedRepository.newCommits || e.status === 'D';
}

/**
 * `Commit 2 files` / `Commit 1 file`; with nothing staged, `Commit all 3 files` (the commit stages every unstaged
 * change first) or `Commit` when there is nothing to commit.
 */
export function commitLabel(staged: number, unstaged = 0): string {
  const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
  if (staged > 0) return `Commit ${files(staged)}`;
  return unstaged > 0 ? `Commit all ${files(unstaged)}` : 'Commit';
}

/**
 * `As Maria Keller · pre-commit hook runs first` (Changes.md §6), plus signing when configured (FR-GIT-15). Hooks and
 * signing the commit goes ahead without (`notRun`: the web app's local folders, D-61) are left out.
 */
export function commitMeta(ctx: Pick<CommitContextView, 'authorName' | 'hooks' | 'signing'> & Partial<Pick<CommitContextView, 'notRun'>>): string | null {
  const parts: string[] = [];
  if (ctx.authorName) parts.push(`As ${ctx.authorName}`);
  // Hooks that do not run here: the note below says so.
  const hooks = ctx.notRun?.hooks ? [] : ctx.hooks;
  if (hooks.length === 1) parts.push(`${hooks[0]} hook runs first`);
  else if (hooks.length > 1) parts.push(`${hooks.slice(0, -1).join(', ')} and ${hooks[hooks.length - 1]} hooks run first`);
  if (ctx.signing.enabled && !ctx.notRun?.signing)
    parts.push(
      `signed${ctx.signing.format === 'ssh' ? ' with SSH' : ctx.signing.format === 'x509' ? ' with X.509' : ctx.signing.format === 'openpgp' ? ' with GPG' : ''}`,
    );
  return parts.length ? parts.join(' · ') : null;
}

/**
 * The commit form's grey note in a local folder of the web app (D-61; board "Local folder · commits skip git hooks and
 * signing"): one sentence for each thing the commit goes ahead without; empty elsewhere.
 */
export function notRunNotes(ctx: Pick<CommitContextView, 'notRun'>): readonly string[] {
  const notes: string[] = [];
  if (ctx.notRun?.hooks) notes.push('This repository’s git hooks don’t run in the browser.');
  if (ctx.notRun?.signing) notes.push('Commits made here are not signed.');
  return notes;
}

/**
 * The commit form's note when git does not know the user's name, their email or both (git refuses to commit without
 * either); `null` when it knows both (FR-GIT-02).
 */
export function identityNote(ctx: Pick<CommitContextView, 'authorName' | 'authorEmail'>): string | null {
  if (ctx.authorName && ctx.authorEmail) return null;
  const missing =
    !ctx.authorName && !ctx.authorEmail ? 'your name and email (user.name, user.email)' : !ctx.authorName ? 'your name (user.name)' : 'your email (user.email)';
  return `Set ${missing} in git before you commit.`;
}

/** What changed in a linked repository's (submodule's) row, in place of line counts: "new commits, local edits". */
export function linkedRepositoryNote(l: NonNullable<ChangeEntry['linkedRepository']>): string {
  if (l.nested) return 'separate repository';
  return [l.newCommits ? 'new commits' : '', l.localEdits ? 'local edits' : ''].filter(Boolean).join(', ') || 'changed';
}

/**
 * Row action of a group (Changes.md §4 "Row action by group"). A conflicted file outside an operation (`overlap`: a
 * pull or a stash could not put the user's edit back cleanly) is marked resolved by staging it, once it is sorted out;
 * during a merge or rebase the merge screen resolves it.
 */
export function rowAction(
  group: ChangeGroup,
  entry: Pick<ChangeEntry, 'displayPath' | 'linkedRepository'>,
  o: { readonly overlap?: boolean } = {},
): { readonly verb: 'Stage' | 'Unstage'; readonly icon: 'plus' | 'minus'; readonly label: string } | null {
  // A folder that is a repository of its own: staging it would add a link to that repository, not its files.
  if (entry.linkedRepository?.nested) return null;
  switch (group) {
    case 'staged':
      return { verb: 'Unstage', icon: 'minus', label: `Unstage ${entry.displayPath}` };
    case 'unstaged':
      return { verb: 'Stage', icon: 'plus', label: `Stage ${entry.displayPath}` };
    default:
      return o.overlap ? { verb: 'Stage', icon: 'plus', label: `Mark ${entry.displayPath} resolved` } : null;
  }
}

/**
 * Confirmation copy for Discard / Revert (FR-GIT-01 "discard with confirmation", NFR-05).
 * `includeStaged`: the file goes back to its last commit (Revert from a Staged row). `alsoStaged`: an Unstaged row
 * whose file also has staged changes, so it goes back to the staged version.
 */
export function discardCopy(
  entries: readonly Pick<ChangeEntry, 'title' | 'displayPath' | 'status'>[],
  o: { readonly includeStaged?: boolean; readonly alsoStaged?: boolean } = {},
): { readonly title: string; readonly body: string; readonly confirm: string } {
  if (entries.length === 1) {
    const e = entries[0]!;
    if (e.status === 'A')
      return {
        title: `Remove ${e.title}?`,
        body: `${e.displayPath} is new and not committed yet. Reverting removes the file and moves it to the trash.`,
        confirm: 'Remove file',
      };
    if (o.includeStaged)
      return {
        title: `Revert ${e.title} to the last commit?`,
        body: `Your staged and unstaged changes to ${e.displayPath} are removed and the file goes back to its last committed version. This cannot be undone.`,
        confirm: 'Revert file',
      };
    return {
      title: `Revert ${e.title}?`,
      body: o.alsoStaged
        ? `Your unstaged changes to ${e.displayPath} are removed and the file goes back to its staged version. Staged changes stay. This cannot be undone.`
        : `Your changes to ${e.displayPath} are removed and the file goes back to its last committed version. This cannot be undone.`,
      confirm: 'Revert file',
    };
  }
  return {
    title: `Discard ${entries.length} unstaged changes?`,
    body: 'Every unstaged change goes back to its last committed or staged version, and new files move to the trash. Staged changes stay. This cannot be undone.',
    confirm: 'Discard all',
  };
}

/**
 * Row label of the list view ("Names", Changes board): the page title (asset: its file name) with the path below, or
 * the file name with only its folder below (the name is already shown). Renames keep `old → new` as the path.
 * `tooltip` is the other value.
 */
export function listLabel(e: ChangeEntry, labels: TreeLabelMode): { readonly label: string; readonly path: string; readonly tooltip: string } {
  const renamed = e.oldPath && e.status === 'R' && !e.displayPath.includes('→') ? `${shortPath(e.oldPath, e)} → ${e.displayPath}` : null;
  if (labels === 'title') return { label: e.title, path: renamed ?? e.displayPath, tooltip: e.isAsset ? e.displayPath + e.title : e.displayPath };
  const folder = e.isAsset ? e.displayPath : e.displayPath.includes('/') ? `${dirname(e.displayPath)}/` : '';
  return { label: basename(e.path), path: renamed ?? folder, tooltip: e.title };
}

/** The old path of a rename, relative to the docs root like `displayPath`. */
export function shortPath(oldPath: string, e: Pick<ChangeEntry, 'path' | 'displayPath'>): string {
  const prefix = e.path.endsWith(e.displayPath) ? e.path.slice(0, e.path.length - e.displayPath.length) : '';
  return prefix && oldPath.startsWith(prefix) ? oldPath.slice(prefix.length) : oldPath;
}

/** A node of the tree view (Changes board "Show as: Tree"). */
export interface ChangesTreeNode {
  /** Unique in its group: a folder's repo path with a trailing `/`, or the changed file's repo path. */
  readonly key: string;
  readonly kind: TreeNodeKind;
  readonly label: string;
  /** The other value: the path for a title, the title for a file name. */
  readonly tooltip: string;
  /** The change of this row: a file, or the README of a folder page (the folder row is the page, like in the page tree). */
  readonly entry: ChangeEntry | null;
  readonly children: readonly ChangesTreeNode[];
}

/**
 * The changed files of a group in their folders (Changes board "Show as: Tree"; FR-GIT-01). Folders, their kinds and
 * titles come from the page tree (a folder with a README is a folder page that carries its title and its README's
 * change; the docs-root README is the home row, first), siblings in the page tree's order for the label mode, files
 * the tree does not have (deleted ones) after them by label. Only folders that hold a change are shown; files outside
 * the docs root keep their repository folders.
 */
export function changesTree(entries: readonly ChangeEntry[], tree: TreeSnapshot | null, labels: TreeLabelMode): ChangesTreeNode[] {
  const docsRoot = tree?.docsRoot ?? '';
  const byPath = new Map<string, TreeNode>();
  const byPage = new Map<string, TreeNode>();
  const position = new Map<string, number>();
  for (const n of tree?.nodes.values() ?? []) {
    byPath.set(n.path, n);
    if (n.pagePath && n.kind !== 'page') byPage.set(n.pagePath, n);
    n.children[labels].forEach((id, i) => position.set(id, i));
  }
  const rel = (p: string) => (docsRoot && p.startsWith(`${docsRoot}/`) ? p.slice(docsRoot.length + 1) : p);

  interface Draft {
    key: string;
    kind: TreeNodeKind;
    label: string;
    tooltip: string;
    entry: ChangeEntry | null;
    order: number;
    readonly children: Map<string, Draft>;
  }
  const root: Draft = { key: '', kind: 'folder', label: '', tooltip: '', entry: null, order: 0, children: new Map() };
  const orderOf = (n: TreeNode | undefined) => (n ? (position.get(n.id) ?? Infinity) : Infinity);
  const folder = (dir: string): Draft => {
    const base = docsRoot && (dir === docsRoot || dir.startsWith(`${docsRoot}/`)) ? docsRoot : '';
    let node = root;
    let acc = base;
    for (const seg of dir.slice(base.length).split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      const key = `${acc}/`;
      let next = node.children.get(key);
      if (!next) {
        const t = byPath.get(acc);
        const kind: TreeNodeKind = t?.kind === 'folderPage' ? 'folder-page' : t?.kind === 'assetFolder' ? 'asset-folder' : 'folder';
        const title = t?.title || seg;
        next = {
          key,
          kind,
          label: labels === 'title' ? title : seg,
          tooltip: labels === 'title' ? `${rel(acc)}/` : title,
          entry: null,
          order: orderOf(t),
          children: new Map(),
        };
        node.children.set(key, next);
      }
      node = next;
    }
    return node;
  };
  const home: Draft[] = [];
  for (const e of entries) {
    const owner = byPage.get(e.path);
    if (owner && owner.id === tree?.rootId) {
      home.push(leaf(e, 'home', Infinity));
      continue;
    }
    if (owner) {
      // A folder page's README is the folder row itself.
      const f = folder(owner.path);
      f.entry = e;
      continue;
    }
    const t = byPath.get(e.path);
    const kind: TreeNodeKind = e.isAsset || t?.kind === 'asset' ? (/\.drawio(\.svg|\.png)?$/i.test(e.path) ? 'diagram' : 'asset') : 'page';
    const parent = folder(dirname(e.path));
    parent.children.set(e.path, leaf(e, kind, orderOf(t)));
  }
  function leaf(e: ChangeEntry, kind: TreeNodeKind, order: number): Draft {
    const renamed = e.oldPath && e.status === 'R' ? `${rel(e.oldPath)} → ${rel(e.path)}` : null;
    return {
      key: e.path,
      kind,
      label: labels === 'title' ? e.title : basename(e.path),
      tooltip: labels === 'title' ? (renamed ?? rel(e.path)) : e.title,
      entry: e,
      order,
      children: new Map(),
    };
  }
  const finish = (d: Draft): ChangesTreeNode => ({
    key: d.key,
    kind: d.kind,
    label: d.label,
    tooltip: d.tooltip,
    entry: d.entry,
    children: [...d.children.values()].sort(bySiblingOrder).map(finish),
  });
  return [...home, ...[...root.children.values()].sort(bySiblingOrder)].map(finish);
}

function bySiblingOrder(a: { readonly order: number; readonly label: string }, b: { readonly order: number; readonly label: string }): number {
  if (a.order !== b.order) return a.order === Infinity ? 1 : b.order === Infinity ? -1 : a.order - b.order;
  return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
}

/** A visible row of {@link changesTree}: folders are open unless collapsed (`collapsed` holds their keys). */
export interface ChangesTreeRow {
  readonly node: ChangesTreeNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly open: boolean;
}

export function changesTreeRows(nodes: readonly ChangesTreeNode[], collapsed: ReadonlySet<string>): ChangesTreeRow[] {
  const out: ChangesTreeRow[] = [];
  const walk = (list: readonly ChangesTreeNode[], depth: number) => {
    for (const node of list) {
      const hasChildren = node.children.length > 0;
      const open = hasChildren && !collapsed.has(node.key);
      out.push({ node, depth, hasChildren, open });
      if (open) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return out;
}
