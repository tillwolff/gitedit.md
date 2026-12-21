/**
 * Branch dialogs and flows (FR-GIT-03, FR-GIT-04, FR-GIT-05). Entry points for the branch menu, picker and graph:
 * - `runGitOperation(services, 'fetch' | 'pull' | 'push' | 'sync')` — with progress (`useGitOpsStore`) and outcome toasts;
 * - `openBranchDialog({ kind: 'new-branch' | 'delete' | 'switch' | 'start-change', … })`;
 * - `switchBranch`, `openBranchWorktree`, `openBranchHere`, `createBranch` — the picker's switch flows;
 * - `BranchDialogHost` — mounted once at the app root;
 * - `PutBackButton` — "Put my changes back" for an error whose set-aside changes are kept in a stash entry (FR-GIT-04).
 * Other modules (the status bar, structure dialogs) import from the defining files directly.
 */
export { BranchDialogHost } from './BranchDialogHost';
export { openBranchDialog, closeBranchDialog, useBranchDialogStore } from './store';
export {
  runGitOperation,
  useGitOpsStore,
  GIT_OP_PROGRESS,
  switchBranch,
  createBranch,
  openBranchWorktree,
  openBranchHere,
  branchToasts,
  useBranchSwitchStore,
  type GitOpKind,
  type BranchSwitchFailure,
} from './flow';
export { LocalChangesChoice } from './LocalChangesChoice';
export { PutBackButton } from './PutBackButton';
export { withoutRemote, whenLabel, branchSyncLabel, hasWork, shownBranch, pushPullDisabled } from './names';
export { useBranchNameCheck } from './useBranchName';
