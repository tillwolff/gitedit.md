import { basename, GitEditError, isAtomicTempName, isGitEditError, runTask, type RelPath, type Task, type TaskContext } from '@gitedit/platform';
import { INDEX_REV, branchNameProblem, type ConflictEntry, type PullResult, type PushResult, type StatusEntry } from '@gitedit/git';
import { sniffCharset, tryDecode } from '@gitedit/text';
import type {
  ChangeEntry,
  CheckoutOutcomeView,
  CommitContextView,
  CommitOutcomeView,
  GitService,
  OverlapView,
  PageDiffView,
  PutBackOutcomeView,
  SyncOutcomeView,
} from '../types';
import { toAppErrorView } from '../errors';
import { buildPageDiff, type DiffSide } from './gitDiff';
import { branchList, listCommits, recordCheckout, revisionBranches, searchRevisions } from './gitBranches';
import { plural, withHostProgress } from './gitHost';
import type { GitCore } from './gitState';
import type { OverlapStashes } from './overlapStashes';
import { gitGraph } from './graph';
import { pageHistory } from './history';

/** NUL bytes between two ASCII characters at most: 1 in UTF-16, 3 in UTF-32 (either byte order). */
const MAX_NUL_RUN = 3;
/** git's default conflict marker length; the `conflict-marker-size` attribute sets another. */
const MARKER_SIZE = 7;
const LF = 0x0a;
const CR = 0x0d;
const COLON = 0x3a;

/**
 * The conflict marker lines in a file's bytes (FR-CHECK-18): `open` counts the `<<<<<<<` lines, `close` the `>>>>>>>`
 * ones, at the start of a line, then a space, a tab, a line break or the end (as the checks find them in a page). git
 * writes them in the length of the file's `conflict-marker-size` attribute (a repository sets one for pages with
 * `=======` lines of their own, setext heading underlines): with `size` (that length, from the host) only lines of
 * exactly that length count, as git writes no others for the file; without it, seven characters or more, so a longer
 * run that is not a marker can only keep a file listed as conflicted, never mark one resolved with its markers in it.
 *
 * The markers are ASCII, and git writes them into a file in its own encoding, so the bytes are read as they are, with up
 * to {@link MAX_NUL_RUN} NUL bytes between two characters skipped. That keeps the ASCII characters of every encoding
 * git may write markers in: a page GitEdit opens (UTF-8, UTF-16 with a BOM), another charset (a Latin-1 page, which git
 * merges as text), and a file with the `working-tree-encoding` attribute (UTF-16 or UTF-32, BOM or not, either byte
 * order: git merges its UTF-8 form and writes it back, markers included, in that encoding; its NUL bytes make it look
 * binary). A file git merges as binary gets no markers. A leading BOM is skipped. A UTF-16 or UTF-32 character whose
 * bytes look like a line break or a marker's (U+0A3C) can only make a file count as still conflicted, never hide one.
 *
 * No string is made: a file of any size (an asset of half a gigabyte is larger than a string can hold) is scanned once,
 * with the platform's `indexOf` doing the walk.
 *
 * With `labels` (git's, `ConflictEntry.markerLabels`), only the lines git writes for that conflict count: a `<<<<<<<`
 * line then a space and the `ours` label, a `>>>>>>>` line then a space and the `theirs` label, and the line's end or
 * `:` and the rest of the line (git adds `:<path>` to each label when the sides' paths differ: a page moved on one side).
 */
export function conflictMarkerCounts(
  bytes: Uint8Array,
  labels?: ConflictEntry['markerLabels'],
  size?: number,
): { readonly open: number; readonly close: number } {
  const { charset, bom } = sniffCharset(bytes);
  const from = !bom ? 0 : charset === 'utf-8' ? 3 : charset === 'utf-16le' || charset === 'utf-16be' ? 2 : 4;
  return { open: markerLines(bytes, 0x3c, from, labels?.ours, size), close: markerLines(bytes, 0x3e, from, labels?.theirs, size) };
}

/**
 * The lines of `size` (else {@link MARKER_SIZE} or more) `char` bytes that end as a conflict marker does in `bytes`
 * (from `from` on), or with `label` (ASCII) and nothing else after the space but git's `:<path>`.
 */
function markerLines(bytes: Uint8Array, char: number, from: number, label?: string, size?: number): number {
  const n = bytes.length;
  let count = 0;
  let p = bytes.indexOf(char, from);
  while (p !== -1) {
    // The run of `char` from p, with the NUL bytes between them; `end` is the byte after it.
    let run = 0;
    let end = p;
    for (let nuls = 0; end < n; end++) {
      const b = bytes[end];
      if (b === char) {
        run++;
        nuls = 0;
      } else if (b !== 0 || ++nuls > MAX_NUL_RUN) break;
    }
    const next = bytes[end];
    const ends =
      label === undefined ? end === n || next === 0x20 || next === 0x09 || next === LF || next === CR : next === 0x20 && labelAt(bytes, end + 1, label);
    if ((size === undefined ? run >= MARKER_SIZE : run === size) && atLineStart(bytes, p, from) && ends) count++;
    if (end >= n) return count;
    p = bytes.indexOf(char, end);
  }
  return count;
}

/**
 * Whether `label` (ASCII), then a line break, the end or `:` is at `q`: a few NUL bytes may come before each character.
 * git's merge writes `<label>:<path>` whenever the paths of base, ours and theirs differ (a rename on either side).
 */
function labelAt(bytes: Uint8Array, q: number, label: string): boolean {
  const n = bytes.length;
  const skipNuls = (): boolean => {
    for (let nuls = 0; q < n && bytes[q] === 0; q++) if (++nuls > MAX_NUL_RUN) return false;
    return true;
  };
  for (let i = 0; i < label.length; i++, q++) if (!skipNuls() || bytes[q] !== label.charCodeAt(i)) return false;
  return skipNuls() && (q === n || bytes[q] === LF || bytes[q] === CR || bytes[q] === COLON);
}

/** Whether the byte at `p` starts a line: only NUL bytes (a few) between it and a line break or the start. */
function atLineStart(bytes: Uint8Array, p: number, from: number): boolean {
  let k = p - 1;
  for (let nuls = 0; k >= from && bytes[k] === 0; k--) if (++nuls > MAX_NUL_RUN) return false;
  return k < from || bytes[k] === LF || bytes[k] === CR;
}

/**
 * Whether staging an unstaged row puts something in this repository's commit: a linked repository (submodule) with only
 * edits inside it, at the commit it points at, has nothing (the edits are its own repository's), so Commit all, Stage
 * all and the suggested message leave it out (FR-GIT-01, FR-GIT-02). One whose folder was deleted (`D`) changes this
 * repository.
 */
const commitsSomething = (e: ChangeEntry): boolean => !e.linkedRepository || e.linkedRepository.newCommits || e.status === 'D';

/**
 * Both sides of a linked repository's (submodule's) diff, as text: the commit it points at (`Commit <oid>`), staged =
 * HEAD vs index, unstaged = index vs its checkout, plus a line when it has edits that are not committed in it.
 */
function linkedRepoSides(e: StatusEntry, staged: boolean): { readonly old: DiffSide; readonly new: DiffSide } {
  const commit = (oid: string | undefined) => (oid && !/^0+$/.test(oid) ? `Commit ${oid}\n` : '');
  const side = (text: string): DiffSide => (text ? { kind: 'text', text, path: e.path } : { kind: 'none' });
  // A folder that is a repository of its own, not a submodule: none of it is in this repository.
  if (e.nestedRepository) return { old: { kind: 'none' }, new: side('A separate git repository, not part of this one\n') };
  if (staged) return { old: side(commit(e.headOid)), new: side(commit(e.indexOid)) };
  const s = e.submoduleChanges;
  const checkedOut = !s?.commit ? commit(e.indexOid) : s.worktreeOid ? commit(s.worktreeOid) : 'Another commit, which could not be read\n';
  const edits = s?.modified || s?.untracked ? 'Uncommitted edits inside the linked repository\n' : '';
  return { old: side(commit(e.indexOid)), new: side(checkedOut + edits) };
}

/**
 * Git (FR-GIT-01..05, FR-GIT-08, FR-GIT-12..15, FR-DIFF-01/02) over the host's `Repo` calls: the status bar state,
 * the Changes groups and their diffs, stage / unstage / discard (untracked and new files go to the trash, never
 * deleted), commit (+ push) with hook output and typed failures, sync / fetch / pull / push with progress and
 * cancel, branches (list, create, switch with carry or stash, delete), page history and the commit picker data.
 */
export function createGitService(core: GitCore, kept: OverlapStashes): GitService {
  const { ctx } = core;
  const host = () => core.host();
  const ready = async () => {
    await ctx.ready();
    return core.repoId();
  };
  /**
   * Puts back the work GitEdit set aside on `branch` when the user left it with "Stash them here and open the branch
   * clean" (the switch dialogs promise "they come back when you open it again", FR-GIT-04): the newest GitEdit stash
   * `Changes set aside on <branch> before switching to …`, applied and dropped by oid. Only into a clean working tree,
   * so it never mixes with changes carried along; if it cannot be applied, the stash stays and the user is told.
   */
  const restoreSetAside = async (branch: string): Promise<void> => {
    const id = core.repoId();
    const stashes = await host()
      .gitStashes(id)
      .catch(() => []);
    const entry = stashes.find((e) => e.gitEdit && e.message.includes(`Changes set aside on ${branch} before switching to `));
    if (!entry) return;
    const status = await host().gitStatus(id, {});
    // A temporary save file (one in flight, or left by a crash) is no change of the user's (NFR-05).
    if (status.some((e) => e.kind !== 'ignored' && !isAtomicTempName(basename(e.path)))) return;
    try {
      await ctx.ownOperation(async () => {
        await host().gitStashApply(id, entry.oid);
        await host().gitStashDrop(id, entry.oid);
      });
      ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'info', message: `Your changes on ${branch} are back.` });
    } catch (err) {
      // Back, but overlapping what changed on the branch since: the files hold both versions, as after Sync's overlap.
      if (await keptAfterOverlap(err, entry)) {
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'warning',
          message: `Your changes on ${branch} are back, but some overlap changes made since. The files have both versions: keep what you want, then mark them resolved in Changes.`,
          action: { label: 'Review changes', kind: 'open-changes', targetId: '' },
        });
        return;
      }
      // Back in the files, but another app kept git busy, so the index may not show what was staged (B13).
      if (isGitEditError(err) && err.details?.['reason'] === 'staging-not-recorded') {
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'warning',
          message: err.message,
          action: { label: 'Review changes', kind: 'open-changes', targetId: '' },
          error: toAppErrorView(err),
        });
        return;
      }
      ctx.notifications.emit({
        id: ctx.nextId('n'),
        kind: 'warning',
        message: `Your changes set aside on ${branch} could not be put back. They are still in the stash "${entry.message}".`,
        action: { label: 'Put my changes back', kind: 'restore-stash', targetId: entry.oid },
        error: toAppErrorView(err),
      });
    }
  };
  /**
   * After `stash apply` of `entry` went back with conflicts (`MERGE_CONFLICT` without `reason`: one refused with files
   * still unmerged has `overlap`): the entry is kept until the files are sorted out, then dropped (FR-GIT-03, FR-GIT-04).
   * Returns the conflicts, or `null` for any other failure.
   */
  const keptAfterOverlap = async (err: unknown, entry: { readonly oid: string; readonly message?: string }): Promise<ConflictEntry[] | null> => {
    if (!isGitEditError(err, 'MERGE_CONFLICT') || err.details?.['reason'] !== undefined) return null;
    const id = core.repoId();
    const conflicts = await host()
      .gitConflicts(id)
      .catch(() => []);
    const message = entry.message ?? (await host().gitStashes(id)).find((s) => s.oid === entry.oid)?.message;
    if (message !== undefined) await kept.keep({ oid: entry.oid, message, paths: conflicts.map((c) => c.path) });
    return conflicts;
  };

  // --- remotes -------------------------------------------------------------------------------------------------------
  const pushCore = async (t: TaskContext): Promise<PushResult> => {
    const id = core.repoId();
    const snap = await host().gitSnapshot(id);
    const branch = snap.head.branch;
    // A push waits for a merge, rebase or other operation, as Sync does (FR-GIT-14). A pull stopped at conflicts is one:
    // as a rebase it detaches HEAD until it is finished, though the user is still on its branch; as a merge
    // (`pull.rebase=false`, the `merge` strategy) HEAD stays on the branch, which lacks the remote's new commits until
    // the merge is finished, so the remote would reject the push.
    if (snap.operation)
      throw new GitEditError('OPERATION_IN_PROGRESS', `A ${snap.operation.kind} is in progress. Finish or cancel it before you push.`, {
        details: { kind: snap.operation.kind, ...(snap.operation.branch ? { branch: snap.operation.branch } : {}) },
      });
    if (!branch) throw new GitEditError('INVALID_REF', 'You are not on a branch right now (detached HEAD), so there is nothing to push.');
    // A branch that tracks a branch of another name (made from origin/main) is published under its own name.
    const setUpstream = snap.upstream === null || snap.upstream.gone || !snap.upstream.name.endsWith(`/${branch}`);
    t.report({ phase: 'push', message: setUpstream ? `Publishing ${branch}` : 'Pushing' });
    const r = await withHostProgress(ctx, t, 'push', (taskId, signal) =>
      host().gitPush(id, taskId, { ...(setUpstream ? { setUpstream: true, branch } : {}), signal }),
    );
    if (r.outcome === 'rejected') {
      const code = r.reason === 'protected' ? 'PROTECTED_BRANCH' : r.reason === 'non-fast-forward' ? 'NON_FAST_FORWARD' : 'REMOTE_REJECTED';
      throw new GitEditError(code, r.remoteMessages[0] ?? `The remote rejected the push of ${branch}.`, { details: { reason: r.reason, remote: r.remote } });
    }
    return r;
  };
  /** Fetch with prune (FR-GIT-03): a branch deleted on the remote loses its remote-tracking ref, so its upstream is `gone`. */
  const fetchCore = (t: TaskContext) => withHostProgress(ctx, t, 'fetch', (taskId, signal) => host().gitFetch(core.repoId(), taskId, { prune: true, signal }));
  const isGone = (err: unknown) => isGitEditError(err, 'NO_UPSTREAM') && err.details?.['reason'] === 'gone';
  /** `once`: a strategy the user chose for this one pull, over their git settings (Q-18). */
  const pullCore = async (t: TaskContext, once?: 'rebase' | 'merge') => {
    const id = core.repoId();
    // git does not pull while files are unmerged. Files whose edits overlapped an earlier pull and are sorted out are
    // marked resolved, their edits staying uncommitted (this pull sets them aside again); one with both versions is named.
    await core.settled();
    const { left, sorted } = await overlaps();
    if (left.length > 0) throw overlapError(left);
    if (sorted.length > 0) await host().gitUnstage(id, sorted);
    const strategy = once ?? ctx.config.get()?.repo.git.pullStrategy ?? 'rebase';
    t.report({ phase: 'pull', message: 'Pulling' });
    try {
      const r = await withHostProgress(ctx, t, 'pull', (taskId, signal) =>
        host().gitPull(id, taskId, { strategy, ...(once ? { override: true } : {}), signal }),
      );
      // The entry git kept the overlapping edits in goes once every one of those files is sorted out (FR-GIT-03).
      if (r.outcome === 'autostash-conflicts' && r.autostash)
        await kept.keep({ oid: r.autostash.oid, message: r.autostash.message, paths: (r.conflicts ?? []).map((c) => c.path) });
      return r;
    } catch (err) {
      // The upstream was deleted on the remote (a merged pull request): git pull does not prune, so the state would
      // still show the branch there. A pruning fetch makes it `gone`.
      if (isGone(err)) await fetchCore(t).catch(() => null);
      throw err;
    }
  };
  /**
   * Whether a `gone` upstream was deleted on the remote, rather than never there: a clone of an empty repository tracks
   * a branch the remote does not have yet, and publishing it is what Sync is for. A remote with branches of its own had
   * this one and deleted it, as GitHub does after merging a pull request: Sync never brings it back.
   */
  const deletedOnRemote = async (remote: string): Promise<boolean> =>
    (await core.branches().catch(() => [])).some((b) => b.kind === 'remote' && b.remote === remote);
  const goneError = (branch: string | null) =>
    new GitEditError('NO_UPSTREAM', `${branch ?? 'This branch'} was deleted on the remote.`, { details: { reason: 'gone', ...(branch ? { branch } : {}) } });
  const counts = async () => {
    const snap = await host().gitSnapshot(core.repoId());
    return { ahead: snap.upstream?.ahead ?? 0, behind: snap.upstream?.behind ?? 0 };
  };
  const pushedOf = (r: PushResult): SyncOutcomeView['pushed'] => (r.outcome === 'created' ? 'created' : r.outcome === 'up-to-date' ? 'up-to-date' : 'pushed');
  /**
   * The push of Commit & push, after the commit (`done`: "Committed 1a2b3c4") or after marking the overlapping files
   * resolved with no commit to make. Whether it pushed: a failure is reported on its own, as what was done stands
   * (guided action: pull then push, …). `what`: what was not pushed, in that notification.
   */
  const pushAfterCommit = async (t: TaskContext, branch: string | null, done: string, what: string): Promise<boolean> => {
    try {
      // A branch deleted on the remote (a merged pull request) is not published again by Commit & push, as Sync
      // does not; the guide offers the main branch, and Push ("Publish again") is the user's choice.
      const upstream = (await host().gitSnapshot(core.repoId())).upstream;
      if (upstream?.gone && (await deletedOnRemote(upstream.remote))) throw goneError(branch);
      await core.syncing(pushCore(t));
      return true;
    } catch (err) {
      const e = toAppErrorView(err);
      ctx.notifications.emit({
        id: ctx.nextId('n'),
        kind: 'error',
        message: isGone(err) ? `${done}, but did not push ${what}: ${e.message}` : `${done}, but the push failed: ${e.message}`,
        error: e,
      });
      return false;
    } finally {
      await core.afterWrite(['branches']);
    }
  };
  /**
   * The pull's outcome for the app. A pull whose set-aside edits (`--autostash`) overlap the pulled changes finished,
   * but left those files with both versions between conflict markers and no merge in progress: `overlaps`, with the
   * files, so the user is told instead of "Synced" (git keeps the edits in its stash too).
   */
  const pulledOf = (r: PullResult): Pick<SyncOutcomeView, 'pulled' | 'overlaps'> =>
    r.outcome === 'autostash-conflicts' ? { pulled: 'overlaps', overlaps: (r.conflicts ?? []).map((c) => overlapOf(c, r.copies)) } : { pulled: r.outcome };
  /**
   * How the pull (or a stash put back) left a file: git's "us" is the pulled version (the one there now) here, "them"
   * the user's set-aside one.
   */
  const overlapOf = (c: ConflictEntry, copies: PullResult['copies']): OverlapView => {
    const copy = copies?.find((x) => x.path === c.path)?.copy;
    const kind = copy ? 'copy' : c.kind === 'deleted-by-us' ? 'deleted-remote' : c.kind === 'deleted-by-them' ? 'deleted-mine' : 'markers';
    return { path: c.path, title: core.titleOf(c.path), kind, ...(copy ? { copy: { path: copy, title: basename(copy) } } : {}) };
  };
  const network = <T>(
    title: string,
    body: (t: TaskContext) => Promise<T>,
    scopes: readonly ('all' | 'branches' | 'history' | 'compare')[] = ['all'],
  ): Task<T> =>
    runTask(title, async (t) => {
      await ready();
      let changed = true;
      try {
        return await core.syncing(body(t));
      } catch (err) {
        // The web demo and a local folder (D-61) refuse every remote operation before they touch anything: nothing to read
        // again. (The one write before a pull, `pullCore` marking sorted-out overlaps resolved, needs an earlier pull,
        // which neither ever has.)
        const reason = isGitEditError(err, 'UNSUPPORTED') ? err.details?.['reason'] : undefined;
        if (reason === 'demo' || reason === 'local-folder-remote') changed = false;
        throw err;
      } finally {
        if (changed) await core.afterWrite(scopes);
      }
    });

  // --- changes -------------------------------------------------------------------------------------------------------
  const findEntry = (group: 'staged' | 'unstaged' | 'conflicted', path: RelPath): ChangeEntry | undefined =>
    core.changes.get()?.groups[group].find((e) => e.path === path);

  const conflictSides = async (path: RelPath): Promise<{ old: DiffSide; new: DiffSide; ours: string; theirs: string }> => {
    const id = core.repoId();
    const c = (await host().gitConflicts(id)).find((e) => e.path === path);
    if (!c) throw new GitEditError('NOT_FOUND', `${basename(path)} has no conflict any more.`, { details: { path } });
    const oids = [c.ours?.oid, c.theirs?.oid].filter((o): o is string => !!o);
    const blobs = new Map(await host().gitReadBlobs(id, oids));
    // Images and diagrams of each side come from that side's tip: HEAD is the branch merged into, MERGE_HEAD the incoming
    // one. During a rebase git's sides swap: Mine is the user's commit being replayed (REBASE_HEAD, git's "theirs").
    const rebase = core.snapshot()?.operation?.kind === 'rebase';
    const text = (oid: string | undefined, assetRev: string): DiffSide => {
      const bytes = oid ? blobs.get(oid) : undefined;
      if (!bytes) return { kind: 'none' };
      const d = tryDecode(bytes);
      // Binary conflicts (assets) have no text diff; the merge resolver offers a whole-file choice for them.
      return d ? { kind: 'text', text: d.text, path, assetRev } : { kind: 'none' };
    };
    if (rebase) return { old: text(c.theirs?.oid, 'REBASE_HEAD'), new: text(c.ours?.oid, 'HEAD'), ours: c.theirsLabel, theirs: c.oursLabel };
    return { old: text(c.ours?.oid, 'HEAD'), new: text(c.theirs?.oid, 'MERGE_HEAD'), ours: c.oursLabel, theirs: c.theirsLabel };
  };

  // --- commit message --------------------------------------------------------------------------------------------------
  const suggestedMessage = (template: string | null, configTemplate: string): string => {
    if (template && template.trim()) {
      const lines = template.split(/\r?\n/).filter((l) => !l.startsWith('#'));
      return lines.join('\n').trim();
    }
    if (!configTemplate) return '';
    // What the commit will contain: the staged changes, or with nothing staged every unstaged one ("Commit all").
    const groups = core.changes.get()?.groups;
    const staged = groups?.staged ?? [];
    const committed = staged.length > 0 ? staged : (groups?.unstaged ?? []).filter(commitsSomething);
    const titles: string[] = [];
    for (const e of committed) {
      const t = e.pagePath ? core.titleOf(e.pagePath) : e.title;
      if (!titles.includes(t)) titles.push(t);
    }
    if (titles.length === 0) return '';
    const summary =
      titles.length === 1
        ? `update ${titles[0]}`
        : titles.length === 2
          ? `update ${titles[0]} and ${titles[1]}`
          : `update ${titles[0]} and ${titles.length - 1} other pages`;
    return configTemplate.includes('{summary}') ? configTemplate.replace('{summary}', summary) : `${configTemplate}${summary}`;
  };

  /** `paths` with the old paths of the renames among them (in the staged changes, or in any group). */
  const withOldPaths = (paths: readonly RelPath[], group: 'staged' | 'any'): RelPath[] => {
    const c = core.changes.get();
    const entries = group === 'staged' ? (c?.groups.staged ?? []) : [...(c?.groups.staged ?? []), ...(c?.groups.unstaged ?? [])];
    const out = new Set(paths);
    for (const e of entries) if (e.oldPath && out.has(e.path)) out.add(e.oldPath);
    return [...out];
  };
  /**
   * Of the conflicted `paths`, the files on disk that still have git's conflict markers, in any encoding git may have
   * written them in ({@link conflictMarkerCounts}): a `<<<<<<<` or `>>>>>>>` line with the label git wrote for this
   * conflict (`ConflictEntry.markerLabels`: a pull's set-aside changes are `Updated upstream` and `Stashed changes`, with
   * `:<path>` when the page was moved on one side), more
   * of them than the side of the conflict with the most has as its own text. So a page where the user deleted one side
   * and the opening marker but not the closing line is not sorted out, and one that shows markers as an example (a code
   * block about conflicts) is, once git's are gone, also when the merge added or dropped examples. With no labels known,
   * every marker line counts. A deleted file has none; one that cannot be read counts as still conflicted. Markers are
   * looked for in the length git writes into each file (its `conflict-marker-size`, one host call for all of them).
   */
  const withConflictMarkers = async (paths: readonly RelPath[]): Promise<Set<RelPath>> => {
    const id = core.repoId();
    const out = new Set<RelPath>();
    let conflicts: Promise<ConflictEntry[]> | null = null;
    // No answer (a host without git): seven characters or more, as before the attribute was read.
    const sizes =
      paths.length === 0
        ? null
        : host()
            .gitConflictMarkerSizes(id, paths)
            .then(
              (l) => new Map(l),
              () => new Map<RelPath, number>(),
            );
    for (const path of paths) {
      let bytes: Uint8Array;
      try {
        bytes = await host().fsReadFile(id, path);
      } catch (err) {
        if (!isGitEditError(err, 'NOT_FOUND')) out.add(path);
        continue;
      }
      const size = (await sizes)?.get(path);
      const any = conflictMarkerCounts(bytes, undefined, size);
      if (any.open === 0 && any.close === 0) continue;
      // The sides (git's stages 2 and 3): a side that cannot be read counts as having none.
      conflicts ??= host()
        .gitConflicts(id)
        .catch(() => []);
      const c = (await conflicts).find((e) => e.path === path);
      const file = c?.markerLabels ? conflictMarkerCounts(bytes, c.markerLabels, size) : any;
      if (file.open === 0 && file.close === 0) continue;
      const oids = [c?.ours?.oid, c?.theirs?.oid].filter((o): o is string => !!o);
      const blobs =
        oids.length === 0
          ? []
          : await host()
              .gitReadBlobs(id, oids)
              .catch(() => []);
      const sides = blobs.map(([, b]) => conflictMarkerCounts(b, c?.markerLabels, size));
      const most = (kind: 'open' | 'close') => Math.max(0, ...sides.map((s) => s[kind]));
      if (file.open > most('open') || file.close > most('close')) out.add(path);
    }
    return out;
  };
  /** Whether the index differs from HEAD (an unmerged file counts): a commit would hold something. */
  const hasStagedChanges = async (): Promise<boolean> =>
    (await host().gitStatus(core.repoId(), {})).some((e) => e.kind === 'unmerged' || (e.kind === 'tracked' && e.index !== 'unmodified'));
  /** What Stage all and Commit all stage: every unstaged change, and the conflicted files already resolved by hand. */
  const stageable = async (): Promise<RelPath[]> => {
    const c = core.changes.get();
    // Deleted files are staged as deletions; renamed sources come with their targets.
    const paths = new Set((c?.groups.unstaged ?? []).filter(commitsSomething).map((e) => e.path));
    // Files with conflicts: staging one marks its conflict resolved, markers and all. During a merge or rebase they
    // are resolved in the merge screen, so never here. With none in progress (set-aside changes a pull or a stash
    // could not put back cleanly) nothing else marks them resolved: those whose markers are gone are staged.
    const op = core.snapshot()?.operation?.kind;
    if (op !== 'merge' && op !== 'rebase') {
      const conflicted = (c?.groups.conflicted ?? []).map((e) => e.path);
      const marked = await withConflictMarkers(conflicted);
      for (const p of conflicted) if (!marked.has(p)) paths.add(p);
    }
    return [...paths];
  };
  /**
   * The conflicted files while no operation is in progress: the user's edits that a pull or a stash could not put back
   * cleanly (no merge screen shows them, FR-GIT-03). `left`: those that still have both versions between git's markers;
   * `sorted`: the others, which staging (Commit all, Mark resolved) or unstaging (a commit of the staged files, a pull)
   * marks resolved.
   */
  const overlaps = async (): Promise<{ readonly left: RelPath[]; readonly sorted: RelPath[] }> => {
    const left: RelPath[] = [];
    const sorted: RelPath[] = [];
    if (!core.snapshot()?.operation) {
      const conflicted = (core.changes.get()?.groups.conflicted ?? []).map((e) => e.path);
      const marked = await withConflictMarkers(conflicted);
      for (const p of conflicted) (marked.has(p) ? left : sorted).push(p);
    }
    return { left, sorted };
  };
  /**
   * Files of {@link overlaps} that still have both versions (or a marker line of them): committing or staging one would
   * commit git's markers, and git neither commits nor pulls while one is unmerged. The message names them, so the user
   * sorts them out in the page.
   */
  const overlapError = (paths: readonly RelPath[]) => {
    const names = paths.map((p) => core.titleOf(p));
    const list = names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} other files`;
    return new GitEditError(
      'MERGE_CONFLICT',
      `${list} still ${paths.length === 1 ? 'has' : 'have'} both versions, or a line of <<<<<<< or >>>>>>> left from them. Keep what you want and delete the rest, those lines included.`,
      { details: { reason: 'overlap', paths } },
    );
  };
  const service: GitService = {
    state: core.state,
    changes: core.changes,
    async refresh() {
      const id = await ready();
      await host()
        .gitRefresh(id)
        .catch(() => null);
      await core.refresh();
      // The user's global git config (name and email) is outside the watcher.
      await core.reloadIdentity().catch(() => null);
    },
    async stage(requested) {
      const id = await ready();
      // A folder that is a repository of its own is not staged: git would add a link to that repository, not its files.
      const nested = new Set(core.status().flatMap((e) => (e.nestedRepository ? [e.path] : [])));
      const paths = requested.filter((p) => !nested.has(p));
      if (paths.length === 0) return;
      // Marking an overlapping file resolved (Mark resolved): not while it still has both versions.
      if (core.changes.get()?.groups.conflicted.some((e) => paths.includes(e.path))) {
        const left = (await overlaps()).left.filter((p) => paths.includes(p));
        if (left.length > 0) throw overlapError(left);
      }
      await host().gitStage(id, paths);
      await core.afterWrite(['compare']);
    },
    async unstage(paths) {
      const id = await ready();
      if (paths.length === 0) return;
      // A staged rename is one row: its old path's deletion goes back with it (as Unstage all does).
      await host().gitUnstage(id, withOldPaths(paths, 'staged'));
      await core.afterWrite(['compare']);
    },
    async stageAll() {
      await core.settled();
      const paths = await stageable();
      await service.stage(paths);
      // Nothing else to stage, and the overlapping files still have both versions (they stay conflicted): say which.
      const left = paths.length === 0 ? (await overlaps()).left : [];
      if (left.length > 0) throw overlapError(left);
    },
    async unstageAll() {
      await core.settled();
      const c = core.changes.get();
      const paths = new Set<string>();
      for (const e of c?.groups.staged ?? []) {
        paths.add(e.path);
        if (e.oldPath) paths.add(e.oldPath);
      }
      await service.unstage([...paths]);
    },
    async discard(paths, o) {
      const id = await ready();
      if (paths.length === 0) return;
      const includeStaged = o?.includeStaged ?? false;
      // With the old path of a rename in the pathspec, so git reports it as a rename (not as a new file, whose revert
      // would delete the page and leave its old path deleted too).
      const status = await host().gitStatus(id, { pathspec: withOldPaths(paths, 'any') });
      const byPath = new Map(status.map((e) => [e.path, e]));
      const restoreWorktree: RelPath[] = [];
      const resetToHead: RelPath[] = [];
      const unstage: RelPath[] = [];
      const trash: RelPath[] = [];
      // Linked repositories (submodules): git restore does not move their checkout back, and their edits are their own.
      const linked: RelPath[] = [];
      for (const p of paths) {
        const e = byPath.get(p);
        if (!e || e.kind === 'ignored') continue;
        if (e.kind === 'unmerged')
          throw new GitEditError('MERGE_CONFLICT', `${basename(p)} is part of a merge. Resolve or cancel the merge instead.`, { details: { path: p } });
        // A folder that is a repository of its own would go to the trash with all its history: left alone too.
        if (e.submodule || e.nestedRepository) linked.push(p);
        else if (e.kind === 'untracked') trash.push(p);
        else if (e.worktree !== 'unmodified' && (!includeStaged || e.index === 'unmodified')) restoreWorktree.push(p);
        else if (e.index === 'added') {
          unstage.push(p);
          // Already gone from the disk: only the staged copy goes.
          if (e.worktree !== 'deleted') trash.push(p);
        } else if ((e.index === 'renamed' || e.index === 'copied') && e.origPath) {
          if (e.index === 'renamed') resetToHead.push(e.origPath);
          unstage.push(p);
          if (e.worktree !== 'deleted') trash.push(p);
        } else resetToHead.push(p);
      }
      // Trash-safe (NFR-05): files that only exist in the working tree go to the OS trash; tracked files return to
      // their staged (or committed) version through git.
      await ctx.ownOperation(async () => {
        if (restoreWorktree.length) await host().gitDiscard(id, restoreWorktree);
        if (resetToHead.length) await host().gitRestore(id, resetToHead, { source: 'HEAD', staged: true });
        if (unstage.length) await host().gitUnstage(id, unstage);
        for (const p of trash) await host().fsRemove(id, p, { toTrash: true });
      });
      // Discarded is reviewed (D-36): the marks of the new files that went to the trash go now. A status read cannot tell
      // them from an open page's file deleted outside GitEdit.md, whose marks it keeps for "Put it back". Files git
      // restored keep theirs until the read shows them unchanged (a staged version may still have the AI's text).
      ctx.marks.clearPaths(trash);
      // An open page of a file that went to the trash reads its file now (GitEdit's change: no marks) and shows it deleted
      // ("Put it back", FR-REPO-09). The watcher may never report the delete: @parcel/watcher on Linux reports a file
      // replaced by a rename (the open page's atomic write, which the discard flushes first) as created, and a create and
      // a delete in one batch window as nothing.
      for (const p of trash) void core.pages.sessions.get(p)?.onDiskChanged('deleted', null, true).catch(ctx.onError);
      await core.afterWrite(['all']);
      if (linked.length > 0) {
        const names = linked.map((p) => basename(p)).join(', ');
        const others = linked.length < paths.length ? ' The other changes were discarded.' : '';
        throw new GitEditError(
          'UNSUPPORTED',
          `${names} ${linked.length === 1 ? 'is a linked repository' : 'are linked repositories'} with commits and edits of ${linked.length === 1 ? 'its' : 'their'} own, which Discard does not change. Undo them in that repository.${others}`,
          { details: { reason: 'linked-repository', paths: linked } },
        );
      }
    },
    async fileDiff(request): Promise<PageDiffView> {
      await ready();
      const { group, path } = request;
      const ws = request.ignoreWhitespace ?? false;
      const snap = core.snapshot();
      const entry = findEntry(group, path);
      const displayPath = core.rel(path);
      const title = entry && !entry.isAsset ? entry.title : core.titleOf(path);
      // A linked repository (submodule) is a folder with its own history: its diff is the commit it points at.
      const linked = group === 'conflicted' ? undefined : core.status().find((e) => e.path === path && (e.submodule || e.nestedRepository));
      if (linked) {
        const staged = group === 'staged';
        const { file: _preview, ...view } = await buildPageDiff(core, {
          path,
          ...linkedRepoSides(linked, staged),
          left: staged ? { label: 'HEAD', detail: snap?.head.oid ? snap.head.oid.slice(0, 7) : 'no commits' } : { label: 'Index', detail: 'staged' },
          right: staged ? { label: 'Staged', detail: 'index' } : { label: 'Working tree', detail: 'on disk' },
          chip: staged ? 'Staged' : 'Unstaged',
          displayPath,
          title: basename(path),
          ignoreWhitespace: ws,
        });
        return view;
      }
      if (group === 'staged') {
        const oldPath = entry?.oldPath ?? path;
        return buildPageDiff(core, {
          path,
          oldPath,
          old: snap?.head.oid ? { kind: 'rev', rev: snap.head.oid, path: oldPath } : { kind: 'none' },
          new: { kind: 'rev', rev: INDEX_REV, path },
          left: { label: 'HEAD', detail: snap?.head.oid ? snap.head.oid.slice(0, 7) : 'no commits' },
          right: { label: 'Staged', detail: 'index' },
          chip: 'Staged',
          displayPath,
          title,
          ignoreWhitespace: ws,
        });
      }
      if (group === 'unstaged') {
        const tracked = core.status().find((e) => e.path === path);
        const untracked = tracked?.kind === 'untracked';
        return buildPageDiff(core, {
          path,
          old: untracked ? { kind: 'none' } : { kind: 'rev', rev: INDEX_REV, path },
          new: { kind: 'worktree', path },
          left: { label: 'Index', detail: 'staged' },
          right: { label: 'Working tree', detail: 'on disk' },
          chip: 'Unstaged',
          displayPath,
          title,
          ignoreWhitespace: ws,
        });
      }
      const sides = await conflictSides(path);
      return buildPageDiff(core, {
        path,
        old: sides.old,
        new: sides.new,
        left: { label: sides.ours || 'Mine', detail: 'mine' },
        right: { label: sides.theirs || 'Theirs', detail: 'incoming' },
        chip: 'Conflicted',
        displayPath,
        title,
        ignoreWhitespace: ws,
      });
    },
    async commitContext(): Promise<CommitContextView> {
      const id = await ready();
      await core.settled();
      const known = await core.identity();
      const [ident, snap, last] = await Promise.all([
        // A missing name or email may have been set meanwhile, in the global git config the watcher does not see.
        known.name && known.email ? known : core.reloadIdentity(),
        host().gitSnapshot(id),
        host()
          .gitLog(id, { limit: 1 })
          .catch(() => ({ items: [], cursor: null })),
      ]);
      const cfg = ctx.config.get()?.repo.git;
      const staged = core.changes.get()?.groups.staged ?? [];
      return {
        authorName: ident.name,
        authorEmail: ident.email,
        hooks: ident.hooks.filter((h) => h === 'pre-commit' || h === 'commit-msg' || h === 'prepare-commit-msg'),
        suggestedMessage: suggestedMessage(ident.commitTemplate, cfg?.commitTemplate ?? ''),
        // Sign-off follows the branch's convention: on when the last commit carries a Signed-off-by trailer.
        signoffDefault: /^Signed-off-by:/m.test(last.items[0]?.body ?? ''),
        signing: ident.signing,
        stagedCount: new Set(staged.map((e) => e.path)).size,
        hasUpstream: snap.upstream !== null && !snap.upstream.gone,
        upstreamDeleted: !!snap.upstream?.gone && (await deletedOnRemote(snap.upstream.remote)),
        protectedBranch: core.isProtected(snap.head.branch),
        notRun: ident.notRun && (ident.notRun.hooks || ident.notRun.signing) ? ident.notRun : null,
      };
    },
    // The web app has no git config file to edit: its repo worker keeps the name and email for commits.
    ...(ctx.deps.shell === 'web'
      ? {
          async saveIdentity(identity: { readonly name: string; readonly email: string }) {
            await ready();
            const h = host();
            if (!h.gitSaveIdentity) throw new GitEditError('UNSUPPORTED', 'This app keeps your name and email in git.');
            await h.gitSaveIdentity({ name: identity.name, email: identity.email });
            await core.reloadIdentity();
          },
          async exportCopy(signal) {
            const id = await ready();
            const h = host();
            if (!h.repoExportZip) throw new GitEditError('UNSUPPORTED', 'This app keeps the repository in a folder of its own.');
            // What the open pages show is in the copy.
            await ctx.flushWrites();
            return h.repoExportZip(id, signal);
          },
        }
      : {}),
    commit(request) {
      return runTask(request.push ? 'Commit and push' : 'Commit', async (t): Promise<CommitOutcomeView> => {
        const id = await ready();
        if (!request.message.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Write a commit message first.');
        // Open pages write what is pending first, so "Commit all" stages what the editors show (D-36).
        await ctx.flushWrites();
        await core.settled();
        // Files whose edits overlapped what a pull brought: git commits nothing while one is unmerged. One that still has
        // both versions stops the commit before anything is staged.
        const { left, sorted } = await overlaps();
        if (left.length > 0) throw overlapError(left);
        if (request.all) {
          // "Commit all" when nothing is staged: stage every unstaged change (tracked and new files) first, and the
          // overlapping files sorted out by hand (their markers are gone).
          t.report({ phase: 'stage', message: 'Staging all changes' });
          await service.stage(await stageable());
          // Overlapping files sorted out to the version already committed (the remote's, kept) stage no change: with
          // nothing else staged they are marked resolved and there is nothing to commit, which is no failure. Commit &
          // push still pushes the commits Sync held back when it found the overlap.
          if (sorted.length > 0 && !(await hasStagedChanges())) {
            const branch = core.snapshot()?.head.branch ?? null;
            const upstream = request.push ? (await host().gitSnapshot(id)).upstream : null;
            const pushed =
              request.push && (!upstream || upstream.gone || upstream.ahead > 0)
                ? await pushAfterCommit(t, branch, `Marked ${plural(sorted.length, 'file')} resolved`, 'your commits')
                : false;
            return { sha: '', shortSha: '', branch, files: 0, pushed, hookOutput: [], markedResolved: sorted.length };
          }
        } else if (sorted.length > 0) {
          // A commit of the staged files: the sorted-out ones are marked resolved, their edits stay uncommitted.
          await host().gitUnstage(id, sorted);
        }
        const ident = await core.identity().catch(() => null);
        const hook = ident?.hooks.includes('pre-commit') ? 'pre-commit' : null;
        t.report(hook ? { phase: `hook:${hook}`, message: `Running the ${hook} hook` } : { phase: 'commit', message: 'Writing the commit' });
        let result;
        try {
          result = await withHostProgress(ctx, t, 'commit', (taskId, signal) =>
            host().gitCommit(id, taskId, { message: request.message, signoff: request.signoff, sign: 'config', signal }),
          );
        } catch (err) {
          // git lacks the user's name or email: what the commit form shows of them is read again.
          if (isGitEditError(err, 'CONFIG_INVALID')) await core.reloadIdentity().catch(() => null);
          throw err;
        } finally {
          // The commit is the review (D-36): the status read after it drops the marks of the files that have no
          // uncommitted change any more. A file staged and changed again keeps its marks, so does an edit made meanwhile.
          await core.afterWrite(['all']);
        }
        const pushed = request.push ? await pushAfterCommit(t, result.branch, `Committed ${result.oid.slice(0, 7)}`, 'it') : false;
        return {
          sha: result.oid,
          shortSha: result.oid.slice(0, 7),
          branch: result.branch,
          files: result.summary.files,
          pushed,
          hookOutput: result.hooks.map((h) => ({ name: h.name, output: h.output })),
        };
      });
    },
    sync() {
      return network('Sync', async (t): Promise<SyncOutcomeView> => {
        const id = core.repoId();
        const snap = await host().gitSnapshot(id);
        let pulled: SyncOutcomeView['pulled'] = 'skipped';
        if (snap.upstream?.gone && (await deletedOnRemote(snap.upstream.remote))) throw goneError(snap.head.branch);
        if (snap.upstream && !snap.upstream.gone) {
          const r = pulledOf(await pullCore(t));
          pulled = r.pulled;
          // The overlapping pages come first: nothing is pushed until the user has seen them (a push failure would
          // replace the message about them).
          if (r.pulled === 'conflicts' || r.pulled === 'overlaps') return { ...r, pushed: 'skipped', ...(await counts()) };
        }
        const after = await host().gitSnapshot(id);
        let pushed: SyncOutcomeView['pushed'] = 'up-to-date';
        if (!after.upstream || after.upstream.gone || after.upstream.ahead > 0) pushed = pushedOf(await pushCore(t));
        return { pulled, pushed, ...(await counts()) };
      });
    },
    fetch() {
      return network(
        'Fetch',
        async (t) => {
          t.report({ phase: 'fetch', message: 'Fetching' });
          await fetchCore(t);
        },
        ['branches', 'compare'],
      );
    },
    pull(o) {
      return network('Pull', async (t): Promise<SyncOutcomeView> => {
        const r = await pullCore(t, o?.strategy);
        return { ...pulledOf(r), pushed: 'skipped', ...(await counts()) };
      });
    },
    push() {
      const ahead = core.state.get()?.upstream?.ahead ?? 0;
      return network(
        ahead > 0 ? `Push ${plural(ahead, 'commit')}` : 'Push',
        async (t): Promise<SyncOutcomeView> => {
          const r = await pushCore(t);
          return { pulled: 'skipped', pushed: pushedOf(r), ...(await counts()) };
        },
        ['branches'],
      );
    },
    async branches() {
      await ready();
      return branchList(core);
    },
    async workInProgress() {
      await ready();
      await core.settled();
      // The open pages' last edits count too (D-36), without waiting for their writes (the dialogs would keep their
      // buttons disabled for as long as a slow disk takes): a page with a write pending or running is a change. The
      // switch itself writes them first (`ownOperation`).
      const c = core.changes.get();
      const paths = new Set<string>();
      if (c) for (const g of ['staged', 'unstaged', 'conflicted'] as const) for (const e of c.groups[g]) paths.add(e.path);
      for (const [path, s] of core.pages.sessions) if (s.pending && !s.closedForGood && !s.state.get().deleted) paths.add(path);
      return { uncommittedChanges: paths.size };
    },
    async branchNameProblem(name) {
      await ready();
      const n = name.trim();
      if (!n) return 'Enter a name.';
      const p = branchNameProblem(n);
      if (p) return p;
      const list = await core.branches().catch(() => []);
      const local = list.filter((b) => b.kind === 'local');
      if (local.some((b) => b.name === n)) return `A branch named ${n} already exists.`;
      const clash = local.find((b) => b.name.startsWith(`${n}/`) || n.startsWith(`${b.name}/`));
      if (clash) return `${n} cannot be used next to the branch ${clash.name} (one would have to be a folder of the other).`;
      return null;
    },
    createBranch(request) {
      return runTask(`Create ${request.name}`, async (t): Promise<CheckoutOutcomeView | null> => {
        const id = await ready();
        const problem = await service.branchNameProblem(request.name);
        if (problem) throw new GitEditError(/already exists/.test(problem) ? 'BRANCH_EXISTS' : 'INVALID_REF', problem, { details: { name: request.name } });
        const name = request.name.trim();
        t.report({ phase: 'branch', message: `Creating ${name}` });
        await host().gitCreateBranch(id, name, request.start);
        if (!request.checkout) {
          await core.afterWrite(['branches']);
          return null;
        }
        t.report({ phase: 'checkout', message: `Switching to ${name}` });
        try {
          const r = await withHostProgress(ctx, t, 'checkout', (taskId, signal) =>
            host().gitCheckout(id, taskId, name, { localChanges: request.localChanges ?? 'carry', signal }),
          );
          // The files are switched; the tree, status and pages refresh next (the switch UI says "Loading the pages…").
          t.report({ phase: 'refresh', message: `Loading ${r.branch}` });
          await recordCheckout(core, r.branch);
          return { branch: r.branch, stashed: r.stash !== undefined, createdFrom: r.createdFrom ?? null };
        } finally {
          await core.afterWrite(['all', 'branches']);
        }
      });
    },
    checkout(request) {
      const short = request.name.replace(/^origin\//, '');
      return runTask(`Switch to ${short}`, async (t): Promise<CheckoutOutcomeView> => {
        const id = await ready();
        t.report({ phase: 'checkout', message: `Switching to ${short}` });
        try {
          const r = await withHostProgress(ctx, t, 'checkout', (taskId, signal) =>
            host().gitCheckout(id, taskId, request.name, { localChanges: request.localChanges, signal }),
          );
          t.report({ phase: 'refresh', message: `Loading ${r.branch}` });
          await recordCheckout(core, r.branch);
          // A stash made by this switch is announced by the switch flow's toast ("Your changes are set aside on …"). The
          // work set aside on the branch opened now comes back either way: after this switch's own stash the working
          // tree is clean, and that stash is the other branch's ("set aside on <from>"), so it is never the one taken.
          if (r.branch) await restoreSetAside(r.branch);
          return { branch: r.branch, stashed: r.stash !== undefined, createdFrom: r.createdFrom ?? null };
        } finally {
          await core.afterWrite(['all', 'branches']);
        }
      });
    },
    putBackSetAside(stash) {
      return runTask('Put changes back', async (t): Promise<PutBackOutcomeView> => {
        const id = await ready();
        try {
          // GitEdit's own operation: open pages write what is pending first and take the changes back unmarked (D-36).
          return await ctx.ownOperation(async (): Promise<PutBackOutcomeView> => {
            await core.settled();
            const snap = await host().gitSnapshot(id);
            if (snap.operation)
              throw new GitEditError(
                'OPERATION_IN_PROGRESS',
                `A ${snap.operation.kind} is in progress. Finish or cancel it before you put your changes back.`,
                {
                  details: { kind: snap.operation.kind },
                },
              );
            const entry = (await host().gitStashes(id)).find((s) => s.oid === stash.oid);
            if (!entry)
              throw new GitEditError('NOT_FOUND', 'These set-aside changes are no longer in the stash list: they were put back or removed in another tool.', {
                details: { oid: stash.oid },
              });
            // git applies nothing while a file is unmerged: the files of an earlier overlap that are sorted out are marked
            // resolved (their edits stay uncommitted), and one that still has both versions is named.
            const { left, sorted } = await overlaps();
            if (left.length > 0) throw overlapError(left);
            if (sorted.length > 0) await host().gitUnstage(id, sorted);
            t.report({ phase: 'put-back', message: 'Putting your changes back' });
            try {
              await host().gitStashApply(id, entry.oid);
            } catch (err) {
              const conflicts = await keptAfterOverlap(err, entry);
              if (!conflicts) throw err;
              const copies = isGitEditError(err) && Array.isArray(err.details?.['copies']) ? (err.details['copies'] as PullResult['copies']) : undefined;
              return { overlaps: conflicts.map((c) => overlapOf(c, copies)) };
            }
            await host()
              .gitStashDrop(id, entry.oid)
              .catch((err: unknown) => {
                // The changes are back either way; an entry another tool dropped meanwhile is no failure.
                if (!isGitEditError(err, 'NOT_FOUND')) ctx.onError(err);
              });
            return { overlaps: [] };
          });
        } finally {
          await core.afterWrite(['all']);
        }
      });
    },
    async deleteBranch(name, o) {
      const id = await ready();
      const opts = {
        ...(o?.force ? { force: true } : {}),
        ...(o?.withUpstream ? { withUpstream: true } : {}),
        ...(o?.removeWorktree ? { removeWorktree: true } : {}),
        ...(o?.forceWorktree ? { forceWorktree: true } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
      };
      await host().gitDeleteBranch(id, name, Object.keys(opts).length > 0 ? opts : undefined);
      await core.afterWrite(['branches']);
    },
    deleteRemoteBranch(name) {
      return network(
        `Delete ${name}`,
        async (t) => {
          const id = core.repoId();
          t.report({ phase: 'push', message: `Deleting ${name}` });
          await withHostProgress(ctx, t, 'push', (taskId, signal) => host().gitDeleteRemoteBranch(id, taskId, name, { signal }));
        },
        ['branches', 'compare'],
      );
    },
    async pruneWorktrees() {
      const id = await ready();
      await host().gitPruneWorktrees(id);
      await core.afterWrite(['branches']);
    },
    async pageHistory(path, o) {
      await ready();
      // The page's last edits count (D-36): History opened right after typing shows them as uncommitted changes.
      if (!o?.cursor) await ctx.flushWrites();
      return pageHistory(core, path, o ?? {});
    },
    async revisionBranches() {
      await ready();
      return revisionBranches(core);
    },
    async listCommits(branch, o) {
      await ready();
      return listCommits(core, branch, o ?? {});
    },
    async searchRevisions(query, o) {
      await ready();
      return searchRevisions(core, query, o?.signal);
    },
    async graph(o) {
      await ready();
      return gitGraph(core, o ?? {});
    },
    async applyFix(fix) {
      // Q-19: these fixes change the user's git configuration, so GitEdit only explains them until the consent flow
      // exists (deferred). The guided action shows this message.
      const root = ctx.repo.get()?.rootPath ?? 'this folder';
      const how =
        fix === 'safe-directory'
          ? `run: git config --global --add safe.directory "${root}"`
          : fix === 'long-paths'
            ? 'run: git config --global core.longpaths true'
            : 'install Git LFS, then run: git lfs install --local';
      throw new GitEditError('UNSUPPORTED', `GitEdit.md does not change your git settings by itself yet. To fix this, ${how}`, { details: { fix } });
    },
  };
  return service;
}
