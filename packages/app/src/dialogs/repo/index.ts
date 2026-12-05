/**
 * Repository dialogs and the open-a-repository flow (owner: screens: repo). Not designed on the boards; built from
 * the @gitedit/ui dialog styles.
 * - {@link CloneDialog}: URL check, destination picker, progress and cancel (FR-REPO-02)
 * - {@link InitRepositoryDialog}: "Not a git repository — initialize?" (FR-REPO-01)
 * - {@link GitHubSignInDialog}: device flow when available, else a personal access token (FR-REPO-03)
 * - {@link AboutDialog}: versions, the git in use, credits incl. the CC BY 3.0 Git logo attribution (Logos board)
 * - {@link useRepositoryOpener}: pick / drop / recent → page view, Setup, or the git init prompt (FR-REPO-01, -04, -05)
 */
export { AboutDialog } from './AboutDialog';
export { CloneDialog, type CloneDialogProps } from './CloneDialog';
export { GitHubSignInDialog } from './GitHubSignInDialog';
export { InitRepositoryDialog, type InitRepositoryDialogProps } from './InitRepositoryDialog';
export { RepoNotice, noticeFromError, type GuidedHandlers, type RepoNoticeAction, type RepoNoticeState } from './RepoNotice';
export { useRepositoryOpener, type RepositoryOpener } from './useRepositoryOpener';
export { hostBasename, indicesToRanges, joinHostPath, markdownFileCount, repoNameFromUrl } from './helpers';
