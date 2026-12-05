/**
 * Branch dialogs and flows (FR-GIT-03, FR-GIT-04, FR-GIT-05). Public entry points for other screens:
 * - `openStartChange({ reason, pagePath })` — FR-GIT-05 "Start a change" (Changes commit on a protected branch, the
 *   `start-branch` guided action of `PROTECTED_BRANCH`);
 * - `requestSwitchBranch(services, name)` — switch with the carry / stash prompt when there is work in progress (a
 *   branch checked out in another worktree opens that folder instead);
 * - `runGitOperation(services, 'fetch' | 'pull' | 'push' | 'sync')` — with progress (`useGitOpsStore`) and outcome toasts;
 * - `openBranchDialog({ kind: 'new-branch' | 'delete' | 'switch' | 'start-change', … })`;
 * - `BranchDialogHost` — mounted once at the app root;
 * - `putBackSetAside(services, stash)` / `PutBackButton` — "Put my changes back" for an error whose set-aside changes
 *   are kept in a stash entry (FR-GIT-04).
 */
export { BranchDialogHost, resetStartChangeOffers } from './BranchDialogHost';
export { openBranchDialog, closeBranchDialog, openStartChange, useBranchDialogStore, type BranchDialog } from './store';
export {
  runGitOperation,
  useGitOpsStore,
  GIT_OP_PROGRESS,
  gitOutcomeToast,
  gitErrorToast,
  switchBranch,
  createBranch,
  requestSwitchBranch,
  openBranchWorktree,
  openBranchHere,
  switchedToast,
  branchToasts,
  useBranchSwitchStore,
  branchSwitchLabel,
  type GitOpKind,
  type RunningGitOp,
  type BranchSwitchPhase,
  type BranchSwitchProgress,
  type BranchSwitchFailure,
} from './flow';
export { LocalChangesChoice } from './LocalChangesChoice';
export { PutBackButton } from './PutBackButton';
export { putBackSetAside, putBackToast, putBackErrorToast, PUT_BACK_LABEL } from './putBack';
export {
  localNameOf,
  withoutRemote,
  slugify,
  normalizePrefix,
  suggestBranchName,
  localNameProblem,
  whenLabel,
  branchSyncLabel,
  wipLegend,
  hasWork,
  shownBranch,
  pushPullDisabled,
} from './names';
export { useBranchNameCheck } from './useBranchName';
