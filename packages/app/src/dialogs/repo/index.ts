/**
 * Repository dialogs and the open-a-repository flow (owner: screens: repo). Not designed on the boards; built from
 * the @gitedit/ui dialog styles.
 * - {@link CloneDialog}: URL check, destination picker, progress and cancel (FR-REPO-02)
 * - {@link GitHubSignInDialog}: device flow when available, else a personal access token (FR-REPO-03)
 * - {@link AboutDialog}: versions, the git in use, credits incl. the CC BY 3.0 Git logo attribution (Logos board)
 * - {@link useRepositoryOpener}: pick / drop / recent → page view, Setup, or the git init prompt (FR-REPO-01, -04, -05)
 */
export { AboutDialog } from './AboutDialog';
export { CloneDialog } from './CloneDialog';
export { GitHubSignInDialog } from './GitHubSignInDialog';
export { RepoNotice, noticeFromError, type RepoNoticeState } from './RepoNotice';
export { useRepositoryOpener } from './useRepositoryOpener';
export { hostBasename, markdownFileCount } from './helpers';
