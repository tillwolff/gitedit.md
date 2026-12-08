import { basename, dirname, GitEditError, ValueStore, isGitEditError, runTask, type RelPath, type TaskContext } from '@gitedit/platform';
import {
  INDEX_REV,
  githubCompareUrl,
  operationId,
  parseGitHubRemote,
  type ConflictEntry,
  type ConflictKind,
  type OperationState,
  type RepoSnapshot,
} from '@gitedit/git';
import { UndoStack, type MergeDocument, type Resolution } from '@gitedit/diff';
import { encode, tryDecode, type FileEncoding } from '@gitedit/text';
import { isMarkdownPath } from '@gitedit/workspace';
import { toAppErrorView } from '../errors';
import type { CommitOutcomeView, ConflictedPageView, FileConflictView, MergePreviewView, MergeService, MergeSessionView, WorkInProgressView } from '../types';
import { docsRel, isUnder, markdownTitle, ownerPageOf, plural, treeTitle, withHostProgress } from './gitHost';
import type { GitCore } from './gitState';
import type { OverlapStashes } from './overlapStashes';

/**
 * Merge (FR-GIT-06, FR-GIT-07, FR-GIT-14, FR-GIT-04; MergeStart and Merge boards).
 *
 * - **Preview** is a dry run (`merge-tree --write-tree`): pages that merge cleanly and pages that need a decision,
 *   the commits to bring, blocked states (same branch, unrelated histories, an operation in progress).
 * - **Start** saves open editors, sets every uncommitted change aside in a tagged stash referenced by its commit id
 *   (never `stash@{n}`), switches to the target branch if needed and runs `merge --no-ff --no-commit`. A protected
 *   target is refused: the UI opens a pull request instead (`openPullRequest` returns the GitHub compare URL; the UI
 *   opens it once).
 * - **The session** lists the conflicted pages with the diff merge model, built once from the index stages
 *   (base / ours / theirs, Mine / Theirs labelled by branch) and cross-checked with the markers git wrote, plus the
 *   pages that merged cleanly. Decisions are one undo step each and are kept in app data with the merge record, so the
 *   resolver can be left and re-entered, also after a restart (FR-GIT-14). A merge started by another tool is adopted
 *   the same way (`startedElsewhere`, nothing set aside).
 * - **Finish** writes each page's result through the codec (stages it), commits with the message (hooks run; a failed
 *   hook keeps everything for a retry), switches back if the merge ran on another branch and puts the set-aside work
 *   back (`stash apply <sha>`, then drop). **Cancel** runs `merge --abort` and puts the work back the same way. A
 *   merge that ends in another tool also gets its set-aside work back, on the branch it was set aside on.
 * - **A rebase stopped at conflicts** (a Pull or Sync with the pull strategy `rebase`, or a rebase started in another
 *   tool; IMPLEMENTATION 3.7 "In-progress operations") is a session too, one replayed commit at a time: Mine is the
 *   user's commit (git's "theirs" during a rebase), Theirs the branch it goes onto; Finish writes the results and runs
 *   `rebase --continue` (the commit keeps its message), which may stop at the next commit (a new session); Cancel runs
 *   `rebase --abort`. git puts back what the pull set aside itself (`--autostash`), and `continueOperation` /
 *   `abortOperation` put its staging back as the user left it (from git's own autostash commit, so also after a
 *   restart). A pull that stopped at a merge (the user's merges) is the same with `MERGE_AUTOSTASH`.
 */
const FILE_REGION = 'file';
const kindOf = (path: RelPath): 'page' | 'asset' => (isMarkdownPath(path) ? 'page' : 'asset');
const recordKey = (repoId: string) => `repo/${repoId}/merge`;

interface MergePage {
  readonly path: RelPath;
  readonly kind: ConflictKind;
  /** Mine / Theirs have the file (a rebase's Mine is git's stage 3, see {@link stageOf}). */
  readonly ours: boolean;
  readonly theirs: boolean;
  /** The merge model (Markdown with both sides as text), `null` for a whole-file choice (assets, deletions). */
  readonly doc: MergeDocument | null;
  /** How the resolution is written: as the conflicted file git checked out (else Mine's blob); `null` with no `doc`. */
  readonly encoding: FileEncoding | null;
}

interface MergeRecord {
  readonly v: 1;
  /** Absent in records of merges (and in those of earlier versions). */
  readonly kind?: 'merge' | 'rebase';
  /** A rebase's replayed commit that stopped, `1 of 2`. */
  readonly step?: { readonly current: number; readonly total: number } | null;
  /**
   * A rebase's `operationId` (its `orig-head` and `onto`): the same from one replayed commit to the next, another for a
   * rebase another tool started in its place. Absent in records of merges (`mergeHead` tells those apart) and of
   * earlier versions.
   */
  readonly operationId?: string;
  /** A merge: the incoming branch. A rebase: the branch the commits go onto (`origin/main`). */
  readonly from: string;
  /** A merge: the branch merged into. A rebase: the branch whose commits are replayed (`main`). */
  readonly into: string;
  /** The branch before the merge started (switched back after it). */
  readonly originalBranch: string | null;
  /** `MERGE_HEAD`; for a rebase `REBASE_HEAD`, the commit being replayed. */
  mergeHead: string | null;
  readonly stash: { readonly oid: string; readonly message: string } | null;
  readonly setAside: WorkInProgressView;
  message: string;
  /** GitEdit started it; becomes true when git's marker says so after the session was adopted (a pull's rebase). */
  startedHere: boolean;
  pages: MergePage[];
  /** Pages whose result Finish already wrote and staged (a hook may have stopped the commit). */
  written: Record<RelPath, true>;
  decisions: Decisions;
}

interface Decisions {
  readonly resolutions: Readonly<Record<RelPath, Readonly<Record<string, Resolution | null>>>>;
}

const isRebase = (rec: Pick<MergeRecord, 'kind'>) => rec.kind === 'rebase';
/**
 * The index stage of a side: during a rebase git's "ours" (stage 2) is the branch the commits go onto and "theirs"
 * (stage 3) the user's commit being replayed, so Mine is stage 3 there.
 */
const stageOf = (rec: Pick<MergeRecord, 'kind'>, side: 'mine' | 'theirs'): 'ours' | 'theirs' => ((side === 'mine') !== isRebase(rec) ? 'ours' : 'theirs');

export function createMergeService(core: GitCore, kept: OverlapStashes): MergeService {
  const { ctx } = core;
  const session = new ValueStore<MergeSessionView | null>(null);
  let record: MergeRecord | null = null;
  let history: UndoStack<Decisions> | null = null;
  let busy = 0;
  let generation = 0;
  const owned = (kind: 'merge' | 'rebase') => record?.startedHere === true && (record.kind ?? 'merge') === kind;
  core.setMergeOwned(owned);

  const host = () => core.host();
  const md = ctx.markdownWorker;

  // --- record --------------------------------------------------------------------------------------------------------
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let dirtyRepo: string | null = null;
  const persistNow = async () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    const repoId = ctx.repo.get()?.repoId ?? dirtyRepo;
    dirtyRepo = null;
    if (!repoId) return;
    if (record) await ctx.appData.set(recordKey(repoId), { ...record, decisions: history?.present ?? record.decisions });
    else await ctx.appData.delete(recordKey(repoId));
  };
  const persistSoon = () => {
    if (persistTimer) clearTimeout(persistTimer);
    dirtyRepo = ctx.repo.get()?.repoId ?? dirtyRepo;
    persistTimer = setTimeout(() => void persistNow().catch(ctx.onError), 250);
  };
  // Decisions survive closing the window (re-entry, FR-GIT-14).
  ctx.hooks.beforeClose.add(async () => {
    if (persistTimer) await persistNow();
  });
  const setRecord = async (r: MergeRecord | null) => {
    record = r;
    history = r ? new UndoStack<Decisions>(r.decisions) : null;
    // The git state's `startedByGitEdit` follows the record (Branch menu, status bar).
    core.setMergeOwned(owned);
    await persistNow();
  };
  const decisions = (): Decisions => history?.present ?? record?.decisions ?? { resolutions: {} };

  // --- documents -------------------------------------------------------------------------------------------------------
  const capturePages = async (conflicts: readonly ConflictEntry[], rebase = false): Promise<MergePage[]> => {
    const id = core.repoId();
    const oids = conflicts.flatMap((c) => [c.base?.oid, c.ours?.oid, c.theirs?.oid]).filter((o): o is string => !!o);
    const blobs = new Map(oids.length ? await host().gitReadBlobs(id, [...new Set(oids)]) : []);
    const text = (oid: string | undefined) => {
      const b = oid ? blobs.get(oid) : undefined;
      return b ? tryDecode(b) : null;
    };
    const style =
      (await host()
        .gitConfig(id, 'merge.conflictStyle')
        .catch(() => null)) === 'diff3'
        ? 'diff3'
        : 'merge';
    // The length of git's markers in each page (its `conflict-marker-size`, FR-GIT-07); without an answer, seven.
    const pages = conflicts.filter((c) => isMarkdownPath(c.path)).map((c) => c.path);
    const sizes = new Map(
      pages.length
        ? await host()
            .gitConflictMarkerSizes(id, pages)
            .catch(() => [])
        : [],
    );
    const out: MergePage[] = [];
    for (const c of conflicts) {
      const mineStage = rebase ? c.theirs : c.ours;
      const theirsStage = rebase ? c.ours : c.theirs;
      const mineLabel = rebase ? c.theirsLabel : c.oursLabel;
      const theirsLabel = rebase ? c.oursLabel : c.theirsLabel;
      const ours = text(mineStage?.oid);
      const theirs = text(theirsStage?.oid);
      const base = c.base ? text(c.base.oid) : null;
      const page = { path: c.path, kind: c.kind, ours: mineStage !== undefined, theirs: theirsStage !== undefined };
      if (!isMarkdownPath(c.path) || !ours || !theirs || (c.base && !base)) {
        out.push({ ...page, doc: null, encoding: null });
        continue;
      }
      const markerSize = sizes.get(c.path);
      const size = markerSize !== undefined ? { markerSize } : {};
      let doc = await md.mergeDocument({
        path: c.path,
        base: base?.text ?? null,
        mine: ours.text,
        theirs: theirs.text,
        mineLabel,
        theirsLabel,
        style,
        ...size,
      });
      // git's merge uses histogram diff; the markers it wrote are exact (diff README). When they disagree with the
      // model built from the stages, follow git. (A rebase's markers put the other branch first: not Mine.)
      const wt = await ctx.workspaceWorker.readPage(c.path).catch(() => null);
      const fromGit = wt && !wt.undecodable ? wt : null;
      const opening = markerSize ?? 7;
      if (fromGit && !rebase && opening <= fromGit.text.length && fromGit.text.includes('<'.repeat(opening))) {
        const fromMarkers = await md
          .mergeDocument({ markers: { path: c.path, text: fromGit.text, mineLabel: c.oursLabel, theirsLabel: c.theirsLabel, ...size } })
          .catch(() => null);
        if (fromMarkers && fromMarkers.regions.length > 0 && fromMarkers.regions.length !== doc.regions.length) doc = fromMarkers;
      }
      // The resolution is written as git wrote the conflicted file: its line endings and BOM, after git's checkout
      // conversion (`core.autocrlf`, `eol` attributes), not the stage blob's repository form (NFR-10).
      out.push({ ...page, doc, encoding: fromGit?.encoding ?? ours.encoding });
    }
    return out;
  };

  // --- the session view -----------------------------------------------------------------------------------------------
  const titleOf = (path: RelPath) => core.titleOf(path);
  /** Like the Changes list: a page shows its path, an asset its file name over its folder. */
  const cleanEntry = (docsRoot: RelPath, path: RelPath) => {
    if (kindOf(path) === 'page') return { displayPath: docsRel(docsRoot, path), title: titleOf(path), kind: 'page' as const };
    const folder = dirname(path);
    return { displayPath: folder ? `${docsRel(docsRoot, folder)}/` : '', title: basename(path), kind: 'asset' as const };
  };
  const buildView = async (rec: MergeRecord): Promise<MergeSessionView> => {
    const id = core.repoId();
    const docsRoot = core.docsRoot();
    const [live, staged] = await Promise.all([
      host().gitConflicts(id),
      host()
        .gitDiffTrees(id, 'HEAD', INDEX_REV, { numstat: true, renames: true })
        .catch(() => []),
    ]);
    const liveSet = new Set(live.map((c) => c.path));
    const d = decisions().resolutions;
    // Both tips: a merge's Mine is HEAD (the branch merged into), Theirs MERGE_HEAD (the incoming one); a rebase's Mine
    // is the commit being replayed (REBASE_HEAD), Theirs HEAD (the branch it goes onto, with the commits replayed so far).
    const mineRev = isRebase(rec) ? (rec.mergeHead ?? 'REBASE_HEAD') : 'HEAD';
    const theirsRev = isRebase(rec) ? 'HEAD' : (rec.mergeHead ?? 'MERGE_HEAD');
    const conflictedPages: MergeSessionView['conflictedPages'][number][] = [];
    const binaryConflicts: FileConflictView[] = [];
    let total = 0;
    let resolved = 0;
    for (const p of rec.pages) {
      // Resolved in another tool (staged there): it merged as far as this session is concerned.
      if (!liveSet.has(p.path) && !rec.written[p.path]) continue;
      const res = d[p.path] ?? {};
      if (!p.doc) {
        const choice = res[FILE_REGION]?.kind;
        const page = isMarkdownPath(p.path);
        binaryConflicts.push({
          path: p.path,
          displayPath: docsRel(docsRoot, p.path),
          title: page ? titleOf(p.path) : basename(p.path),
          kind: page ? 'page' : 'asset',
          resolution: choice === 'mine' || choice === 'theirs' ? choice : null,
          mine: p.ours ? { url: core.pageService.assetUrl(p.path, mineRev), version: { path: p.path, rev: mineRev } } : null,
          theirs: p.theirs ? { url: core.pageService.assetUrl(p.path, theirsRev), version: { path: p.path, rev: theirsRev } } : null,
        });
        total++;
        if (res[FILE_REGION]) resolved++;
        continue;
      }
      const n = p.doc.regions.filter((r) => res[r.id]).length;
      total += p.doc.regions.length;
      resolved += n;
      conflictedPages.push({ path: p.path, displayPath: docsRel(docsRoot, p.path), title: titleOf(p.path), total: p.doc.regions.length, resolved: n });
    }
    // Board order: pages by title (Deploy to production, Glossary).
    conflictedPages.sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
    const conflictedSet = new Set(rec.pages.map((p) => p.path));
    const tree = ctx.tree.get();
    // Assets are listed too, also while the page tree hides them: the merge commit brings them all the same.
    const cleanPages = staged
      .filter((c) => c.status !== 'U' && isUnder(docsRoot, c.path) && !conflictedSet.has(c.path))
      .map((c) => ({
        path: c.path,
        ...cleanEntry(docsRoot, c.path),
        pagePath: ownerPageOf(tree, c.path),
        status: (c.status === 'R' ? 'R' : c.status === 'A' || c.status === 'C' ? 'A' : c.status === 'D' ? 'D' : 'M') as 'M' | 'A' | 'D' | 'R',
        additions: c.additions ?? 0,
        deletions: c.deletions ?? 0,
      }))
      // Grouped by page like the Changes list: an asset follows the page it belongs to.
      .sort((a, b) => {
        const ka = a.pagePath ?? a.path;
        const kb = b.pagePath ?? b.path;
        if (ka !== kb) return ka < kb ? -1 : 1;
        if (a.kind !== b.kind) return a.kind === 'page' ? -1 : 1;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      });
    return {
      ...(isRebase(rec) ? { kind: 'rebase' as const, ...(rec.step ? { step: rec.step } : {}) } : {}),
      from: rec.from,
      into: rec.into,
      conflictsTotal: total,
      conflictsResolved: resolved,
      conflictedPages,
      cleanPages,
      message: rec.message,
      setAside: rec.setAside,
      canUndo: history?.canUndo ?? false,
      canRedo: history?.canRedo ?? false,
      startedElsewhere: !rec.startedHere,
      binaryConflicts,
    };
  };

  const publish = async () => {
    const rec = record;
    if (!rec || !ctx.repo.get()) {
      session.set(null);
      return;
    }
    const gen = generation;
    const view = await buildView(rec);
    if (gen === generation && record === rec) session.set(view);
  };

  // --- detection (FR-GIT-14) ---------------------------------------------------------------------------------------------
  const messageOf = (op: OperationState, fallback: string) => {
    const lines = (op.message ?? '').split(/\r?\n/);
    const body: string[] = [];
    for (const l of lines) {
      if (l.startsWith('#')) break;
      body.push(l);
    }
    return body.join('\n').trim() || fallback;
  };
  /** A merge or rebase in progress as a session; `startedHere` keeps a rebase GitEdit's own from one commit to the next. */
  const adopt = async (op: OperationState, snap: RepoSnapshot, keepStash: MergeRecord['stash'], startedHere = false): Promise<MergeRecord> => {
    const conflicts = await host().gitConflicts(core.repoId());
    const rebase = op.kind === 'rebase';
    // A rebase replays the commits of git's "theirs" (the branch being rebased) onto git's "ours".
    const from = rebase ? op.oursLabel || (op.onto ?? '').slice(0, 7) : op.theirsLabel || (op.incoming ? op.incoming.slice(0, 7) : 'incoming');
    const into = rebase ? op.theirsLabel : op.oursLabel || snap.head.branch || (snap.head.oid ?? '').slice(0, 7);
    return {
      v: 1,
      ...(rebase ? { kind: 'rebase' as const, step: op.step ?? null, operationId: operationId(op) } : {}),
      from,
      into,
      originalBranch: snap.head.branch,
      mergeHead: op.incoming ?? null,
      stash: keepStash,
      setAside: { uncommittedChanges: 0 },
      // A replayed commit keeps its own message.
      message: rebase ? messageOf(op, '') : messageOf(op, `Merge branch ${from} into ${into}`),
      startedHere: op.startedByGitEdit || startedHere,
      pages: await capturePages(conflicts, rebase),
      written: {},
      decisions: { resolutions: {} },
    };
  };

  /**
   * Puts set-aside work back; `false` (and a notice saying where it is) when git cannot apply it cleanly. Back with
   * conflicts (`MERGE_CONFLICT` without `reason`), the files hold both versions as after Sync's overlap, and the entry
   * goes once they are sorted out (FR-GIT-03); otherwise the notice offers to put them back (FR-GIT-04).
   */
  const putBack = async (rec: MergeRecord): Promise<boolean> => {
    if (!rec.stash) return true;
    const id = core.repoId();
    try {
      await host().gitStashApply(id, rec.stash.oid);
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND')) return true;
      if (isGitEditError(err, 'MERGE_CONFLICT') && err.details?.['reason'] === undefined) {
        const paths = (
          await host()
            .gitConflicts(id)
            .catch(() => [])
        ).map((c) => c.path);
        await kept.keep({ oid: rec.stash.oid, message: rec.stash.message, paths });
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'warning',
          message:
            'Your set-aside changes are back, but some overlap what the merge changed. The files have both versions: keep what you want, then mark them resolved in Changes.',
          action: { label: 'Review changes', kind: 'open-changes', targetId: '' },
        });
        return false;
      }
      const e = toAppErrorView(err);
      // Back in the files, but another app kept git busy, so the index may not show what was staged (B13): putting them
      // back again would fail, the entry stays as a copy.
      if (e.details?.['reason'] === 'staging-not-recorded') {
        ctx.notifications.emit({
          id: ctx.nextId('n'),
          kind: 'warning',
          message: `Your set-aside changes are back, but another app kept git busy, so git may not show which of them were staged. They are also kept in the stash "${rec.stash.message}".`,
          action: { label: 'Review changes', kind: 'open-changes', targetId: '' },
          error: e,
        });
        return false;
      }
      ctx.notifications.emit({
        id: ctx.nextId('n'),
        kind: 'warning',
        message: `Your set-aside changes could not be put back automatically: ${e.message} They are kept in the stash "${rec.stash.message}".`,
        action: { label: 'Put my changes back', kind: 'restore-stash', targetId: rec.stash.oid },
        error: e,
      });
      return false;
    }
    await host()
      .gitStashDrop(id, rec.stash.oid)
      .catch((err: unknown) => {
        if (!isGitEditError(err, 'NOT_FOUND')) ctx.onError(err);
      });
    return true;
  };

  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  const syncCore = async () => {
    const r = ctx.repo.get();
    if (!r || busy > 0) return;
    // A pull or Sync is running: git may have stopped its rebase or merge already while the pull has not marked it
    // GitEdit's yet (FR-GIT-14), which would show it as started outside GitEdit.md. Read it once the pull is done.
    if (core.state.get()?.syncing) return;
    const gen = generation;
    const snap = await host().gitSnapshot(r.repoId);
    if (gen !== generation || busy > 0) return;
    const op = snap.operation;
    if (op?.kind === 'merge' || op?.kind === 'rebase') {
      const sameKind = !!record && (record.kind ?? 'merge') === op.kind;
      // The record's rebase, at this commit or a later one; one with another orig-head or onto is another rebase.
      const sameRebase = op.kind === 'rebase' && sameKind && (record?.operationId === undefined || record.operationId === operationId(op));
      // Another merge or rebase, or the rebase stopped at its next commit (other conflicts, another REBASE_HEAD).
      const moved =
        !!record &&
        (!sameKind ||
          (!!record.mergeHead && !!op.incoming && record.mergeHead !== op.incoming) ||
          (op.kind === 'rebase' && (!sameRebase || (record.step?.current ?? null) !== (op.step?.current ?? null))));
      if (!record || moved) {
        // Only a rebase stays GitEdit's from one commit to the next. A merge with another MERGE_HEAD, or a rebase with
        // another orig-head or onto, is another one (started in another tool, maybe while the repository or the app was
        // closed), which only git's marker can say is GitEdit's.
        const next = await adopt(op, snap, record?.stash ?? null, sameRebase && record?.startedHere === true);
        if (gen !== generation || busy > 0) return;
        await setRecord(next);
      } else {
        if (!record.mergeHead && op.incoming) {
          record.mergeHead = op.incoming;
          persistSoon();
        }
        // A change event during a pull can read the stopped rebase before the pull returned and marked it GitEdit's
        // (FR-GIT-14): the marker only ever names GitEdit's own operation, so it upgrades the adopted session.
        if (op.startedByGitEdit && !record.startedHere) {
          record.startedHere = true;
          persistSoon();
        }
      }
      await publish();
      return;
    }
    if (record && op === null) {
      // The merge ended in another tool (committed or aborted): the set-aside work comes back now. Putting it back is
      // GitEdit's own operation, so open pages take the user's work back without "changed outside" marks (D-36).
      const rec = record;
      await setRecord(null);
      if (rec.stash) {
        const switched = rec.originalBranch !== null && snap.head.branch !== rec.originalBranch;
        const ok = await ctx.ownOperation(() => putBackWhereSetAside(rec, snap.head.branch));
        if (ok)
          ctx.notifications.emit({
            id: ctx.nextId('n'),
            kind: 'info',
            message: switched
              ? `The merge ended outside GitEdit.md. You are back on ${rec.originalBranch} with your set-aside changes.`
              : 'The merge ended outside GitEdit.md. Your set-aside changes are back.',
          });
        await core.afterWrite(switched ? ['all', 'branches'] : ['all']);
      }
    }
    session.set(null);
  };
  /**
   * The set-aside work of a merge that ended in another tool goes back on the branch it was set aside on, as after
   * Finish and Cancel (FR-GIT-04): GitEdit switched to the merge target to merge there, so it switches back first. Never
   * onto another branch: when the user is no longer on the merge target (switched in the other tool) or the switch
   * back fails (changes made there meanwhile), the work stays in its stash and the user is told where it belongs.
   */
  const putBackWhereSetAside = async (rec: MergeRecord, branch: string | null): Promise<boolean> => {
    const back = rec.originalBranch;
    if (!rec.stash || back === null || branch === back) return putBack(rec);
    const keep = (why: string, err?: unknown) => {
      ctx.notifications.emit({
        id: ctx.nextId('n'),
        kind: 'warning',
        message: `The merge ended outside GitEdit.md. ${why} Your set-aside changes belong on ${back}: they are kept in the stash "${rec.stash!.message}".`,
        ...(err === undefined ? {} : { error: toAppErrorView(err) }),
      });
      return false;
    };
    if (branch !== rec.into) return keep(branch ? `You are on ${branch} now.` : 'You are not on a branch now.');
    try {
      await runTask(`Switch back to ${back}`, (t) => switchBranch(t, back)).result;
    } catch (err) {
      return keep(`GitEdit.md could not switch back to ${back}.`, err);
    }
    return putBack(rec);
  };
  const sync = (): Promise<void> => {
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = syncCore()
      .catch((err: unknown) => {
        if (!isGitEditError(err, 'NO_REPOSITORY', 'RPC_CLOSED')) ctx.onError(err);
      })
      .finally(() => {
        syncing = null;
        if (syncAgain) {
          syncAgain = false;
          void sync();
        }
      });
    return syncing;
  };

  ctx.repo.subscribe((r) => {
    generation++;
    record = null;
    history = null;
    session.set(null);
    if (!r) return;
    const gen = generation;
    void ctx.appData
      .get<MergeRecord>(recordKey(r.repoId))
      .then(async (saved) => {
        if (gen !== generation) return;
        if (saved && saved.v === 1) {
          record = { ...saved, written: saved.written ?? {}, decisions: saved.decisions ?? { resolutions: {} } };
          history = new UndoStack<Decisions>(record.decisions);
          core.setMergeOwned(owned);
        }
        await sync();
      })
      .catch(ctx.onError);
  });
  core.repoChanges.subscribe((change) => {
    if (change.kinds.some((k) => k === 'operation' || k === 'head' || k === 'index' || k === 'refs')) void sync();
  });
  let wasSyncing = false;
  core.state.subscribe((st) => {
    const now = st?.syncing === true;
    if (wasSyncing && !now) void sync();
    wasSyncing = now;
  });

  const requireSession = () => {
    if (!record) throw new GitEditError('NOT_FOUND', 'No merge is in progress.');
    return record;
  };
  const pageOf = (path: RelPath) => {
    const p = requireSession().pages.find((x) => x.path === path);
    if (!p) throw new GitEditError('NOT_FOUND', `${basename(path)} has no conflicts in this merge.`, { details: { path } });
    return p;
  };
  const afterDecision = async () => {
    persistSoon();
    await publish();
  };
  const switchBranch = async (t: TaskContext, branch: string) => {
    const id = core.repoId();
    t.report({ phase: 'checkout', message: `Switching to ${branch}` });
    await withHostProgress(ctx, t, 'checkout', (taskId, signal) => host().gitCheckout(id, taskId, branch, { localChanges: 'fail', signal }));
  };

  const service: MergeService = {
    session,
    async preview(request): Promise<MergePreviewView> {
      await ctx.ready();
      const id = core.repoId();
      const snap = await host().gitSnapshot(id);
      const [fromSha, intoSha] = await Promise.all([host().gitResolve(id, request.from), host().gitResolve(id, request.into)]);
      const summary = (name: string, sha: string) => ({
        name,
        sha,
        shortSha: sha.slice(0, 7),
        isCurrent: name === snap.head.branch,
        isProtected: core.isProtected(name),
      });
      await core.settled();
      const base = {
        from: summary(request.from, fromSha),
        into: summary(request.into, intoSha),
        intoProtected: core.isProtected(request.into),
        workInProgress: core.workInProgress(),
      };
      const empty = { commitsToBring: 0, clean: [], conflicted: [], upToDate: false };
      if (request.from === request.into) return { ...base, ...empty, blocked: { reason: 'same-branch', message: 'Choose two different branches.' } };
      if (snap.operation) {
        const what =
          snap.operation.kind === 'merge' ? 'A merge is already in progress.' : `A ${snap.operation.kind} is in progress. Finish or cancel it first.`;
        return { ...base, ...empty, blocked: { reason: 'operation-in-progress', message: what } };
      }
      const mergeBase = await host().gitMergeBase(id, intoSha, fromSha);
      if (!mergeBase)
        return { ...base, ...empty, blocked: { reason: 'unrelated-histories', message: `${request.from} and ${request.into} have no history in common.` } };
      const mt = await host().gitMergeTree(id, intoSha, fromSha);
      const docsRoot = core.docsRoot();
      const tree = ctx.tree.get();
      const title = async (path: RelPath) => {
        const known = treeTitle(tree, path);
        if (known) return known;
        if (!isMarkdownPath(path)) return basename(path);
        const blob = await host()
          .gitReadBlob(id, fromSha, path)
          .catch(() => null);
        return markdownTitle(blob ? (tryDecode(blob.bytes)?.text ?? '') : '', path);
      };
      // Assets merge with the pages (also while the page tree hides them), so the preview names them too.
      const clean = await Promise.all(
        mt.changes
          .filter((c) => isUnder(docsRoot, c.path))
          .map(async (c) => ({
            title: await title(c.path),
            path: c.path,
            kind: kindOf(c.path),
            status: (c.status === 'R' ? 'R' : c.status === 'A' || c.status === 'C' ? 'A' : c.status === 'D' ? 'D' : 'M') as 'M' | 'A' | 'D' | 'R',
          })),
      );
      // A binary file (an image) has no hunks: it is one whole-file decision.
      const conflicted = (
        await Promise.all(
          mt.conflicts.map(async (c) => ({ title: await title(c.path), path: c.path, kind: kindOf(c.path), conflictCount: Math.max(1, c.hunks ?? 1) })),
        )
      ).sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
      return { ...base, commitsToBring: mt.incomingCommits, clean, conflicted, upToDate: mt.incomingCommits === 0, blocked: null };
    },
    start(request) {
      return runTask(`Merge ${request.from} into ${request.into}`, (t) =>
        ctx.ownOperation(async () => {
          await ctx.ready();
          const id = core.repoId();
          busy++;
          try {
            const snap = await host().gitSnapshot(id);
            if (snap.operation) throw new GitEditError('OPERATION_IN_PROGRESS', `A ${snap.operation.kind} is in progress. Finish or cancel it first.`);
            if (request.from === request.into) throw new GitEditError('INVALID_ARGUMENT', 'Choose two different branches.');
            if (core.isProtected(request.into))
              throw new GitEditError('PROTECTED_BRANCH', `${request.into} is protected. Open a pull request so your team can review the change.`, {
                details: { branch: request.into },
              });
            const current = snap.head.branch;
            await host().gitResolve(id, request.from);
            // FR-GIT-04: every uncommitted change is set aside (tracked and new files); open pages wrote theirs first
            // (the own-operation bracket, D-36).
            await core.settled();
            const setAside = core.workInProgress();
            t.report({ phase: 'set-aside', message: 'Setting your changes aside' });
            const stash = await host().gitStashPush(id, `merge ${request.from} into ${request.into}`, { includeUntracked: true });
            const message = `Merge branch ${request.from} into ${request.into}`;
            const rec: MergeRecord = {
              v: 1,
              from: request.from,
              into: request.into,
              originalBranch: current,
              mergeHead: null,
              stash: stash ? { oid: stash.oid, message: stash.message } : null,
              setAside,
              message,
              startedHere: true,
              pages: [],
              written: {},
              decisions: { resolutions: {} },
            };
            await setRecord(rec);
            try {
              if (current !== request.into) await switchBranch(t, request.into);
              t.report({ phase: 'merge', message: `Merging ${request.from}` });
              const r = await withHostProgress(ctx, t, 'merge', (taskId, signal) => host().gitMerge(id, taskId, request.from, { message, signal }));
              if (r.outcome === 'up-to-date' || r.outcome === 'fast-forward') {
                if (current && current !== request.into) await switchBranch(t, current);
                await setRecord(null);
                await putBack(rec);
                ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'info', message: `${request.into} already has everything from ${request.from}.` });
                return { conflicts: 0 };
              }
              const after = await host().gitSnapshot(id);
              rec.mergeHead = after.operation?.incoming ?? null;
              t.report({ phase: 'merge', message: 'Reading the conflicts' });
              rec.pages = await capturePages(r.conflicts);
              await setRecord(rec);
              return { conflicts: rec.pages.reduce((n, p) => n + (p.doc ? p.doc.regions.length : 1), 0) };
            } catch (err) {
              // Roll back: no merge half-started, the original branch, the work put back.
              try {
                const s = await host().gitSnapshot(id);
                if (s.operation?.kind === 'merge') await host().gitAbortOperation(id);
                if (current && (await host().gitSnapshot(id)).head.branch !== current) await switchBranch(t, current);
              } catch (rollback) {
                ctx.onError(rollback);
              }
              await setRecord(null);
              await putBack(rec);
              throw err;
            }
          } finally {
            busy--;
            await core.afterWrite(['all', 'branches']);
            await sync();
          }
        }),
      );
    },
    async openPullRequest(request) {
      await ctx.ready();
      const id = core.repoId();
      const remotes = await host().gitRemotes(id);
      const names = remotes.map((r) => r.name);
      const strip = (b: string) => {
        const slash = b.indexOf('/');
        return slash > 0 && names.includes(b.slice(0, slash)) ? { remote: b.slice(0, slash), name: b.slice(slash + 1) } : { remote: null, name: b };
      };
      const head = strip(request.head);
      const baseRef = strip(request.base);
      const remote = head.remote ?? baseRef.remote ?? core.snapshot()?.upstream?.remote ?? (names.includes('origin') ? 'origin' : (names[0] ?? null));
      if (!remote) throw new GitEditError('NO_UPSTREAM', 'This repository has no remote, so there is nowhere to open a pull request.');
      const url =
        (await host()
          .gitRemoteUrl(id, remote)
          .catch(() => null)) ??
        remotes.find((r) => r.name === remote)?.fetchUrl ??
        '';
      const ref = parseGitHubRemote(url);
      if (!ref)
        throw new GitEditError('UNSUPPORTED', `Pull requests can be opened for GitHub repositories only. The remote ${remote} is ${url || 'not set'}.`, {
          details: { url },
        });
      return { url: githubCompareUrl(ref, baseRef.name, head.name) };
    },
    async conflictedPage(path): Promise<ConflictedPageView> {
      await ctx.ready();
      const p = pageOf(path);
      if (!p.doc) throw new GitEditError('UNSUPPORTED', `${basename(path)} is not a page. Choose a whole version of it instead.`, { details: { path } });
      const res = decisions().resolutions[path] ?? {};
      const result = await md.mergeResult(p.doc, res);
      return {
        path,
        displayPath: docsRel(core.docsRoot(), path),
        title: titleOf(path),
        mineLabel: p.doc.mineLabel,
        theirsLabel: p.doc.theirsLabel,
        regions: p.doc.regions.map((r) => ({ ...r, resolution: res[r.id] ?? null })),
        resultText: result.text,
        resultOrigins: result.origins,
        resultRanges: result.ranges,
        segments: p.doc.segments,
      };
    },
    async resolve(path, regionId, resolution) {
      const p = pageOf(path);
      if (p.doc ? !p.doc.regions.some((r) => r.id === regionId) : regionId !== FILE_REGION)
        throw new GitEditError('NOT_FOUND', `There is no conflict ${regionId} in ${basename(path)}.`, { details: { path, regionId } });
      if (!p.doc && resolution && resolution.kind !== 'mine' && resolution.kind !== 'theirs')
        throw new GitEditError('INVALID_ARGUMENT', `${basename(path)} is not a page: keep mine or theirs as a whole.`);
      const cur = decisions().resolutions;
      history ??= new UndoStack<Decisions>(decisions());
      history.push({ resolutions: { ...cur, [path]: { ...cur[path], [regionId]: resolution } } });
      await afterDecision();
    },
    async undo() {
      requireSession();
      if (history?.canUndo) history.undo();
      await afterDecision();
    },
    async redo() {
      requireSession();
      if (history?.canRedo) history.redo();
      await afterDecision();
    },
    async setMessage(message) {
      const rec = requireSession();
      rec.message = message;
      persistSoon();
      const s = session.get();
      if (s && s.message !== message) session.set({ ...s, message });
    },
    finish() {
      return runTask('Finish merge', (t) =>
        ctx.ownOperation(async (): Promise<CommitOutcomeView> => {
          await ctx.ready();
          const id = core.repoId();
          busy++;
          try {
            const rec = requireSession();
            const view = await buildView(rec);
            const left = view.conflictsTotal - view.conflictsResolved;
            if (left > 0) throw new GitEditError('MERGE_CONFLICT', `Resolve ${plural(left, 'more conflict')} to finish.`);
            t.report({ phase: 'write', message: 'Writing the merged pages' });
            const live = new Set((await host().gitConflicts(id)).map((c) => c.path));
            const res = decisions().resolutions;
            for (const p of rec.pages) {
              if (!live.has(p.path) && !rec.written[p.path]) continue;
              const r = res[p.path] ?? {};
              if (p.doc) {
                const result = await md.mergeResult(p.doc, r);
                if (result.unresolved.length > 0)
                  throw new GitEditError('MERGE_CONFLICT', `${basename(p.path)} still has open conflicts.`, { details: { path: p.path } });
                // Through the codec: the file keeps its BOM and line endings (mixed endings fall back to the main one).
                const enc = p.encoding ? { ...p.encoding, eolOverrides: [] } : null;
                const bytes = enc ? encode(result.text, enc) : new TextEncoder().encode(result.text);
                await host().gitResolve3(id, p.path, { content: bytes });
              } else {
                const choice = r[FILE_REGION]?.kind === 'theirs' ? 'theirs' : 'mine';
                const exists = choice === 'theirs' ? p.theirs : p.ours;
                await host().gitResolve3(id, p.path, exists ? { take: stageOf(rec, choice) } : { delete: true });
              }
              rec.written[p.path] = true;
            }
            await persistNow();
            const ident = await core.identity().catch(() => null);
            const hook = !isRebase(rec) && ident?.hooks.includes('pre-commit') ? 'pre-commit' : null;
            t.report(
              hook
                ? { phase: `hook:${hook}`, message: `Running the ${hook} hook` }
                : isRebase(rec)
                  ? { phase: 'continue', message: `Putting your commits on top of ${rec.from}` }
                  : { phase: 'commit', message: 'Creating the merge commit' },
            );
            // A rebase goes on (`rebase --continue`): the commit keeps its message, and the next one may stop again.
            const stashesBefore = await kept.stashOids();
            const commit = await withHostProgress(ctx, t, 'merge-commit', (taskId, signal) =>
              host().gitContinueOperation(id, taskId, { ...(isRebase(rec) ? {} : { message: rec.message }), signal }),
            );
            // A pull's set-aside edits that overlap now (git kept them as `autostash`): that entry goes once they are sorted out.
            await kept.adoptAutostash(stashesBefore).catch(() => {});
            const after = await host().gitSnapshot(id);
            if (commit === null && after.operation?.kind === 'rebase') {
              // The rebase went on and stopped at its next commit: that one is the session now, and it stays GitEdit's
              // own pull when this one was, also after a restart, when only the record knows (FR-GIT-14).
              await setRecord(await adopt(after.operation, after, rec.stash, rec.startedHere));
            } else {
              t.report({ phase: 'put-back', message: 'Putting your changes back' });
              if (rec.originalBranch && after.head.branch !== rec.originalBranch) await switchBranch(t, rec.originalBranch);
              await setRecord(null);
              await putBack(rec);
            }
            const sha = commit?.oid ?? after.head.oid ?? '';
            return {
              sha,
              shortSha: sha.slice(0, 7),
              branch: commit?.branch ?? after.head.branch,
              files: commit?.summary.files ?? 0,
              pushed: false,
              hookOutput: commit?.hooks.map((h) => ({ name: h.name, output: h.output })) ?? [],
            };
          } finally {
            busy--;
            await core.afterWrite(['all', 'branches', 'history']);
            await sync();
          }
        }),
      );
    },
    abort() {
      return runTask('Cancel merge', (t) =>
        ctx.ownOperation(async () => {
          await ctx.ready();
          const id = core.repoId();
          busy++;
          try {
            const rec = record;
            const snap = await host().gitSnapshot(id);
            // A rebase's abort also puts back what its pull set aside (`--autostash`).
            if (snap.operation?.kind === 'merge' || snap.operation?.kind === 'rebase') {
              t.report({ phase: 'abort', message: 'Restoring the branch' });
              const stashesBefore = await kept.stashOids();
              await host().gitAbortOperation(id);
              await kept.adoptAutostash(stashesBefore).catch(() => {});
            }
            if (rec?.originalBranch && (await host().gitSnapshot(id)).head.branch !== rec.originalBranch) await switchBranch(t, rec.originalBranch);
            await setRecord(null);
            if (rec) {
              t.report({ phase: 'put-back', message: 'Putting your changes back' });
              await putBack(rec);
            }
          } finally {
            busy--;
            await core.afterWrite(['all', 'branches']);
            await sync();
          }
        }),
      );
    },
  };
  return service;
}
