import { shortOid } from '@gitedit/text';
import { basename, dirname, GitEditError, isGitEditError, type RelPath } from '@gitedit/platform';
import { INDEX_REV, WORKTREE_REV, type CommitInfo, type FileChange } from '@gitedit/git';
import { isMarkdownPath, isUnder, type TreeNode, type TreeSnapshot } from '@gitedit/workspace';
import type { ChangedFile, ChangedTreeNode, CompareService, CompareSessionView, PageDiffView, RevisionSpec, RevisionSummary } from '../types';
import { buildPageDiff, type DiffSide } from './gitDiff';
import { docsRel, emptyTreeOid, markdownTitle, treeTitle } from './gitHost';
import type { GitCore } from './gitState';
import { countLines } from './gitState';

/**
 * Compare (FR-DIFF-01..13; Compare and CommitPicker boards): two sides — commits, branches, tags, the working tree,
 * the index, "the previous version of this page", or the parent of a commit — and the
 * changed files below the docs root between them (renames with similarity, FR-DIFF-12), as a list (pages first, then
 * assets) and as the docs-root tree annotated with changes. Page diffs come from the markdown worker's diff engine
 * (rendered + source, front matter table, change counts; NFR-04).
 */
type Side =
  | { readonly kind: 'rev'; readonly sha: string; readonly summary: RevisionSummary }
  | { readonly kind: 'index'; readonly summary: RevisionSummary }
  | { readonly kind: 'worktree'; readonly summary: RevisionSummary };

interface Session {
  readonly view: CompareSessionView;
  readonly base: Side;
  readonly compare: Side;
}

const RANK: Record<Side['kind'], number> = { rev: 0, index: 1, worktree: 2 };
const MAX_TITLE_READS = 100;
const MAX_SIZE_READS = 200;

export function createCompareService(core: GitCore): CompareService {
  const { ctx } = core;
  const sessions = new Map<string, Session>();
  ctx.repo.subscribe(() => sessions.clear());

  const pseudo = (spec: RevisionSpec, label: string): RevisionSummary => ({
    spec,
    label,
    branch: null,
    sha: null,
    shortSha: null,
    subject: null,
    authorName: null,
    date: null,
  });
  const fromCommit = (spec: RevisionSpec, c: CommitInfo, label: string, branch: string | null): RevisionSummary => ({
    spec,
    label,
    branch,
    sha: c.oid,
    shortSha: shortOid(c.oid),
    subject: c.subject,
    authorName: c.author.name,
    date: c.author.date,
  });
  const commitAt = async (rev: string): Promise<CommitInfo> => {
    const c = (await core.host().gitLog(core.repoId(), { rev, limit: 1 })).items[0];
    if (!c) throw new GitEditError('INVALID_REF', `There is no commit ${rev}.`, { details: { rev } });
    return c;
  };
  const resolveRev = async (rev: string): Promise<string> => {
    try {
      return await core.host().gitResolve(core.repoId(), rev);
    } catch (err) {
      if (isGitEditError(err, 'INVALID_REF', 'NOT_FOUND', 'GIT_FAILED', 'INVALID_ARGUMENT'))
        throw new GitEditError('INVALID_REF', `"${rev}" is not a branch, tag or commit in this repository.`, { details: { rev } });
      throw err;
    }
  };
  const hasPendingChanges = async (path: RelPath) => {
    const s = core.pages.sessions.get(path);
    if (s !== undefined && !s.closed && s.pending) return true;
    const st = await core.host().gitStatus(core.repoId(), { pathspec: [path] });
    return st.some((e) => e.path === path && e.kind !== 'ignored');
  };

  const resolveSide = async (spec: RevisionSpec): Promise<Side> => {
    switch (spec.kind) {
      case 'workingTree':
        return { kind: 'worktree', summary: pseudo(spec, 'Working tree') };
      case 'staged':
        return { kind: 'index', summary: pseudo(spec, 'Staged') };
      case 'branch': {
        const c = await commitAt(await resolveRev(spec.name));
        return { kind: 'rev', sha: c.oid, summary: fromCommit(spec, c, spec.name, spec.name) };
      }
      case 'tag': {
        const c = await commitAt(await resolveRev(`refs/tags/${spec.name}`));
        return { kind: 'rev', sha: c.oid, summary: fromCommit(spec, c, spec.name, null) };
      }
      case 'commit': {
        const c = await commitAt(await resolveRev(spec.sha));
        return { kind: 'rev', sha: c.oid, summary: fromCommit(spec, c, spec.branch ?? shortOid(c.oid), spec.branch ?? null) };
      }
      case 'parentOf': {
        const c = await commitAt(await resolveRev(spec.sha));
        const parent = c.parents[0];
        if (!parent) return { kind: 'rev', sha: emptyTreeOid(ctx.requireRepo().location.objectFormat), summary: pseudo(spec, 'Before the first commit') };
        const p = await commitAt(parent);
        return { kind: 'rev', sha: p.oid, summary: fromCommit(spec, p, shortOid(p.oid), null) };
      }
      case 'previous': {
        // The last committed version when the page has pending changes, else the version before the last commit.
        const items = (await core.host().gitLog(core.repoId(), { rev: 'HEAD', paths: [spec.path], follow: true, limit: 2 })).items;
        const pick = (await hasPendingChanges(spec.path)) ? items[0] : items[1];
        if (pick) return { kind: 'rev', sha: pick.oid, summary: fromCommit(spec, pick, 'Previous version', null) };
        // One saved version and nothing pending: the version before the commit that added the page (the page did not
        // exist there), so the page shows as added. Comparing that commit with itself would show nothing at all.
        const added = items[0];
        if (!added) throw new GitEditError('INVALID_REF', `${basename(spec.path)} has no earlier version.`, { details: { path: spec.path } });
        const parent = added.parents[0];
        const label = 'Before this page was added';
        if (!parent) return { kind: 'rev', sha: emptyTreeOid(ctx.requireRepo().location.objectFormat), summary: pseudo(spec, label) };
        const p = await commitAt(parent);
        return { kind: 'rev', sha: p.oid, summary: fromCommit(spec, p, label, null) };
      }
    }
  };

  /**
   * Branch against branch ("Compare my branch with main", FR-DIFF-02): the base side is where the compare branch left
   * the base branch (their merge base), as in a pull request. Otherwise commits that only the base branch has would
   * show up reversed, as if the compare branch had undone them. Commits, tags and pseudo sides compare as they are.
   */
  const branchBase = async (baseSpec: RevisionSpec, compareSpec: RevisionSpec, base: Side, compare: Side): Promise<Side> => {
    if (baseSpec.kind !== 'branch' || compareSpec.kind !== 'branch' || base.kind !== 'rev' || compare.kind !== 'rev') return base;
    const mb = await core
      .host()
      .gitMergeBase(core.repoId(), base.sha, compare.sha)
      .catch(() => null);
    if (!mb || mb === base.sha) return base;
    const c = await commitAt(mb);
    return { kind: 'rev', sha: c.oid, summary: fromCommit(baseSpec, c, baseSpec.name, baseSpec.name) };
  };

  const revOf = (s: Side): string => (s.kind === 'rev' ? s.sha : s.kind === 'index' ? INDEX_REV : WORKTREE_REV);

  const changedFiles = async (base: Side, compare: Side, pathspec: readonly RelPath[]): Promise<FileChange[]> => {
    if (base.kind === compare.kind && base.kind !== 'rev') return [];
    if (base.kind === 'rev' && compare.kind === 'rev' && base.sha === compare.sha) return [];
    const inverted = RANK[base.kind] > RANK[compare.kind];
    const [a, b] = inverted ? [compare, base] : [base, compare];
    const list = await core.host().gitDiffTrees(core.repoId(), revOf(a), revOf(b), { ...(pathspec.length ? { pathspec } : {}), renames: true, numstat: true });
    return inverted ? list.map(invert) : list;
  };

  const sizesOf = async (files: readonly FileChange[], compare: Side, base: Side): Promise<Map<string, number>> => {
    const sizes = new Map<string, number>();
    const assets = files.filter((f) => !isMarkdownPath(f.path)).slice(0, MAX_SIZE_READS);
    if (!assets.length) return sizes;
    const zero = /^0+$/;
    const wantOid = new Map<string, string>();
    const wantStat: string[] = [];
    for (const f of assets) {
      const side = f.status === 'D' ? base : compare;
      const oid = f.status === 'D' ? f.oldOid : f.newOid;
      if (side.kind === 'worktree' || !oid || zero.test(oid)) wantStat.push(f.status === 'D' ? (f.oldPath ?? f.path) : f.path);
      else wantOid.set(oid, f.path);
    }
    const id = core.repoId();
    const [stats, blobs] = await Promise.all([
      wantStat.length
        ? core
            .host()
            .fsStatMany(id, wantStat)
            .catch(() => [])
        : Promise.resolve([]),
      wantOid.size
        ? core
            .host()
            .gitReadBlobs(id, [...wantOid.keys()])
            .catch(() => [] as [string, Uint8Array][])
        : Promise.resolve([] as [string, Uint8Array][]),
    ]);
    wantStat.forEach((p, i) => {
      const st = stats[i];
      if (st) sizes.set(p, st.size);
    });
    for (const [oid, bytes] of blobs) sizes.set(wantOid.get(oid)!, bytes.length);
    return sizes;
  };

  /** Titles from the page tree; pages it does not have (deleted, only on the other revision) are read from their side. */
  const titlesOf = async (files: readonly FileChange[], tree: TreeSnapshot | null, base: Side, compare: Side): Promise<Map<string, string>> => {
    const titles = new Map<string, string>();
    const unknown: FileChange[] = [];
    for (const f of files) {
      if (!isMarkdownPath(f.path)) titles.set(f.path, basename(f.path));
      else {
        const known = treeTitle(tree, f.path) ?? (f.oldPath ? treeTitle(tree, f.oldPath) : null);
        if (known) titles.set(f.path, known);
        else unknown.push(f);
      }
    }
    await Promise.all(
      unknown.slice(0, MAX_TITLE_READS).map(async (f) => {
        const text = await (f.status === 'D' ? sideText(core, base, f.oldPath ?? f.path) : sideText(core, compare, f.path)).catch(() => null);
        titles.set(f.path, await markdownTitle(text ?? '', f.path, ctx.pages));
      }),
    );
    for (const f of unknown) if (!titles.has(f.path)) titles.set(f.path, await markdownTitle('', f.path, ctx.pages));
    return titles;
  };

  const untrackedCounts = async (files: FileChange[], compare: Side): Promise<FileChange[]> => {
    if (compare.kind !== 'worktree') return files;
    const need = files.filter((f) => f.status === 'A' && f.additions === undefined && isMarkdownPath(f.path)).map((f) => f.path);
    if (!need.length) return files;
    const read = new Map(
      await core
        .host()
        .fsReadMany(core.repoId(), need.slice(0, MAX_SIZE_READS), { maxBytes: 1024 * 1024 })
        .catch(() => []),
    );
    return files.map((f) => {
      const b = read.get(f.path);
      const n = b ? countLines(b) : null;
      return n !== null && n !== undefined && f.additions === undefined ? { ...f, additions: n, deletions: 0 } : f;
    });
  };

  return {
    async open(request): Promise<CompareSessionView> {
      await ctx.ready();
      ctx.requireRepo();
      // The working tree side is what the editors show (D-36): pending writes first, also of a page closing right now.
      await ctx.flushWrites();
      const tree = await ctx.whenTree();
      const docsRoot = core.docsRoot();
      const [base0, compare] = await Promise.all([resolveSide(request.base), resolveSide(request.compare)]);
      const base = await branchBase(request.base, request.compare, base0, compare);
      const scope = request.scope ?? null;
      const pathspec = scope && !isUnder(scope, docsRoot) ? [scope] : docsRoot ? [docsRoot] : [];
      let changes = await changedFiles(base, compare, pathspec);
      if (scope) changes = changes.filter((c) => c.path === scope || c.oldPath === scope);
      changes = await untrackedCounts(changes, compare);
      const [titles, sizes] = await Promise.all([titlesOf(changes, tree, base, compare), sizesOf(changes, compare, base)]);
      const files: ChangedFile[] = changes.map((c) => {
        const kind = isMarkdownPath(c.path) ? 'page' : 'asset';
        const status = c.status === 'R' ? 'R' : c.status === 'A' || c.status === 'C' ? 'A' : c.status === 'D' ? 'D' : 'M';
        const rel = (p: string) => (kind === 'asset' ? (dirname(p) ? `${docsRel(docsRoot, dirname(p))}/` : '') : docsRel(docsRoot, p));
        const size = sizes.get(c.path);
        return {
          path: c.path,
          displayPath: status === 'R' && c.oldPath && kind === 'page' ? `${rel(c.oldPath)} → ${rel(c.path)}` : rel(c.path),
          ...(c.oldPath && status === 'R' ? { oldPath: c.oldPath } : {}),
          kind,
          title: titles.get(c.path) ?? basename(c.path),
          status,
          ...(c.additions !== undefined && !c.binary && c.additions > 0 ? { additions: c.additions } : {}),
          ...(c.deletions !== undefined && !c.binary && c.deletions > 0 ? { deletions: c.deletions } : {}),
          ...(kind === 'asset' && size !== undefined ? { sizeBytes: size } : {}),
          ...(c.similarity !== undefined && status === 'R' ? { similarity: c.similarity } : {}),
        };
      });
      files.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'page' ? -1 : 1) : a.path.localeCompare(b.path)));
      const baseRev = base.kind === 'rev' ? base.sha : null;
      const compareRev = compare.kind === 'rev' ? compare.sha : baseRev ? 'HEAD' : null;
      const commitCount =
        baseRev && compareRev && baseRev !== compareRev && !/^0+$/.test(baseRev)
          ? await core
              .host()
              .gitCountCommits(core.repoId(), baseRev, compareRev)
              .catch(() => 0)
          : 0;
      const view: CompareSessionView = {
        id: ctx.nextId('compare'),
        base: base.summary,
        compare: compare.summary,
        commitCount,
        files,
        tree: changedTree(tree, files),
        initialPath: scope ?? files.find((f) => f.kind === 'page')?.path ?? files[0]?.path ?? null,
        scope,
      };
      sessions.set(view.id, { view, base, compare });
      return view;
    },
    async pageDiff(sessionId, path, o): Promise<PageDiffView> {
      await ctx.ready();
      const s = sessions.get(sessionId);
      if (!s) throw new GitEditError('NOT_FOUND', 'This comparison was closed. Open it again.', { details: { sessionId } });
      const file = s.view.files.find((f) => f.path === path);
      const oldPath = file?.oldPath ?? path;
      const label = (r: RevisionSummary) => ({ label: r.branch ?? r.label, detail: r.shortSha ?? '', ...(r.date ? { date: r.date } : {}) });
      return buildPageDiff(core, {
        path,
        oldPath,
        old: file?.status === 'A' ? { kind: 'none' } : diffSide(s.base, oldPath),
        new: file?.status === 'D' ? { kind: 'none' } : diffSide(s.compare, path),
        left: label(s.view.base),
        right: label(s.view.compare),
        chip: null,
        displayPath: file?.displayPath ?? core.rel(path),
        ...(file ? { title: file.title } : {}),
        ...(o?.ignoreWhitespace !== undefined ? { ignoreWhitespace: o.ignoreWhitespace } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
      });
    },
    async close(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

function diffSide(s: Side, path: RelPath): DiffSide {
  switch (s.kind) {
    case 'rev':
      return /^0+$/.test(s.sha) || s.summary.label === 'Before the first commit' ? { kind: 'none' } : { kind: 'rev', rev: s.sha, path };
    case 'index':
      return { kind: 'rev', rev: INDEX_REV, path };
    case 'worktree':
      return { kind: 'worktree', path };
  }
}

/** Canonical text of `path` on a side (`null` when missing or binary). */
async function sideText(core: GitCore, s: Side, path: RelPath): Promise<string | null> {
  const ws = core.ctx.workspaceWorker;
  try {
    switch (s.kind) {
      case 'rev':
        if (s.summary.label === 'Before the first commit') return null;
        return (await ws.readRevisionText(s.sha, path))?.text ?? null;
      case 'index':
        return (await ws.readRevisionText(INDEX_REV, path))?.text ?? null;
      case 'worktree': {
        const f = await ws.readPage(path);
        return f.undecodable ? null : f.text;
      }
    }
  } catch (err) {
    if (isGitEditError(err, 'NOT_FOUND', 'INVALID_REF')) return null;
    throw err;
  }
}

/** The diff from the other direction: added ↔ deleted, renames reversed, line counts swapped. */
function invert(c: FileChange): FileChange {
  const status = c.status === 'A' ? 'D' : c.status === 'D' ? 'A' : c.status;
  const renamed = (c.status === 'R' || c.status === 'C') && c.oldPath;
  return {
    ...c,
    status,
    path: renamed ? c.oldPath! : c.path,
    ...(renamed ? { oldPath: c.path } : {}),
    ...(c.newOid !== undefined ? { oldOid: c.newOid } : {}),
    ...(c.oldOid !== undefined ? { newOid: c.oldOid } : {}),
    ...(c.additions !== undefined ? { deletions: c.additions } : {}),
    ...(c.deletions !== undefined ? { additions: c.deletions } : {}),
  };
}

/**
 * The docs-root tree of the Compare tree view (home page first, then the top-level nodes in display order), every
 * node annotated with its change; changed files the current tree does not have (deleted pages, pages only on the
 * other revision) are inserted below their folder.
 */
function changedTree(tree: TreeSnapshot, files: readonly ChangedFile[]): ChangedTreeNode[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const placed = new Set<string>();
  const annotate = (path: RelPath): Partial<ChangedTreeNode> => {
    const f = byPath.get(path);
    if (!f) return {};
    placed.add(path);
    return {
      status: f.status,
      ...(f.additions !== undefined ? { additions: f.additions } : {}),
      ...(f.deletions !== undefined ? { deletions: f.deletions } : {}),
      ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
      ...(f.oldPath ? { tooltip: `${f.oldPath} → ${f.path}` } : {}),
    };
  };
  const build = (n: TreeNode): ChangedTreeNode => {
    const kids = n.children.title.map((id) => tree.nodes.get(id)).filter((c): c is TreeNode => c !== undefined);
    const kind: ChangedTreeNode['kind'] =
      n.kind === 'page'
        ? 'page'
        : n.kind === 'folderPage'
          ? 'folderpage'
          : n.kind === 'plainFolder'
            ? 'folder'
            : n.kind === 'assetFolder'
              ? 'assetfolder'
              : 'asset';
    const path = n.kind === 'page' || n.kind === 'folderPage' ? (n.pagePath ?? n.path) : n.kind === 'asset' ? n.path : `${n.path}/`;
    const own = n.kind === 'asset' || n.kind === 'page' || n.kind === 'folderPage' ? annotate(n.pagePath ?? n.path) : {};
    const children = kids.length ? kids.map(build) : undefined;
    const extra = insertMissing(n.kind === 'page' || n.kind === 'asset' ? null : n.path);
    const all = children || extra.length ? [...(children ?? []), ...extra] : undefined;
    return {
      title: n.title || n.name,
      path,
      tooltip: path,
      kind,
      ...own,
      changed: own.status !== undefined || (all?.some((c) => c.changed) ?? false),
      ...(all ? { children: all } : {}),
    };
  };
  // Changed files whose folder exists in the tree but which are not in it themselves.
  const missingByFolder = new Map<string, ChangedFile[]>();
  const known = new Set<string>();
  for (const n of tree.nodes.values()) {
    known.add(n.path);
    if (n.pagePath) known.add(n.pagePath);
  }
  const folders = new Set<string>([...tree.nodes.values()].filter((n) => n.kind !== 'page' && n.kind !== 'asset').map((n) => n.path));
  const orphans: ChangedFile[] = [];
  for (const f of files) {
    if (known.has(f.path)) continue;
    let dir = dirname(f.path);
    while (dir && !folders.has(dir) && dir !== tree.docsRoot) dir = dirname(dir);
    if (folders.has(dir) || dir === tree.docsRoot) {
      const list = missingByFolder.get(dir) ?? [];
      list.push(f);
      missingByFolder.set(dir, list);
    } else orphans.push(f);
  }
  const leaf = (f: ChangedFile): ChangedTreeNode => {
    placed.add(f.path);
    return {
      title: f.title,
      path: f.path,
      tooltip: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
      kind: f.kind === 'page' ? 'page' : 'asset',
      status: f.status,
      ...(f.additions !== undefined ? { additions: f.additions } : {}),
      ...(f.deletions !== undefined ? { deletions: f.deletions } : {}),
      ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
      changed: true,
    };
  };
  function insertMissing(folder: RelPath | null): ChangedTreeNode[] {
    if (folder === null) return [];
    return (missingByFolder.get(folder) ?? []).map(leaf);
  }
  const root = tree.nodes.get(tree.rootId);
  if (!root) return files.map(leaf);
  const out: ChangedTreeNode[] = [];
  if (root.pagePath) {
    const own = annotate(root.pagePath);
    out.push({ title: root.title, path: root.pagePath, tooltip: root.pagePath, kind: 'home', ...own, changed: own.status !== undefined });
  }
  for (const id of root.children.title) {
    const n = tree.nodes.get(id);
    if (n) out.push(build(n));
  }
  out.push(...insertMissing(root.path));
  for (const f of orphans) if (!placed.has(f.path)) out.push(leaf(f));
  return out;
}
