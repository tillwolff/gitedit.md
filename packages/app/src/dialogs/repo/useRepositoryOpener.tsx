import { useRef, useState, type ReactNode } from 'react';
import { isAbortError, isGitEditError } from '@gitedit/platform';
import { useServices } from '../../services/context';
import type { OpenResult, RecentRepository } from '../../services/types';
import { navigate } from '../../router';
import { InitRepositoryDialog } from './InitRepositoryDialog';
import { webRepoHost, webRepoUrl } from '../../web/repoFolders';
import { noticeFromError, type RepoNoticeAction, type RepoNoticeState } from './RepoNotice';

export interface RepositoryOpener {
  /** An open is running (pick, inspect, open, init). */
  readonly busy: boolean;
  /** The last problem or hint ("not found", "git is not installed", "drop needs the desktop app"). */
  readonly notice: RepoNoticeState | null;
  showNotice(notice: RepoNoticeState | null): void;
  /** Native folder dialog (Ctrl/⌘ O), then {@link openPath} (FR-REPO-01). */
  openFolder(): Promise<void>;
  /** Opens a host folder (picked, dropped). Not a repository → the git init prompt. */
  openPath(absPath: string): Promise<void>;
  /** Opens a recent repository at its docs root and last branch (FR-REPO-04). Gone → offers "Remove from list". */
  openRecent(repo: RecentRepository): Promise<void>;
  /** Routes an {@link OpenResult}: page view, Setup, git init prompt, or a note about another window. */
  land(result: OpenResult): void;
  /** The dialogs this flow may show (render once, anywhere in the screen). */
  readonly dialogs: ReactNode;
}

/**
 * The open-a-repository flow shared by Welcome (Open folder, drop, recent rows, clone) and anything else that opens a
 * folder: FR-REPO-01 (offer `git init`), FR-REPO-04, FR-REPO-05 (Setup when no docs root is configured).
 * Errors become guided notices (services/errors.ts): Retry, Open settings, Copy details, Sign in.
 */
export function useRepositoryOpener(
  o: {
    readonly onSignIn?: () => void;
    /**
     * The web app: "Download again" for a repository the browser deleted (its address, for Open repository). Without
     * it, a vanished repository is a "Folder not found" with Remove from list only.
     */
    readonly onDownloadAgain?: (url: string) => void;
  } = {},
): RepositoryOpener {
  const services = useServices();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const [initFor, setInitFor] = useState<{ readonly absPath: string; readonly displayPath: string } | null>(null);
  const running = useRef(false);

  const land = (result: OpenResult) => {
    switch (result.kind) {
      case 'opened':
        setInitFor(null);
        navigate(result.landing.folder ? { screen: 'folder', path: result.landing.path } : { screen: 'page', path: result.landing.path });
        break;
      case 'needs-docs-root':
        setInitFor(null);
        navigate({ screen: 'setup', absPath: result.context.absPath });
        break;
      case 'not-a-repository':
        setInitFor({ absPath: result.absPath, displayPath: result.displayPath });
        break;
      case 'opened-elsewhere':
        setInitFor(null);
        setNotice({
          tone: 'info',
          message: result.where === 'existing-window' ? 'This repository is already open in another window.' : 'The repository opened in a new window.',
        });
        break;
    }
  };

  const run = async (
    start: () => Promise<OpenResult | null>,
    extra: (err: unknown) => readonly RepoNoticeAction[] = () => [],
    /** A notice of its own for some errors, instead of the guided one. */
    own: (err: unknown) => RepoNoticeState | null = () => null,
  ) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await start();
      if (result) land(result);
    } catch (err) {
      if (!isAbortError(err)) {
        const n = noticeFromError(
          err,
          {
            retry: () => void run(start, extra, own),
            openSettings: (route) => navigate(route),
            copyDetails: (text) => void services.system.copyText(text),
            ...(o.onSignIn ? { signIn: o.onSignIn } : {}),
          },
          extra(err),
        );
        // NOT_FOUND has no generic guide ("Something went wrong"); a vanished folder is a warning with its own title.
        setNotice(own(err) ?? (isGitEditError(err, 'NOT_FOUND') ? { ...n, tone: 'warning', title: 'Folder not found' } : n));
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const openPath = (absPath: string) => run(() => services.repositories.open(absPath));

  const openFolder = () =>
    run(async () => {
      const path = await services.repositories.pickFolder();
      return path ? services.repositories.open(path) : null;
    });

  const removeFromList = (repo: RecentRepository): RepoNoticeAction => ({
    label: 'Remove from list',
    run: () => {
      setNotice(null);
      void services.repositories.removeRecent(repo.id);
    },
  });
  const openRecent = (repo: RecentRepository) =>
    run(
      () => services.repositories.openRecent(repo.id),
      (err) => (isGitEditError(err, 'NOT_FOUND') ? [removeFromList(repo)] : []),
      // Only the web app's own folders (`/repos/…`): a local folder (F59) is still on the disk when the browser loses access.
      (err) =>
        isGitEditError(err, 'NOT_FOUND') && services.app.web && webRepoHost(repo.absPath) !== null
          ? deletedByBrowser(repo, o.onDownloadAgain, removeFromList(repo))
          : null,
    );

  const dialogs = initFor ? (
    <InitRepositoryDialog absPath={initFor.absPath} displayPath={initFor.displayPath} onClose={() => setInitFor(null)} onInitialized={land} />
  ) : null;

  return { busy, notice, showNotice: setNotice, openFolder, openPath, openRecent, land, dialogs };
}

/**
 * The web app's notice for a repository whose files are gone from the browser (NFR-05): browsers clear a site's
 * storage when the disk runs full, Safari after 7 days without a visit. Usually the list of repositories goes with
 * it; when it does not, the row says what happened and offers to download the repository again.
 */
export function deletedByBrowser(repo: RecentRepository, downloadAgain: ((url: string) => void) | undefined, remove: RepoNoticeAction): RepoNoticeState {
  const url = webRepoUrl(repo.absPath);
  return {
    tone: 'warning',
    title: 'No longer in this browser',
    message: `The browser deleted ${repo.displayName}. Browsers do this when the disk is nearly full, and Safari after 7 days without a visit. Work you pushed is safe on your git host; commits you hadn’t pushed are gone.`,
    actions: [...(url && downloadAgain ? [{ label: 'Download again', run: () => downloadAgain(url) }] : []), remove],
  };
}
