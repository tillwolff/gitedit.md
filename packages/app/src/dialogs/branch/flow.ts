import { create } from 'zustand';
import { GitEditError, isAbortError, type Task } from '@gitedit/platform';
import type { ToastContent } from '@gitedit/ui';
import type { AppServices, BranchListItem, CheckoutOutcomeView, GitStateView, OverlapView, SyncOutcomeView, WorkInProgressView } from '../../services/types';
import { describeError, settingsRouteFor, toAppErrorView, type GuidedAction } from '../../services/errors';
import { plural } from '../../services/format';
import { currentLocation, navigate } from '../../router';
// The app's one toast region is mounted by StructureHost; branch flows share its queue so toasts never overlap.
import { structureToasts } from '../structure/flow';
import { hasWork, withoutRemote } from './names';
import { putBackAction } from './putBack';
import { openBranchDialog, openStartChange } from './store';

/**
 * Branch-level git flows shared by the Branch menu, the Branch picker and the branch dialogs (FR-GIT-03, FR-GIT-04,
 * FR-GIT-05, FR-GIT-12):
 * - {@link runGitOperation}: fetch / pull / push / sync as a task with live progress ({@link useGitOpsStore}) and an
 *   outcome toast; failures become a toast with the guided action (`Pull, then push`, `Start a change`, `Retry`, …);
 * - {@link switchBranch} / {@link createBranch}: check out with the chosen local-changes policy and toast where the work
 *   went (the services write the open pages' pending edits before every git operation, D-36);
 * - {@link requestSwitchBranch}: switch from anywhere, asking first when there is work to carry or stash;
 * - {@link openBranchWorktree} / {@link openBranchHere}: a branch checked out in another folder (git worktree) switches
 *   this window to that folder, or, when that folder was deleted, is released from it and opened here.
 */

/** The toast queue of the app (rendered once, by StructureHost). */
export const branchToasts = structureToasts;

export type GitOpKind = 'fetch' | 'pull' | 'push' | 'sync';

export interface RunningGitOp {
  readonly kind: GitOpKind;
  readonly taskId: string;
  /** Latest progress line ("Receiving objects 42%"), `null` before the first report. */
  readonly message: string | null;
  readonly fraction: number | null;
}

interface GitOpsState {
  readonly running: RunningGitOp | null;
}

/** The running fetch/pull/push/sync (one at a time: git serializes them anyway). The Branch menu shows its progress. */
export const useGitOpsStore = create<GitOpsState>()(() => ({ running: null }));

/** Progress word shown in place of a menu item's meta while it runs (Branch.md §4, "Running push / pull / fetch"). */
export const GIT_OP_PROGRESS: Readonly<Record<GitOpKind, string>> = {
  fetch: 'Fetching…',
  pull: 'Pulling…',
  push: 'Pushing…',
  sync: 'Syncing…',
};

/**
 * Runs fetch, pull, push or sync with progress and an outcome toast (FR-GIT-03). Resolves when done (never rejects:
 * failures are shown as toasts with a guided action) with whether it went through: `false` when it failed, was
 * cancelled, was ignored, or the pull stopped at conflicts or overlapping edits, so a step after it does not run. A
 * second call while one runs is ignored. `thenPush`: a pull that is the first half of "Pull, then push": a one-off
 * pull its error toast offers pushes afterwards too.
 */
export async function runGitOperation(
  services: AppServices,
  kind: GitOpKind,
  o: { readonly strategy?: 'rebase' | 'merge'; readonly thenPush?: boolean } = {},
): Promise<boolean> {
  if (useGitOpsStore.getState().running) return false;
  const before = services.git.state.get();
  const toast = (error: unknown) => gitErrorToast(services, error, kind, o.thenPush ? { thenPush: true } : {});
  let task: Task<SyncOutcomeView | void>;
  try {
    task =
      kind === 'fetch'
        ? services.git.fetch()
        : kind === 'pull'
          ? services.git.pull(o.strategy ? { strategy: o.strategy } : undefined)
          : kind === 'push'
            ? services.git.push()
            : services.git.sync();
  } catch (error) {
    branchToasts.show(toast(error));
    return false;
  }
  useGitOpsStore.setState({ running: { kind, taskId: task.id, message: null, fraction: null } });
  const unsubscribe = task.progress.subscribe(() => {
    const p = task.progress.get();
    useGitOpsStore.setState((s) =>
      s.running?.taskId === task.id ? { running: { ...s.running, message: p.message ?? null, fraction: p.fraction ?? null } } : s,
    );
  });
  try {
    const outcome = await task.result;
    showGitOutcome(services, kind, outcome ?? null, before);
    return outcome?.pulled !== 'conflicts' && outcome?.pulled !== 'overlaps';
  } catch (error) {
    if (!isAbortError(error)) branchToasts.show(toast(error));
    return false;
  } finally {
    unsubscribe();
    useGitOpsStore.setState((s) => (s.running?.taskId === task.id ? { running: null } : s));
  }
}

/**
 * Shows the outcome toast of a finished fetch/pull/push/sync (`before`: the git state before the task). The one of a
 * pull that stopped at conflicts stays until dismissed, so it closes by itself once the merge or rebase it stopped in
 * has ended, finished or cancelled here or in another tool, or another tool has replaced it with another operation in
 * one go (`git rebase --abort && git rebase feature`): it never offers to resolve conflicts that are not the pull's
 * (FR-GIT-07, FR-GIT-14).
 */
export function showGitOutcome(services: AppServices, kind: GitOpKind, outcome: SyncOutcomeView | null, before: GitStateView | null): void {
  const content = gitOutcomeToast(kind, outcome, before, services.git.state.get());
  if (outcome?.pulled !== 'conflicts') {
    branchToasts.show(content);
    return;
  }
  // git's state may show the operation only after the task has ended: wait for it (the first one seen is the pull's),
  // then for its end or for another one in its place.
  let pulls: string | null = null;
  let stop = () => {};
  const key = branchToasts.show(content, { onClose: () => stop() });
  const check = () => {
    const id = services.git.state.get()?.operation?.id ?? null;
    if (pulls === null) pulls = id;
    else if (id !== pulls) branchToasts.close(key);
  };
  stop = services.git.state.subscribe(check);
  check();
}

/** Outcome toast copy of a finished fetch/pull/push/sync. `before`/`after` are the git states around the task. */
export function gitOutcomeToast(kind: GitOpKind, outcome: SyncOutcomeView | null, before: GitStateView | null, after: GitStateView | null): ToastContent {
  const branch = after?.branch ?? before?.branch ?? 'this branch';
  const upstream = after?.upstream?.name ?? before?.upstream?.name ?? null;
  const behindBefore = before?.upstream?.behind ?? 0;
  const aheadBefore = before?.upstream?.ahead ?? 0;
  if (kind === 'fetch') {
    const behind = after?.upstream?.behind ?? 0;
    return {
      title: 'Fetched',
      description: behind > 0 ? `${plural(behind, 'new commit')} to pull into ${branch}.` : `${branch} is up to date with ${upstream ?? 'the remote'}.`,
      tone: 'success',
    };
  }
  if (!outcome) return { title: 'Done', tone: 'success' };
  if (outcome.pulled === 'conflicts') {
    return {
      title: 'The pull stopped at conflicts',
      description: 'Some pages changed on both sides. Resolve them page by page.',
      tone: 'error',
      action: { label: 'Resolve conflicts', onAction: () => navigate({ screen: 'merge' }) },
    };
  }
  if (outcome.pulled === 'overlaps') return overlapsToast(kind, outcome, aheadBefore);
  const pulled = pulledSentence(outcome.pulled, behindBefore);
  const pushed = pushedSentence(outcome.pushed, aheadBefore, branch, upstream);
  if (kind === 'pull') return { title: pulled ?? 'Already up to date', tone: 'success' };
  if (kind === 'push') return { title: pushed ?? 'Nothing to push', ...(outcome.pushed === 'up-to-date' ? {} : { tone: 'success' as const }) };
  const parts = [pulled, pushed].filter((s): s is string => !!s);
  return parts.length
    ? { title: 'Synced', description: parts.join(' · '), tone: 'success' }
    : { title: 'Already up to date', description: `${branch} matches ${upstream ?? 'the remote'}.` };
}

/**
 * A pull that brought the new commits, but whose set-aside uncommitted edits overlap them: the pages hold both
 * versions between conflict markers (no merge is in progress, so the merge screen has nothing to show). Stays until
 * dismissed and opens the page (or Changes, for several) to choose what to keep: a page with the markers in Source,
 * where they are the plain lines the toast talks about (Read and Edit render `=======` as a heading underline).
 */
function overlapsToast(kind: GitOpKind, outcome: SyncOutcomeView, aheadBefore: number): ToastContent {
  const files = outcome.overlaps ?? [];
  const one = files.length === 1 ? files[0]! : null;
  const page = one && /\.(md|markdown)$/i.test(one.path) ? one : null;
  const markers = (page?.kind ?? 'markers') === 'markers';
  const title = one ? `Your edit of ${one.title} overlaps a change from the remote` : 'Your edits overlap changes from the remote';
  const push = kind === 'sync' && aheadBefore > 0 ? ' Nothing was pushed yet: sync again when you are done.' : '';
  return {
    title,
    description: `Pulled the new commits. ${overlapSentence(files)}${push}`,
    tone: 'error',
    action: page
      ? { label: `Open ${page.title}`, onAction: () => navigate({ screen: 'page', path: page.path, ...(markers ? { mode: 'source' as const } : {}) }) }
      : { label: 'Review changes', onAction: () => navigate({ screen: 'changes' }) },
  };
}

/**
 * What the pull left in the overlapping files, by how git left them (`OverlapView.kind`): both versions between
 * markers, the user's version of an image next to it, a file deleted on one side.
 */
function overlapSentence(files: readonly OverlapView[]): string {
  const one = files.length === 1 ? files[0]! : null;
  if (one?.kind === 'copy' && one.copy)
    return `${one.title} now has the remote's version, and yours is next to it as ${one.copy.title}: keep the one you want and delete the other.`;
  if (one?.kind === 'deleted-remote') return `${one.title} was deleted on the remote, and your version is still here: keep it or delete it.`;
  if (one?.kind === 'deleted-mine')
    return `You had deleted ${one.title}, but it changed on the remote, so its new version is back: delete it again if you do not need it.`;
  if (one) return 'The page now has both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.';
  if (files.every((f) => (f.kind ?? 'markers') === 'markers'))
    return `${plural(files.length, 'page')} now have both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.`;
  const copies = files.some((f) => f.kind === 'copy');
  return `${plural(files.length, 'file')} changed on both sides: pages have both versions, between lines of <<<<<<< and >>>>>>>${copies ? ', and your version of an image or other file is next to it, marked "(mine)"' : ''}. Keep what you want and delete the rest.`;
}

function pulledSentence(pulled: SyncOutcomeView['pulled'], count: number): string | null {
  const commits = count > 0 ? plural(count, 'commit') : 'new commits';
  switch (pulled) {
    case 'fast-forward':
      return `Pulled ${commits}`;
    case 'merged':
      return `Pulled and merged ${commits}`;
    case 'rebased':
      return `Pulled ${commits}, your commits on top`;
    case 'up-to-date':
    case 'skipped':
    case 'conflicts':
    case 'overlaps':
      return null;
  }
}

function pushedSentence(pushed: SyncOutcomeView['pushed'], count: number, branch: string, upstream: string | null): string | null {
  switch (pushed) {
    case 'pushed':
      return `Pushed ${count > 0 ? plural(count, 'commit') : 'your commits'} to ${upstream ?? 'the remote'}`;
    case 'created':
      return `Published ${branch} to the remote`;
    case 'up-to-date':
    case 'skipped':
      return null;
  }
}

/**
 * Error toast with the guided action of the error code (services/errors.ts). `thenPush`: the failed operation was the
 * pull of "Pull, then push", so what the toast offers pushes once the pull went through, as the push it was for.
 */
export function gitErrorToast(services: AppServices, error: unknown, kind: GitOpKind, o: { readonly thenPush?: boolean } = {}): ToastContent {
  const g = describeError(error);
  const first = g.actions.find((a) => a.id !== 'dismiss' && a.id !== 'copy-details');
  const push = o.thenPush || kind === 'sync' || kind === 'push';
  /** Runs `kind` (with `strategy`), then the push it was for once that went through; a failed step stops it. */
  const run = (k: GitOpKind, strategy?: 'rebase' | 'merge', thenPush = false) =>
    void (async () => {
      if ((await runGitOperation(services, k, { ...(strategy ? { strategy } : {}), ...(thenPush ? { thenPush } : {}) })) && thenPush)
        await runGitOperation(services, 'push');
    })();
  const retry = () => run(kind, undefined, o.thenPush === true);
  let action: ToastContent['action'];
  let secondaryAction: ToastContent['secondaryAction'];
  switch (first?.id) {
    case 'restore-stash':
      // The changes set aside are kept in a stash entry: putting them back comes first (FR-GIT-04).
      action = putBackAction(services, error) ?? undefined;
      break;
    case 'pull-then-push':
      action = { label: first.label, onAction: () => run('pull', undefined, true) };
      break;
    case 'start-branch':
      action = { label: first.label, onAction: () => openStartChange({ reason: 'push' }) };
      break;
    case 'switch-default-branch': {
      // The branch was deleted on the remote (a merged pull request): back to the main branch.
      const main = services.git.state.get()?.defaultBranch ?? 'main';
      action = { label: `Switch to ${main}`, onAction: () => void requestSwitchBranch(services, main) };
      break;
    }
    case 'publish-again':
      action = { label: first.label, onAction: () => void runGitOperation(services, 'push') };
      break;
    case 'pull-rebase-once':
    case 'pull-merge-once': {
      // The user's pull.ff=only on a branch that diverged: this one pull rebases or merges (the guide offers both), then
      // a Sync or Push (or "Pull, then push") pushes as it was going to.
      const once = (a: GuidedAction) => ({ label: a.label, onAction: () => run('pull', a.id === 'pull-rebase-once' ? 'rebase' : 'merge', push) });
      action = once(first);
      const other = g.actions.find((a) => a.id !== first.id && (a.id === 'pull-rebase-once' || a.id === 'pull-merge-once'));
      if (other) secondaryAction = once(other);
      break;
    }
    case 'open-merge':
      action = { label: first.label, onAction: () => navigate({ screen: 'merge' }) };
      break;
    case 'open-changes':
      action = { label: first.label, onAction: () => navigate({ screen: 'changes' }) };
      break;
    case 'open-settings':
      // A missing or too old git: the Git section of Settings.
      action = { label: first.label, onAction: () => navigate(settingsRouteFor(g)) };
      break;
    case 'copy-commands': {
      // A git setting to change (Git LFS, long paths, a folder to trust): the guide says what the command does.
      const { commands } = first;
      if (commands !== undefined) action = { label: first.label, onAction: () => void services.system.copyText(commands) };
      if (g.actions.some((a) => a.id === 'retry')) secondaryAction = { label: 'Retry', onAction: retry };
      break;
    }
    case 'set-upstream':
    case 'retry':
    case 'sign-in':
      action = { label: first.id === 'set-upstream' ? first.label : 'Retry', onAction: retry };
      break;
    default: {
      // A guide that offers nothing but Dismiss (no remote to sync with, no such branch) cannot be retried either.
      const onlyDismiss = g.actions.every((a) => a.id === 'dismiss' || a.id === 'copy-details');
      action =
        g.code !== 'CANCELLED' && ((g.severity === 'warning' && !onlyDismiss) || g.actions.some((a) => a.id === 'retry'))
          ? { label: 'Retry', onAction: retry }
          : undefined;
    }
  }
  return { title: g.title, description: g.message, tone: 'error', ...(action ? { action } : {}), ...(secondaryAction ? { secondaryAction } : {}) };
}

// --------------------------------------------------------------------------------------------------- switch, create

/**
 * What a branch switch is doing (FR-GIT-04): `switching` the files (git checkout), `loading` the branch's pages (tree,
 * status and page refresh after the checkout). There is nothing to save first: edits are on disk as they are made (D-36).
 */
export type BranchSwitchPhase = 'switching' | 'loading';

export interface BranchSwitchProgress {
  /** The branch being opened, without `origin/`. */
  readonly target: string;
  readonly phase: BranchSwitchPhase;
}

/** A switch whose picker closed before it failed: the picker reopens with this (BranchPicker reads and clears it). */
export interface BranchSwitchFailure {
  /** The picked option's key, so the reopened picker highlights the same branch. */
  readonly pickKey: string | null;
  /** The search text (creating a branch from the empty state). */
  readonly query?: string;
  /** The picked row, when the failure depends on it (its worktree folder is gone). */
  readonly item?: BranchListItem;
  readonly localChanges: 'carry' | 'stash';
  readonly error: unknown;
}

interface BranchSwitchState {
  readonly running: BranchSwitchProgress | null;
  readonly failure: BranchSwitchFailure | null;
}

/**
 * The branch switch in progress, shown at once and app-wide (the shell's progress bar and dimmed, inert content, the
 * status bar's branch button) so opening a branch responds immediately, although git and the refresh after it take a
 * second or more on Windows.
 */
export const useBranchSwitchStore = create<BranchSwitchState>()(() => ({ running: null, failure: null }));

/** Status text of a switch phase ("Opening docs/x…", shown in the status bar and read out). */
export function branchSwitchLabel(p: BranchSwitchProgress): string {
  return p.phase === 'loading' ? `Loading the pages of ${p.target}…` : `Opening ${p.target}…`;
}

/** Runs one switch with {@link useBranchSwitchStore} progress; the checkout task's `refresh` phase means `loading`. */
async function withSwitchProgress<T>(
  name: string,
  run: (track: (phase: BranchSwitchPhase) => void, follow: (task: Task<unknown>) => () => void) => Promise<T>,
): Promise<T> {
  const target = withoutRemote(name);
  let current: BranchSwitchProgress | null = null;
  const track = (phase: BranchSwitchPhase) => {
    current = { target, phase };
    useBranchSwitchStore.setState({ running: current });
  };
  const follow = (task: Task<unknown>) =>
    task.progress.subscribe(() => {
      if (task.progress.get().phase === 'refresh') track('loading');
    });
  try {
    return await run(track, follow);
  } finally {
    // A newer switch owns the store once it started.
    useBranchSwitchStore.setState((s) => (s.running === current ? { running: null } : s));
  }
}

export interface SwitchOptions {
  readonly localChanges: 'carry' | 'stash';
  /** Work in progress before the switch (for the toast); fetched when absent. */
  readonly wip?: WorkInProgressView | null;
  /** Show the success toast (default true). */
  readonly toast?: boolean;
}

/**
 * Switches to `name` (local or `origin/…`; FR-GIT-04). The checkout writes the open pages' pending edits first (D-36),
 * so they are carried or stashed with the rest. Rejects with the checkout error (`DIRTY_WORKTREE` when the changes
 * cannot be carried, `OPERATION_IN_PROGRESS`, `LOCKED`, …); callers show it.
 */
export async function switchBranch(services: AppServices, name: string, o: SwitchOptions): Promise<CheckoutOutcomeView> {
  const from = services.git.state.get()?.branch ?? null;
  const outcome = await withSwitchProgress(name, async (track, follow) => {
    track('switching');
    const wip = o.wip ?? (await services.git.workInProgress().catch(() => null));
    const task = services.git.checkout({ name, localChanges: o.localChanges });
    const unfollow = follow(task);
    try {
      return { result: await task.result, wip };
    } finally {
      unfollow();
    }
  });
  if (o.toast !== false) branchToasts.show(switchedToast(outcome.result, { from, wip: outcome.wip, localChanges: o.localChanges }));
  return outcome.result;
}

/** Creates a branch, optionally switching to it with the local-changes policy (FR-GIT-04, FR-GIT-05). */
export async function createBranch(
  services: AppServices,
  request: { readonly name: string; readonly start?: string; readonly checkout: boolean; readonly localChanges?: 'carry' | 'stash' },
  o: { readonly wip?: WorkInProgressView | null; readonly toast?: boolean } = {},
): Promise<CheckoutOutcomeView | null> {
  const from = services.git.state.get()?.branch ?? null;
  const wip = request.checkout ? (o.wip ?? (await services.git.workInProgress().catch(() => null))) : null;
  const startCreate = () =>
    services.git.createBranch({
      name: request.name,
      checkout: request.checkout,
      ...(request.start ? { start: request.start } : {}),
      ...(request.localChanges ? { localChanges: request.localChanges } : {}),
    });
  const outcome = !request.checkout
    ? await startCreate().result
    : await withSwitchProgress(request.name, async (track, follow) => {
        track('switching');
        const task = startCreate();
        const unfollow = follow(task);
        try {
          return await task.result;
        } finally {
          unfollow();
        }
      });
  if (o.toast !== false) {
    if (outcome)
      branchToasts.show({ ...switchedToast(outcome, { from, wip, localChanges: request.localChanges ?? 'carry' }), title: `Created ${outcome.branch}` });
    else
      branchToasts.show({
        title: `Created ${request.name}`,
        description: `It starts from ${request.start ?? from ?? 'the current commit'}. You are still on ${from ?? 'this commit'}.`,
        tone: 'success',
      });
  }
  return outcome;
}

/** "Opened main" + where the local work went. */
export function switchedToast(
  outcome: CheckoutOutcomeView,
  o: { readonly from: string | null; readonly wip: WorkInProgressView | null; readonly localChanges: 'carry' | 'stash' },
): ToastContent {
  const notes: string[] = [];
  if (outcome.createdFrom) notes.push(`Made a local copy of ${outcome.createdFrom}.`);
  if (outcome.stashed) notes.push(`Your changes are set aside on ${o.from ?? 'the previous branch'}; they come back when you open it again.`);
  else if (hasWork(o.wip)) notes.push('Your changes came with you.');
  return { title: `Opened ${withoutRemote(outcome.branch)}`, ...(notes.length ? { description: notes.join(' ') } : {}), tone: 'success' };
}

/**
 * Switch from anywhere (merge screens, links, commands): asks what to do with uncommitted changes first (FR-GIT-04
 * "clear prompt"), switches right away when there are none. Errors become toasts.
 */
export async function requestSwitchBranch(services: AppServices, name: string): Promise<void> {
  // Checked out in another folder: switch to that one (the work here stays in this folder, so there is nothing to ask).
  const worktree = (await services.git.branches().catch(() => null))?.local.find((b) => b.name === withoutRemote(name))?.worktree;
  if (worktree) {
    try {
      await openBranchWorktree(services, withoutRemote(name), worktree);
    } catch (error) {
      if (!isAbortError(error)) branchToasts.show(switchErrorToast(services, error, name));
    }
    return;
  }
  const wip = await services.git.workInProgress().catch(() => null);
  if (hasWork(wip)) {
    openBranchDialog({ kind: 'switch', name });
    return;
  }
  try {
    await switchBranch(services, name, { localChanges: 'carry', wip });
  } catch (error) {
    if (isAbortError(error)) return;
    if (describeError(error).code === 'DIRTY_WORKTREE') openBranchDialog({ kind: 'switch', name, carryFailed: true });
    else branchToasts.show(switchErrorToast(services, error, name));
  }
}

export function switchErrorToast(services: AppServices, error: unknown, name: string): ToastContent {
  const g = describeError(error);
  const retry = g.actions.some((a) => a.id === 'retry') ? { label: 'Retry', onAction: () => void requestSwitchBranch(services, name) } : undefined;
  const merge = g.code === 'OPERATION_IN_PROGRESS' ? { label: 'Open merge', onAction: () => navigate({ screen: 'merge' }) } : undefined;
  const worktreePath = g.code === 'BRANCH_IN_WORKTREE' ? toAppErrorView(error).details?.['worktreePath'] : undefined;
  const folder =
    typeof worktreePath === 'string'
      ? {
          label: 'Open that folder',
          onAction: () =>
            void openBranchWorktree(services, withoutRemote(name), { absPath: worktreePath }).catch((err: unknown) => {
              if (!isAbortError(err)) branchToasts.show({ title: `Could not open ${worktreePath}`, description: describeError(err).message, tone: 'error' });
            }),
        }
      : undefined;
  const other = merge ?? folder ?? retry;
  // The changes set aside before the switch could not be put back (FR-GIT-04): putting them back comes first.
  const restore = putBackAction(services, error);
  const [action, secondaryAction] = restore ? [restore, other] : [other, undefined];
  return {
    title: `Could not open ${withoutRemote(name)}`,
    description: g.message,
    tone: 'error',
    ...(action ? { action } : {}),
    ...(secondaryAction ? { secondaryAction } : {}),
  };
}

// --------------------------------------------------------------------------------------------------------- worktrees

/**
 * Opens a branch that another folder of this repository (a git worktree) has checked out. git keeps a branch in one
 * folder at a time, so this window switches to that folder (`repositories.open` with `replace`), with the progress of
 * a branch switch. Uncommitted changes (the open pages' edits included: they are written when this folder closes,
 * D-36) stay in the folder they were made in. The page that was open stays open when the other folder has it. A window that already shows that folder is focused instead.
 * Rejects like `repositories.open`: `NOT_FOUND` when the folder was deleted (then {@link openBranchHere}), `CANCELLED`
 * when the user declined to open it.
 */
export async function openBranchWorktree(
  services: AppServices,
  name: string,
  worktree: { readonly absPath: string; readonly displayPath?: string },
): Promise<void> {
  const before = currentLocation().route;
  const from = services.repositories.current.get()?.displayPath ?? null;
  const { result, wip } = await withSwitchProgress(name, async (track) => {
    track('switching');
    const wip = await services.git.workInProgress().catch(() => null);
    track('loading');
    return { result: await services.repositories.open(worktree.absPath, { replace: true }), wip };
  });
  const where = worktree.displayPath ?? worktree.absPath;
  switch (result.kind) {
    case 'opened-elsewhere':
      branchToasts.show({ title: `${name} is open in another window`, description: `It is checked out in ${where}.`, tone: 'success' });
      return;
    case 'opened': {
      const pages = services.workspace.tree.get()?.nodes;
      const keep = before.screen === 'page' && !!pages && [...pages.values()].some((n) => n.pagePath === before.path);
      navigate(keep ? before : result.landing.folder ? { screen: 'folder', path: result.landing.path } : { screen: 'page', path: result.landing.path });
      const notes = [`Switched to the folder ${where}, where it is checked out.`];
      if (wip && wip.uncommittedChanges > 0) notes.push(`Your uncommitted changes stay in ${from ?? 'the previous folder'}.`);
      branchToasts.show({ title: `Opened ${name}`, description: notes.join(' '), tone: 'success' });
      return;
    }
    case 'needs-docs-root':
      navigate({ screen: 'setup', absPath: result.context.absPath });
      return;
    case 'not-a-repository':
      throw new GitEditError('NOT_A_REPOSITORY', `${where} is no longer a folder of this repository.`, { details: { path: worktree.absPath } });
  }
}

/**
 * The folder that had `name` checked out was deleted: lets git forget it (`git worktree prune`, which forgets every
 * worktree whose folder is gone) and switches this folder to the branch like {@link switchBranch}.
 */
export async function openBranchHere(services: AppServices, name: string, o: SwitchOptions): Promise<CheckoutOutcomeView> {
  await services.git.pruneWorktrees();
  return switchBranch(services, name, o);
}
